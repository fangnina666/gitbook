#!/usr/bin/env python3
"""
大盤籌碼概況（市場總覽最上方）：三大法人買賣金額、融資融券餘額的官方全市場合計。

跟 build_data.py 分開，因為那支要等 WaveScore 跑完（常到半夜），這支只抓四個合計數字，
收盤後一公布就能更新。由 scripts/conductor.py 觸發，.github/workflows/summary.yml 執行。

來源（上市＝證交所、上櫃＝櫃買中心）與公布時間：
  三大法人買賣金額  BFI82U、insti/summary       下午 3 點多
  融資融券合計      MI_MARGN(MS)、margin/balance  晚上（約 21:00 後，時間不固定）

輸出 data/summary.json：
  {"updated": ISO, "days": {"YYYYMMDD": {
      "idx":  [加權指數, 漲跌點數, 上市成交金額(億)],
      "inst": {"tw"|"otc": {"f"|"i"|"d": [買進, 賣出]}},              # 億元；f 外資 i 投信 d 自營（自行＋避險）
      "mg":   {"tw"|"otc": {"a": [融資金額餘額, 增減](億), "m": [融資餘額, 增減](張), "s": [融券餘額, 增減](張)}}}}}
還沒公布的部分就不會有該 key；每次執行都會補最近幾天缺的部分。
"""
from __future__ import annotations

import argparse
import json
import random
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import requests

TPE = timezone(timedelta(hours=8))
UA = {"User-Agent": "Mozilla/5.0 (StockBook dashboard builder)", "Accept": "application/json,text/plain,*/*"}
TWSE = "https://www.twse.com.tw/rwd/zh"
TPEX = "https://www.tpex.org.tw/www/zh-tw"
MARKETS = ("tw", "otc")


def log(*a):
    print(*a, flush=True)


def num(s) -> float:
    return float(str(s).replace(",", "").strip())


def get_json(url: str, params: dict, tries: int = 4) -> dict:
    """抓一個 JSON；重試後仍失敗就丟出例外（跟「還沒公布」分開）。"""
    for k in range(tries):
        try:
            r = requests.get(url, params=params, headers=UA, timeout=40)
            r.raise_for_status()
            j = r.json()
            time.sleep(random.uniform(2.0, 3.0))  # 同一個網站兩次請求的間隔
            return j
        except (requests.RequestException, ValueError) as e:
            if k == tries - 1:
                raise
            wait = 5 * 2 ** k + random.uniform(0, 3)
            log(f"   ⚠️ {url.rsplit('/', 1)[-1]} 失敗（{type(e).__name__}），{wait:.0f}s 後重試")
            time.sleep(wait)
    raise AssertionError


def slash(d: str) -> str:
    return f"{d[:4]}/{d[4:6]}/{d[6:]}"


# ---------------------------------------------------------------- 解析
# 解析函式：還沒公布／休市回傳 None；欄位跟預期不同則丟出 ValueError，不存錯的數字。
def _inst(rows: dict[str, list], f: str, i: str, dealers: tuple[str, ...], total: str) -> dict | None:
    if not rows:
        return None
    try:
        raw = {
            "f": [num(x) for x in rows[f][:2]],
            "i": [num(x) for x in rows[i][:2]],
            "d": [sum(num(rows[k][n]) for k in dealers) for n in (0, 1)],
        }
        net_total = num(rows[total][2])
    except KeyError as e:
        raise ValueError(f"三大法人表缺少項目 {e}，現有 {list(rows)}") from e
    if raw["f"][0] <= 0:
        return None
    net = sum(b - s for b, s in raw.values())
    if abs(net - net_total) > 1000:
        raise ValueError(f"三大法人加總 {net:.0f} 與官方合計 {net_total:.0f} 不符")
    return {k: [round(x / 1e8, 2) for x in v] for k, v in raw.items()}


def parse_inst_tw(j: dict, d: str) -> dict | None:
    if j.get("stat") != "OK" or j.get("date") != d:
        return None
    rows = {str(r[0]).strip(): r[1:] for r in j.get("data") or []}
    return _inst(rows, "外資及陸資(不含外資自營商)", "投信", ("自營商(自行買賣)", "自營商(避險)"), "合計")


