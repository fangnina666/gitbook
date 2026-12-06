"""補抓長期歷史資料，給「新算法（權值股增強）」回測用。只寫到 dashboard/data/raw/hist/，不影響其他資料。

1. 股價：市值前 N 大（預設 400）台股 + 加權指數，yfinance 收盤價（只還原分割、不含股利，跟加權指數同口徑）與成交量
2. 法人：上市 T86、上櫃三大法人的「外資（不含自營）＋投信」買賣超股數，逐日抓（可中斷、下次接著抓）
3. 月營收：MOPS 月營收彙總表的年增率（借用 stock_legal_info 的 extra_data_pipeline）

用法：python dashboard/build/fetch_history.py --extra <stock_legal_info>/data/extra --start 2019-01-01 --budget-min 300
"""
from __future__ import annotations

import argparse
import gzip
import glob
import io
import json
import random
import re
import sys
import time
from datetime import datetime
from pathlib import Path

import numpy as np
import pandas as pd
import requests

HERE = Path(__file__).resolve().parent
OUT = HERE.parent / "data/raw/hist"
UA = {"User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0 Safari/537.36",
      "Accept": "application/json,text/plain,*/*"}
T0 = time.time()


def log(*a):
    print(*a, flush=True)


def universe(extra: Path, n: int):
    f = sorted(glob.glob(str(extra / "daily/price/*/*/price_*.parquet")))[-1]
    d = pd.read_parquet(f)
    d["ticker"] = d["ticker"].astype(str)
    d = d[d["ticker"].str.fullmatch(r"[1-9]\d{3}")].dropna(subset=["market_cap"])
    d = d.sort_values("market_cap", ascending=False).head(n)
    log(f"🎯 市值前 {n} 大（{Path(f).stem}）：最小市值 {d['market_cap'].min() / 1e8:,.0f} 億")
    return [(r.ticker, r.market) for r in d.itertuples()]


def write_csv_gz(df: pd.DataFrame, path: Path):
    path.parent.mkdir(parents=True, exist_ok=True)
    with gzip.open(path, "wt", encoding="utf-8") as f:
        df.to_csv(f, float_format="%.4f")


# ---------------------------------------------------------------- 1. 股價
def fetch_prices(uni, start):
    import yfinance as yf
    syms = {f"{c}.TW" if m == "TWSE" else f"{c}.TWO": c for c, m in uni}
    closes, vols = {}, {}
    keys = list(syms)
    for i in range(0, len(keys), 80):
        batch = keys[i:i + 80]
        for attempt in range(3):
            try:
                df = yf.download(batch, start=start, auto_adjust=False, actions=False, progress=False, threads=True, group_by="column")
                break
            except Exception as e:
                log(f"⚠️ yfinance 失敗 {e}，重試")
                time.sleep(10 * (attempt + 1))
        else:
            continue
        for s in batch:
            try:
                c = df["Close"][s].dropna()
                v = df["Volume"][s].reindex(c.index)
            except KeyError:
                continue
            if len(c) > 50:
                closes[syms[s]] = c
                vols[syms[s]] = v
        log(f"   股價 {min(i + 80, len(keys))}/{len(keys)}，已取得 {len(closes)} 檔")
        time.sleep(2)
    tx = yf.download("^TWII", start=start, auto_adjust=False, progress=False)["Close"]
    tx = tx.iloc[:, 0] if isinstance(tx, pd.DataFrame) else tx
    C = pd.DataFrame(closes)
    C.insert(0, "TAIEX", tx)
    C = C[C["TAIEX"].notna()]
    C.index = C.index.strftime("%Y%m%d")
    V = pd.DataFrame(vols).reindex(pd.to_datetime(C.index))
    V.index = C.index
    write_csv_gz(C, OUT / "closes.csv.gz")
    write_csv_gz(V, OUT / "volumes.csv.gz")
    log(f"✅ 股價 {C.shape[1] - 1} 檔 × {len(C)} 天（{C.index[0]}～{C.index[-1]}）")
    return list(C.index)


# ---------------------------------------------------------------- 2. 法人
def _num(s):
    try:
        return float(str(s).replace(",", "").strip() or 0)
    except ValueError:
        return np.nan


def twse_t86(d, sess):
    url = f"https://www.twse.com.tw/rwd/zh/fund/T86?date={d}&selectType=ALLBUT0999&response=json"
    for attempt in range(4):
        try:
            r = sess.get(url, headers={**UA, "Referer": "https://www.twse.com.tw/zh/trading/historical/fund/T86.html"}, timeout=20)
            if r.status_code == 429:
                time.sleep(30 * (attempt + 1))
                continue
            j = r.json()
            if j.get("stat") != "OK" or not j.get("data"):
                return {}
            f = j["fields"]
            ci = 0
            fi = next(i for i, x in enumerate(f) if "外陸資買賣超股數" in x and "不含" in x)
            ti = next(i for i, x in enumerate(f) if x.startswith("投信買賣超"))
            return {str(r[ci]).strip(): _num(r[fi]) + _num(r[ti]) for r in j["data"]}
        except Exception as e:
            time.sleep(5 * (attempt + 1))
    raise RuntimeError(f"T86 {d} 抓不到")


