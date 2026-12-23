#!/usr/bin/env python3
"""精選名單：從五份台股報告的點名中，用固定規則篩出每天最多 8 檔，並和「綜合推薦」並排比成績。

跟其他報告、回測完全分開，只輸出 dashboard/data/select.json，不影響任何現有名單。

規則（訊號日收盤後、當天報告都到齊時判斷）
  1. 候選：當天被任一份台股報告點名；只被列為「偏空」「未標方向」或「反轉候選（風險）」的不算
     （「未標方向」是法人進出報告裡看不出買或賣的，常常其實是大賣超）
  2. 大型股：近 20 日法人買賣金額在全市場排前 10%（沿用 build_picks.py 2026-12-04 訂的定義）
  3. 成交金額：近 20 日平均每天 ≥ 1 億元（資料從 2026/11/2 起，更早的日子略過這一條）
  4. 處置股：訊號日當天以前已公布、而且下一個交易日還在處置期間的不選（分盤撮合，不好買賣）
  5. 排序：法人成交規模、市值、近 3 個月營收年增的百分位平均（沿用新版算法 v2 採用的三個因子），取前 8 檔
  6. 大盤：加權指數在 20 日均線之上才是「精選」；在均線之下改列「觀察」，不建議進場，成績分開計算

追蹤：訊號日的下一個交易日收盤進場，持有 5／10／20 日。隔天收盤價出現後該日名單就凍結，
之後重跑只補上報酬。每天的股票先平均、每天權重相同，綜合推薦只跟「同樣的日子」比。

出場：最多抱 20 日；收盤價比進場價低 15% 以上，就在下一個交易日收盤賣出，不設停利。
「抱滿 20 日」與 10% 停損同時記錄，方便比較。停損只縮小大虧，不會提高平均報酬。
"""
from __future__ import annotations

import argparse
import json
import math
import sys
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
import build_picks as V1  # noqa: E402  只借用讀檔與回測函式
import build_picks_v2 as V2  # noqa: E402  只借用補充資料與百分位

HERE = Path(__file__).resolve().parent
START_DATE = "20261224"   # 上線日：這天起的訊號才算「上線後」
SHOW_FROM = "20261201"    # 網站列出這天起的名單；更早的只算進回測統計
TOP_N = 8
MIN_TURNOVER = 1e8        # 元
TURN_N, TURN_MIN = 20, 10
HS = (5, 10, 20)
COST = V1.COST["tw"]
STOP, STOP_ALT = 0.15, 0.10     # 採用的停損、並排比較用的停損
HOLD = max(HS)
MAX_JUMP = 0.115          # 漲跌幅限制 10%；單日變動超過這個值代表減資等未還原，不判斷停損
EXCLUDE = {("flows", "偏空（轉賣／減碼）"), ("flows", "未標方向"), ("reco", "反轉候選（風險）")}
r4 = V1.r4
log = V1.log


def signal_day(px: V1.Prices, d: str):
    """報告日期對應的交易日 index。當天收盤價還沒進來就先不判斷，避免配到前一天。"""
    if d in px.idx:
        return px.idx[d]
    if d > px.dates[-1] and datetime.strptime(d, "%Y%m%d").weekday() < 5:
        return None
    return px.last_upto(d)


def mentions(picks, meta, px):
    """{交易日 index: {代號: {(報告 id, 分組)}}}"""
    out = defaultdict(lambda: defaultdict(set))
    for rid, days in picks.items():
        if meta[rid]["market"] != "tw":
            continue
        for d, plist, _ in days:
            t = signal_day(px, d)
            if t is None:
                continue
            for p in plist:
                out[t][p["code"]].add((rid, p["sub"]))
    return out