def parse_inst_otc(j: dict, d: str) -> dict | None:
    if j.get("date") != d:
        return None
    t = (j.get("tables") or [{}])[0]
    rows = {str(r[0]).strip(): r[1:] for r in t.get("data") or []}  # strip 也會去掉全形空白
    return _inst(rows, "外資及陸資(不含自營商)", "投信", ("自營商合計",), "三大法人合計*")


def _margin(m: list[float], s: list[float], a: list[float]) -> dict | None:
    """m／s／a 各為 [增加, 減少, 償還, 前日餘額, 今日餘額]；張、張、仟元。"""
    if m[4] <= 0 or a[4] <= 0:
        return None
    for name, v in (("融資", m), ("融券", s), ("融資金額", a)):
        if abs(v[3] + v[0] - v[1] - v[2] - v[4]) > max(50, abs(v[4]) * 0.001):
            raise ValueError(f"{name}餘額對不起來：{v}")
    return {"a": [round(a[4] / 1e5, 2), round((a[4] - a[3]) / 1e5, 2)],
            "m": [int(m[4]), int(m[4] - m[3])],
            "s": [int(s[4]), int(s[4] - s[3])]}


def parse_margin_tw(j: dict, d: str) -> dict | None:
    if j.get("stat") != "OK" or j.get("date") != d:
        return None
    t = next((t for t in j.get("tables") or [] if t.get("data")), None)
    if not t:
        return None
    if t["fields"] != ["項目", "買進", "賣出", "現金(券)償還", "前日餘額", "今日餘額"]:
        raise ValueError(f"MI_MARGN 欄位改變：{t['fields']}")
    rows = {str(r[0]).strip(): [num(x) for x in r[1:]] for r in t["data"]}
    s = rows["融券(交易單位)"]
    return _margin(rows["融資(交易單位)"], [s[1], s[0], *s[2:]], rows["融資金額(仟元)"])


def parse_margin_otc(j: dict, d: str) -> dict | None:
    if j.get("date") != d:
        return None
    t = next((t for t in j.get("tables") or [] if t.get("summary")), None)
    if not t:
        return None
    f = [str(x).strip() for x in t["fields"]]
    rows = {str(r[1]).strip(): r for r in t["summary"]}
    pick = lambda row, names: [num(rows[row][f.index(n)]) for n in names]  # noqa: E731
    fm = ("資買", "資賣", "現償", "前資餘額(張)", "資餘額")
    return _margin(pick("合計(張)", fm),
                   pick("合計(張)", ("券賣", "券買", "券償", "前券餘額(張)", "券餘額")),
                   pick("融資金(仟元)", fm))


# ---------------------------------------------------------------- 抓取
SOURCES = {
    ("inst", "tw"): (lambda d: (f"{TWSE}/fund/BFI82U", {"type": "day", "dayDate": d, "response": "json"}), parse_inst_tw),
    ("mg", "tw"): (lambda d: (f"{TWSE}/marginTrading/MI_MARGN", {"date": d, "selectType": "MS", "response": "json"}), parse_margin_tw),
    ("inst", "otc"): (lambda d: (f"{TPEX}/insti/summary", {"type": "Daily", "date": slash(d), "response": "json"}), parse_inst_otc),
    ("mg", "otc"): (lambda d: (f"{TPEX}/margin/balance", {"date": slash(d), "response": "json"}), parse_margin_otc),
}


def fetch_index(month: str) -> dict[str, list]:
    """當月每個交易日的 [加權指數, 漲跌點數, 成交金額(億)]。"""
    j = get_json(f"{TWSE}/afterTrading/FMTQIK", {"date": month + "01", "response": "json"})
    if j.get("stat") != "OK":
        return {}
    f = j["fields"]
    ic, ig, ia = f.index("發行量加權股價指數"), f.index("漲跌點數"), f.index("成交金額")
    out = {}
    for r in j["data"]:
        y, m, d = r[0].strip().split("/")
        out[f"{int(y) + 1911}{m}{d}"] = [num(r[ic]), num(r[ig]), round(num(r[ia]) / 1e8, 1)]
    return out


