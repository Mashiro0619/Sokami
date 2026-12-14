# 开发

环境、命令、一次改动的流程、检查和提交。代码怎么写见[代码规范](conventions.md)，测什么见[测试](testing.md)，什么时候请示项目所有者见根 [AGENTS.md](../AGENTS.md#判断与请示)。

> **外部贡献者提示**：任意具备 Node.js `24.23.0`（与 `.node-version` 一致）和 `pnpm@12.21.0` 的干净克隆环境均可直接开发——运行 `pnpm dev` / `pnpm start` 前只需设置环境变量 `SOKAMI_DEV_DATA_ROOT`（或 `SOKAMI_HOME`）指向任意本地绝对路径即可，无需复刻下文维护者本机的 `D:` / `F:` 盘符目录布局。下方「位置约定」与「环境脚本」是维护者为避免占用 C 盘空间而建立的可选本机约定，也可通过 `SOKAMI_ENV_ROOT`、`SOKAMI_WORK_ROOT`、`SOKAMI_PNPM_STORE_DIR` 覆盖默认路径。

## 位置约定（维护者本机多盘符约定，外部环境可选）

| 放什么 | 放哪里 |
|---|---|
| 仓库 | `D:\Project\Sokami` |
| 工具链（Node 等可执行环境） | `D:\Environments\` |
| 下载缓存、构建缓存 | `F:\work\sokami\cache\`（由[环境脚本](#环境脚本)设置） |
| pnpm 的 store | `F:\work\sokami\cache\pnpm-store`（由[环境脚本](#环境脚本)设置） |
| 临时文件、探针工程、调试脚本、调试日志、截图、下载的资料 | `F:\work\sokami\<任务名>\` |
| 开发时的应用数据 | `F:\work\sokami\dev\<配置名>\`（见[开发数据](#开发数据)） |

- 会变大的、可以重新生成的东西都放 F 盘，仓库目录里只有源码、文档和 `node_modules`。
- `node_modules` 占用 D 盘空间：仓库在 D 盘、store 在 F 盘，硬链接不能跨盘，pnpm 把依赖复制进 `node_modules`（探针的依赖集约 0.8 GB；原因见[已知的坑](#pnpm-的-store-跟着工程所在的盘走)）。
- 不受环境脚本控制、留在 C 盘的：pnpm 按 `packageManager` 自动切换时下载的 pnpm 本体，在 `%LOCALAPPDATA%\pnpm\` 下（本机连同其他版本约 170 MB）。
- 工具的输出路径（构建日志、链接检查的结果、截图）也指向 `F:\work\sokami\<任务名>\`，不写进仓库。
- 多行的临时脚本写成文件放在任务目录里再运行，不塞进一条命令。
- 仓库文档引用 F 盘上的材料时，结论写在文档里，路径只作出处。F 盘的东西会被清理，仓库里的文字要能独立成立。

## 需要的工具

| 工具 | 版本 | 说明 |
|---|---|---|
| Node.js | 24.23.0，以仓库根的 `.node-version` 为准 | 解压版，目录 `D:\Environments\node-v24.23.0-win-x64`。与 Electron 内嵌的 Node 是同一个版本，见下 |
| pnpm | 12.21.0，以根 `package.json` 的 `packageManager` 为准 | 本机装任意 12.x，运行时自动切换到项目指定的版本 |
| Git | 2.40 以上 | 提交用 SSH 签名，见[提交](#提交) |
| Python | 3.10 以上 | 只用于运行[链接检查](#链接检查) |

- 开发用的 Node 与 Electron 内嵌的 Node 保持同一个版本（Electron 45.6.1 内嵌的是 24.23.0）。Host 运行在内嵌的那一个上，测试和构建跑在开发的这一个上；两者不同时，测试通过不说明应用里也对。实际遇到过两处差别：自带的 SQLite 版本不同；Windows 上删除里面有文件开着的目录，一个成功一个失败（[临时目录的收尾](testing.md#临时目录的收尾)）。
- 维护者本机不依赖系统 PATH 上的 Node（那里装的版本随其他用途变化），通过[环境脚本](#环境脚本)固定选中 `.node-version` 指定的版本；外部贡献者可直接用 nvm / fnm / Volta / mise 或系统安装的 Node `24.23.0`。
- 不需要 Visual Studio 的 C++ 工具链：SQLite 用 Node 内置的 `node:sqlite`；阶段 1 引入的 `koffi`、`@silvia-odwyer/photon-node`、`@vscode/ripgrep`、`web-tree-sitter` 及后续阶段 2 的 `node-pty` 均使用自带预编译产物或 WASM，不在本机编译。
- 其余依赖（TypeScript、Electron、Vite、Biome 等）的版本以 `package.json` 和锁文件为准；选型的理由与探针结果在[工具链版本以联合探针为准](../.agents/notes/implemented/process/2026-11-16-toolchain.md)。

准备 Node：

1. 从 `https://nodejs.org/dist/v24.23.0/` 下载 `node-v24.23.0-win-x64.zip`，放到 `F:\work\sokami\downloads\`。
2. 用 `certutil -hashfile node-v24.23.0-win-x64.zip SHA256` 算出摘要，与 `https://nodejs.org/dist/v24.23.0/SHASUMS256.txt` 里这个文件名对应的值比对。
3. 解压到 `D:\Environments\`，得到 `D:\Environments\node-v24.23.0-win-x64\node.exe`。

升级 Node：它跟着 Electron 走。升级 Electron 时用 `pnpm test:electron` 的输出看新的内嵌版本，把 `.node-version` 和根 `package.json` 的 `engines` 改成同一个版本，按上面的步骤准备，重跑[检查](#检查)表里“工具链升级”一行。旧版本的目录确认不用后再删。

编辑器：仓库的 `.editorconfig` 规定 UTF-8、LF、两个空格缩进、文件末尾一个换行；`.gitattributes` 规定文本文件以 LF 入库。装 Biome 的编辑器扩展并开启保存时格式化。

## 环境脚本

维护者本机在运行命令前加载环境脚本（外部干净环境可跳过，直接确保 `node -v` 为 `24.23.0` 并在启动 `pnpm dev`/`pnpm start` 前设置 `SOKAMI_DEV_DATA_ROOT`）。两个脚本等价，分别给两种 Shell，且均支持通过 `SOKAMI_ENV_ROOT` / `SOKAMI_WORK_ROOT` / `SOKAMI_PNPM_STORE_DIR` 覆盖默认盘符路径：

| Shell | 加载方式 |
|---|---|
| PowerShell | `. .\scripts\env.ps1` |
| Git Bash | `. ./scripts/env.sh` |

脚本做三件事：

1. 读 `.node-version`，把 `D:\Environments\node-v<版本>-win-x64` 放到 PATH 最前面。目录不存在时报错、说明去哪下载，并以非零状态返回，不回退到系统的 Node。
2. 设置缓存位置：

   | 变量 | 值 | 管什么 |
   |---|---|---|
   | `PNPM_CONFIG_STORE_DIR` | `F:\work\sokami\cache\pnpm-store` | pnpm 的 store |
   | `PNPM_CONFIG_CACHE_DIR` | `F:\work\sokami\cache\pnpm` | pnpm 的包元数据缓存 |
   | `npm_config_cache` | `F:\work\sokami\cache\npm` | npm 的缓存，直接运行 `npm`、`npx` 时用到 |
   | `COREPACK_HOME` | `F:\work\sokami\cache\corepack` | Corepack 缓存 |
   | `XDG_CACHE_HOME` | `F:\work\sokami\cache\xdg` | 遵循 XDG 约定的通用构建/CLI 缓存 |
   | `electron_config_cache` | `F:\work\sokami\cache\electron` | 安装 `electron` 包时下载的 Electron 压缩包 |
   | `ELECTRON_BUILDER_CACHE` | `F:\work\sokami\cache\electron-builder` | electron-builder 下载的打包工具（NSIS、7zip） |
   | `GRADLE_USER_HOME` | `F:\work\sokami\cache\gradle` | Android/Kotlin Gradle 依赖与 Wrapper 缓存 |
   | `GRADLE_OPTS` | `-Djava.io.tmpdir=F:\work\sokami\tmp` | Gradle JVM 临时文件目录 |
   | `ANDROID_USER_HOME` | `F:\work\sokami\cache\android` | Android CLI / SDK 用户配置与缓存 |
   | `ANDROID_AVD_HOME` | `F:\work\sokami\cache\android\avd` | Android 模拟器 AVD 镜像 |
   | `SOKAMI_DEV_DATA_ROOT` | `F:\work\sokami\dev` | 开发数据的上级目录，`pnpm dev`、`pnpm start` 的包装脚本读它（[开发数据](#开发数据)） |
   | `TEMP`、`TMP`、`TMPDIR` | `F:\work\sokami\tmp` | 各工具的临时文件（下载中的压缩包、打包的中间文件、测试的临时目录）。目录不存在时脚本创建它 |

3. 清除 `ELECTRON_RUN_AS_NODE`（原因见[已知的坑](#已知的坑)）。

变量名以工具实际读取的为准，在本机逐个核对过：pnpm 的两个用 `pnpm store path`、`pnpm config get cacheDir` 看结果；`electron_config_cache` 按 `electron` 包的安装脚本取压缩包的方式运行过；`ELECTRON_BUILDER_CACHE` 看 `F:\work\sokami\cache\electron-builder` 里的内容；`TEMP`、`TMP` 用 `node -p "require('os').tmpdir()"` 看结果。`ELECTRON_CACHE` 这个名字没有工具读，不设置（[已知的坑](#electron-的下载缓存落在-c-盘)）。

用法上的规则：

- 脚本只影响加载它的那个 Shell。Agent 的每次命令调用都是新的 Shell，所以每条命令都写成 `. ./scripts/env.sh && pnpm <命令>`。
- 加载后 `node --version` 输出 `v24.23.0`。输出别的版本说明脚本没有加载成功。
- 启动 Electron 的命令（`pnpm dev`、`pnpm start`）自己再清一次 `ELECTRON_RUN_AS_NODE`，这样漏掉环境脚本时应用仍能启动。

## 命令

根 `package.json` 定义仓库命令，下表说明各自的用途。

| 命令 | 作用 |
|---|---|
| `pnpm install` | 安装依赖。依赖没变时它不修改任何文件；它改了锁文件，说明有人改了依赖却没提交锁文件 |
| `pnpm dev` | 开发模式启动应用：界面热更新；主进程、Host 入口或任何 Host 插件的代码变化后整个应用重新启动（它们同属 electron-vite 的 `main` 构建）。启动时打印实际使用的数据目录和日志目录。换一套数据用 `pnpm dev --data <配置名>`（见[开发数据](#开发数据)） |
| `pnpm typecheck` | 依次检查六份 tsconfig：Host、捆绑扩展、桌面、桌面测试、Web 远程端与 preload（[代码规范](conventions.md#typescript)）。它是 `node scripts/typecheck.ts`：一份有错时其余的照常检查，最后一行列出有错的配置，退出码非零。同一个文件属于两个程序时，它的错误报两遍。不产出文件 |
| `pnpm lint` | Biome 检查与格式检查，加上 `node scripts/check-boundaries.ts` 插件跨包导入与依赖归类门禁；`pnpm lint:fix` 自动修复格式 |
| `pnpm test` | 用 `node --test` 运行 `apps/`、`packages/`、`plugins/`、`profiles/`、`scripts/` 下的 `*.test.ts`：脚本把这五个目录各写成一个 glob（`"plugins/**/*.test.ts"`），不写 `**/*.test.ts`，所以 `.references/` 里参考项目的测试不会被跑到。单个文件用 `node --test <文件>`（见[测试](testing.md#怎么跑)） |
| `pnpm test:electron <文件或 glob…>` | 用 Electron 内嵌的 Node 运行给出的测试文件，开发的 Node 与它是同一个版本，但不是同一份构建；用在依赖构建方式的地方（`node:sqlite`）和升级 Electron 的时候。它是 `node scripts/test-electron.ts`：从 `apps/desktop` 解析出 Electron 的可执行文件，只给这个子进程设 `ELECTRON_RUN_AS_NODE=1`，以 `--test` 加上给出的参数启动它，退出码原样传回。不给参数时报错退出（[测试](testing.md#怎么跑)） |
| `pnpm build` | 构建应用产物（主进程、preload、Host、渲染进程），不打安装包 |
| `pnpm start` | 运行上一次 `pnpm build` 的产物。与 `pnpm dev` 经同一个包装脚本启动，数据目录的规则相同，同样接受 `--data <配置名>` |
| `pnpm package:win` | 构建并同时打出 Windows 安装包（NSIS）、单文件便携版（Portable）与绿色压缩包（ZIP，均为 x64），产物在 `apps/desktop/release/` |

构建与打包的配置（electron-vite 的入口、electron-builder 的选项）归 [apps/desktop](../apps/desktop/README.md)。

### 链接检查

检查全部 Markdown 的相对链接和标题锚点，不修改仓库：

```sh
python -I -X utf8 scripts/check-docs.py . "F:/work/sokami/<任务名>/check-docs.json"
```

- 在仓库根运行，Git Bash 和 PowerShell 里都能原样运行。结果文件的路径用正斜杠并加引号：Git Bash 会吃掉不带引号的反斜杠。`-X utf8` 让输出用 UTF-8；`-I` 模式忽略 `PYTHONIOENCODING`，所以不靠那个环境变量。
- 第二个参数是结果文件，放在任务目录里，目录要先存在；同样的内容也打印到标准输出。结果是一个 JSON 对象：`markdownFiles`、`localLinks`、`anchorLinks` 等是计数，`failures` 是逐条的失败，每条有 `file`（来源文件）、`target`（链接目标）、`problem`（`file missing`、`anchor missing`、`drive path missing`）。`failures` 为空数组才算通过，这时退出码是 `0`，否则是 `1`。
- 检查的范围：`[文字](目标)` 形式的链接和引用式链接；目标是相对路径、带锚点的相对路径，或盘符开头的本机路径。`http(s)` 链接只计数，不访问。
- 不扫描 `.git`、`.references`、`node_modules` 和构建输出目录（`out`、`release`、`dist`）里的文件，并忽略代码块和行内代码里的文字。从仓库文档指向 `.references/` 的链接按本地文件检查，没有检出时报 `file missing`（见[参考项目](references.md#文档里的链接)）。
- 锚点按 GitHub 的规则由标题生成：转小写，去掉标点（中文的顿号、引号、括号也去掉），空格换成 `-`。
- 脚本在仓库的 `scripts/check-docs.py`。

### 在仓库里搜索

从仓库根搜索时排除 `.references/`：里面是多个参考项目的完整源码（见[参考项目](references.md)），混进结果会把仓库自己的内容淹没。ripgrep 默认不进去，原因有两个：它被 `.gitignore` 忽略，并且是点开头的隐藏目录。两道都被关掉，或者被别的方式绕开时才会进去（下表每一行都在本机试过，ripgrep 15.1.0）：

| 搜索方式 | 进不进 `.references/` |
|---|---|
| `rg <词>`、`rg -g '*.md' <词>` | 不进 |
| `rg --no-ignore`、`rg -u`、`rg --hidden`（只关掉一道） | 不进 |
| `rg -uu`、`rg --hidden --no-ignore`（两道都关掉） | 进 |
| `rg -g '**' <词>` 这类能匹配到目录本身的白名单 glob | 进 |
| `rg <词> .references`（显式给出路径） | 进，这是有意去读参考项目时的写法 |
| GNU `grep -r`、`find`、按文件名匹配的 glob 工具 | 进，它们不读 `.gitignore`，也不跳过隐藏目录 |

拿不准时把搜索限定到 `apps/`、`packages/`、`plugins/`、`profiles/`、`docs/`、`.agents/` 这些具体目录，或显式加 `--glob '!.references/**'`。

## 开发数据

开发模式的应用数据在 `F:\work\sokami\dev\<配置名>\`，默认的配置名是 `default`。目录的结构（数据库、凭据、日志、`profile.patch.json`）见[存储](subsystems/storage.md)。

- 需要一套空数据（检查首次使用、检查迁移从零开始）时，换一个配置名启动：`pnpm dev --data <配置名>`，数据放在 `F:\work\sokami\dev\<配置名>\`。目录不存在时自动创建。
- 配置名只是开发数据目录的名字，与 `profiles/` 下的组合无关。
- 应用自己认环境变量 `SOKAMI_HOME`（绝对路径，最高优先级）。设置了就用它作应用数据根目录并忽略 `%LOCALAPPDATA%\Sokami\bootstrap.json`；未设置时按 `bootstrap.json` 或默认 `~/.sokami` 解析。`F:\work\sokami\dev\` 这个本机约定不进应用代码：根 `package.json` 的 `dev` 与 `start` 都是 `node scripts/run-app.ts <dev|start>`。这个包装脚本解析 `--data`，算出目录，设好 `SOKAMI_HOME`，从子进程的环境里去掉 `ELECTRON_RUN_AS_NODE`，打印数据目录和日志目录，Electron 的可执行文件还没有取回时先取回它（[原因](#pnpm-install-之后没有-electron-的可执行文件)），再启动 `apps/desktop` 里对应的脚本。开发数据的上级目录取自环境变量 `SOKAMI_DEV_DATA_ROOT`，由[环境脚本](#环境脚本)设成 `F:\work\sokami\dev`；调用时已经设了 `SOKAMI_HOME` 而没有给 `--data` 的，原样使用它；两者都没有时脚本报错退出，不落到 `~/.sokami`。脚本是可擦除语法的 TypeScript，由 Node 直接运行，在 PowerShell 和 Git Bash 下相同，类型检查归 `tsconfig.host.json`；`--data` 的解析和目录的计算是纯函数，有测试。不能把 `--data` 直接交给 electron-vite：它拒绝不认识的选项（实测 `CACError: Unknown option`）。主进程怎样取这个值归 [apps/desktop](../apps/desktop/README.md)。
- 首个公开版本之前，表结构变了可以直接删掉这个配置的数据库文件重来，不写兼容迁移。
- 开发数据里有真实的 API Key 密文。密文绑定当前 Windows 用户，换机器不可用；不把这个目录复制到别处，不提交。
- `pnpm start` 与 `pnpm dev` 共用开发数据。直接运行打包产物时没有包装脚本，先按[测试隔离](testing.md#由脚本经调试协议操作应用)设置 `SOKAMI_TEST_ROOT` 和隔离路径。
- 日志在数据目录的 `logs\` 下，格式见 [Host 的 logger 插件](../plugins/host/logger/README.md)。

## 一次改动

按任务边界分工。可以让本机 `agy` 独立负责一个模块的调查、设计、实现、测试和文档，也可委托技术选型、独立评审、长测或构建。主执行者直接分派和跟进，无需项目所有者在会话间转述。

交接时说明目标、基线、允许改动的文件、共享契约和验收条件。并行开发时各自负责不同文件，共享接口由一方统筹。原任务的产品决定、权限和环境要求对所有执行者生效。主执行者审阅实际差异、复核关键行为和未完成项，再按逻辑单元集成、验证和签名提交。构建记录对应提交，各自清理创建的进程和临时数据。

使用本机 `agy` 时，主执行者直接调用，显式传入 `--model gemini-4-neon-xhigh --effort xhigh`。续接时用 `--conversation <会话 ID>` 并重复传入模型参数。通过已配置的系统代理连接，回环地址直连。核对实际生效的模型，指定档位不可用时报告原因，不自动降档。将 CLI 的运行副本、用户目录、缓存、临时文件和日志放在 F 盘隔离目录，避免后台更新写回原安装位置。应用探针另按[测试隔离](testing.md#由脚本经调试协议操作应用)设置子进程路径。

1. 弄清要交付什么。读[当前状态](STATUS.md)和[版本记录](versions/README.md)里对应的工作项。说得出“用户从哪里操作、会看到什么结果”再动手；说不出就是范围没定，属于要问项目所有者的产品问题。
2. 看现状。`git status --short --branch` 和相关 diff；已有的改动不是这次要做的就不碰。读这次涉及的插件 README、[subsystems](subsystems/README.md) 页和要改的代码，完整地读，不凭搜索到的片段下结论。
3. 遇到不确定的处理方式，按 Codex → DSH → Pi → 其他项目的顺序更新并对照[相关参考项目](references.md)。沿实际调用链核对正常和失败路径、数据保存与恢复方式。结合 Sokami 的约束给出结论，只有仍需决定的产品取舍再向项目所有者提问。
4. 先改规格。接口、数据、界面有变化时，先改所属插件的 README（[文档规范](AGENTS.md#还没有代码的单元)），再写代码。
5. 沿整条路径实现。一个功能通常穿过 `protocol.ts`、Host 插件、桌面插件的客户端模型、组件和词典。一次做通，不留只有定义没有调用方的半成品；新的纯逻辑同时写测试。
6. 检查。按[检查](#检查)的表运行与这次改动对应的那几行。
7. 通读自己的 diff。看有没有漏改的调用方、多余的东西、调试残留、没更新的文档。
8. 更新文档与记录。按[什么时候更新](AGENTS.md#什么时候更新)的表改文档；项目所有者提出新的长期原则、工作流偏好或交付要求时，当轮同步落盘到根 [AGENTS.md](../AGENTS.md) 与对应流程文档；有长期价值的决策理由写 [Agent Note](../.agents/notes/README.md)；会话结束而工作没做完时更新 [STATUS.md](STATUS.md)。
9. 提交。本改动或当前独立切片通过检查后，立即自行做原子化的 SSH 签名提交并继续推进后续步骤，直到整个计划完成，见[提交](#提交)。
10. 自动打包。改动涉及应用代码（`apps/`、`packages/`、`plugins/`、`profiles/` 或根构建与依赖配置）时，在提交完成后自动运行 `pnpm package:win` 重新打出 Windows 安装包、单文件便携版与绿色压缩包（产物在 `apps/desktop/release/`），无需等待项目所有者提醒；纯文档、纯测试、Skills 或不进产物的脚本改动除外。执行多切片计划时，待本轮全部切片提交完成后统一打包一次。
11. 写交付说明。回复项目所有者：做了什么、用户能看到什么变化；实际运行了哪些命令、结果是什么（含自动打包产物的路径、大小与时间戳）；哪些检查没做、为什么；剩余事项。

小改动（文案、样式微调、单个文件的修复）不必逐条走完，但第 6、7、9、10、11 步不省。检查、读 diff、提交、打包和写交付说明的操作清单在 [sokami-checks-and-commit](../.agents/skills/sokami-checks-and-commit/SKILL.md)。

遇到报错、超时、工具失败时先自己诊断：读完整的错误输出，对照[已知的坑](#已知的坑)，换方法，查依赖的源码或文档。确认缺的是权限、凭据或项目所有者的决定，再停下来说明卡在哪、试过什么。

## 检查

按[整改追踪表](remediation.md)核对触发条件和验收结果。已有功能故障先复现、核对调用链和基线指标，重大选型再按[参考研究流程](references.md)比对实现。用现有测试覆盖业务边界，在隔离环境操作界面。对话回退、未保存文档、跨端草稿和工作树变更要检查重启后的数据。提交、CI 运行、安装包生成和实际安装分开记录。

每次改动后运行与它对应的检查，不扩大范围。一次改动命中多行时，各行的检查都做。

| 改了什么 | 运行 | 人工看什么 |
|---|---|---|
| 只改文档 | [链接检查](#链接检查) | 通读改动的文件；搜一下别处有没有写同一件事；术语、命令、路径与实际一致（[文档的检查](AGENTS.md#检查)） |
| 任何代码 | `pnpm typecheck`、`pnpm lint` | 通读 diff |
| 已有测试覆盖的逻辑 | `node --test <相关的测试文件>` | — |
| 新的纯逻辑、修缺陷 | 写测试并运行（[哪些必须有测试](testing.md#必须有测试的逻辑)） | — |
| `packages/` 下的库 | 上两行，加上直接依赖它的包的相关测试 | 用到它的一条真实路径在应用里走一遍 |
| Host 插件的行为 | 相关测试 | 启动应用，从界面触发这项行为；看 Host 日志里没有新的 `error`、`warn` |
| 桌面插件的界面 | — | 启动应用实际操作；按[界面的人工检查](testing.md#界面的人工检查)看各状态、明暗主题、键盘、窄窗 |
| RPC 方法、通知（协议） | 参数校验与错误码的测试 | 从界面实际触发一次：成功、一种失败、对应的通知到达后界面更新；定义、Host 处理、调用方、文案、README 五处一起改了（[变更规则](subsystems/protocol.md#变更规则)） |
| 表、迁移、会话事件格式 | 迁移与折叠的测试 | 用一套空的[开发数据](#开发数据)启动；写入、退出、重新启动后读回 |
| 模型适配 | 流事件转换、错误分类、`replay` 的测试 | 用受影响协议的真实连接发一次请求：流式输出、中途停止、一种失败（错误的 Key） |
| 组合、插件的装配与生命周期 | — | 启动应用，日志里每个插件都就绪；涉及停用的，在 `profile.patch.json` 里停用再启用各启动一次 |
| 主进程、preload、Host 入口 | — | `pnpm dev` 启动、正常退出、再启动；Host 进程随应用退出而结束，没有残留进程 |
| 构建配置、依赖 | `pnpm install`（确认锁文件不再变化）、`pnpm build`、`pnpm start` | 产物能启动并发出一条消息 |
| 打包配置 | `pnpm package:win` | 把 `apps/desktop/release/win-unpacked` 复制到 F 盘的独立目录，用独立的数据目录运行并发出一条消息 |
| 工具链升级（Node、pnpm、TypeScript、Electron、Vite、electron-builder） | `pnpm typecheck`、`pnpm lint`、`pnpm test`、`pnpm build`、`pnpm package:win`；升级 Electron 或 Node 时加 `pnpm test:electron` 带全部测试的 glob | 启动应用发一条消息；运行打包产物 |

规则：

- 没运行的检查不说运行了。交付说明里写实际执行的命令和看到的结果。
- 编译通过不等于功能可用。界面和行为的改动必须实际操作过。
- 检查通过后不重复检查；只有新的改动、失败或具体的疑点才再查。
- 不主动跑全量测试，除非改动范围很广（工具链、`@sokami/contracts`、根配置）或项目所有者要求。
- 缺少条件无法检查时（没有某个模型服务的 Key、需要真实安装），明确说哪一项没检查、为什么。
- 本地没有 Git hooks，提交前检查由做改动的人自行运行（[理由](../.agents/notes/implemented/testing/2026-11-16-targeted-tests.md)）；远端推送与 PR 验证见 [`.github/workflows/ci.yml`](../.github/workflows/ci.yml)。

## 提交

本地原子化提交在验证通过后由维护 Agent 自行完成，无需逐次请示；推送、改写历史、丢弃工作区内容仍须项目所有者明确同意（见[不做的操作](#不做的操作)）。

- **边做边提交**：执行一个计划或多切片任务时，每完成一个独立切片或逻辑单元并通过对应检查，立即做一次原子化的 SSH 签名提交，然后继续推进下一个切片直到整个计划结束，不在最后把大批改动混在一起事后拆分。
- **未验完与将被替换的内容不提交**：确定要被整体替换或重写的内容、未通过检查或处于半成品状态的改动不提交（历史教训见[2026-11-15 复盘](postmortem/2026-11-15-premature-baseline-commits.md)）。

### 分支

直接向 `main` 推进原子提交，不建额外功能分支或手动 worktree；向公开仓库远端（`origin`，`https://github.com/Mashiro0619/Sokami`）推送、打标发版均须经项目所有者确认。

### 提交信息

```text
<type>[(<scope>)][!]: <中文描述>
```

| `type` | 用于 |
|---|---|
| `feat` | 用户或模型能感知的新能力 |
| `fix` | 修正缺陷 |
| `docs` | 只改文档、Agent Notes、Skills |
| `refactor` | 不改变行为的代码调整 |
| `perf` | 只为性能的改动 |
| `test` | 只增改测试 |
| `build` | 构建配置、依赖、打包、工具链 |
| `chore` | 以上都不是的杂项，包括纯格式化 |

| `scope` 的来源 | 取值 | 例 |
|---|---|---|
| 插件 | 插件的目录名；Host 插件与同名的桌面插件共用一个 scope | `sessions`、`model-pi-ai`、`composer` |
| 库 | 目录名 | `contracts`、`rpc`、`store`、`ui-desktop` |
| 应用 | `app-` 加目录名 | `app-desktop`、`app-host` |
| 组合 | `profile-` 加目录名 | `profile-desktop` |
| 文档 | 所在的层；单个文件的层用文件名 | `architecture`、`subsystems`、`design`、`product`、`cookbook`、`versions`、`postmortem`、`development`、`conventions`、`testing`、`references`、`glossary`、`notes`、`skills`、`agents` |

- `scope` 可省略：改动跨多个单元且没有一个主体时不写。
- `!` 表示破坏性变化：协议、表结构、会话事件格式、配置字段的不兼容改动。
- 描述用中文，一句话说明做了什么，不加句号，不写“更新”“修改”这类看不出内容的词。
- 需要更多说明时空一行写正文（中文）：为什么这样改、有什么影响、新增的运行时依赖及其理由。正文不罗列改了哪些文件。

```text
feat(sessions): 支持重试失败的轮次
fix(model-pi-ai): 修正 Anthropic 接口地址多出的版本段
docs(subsystems): 补充会话事件的不变量
build: 升级 Electron 到 45.3.3
refactor(storage)!: 迁移文件改为按插件存放
```

### 原子提交

- 一次提交只做一件事，提交后仓库处于可用状态：类型检查通过，应用能启动。
- 一个功能连同它的两端（Host 插件、桌面插件）、文档、测试在同一次提交里。
- 重构与行为变化分开提交；格式化与实质修改分开提交；依赖升级单独提交。

### 操作

1. `git status --short --branch`，确认工作区里哪些是这次要提交的。
2. 用明确的路径暂存：`git add <路径>...`。不用 `git add -A`、`git add .`、`git commit -a`。
3. `git diff --cached --stat` 确认暂存的只有这次的内容，`git diff --cached` 通读一遍。
4. `git commit`。签名沿用本机的 Git 配置（`gpg.format=ssh`、`commit.gpgsign=true`），命令里不加任何与签名有关的参数。
5. 提交后核对：`git show --stat HEAD` 看内容与信息，`git verify-commit HEAD` 确认签名有效（输出 `Good "git" signature`），`git status --short` 确认没有漏下或多带的文件。

签名失败时查明原因（密钥文件、`ssh-agent`、`allowed_signers`），不改成不签名的提交。

### 不做的操作

没有项目所有者的明确同意，不执行：

- `git push`（任何形式），以及配置远端。
- 改写已有提交：`git commit --amend`、`git rebase`、`git reset` 到更早的提交、`git update-ref`、`git filter-branch`。
- 强制推送：`--force`、`--force-with-lease`。
- 丢弃工作区内容：`git reset --hard`、`git checkout -- <路径>`、`git restore`、`git clean`、`git stash`。
- 删除分支或标签。

任何时候都不做：

- 跳过签名（`--no-gpg-sign`、`-c commit.gpgsign=false`）。
- 跳过钩子与校验（`--no-verify`）。
- 修改 Git 的全局或系统配置。

## 已知的坑

环境与工具链上已经遇到过的问题，每条写现象、原因、处理。它们出自实际运行：工具链探针（工程 `F:\work\sokami\probe-toolchain-2026-11-16`，结果 `F:\work\sokami\rebaseline-2026-11-16\probe-results.md`），以及 2026-11-17 在同一个工程上的复查。只读过源码或更新日志、没有实际出现过的单独注明。新遇到的环境问题加在这里，不写进版本记录。

### Electron 启动时报 `electron` 模块没有某个导出

- 现象：`pnpm dev` 或 `pnpm start` 报 `SyntaxError: The requested module 'electron' does not provide an export named 'BrowserWindow'`，没有窗口出现。
- 原因：VS Code 的集成终端，以及从 VS Code 里启动的 Agent 会话，环境里带着 `ELECTRON_RUN_AS_NODE=1`。带着它启动，Electron 把自己当作普通的 Node 运行，`electron` 模块里没有应用 API。
- 处理：加载[环境脚本](#环境脚本)（它清掉这个变量），或手动 `unset ELECTRON_RUN_AS_NODE`（PowerShell：`Remove-Item Env:ELECTRON_RUN_AS_NODE`）。启动 Electron 的脚本自己也清一次。

### pnpm 的 store 跟着工程所在的盘走

加载脚本后用 `pnpm store path` 核对实际目录。默认值随 `SOKAMI_WORK_ROOT` 进入 `cache\pnpm-store`，可通过 `SOKAMI_PNPM_STORE_DIR` 指定其他受控位置。已有依赖树可能记录旧位置，切换后由 pnpm 按锁文件重新安装依赖。避免手工删除共享 store。跨盘安装时 pnpm 会复制文件。

### Electron 的下载缓存落在 C 盘

- 现象：`F:\work\sokami\cache\electron` 一直是空的，Electron 的压缩包（45.3.2 是 158 MB）出现在 `%LOCALAPPDATA%\electron\Cache`。
- 原因：没有工具读 `ELECTRON_CACHE` 这个变量。安装 `electron` 包时，它的 `install.js` 读的是 `electron_config_cache`。electron-builder 打包时另取一次 Electron 的压缩包，位置是 `@electron/get` 的默认缓存目录，`ELECTRON_BUILDER_CACHE` 和 `electron_config_cache` 都管不到它。
- 处理：环境脚本设 `electron_config_cache`。electron-builder 一侧见下一条。

### `pnpm install` 之后没有 Electron 的可执行文件

- 现象：`pnpm install` 成功，`node_modules/electron/dist` 不存在；第一次 `pnpm dev`、`pnpm start` 或 `pnpm test:electron` 时才开始下载 158 MB 的压缩包，网络慢时像是卡住（实测直连约 30 KB/s，一小时后断开）。`pnpm package:win` 不下载：可执行文件不在时它在打包一步失败，报 `The specified electronDist does not exist`。
- 原因：`electron` 45.3.2 的包没有安装脚本，可执行文件在第一次被 `require` 时由 `node_modules/electron/install.js` 下载，缓存目录取 `electron_config_cache`。`electron .` 和 `scripts/test-electron.ts` 都会 `require` 它；electron-vite 6.0.0 不会，它自己读 `node_modules/electron/path.txt`，文件不在就以 `Error: Electron uninstall` 结束。所以 `scripts/run-app.ts` 在启动之前先 `require` 一次。在一份刚装完依赖的克隆上实测（2026-11-24）：没有这一步时 `pnpm dev` 构建完主进程就失败；有这一步时从缓存取回可执行文件用了约 5 秒，随后正常启动。
- 处理：装完依赖后在仓库根运行一次 `node node_modules/electron/install.js`，或者直接运行 `pnpm dev`。本机别处已经有同一版本的压缩包时（例如 `%LOCALAPPDATA%\electron\Cache\<哈希>\electron-v45.3.2-win32-x64.zip`），把那个 `<哈希>` 目录整个复制到 `F:\work\sokami\cache\electron\` 下再运行，几秒钟就完成，不联网。

### `pnpm install` 连不上注册表

- 现象：`pnpm install` 或 `pnpm add` 报连接被拒绝，地址是 `127.0.0.1` 上的一个端口。
- 原因：用户级的 `.npmrc` 里配了本机代理，而代理程序没有运行。
- 处理：启动代理；或者只在这一条命令里绕过它：`NO_PROXY=registry.npmjs.org pnpm install`（PowerShell 里先设 `$env:NO_PROXY`）。不改 `.npmrc`，它里面有登录令牌，也不要把它的内容打印出来。

### 打包时卡在校验 Electron 的压缩包

- 现象：`pnpm package:win` 在 `packaging` 一步之后长时间没有输出。带 `DEBUG=@electron/get*` 运行能看到：缓存命中之后去下载 `SHASUMS256.txt`，连接被重置（`ECONNRESET`），报 `Artifact in cache didn't match checksums`，然后重试。
- 原因：electron-builder 26.18.0 每次打包都经 `@electron/get` 取 Electron 的压缩包，即使缓存里已经有，也要联网取校验文件来核对。本机直连 GitHub 不稳定。
- 处理：electron-builder 配置 `electronDist` 指向已经装好的 Electron（`node_modules/electron/dist`）。这样打包直接复制这份 Electron，不下载、不联网。探针上实测：23 秒打出 NSIS 安装包；用同样的配置打出的 `win-unpacked` 实际运行过，结果与原来一致。这种用法下 electron-builder 不做它下载 Electron 时的清理，`resources\` 下会留着 Electron 自带的默认应用 `default_app.asar`（约 110 KB）；由 `afterExtract` 钩子删掉。配置归 [apps/desktop](../apps/desktop/README.md#构建与打包)。

### 打包时 node-pty 的原生重建失败

桌面终端依赖 `node-pty` 的原生预编译文件。打包前核对目标平台和架构对应的预编译目录。

- 现象：`pnpm package:win` 在 electron-builder 的依赖重建阶段失败，错误出在 node-pty 的 `winpty.gyp` 调用 `GetCommitHash.bat`。
- 原因：electron-builder 默认按 Electron 的版本重新编译原生依赖。node-pty 1.1.0 自带 N-API 预编译产物，开发态和打包态都能直接加载，不需要重建；重建反而要求本机有完整的 C++ 工具链并触发它的构建脚本。
- 处理：electron-builder 配置 `npmRebuild: false`，并把整个 node-pty 放进 `asarUnpack`（`node_modules/node-pty/**`），因为它要从磁盘加载原生模块和可执行文件。不运行 `electron-builder install-app-deps`。

### `pnpm install` 报 `ERR_PNPM_IGNORED_BUILDS`

- 现象：新增或升级依赖后 `pnpm install` 以 `ERR_PNPM_IGNORED_BUILDS` 失败，列出若干带构建脚本的包。
- 原因：pnpm 12 要求每个带安装脚本的依赖都明确表态，没表态就报错，不再静默跳过。
- 处理：看清是哪个包、它的脚本做什么，然后在 `pnpm-workspace.yaml` 的 `allowBuilds` 里写 `true` 或 `false`。现在的表态：

  | 包 | 表态 | 原因 |
  |---|---|---|
  | `@google/genai`、`protobufjs` | `false` | `pi-ai` 带入；`@google/genai` 用于 Google Gemini 原生协议，两者运行时均不需要执行安装脚本 |
  | `electron-winstaller` | `false` | electron-builder 带入，不使用这个打包目标 |
  | `koffi` | `false` | 自带 Windows x64 预编译 N-API 产物，不需运行本机编译脚本 |
  | `tree-sitter-bash`、`tree-sitter-powershell` | `false` | 仅加载自带 `.wasm` 语法文件，不需构建原生绑定 |
  | `node-pty`（阶段 2 引入时） | `true` | 检查并放置预编译产物；探针里的表态 |

- 表里只列带安装脚本的包。`electron` 45.3.2 没有安装脚本（[见上](#pnpm-install-之后没有-electron-的可执行文件)），`esbuild` 只是 Vite 8 的可选对等依赖，没有被装进来。

### `pnpm-workspace.yaml` 里多出 `minimumReleaseAgeExclude`

- 现象：安装依赖之后，`pnpm-workspace.yaml` 里多出一段 `minimumReleaseAgeExclude`，列着带版本号的包名。探针里是 `@biomejs/biome@2.6.8` 和它的各平台包，共 11 条。
- 原因：pnpm 12 内置 1440 分钟（一天）的最小发布时间。安装发布不满一天的版本时，默认不拦截，而是把这个版本记进 `minimumReleaseAgeExclude`。这是读 pnpm 12.21.0 自带的更新日志得到的，没有专门复现。
- 处理：这一段表示“这些版本发布不满一天就被装进来了”。读 diff 时确认每一条都是有意安装的版本；换成别的版本之后删掉旧条目。不手动往里加东西。

### 导入 CSS 文件时报 `TS2882`

- 现象：`pnpm typecheck` 在 `import "./style.css"` 这样的行上报 `error TS2882: Cannot find module or type declarations for side-effect import of './style.css'`。
- 原因：TypeScript 检查只有副作用的导入，而 `.css` 没有类型声明。
- 处理：在桌面程序的 `tsconfig.desktop.json` 的 `types` 里加 `vite/client`，它声明了 CSS 和静态资源模块。Host 程序不加，Host 不导入样式。

### Biome 解析 Tailwind 的 CSS 时报错

- 现象：`pnpm lint` 在含 `@theme` 等 Tailwind 4 指令的 CSS 文件上报 `Tailwind-specific syntax is disabled`，并因解析失败中止这个文件的格式化。
- 原因：Biome 的 CSS 解析器默认不认 Tailwind 的指令。
- 处理：`biome.json` 里设 `css.parser.tailwindDirectives: true`。

### Tailwind 的 `@source` 写成目录通配时什么也扫不到

- 现象：`@source "../../plugins/desktop/*/src"` 不报错、不警告，插件里的类一个也不生成。
- 原因：Tailwind 4.3.5 的扫描器对以目录结尾的通配返回 0 个文件。
- 处理：写普通目录（`plugins/desktop`），或把通配一直写到文件（`*/src/**/*`）。不要用 `@import "tailwindcss" source("<仓库根>")`：它会把 `docs/`、`.agents/` 里的词也当作类名。

### 开发服务器里删掉的类还留在 CSS 里

- 现象：`pnpm dev` 期间从组件里删掉一个工具类，页面的 CSS 里仍然有它。
- 原因：Tailwind 的 Vite 插件在开发态只增不减。
- 处理：不用处理。生产构建每次从头扫描；判断“某个类有没有生成”以 `pnpm build` 的产物为准。

### `exports` 用数组回退时类型检查通过而构建失败

- 现象：`"./lib/*": ["./src/lib/*.ts", "./src/lib/*.tsx"]` 下 `pnpm typecheck` 通过，`pnpm build` 报 `Rolldown failed to resolve import`。
- 原因：TypeScript 逐个尝试数组元素，打包器按 Node 的语义只取第一个。
- 处理：通配只写一种扩展名，扩展名不同的文件各加一条精确条目。`exports` 写得对不对以构建为准。

### `shadcn add` 在非交互环境里静默失败

- 现象：`pnpm exec shadcn add tabs sheet -y` 退出码是 0，只生成了一部分文件，没有报错。
- 原因：它停在“是否覆盖已有文件”的提问上，`-y` 不回答这个提问；没有终端输入时后面的文件不生成。
- 处理：给每个提问喂一个 `n`（`printf 'n
' | pnpm exec shadcn add sheet -y`），一次加一个组件，跑完核对文件。完整步骤见[新增或更新组件](../packages/ui-desktop/README.md#新增或更新组件)。

### `@streamdown/code` 的插件类型在严格模式下不兼容

- 现象：把 `@streamdown/code` 的插件传给 `streamdown` 时类型检查报错。
- 原因：`exactOptionalPropertyTypes` 下两个包对同一个插件类型的声明不一致。
- 处理：在传入的那一处写类型断言，并注明原因；升级这两个包后先去掉断言试一次。

### Biome 的其他配置要点

- 规则集写 `"preset": "recommended"`。旧写法 `"recommended": true` 在 Biome 2.6.8 里报弃用提示，`biome migrate --write` 能自动改。
- 检查的范围写在 `files.includes` 里：`"**"` 加上一组排除项，`"!.references"`、`"!**/*.md"`、`"!**/out"`、`"!**/release"`、`"!**/node_modules"`、`"!pnpm-lock.yaml"`、`"!pnpm-workspace.yaml"`。`.references/` 必须排除：里面是参考项目的完整源码（见[参考项目](references.md)）。Markdown 必须排除：Biome 2.6.8 会格式化 `.md`，把文档里的表格全部按列对齐重排（W01 实测，不排除时 100 多个文档文件报格式错误）；文档的写法由[文档规范](AGENTS.md)管，不由 Biome 管。这种“全部加排除”的写法在工具链探针里用过；`vcs` 保持关闭，不依赖 `.gitignore`。
- 六份 tsconfig 的 `include` 写的是具体目录（[代码规范](conventions.md#typescript)的表），不写 `**`，所以同样到不了 `.references/`。
- 把 `pnpm-workspace.yaml` 排除在检查之外：Biome 会按自己的引号风格改写它。`pnpm-lock.yaml` 默认就被 Biome 跳过，一并写进排除清单只是为了写明意图。
- 开启 `correctness/noUndeclaredDependencies`，选项 `devDependencies` 设为 `["**/*.test.ts", "**/apps/**"]`。它检查“包只能导入自己 `package.json` 里声明的依赖”，`import type` 也算；插件和库里对 `devDependencies` 的值导入只允许出现在测试文件里，类型导入不受限。Host 插件导入 `electron`、桌面插件值导入 Host 插件的包，都会在这里报错。`apps/` 下放开，是因为应用把打进产物的依赖都声明在 `devDependencies` 里。

### pnpm 的固定设置

- `pnpm-workspace.yaml` 里设 `nodeLinker: hoisted`：electron-builder 按扁平的 `node_modules` 收集运行时依赖。探针只在这个设置下安装、构建、打包过，默认的符号链接布局没有试过，不改回去。
- `saveExact: true`：新增的依赖写入精确版本。
- 传给脚本的参数直接跟在脚本名后面（`pnpm dev --data scratch`），pnpm 把它们原样接在脚本的命令之后。

### 打包产物的图标、签名与体积

- 没有应用图标资源时 electron-builder 使用 Electron 的默认图标，不报错。
- 没有配置代码签名证书时跳过签名，产物在本机能运行。未签名的安装包在别的机器上会触发 SmartScreen 警告；这一条探针没有试过，是 Windows 对未签名程序的通常行为。
- 探针的 `win-unpacked` 是 368 MB，安装包 124.5 MB，几乎全是 Electron 本身：主程序 238 MB，`locales\` 49 MB。应用自己的 `resources\` 只有 10 MB。
- node-pty（v0.3）装在 `node_modules` 里约 60 MB，带 10 个 `.pdb`；进到产物里的只有约 8.5 MB，探针的产物里一个 `.pdb` 也没有。这 8.5 MB 里其他平台与架构的预编译产物约 2.7 MB，可以用 electron-builder 的 `files` 规则剔除。
- 打包产物在 `apps/desktop/release/`（被 `.gitignore` 排除）。检查时复制到 F 盘的独立目录再运行，不在仓库里运行。
- 核对目标平台的包体、原生组件和安装清单。当前本地构建见[验收记录](remediation-validation.md#当前可供复查的本地构建)。
