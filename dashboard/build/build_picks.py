#!/usr/bin/env python3
"""報告選股回測與預測

把每份日報「當天點名的股票」抓出來，用之後的實際收盤價算：
  - 1／5／20 個交易日後的報酬（扣來回成本）、勝率、贏大盤的比例、統計顯著性
  - 每份報告「每天照單全收、持有 5 天」的資金曲線與最大回撤
  - 走勢前推（walk-forward）的預測模型：只用「當時已經知道結果」的歷史訓練，
    再拿去預測下一段，最後用同一套模型替最新一期的選股打分

讀取：
  ../../reports_his/result_*.md      各份報告（本 repo 內，由同步 workflow 帶進來）
  ../data/wave.json                  WaveScore 每日前 30 名（build_data.py 產生）
  ../data/raw/closes/*.json          台股每日收盤價與加權指數（build_data.py 的快取）
  ../data/m/*.json                   每日法人買賣超（張）
  ../data/raw/us/closes.json         美股收盤價快取（--fetch-us 時用 yfinance 補抓）

輸出：
  ../data/picks.json

進場規則（保守，避免偷看未來）：報告檔名日期當天收盤後一定已經產出，
所以一律在「檔名日期之後的第一個交易日收盤」進場。美股用檔名的 UTC 日期，同樣隔一個美股交易日收盤進場。
"""
from __future__ import annotations

import argparse
import glob
import json
import math
import os
import re
import sys
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
import report_parsers as RP  # noqa: E402

HERE = Path(__file__).resolve().parent
HORIZONS = (1, 3, 5, 10, 20, 60)     # 回測的持有天數（交易日）
RECENT_H = (1, 5, 20)                # 「近期點名」表格列出的持有天數
MAIN_H = 5                           # 沒有足夠資料決定最佳持有天數時的預設
MIN_DAYS_BEST = 40                   # 一個持有天數至少要有幾個進場日，才列入「最佳持有天數」比較
MIN_INDEP = 6                        # 且至少要有幾段「不重疊」的持有期（進場日數 ÷ 持有天數），太少就不參與挑選
COST = {"tw": 0.00585, "us": 0.001}   # 來回成本：台股手續費 0.1425%×2 + 證交稅 0.3%；美股約 0.1%
BENCH_NAME = {"tw": "加權指數", "us": "S&P 500 (SPY)"}
RECENT_DAYS = 20                       # 「近期選股表現」保留幾個交易日
# ---- 篩選規則（2026-12-04 訂定；之後的表現另外列為「上線後」，是真正沒看過的資料）
RULE_DATE = "20261204"
BIG_PCT = 0.90       # 大型股：近 20 日法人（外資＋投信）平均買賣金額，在「當天全市場」排前 10%
MKT_MA = 20          # 大盤濾網：加權指數（美股 SPY）收盤在 20 日均線之上才進場
VARIANTS = {
    "tw": [("raw", "原始（全部照單收）"), ("big", "只留大型股"), ("mkt", "只在大盤偏多時進場"), ("big_mkt", "大型股＋大盤偏多")],
    "us": [("raw", "原始（全部照單收）"), ("mkt", "只在大盤偏多時進場")],
}
WIN = 0.15                             # 模型訓練目標截尾 ±15%


def log(*a):
    print(*a, flush=True)


def r4(x, n=4):
    if x is None:
        return None
    try:
        x = float(x)
    except Exception:
        return None
    return None if not math.isfinite(x) else round(x, n)


# ================================================================ 價格
class Prices:
    """一個市場的交易日、收盤價矩陣（停牌日沿用前值，最多 5 天）與大盤。"""

    def __init__(self, dates, series: dict[str, dict[str, float]], bench: dict[str, float], ew: bool = False):
        self.dates = dates
        self.idx = {d: i for i, d in enumerate(dates)}
        self.N = len(dates)
        self.raw = {}
        self.ff = {}
        for code, s in series.items():
            a = np.full(self.N, np.nan)
            for d, v in s.items():
                i = self.idx.get(d)
                if i is not None and v and v > 0:
                    a[i] = v
            if np.isfinite(a).sum() < 2:
                continue
            self.raw[code] = a
            f = a.copy()
            last, gap = np.nan, 0
            for i in range(self.N):
                if np.isfinite(f[i]):
                    last, gap = f[i], 0
                elif np.isfinite(last) and gap < 5:
                    f[i] = last
                    gap += 1
            self.ff[code] = f
        b = np.full(self.N, np.nan)
        for d, v in bench.items():
            i = self.idx.get(d)
            if i is not None and v:
                b[i] = v
        last = np.nan
        for i in range(self.N):
            if np.isfinite(b[i]):
                last = b[i]
            else:
                b[i] = last
        self.bench = b
        # 全市場等權平均指數：每天所有股票報酬的平均（漲跌幅限制 ±10%，截在 ±11% 去掉資料錯誤）。
        # 加權指數被權值股主導，等權指數才代表「隨便挑一檔股票」的平均結果，用來衡量選股能力。
        self.ew = None
        if ew and self.ff:
            M = np.vstack(list(self.ff.values()))
            with np.errstate(invalid="ignore", divide="ignore"):
                r = M[:, 1:] / M[:, :-1] - 1
            r[~np.isfinite(r)] = np.nan
            r = np.clip(r, -0.11, 0.11)
            cnt = np.isfinite(r).sum(axis=0)
            m = np.where(cnt > 50, np.nansum(r, axis=0) / np.maximum(cnt, 1), 0.0)
            self.ew = np.concatenate([[1.0], np.cumprod(1 + m)])

    def ref(self):
        """選股能力的比較基準：台股用等權指數，美股（沒有全市場資料）用大盤。"""
        return self.ew if self.ew is not None else self.bench

    def first_after(self, d: str):
        """檔名日期之後的第一個交易日 index（沒有就 None）。"""
        lo, hi = 0, self.N
        while lo < hi:
            m = (lo + hi) // 2
            if self.dates[m] <= d:
                lo = m + 1
            else:
                hi = m
        return lo if lo < self.N else None

    def last_upto(self, d: str):
        i = self.first_after(d)
        return (self.N - 1) if i is None else i - 1