def turnover(ex: V2.Extra, px: V1.Prices, t: int):
    """{代號: 近 20 日平均成交金額}；資料不足 TURN_MIN 天回傳 None。"""
    days = [d for d in px.dates[max(0, t - TURN_N + 1):t + 1] if d in ex.daily.get("price", {})]
    if len(days) < TURN_MIN:
        return None
    tot, cnt = defaultdict(float), defaultdict(int)
    for d in days:
        for c, v in ex.daily["price"][d]["turnover"].items():
            if v is not None and math.isfinite(v):
                tot[c] += v
                cnt[c] += 1
    return {c: tot[c] / cnt[c] for c in tot}


def load_disposal(extra: Path):
    """(處置公告, {市場: 最後抓成功的台北時間})；檔案還沒產生就回傳空的，網站會提示沒有排除。"""
    p = extra / "disposal.json"
    if not p.exists():
        log(f"⚠️ 找不到處置股資料 {p}，這次沒有排除處置股")
        return [], {}
    j = json.loads(p.read_text(encoding="utf-8"))
    return j["rows"], j["checked"]


def disposed(rows, d: str):
    """{代號: 處置迄日}：d 收盤後已知、下一個交易日仍在處置的股票。

    公布後次一營業日起處置，迄日也是營業日，所以「迄日在 d 之後」就等於下一個交易日還在處置。
    """
    out = {}
    for r in rows:
        if r["announced"] <= d < r["end"]:
            out[r["ticker"]] = max(out.get(r["ticker"], ""), r["end"])
    return out


def choose(px, ex, LP, t, who, bad):
    """某交易日的名單（已排序，最多 TOP_N 檔）。"""
    turn = turnover(ex, px, t)
    pool = []
    for c, w in sorted(who.items()):
        lp = LP.get(c)
        if c in bad or not (w - EXCLUDE) or lp is None or not (lp[t] >= V1.BIG_PCT) or not np.isfinite(px.raw[c][t]):
            continue
        if turn is not None and turn.get(c, 0) < MIN_TURNOVER:
            continue
        pool.append(c)
    if not pool:
        return []
    d = px.dates[t]
    rev = [ex.rev_feat(c, d)[0] for c in pool]
    rev = [np.nan if v is None else v for v in rev]
    cap = [px.ff[c][t] * ex.shares[c] if c in ex.shares else np.nan for c in pool]
    F = np.vstack([V2.pct_rank(np.array(v, dtype=float)) for v in ([LP[c][t] for c in pool], cap, rev)])
    F = np.where(np.isfinite(F), F, 0.5)      # 缺資料視為中間名次
    score = F.mean(axis=0)
    out = []
    for i in np.argsort(-score, kind="stable")[:TOP_N]:
        c = pool[i]
        a = px.ff[c]
        out.append({"d": d, "c": c, "rk": len(out) + 1, "score": round(float(score[i]) * 100), "p": r4(a[t], 2),
                    "r20": r4(a[t] / a[t - 20] - 1) if t >= 20 else None, "rev": r4(rev[i], 1),
                    "turn": r4(turn[c] / 1e8, 1) if turn else None,
                    "by": sorted(who[c])})
    return out


def broken(px, c, e, upto=HOLD):
    """進場後 upto 日內是否有減資等未還原的價格跳空。"""
    a = px.ff[c][e:min(px.N, e + upto + 1)]
    with np.errstate(invalid="ignore"):
        return bool((np.abs(a[1:] / a[:-1] - 1) > MAX_JUMP).any())


def stop_exit(px, c, e, stop):
    """(觸發停損的交易日 index 或 None, 出場的交易日 index)。觸發後隔一個交易日收盤才賣，不假設賣得到停損價。"""
    a = px.ff[c]
    for j in range(e + 1, min(px.N, e + HOLD)):
        if a[j] <= a[e] * (1 - stop):
            return j, j + 1
    return None, e + HOLD


