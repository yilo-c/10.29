#!/system/bin/sh
# 副业研究·数据采集（SIYI-SCHED-FIX-20261206）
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

node --input-type=module -e '
import fs from "node:fs"
const SOURCES=[
  {name:"GitHub trending",url:"https://github.com/trending?since=daily"},
  {name:"21ic 项目列表",url:"https://www.21ic.com/project/"},
  {name:"程序员客栈",url:"https://www.proginn.com/cat/embedded"},
  {name:"电子工程专辑",url:"https://www.eet-china.com/"},
  {name:"我爱方案网",url:"https://www.52solution.com/"},
]
const out=[]
for(const s of SOURCES){
  const t0=Date.now()
  try{
    const r=await fetch(s.url,{
      headers:{"User-Agent":"Mozilla/5.0 (Linux; Android 14) DSH-Research/1.0"},
      signal:AbortSignal.timeout(30000),
    })
    const txt=await r.text()
    // 提取标题类文本（h1/h2/h3/a 的可见文字），给 AI 当素材
    const titles=[...txt.matchAll(/<(?:h[1-3]|a)[^>]*>([^<]{8,90})</g)]
      .map(m=>m[1].replace(/\s+/g," ").trim())
      .filter(x=>x&&!/^[\d\s.,]+$/.test(x))
      .slice(0,25)
    out.push({name:s.name,url:s.url,ok:r.status===200,http:r.status,bytes:txt.length,titles,ms:Date.now()-t0})
  }catch(e){
    out.push({name:s.name,url:s.url,ok:false,error:String(e.message).slice(0,90),ms:Date.now()-t0})
  }
}
fs.writeFileSync(process.argv[1],JSON.stringify(out,null,2))
console.log("采集完成:",out.filter(x=>x.ok).length+"/"+out.length,"源成功")
out.forEach(x=>console.log("  "+(x.ok?"✓":"✗")+" "+x.name+" "+(x.http||x.error)+" "+(x.bytes||0)+"B"))
' "$RAW"

# SIYI-RESEARCH-DETAIL-20261206：补抓详情页量化字段（预算/竞标数）
# 21ic 项目平台服务端部署损坏（JS/CSS 全 404），改用我爱方案网详情页替代。
DETAIL="$JOB_DIR/$TODAY-detail.json"
echo ""
echo "----- 详情页量化字段抓取 -----"
if node /storage/emulated/0/思忆集/app/sif/scripts/job-research-detail.mjs --limit=8; then
  echo "----- 详情抓取完成 -----"
else
  echo "----- 详情抓取失败（不影响列表采集）-----"
fi

OKN=$(node -e 'const a=require("'"$RAW"'");console.log(a.filter(x=>x.ok).length)' 2>/dev/null || echo 0)
TOTAL=$(node -e 'const a=require("'"$RAW"'");console.log(a.length)' 2>/dev/null || echo 0)
ST="success"
[ "$OKN" = "0" ] && ST="partial"

cat > "$STATUS" <<JSONEOF
{
  "schema": "siyi.job-status/v1",
  "job": "research-collect",
  "date": "$TODAY",
  "finishedAt": "$(TZ=Asia/Shanghai date +%Y-%m-%dT%H:%M:%S+08:00)",
  "status": "$ST",
  "sourcesOk": $OKN,
  "sourcesTotal": $TOTAL,
  "raw": "$RAW",
  "detail": "/storage/emulated/0/思忆集/knowledge/jobs/research-detail/$TODAY.json",
  "log": "$LOG",
  "note": "采集已完成，AI 需读 raw 文件做分析并把结论追加到 副业研究/研究日志.md"
}
JSONEOF
echo "===== 结束，状态 $ST（$OKN/$TOTAL 源成功）====="
cat "$STATUS"
