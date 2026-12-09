#!/system/bin/sh
# 每日岗位采集编排（SIYI-UNIFIED-20261209）
#
# 2026-12-09 整合另一个会话固化的《个人求职数据整理流程SOP》：
#   旧版串行 5 个脚本（scan_jobs/national_deep/daily_wide/dc_deep/idle_public）
#   已被统一流水线 daily_fresh_scan.mjs 取代——智联采集+清洗+seen_ledger去重+
#   knockout(倒班/派遣/脏词)+JD规则深核+ABC分档，单脚本完成。
#   闲岗/外包平台(idle_public_scan)按方案A废弃：其来源是外包众包平台，与避派遣/外包目标冲突。
#
# 本 wrapper 职责不变：schedule 触发 → 独立进程跑完 → 写 status.json（值班报告读它）。
# 会话是否存活与任务成败无关。
#
# 产物：
#   knowledge/jobs/daily-scan/<日期>.json   状态（success/partial/failed + 产物）
#   knowledge/jobs/daily-scan/<日期>.log    完整日志
#   画像_昆明在职23/岗位日报/精筛可投_<日期>.md      （流水线主产物）
#   画像_昆明在职23/岗位日报/新鲜候选_<日期>.json
#
# 用法：sh scripts/job-daily-scan.sh [--force]

PROFILE="/storage/emulated/0/Download/思忆集/忆集/画像_昆明在职23"
JOB_DIR="/storage/emulated/0/思忆集/knowledge/jobs/daily-scan"
SCANNER="daily_fresh_scan.mjs"
mkdir -p "$JOB_DIR"

TODAY=$(TZ=Asia/Shanghai date +%Y-%m-%d)
STATUS="$JOB_DIR/$TODAY.json"
LOG="$JOB_DIR/$TODAY.log"
PIDFILE="$JOB_DIR/$TODAY.pid"

# 幂等：已成功且未加 --force 就跳过
if [ "$1" != "--force" ] && [ -f "$STATUS" ]; then
  DONE=$(grep -o '"status"[[:space:]]*:[[:space:]]*"[a-z]*"' "$STATUS" 2>/dev/null | head -1 | cut -d'"' -f4)
  if [ "$DONE" = "success" ]; then
    echo "今天（$TODAY）已成功跑过，跳过。加 --force 可重跑。" >&2
    exit 0
  fi
fi

# 防并发
if [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE" 2>/dev/null)" 2>/dev/null; then
  echo "已有实例在跑（PID $(cat "$PIDFILE")），跳过。" >&2
  exit 0
fi
echo $$ > "$PIDFILE"

exec > "$LOG" 2>&1
echo "===== 每日岗位采集（统一流水线）$TODAY 开始（PID $$）====="
date

overall="success"
ROUTES_JSON=""
START=$(date +%s)

if [ ! -f "$PROFILE/$SCANNER" ]; then
  echo "✗ 找不到扫描器 $PROFILE/$SCANNER"
  overall="failed"
else
  echo "----- [智联统一流水线] $SCANNER 15 full 开始 $(date +%H:%M:%S) -----"
  if (cd "$PROFILE" && node "$SCANNER" 15 full); then
    DUR=$(( $(date +%s) - START ))
    echo "----- 流水线完成，耗时 ${DUR}s -----"
    ROUTES_JSON="{\"name\":\"智联统一流水线\",\"script\":\"$SCANNER\",\"ok\":true,\"durationSec\":$DUR}"
  else
    DUR=$(( $(date +%s) - START ))
    echo "----- 流水线失败，耗时 ${DUR}s -----"
    ROUTES_JSON="{\"name\":\"智联统一流水线\",\"script\":\"$SCANNER\",\"ok\":false,\"durationSec\":$DUR}"
    overall="failed"
  fi
fi

# 统计产物（新流水线输出）
ARTIFACTS=""
for f in "岗位日报/精筛可投_$TODAY.md" "岗位日报/新鲜候选_$TODAY.json" "岗位日报/seen_ledger.json"; do
  if [ -f "$PROFILE/$f" ]; then
    ARTIFACTS="$ARTIFACTS{\"path\":\"$f\",\"ok\":true,\"bytes\":$(wc -c < "$PROFILE/$f" 2>/dev/null | tr -d ' ')},"
  else
    ARTIFACTS="$ARTIFACTS{\"path\":\"$f\",\"ok\":false},"
    # 精筛MD/候选JSON缺失才算失败；账本是累积资产，缺失不降级
    case "$f" in
      *seen_ledger*) ;;
      *) overall="partial" ;;
    esac
  fi
done
ARTIFACTS=$(echo "$ARTIFACTS" | sed 's/,$//')

cat > "$STATUS" <<JSONEOF
{
  "schema": "siyi.job-status/v1",
  "job": "daily-scan",
  "date": "$TODAY",
  "pipeline": "daily_fresh_scan",
  "startedAt": "$(TZ=Asia/Shanghai date +%Y-%m-%dT%H:%M:%S+08:00)",
  "finishedAt": "$(TZ=Asia/Shanghai date +%Y-%m-%dT%H:%M:%S+08:00)",
  "status": "$overall",
  "routes": [$ROUTES_JSON],
  "artifacts": [$ARTIFACTS],
  "log": "$LOG"
}
JSONEOF

echo ""
echo "===== 结束，状态 $overall ====="
date
cat "$STATUS"
rm -f "$PIDFILE"
