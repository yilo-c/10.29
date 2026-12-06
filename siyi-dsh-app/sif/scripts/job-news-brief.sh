#!/system/bin/sh
# 每日新闻简报编排（SIYI-SCHED-FIX-20261206）
#
# 原来由 schedule 唤醒会话让 AI 跑；会话被切断就断更（已断两周，最后产物 11-23）。
# 现在：脚本自己跑 scan_news_brief.mjs 并写 status.json。
#
# 用法：sh scripts/job-news-brief.sh [--force]

PROFILE="/storage/emulated/0/Download/思忆集/忆集/画像_昆明在职23"
JOB_DIR="/storage/emulated/0/思忆集/knowledge/jobs/news-brief"
mkdir -p "$JOB_DIR"
TODAY=$(TZ=Asia/Shanghai date +%Y-%m-%d)
STATUS="$JOB_DIR/$TODAY.json"
LOG="$JOB_DIR/$TODAY.log"
PIDFILE="$JOB_DIR/$TODAY.pid"

if [ "$1" != "--force" ] && [ -f "$STATUS" ]; then
  DONE=$(grep -o '"status"[[:space:]]*:[[:space:]]*"[a-z]*"' "$STATUS" 2>/dev/null | head -1 | cut -d'"' -f4)
  if [ "$DONE" = "success" ]; then
    echo "今天（$TODAY）已成功跑过，跳过。加 --force 可重跑。" >&2
    exit 0
  fi
fi

if [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null; then
  echo "已有实例在跑（PID $(cat "$PIDFILE")），跳过。" >&2
  exit 0
fi
echo $$ > "$PIDFILE"

exec > "$LOG" 2>&1
echo "===== 每日新闻简报 $TODAY ====="
date
START=$(date +%s)

overall="success"
if (cd "$PROFILE" && node scan_news_brief.mjs --limit=20 --detail=12); then
  echo "----- 采集完成 -----"
else
  echo "----- 采集失败 -----"
  overall="partial"
fi
DUR=$(( $(date +%s) - START ))

ART="$PROFILE/新闻简报/$TODAY.md"
if [ -f "$ART" ]; then
  BYTES=$(wc -c < "$ART")
  ART_OK=true
else
  BYTES=0
  ART_OK=false
  overall="partial"
fi

cat > "$STATUS" <<JSONEOF
{
  "schema": "siyi.job-status/v1",
  "job": "news-brief",
  "date": "$TODAY",
  "finishedAt": "$(TZ=Asia/Shanghai date +%Y-%m-%dT%H:%M:%S+08:00)",
  "status": "$overall",
  "durationSec": $DUR,
  "artifacts": [{"path":"新闻简报/$TODAY.md","ok":$ART_OK,"bytes":$BYTES}],
  "log": "$LOG"
}
JSONEOF
echo "===== 结束，状态 $overall，耗时 ${DUR}s ====="
cat "$STATUS"
rm -f "$PIDFILE"
