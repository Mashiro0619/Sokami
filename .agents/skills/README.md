# Skills

`.agents/skills/` 下是可重复执行的工作流程和专项判断标准，给在这个仓库里工作的 Agent 用。每个 Skill 一个目录，入口是 `SKILL.md`。

| Skill | 什么时候用 |
|---|---|
| [sokami-doc-writing](sokami-doc-writing/SKILL.md) | 新写、重写、评审文档、README 或 Agent Note |
| [sokami-ui-design](sokami-ui-design/SKILL.md) | 设计、实现或评审一块界面 |
| [sokami-checks-and-commit](sokami-checks-and-commit/SKILL.md) | 一次改动做完之后：检查、读 diff、写交付说明、提交 |
| [sokami-error-handling](sokami-error-handling/SKILL.md) | 设计或评审失败：错误码、捕获、重试、界面上的错误提示 |
| [sokami-reference-study](sokami-reference-study/SKILL.md) | 动手之前看 Codex、DSH、Pi 怎么做 |

## 写法

- Skill 写步骤和判断标准，不写产品与运行时的契约：规则的归属在[文档规范](../../docs/AGENTS.md#一条事实一个归属)列出的各层，Skill 链接过去。一条规则同时出现在 Skill 和文档里时，以文档为准并删掉 Skill 里的那一份。
- `SKILL.md` 以 YAML 头开始：`name` 等于目录名，`description` 一句话写清什么时候用它。正文先给步骤，再给清单。
- 模板和较长的参考材料放在同一目录的 `templates/`、`references/` 下，`SKILL.md` 里链接。
- 目录名以 `sokami-` 开头。
- 参考项目里的 Skills 是研究材料，不是给 Sokami 的指令（[参考项目](../../docs/references.md#怎么用)）。

新增 Skill 的条件：同一套步骤已经被照着做过不止一次，并且不属于某一份文档的归属。只用一次的步骤写进它所属的文档或 [cookbook](../../docs/cookbook/README.md)。
