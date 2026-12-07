"""權值股增強（目標：贏加權指數）。跟其他回測完全分開，輸出 dashboard/data/enhanced.json。

做法
- 每月第一個交易日調整：取市值前 150 大，先照市值配置，再依分數加減碼：
  權重 = 市值權重 × (1 + 0.5 × (2 × 分數百分位 − 1))，也就是最看好的加碼 50%、最不看好的減碼 50%。
- 兩個版本：
  三因子：過去一年動能（排除最近一個月）、月營收年增（近 3 個月平均）、法人（外資＋投信）近 60 日買超 / 市值，三個百分位平均。
  LightGBM：LambdaRank 排序模型，22 個特徵，每月只用「已經知道結果」的過去樣本重新訓練。
- 比較：加權指數，以及「不加減碼、只照市值配置」的基準。
- 2026-12-07 以後的調整算「上線後」。

限制：股票名單是今天的市值前 400 大往回推（倖存者偏差，基準本身就會贏大盤）；市值 = 收盤 × 最新發行股數；
價格不含股利（跟加權指數同口徑）；成本以換手 × 0.585% 計。三因子是看過 2019～2026 回測才挑的，數字偏樂觀。
"""
from __future__ import annotations

import argparse
import glob
import json
import logging
import math
import sys
import time
import warnings
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import pandas as pd
from scipy.stats import rankdata

warnings.filterwarnings("ignore")
HERE = Path(__file__).resolve().parent
H = 20                    # 模型標籤：之後 20 個交易日報酬
UNI_N = 150
COST = 0.00585
TILT = 0.5
SEEDS = (0, 1, 2, 3, 4)  # 混合版用 5 個 LightGBM 平均
N_JOBS = 2
LIVE_FROM = "20261207"
THREE = ("mom12_1", "rev", "flow60")
T0 = time.time()


def log(*a):
    print(f"[{time.time() - T0:5.0f}s]", *a, flush=True)


def r4(x, n=4):
    try:
        x = float(x)
    except Exception:
        return None
    return round(x, n) if math.isfinite(x) else None


def pct(v):
    v = np.asarray(v, float)
    o = np.full(len(v), 0.5)
    ok = np.isfinite(v)
    if ok.sum() > 1 and np.nanstd(v[ok]) > 0:
        o[ok] = (rankdata(v[ok]) - 1) / (ok.sum() - 1)
    return o


def lag(A, k):
    o = np.full_like(A, np.nan)
    o[:, k:] = A[:, :-k]
    return o


def rsum(A, k):
    c = np.nancumsum(np.nan_to_num(A), axis=1)
    o = c.copy()
    o[:, k:] = c[:, k:] - c[:, :-k]
    o[:, :k] = np.nan
    return o


