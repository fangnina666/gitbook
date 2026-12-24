#!/usr/bin/env python3
"""五階段因子選股 → dashboard/data/strategies.json（最新一天，給網頁）與 data/strategies/YYYYMMDD.csv（每天名單，保留歷史）。

流程：1 資料健檢 → 2 市場體制與因子診斷 → 3 基礎防雷濾網 → 4 四大風格計分（外加權值股體檢）→ 5 風險檢核。
輸入是 build_factors.py 產生的 data/factors/YYYYMMDD.csv.gz，要先跑它。

策略門檻與權重由使用者指定；使用者沒寫明、由這裡補上的定義都列在 ASSUMED（網頁也讀這一份）。
這些策略沒有回測過，不影響精選名單與其他選股規則。

用法：python dashboard/build/build_strategies.py --src _src/stock_legal_info [--rebuild]
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import numpy as np
import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parent))
from build_select import disposed, load_disposal  # noqa: E402
from industry_groups import assign  # noqa: E402

DATA = Path(__file__).resolve().parents[1] / "data"
HIST, OUT = DATA / "factors", DATA / "strategies"

FAC = {"品質": "綜合品質百分位", "成長": "綜合成長百分位", "動能": "綜合動能百分位", "價值": "綜合價值百分位",
       "低波": "綜合低波百分位", "股利": "股利百分位", "市值": "市值百分位"}
TIERS = [("大型", 50), ("中型", 150), ("小型", 450), ("微型", 10**9)]   # 市值排名上限
LINES = ("月線上下", "季線上下", "年線上下")
CAP, VOL, PER, ROE, DY, BIAS = "市值_億", "近20日均成交張數", "價值_PER", "品質_ROE", "股利_殖利率", "動能_BIAS20"

# 濾網：(欄位, 運算, 門檻)。順序就是網頁漏斗的順序；前四項是階段 3 的共同防雷濾網
F_BULL = [(PER, ">", 0), (ROE, ">=", 8), (CAP, ">=", 30), (VOL, ">=", 500), *((k, "==", "上") for k in LINES)]
STRATEGIES = [
    {"id": "core", "name": "全能均衡核心", "fit": "攻守兼備的核心持股",
     "filters": [(PER, ">", 0), (ROE, ">=", 8), (CAP, ">=", 50), (VOL, ">=", 800), ("月線上下", "==", "上"),
                 ("品質", ">=", 60), ("成長", ">=", 55), ("動能", ">=", 60), ("價值", ">=", 40)],
     "weights": {"品質": .25, "成長": .20, "價值": .20, "動能": .20, "低波": .075, "股利": .075}},
    {"id": "bull_attack", "name": "三線多頭：進攻型", "fit": "順勢交易、強者恆強",
     "filters": [*F_BULL, ("品質", ">=", 70), ("成長", ">=", 70), ("動能", ">=", 70)],
     "weights": {"成長": .35, "動能": .35, "品質": .30}},
    {"id": "bull_even", "name": "三線多頭：均衡型", "fit": "順勢交易，但不偏重單一因子",
     "filters": F_BULL,
     "weights": {k: 1 / 6 for k in ("品質", "成長", "動能", "價值", "低波", "股利")}},
    {"id": "defense", "name": "高息低波防禦", "fit": "抗震防禦、現金流存股",
     "filters": [(PER, ">", 0), (ROE, ">=", 8), (CAP, ">=", 100), (VOL, ">=", 500), (DY, ">=", 4.5),
                 ("品質", ">=", 65), ("低波", ">=", 65), ("價值", ">=", 65)],
     "weights": {"股利": .30, "品質": .25, "低波": .25, "價值": .20}},
    {"id": "pullback", "name": "績優成長回檔", "fit": "弱盤中找被錯殺的中大型績優股",
     "filters": [(PER, ">", 0), (ROE, ">=", 15), (CAP, ">=", 300), (VOL, ">=", 2000), (PER, "<=", 22),
                 ("品質", ">=", 75), ("成長", ">=", 80), ("季線上下", "==", "下")],
     "weights": {"品質": .35, "成長": .35, "價值": .20, "股利": .10}},
    {"id": "large", "name": "權值股體檢", "fit": "掌握權值龍頭強弱排序",
     "filters": [("市值分類", "==", "大型"), (PER, ">", 0)],
     "weights": {"品質": .25, "成長": .25, "動能": .20, "價值": .15, "低波": .15}},
]
HOT, WARM = 18, 8                       # BIAS20（%）
TRAP_PER, TRAP_ROE = 12, 15             # 循環股同時低本益比或高 ROE 才提醒
CYCLE_GROUPS = {"記憶體", "貨櫃航運", "散裝、物流與其他航運", "航空", "營建", "鋼鐵", "面板與顯示"}
CYCLE_INDUSTRIES = {"塑膠工業", "水泥工業"}
SHRINK = 0.8

ASSUMED = [
    "共同防雷濾網的各策略門檻：你指定的照用；沒寫的，ROE 下限取 8%（績優成長回檔用 15%），高息低波沿用均量 500 張。權值股體檢不套 ROE 與流動性。",
    "三線多頭原本沒有寫市值與均量下限，這裡取市值 30 億、均量 500 張。",
    "均衡型的六因子＝品質、成長、動能、價值、低波、股利，各 1/6；沒有分數門檻，只看排名。",
    "市值分類：第 1～50 名大型、51～150 名中型、151～450 名小型、其餘微型。「因子分數」分頁把後兩級合稱小型。",
    f"乖離：BIAS20 超過 +{HOT}% 為過熱、{WARM}%～{HOT}% 為偏高、0%～{WARM}% 為健康、負值代表在月線下。",
    f"景氣循環股：記憶體、航運、營建，另外加上鋼鐵、面板、塑膠、水泥。其中本益比 {TRAP_PER} 倍以下或 ROE {TRAP_ROE}% 以上的，標成「循環陷阱」。",
    f"量縮止穩：近 5 日均量低於近 20 日均量的 {SHRINK:.0%}，而且近 3 日收盤價沒有跌破先前 17 日的最低收盤價。",
    "市場狀態：全市場站上季線的比例，60% 以上為偏多、40%～60% 為震盪、低於 40% 為偏弱修正。",
    "缺任何一個計分因子的股票不計分，也不列入名單。",
]


# ------------------------------------------------------------ 讀檔
def load_day(d: str, group: dict, industry: dict) -> pd.DataFrame:
    o = pd.read_csv(HIST / f"{d}.csv.gz", dtype={"股票代號": str}).set_index("股票代號", drop=False)
    for k, c in FAC.items():
        o[k] = o[c]
    pos = o[CAP].rank(ascending=False, method="first")
    o["分層"] = pd.cut(pos, [0, *(n for _, n in TIERS)], labels=[t for t, _ in TIERS]).astype(object)
    o["族群"] = [group.get(c) or industry.get(c) or "" for c in o.index]
    o["循環"] = [group.get(c) in CYCLE_GROUPS or industry.get(c) in CYCLE_INDUSTRIES for c in o.index]
    return o


def load_volume(src: Path) -> tuple[pd.DataFrame, pd.DataFrame]:
    """(成交量, 收盤價)，index 是日期"""
    px = {p.stem[-8:]: pd.read_parquet(p, columns=["ticker", "close", "volume"]).set_index("ticker")
          for p in sorted((src / "data/extra/daily/price").glob("*/*/*.parquet"))[-60:]}
    return tuple(pd.DataFrame({d: x[k] for d, x in px.items()}).T.sort_index().astype(float) for k in ("volume", "close"))


# ------------------------------------------------------------ 階段 1、2
def r1(x, n=1):
    return None if x is None or pd.isna(x) else round(float(x), n)


def audit(o: pd.DataFrame, cols: list[str]) -> dict:
    kinds = {"基本與市值": ["日期", "股票代號", "股票代號名", "市值分類", CAP, "市值百分位", "資料修改時間"],
             "價量與均線": [*LINES, VOL, "收盤價", "MA20", "MA60", "MA240", "MTM20", "MTM60"]}
    for k in ("動能", "低波", "價值", "品質", "股利", "成長"):
        kinds[k] = [c for c in cols if c.startswith((f"{k}_", f"綜合{k}", f"{k}百分位"))]
    if sorted(sum(kinds.values(), [])) != sorted(cols):
        raise SystemExit("因子檔的欄位和健檢分類對不起來，請更新 audit()")
    raw = [CAP, VOL, "收盤價", *(c for k in list(kinds)[2:] for c in kinds[k] if not c.endswith("百分位"))]
    rows = []
    for c in raw:
        v = o[c].dropna()
        q1, q3 = v.quantile([.25, .75])
        lo, hi = q1 - 3 * (q3 - q1), q3 + 3 * (q3 - q1)
        rows.append([c, r1(o[c].isna().mean() * 100), *(r1(v.quantile(p), 2) for p in (.1, .5, .9, .99)),
                     r1(v.min(), 2), r1(v.max(), 2), int(((v < lo) | (v > hi)).sum())])
    miss = o[cols].isna().mean().mul(100)
    return {"n": len(o), "ncol": len(cols), "kinds": {k: len(v) for k, v in kinds.items()}, "raw": rows,
            "per_na": r1(o[PER].isna().mean() * 100), "no_div": r1((o[DY] == 0).mean() * 100),
            "missing": [[c, r1(v)] for c, v in miss[miss >= 1].sort_values(ascending=False).items()],
            "dup": int(o.index.duplicated().sum())}


def regime(o: pd.DataFrame) -> dict:
    def row(name, x):
        up = {k: x[k].eq("上").where(x[k].notna()) for k in LINES}
        ok = pd.concat(up, axis=1).dropna()
        return {"name": name, "n": len(x), "lines": [r1(up[k].mean() * 100) for k in LINES],
                "three": r1(ok.all(axis=1).mean() * 100), "fac": [r1(x[k].mean()) for k in FAC]}
    al = row("全市場", o)
    q = al["lines"][1]
    C = o[list(FAC)].corr().round(2)
    ks = list(FAC)
    pairs = [[a, b, float(C.loc[a, b])] for i, a in enumerate(ks) for b in ks[i + 1:]]
    return {"state": "偏多" if q >= 60 else "震盪" if q >= 40 else "偏弱修正", "factors": ks,
            "tiers": [al, *(row(t, o[o["分層"] == t]) for t, _ in TIERS)],
            "corr": C.values.tolist(),
            "high": sorted((p for p in pairs if p[2] >= .5), key=lambda p: -p[2]),
            "neg": sorted((p for p in pairs if p[2] <= -.1), key=lambda p: p[2])}


# ------------------------------------------------------------ 階段 3、4、5
OPS = {">": pd.Series.gt, ">=": pd.Series.ge, "<=": pd.Series.le, "==": pd.Series.eq}


def screen(o: pd.DataFrame, st: dict) -> tuple[pd.DataFrame, list[int]]:
    left, funnel = o, []
    for c, op, v in st["filters"]:
        left = left[OPS[op](left[c], v)]        # 缺值一律不通過
        funnel.append(len(left))
    full = left.dropna(subset=list(st["weights"]))
    if len(full) < len(left):
        funnel.append(len(full))
    left = full
    score = sum(left[k] * w for k, w in st["weights"].items())
    return left.assign(score=score).sort_values(["score", CAP], ascending=False), funnel


def confirm(o: pd.DataFrame, d: str, V: pd.DataFrame, P: pd.DataFrame) -> pd.Series:
    """季線下的股票：右側確認訊號"""
    v, p = (x.loc[:d].tail(20).reindex(columns=o.index) for x in (V, P))
    calm = (v.tail(5).mean() < v.mean() * SHRINK) & (p.tail(3).min() >= p.head(len(p) - 3).min())
    s = np.select([o["月線上下"] == "上", calm], ["已站回月線", "量縮止穩"], "等待止穩")
    return pd.Series(s, index=o.index).where(o["季線上下"] == "下", "")


def risks(o: pd.DataFrame, disp: dict) -> pd.DataFrame:
    b = o[BIAS]
    heat = np.select([b.isna(), b > HOT, b > WARM, b >= 0], ["", "過熱", "偏高", "健康"], "月線下")
    trap = o["循環"] & ((o[PER] <= TRAP_PER) | (o[ROE] >= TRAP_ROE))
    return o.assign(乖離=heat, 循環風險=np.select([trap, o["循環"]], ["循環陷阱", "景氣循環"], ""),
                    處置到=[disp.get(c, "") for c in o.index])


ROW = ["股票代號", "股票代號名", "族群", CAP, "收盤價", "score", "品質", "成長", "動能", "價值", "低波", "股利",
       PER, ROE, DY, BIAS, "乖離", "循環風險", "右側確認", "處置到"]


def run_day(d, group, industry, V, P, disp_rows):
    o = risks(load_day(d, group, industry), disposed(disp_rows, d))
    o["右側確認"] = confirm(o, d, V, P)
    return o, {st["id"]: screen(o, st) for st in STRATEGIES}


def snapshot(d: str, res: dict) -> None:
    out = [t[ROW].rename(columns={"score": "綜合分數"}).assign(策略=st["name"], 排名=range(1, len(t) + 1))
           for st in STRATEGIES for t in [res[st["id"]][0]]]
    x = pd.concat(out)
    x.insert(0, "日期", d)
    x = x[["日期", "策略", "排名", *(c for c in x.columns if c not in ("日期", "策略", "排名"))]].round(2)
    x.to_csv(OUT / f"{d}.csv", index=False, encoding="utf-8-sig")


def label(f) -> str:
    c, op, v = f
    if c in LINES:
        return ("站上" if v == "上" else "低於") + c[:2]
    if c == "市值分類":
        return "市值前 50 大"
    name = {PER: "本益比", ROE: "ROE", CAP: "市值", VOL: "20 日均量", DY: "殖利率"}.get(c, c)
    unit = {ROE: "%", DY: "%", CAP: " 億", VOL: " 張"}.get(c, "")
    return f"{name} {dict(zip(OPS, ('>', '≥', '≤', '=')))[op]} {v:,}{unit}"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", required=True, type=Path, help="stock_legal_info 目錄")
    ap.add_argument("--rebuild", action="store_true", help="改過規則後，重算所有歷史名單")
    a = ap.parse_args()
    ind = pd.read_parquet(a.src / "data/extra/industry.parquet")
    industry = dict(zip(ind["ticker"], ind["industry"].fillna("")))
    group = assign(industry, industry)
    V, P = load_volume(a.src)
    disp_rows, disp_checked = load_disposal(a.src / "data/extra")
    days = sorted(p.name[:8] for p in HIST.glob("*.csv.gz"))
    last = days[-1]
    OUT.mkdir(parents=True, exist_ok=True)

    for d in days:
        if d == last or a.rebuild or not (OUT / f"{d}.csv").exists():
            o, res = run_day(d, group, industry, V, P, disp_rows)
            snapshot(d, res)
            print(f"✅ {d}：" + "、".join(f"{st['name']} {len(res[st['id']][0])}" for st in STRATEGIES))

    # 連續入選天數、和前一天相比的新進與剔除，都看存下來的每日名單
    lists = {}
    for d in days:
        x = pd.read_csv(OUT / f"{d}.csv", dtype={"股票代號": str})
        lists[d] = {k: dict(zip(g["股票代號"], g["股票代號名"])) for k, g in x.groupby("策略")}
    strategies = []
    for st in STRATEGIES:
        t, funnel = res[st["id"]]
        hist = [lists[d].get(st["name"], {}) for d in reversed(days)]
        prev = hist[1] if len(hist) > 1 else None
        rows = []
        for r in t[ROW].astype(object).values.tolist():
            n = next((i for i, h in enumerate(hist) if r[0] not in h), len(hist))
            rows.append([None if v != v else round(v, 2) if isinstance(v, float) else v for v in r] + [n])
        strategies.append({
            "id": st["id"], "name": st["name"], "fit": st["fit"],
            "weights": {k: round(w * 100, 1) for k, w in st["weights"].items()},
            "funnel": [[t, n] for t, n in zip([*map(label, st["filters"]), "計分因子齊全"], funnel)], "rows": rows,
            "out": None if prev is None else [[c, n] for c, n in prev.items() if c not in t.index],
        })
    cols = pd.read_csv(HIST / f"{last}.csv.gz", nrows=0).columns.tolist()
    (DATA / "strategies.json").write_text(json.dumps({
        "date": last, "prev": days[-2] if len(days) > 1 else None, "first": days[0], "disp_checked": disp_checked,
        "assumed": ASSUMED, "audit": audit(o, cols), "regime": regime(o),
        "cols": [*ROW, "連續天數"], "strategies": strategies,
    }, ensure_ascii=False, separators=(",", ":"), allow_nan=False), encoding="utf-8")


if __name__ == "__main__":
    sys.exit(main())
