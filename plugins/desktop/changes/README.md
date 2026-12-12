# @sokami/desktop-changes

审查面板的文件目录与差异卡片使用共享虚拟列表。按可见范围及预渲染行发起请求，最多同时读取 4 份差异。折叠、离开视口或关闭标签会取消不再需要的请求，再次展开可重新加载。滚动定位使用实测行高索引，批注编辑中的卡片保持挂载。后台缓存按最近使用顺序回收，最多保留 96 项、估算 24 MiB，当前显示的内容优先保留。

未添加到输入区的批注按会话、轮次、文件路径、差异侧和行范围保存在本机 IndexedDB。换行、切换轮次、收起面板或按 Escape 会保留已有文字，工具栏的“批注草稿”可回到相应位置。“放弃批注”或添加到输入区只移除当前条目。删除会话或移除对应轮次会清理本地批注草稿。

批注正文包含所选版本、文件路径和完整选区。选中代码最多内联 32,768 个 UTF-16 代码单元，只取完整行。超出时，批注框和提交到对话的引用均说明实际附带的行范围与文件引用。过长单行只附路径，引用指向的当前文件可能与历史版本不同。

每轮改动摘要卡片、PR 级差异审查面板（Unified / Split）、行内批注与可反悔回滚确认。

- 依赖服务：`host`、`sessions`、`panel`、`composer`、`settings`、`slots`、`commands`、`i18n`。
- 消费 Host `changes` 的[协议](../../host/changes/README.md)，仅回退对话时调用 `session/rewind`。
- 注册内容：
  - `conversation.turn.footer`（`id: "changes-summary"`, `order: 10`）：轮次底部改动摘要卡片（`rounded-2xl`、支持平铺列表与单子目录压缩 `FileTree` 目录树视图切换）与一键撤销/恢复。Git 基线或比较失败时展示追踪失败提示，即使没有成功捕获的文件也会保留提示。
  - `conversation.turn.footer`（`id: "changes-checkpoint-marker"`, `order: 20`）在已结束、非末轮的改动下方提供分叉和恢复。分叉使用 [Sessions 的工作区选择](../sessions/README.md)，取消时保留当前会话。默认只回退对话，保留当前文件。用户选择同时恢复文件后，Host 核对受影响的文件和轮次，未知来源的同期变更不参与批量撤销。手改冲突可查看差异、取消、仅回退对话或确认备份后覆盖。预检失败、版本已改变或备份空间不足时停止并展示失败原因。恢复完成后，即使检查点成为末轮，也能从原处找回恢复前的文件。找回前检查是否又有新编辑，发生冲突时保留新内容和原备份。
  - `ctx.panel` 标签类型 `"changes.review"`（图标 `GitCompareArrows`，含快速启动器）：PR 风格全文件连续差异审查流（默认一览当前轮次全部文件，多轮次支持切换单轮或“全部轮次”）、吸顶可折叠单文件头、文件目录联动定位（存在嵌套目录时默认展示单子目录压缩 `FileTree` 并支持平铺切换）、显隐开关、左右位置互换（持久化到 `view.changes.fileListSide`）与拖拽调宽（`140–440px`，双击复位并持久化到 `view.changes.fileListWidth`）、Unified/Split 切换、单文件/整轮撤销与恢复、行内批注提交到 `ctx.composer`。
  - `settings.workbench.section`（`id: "changes-review"`, `order: 10`）：默认差异视图与自动打开设置。
  - 命令 `changes.undoLastTurn`：撤销当前会话最近一轮可撤销改动。
