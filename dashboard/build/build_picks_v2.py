"""新版算法（v2）：報告選股的「因子排名」模型，跟原本的 build_picks.py 完全分開。

原本的回測、預測（dashboard/data/picks.json）一律不動；這支只讀同樣的報告與價格，
再加上 stock_legal_info 的補充資料（data/extra：市值、成交金額、融資、外資持股、本益比、月營收、產業），
輸出 dashboard/data/picks_v2.json，給網站的「新版算法 v2」分頁用。

做法
- 每天的候選池 = 當天各份報告點名的股票（跟原本一樣，以「進場日 × 股票」為一筆）。
- 每個因子在當天候選池裡換算成百分位（0～1）。
- 因子要不要用、用正向還是反向，全部「逐步向前」自動決定：在每個進場日，只看「已經出場」的過去資料，
  某因子每日 rank IC 的平均 t 值 ≥ 1 才採用（≤ −1 就反向採用），而且至少要有 MIN_HIST 個進場日；
  不是我事後挑的。歷史還不夠時，先用所有因子的等權平均。
- v2 分數 = 採用因子百分位的平均；每天分數前 20% 就是 v2 的選股。
- 只有台股（美股沒有這些補充資料）。

注意：融資、外資持股、成交金額、本益比只從 2026/11/2 開始有資料，在累積到 MIN_HIST 個「已出場」進場日之前，
這些因子只會顯示、不會被採用。市值用「最新發行股數 × 歷史收盤價」回推，發行股數的變動屬於小幅偷看。
"""
from __future__ import annotations

import argparse
import glob
import json
import math
import re
import sys
import warnings
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
import build_picks as V1  # noqa: E402  只借用讀檔與回測函式，不改它

HERE = Path(__file__).resolve().parent
HS = (5, 10, 20)
MAIN = 20
COST = V1.COST["tw"]
MIN_HIST = 40          # 因子至少要有幾個「已出場」的進場日才可能被採用
ADOPT_T = 1.0          # 採用門檻（過去 IC 的 t 值）
SHRINK = 200           # 報告戰績的收縮（樣本數）
START_DATE = "20261204"  # v2 上線日：之後的選股另外統計
r4 = V1.r4
log = V1.log

FACTORS = [
    # id, 名稱, 說明, 資料起點 key
    ("track", "報告戰績", "點名它的報告分組，過去（已出場）平均贏等權市場多少，樣本少的往 0 收縮", "picks"),
    ("liq", "法人成交規模", "近 20 日外資＋投信買賣金額平均，在全市場的百分位（原本「大型股」用的估計值）", "picks"),
    ("cap", "市值", "收盤價 × 發行股數（用最新發行股數回推）", "picks"),
    ("cons", "報告共識", "同一天被幾份不同報告點名", "picks"),
    ("rev", "月營收年增", "最近 3 個月已公布營收的年增率平均（每月 11 日後才算公布）", "rev"),
    ("revind", "營收年增（同業相比）", "月營收年增減去同產業中位數", "rev"),
    ("mom20", "近 20 日漲幅", "訊號日前 20 個交易日漲幅", "picks"),
    ("turn", "成交金額", "近 20 日平均成交金額（真實資料）", "daily"),
    ("marg", "融資增加", "近 5 日融資餘額變化 %（正 = 融資增加，偏過熱）", "daily"),
    ("fpct", "外資持股增加", "近 5 日外資持股比率變化（百分點）", "daily"),
    ("pe", "本益比", "本益比（虧損公司視為缺值）", "daily"),
]
FIDS = [f[0] for f in FACTORS]


