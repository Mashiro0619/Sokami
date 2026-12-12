# 组合

组合是一份插件清单：一个应用装配哪些插件、各自用什么配置。应用的入口只做装配，装配什么由组合决定；换一个实现、停用一块功能，改组合里的条目，不改使用者的代码。

| 组合 | 包 | 用它的应用 |
|---|---|---|
| [`desktop/`](desktop/README.md) | `@sokami/profile-desktop` | [`apps/host`](../apps/host/README.md)（Host 插件的清单）、[`apps/desktop`](../apps/desktop/README.md) 的渲染入口（桌面 GUI 插件的清单） |

机制在[插件体系](../docs/subsystems/plugins.md#组合)里有说明，本文是它的接口参考。与 DSH 的对照：DSH 用 YAML 的 `cordis.yml` 和可安装的补丁包叠出一个组合，由 Cordis 的 loader 在运行时解析（本地参考 `.references/dsh/packages/bundle/README.zh.md`，见[参考项目](../docs/references.md)）；Sokami 的第一方插件随应用一起构建，清单是 TypeScript 的静态 `import`，理由见[插件底座采用 Cordis](../.agents/notes/implemented/architecture/2026-11-16-cordis-plugin-base.md)。

## 一个组合包里有什么

```text
profiles/desktop/
  package.json     name: @sokami/profile-desktop；exports: "."、"./host"、"./desktop"
  README.md
  host.ts          Host 插件的清单（默认导出）
  desktop.ts       桌面 GUI 插件的清单（默认导出）
  src/profile.ts   defineProfile、entry、parseProfilePatch、resolveProfile、assemble 及其类型
```

- `"./host"` 只被 Host 的入口 import，`"./desktop"` 只被渲染入口 import。两份清单分属两个 TypeScript 程序：`host.ts` 不能 import 桌面插件，`desktop.ts` 不能 import Host 插件。
- `"."` 不 import 任何插件，两个入口和主进程都可以用。出现第二个组合时，把 `src/profile.ts` 移进 `packages/` 下的库，各组合包只留清单。

## 清单

```ts
// 示意：profiles/desktop/host.ts
import * as logger from "@sokami/host-logger";
import * as sessions from "@sokami/host-sessions";
import { defineProfile, entry } from "./src/profile.ts";

export default defineProfile([
  entry({ id: "logger", plugin: logger }),
  entry({ id: "sessions", plugin: sessions, config: { autoTitle: true } }),
]);
```

条目的字段：

| 字段 | 类型 | 含义 |
|---|---|---|
| `id` | `string` | 条目的稳定标识，一份清单内唯一，默认与插件的目录同名。用户补丁按它定位条目，启动失败时按它报告 |
| `plugin` | 插件模块 | `import * as x from "@sokami/host-x"` 得到的模块：`apply`，以及可选的 `name`、`inject`、`Config` |
| `config` | 该插件 `Config` 的输入类型 | 可选。只写与默认值不同的字段；没有 `Config` 的插件不接受 `config` |
| `disabled` | `boolean` | 可选，默认 `false`。为 `true` 时条目留在清单里但不装配 |

- `entry()` 是带类型的辅助函数：`config` 的类型取自 `plugin.Config` 的输入类型（`z.input`），有默认值的字段可以省略，字段名或类型写错、给没有 `Config` 的插件传 `config`，都是编译错误。
- `defineProfile()` 检查 `id` 没有重复、每个 `id` 等于它的插件导出的 `name`（不符合时抛错），并返回只读的清单。
- 清单的顺序不承载依赖关系。装配顺序只由各插件的 `inject` 决定，调换任意两项，启动结果不变。
- 默认配置的归属：一个值在所有组合里都一样时，它是插件 `Config` 里的默认值；只有某个应用需要不同的值时，才写进那个组合的条目。

## 用户补丁

用户对组合的修改放在应用数据根目录的 `profile.patch.json`。没有这个文件就是没有修改；应用不会创建或改写它，v0.1 也没有编辑它的界面。

```json
{
  "host": {
    "sessions": { "config": { "autoTitle": false } }
  },
  "desktop": {
    "theme": { "disabled": true }
  }
}
```

| 位置 | 允许的内容 |
|---|---|
| 顶层 | 只有 `host`、`desktop` 两个键，都可省略 |
| `host`、`desktop` 之下 | 键是条目的 `id` |
| 每个条目之下 | `disabled`（布尔）和 `config`（对象），都可省略，不允许别的键 |

叠加的规则：

- `disabled`：补丁里写了就用补丁的，否则用清单里的。
- `config`：按顶层字段覆盖清单里的 `config`（浅合并，不递归），合并后的结果由插件自己的 `Config` 校验。默认值由 Cordis 在 `apply` 之前补齐，不在这里补。
- 补丁不能增加清单里没有的条目，也不能换掉条目的插件。

谁读这个文件：只有平台的应用。桌面上是主进程在建窗口之前读一次并做语法检查（`parseProfilePatch`），把 `host` 一段放进启动 Host 的参数，把 `desktop` 一段经 preload 交给渲染入口；两个入口各自对自己的清单调用 `resolveProfile`。Host 和渲染进程都不读这个文件：Host 开始装配时还不知道数据目录在哪，渲染进程在沙箱里。所以改了补丁要重启应用才生效。

写错了就启动失败，不跳过、不回退到默认值。错误的文字以 `profile.patch.json:` 开头，后面是出错的位置和原因，显示在[启动失败视图](../apps/desktop/README.md)里：

| 情况 | 位置 | 例 |
|---|---|---|
| 不是合法的 JSON | `(file)` | `profile.patch.json: (file): not valid JSON: Expected property name or '}' in JSON at position 1` |
| 顶层有多余的键 | `(root)` | `profile.patch.json: (root): Unrecognized key: "android"` |
| 条目下有多余的键 | `<段>.<id>` | `profile.patch.json: host.sessions: Unrecognized key: "enabled"` |
| `id` 不在清单里 | `<段>.<id>` | `profile.patch.json: host.nope: no entry with this id in the profile` |
| 给没有 `Config` 的插件写了 `config` | `<段>.<id>.config` | `profile.patch.json: host.logger.config: this plugin takes no config` |
| `config` 没有通过插件的 `Config` | `<段>.<id>.config.<字段>` | `profile.patch.json: host.sessions.config.autoTitleMaxLength: Too small: expected number to be >=1` |

- 每次只报第一个错误。
- 位置之后的原因是 Zod 给出的英文原文，不翻译：它出现在可复制的详情里，视图的标题和说明仍然来自词典。
- 插件的 `Config` 用 `z.strictObject`，补丁里拼错的字段名会被报出来，不会被悄悄忽略。

## 接口

`"."` 的导出（`src/profile.ts`）：

```ts
// 示意，精确类型以源码为准
export interface PluginModule {
  name?: string;
  inject?: readonly string[];
  Config?: z.ZodType;
  apply(ctx: Context, config: never): unknown;
}

export interface ProfileEntry<P extends PluginModule = PluginModule> {
  id: string;
  plugin: P;
  config?: ConfigInput<P>;          // P 有 Config 时是它的输入类型，否则是 undefined
  disabled?: boolean;
}

export function entry<P extends PluginModule>(entry: ProfileEntry<P>): ProfileEntry;
export function defineProfile(entries: ProfileEntry[]): readonly ProfileEntry[];

export type ProfilePatchSection = Record<string, { disabled?: boolean; config?: Record<string, unknown> }>;
export interface ProfilePatch { host?: ProfilePatchSection; desktop?: ProfilePatchSection }
export const profilePatchSectionSchema: z.ZodType<ProfilePatchSection>;   // 一段补丁的 schema，Host 入口校验 start 消息时用

export function parseProfilePatch(text: string): ProfilePatch;

export interface ResolvedEntry { id: string; plugin: PluginModule; config: unknown }
export function resolveProfile(
  entries: readonly ProfileEntry[],
  patch: ProfilePatchSection | undefined,
  section: "host" | "desktop",
): ResolvedEntry[];

export type AssemblyResult =
  | { ok: true }
  | { ok: false; failed: { id: string; error: unknown }[]; waiting: { id: string; missing: string[] }[] };

export interface MountedEntry {
  readonly id: string;
  dispose(): Promise<void>;                    // 卸载这个条目，等它的清理函数全部结束
}

export interface Assembly {
  readonly result: AssemblyResult;
  readonly mounted: readonly MountedEntry[];   // 全部条目，顺序与 entries 相同
}

export function assemble(ctx: Context, entries: readonly ResolvedEntry[]): Promise<Assembly>;
```

| 函数 | 做什么 | 失败 |
|---|---|---|
| `parseProfilePatch(text)` | 解析文件内容并检查形状（上表的前三种情况）。不看清单，所以主进程不需要 import 任何插件 | 抛 `SokamiError`，`code` 是 `profile.invalid`（本包导出的常量 `PROFILE_INVALID`），`details.path` 是出错的位置 |
| `resolveProfile(entries, patch, section)` | 把补丁的一段叠到清单上，返回要装配的条目：去掉停用的，`config` 已合并。纯函数 | 同上（上表的后三种情况） |
| `assemble(ctx, entries)` | 把条目逐个 `ctx.plugin(entry.plugin, entry.config)` 并留下每次返回的 fiber，等装配[有了结果](../docs/subsystems/plugins.md#装配的结果)后返回。它不设时限 | 不抛错：失败在 `result` 里，`failed` 是进入 `FAILED` 的条目和它抛出的错误，`waiting` 是停在等待的条目和它缺的服务 |

- 三个函数都不读文件、不接触 Electron 和 DOM，Host 与渲染进程用的是同一份代码。
- `mounted` 给出每个条目的卸载入口，包括失败的和停在等待的：`dispose()` 就是 `ctx.plugin()` 返回的那个 fiber 的 `dispose()`。Host 入口退出时按 `mounted` 的逆序逐个调用并等待（[退出](../apps/host/README.md#退出)）；渲染入口用不到它，页面关闭时整个上下文一起消失。对失败或停在等待的条目调用它直接完成，重复调用没有效果（[生命周期](../docs/subsystems/plugins.md#生命周期)里实际运行过的行为）。
- `assemble` 只判定它这一次挂载的条目：结果里的 `failed`、`waiting` 和“有没有进行中的 fiber”都只看这些条目，不看上下文里别的插件。所以可以对同一个上下文调用多次，后一次的失败不改变前一次的结果。
- `assemble` 接受的是 `ResolvedEntry`，不要求它来自清单。两个入口各自把固定挂载的两个插件（Host 的 `platform`、`rpc`，桌面的 `native`、`connection`）写成条目排在前面，`config` 是入口交给它们的运行时对象；这四个插件不导出 `Config`，所以收到的就是这个对象本身（[组合](../docs/subsystems/plugins.md#组合)）。
- `parseProfilePatch` 与 `resolveProfile` 是纯逻辑，有针对性测试，样例覆盖上表的每一种情况；`assemble` 的测试用几个最小的插件覆盖全部成功、一个失败且依赖方等待、多级依赖三种情况，另有一条确认 Cordis 的一个性质：卸载一个提供服务的条目时，依赖它的条目先完成清理并回到等待，把它再挂载一次，依赖方自动重新启动（[测试](../docs/testing.md)）。
- 入口拿到 `AssemblyResult` 之后怎样报告：Host 一侧见 [`apps/host`](../apps/host/README.md)，渲染一侧见 [`apps/desktop`](../apps/desktop/README.md)。

## 限制与后续

- 清单是静态的：增删第一方插件要改 `profiles/` 下的代码并重新构建。
- 补丁是手写的文件，没有界面，改了要重启。
- `config` 的合并只到顶层字段。插件的配置需要嵌套对象时，补丁要写出整个嵌套对象。

### v0.5 起

安装进来的外部插件不进清单，也不进 `profile.patch.json`：两个入口在第一方清单装配成功之后，对外部插件的条目再调用一次 `assemble()`，它们的启停由插件管理的界面记在自己的登记文件里。不改用 Cordis 的 loader。设计见[分发与外部插件](../.agents/notes/proposed/feature/2026-11-16-distribution-and-external-plugins.md)。
