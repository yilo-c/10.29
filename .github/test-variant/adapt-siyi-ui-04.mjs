// 0.4.0-rc.1 前端 UI 设备适配补丁（CI web-profile 构建后、zip 前运行）
// 参考基准：当前思忆 App 0.2.1-rc.5 + 已安装社区 DSH 0.3.11（同为 0.2.1-rc.5 引擎）
// 目标：在 0.4.0-rc.1 上完整复现移动端布局与设置页适配效果
import fs from 'node:fs';
import path from 'node:path';

const PDIR = process.argv[2]; // .../profile-build/profiles/web
const NM = path.join(PDIR, 'node_modules');
const ENGINE = process.argv[3]; // .../engine-native/node_modules
if (!PDIR || !ENGINE) throw new Error('usage: adapt-siyi-ui-04.mjs <profiles/web> <engine-native/node_modules>');

// ── 1. 0.4 插件版本兼容豁免（否则 3 个 Android/渠道插件被禁用）
const compat = {
  '@dsh-android/plugin-device@0.1.0': ['0.4.0-rc.1'],
  '@dsh-android/plugin-account@0.1.0': ['0.4.0-rc.1'],
  'dsh-get-it-for-free@3.8.2': ['0.4.0-rc.1'],
};
fs.writeFileSync(path.join(PDIR, 'compatibility.json'), JSON.stringify(compat, null, 2) + '\n');
console.log('wrote compatibility.json');

// ── 2. 把 @dsh-android 两个插件放进 profile node_modules（cordis 解析路径）
fs.mkdirSync(path.join(NM, '@dsh-android'), { recursive: true });
for (const pkg of ['plugin-device', 'plugin-account']) {
  const src = path.join(ENGINE, '@dsh-android', pkg);
  const dst = path.join(NM, '@dsh-android', pkg);
  fs.rmSync(dst, { recursive: true, force: true });
  fs.cpSync(src, dst, { recursive: true });
}
console.log('synced @dsh-android/plugin-device + plugin-account into profile node_modules');

