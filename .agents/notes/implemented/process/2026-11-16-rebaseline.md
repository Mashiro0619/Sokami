# Agent Note: 接手重评：以旧稿为输入重建全部文档

Status: implemented

## 问题

2026-11-15 项目移交给新的维护 Agent。当时仓库里没有代码，只有前任 Agent 写的文档：一份 988 行的“最终研究文档”、流程规则、开发指南、v0.1.0 版本记录，以及 24 张 AI 生成的界面概念图和 5 张别家产品的截图。

项目所有者的判断是：这些材料不足以开工，很多东西没有规范；研究结论不是定论，底层结论也要重新评估；全部文档重写。

通读后确认的问题有六个：

- 结论多、验证少。标为“定案”的工程决定里，实际运行过的只有一个 SQLite 与凭据的探针。工具链版本取自 registry 的最新版，没有装在一起跑过。
- 原则多、可执行的定义少。大量“由所属服务落实”，没有协议方法表、错误码、日志格式、命名规则、数据表、页面规格。
- 决定不带对比。只有结论，没有比较过的方案和放弃的理由；前任的决定笔记就是研究正文的原稿。
- 一份文档身兼数职。产品定义、架构、界面规格、路线图混在一起，验证过的、没验证的、远期设想用同一种语气。
- 没有设计规范。`docs/design/` 里只有概念图和截图。
- 路线图的第一个版本不能对话：它是带编辑器和终端的工作台，Agent 排在下一阶段。

## 决策

旧稿是输入，不是规范。仓库里的现行文档全部按逐项重评后的结论重写，旧稿中的“定案”“通过”等表述不具效力。

