# @sokami/desktop-settings

桌面 GUI 插件 `settings` 做两件事：提供服务 `ctx.settings`，即 [Host 的 `settings`](../../host/settings/README.md) 那张键值表在界面一侧的镜像，桌面插件经它读、写、订阅设置；提供居中模态弹窗形态的设置面板（左侧带搜索的导航栏、右侧面包屑顶栏与页面区），各设置页由别的插件注册进来。它自己不注册任何设置页，也没有自己的设置键。

- 依赖的服务：`host`、`slots`、`commands`、`i18n`。注册到 [`shell`](../shell/README.md) 的 `shell.overlay` 与 `workbench.sidebar.bottom` 两个插槽，不再依赖 `ctx.shell` 运行时服务。
- 消费的 Host 协议：[`@sokami/host-settings`](../../host/settings/README.md#协议) 的 `settings/get`、`settings/set` 与通知 `settings/changed`。只 `import type` 它的 `./protocol`。
- 依赖的库：[`@sokami/store`](../../../packages/store/README.md)（`Source`、`createStore`、`defineStore`）、`@sokami/contracts`（`SettingKey`、`SettingValues`，只用类型）、`@sokami/rpc`（`businessCode`）、[`@sokami/ui-desktop`](../../../packages/ui-desktop/README.md)（组件）、`lucide-react`（图标）、`zod`（`Config`；`ViewSettingDefinition` 里 schema 的类型）。
- 使用者：[`theme`](../theme/README.md)（`view.theme.mode`，外观页）、[`shell`](../shell/README.md)（`view.shell.sidebarWidth`、`view.shell.sidebarCollapsed`，关于页）、[`sessions`](../sessions/README.md#上次打开的会话)（`view.sessions.lastOpened`）、[`projects`](../projects/README.md)（`view.projects.collapsed`）、[`models`](../models/README.md)（Host 的键 `models.defaultModel`、`models.defaultReasoning`，模型页）。
- 两类设置键、键的格式、Host 一侧的校验与通知在 [Host `settings` 的 README](../../host/settings/README.md)；客户端模型共同遵守的规则在[桌面 GUI](../../../docs/subsystems/desktop-gui.md#store-与客户端模型)。本页写界面一侧的接口和设置视图。

## 界面

设置是工作台之上的居中模态弹窗（`@sokami/ui-desktop` 的 `Dialog`，`rounded-[min(var(--radius-4xl),24px)]`，带 `data-sokami-modal` 与 `data-sokami-overlay="top-level"`），打开时背景工作台保留可见并加暗色遮罩，不整页替换工作台。弹窗采用官方 shadcn `sidebar-13` 布局（`SidebarProvider` 设 `keyboardShortcut={false}` 与 `responsive={false}`、`Sidebar` 设 `collapsible="icon"` 与 `contained`）：左边是可折叠为图标栏的分组搜索导航目录（支持 `/` 自动展开并聚焦搜索、折叠态悬停图标显示右侧 `Tooltip`），右边是带 `SidebarTrigger` 的面包屑顶栏（`设置 / <当前页>` 与关闭按钮 `×`）加可滚动的页面区。

```text
┌───────────────────┬────────────────────────────────────────────┐
│ [🔍 搜索       /] │ 设置 / 外观                             ×  │
│                   ├────────────────────────────────────────────┤
│  🎨 外观           │                                            │
│  📦 模型           │  设置分组卡片（最宽 620px，水平居中）       │
│  ℹ️ 关于           │                                            │
│                   │                                            │
└───────────────────┴────────────────────────────────────────────┘
```

下面的尺寸是初值，第一次在真实界面上验收时按观感调整（[规范怎么用](../../../docs/design/README.md#规范怎么用)）。

### 入口

进入设置视图有三条路，执行的都是命令 `settings.open`。

| 入口 | 位置 | 行为 |
|---|---|---|
| “设置”一项 | 侧栏底部（`workbench.sidebar.bottom`） | 一行，高 32px：Lucide 的 `Settings` 图标（16px）加文字“设置”，悬停提示“打开设置（Ctrl+,）”。点击执行 `settings.open` |
| `Ctrl+,` | 任何位置 | `settings.open` 的默认键位 |
| 别的插件 | 它们自己的界面 | `ctx.commands.run("settings.open", { page })`，例如 [`models`](../models/README.md#命令与快捷键) 的“添加模型服务”直接打开模型页 |

侧栏是浮层时点击“设置”不需要另外收回它：离开工作台时 `shell` 自己收回侧栏浮层。

### 目录

目录列出全部设置页，并提供回到工作台的按钮。

- 响应式宽度：`w-48 sm:w-56 lg:w-64`（192px–256px），不能拖动调整。底色与工作台的侧栏相同，内边距 8px。
- 顶部是“返回”按钮：高 32px，Lucide 的 `ArrowLeft` 图标（16px）加文字“返回”，悬停提示“返回工作台（Esc）”。点击执行 `settings.close`。
- “返回”下方 16px 是页的列表。`ctx.slots.entries("settings.page")` 的每个条目一项，顺序就是这个快照的顺序（`order` 升序，相同时按 `key`）。
- 每项高 32px：图标（16px，按条目的 `meta.icon` 从[图标表](#settingspage)里取）加标题（`t(meta.title)`），两者相距 8px。标题放不下时截断末尾，悬停提示给出全文。
- 当前页的那一项用“选中”的样式，其余项有悬停样式；样式取自[桌面视觉系统](../../../packages/ui-desktop/README.md)的列表行，不在本插件里另写一套。
- 页多到放不下时目录自己滚动，“返回”固定在顶部。
- 两处悬停提示的文字是命令的标题加它的第一个键位，取自 `ctx.commands.state()`；命令没有键位时只显示标题。

### 页面区

页面区显示当前页：框架渲染标题和内容列，页面自己只渲染标题以下的部分。

- 页面区占目录以外的全部宽度，纵向滚动。
- 内容列最宽 820px（`max-w-[820px]`），在页面区里水平居中；采用自适应内边距与弹窗尺寸，兼顾全屏高分辨率与窄窗可读性。
- 页面标题是 `t(当前条目的 meta.title)`，与目录里的文字相同，是这一页的一级标题。标题下方 24px 开始是页面内容。
- 页面内容是 `renderSlot("settings.page", {}, { key: 当前页的键 })`。换页时旧页面的组件卸载、新页面的组件挂载，滚动回到顶部。
- 当前页由[视图 store](#视图-store) 里的 `page` 决定：`page` 等于某个条目的 `key` 时显示那一页，否则（`page` 是 `null`，或没有这个键的条目）显示目录的第一页。v0.1 的第一页是外观。

### 加载、失败与空

页面只在设置已经取回之后渲染，所以页面组件挂载时 `ctx.settings.status` 一定是 `"ready"`。目录不依赖 Host，任何时候都显示、都能切换。

| 情况 | 页面区显示 |
|---|---|
| `status` 是 `"loading"`，不到 300ms | 页面标题，标题以下留空 |
| `status` 是 `"loading"`，300ms 以上 | 页面标题；转圈加“正在读取设置…” |
| `status` 是 `"failed"` | 页面标题；“无法读取设置。”，下面是可以展开的“详情”和按钮“重试” |
| `status` 是 `"ready"` | 页面标题与当前页 |
| 没有任何设置页 | “没有可用的设置页。”，没有标题；目录里只有“返回” |
| 当前页的组件渲染时抛错 | 页面标题；[`slots` 的错误占位](../../../docs/subsystems/desktop-gui.md#出错时的隔离)。目录照常可用 |

- “详情”展开后是这次失败的原始错误文本（`RpcError` 的 `message`），可以选中和复制。
- “重试”重新发一次 `settings/get`。请求期间 `status` 回到 `"loading"`，按上表显示。
- 与 Host 的连接断开时 `status` 不变：已经取回的照常显示页面，各页自己禁用要写设置的控件；从未取回的停在“正在读取设置…”，重新连上之后自动读取。连接断开的提示条属于 [`shell`](../shell/README.md)。

### 操作与结果

| 操作 | 结果 |
|---|---|
| 点击目录里的一项，或用方向键移到它上面 | 页面区换成这一页；视图 store 的 `page` 记下它的键 |
| 点击“返回”，或按 `Esc` | 执行 `settings.close`，回到工作台 |
| 点击“详情” | 展开或收起原始错误文本 |
| 点击“重试” | 重新读取设置 |

### 键盘与焦点

- 设置视图挂载后，焦点落在目录的当前项上。页面在挂载时已经把焦点放到自己的某个控件上时不动它：打开设置的那个命令要的就是那个位置（例如 `models.addProvider` 把焦点放在“名称”上）。回到工作台时焦点还给谁由 [`shell`](../shell/README.md) 决定。
- `Tab` 的顺序是“返回”、目录、页面内容。
- 目录是一个停靠点：`↑`、`↓` 在各项之间移动，`Home`、`End` 到第一项和最后一项；焦点移到哪一项，页面区就换成哪一页。
- 换页不移动焦点。
- `Esc` 的先后见[命令与快捷键](#命令与快捷键)：打开着的浮层和处理了它的控件在前，`settings.close` 在后。
- 目录的容器是 `role="tablist"`（`aria-orientation="vertical"`，可访问名称“设置”），每项是 `role="tab"` 并带 `aria-selected`；页面区是 `role="tabpanel"`，由当前项标注。

### 设置页的规则

往 `settings.page` 注册的页面都遵守下面的规则，所以三个插件写出来的页面在用户看来是同一个设置。

- 页面只渲染标题以下的内容：不画页面标题，不设自己的最大宽度，不做页面级的滚动容器。
- 页面由卡片组成：一个分组一张卡片，卡片之间相隔 24px。分组有标题时，标题在卡片上方 8px 处。
- 卡片里每项设置一行：行最小高 56px，内边距 16px；左边是名称和可选的一句说明，右边是控件，垂直居中、靠右；行与行之间有分隔线，分隔线左右各缩进 16px。
- 需要较大编辑区域的内容（模型服务的表单）不用设置行，在卡片里直接排表单。
- 卡片、设置行和行下方的错误用 [`@sokami/ui-desktop`](../../../packages/ui-desktop/README.md) 的组件（`SettingGroup`、`SettingRow`、`RowError`），颜色、圆角、描边以它为准，各插件不各写一份。
- 设置改了立即生效，没有“保存设置”按钮。表单类的对象（模型服务）例外，它们有自己的保存与取消。
- 控件显示的是镜像里的值，经 `ctx.settings.source(key)` 生成的钩子读取。操作时调用注入的回调，回调里调用 `ctx.settings.set()`；界面不抢先显示新值，`settings/changed` 到达后控件随镜像改变。
- 写入失败时，在发起它的那一行下方显示错误，保留到这个控件下一次写入成功或页面卸载。控件仍然显示镜像里的值，也就是失败之前的值。
- 连接状态不是 `connected` 时（`ctx.host.connection`），禁用要写设置的控件，并在它旁边说明原因。
- 页面组件会在换页和离开设置视图时卸载；含未保存草稿的表单页应经 `ctx.settings.registerPageGuard(pageKey, { isDirty, discard })` 注册守卫，切页、关闭、`settings.open({ page })` 或 `settings.close`（含 `Ctrl+K` / `Ctrl+Shift+F` 切换）均先弹确认框；存在未保存改动时，左侧搜索仅过滤目录项，不自动切换或卸载当前脏页。需要跨打开周期保留的输入放进页面所属插件的视图 store。

### 文案

词典在 `src/locales/zh-CN.ts`，在 `apply` 的开头注册。

| 键 | 文案 | 用在哪 |
|---|---|---|
| `settings.sidebar.open` | 设置 | 侧栏底部的入口 |
| `settings.command.open` | 打开设置 | 命令 `settings.open` 的标题 |
| `settings.command.close` | 关闭设置 | 命令 `settings.close` 的标题 |
| `settings.view.toggleNav` | 展开或收起设置侧栏 | 顶栏 `SidebarTrigger` 按钮的可访问名称与悬停提示 |
| `settings.view.label` | 设置 | 目录的可访问名称 |
| `settings.view.back` | 返回 | “返回”按钮 |
| `settings.view.loading` | 正在读取设置… | 加载 |
| `settings.view.loadFailed` | 无法读取设置。 | 读取失败 |
| `settings.view.retry` | 重试 | 读取失败时的按钮 |
| `settings.view.empty` | 没有可用的设置页。 | 没有任何设置页 |

各设置页的标题和页内的文案属于注册它的插件，键以那个插件的名字开头。

## 插槽

### settings.page

本插件声明 `settings.page`：按键选一，每个条目是一个设置页，键是页的名字。

```ts
// 示意：plugins/desktop/settings/src/icons.ts —— 目录能用的图标
import { Box, Info, MessageSquare, Palette } from "lucide-react";

export const pageIcons = { Box, Info, MessageSquare, Palette } as const;
export type SettingsPageIcon = keyof typeof pageIcons;

// 示意：plugins/desktop/settings/src/slots.ts
import type { MessageKey } from "@sokami/desktop-i18n";
import type { SettingsPageIcon } from "./icons.ts";

export type SettingsPageProps = {};   // 框架不给页面数据

export interface SettingsPageMeta {
  title: MessageKey;        // 目录项与页面标题：词典的键
  icon: SettingsPageIcon;   // 图标表里的名字，即 Lucide 图标的名字
  keywords?: MessageKey;    // 可选：空格分隔的设置搜索关键词（词典的键）
}

declare module "@sokami/desktop-slots" {
  interface SlotMap {
    "settings.page": { kind: "keyed"; props: SettingsPageProps; meta: SettingsPageMeta };
  }
}
```

注册项的各字段：

| 字段 | 内容 |
|---|---|
| `key` | 页的名字，小驼峰，在这个插槽内唯一。它也是 `settings.open` 的 `page` 参数的取值 |
| `order` | 在目录里的位置，升序，取 10 的倍数 |
| `meta.title` | 标题的词典键，属于注册者自己的词典。目录项和页面标题都用它 |
| `meta.icon` | 图标的名字（字符串），必须是图标表 `pageIcons` 里的一个；写了表里没有的名字在类型检查时报错。`meta` 只放普通数据，不放组件 |
| `meta.keywords` | 可选，空格分隔的搜索关键词的词典键；用于设置弹窗左侧搜索框按页内设置项（如字体、压缩、Guardian、快捷键）过滤目录，按 `Enter` 直达首个匹配页 |

设置页由各桌面插件注册到 `settings.page`，本插件不注册其中任何一个。每页的内容写在注册者的 README 里。

| 页 | 注册者 | `key` | `order` | `meta.icon` |
|---|---|---|---|---|
| 外观 | [`theme`](../theme/README.md#外观页) | `appearance` | 10 | `Palette` |
| 对话 | [`conversation`](../conversation/README.md) | `chat` | 15 | `MessageSquare` |
| 模型 | [`models`](../models/README.md) | `models` | 20 | `Box` |
| 权限与安全 | [`permissions`](../permissions/README.md) | `permissions` | 25 | `Shield` |
| 提示词与规则 | [`context`](../context/README.md) | `prompts` | 28 | `FileText` |
| 归档会话 | [`sessions`](../sessions/README.md) | `archived` | 36 | `Archive` |
| 关于 | [`shell`](../shell/README.md#关于页) | `about` | 99 | `Info` |

```ts
// 示意：一个设置页的注册。完整的例子见 theme 的 README
ctx.slots.register(
  {
    name: "settings.page",
    key: "appearance",
    order: 10,
    meta: { title: "theme.appearance.title", icon: "Palette" },
    inject: () => ({ /* 这一页的回调与源 */ }),
  },
  AppearancePage,
);
```

- 框架经注入读目录：`sources: { pages: ctx.slots.entries("settings.page") }`，组件得到 `usePages()`（[`entries`](../slots/README.md#entries)）。
- 新的设置页要用图标表里没有的图标时，在同一次改动里给 `pageIcons` 加一行。

### 注册到的插槽

| 插槽 | 声明者 | 注册项 | 用到的父给的 props |
|---|---|---|---|
| `shell.overlay` | [`shell`](../shell/README.md) | `id: "settings"`，`order: 10`；`children: { "settings.page": "keyed" }`；`store` 是[视图 store](#视图-store) | 不使用 `narrow` |
| `workbench.sidebar.bottom` | `shell` | `id: "settings"`，`order: 10` | `dismissSidebar`（窄窗打开设置前先收回侧栏浮层） |

## 命令与快捷键

本插件注册两条命令。接口与让路规则在 [`commands`](../commands/README.md)。

```ts
// 示意：plugins/desktop/settings/src/commands.ts
declare module "@sokami/desktop-commands" {
  interface CommandMap {
    "settings.open": { page?: string } | undefined;
    "settings.close": undefined;
  }
}
```

| 命令 | 标题 | 默认键位 | 参数 | 可用条件 |
|---|---|---|---|---|
| `settings.open` | 打开设置 | `Ctrl+,`（`allowInModal: true`） | `{ page?: string }`，可以不给 | 始终（存在非顶层模态框如标签/删除确认弹窗时 `beforeOpen` 拦截不叠加；打开前先关闭命令面板或全文检索弹窗） |
| `settings.close` | 关闭设置 | 无（弹窗自身的 `Esc`、遮罩点击与关闭按钮直接关闭） | 无 | 设置弹窗处于打开状态：`store.getSnapshot().open`；`watch` 里是视图 `store` |

`settings.open` 的行为：

| 调用时 | 带 `page` | 不带 `page` |
|---|---|---|
| 当前不在设置视图 | 视图 store 的 `page` 设为它，再切到设置视图 | `page` 设为 `null`（显示第一页），再切到设置视图 |
| 当前已经在设置视图 | 换到那一页 | 什么也不做 |

- 切换顶层视图是 `ctx.shell.showView("settings")`；`settings.close` 是 `ctx.shell.showView("workbench")`。当前显示哪个顶层视图由 `shell` 保存，本插件不另存一份。
- `page` 不是任何已注册的页的键时，显示第一页，并记一条 `warn`（`settings page not found`，带 `page`）。
- 每次从工作台打开设置都从第一页开始，除非调用方指定了页。
- 两条命令的处理函数都是同步的，没有预期之内的失败：`showView` 不发请求。
- `Esc` 与 [`composer.stop`](../composer/README.md#命令与快捷键) 共用键位，两者的可用条件互斥：一个只在设置视图里可用，一个只在工作台视图里可用。
- 按键先归控件，再归命令：设置页里打开着的浮层、处理了 `Esc` 的输入框先得到这次按键，它们没有处理时才执行 `settings.close`。

## 状态

本插件拥有一个客户端模型（`ctx.settings`）和一个视图 store。设置的值存在 Host；界面一侧只有镜像。

### ctx.settings

```ts
// src/index.ts 导出的类型
import type { SettingKey, SettingValues } from "@sokami/contracts";
import type { Source } from "@sokami/store";
import type { z } from "zod";

export type ViewSettingKey = Extract<SettingKey, `view.${string}`>;

export interface ViewSettingDefinition<K extends ViewSettingKey> {
  schema: z.ZodType<SettingValues[K]>;
  default: SettingValues[K];
}

export type SettingsStatus = "loading" | "ready" | "failed";

export interface SettingsPageGuard {
  isDirty(): boolean;
  discard?(): void;
}

export interface SettingsModel {
  readonly status: Source<SettingsStatus>;
  define<K extends ViewSettingKey>(key: K, definition: ViewSettingDefinition<K>): () => void;
  get<K extends SettingKey>(key: K): SettingValues[K] | undefined;
  set<K extends SettingKey>(key: K, value: SettingValues[K]): Promise<void>;
  source<K extends SettingKey>(key: K): Source<SettingValues[K] | undefined>;
  registerPageGuard(pageKey: string, guard: SettingsPageGuard): () => void;
}
```

`src/index.ts` 用声明合并把 `settings: SettingsModel` 加到 `@deepseek-ai/cordis` 的 `Context` 上。键与值的类型来自 [`@sokami/contracts` 的 `SettingValues`](../../../packages/contracts/README.md#协议版本与类型登记)：Host 的键由 Host 插件在它的 `protocol.ts` 登记，`view.` 键由拥有它的桌面插件在自己的源码里登记。

| 成员 | 语义 | 失败 |
|---|---|---|
| `status` | 源：初始值是否已经取回。`"loading"` 是还没有取回过；`"ready"` 是取回过；`"failed"` 是还没有取回过并且最近一次读取失败 | — |
| `define(key, { schema, default })` | 声明一个 `view.` 键的 schema 与默认值。返回撤销函数；声明挂在调用它的插件上，插件卸载时自动撤销 | 同步抛 `Error`，调用它的插件加载失败。三种情况见下 |
| `get(key)` | 这个键的当前值，取自内存，不发请求。规则见[读取](#读取) | `view.` 键没有声明：抛 `Error` |
| `set(key, value)` | 发一次 `settings/set`。Promise 在响应到达时兑现。规则见[写入](#写入) | `view.` 键没有声明：同步抛 `Error`。请求失败：Promise 以 `RpcError` 拒绝 |
| `source(key)` | 这个键的源，快照就是 `get(key)` 的结果。同一个键每次返回同一个源对象 | `view.` 键没有声明：抛 `Error` |
| `registerPageGuard(pageKey, guard)` | 为 `settings.page` 注册未保存改动拦截器；切换设置页或关闭设置弹窗前询问确认，确认后调用 `discard()`。插件卸载时自动撤销 | — |

`status` 的变化：

| 发生了什么 | `status` |
|---|---|
| 插件启动 | `"loading"` |
| 一次 `settings/get` 成功 | `"ready"`，此后不再离开 |
| 还没有取回过时，一次 `settings/get` 失败，原因不是连接结束 | `"failed"` |
| 还没有取回过时，重新读取开始（“重试”，或重新连上） | `"loading"` |

要等设置取回再做事的插件订阅 `status`，在它变成 `"ready"` 时读值；`"failed"` 时怎样降级由那个插件自己规定。

### 读取

`get(key)` 与 `source(key)` 的快照给出同一个值。

| 情况 | 结果 |
|---|---|
| `status` 不是 `"ready"` | `undefined`，对任何键都是 |
| Host 的键，Host 给出了它 | Host 给的值。它已经由 Host 校验过，没有保存过时是 Host 一侧声明的默认值；界面不再校验，也不写第二份默认值 |
| Host 的键，Host 没有给出它 | `undefined`：声明这个键的 Host 插件没有在运行 |
| `view.` 键，保存过并且通过 `schema` | `schema` 解析之后的值 |
| `view.` 键，没有保存过，或者保存的值通不过 `schema` | `define` 时给的默认值 |

- `undefined` 只表示“现在没有这个值”，它不是任何设置的合法取值（设置的值是 JSON）。读到 `undefined` 的插件按“还不知道”处理，不拿自己的默认值顶上：[`theme`](../theme/README.md#启动) 在读到值之前保持启动时的明暗，[`sessions`](../sessions/README.md#上次打开的会话) 在读到值之前不恢复会话。
- 保存的值通不过 `schema` 时记一条 `warn`（`stored view setting is invalid`，带键和 Zod 给出的原因，不带值）。Host 里的那一行不动，所有者下一次写入把它覆盖。
- 校验只在原始值变化时做一次：`define` 时镜像里已经有这个键，或者 `settings/get` 的响应、`settings/changed` 带来了不同的值。结果缓存到下一次变化，所以两次变化之间 `get` 与快照返回同一个引用。
- 读出的值不要修改。要改就构造新值再 `set`。
- 源在这个键的值变化时通知，通知方式是 `"microtask"`（[`createStore`](../../../packages/store/README.md#createstore)）。别的键变化时它不通知，快照保持同一个引用。
- 组件经注入读一个键：`sources: { mode: ctx.settings.source("view.theme.mode") }`，组件得到 `useMode()`（[组件拿数据的通道](../../../docs/subsystems/desktop-gui.md#组件拿数据的通道)）。`apply` 里的代码要在变化时做事，就订阅同一个源：`ctx.effect(() => ctx.settings.source(key).subscribe(listener))`。

### 声明 view. 键

`view.` 键的值 Host 不解读、不校验，所以由拥有它的桌面插件在界面一侧声明 schema 与默认值。

```ts
// 示意：plugins/desktop/theme/src/settings.ts
import { z } from "zod";
import type { ThemeMode } from "./index.ts";

declare module "@sokami/contracts" {
  interface SettingValues {
    "view.theme.mode": ThemeMode;
  }
}

export const themeModeSchema = z.enum(["system", "light", "dark"]);

// 示意：plugins/desktop/theme/src/index.ts 的 apply 里
ctx.settings.define("view.theme.mode", { schema: themeModeSchema, default: "system" });
```

- 键是 `view.<桌面插件名>.<名字>`，整体匹配 `^view\.[a-z][a-z0-9-]*\.[a-z][a-zA-Z0-9]*$`，不超过 128 个字符。中间一段必须等于调用 `define` 的插件的名字；本插件取 `this.ctx.fiber.name` 来比对，所以一个插件声明不了别人的键。
- 先声明，后使用：拥有 `view.` 键的插件把 `settings` 写进 `inject`，在 `apply` 里、第一次读写之前声明自己的全部键。
- 桌面 `shell` 是例外：本插件依赖它，它自己的 `inject` 里不能有 `settings`。它在 `apply` 里用 `ctx.plugin()` 挂载一个子插件，子插件的 `name` 同样是 `"shell"`，`inject` 是 `["settings"]`；`view.shell.sidebarWidth` 与 `view.shell.sidebarCollapsed` 由这个子插件声明和读写，它在 `ctx.settings` 出现之后才运行。子插件调用 `define` 时 `fiber.name` 是 `"shell"`，中间一段的检查照常通过。这种写法实际运行过，见 [`shell` 的状态](../shell/README.md#状态)。
- 一个 `view.` 键只由拥有它的插件读写（[不碰别的插件的数据](../../AGENTS.md)）。别的插件需要这份状态时经所有者的服务读，例如侧栏是否显示着读 `ctx.shell.sidebarVisible`，不读 `view.shell.sidebarCollapsed`。这一条是约定，`get`、`set`、`source` 不检查调用者。
- 声明不要求设置已经取回：`define` 可以在 `status` 是 `"loading"` 时调用。
- 值是 JSON 能表示的值，序列化后不超过 65536 个字符（Host 的上限）。
- 撤销之后这个键回到没有声明：`get`、`set`、`source` 抛错，已经交出去的源的快照是 `undefined`。
- Host 的键不在界面一侧声明：它的 schema 与默认值在 Host。

`define` 的失败都是程序错误，`message` 里带键：

| 情况 | `message` |
|---|---|
| 键不是 `view.<插件名>.<名字>` 的形式，或中间一段不是调用它的插件的名字 | `setting "<key>" must be defined by plugin "<中间一段>"` |
| 这个键已经声明过 | `setting "<key>" is already defined` |
| `default` 通不过它自己的 `schema` | `default of setting "<key>" does not match its schema` |

使用没有声明的 `view.` 键时抛的 `Error` 是 `setting "<key>" is not defined`。

### 写入

写入一律经 `settings/set`，镜像不做乐观更新：它只在 `settings/get` 的响应和 `settings/changed` 到达时改变。

1. `key` 是没有声明的 `view.` 键：同步抛 `Error`。
2. 发 `settings/set`，参数 `{ key, value }`。`value` 不在界面一侧校验：调用方是带类型的同进程代码。
3. 值变了时，Host 先发 `settings/changed` 再回响应，所以 Promise 兑现时 `get(key)` 已经是新值。Host 的键保存的是 Host 的 schema 解析之后的值，镜像里也是它。
4. 值与 Host 保存的相同时，Host 不写、不通知，Promise 照常兑现。

失败时 Promise 以 `ctx.host.request` 给的 `RpcError` 拒绝，镜像不变，界面上的值仍是失败之前的值。调用方用 `@sokami/rpc` 的 `businessCode(error)` 取出 `data.code`：

| `data.code` | 什么时候 | 调用方怎么办 |
|---|---|---|
| `protocol.connection_closed` | 连接状态不是 `connected`（请求没有发出），或等待响应时连接结束 | 设置页禁用了控件，通常到不了这里；后台的写入不提示 |
| `settings.unknown_key` | Host 的键没有声明者：它的 Host 插件没有在运行 | 在这一行下方显示错误 |
| `settings.invalid_value` | Host 的键的值通不过 Host 的 schema | 在这一行下方显示错误；这是界面的缺陷，记 `error` |

- 连接断开时的写入不排队，重新连上之后也不重发。重新连上之后镜像重新读取，界面显示的是 Host 保存的值；要让那次修改生效，用户再操作一次，或者由拥有这个键的插件在下一次动作结束时再写一次。
- 等待响应时连接结束的那次写入，Host 可能已经保存也可能没有。重新连上后的重读给出实际结果。
- `set` 返回的 Promise 必须有人处理。设置页把失败显示在控件所在的行下方；后台的写入（记住侧栏宽度、记住上次打开的会话）失败时，原因是 `protocol.connection_closed` 就忽略，其余记 `warn`，都不提示用户。
- 高频变化的界面状态不逐帧写设置。拖动侧栏时的宽度这类连续变化的值，动作进行中只放在拥有它的插件的视图 store 里，动作结束时（松开指针）调用一次 `set`。`ctx.settings` 不做节流、去抖和合并：一次 `set` 就是一次请求、一次写库和一条发给所有窗口的通知。

### 与 Host 同步

镜像按[客户端模型的规则](../../../docs/subsystems/desktop-gui.md#store-与客户端模型)随 Host 更新。初次读取和重新连上后的重读是同一条路径。

```ts
// 示意：plugins/desktop/settings/src/index.ts 的 apply 里
ctx.host.onNotification("settings/changed", ({ key, value }) => model.applyChange(key, value));
ctx.host.onConnected(() => model.load());
```

- 先登记通知，再登记 [`ctx.host.onConnected()`](../connection/README.md#onconnected)。登记时连接已经建立，监听立刻被调用一次；之后每次重新握手成功再调用一次。
- `load()` 发一次 `settings/get`，响应到达时用 `values` 整体替换镜像里的原始值。Host 的处理函数是同步的，响应反映的是它在消息序列中那个位置的状态，此后的变化由 `settings/changed` 逐条带来（[`settings/get`](../../host/settings/README.md#settingsget)），所以替换之后不需要再合并。
- 替换时逐个键比较新旧原始值（`JSON.stringify` 的文本）：没有变的键保持原来的引用、它的源不通知；变了的、新出现的、消失的键各通知一次。
- `settings/changed` 的 `{ key, value }` 替换这一个键的原始值。`status` 不是 `"ready"` 时收到的通知也照常记下，随后被 `settings/get` 的响应覆盖。
- `load()` 自己接住失败，返回的 Promise 不拒绝：原因是 `protocol.connection_closed` 时什么也不改，等下一次重新连上；其余原因记一条 `error`（`settings load failed`，带异常），还没有取回过时把 `status` 改成 `"failed"`，已经取回过时保留原有的值。
- 同一时刻只采用最近一次读取的结果：较早发出的读取后到时丢弃。
- 连接断开期间镜像保留断开前的内容，`status` 不变。

### 视图 store

视图 store 记着设置视图要显示哪一页，由命令的处理函数和目录组件共用。

```ts
// 示意：plugins/desktop/settings/src/view-store.ts
import { defineStore } from "@sokami/store";

interface SettingsViewState {
  page: string | null;   // 要显示的页的键；null 表示目录的第一页
}

export function createSettingsViewStore() {
  return defineStore({
    init: (): SettingsViewState => ({ page: null }),
    actions: {
      showPage: (state, page: string | null) => (state.page === page ? state : { ...state, page }),
    },
  });
}
```

- 在 `apply` 里创建一次，作为 `shell.view` 那次注册的 `store`；命令的处理函数直接调用 `actions.showPage()`。
- 实际显示的页在组件里由 `page` 和 `usePages()` 算出，不存进 store：`page` 对应的条目不在时退到第一页。
- 它只在本次运行内有效，不写进设置。“读取失败”的原始错误文本放在模型里的另一个源里，不经 `ctx.settings` 公开，只给设置视图用。

### 设置键

本插件没有自己的设置键。v0.1 的全部键和各自的所有者列在 [Host `settings` 的数据一节](../../host/settings/README.md#数据)，每个键的类型、默认值与含义在所有者的 README 里。

## 配置

没有配置，`Config` 是 `z.strictObject({})`。目录的宽度、内容列的宽度、显示加载提示之前的 300ms 是常量。

## 验证过的行为

模型、视图 store 和两条命令有测试（见[测试](#测试)）。在构建后的应用里经调试协议操作过的（v0.1.0 W04）：`Ctrl+,` 打开设置视图，焦点落在目录的当前项上，工作台带 `inert`、侧栏开关禁用；`Esc` 回到工作台；点侧栏底部的“设置”同样打开；`settings/get` 取回之后页面才渲染；`view.shell.sidebarCollapsed` 写入后重启读回。目录的方向键、加载超过 300ms 的提示、读取失败的显示还没有在应用里看过。

## 测试

模型（`src/model.ts`）不导入 React 也不导入 Cordis，依赖（读、写两个请求和记日志的函数）从参数进来；`src/service.ts` 的服务类把它接成 `ctx.settings`，并在 `define` 时把调用方的插件名（`this.ctx.fiber.name`）作为参数传给模型。模型用假的 `host` 在 `node --test` 里测：

- 读取：`status` 从 `"loading"` 到 `"ready"`；`"ready"` 之前任何键都是 `undefined`；Host 的键原样给出，Host 没有给出的键是 `undefined`。
- `define`：三种失败；撤销之后 `get` 抛错；没有声明就使用时抛错。
- `view.` 键：没有保存过时是默认值；保存的值通不过 schema 时是默认值并记 `warn`；通过时是解析之后的值；同一个原始值只校验一次。
- `settings/changed`：只有这个键的源通知，别的键的快照是同一个引用。
- 重读：没有变的键不通知、引用不变；变了的、新出现的、消失的键各通知一次。
- `set`：请求的参数；通知先于响应到达时，兑现后 `get` 是新值；失败时以原来的错误拒绝、镜像不变；连接不可用时立即拒绝；没有声明的 `view.` 键同步抛错。
- 读取失败：`protocol.connection_closed` 不改 `status`；其余原因是 `"failed"`，重新读取成功后是 `"ready"`；已经 `"ready"` 时失败保留原值。
- `source(key)`：同一个键返回同一个对象。

视图 store 测 `showPage`。两条命令用假的 `shell` 测：`settings.close` 只在视图是 `"settings"` 时可用；`settings.open` 在两种视图、带与不带 `page` 的四种情况。

界面靠实际操作检查（[界面的人工检查](../../../docs/testing.md#界面的人工检查)）：三个入口都能打开；`Ctrl+,` 与 `Esc`，包括浮层打开时 `Esc` 先关浮层；目录的键盘操作与焦点；加载、读取失败、页面出错三种显示；深浅两个主题；最小窗口尺寸与 150% 显示缩放。

## 限制与后续

- 搜索框目前按页标题与 `meta.keywords` 过滤目录页，不定位到单个设置行。
- 本插件依赖 `shell`：组合里停用 `shell` 时本插件不启动，把 `settings` 写进 `inject` 的桌面插件也都不启动。
- 没有“恢复默认”：Host 没有删除一个键的方法，要回到默认值就把默认值写进去。
- 当前页不跨启动保存，每次从工作台打开都从第一页开始。
- 目录的宽度固定，窄窗时不折叠。
- 目录的图标只能用图标表里的名字，新图标要改本插件的 `src/icons.ts`。
- 连接断开时的写入不排队、不重发。
- 已经取回过之后，重新连上后的重读失败只记日志，界面继续用原有的值。
- `ctx.settings` 不解读值之间的关系：一个设置指向的对象是否还在（默认模型指向的模型），由读取它的插件在使用时判断。
