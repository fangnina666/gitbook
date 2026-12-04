"""從 reports_his/*.md 解析各份報告「當天點名的股票」。

每份報告輸出 list[dict]：{"code", "sub", "rank"}
  sub  = 報告內的分組（例如綜合推薦的「動能・主攻」），回測會分組統計
  rank = 在報告中出現的順序（1 起算）

報告是 LLM 產生的 Markdown，格式隨時間改過好幾次，所以解析都用「容錯」寫法：
抓不到就回傳空 list，不丟例外。模型呼叫失敗的報告（內含 prompt 原文、或「純數字版」）一律略過，
避免把「輸入資料」誤當成「推薦名單」。
"""
from __future__ import annotations

import re

# 「純數字版」= Claude 額度不足時各 pipeline 改出的報告：只有程式算的候選名單，不是 AI 推薦，不納入回測
FAIL_MARKERS = ("模型未呼叫成功", "[[GEMINI_ERROR]]", "生成失敗", "請手動貼到模型", "純數字版")
TW_CODE = r"(?<![\d.])([1-9]\d{3})(?![\d.])"   # 4 碼、非 00 開頭（排除 ETF）


def failed(text: str) -> bool:
    head = text[:3000]
    return any(m in head for m in FAIL_MARKERS)


def _table_rows(lines):
    """回傳 Markdown 表格的資料列（略過表頭與分隔線），每列是 cell list。"""
    rows, in_tbl, hdr_seen = [], False, False
    for ln in lines:
        s = ln.strip()
        if s.startswith("|") and s.count("|") >= 3:
            cells = [c.strip() for c in s.strip("|").split("|")]
            if re.fullmatch(r"[\s:\-|]+", s):
                hdr_seen = True
                continue
            if not in_tbl:
                in_tbl, hdr_seen = True, False
                rows.append(("H", cells))
                continue
            rows.append(("R" if hdr_seen else "H", cells))
        else:
            in_tbl = False
    return rows


def _first_code(cell: str):
    m = re.match(r"\s*\**\s*" + TW_CODE, cell)
    return m.group(1) if m else None


def _dedup(picks):
    seen, out = set(), []
    for p in picks:
        if p["code"] in seen:
            continue
        seen.add(p["code"])
        p["rank"] = len(out) + 1
        out.append(p)
    return out


# ---------------------------------------------------------------- 法人偷偷買
def parse_stealth(text: str):
    """Top Picks（精選）＋表格中其他入選股。"""
    lines = text.splitlines()
    top, in_top = [], False
    for ln in lines:
        if re.match(r"^#+\s", ln):
            in_top = bool(re.search(r"Top\s*Picks", ln, re.I))
            continue
        if in_top:
            m = re.search(r"[（(]\s*" + TW_CODE, ln) or re.match(r"^\s*\d+\.\s*\**\s*" + TW_CODE, ln)
            if m:
                top.append(m.group(1))
    allc = []
    for kind, cells in _table_rows(lines):
        if kind == "R" and cells:
            c = _first_code(cells[0])
            if c:
                allc.append(c)
    top = list(dict.fromkeys(top))
    picks = [{"code": c, "sub": "Top Picks"} for c in top]
    picks += [{"code": c, "sub": "其他入選"} for c in dict.fromkeys(allc) if c not in top]
    return _dedup(picks)


# ---------------------------------------------------------------- 法人進出
FLOW_BUY = ("由賣轉買", "買超增加", "轉為買超", "轉買", "賣超減少", "買盤翻揚", "法人買超", "持續買超")
FLOW_SELL = ("由買轉賣", "賣超增加", "買超減少", "轉為賣超", "轉賣", "買盤轉弱", "法人賣超", "持續賣超", "減碼")


def parse_flows(text: str):
    """綜合表每一列。分組：法人共振標記（🔥🧲）、其餘依列內第一個方向詞分偏多／偏空。"""
    picks = []
    for kind, cells in _table_rows(text.splitlines()):
        if kind != "R" or not cells:
            continue
        c = _first_code(cells[0])
        if not c:
            continue
        row = " ".join(cells[1:])
        if "🔥" in row or "法人共振" in row:
            sub = "法人共振"
        else:
            pos = [(row.find(k), k) for k in FLOW_BUY + FLOW_SELL if k in row]
            if pos:
                first = min(pos)[1]
                sub = "偏多（轉買／加碼）" if first in FLOW_BUY else "偏空（轉賣／減碼）"
            else:
                sub = "未標方向"
        picks.append({"code": c, "sub": sub})
    return _dedup(picks)


# ---------------------------------------------------------------- 券商分點
def parse_broker(text: str):
    """券商分點異常名單：取文件中第一個有股票代號的表格（後面附帶的 WaveScore 表格另外回測，不算）。

    分組：表格前 5 名 vs 其餘。
    """
    lines = text.splitlines()
    codes, started = [], False
    for kind, cells in _table_rows(lines):
        if kind == "H":
            if started:
                break
            continue
        c = next((x for x in (_first_code(cell) for cell in cells[:2]) if x), None)
        if c:
            codes.append(c)
            started = True
    if not codes:  # 沒有表格的版本：從條列項目抓「2892 第一金」這種寫法
        for ln in lines:
            m = re.match(r"^\s*(?:[-*]|\d+\.)\s*\**\s*" + TW_CODE + r"\s*\S", ln)
            if m:
                codes.append(m.group(1))
            if "WaveScore" in ln and codes:
                break
    codes = list(dict.fromkeys(codes))
    return _dedup([{"code": c, "sub": "前 5 名" if i < 5 else "其餘"} for i, c in enumerate(codes)])


