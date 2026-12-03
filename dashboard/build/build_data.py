#!/usr/bin/env python3
"""
StockBook Dashboard 資料建置

讀取：
  - stock_legal_info：三大法人（data/t86/flows/*.parquet、data/t86/raw/T86_*.json、TPEX_*.json）
  - stock_wave_score：WaveScore 每日報告（reports/、reports_his/*/wave_score_report_YYYYMMDD.xlsx）、產業別.xlsx
  - 本資料夾的快取：data/raw/closes/YYYYMM.json（每日收盤價）、data/raw/tpex/YYYYMM.json（上櫃法人）

輸出到 data/：
  meta.json     日期、股票名稱／產業／市場
  market.json   每日市場法人買賣超金額、加權指數、0050
  wave.json     每日 WaveScore 入選名單
  m/YYYYMM.json 每月各股收盤價與法人買賣超（張）

--fetch 會向證交所／櫃買補抓缺少的收盤價與上櫃法人資料（需在 GitHub Actions 等可連線環境執行）。
"""
from __future__ import annotations

import argparse
import glob
import json
import os
import random
import re
import sys
import time
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path

import pandas as pd

UA = {"User-Agent": "Mozilla/5.0 (StockBook dashboard builder)", "Accept": "application/json,text/plain,*/*"}
CODE_RE = re.compile(r"^\d{4}$")
WAVE_TOP = 30  # 每日只保留 WaveScore 前 30 名


def log(*a):
    print(*a, flush=True)


def num(s):
    try:
        return float(str(s).replace(",", "").strip())
    except Exception:
        return None


def ymd(ts) -> str:
    return pd.Timestamp(ts).strftime("%Y%m%d")


# ---------------------------------------------------------------- 月份快取 I/O
class MonthStore:
    """{YYYYMMDD: payload}，依月份存成 data/raw/<kind>/YYYYMM.json。"""

    def __init__(self, root: Path):
        self.root = root
        root.mkdir(parents=True, exist_ok=True)
        self.data: dict[str, dict] = {}
        self.dirty: set[str] = set()
        for f in sorted(root.glob("*.json")):
            try:
                self.data.update(json.loads(f.read_text(encoding="utf-8")))
            except Exception as e:
                log(f"⚠️ 讀取快取失敗 {f}: {e}")

    def get(self, d):
        return self.data.get(d)

    def put(self, d, v):
        self.data[d] = v
        self.dirty.add(d[:6])

    def save(self):
        by_m = defaultdict(dict)
        for d, v in self.data.items():
            if d[:6] in self.dirty:
                by_m[d[:6]][d] = v
        for m, rows in by_m.items():
            (self.root / f"{m}.json").write_text(
                json.dumps(dict(sorted(rows.items())), ensure_ascii=False, separators=(",", ":")),
                encoding="utf-8")
        self.dirty.clear()


# ---------------------------------------------------------------- 抓取（僅 --fetch）
_last = [0.0]


def http_json(url, params, tries=4):
    import requests
    for k in range(tries):
        gap = random.uniform(2.2, 3.5) - (time.time() - _last[0])
        if gap > 0:
            time.sleep(gap)
        try:
            r = requests.get(url, params=params, headers=UA, timeout=30)
            _last[0] = time.time()
            if r.status_code == 429 or r.status_code >= 500:
                raise RuntimeError(f"HTTP {r.status_code}")
            r.raise_for_status()
            return r.json()
        except Exception as e:
            _last[0] = time.time()
            wait = 6 * (2 ** k) + random.uniform(0, 3)
            log(f"   ⚠️ {url.split('/')[2]} {params.get('date')} 失敗（{e}），{wait:.0f}s 後重試")
            time.sleep(wait)
    return None


def _tables(j):
    tables = list((j or {}).get("tables") or [])
    for k in list((j or {}).keys()):
        m = re.fullmatch(r"fields(\d+)", k)
        if m:
            tables.append({"title": j.get(f"subtitle{m.group(1)}", ""), "fields": j[k], "data": j.get(f"data{m.group(1)}")})
    return tables


