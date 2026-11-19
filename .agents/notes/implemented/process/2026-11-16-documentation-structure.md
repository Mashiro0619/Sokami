# Agent Note: 文档结构：分层、规格先行的 README、设计文档三层

Status: implemented

## 问题

接手重评后的第一版文档按“文档集中在 `docs/`、只考虑 Windows”来组织：`docs/architecture/`（八页）、`docs/decisions/`（编号的决策记录 0001–0010 加索引）、`docs/design/`（视觉基础、组件、布局、交互、按版本汇总的页面规格）、`docs/development/`、`docs/product/`、`docs/versions/`。内容大多成立，结构有五个问题：

- 一个单元的契约散在几处。一个插件的 RPC 方法在协议页的总表里，它的表在存储页里，它的界面在 `docs/design/screens/v0.1.md` 里，它自己没有文档。代码落地后，没有哪一份文档可以与这个单元的代码逐项对照。
- 设计文档默认只有桌面。跨平台都成立的原则、桌面的令牌取值、单个界面的规格混在同一组文件里，Android 没有位置。
- 同一条事实有多个归属。插槽表同时在页面规格和插件体系页里；流程规则同时在根 `AGENTS.md` 和开发流程文档里。
- 正文里有“已验证／已定／方向”这样的成熟度标注，写下之后就开始过时。
- 决策记录靠编号互相引用，另有一份集中索引。编号由索引统一分配，记录的状态（提案、已生效、已否决）不体现在路径上。

项目的插件模型取自 DSH，项目所有者要求文档也按 DSH 的规范重排。

## 决策

文档按 DSH 的[文档标准](../../../../.references/dsh/docs/AGENTS.md)分层，规则在 [docs/AGENTS.md](../../../../docs/AGENTS.md)。

- **一条事实一个归属。** 每一层有自己的职责和“不写什么”：根 `AGENTS.md` 只放每次会话都要遵守的规则；`docs/architecture.md` 是一张地图；`docs/subsystems/` 每个子系统一页，写跨插件的模型与语义；单元的契约在它自己的 README；理由在 Agent Notes；步骤在 cookbook；事故在 postmortem；当前进度只在 `docs/STATUS.md`。别处要提到同一件事时链接过去。
- **规格先行的 README。** 每个应用、库、插件有一份 README，是这个单元的契约。只有 `README.md`、没有 `package.json` 的目录是尚未实现的规格，用现在时写它做成后的样子；有了 `package.json` 就是已存在的代码，README 必须与代码一致。状态由目录内容表达，正文不写进度标注。Host 插件与 GUI 插件的 README 各有固定的章节顺序。
- **设计文档三层。** 各平台一致的原则、交互、文案在 `docs/design/`；一个平台的视觉系统在该平台的 UI 包的 README（桌面是 `packages/ui-desktop/README.md`）；一个界面的规格在所属 GUI 插件的 README。
- **Agent Notes 取代编号的决策记录。** 路径是 `{生命周期}/{类别}/yyyy-mm-dd-topic.md`，状态变了就移动文件；格式固定，“曾考虑的替代方案”必写；记录之间用相对链接，不用编号，不建集中索引。规则在 [.agents/notes/README.md](../../README.md)。
- **Skills 放 `.agents/skills/`。** 可重复执行的流程和专项判断标准写成 Skill，由根 `AGENTS.md` 和各文档按需链接；产品与运行时的契约不放进 Skill。
- **子树规则。** `docs/`、`plugins/`、`plugins/desktop/` 各有一份 `AGENTS.md`，只写对这棵子树成立的规则。
- **版本记录只留目标、工作项、验收、结转。** 设计内容、环境问题的解法、决策各回各的归属。

旧结构的去向：

