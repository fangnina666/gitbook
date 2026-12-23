#!/usr/bin/env python3
"""產業輪動（台股 45 個族群、美股 25 個族群），輸出 dashboard/data/rotation.json。

強度分（0～100，族群之間的名次百分位）
  台股 = 三項名次平均後再排名：
    趨勢：族群等權指數相對全部族群的 60、120、240 日超額漲幅，三個名次平均
    法人：外資＋投信近 20 日買超金額 ÷ 族群市值
    營收：族群內個股近 3 個月平均月營收年增率的中位數（次月 11 日起才算公布）
  美股 = 只有趨勢一項（沒有法人與月營收），沒有回測過。
消長：強度分和 20 個交易日前相比。六種狀態見 state()。

回測（--backtest）：2020 年起每 5 個交易日看一次，隔日收盤起算之後 20／60 日，跟全部族群平均比。
結果寫進 rotation_bt.json，頁面直接引用。改了公式或族群名單要重跑一次。
限制：股票池是 2026 年 12 月的市值前 400 大往回推（倖存者偏差）、族群也是現在的分類、不含股利。

用法：python build_rotation.py --extra <stock_legal_info>/data/extra [--backtest]
"""
from __future__ import annotations

import argparse
import glob
import json
import sys
import warnings
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import pandas as pd

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from industry_groups import SECTOR, US, assign  # noqa: E402

warnings.filterwarnings("ignore", category=RuntimeWarning)
TREND = (60, 120, 240)
CHG = 20             # 消長：跟幾個交易日前比
WEEKS = 26           # 熱力圖週數
LINE = 120           # 走勢圖天數
MAX_JUMP = 0.11      # 台股漲跌幅上限 10%，超過的是減資、分割或除權，當天不計
HI, LO, STEP = 0.6, 0.4, 0.1
STATES = ("強勢", "轉強", "高檔降溫", "中性", "低檔反彈", "弱勢")


# ---------------------------------------------------------------- 計算
def lag(A, k):
    o = np.full_like(A, np.nan)
    if k < A.shape[1]:
        o[:, k:] = A[:, :-k]
    return o


def rsum(A, k):
    return pd.DataFrame(A.T).rolling(k, min_periods=k).sum().values.T


def rank(A):
    return pd.DataFrame(A).rank(pct=True).values


def group_index(R, members):
    """族群等權 log 指數，與相對全部族群平均的 log 強弱線。"""
    g = np.nan_to_num(np.array([np.nanmean(R[m], axis=0) for m in members]))
    return np.cumsum(np.log1p(g), axis=1), np.cumsum(np.log1p(g) - np.log1p(g.mean(0)), axis=1)


def trend_rank(RI):
    return rank(np.nanmean([rank(RI - lag(RI, k)) for k in TREND], axis=0))


def state(q, dq):
    """強度分位 q、20 日變化 dq → 狀態編號（STATES 的順序）。"""
    if not (np.isfinite(q) and np.isfinite(dq)):
        return 3
    if q > HI:
        return 2 if dq < -STEP else 1 if dq > STEP else 0
    if q <= LO:
        return 4 if dq > STEP else 5
    return 3