def load_tw_prices(data: Path) -> Prices:
    closes = {}
    for f in sorted((data / "raw/closes").glob("*.json")):
        closes.update(json.loads(f.read_text(encoding="utf-8")))
    dates = sorted(d for d, v in closes.items() if len(v) > 500)
    series = defaultdict(dict)
    bench = {}
    for d in dates:
        for c, v in closes[d].items():
            if c == "TAIEX":
                bench[d] = v
            elif re.fullmatch(r"\d{4}", c):
                series[c][d] = v
    if len(bench) < len(dates) * 0.8:  # 加權指數缺太多就用 0050
        bench = {d: closes[d].get("0050") for d in dates if closes[d].get("0050")}
    log(f"💲 台股收盤價 {len(dates)} 天（{dates[0]}~{dates[-1]}），{len(series)} 檔")
    return Prices(dates, series, bench, ew=True)


def load_tw_flows(data: Path, px: Prices):
    """{code: array(外資+投信 買賣超 張)}，對齊 px.dates。"""
    out = {}
    for f in sorted((data / "m").glob("*.json")):
        j = json.loads(f.read_text(encoding="utf-8"))
        for c, arr in j["s"].items():
            a = out.get(c)
            if a is None:
                a = out[c] = np.full(px.N, np.nan)
            for k, d in enumerate(j["dates"]):
                i = px.idx.get(d)
                if i is not None and arr[1][k] is not None:
                    a[i] = (arr[1][k] or 0) + (arr[2][k] or 0)
    return out


def load_us_prices(path: Path):
    if not path.exists():
        return None
    j = json.loads(path.read_text(encoding="utf-8"))
    s = j.get("s") or {}
    bench = s.pop("SPY", None)
    if not bench:
        return None
    dates = sorted(bench)
    log(f"💲 美股收盤價 {len(dates)} 天，{len(s)} 檔")
    return Prices(dates, s, bench)


def fetch_us(path: Path, tickers: set[str], start: str):
    """用 yfinance 補抓美股收盤價（只在 GitHub Actions 等可連線環境執行）。"""
    import pandas as pd
    import yfinance as yf

    j = json.loads(path.read_text(encoding="utf-8")) if path.exists() else {"s": {}}
    s = j.setdefault("s", {})
    want = sorted(set(tickers) | {"SPY"})
    today = datetime.now(timezone.utc).strftime("%Y%m%d")
    # 已經有到最近交易日的就跳過；每次全部重抓最近 10 天以補齊
    latest = max((max(v) for v in s.values() if v), default="")
    stale = [t for t in want if t not in s]
    keep = [t for t in want if t in s]
    jobs = []
    if stale:
        jobs.append((stale, start))
    if keep:
        since = (pd.Timestamp(latest or start) - pd.Timedelta(days=14)).strftime("%Y%m%d")
        jobs.append((keep, since))
    for lst, since in jobs:
        for k in range(0, len(lst), 80):
            batch = [t.replace(".", "-") for t in lst[k:k + 80]]
            try:
                df = yf.download(batch, start=pd.Timestamp(since).strftime("%Y-%m-%d"), interval="1d",
                                 auto_adjust=True, progress=False, group_by="column", threads=True)
            except Exception as e:
                log(f"   ⚠️ yfinance 失敗：{e}")
                continue
            if df is None or df.empty:
                continue
            close = df["Close"] if isinstance(df.columns, pd.MultiIndex) else df[["Close"]].rename(columns={"Close": batch[0]})
            for col in close.columns:
                t = str(col).replace("-", ".")
                ser = close[col].dropna()
                if ser.empty:
                    continue
                dst = s.setdefault(t, {})
                for ts, v in ser.items():
                    dst[pd.Timestamp(ts).strftime("%Y%m%d")] = round(float(v), 4)
            log(f"   🇺🇸 美股 {k + len(batch)}/{len(lst)}（自 {since}）")
    j["updated"] = today
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(j, separators=(",", ":")), encoding="utf-8")


# ================================================================ 讀報告
def load_picks(reports_dir: Path, wave_path: Path):
    """回傳 {report_id: [(file_date, [ {code, sub, rank} ])]}，同一天多份檔案取最新一份。"""
    out = {}
    meta = {}
    for rid, name, prefix, fn, market in RP.REPORTS:
        by_date = {}
        for f in sorted(glob.glob(str(reports_dir / f"{prefix}*.md"))):
            m = re.search(r"_(\d{8})(?:_(\d{6}))?\.md$", f)
            if not m:
                continue
            d, t = m.group(1), m.group(2) or ""
            try:
                text = Path(f).read_text(encoding="utf-8", errors="ignore")
            except OSError:
                continue
            if RP.failed(text):
                continue
            picks = fn(text)
            if not picks:
                continue
            if d not in by_date or t > by_date[d][0]:
                by_date[d] = (t, picks, os.path.basename(f))
        out[rid] = [(d, v[1], v[2]) for d, v in sorted(by_date.items())]
        meta[rid] = {"id": rid, "name": name, "market": market}
        avg = sum(len(x[1]) for x in out[rid]) / max(1, len(out[rid]))
        log(f"📄 {name}：{len(out[rid])} 天，平均每天 {avg:.1f} 檔")
    # WaveScore：前 10 名 vs 11–30 名
    if wave_path.exists():
        w = json.loads(wave_path.read_text(encoding="utf-8"))
        lst = []
        for d, rows in sorted(w["days"].items()):
            picks = [{"code": r[0], "sub": "前 10 名" if r[1] <= 10 else "11–30 名", "rank": r[1]}
                     for r in rows if re.fullmatch(r"[1-9]\d{3}", str(r[0]))]
            if picks:
                lst.append((d, picks, f"wave_score_report_{d}.xlsx"))
        out["wave"] = lst
        meta["wave"] = {"id": "wave", "name": "WaveScore 智能解說", "market": "tw"}
        log(f"📄 WaveScore：{len(lst)} 天")
    return out, meta


