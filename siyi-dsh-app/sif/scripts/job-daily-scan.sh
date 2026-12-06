#!/system/bin/sh
# 每日岗位采集编排（SIYI-SCHED-FIX-20261206）
#
# 为什么要有这个脚本：
#   原来由 schedule 唤醒会话，让 AI 在会话里依次跑 5 路扫描。
#   扫描本身要 30-50 分钟，AI 跑完前几路就会说"我先关注进度，等它完成"并结束 turn；
#   turn 结束后会话不再被唤醒，后台脚本失去看护 → 产物没生成，日报报"漏跑"。
#
# 现在：schedule 只负责触发本脚本，脚本自己串行跑完 5 路并写 status.json。
# 会话是否存活与任务成败无关。
#
# 产物：
#   knowledge/jobs/daily-scan/<日期>.json   状态（成功/失败/中断/各路耗时与产物）
#   knowledge/jobs/daily-scan/<日期>.log    完整日志
#
# 用法：sh scripts/job-daily-scan.sh [--force]
#   --force 忽略"今天已完成"直接重跑（默认已完成就跳过，避免重复采集）

PROFILE="/storage/emulated/0/Download/思忆集/忆集/画像_昆明在职23"
JOB_DIR="/storage/emulated/0/思忆集/knowledge/jobs/daily-scan"
mkdir -p "$JOB_DIR"

# 日期用北京时间
TODAY=$(TZ=Asia/Shanghai date +%Y-%m-%d)
STATUS="$JOB_DIR/$TODAY.json"
LOG="$JOB_DIR/$TODAY.log"
PIDFILE="$JOB_DIR/$TODAY.pid"

# 幂等：已完成且未加 --force 就跳过
if [ "$1" != "--force" ] && [ -f "$STATUS" ]; then
  DONE=$(grep -o '"status"[[:space:]]*:[[:space:]]*"[a-z]*"' "$STATUS" 2>/dev/null | head -1 | cut -d'"' -f4)
  if [ "$DONE" = "success" ]; then
    echo "今天（$TODAY）已成功跑过，跳过。加 --force 可重跑。" >&2
    exit 0
  fi
  # partial/failed → 自动重跑（上一轮有路失败或产物缺失）
fi

# 防止并发
if [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null; then
  echo "已有实例在跑（PID $(cat "$PIDFILE")），跳过。" >&2
  exit 0
fi
echo $ > "$PIDFILE"
START_ALL=$(date +%s)

exec > "$LOG" 2>&1
echo "===== 每日岗位采集 $TODAY 开始（PID $$）====="
date

# 记录每路的状态
ROUTES_JSON=""
overall="success"

run_route() {
  NAME="$1"; SCRIPT="$2"; shift 2
  echo ""
  echo "----- [$NAME] 开始 $(date +%H:%M:%S) -----"
  START=$(date +%s)
  if (cd "$PROFILE" && node "$SCRIPT" "$@"); then
    DUR=$(( $(date +%s) - START ))
    echo "----- [$NAME] 完成，耗时 ${DUR}s -----"
    ROUTES_JSON="$ROUTES_JSON{\"name\":\"$NAME\",\"script\":\"$SCRIPT\",\"ok\":true,\"durationSec\":$DUR},"
  else
    DUR=$(( $(date +%s) - START ))
    echo "----- [$NAME] 失败，耗时 ${DUR}s -----"
    ROUTES_JSON="$ROUTES_JSON{\"name\":\"$NAME\",\"script\":\"$SCRIPT\",\"ok\":false,\"durationSec\":$DUR},"
    overall="partial"
  fi
}

run_route "平台采集"     scan_jobs.mjs --pages=4 --detail=24 --zpdetail=30 --yndetail=18 --layerdetail=12
run_route "全国深度"     national_deep_scan.mjs
run_route "全国双线"     daily_wide_scan.mjs
run_route "数据中心运维" dc_deep_scan.mjs
run_route "闲岗新增渠道" idle_public_scan.mjs

# 去掉末尾逗号
ROUTES_JSON=$(echo "$ROUTES_JSON" | sed 's/,$//')

# 统计今日产物
ARTIFACTS=""
for f in "岗位日报/$TODAY.md" "岗位日报/全国深度_$TODAY.md" "岗位日报/全国双线_$TODAY.md" "岗位日报/数据中心运维_$TODAY.md" "岗位日报/闲岗国企_$TODAY.md"; do
  if [ -f "$PROFILE/$f" ]; then
    ARTIFACTS="$ARTIFACTS{\"path\":\"$f\",\"ok\":true,\"bytes\":$(wc -c < "$PROFILE/$f")},"
  else
    ARTIFACTS="$ARTIFACTS{\"path\":\"$f\",\"ok\":false},"
    overall="partial"
  fi
done
ARTIFACTS=$(echo "$ARTIFACTS" | sed 's/,$//')

cat > "$STATUS" <<JSONEOF
{
  "schema": "siyi.job-status/v1",
  "job": "daily-scan",
  "date": "$TODAY",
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