# ---------------------------------------------------------------- 台股資料
class TW:
    def __init__(self, data: Path, extra: Path):
        hist = data / "raw/hist"
        meta = json.loads((data / "meta.json").read_text(encoding="utf-8"))
        ind = pd.read_parquet(extra / "industry.parquet")
        ind = dict(zip(ind["ticker"].astype(str), ind["industry"].astype(str)))
        uni = [c for c, _ in json.loads((hist / "universe.json").read_text())]
        grp = assign(ind, uni)
        self.codes = [c for c in uni if c in grp]
        self.names = {c: (meta["names"].get(c) or [c])[0] for c in self.codes}
        self.groups = [g for v in SECTOR.values() for g in v]
        lab = np.array([grp[c] for c in self.codes])
        bad = set(lab) ^ set(self.groups)
        if bad:
            raise SystemExit(f"族群與 SECTOR 對不上：{bad}")
        self.members = [np.where(lab == g)[0] for g in self.groups]

        # 收盤價：長期歷史檔（還原分割）接上每日收盤快取，各自算日報酬再接，避免兩邊還原基準不同
        H = pd.read_csv(hist / "closes.csv.gz", index_col=0, dtype={0: str})
        H.index = H.index.astype(str)
        day = {}
        for f in sorted((data / "raw/closes").glob("*.json")):
            day.update(json.loads(f.read_text(encoding="utf-8")))
        N = pd.DataFrame({d: v for d, v in day.items() if len(v) > 500}).T.sort_index().astype(float)
        n0 = N.index[0]
        ret = lambda X: X.ffill(limit=5).pct_change(fill_method=None)
        A, B = ret(H.reindex(columns=self.codes)), ret(N.reindex(columns=self.codes))
        R = pd.concat([A[A.index <= n0], B[B.index > n0]])
        self.dates = list(R.index)
        R = R.values.T.copy()
        R[np.abs(R) > MAX_JUMP] = np.nan
        self.R = R
        tx = pd.concat([H["TAIEX"].pct_change(fill_method=None)[lambda x: x.index <= n0], N["TAIEX"].ffill().pct_change(fill_method=None)[lambda x: x.index > n0]])
        self.tx = np.cumsum(np.log1p(np.nan_to_num(tx.values)))
        raw = pd.concat([H.reindex(columns=self.codes)[H.index < n0], N.reindex(columns=self.codes)])
        self.P = raw.reindex(self.dates).ffill(limit=5).values.T

        ix = {d: t for t, d in enumerate(self.dates)}
        ci = {c: i for i, c in enumerate(self.codes)}
        # 法人（外資＋投信，股）：每日更新的 m/ 優先，更早的用長期歷史檔
        F = np.full_like(self.P, np.nan)
        for f in sorted((hist / "flows").glob("*.json")):
            for d, m in json.loads(f.read_text()).items():
                if d in ix:
                    F[:, ix[d]] = [m.get(c, 0) for c in self.codes]
        for f in sorted((data / "m").glob("*.json")):
            j = json.loads(f.read_text(encoding="utf-8"))
            ok = [k for k in range(len(j["dates"])) if sum(1 for v in j["s"].values() if v[1][k] is not None) > 500]
            for k in ok:
                t = ix.get(j["dates"][k])
                if t is not None:
                    F[:, t] = 0
            for c, v in j["s"].items():
                i = ci.get(c)
                if i is None:
                    continue
                for k in ok:
                    t = ix.get(j["dates"][k])
                    if t is not None and v[1][k] is not None:
                        F[i, t] = (v[1][k] + (v[2][k] or 0)) * 1000
        seen = np.where(np.isfinite(F).any(0))[0]
        self.flow_t = int(seen[-1])
        self.F = np.nan_to_num(F) * self.P

        # 成交金額：歷史量 × 收盤，2026/11 起用官方成交金額
        V = pd.read_csv(hist / "volumes.csv.gz", index_col=0, dtype={0: str})
        V.index = V.index.astype(str)
        self.TV = V.reindex(index=self.dates, columns=self.codes).values.T * self.P
        px = sorted(glob.glob(str(extra / "daily/price/*/*/price_*.parquet")))
        for f in px:
            d = Path(f).stem[-8:]
            if d in ix:
                x = pd.read_parquet(f, columns=["ticker", "turnover"])
                self.TV[:, ix[d]] = pd.Series(x["turnover"].values, x["ticker"].astype(str)).reindex(self.codes).values
        self.tv_t = int(np.where((np.isfinite(self.TV) & (self.TV > 0)).sum(0) > 200)[0][-1])
        x = pd.read_parquet(px[-1], columns=["ticker", "shares_out"])
        self.CAP = self.P * pd.Series(x["shares_out"].values, x["ticker"].astype(str)).reindex(self.codes).values[:, None]

        # 月營收年增（近 3 個月平均），次月 11 日起才算公布
        rv = pd.read_csv(hist / "revenue.csv.gz", dtype={"ym": str, "ticker": str})
        rv["yoy"] = pd.to_numeric(rv["yoy"], errors="coerce").clip(-100, 300)
        W = rv.dropna(subset=["yoy"]).pivot_table(index="ym", columns="ticker", values="yoy").reindex(columns=self.codes).sort_index()
        W = W.rolling(3, min_periods=2).mean()
        W.index = [(pd.Period(y, "M") + 1).strftime("%Y%m") + "11" for y in W.index]
        self.REV = W.reindex(sorted(set(W.index) | set(self.dates))).ffill(limit=70).reindex(self.dates).values.T

    def gsum(self, A):
        return np.array([np.nansum(A[m], axis=0) for m in self.members])

    def score(self):
        self.I, self.RI = group_index(self.R, self.members)
        flow = rsum(self.gsum(self.F), 20) / self.gsum(self.CAP)
        flow[:, self.flow_t + 1:] = flow[:, [self.flow_t]]      # 當天法人還沒公布時沿用前一天
        rev = np.array([np.nanmedian(self.REV[m], axis=0) for m in self.members])
        self.parts = {"trend": trend_rank(self.RI), "flow": rank(flow), "rev": rank(rev)}
        self.revm = rev
        q = rank(np.nanmean(list(self.parts.values()), axis=0)).copy()
        q[:, :max(TREND)] = np.nan
        self.q = q
        return q


