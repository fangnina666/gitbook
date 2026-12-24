#!/usr/bin/env python3
"""個股因子分數 → dashboard/data/factors.json（最新一天，給網頁）與 data/factors/YYYYMMDD.csv.gz（每天一份，保留歷史）。

欄位和使用者的資料表 [BI].[dbo].[因子投資_個股因子近日分數] 相同，但原表沒有附公式，以下定義是自行推定的。
只供查詢，不影響任何選股名單或回測。

共同規則
- 範圍：上市＋上櫃 4 碼普通股（不含 ETF、存託憑證）。百分位是全市場排名，0～100，越高代表該因子越好。
- 綜合百分位：底下各項百分位等權平均，再在全市場重排一次。缺太多項的不給分（MIN_ITEMS）。
- 均線、MTM：收盤價遇減資、變更面額、除權會調整，純現金除息不調整（和一般看盤軟體相同）。波動率則連除息也還原。
- 財報一律用近四季合計（TTM），單位千元；每檔用自己最新一季。
各欄公式見 FORMULA（網頁說明也讀這一份）。

用法：python dashboard/build/build_factors.py --src _src/stock_legal_info [--dates 20261222,20261223] [--offline]
"""
from __future__ import annotations

import argparse
import io
import json
import re
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

import numpy as np
import pandas as pd

DATA = Path(__file__).resolve().parents[1] / "data"
HIST = DATA / "factors"
EVENTS = DATA / "raw/exright.csv"
TPE = timezone(timedelta(hours=8))
FIRST = "20261130"      # 成交量從 2026/11/2 才有、第三季財報 11/29 才全部到期，再早就會用到當時看不到的資料
CATCH_UP = 5            # 每次執行順便補最近幾個交易日漏掉的
LARGE, MID = 50, 150    # 市值排名：1～50 大型、51～150 中型、其餘小型
MIN_ITEMS = {"動能": 2, "低波": 2, "價值": 2, "品質": 2, "成長": 2}
FINANCE = ("金融", "保險", "銀行", "證券")

FORMULA = {
    "市值分類": "市值排名第 1～50 名為大型，51～150 名為中型，其餘為小型",
    "月線上下": "收盤價與 MA20 比；季線用 MA60，年線用 MA240",
    "近20日均成交張數": "近 20 個交易日平均成交量",
    "MTM20": "收盤價 − 20 個交易日前收盤價（元）；MTM60 同理",
    "動能_BIAS20": "（收盤價 − MA20）÷ MA20，%",
    "動能_MTM60/MA60": "MTM60 ÷ MA60，%",
    "低波_近20日百分位": "近 20 日每日報酬率的標準差，波動越小百分位越高；60、240 日同理",
    "市值百分位": "市值越大百分位越高",
    "價值_PER": "交易所公布的本益比，越低百分位越高；虧損沒有本益比，排在最後",
    "價值_PBR": "交易所公布的股價淨值比，越低百分位越高",
    "品質_ROE": "近四季歸屬母公司淨利 ÷ 期初期末平均母公司權益，%",
    "品質_ROIC": "近四季營業利益 ×（1 − 有效稅率）÷（權益 + 非流動負債），%。彙總報表沒有列出有息負債，用非流動負債近似；金融業不計算",
    "品質_營業現金流量比率": "近四季營業活動現金流量 ÷ 流動負債，%；金融業不計算",
    "品質_負債權益比": "負債總額 ÷ 權益總額，%，越低百分位越高；金融業只列數字、不排名",
    "品質_Earnings_CV百分位": "近 12 季單季淨利的標準差 ÷ 平均值，越穩定百分位越高；平均虧損的排在最後，不到 8 季不計算",
    "股利_殖利率": "交易所公布的殖利率，%，越高百分位越高",
    "成長_近1年營收成長率": "近 12 個月營收合計，和前一年同期比，%",
    "成長_近3年營收成長率": "近四季營收，和 3 年前的四季比的累計成長，%",
    "成長_近3年盈餘成長率": "近四季淨利，和 3 年前的四季比的累計成長，%；3 年前虧損的不計算",
    "成長_IGR": "內部成長率 = ROA × 盈餘保留率 ÷（1 − ROA × 盈餘保留率），%。股利用殖利率 × 市值推算",
}
COLS = """日期 股票代號 股票代號名 市值分類 市值_億 月線上下 季線上下 年線上下 近20日均成交張數 收盤價 MA20 MA60 MA240 MTM20 MTM60
綜合動能百分位 動能_BIAS20 動能_BIAS20百分位 動能_MTM60/MA60 動能_MTM60/MA60百分位
綜合低波百分位 低波_近20日百分位 低波_近60日百分位 低波_近240日百分位 市值百分位
綜合價值百分位 價值_PER 價值_PER百分位 價值_PBR 價值_PBR百分位
綜合品質百分位 品質_ROE 品質_ROE百分位 品質_ROIC 品質_ROIC百分位 品質_營業現金流量比率 品質_營業現金流量比率百分位
品質_負債權益比 品質_負債權益比百分位 品質_Earnings_CV百分位 股利_殖利率 股利百分位
綜合成長百分位 成長_近1年營收成長率 成長_近1年營收成長率百分位 成長_近3年營收成長率 成長_近3年營收成長率百分位
成長_近3年盈餘成長率 成長_近3年盈餘成長率百分位 成長_IGR 成長_IGR百分位 資料修改時間""".split()
TEXT = {"日期", "股票代號", "股票代號名", "市值分類", "月線上下", "季線上下", "年線上下", "資料修改時間"}


