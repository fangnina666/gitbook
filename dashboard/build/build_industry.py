#!/usr/bin/env python3
"""產生 dashboard/data/industry.json（產業鏈頁面用）。

來源：
  build/industry_chains.py        手動整理的產業鏈與個股介紹
  ../data/raw/closes/*.json        台股收盤價（build_data.py 的快取）
  ../data/raw/us/closes.json       美股收盤價（build_picks.py 的快取；--fetch-us 時補抓缺的 ticker）
  ../data/meta.json                台股名稱與產業別

用法：python dashboard/build/build_industry.py [--fetch-us]
"""
import argparse
import json
import math
import re
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from industry_chains import CHAINS, STOCKS  # noqa: E402
from industry_groups import US as US_GROUPS  # noqa: E402

DAYS = 260  # 每檔保留約一年的收盤價


def is_tw(c: str) -> bool:
    return bool(re.fullmatch(r"\d{4}", c))


def r(x):
    if x is None or not isinstance(x, (int, float)) or math.isnan(x) or x <= 0:
        return None
    return float(f"{x:.5g}")


def check():
    errs = []
    used = set()
    for ch in CHAINS:
        for sg in ch["segs"]:
            for nd in sg["nodes"]:
                for it in nd["items"]:
                    c = it[0] if isinstance(it, (tuple, list)) else it
                    used.add(c)
                    if c not in STOCKS:
                        errs.append(f"{ch['id']} / {nd['name']}: {c} 不在 STOCKS")
    if errs:
        raise SystemExit("產業鏈資料有誤：\n  " + "\n  ".join(errs))
    unused = sorted(set(STOCKS) - used)
    if unused:
        print(f"ℹ️ STOCKS 有 {len(unused)} 檔沒放進任何產業鏈：{', '.join(unused)}")
    return used


def tw_prices(data: Path):
    closes = {}
    for f in sorted((data / "raw/closes").glob("*.json")):
        closes.update(json.loads(f.read_text(encoding="utf-8")))
    dates = sorted(d for d, v in closes.items() if len(v) > 500)[-DAYS:]
    bench_key = "TAIEX" if sum(1 for d in dates if closes[d].get("TAIEX")) > len(dates) * 0.8 else "0050"
    return dates, closes, bench_key


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", default=str(HERE.parent / "data"))
    ap.add_argument("--fetch-us", action="store_true", help="用 yfinance 補抓美股收盤價")
    a = ap.parse_args()
    data = Path(a.data)
    used = check()

    us_path = data / "raw/us/closes.json"
    us_codes = sorted(c for c in used if not is_tw(c))
    if a.fetch_us:
        from build_picks import fetch_us
        start = (datetime.now(timezone.utc) - timedelta(days=400)).strftime("%Y%m%d")
        fetch_us(us_path, set(us_codes) | {c for v in US_GROUPS.values() for c in v.split()}, start)   # 產業輪動的美股族群一起抓

    meta = json.loads((data / "meta.json").read_text(encoding="utf-8"))
    names = meta.get("names", {})

    tw_dates, tw_closes, tw_bench_key = tw_prices(data)
    us_s = json.loads(us_path.read_text(encoding="utf-8")).get("s", {}) if us_path.exists() else {}
    spy = us_s.get("SPY", {})
    us_dates = sorted(spy)[-DAYS:]

    stocks, missing = {}, []
    for c in sorted(used):
        n, intro = STOCKS[c]
        if is_tw(c):
            px = [r(tw_closes[d].get(c)) for d in tw_dates]
            info = names.get(c) or []
            o = {"n": n, "m": "tw", "d": intro, "ind": info[1] if len(info) > 1 else "", "mk": info[2] if len(info) > 2 else ""}
        else:
            ser = us_s.get(c, {})
            px = [r(ser.get(d)) for d in us_dates]
            o = {"n": n, "m": "us", "d": intro}
        if sum(1 for x in px if x) < 5:
            missing.append(c)
            px = []
        o["px"] = px
        stocks[c] = o

    chains = []
    for ch in CHAINS:
        segs = []
        for sg in ch["segs"]:
            nodes = []
            for nd in sg["nodes"]:
                items = [{"c": it[0], "note": it[1]} if isinstance(it, (tuple, list)) else {"c": it} for it in nd["items"]]
                nodes.append({"name": nd["name"], "items": items})
            segs.append({"name": sg["name"], "sub": sg.get("sub", ""), "nodes": nodes})
        chains.append({"id": ch["id"], "name": ch["name"], "icon": ch.get("icon", ""), "desc": ch["desc"], "segs": segs})

    out = {
        "updated": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "tw": {"dates": tw_dates, "bench": [r(tw_closes[d].get(tw_bench_key)) for d in tw_dates],
               "bench_name": "加權指數" if tw_bench_key == "TAIEX" else "0050"},
        "us": {"dates": us_dates, "bench": [r(spy.get(d)) for d in us_dates], "bench_name": "S&P 500（SPY）"},
        "stocks": stocks,
        "chains": chains,
    }
    dst = data / "industry.json"
    dst.write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    ntw = sum(1 for s in stocks.values() if s["m"] == "tw")
    print(f"✅ {dst}：{len(chains)} 條產業鏈，台股 {ntw} 檔、美股 {len(stocks) - ntw} 檔，{dst.stat().st_size / 1024:.0f} KB")
    print(f"   台股 {tw_dates[0]}~{tw_dates[-1]}，美股 {us_dates[0] if us_dates else '-'}~{us_dates[-1] if us_dates else '-'}")
    if missing:
        print(f"⚠️ 沒有收盤價（{len(missing)} 檔，頁面只顯示介紹）：{', '.join(missing)}")


if __name__ == "__main__":
    main()
