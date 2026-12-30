// 生成「测试版」克隆 App 的源码改造脚本（在 CI checkout 后、gradle 之前运行）
// 目标：不同包名 + 不同签名 + 不同端口 + 不同共享数据根，可与正式版并存安装
import fs from 'node:fs';
import path from 'node:path';

const APP = process.argv[2] || 'siyi-dsh-app';
const TEST_PKG = 'com.siyi.dshapp.test';
const TEST_ROOT = '思忆集-测试';
const TEST_PORT = '3182';

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

// 1. applicationId 改为测试包名（namespace 保持 com.siyi.dshapp，Kotlin/R 不用改）
const gradlePath = path.join(APP, 'app/build.gradle');
let g = fs.readFileSync(gradlePath, 'utf8');
if (!g.includes('applicationId "com.siyi.dshapp"')) throw new Error('applicationId anchor missing');
g = g.replace('applicationId "com.siyi.dshapp"', `applicationId "${TEST_PKG}"`);
fs.writeFileSync(gradlePath, g);
console.log('patched build.gradle applicationId ->', TEST_PKG);

// 2. AndroidManifest：authorities 改成测试包名（否则与正式版冲突装不上）
const mfPath = path.join(APP, 'app/src/main/AndroidManifest.xml');
let mf = fs.readFileSync(mfPath, 'utf8');
mf = mf.replaceAll('com.siyi.dshapp.fileprovider', `${TEST_PKG}.fileprovider`);
mf = mf.replaceAll('com.siyi.dshapp.shizuku', `${TEST_PKG}.shizuku`);
fs.writeFileSync(mfPath, mf);
console.log('patched AndroidManifest authorities');

// 3. 所有 Kotlin 源码：端口 3180->3182、共享根 /sdcard/思忆集 -> /sdcard/思忆集-测试、
//    /data/data/com.siyi.dshapp/files -> 测试包私有目录
const ktRoot = path.join(APP, 'app/src/main/java');
let ktCount = 0;
for (const f of walk(ktRoot)) {
  if (!f.endsWith('.kt')) continue;
  let s = fs.readFileSync(f, 'utf8');
  const before = s;
  s = s.replaceAll('/sdcard/思忆集', `/sdcard/${TEST_ROOT}`);
  s = s.replaceAll('/storage/emulated/0/思忆集', `/storage/emulated/0/${TEST_ROOT}`);
  s = s.replaceAll('"思忆集"', `"${TEST_ROOT}"`);
  s = s.replaceAll('"思忆集/plugins"', `"${TEST_ROOT}/plugins"`);
  s = s.replaceAll('"思忆集/patches/capabilities"', `"${TEST_ROOT}/patches/capabilities"`);
  s = s.replaceAll('/data/data/com.siyi.dshapp/files', `/data/data/${TEST_PKG}/files`);
  s = s.replaceAll('3180', TEST_PORT);
  if (s !== before) { fs.writeFileSync(f, s); ktCount++; }
}
console.log('patched kt files:', ktCount);

