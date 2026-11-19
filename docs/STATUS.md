# 当前状态

更新：2026-11-19

## 阶段

开工前的准备已经做完。维护 Agent 的判断：可以开始 [v0.1.0](versions/v0.1.0.md) 的 W01。应用代码尚未建立。

v0.1 的规格已经写全：每个单元（10 个 Host 插件、14 个桌面插件、4 个库、3 个应用入口、组合）各有 README，跨单元的模型在 [subsystems](subsystems/README.md)，选型与理由在 [Agent Notes](../.agents/notes/README.md)。十份研究提案都已写完：[工具与 Agent 循环](../.agents/notes/proposed/feature/2026-11-16-tools-and-agent-loop.md)、[上下文与压缩](../.agents/notes/proposed/feature/2026-11-16-context-and-compaction.md)、[工作台与改动审查](../.agents/notes/proposed/feature/2026-11-16-workbench-and-change-review.md)、[MCP](../.agents/notes/proposed/feature/2026-11-16-mcp.md)、[Skills](../.agents/notes/proposed/feature/2026-11-16-skills.md)、[子 Agent](../.agents/notes/proposed/feature/2026-11-16-subagents.md)、[记忆与搜索](../.agents/notes/proposed/feature/2026-11-16-memory-and-search.md)、[分发与外部插件](../.agents/notes/proposed/feature/2026-11-16-distribution-and-external-plugins.md)、[Android](../.agents/notes/proposed/architecture/2026-11-16-android.md) 和[确认与权限](../.agents/notes/proposed/feature/2026-11-16-approvals-and-permissions.md)。确认与权限留下的六个产品问题，项目所有者在 2026-11-19 都按提案定了（[提案](../.agents/notes/proposed/feature/2026-11-16-approvals-and-permissions.md#提案)）。链接检查的失败为 0。

判断的依据：

- v0.1.0 的 W01–W08 各由一个不带上下文的读者只凭文档通读过，问的是“拿着 README 能不能直接实现，不需要再问”。四份报告共 130 条发现（44、34、30、22），每一条都对照原文核实后改了文档。报告在 `F:\work\sokami\takeover-2026-11-17\audit\` 的 `readthrough-*.md`。W09 是收尾与验收，没有自己的规格。
- 通读之前做过全仓的一致性核对：各插件“提供”“依赖的服务”与两张清单、分层图；设置键；安全、存储与 `credentials`、`logger`、`apps/desktop` 的说法；八个有界面的桌面插件按[流程](design/interaction.md#流程)的七项是否写全。
- 工具链、界面栈、Cordis、pi-ai 的模型目录与 faux 入口各有本地探针（见“材料位置”）。

判断的保留：

- 每个工作项只通读了一轮。按发现改过的文本没有再请人整体重读；改动每次都过了链接检查，并在同一次改动里对齐了引用它的页。
- 规格没有被代码检验过。要运行才知道的事实列在“没有实际运行过的”，各自在对应的工作项里确认；实现时发现规格不对，在同一次改动里改 README。
- 没有一条等项目所有者回答的问题挡住 W01。最早到期的是项目地址与 `appId` 的确认（第 1、2 条），在 W09 打包之前。

## 未完成

1. 提交都在本地的 `main` 上。仓库还没有配置远端，放到哪里随第 1 条的项目地址一起定。
2. [确认与权限](../.agents/notes/proposed/feature/2026-11-16-approvals-and-permissions.md)是最后写的一份提案，只经过维护 Agent 自己的写与核对，没有请不带上下文的读者通读。它属于 v0.2，不挡 v0.1。它的参考实现一节写明了哪些没有读到：DSH 读的是子系统文档，不是源码；Codex 提议的命令前缀由谁给出、工程信任是否影响 `AGENTS.md` 的读取没有追到；OpenCode 的命令解析器没有读。

## 没有实际运行过的

规格里写成“实现时确认”的事实，在对应的工作项里确认，不成立时改文档：

- 页面从 `sokami://app/` 加载、完整的内容安全策略、权限处理函数、开发模式的热更新（W01，[安全](subsystems/security.md#哪些实际运行过)）。
- `titleBarOverlay` 下 `env(titlebar-area-*)` 的数值、窗口顶边能否调整大小、全部颜色令牌的观感（W04）。
- 三种模型协议对真实服务的行为：没有发过任何真实的模型请求，`model-pi-ai` 的事实来自读 pi-ai 1.5.2 的源码和对它的模型目录、faux 入口的本地探针。检查连接与模型列表够得着的部分在 W06 确认；对话、停止与断网在 W07，只走默认模型的那一种协议；另外两种协议的对话、思考内容与签名的带回、换模型后继续对话在 W08。
- Host 不带 DOM 类型的第二个 TypeScript 程序（W01）。
- 正常关窗时 `pagehide` 里发出的草稿保存能不能赶在 Host 开始退出之前被处理（W07，[草稿](../plugins/desktop/composer/README.md#草稿)）。
- 对话滚动容器在探针实测的四件事之外的行为：切回会话时恢复滚动位置、展开或折叠时被点的行不动、滚动区域高度变化时贴底、到底部的阈值、即时定位（W07，[滚动与跟随](../plugins/desktop/conversation/README.md#滚动与跟随)）。
- v0.2 的确认与权限没有任何一部分运行过。实现时要逐个定下并写进测试的：真实路径的比较在目录联接、备用数据流、保留设备名、`\\?\` 前缀上的行为；`shell` 启动时加载不加载用户的 PowerShell 配置文件（它决定同一行命令实际运行什么）；任务栏按钮的闪烁（[风险](../.agents/notes/proposed/feature/2026-11-16-approvals-and-permissions.md#风险)）。
- Android 的整个运行方式：Node 在 PRoot 的 Linux 环境里运行 Host、SQLite 在那里的行为与性能、子进程被系统清理的实际情况。没有在任何设备上运行过，Android 运行链阶段的第一步是探针（[Android 提案](../.agents/notes/proposed/architecture/2026-11-16-android.md#进程与运行环境)）。

## 等项目所有者回答

都不挡 W01。第 1、2 条在 W09 打包之前要有答案，其余在各自写明的版本或工作项之前。

1. 项目地址与公开时间、要不要 `SECURITY.md`。许可证已定为 MIT（根目录的 [LICENSE](../LICENSE)，版权人写的是 Git 用户名 Mashiro）。
2. Windows 的 `appId`：规格里写的是 `com.mashiro.sokami`，与 Android 的包名相同，是维护 Agent 的建议，等确认。首次分发后不能改（[构建与打包](../apps/desktop/README.md#构建与打包)）。
3. 系统提示词要不要带工程的本机绝对路径（现在带名称与路径；建议 v0.1 只带名称）。系统提示词与标题提示词第 1 版的措辞（英文）见 [Host `sessions`](../plugins/host/sessions/README.md#模型可见内容)。
4. 自动标题要不要界面开关（现在没有，只有插件配置）。
5. 侧栏“有新回复”的圆点是否保留。
6. 关于页的“数据文件夹”打开 `data` 子目录还是数据根目录（现在是前者）。
7. 是否支持 Claude 订阅的 OAuth 令牌作为 API Key（现在拒绝：pi-ai 会往系统提示词里插入一段不在会话事件里的文本）。
8. 思考强度“关闭”的含义：现在是不带思考参数，OpenAI 的推理模型仍按默认强度思考；改成明确关闭会让不接受 `none` 的模型报错。
9. 模型输出里指向本地文件的链接显示成什么（现在显示成普通文字）。
10. v0.2 的[工具与 Agent 循环](../.agents/notes/proposed/feature/2026-11-16-tools-and-agent-loop.md)留下五个产品问题，v0.2 开工前回答：含工具调用的轮次失败后不能“重试”，要不要一个“继续”按钮；不属于工程的会话没有工具，是否接受；不设步骤数上限，要不要默认上限或费用提醒；不做持久 shell、后台进程和开发服务器，是否接受；`write` 覆盖用户刚改过的文件时只显示差异、不拦截，是否接受。
11. v0.2 的[上下文与压缩](../.agents/notes/proposed/feature/2026-11-16-context-and-compaction.md)留下四个产品问题，v0.2 开工前回答：要不要全局的“用户规则”（设置页里的一个文本框，对所有会话生效；提案里有）；目录里没有 `AGENTS.md` 时要不要读 `CLAUDE.md`（提案里读）；输入区要不要显示上下文的容量指示（提案里显示）；要不要手动的“压缩上下文”命令（提案里有）。
12. [工作台与改动审查](../.agents/notes/proposed/feature/2026-11-16-workbench-and-change-review.md)留下的产品问题，v0.2 开工前回答前三个，其余在 v0.3 之前：一轮的改动只记录文件工具的写入、不包括命令造成的修改，能否接受（补上它要依赖 Git 快照）；撤销冲突时不提供“仍然撤销”；有了撤销之后，含工具调用的轮次要不要“撤销改动并重试”；关窗时有运行中的任务要不要先确认（v0.1 是直接退出）；内容区的标签页按工程分组；v0.3 仍然做内置终端（PI-Desktop 移除了它）；Git 只做到按文件暂存与提交，不做推送和拉取；v0.4 关窗的默认行为是退出而不是留在托盘。
13. [MCP](../.agents/notes/proposed/feature/2026-11-16-mcp.md)留下的产品问题，v0.5 之前回答：范围只有工具、资源、服务说明和登录，不做提示词模板、服务向用户要输入、长任务；不属于工程的会话可以用全局 MCP 服务的工具；工程里的 `.mcp.json` 要用户逐个启用才生效。
14. [Skills](../.agents/notes/proposed/feature/2026-11-16-skills.md)留下的产品问题，v0.5 之前回答：几个来源有同名的 Skill 时按“工程、用户、插件、应用自带”的优先级只留一个（旧稿是分别保留、按身份调用）；用户显式调用是在输入区选一个标签，不解析文字里的 `/名字`；不提供应用内编辑；不读 `.claude/skills` 这类别的工具的目录。
15. [子 Agent](../.agents/notes/proposed/feature/2026-11-16-subagents.md)留下的产品问题，v0.6 之前回答：委派是阻塞的（子 Agent 运行期间父 Agent 不回应用户，用户的消息排队），不做“后台子 Agent 加完成后唤醒”；没有“暂停任务树”，停止根轮次即全部停止，继续靠新消息；用户不能直接向子会话发消息；侧栏不列子会话；默认只允许一层委派、每个父会话同时 4 个；轮次结束且窗口不在前台时发系统通知。
16. [记忆与搜索](../.agents/notes/proposed/feature/2026-11-16-memory-and-search.md)留下的产品问题，v0.6 之前回答：记忆是数据库里的短条目，不是 Markdown 文件；没有后台自动整理，只有用户在设置页写、模型在对话里用工具写（写入在卡片上可见、可撤销）；范围内启用的记忆全部进入上下文，不按相关度挑选；删除一条记忆不会把它从已有会话的历史里拿掉；会话搜索只覆盖用户消息、助手正文和标题，不含工具输出；模型不能搜索以前的会话。接受“没有后台自动整理”的话，[路线图](product/roadmap.md#版本顺序) v0.6 完成标准里的“删除后不被自动重新生成”随之去掉。
17. [分发与外部插件](../.agents/notes/proposed/feature/2026-11-16-distribution-and-external-plugins.md)留下的问题。v0.4 之前回答：安装包是否签名、用哪种证书、由谁持有（不签名时 Windows 会拦一次）；更新源放在哪（GitHub Releases 或自己的站点）；更新只自动检查，下载、安装都等用户点，退出时不顺带安装；卸载保留用户数据，要不要在卸载器里加“同时删除我的数据”；数据升级失败时只给备份和手动恢复的步骤，不做一键恢复。v0.5 之前回答：外部插件必须预先打包、不支持带普通依赖或原生模块的包；插件的一切改动都在重启后生效；不做权限声明和沙箱，只在安装时说明“权限与应用相同”；来源只有 npm 和本地文件，不支持 Git 地址，不做目录；插件不自动更新。路线图 v0.4 写的是“自动更新”“关窗后留在托盘”，提案里是自动检查加手动安装、关窗默认退出（第 12 条）；按回答改路线图的措辞。
18. [Android](../.agents/notes/proposed/architecture/2026-11-16-android.md)留下的产品问题，Android 阶段之前回答：组件只做 Material 3 一套，不做 COUI（旧稿是两套可切换）；手机上的工程都在应用自己的工作区里（新建、克隆、导入时复制），不能直接打开手机上已有的文件夹；第一版 Android 只做“交办、执行、审查”，不含文件编辑器、内置终端、网页预览和外部插件；只支持 arm64、不需要 Root；没有运行中的任务时 Host 在空闲几分钟后退出，不常驻；运行环境随 APK 分发（包更大），不在首次启动时下载；随 APK 分发的 PRoot 是 GPL-2.0，项目自己是 MIT，独立分发它要满足的条件在 Android 阶段开始时确认。
19. 收起过侧栏或改过侧栏宽度的用户，每次启动会看到侧栏先按默认值出现、随即换成保存的样子（一次读设置的往返）。现在的规格接受这一点（[`shell` 的状态](../plugins/desktop/shell/README.md#状态)）；要消除它，得像主题那样在主进程里给侧栏状态加一份启动时的缓存。是否要做。

## 材料位置

仓库外的工作材料在 F 盘，会被清理；结论都已写进仓库里的文档。

- 接手后的裁定（D1–D34）、各批的交回、待办：`F:\work\sokami\takeover-2026-11-17\`（`decisions.md`、`audit\`、`integration-todo.md`）。
- 探针：`F:\work\sokami\rebaseline-2026-11-16\probe-results.md`（工具链）、`F:\work\sokami\probe-ui-2026-11-16\results.md`（界面栈）、`F:\work\sokami\takeover-2026-11-17\probe-cordis\results.md`（Cordis）、`F:\work\sokami\probe-fts-2026-11-18\`（FTS5 与中文检索）。
- 旧结构快照：`F:\work\sokami\restructure-2026-11-16\old\`。
- 参考项目：仓库内 `.references/`（被 Git 忽略）。
