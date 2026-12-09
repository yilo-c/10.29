#!/system/bin/sh
# L2 周度深核准备编排（SIYI-L2-CRON-20261209）
# 周日触发：从L1候选精选Top15生成深核清单；AI workflow 深核由 schedule prompt 驱动。
SIF="/storage/emulated/0/思忆集/app/sif"
JOB_DIR="/storage/emulated/0/思忆集/knowledge/jobs/l2-deepreview"
mkdir -p "$JOB_DIR"
TODAY=$(TZ=Asia/Shanghai date +%Y-%m-%d)
STATUS="$JOB_DIR/$TODAY.json"; LOG="$JOB_DIR/$TODAY.log"; PIDFILE="$JOB_DIR/$TODAY.pid"
if [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE" 2>/dev/null)" 2>/dev/null; then echo "已有实例在跑" >&2; exit 0; fi
echo $$ > "$PIDFILE"
exec > "$LOG" 2>&1
echo "===== L2 深核准备 $TODAY ====="; date
cd "$SIF"
if node scripts/l2-prepare.mjs --top=15; then
  echo '{"schema":"siyi.job-status/v1","job":"l2-deepreview","date":"'$TODAY'","status":"success","log":"'$LOG'"}' > "$STATUS"
  echo "===== 成功 ====="
else
  echo '{"schema":"siyi.job-status/v1","job":"l2-deepreview","date":"'$TODAY'","status":"failed","log":"'$LOG'"}' > "$STATUS"
  echo "===== 失败 ====="
fi
date; rm -f "$PIDFILE"