# ================================================================ 補充資料
class Extra:
    def __init__(self, root: Path, px: V1.Prices):
        import pandas as pd
        self.ok = root.exists()
        self.industry, self.shares = {}, {}
        self.daily = {}       # kind → {date: DataFrame indexed by ticker}
        self.rev = {}         # code → [(avail_date, ym, yoy)]
        self.rev_ind_med = {}  # (ym, industry) → median yoy
        self.daily_from = None
        if not self.ok:
            log(f"⚠️ 找不到補充資料 {root}")
            return
        p = root / "industry.parquet"
        if p.exists():
            d = pd.read_parquet(p)
            self.industry = dict(zip(d["ticker"].astype(str), d["industry"].astype(str)))
        for kind in ("price", "margin", "qfii", "valuation"):
            self.daily[kind] = {}
            for f in sorted(glob.glob(str(root / f"daily/{kind}/*/*/{kind}_*.parquet"))):
                m = re.search(r"_(\d{8})\.parquet$", f)
                if not m:
                    continue
                d = pd.read_parquet(f)
                d["ticker"] = d["ticker"].astype(str)
                self.daily[kind][m.group(1)] = d.set_index("ticker")
        pdays = sorted(self.daily.get("price", {}))
        if pdays:
            self.daily_from = pdays[0]
            last = self.daily["price"][pdays[-1]]
            self.shares = {c: float(v) for c, v in last["shares_out"].items() if v and v > 0}
        rows = []
        for f in sorted(glob.glob(str(root / "monthly_revenue/revenue_*.parquet"))):
            d = pd.read_parquet(f, columns=["ym", "ticker", "rev_yoy_pct"])
            rows.append(d)
        if rows:
            d = pd.concat(rows)
            d["ticker"] = d["ticker"].astype(str)
            d["ym"] = d["ym"].astype(str)
            d = d[np.isfinite(d["rev_yoy_pct"].astype(float))]
            d["rev_yoy_pct"] = d["rev_yoy_pct"].astype(float).clip(-100, 300)
            d["ind"] = d["ticker"].map(self.industry).fillna("?")
            self.rev_ind_med = d.groupby(["ym", "ind"])["rev_yoy_pct"].median().to_dict()
            for (c, ym, y, ind) in d[["ticker", "ym", "rev_yoy_pct", "ind"]].itertuples(index=False):
                yy, mm = int(ym[:4]), int(ym[4:])
                yy, mm = (yy + 1, 1) if mm == 12 else (yy, mm + 1)
                self.rev.setdefault(c, []).append((f"{yy}{mm:02d}11", ym, y, y - self.rev_ind_med[(ym, ind)]))
            for c in self.rev:
                self.rev[c].sort()
        self.rev_from = min((v[0][0] for v in self.rev.values()), default=None)
        self.dd = {k: sorted(v) for k, v in self.daily.items()}
        log(f"📦 補充資料：產業 {len(self.industry)} 檔，日資料 {len(pdays)} 天（{self.daily_from}～），"
            f"月營收 {sum(len(v) for v in self.rev.values())} 筆")

    def _days_upto(self, kind, d, n):
        ds = [x for x in self.dd.get(kind, []) if x <= d]
        return ds[-n:]

    def rev_feat(self, code, d):
        lst = [x for x in self.rev.get(code, []) if x[0] <= d]
        if not lst:
            return np.nan, np.nan
        last3 = lst[-3:]
        return float(np.mean([x[2] for x in last3])), float(np.mean([x[3] for x in last3]))

    def daily_feat(self, code, d):
        out = {"turn": np.nan, "marg": np.nan, "fpct": np.nan, "pe": np.nan}
        ds = self._days_upto("price", d, 20)
        if len(ds) >= 10:
            v = [self.daily["price"][x]["turnover"].get(code, np.nan) for x in ds]
            v = [x for x in v if x is not None and np.isfinite(x)]
            if len(v) >= 5:
                out["turn"] = float(np.mean(v))
        ds = self._days_upto("margin", d, 6)
        if len(ds) >= 6:
            a = self.daily["margin"][ds[0]]["margin_bal"].get(code, np.nan)
            b = self.daily["margin"][ds[-1]]["margin_bal"].get(code, np.nan)
            if np.isfinite(a) and np.isfinite(b) and a > 0:
                out["marg"] = float(b / a - 1)
        ds = self._days_upto("qfii", d, 6)
        if len(ds) >= 6:
            a = self.daily["qfii"][ds[0]]["foreign_pct"].get(code, np.nan)
            b = self.daily["qfii"][ds[-1]]["foreign_pct"].get(code, np.nan)
            if np.isfinite(a) and np.isfinite(b):
                out["fpct"] = float(b - a)
        ds = self._days_upto("valuation", d, 1)
        if ds:
            v = self.daily["valuation"][ds[-1]]["pe"].get(code, np.nan)
            if v is not None and np.isfinite(v) and v > 0:
                out["pe"] = float(v)
        return out


# ================================================================ 工具
def pct_rank(v):
    """候選池內的百分位（0～1，缺值 = NaN，同分取平均名次）。"""
    v = np.asarray(v, float)
    ok = np.isfinite(v)
    out = np.full(len(v), np.nan)
    if ok.sum() >= 2:
        x = v[ok]
        r = np.array([(x < a).sum() + ((x == a).sum() - 1) / 2 for a in x])
        out[ok] = r / (ok.sum() - 1)
    elif ok.sum() == 1:
        out[ok] = 0.5
    return out


