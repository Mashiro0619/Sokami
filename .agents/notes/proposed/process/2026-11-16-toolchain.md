# Agent Note: 工具链版本以联合探针为准

Status: proposed

## 问题

旧稿有一张标为“固定”的版本表，依据是各个包在 registry 上的最新版本和它们声明的兼容范围。这组版本从来没有装在一起运行过，其中几个是很新的大版本：TypeScript 7、Vite 8、electron-vite 6。同类项目用得保守得多。

工具链的组合是否可用只有装在一起跑过才知道。在一组没有运行过的版本上建立工程，问题会在写业务代码时才冒出来，那时很难分清是工具链的问题还是自己的问题。

## 提案

版本以联合探针实际运行通过的组合为准。应用工程从空目录按这组版本建立，不拷贝探针的代码。

| 项 | 版本 |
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
| node-pty（v0.3 才用到） | 1.1.0 |

工程建立之后，版本的权威来源是 `package.json` 和锁文件，这张表不再维护。界面一侧的库（shadcn、Base UI、Lucide、Streamdown）见[桌面界面技术栈](../architecture/2026-11-16-desktop-ui-stack.md)。

几条说明：

- 开发用的 Node 与 Electron 内嵌的是同一个版本，24.22.2；`@types/node` 用 24 的版本。联合探针当时用的是 Node 26.13.1，2026-11-20 改成 24.22.2：开发与运行时不同，测试通过不说明应用里也对，W02 里就有一组测试在 Node 26 上全过、在 Node 24 上失败。切换时在 Node 24.22.2 上实际运行过：`pnpm install`（锁文件不变）、`pnpm typecheck`、`pnpm lint`、`pnpm test`（294 条通过）、`pnpm build`、`pnpm test:electron`、启动构建产物并让页面里的错误落进 Host 的日志、`pnpm package:win`。两者仍然不是同一份构建，剩下的差别见 [SQLite 在 Host 进程内同步调用](../architecture/2026-11-16-sqlite-in-host-process.md)的风险一节。
- 依赖全部精确锁版本（`saveExact`），`nodeLinker` 用 `hoisted`。
- pnpm 12 要求对每个带构建脚本的依赖明确表态：`electron`、`esbuild` 为允许；pi-ai 带入的 `@google/genai`、`protobufjs` 和 electron-builder 带入的 `electron-winstaller` 为不允许。
- node-pty 不按 Electron 重建。它自带 N-API 的预编译产物，开发态和打包态都直接加载成功；electron-builder 默认的原生重建反而失败。配置 `npmRebuild: false`，并把整个 node-pty 放进 `asarUnpack`。
- 升级其中任何一项时，至少重跑：类型检查、构建、启动应用发一条消息、打包并运行产物。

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

探针工程在 `F:\work\sokami\probe-toolchain-2026-11-16`，完整结果在 `F:\work\sokami\rebaseline-2026-11-16\probe-results.md`。环境是 Windows 11 Pro 10.0.26300，x64。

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

探针没有做的：

- 没有执行 NSIS 安装器把应用装进系统（会写注册表和开始菜单）。打包后的应用是从 `win-unpacked` 目录运行的。
- 探针只有一个 tsconfig，带着 `DOM` 库检查全部代码。Host 一侧不带 `DOM`、桌面一侧不带 Node 类型的分程序配置（[四份 tsconfig](../../../../docs/conventions.md)）没有运行过。
- 探针里 Host 是主进程构建的第二个入口，与主进程共用一份构建配置。
- pi-ai 只跑了 faux provider，三种协议对真实服务的行为没有验证。
- 没有图标和签名：electron-builder 找不到图标时用默认图标，没有证书时跳过签名。

## 曾考虑的替代方案

**沿用旧稿的版本表，不做探针。** 落选原因：那张表没有一行是运行过的。探针的结果里，至少有三处与“看起来应该可以”不同：node-pty 的原生重建会失败、pnpm 12 对未表态的构建脚本直接报错、带着 `ELECTRON_RUN_AS_NODE` 启动的 Electron 会以普通 Node 的方式运行。

**退到同类项目使用的保守版本**（TypeScript 5 或 6、Vite 7、electron-vite 4）。落选原因：探针表明新版本的组合可以工作；从更旧的版本起步，意味着很快要做一次没有收益的大版本升级。Pi 也在用 TypeScript 7。

## 验收标准

- v0.1.0 的第一个工作项完成时，根目录的 `dev`、`typecheck`、`lint`、`test`、`build`、`start`、`package:win` 全部可用，版本与上表一致，`package.json` 里没有带范围符的版本。
- 四份 tsconfig 各自通过类型检查；在 Host 插件里使用 `document` 会报类型错误，在桌面插件里 `import "node:fs"` 会报类型错误。
- 打包产物复制到仓库之外的目录后能启动并完成一次对话。
- 在一台干净的机器上按[开发](../../../../docs/development.md)的步骤能把环境搭起来。

## 风险

- 几项依赖是刚发布的大版本，生态里的插件和文档可能跟不上；遇到问题时可参考的经验少。
- 探针验证的是“能一起工作”，不是“长期稳定”。升级任何一项都按“提案”里的清单重跑。
- Electron 没有跟到最新的补丁版本：探针时 45.3.3 已经出现在发布表里，但 npm 上还装不了。
- 分程序的 tsconfig 没有验证过，列在验收标准里，第一个工作项就会碰到。
- 安装包没有实际安装过；图标、签名、`appId`、更新源都要等项目所有者决定，属于 v0.4。