def compare_exits(px, lists, days):
    """同一批進場：抱滿 HOLD 日 vs 停損。只算已滿 HOLD 日的股票，每天權重相同；worst 是虧最多的 5% 筆數的平均。"""
    rules = {"hold": None, "stop": STOP, "alt": STOP_ALT}
    res = {k: [] for k in rules}
    for t in days:
        e = t + 1
        ok = [c for c in lists.get(t, []) if c in px.ff and V1.realize(px, c, e, HOLD, COST) and not broken(px, c, e)]
        if not ok:
            continue
        for k, stop in rules.items():
            xs = [e + HOLD if stop is None else stop_exit(px, c, e, stop)[1] for c in ok]
            res[k].append([(z[0], z[0] - z[1], x - e) for c, x in zip(ok, xs) for z in [V1.realize(px, c, e, x - e, COST)]])
    out = {}
    for k, z in res.items():
        r = out[k] = {"days": len(z), "n": sum(map(len, z))}
        if z:
            net = np.sort([x[0] for d in z for x in d])
            r.update(net=r4(np.mean([np.mean([x[0] for x in d]) for d in z])),
                     tx=r4(np.mean([np.mean([x[1] for x in d]) for d in z])),
                     win=r4(np.mean([np.mean([x[0] > 0 for x in d]) for d in z]), 3),
                     worst=r4(net[:max(1, int(len(net) * 0.05))].mean()), big=r4((net < -0.2).mean(), 3),
                     held=r4(np.mean([x[2] for d in z for x in d]), 1))
    return out


def outcome(px, s):
    """補上進場後的報酬與停損狀態。"""
    t = px.idx[s["d"]]
    e = t + 1
    s["perf"], s["now"], s["stop"] = {}, None, None
    a = px.ff.get(s["c"])
    if a is None or e >= px.N or not np.isfinite(px.raw[s["c"]][e]):
        return
    s["ep"] = r4(a[e], 2)
    for h in HS:
        z = V1.realize(px, s["c"], e, h, COST)
        if z:
            s["perf"][str(h)] = {"net": r4(z[0]), "tx": r4(z[0] - z[1])}
    hit, x = stop_exit(px, s["c"], e, STOP)
    if not broken(px, s["c"], e, x - e):
        z = V1.realize(px, s["c"], e, x - e, COST)     # 還沒出場就是 None
        s["stop"] = {"p": r4(a[e] * (1 - STOP), 2), "hit": px.dates[hit] if hit else None,
                     "out": px.dates[x] if z else None, "net": r4(z[0]) if z else None}
    j = min(px.N - 1, e + max(HS))
    if j > e and np.isfinite(a[j]):
        s["now"] = {"n": j - e, "ret": r4(a[j] / a[e] - 1), "max": r4(np.nanmax(a[e:j + 1]) / a[e] - 1)}


def compare(px, groups, days):
    """groups：{名稱: {交易日 index: [代號]}}。只比每一組都有股票、也都已有結果的日子，每天權重相同。"""
    out = {k: {} for k in groups}
    for h in HS:
        res = {k: {} for k in groups}
        for t in days:
            for k, g in groups.items():
                z = [V1.realize(px, c, t + 1, h, COST) for c in g.get(t, []) if c in px.ff]
                z = [x for x in z if x]
                if z:
                    res[k][t] = z
        common = [t for t in days if all(t in res[k] for k in groups)]
        for k in groups:
            z = [res[k][t] for t in common]
            r = {"days": len(common), "n": sum(map(len, z))}
            if z:
                r.update(net=r4(np.mean([np.mean([x[0] for x in d]) for d in z])),
                         tx=r4(np.mean([np.mean([x[0] - x[1] for x in d]) for d in z])),
                         win=r4(np.mean([np.mean([x[0] > 0 for x in d]) for d in z]), 3))
            out[k][str(h)] = r
    return out


