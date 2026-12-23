#!/usr/bin/env python3
"""大戶持股與季財報 → dashboard/data/fund/{meta,1..9}.json，個股分析頁點開時才載入。

只做顯示，不影響任何選股名單或回測。資料由 stock_legal_info 的 fundamentals_pipeline.py 產生。
用法：python dashboard/build/build_fundamentals.py --src _src/stock_legal_info
"""
import argparse
import json
import math
import sys
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path

WEEKS, QUARTERS = 52, 8
OUT = Path(__file__).resolve().parents[1] / "data/fund"


def r(x, n=2):
    return None if x is None or not math.isfinite(x) else round(float(x), n) + 0.0


def ratio(a, b):
    return r(a / b * 100, 1) if math.isfinite(a) and math.isfinite(b) and b > 0 else None


def yoy(now, old):
    """去年同季 ≤ 0（虧損）時成長率沒有意義，回傳 None"""
    return r((now / old - 1) * 100, 1) if math.isfinite(now) and math.isfinite(old) and old > 0 else None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", required=True, type=Path, help="stock_legal_info 目錄")
    a = ap.parse_args()
    sys.path.insert(0, str(a.src.resolve()))
    import fundamentals_pipeline as F
    F.HOLDERS_DIR = a.src / "data/fundamentals/holders"
    F.FIN_DIR = a.src / "data/fundamentals/financials"

    stocks = defaultdict(lambda: {"h": [], "q": []})
    H, Q = F.load_holders(), F.load_quarterly()
    # 網站只有上市、上櫃股票的個股頁，集保資料裡的興櫃與未上市不輸出
    names = json.loads((OUT.parent / "meta.json").read_text(encoding="utf-8"))["names"]
    if len(H):
        H = H[H["ticker"].isin(names)]
    if len(Q):
        Q = Q[Q["ticker"].isin(names)]
    if H.empty and Q.empty:
        raise SystemExit("沒有大戶持股也沒有季財報資料")

    weeks = sorted(H["date"].unique())[-WEEKS:] if len(H) else []
    for x in H[H["date"].isin(weeks)].sort_values("date").itertuples() if len(H) else []:
        # [週索引, 千張大戶%, 400 張以上%, 10 張以下%, 千張大戶人數, 總股東數]
        stocks[x.ticker]["h"].append([weeks.index(x.date), r(x.big1000_pct), r(x.big400_pct), r(x.small10_pct),
                                      r(x.big1000_n, 0), r(x.holders, 0)])

    quarters = sorted(Q["quarter"].unique())[-QUARTERS:] if len(Q) else []
    by = {(x.ticker, x.quarter): x for x in Q.itertuples()} if len(Q) else {}
    for (c, q), x in sorted(by.items()):
        if q not in quarters:
            continue
        old = by.get((c, f"{int(q[:4]) - 1}{q[4:]}"))
        nan = float("nan")
        net = x.net_parent if math.isfinite(x.net_parent) else x.net
        o_net = nan if old is None else old.net_parent if math.isfinite(old.net_parent) else old.net
        row = [quarters.index(q), r(x.rev / 1e5), yoy(x.rev, old.rev if old else nan), ratio(x.gross, x.rev),
               ratio(x.op, x.rev), r(net / 1e5), yoy(net, o_net), r(x.eps)]
        # [季索引, 營收(億), 營收年增%, 毛利率%, 營益率%, 母公司淨利(億), 淨利年增%, EPS]
        if any(v is not None for v in row[1:]):
            stocks[c]["q"].append(row)

    OUT.mkdir(parents=True, exist_ok=True)
    dump = lambda p, o: p.write_text(json.dumps(o, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")  # noqa: E731
    parts = defaultdict(dict)
    for c in sorted(stocks):
        parts[c[0]][c] = stocks[c]
    for k, v in parts.items():
        dump(OUT / f"{k}.json", v)
    meta = {"weeks": weeks, "quarters": quarters, "n": len(stocks)}
    p = OUT / "meta.json"
    old = json.loads(p.read_text(encoding="utf-8")) if p.exists() else {}
    if {k: old.get(k) for k in meta} != meta:   # 沒有新資料時不改時間，避免空的 commit
        dump(p, {**meta, "updated": datetime.now(timezone.utc).isoformat(timespec="seconds")})
    print(f"✅ {len(stocks)} 檔；大戶持股 {len(weeks)} 週；季財報 {quarters}")


if __name__ == "__main__":
    main()