# ================================================================ 回測
def realize(px: Prices, code: str, e: int, h: int, cost: float):
    """從 e 收盤進場、持有 h 個交易日的 (淨報酬, 大盤報酬, 等權市場報酬)；資料不足回傳 None。"""
    a = px.ff.get(code)
    if a is None or e is None or e + h >= px.N:
        return None
    p0, p1 = a[e], a[e + h]
    b0, b1 = px.bench[e], px.bench[e + h]
    if not (np.isfinite(p0) and np.isfinite(p1) and np.isfinite(b0) and np.isfinite(b1)):
        return None
    # 只有進場當天真的有成交價才算（避免用到停牌前的舊價）
    if not np.isfinite(px.raw[code][e]):
        return None
    ref = px.ref()
    return p1 / p0 - 1 - cost, b1 / b0 - 1, ref[e + h] / ref[e] - 1


def to_date(px: Prices, code: str, e: int, cost: float):
    """持有中的部位：進場到最新收盤的報酬（含成本）。"""
    a = px.ff.get(code)
    if a is None or e is None or e >= px.N - 1:
        return None
    j = px.N - 1
    while j > e and not np.isfinite(a[j]):
        j -= 1
    if j <= e or not np.isfinite(a[e]):
        return None
    return a[j] / a[e] - 1 - cost, px.bench[j] / px.bench[e] - 1, j - e


def _cohort_t(rows, key, h):
    """以「進場日」為一組先平均，再算 t 值；持有期重疊，所以有效樣本數用 天數/h。"""
    by = defaultdict(list)
    for r in rows:
        by[r["e"]].append(key(r))
    days = sorted(by)
    coh = np.array([np.mean(by[d]) for d in days])
    n_eff = max(1.0, len(coh) / h)
    sd = coh.std(ddof=1) if len(coh) > 1 else float("nan")
    t = coh.mean() / (sd / math.sqrt(n_eff)) if sd and sd > 0 else float("nan")
    half = len(days) // 2
    h1 = coh[:half].mean() if half >= 3 else float("nan")
    h2 = coh[half:].mean() if len(days) - half >= 3 else float("nan")
    return len(days), t, h1, h2


def summarize(rows, h):
    """rows: list of dict(e, net, bench, ref)。

    exc  = 扣成本後的報酬 − 加權指數（實際操作有沒有贏大盤）
    sel  = 扣成本前的報酬 − 全市場等權平均（選股能力：挑的股票有沒有比隨便挑一檔好）
    """
    if not rows:
        return None
    net = np.array([r["net"] for r in rows])
    exc = np.array([r["net"] - r["bench"] for r in rows])
    sel = np.array([r["net"] + r["cost"] - r["ref"] for r in rows])
    days, t, h1, h2 = _cohort_t(rows, lambda r: r["net"] - r["bench"], h)
    _, ts, s1, s2 = _cohort_t(rows, lambda r: r["net"] + r["cost"] - r["ref"], h)
    _, tn, n1, n2 = _cohort_t(rows, lambda r: r["net"] - r["ref"], h)
    seln = np.array([r["net"] - r["ref"] for r in rows])
    return {
        "n": int(len(rows)), "days": int(days),
        "avg": r4(net.mean()), "med": r4(np.median(net)), "win": r4((net > 0).mean(), 3),
        "exc": r4(exc.mean()), "beat": r4((exc > 0).mean(), 3), "t": r4(t, 2), "h1": r4(h1), "h2": r4(h2),
        "sel": r4(sel.mean()), "sbeat": r4((sel > 0).mean(), 3), "ts": r4(ts, 2), "s1": r4(s1), "s2": r4(s2),
        "seln": r4(seln.mean()), "tn": r4(tn, 2), "n1": r4(n1), "n2": r4(n2),
        "best": r4(net.max()), "worst": r4(net.min()),
    }


def verdict(st, k="t", a="h1", b="h2", what="大盤"):
    """依 5 日超額報酬的 t 值與前後半段是否同號，給一句白話結論。"""
    if not st or st["days"] < 20 or st.get(k) is None:
        return "樣本不足"
    t, h1, h2 = st[k], st[a], st[b]
    same = h1 is not None and h2 is not None and (h1 > 0) == (h2 > 0)
    if t >= 2 and same:
        return f"顯著贏{what}"
    if t <= -2 and same:
        return f"顯著輸{what}"
    if t >= 1:
        return f"略贏{what}（證據弱）"
    if t <= -1:
        return f"略輸{what}（證據弱）"
    return f"跟{what}差不多"