def build(reports_dir: Path, data: Path, extra: Path, prev: dict | None):
    px = V1.load_tw_prices(data)
    flows = V1.load_tw_flows(data, px)
    LP, UP = V1.liquidity_pct(px, flows), V1.market_up(px)
    ex = V2.Extra(extra, px)
    if not ex.ok or not ex.shares:
        raise SystemExit(f"❌ 找不到補充資料：{extra}")
    picks, meta = V1.load_picks(reports_dir, data / "wave.json")
    tw = [r for r in picks if meta[r]["market"] == "tw"]
    M = mentions(picks, meta, px)
    disp, disp_checked = load_disposal(extra)
    days = [t for t in sorted(M) if t >= 20]
    if not days:
        raise SystemExit("❌ 沒有任何一天同時有報告與股價")

    frozen = {}
    for s in (prev or {}).get("signals", []):
        frozen.setdefault(s["d"], []).append(s)
    done = set((prev or {}).get("days", []))
    lists = {}
    for t in days:
        d = px.dates[t]
        lists[t] = frozen.get(d, []) if d in done and t + 1 < px.N else choose(px, ex, LP, t, M[t], disposed(disp, d))

    sel = {t: [s["c"] for s in v] for t, v in lists.items()}
    reco = {t: [c for c, w in M[t].items() if any(r == "reco" for r, _ in w)] for t in days}
    main_ = {t: [c for c, w in M[t].items() if any(r == "reco" and s.endswith("主攻") for r, s in w)] for t in days}
    groups = {"sel": sel, "reco": reco, "main": main_}
    start = [t for t in days if px.dates[t] >= START_DATE]
    before = [t for t in days if px.dates[t] < START_DATE]
    stat = lambda ts: {"up": compare(px, groups, [t for t in ts if UP[t]]), "down": compare(px, groups, [t for t in ts if not UP[t]])}

    exits = lambda ts: {"up": compare_exits(px, sel, [t for t in ts if UP[t]]), "down": compare_exits(px, sel, [t for t in ts if not UP[t]])}

    signals = []
    for t in reversed(days):
        if px.dates[t] < SHOW_FROM:
            break
        for s in lists[t]:
            s["up"] = bool(UP[t])
            outcome(px, s)
            signals.append(s)
    last = days[-1]
    got = {r for w in M[last].values() for r, _ in w}
    bad = disposed(disp, px.dates[last])
    ma = float(np.nanmean(px.bench[max(0, last - V1.MKT_MA + 1):last + 1]))
    return {
        "meta": {"updated": datetime.now(timezone.utc).isoformat(timespec="seconds"), "last": px.dates[last], "price_to": px.dates[-1],
                 "start": START_DATE, "bt_from": px.dates[days[0]], "top_n": TOP_N, "cost": COST, "min_turnover": MIN_TURNOVER,
                 "stop": STOP, "stop_alt": STOP_ALT, "hold": HOLD,
                 "tx": r4(px.bench[last], 2), "tx_ma": r4(ma, 2), "mkt_up": bool(UP[last]),
                 "reports": {r: meta[r]["name"] for r in tw}, "missing": [r for r in tw if r not in got],
                 "n_all": len(M[last]), "n_reco": len(reco[last]),
                 "disposed": [[c, bad[c]] for c in sorted(M[last]) if c in bad], "disp_checked": disp_checked},
        "days": [px.dates[t] for t in days if px.dates[t] >= SHOW_FROM],
        "live": stat(start), "backtest": stat(before),
        "exits": {"live": exits(start), "backtest": exits(before)}, "live_days": len(start),
        "signals": signals,
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--reports", type=Path, default=HERE.parents[1] / "reports_his")
    ap.add_argument("--data", type=Path, default=HERE.parent / "data")
    ap.add_argument("--extra", type=Path, required=True, help="stock_legal_info 的 data/extra")
    a = ap.parse_args()
    out = a.data / "select.json"
    prev = json.loads(out.read_text(encoding="utf-8")) if out.exists() else None
    res = build(a.reports, a.data, a.extra, prev)
    out.write_text(json.dumps(res, ensure_ascii=False, separators=(",", ":"), allow_nan=False), encoding="utf-8")
    m = res["meta"]
    n = sum(s["d"] == m["last"] for s in res["signals"])
    log(f"✅ {out}：最新 {m['last']} {'精選' if m['mkt_up'] else '觀察'} {n} 檔（全部點名 {m['n_all']} 檔），缺報告 {m['missing']}")


if __name__ == "__main__":
    main()
