// 每日新鲜岗位扫描 v2：时间过滤 + 跨天去重(B) + 采集切片(A) + knockout前置(C)
// 用法: node daily_fresh_scan.mjs [天数=15] [模式: full|test]
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
const DIR=path.dirname(fileURLToPath(import.meta.url));
const OUT=path.join(DIR,"岗位日报");
fs.mkdirSync(OUT,{recursive:true});
const DAYS=parseInt(process.argv[2]||"15",10);
const MODE=process.argv[3]||"full";
const today=new Date(Date.now()+8*3600e3).toISOString().slice(0,10);
const UA="Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const strip=s=>String(s||"").replace(/<script[\s\S]*?<\/script>/g," ").replace(/<style[\s\S]*?<\/style>/g," ").replace(/<[^>]+>/g," ").replace(/&nbsp;/g," ").replace(/&amp;/g,"&").replace(/&#\d+;/g," ").replace(/\s+/g," ").trim();
const get=async(u,ms=14000)=>{for(let k=0;k<2;k++){try{const r=await fetch(u,{headers:{"user-agent":UA,"accept-language":"zh-CN,zh"},signal:AbortSignal.timeout(ms),redirect:"follow"});if(r.ok)return await r.text();}catch(e){}await sleep(320);}return null;};
const extractArr=(t,key)=>{const i=t.indexOf('"'+key+'":[');if(i<0)return null;const st=t.indexOf("[",i);let d=0,inS=false,esc=false;for(let j=st;j<t.length;j++){const c=t[j];if(inS){if(esc)esc=false;else if(c==="\\")esc=true;else if(c==='"')inS=false;continue;}if(c==='"')inS=true;else if(c==="["||c==="{")d++;else if(c==="]"||c==="}"){d--;if(d===0)return t.slice(st,j+1);}}return null;};
const parseList=h=>{let a=[];try{const raw=extractArr(h,"positionList");a=raw?JSON.parse(raw):[];}catch(e){}return a;};

const CITY_ALL={北京:530,上海:538,广州:763,深圳:765,天津:531,重庆:551,成都:801,杭州:653,南京:635,苏州:639,武汉:736,西安:854,长沙:749,郑州:719,青岛:703,济南:702,合肥:664,无锡:636,宁波:654,昆明:831,惠州:773,呼和浩特:489,东莞:757,佛山:757,福州:715,厦门:716,南昌:706,贵阳:852,石家庄:575,太原:569};
const CITY_TEST={成都:801,重庆:551,昆明:831,贵阳:852};
const CITY=MODE==="test"?CITY_TEST:CITY_ALL;
const KW_ALL=["网络运维","服务器运维","系统运维","IT运维","机房运维","数据中心运维","弱电工程师","综合布线","网络管理员","信息管理员","运维工程师","桌面运维","网络工程师","信息化专员","IT工程师","硬件运维","Linux运维","网络安全运维","数通工程师","it技术支持","信息系统管理员","MIS工程师"];
const KW_TEST=["网络运维","网络工程师","服务器运维","IT运维","系统运维","网络管理员","信息化专员","弱电工程师"];
const KW=MODE==="test"?KW_TEST:KW_ALL;
// A: 实测有效切片（we=103经验1-3年、el=4中专、el=5大专、组合）
const SLICES=["", "&el=5", "&el=4", "&we=103", "&we=103&el=5"];
const KW_VARIANT={"网络运维":["网络运维工程师","网络运维助理"],"服务器运维":["服务器运维工程师"],"系统运维":["系统运维工程师","Linux运维"],"网络工程师":["网络工程师助理"]};