def _closes_from(tables) -> dict[str, float]:
    out = {}
    for t in tables:
        fields = [re.sub(r"\s+", "", str(f)) for f in (t.get("fields") or [])]
        i_code = next((i for i, f in enumerate(fields) if re.search(r"(證券)?代號$", f)), None)
        i_close = next((i for i, f in enumerate(fields) if re.fullmatch(r"收盤(價)?", f)), None)
        if i_code is None or i_close is None:
            continue
        for r in t.get("data") or []:
            code = str(r[i_code]).strip()
            c = num(r[i_close])
            if c and c > 0 and (CODE_RE.match(code) or code == "0050"):
                out[code] = c
    return out


def _taiex_from(tables):
    for t in tables:
        for r in t.get("data") or []:
            if r and str(r[0]).strip() == "發行量加權股價指數":
                v = num(r[1])
                if v:
                    return v
    return None


def fetch_closes(d: str) -> dict | None:
    out = {}
    j = http_json("https://www.twse.com.tw/rwd/zh/afterTrading/MI_INDEX",
                  {"date": d, "type": "ALLBUT0999", "response": "json"})
    if j and j.get("stat", "OK") in ("OK", "ok") or (j and j.get("tables")):
        tb = _tables(j)
        out.update(_closes_from(tb))
        tx = _taiex_from(tb)
        if tx is None:
            j2 = http_json("https://www.twse.com.tw/rwd/zh/afterTrading/MI_INDEX",
                           {"date": d, "type": "IND", "response": "json"})
            tx = _taiex_from(_tables(j2)) if j2 else None
        if tx:
            out["TAIEX"] = tx
    n_tw = len(out)
    j = http_json("https://www.tpex.org.tw/www/zh-tw/afterTrading/dailyQuotes",
                  {"date": f"{d[:4]}/{d[4:6]}/{d[6:]}", "response": "json"})
    if j:
        for k, v in _closes_from(_tables(j)).items():
            out.setdefault(k, v)
    log(f"   💲 {d} 收盤價 上市 {n_tw}／合計 {len(out)}")
    return out if len(out) > 500 else None


TPEX_IDX = {"f": 10, "i": 13, "d": 22, "t": 23}


def parse_tpex_table(t) -> dict:
    fields = t.get("fields") or []
    if len(fields) < 24:
        return {}
    out = {}
    for r in t.get("data") or []:
        code = str(r[0]).strip()
        if not CODE_RE.match(code) or code.startswith("00"):
            continue
        out[code] = [str(r[1]).strip(), int(num(r[10]) or 0), int(num(r[13]) or 0), int(num(r[22]) or 0)]
    return out


def fetch_tpex_flows(d: str) -> dict | None:
    j = http_json("https://www.tpex.org.tw/www/zh-tw/insti/dailyTrade",
                  {"type": "Daily", "sect": "EW", "response": "json", "date": f"{d[:4]}/{d[4:6]}/{d[6:]}"})
    t = ((j or {}).get("tables") or [{}])[0]
    out = parse_tpex_table(t)
    log(f"   🏦 {d} 上櫃法人 {len(out)} 檔")
    return out or None


# ---------------------------------------------------------------- 讀 repo 資料
T86_COLS = {
    "fx": r"^外(陸)?資.*買賣超股數.*不含外資自營商",
    "fd": r"^外資自營商買賣超股數$",
    "it": r"^投信買賣超股數$",
    "dl": r"^自營商買賣超股數$",
}


