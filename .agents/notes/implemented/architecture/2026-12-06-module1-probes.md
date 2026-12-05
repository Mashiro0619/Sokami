# Agent Note: 模块 1 本机 Windows 探针记录（TS/TSX 零构建、双端 HMR 与 ACP 环境）

Status: implemented

## 问题

模块 1 要求在 Electron 45.3.2（内嵌 Node 24.22.2）+ Windows 11 上一次落地终态外部插件底座：统一标准 Cordis 插件格式、TS/TSX 零构建直载、双端真 HMR 热重载（无需 `--expose-internals` 或放宽渲染进程 CSP）、宿主单例共享、按需本机 `pnpm`/`npm`/`git` 依赖安装，以及首个官方外部插件 ACP。动手编码前需在真实 Node 24.22.2 与 Electron 45.3.2 进程中实测关键边界，脚本与原始输出存于 `F:\work\sokami\module1-probes\`。

## 决策

### 1. 仓库工具链与本地环境实测（2026-12-06）

- 仓库 `typescript` 为 `7.0.2`（无 `node_modules/typescript/lib/typescript.js`），不作为运行时转译器使用。
- 仓库 `pnpm-lock.yaml` 已锁定并离线可用：`rolldown@1.2.19`（JS `0.84 MB` + `@rolldown/binding-win32-x64-msvc` `22.08 MB`）、`semver@7.8.6`、`yaml@2.9.1`、`tar@7.5.23`。
- Windows 11 `pnpm` 12 shim 实测：`%APPDATA%\npm\pnpm.ps1` 触发 `packageManager` 自动切换时，12.21.0 的 `.CMD` 垫片存在相对路径 `..\node_modules\pnpm\pnpm` 解析失败；直接通过 `node .../node_modules/pnpm/bin/pnpm.mjs` 或设置 `npm_config_manage_package_manager_versions=false` 可稳定执行。插件管理器调用本机 `pnpm` 时需显式解包 `.mjs`/`.cjs` 入口或透传该环境变量兜底。
- 本机 ACP 相关 CLI 只读探测：已检测到 `codex`（`%APPDATA%\npm\codex.{ps1,cmd}` 与 `%USERPROFILE%\.codex\bin\codex.{ps1,cmd}`）与 `claude.exe`（`%USERPROFILE%\.local\bin\claude.exe`），PATH 上暂无 `codex-acp` 与 `claude-agent-acp`；因此 ACP 集成测试与 CI 回归采用真实 stdio 子进程替身服务端覆盖 v1/v2 完整帧流，并同时验证真实 `codex`/`claude` 探测与适配器缺失安装指引。

### 2. Probe A：`node:module` `registerHooks` 单例映射与传递依赖 TS HMR

脚本：`probe-host-hooks.mjs`，分别在 Node `24.22.2` 与 Electron `45.3.2` `utilityProcess.fork()` 中运行，结果均通过（`EXIT=0`）：

| 运行环境 | `isUtilityProcess` | 初始加载 `helper.ts` | 修改 `helper.ts` 后 `?sokami_rev=2` | `@deepseek-ai/cordis` / `SokamiError` `instanceof` |
|---|---|---|---|---|
| Node `24.22.2` | `false` | `v1:sokami` | `v2:sokami` | `true`（同一单例） |
| Electron `45.3.2` `utilityProcess` | `true` | `v1:sokami` | `v2:sokami` | `true`（同一单例） |

- 直接调用 `node:module` `stripTypeScriptTypes` 会打印 `ExperimentalWarning`；改用 `rolldown@1.2.19` 预编译插件源码则零警告且支持完整 TS 语法（见 Probe D）。

### 3. Probe B：Electron 45.3.2 沙箱 `BrowserWindow` 严格 CSP 下桌面双端 HMR

脚本：`probe-electron.mjs`，在 `sandbox: true`、`contextIsolation: true`、`nodeIntegration: false`、`webSecurity: true` 且 `<meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; ...">` 下从 `sokami://app/` 动态加载插件：

- `import("sokami://app/plugins/demo/dev/desktop.mjs?rev=1")` → `version: 1`、`checkSingleton(hostReact): true`、`zIndex: "10"`。
- 零闪烁 CSS 热切换（先插新 `<link>` 等 `onload` 再移除旧 `<link>`）+ `import("...?rev=2")` → `version: 2`、`checkSingleton(hostReact): true`、`distinctModules: true`、`zIndex: "20"`。
- `securitypolicyviolation` 计数：**`0`**（无需 `'unsafe-inline'`、无需 `'unsafe-eval'`、无需内联 `importmap` 哈希）。

