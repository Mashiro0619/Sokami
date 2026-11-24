# Agent Note: 工具链版本以联合探针为准

Status: implemented

## 问题

旧稿有一张标为“固定”的版本表，依据是各个包在 registry 上的最新版本和它们声明的兼容范围。这组版本从来没有装在一起运行过，其中几个是很新的大版本：TypeScript 7、Vite 8、electron-vite 6。同类项目用得保守得多。

工具链的组合是否可用只有装在一起跑过才知道。在一组没有运行过的版本上建立工程，问题会在写业务代码时才冒出来，那时很难分清是工具链的问题还是自己的问题。

## 决策

版本以联合探针实际运行通过的组合为准。应用工程是从空目录按这组版本建立的，没有拷贝探针的代码。工程建立之后，版本的权威来源是各 `package.json` 和锁文件；下面这张表记的是 v0.1.0 用的组合，不随升级维护。

| 项 | v0.1.0 用的版本 |
|---|---|
| 开发与构建用的 Node | 24.22.2，与 Electron 内嵌的相同 |
| pnpm | 12.21.0（经 `packageManager` 字段自动切换） |
| TypeScript | 7.0.2 |
| Electron | 45.3.2（内嵌 Node 24.22.2） |
| `@types/node` | 24.19.2 |
| electron-vite／Vite | 6.0.0／8.3.8 |
| React／React DOM | 19.3.1 |
| `@vitejs/plugin-react` | 6.3.0 |
| Tailwind CSS／`@tailwindcss/vite` | 4.3.5 |
| electron-builder | 26.18.0 |
| vscode-jsonrpc | 10.0.0 |
| Zod | 4.6.7 |
| Biome | 2.6.8 |
| `@deepseek-ai/cordis` | 4.1.0 |
| `@earendil-works/pi-ai` | 1.5.2 |

node-pty 1.1.0 在探针里运行过，v0.3 才引入，现在没有装。界面一侧的库（shadcn、Base UI、Lucide、Streamdown）见[桌面界面技术栈](../architecture/2026-11-16-desktop-ui-stack.md)。