# ---------------------------------------------------------------- 綜合推薦
def _reco_bucket(label: str, heading: str):
    t = label + " " + heading
    if "反轉" in t:
        return "反轉候選（風險）"
    if "熱門" in t or "強勢" in t:
        return "熱門／強勢"
    if "動能" in t:
        return "動能・次要" if ("次" in heading or "🟡" in heading or "觀察" in heading) else "動能・主攻"
    if "低基期" in t or "中線" in t:
        return "低基期・觀察" if ("觀察" in heading or "🟡" in heading) else "低基期・主攻"
    if "隱性" in t:
        return "隱性潛力"
    return None


def parse_reco(text: str):
    lines = text.splitlines()
    picks, heading = [], ""
    for ln in lines:
        s = ln.strip().strip("*").strip()
        if re.match(r"^#+\s", ln) or (re.fullmatch(r"【[^】]*】", s) and not re.search(TW_CODE, s)):
            heading = ln  # 「### 🟢 主攻」或單獨一行的「【次動能觀察】」都當成段落標題
            continue
        # 【2382 廣達｜熱門股｜產業：AI伺服器】或不加括號的「2367 燿華｜熱門股｜產業：PCB製造」
        for m in re.finditer(r"(?:【|^)\s*\**\s*" + TW_CODE + r"[^｜|】\n]{0,20}[｜|]\s*([^｜|】]+)", s):
            b = _reco_bucket(m.group(2), heading)
            if b:
                picks.append({"code": m.group(1), "sub": b})
        # 舊版：#### 【強勢波段型】 下面的條列
        if "【" not in ln:
            m = re.match(r"^\s*(?:[-*]|\d+\.)\s*\**\s*" + TW_CODE, ln)
            if m and heading:
                b = _reco_bucket("", heading)
                if b:
                    picks.append({"code": m.group(1), "sub": b})
    if not picks:  # 最舊版只有「操作建議表格」
        for kind, cells in _table_rows(lines):
            if kind == "R" and cells and _first_code(cells[0]):
                period = cells[-1] if cells else ""
                sub = "隱性潛力" if "隱性" in period else ("低基期・主攻" if "中線" in period else "熱門／強勢")
                picks.append({"code": _first_code(cells[0]), "sub": sub})
    return _dedup(picks)


# ---------------------------------------------------------------- 美股
US_TICKER = r"\b([A-Z]{1,5}(?:\.[A-Z])?)\b"
US_STOP = {"ADR", "ETF", "CEO", "CFO", "EPS", "FCF", "AI", "MA", "MACD", "RSI", "SOX", "TSM", "ENTRY", "TOP", "OSINT",
           "USD", "NT", "EV", "PE", "P", "E", "OK", "Q", "YOY", "QOQ", "GPU", "CPU", "HBM", "LNG", "API", "S", "N", "A",
           "SEC", "FOMC", "CPI", "PPI", "GDP", "VIX", "SPX", "NDX", "IT", "US", "TW", "IPO", "M", "B", "K", "T", "ID",
           "EBITDA", "ROE", "ROIC", "CMF", "OBV", "DMA", "SMA", "EMA", "ATR", "KD", "NA", "TBD", "PCB", "IC"}


def parse_us(text: str):
    """美股：Top Picks／重點觀察標的段落；沒有的話用個股速覽表格。"""
    lines = text.splitlines()
    top, in_top = [], False
    for ln in lines:
        if re.match(r"^#+\s", ln):
            in_top = bool(re.search(r"Top\s*Picks|重點觀察|ENTRY", ln, re.I))
            continue
        if in_top:
            if not re.match(r"^\s*(?:\d+[.)]|[-*]|\|)", ln):
                continue
            head = ln[:120].split("：")[0].split(":")[0]
            m = re.search(r"[（(]\s*" + US_TICKER + r"\s*[)）]", head) or \
                re.match(r"^\s*(?:\d+[.)]|[-*]|\|)\s*\**\s*" + US_TICKER, head)
            if m and m.group(1) not in US_STOP:
                top.append(m.group(1))
    table = []
    in_tbl_sec = False
    for ln in lines:
        if re.match(r"^#+\s", ln):
            in_tbl_sec = "速覽" in ln
            continue
        if in_tbl_sec:
            m = re.match(r"^\s*\|\s*\**" + US_TICKER + r"\**\s*\|", ln)
            if m and m.group(1) not in US_STOP:
                table.append(m.group(1))
    top = list(dict.fromkeys(top))
    picks = [{"code": c, "sub": "Top Picks"} for c in top]
    picks += [{"code": c, "sub": "速覽其他"} for c in dict.fromkeys(table) if c not in top]
    return _dedup(picks)


REPORTS = [
    # id, 名稱, 檔名前綴, parser, 市場
    ("stealth", "法人偷偷買", "result_法人偷偷買_", parse_stealth, "tw"),
    ("flows", "法人進出 (T86)", "result_法人進出_", parse_flows, "tw"),
    ("broker", "台股券商分點", "result_台股券商分點_", parse_broker, "tw"),
    ("reco", "綜合推薦", "result_combined_reco_", parse_reco, "tw"),
    ("us", "美股", "result_美股_", parse_us, "us"),
]