| 旧 | 新 |
|---|---|
| `docs/architecture/overview.md` | `docs/architecture.md` |
| `docs/architecture/` 其余各页 | `docs/subsystems/` 同名页；单个插件的方法表、数据表移到插件 README |
| `docs/architecture/directions.md` | 取消，内容进 `.agents/notes/proposed/` 下各提案 |
| `docs/decisions/` | `.agents/notes/` |
| `docs/design/foundations.md`、`components.md` | `packages/ui-desktop/README.md` |
| `docs/design/layout.md`、`screens/v0.1.md` | 各桌面 GUI 插件的 README |
| `docs/design/interaction.md` | `docs/design/interaction.md` 与 `docs/design/copy.md`，只留各平台一致的部分 |
| `docs/product/glossary.md` | `docs/glossary.md` |
| `docs/development/` | `docs/development.md`、`conventions.md`、`testing.md`、`references.md`、`cookbook/`；文档规范成为 `docs/AGENTS.md` |
| `docs/research/` | 删除，重评后的内容在提案里 |

## 没有采用的 DSH 做法

每项一条，都是读过 DSH 的规则后决定不取的。

- 中英双语配对（每份文档的 `.zh.md` 对侧文件、`.i18n.yaml` 伴随记录和配对检查）。Sokami 的文档只有中文，维护者只有一个。
- 字数预算（`verify-doc-budgets` 给常驻文档设上限）。它靠脚本门禁执行，Sokami 没有 CI 门禁。保留它的意图：根 `AGENTS.md` 每条规则一到三行，细则放到归属处。
- 生成的参考页（Cordis API、工具目录、配置目录、持久化目录、模块依赖图、CLI 帮助）。它们由源码生成，Sokami 还没有源码。
- 归档制度（`archived/` 下冻结的记录）。现在没有哪篇已生效的记录旧到需要归档；被完全取代的记录并入新记录后删除。
- 格式与链接的机械门禁（`verify-agent-note-format`、`doc-typecheck`、`verify-md-wrap`）。Sokami 只有一个链接检查脚本，其余靠 [sokami-doc-writing](../../../skills/sokami-doc-writing/SKILL.md) 的自查清单。Agent Note 的前三行保持英文，是为以后能机械检查留的。
- 目前没有内容的层：评审规则（`defensive-patterns/`）、持久化格式的变更历史、面向用户的手册、升级指南。出现对应内容时再加层，并更新 `docs/AGENTS.md` 的分层表。

## 曾考虑的替代方案

**保留集中在 `docs/` 的结构，只补一份文档规范。** 落选原因：问题不在缺规范，在归属。单元的契约仍然分散在按主题组织的页面里，“README 与代码一致”这条规则没有可以逐个单元检查的对象；Android 的设计规范和界面规格仍然没有位置。

**界面规格继续按版本集中写（`docs/design/screens/<版本>.md`）。** 落选原因：它按版本而不是按所有者组织。到 v0.2，同一块界面会在两个版本的文件里各有一段，哪段是现状要靠读者自己拼。改界面的人改的是某个 GUI 插件的代码，规格放在那个插件的 README 里才会在同一次改动里被更新。

**保留编号的决策记录。** 落选原因：编号要集中分配，并会漏进所有引用它的链接；提案与已生效的决定混在同一个目录里，状态只能靠正文里的一行字。DSH 的格式另外带来两条约束：替代方案必写，提案必须写可观察的验收标准。

**连同双语与门禁，照搬 DSH 的全部文档机制。** 落选原因见上一节：这些机制或者依赖脚本门禁，或者服务于现在还没有的需要。

## 后果

- 每个单元有一份可以与代码逐项对照的规格；实现时发现规格不对，在同一次改动里改 README。
- Android 有了位置：跨平台的设计在 `docs/design/`，它的界面在 `plugins/android/`，它的应用在 `apps/android/`。
- 文件变多。了解一项能力要沿着地图、子系统页、插件 README 读三层；入口是 [架构地图](../../../../docs/architecture.md)和根 [README](../../../../README.md) 的“从哪读起”。
- 没有机械门禁，分层靠维护者遵守。重复的事实、过时的规格只能在通读和链接检查时发现。
- 还没有代码的单元，README 是未经实现检验的规格。v0.1.0 的最后一个工作项逐个单元核对 README 与代码。
