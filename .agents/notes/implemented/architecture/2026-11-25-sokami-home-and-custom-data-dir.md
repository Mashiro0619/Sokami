# Agent Note: ~/.sokami 默认数据目录与自定义路径方案

Status: implemented

## 问题

桌面端原先将应用数据根目录默认放在 `%APPDATA%\Sokami`，且将 Electron 自身的 Chromium 缓存目录 `electron/` 混放在同一个目录下；同时自定义路径只能通过环境变量 `SOKAMI_DATA_DIR` 覆盖，GUI 设置里不能选择、切换或迁移数据目录。

作为 Coding First 的通用 Agent Harness，随着用户级 Skills、规则文件（`AGENTS.md`）、MCP 配置、用户插件与 Worktree 等资产陆续引入，用户和 Agent 都会频繁直接访问根目录：

1. `%APPDATA%\Sokami` 藏在 Windows 隐藏目录中，路径深且与 Codex（`~/.codex`）、Claude Code（`~/.claude`）、Pi（`~/.pi`）、T3 Code（`~/.t3`）的开发者心智不一致。
2. Chromium 的 `GPUCache`、`Code Cache` 等缓存文件混在业务根目录中，导致目录视觉混乱、不适合日常浏览或备份。
3. 用户无法在图形界面里将数据放到非系统盘（例如 `D:\Sokami` 或 `F:\Sokami`）。

## 决策

桌面端采用以下目录结构与迁移机制（首个公开版本之前直接切换，不保留旧 `%APPDATA%\Sokami` 自动迁移）：

1. 默认业务根目录为 `~/.sokami`（`path.join(os.homedir(), ".sokami")`，Windows 上即 `C:\Users\<User>\.sokami`）。
2. Electron 运行时目录与业务根目录分离：主进程将 `userData` 与 `sessionData` 指向 `%LOCALAPPDATA%\Sokami\runtime\<rootHash>`（`<rootHash>` 为归一化后业务根目录绝对路径的 16 位十六进制 SHA-256 前缀），保留按根目录隔离的单实例锁与 `safeStorage` 凭据保护。
3. 三层路径解析与环境变量统一为 `SOKAMI_HOME`；设置弹窗的「关于」页提供「更改位置…」入口，支持「迁移现有数据并重启」与「直接切换到目标目录并重启」两种模式。

## 参考实现

- `.references/codex/codex-rs/core/src/config/mod.rs`：默认根目录 `~/.codex`，由环境变量 `CODEX_HOME` 覆盖。
- `.references/t3code/apps/desktop/src/backend/DesktopBackendConfiguration.ts` 与 `.references/t3code/apps/server/src/cli/app.ts`：默认根目录 `~/.t3`，由 `T3CODE_HOME` 或启动参数覆盖。
- `.references/pi/apps/p3/README.md`：默认根目录 `~/.pi/p3`，支持 `--dir <path>` 指向任意数据目录并按目录隔离实例。

## 目录与优先级设计

### 路径解析优先级

主进程（[data-root.ts](../../../../apps/desktop/src/main/data-root.ts)）在启动第 1 步按以下顺序决定业务根目录：

1. 环境变量 `SOKAMI_HOME`（最高优先级，来源标记 `"env"`）：非空时必须是绝对路径，否则弹系统错误框并退出码 `1`。开发脚本（[run-app.ts](../../../../scripts/run-app.ts)）与多开隔离一律走此变量，不读写引导文件。
2. 引导指针文件 `%LOCALAPPDATA%\Sokami\bootstrap.json`（来源标记 `"custom"`，内容 `{ "home": "<绝对路径>", "pendingLocalStateFrom"?: "<旧 runtime 目录>" }`）：仅在未设置 `SOKAMI_HOME` 时读取；JSON 损坏或路径非绝对时启动失败并报错，不静默回退。
3. 默认值（来源标记 `"default"`）：`path.join(os.homedir(), ".sokami")`。

### 目录布局

```text
<SOKAMI_HOME>/                      （默认 ~/.sokami，仅含业务资产）
  data/
    sokami.db                       SQLite 数据库（含 -wal / -shm）
    resources/                      大块输出与附件（后续阶段）
  credentials/                      加密凭据密文
  logs/                             主进程与 Host 按天日志
  profile.patch.json                用户组合补丁
  window-state.json                 窗口几何与上次主题

%LOCALAPPDATA%\Sokami\
  bootstrap.json                    可选，GUI 选定的自定义根目录指针
  runtime\
    <sha256(normalizedHome)[0..16]>\  Electron userData & sessionData（含 Local State 与单实例锁）
```

- 路径归一化（`normalizeHomePath`）：Windows 下先经 `path.resolve()` 统一分隔符、去除非盘符根的末尾斜杠并转小写，保证同一目录的不同大小写写法命中同一运行时目录与单实例锁。
- 单实例锁：`app.setPath("userData", paths.electron)` 仍在 `app.requestSingleInstanceLock()` 之前调用，不同业务根目录互不冲突，可并行多开。

## Electron 45.3.2 `safeStorage` 实机探针与 `Local State` 交接

