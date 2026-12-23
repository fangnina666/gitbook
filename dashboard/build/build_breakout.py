#!/usr/bin/env python3
"""起漲訊號：盤整後放量突破、跌深反彈兩份名單，每天列出並追蹤上線後的實際表現。

跟其他報告、回測完全分開，只輸出 dashboard/data/breakout.json，不影響任何現有名單。

盤整突破的條件（每個交易日收盤後判斷，股票池 = 當天市值前 400 大）
  1. 盤整：近 5 日內，20 日布林帶寬曾落在自己近 120 日最窄的 30%
  2. 突破：收盤價高於前 60 個交易日的最高收盤價
  3. 放量：成交量 ≥ 前 20 日均量的 1.5 倍
  4. 60 日均線向上、收盤在均線之上，且近 20 日漲幅 < 15%
跌深反彈的條件（同一個股票池，獨立列在輸出的 rebound，只追蹤）
  1. 跌深：近 15 日最低收盤價比 60 日最高收盤價低 25% 以上，且它就是 60 日最低價
  2. 反彈：當天漲 5% 以上
  成交量達前 20 日均量 3 倍只做標記，不是入選條件（回測中有沒有爆量差異不大）

另外標記（不影響入選）：
  - 近 5 個交易日被哪些報告點名過（回測中「籌碼點名＋突破」表現最好）
  - 訊號日加權指數是否在 60 日均線之上

追蹤：訊號日的下一個交易日收盤進場，持有 5／10／20 日。隔天收盤價出現後該日名單就凍結，
之後重跑只補上報酬，不會回頭改名單，才算是真正的上線後成績。
成交量來自 stock_legal_info 的 data/extra，從 2026/11/2 開始，所以名單最早只能回推到 2026/12。
"""
from __future__ import annotations

import argparse
import glob
import json
import re
import sys
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parent))
import build_picks as V1  # noqa: E402  只借用讀檔函式

HERE = Path(__file__).resolve().parent
START_DATE = "20261223"   # 上線日：這天起的訊號才算「上線後」
UNI_N = 400
SQUEEZE_PCT, SQUEEZE_WIN, SQUEEZE_LOOK = 0.30, 120, 5
BREAK_N, MA_N = 60, 60
VOL_MULT, VOL_N, VOL_MIN = 1.5, 20, 15
MAX_RUN20 = 0.15
MAX_JUMP = 0.11           # 單日變動超過漲跌幅限制 = 減資、分割或新上市，價格不連續就不判斷
PICK_LOOK = 5
RB_START_DATE = "20261224"   # 跌深反彈的上線日
RB_DROP, RB_LOW_LOOK, RB_RISE, RB_VOL = 0.25, 15, 0.05, 3.0
HS = (5, 10, 20)
COST = V1.COST["tw"]
r4 = V1.r4
log = V1.log


def load_volume(extra: Path):
    """{日期: DataFrame(index=代號, volume, market_cap)}"""
    out = {}
    for f in sorted(glob.glob(str(extra / "daily/price/*/*/price_*.parquet"))):
        d = pd.read_parquet(f, columns=["ticker", "volume", "market_cap"])
        d["ticker"] = d["ticker"].astype(str)
        d = d[d["ticker"].str.fullmatch(r"[1-9]\d{3}")]
        out[re.search(r"_(\d{8})\.parquet$", f).group(1)] = d.drop_duplicates("ticker").set_index("ticker")
    return out