def update(days: dict[str, dict], start: date, end: date, refresh: str | None,
           catch_up: bool, budget_min: float) -> int:
    """由新到舊補 start～end 缺的部分；refresh 那天的法人金額即使有了也重抓一次。
    catch_up：start 之前缺一部分的日子也一起補。回傳最新一天的失敗次數（舊的失敗下次會再補）。"""
    deadline = time.time() + budget_min * 60
    months, x = [], start.replace(day=1)
    while x <= end:
        months.append(f"{x:%Y%m}")
        x = (x + timedelta(days=32)).replace(day=1)
    index: dict[str, list] = {}
    for m in months:
        try:
            index.update(fetch_index(m))
        except Exception as e:  # noqa: BLE001  指數抓不到不影響籌碼
            log(f"⚠️ {m} 加權指數抓取失敗：{e}")
    a, b = f"{start:%Y%m%d}", f"{end:%Y%m%d}"
    # 今天可能還沒列進每月成交資訊，所以平日一律直接問問看
    todo = sorted({d for d in index if a <= d <= b} | ({b} if end.weekday() < 5 else set())
                  | ({d for d in days if d < a} if catch_up else set()), reverse=True)

    def run(market: str) -> tuple[list, int]:
        got, bad = [], 0
        for d in todo:
            if time.time() > deadline:
                log(f"⏱️ {market} 超過時間預算，剩下的下次再補")
                break
            for kind in ("inst", "mg"):
                have = market in days.get(d, {}).get(kind, {})
                if have and not (kind == "inst" and d == refresh):
                    continue
                req, parse = SOURCES[kind, market]
                try:
                    v = parse(get_json(*req(d)), d)
                except Exception as e:  # noqa: BLE001  單一來源失敗不擋其他
                    log(f"⚠️ {d} {kind}/{market}：{type(e).__name__}: {e}")
                    bad += d == todo[0]
                    continue
                log(f"{'✅' if v else '…'} {d} {kind}/{market} {v or '尚未公布'}")
                if v:
                    got.append((d, kind, v))
        return got, bad

    with ThreadPoolExecutor(2) as ex:  # 兩個網站各自依序抓
        results = list(ex.map(run, MARKETS))
    for market, (got, bad) in zip(MARKETS, results):
        for d, kind, v in got:
            days.setdefault(d, {}).setdefault(kind, {})[market] = v
    for d in days:
        if d in index:
            days[d]["idx"] = index[d]
    return sum(bad for _, bad in results)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=str(Path(__file__).resolve().parent.parent / "data" / "summary.json"))
    ap.add_argument("--from", dest="start", help="回補起始 YYYYMMDD（預設補最近 7 天）")
    ap.add_argument("--to", dest="end", help="回補結束 YYYYMMDD（預設今天）")
    ap.add_argument("--catch-up", action="store_true", help="連同檔案裡更早、還缺一部分的日子一起補")
    ap.add_argument("--time-budget", type=float, default=40, help="抓取最多花幾分鐘")
    a = ap.parse_args()

    out = Path(a.out)
    old = json.loads(out.read_text(encoding="utf-8")) if out.exists() else {"days": {}}
    days = json.loads(json.dumps(old["days"]))
    today = datetime.now(TPE).date()
    day = lambda s: datetime.strptime(s, "%Y%m%d").date()  # noqa: E731
    end = day(a.end) if a.end else today
    start = day(a.start) if a.start else end - timedelta(days=7)
    # 剛公布的法人金額之後可能微調（雙幣 ETF 要等 15:30 匯率），當天每次執行都重抓
    failed = update(days, start, end, refresh=f"{today:%Y%m%d}",
                    catch_up=a.catch_up, budget_min=a.time_budget)
    if days != old["days"]:
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(json.dumps({"updated": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
                                   "days": dict(sorted(days.items()))},
                                  ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        log(f"已更新 {out}（{len(days)} 天）")
    else:
        log("沒有新資料")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
