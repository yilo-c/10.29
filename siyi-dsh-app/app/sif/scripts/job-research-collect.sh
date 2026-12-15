#!/system/bin/sh
# 副业研究·数据采集（SIYI-SCHED-FIX-20261206；20261215 源修复：GitHub API兜底/客栈UA+Referer/新鲜度/21ic下线）
#
# 分工：本脚本只做「确定性采集」——抓固定源、记 HTTP 状态、存原始摘要。
#       AI 只负责读采集结果做分析判断，然后把结论追加到研究日志.md。
# 这样即使会话被切断，采集数据也已落盘，AI 下次可以接着分析（不会像以前那样整天空白）。
#
# 用法：sh scripts/job-research-collect.sh [--force]

BASE="/storage/emulated/0/Download/思忆集/忆集"
JOB_DIR="/storage/emulated/0/思忆集/knowledge/jobs/research-collect"
mkdir -p "$JOB_DIR"
TODAY=$(TZ=Asia/Shanghai date +%Y-%m-%d)
STATUS="$JOB_DIR/$TODAY.json"
LOG="$JOB_DIR/$TODAY.log"
RAW="$JOB_DIR/$TODAY-raw.json"

if [ "$1" != "--force" ] && [ -f "$STATUS" ]; then
  DONE=$(grep -o '"status"[[:space:]]*:[[:space:]]*"[a-z]*"' "$STATUS" 2>/dev/null | head -1 | cut -d'"' -f4)
  if [ "$DONE" = "success" ]; then
    echo "今天（$TODAY）已采集过，跳过。加 --force 可重采。" >&2
    exit 0
  fi
fi

exec > "$LOG" 2>&1
echo "===== 副业研究采集 $TODAY ====="
date

node /storage/emulated/0/思忆集/app/sif/scripts/research-collect.mjs "$RAW"

# SIYI-RESEARCH-DETAIL-20261206：补抓详情页量化字段（预算/竞标数）
# 21ic 项目平台已下线（/project/ 404），改用我爱方案网详情页替代（其预算/竞标字段可读）。
echo ""
echo "----- 详情页量化字段抓取 -----"
if node /storage/emulated/0/思忆集/app/sif/scripts/job-research-detail.mjs --limit=8; then
  echo "----- 详情抓取完成 -----"
else
  echo "----- 详情抓取失败（不影响列表采集）-----"
fi

COUNTS=$(node -e 'const fs=require("fs");const a=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));const x=a.filter(v=>!v.deprecated);console.log([x.filter(v=>v.ok).length,x.length,x.filter(v=>v.fresh).length].join(" "))' "$RAW" 2>/dev/null || echo "0 4 0")
OKN=$(printf '%s' "$COUNTS" | cut -d' ' -f1)
TOTAL=$(printf '%s' "$COUNTS" | cut -d' ' -f2)
FRESH=$(printf '%s' "$COUNTS" | cut -d' ' -f3)
ST="success"
if [ "$OKN" = "0" ] || [ "$FRESH" = "0" ]; then ST="partial"; fi

cat > "$STATUS" <<JSONEOF
{
  "schema": "siyi.job-status/v1",
  "job": "research-collect",
  "date": "$TODAY",
  "finishedAt": "$(TZ=Asia/Shanghai date +%Y-%m-%dT%H:%M:%S+08:00)",
  "status": "$ST",
  "sourcesOk": $OKN,
  "sourcesTotal": $TOTAL,
  "sourcesFresh": $FRESH,
  "raw": "$RAW",
  "detail": "/storage/emulated/0/思忆集/knowledge/jobs/research-detail/$TODAY.json",
  "log": "$LOG",
  "note": "采集已完成，AI 需读 raw 文件做分析并把结论追加到 副业研究/研究日志.md；stale=与昨日标题指纹相同，fresh=有新增；21ic已下线"
}
JSONEOF
echo "===== 结束，状态 $ST（$OKN/$TOTAL 源成功；fresh $FRESH）====="
cat "$STATUS"