def tpex_insti(d, sess):
    params = {"type": "Daily", "sect": "EW", "response": "json", "date": f"{d[:4]}/{d[4:6]}/{d[6:]}"}
    for attempt in range(4):
        try:
            r = sess.get("https://www.tpex.org.tw/www/zh-tw/insti/dailyTrade", params=params, headers=UA, timeout=20)
            if r.status_code == 429:
                time.sleep(30 * (attempt + 1))
                continue
            t = ((r.json() or {}).get("tables") or [{}])[0]
            out = {}
            for row in t.get("data") or []:
                if len(row) >= 24:
                    out[str(row[0]).strip()] = _num(row[10]) + _num(row[13])
            return out
        except Exception:
            time.sleep(5 * (attempt + 1))
    raise RuntimeError(f"TPEx {d} 抓不到")


def fetch_flows(dates, uni, budget_min):
    """每月一個 json：{date: {code: 外資+投信 買賣超股數}}；已抓過的日期略過。"""
    codes = {c for c, _ in uni}
    sess = requests.Session()
    months = {}
    for d in dates:
        months.setdefault(d[:6], []).append(d)
    n_new = 0
    for ym in sorted(months, reverse=True):          # 先抓近的
        p = OUT / f"flows/{ym}.json"
        got = json.loads(p.read_text()) if p.exists() else {}
        todo = [d for d in months[ym] if d not in got]
        if not todo:
            continue
        for d in todo:
            if (time.time() - T0) / 60 > budget_min:
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_text(json.dumps(got, separators=(",", ":")))
                log(f"⏸️ 時間到，已新抓 {n_new} 天；下次會接著抓")
                return False
            try:
                a = twse_t86(d, sess)
                time.sleep(random.uniform(2.2, 3.2))
                b = tpex_insti(d, sess)
                time.sleep(random.uniform(1.0, 1.8))
            except Exception as e:
                log(f"⚠️ {e}")
                continue
            m = {**b, **a}
            got[d] = {c: v for c, v in m.items() if c in codes and v == v}
            n_new += 1
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(json.dumps(got, separators=(",", ":")))
        log(f"   法人 {ym}：{len(got)} 天（累計新抓 {n_new}，{(time.time() - T0) / 60:.0f} 分）")
    return True


# ---------------------------------------------------------------- 3. 月營收
def fetch_revenue(sli_root: Path, start):
    sys.path.insert(0, str(sli_root))
    try:
        import extra_data_pipeline as X
    except Exception as e:
        log(f"⚠️ 無法載入 extra_data_pipeline：{e}")
        return
    p = OUT / "revenue.csv.gz"
    old = pd.read_csv(p, dtype={"ym": str, "ticker": str}) if p.exists() else pd.DataFrame(columns=["ym", "ticker", "yoy"])
    have = set(old["ym"])
    y0, m0 = int(start[:4]), int(start[5:7])
    now = datetime.now()
    rows = [old]
    ym_list = []
    y, m = y0 - 1, m0
    while (y, m) < (now.year, now.month):
        ym_list.append(f"{y}{m:02d}")
        y, m = (y + 1, 1) if m == 12 else (y, m + 1)
    recent = set(ym_list[-2:])          # 最近兩個月每次都重抓（公布期間資料會陸續補齊）
    for ym in ym_list:
        if ym in have and ym not in recent:
            continue
        try:
            df = X._fetch_revenue_mops(ym)
        except Exception as e:
            log(f"   營收 {ym} 略過：{type(e).__name__} {e}")
            continue
        df = df[["ticker", "rev_yoy_pct"]].rename(columns={"rev_yoy_pct": "yoy"})
        df.insert(0, "ym", ym)
        rows.append(df)
        log(f"   營收 {ym}：{len(df)} 檔")
        time.sleep(1.5)
    out = pd.concat(rows, ignore_index=True).drop_duplicates(["ym", "ticker"], keep="last")
    p.parent.mkdir(parents=True, exist_ok=True)
    out.to_csv(p, index=False, compression="gzip")
    log(f"✅ 月營收 {out['ym'].nunique()} 個月")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--extra", required=True)
    ap.add_argument("--sli", default=None, help="stock_legal_info 根目錄（月營收用）")
    ap.add_argument("--start", default="2019-01-01")
    ap.add_argument("--n", type=int, default=400)
    ap.add_argument("--budget-min", type=float, default=300)
    ap.add_argument("--skip", default="", help="略過：prices,flows,revenue")
    a = ap.parse_args()
    skip = set(a.skip.split(","))
    uni = universe(Path(a.extra), a.n)
    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / "universe.json").write_text(json.dumps(uni, ensure_ascii=False))
    if "revenue" not in skip and a.sli:
        fetch_revenue(Path(a.sli), a.start)
    if "prices" not in skip:
        dates = fetch_prices(uni, a.start)
    else:
        dates = list(pd.read_csv(OUT / "closes.csv.gz", index_col=0, usecols=[0, 1], dtype={0: str}).index.astype(str))
    if "flows" not in skip:
        done = fetch_flows(dates, uni, a.budget_min)
        log("✅ 法人歷史已完整" if done else "⏸️ 法人歷史尚未抓完")


if __name__ == "__main__":
    main()