// 3b. 防止测试 App 误杀正式版引擎：findEnginePid 只按端口匹配；isMainEngine 回退不再按 exe 匹配
{
  const ecPath = path.join(ktRoot, 'com/siyi/dshapp/EngineController.kt');
  let s = fs.readFileSync(ecPath, 'utf8');
  const oldBlock = `                val exe = runCatching {
                    java.nio.file.Files.readSymbolicLink(File(dir, "exe").toPath()).toString()
                }.getOrNull()
                if (exe != null && exe.contains("libdshnode.so")) return@firstOrNull true
                // 兜底：cmdline 能读就读它（有些 ROM 对同 uid 放宽）
                // ⚠ 参数之间是 NUL 不是空格，必须先替换，否则 "--port ${TEST_PORT}" 永远匹配不上。
                val cmd = runCatching { File(dir, "cmdline").readText() }.getOrNull()
                    ?.replace('\\u0000', ' ') ?: return@firstOrNull false
                cmd.contains("bin.js") && cmd.contains("--port " + WEB_PORT)`;
  const newBlock = `                // TEST-VARIANT: 只按端口匹配，避免误认正式版引擎
                val cmd = runCatching { File(dir, "cmdline").readText() }.getOrNull()
                    ?.replace('\\u0000', ' ') ?: return@firstOrNull false
                cmd.contains("bin.js") && cmd.contains("--port " + WEB_PORT)`;
  if (!s.includes(oldBlock)) {
    console.log('WARN: findEnginePid block not matched, trying loose replace');
    s = s.replace(/if \(exe != null && exe\.contains\("libdshnode\.so"\)\) return@firstOrNull true/, '// TEST-VARIANT: exe match disabled');
  } else {
    s = s.replace(oldBlock, newBlock);
  }
  const oldFallback = `        // cmdline 不可读：只要求 exe 指向 libdshnode.so
        return runCatching {
            java.nio.file.Files.readSymbolicLink(File("/proc/$pid/exe").toPath())
                .toString().contains("libdshnode.so")
        }.getOrDefault(false)`;
  const newFallback = `        // TEST-VARIANT: cmdline 不可读时不再按 exe 兜底（避免误认正式版引擎）
        return false`;
  if (s.includes(oldFallback)) s = s.replace(oldFallback, newFallback);
  else console.log('WARN: isMainEngine fallback block not matched');

  // 3b-2. 【核心修复】去掉 setsid：让引擎留在前台服务同一进程组，继承前台服务优先级，
  //        避免 Android 15 / MIUI 杀掉 detached 子进程导致前端一直重连。
  //        直接用 Process.pid() 登记真实 pid，不再依赖 /proc 扫描。
  if (!s.includes('cmd.add("/system/bin/setsid")')) throw new Error('setsid anchor missing');
  s = s.replace('        cmd.add("/system/bin/setsid")\n', '');

  const pidThreadOld = `            // setsid 之后拿不到真实 pid（句柄指向的是 setsid 本身），
            // 所以稍等一下扫 /proc 找到真正的引擎进程再登记。
            Thread {
                Thread.sleep(600)
                val real = findEnginePid()
                if (real > 1) {
                    writePidFile(ctx, real)
                    stage("引擎 pid=" + real + "（已脱离 App 进程）")
                } else {
                    stage("警告：找不到脱离后的引擎 pid")
                }
            }.start()`;
  const pidThreadNew = `            // TEST-VARIANT: 同进程组启动，Process.pid() 直接就是引擎 pid，
            // 不需要 /proc 扫描；引擎随前台服务存活，不会被系统当孤儿进程清理。
            Thread {
                Thread.sleep(600)
                val real = pidOf(p)
                if (real > 1) {
                    writePidFile(ctx, real)
                    stage("引擎 pid=" + real + "（同前台服务进程组）")
                } else {
                    stage("警告：pidOf 未取到引擎 pid")
                }
            }.start()`;
  if (!s.includes(pidThreadOld)) throw new Error('pidThread anchor missing');
  s = s.replace(pidThreadOld, pidThreadNew);

  // 3b-3. 看门狗判死改为以 pid 文件 + isListening() 为主：
  //       /proc 扫描读不到 cmdline 时不再立即判死，端口仍通就按存活处理。
  const wdOld = `                if (trackedPid <= 1) trackedPid = findMainEnginePid()
                var real = trackedPid
                if (real > 1 && !File("/proc/$real").exists()) real = -1`;
  const wdNew = `                // TEST-VARIANT: 优先使用 pid 文件（Process.pid() 登记），避免 /proc cmdline 权限导致误判
                if (trackedPid <= 1) trackedPid = readPidFile(appCtx ?: ctx).firstOrNull() ?: findMainEnginePid()
                var real = trackedPid
                if (real > 1 && !File("/proc/$real").exists()) real = -1`;
  if (!s.includes(wdOld)) throw new Error('watchdog anchor missing');
  s = s.replace(wdOld, wdNew);

  // 3b-4. pidOf 优先走 Process.pid()，不依赖 /proc 扫描（保留原有 fallback 但已不触发）
  const pidOfOld = `    private fun pidOf(p: Process?): Int {
        if (p == null) return -1
        val direct = runCatching {
            val m = Process::class.java.getMethod("pid")
            (m.invoke(p) as Number).toInt()
        }.getOrDefault(-1)
        if (direct > 1) return direct`;
  const pidOfNew = `    private fun pidOf(p: Process?): Int {
        if (p == null) return -1
        val direct = runCatching {
            val m = Process::class.java.getMethod("pid")
            (m.invoke(p) as Number).toInt()
        }.getOrDefault(-1)
        if (direct > 1) return direct
        // TEST-VARIANT: pid 文件兜底（同进程组启动后 Process.pid() 通常已直接成功）
        val c = appCtx ?: return -1
        val fromFile = readPidFile(c).lastOrNull() ?: -1
        if (fromFile > 1) return fromFile`;
  if (s.includes(pidOfOld)) s = s.replace(pidOfOld, pidOfNew);
  else console.log('WARN: pidOf anchor missing');

  // 注入 SIYI_* 环境变量，让 sif/paths.mjs 与插件解析到测试根
  const anchor = 'pb.environment()["DSH_USER_PLUGINS"] = userPlugins.absolutePath';
  if (!s.includes(anchor)) throw new Error('DSH_USER_PLUGINS anchor missing');
  const inject = anchor + `
        // TEST-VARIANT: 测试根环境变量
        pb.environment()["SIYI_DATA_ROOT"] = "/storage/emulated/0/${TEST_ROOT}"
        pb.environment()["SIYI_SIF_ROOT"] = "/storage/emulated/0/${TEST_ROOT}/app/sif"
        pb.environment()["SIYI_VAULT_ROOT"] = "/storage/emulated/0/${TEST_ROOT}/vault"
        pb.environment()["SIYI_PLUGINS_DIR"] = userPlugins.absolutePath
        pb.environment()["SIYI_PATCHES_DIR"] = "/storage/emulated/0/${TEST_ROOT}/patches"`;
  s = s.replace(anchor, inject);
  fs.writeFileSync(ecPath, s);
  console.log('patched EngineController (pid guard + SIYI_* env)');
}