# ------------------------------------------------------------ 除權息、減資、變更面額
TWSE, TPEX = "https://www.twse.com.tw/rwd/zh/", "https://www.tpex.org.tw/www/zh-tw/bulletin/"
SOURCES = {   # 名稱: (網址, 參數日期格式, 類型)。欄位都是 日期, 代號, 名稱, 前收盤, 參考價, …
    "上市除權息": (TWSE + "exRight/TWT49U", "%Y%m%d", 6),
    "上市減資": (TWSE + "reducation/TWTAUU", "%Y%m%d", None),
    "上市變更面額": (TWSE + "change/TWTB8U", "%Y%m%d", None),
    "上櫃除權息": (TPEX + "exDailyQ", "%Y/%m/%d", 8),
    "上櫃減資": (TPEX + "revivt", "%Y/%m/%d", None),
    "上櫃變更面額": (TPEX + "pvChgRslt", "%Y/%m/%d", None),
}


def fetch_events(d0: datetime, d1: datetime) -> tuple[pd.DataFrame, list[str]]:
    import requests
    out, errs = [], []
    for name, (url, f, kind) in SOURCES.items():
        for k in range(3):
            try:
                r = requests.get(url, params={"startDate": d0.strftime(f), "endDate": d1.strftime(f), "response": "json"},
                                 headers={"User-Agent": "Mozilla/5.0"}, timeout=60)
                r.raise_for_status()
                j = r.json()
                rows = (j["tables"][0] if j.get("tables") else j).get("data") or []
                break
            except Exception as e:
                rows, err = None, e
                time.sleep(5 * (k + 1))
        if rows is None:
            errs.append(name)
            print(f"⚠️ {name} 抓取失敗：{err}")
            continue
        for x in rows:
            y, m, d = re.fullmatch(r"(\d{3})\D?(\d{2})\D?(\d{2})\D?", str(x[0]).strip()).groups()
            code, prev, ref = str(x[1]).strip(), _f(x[3]), _f(x[4])
            if re.fullmatch(r"\d{4}", code) and prev > 0 and ref > 0:
                cash = kind is not None and "權" not in str(x[kind])   # 純現金除息
                out.append((f"{int(y) + 1911}{m}{d}", code, name, round(ref / prev, 8), int(cash)))
        time.sleep(2)
    return pd.DataFrame(out, columns=["date", "ticker", "source", "ratio", "cash"]), errs


def _f(s) -> float:
    try:
        return float(str(s).replace(",", ""))
    except ValueError:
        return float("nan")


def load_events(first: str, offline: bool) -> pd.DataFrame:
    old = pd.read_csv(EVENTS, dtype={"date": str, "ticker": str}) if EVENTS.exists() else None
    if offline and old is not None:
        return old
    now = datetime.now(TPE).replace(tzinfo=None)
    start = datetime.strptime(first, "%Y%m%d") if old is None else now - timedelta(days=45)
    new, errs = fetch_events(start, now)
    if errs and old is None:
        raise SystemExit(f"第一次建立除權息資料必須抓齊：{errs}")
    ev = (new if old is None else pd.concat([old, new])).drop_duplicates(["date", "ticker", "source"], keep="last")
    ev = ev.sort_values(["date", "ticker", "source"]).reset_index(drop=True)
    ev.to_csv(EVENTS, index=False)
    return ev