实机在 Electron 45.3.2（Windows 11，探针脚本位于 `F:\work\sokami\stage0-wrap-2026-11-25\probe-safe-storage\`）验证了三件事：

1. `safeStorage.encryptString` 产出 `v10` 前缀的 AES-GCM 密文，其解密密钥是 `<userData>\Local State` 中由当前 Windows 用户 DPAPI 保护的 `os_crypt.encrypted_key`。
2. 换用新的 `userData` 目录而不带入 `Local State` 时，`safeStorage.decryptString` 直接失败；将旧 `userData\Local State` 复制到新 `userData\Local State` 后解密 100% 成功。
3. 首次运行的新 `userData` 在启动后数秒内尚未把 `Local State` 刷盘，但在 `app.quit()` 退出收尾期间会将其刷盘，且发生在 `app.relaunch()` 拉起的新进程启动之前。

因此迁移流程（[home-migration.ts](../../../../apps/desktop/src/main/home-migration.ts) 与 `completePendingLocalState`）采取双保险：迁移提交时若旧 `Local State` 已存在则立即复制到新 `runtime/<newHash>`；同时在 `bootstrap.json` 写入一次性的 `pendingLocalStateFrom: <旧 runtimeDir>`，重启后的新实例在 `app.setPath("userData", ...)` 之前再次补拷贝 `Local State` 并清除该字段，彻底消除首次运行即迁移时凭据失效的边界窗口。

## GUI 迁移与切换流程

设置弹窗的「关于」页展示当前根目录路径（带 `SOKAMI_HOME` 或 `自定义` 徽章）与「更改位置…」按钮（当来源为 `env` 时禁用，提示由环境变量接管）。选择目标目录后主进程先通过 `sokami:storage:inspect-target` 校验并分类：

- 拒绝非绝对路径、与当前目录相同、位于当前目录内部、包含当前目录或非目录的目标。
- 按内容分为 `empty`（推荐 `migrate`）、`has_sokami_data`（存在 `data/sokami.db`，推荐 `switch`）或 `non_empty`（推荐 `switch`）。

用户确认后由 `sokami:storage:change-home` 执行：

1. **迁移现有数据并重启（`migrate`）**：先正常停止 Host（完成 SQLite WAL checkpoint 并释放句柄）、停止 `window-state.json` 写入并关闭主进程日志句柄；异步递归复制业务目录并逐个校验所有非日志文件的字节数；同步 `Local State` 并原子写入带 `pendingLocalStateFrom` 的 `bootstrap.json`；勾选「迁移完成后移除旧目录」（默认不勾选）时尽力清理旧目录；最后 `app.relaunch()` 并退出。若复制或校验在写入 `bootstrap.json` 前失败，则自动重启 Host 并向界面返回具体错误，原目录与指针毫发无损。
2. **直接切换到目标目录并重启（`switch`）**：正常停止 Host、停止窗口状态写入与日志、原子写入 `bootstrap.json` 指向目标目录，随后 `app.relaunch()` 并退出。

## 曾考虑的替代方案

- **把 `electron/` 留在 `~/.sokami/electron/`（全量单目录便携）**：优点是手动拷贝单个目录即包含 `Local State`，无需迁移时同步；缺点是 `~/.sokami/` 内会混入几十到上百 MB 的 Chromium `GPUCache`、`Code Cache`、`Network` 等缓存，破坏开发者根目录的整洁性，因此落选。
- **保留默认 `%APPDATA%\Sokami` 仅补 GUI 自定义路径**：无需改动默认路径，但默认落点仍是 Windows 隐藏系统目录，后续开放用户级 `skills/`、`AGENTS.md` 与插件管理时心智负担大，因此落选。
- **保留环境变量名 `SOKAMI_DATA_DIR`**：历史遗留名侧重“数据子目录”，与 `CODEX_HOME` / `T3CODE_HOME` 表达完整 Harness 根目录的语义不对齐；项目尚未发布公开版本，统一为 `SOKAMI_HOME` 更清晰。
- **GUI 仅支持切换目录、不提供自动迁移**：实现省事，但用户在将目录迁往非系统盘时必须手工关应用、拷贝文件，且极易漏拷 `Local State` 导致全部已保存 API Key 失效，因此落选。

## 后果

- **收益**：`~/.sokami` 仅含纯净的业务数据与配置，符合主流 Agent Harness 习惯；GUI 支持跨盘安全迁移与切换，并在同 Windows 用户下无缝保留已加密的 API Key；开发脚本与并行多开通过 `SOKAMI_HOME` 完全隔离，不受 `bootstrap.json` 影响。
- **代价**：人工手工搬迁业务目录（不走 GUI 迁移、且更换了路径）时，新路径对应的 `runtime/<newHash>` 下没有旧 `Local State`，已保存的 API Key 需重新填写，或一并复制对应的 `Local State` 文件。
- **跨盘复制与占用处理**：跨盘迁移走流式异步复制并做文件尺寸校验；若目标被外部进程占用导致复制失败，迁移中止且不写入 `bootstrap.json`，原数据不受影响。
