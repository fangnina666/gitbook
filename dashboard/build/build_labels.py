#!/usr/bin/env python3
"""個股籌碼標籤：把電腦版 StockScope 的三種籌碼訊號算成標籤，輸出 dashboard/data/labels.json。

只給精選名單與個股分析當參考，不影響任何名單的篩選或排序：回測裡拿這些訊號再篩一次精選名單，
沒有一種能穩定提高報酬。

  融資減＋法人買  近 5 個交易日融資餘額減 5% 以上（原本至少 300 張），同期外資＋投信買超 0.5 億元以上
  跟單分點買超    「跟單有利分點」當天合計淨買超 1,000 萬元以上。
                 跟單有利：近 180 天淨買超 ≥100 張至少 50 次，隔天收盤跟進、抱 5 日平均贏大盤 ≥1%，且不是隔日沖分點
  低於外資／投信成本  近 20 日仍在買超，但收盤價低於推估的平均成本（累計買賣超最低點之後，用收盤價加權攤平）

每一種標籤用自己資料到齊的最新一天，日期寫在 meta.asof。電腦版的分點範圍、均價算法略有不同，兩邊不會完全一樣。
"""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
from concurrent.futures import ProcessPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path

import numpy as np
import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parent))
import build_picks as V1  # noqa: E402  只借用讀檔函式

HERE = Path(__file__).resolve().parent
log = V1.log

# 融資減＋法人買
MB_DAYS, MB_MIN, MB_DROP, MB_INST = 5, 300, -0.05, 0.5e8
# 跟單分點
BROKER_DAYS = 130            # 需要幾個交易日的分點資料：180 個日曆天約 122 個交易日，加上緩衝
FOLLOW_CAL, FOLLOW_N, FOLLOW_EXC, FOLLOW_H, FOLLOW_LOTS = 180, 50, 0.01, 5, 100
FOLLOW_AMT = 1e7
# 隔日沖（同電腦版 flip_branch.py）：近 60 日在漲停股單日買超 ≥3,000 萬至少 20 次，7 成以上隔天倒出 7 成
FLIP_DAYS, FLIP_AMT, FLIP_N, FLIP_RATE = 60, 3e7, 20, 0.7
FLIP_PR, FLIP_PR_DAYS, FLIP_PR_LOTS = 0.9, 120, 5000   # 買超後兩日內倒出的比例排前 10% 的分點也排除
# 法人成本
COST_WINDOW, COST_MIN_DAYS, COST_MIN_VALUE, COST_MIN_PCT = 245, 5, 1e8, 0.003


# ---------------------------------------------------------------- 讀檔
def load_flows(data: Path, px: V1.Prices):
    """(外資, 投信)：DataFrame[日期 × 代號]，單位股；沒有資料的日子是 NaN。"""
    out = ({}, {})
    for f in sorted((data / "m").glob("*.json")):
        j = json.loads(f.read_text(encoding="utf-8"))
        for c, a in j["s"].items():
            if c in px.ff:
                for o, v in zip(out, (a[1], a[2])):
                    o.setdefault(c, {}).update((d, x) for d, x in zip(j["dates"], v) if x is not None)
    return tuple(pd.DataFrame(o).reindex(px.dates) * 1000 for o in out)


def load_margin(extra: Path, days: list[str]):
    """融資餘額（張）：DataFrame[日期 × 代號]，只含抓得到的日子。"""
    out = {}
    for d in days:
        p = extra / f"daily/margin/{d[:4]}/{d[4:6]}/margin_{d}.parquet"
        if p.exists():
            out[d] = pd.read_parquet(p, columns=["ticker", "margin_bal"]).drop_duplicates("ticker").set_index("ticker").margin_bal
    return pd.DataFrame(out).T


def load_shares(extra: Path):
    """發行股數：最新一份外資持股檔。"""
    files = sorted((extra / "daily/qfii").glob("*/*/*.parquet"))
    if not files:
        return {}
    return pd.read_parquet(files[-1], columns=["ticker", "shares_out"]).drop_duplicates("ticker").set_index("ticker").shares_out.to_dict()


def parse_broker(xlsx: Path) -> pd.DataFrame:
    x = pd.read_excel(xlsx, engine="calamine", dtype={"股票代號": str},
                      usecols=["資料日期", "股票代號", "子券商名稱", "買入張數", "賣出張數"])
    x.columns = [{"資料日期": "d", "股票代號": "c", "子券商名稱": "b", "買入張數": "buy", "賣出張數": "sell"}[k] for k in x.columns]
    x["c"] = x.c.astype(str).str.strip()
    x = x[x.c.str.fullmatch(r"[1-9]\d{3}")]
    x["d"] = x.d.astype(str).str.replace("-", "").str[:8]
    for k in ("buy", "sell"):
        x[k] = pd.to_numeric(x[k], errors="coerce").fillna(0).astype("int32")
    return x.groupby(["d", "c", "b"], as_index=False)[["buy", "sell"]].sum()