const OUTSRC=/人力资源|劳务|派遣|中介|服务外包|灵活用工|外企德科|德科|中智/;
const DIRTY=/销售|电销|业务员|客服|保洁|保安|前台|普工|流水线|造价|厨师|司机|美容|讲师|教师|医学|护士|临床|药房/;
// C: knockout 硬剔除（值守/夜班/倒班）
const KNOCK=/值守|值班|夜班|倒班|轮班|上二休二|白夜休休|7\*24小时值班|7×24小时值班/;
const GOOD=/双休|周末双休|长白班|朝九晚五|做五休二|常日班|常白班|5\*8|月休|8小时|八小时/;
const IT_TECH=/服务器|存储|交换机|路由器|防火墙|Linux|虚拟化|云平台|算力|IDC|数据中心|机房|弱电|硬件|网络|系统|布线|BMC|RAID|PLC|嵌入式|测试|调试|装调|计量/gi;
const EDU=/大专|不限|高中|中专/, EXP=/经验不限|1年以下|1-3年|应届|初级|助理|无经验/;
const EXP_BAD=/([5-9]|10|1[0-9])年以上|资深|牵头|团队带教|管理经验|班组管理|带领团队|主导/;
const CHORE=/填表|报表|台账|记录填写|巡检记录|填写记录|资料整理|归档|汇总|上报|报送|数据录入|录入|周报|日报|表单|文档编制|领导交办|其他工作|临时任务|卫生清理|清洁|清点|打杂|接待|跑腿/gi;
const TECH=/服务器|存储|交换机|路由器|防火墙|linux|虚拟化|bmc|固件|配置|排障|诊断|割接|脚本|plc|嵌入式|调试|编程|代码|协议|vlan|tcp|数据库|系统安装|故障定位|命令行|内核|驱动|综合布线|布线|线缆|机柜|ups|供配电|精密空调|动环/gi;
const geoS=c=>c==="重庆"?600:/成都|西安|绵阳|贵阳|昆明/.test(c)?350:/北京|上海|深圳|广州|杭州|南京|武汉|苏州|天津/.test(c)?150:70;
const sizeS=s=>/10000人以上/.test(s)?5:/1000-9999/.test(s)?4.5:/500-999/.test(s)?4:/100-499/.test(s)?3.5:/20-99/.test(s)?2.5:2;
const netS=n=>n==null?1.5:n>=9000?5:n>=7000?4.5:n>=5000?4:n>=3500?3:n>=2500?2:1;

const now=Date.now();
function daysAgo(p){if(!p)return null;const t=Date.parse(p.replace(/-/g,"/"));return isNaN(t)?null:Math.floor((now-t)/86400000);}
function labels(q){const o=[];for(const k of ["commercialLabel","positionCommercialLabel"])if(Array.isArray(q[k]))o.push(...q[k].map(x=>x.typeName).filter(Boolean));return o;}

// B: 读取账本（含sal）
const LEDGER_PATH=path.join(OUT,"seen_ledger.json");
let ledger={};try{ledger=JSON.parse(fs.readFileSync(LEDGER_PATH,"utf8"));}catch(e){console.log("账本不存在，将新建");}
// 判断"今天之前"的账本视图（避免今天数据自我去重）
const beforeToday={};for(const[id,v]of Object.entries(ledger)){if(v.firstSeen<today)beforeToday[id]=v;}