class Data:
    def __init__(self, hist: Path, extra: Path, meta: Path):
        C = pd.read_csv(hist / "closes.csv.gz", index_col=0, dtype={0: str})
        C.index = C.index.astype(str)
        self.tx = C.pop("TAIEX").ffill().values
        self.codes = list(C.columns)
        self.dates = list(C.index)
        self.P = C.ffill(limit=5).values.T
        self.RAW = C.values.T
        self.T, self.N = len(self.dates), len(self.codes)
        V = pd.read_csv(hist / "volumes.csv.gz", index_col=0, dtype={0: str})
        V.index = V.index.astype(str)
        self.V = V.reindex(index=C.index, columns=self.codes).values.T
        f = sorted(glob.glob(str(extra / "daily/price/*/*/price_*.parquet")))[-1]
        d = pd.read_parquet(f)
        d["ticker"] = d["ticker"].astype(str)
        sh = dict(zip(d["ticker"], d["shares_out"]))
        self.ind = {}
        if (extra / "industry.parquet").exists():
            d2 = pd.read_parquet(extra / "industry.parquet")
            self.ind = dict(zip(d2["ticker"].astype(str), d2["industry"].astype(str)))
        self.names = {}
        if meta.exists():
            self.names = {c: v[0] for c, v in json.loads(meta.read_text(encoding="utf-8")).get("names", {}).items()}
        for c, n in zip(d["ticker"], d.get("name", pd.Series(dtype=str))):
            self.names.setdefault(c, n)
        SH = np.array([sh.get(c, np.nan) for c in self.codes], float)
        self.CAP = self.P * SH[:, None]
        self.IND = np.array([self.ind.get(c, "?") for c in self.codes])
        idx = {dd: i for i, dd in enumerate(self.dates)}
        cidx = {c: i for i, c in enumerate(self.codes)}
        F = np.zeros_like(self.P)
        nflow = 0
        for p in sorted(glob.glob(str(hist / "flows/*.json"))):
            for dd, m in json.loads(Path(p).read_text()).items():
                t = idx.get(dd)
                if t is None:
                    continue
                nflow += 1
                for c, v in m.items():
                    i = cidx.get(c)
                    if i is not None:
                        F[i, t] = v
        self.F = F * self.P
        self.REV = np.full_like(self.P, np.nan)
        self.ACC = np.full_like(self.P, np.nan)
        rp = hist / "revenue.csv.gz"
        if rp.exists():
            r = pd.read_csv(rp, dtype={"ym": str, "ticker": str})
            r["yoy"] = pd.to_numeric(r["yoy"], errors="coerce")
            r = r[np.isfinite(r["yoy"])]
            r["yoy"] = r["yoy"].clip(-100, 300)
            for c, g in r.groupby("ticker"):
                i = cidx.get(c)
                if i is None:
                    continue
                g = g.sort_values("ym")
                av = []
                for ym, y in zip(g["ym"], g["yoy"]):
                    yy, mm = int(ym[:4]), int(ym[4:])
                    yy, mm = (yy + 1, 1) if mm == 12 else (yy, mm + 1)
                    av.append((f"{yy}{mm:02d}11", y))     # 次月 11 日後才算公布
                k, ys = 0, []
                for t, dd in enumerate(self.dates):
                    while k < len(av) and av[k][0] <= dd:
                        ys.append(av[k][1])
                        k += 1
                    if len(ys) >= 3:
                        self.REV[i, t] = np.mean(ys[-3:])
                        self.ACC[i, t] = ys[-1] - np.mean(ys[-3:])
        log(f"資料：{self.N} 檔 × {self.T} 天（{self.dates[0]}～{self.dates[-1]}），法人 {nflow} 天")

    def features(self):
        P, F, CAP, IND = self.P, self.F, self.CAP, self.IND
        with np.errstate(all="ignore"):
            R1 = P / lag(P, 1) - 1
            self.R1c = np.nan_to_num(np.clip(R1, -0.11, 0.11))
            FE = {"size": np.log(CAP)}
            for k in (5, 20, 60, 120):
                FE[f"mom{k}"] = P / lag(P, k) - 1
            FE["mom12_1"] = lag(P, 20) / lag(P, 240) - 1
            c2 = np.cumsum(self.R1c ** 2, axis=1)
            FE["vol20"] = np.sqrt((c2 - lag(c2, 20)) / 20)
            FE["vol60"] = np.sqrt((c2 - lag(c2, 60)) / 60)
            FE["nearhigh"] = P / pd.DataFrame(P.T).rolling(240, min_periods=60).max().values.T
            dv = self.V * P
            adv = pd.DataFrame(dv.T).rolling(20, min_periods=5).mean().values.T
            FE["turn"] = adv / CAP
            FE["dvol_chg"] = adv / pd.DataFrame(dv.T).rolling(120, min_periods=30).mean().values.T
            FE["flow20"] = rsum(F, 20) / CAP
            FE["flow60"] = rsum(F, 60) / CAP
            FE["flowdays"] = rsum((F > 0).astype(float), 20)
            FE["rev"] = self.REV
            FE["revacc"] = self.ACC
            IM = np.full_like(P, np.nan)
            for g in set(IND):
                m = IND == g
                if m.sum() >= 3:
                    IM[m] = np.nanmean(FE["mom20"][m], axis=0)
            FE["indmom"] = IM
            FE["ind_gap"] = IM - FE["mom20"]
        self.FE = FE
        self.FN = list(FE) + ["net_gap", "net_peer"]

    def network(self, t, sel):
        X = self.R1c[sel, t - 119:t + 1]
        X = X - X.mean(1, keepdims=True)
        s = np.sqrt((X ** 2).sum(1))
        s[s == 0] = 1
        Cm = (X @ X.T) / np.outer(s, s)
        np.fill_diagonal(Cm, -1)
        m20 = np.nan_to_num(self.FE["mom20"][sel, t])
        nb = np.argsort(-Cm, axis=1)[:, :10]
        w = np.take_along_axis(Cm, nb, 1).clip(0)
        w = w / np.maximum(w.sum(1, keepdims=True), 1e-9)
        peer = (w * m20[nb]).sum(1)
        return peer - m20, peer

    def universe(self, t):
        ok = np.isfinite(self.CAP[:, t]) & np.isfinite(self.RAW[:, t]) & np.isfinite(self.P[:, max(0, t - 120)])
        ix = np.where(ok)[0]
        return ix[np.argsort(-self.CAP[ix, t])[:UNI_N]]

    def xmat(self, t, ix):
        g, peer = self.network(t, ix)
        return np.column_stack([pct(self.FE[k][ix, t]) for k in self.FE] + [pct(g), pct(peer)])