def _update_one(args):
    repo, name, out = args
    tmp = out.with_suffix(".xlsx")
    try:
        with open(tmp, "wb") as f:
            subprocess.run(["git", "-C", str(repo), "show", f"HEAD:reports/{name}"], stdout=f, check=True)
        parse_broker(tmp).to_parquet(out, index=False)
    finally:
        tmp.unlink(missing_ok=True)


def load_broker(repo: Path, cache: Path, days: list[str]):
    """分點每日買賣（張）。repo 是 stock_daily（可以沒有 checkout），解析過的日子存在 cache，只補新的。"""
    ls = subprocess.run(["git", "-C", str(repo), "-c", "core.quotepath=off", "ls-tree", "--name-only", "HEAD", "reports/"],
                        capture_output=True, text=True, check=True).stdout.splitlines()
    names = {p[-13:-5]: p.split("/", 1)[1] for p in ls if p.startswith("reports/券商分點買賣超明細_") and p.endswith(".xlsx")}
    want = [d for d in sorted(names) if d >= days[-BROKER_DAYS:][0]]
    cache.mkdir(parents=True, exist_ok=True)
    todo = [(repo, names[d], cache / f"{d}.parquet") for d in want if not (cache / f"{d}.parquet").exists()]
    log(f"分點：需要 {len(want)} 天，新解析 {len(todo)} 天")
    with ProcessPoolExecutor() as ex:
        list(ex.map(_update_one, todo))
    for p in cache.glob("*.parquet"):          # 太舊的刪掉，快取才不會一直變大
        if p.stem < want[0]:
            p.unlink()
    x = pd.concat([pd.read_parquet(cache / f"{d}.parquet") for d in want], ignore_index=True)
    # 有些檔案內容重複收錄同一個資料日，只留一份
    return x[x.d.isin(days)].drop_duplicates(["d", "c", "b"], keep="last").reset_index(drop=True)


# ---------------------------------------------------------------- 三種標籤
def margin_out(px, close, inst, mb):
    """融資減＋法人買。回傳 (資料日, {代號: [融資增減 %, 法人買超 億]})。"""
    both = [d for d in mb.index if inst.loc[d].notna().any()]
    if not both:
        return None, {}
    d1 = both[-1]
    i = px.idx[d1]
    d0 = px.dates[i - MB_DAYS]
    if d0 not in mb.index:
        return None, {}
    a, b = mb.loc[d0], mb.loc[d1]
    chg = b / a.where(a >= MB_MIN) - 1
    amt = inst.iloc[i - MB_DAYS + 1:i + 1].sum() * close.iloc[i]
    return d1, {c: [round(float(chg[c]) * 100, 1), round(float(amt[c]) / 1e8, 1)]
                for c in amt.index.intersection(chg.index) if chg[c] <= MB_DROP and amt[c] > MB_INST}


def follow_buy(px, close, br):
    """跟單分點買超。回傳 (資料日, {代號: [金額 億, 買超分點數]}, 有利分點數)。"""
    br = br[br.c.isin(close.columns)].copy()
    br["net"] = (br.buy - br.sell).astype("int64")
    di = br.d.map(px.idx).to_numpy()
    ci = br.c.map({c: i for i, c in enumerate(close.columns)}).to_numpy()
    M, B = close.to_numpy(), px.bench
    br["i"], br["px"] = di, M[di, ci]
    chg = M[di, ci] / M[np.maximum(di - 1, 0), ci] - 1
    last = int(di.max())
    d1 = px.dates[last]
    key = ["b", "c", "i"]
    nxt = lambda k: br[key[:2]].assign(i=br.i + k).merge(br[key + ["net"]], on=key, how="left").net.fillna(0).to_numpy()
    n1, n2 = nxt(1), nxt(2)

    # 隔日沖分點
    ev = (br.net > 0) & (chg >= 0.095) & (chg <= 0.105) & (br.net * br.px * 1000 >= FLIP_AMT) & (br.i < last) & (br.i > last - FLIP_DAYS)
    f = pd.DataFrame({"b": br.b[ev], "f": np.maximum(-n1[ev], 0) / br.net[ev] >= FLIP_RATE}).groupby("b").f.agg(["size", "mean"])
    flip = set(f.index[(f["size"] >= FLIP_N) & (f["mean"] >= FLIP_RATE)])
    recent = br.i > last - FLIP_PR_DAYS
    big = br[recent].groupby("b").buy.sum()
    buy = recent & (br.i <= last - 2) & (br.net >= 50)
    sold = pd.Series(np.minimum(np.maximum(-n1, 0) + np.maximum(-n2, 0), br.net), index=br.index)[buy].groupby(br.b[buy]).sum()
    rate = (sold / br.net[buy].groupby(br.b[buy]).sum())[lambda s: big.reindex(s.index) >= FLIP_PR_LOTS].rank(pct=True)
    flip |= set(rate.index[rate >= FLIP_PR])

    # 跟單有利分點：只用已經出場的事件
    since = (datetime.strptime(d1, "%Y%m%d") - timedelta(days=FOLLOW_CAL)).strftime("%Y%m%d")
    e = br[(br.net >= FOLLOW_LOTS) & (br.i + 1 + FOLLOW_H <= last) & (br.d >= since)]
    i, c = e.i.to_numpy() + 1, e.c.map({c: i for i, c in enumerate(close.columns)}).to_numpy()
    exc = pd.Series(M[i + FOLLOW_H, c] / M[i, c] - B[i + FOLLOW_H] / B[i], index=e.index)
    s = exc.groupby(e.b).agg(["count", "mean"])
    good = set(s.index[(s["count"] >= FOLLOW_N) & (s["mean"] >= FOLLOW_EXC)]) & set(rate.index) - flip

    t = br[(br.i == last) & br.b.isin(good)]
    g = t.groupby("c").agg(net=("net", "sum"), n=("net", lambda v: int((v > 0).sum())), px=("px", "first"))
    g["amt"] = g.net * g.px * 1000
    return d1, {c: [round(r.amt / 1e8, 2), int(r.n)] for c, r in g[g.amt >= FOLLOW_AMT].iterrows()}, len(good)


