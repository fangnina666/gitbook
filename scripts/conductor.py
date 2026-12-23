#!/usr/bin/env python3
"""每日報告調度（conductor）

GitHub 的 schedule 常延遲好幾小時、偶爾整次跳過，所以各 repo 不再各自「猜時間」跑，
改由這支程式盯著每一步的產出，前一步一完成就直接觸發下一步（workflow_dispatch 是即時的）：

  台股（交易日 D）：
    T86/偷偷買（stock_legal_info t86.yml，證交所公布後）
    分點爬蟲  （stock_daily main.yml，台北 18:00 後，約 4 小時）
        └─ 兩者都到齊 → WaveScore（stock_wave_score wave_score.yml）
                          └─ 綜合推薦（combined_main.yml，由 workflow_run 自動接上）
  美股（美東交易日收盤後 20 分鐘）：us_report.yml
  大盤籌碼概況（gitbook summary.yml）：三大法人金額 15:05 後、融資融券 20:30 後，官方一公布就更新
  任何一份新報告出現 → gitbook 同步（main.yml）；WaveScore 完成 → 儀表板（dashboard.yml）

每次觸發前都先確認：產出還沒有、該 workflow 沒有正在跑、距上次觸發已過冷卻時間，
所以重複執行這支程式不會重跑、重寄信。一次最多盯 ~5.6 小時（public repo 不計分鐘），
由 conductor.yml 的多個排程接力。
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import time as _time
import urllib.error
import urllib.request
from datetime import date, datetime, time, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

OWNER = "fangnina666"
TPE = ZoneInfo("Asia/Taipei")
NY = ZoneInfo("America/New_York")
UTC = timezone.utc

TOKEN = os.environ.get("GH_TOKEN", "")              # 可觸發其他 repo workflow 的 PAT
SELF_TOKEN = os.environ.get("SELF_TOKEN") or TOKEN  # gitbook 自己的 GITHUB_TOKEN
BUDGET_MIN = float(os.environ.get("BUDGET_MIN", "335"))
POLL_SEC = int(os.environ.get("POLL_SEC", "240"))
DRY_RUN = os.environ.get("DRY_RUN") == "1"
WORK = Path(os.environ.get("CONDUCTOR_WORK", "/tmp/conductor"))

T86_READY_AT = time(16, 40)      # 證交所 T86 一般 15:00～16:30 公布
BROKER_READY_AT = time(18, 0)    # 富邦分點資料
WAVE_FORCE_AT = time(5, 0)       # 隔天 05:00 後 T86 還沒到，也先跑 WaveScore 趕 06:30
INST_READY_AT = time(15, 5)      # 三大法人買賣金額合計（BFI82U）約 15:10 公布
MARGIN_READY_AT = time(20, 30)   # 融資融券合計約 21:00 後公布，時間不固定
US_DELAY = timedelta(minutes=20)

COOLDOWN = {  # 分鐘：同一個 workflow 兩次觸發的最短間隔
    "t86": 40, "broker": 40, "wave": 30, "combined": 30, "us": 40, "sync": 8, "dashboard": 30, "summary": 8,
}
MAX_PER_RUN = {"sync": 8, "dashboard": 3, "summary": 12}

WF = {
    "t86": ("stock_legal_info", "t86.yml"),
    "us": ("stock_legal_info", "us_report.yml"),
    "broker": ("stock_daily", "main.yml"),
    "wave": ("stock_wave_score", "wave_score.yml"),
    "combined": ("stock_wave_score", "combined_main.yml"),
    "sync": ("gitbook", "main.yml"),
    "dashboard": ("gitbook", "dashboard.yml"),
    "summary": ("gitbook", "summary.yml"),
}

dispatched: dict[str, int] = {}
log_lines: list[str] = []


def now_utc() -> datetime:
    return datetime.now(UTC)


def log(msg: str) -> None:
    line = f"[{now_utc().astimezone(TPE):%m-%d %H:%M} 台北] {msg}"
    print(line, flush=True)
    log_lines.append(line)


# ---------------------------------------------------------------- GitHub API
def api(method: str, path: str, body: dict | None = None, token: str | None = None):
    req = urllib.request.Request(
        f"https://api.github.com{path}",
        method=method,
        data=json.dumps(body).encode() if body is not None else None,
        headers={
            "Authorization": f"Bearer {token or TOKEN}",
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
        },
    )
    with urllib.request.urlopen(req, timeout=30) as r:
        raw = r.read()
        return json.loads(raw) if raw else None


def token_for(repo: str) -> str:
    return SELF_TOKEN if repo == "gitbook" else TOKEN


def busy_or_cooling(key: str) -> str | None:
    """正在跑／排隊中，或剛觸發過 → 回傳原因；否則 None。"""
    repo, wf = WF[key]
    try:
        runs = api("GET", f"/repos/{OWNER}/{repo}/actions/workflows/{wf}/runs?per_page=10",
                   token=token_for(repo))["workflow_runs"]
    except Exception as e:  # noqa: BLE001
        return f"查不到執行紀錄（{e}）"
    for r in runs:
        if r["status"] in ("queued", "in_progress", "waiting", "requested", "pending"):
            return f"已有執行中：{r['html_url']}"
    if runs:
        last = datetime.fromisoformat(runs[0]["created_at"].replace("Z", "+00:00"))
        if now_utc() - last < timedelta(minutes=COOLDOWN[key]):
            return f"{COOLDOWN[key]} 分鐘內剛跑過"
    return None


def combined_failures_since(since: datetime) -> int:
    """WaveScore 完成後，綜合推薦失敗了幾次；查不到時當作 0。"""
    repo, wf = WF["combined"]
    try:
        runs = api("GET", f"/repos/{OWNER}/{repo}/actions/workflows/{wf}/runs?per_page=20",
                   token=token_for(repo))["workflow_runs"]
    except Exception:  # noqa: BLE001
        return 0
    n = 0
    for r in runs:
        t = datetime.fromisoformat(r["created_at"].replace("Z", "+00:00"))
        if t >= since and r.get("conclusion") == "failure":
            n += 1
    return n


def trigger(key: str, why: str, inputs: dict | None = None) -> None:
    if dispatched.get(key, 0) >= MAX_PER_RUN.get(key, 99):
        return
    reason = busy_or_cooling(key)
    if reason:
        log(f"等待 {key}：{why}；{reason}")
        return
    repo, wf = WF[key]
    log(f"觸發 {repo}/{wf}：{why} inputs={inputs or {}}")
    dispatched[key] = dispatched.get(key, 0) + 1
    if DRY_RUN:
        return
    try:
        api("POST", f"/repos/{OWNER}/{repo}/actions/workflows/{wf}/dispatches",
            {"ref": "main", "inputs": inputs or {}}, token=token_for(repo))
    except urllib.error.HTTPError as e:
        detail = e.read().decode(errors="ignore")[:300]
        print(f"::error title=觸發 {repo}/{wf} 失敗::HTTP {e.code} {detail}"
              "（token 需要對該 repo 有 Actions 讀寫權限，或 classic PAT 的 repo + workflow 權限）")


# ---------------------------------------------------------------- repo 狀態
class Repo:
    def __init__(self, name: str):
        self.name = name
        self.dir = WORK / name
        self._names: list[str] = []

    def refresh(self) -> None:
        url = f"https://x-access-token:{TOKEN}@github.com/{OWNER}/{self.name}.git"
        if not (self.dir / ".git").exists() and not (self.dir / "HEAD").exists():
            subprocess.run(["git", "clone", "-q", "--bare", "--filter=blob:none", url, str(self.dir)], check=True)
        else:
            subprocess.run(["git", "-C", str(self.dir), "fetch", "-q", "origin", "+main:main"], check=True)
        out = subprocess.run(["git", "-c", "core.quotePath=false", "-C", str(self.dir), "ls-tree", "-r", "--name-only", "main"],
                             check=True, capture_output=True, text=True).stdout
        self._names = out.splitlines()

    def paths(self, rx: str) -> list[str]:
        r = re.compile(rx)
        return [p for p in self._names if r.search(p)]

    def has(self, rx: str) -> bool:
        return bool(self.paths(rx))

    def commit_time(self, path: str) -> datetime | None:
        out = subprocess.run(["git", "-C", str(self.dir), "log", "-1", "--format=%ct", "main", "--", path],
                             capture_output=True, text=True).stdout.strip()
        return datetime.fromtimestamp(int(out), UTC) if out else None

    def show(self, path: str) -> str:
        return subprocess.run(["git", "-C", str(self.dir), "show", f"main:{path}"],
                              capture_output=True, text=True).stdout


# ---------------------------------------------------------------- 日期
def http_json(url: str):
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=20) as r:
        return json.load(r)


_trading_cache: dict[str, tuple[float, list[date] | None]] = {}


def twse_trading_days(month: date) -> list[date] | None:
    """證交所「每日市場成交資訊」列出當月每個已收盤的交易日（自動排除颱風假、國定假日）。"""
    key = month.strftime("%Y%m")
    if key not in _trading_cache or _time.time() - _trading_cache[key][0] > 1200:
        try:
            j = http_json(f"https://www.twse.com.tw/rwd/zh/afterTrading/FMTQIK?date={key}01&response=json")
            days = []
            for row in j.get("data") or []:
                y, m, d = (int(x) for x in row[0].strip().split("/"))
                days.append(date(y + 1911, m, d))
            _trading_cache[key] = (_time.time(), days)
        except Exception as e:  # noqa: BLE001
            log(f"證交所交易日查詢失敗，改用週一到週五：{e}")
            _trading_cache[key] = (_time.time(), None)
    return _trading_cache[key][1]


def tw_target(now: datetime) -> date:
    """要產出報告的台股交易日：今天收盤資料要等到 T86 公布後才算數。"""
    t = now.astimezone(TPE)
    today = t.date()
    cands: list[date] = []
    for m in (today.replace(day=1) - timedelta(days=1), today):
        days = twse_trading_days(m.replace(day=1))
        if days is None:  # 備援：週一到週五
            start = m.replace(day=1)
            days = [start + timedelta(i) for i in range(31)
                    if (start + timedelta(i)).month == start.month and (start + timedelta(i)).weekday() < 5]
        cands += [d for d in days if d <= today]
    cands.sort()
    if cands and cands[-1] == today and t.time() < T86_READY_AT:
        cands.pop()
    return cands[-1]


def twse_t86_ready(d: date) -> bool | None:
    try:
        j = http_json(f"https://www.twse.com.tw/rwd/zh/fund/T86?date={d:%Y%m%d}&selectType=ALLBUT0999&response=json")
        return j.get("stat") == "OK"
    except Exception:  # noqa: BLE001
        return None


def twse_published(path: str) -> bool:
    """證交所某張表是否已公布（查詢失敗當作還沒，下一輪再問）。"""
    try:
        j = http_json(f"https://www.twse.com.tw/rwd/zh/{path}&response=json")
        rows = j.get("data") or (j.get("tables") or [{}])[0].get("data") or []
        # 最後一列是合計；整列都是 0 代表表格先開了、數字還沒進來
        return j.get("stat") == "OK" and bool(rows) and any(re.search(r"[1-9]", str(x)) for x in rows[-1][1:])
    except Exception:  # noqa: BLE001
        return False


def last_us_close(now: datetime) -> datetime | None:
    d = now.astimezone(NY).date()
    for _ in range(8):
        close = datetime.combine(d, time(16, 0), NY)
        if d.weekday() < 5 and close + US_DELAY <= now:
            return close.astimezone(UTC)
        d -= timedelta(days=1)
    return None


def next_events(now: datetime) -> list[datetime]:
    t = now.astimezone(TPE)
    ev = []
    for at in (INST_READY_AT, T86_READY_AT, MARGIN_READY_AT):
        if t.weekday() < 5 and t.time() < at:
            ev.append(datetime.combine(t.date(), at, TPE))
    d = now.astimezone(NY).date()
    for i in range(0, 5):
        dd = d + timedelta(i)
        c = datetime.combine(dd, time(16, 0), NY) + US_DELAY
        if dd.weekday() < 5 and c > now:
            ev.append(c)
            break
    return ev


# ---------------------------------------------------------------- 大盤籌碼概況
def step_summary(book: Repo, now: datetime) -> bool:
    """法人金額、融資融券合計一公布就更新；回傳「目前該有的是否都有了」。"""
    t = now.astimezone(TPE)
    if t.weekday() < 5 and t.time() >= INST_READY_AT:
        d = t.date()
        days = twse_trading_days(d.replace(day=1))
        if t.time() >= time(17, 0) and days is not None and d not in days:
            return True  # 今天休市
    else:
        d = tw_target(now)
    ds = f"{d:%Y%m%d}"
    try:
        have = json.loads(book.show("dashboard/data/summary.json") or "{}").get("days", {}).get(ds, {})
    except json.JSONDecodeError:
        have = {}
    want = {"inst": ("法人買賣金額", f"fund/BFI82U?type=day&dayDate={ds}")}
    if d != t.date() or t.time() >= MARGIN_READY_AT:
        want["mg"] = ("融資融券", f"marginTrading/MI_MARGN?date={ds}&selectType=MS")
    lack = [k for k in want if not {"tw", "otc"} <= set(have.get(k, {}))]
    if not lack:
        return True
    # 上市已經有、只缺上櫃時不用再問證交所
    ready = [want[k][0] for k in lack if "tw" in have.get(k, {}) or twse_published(want[k][1])]
    if ready:
        trigger("summary", f"{ds} {'、'.join(ready)}已公布")
    else:
        log(f"{ds} {'、'.join(want[k][0] for k in lack)}尚未公布")
    return False


# ---------------------------------------------------------------- 一輪檢查
def step(repos: dict[str, Repo]) -> bool:
    """檢查一輪並觸發該跑的；回傳「目前該完成的是否都完成了」。"""
    for r in repos.values():
        r.refresh()
    legal, daily, wave, book = (repos[k] for k in ("stock_legal_info", "stock_daily", "stock_wave_score", "gitbook"))
    now = now_utc()
    tnow = now.astimezone(TPE)
    try:
        summary_done = step_summary(book, now)
    except Exception as e:  # noqa: BLE001  概況失敗不影響其他報告
        log(f"大盤籌碼概況檢查失敗：{e!r}")
        summary_done = False
    D = tw_target(now)
    ds = f"{D:%Y%m%d}"
    is_today = D == tnow.date()

    t86_done = legal.has(rf"(^|/)result_法人偷偷買_{ds}\.md$")
    broker_done = daily.has(rf"^reports/券商分點買賣超明細_{ds}\.xlsx$")
    wave_paths = wave.paths(rf"^reports/wave_score_report_{ds}\.xlsx$")
    wave_done = bool(wave_paths)
    wave_time = wave.commit_time(wave_paths[0]) if wave_done else None
    reco_time = wave.commit_time("reports_his/combined_reco_*.md")
    combined_done = wave.has(rf"^reports_his/combined_reco_{ds}\.md$") or bool(
        wave_time and reco_time and reco_time > wave_time)

    log(f"台股 {ds}：T86={'✓' if t86_done else '…'} 分點={'✓' if broker_done else '…'} "
        f"WaveScore={'✓' if wave_done else '…'} 綜合推薦={'✓' if combined_done else '…'}")

    # 1) T86
    if not t86_done:
        # tw_target 已保證 is_today 時一定過了 16:40；再向證交所確認真的公布了
        ready = twse_t86_ready(D) if is_today else True
        if ready or (ready is None and tnow.time() >= time(17, 30)):
            trigger("t86", f"{ds} T86 已公布、報告還沒有", {"mode": "both"})
        else:
            log(f"證交所 {ds} T86 尚未公布")

    # 2) 分點（約 4 小時）
    if not broker_done and (not is_today or tnow.time() >= BROKER_READY_AT):
        if is_today:  # 讓爬蟲自己探測富邦最新日期，還是前一天就直接結束
            trigger("broker", f"{ds} 分點還沒有", {"skip_if_exists": "true"})
        else:
            trigger("broker", f"補抓 {ds} 分點", {"date": ds})

    # 3) WaveScore → 綜合推薦
    force_wave = not is_today and tnow.time() >= WAVE_FORCE_AT and tnow.date() > D
    if broker_done and not wave_done and (t86_done or force_wave):
        trigger("wave", f"{ds} 分點{'與 T86 ' if t86_done else ''}已到齊")
    if wave_done and not combined_done and wave_time and now - wave_time > timedelta(minutes=20):
        if combined_failures_since(wave_time) >= 2:
            log(f"綜合推薦 {ds} 已連續失敗兩次，今天不再重跑（避免每半小時重寄報告）")
        elif not busy_or_cooling("wave"):
            trigger("combined", f"{ds} WaveScore 已完成但綜合推薦沒接上")

    # 4) 美股
    close = last_us_close(now)
    us_done = True
    us_names: list[str] = []
    if close:
        for p in legal.paths(r"^reports_his/.*/result_美股_\d{8}_\d{6}\.md$"):
            n = p.rsplit("/", 1)[-1]
            m = re.fullmatch(r"result_美股_(\d{8})_(\d{6})\.md", n)
            if datetime.strptime(m.group(1) + m.group(2), "%Y%m%d%H%M%S").replace(tzinfo=UTC) >= close:
                us_names.append(n)
        us_done = bool(us_names)
        log(f"美股 {close.astimezone(NY):%m/%d} 收盤：報告={'✓' if us_done else '…'}")
        if not us_done:
            trigger("us", f"美股 {close.astimezone(NY):%m/%d} 收盤後還沒有報告")

    # 5) gitbook 同步：上游 reports_his 有、gitbook 還沒有的報告
    want = set(us_names)
    for p in legal.paths(rf"^reports_his/.*result_法人(偷偷買|進出)_{ds}\.md$"):
        want.add(p.rsplit("/", 1)[-1])
    for p in wave.paths(rf"^reports_his/.*(result_台股券商分點_{ds}\.md|wave_score_{ds}_summary_gai\.md"
                        rf"|result_combined_reco_{ds}\.md)$"):
        want.add(p.rsplit("/", 1)[-1])
    have = {p.rsplit("/", 1)[-1] for p in book.paths(r"^reports_his/[^/]+\.md$")}
    missing = sorted(want - have)
    if missing:
        trigger("sync", "gitbook 缺 " + "、".join(missing))

    # 6) 儀表板：WaveScore 有新的一天後重建
    dash_done = True
    if wave_done and t86_done:
        try:
            meta = json.loads(book.show("dashboard/data/meta.json") or "{}")
        except json.JSONDecodeError:
            meta = {}
        updated = meta.get("updated")
        upd = datetime.fromisoformat(updated.replace("Z", "+00:00")) if updated else None
        dash_done = ds in meta.get("dates", []) and bool(upd and wave_time and upd > wave_time)
        if not dash_done:
            trigger("dashboard", f"儀表板還沒有 {ds} 的 WaveScore")

    tw_done = t86_done and broker_done and wave_done and combined_done and not missing and dash_done
    return tw_done and us_done and summary_done


def check_token() -> bool:
    """只讀不寫：確認 token 的 scope 與對各 repo 的權限，不觸發任何 workflow。"""
    ok = True
    try:
        req = urllib.request.Request("https://api.github.com/user",
                                     headers={"Authorization": f"Bearer {TOKEN}"})
        with urllib.request.urlopen(req, timeout=30) as r:
            scopes = r.headers.get("X-OAuth-Scopes")
        if scopes is not None:  # classic PAT 才有這個 header
            have = {x.strip() for x in scopes.split(",")}
            log(f"token scopes：{scopes or '(無)'}")
            if not {"repo", "workflow"} <= have:
                print("::error::classic token 需要 repo 與 workflow 兩個 scope")
                ok = False
    except Exception as e:  # noqa: BLE001
        log(f"讀不到 token 資訊：{e}")
        ok = False
    for repo in ("stock_legal_info", "stock_daily", "stock_wave_score"):
        try:
            perm = api("GET", f"/repos/{OWNER}/{repo}").get("permissions", {})
            api("GET", f"/repos/{OWNER}/{repo}/actions/workflows?per_page=1")
            can = perm.get("push") or perm.get("admin")
            log(f"{repo}：{'可以觸發 workflow' if can else '沒有寫入權限，無法觸發'}")
            ok = ok and bool(can)
        except Exception as e:  # noqa: BLE001
            print(f"::error::{repo} 讀取失敗：{e}")
            ok = False
    return ok


def main() -> int:
    if not TOKEN:
        print("::error::缺少 GH_TOKEN（gitbook 的 secrets.token 或 CONDUCTOR_TOKEN）")
        return 1
    if os.environ.get("CHECK_ONLY") == "1":
        good = check_token()
        log("token 檢查通過" if good else "token 檢查失敗")
        summary = os.environ.get("GITHUB_STEP_SUMMARY")
        if summary:
            with open(summary, "a", encoding="utf-8") as f:
                f.write("## token 檢查\n\n```\n" + "\n".join(log_lines) + "\n```\n")
        return 0 if good else 1
    WORK.mkdir(parents=True, exist_ok=True)
    repos = {n: Repo(n) for n in ("stock_legal_info", "stock_daily", "stock_wave_score", "gitbook")}
    deadline = now_utc() + timedelta(minutes=BUDGET_MIN)
    while True:
        try:
            all_done = step(repos)
        except Exception as e:  # noqa: BLE001  單次失敗（網路等）不要讓整個調度停掉
            log(f"本輪檢查失敗：{e!r}")
            all_done = False
        now = now_utc()
        if now + timedelta(seconds=POLL_SEC) >= deadline:
            log("已到本次執行時間上限，接力給下一次執行")
            break
        if all_done:
            # 不再提早結束：GitHub 排程可能隔十幾小時才起來，所以一路盯到時間上限，再自己接力
            upcoming = [e for e in next_events(now) if e < deadline]
            wake = min(upcoming) if upcoming else deadline - timedelta(seconds=POLL_SEC)
            log(f"都完成了，等到 {wake.astimezone(TPE):%m-%d %H:%M}（台北）再檢查")
            _time.sleep(max(POLL_SEC, (wake - now).total_seconds()))
            continue
        _time.sleep(POLL_SEC)

    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary:
        with open(summary, "a", encoding="utf-8") as f:
            f.write("## 每日報告調度紀錄\n\n```\n" + "\n".join(log_lines[-200:]) + "\n```\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