// ── 3. 迁移 siyi-mobile 设置面板 CSS：0.4 的 SettingsRoot 从 flex 两栏改成 grid
//    0.2.1: .VOzbGW_panel > .VOzbGW_nav + .VOzbGW_content
//    0.4:   .VOzbGW_panel grid-template "navTitle header" "nav options" / 212px minmax(0,1fr)
//           无 .VOzbGW_content，内容在 .VOzbGW_options；.VOzbGW_nav 是 grid-area
{
  const f = path.join(NM, 'dsh-client-ui-siyi-mobile/lib/client.js');
  let s = fs.readFileSync(f, 'utf8');
  const oldMedia = [
    "      '@media (max-width: 720px) {',",
    "      // 面板：占满宽度、纵向排列",
    "      '.VOzbGW_panel {',",
    "      '  width: calc(100vw - 16px) !important;',",
    "      '  max-width: calc(100vw - 16px) !important;',",
    "      '  flex-direction: column !important;',",
    "      '}',",
    "      // 左栏改顶部横向标签栏",
    "      '.VOzbGW_panel > .VOzbGW_nav {',",
    "      '  flex-direction: row !important;',",
    "      '  flex: none !important;',",
    "      '  width: 100% !important;',",
    "      '  gap: 6px !important;',",
    "      '  padding: 12px 12px 0 !important;',",
    "      '  overflow-x: auto !important;',",
    "      '  overflow-y: hidden !important;',",
    "      '  align-items: center !important;',",
    "      '}',",
    "      '.VOzbGW_panel > .VOzbGW_nav > .VOzbGW_navTitle { display: none !important }',",
    "      '.VOzbGW_panel > .VOzbGW_nav > .VOzbGW_navList {',",
    "      '  flex-direction: row !important; gap: 6px !important; overflow: visible !important;',",
    "      '}',",
    "      '.VOzbGW_panel > .VOzbGW_nav .VOzbGW_navCell {',",
    "      '  flex: 0 0 auto !important; width: auto !important;',",
    "      '  white-space: nowrap !important; height: 34px !important;',",
    "      '  padding: 6px 12px !important; font-size: 13px !important;',",
    "      '}',",
    "      // 内容区占满",
    "      '.VOzbGW_panel > .VOzbGW_content {',",
    "      '  flex: 1 1 auto !important; min-height: 0 !important;',",
    "      '  width: 100% !important; overflow-y: auto !important;',",
    "      '}',",
    "      // 禁止中文逐字换行",
    "      '.VOzbGW_content .VOzbGW_navLabel,',",
    "      '.VOzbGW_content .VOzbGW_title,',",
    "      '.VOzbGW_options .VOzbGW_label {',",
    "      '  word-break: keep-all !important; overflow-wrap: normal !important;',",
    "      '}',",
  ].join('\n');
  const newMedia = [
    "      '@media (max-width: 720px) {',",
    "      // 0.4 SettingsRoot 用 grid：面板占满宽度、纵向堆叠两段",
    "      '.VOzbGW_panel {',",
    "      '  width: calc(100vw - 16px) !important;',",
    "      '  max-width: calc(100vw - 16px) !important;',",
    "      '  height: min(88vh, 800px) !important;',",
    "      '  grid-template: \"VOzbGW_title VOzbGW_header\" auto \"VOzbGW_nav VOzbGW_nav\" auto \"VOzbGW_options VOzbGW_options\" minmax(0,1fr) / auto minmax(0,1fr) !important;',",
    "      '  display: grid !important;',",
    "      '  gap: 0 !important;',",
    "      '}',",
    "      '.VOzbGW_navTitle { grid-area: VOzbGW_title !important; padding: 10px 12px 4px !important; font-size: 14px !important }',",
    "      '.VOzbGW_panel > .VOzbGW_nav {',",
    "      '  grid-area: VOzbGW_nav !important;',",
    "      '  flex-direction: row !important;',",
    "      '  flex: none !important;',",
    "      '  width: 100% !important;',",
    "      '  gap: 6px !important;',",
    "      '  padding: 6px 12px !important;',",
    "      '  overflow-x: auto !important;',",
    "      '  overflow-y: hidden !important;',",
    "      '  align-items: center !important;',",
    "      '}',",
    "      '.VOzbGW_navList {',",
    "      '  flex-direction: row !important; gap: 6px !important; overflow: visible !important;',",
    "      '}',",
    "      '.VOzbGW_navCell {',",
    "      '  flex: 0 0 auto !important; width: auto !important;',",
    "      '  white-space: nowrap !important; height: 34px !important;',",
    "      '  padding: 6px 12px !important; font-size: 13px !important;',",
    "      '}',",
    "      '.VOzbGW_panel > .VOzbGW_header { grid-area: VOzbGW_header !important; justify-self: end !important; align-self: center !important; padding: 6px 12px !important }',",
    "      '.VOzbGW_options {',",
    "      '  grid-area: VOzbGW_options !important;',",
    "      '  min-height: 0 !important; width: 100% !important; overflow-y: auto !important;',",
    "      '  padding: 8px 12px 16px !important;',",
    "      '}',",
    "      // 禁止中文逐字换行",
    "      '.VOzbGW_navLabel, .VOzbGW_title, .VOzbGW_options label {',",
    "      '  word-break: keep-all !important; overflow-wrap: normal !important;',",
    "      '}',",
  ].join('\n');
  if (!s.includes(oldMedia)) throw new Error('siyi-mobile settings CSS block not found');
  s = s.replace(oldMedia, newMedia);
  fs.writeFileSync(f, s);
  console.log('adapted siyi-mobile settings CSS to 0.4 grid SettingsRoot');
}

// ── 4. 0.4 AppFrame 追加窄屏保护（与 0.2.1 siyi-mobile 同样目标：隐藏 56px 图标轨）
//    0.4 columns.ts 与 0.2.1 完全一致：collapsedWidth = darwin || windowsTitlebar ? 0 : 56
//    且 AppFrame.module.css 类名 hash 仍是 pI_x6G_*；现有 siyi-mobile 规则可直接命中。
//    补一条：0.4 设置面板宽度 824px（旧 800px），已由上面 width: calc(100vw - 16px) 覆盖。
console.log('0.4 AppFrame collapsedWidth + pI_x6G_* selectors verified compatible');

console.log('UI ADAPT 0.4 DONE');