def parse_t86_raw(j) -> dict:
    fields = [re.sub(r"\s+", "", f) for f in j.get("fields") or []]
    idx = {}
    for k, pat in T86_COLS.items():
        idx[k] = next((i for i, f in enumerate(fields) if re.search(pat, f)), None)
    if idx["fx"] is None or idx["it"] is None:
        return {}
    out = {}
    for r in j.get("data") or []:
        code = str(r[0]).strip()
        if not CODE_RE.match(code) or code.startswith("00"):
            continue
        g = lambda k: int(num(r[idx[k]]) or 0) if idx[k] is not None else 0
        out[code] = [str(r[1]).strip(), g("fx") + g("fd"), g("it"), g("dl")]
    return out


def load_twse_flows(legal: Path) -> dict[str, dict]:
    """{date: {code: [name, foreign, it, dealer]}}（股）；包含 2026-11 起已併入的上櫃。"""
    by_date: dict[str, dict] = {}
    files = {}
    for f in glob.glob(str(legal / "data/t86/flows/**/*.parquet"), recursive=True):
        files.setdefault(os.path.basename(f), f)  # 同名檔內容相同，取一份
    for base, f in sorted(files.items()):
        m = re.search(r"(\d{8})", base)
        if not m:
            continue
        try:
            df = pd.read_parquet(f)
        except Exception as e:
            log(f"⚠️ {f}: {e}")
            continue
        rows = {}
        for r in df.itertuples(index=False):
            code = str(r.ticker).strip()
            if CODE_RE.match(code) and not code.startswith("00"):
                rows[code] = [str(r.name).strip(), int(r.foreign_net or 0), int(r.it_net or 0), int(r.dealer_net or 0)]
        if rows:
            by_date[m.group(1)] = rows
    # flows 缺的日子用原始 T86 補
    n_raw = 0
    for f in glob.glob(str(legal / "data/t86/raw/**/T86_*.json"), recursive=True):
        d = re.search(r"(\d{8})", os.path.basename(f)).group(1)
        if d in by_date:
            continue
        try:
            j = json.loads(Path(f).read_text(encoding="utf-8"))
        except Exception:
            continue
        if j.get("stat") != "OK":
            continue
        rows = parse_t86_raw(j)
        if rows:
            by_date[d] = rows
            n_raw += 1
    # 去掉週末與「跟前一天完全一樣」的檔案（休市日被重複存檔）
    clean, prev = {}, None
    for d in sorted(by_date):
        if datetime.strptime(d, "%Y%m%d").weekday() >= 5:
            continue
        if prev is not None and by_date[d] == prev:
            continue
        clean[d] = prev = by_date[d]
    log(f"📥 上市法人：{len(clean)} 個交易日（原始 T86 補 {n_raw} 天，剔除 {len(by_date) - len(clean)} 個週末／重複日）")
    return clean


def load_wave(wave: Path) -> dict[str, list]:
    cand: dict[str, list[tuple[str, str]]] = defaultdict(list)
    for f in glob.glob(str(wave / "reports_his/*/wave_score_report_*.xlsx")) + \
             glob.glob(str(wave / "reports/wave_score_report_*.xlsx")):
        d = re.search(r"wave_score_report_(\d{8})\.xlsx$", f)
        if not d:
            continue
        parent = os.path.basename(os.path.dirname(f))
        key = "9999" if parent == "reports" else parent  # reports/ 視為最新
        cand[d.group(1)].append((key, f))
    out = {}
    for d, lst in sorted(cand.items()):
        for _, f in sorted(lst, reverse=True):
            try:
                df = pd.read_excel(f)
            except Exception:
                continue
            if "wave_score" not in df.columns or df.empty:
                continue
            df = df.sort_values("wave_score", ascending=False).reset_index(drop=True)
            rows = []
            for k, r in df.head(WAVE_TOP).iterrows():
                code = str(r.get("ticker")).strip().split(".")[0]
                if not re.fullmatch(r"\d{4,6}[A-Z]?", code):
                    continue
                def fv(c, nd=3):
                    v = r.get(c)
                    try:
                        v = float(v)
                        return None if v != v else round(v, nd)
                    except Exception:
                        return None
                rows.append([code, k + 1, fv("wave_score"), str(r.get("評級") or "").strip(),
                             fv("broker_focus_score"), fv("inst_acc_score"), fv("inst_surge_score"),
                             int(fv("連買天數", 0) or 0), str(r.get("趨勢摘要") or "").replace("nan", "").strip()])
            if rows:
                out[d] = rows
                break
    log(f"📥 WaveScore：{len(out)} 天")
    return out