def best_horizon(st_by_h):
    """挑最佳持有天數，並用「前半段挑、後半段驗」檢查是不是碰巧。

    比較的是「扣成本後贏全市場等權平均」的 t 值（美股是贏 S&P 500）：
    t 值已經考慮持有越久波動越大、樣本越重疊，不會單純因為抱得久就勝出。
    回傳 dict(h, t, h_first, oos, stable, note)。
    """
    cand = {h: st for h, st in st_by_h.items()
            if st and st["days"] >= MIN_DAYS_BEST and st["days"] / h >= MIN_INDEP and st.get("tn") is not None}
    if not cand:
        return {"h": MAIN_H, "t": None, "h_first": None, "oos": None, "stable": False, "note": "樣本不足",
                "h_sig": None, "t_sig": None}
    best = max(cand, key=lambda h: cand[h]["tn"])
    # 只看前半段：平均 ÷ √h 近似 t 值的比較（標準差大約隨 √h 增加）
    first = {h: st["n1"] / math.sqrt(h) for h, st in cand.items() if st.get("n1") is not None}
    h_first = max(first, key=first.get) if first else None
    oos = cand[h_first]["n2"] if h_first else None
    t = cand[best]["tn"]
    stable = bool(h_first is not None and oos is not None and oos > 0 and t > 0
                  and cand[best]["n1"] and cand[best]["n2"] and cand[best]["n1"] > 0 and cand[best]["n2"] > 0)
    if t <= 0:
        note = "每個持有天數扣成本後都輸市場平均"
    elif t < 2:
        note = "最好的持有天數也只是略勝，證據弱"
    else:
        note = "扣成本後明顯勝過市場平均"
    if t > 0:
        note += "；前後半段一致" if stable else "；前後半段不一致，可能是碰巧"
    # 「訊號最強」的天數：不扣成本、對等權平均的 t 值（看選股訊號本身多久發酵完）
    sig = {h: st for h, st in cand.items() if st.get("ts") is not None}
    h_sig = max(sig, key=lambda h: sig[h]["ts"]) if sig else None
    return {"h": int(best), "t": t, "h_first": h_first, "oos": oos, "stable": stable, "note": note,
            "h_sig": h_sig, "t_sig": sig[h_sig]["ts"] if h_sig else None}


def calendar_curve(px: Prices, entries, h: int, cost: float):
    """每天照單全收、每批持有 h 天、資金分 h 份輪流投入的資金曲線。

    entries: {e: [code,...]}。回傳 (dates, equity, bench_equity, stats)。
    """
    if not entries:
        return None
    start = min(entries)
    N = px.N
    port = np.zeros(N)
    for e, codes in entries.items():
        ok = [c for c in codes if c in px.ff and np.isfinite(px.raw[c][e])]
        if not ok:
            continue
        w = 1.0 / h / len(ok)
        for c in ok:
            a = px.ff[c]
            for t in range(e + 1, min(N, e + h + 1)):
                if np.isfinite(a[t]) and np.isfinite(a[t - 1]) and a[t - 1] > 0:
                    port[t] += w * (a[t] / a[t - 1] - 1)
            # 成本：進場那天扣一半、出場那天扣一半
            port[e] -= w * cost / 2 if e > start else 0
            if e + h < N:
                port[e + h] -= w * cost / 2
    seg = slice(start, N)
    eq = np.cumprod(1 + port[seg])
    b = px.bench[seg] / px.bench[start]
    ref = px.ew[seg] / px.ew[start] if px.ew is not None else None
    peak = np.maximum.accumulate(eq)
    mdd = float((eq / peak - 1).min())
    bpeak = np.maximum.accumulate(b)
    days = len(eq)
    ann = eq[-1] ** (252 / max(1, days)) - 1
    vol = port[seg].std() * math.sqrt(252)
    return {
        "dates": px.dates[start:],
        "eq": [r4(x * 100, 2) for x in eq],
        "bench": [r4(x * 100, 2) for x in b],
        "ew": [r4(x * 100, 2) for x in ref] if ref is not None else None,
        "ewret": r4(ref[-1] - 1) if ref is not None else None,
        "ret": r4(eq[-1] - 1), "bret": r4(b[-1] - 1),
        "mdd": r4(mdd), "bmdd": r4(float((b / bpeak - 1).min())),
        "ann": r4(ann), "sharpe": r4(ann / vol if vol > 0 else None, 2),
    }


# ================================================================ 特徵與預測模型
def features(px: Prices, flows, code: str, s: int):
    """在訊號日 s（含）以前就知道的資訊：近 5／20 日漲幅、20 日波動、近 5 日法人（外資+投信）買超天數。"""
    a = px.ff.get(code)
    if a is None or s is None or s < 1:
        return None

    def ret(n):
        if s - n < 0 or not (np.isfinite(a[s]) and np.isfinite(a[s - n])):
            return np.nan
        return a[s] / a[s - n] - 1

    r = a[max(0, s - 20):s + 1]
    d = np.diff(r) / r[:-1] if len(r) > 2 else np.array([])
    d = d[np.isfinite(d)]
    vol = d.std() if len(d) >= 5 else np.nan
    pos5 = np.nan
    if flows is not None and code in flows:
        f = flows[code][max(0, s - 4):s + 1]
        f = f[np.isfinite(f)]
        if len(f):
            pos5 = float((f > 0).sum())
    return {"mom5": ret(5), "mom20": ret(20), "vol20": vol, "inst5": pos5}


# 模型用的數值特徵。實測過近 5／20 日漲幅、20 日波動、法人買超天數、跨報告共識數，
# 樣本外都沒有穩定的預測力（後半段甚至反向），所以模型只用「被哪份報告的哪一組點名」；
# 這些特徵仍會算出來放在表格裡當參考。要再試可以把名稱加回這個 list。
NUM_FEATS: list[str] = []
LAMBDA = 100.0