def avg_cost(net, px, adj):
    """平均成本法：從累計買賣超最低點之後開始累積部位。回傳 (部位, 成本, 買進天數) 或 None。"""
    pos = cost = 0.0
    days = 0
    for t in range(int(np.argmin(np.r_[0, np.cumsum(net)])), len(net)):
        if pos > 0 and adj[t] != 1:
            cost *= adj[t]
            pos /= adj[t]
        if net[t] > 0:
            cost = (cost * pos + net[t] * px[t]) / (pos + net[t])
            pos += net[t]
            days += 1
        elif net[t] < 0 and pos > 0:
            pos += net[t]
            if pos <= 0:
                pos, cost, days = 0.0, 0.0, 0
    return (pos, cost, days) if pos > 0 and cost > 0 else None


def below_cost(px, close, flow, adj, shares):
    """收盤低於法人推估成本、近 20 日仍買超。回傳 (資料日, {代號: [成本, 現價離成本 %]})。"""
    d1 = flow.index[flow.notna().any(axis=1)][-1]
    i = px.idx[d1]
    lo = max(0, i - COST_WINDOW + 1)
    F, P, A = (z.iloc[lo:i + 1] for z in (flow.fillna(0), close, adj))
    n20 = F.iloc[-20:].sum()
    out = {}
    for c in n20.index[n20 > 0]:
        p = P[c].to_numpy()
        ok = np.isfinite(p)
        if c not in shares or ok.sum() < 20 or not ok[-1]:
            continue
        r = avg_cost(F[c].to_numpy()[ok], p[ok], A[c].to_numpy()[ok])
        if not r or r[2] < COST_MIN_DAYS or p[-1] >= r[1] or r[0] * p[-1] < COST_MIN_VALUE or r[0] < COST_MIN_PCT * shares[c]:
            continue
        out[c] = [round(r[1], 2), round((p[-1] / r[1] - 1) * 100, 1)]
    return d1, out


def build(data: Path, extra: Path, repo: Path, cache: Path):
    px = V1.load_tw_prices(data)
    close = pd.DataFrame(px.ff, index=px.dates)
    foreign, trust = (f.reindex(columns=close.columns) for f in load_flows(data, px))
    ex = pd.read_csv(data / "raw/exright.csv", dtype={"date": str, "ticker": str}).drop_duplicates(["date", "ticker"])
    adj = ex.pivot(index="date", columns="ticker", values="ratio").reindex(index=px.dates, columns=close.columns).fillna(1.0)
    shares = load_shares(extra)

    asof, L = {}, {}

    def put(key, d, rows):
        asof[key] = d
        for c, v in rows.items():
            L.setdefault(c, {})[key] = v

    put("clean", *margin_out(px, close, foreign.add(trust, fill_value=0), load_margin(extra, px.dates[-20:])))
    put("fcost", *below_cost(px, close, foreign, adj, shares))
    put("tcost", *below_cost(px, close, trust, adj, shares))
    d, rows, n = follow_buy(px, close, load_broker(repo, cache, px.dates))
    put("follow", d, rows)
    return {"meta": {"updated": datetime.now(timezone.utc).isoformat(timespec="seconds"), "asof": asof, "n_follow": n},
            "s": dict(sorted(L.items()))}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", type=Path, default=HERE.parent / "data")
    ap.add_argument("--extra", type=Path, required=True, help="stock_legal_info 的 data/extra")
    ap.add_argument("--broker-repo", type=Path, required=True, help="stock_daily 的 git 目錄")
    ap.add_argument("--cache", type=Path, required=True, help="解析過的分點資料放這裡")
    a = ap.parse_args()
    res = build(a.data, a.extra, a.broker_repo, a.cache)
    out = a.data / "labels.json"
    out.write_text(json.dumps(res, ensure_ascii=False, separators=(",", ":"), allow_nan=False), encoding="utf-8")
    log(f"✅ {out}：{res['meta']['asof']}，" + "、".join(f"{k} {sum(k in v for v in res['s'].values())} 檔" for k in res["meta"]["asof"]))


if __name__ == "__main__":
    main()