# ---------------------------------------------------------------- 輸出
def r(x, n=4):
    return round(float(x), n) if x is not None and np.isfinite(x) else None


def common(q, I, RI, dates, i, parts):
    T = len(dates)
    dq = q - lag(q, CHG)
    st = [state(q[i, t], dq[i, t]) for t in range(T - 130, T)]
    since = 1
    while since < len(st) and st[-since - 1] == st[-1]:
        since += 1
    t = T - 1
    wk = [t - 5 * k for k in range(WEEKS - 1, -1, -1)]
    ln = RI[i, t - LINE:]
    return {"q": r(q[i, t] * 100, 0), "dq": r(dq[i, t] * 100, 0), "dq5": r((q[i, t] - q[i, t - 5]) * 100, 0),
            "st": st[-1], "since": since, "parts": {k: r(v[i, t] * 100, 0) for k, v in parts.items()},
            "r": {str(k): r(np.expm1(I[i, t] - I[i, t - k])) for k in (1, 5, 20, 60, 120)},
            "h": [r(q[i, k] * 100, 0) for k in wk],
            "trail": [[r(q[i, k] * 100, 0), r(dq[i, k] * 100, 0)] for k in (t - 15, t - 10, t - 5, t)],
            "line": [r(np.exp(x - ln[0]) * 100, 2) for x in ln]}


def build_tw(d: TW):
    q = d.score()
    T, t = len(d.dates), len(d.dates) - 1
    sec = {g: s for s, v in SECTOR.items() for g in v}
    tv = d.gsum(np.nan_to_num(d.TV))
    sh = tv / np.where(tv.sum(0) > 0, tv.sum(0), np.nan)
    s5, s60 = sh[:, d.tv_t - 4:d.tv_t + 1].mean(1), sh[:, d.tv_t - 59:d.tv_t + 1].mean(1)
    Pf = pd.DataFrame(np.nancumsum(np.nan_to_num(np.log1p(d.R)), axis=1).T)
    above = (Pf > Pf.rolling(60).mean()).values.T[:, t]
    f20 = d.F[:, d.flow_t - 19:d.flow_t + 1].sum(1)
    ret = lambda i, k: np.expm1(np.nansum(np.log1p(d.R[i, t - k + 1:t + 1])))
    out = []
    for i, g in enumerate(d.groups):
        o = {"n": g, "sec": sec[g], **common(q, d.I, d.RI, d.dates, i, d.parts)}
        m = d.members[i]
        o.update(br=r(above[m].mean(), 3), sh5=r(s5[i]), sh60=r(s60[i]), f20=r(f20[m].sum() / 1e8, 1), rev=r(d.revm[i, t], 1))
        o["mem"] = sorted(([d.codes[k], d.names[d.codes[k]], r(ret(k, 5)), r(ret(k, 20)), r(ret(k, 60)), r(f20[k] / 1e8, 2), r(d.REV[k, t], 1)] for k in m),
                          key=lambda x: -(x[3] or 0))
        out.append(o)
    wk = [d.dates[t - 5 * k] for k in range(WEEKS - 1, -1, -1)]
    return {"asof": d.dates[-1], "flow_asof": d.dates[d.flow_t], "tv_asof": d.dates[d.tv_t], "weeks": wk,
            "dates": d.dates[t - LINE:], "bench": [r(np.exp(x) * 100, 2) for x in d.tx[t - LINE:] - d.tx[t - LINE]], "groups": out}