def design(rows, sub_keys, mu=None, sd=None):
    """rows → X（標準化數值特徵＋各報告分組的 0/1 欄＋截距）。缺值補 0（= 平均）。"""
    num = np.array([[r[k] if r.get(k) is not None and np.isfinite(r[k]) else np.nan for k in NUM_FEATS] for r in rows],
                   dtype=float).reshape(len(rows), len(NUM_FEATS))
    if not NUM_FEATS:
        mu, sd = np.zeros(0), np.ones(0)
    elif mu is None:
        mu = np.nanmean(num, axis=0)
        sd = np.nanstd(num, axis=0)
        mu = np.where(np.isfinite(mu), mu, 0)
        sd = np.where((sd > 0) & np.isfinite(sd), sd, 1)
    z = (num - mu) / sd
    z = np.clip(np.nan_to_num(z, nan=0.0), -4, 4)
    oh = np.array([[1.0 if k in r["subs"] else 0.0 for k in sub_keys] for r in rows], dtype=float).reshape(len(rows), len(sub_keys))
    X = np.hstack([np.ones((len(rows), 1)), z, oh])
    return X, mu, sd


def ridge(X, y, lam):
    p = X.shape[1]
    P = np.eye(p) * lam
    P[0, 0] = 0  # 截距不懲罰
    return np.linalg.solve(X.T @ X + P, X.T @ y)


def spearman(a, b):
    if len(a) < 5:
        return None
    ra = np.argsort(np.argsort(a))
    rb = np.argsort(np.argsort(b))
    if ra.std() == 0 or rb.std() == 0:
        return None
    return float(np.corrcoef(ra, rb)[0, 1])


def walk_forward(px: Prices, units, sub_keys, h=MAIN_H, lam=LAMBDA, step=10, min_train=400):
    """units: list of dict(e, s, code, subs, feats..., y=超額報酬 or None)。

    每 step 個交易日重新訓練一次，只用「出場日 < 預測日訊號」的樣本，預測接下來 step 天的選股。
    回傳 (oos 預測 list, 評估結果, 最終模型)。
    """
    by_e = defaultdict(list)
    for u in units:
        by_e[u["e"]].append(u)
    es = sorted(by_e)
    oos = []
    cur = None
    last_fit = -10 ** 9
    for e in es:
        if e - last_fit >= step or cur is None:
            train = [u for u in units if u["y"] is not None and u["e"] + h < e]
            if len(train) >= min_train:
                X, mu, sd = design(train, sub_keys)
                y = np.clip(np.array([u["y"] for u in train]), -WIN, WIN)
                cur = (ridge(X, y, lam), mu, sd)
                last_fit = e
        if cur is None:
            continue
        beta, mu, sd = cur
        X, _, _ = design(by_e[e], sub_keys, mu, sd)
        for u, p in zip(by_e[e], X @ beta):
            oos.append({**u, "pred": float(p)})
    # 最終模型：用全部已實現的樣本
    train = [u for u in units if u["y"] is not None]
    final = None
    if len(train) >= min_train // 2:
        X, mu, sd = design(train, sub_keys)
        y = np.clip(np.array([u["y"] for u in train]), -WIN, WIN)
        final = (ridge(X, y, lam), mu, sd)
    return oos, final


def _bucket_stats(us):
    if not us:
        return {"n": 0, "sel": None, "net": None, "win": None, "bx": None, "beat": None}
    y = np.array([u["y"] for u in us])
    net = np.array([u["net"] for u in us])
    bx = np.array([u["bx"] for u in us])
    return {"n": int(len(us)), "sel": r4(y.mean()), "net": r4(net.mean()), "win": r4((net > 0).mean(), 3),
            "bx": r4(bx.mean()), "beat": r4((bx > 0).mean(), 3)}


def evaluate(oos, h=MAIN_H):
    """樣本外（每次只用過去資料訓練）的預測力：每日 rank IC、依預測分 5 組的實際表現。"""
    done = [u for u in oos if u["y"] is not None]
    if len(done) < 100:
        return None
    by_e = defaultdict(list)
    for u in done:
        by_e[u["e"]].append(u)
    ics = []
    for e, lst in sorted(by_e.items()):
        ic = spearman(np.array([u["pred"] for u in lst]), np.array([u["y"] for u in lst]))
        if ic is not None:
            ics.append(ic)
    ics = np.array(ics)
    n_eff = max(1.0, len(ics) / h)
    ic_t = ics.mean() / (ics.std(ddof=1) / math.sqrt(n_eff)) if len(ics) > 2 and ics.std() > 0 else float("nan")
    half = len(ics) // 2
    # 依「當天」預測值分 5 組（每天各自排序，避免不同時期的水準差異）
    q = defaultdict(list)
    for e, lst in by_e.items():
        if len(lst) < 5:
            continue
        order = np.argsort([u["pred"] for u in lst])
        for rank, k in enumerate(order):
            q[min(4, int(rank * 5 / len(lst)))].append(lst[k])
    quint = [{"q": k + 1, **_bucket_stats(q[k])} for k in range(5)]
    base = _bucket_stats(done)
    return {
        "n": int(len(done)), "days": int(len(by_e)),
        "ic": r4(ics.mean(), 3) if len(ics) else None, "ic_t": r4(ic_t, 2),
        "ic_h1": r4(ics[:half].mean(), 3) if half else None, "ic_h2": r4(ics[half:].mean(), 3) if half else None,
        "ic_pos": r4((ics > 0).mean(), 3) if len(ics) else None,
        "quint": quint, "base": base,
    }


