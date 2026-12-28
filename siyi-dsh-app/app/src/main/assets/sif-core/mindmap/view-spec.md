# M4 思维导图视图 · 实现规格（SIYI-MIND-M4-20261201）

## 接入点
- 笔记面板顶栏「⋯」菜单（client.js 第 743 行 graph 入口旁）新增「思维导图」
- 点击后 setView('mindmap')，与现有 'list'/'edit'/'graph' 视图并列

## 数据
- GET /siyi-vault/mindmap → { needsBuild, root, revision, builtAt, validation }
- GET /siyi-vault/mindmap-status → { built, leafCount, branchCount, pendingNotes }

## 视图结构
```
.siyi-mm-root
├─ 顶栏：返回 | 标题「思维导图」| 视图切换[导图|大纲] | 重建按钮
├─ 状态条：构建于 xx · N主题/M笔记 · (待归档 X 篇)
├─ 主体：
│  ├─ 导图视图：纵向单侧 SVG 树（根顶部，子节点下展，缩进表层级）
│  └─ 大纲视图：缩进列表
└─ 点击叶子 → 打开笔记编辑器（复用 onEdit(noteId)）
```

## 交互
- 主题节点：点击展开/收起，默认展开前两层
- 笔记叶子：点击 → onEdit(noteId)
- 状态徽标：AI 生成节点显示小圆点（锁定后消失）
- 重建：POST /siyi-vault/mindmap/build（M5 补），先只显示状态

## CSS 变量
沿用现有 --dsw-alias-* 与 siyi-notes 类名前缀