def adjust(P: pd.DataFrame, ev: pd.DataFrame) -> pd.DataFrame:
    """事件日之前的價格乘上 參考價 ÷ 前收盤"""
    # 先調整再補停牌日，否則恢復買賣前補進來的舊價格會沒調整到
    M, row, col = np.ones(P.shape), {d: i for i, d in enumerate(P.index)}, {c: i for i, c in enumerate(P.columns)}
    for d, c, k in ev[["date", "ticker", "ratio"]].itertuples(index=False):
        i = row.get(d, P.index.searchsorted(d))
        if c in col and i < len(P):
            M[:i, col[c]] *= k
    return (P * M).ffill()


# ------------------------------------------------------------ 財報
def shift_q(q: str, n: int) -> str:
    i = int(q[:4]) * 4 + int(q[5]) - 1 + n
    return f"{i // 4}Q{i % 4 + 1}"


def load_stmt(src: Path, kind: str) -> pd.DataFrame:
    fs = sorted((src / f"data/fundamentals/{kind}").glob(f"{kind}_*.parquet"))
    return pd.concat([pd.read_parquet(p) for p in fs], ignore_index=True)


def wide(df: pd.DataFrame, k: str) -> pd.DataFrame:
    return df.pivot(index="ticker", columns="quarter", values=k)


def at(W: pd.DataFrame, q: pd.Series, n: int = 0) -> pd.Series:
    """每檔取自己那一季（往後移 n 季）的值"""
    m = W.stack()
    ix = pd.MultiIndex.from_arrays([q.index, [shift_q(x, n) for x in q]])
    return pd.Series(m.reindex(ix).values, index=q.index, dtype=float)


def ttm(C: pd.DataFrame, q: pd.Series, n: int = 0) -> pd.Series:
    """年初累計 → 近四季：本期累計 + 去年全年 − 去年同期累計"""
    q = q.map(lambda x: shift_q(x, n))
    q4 = q.map(lambda x: f"{int(x[:4]) - 1}Q4")
    return at(C, q).where(q.str.endswith("Q4"), at(C, q) + at(C, q4) - at(C, q, -4))


def single(C: pd.DataFrame, q: pd.Series, n: int) -> pd.Series:
    q = q.map(lambda x: shift_q(x, n))
    return at(C, q).where(q.str.endswith("Q1"), at(C, q) - at(C, q, -1))


def fundamentals(src: Path) -> pd.DataFrame:
    F, B, K = (load_stmt(src, k) for k in ("financials", "balance", "cashflow"))
    F["ni"] = F["net_parent"].where(F["net_parent"].notna(), F["net"])
    B["eq_p"] = B["equity_parent"].where(B["equity_parent"].notna(), B["equity"])
    q = F.groupby("ticker")["quarter"].max()
    out = pd.DataFrame({"q": q})
    NI = wide(F, "ni")
    for k in ("rev", "op", "pretax", "net"):
        out[k] = ttm(wide(F, k), q)
    out["ni"], out["ni_3y"], out["rev_3y"] = ttm(NI, q), ttm(NI, q, -12), ttm(wide(F, "rev"), q, -12)
    for k in ("assets", "cur_liab", "noncur_liab", "liab", "equity", "eq_p"):
        out[k] = at(wide(B, k), q)
    out["eq_p0"] = at(wide(B, "eq_p"), q, -4)
    out["ocf"] = ttm(wide(K, "ocf"), q)
    S = pd.concat([single(NI, q, -i) for i in range(12)], axis=1)
    n, mean = S.notna().sum(axis=1), S.mean(axis=1)
    out["cv"] = (S.std(axis=1) / mean).where(mean > 0, np.inf).where(n >= 8)
    return out


def revenue_1y(src: Path, d: str) -> pd.Series:
    """近 12 個月營收年增；月營收在次月 10 日公布截止，之後才採用"""
    m = pd.Period(f"{d[:4]}-{d[4:6]}", "M") - (1 if int(d[6:]) > 10 else 2)
    yms = [(m - i).strftime("%Y%m") for i in range(12)]
    R = pd.concat([pd.read_parquet(src / f"data/extra/monthly_revenue/revenue_{x}.parquet", columns=["ticker", "rev", "rev_last_year"]) for x in yms])
    g = R.dropna().groupby("ticker").agg(a=("rev", "sum"), b=("rev_last_year", "sum"), n=("rev", "size"))
    return ((g["a"] / g["b"] - 1) * 100).where((g["n"] == 12) & (g["b"] > 0))