# ================================================================ 主流程
def liquidity_pct(px: Prices, flows):
    """每天每檔的「流動性百分位」（0～1，1 = 最大）：近 20 日 |外資＋投信買賣超| × 收盤價的平均，
    只用當天以前的資料，在當天全市場排名，所以沒有偷看未來。資料裡沒有成交量，這是近似值。"""
    if not flows:
        return {}
    codes = [c for c in px.ff if c in flows]
    if not codes:
        return {}
    P = np.vstack([px.ff[c] for c in codes])
    A = np.abs(np.vstack([flows[c] for c in codes])) * P
    cs = np.nancumsum(np.nan_to_num(A), axis=1)
    cnt = np.cumsum(np.isfinite(A), axis=1)
    k = 20
    S = cs - np.concatenate([np.zeros((len(codes), k)), cs[:, :-k]], axis=1)
    C = cnt - np.concatenate([np.zeros((len(codes), k)), cnt[:, :-k]], axis=1)
    with np.errstate(invalid="ignore", divide="ignore"):
        L = np.where(C > 0, S / np.maximum(C, 1), np.nan)
    pct = np.full_like(L, np.nan)
    for i in range(px.N):
        col = L[:, i]
        ok = np.where(np.isfinite(col) & (col > 0))[0]
        if len(ok) > 50:
            r = np.argsort(np.argsort(col[ok]))
            pct[ok, i] = r / (len(ok) - 1)
    return {c: pct[j] for j, c in enumerate(codes)}


def market_up(px: Prices):
    b = px.bench
    ma = np.array([np.nanmean(b[max(0, i - MKT_MA + 1):i + 1]) for i in range(px.N)])
    return b > ma


def pass_filter(variant, big, up):
    if variant == "raw":
        return True
    if variant == "big":
        return bool(big)
    if variant == "mkt":
        return bool(up)
    return bool(big) and bool(up)


