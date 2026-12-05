# Agent Note: 桌面前端 UI/UX/动效与官方 shadcn 组件全面对齐

Status: implemented

## 问题

2026-11-27 首次对齐官方 shadcn/ui（`base-nova`）之后，阶段 2（工作台/Diff/终端/Git/诊断）与阶段 3（Skills/MCP/Hooks/子 Agent/记忆/检索/命令面板/总览）在高速迭代中新增了大量界面代码，导致：

- 浅色 Neutral 原值 `--ring`（`#a1a1a1`，2.48:1）、`--destructive`（`#e40014`，在 `destructive/10` 按钮上 4.08:1）与 `--muted-foreground`（`#737373`，在 `--muted`/`--accent` 上 4.35/3.76:1）及深色 `--muted-foreground`（`#a1a1a1`，在 `--accent` 上 4.01:1）低于 WCAG 2.1 AA 底线，且 `packages/ui-desktop/README.md` 对比度表失真。
- 壳层窄窗浮层与 Worktree 抽屉、3 套工作台拖拽分栏与 `changes`/`git` 面板分栏均为手写实现，未采用官方 `sheet` 与 `resizable`。
- 插件内残留 44 处原生 `<button>`、非 Portal `@`/`/` 浮层、35 处 `<12px` 字号、13 处 `text-[13px]`、30+ 处 `!important` 样式覆写、缺失的 `Collapsible` 高度过渡，以及 13 个 `slots` 组件直调 `useSyncExternalStore`。

## 决策

1. **长期原则落盘**：将“优先使用官方 shadcn 组件，有适合的不自己写”写入根 `AGENTS.md`、`plugins/desktop/AGENTS.md` 与 `.agents/skills/sokami-ui-design/SKILL.md`。
2. **纯中性 WCAG 2.1 AA 令牌微调**：保持纯灰阶与深红语义，将浅色 `--muted-foreground` 调为 `#616161`、`--destructive` 调为 `#b13428`（同步更新 `--diff-del-*`）、`--ring` 调为 `#737373`，深色 `--muted-foreground` 调为 `#adadad`，并在 `packages/ui-desktop/src/styles/theme.test.ts` 中加入自动 WCAG 2.1 对比度断言。
3. **新增语义字号 `--text-ui-sm`（13px/20px）**：供侧栏项目/会话行与紧凑导航列表使用，消灭任意 `text-[13px]`；全仓禁止 `<12px` 字号，所有 `text-[10px]`/`text-[11px]` 升为 `text-xs`（12px）。
4. **统一浮层避让与暗色防闪白**：在 `@sokami/ui-desktop/lib/overlay` 抽取 `DEFAULT_COLLISION_PADDING`（`top: 36`）覆盖全部 7 类 Positioner 浮层；在 `apps/desktop/src/preload/index.ts` 通过 `MutationObserver` 于 `<html>` 插入瞬间同步 `.dark` 类，消除暗色冷启动闪白窗口。
5. **官方结构组件选型**：引入官方 `sheet`（零新依赖，基于已有 `@base-ui/react/dialog`）承载窄窗侧栏、`aside` 浮层与 Worktree 抽屉；引入官方 `resizable`（精确锁定 `react-resizable-panels`）统一工作台与面板拖拽分栏；侧栏继续保持 Cordis 插槽化装配而不引入全局 `SidebarProvider` 耦合。
6. **`ScrollArea` 边界**：弹窗、侧栏与工作台独立滚区采用 `ScrollArea` 以消除 Windows 原生带箭头灰轨滚动条；主对话 `MessageScroller`、`xterm.js` 与 CodeMirror 6 保留各自原生滚动实现。

## 曾考虑的替代方案

- **原封不动保留 stock shadcn Neutral 十六进制值**：浅色焦点环（2.48:1）与危险按钮（4.08:1）实测不达 WCAG 2.1 AA，高亮度屏幕下焦点与危险提示辨识度明显偏弱，故放弃。
- **全量引入 `@shadcn/sidebar` 并以 `SidebarProvider` 接管侧栏状态**：Sokami 的侧栏内容由多个独立桌面插件经 `workbench.sidebar.*` 插槽注册且状态持久化于 Host `view.*` 设置，强制套用 `SidebarProvider` 会破坏“组件不读共享 React Context”的三层边界，故放弃。
- **将 `MessageScroller` 也包进 `ScrollArea`**：会干扰 `@shadcn/react/message-scroller` 的自动贴底与 `content-visibility: auto` 滚动测量，故保留原生滚动视口。

## 后果

- `theme.test.ts` 永久守卫明暗双主题关键前景/背景对比度，避免后续改色回退。
- 桌面 `ui-desktop` 新增 `react-resizable-panels` 精确锁定依赖（`sheet` 零新依赖）。
- 桌面端输入控件去掉面向 iOS Safari 的 `text-base md:text-sm` 跳变，在 `720–767px` 窄窗保持稳定 `14px`。