def signal_frames(px: V1.Prices, vol: dict):
    """每個條件的 日期 × 股票 表格，以及入選結果。"""
    C = pd.DataFrame(px.ff, index=px.dates)
    raw = pd.DataFrame(px.raw, index=px.dates)
    V = pd.DataFrame({d: v["volume"] for d, v in vol.items()}).T.reindex(index=C.index, columns=C.columns)
    cap = pd.DataFrame({d: v["market_cap"] for d, v in vol.items()}).T.reindex(index=C.index, columns=C.columns)
    r1 = C / C.shift(1) - 1
    bw = C.rolling(20).std() / C.rolling(20).mean()
    bwp = bw.rolling(SQUEEZE_WIN, min_periods=100).rank(pct=True)
    ma = C.rolling(MA_N).mean()
    F = {
        "close": C, "r1": r1, "r20": C / C.shift(20) - 1,
        "bwp": bwp.shift(1).rolling(SQUEEZE_LOOK).min(),
        "hi": C.shift(1).rolling(BREAK_N).max(),
        "vr": V / V.shift(1).rolling(VOL_N, min_periods=VOL_MIN).mean(),
        "uni": cap.rank(axis=1, ascending=False) <= UNI_N,
    }
    jump = r1.abs().rolling(BREAK_N).max() > MAX_JUMP
    F["ok"] = (F["uni"] & raw.notna() & ~jump & (F["bwp"] <= SQUEEZE_PCT) & (C > F["hi"]) & (F["vr"] >= VOL_MULT)
               & (C > ma) & (ma > ma.shift(5)) & (F["r20"] < MAX_RUN20))
    hi60, lo60, lo15 = C.rolling(BREAK_N).max(), C.rolling(BREAK_N).min(), C.rolling(RB_LOW_LOOK).min()
    F["dd"] = lo15 / hi60 - 1
    F["up_low"] = C / lo15 - 1
    F["rb"] = F["uni"] & raw.notna() & ~jump & (F["dd"] <= -RB_DROP) & (lo15 <= lo60) & (r1 >= RB_RISE)
    # 均量不足 VOL_MIN 天的日子無法判斷，不列入
    F["days"] = [d for d in C.index if F["vr"].loc[d].notna().sum() >= UNI_N]
    return F


def picked_by(picks, meta, px):
    """{代號: [(交易日 index, 報告名稱, 分組)]}"""
    out = {}
    for rid, days in picks.items():
        if meta[rid]["market"] != "tw":
            continue
        for d, plist, _ in days:
            t = px.last_upto(d)
            for p in plist:
                out.setdefault(p["code"], []).append((t, meta[rid]["name"], p["sub"]))
    return out


def outcome(px, F, s):
    """補上進場後的報酬：對加權指數、對同池 400 檔等權平均。"""
    t = px.idx[s["d"]]
    e = t + 1
    s["perf"] = {}
    s["now"] = None
    a = px.ff[s["c"]]
    if e >= px.N or not np.isfinite(px.raw[s["c"]][e]):
        return
    s["e"], s["ep"] = px.dates[e], r4(a[e], 2)
    pool = F["uni"].columns[F["uni"].loc[s["d"]]]
    P = F["close"][pool].to_numpy()
    for h in HS:
        if e + h < px.N and np.isfinite(a[e + h]):
            pool_ret = np.nanmean(P[e + h] / P[e] - 1)
            tx = px.bench[e + h] / px.bench[e] - 1
            g = a[e + h] / a[e] - 1
            s["perf"][str(h)] = {"net": r4(g - COST), "pool": r4(g - pool_ret), "tx": r4(g - COST - tx)}
    j = min(px.N - 1, e + max(HS))
    if j > e and np.isfinite(a[j]):
        s["now"] = {"n": j - e, "ret": r4(a[j] / a[e] - 1), "max": r4(np.nanmax(a[e:j + 1]) / a[e] - 1)}


def stats(sigs, by_day=False):
    """by_day：同一天的訊號先平均、每天權重相同，避免大跌後一天上百檔的日子主導結果。"""
    out = {"n": len(sigs), "by_h": {}}
    for h in HS:
        v = pd.DataFrame([{"d": s["d"], "win": s["perf"][str(h)]["net"] > 0, **s["perf"][str(h)]} for s in sigs if str(h) in s["perf"]])
        r = {"n": len(v)}
        if len(v):
            m = (v.groupby("d").mean() if by_day else v.drop(columns="d")).mean()
            r.update(net=r4(m["net"]), win=r4(m["win"], 3), pool=r4(m["pool"]), tx=r4(m["tx"]))
        out["by_h"][str(h)] = r
    return out


def collect(px, F, days, hit, prev, make):
    """一份名單：隔天收盤價已出現的日子沿用舊名單（凍結），其餘重算，再補上報酬。回傳 (訊號, 已判斷的日子)。"""
    old = {}
    for s in (prev or {}).get("signals", []):
        old.setdefault(s["d"], []).append(s)
    done = set((prev or {}).get("days", []))
    sigs = []
    for d in days:
        if d in done and px.idx[d] + 1 < px.N:
            sigs += old.get(d, [])
        else:
            sigs += [make(d, c) for c in hit.columns[hit.loc[d]]]
    # 已凍結但這次資料缺漏的日子也要保留
    sigs += [s for d in sorted(done - set(days)) if d in px.idx for s in old.get(d, [])]
    for s in sigs:
        outcome(px, F, s)
    return sigs, sorted(done | set(days))


