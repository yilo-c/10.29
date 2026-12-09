#!/system/bin/sh
# 每日增量记忆提取编排（SIYI-MEM-CRON-20261209，规格 v4 S9）
# schedule 22:00 触发；独立进程跑 daily-memory-extract.mjs，写 status.json。
# 硬边界：只产 inbox pending 候选，绝不自动 accept。
SIF="/storage/emulated/0/思忆集/app/sif"
JOB_DIR="/storage/emulated/0/思忆集/knowledge/jobs/memory-extract"
mkdir -p "$JOB_DIR"
TODAY=$(TZ=Asia/Shanghai date +%Y-%m-%d)
STATUS="$JOB_DIR/$TODAY.json"
LOG="$JOB_DIR/$TODAY.log"
PIDFILE="$JOB_DIR/$TODAY.pid"

if [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE" 2>/dev/null)" 2>/dev/null; then
  echo "已有实例在跑（PID $(cat "$PIDFILE")），跳过。" >&2; exit 0
fi
echo $$ > "$PIDFILE"
exec > "$LOG" 2>&1
echo "===== 增量记忆提取 $TODAY 开始（PID $$）====="
date
START=$(date +%s)
cd "$SIF"
if node scripts/daily-memory-extract.mjs; then
  DUR=$(( $(date +%s) - START ))
  SUMMARY=$(cat /storage/emulated/0/思忆集/app/evidence/memory-extract-last.json 2>/dev/null || echo '{}')
  cat > "$STATUS" <<JSONEOF
{
  "schema": "siyi.job-status/v1",
  "job": "memory-extract",
  "date": "$TODAY",
  "finishedAt": "$(TZ=Asia/Shanghai date +%Y-%m-%dT%H:%M:%S+08:00)",
  "status": "success",
  "durationSec": $DUR,
  "summary": $SUMMARY,
  "log": "$LOG"
}
JSONEOF
  echo "===== 成功 ${DUR}s ====="
else
  DUR=$(( $(date +%s) - START ))
  cat > "$STATUS" <<JSONEOF
{
  "schema": "siyi.job-status/v1",
  "job": "memory-extract",
  "date": "$TODAY",
  "finishedAt": "$(TZ=Asia/Shanghai date +%Y-%m-%dT%H:%M:%S+08:00)",
  "status": "failed",
  "durationSec": $DUR,
  "log": "$LOG"
}
JSONEOF
  echo "===== 失败 ${DUR}s ====="
fi
date
rm -f "$PIDFILE"