def cohort(by_e, h):
    """以進場日分組平均後的 (平均, t, 前半, 後半, 天數)，有效樣本數 = 天數 / h。"""
    es = sorted(e for e in by_e if by_e[e])
    if len(es) < 3:
        return None
    m = np.array([np.mean(by_e[e]) for e in es])
    sd = m.std(ddof=1)
    t = m.mean() / (sd / math.sqrt(max(1.0, len(m) / h))) if sd > 0 else float("nan")
    hf = len(m) // 2
    return {"avg": r4(m.mean()), "t": r4(t, 2), "h1": r4(m[:hf].mean()) if hf >= 3 else None,
            "h2": r4(m[hf:].mean()) if len(m) - hf >= 3 else None, "days": len(m)}


def ic_t(ics, h):
    if len(ics) < 3:
        return float("nan")
    a = np.array(ics)
    sd = a.std(ddof=1)
    return a.mean() / (sd / math.sqrt(max(1.0, len(a) / h))) if sd > 0 else float("nan")


# ================================================================ 主流程
def build(reports_dir: Path, data: Path, extra_dir: Path):
    picks, meta = V1.load_picks(reports_dir, data / "wave.json")
    px = V1.load_tw_prices(data)
    flows = V1.load_tw_flows(data, px)
    LP = V1.liquidity_pct(px, flows)
    UP = V1.market_up(px)
    ex = Extra(extra_dir, px)
    names = {}
    mp = data / "meta.json"
    if mp.exists():
        names = {c: v[0] for c, v in json.loads(mp.read_text(encoding="utf-8")).get("names", {}).items()}

    # ---- 候選池（進場日 × 股票）
    umap = {}
    latest = {}
    for rid, days in picks.items():
        if meta[rid]["market"] != "tw":
            continue
        for d, plist, _ in days:
            e, s = px.first_after(d), px.last_upto(d)
            for p in plist:
                if e is not None and s is not None and s >= 0:
                    u = umap.setdefault((e, p["code"]), {"e": e, "s": s, "d": d, "code": p["code"], "subs": set(), "rids": set()})
                    u["subs"].add(f"{rid}:{p['sub']}")
                    u["rids"].add(rid)
        if days:
            latest[rid] = days[-1]
    units = list(umap.values())

    def raw_feats(code, s, rids):
        ds = px.dates[s]
        f = {}
        lp = LP.get(code)
        f["liq"] = float(lp[s]) if lp is not None and np.isfinite(lp[s]) else np.nan
        a = px.ff.get(code)
        sh = ex.shares.get(code)
        f["cap"] = math.log(a[s] * sh) if a is not None and sh and np.isfinite(a[s]) else np.nan
        f["cons"] = float(len(rids))
        f["rev"], f["revind"] = ex.rev_feat(code, ds) if ex.ok else (np.nan, np.nan)
        f["mom20"] = (a[s] / a[s - 20] - 1) if a is not None and s >= 20 and np.isfinite(a[s]) and np.isfinite(a[s - 20]) else np.nan
        f.update(ex.daily_feat(code, ds) if ex.ok else {"turn": np.nan, "marg": np.nan, "fpct": np.nan, "pe": np.nan})
        return f

    for u in units:
        u["f"] = raw_feats(u["code"], u["s"], u["rids"])
        u["Y"] = {}
        for h in HS:
            rz = V1.realize(px, u["code"], u["e"], h, COST)
            u["Y"][h] = None if not rz else {"y": rz[0] + COST - rz[2], "net": rz[0], "bx": rz[0] - rz[1]}
    by_e = defaultdict(list)
    for u in units:
        by_e[u["e"]].append(u)
    es = sorted(by_e)

    # ---- 報告戰績（每個 h 各自、逐步向前）
    def track_scores(h):
        """{(e, code): 收縮後戰績}，只用出場日 < e 的樣本。"""
        out = {}
        s_sum, s_n = defaultdict(float), defaultdict(int)
        done = sorted((u for u in units if u["Y"][h] is not None), key=lambda u: u["e"] + h)
        j = 0
        for e in es:
            while j < len(done) and done[j]["e"] + h < e:
                for k in done[j]["subs"]:
                    s_sum[k] += done[j]["Y"][h]["y"]
                    s_n[k] += 1
                j += 1
            for u in by_e[e]:
                out[(e, u["code"])] = max(s_sum[k] / (s_n[k] + SHRINK) for k in u["subs"])
        final = {k: s_sum[k] / (s_n[k] + SHRINK) for k in s_n}
        return out, final

    result = {"factors": [], "models": {}, "today": []}
    adopt_now = {}
    finals_track = {}
    fac_daily_ic = {}
    for h in HS:
        tr, finals_track[h] = track_scores(h)
        # 每日因子百分位
        P = {}
        for e in es:
            lst = by_e[e]
            P[e] = {}
            for fid in FIDS:
                vals = [tr[(e, u["code"])] if fid == "track" else u["f"][fid] for u in lst]
                P[e][fid] = pct_rank(vals)
        # 每個因子每日 IC（只在已出場的日子）
        ic = {fid: {} for fid in FIDS}
        for e in es:
            lst = by_e[e]
            ok = np.array([u["Y"][h] is not None for u in lst])
            if ok.sum() < 5:
                continue
            y = np.array([u["Y"][h]["y"] if u["Y"][h] else np.nan for u in lst])
            for fid in FIDS:
                p = P[e][fid]
                m = ok & np.isfinite(p)
                if m.sum() >= 5:
                    v = V1.spearman(p[m], y[m])
                    if v is not None:
                        ic[fid][e] = v
        fac_daily_ic[h] = ic

        # 因子單獨表現（全期間，描述用；採用與否看下面逐步向前的規則）
        for fid, name, desc, src in FACTORS:
            ics = [ic[fid][e] for e in sorted(ic[fid])]
            top, bot = defaultdict(list), defaultdict(list)
            for e in es:
                lst = by_e[e]
                p = P[e][fid]
                for u, pv in zip(lst, p):
                    if u["Y"][h] is None or not np.isfinite(pv):
                        continue
                    if pv >= 0.8:
                        top[e].append(u["Y"][h]["bx"])
                    elif pv <= 0.2:
                        bot[e].append(u["Y"][h]["bx"])
            hf = len(ics) // 2
            row = next((r for r in result["factors"] if r["id"] == fid), None)
            if row is None:
                row = {"id": fid, "name": name, "desc": desc, "src": src, "by_h": {}}
                result["factors"].append(row)
            row["by_h"][str(h)] = {
                "days": len(ics), "ic": r4(np.mean(ics), 3) if ics else None, "ic_t": r4(ic_t(ics, h), 2),
                "ic1": r4(np.mean(ics[:hf]), 3) if hf >= 3 else None, "ic2": r4(np.mean(ics[hf:]), 3) if len(ics) - hf >= 3 else None,
                "top": cohort(top, h), "bot": cohort(bot, h),
                "from": px.dates[min(ic[fid])] if ic[fid] else None,
            }

        # ---- 逐步向前：每個進場日決定採用哪些因子
        def adopted_at(e):
            w = {}
            for fid in FIDS:
                past = [v for k, v in ic[fid].items() if k + h < e]
                if len(past) < MIN_HIST:
                    continue
                t = ic_t(past, h)
                if t >= ADOPT_T:
                    w[fid] = 1
                elif t <= -ADOPT_T:
                    w[fid] = -1
            return w

        oos = []
        adopt_hist = defaultdict(int)
        n_dec = 0
        for e in es:
            w = adopted_at(e)
            fallback = not w
            if fallback:
                w = {fid: 1 for fid in ("track", "liq", "cap", "cons", "rev")}
            else:
                n_dec += 1
                for k in w:
                    adopt_hist[k] += 1
            lst = by_e[e]
            if len(lst) < 5:
                continue
            M = np.vstack([P[e][k] if w[k] > 0 else 1 - P[e][k] for k in w])
            with np.errstate(invalid="ignore"), warnings.catch_warnings():
                warnings.simplefilter("ignore", RuntimeWarning)
                sc = np.nanmean(M, axis=0)
            sc = np.where(np.isfinite(sc), sc, 0.5)
            for u, v in zip(lst, sc):
                oos.append((e, u, float(v), fallback))
        adopt_now[h] = adopted_at(px.N + h + 1)

        # ---- 評估（只算「有足夠歷史、真的逐步向前決定」的日子）
        result["models"][str(h)] = evaluate(px, oos, h, UP, adopt_hist, n_dec)

    # ---- 原本模型（v1）在同樣日子的表現，給並排比較
    cmp = {}
    sub_keys = sorted({k for u in units for k in u["subs"]})
    for h in HS:
        for u in units:
            Y = u["Y"][h]
            u["y"], u["net"], u["bx"] = (Y["y"], Y["net"], Y["bx"]) if Y else (None, None, None)
        v1oos, _ = V1.walk_forward(px, units, sub_keys, h=h)
        v2 = result["models"][str(h)]
        days_v2 = set(v2.pop("_days", []))
        lst = [(o["e"], o, o["pred"], False) for o in v1oos if o["e"] in days_v2]
        cmp[str(h)] = evaluate(px, lst, h, UP, {}, 0, strict=False)
        cmp[str(h)].pop("_days", None)
    result["v1_same_days"] = cmp

    # ---- 今日選股（各報告最新一份，7 天內）
    groups = {}
    for rid, (d, plist, _) in latest.items():
        if d < px.dates[max(0, px.N - 6)]:
            continue
        s = px.last_upto(d)
        for p in plist:
            g = groups.setdefault(p["code"], {"code": p["code"], "subs": set(), "rids": set(), "s": s, "reports": []})
            g["subs"].add(f"{rid}:{p['sub']}")
            g["rids"].add(rid)
            g["s"] = max(g["s"], s)
            g["reports"].append({"r": rid, "sub": p["sub"], "rk": p["rank"], "d": d})
    rows = list(groups.values())
    for g in rows:
        g["f"] = raw_feats(g["code"], g["s"], g["rids"])
    today_scores = {}
    for h in HS:
        P = {}
        for fid in FIDS:
            vals = [max(finals_track[h].get(k, 0) for k in g["subs"]) if fid == "track" else g["f"][fid] for g in rows]
            P[fid] = pct_rank(vals)
        w = adopt_now[h] or {fid: 1 for fid in ("track", "liq", "cap", "cons", "rev")}
        if rows:
            M = np.vstack([P[k] if w[k] > 0 else 1 - P[k] for k in w])
            with np.errstate(invalid="ignore"):
                sc = np.nanmean(M, axis=0)
            sc = np.where(np.isfinite(sc), sc, 0.5)
            pr = pct_rank(sc)
            for g, v in zip(rows, pr):
                today_scores[(g["code"], h)] = int(round(100 * v))
        if h == MAIN:
            for g, i in zip(rows, range(len(rows))):
                g["fp"] = {fid: (None if not np.isfinite(P[fid][i]) else int(round(100 * P[fid][i]))) for fid in FIDS}
    for g in rows:
        f = g["f"]
        s = g["s"]
        result["today"].append({
            "c": g["code"], "n": names.get(g["code"], ""), "ind": ex.industry.get(g["code"], ""),
            "score": {str(h): today_scores.get((g["code"], h)) for h in HS},
            "fp": g.get("fp", {}), "reports": g["reports"],
            "cap": r4(math.exp(f["cap"]) / 1e8, 0) if np.isfinite(f["cap"]) else None,   # 億元
            "rev": r4(f["rev"], 1), "marg": r4(f["marg"] * 100 if np.isfinite(f["marg"]) else None, 2),
            "fpct": r4(f["fpct"], 2), "pe": r4(f["pe"], 1),
            "up": bool(UP[s]) if s is not None and s >= 0 else None,
            "asof": px.dates[s] if s is not None and s >= 0 else None,
        })
    result["today"].sort(key=lambda x: -(x["score"][str(MAIN)] or 0))
    result["adopt_now"] = {str(h): adopt_now[h] for h in HS}
    result["report_names"] = {rid: meta[rid]["name"] for rid in meta if meta[rid]["market"] == "tw"}
    result["meta"] = {
        "updated": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"), "hs": list(HS), "main": MAIN,
        "price_from": px.dates[0], "price_to": px.dates[-1], "start": START_DATE, "min_hist": MIN_HIST,
        "adopt_t": ADOPT_T, "cost": COST, "daily_from": ex.daily_from, "rev_from": ex.rev_from,
        "mkt_up_now": bool(UP[-1]), "n_units": len(units), "extra": ex.ok,
        "industries": len(set(ex.industry.values())),
    }
    return result