// 3c. 首次启动从测试根 dsh-home-seed 拷贝凭据/配置到测试 App 私有 dsh-home
{
  const eiPath = path.join(ktRoot, 'com/siyi/dshapp/EngineInstaller.kt');
  let s = fs.readFileSync(eiPath, 'utf8');
  const anchor = `    fun ensureAll(ctx: Context): String? {
        ensureEngine(ctx)?.let { return it }`;
  if (!s.includes(anchor)) throw new Error('ensureAll anchor missing');
  const seeded = `    fun ensureAll(ctx: Context): String? {
        // TEST-VARIANT: 首次启动从测试根 dsh-home-seed 播种凭据/配置（不覆盖已有文件）
        runCatching {
            val seed = File("/sdcard/${TEST_ROOT}/dsh-home-seed")
            val home = EnginePaths.dshHome(ctx)
            if (seed.isDirectory) {
                seed.walkTopDown().forEach { f ->
                    if (f.isFile) {
                        val rel = f.relativeTo(seed).path
                        val dst = File(home, rel)
                        if (!dst.exists()) { dst.parentFile?.mkdirs(); f.copyTo(dst, overwrite = false) }
                    }
                }
                val gk = File(seed, "gateway.key")
                val gkDst = File(ctx.filesDir, "gateway.key")
                if (gk.isFile && !gkDst.exists()) { gkDst.parentFile?.mkdirs(); gk.copyTo(gkDst, overwrite = false) }
            }
        }
        ensureEngine(ctx)?.let { return it }`;
  s = s.replace(anchor, seeded);
  fs.writeFileSync(eiPath, s);
  console.log('patched EngineInstaller (dsh-home seed)');
}

// 3d. 强化 data-windows-titlebar 持续注入（0.4 React 重渲染会重置 <html> 属性）
{
  const maPath = path.join(ktRoot, 'com/siyi/dshapp/MainActivity.kt');
  let s = fs.readFileSync(maPath, 'utf8');
  const oldFn = `    private fun ensureLayoutPatch() {
        if (!isEnginePage()) return
        web.evaluateJavascript(
            "(function(){" +
            "  var r=document.documentElement;" +
            "  if(!r.hasAttribute('data-windows-titlebar')) r.setAttribute('data-windows-titlebar','');" +
            "  return r.hasAttribute('data-windows-titlebar');" +
            "})()"
        ) { v ->
            if (v != null && v.contains("true")) {
                android.util.Log.i("SiyiLayout", "已确保 data-windows-titlebar 存在")
            }
        }
    }`;
  const newFn = `    private fun ensureLayoutPatch() {
        if (!isEnginePage()) return
        // TEST-VARIANT: 0.4 React 重渲染会清掉 <html> 属性，用常驻 MutationObserver + 定时补钉保持
        web.evaluateJavascript(
            "(function(){" +
            "  var r=document.documentElement;" +
            "  if(!window.__siyiLayoutGuard){" +
            "    window.__siyiLayoutGuard=1;" +
            "    var ensure=function(){ if(!r.hasAttribute('data-windows-titlebar')) r.setAttribute('data-windows-titlebar',''); };" +
            "    ensure();" +
            "    try{ new MutationObserver(ensure).observe(r,{attributes:true,attributeFilter:['data-windows-titlebar']}); }catch(e){}" +
            "    setInterval(ensure,800);" +
            "  } else { ensureLayoutPatchOnce(r); }" +
            "  return r.hasAttribute('data-windows-titlebar');" +
            "  function ensureLayoutPatchOnce(el){ if(!el.hasAttribute('data-windows-titlebar')) el.setAttribute('data-windows-titlebar',''); }" +
            "})()"
        ) { v ->
            if (v != null && v.contains("true")) {
                android.util.Log.i("SiyiLayout", "已确保 data-windows-titlebar 存在")
            }
        }
    }`;
  if (!s.includes(oldFn)) throw new Error('ensureLayoutPatch anchor missing');
  s = s.replace(oldFn, newFn);
  fs.writeFileSync(maPath, s);
  console.log('patched MainActivity (persistent data-windows-titlebar guard)');
}

// 4. profile-patch.yml：OAuth 回跳包名改成测试包名
const ppPath = path.join(APP, 'app/src/main/assets/profile-patch.yml');
let pp = fs.readFileSync(ppPath, 'utf8');
pp = pp.replaceAll('appPackage: com.siyi.dshapp', `appPackage: ${TEST_PKG}`);
fs.writeFileSync(ppPath, pp);
console.log('patched profile-patch.yml appPackage');

// 5. 应用名加「测试」后缀，方便识别
const strPath = path.join(APP, 'app/src/main/res/values/strings.xml');
if (fs.existsSync(strPath)) {
  let st = fs.readFileSync(strPath, 'utf8');
  st = st.replace('<string name="app_name">思忆</string>', '<string name="app_name">思忆测试</string>');
  fs.writeFileSync(strPath, st);
  console.log('patched strings.xml app_name -> 思忆测试');
}

console.log('TEST VARIANT PATCH DONE');