def build_market(market, px, flows, picks, meta, names):
    """回傳這個市場的報告統計、資金曲線、模型與今日預測。"""
    cost = COST[market]
    rids = [r for r in picks if meta[r]["market"] == market]
    reports = []
    units_map = {}     # (e, code) → unit
    recent = []
    latest_rows = []
    best_by_rid = {}
    LP = liquidity_pct(px, flows)
    UP = market_up(px)
    variants = VARIANTS[market]

    def flags(code, s):
        lp = LP.get(code)
        big = None if lp is None or s is None or s < 0 or not np.isfinite(lp[s]) else bool(lp[s] >= BIG_PCT)
        up = None if s is None or s < 0 else bool(UP[s])
        return big, up

    for rid in rids:
        days = picks[rid]
        stats = {}
        rows_by = defaultdict(lambda: defaultdict(list))   # sub → h → rows
        entries = defaultdict(list)
        sub_order = []
        n_used = 0
        frows = {v: {"all": defaultdict(list), "live": defaultdict(list)} for v, _ in variants}
        for d, plist, fname in days:
            e = px.first_after(d)
            s = px.last_upto(d)
            for p in plist:
                if p["sub"] not in sub_order:
                    sub_order.append(p["sub"])
                if e is not None:
                    key = (e, p["code"])
                    u = units_map.get(key)
                    if u is None:
                        u = units_map[key] = {"e": e, "s": s, "code": p["code"], "subs": set(), "d": d}
                    u["subs"].add(f"{rid}:{p['sub']}")
                    entries[e].append(p["code"])
                    big, up = flags(p["code"], s)
                    u["big"], u["up"] = big, up
                    for h in HORIZONS:
                        rz = realize(px, p["code"], e, h, cost)
                        if rz:
                            row = {"e": e, "net": rz[0], "bench": rz[1], "ref": rz[2], "cost": cost}
                            rows_by[p["sub"]][h].append(row)
                            rows_by["全部"][h].append(row)
                            for v, _ in variants:
                                if pass_filter(v, big, up):
                                    frows[v]["all"][h].append(row)
                                    if d >= RULE_DATE:
                                        frows[v]["live"][h].append(row)
                            n_used += h == 1
        for sub in ["全部"] + sub_order:
            stats[sub] = {str(h): summarize(rows_by[sub][h], h) for h in HORIZONS}
            for h in HORIZONS:
                st = stats[sub][str(h)]
                if st:
                    st["vd"] = verdict(st)
                    st["vds"] = verdict(st, "ts", "s1", "s2", "隨機選股")
            stats[sub]["best"] = best_horizon({h: stats[sub][str(h)] for h in HORIZONS})
        bh = stats["全部"]["best"]["h"]
        best_by_rid[rid] = stats["全部"]["best"]
        ent = {e: list(dict.fromkeys(c)) for e, c in entries.items()}
        curve = calendar_curve(px, ent, bh, cost)
        if curve:
            curve["h"] = bh
        last = days[-1] if days else None
        fstats = {v: {k: {str(h): summarize(frows[v][k][h], h) for h in HORIZONS} for k in ("all", "live")}
                  for v, _ in variants}
        reports.append({
            **meta[rid], "subs": ["全部"] + sub_order, "stats": stats, "curve": curve, "fstats": fstats,
            "first": days[0][0] if days else None, "last": last[0] if last else None,
            "last_file": last[2] if last else None, "n_days": len(days),
            "avg_picks": r4(sum(len(x[1]) for x in days) / max(1, len(days)), 1),
        })
        # 近期選股（最近 RECENT_DAYS 個交易日的檔案）實際表現
        cutoff = px.dates[max(0, px.N - RECENT_DAYS)]
        for d, plist, fname in days:
            if d < cutoff:
                continue
            e = px.first_after(d)
            for p in plist:
                rz = {h: realize(px, p["code"], e, h, cost) for h in set(RECENT_H) | {MAIN_H}}
                td = to_date(px, p["code"], e, cost)
                recent.append([
                    rid, d, p["code"], p["sub"], p["rank"], px.dates[e] if e is not None else None,
                    *[r4(rz[h][0]) if rz[h] else None for h in RECENT_H],
                    r4(rz[MAIN_H][0] - rz[MAIN_H][1]) if rz[MAIN_H] else None,
                    r4(td[0]) if td else None, r4(td[0] - td[1]) if td else None, td[2] if td else None,
                ])
        if last:
            latest_rows.append((rid, last))

    # ---- 篩選規則：全部報告合併（同一天同一檔只算一次）
    combo = {}
    for v, label in variants:
        rows = {k: defaultdict(list) for k in ("all", "live")}
        ent = defaultdict(list)
        for u in units_map.values():
            if not pass_filter(v, u.get("big"), u.get("up")):
                continue
            ent[u["e"]].append(u["code"])
            for h in HORIZONS:
                rz = realize(px, u["code"], u["e"], h, cost)
                if rz:
                    row = {"e": u["e"], "net": rz[0], "bench": rz[1], "ref": rz[2], "cost": cost}
                    rows["all"][h].append(row)
                    if u["d"] >= RULE_DATE:
                        rows["live"][h].append(row)
        cv = calendar_curve(px, ent, 20, cost) if ent else None
        if cv:
            cv["h"] = 20
            # 跟原始策略同一個起點，方便比較
        combo[v] = {"label": label, "stats": {k: {str(h): summarize(rows[k][h], h) for h in HORIZONS} for k in rows},
                    "curve": cv}
        st = combo[v]["stats"]["all"]["20"]
        if st:
            log(f"   [{market}] 合併・{label:<12} 20 日 n={st['n']} 淨 {st['avg']:+.2%} 勝率 {st['win']:.0%} 對大盤 {st['exc']:+.2%} (t={st['t']}, 前 {st['h1']} 後 {st['h2']})")

    # ---- 預測模型（以「進場日 × 股票」為一筆），每個持有天數各訓練一個
    units = list(units_map.values())
    for u in units:
        f = features(px, flows, u["code"], u["s"]) or {}
        u.update(f)
        u["consensus"] = len({k.split(":")[0] for k in u["subs"]})
        u["Y"] = {}
        for h in HORIZONS:
            rz = realize(px, u["code"], u["e"], h, cost)
            # 模型目標：選股超額（扣成本前報酬 − 等權市場），只比「同一天裡哪檔比較好」，不受大盤漲跌影響
            u["Y"][h] = (rz[0] + cost - rz[2], rz[0], rz[0] - rz[1]) if rz else None
    sub_keys = sorted({k for u in units for k in u["subs"]})
    models, finals = {}, {}
    for h in HORIZONS:
        for u in units:
            y = u["Y"][h]
            u["y"], u["net"], u["bx"] = y if y else (None, None, None)
        oos, final = walk_forward(px, units, sub_keys, h=h)
        ev = evaluate(oos, h=h)
        if ev and final:
            beta = final[0]
            names_x = ["截距"] + NUM_FEATS + sub_keys
            models[str(h)] = {**ev, "h": h, "coef": {k: r4(v, 5) for k, v in zip(names_x, beta.tolist())},
                              "from": px.dates[min(u["e"] for u in oos)] if oos else None}
            finals[h] = final
            log(f"   [{market}] {h:>2} 日模型樣本外 IC {ev['ic']} (t={ev['ic_t']})")

    # ---- 最新一期選股打分（每份報告最新一份；進場日可能還沒到）
    # 每檔股票用「點名它的報告」的最佳持有天數；被多份報告點名時，用其中 t 值最高那份的持有天數
    today = []
    groups = {}
    for rid, (d, plist, fname) in latest_rows:
        # 只拿最近 7 天內的報告來打分，太舊的不算「今日」
        if px.dates and d < px.dates[max(0, px.N - 6)]:
            continue
        s = px.last_upto(d)
        for p in plist:
            g = groups.get(p["code"])
            if g is None:
                g = groups[p["code"]] = {"code": p["code"], "subs": set(), "s": s, "reports": []}
            g["subs"].add(f"{rid}:{p['sub']}")
            g["s"] = max(g["s"], s)
            g["reports"].append({"r": rid, "sub": p["sub"], "rk": p["rank"], "d": d})
    rows = list(groups.values())
    for g in rows:
        g.update(features(px, flows, g["code"], g["s"]) or {})
        g["consensus"] = len({k.split(":")[0] for k in g["subs"]})
        rids_g = {r["r"] for r in g["reports"]}
        top = max(rids_g, key=lambda r: best_by_rid.get(r, {}).get("t") or -99)
        h = best_by_rid.get(top, {}).get("h", MAIN_H)
        g["h"] = h if h in finals else (MAIN_H if MAIN_H in finals else None)
        g["h_from"] = top
    scored = {}
    for h, (beta, mu, sd) in finals.items():
        if not rows:
            break
        X, _, _ = design(rows, sub_keys, mu, sd)
        preds = X @ beta
        pr = np.round(preds, 7)
        # 平均名次（同分同名次），0 = 最低；分數 = 在這一期名單裡的百分位
        order = [float((pr < v).sum() + ((pr == v).sum() - 1) / 2) for v in pr]
        for g, pv, rk in zip(rows, preds, order):
            scored[(g["code"], h)] = (float(pv), int(round(100 * rk / max(1, len(rows) - 1))), min(4, int(rk * 5 / len(rows))) + 1)
    for g in rows:
        h = g["h"]
        if h is None:
            continue
        pv, pct, qk = scored[(g["code"], h)]
        today.append({
            "c": g["code"], "n": names.get(g["code"], ""), "h": h, "h_from": g["h_from"],
            "score": pct, "pred": r4(pv, 5), "qk": qk,
            "scores": {str(hh): scored[(g["code"], hh)][1] for hh in finals},
            "cons": g["consensus"], "reports": g["reports"],
            "mom5": r4(g.get("mom5")), "mom20": r4(g.get("mom20")),
            "inst5": None if g.get("inst5") is None or not np.isfinite(g.get("inst5")) else int(g["inst5"]),
            "asof": px.dates[g["s"]] if g["s"] is not None and g["s"] >= 0 else None,
            "big": flags(g["code"], g["s"])[0], "up": flags(g["code"], g["s"])[1],
        })
    today.sort(key=lambda x: (-x["score"], -x["cons"]))
    return {
        "bench": BENCH_NAME[market], "cost": cost, "price_from": px.dates[0], "price_to": px.dates[-1],
        "reports": reports, "models": models, "today": today, "combo": combo,
        "rule": {"date": RULE_DATE, "big_pct": BIG_PCT, "ma": MKT_MA, "variants": [list(x) for x in variants],
                 "mkt_up_now": bool(UP[-1]) if len(UP) else None, "asof": px.dates[-1]},
        "recent_fields": ["r", "d", "c", "sub", "rk", "ed"] + [f"r{h}" for h in RECENT_H] + [f"x{MAIN_H}", "rt", "xt", "nt"],
        "recent": recent,
    }