- 每条底层结论归入保留、修改或推翻，推翻和修改的各有一篇 Agent Note 记录对比与理由，见[重评结果](#重评结果)。
- 没有运行过的工程结论先用探针变成事实，再写进文档。工具链、数据库的放置方式、内部包的消费方式、node-pty 的加载方式都由联合探针给出，结果在 `F:\work\sokami\rebaseline-2026-11-16\probe-results.md`。
- 旧研究文档不留在仓库。完整副本在 `F:\work\sokami\rebaseline-2026-11-16\old-draft`；重评后仍成立的内容在现行文档里，远期能力各自成为 `proposed/feature/` 下的一篇提案。
- 概念图和别家产品的截图移出仓库（`F:\work\sokami\removed-design-images-2026-11-16`），不作设计依据。界面规格以文字写在各 GUI 插件的 README 里。
- 涉及某个机制时，先读参考项目的真实实现再下判断。这条写进了根 [AGENTS.md](../../../../AGENTS.md) 的“判断与请示”，读法在[参考项目](../../../../docs/references.md)。

## 重评结果

| 旧稿的结论 | 处理 | 记录 |
|---|---|---|
| 产品定位；Electron + React + TypeScript；Host 独立进程加 JSON-RPC；单个 SQLite 库；`safeStorage` 保护凭据 | 保留 | [架构地图](../../../../docs/architecture.md) |
| 自有的轻量插件 Host（`sokami.plugin.json` 清单、带版本的契约 ID、`services.provide/resolve`） | 改用 Cordis | [插件底座采用 Cordis](../../proposed/architecture/2026-11-16-cordis-plugin-base.md) |
| 一个插件一个目录（`plugins/<plugin-id>`），业务、平台与 GUI 的实现都在里面 | 重评的第一版沿用为“一个插件，两个面”，写规格时改为 Host 插件与 GUI 插件各自成包 | [Host 插件与 GUI 插件分包](../../proposed/architecture/2026-11-16-host-and-gui-plugins.md) |
| 模型层用 AI SDK 的 Provider 包 | 改用 pi-ai | [模型层采用 pi-ai](../../proposed/architecture/2026-11-16-pi-ai-model-layer.md) |
| 会话事件存 SQLite | 保留，补上与 JSONL 方案的对比 | [会话事件存 SQLite](../../proposed/architecture/2026-11-16-session-events-in-sqlite.md) |
| 数据库放在 Worker 里 | 取消 Worker | [SQLite 在 Host 进程内同步调用](../../proposed/architecture/2026-11-16-sqlite-in-host-process.md) |
| 共享包先构建产物再消费 | 直接用源码 | [内部包直接使用源码](../../proposed/process/2026-11-16-source-first-packages.md) |
| 工具链版本表（没有运行过） | 以联合探针的结果为准；开发 Node 改为 26 | [工具链版本](../../proposed/process/2026-11-16-toolchain.md) |
| 不建立自动化测试 | 对纯逻辑写针对性测试 | [对纯逻辑写针对性测试](../../implemented/testing/2026-11-16-targeted-tests.md) |
| 一次锁定二十多个界面库 | 只确定承重部分 | [桌面界面技术栈](../../proposed/architecture/2026-11-16-desktop-ui-stack.md) |
| 路线图：先做不能对话的工作台 | 先做对话闭环 | [第一个版本先做对话闭环](../../implemented/product/2026-11-16-conversation-first-roadmap.md) |
| v0.1 就做插件版本目录、import map、自定义协议加载界面插件 | 推迟到支持外部插件的版本 | [分发与外部插件](../../proposed/feature/2026-11-16-distribution-and-external-plugins.md) |
| 工具、权限、上下文压缩、改动审查、MCP、Skills、子 Agent、记忆、Android 的细节设计 | 各自重评为一篇提案，到对应版本按当时的事实再核对 | `proposed/feature/` 下各篇；[Android](../../proposed/architecture/2026-11-16-android.md) |
| 一版一份记录，T／D／P／A 四种编号；文档集中在 `docs/` | 决策写 Agent Note；版本记录只留目标、工作项、验收；规格跟着插件走 | [文档结构](2026-11-16-documentation-structure.md) |
| 研究文档的 HTML 阅读版与生成脚本 | 删除。Markdown 可直接阅读，生成物只增加维护负担 | — |

## 撤回的主张

重评初期，维护 Agent 主张把“内置模块”和“第三方扩展”做成两种机制：第三方扩展必须跑在隔离进程里并有权限系统，依据是旧稿没有任何信任设计，以及 PI-Desktop 的插件隔离做法。

项目所有者指出：万物皆插件来自 DSH，插件方面先看 DSH 怎么做。读完 DSH 的实现后撤回了这个主张：DSH 里一切都是同一种 Cordis 插件；安装进来的第三方插件在宿主进程内运行、不受沙箱限制，信任在安装环节由用户给出。Sokami 采用同一模型，对比写在[插件底座采用 Cordis](../../proposed/architecture/2026-11-16-cordis-plugin-base.md) 的替代方案里。

这次纠正是“先读参考项目的真实实现”这条规则的来源。

## 曾考虑的替代方案

**在旧稿上逐处修补。** 保留旧稿的结构，只改有问题的段落。落选原因：问题是结构性的。一份文档同时承担产品、架构、界面、路线图四种职责，验证过和没验证过的结论用同一种语气，修补后读者仍然分不清哪句话可以当作依据；项目所有者也明确要求全部重写。

**把旧研究文档归档在仓库里并标明“非规范”。** 重评初期这样做过（`docs/research/`）。落选原因：归档文件仍然会被检索命中并被当作依据；其中成立的内容已经写进现行文档和提案，留在仓库里就是同一条事实的第二个归属。需要追溯时看 F 盘的副本。

## 后果

- 每个推翻或修改的结论都有一篇带对比的记录，以后有人重提旧方案时有据可查。
- 工具链、数据库放置、内部包消费方式这些结论有实测数据，不再是引用 registry 的声明。
- 代价：一整轮工作全部用在文档上，没有应用代码产出。
- 代价：旧稿里没有被迁移的细节不在仓库里，只能去 F 盘的副本找；副本不在版本控制中，换机器后需要另行保存。
- 重评的工作笔记、参考项目阅读笔记、探针结果都在 `F:\work\sokami\rebaseline-2026-11-16`，探针工程在 `F:\work\sokami\probe-toolchain-2026-11-16`，同样不进仓库。