def evaluate(px, oos, h, UP, adopt_hist, n_dec, curve=True, strict=True):
    """oos: [(e, unit, score, fallback)]。strict=True 時只看不是 fallback 的日子。"""
    by = defaultdict(list)
    for e, u, sc, fb in oos:
        if strict and fb:
            continue
        by[e].append((u, sc))
    ics, quint = [], defaultdict(lambda: defaultdict(list))
    topbx, topbx_up, topnet, topwin, allbx, live = (defaultdict(list) for _ in range(6))
    ent = defaultdict(list)
    for e in sorted(by):
        lst = by[e]
        if len(lst) < 5:
            continue
        sc = np.array([x[1] for x in lst])
        order = np.argsort(sc, kind="stable")
        rk = np.empty(len(lst))
        rk[order] = np.arange(len(lst))
        q = np.minimum(4, (rk * 5 / len(lst)).astype(int))
        top_codes = [lst[i][0]["code"] for i in range(len(lst)) if q[i] == 4]
        ent[e] = top_codes
        done = [(i, lst[i][0]["Y"][h]) for i in range(len(lst)) if lst[i][0]["Y"][h] is not None]
        if len(done) >= 5:
            v = V1.spearman(np.array([sc[i] for i, _ in done]), np.array([Y["y"] for _, Y in done]))
            if v is not None:
                ics.append(v)
        for i, Y in done:
            quint[int(q[i])][e].append(Y["bx"])
            allbx[e].append(Y["bx"])
            if q[i] == 4:
                topbx[e].append(Y["bx"])
                topnet[e].append(Y["net"])
                topwin[e].append(Y["net"] > 0)
                if UP[lst[i][0]["s"]]:
                    topbx_up[e].append(Y["bx"])
                if lst[i][0]["d"] >= START_DATE:
                    live[e].append(Y["bx"])
    hf = len(ics) // 2
    out = {
        "h": h, "days": len(by), "dec_days": n_dec,
        "from": px.dates[min(by)] if by else None,
        "ic": r4(np.mean(ics), 3) if ics else None, "ic_t": r4(ic_t(ics, h), 2),
        "ic1": r4(np.mean(ics[:hf]), 3) if hf >= 3 else None, "ic2": r4(np.mean(ics[hf:]), 3) if len(ics) - hf >= 3 else None,
        "ic_pos": r4(np.mean(np.array(ics) > 0), 3) if ics else None,
        "quint": [{"q": k + 1, **(cohort(quint[k], h) or {})} for k in range(5)],
        "top": cohort(topbx, h), "top_up": cohort(topbx_up, h), "all": cohort(allbx, h),
        "top_net": r4(np.mean([np.mean(v) for v in topnet.values()])) if topnet else None,
        "top_win": r4(np.mean([np.mean(v) for v in topwin.values()]), 3) if topwin else None,
        "live": cohort(live, h) if live else None,
        "adopt_share": {k: r4(v / n_dec, 3) for k, v in adopt_hist.items()} if n_dec else {},
        "_days": list(by),
    }
    if curve and ent:
        cv = V1.calendar_curve(px, ent, h, COST)
        out["curve"] = cv
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--reports", default=str(HERE.parent.parent / "reports_his"))
    ap.add_argument("--data", default=str(HERE.parent / "data"))
    ap.add_argument("--extra", default=str(HERE.parent.parent / "_src/stock_legal_info/data/extra"))
    a = ap.parse_args()
    data = Path(a.data)
    res = build(Path(a.reports), data, Path(a.extra))
    p = data / "picks_v2.json"
    p.write_text(json.dumps(res, ensure_ascii=False, separators=(",", ":"), default=float), encoding="utf-8")
    log(f"✅ picks_v2.json {p.stat().st_size / 1024:.0f} KB，今日 {len(res['today'])} 檔")
    for h, m in res["models"].items():
        t = m.get("top") or {}
        log(f"   v2 {h:>2} 日：IC {m['ic']} (t={m['ic_t']}, 前 {m['ic1']} 後 {m['ic2']})，前 20% 對大盤 {t.get('avg')} "
            f"(t={t.get('t')}, 前 {t.get('h1')} 後 {t.get('h2')})，勝率 {m['top_win']}，採用 {res['adopt_now'][h]}")
        c = res["v1_same_days"][h]
        ct = c.get("top") or {}
        log(f"   v1 {h:>2} 日（同期）：IC {c['ic']}，前 20% 對大盤 {ct.get('avg')} (前 {ct.get('h1')} 後 {ct.get('h2')})")
    for f in res["factors"]:
        b = f["by_h"][str(MAIN)]
        tp = b["top"] or {}
        log(f"   因子 {f['name']:<10} {b['days']:>3} 天 IC {b['ic']} (t={b['ic_t']}, 前 {b['ic1']} 後 {b['ic2']})，前 20% 對大盤 {tp.get('avg')}")


if __name__ == "__main__":
    sys.exit(main())