def build_us(data: Path):
    p = data / "raw/us/closes.json"
    if not p.exists():
        return None
    s = json.loads(p.read_text(encoding="utf-8")).get("s", {})
    X = pd.DataFrame({c: s.get(c, {}) for v in US.values() for c in v.split()} | {"SPY": s["SPY"]}).sort_index()
    X = X[X["SPY"].notna()].astype(float)
    codes = [c for c in X.columns if c != "SPY"]
    # 有些股票的最後一天可能還沒抓到，用六成以上有價格的日子當最新日
    ok = X[codes].notna().mean(axis=1) > 0.6
    X = X[X.index <= ok[ok].index[-1]]
    dates = list(X.index)
    if len(dates) < 5 * WEEKS + CHG + min(TREND):
        return None
    R = X[codes].ffill(limit=5).pct_change(fill_method=None).values.T
    idx = {c: i for i, c in enumerate(codes)}
    names = list(US)
    mem = [np.array([idx[c] for c in US[g].split()]) for g in names]
    empty = [g for g, m in zip(names, mem) if not np.isfinite(R[m, -1]).any()]
    if empty:
        print(f"⚠️ 美股族群沒有最新價格：{empty}")
    I, RI = group_index(R, mem)
    q = trend_rank(RI)
    t = len(dates) - 1
    ret = lambda i, k: np.expm1(np.nansum(np.log1p(R[i, t - k + 1:t + 1]))) if np.isfinite(R[i, t - k + 1:t + 1]).any() else np.nan
    out = []
    for i, g in enumerate(names):
        o = {"n": g, "sec": "美股", **common(q, I, RI, dates, i, {"trend": q})}
        o["mem"] = sorted(([codes[k], codes[k], r(ret(k, 5)), r(ret(k, 20)), r(ret(k, 60))] for k in mem[i]), key=lambda x: -(x[3] or 0))
        out.append(o)
    b = np.log(X["SPY"].values)
    return {"asof": dates[-1], "weeks": [dates[t - 5 * k] for k in range(WEEKS - 1, -1, -1)], "dates": dates[t - LINE:],
            "bench": [r(np.exp(x) * 100, 2) for x in b[t - LINE:] - b[t - LINE]], "groups": out}


