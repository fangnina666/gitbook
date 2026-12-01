#!/usr/bin/env python3
"""從來源 repo 的 reports_his 挑出要發佈的報告，複製到 ./reports_his。

- 收錄：result*.md、wave_score_*_summary_gai.md（WaveScore 智能解說）
- 同名檔案有多份時，依「頂層 > 時間戳資料夾（新到舊）」挑選；
  若最新那份是模型呼叫失敗的版本，改用最近一份成功的版本（都失敗才用最新的）。
用法：python3 scripts/sync_reports.py <src_reports_his> [<src_reports_his> ...]
"""
import fnmatch, pathlib, shutil, sys

PATTERNS = ("result*.md", "wave_score_*_summary_gai.md")
FAIL_MARKERS = ("模型未呼叫成功", "[[GEMINI_ERROR]]", "生成失敗")
DEST = pathlib.Path("reports_his")


def failed(p):
    try:
        head = p.read_text(encoding="utf-8", errors="ignore")[:3000]
    except OSError:
        return True
    return any(m in head for m in FAIL_MARKERS)


def main(roots):
    DEST.mkdir(exist_ok=True)
    for root in map(pathlib.Path, roots):
        if not root.is_dir():
            print(f"skip (not found): {root}")
            continue
        groups = {}
        for p in root.rglob("*.md"):
            if any(fnmatch.fnmatch(p.name, pat) for pat in PATTERNS):
                groups.setdefault(p.name, []).append(p)
        for name, paths in sorted(groups.items()):
            # 頂層檔案優先，其次依資料夾路徑（YYYY_MM_DD_HHMMSS）新到舊
            paths.sort(key=lambda p: (len(p.relative_to(root).parts) == 1, str(p.parent)), reverse=True)
            pick = next((p for p in paths if not failed(p)), paths[0])
            shutil.copyfile(pick, DEST / name)
            print(f"copy: {pick}")


if __name__ == "__main__":
    main(sys.argv[1:])