def load_industry(wave: Path) -> dict[str, str]:
    p = wave / "產業別.xlsx"
    out = {}
    if p.exists():
        df = pd.read_excel(p, dtype=str)
        for r in df.itertuples(index=False):
            out[str(r[0]).strip()] = str(r[2]).strip()
    return out


# ---------------------------------------------------------------- 主流程
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--legal", required=True)
    ap.add_argument("--wave", required=True)
    ap.add_argument("--out", default=str(Path(__file__).resolve().parent.parent / "data"))
    ap.add_argument("--fetch", action="store_true", help="向證交所／櫃買補抓缺少資料")
    ap.add_argument("--max-fetch", type=int, default=400, help="本次最多補抓幾個交易日")
    ap.add_argument("--time-budget", type=int, default=150, help="抓取最多花幾分鐘")
    a = ap.parse_args()

    legal, wave, out = Path(a.legal), Path(a.wave), Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    closes = MonthStore(out / "raw/closes")
    tpex = MonthStore(out / "raw/tpex")

    tw = load_twse_flows(legal)
    dates = sorted(tw)

    # 上櫃法人：repo 內已有的 TPEX_*.json 先放進快取
    for f in glob.glob(str(legal / "data/t86/raw/**/TPEX_*.json"), recursive=True):
        d = re.search(r"(\d{8})", os.path.basename(f)).group(1)
        if tpex.get(d) is None:
            try:
                rows = parse_tpex_table(json.loads(Path(f).read_text(encoding="utf-8")))
                if rows:
                    tpex.put(d, rows)
            except Exception:
                pass

    if a.fetch:
        t0 = time.time()
        todo = [d for d in reversed(dates)
                if not (closes.get(d) and "0050" in closes.get(d))
                or (len(tw[d]) < 1500 and not tpex.get(d))]
        log(f"🌐 需補抓 {len(todo)} 個交易日（本次上限 {a.max_fetch}）")
        for n, d in enumerate(todo[: a.max_fetch]):
            if time.time() - t0 > a.time_budget * 60:
                log("⏱️ 超過時間預算，下次排程繼續")
                break
            if not (closes.get(d) and "0050" in closes.get(d)):
                c = fetch_closes(d)
                if c:
                    closes.put(d, c)
            if len(tw[d]) < 1500 and not tpex.get(d):
                t = fetch_tpex_flows(d)
                if t:
                    tpex.put(d, t)
            if n % 10 == 9:
                closes.save(); tpex.save()
        closes.save(); tpex.save()

    # repo 內的 CLOSE_*.json 當備援（不含 0050，所以不寫入快取）
    seed_close = {}
    for f in glob.glob(str(legal / "data/t86/raw/**/CLOSE_*.json"), recursive=True):
        d = re.search(r"(\d{8})", os.path.basename(f)).group(1)
        try:
            seed_close[d] = json.loads(Path(f).read_text(encoding="utf-8"))
        except Exception:
            pass

    industry = load_industry(wave)
    wave_days = load_wave(wave)

    # ---- 合併
    names: dict[str, list] = {}
    flows: dict[str, dict] = {}
    for d in dates:
        rows = {c: v[1:] for c, v in tw[d].items()}
        mk = {c: "上市" for c in rows}
        for c, v in (tpex.get(d) or {}).items():
            if c not in rows:
                rows[c] = v[1:]
            mk[c] = "上櫃"
            names.setdefault(c, [v[0], industry.get(c, ""), "上櫃"])
            names[c][2] = "上櫃"
        for c, v in tw[d].items():
            if c not in names:
                names[c] = [v[0], industry.get(c, ""), "上市"]
            else:
                names[c][0] = v[0]
        flows[d] = rows
    # tw flows 從 2026-11 起混入上櫃股，用 tpex 快取判斷市場
    otc = set()
    for d, v in tpex.data.items():
        otc.update(v.keys())
    for c in names:
        names[c][2] = "上櫃" if c in otc else "上市"

    def close_of(d):
        return closes.get(d) or seed_close.get(d) or {}

    codes = sorted(names)
    months = sorted({d[:6] for d in dates})
    (out / "m").mkdir(exist_ok=True)
    for m in months:
        md = [d for d in dates if d[:6] == m]
        s = {}
        for c in codes:
            cc, ff, ii, dd = [], [], [], []
            any_ = False
            for d in md:
                px = close_of(d).get(c)
                fl = flows[d].get(c)
                cc.append(px)
                if fl:
                    ff.append(round(fl[0] / 1000)); ii.append(round(fl[1] / 1000)); dd.append(round(fl[2] / 1000))
                else:
                    ff.append(None); ii.append(None); dd.append(None)
                any_ = any_ or px is not None or fl is not None
            if any_:
                s[c] = [cc, ff, ii, dd]
        (out / "m" / f"{m}.json").write_text(
            json.dumps({"dates": md, "s": s}, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")

    # ---- 市場彙總（金額：億元）
    mk = {"dates": [], "f": [], "i": [], "d": [], "taiex": [], "etf0050": [], "adv": [], "dec": [], "cov": []}
    prev = {}
    for d in dates:
        px = close_of(d)
        sf = si = sd = 0.0
        hit = 0
        for c, (f, i, dl) in flows[d].items():
            p = px.get(c)
            if p:
                sf += f * p; si += i * p; sd += dl * p; hit += 1
        adv = sum(1 for c, p in px.items() if c in prev and CODE_RE.match(c) and p > prev[c])
        dec = sum(1 for c, p in px.items() if c in prev and CODE_RE.match(c) and p < prev[c])
        mk["dates"].append(d)
        mk["f"].append(round(sf / 1e8, 2) if hit else None)
        mk["i"].append(round(si / 1e8, 2) if hit else None)
        mk["d"].append(round(sd / 1e8, 2) if hit else None)
        mk["taiex"].append(px.get("TAIEX"))
        mk["etf0050"].append(px.get("0050"))
        mk["adv"].append(adv if prev else None)
        mk["dec"].append(dec if prev else None)
        mk["cov"].append(round(hit / max(1, len(flows[d])), 3))
        if px:
            prev = px
    (out / "market.json").write_text(json.dumps(mk, separators=(",", ":")), encoding="utf-8")

    (out / "wave.json").write_text(json.dumps({
        "fields": ["code", "rank", "score", "grade", "broker", "acc", "surge", "streak", "trend"],
        "days": wave_days}, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")

    for c, v in wave_days.items():
        for r in v:
            names.setdefault(r[0], ["", industry.get(r[0], ""), ""])

    n_px = sum(1 for d in dates if close_of(d))
    meta = {
        "updated": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "dates": dates,
        "months": months,
        "names": names,
        "coverage": {"days": len(dates), "price_days": n_px,
                     "otc_days": sum(1 for d in dates if len(flows[d]) > 1500),
                     "wave_days": len(wave_days)},
    }
    (out / "meta.json").write_text(json.dumps(meta, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    log(f"✅ 完成：{len(dates)} 交易日（{dates[0]}~{dates[-1]}），有收盤價 {n_px} 天，{len(codes)} 檔")
    if n_px < len(dates):
        log(f"   ⚠️ 尚有 {len(dates) - n_px} 天缺收盤價")


if __name__ == "__main__":
    sys.exit(main())