# ---------------------------------------------------------------- 回測
def backtest(d: TW):
    q = d.score()
    dq = q - lag(q, CHG)
    n, T = q.shape
    st = [t for t in range(max(TREND) + CHG, T - 1, 5)]
    fw = lambda t, h: (lambda y: y - y.mean())(np.expm1(d.I[:, t + 1 + h] - d.I[:, t + 1]))
    out = {"from": d.dates[st[0]], "to": d.dates[-1], "n_groups": n, "n_stocks": len(d.codes), "states": {}, "ic": {}, "parts": {}}
    mid = d.dates.index(next(x for x in d.dates if x >= "20230701"))
    top = q > 1 - 8.5 / n
    ent = top & ~(pd.DataFrame(top.T).shift(1).rolling(20, min_periods=1).max().values.T > 0)
    ent5 = pd.DataFrame(ent.T).rolling(5, min_periods=1).max().values.T > 0

    def ic_of(A, h):
        v = [(t, pd.Series(A[:, t]).corr(pd.Series(fw(t, h)), method="spearman")) for t in st if t + 1 + h < T]
        t_, x = np.array([a for a, _ in v]), np.array([b for _, b in v])
        # 樣本每 5 日一次、報酬區間重疊，t 值用不重疊的期數折算
        return {"ic": r(np.nanmean(x), 3), "t": r(np.nanmean(x) / np.nanstd(x) * np.sqrt(len(x) * 5 / h), 1),
                "a": r(np.nanmean(x[t_ < mid]), 3), "b": r(np.nanmean(x[t_ >= mid]), 3)}

    for h in (20, 60):
        out["ic"][h] = ic_of(q, h)
        out["parts"][h] = {k: ic_of(v, h) for k, v in d.parts.items()}
        out["parts"][h].update({"r20": ic_of(d.RI - lag(d.RI, 20), h), "chg": ic_of(dq, h)})
        S = {k: [] for k in range(6)}
        E, K = [], []
        for t in st:
            if t + 1 + h >= T:
                break
            y = fw(t, h)
            for i in range(n):
                S[state(q[i, t], dq[i, t])].append((y[i], t))
                if ent5[i, t] and top[i, t]:
                    E.append(y[i])
                elif top[i, t]:
                    K.append(y[i])
        f = lambda v: {"avg": r(np.mean(v)), "win": r(np.mean(np.array(v) > 0), 3), "n": len(v)}
        out["states"][h] = [{**f([a for a, _ in v]), "a": r(np.mean([a for a, t in v if t < mid])), "b": r(np.mean([a for a, t in v if t >= mid]))} for v in S.values()]
        out[f"entry{h}"] = {"new": f(E), "old": f(K)}
    out["mid"] = d.dates[mid]
    out["stay"] = {h: r(np.mean([top[top[:, t], t + h].mean() for t in range(st[0], T - h)]), 2) for h in (5, 20, 60)}
    # 每 20 日換一次、持有前 8 名族群（等權），成本以換手 × 0.585% 計
    L, prev = [], set()
    for t in range(st[0], T - 21, 20):
        o = np.argsort(-q[:, t])
        y = np.expm1(d.I[:, t + 21] - d.I[:, t + 1])
        s = set(o[:8])
        L.append((d.dates[t + 1][:4], y[o[:8]].mean() - len(s - prev) / 8 * 0.00585, y[o[-8:]].mean(), y.mean(), np.expm1(d.tx[t + 21] - d.tx[t + 1]), len(s - prev) / 8))
        prev = s
    p = pd.DataFrame(L, columns=["y", "top", "bot", "ew", "tx", "to"]).set_index("y")
    yr = (1 + p[["top", "bot", "ew", "tx"]]).groupby(level=0).prod() - 1
    ex = p["top"] - p["ew"]
    out["port"] = {"years": [[y, *(r(v, 3) for v in row)] for y, row in zip(yr.index, yr.values)], "ex": r(ex.mean()), "t": r(ex.mean() / ex.std() * len(ex) ** 0.5, 1),
                   "win": r((ex > 0).mean(), 2), "n": len(ex), "turn": r(p["to"].iloc[1:].mean(), 2)}
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", default=str(HERE.parent / "data"))
    ap.add_argument("--extra", required=True, help="stock_legal_info/data/extra")
    ap.add_argument("--backtest", action="store_true", help="重跑回測並更新 rotation_bt.json")
    a = ap.parse_args()
    data = Path(a.data)
    d = TW(data, Path(a.extra))
    bp = data / "rotation_bt.json"
    if a.backtest:
        bp.write_text(json.dumps(backtest(d), ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        print(f"✅ {bp}")
    out = {"updated": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"), "states": STATES, "tw": build_tw(d), "us": build_us(data),
           "bt": json.loads(bp.read_text(encoding="utf-8")) if bp.exists() else None}
    dst = data / "rotation.json"
    dst.write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(f"✅ {dst}：台股 {len(out['tw']['groups'])} 族群／{len(d.codes)} 檔至 {out['tw']['asof']}（法人 {out['tw']['flow_asof']}、成交金額 {out['tw']['tv_asof']}），"
          f"美股 {len(out['us']['groups']) if out['us'] else 0} 族群至 {out['us']['asof'] if out['us'] else '-'}，{dst.stat().st_size / 1024:.0f} KB")


if __name__ == "__main__":
    main()