def build(reports_dir: Path, data: Path, extra: Path, prev: dict | None):
    px = V1.load_tw_prices(data)
    vol = load_volume(extra)
    if not vol:
        raise SystemExit(f"❌ 找不到成交量資料：{extra}/daily/price")
    F = signal_frames(px, vol)
    days = F["days"]
    if not days:
        raise SystemExit("❌ 沒有任何一天同時有股價與足夠的成交量")
    picks, meta = V1.load_picks(reports_dir, data / "wave.json")
    by_code = picked_by(picks, meta, px)
    bench = pd.Series(px.bench, index=px.dates)
    bma = bench.rolling(MA_N).mean()

    def make(d, c, extra_fields):
        t, who = px.idx[d], {}
        for k, name, sub in by_code.get(c, []):
            if t - PICK_LOOK < k <= t:
                who[name] = sub             # 同一份報告只留最近一次的分組
        return {"d": d, "c": c, "p": r4(F["close"].at[d, c], 2), "r1": r4(F["r1"].at[d, c]), "vr": r4(F["vr"].at[d, c], 2),
                **{k: r4(F[k].at[d, c], n) for k, n in extra_fields.items()},
                "by": sorted(who.items()), "up": bool(bench[d] > bma[d])}

    sigs, done = collect(px, F, days, F["ok"], prev, lambda d, c: make(d, c, {"r20": 4, "bwp": 3}))
    rb, rb_done = collect(px, F, days, F["rb"], (prev or {}).get("rebound"), lambda d, c: make(d, c, {"dd": 4, "up_low": 4}))
    sigs.sort(key=lambda s: (s["d"], bool(s["by"]), s["vr"] or 0), reverse=True)
    rb.sort(key=lambda s: (s["d"], s["vr"] or 0), reverse=True)
    live = [s for s in sigs if s["d"] >= START_DATE]
    rb_live = [s for s in rb if s["d"] >= RB_START_DATE]
    big = [s for s in rb_live if (s["vr"] or 0) >= RB_VOL]
    last = days[-1]
    return {
        "meta": {"updated": datetime.now(timezone.utc).isoformat(timespec="seconds"), "last": last, "price_to": px.dates[-1],
                 "start": START_DATE, "uni_n": UNI_N, "cost": COST,
                 "tx": r4(bench[last], 2), "tx_ma": r4(bma[last], 2), "mkt_up": bool(bench[last] > bma[last])},
        "days": done,
        "live": {"all": stats(live), "picked": stats([s for s in live if s["by"]]), "other": stats([s for s in live if not s["by"]])},
        "signals": sigs,
        "rebound": {
            "start": RB_START_DATE, "vol": RB_VOL, "days": rb_done,
            "live": {"all": stats(rb_live, True), "big": stats(big, True),
                     "other": stats([s for s in rb_live if (s["vr"] or 0) < RB_VOL], True)},
            "signals": rb,
        },
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--reports", type=Path, default=HERE.parents[1] / "reports_his")
    ap.add_argument("--data", type=Path, default=HERE.parent / "data")
    ap.add_argument("--extra", type=Path, required=True, help="stock_legal_info 的 data/extra")
    a = ap.parse_args()
    out = a.data / "breakout.json"
    prev = json.loads(out.read_text(encoding="utf-8")) if out.exists() else None
    res = build(a.reports, a.data, a.extra, prev)
    out.write_text(json.dumps(res, ensure_ascii=False, separators=(",", ":"), allow_nan=False), encoding="utf-8")
    today = [s for s in res["signals"] if s["d"] == res["meta"]["last"]]
    rb = [s for s in res["rebound"]["signals"] if s["d"] == res["meta"]["last"]]
    log(f"✅ {out}：{len(res['days'])} 天、突破 {len(res['signals'])} 筆、跌深反彈 {len(res['rebound']['signals'])} 筆，"
        f"最新 {res['meta']['last']} 突破 {len(today)} 檔、跌深反彈 {len(rb)} 檔")


if __name__ == "__main__":
    main()