def build(d: Data):
    d.features()
    T = d.T
    # 每月第一個交易日調整（前 260 天只用來算特徵）
    rebal = [t for t in range(260, T) if d.dates[t][:6] != d.dates[t - 1][:6]]
    S = []
    for k, t in enumerate(rebal):
        ix = d.universe(t)
        e = rebal[k + 1] if k + 1 < len(rebal) else T - 1
        y = d.P[ix, e] / d.P[ix, t] - 1
        S.append({"t": t, "e": e, "ix": ix, "X": d.xmat(t, ix), "y": y, "b": d.tx[e] / d.tx[t] - 1,
                  "capw": d.CAP[ix, t] / np.nansum(d.CAP[ix, t]), "open": k + 1 >= len(rebal)})
    log(f"調整 {len(S)} 次（{d.dates[S[0]['t']]}～{d.dates[S[-1]['t']]}）")
    # LightGBM 訓練樣本：每 5 天一筆、標籤 = 之後 20 日報酬在當期的 5 分位；只用出場日 < 調整日的樣本
    TR = []
    for t in range(260, T - H, 5):
        ix = d.universe(t)
        y = d.P[ix, t + H] / d.P[ix, t] - 1
        ok = np.isfinite(y)
        if ok.sum() >= 30:
            TR.append({"t": t, "e": t + H, "X": d.xmat(t, ix)[ok], "q": np.minimum(4, (pct(y[ok]) * 5).astype(int))})
    j3 = [d.FN.index(f) for f in THREE]

    import lightgbm as lgb
    memo = {}

    def fit_lgb(k, seed):
        """第 k 次調整、某個亂數種子的 LightGBM 預測（只用出場日 < 調整日的樣本）；結果快取，給各版本共用。"""
        if (k, seed) in memo:
            return memo[(k, seed)]
        past = [s for s in TR if s["e"] < S[k]["t"]]
        if len(past) < 100:
            memo[(k, seed)] = (None, None)
            return memo[(k, seed)]
        m = lgb.LGBMRanker(objective="lambdarank", n_estimators=200, learning_rate=0.03, num_leaves=7, min_child_samples=50,
                           subsample=0.8, subsample_freq=1, colsample_bytree=0.7, reg_lambda=5.0, verbose=-1,
                           label_gain=list(range(5)), random_state=seed, n_jobs=N_JOBS)
        m.fit(np.vstack([s["X"] for s in past]), np.concatenate([s["q"] for s in past]), group=[len(s["q"]) for s in past])
        memo[(k, seed)] = (pct(m.predict(S[k]["X"])), m)
        return memo[(k, seed)]

    def lgb_score(k):
        return fit_lgb(k, 0)

    def mix_score(k):
        """LightGBM（5 個種子平均）與三因子各半，再換成百分位。"""
        ps = [fit_lgb(k, sd)[0] for sd in SEEDS]
        three = S[k]["X"][:, j3].mean(1)
        if ps[0] is None:
            return None, None
        return pct(0.5 * np.mean(ps, 0) + 0.5 * three), None

    def defended(t):
        """空頭防守：調整日加權指數在 200 日線之下就不加減碼。"""
        return bool(np.isfinite(MA[t]) and d.tx[t] < MA[t])

    MA = pd.Series(d.tx).rolling(200, min_periods=100).mean().values

    scorers = {
        "base": lambda k: (None, None),
        "three": lambda k: (S[k]["X"][:, j3].mean(1), None),
        "lgb": lgb_score,
        "three_d": lambda k: (None, None) if defended(S[k]["t"]) else (S[k]["X"][:, j3].mean(1), None),
        "mix_d": lambda k: (None, None) if defended(S[k]["t"]) else mix_score(k),
    }
    out = {}
    last_model = None
    for name, fn in scorers.items():
        prev, rows = None, []
        for k, s in enumerate(S):
            sc, m = fn(k)
            if name == "lgb" and m is not None:
                last_model = m
            w = s["capw"].copy()
            if sc is not None:
                w = w * (1 + TILT * (2 * sc - 1))
            w = np.where(np.isfinite(s["y"]) | s["open"], w, 0)
            w = w / w.sum()
            wd = pd.Series(w, index=s["ix"])
            turn = float(wd.sub(prev, fill_value=0).abs().sum() / 2) if prev is not None else 1.0
            prev = wd
            ret = float(np.nansum(w * s["y"])) - (turn * COST if prev is not None and k > 0 else COST / 2)
            rows.append({"d": d.dates[s["t"]], "e": d.dates[s["e"]], "ret": ret, "tx": float(s["b"]), "turn": turn,
                         "active": sc is not None or name in ("base", "three_d") or (name == "mix_d" and fit_lgb(k, 0)[0] is not None), "open": s["open"], "w": w, "sc": sc})
        out[name] = rows
        log(f"{name} 完成")

    # ---- 統計（只算各版本都有分數、而且已經結束的月份）
    first = max(next(r["d"] for r in out[n] if r["active"]) for n in out)
    base_ret = {r["d"]: r["ret"] for r in out["base"]}

    def stats(rows, live=False):
        rs = [r for r in rows if r["d"] >= first and not r["open"] and (r["d"] >= LIVE_FROM if live else True)]
        if not rs:
            return None
        ret = np.array([r["ret"] for r in rs]); tx = np.array([r["tx"] for r in rs]); b = np.array([base_ret[r["d"]] for r in rs])
        ex, act = ret - tx, ret - b
        hf = len(rs) // 2
        k = 12
        yrs = {}
        for r, e1, a1 in zip(rs, ex, act):
            yrs.setdefault(r["d"][:4], [0.0, 0.0, 1.0, 1.0])
            yrs[r["d"][:4]][0] += e1
            yrs[r["d"][:4]][1] += a1
        return {
            "n": len(rs), "from": rs[0]["d"],
            "ann": r4((1 + ret).prod() ** (k / len(rs)) - 1), "tx_ann": r4((1 + tx).prod() ** (k / len(rs)) - 1),
            "ex": r4(ex.mean() * k), "act": r4(act.mean() * k),
            "act_t": r4(act.mean() / act.std(ddof=1) * math.sqrt(len(act)), 2) if len(act) > 2 and act.std() > 0 else None,
            "act1": r4(act[:hf].mean() * k) if hf else None, "act2": r4(act[hf:].mean() * k) if hf else None,
            "ex_t": r4(ex.mean() / ex.std(ddof=1) * math.sqrt(len(ex)), 2) if len(ex) > 2 and ex.std() > 0 else None,
            "hit": r4((ex > 0).mean(), 3), "te": r4(ex.std() * math.sqrt(k)),
            "turn": r4(np.mean([r["turn"] for r in rs[1:]]) if len(rs) > 1 else None, 3),
            "mdd": r4(float(((np.cumprod(1 + ret)) / np.maximum.accumulate(np.cumprod(1 + ret)) - 1).min())),
            "years": {y: {"ex": r4(v[0]), "act": r4(v[1])} for y, v in sorted(yrs.items())},
        }

    res = {"strategies": {}}
    label = {"base": "只照市值配置（基準）", "three": "三因子增強", "lgb": "LightGBM 排序增強",
             "three_d": "三因子＋空頭防守", "mix_d": "LightGBM×三因子混合＋防守"}
    for n, rows in out.items():
        rs = [r for r in rows if r["d"] >= first]
        eq, bq = [100.0], [100.0]
        for r in rs:
            eq.append(eq[-1] * (1 + r["ret"]))
            bq.append(bq[-1] * (1 + r["tx"]))
        res["strategies"][n] = {
            "label": label[n], "all": stats(rows), "live": stats(rows, True),
            "curve": {"d": [rs[0]["d"]] + [r["e"] for r in rs], "eq": [r4(x, 2) for x in eq], "tx": [r4(x, 2) for x in bq]},
            "months": [[r["d"], r4(r["ret"]), r4(r["tx"]), r4(base_ret[r["d"]]), r["open"]] for r in rs],
        }
    # ---- 本月持股（最新一次調整）
    s = S[-1]
    ix = s["ix"]
    hold = []
    w3, wl = out["three"][-1]["w"], out["lgb"][-1]["w"]
    wd3, wmx = out["three_d"][-1]["w"], out["mix_d"][-1]["w"]
    sc3, scl = out["three"][-1]["sc"], out["lgb"][-1]["sc"]
    for i, c in enumerate(ix):
        code = d.codes[c]
        p0 = d.P[c, s["t"]]
        cur = d.P[c, d.T - 1]
        hold.append({
            "c": code, "n": d.names.get(code, ""), "ind": d.ind.get(code, ""),
            "capw": r4(s["capw"][i], 5), "w3": r4(w3[i], 5), "wl": r4(wl[i], 5), "wd3": r4(wd3[i], 5), "wmx": r4(wmx[i], 5),
            "s3": int(round(100 * sc3[i])) if sc3 is not None else None, "sl": int(round(100 * scl[i])) if scl is not None else None,
            "f": {k: int(round(100 * s["X"][i, d.FN.index(k)])) for k in THREE},
            "mtd": r4(cur / p0 - 1) if np.isfinite(cur) and np.isfinite(p0) else None,
        })
    hold.sort(key=lambda x: -(x["capw"] or 0))
    imp = None
    if last_model is not None:
        g = last_model.booster_.feature_importance("gain")
        imp = sorted([[f, r4(v / g.sum(), 3)] for f, v in zip(d.FN, g)], key=lambda x: -x[1])
    res["holdings"] = hold
    res["meta"] = {
        "updated": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"), "price_to": d.dates[-1],
        "rebal": d.dates[s["t"]], "first": first, "live_from": LIVE_FROM, "uni_n": UNI_N, "tilt": TILT, "cost": COST,
        "three": list(THREE), "lgb_importance": imp, "hist_from": d.dates[0],
        "mtd_tx": r4(d.tx[-1] / d.tx[s["t"]] - 1),
        "defended_now": defended(s["t"]), "ma200_at_rebal": r4(MA[s["t"]], 1), "tx_at_rebal": r4(d.tx[s["t"]], 1),
        "defended_months": [d.dates[x["t"]] for x in S if defended(x["t"])],
    }
    return res


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--hist", default=str(HERE.parent / "data/raw/hist"))
    ap.add_argument("--extra", default=str(HERE.parent.parent / "_src/stock_legal_info/data/extra"))
    ap.add_argument("--out", default=str(HERE.parent / "data/enhanced.json"))
    a = ap.parse_args()
    d = Data(Path(a.hist), Path(a.extra), HERE.parent / "data/meta.json")
    res = build(d)
    Path(a.out).write_text(json.dumps(res, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    log(f"✅ {a.out} {Path(a.out).stat().st_size / 1024:.0f} KB")
    for n, s in res["strategies"].items():
        x = s["all"]
        log(f"   {s['label']:<14} 年化 {x['ann']:+.1%}（大盤 {x['tx_ann']:+.1%}）對大盤 {x['ex']:+.2%}/年 對基準 {x['act']:+.2%}/年 "
            f"(t={x['act_t']}, 前 {x['act1']} 後 {x['act2']}) 換手 {x['turn']}")


if __name__ == "__main__":
    sys.exit(main())