def write_picks_hist(data: Path, picks, meta):
    """個股分析用：每檔台股被哪些報告、在哪天點名過。輸出 picks_hist.json。
    by_code[code] = [[報告序號, 日期, 分類序號, 名次], ...]"""
    rids = [r for r in picks if meta[r]["market"] == "tw"]
    subs, sub_idx, by_code = [], {}, {}
    for ri, rid in enumerate(rids):
        for d, pl, _ in picks[rid]:
            for p in pl:
                sub = p.get("sub") or ""
                if sub not in sub_idx:
                    sub_idx[sub] = len(subs); subs.append(sub)
                by_code.setdefault(p["code"], []).append([ri, d, sub_idx[sub], p.get("rank")])
    out = {"reports": [[r, meta[r]["name"]] for r in rids], "subs": subs, "by_code": by_code}
    (data / "picks_hist.json").write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    log(f"✅ picks_hist.json {(data / 'picks_hist.json').stat().st_size / 1024:.0f} KB，{len(by_code)} 檔")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--reports", default=str(HERE.parent.parent / "reports_his"))
    ap.add_argument("--data", default=str(HERE.parent / "data"))
    ap.add_argument("--fetch-us", action="store_true", help="用 yfinance 補抓美股收盤價")
    a = ap.parse_args()
    data = Path(a.data)
    picks, meta = load_picks(Path(a.reports), data / "wave.json")

    names = {}
    mp = data / "meta.json"
    if mp.exists():
        names = {c: v[0] for c, v in json.loads(mp.read_text(encoding="utf-8")).get("names", {}).items()}

    out = {"updated": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"), "horizons": list(HORIZONS),
           "main_h": MAIN_H, "markets": {}}

    px = load_tw_prices(data)
    flows = load_tw_flows(data, px)
    out["markets"]["tw"] = build_market("tw", px, flows, picks, meta, names)

    us_path = data / "raw/us/closes.json"
    if a.fetch_us and picks.get("us"):
        tick = {p["code"] for _, pl, _ in picks["us"] for p in pl}
        try:
            fetch_us(us_path, tick, min(d for d, _, _ in picks["us"]))
        except Exception as e:
            log(f"⚠️ 美股價格補抓失敗：{e}")
    upx = load_us_prices(us_path)
    if upx and upx.N > 30:
        out["markets"]["us"] = build_market("us", upx, None, picks, meta, {})
    else:
        last = picks.get("us", [])[-1] if picks.get("us") else None
        out["markets"]["us"] = {"bench": BENCH_NAME["us"], "pending": True,
                                "note": "美股收盤價尚未抓取（第一次排程執行後就會出現）",
                                "n_days": len(picks.get("us", [])),
                                "latest": {"d": last[0], "picks": [p["code"] for p in last[1]]} if last else None}

    (data / "picks.json").write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    write_picks_hist(data, picks, meta)
    sz = (data / "picks.json").stat().st_size
    log(f"✅ picks.json {sz / 1024:.0f} KB")
    for mk, m in out["markets"].items():
        for r in m.get("reports", []):
            bb = r["stats"]["全部"]["best"]
            log(f"   {r['name']:<14} 訊號最強 {bb['h_sig']} 日 t={bb['t_sig']}；扣成本最佳 {bb['h']} 日 t={bb['t']}（前半段挑 {bb['h_first']} 日 → 後半段 {bb['oos']}）{bb['note']}")
            for h in HORIZONS:
                st = r["stats"]["全部"][str(h)]
                if st:
                    log(f"      {h:>2} 日 n={st['n']:>5} 淨 {st['avg']:+.2%} 勝率 {st['win']:.0%} 對大盤 {st['exc']:+.2%} "
                        f"扣成本對等權 {st['seln']:+.2%} (t={st['tn']}, 前半 {st['n1']} 後半 {st['n2']})")

if __name__ == "__main__":
    sys.exit(main())