const all=new Map();let req=0,fail=0,old=0,dispatch=0,dupSkip=0,knockSkip=0;
function buildUrls(code,kw){
  const urls=[];const base=`https://www.zhaopin.com/jobs/?jl=${code}&kw=${encodeURIComponent(kw)}`;
  for(const s of SLICES)urls.push(base+s);
  for(const v of (KW_VARIANT[kw]||[]))urls.push(`https://www.zhaopin.com/jobs/?jl=${code}&kw=${encodeURIComponent(v)}`);
  return urls;
}
for(const [city,code] of Object.entries(CITY)){
  for(const kw of KW){
    for(const url of buildUrls(code,kw)){
      req++;
      const h=await get(url);
      if(!h){fail++;continue;}
      for(const q of parseList(h)){
        const num=String(q.number||""),title=String(q.name||"").trim(),comp=String(q.companyName||"");
        if(!num||!title||title.length>45||all.has(num))continue;
        if(DIRTY.test(title))continue;
        const lbs=labels(q);
        if(OUTSRC.test(comp)||lbs.some(l=>/派遣|劳务|代招/.test(l))){dispatch++;continue;}
        const edu=String(q.education||""),exp=String(q.workingExp||"");
        if(/硕士|博士/.test(edu))continue;
        const age=daysAgo(q.publishTime);
        if(age!==null&&age>DAYS){old++;continue;}
        const skill=Array.isArray(q.skillLabel)?q.skillLabel.map(x=>x&&x.value).filter(Boolean).join("/"):"";
        const blob=title+" "+skill;
        const hit=(blob.match(IT_TECH)||[]).length;
        if(hit<1)continue;
        const sal=String(q.salary60||q.cardCustomJson?.match(/salary60\\?":\\?"([^"\\]+)/)?.[1]||"");
        // C: knockout 硬剔除
        if(KNOCK.test(blob)){knockSkip++;continue;}
        const m=sal.match(/(\d+(?:\.\d+)?)\s*-\s*(\d+(?:\.\d+)?)/);
        let net=null;
        if(m){let lo=+m[1],hi=+m[2];
          // SIYI-FIX-SALARY-20261209（SOP 阶段2 薪资修正）：万→×10000（原 ×10 导致万薪岗 net=0）；千/X-Y千→×1000；日薪时薪×22天×8小时
          if(/万/.test(sal)){lo*=10000;hi*=10000;}
          else if(/千|K|k/.test(sal)){lo*=1000;hi*=1000;}
          else if(/元\/天|\/天/.test(sal)){lo*=lo*22*8;hi*=hi*22*8;}
          else if(/元\/时|\/时/.test(sal)){lo*=lo*22*8;hi*=hi*22*8;}
          net=Math.round((lo+hi)/2*0.78/100)*100;}
        // C: 薪资虚高存疑（低学历低经验却开11k+）
        const suspicious=/中专|中技|高中|不限/.test(edu)&&/经验不限|1年以下/.test(exp)&&net>=11000;
        // B: 去重——老岗薪资未变则跳过
        const prev=beforeToday[num];
        if(prev&&prev.sal===sal){dupSkip++;continue;}
        all.set(num,{num,title,kw,city:q.workCity||city,dist:q.cityDistrict||"",sal,edu,exp,comp,size:q.companySize||"",ind:q.industryName||"",skill,net,hit,good:GOOD.test(blob),age,isNew:lbs.some(l=>/新发布/.test(l)),labels:lbs.join("/"),suspicious,url:"https://www.zhaopin.com/jobdetail/"+num+".htm"});
      }
      await sleep(50);
    }
  }
}
const rows=[...all.values()];
console.log(`[采集] 模式${MODE} 城市${Object.keys(CITY).length} 词${KW.length} 切片${SLICES.length}+变体 请求${req} 失败${fail}`);
console.log(`  剔除: 老岗${old} 派遣${dispatch} 重复${dupSkip} knockout${knockSkip} | 候选(近${DAYS}天,去重后)${rows.length}`);
const reach=rows.filter(r=>EDU.test(r.edu)&&EXP.test(r.exp));
console.log(`  够得着${reach.length} 新发布${rows.filter(r=>r.isNew).length} 薪资存疑${rows.filter(r=>r.suspicious).length}`);

// 排序：新发布+地域+薪资+技术命中
reach.sort((a,b)=>((b.isNew?300:0)+b.hit*70+Math.min(b.net||0,9000)*0.3+geoS(b.city)-(b.suspicious?200:0))-((a.isNew?300:0)+a.hit*70+Math.min(a.net||0,9000)*0.3+geoS(a.city)-(a.suspicious?200:0)));
const jdTop=reach.slice(0,80);
let ok=0,rej=0;
for(const r of jdTop){
  const h=await get("https://www.zhaopin.com/jobdetail/"+r.num+".htm",12000);
  const jd=h?strip(h):"";
  const i=Math.max(jd.search(/职位描述|岗位职责|工作内容/),0);
  const body=jd.slice(i,i+2400);
  r.jd=body.slice(0,300);
  const choreN=(body.match(CHORE)||[]).length,techN=(body.match(TECH)||[]).length;
  let reason="";
  if(choreN>=3&&choreN>techN)reason="文书杂活岗";
  else if(EXP_BAD.test(body)&&!EXP.test(body))reason="JD要资深";
  else if(/7\*24|7x24|24小时|12小时|两班倒|倒班|夜班|白夜休休|上二休二|轮班/.test(body)&&!/双休|长白班|常日班|5\*8|月休/.test(body))reason="JD含倒班";
  if(reason){r.verdict="剔除";r.reason=reason;rej++;}
  else{const sg=/双休|周末双休|长白班|5\*8|月休|做五休二|8小时/.test(body)||r.good;r.verdict=sg?"可投":"待核";if(sg)ok++;}
  await sleep(90);
}
console.log(`[JD深核] ${jdTop.length} → 可投${ok} 剔除${rej} 待核${jdTop.length-ok-rej}`);
for(const r of jdTop){
  const idle=r.verdict==="可投"?5:r.verdict==="待核"?2:1;
  const acc=Math.min(5,Math.max(1,Math.round(r.hit*0.7+((r.jd||"").match(TECH)||[]).length*0.35)));
  let rep=sizeS(r.size);
  if(/软件|信息|科技|通信|电子|互联网|网络|云计算|安全/.test(r.ind))rep+=0.5;
  if(/物业|保洁|餐饮|保安|人力/.test(r.ind))rep-=1;
  rep=Math.max(0,Math.min(5,Math.round(rep*2)/2));
  const d={闲度:idle,积累:acc,收入:netS(r.net),地域:Math.min(5,geoS(r.city)/120),口碑:rep};
  r.five=d;
  const fresh=r.age!==null?Math.max(1,5-Math.floor(r.age/4)):3;
  r.total=Math.round((d.闲度*1.3+d.积累*1.3+d.收入*1.0+d.地域*0.7+d.口碑*0.7+fresh*0.8)*10)/10;
}
const pass=jdTop.filter(r=>r.verdict==="可投").sort((a,b)=>b.total-a.total);
const line=(r,i)=>`${i+1}. 【综合${r.total}】${r.city}${r.dist?" "+r.dist:""} · ${r.title} · ${r.sal} · 净${r.net==null?"—":r.net} · ${r.edu} ${r.exp} · ${r.age!==null?"发布"+r.age+"天":r.isNew?"新发布":"时间未知"}${r.suspicious?" ⚠️薪资存疑":""}
     五维: 闲${r.five.闲度} 积${r.five.积累} 收${r.five.收入} 地${r.five.地域} 口${r.five.口碑} | ${r.comp}(${r.size}) | ${r.labels}
     ${r.url}`;
const md=["# 每日新鲜岗位扫描 v2（去重+切片+knockout）· "+today,"",
`- 模式${MODE}: 城市${Object.keys(CITY).length} × 关键词${KW.length} × 切片${SLICES.length}+变体 = ${req}请求，失败${fail}`,
`- 过滤: 老岗${old} 派遣${dispatch} 重复${dupSkip} knockout${knockSkip} | 候选${rows.length} 够得着${reach.length} 新发布${rows.filter(r=>r.isNew).length} 薪资存疑${rows.filter(r=>r.suspicious).length}`,
`- JD深核${jdTop.length} → 可投${ok} 剔除${rej} 待核${jdTop.length-ok-rej}`,"",
`## ★ 可投岗位（按综合分 ${pass.length}）`,"",...pass.slice(0,120).map(line),"",
`## 待核（班制未知）`,"",...jdTop.filter(r=>r.verdict==="待核").slice(0,40).map(line),""];
const fp=path.join(OUT,`精筛可投_${today}${MODE==="test"?"_test":""}.md`);
fs.writeFileSync(fp,md.join("\n"));
fs.writeFileSync(path.join(OUT,`新鲜候选_${today}${MODE==="test"?"_test":""}.json`),JSON.stringify(rows));
// B: 回写账本（并入今天新ID）
for(const [num,r] of all){const v=ledger[num];if(!v)ledger[num]={firstSeen:today,lastSeen:today,count:1,title:r.title,city:r.city,sal:r.sal};else{v.lastSeen=today;v.count++;v.sal=r.sal;}}
fs.writeFileSync(LEDGER_PATH,JSON.stringify(ledger));
console.log(`\n写入 ${fp}`);
console.log(`账本更新: ${Object.keys(ledger).length} 个ID`);
console.log("\n=== Top20 ===");
pass.slice(0,20).forEach((r,i)=>console.log(line(r,i).split("\n")[0]));