# ------------------------------------------------------------ 分數
def rank(s: pd.Series, high_good: bool = True) -> pd.Series:
    """百分位 0～100，越高越好，同值取平均"""
    r = s.rank(ascending=high_good)
    return (r - 1) / (r.notna().sum() - 1) * 100


def build_day(d: str, src: Path, P: pd.DataFrame, ev: pd.DataFrame, V: pd.DataFrame, F: pd.DataFrame, now: str) -> pd.DataFrame:
    path = lambda k: src / f"data/extra/daily/{k}/{d[:4]}/{d[4:6]}/{k}_{d}.parquet"  # noqa: E731
    X = pd.read_parquet(path("price")).set_index("ticker")
    ind = pd.read_parquet(src / "data/extra/industry.parquet").set_index("ticker")["industry"].reindex(X.index).fillna("")
    X = X[~ind.str.contains("存託憑證") & ~X["name"].str.contains("-DR")]
    fin = ind.reindex(X.index).str.contains("|".join(FINANCE))
    val = pd.read_parquet(path("valuation")).set_index("ticker").reindex(X.index)
    P = P.loc[:d].reindex(columns=X.index)
    ev = ev[ev["date"] <= d]
    A, T = adjust(P, ev[ev["cash"] == 0]), adjust(P, ev)
    r = T.pct_change(fill_method=None)
    c = A.iloc[-1]
    F = F.reindex(X.index)

    o = pd.DataFrame(index=X.index)
    o["日期"], o["股票代號"], o["股票代號名"] = f"{d[:4]}-{d[4:6]}-{d[6:]}", X.index, X["name"]
    cap = c * X["shares_out"].where(X["shares_out"] > 0)
    pos = cap.rank(ascending=False, method="first")
    o["市值分類"] = np.select([pos <= LARGE, pos <= MID, pos.notna()], ["大型", "中型", "小型"], None)
    o["市值_億"] = cap / 1e8
    o["近20日均成交張數"] = V.loc[:d].tail(20).reindex(columns=X.index).mean().where(P.notna().sum() >= 20) / 1000
    o["收盤價"] = c
    for n, name in ((20, "月線上下"), (60, "季線上下"), (240, "年線上下")):
        ma = o[f"MA{n}"] = A.tail(n).mean().where(A.tail(n).notna().sum() == n)
        o[name] = np.select([ma.isna(), c > ma, c < ma], [None, "上", "下"], "平")
    for n in (20, 60):
        o[f"MTM{n}"] = c - A.iloc[-n - 1]

    s = {}    # 欄名 → (數值, 越高越好)
    s["動能_BIAS20"] = (c / o["MA20"] - 1) * 100, True
    s["動能_MTM60/MA60"] = o["MTM60"] / o["MA60"] * 100, True
    for n in (20, 60, 240):
        z = r.tail(n)
        s[f"低波_近{n}日"] = z.std().where(z.notna().sum() == n), False
    pe, has = val["pe"].where(val["pe"] > 0), val["pb"].notna()
    s["價值_PER"] = pe.where(pe.notna() | ~has, np.inf), False
    s["價值_PBR"] = val["pb"].where(val["pb"] > 0), False
    s["品質_ROE"] = F["ni"] / ((F["eq_p"] + F["eq_p0"].fillna(F["eq_p"])) / 2).where(lambda x: x > 0) * 100, True
    tax = (1 - F["net"] / F["pretax"].where(F["pretax"] > 0)).clip(0, 0.4).fillna(0)
    ic = (F["equity"] + F["noncur_liab"]).where(lambda x: x > 0)
    s["品質_ROIC"] = (F["op"] * (1 - tax) / ic * 100).mask(fin), True
    s["品質_營業現金流量比率"] = (F["ocf"] / F["cur_liab"].where(F["cur_liab"] > 0) * 100).mask(fin), True
    de = F["liab"] / F["equity"].where(F["equity"] > 0) * 100
    s["品質_負債權益比"] = de.where(~(F["equity"] <= 0), np.inf), False
    s["品質_Earnings_CV"] = F["cv"], False
    s["成長_近1年營收成長率"] = revenue_1y(src, d).reindex(X.index), True
    s["成長_近3年營收成長率"] = (F["rev"] / F["rev_3y"].where(F["rev_3y"] > 0) - 1) * 100, True
    s["成長_近3年盈餘成長率"] = (F["ni"] / F["ni_3y"].where(F["ni_3y"] > 0) - 1) * 100, True
    keep = (F["ni"] - val["dividend_yield"].fillna(0) / 100 * cap / 1000) / F["assets"]
    s["成長_IGR"] = keep / (1 - keep) * 100, True
    for k, (v, hi) in s.items():
        o[k] = v.replace(np.inf, np.nan)
        o[f"{k}百分位"] = rank(v.mask(fin) if k == "品質_負債權益比" else v, hi)
    for g, need in MIN_ITEMS.items():
        items = o[[f"{k}百分位" for k in s if k.startswith(g + "_")]]
        o[f"綜合{g}百分位"] = rank(items.mean(axis=1).where(items.notna().sum(axis=1) >= need))
    o["市值百分位"] = rank(cap)
    o["股利_殖利率"] = val["dividend_yield"]
    o["股利百分位"] = rank(val["dividend_yield"])
    o["資料修改時間"] = now
    o = o[P.tail(20).notna().any() & c.notna()][COLS]
    num = [k for k in COLS if k not in TEXT]
    o[num] = o[num].astype(float).round(2)
    return o.sort_values("股票代號").reset_index(drop=True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", required=True, type=Path, help="stock_legal_info 目錄")
    ap.add_argument("--dates", help="指定日期（重算），逗號分隔")
    ap.add_argument("--offline", action="store_true", help="不更新除權息資料")
    a = ap.parse_args()
    daily = a.src / "data/extra/daily"
    have = {k: {p.stem[-8:]: p for p in daily.glob(f"{k}/*/*/*.parquet")} for k in ("price", "valuation")}
    days = sorted(d for d in have["price"] if d in have["valuation"] and d >= FIRST)
    todo = a.dates.split(",") if a.dates else sorted({days[-1], *(d for d in days[-CATCH_UP:] if not (HIST / f"{d}.csv.gz").exists())})
    if bad := set(todo) - set(days):
        raise SystemExit(f"沒有這些日期的股價或本益比：{sorted(bad)}")

    closes = {}
    for p in sorted((DATA / "raw/closes").glob("*.json")):
        closes.update(json.loads(p.read_text(encoding="utf-8")))
    P = pd.DataFrame.from_dict(closes, orient="index")
    px = {d: pd.read_parquet(p, columns=["ticker", "close", "volume"]).set_index("ticker") for d, p in sorted(have["price"].items())}
    Q = pd.DataFrame({d: x["close"] for d, x in px.items()}).T
    P = Q.combine_first(P).sort_index().astype(float)      # 有補充資料的日子以它為準
    V = pd.DataFrame({d: x["volume"] for d, x in px.items()}).T.sort_index()
    ev = load_events(P.index[0], a.offline)
    F = fundamentals(a.src)
    HIST.mkdir(parents=True, exist_ok=True)
    now = datetime.now(TPE).strftime("%Y-%m-%d %H:%M:%S")
    for d in todo:
        o = build_day(d, a.src, P, ev, V, F, now)
        if len(o) < 1500:
            raise SystemExit(f"{d} 只有 {len(o)} 檔，資料不完整")
        p = HIST / f"{d}.csv.gz"
        if p.exists() and pd.read_csv(p, dtype={"股票代號": str}).drop(columns="資料修改時間").equals(
                pd.read_csv(io.StringIO(o.to_csv(index=False)), dtype={"股票代號": str}).drop(columns="資料修改時間")):
            print(f"{d} 沒有變化")
            continue
        o.to_csv(p, index=False, encoding="utf-8-sig", compression={"method": "gzip", "mtime": 0})
        print(f"✅ {d}：{len(o)} 檔")
    last = max(p.name[:8] for p in HIST.glob("*.csv.gz"))
    o = pd.read_csv(HIST / f"{last}.csv.gz", dtype={"股票代號": str})
    q = F["q"].reindex(o["股票代號"]).mode()[0]
    rows = [[None if v is None or v != v else v for v in r] for r in o[COLS].astype(object).values.tolist()]
    (DATA / "factors.json").write_text(json.dumps(
        {"date": last, "quarter": q, "formula": FORMULA, "cols": COLS, "rows": rows}, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")


if __name__ == "__main__":
    sys.exit(main())