- 依赖全部精确锁版本（`saveExact`），`nodeLinker` 用 `hoisted`（[pnpm 的固定设置](../../../../docs/development.md#pnpm-的固定设置)）。
- 开发用的 Node 与 Electron 内嵌的是同一个版本，`@types/node` 用 24 的版本。探针当时用的是 Node 26.13.1，2026-11-20 改成 24.22.2：开发与运行时不同，测试通过不说明应用里也对，W02 里就有一组测试在 Node 26 上全过、在 Node 24 上失败。两者仍然不是同一份构建，剩下的差别见 [SQLite 在 Host 进程内同步调用](../architecture/2026-11-16-sqlite-in-host-process.md)。升级 Electron 时 Node 跟着它走（[需要的工具](../../../../docs/development.md#需要的工具)）。
- pnpm 12 要求对每个带安装脚本的依赖明确表态。现在带安装脚本的依赖有三个，都不允许运行：pi-ai 带入的 `@google/genai`、`protobufjs`，electron-builder 带入的 `electron-winstaller`（[表态的做法](../../../../docs/development.md#pnpm-install-报-err_pnpm_ignored_builds)）。
- 打包时不重建原生依赖（`npmRebuild: false`）。v0.1 没有原生依赖，这一条是为 v0.3 的 node-pty 定的：它自带 N-API 的预编译产物，开发态和打包态都直接加载成功，electron-builder 默认的原生重建反而失败。引入它时把整个 node-pty 放进 `asarUnpack`。
- 升级其中任何一项时要重跑的检查在[开发的检查表](../../../../docs/development.md#检查)“工具链升级”一行。

环境的搭建、命令和遇到过的问题在[开发](../../../../docs/development.md)。

## 参考实现

各参考项目的 `package.json` 里声明的版本（路径相对 `.references/`，2026-11-17 核对）：

| 项目 | TypeScript | Vite | electron-vite | Electron |
|---|---|---|---|---|
| `pi` | 7.0.2（另有一处 5.9.3） | — | — | — |
| `dsh` | ^6.0.3 | 8.2.2、^6.4.3 | — | ^44.7.0 |
| `opencode` | 6.0.2 | 8.2.4、7.3.7 | 6.0.0-beta.1 | 44.9.1 |
| `pi-desktop` | ~5.9.3 | ^7.3.6 | ^4.0.0 | ^43.4.1 |

TypeScript 7 只有 Pi 在用；Vite 8 有 DSH 和 OpenCode 在用；electron-vite 6 只有 OpenCode 用着它的 beta。Sokami 的组合比它们都新，所以必须自己跑通。

## 验证

决定之前的探针。探针工程在 `F:\work\sokami\probe-toolchain-2026-11-16`，完整结果在 `F:\work\sokami\rebaseline-2026-11-16\probe-results.md`。环境是 Windows 11 Pro 10.0.26300，x64，当时的 Node 是 26.13.1。

工程的结构与目标架构一致：主进程用 `utilityProcess` 启动 Host，MessagePort 上跑 JSON-RPC；Host 是一个 Cordis 上下文，三个服务插件分别做磁盘 SQLite、node-pty、pi-ai 的流式输出；渲染进程开沙箱并带 CSP，React 加 Tailwind，页面里也跑 Cordis 和一个最小的插槽服务。

| 检查 | 结果 |
|---|---|
| `pnpm install`（423 个包） | 通过 |
| `tsc --noEmit`（`strict`、`erasableSyntaxOnly`、`verbatimModuleSyntax`、`exactOptionalPropertyTypes`） | 通过 |
| `node --test` 直接运行 `.ts` | 通过 |
| electron-vite 构建主进程、Host、preload、渲染进程 | 通过；Host 产物 295 kB，渲染端 JS 748 kB |
| 开发态运行：RPC、SQLite、PTY、模型流、插槽渲染、主题色、`safeStorage` | 通过 |
| electron-builder 产出 NSIS 安装包（x64，124.5 MB） | 通过 |
| 打包后的应用（`win-unpacked`）在仓库之外的数据目录上运行 | 通过，结果与开发态一致 |
| Biome 检查探针的全部源码 | 通过 |
| Zod schema 作为 Cordis 插件的 `Config` | 通过 |

探针没有做、建立工程时补上的（[v0.1.0 的 W01](../../../../docs/versions/v0.1.0.md#w01-工程骨架三个进程与两条连接)）：

- 探针只有一个 tsconfig，带着 `DOM` 库检查全部代码。工程里是四份配置，各自通过类型检查；在 Host 插件里读 `document.title` 报 `TS2584`，在桌面插件里 `import "node:fs"` 报 `TS2591`。
- 根目录的七个命令都运行过：`typecheck`、`lint`、`test`、`build`、`package:win` 的退出码是 `0`，`dev` 与 `start` 各打开一个窗口，关窗口后命令结束。
- 2026-11-20 把开发用的 Node 换成 24.22.2 时在它上面运行过：`pnpm install`（锁文件不变）、`pnpm typecheck`、`pnpm lint`、`pnpm test`、`pnpm build`、`pnpm test:electron`、启动构建产物并让页面里的错误落进 Host 的日志、`pnpm package:win`。

v0.1.0 做完之后（2026-11-24）查的：

- 版本。32 个 `package.json` 声明了 29 个第三方包，每个包只有一个版本，全部是精确版本，没有范围符；上表的各项与它们一致。`node -v` 是 24.22.2，`pnpm -v` 是 12.21.0。
- 从头走一遍。把仓库克隆到另一个目录，在克隆里依次运行，退出码都是 `0`：`pnpm install --frozen-lockfile --offline`（735 个包，7 秒）、`pnpm typecheck`（2.8 秒）、`pnpm lint`（0.8 秒）、`pnpm test`（751 条，3.5 秒）、`pnpm build`（2 秒）、`pnpm dev`（取回 Electron 的可执行文件之后启动，6.8 秒工作台出现，关窗口后命令结束）、`pnpm package:win`（40 秒，安装包 118 MB）。这是同一台机器上的另一个目录：包取自本机的 store，Electron 的压缩包取自本机的缓存。
- 安装脚本。扫了 `node_modules`：带安装脚本的包是上面说的三个。探针留下的 `electron: true`、`esbuild: true` 两条什么也不匹配（Electron 45.3.2 没有安装脚本，`esbuild` 没有被装进来），已经删掉；去掉 `protobufjs` 那一条时 `pnpm install` 以 `ERR_PNPM_IGNORED_BUILDS` 失败，说明表态仍然被检查。
- 打包产物。`win-unpacked` 复制到仓库之外的目录后启动，对一个本机的替身模型服务走完新建会话、对话、重启后恢复的整条路径（[v0.1.0 的 W09](../../../../docs/versions/v0.1.0.md#w09-收尾与验收)第 5 项）。替身不是真实服务。
- 注册表上的版本（`pnpm outdated -r`）。29 个包里 6 个有更新的版本：Electron 45.4.1、pi-ai 1.6.0、vscode-jsonrpc 10.0.1、`lucide-react` 1.77.0、`streamdown` 2.8.0、`@types/node` 26.6.6（有意留在 24）。pnpm 自己有 12.23.0。其余的都是最新版本。

到现在仍然没有做的：

- 没有执行 NSIS 安装器把应用装进系统（会写注册表和开始菜单）。打包后的应用都是从 `win-unpacked` 的复制品运行的。
- 没有在另一台机器上按[开发](../../../../docs/development.md)的步骤搭过环境。
- pi-ai 的三种协议没有一次请求被真实服务接受过（[模型层采用 pi-ai](../architecture/2026-11-16-pi-ai-model-layer.md#验证)）。
- 没有图标和签名：electron-builder 找不到图标时用默认图标，没有证书时跳过签名。

## 曾考虑的替代方案

**沿用旧稿的版本表，不做探针。** 落选原因：那张表没有一行是运行过的。探针的结果里，至少有三处与“看起来应该可以”不同：node-pty 的原生重建会失败、pnpm 12 对未表态的构建脚本直接报错、带着 `ELECTRON_RUN_AS_NODE` 启动的 Electron 会以普通 Node 的方式运行。

**退到同类项目使用的保守版本**（TypeScript 5 或 6、Vite 7、electron-vite 4）。落选原因：探针表明新版本的组合可以工作；从更旧的版本起步，意味着很快要做一次没有收益的大版本升级。Pi 也在用 TypeScript 7。

## 后果

- 原提案的四条验收标准做到哪：根命令全部可用、版本与表一致、没有范围符，成立；四份 tsconfig 各自通过、两个方向的越界都报类型错误，成立；打包产物在仓库之外完成一次对话，对替身成立，对真实服务没有做；在一台干净的机器上搭环境，没有做，做到的是同一台机器上一份干净的克隆。
- 这组版本从 2026-11-16 用到现在，v0.1.0 九个工作项的代码都是在它上面写的，换过的只有开发用的 Node。它带来的问题记在[已知的坑](../../../../docs/development.md#已知的坑)，现在是 19 条，每条有现象、原因和处理。几项是刚发布的大版本，能参考的经验少：electron-vite 6 不会取回 Electron 的可执行文件，这一条是在干净的克隆上撞到、读它的源码才知道的。
- 四个程序的类型检查共 2.8 秒，751 条测试 3.5 秒，生产构建 2 秒，打包 40 秒。检查便宜，所以每次改动都能全跑。
- 版本没有跟着上游走。到 2026-11-24 落后的见“验证”。Electron 是渲染进程安全修复的来源（[依赖](../../../../docs/subsystems/security.md#依赖)），首次分发之前要升到 45 这条线当时最新的版本，并按“工具链升级”一行重跑检查。现在不升：W06 到 W09 的实测都是在这个组合上做的，升了要重做；离分发还远，到时还会有更新的版本。
- 探针和这次的核对验证的是“能一起工作”，不是“长期稳定”，也不是“在别的机器上能搭起来”。
- 安装包没有实际安装过。图标、签名、更新源要等项目所有者决定，属于 v0.4；`appId` 现在是 `com.mashiro.sokami`，首次分发之后不能改，等确认（[当前状态](../../../../docs/STATUS.md#等项目所有者回答)第 3 条）。
