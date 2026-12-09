#!/system/bin/sh
# 记忆周复盘编排（SIYI-MEM-WEEKLY-CRON-20261209，规格v4 S7）
# 周一09:00 触发；独立进程跑 weekly-memory-review.mjs，写 status.json。零AI、不自动accept。
SIF="/storage/emulated/0/思忆集/app/sif"
JOB_DIR="/storage/emulated/0/思忆集/knowledge/jobs/memory-weekly"
mkdir -p "$JOB_DIR"
TODAY=$(TZ=Asia/Shanghai date +%Y-%m-%d)
STATUS="$JOB_DIR/$TODAY.json"; LOG="$JOB_DIR/$TODAY.log"; PIDFILE="$JOB_DIR/$TODAY.pid"
if [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE" 2>/dev/null)" 2>/dev/null; then echo "已有实例在跑" >&2; exit 0; fi
echo $$ > "$PIDFILE"
exec > "$LOG" 2>&1
echo "===== 记忆周复盘 $TODAY 开始 ====="; date
START=$(date +%s); cd "$SIF"
if node scripts/weekly-memory-review.mjs; then
  DUR=$(( $(date +%s) - START ))
  cat > "$STATUS" <<JSONEOF
{"schema":"siyi.job-status/v1","job":"memory-weekly","date":"$TODAY","status":"success","durationSec":$DUR,"log":"$LOG"}
JSONEOF
  echo "===== 成功 ${DUR}s ====="
else
  DUR=$(( $(date +%s) - START ))
  cat > "$STATUS" <<JSONEOF
{"schema":"siyi.job-status/v1","job":"memory-weekly","date":"$TODAY","status":"failed","durationSec":$DUR,"log":"$LOG"}
JSONEOF
  echo "===== 失败 ${DUR}s ====="
fi
date; rm -f "$PIDFILE"
