#!/system/bin/sh
# Hy4 免费状态探测（SIYI-SCHED-FIX-20261206）
#
# 原来由 schedule 唤醒会话让 AI 探测并写结论；会话被切断就断更（已断 6 天）。
# 现在：脚本自己探测 HTTP 状态、追加一行到 hy4-状态记录.md、写 status.json。
# 探测是纯 HTTP，不需要 AI。
#
# 用法：sh scripts/job-hy4-probe.sh [--force]

BASE="/storage/emulated/0/Download/思忆集/忆集"
JOB_DIR="/storage/emulated/0/思忆集/knowledge/jobs/hy4-probe"
mkdir -p "$JOB_DIR"
TODAY=$(TZ=Asia/Shanghai date +%Y-%m-%d)
STATUS="$JOB_DIR/$TODAY.json"
LOG="$JOB_DIR/$TODAY.log"
RECORD="$BASE/副业研究/hy4-状态记录.md"

# 幂等：今天已探测过就跳过
if [ "$1" != "--force" ] && [ -f "$STATUS" ]; then
  DONE=$(grep -o '"status"[[:space:]]*:[[:space:]]*"[a-z]*"' "$STATUS" 2>/dev/null | head -1 | cut -d'"' -f4)
  if [ "$DONE" = "success" ]; then
    echo "今天（$TODAY）已探测过，跳过。加 --force 可重探。" >&2
    exit 0
  fi
fi

exec > "$LOG" 2>&1
echo "===== Hy4 状态探测 $TODAY ====="
date

# 用 node 探测（设备无 curl）
RESULT=$(node --input-type=module -e '
const targets=[
  {name:"hy4free",provider:"workbuddy",model:"hy4flash-free"},
  {name:"备胎 deepseek-v4.1-flash",provider:"workbuddy",model:"deepseek-v4.1-flash"},
]
const out=[]
for(const t of targets){
  try{
    const r=await fetch("http://127.0.0.1:3180/siyi-bench/run",{
      method:"POST",headers:{"content-type":"application/json"},
      body:JSON.stringify({provider:t.provider,model:t.model,prompt:"只输出JSON：{\"ok\":true}",timeoutMs:30000,earlyExitOnJson:true}),
      signal:AbortSignal.timeout(45000),
    })
    const j=await r.json().catch(()=>null)
    if(r.status===200&&j?.ok)out.push({name:t.name,ok:true,note:"HTTP 200 且含 choices"})
    else out.push({name:t.name,ok:false,note:"HTTP "+r.status+" "+String(j?.error||"").slice(0,90)})
  }catch(e){out.push({name:t.name,ok:false,note:String(e.message).slice(0,90)})}
}
console.log(JSON.stringify(out))
')

echo "探测结果: $RESULT"

# 生成结论
CONCLUSION=$(node -e '
const rs=JSON.parse(process.argv[1]);
const a=rs[0],b=rs[1];
let c;
if(a.ok)c="无需切换，继续以 hy4free 为默认免费档";
else if(b.ok)c="hy4free 不可用，建议切换到 workbuddy/deepseek-v4.1-flash（需用户手动改默认模型）";
else c="hy4free 与备胎均不可用，切换无法立即可用；建议稍后复测";
console.log(c);
' "$RESULT")

# 追加一行到记录文件（保持原格式：日期 | A状态 | B状态 | 结论）
LINE=$(node -e '
const rs=JSON.parse(process.argv[1]);
const f=r=>(r.ok?"可用":"不可用")+"（"+r.note+"）";
console.log(process.argv[2]+" | "+f(rs[0])+" | "+f(rs[1])+" | "+process.argv[3]);
' "$RESULT" "$TODAY" "$CONCLUSION")

mkdir -p "$(dirname "$RECORD")"
echo "$LINE" >> "$RECORD"
echo "已追加: $LINE"

cat > "$STATUS" <<JSONEOF
{
  "schema": "siyi.job-status/v1",
  "job": "hy4-probe",
  "date": "$TODAY",
  "finishedAt": "$(TZ=Asia/Shanghai date +%Y-%m-%dT%H:%M:%S+08:00)",
  "status": "success",
  "probes": $RESULT,
  "conclusion": "$CONCLUSION",
  "record": "$RECORD",
  "log": "$LOG"
}
JSONEOF
echo "===== 完成 ====="
cat "$STATUS"
