#!/usr/bin/env bash
# 依 reports_his/*.md 產生可折疊的 年/月/日 _sidebar.md（Docsify 用）
set -euo pipefail
SIDEBAR_PATH="_sidebar.md"
ROOT_DIR="reports_his"

echo "Generating ${SIDEBAR_PATH} (Y/M/Day nodes; items per day) from ${ROOT_DIR}/*.md ..."

# 抓檔清單：輸出 "epoch|filename"
mapfile -t RAW < <(
  find "${ROOT_DIR}" -maxdepth 1 -type f -name "*.md" -printf '%T@|%f\n'
)

# 轉成 "YYYYMMDD|epoch|filename"（優先檔名內日期；無則用 mtime）
LINES=()
for line in "${RAW[@]}"; do
  epoch="${line%%|*}"; file="${line#*|}"; epoch_int="${epoch%.*}"
  dn="$(printf '%s' "$file" | grep -oE '[0-9]{8}(_[0-9]{6})?' | tail -n1 || true)"
  if [[ -n "${dn}" ]]; then
    ymd="${dn:0:8}"
  else
    ymd="$(date -u -d "@${epoch_int}" +%Y%m%d)"
  fi
  LINES+=("${ymd}|${epoch}|${file}")
done

# 依日期(降冪)→mtime(降冪)排序
IFS=$'\n' LINES_SORTED=($(printf '%s\n' "${LINES[@]}" | sort -r -t '|' -k1,1 -k2,2)); unset IFS

{
  echo "- [首頁](/README.md)"
  echo "- 報告列表"

  if [ ${#LINES_SORTED[@]} -eq 0 ]; then
    echo "  - （目前沒有檔案）"
  else
    cur_y=""; cur_m=""; cur_d=""

    for item in "${LINES_SORTED[@]}"; do
      day_ymd="${item%%|*}"
      rest="${item#*|}"
      file="${rest#*|}"

      y="${day_ymd:0:4}"; m="${day_ymd:4:2}"; d="${day_ymd:6:2}"
      y_label="${y} 年"
      m_label="${m} 月"
      d_label="${y}-${m}-${d}"    # 「日」層級顯示字樣（不加連結）
      base="${file%.md}"

      # ✅ 顯示名稱轉換（只影響 sidebar，不改檔名）
      if [[ "$base" =~ ^result_combined_reco_([0-9]{8}) ]]; then
        reco_ymd="${BASH_REMATCH[1]}"
        title="📌 選股摘要 (${reco_ymd})"
      elif [[ "$base" =~ ^wave_score_([0-9]{8})_summary_gai ]]; then
    title="📈 WaveScore 智能解說 (${BASH_REMATCH[1]})"
  elif [[ "$base" == result_combined_reco* ]]; then
        title="📌 選股摘要"
      else
        title="$base"
      fi

      safe_path="${ROOT_DIR}/${file// /%20}"

      # 年層（節點）
      if [[ "${y}" != "${cur_y}" ]]; then
        echo "  - ${y_label}"
        cur_y="${y}"
        cur_m=""
        cur_d=""
      fi

      # 月層（節點）
      if [[ "${m}" != "${cur_m}" ]]; then
        echo "    - ${m_label}"
        cur_m="${m}"
        cur_d=""
      fi

      # 日層（節點，無連結；讓它可折疊）
      if [[ "${d_label}" != "${cur_d}" ]]; then
        echo "      - ${d_label}"
        cur_d="${d_label}"
      fi

      # 檔案項目（連結放在日節點底下）
      echo "        - [${title}](/${safe_path})"
    done
  fi
} > "${SIDEBAR_PATH}"

echo "✅ ${SIDEBAR_PATH} generated."