### 4. Probe C & D：`rolldown@1.2.19` 编译 Host TS 与 Desktop TSX + CSS Modules

脚本：`probe-rolldown.mjs`、`probe-rolldown-host.mjs`、`probe-d-launcher.mjs`，在 Node `24.22.2` 与 Electron `45.3.2` `utilityProcess` 实测通过（`EXIT=0`）：

- TSX + TS 多文件打包耗时 **`15.3 ms`**（产出 `729 B` CJS 代码，外层包装为 `export default function __sokamiFactory(require, module, exports) { ... }` 即可在严格 CSP `script-src 'self'` 下惰性求值）。
- 语法错误（未闭合 JSX 标签）在 `build.generate()` 阶段即返回带源码位置的 `[PARSE_ERROR]`，可在卸载旧 Cordis fiber 之前安全阻断重载。
- **重要实测发现**：`rolldown@1.2.19` 已移除实验性内置 CSS 打包（直接导入 `.css` 会报 `[UNSUPPORTED_FEATURE] Bundling CSS is no longer supported`）。通过 20 行 Rolldown `load` 插件拦截 `.css` 与 `.module.css`（收集样式文本输出至 `rev-<N>/desktop.css`，`.module.css` 生成带插件前缀哈希的作用域类名映射并返回 `moduleType: "js"`），在 Node `24.22.2` 与 Electron `45.3.2` `utilityProcess` 中均一次通过（`desktopHasScopedClass: true`，`collectedCss: [".sp_box_1 { color: red; }\n"]`）。
- Host 侧通过 `rolldown` 将插件相对文件（含 `enum` 与省略扩展名的 `./util`）编入 `.compiled/<id>/rev-<N>/host.mjs`（附 `sourcemap: "inline"`，保持 `node:*`、宿主单例与第三方 npm 包 external），配合 `module.registerHooks` 将宿主单例指向 `sokami-singleton:*`、将第三方裸包重新锚定到真实 `<pluginRoot>/package.json` 的 `node_modules/`：在 `utilityProcess` 中 `r1 = { val: "fast:42", isSvc: true }`，仅修改 `util.ts` 后 `r2 = { val: "turbo:42", isSvc: true }`，彻底规避 ESM 子模块旧缓存与 Windows 8.3 短名不匹配。

### 5. 最终采纳的打包配置

- `apps/desktop/package.json` 的 `dependencies` 引入 `rolldown: "1.2.19"`，`electron.vite.config.ts` 将 `rolldown` 加入 `external`，`asarUnpack` 解包 `node_modules/rolldown/**` 与 `node_modules/@rolldown/**`（并在 `files` 中剔除非 `win32-x64` 平台绑定包）。

## 曾考虑的替代方案

- **使用 `node-addon-require-builtin` 侵入 Node 私有 `LoadCache` / `ResolveCache`（DSH `hmr` 路线）**：落选。强耦合 Node 24 内部私有字段且引入额外原生模块；`rolldown` 输出版本化 `rev-<N>/host.mjs` + 公开 `module.registerHooks` 零私有 API、全 TS 语法兼容且天然防旧子模块残留。
- **使用内联 `<script type="importmap">` + CSP `'sha256-...'`**：落选。`importmap` 无法为 CJS 工厂提供统一惰性求值与多子路径动态映射，且需放宽 HTML 内联脚本哈希；同源 ESM 包装 `export default function __sokamiFactory(require, module, exports)` 保持 `script-src 'self'` 零内联、零 `eval`。
- **使用 `node:module` `stripTypeScriptTypes` 直接加载 `.ts`**：落选。无法处理 TSX 语法、无法拦截 CSS 导入、无法省略相对路径扩展名，且触发 Node `ExperimentalWarning`。

## 后果

- 收益：无需 `--expose-internals`、无需放宽渲染进程 CSP、无额外网络下载即可在 Windows 打包态实现 15 ms 级 TS/TSX 零构建编译、语法预检、宿主单例共享与双端真 HMR。
- 代价：安装包增加 `@rolldown/binding-win32-x64-msvc`（未压缩 `22.08 MB`，7z 压缩后增量较小）；Host 每次 HMR 会在进程生命周期内留存上一代 ESM 命名空间直至进程退出（开发与日常偶发重载可忽略）。
