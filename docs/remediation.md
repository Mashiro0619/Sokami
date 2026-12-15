# 全仓整改追踪表

基线 `2f1bc79`。按[整改设计](../.agents/notes/proposed/architecture/2026-12-12-sokami-reliability.md)的工作包实施。原编号固定，每项只有一个牵头工作包。表内“实测”指基线体检，Windows 解包版和 Web 产物构建于 12 月 10 日，Host 来自基线源码，模拟模型走真实工具链。其他发现按源码、风险或设计标明。

问题列记录触发情形及整改方向，复核说明优先于原判断。修复后在最后一列填入提交、验收场景和结果。缺少实际验证的项目保持开放。性能与跨端证据见[验收记录](remediation-validation.md)，其余未验范围见[当前状态](STATUS.md)。

本表按编号统计。已修复并验证 239 项，按产品决定调整 6 项，原结论撤回 1 项，开放 49 项。验证范围限于对应行。补测数据来源与取舍见[第七轮整改复核](remediation-validation.md#第七轮整改复核)。

## 明细

| 编号 | 归属 | 等级 | 依据 | 问题与整改方向 | 基线位置 | 状态 | 处置与验证 |
|---|---|---|---|---|---|---|---|
| 1 | W08 | P1 | 实测 | 文件树先处理全部文件，最后才截断 | `plugins/host/workspace/src/service.ts:278` | 已修复并验证 | 8ee32aa 已验证，12,000 文件首屏 200 项，不逐文件 stat。Host 30 次中位 18.6 ms，P95 36.9 ms |
| 2 | W08 | P1 | 实测 | 超过 2,000 项后，文件在树中无声消失 | `plugins/desktop/files/src/components/file-tree-tab.tsx:253` | 已修复并验证 | 8ee32aa 已验证，60 页 12,000 个不同文件，Electron 滚动可到 module-11998.ts |
| 3 | W08 | P1 | 实测 | 文件树让工作台产生半秒级冻结 | `plugins/desktop/files/src/components/file-tree-tab.tsx:398` | 已修复并验证 | 8ee32aa 2,400 项目录，100%、150%、175% 缩放各开合 30 次，帧间隔 P95 16.7、8.4、8.4 ms，最长 33.3 ms。并发资源预算见 #284 |
| 4 | W05 | P1 | 实测 | 增量订阅实际上仍然完整读取历史 | `plugins/host/sessions/src/service.ts:1192` | 已修复并验证 | f18807f 已验证，4,300 轮无新增 P95 304.10→0.26 ms，10,000 轮 824.10→0.36 ms，强制重建另计 |
| 5 | W05 | P1 | 实测 | 远程会话超过一定体积后直接打不开 | `packages/rpc/src/node.ts:63` | 开放 | f18807f、a41378af 4,300 轮 144 页无重漏。fd084296 回环 Web 30 对冷暖导航，冷首行 P95 240.66 ms。第七轮 150 ms WAN 代理 4,300 轮冷订阅 215 ms、翻页 158 ms。物理跨机待验 |
| 6 | W05 | P1 | 时序或资源风险 | Web 重连可能反复撞上同一条超大会话 | `apps/web/src/rpc-client.ts:423`、`apps/web/src/app.tsx:515` | 开放 | 2c97a549、24e7005f、810ca396 万轮 90,005 事件，断连重订阅 624 字节。第七轮 150 ms WAN 代理强制 TCP RST 后增量重订阅 154 ms / 470 字节。物理跨机待验 |
| 7 | W01 | P0 | 实测 | 强制恢复承诺保留的手改版本被立即删除 | `plugins/desktop/changes/src/locales/zh-CN.ts:79` | 已修复并验证 | 7acec0e、e88667ef 已验证。联合恢复、强撤与重做后回退、GC、重启，均能从原检查点找回 CRLF 手改。替换后强退也能找回 |
| 8 | W01 | P0 | 源码 | 部分文件恢复失败，仍会剪掉对话历史 | `plugins/desktop/changes/src/index.ts:441`、`plugins/host/changes/src/service.ts:1046` | 开放 | e88667ef、fdbfd7ef、2c601f72 第二份备份失败保留手改和两轮历史。fd084296 完整 Host 在 30 个文件中写完首个后强退，重开保留两轮，恢复一项后两端手改完好。30536af3 覆盖恢复日志写满与提交前写满。完整 Host 实测 48 份手改补偿及重启恢复成功，受限卷真实满盘待验 |
| 9 | W01 | P0 | 源码 | 恢复期间其他窗口保存的文件可能被覆盖 | `plugins/host/changes/src/service.ts:983`、`plugins/host/changes/src/service.ts:1120` | 已修复并验证 | 0f1c18ac、2c601f72 定点外部保存与同名抢建保留手改。fd084296 完整 Host 并发改名和原地保存各 10 次均拒绝恢复且保留外改标记和历史。持有写句柄时补偿首项，释放后成功恢复三项，打包版核对 koffi |
| 10 | W01 | P0 | 源码 | Agent 执行期间产生的人工修改会混入本轮改动 | `plugins/host/changes/src/service.ts:365`、`plugins/host/changes/src/service.ts:500` | 已修复并验证 | f83f8907 已验证，同轮写入中插入手改后再次写入，来源 unknown，批量撤销数 0。并发 Shell 和文件工具分别撤销 0 和 1，保留未知来源文件 |
| 11 | W08 | P1 | 实测 | Ctrl+P 快速改词后回车会打开错误文件 | `plugins/desktop/files/src/components/file-tree-tab.tsx:370`、`plugins/desktop/files/src/components/file-tree-tab.tsx:435` | 已修复并验证 | 176b8769 已验证，双窗实际 Ctrl+P 在 bad.ts、ok.ts 间快速改词立即回车 30 次，没有打开旧候选。结果就绪后回车打开目标正文 |
| 12 | W02 | P1 | 实测 | 文件被外部删除后，按提示重新加载会让编辑器无法继续保存 | `plugins/host/workspace/src/service.ts:414` | 已修复并验证 | f9d3bd5、bd8210d 已验证，外删后可明确重建，磁盘内容为原缓冲 external-v2 |
| 13 | W02 | P0 | 实测 | 关闭第二个窗口会丢失未保存代码 | `apps/desktop/src/main/index.ts:1176` | 已修复并验证 | 346990a、3a98e0f、2e1f1b8 已验证，第二窗口可取消关闭，渲染进程崩溃重载后恢复修改且首窗不受影响 |
| 14 | W09 | P1 | 实测 | `/settings` 可以让整个应用变成黑屏 | `plugins/desktop/composer/src/index.ts:223` | 已修复并验证 | 50604c1 已验证，Electron 输入 /settings 后焦点在弹窗，Esc 回输入框 |
| 15 | W09 | P1 | 实测 | 最小窗口打开终端直接盖住输入框 | `plugins/desktop/shell/src/components/workbench.tsx:41`、`plugins/desktop/shell/src/components/workbench.tsx:406` | 开放 | f08cc53a、366c5cbf 新包 720×480 下真实终端保留 Esc，默认、改绑 F9 及解绑均生效。按可见返回按钮坐标点击后收起并回焦输入框。物理键盘与输入法待验 |
| 16 | W09 | P1 | 实测 | 960×600 三栏的最小尺寸过小，已有剩余宽度判断还需考虑内容和高度。 | `plugins/desktop/shell/src/components/workbench.tsx:94`、`plugins/desktop/panel/src/components/panel-shell.tsx:102` | 已修复并验证 | a561f49 已验证，双窗四档强制缩放、六种内容尺寸共 24 组。960×600 正文至少 120 px，1280×720 双栏各 509 px。物理 DPI 另验 |
| 17 | W09 | P1 | 源码 | 窄屏上下分屏与底部终端存在硬尺寸冲突 | `plugins/desktop/conversation/src/components/main-area.tsx:399` | 已修复并验证 | a561f49 已验证，125% 双窗输入从 1 行增至 16 行时收起底部终端，清空后恢复原有 185 px，焦点不丢 |
| 18 | W09 | P2 | 设计 | 首屏过度偏向通用聊天助手 | 见工作包 | 已修复并验证 | b063237 已核对中英首屏的添加模型、继续与审查入口，补测覆盖中暗、英浅的实际高危审批 |
| 19 | W09 | P2 | 设计 | 右侧工作台空状态缺少直接行动 | `plugins/desktop/panel/src/components/panel-shell.tsx` | 已修复并验证 | 98f4049 已验证，空面板可直接选择项目 |
| 20 | W09 | P2 | 设计 | 默认深色界面的层次和信息密度失衡 | 见工作包 | 已修复并验证 | b063237、f08cc53a、bdb12efd 已验证。构建版覆盖深浅×中英×720×480/960×600/1280×720（12 组）含失败错误卡片与全 17 个设置页，零横向溢出、零无标签按钮，截图核对层次清晰 |
| 21 | W04 | P2 | 实测 | 关闭终端后，终端标签重新出现并报错 | `plugins/desktop/terminal/src/index.ts:311` | 已修复并验证 | 8b5d798、6d7e7728 已验证。双窗关闭同一 ConPTY 后均显示停止中，3.23 秒确认移除，无重新附着错误 |
| 22 | W10 | P1 | 实测 | 模型服务保存失败却删除了原凭据 | `plugins/host/models/src/store.ts:637`、`plugins/host/models/src/store.ts:449` | 已修复并验证 | e478bc4 已验证，隔离 Host 无效地址未损坏旧密钥，数据库回滚及清理重试通过 |
| 23 | W02 | P0 | 源码 | 保存期间继续输入，然后切项目卸载编辑器。保存回包找不到 `viewRef` 时使用旧提交文本，可能清掉新草稿。以文档修订号判断已保存范围。 | `plugins/desktop/files/src/components/code-editor-tab.tsx:412` | 已修复并验证 | f9d3bd5 已验证，保存中继续输入、卸载和撤销到旧基线均保留正确修订 |
| 24 | W02 | P0 | 源码 | 重挂草稿时读取磁盘失败可能丢失原始哈希，下一次保存不再检查冲突。保留原哈希，无法验证时进入恢复流程。 | `plugins/desktop/files/src/components/code-editor-tab.tsx:306` | 已修复并验证 | f9d3bd5 已验证，移走文件重挂再写入其他内容，保存仍显示原始基线和冲突 |
| 25 | W02 | P1 | 源码 | 冲突弹窗只给放弃和强制覆盖，没有展示实际差异。弹窗打开期间第三次修改仍可能被覆盖。增加三方对比并核对此次展示的版本。 | `plugins/desktop/files/src/components/code-editor-tab.tsx:769` | 已修复并验证 | f9d3bd5、095c409 已验证，三方对比、二次外改拒写，合并文本可恢复和另存，原盘未变 |
| 26 | W02 | P1 | 源码 | 文件外删、转成二进制、变得过大后，纯净编辑器可能继续展示旧内容。必须显式标记磁盘状态与旧版本时间。 | `plugins/desktop/files/src/components/code-editor-tab.tsx:353` | 已修复并验证 | bd8210d 已验证，二进制、2,250,000 字节超限与删除各自标明状态和原始时间 |
| 27 | W02 | P1 | 源码 | 移除项目或独立会话时直接清理编辑器状态与待确认项。应先收集未保存文档，提供保留、导出、放弃。 | `plugins/desktop/files/src/index.ts:250` | 已修复并验证 | 346990a、4a660daf、ac565a72、973ff1ae 双窗默认保存并保留，导出后删除前复核整树和占用。隐藏文件、空目录、联接、硬链接、导出后手改已测。Web 和 Android 远程只删空会话 |
| 28 | W02 | P1 | 源码 | POSIX 临时文件替换不会自动继承原文件权限，保存可执行脚本后可能丢掉执行位。替换前保留适用的文件属性。 | `packages/text-io/src/index.ts:63` | 开放 | de0b2e0 已保留 mode，待 POSIX 实机 |
| 29 | W02 | P0 | 源码 | Windows 占用回退路径先截断原文件再写入，写入中断或磁盘不足时会留下空文件或半份文件。应保留可恢复副本，替换失败时让用户决定。 | `packages/text-io/src/index.ts:106` | 已修复并验证 | de0b2e0 已验证，Windows 占用拒绝替换且原文保持 |
| 30 | W02 | P1 | 源码 | 每次输入都调用 `doc.toString()` 物化整份文本，再比较、复制到共享状态。大文件持续输入会造成重复分配和 GC。保留 CodeMirror 的 `Text` 与版本快照。 | `plugins/desktop/files/src/components/code-editor-tab.tsx:479` | 已修复并验证 | f9d3bd5 已验证，1,975,000 字节 CRLF 文件 30 次模拟输入 DOM 变更 P95 1.5 ms，下一帧 P95 4.4 ms |
| 31 | W02 | P2 | 源码 | 大量标签保持挂载，隐藏的编辑器仍可能订阅状态。为非活动文档保留 EditorState，限制活跃 EditorView 数量。 | `plugins/desktop/panel/src/components/panel-shell.tsx:372` | 已修复并验证 | 05355f8、2e1f1b8、2daa682b 已验证。静态 CM6 扩展提升、语言同步缓存、隐藏标签 host memo 与 100 ms IndexedDB 合并写盘后，构建版 104→136 标签保持 1 个活跃编辑器，30 次新开 P50 22.4 ms / P95 26.5 ms（两帧稳定 P95 33.7 ms，较 222.5 ms 降约 8 倍） |
| 32 | W08 | P2 | 源码 | 诊断匹配使用路径后缀时，同名 `index.ts` 可能互串。应按工作区身份和完整规范相对路径匹配。 | `plugins/desktop/files/src/components/code-editor-tab.tsx:545` | 已修复并验证 | f9d3bd5、d6a00842 已验证，文件树和编辑器按完整路径匹配，跨工作树与同名路径冲突测试通过 |
| 33 | W08 | P1 | 源码 | 文件名搜索达到 8 MiB 输出或 10 秒超时后停止，仍把已收集结果当正常结果。返回部分结果标志、退出原因及可继续检索入口。 | `plugins/host/workspace/src/find-files.ts:22` | 已修复并验证 | 176b8769 已验证，1 ms 超时注入返回 partial:timeout，索引阶段与结果完整性分别展示 |
| 34 | W08 | P2 | 源码 | 按换行分割并直接 `trim()` 路径，特殊文件名可能被修改，截断边界还可能形成半条路径。采用 NUL 分隔并丢弃不完整记录。 | `plugins/host/workspace/src/find-files.ts:73` | 已修复并验证 | 176b8769 已验证，按 NUL 分隔路径并保留空白和跨块字符，拒绝不完整尾项 |
| 35 | W08 | P1 | 源码 | 每次输入重新启动 ripgrep，完整收集、打分和排序。建立工作区文件索引，使用增量更新和前 K 项选择。 | `plugins/host/workspace/src/find-files.ts:152` | 已修复并验证 | 176b8769、815ccc94 10 万文件热查 Host P95 23.4 ms，桌面 65.4 ms。50 万文件六类查询各 30 次，Host P95 最高 48.3 ms |
| 36 | W08 | P1 | 源码 | 新查询仅丢弃旧回包，没有终止旧检索。快速输入、大仓变化会积累无用工作。打通取消信号。 | `plugins/desktop/files/src/components/file-tree-tab.tsx:370` | 已修复并验证 | 176b8769 已验证，旧查询传递取消至工作线程，输入后立即提交未选中旧行 |
| 37 | W08 | P1 | 源码 | 全文搜索同样存在旧结果可以在新查询期间被选中的问题。检索结果必须携带查询版本。 | `plugins/desktop/search/src/components/search-dialog.tsx:272` | 已修复并验证 | 176b8769 已验证，Ctrl+Shift+F 切换中英文查询后立即 Enter 不跳转，完成后定位正确会话 |
| 38 | W08 | P1 | 源码 | 文件监听按项目共享，没有充分区分连接的订阅所有权。一个窗口取消监听可能影响另一个窗口。使用连接级租约和引用计数。 | `plugins/host/workspace/src/watcher.ts:106` | 已修复并验证 | 95440e6 已验证，两个真实 RPC 连接分别订阅和取消，断开时只释放所属租约 |
| 39 | W08 | P1 | 源码 | 超过 64 个监听目录后按先入先出淘汰，可能淘汰根目录或当前编辑文件所在目录。优先保留活跃文件和可见目录。 | `plugins/host/workspace/src/watcher.ts:142` | 已修复并验证 | 1f8c4a4b、92713d05 双窗申请 52 与 51 个目录，去重 91。计入关闭中的 Chokidar 实例，峰值 78→64。保留根和两个编辑目录，分别提示 14、13 项漏监，释放后重新申请成功 |
| 40 | W08 | P1 | 源码 | 客户端在 Host 确认前就将目录登记为已监视，失败后只记录日志。应以 Host 实际返回的监听集合为准。 | `plugins/desktop/files/src/index.ts:81` | 已修复并验证 | 95440e6 已验证，就绪后回报已接收路径，两个真实 RPC 连接检查释放与二次订阅 |
| 41 | W08 | P1 | 源码 | 断线期间目录变化，重连时不一定重新列举已成功加载过的目录，监听又配置 `ignoreInitial`，树可能长期过时。重新取得监听时重新核对目录版本。 | `plugins/desktop/files/src/components/file-tree-tab.tsx:287` | 已修复并验证 | 92713d05 两个离屏 Electron 窗口挂载真实文件树，重建连接快照并在读取和监听之间再增文件。两窗无需手动刷新均显示新文件并移除旧名。重新展开、切回前台和迟到回包也已验证 |
| 42 | W08 | P2 | 源码 | 折叠父目录后保留部分子孙展开与监听状态，消耗监听配额。分别维护用户展开意图和实际可见节点。 | `plugins/desktop/files/src/store.ts:130` | 已修复并验证 | 8ee32aa、95440e6 已验证，后代保留展开意图，折叠后实际取消不可见租约 |
| 43 | W08 | P2 | 源码 | 每次方向键操作查询所有树节点。应使用扁平可见节点索引与单一 Tab 停靠点。 | `plugins/desktop/files/src/components/file-tree-tab.tsx:398` | 已修复并验证 | 8ee32aa 已验证，扁平行索引、一个 Tab 入口，真实窗口方向键、Home 和 End 通过 |
| 44 | W08 | P2 | 源码 | 已展开的空目录按右方向键会跳到兄弟节点。右方向键应该只进入自身子目录。 | 同上 | 已修复并验证 | 8ee32aa 已验证，空目录右移不跳兄弟项，非空目录进入首个子项 |
| 45 | W08 | P1 | 源码 | 独立工作区导出中途失败会留下部分文件，下一次因目标目录非空无法重试。使用临时兄弟目录，成功后整体交换。 | `plugins/host/workspace/src/service.ts:548` | 开放 | 4a08a0d7 350 文件导出强退后同路径重试，摘要全部一致。遗留兄弟暂存目录，不能按年龄盲删。POSIX 待验 |
| 46 | W08 | — | 源码 | 两种语言的控件均明确仅控制 `.git` 目录，实际过滤符合契约。 | `plugins/host/workspace/src/service.ts:285` | 原结论撤回 | 撤回，核对中英文词典与目录过滤一致 |
| 47 | W08 | P1 | 源码 | 同一仓库存在多套互不一致的文件索引 | `plugins/host/references/src/indexer.ts:36` | 已修复并验证 | 176b8769 已验证，快速打开与引用共享工作区目录索引并保留过滤差异，实际绿色版打开 module-11998.ts |
| 48 | W08 | P1 | 源码 | 引用索引冷启动重复遍历 | `plugins/host/references/src/indexer.ts:227` | 已修复并验证 | 176b8769 已验证，同工作区合并冷索引，10 万文件冷预览 76.7 ms，建完 378.7 ms，末文件可搜 |
| 49 | W08 | P2 | 源码 | 引用缓存没有全局资源预算 | `plugins/host/references/src/indexer.ts:259` | 已修复并验证 | 815ccc94、203f70a2 50 万磁盘文件强制重建 8 次，RSS 峰值 731.1→479.71 MiB，44 秒后 177.93 MiB。冷预览 186.51 ms，定位 2,383.67 ms，六类热查 P95 均不超过 41.70 ms |
| 50 | W08 | P2 | 源码 | 引用检索失败和截断没有明确反馈 | `plugins/desktop/composer/src/index.ts:464` | 已修复并验证 | 176b8769 已验证，索引中、部分结果和超时可区分，10 万文件 @ 引用热查询 P95 22.3 ms |
| 51 | W08 | P2 | 源码 | 候选列表键盘规则不一致 | `plugins/desktop/composer/src/components/composer.tsx:324` | 已修复并验证 | 176b8769 已验证，快速切换 @ 和斜杠候选后 Enter、Tab 不提交旧项，新候选可插入 |
| 52 | W03 | P0 | 源码 | 继承工作树的子 Agent 会丢失“借用”身份 | `plugins/host/subagents/src/service.ts:799` | 已修复并验证 | 995b878 已验证，既有事件重建借用标记，两次启动后借用者仍无法清理工作树 |
| 53 | W03 | P0 | 源码 | 共享工作树的强制清理没有完整协调所有使用者 | `plugins/host/subagents/src/service.ts:1286` | 已修复并验证 | 3025ff8、7cd97bdb 多窗借用场景已验。补测单一脏文档声明下强清返回 git.worktree_busy，释放后有备份引用，旧路径不能继续写入 |
| 54 | W03 | P0 | 源码 | 失效的工作树编辑器可能回落到主项目目录 | `plugins/host/workspace/src/index.ts:104`、`plugins/host/workspace/src/service.ts:157` | 已修复并验证 | 7cd97bdb 双窗口同哈希解绑请求被拒，未落回主仓。重启恢复仅写原工作树，重定位失败保留脏稿，旧记录可另存 |
| 55 | W03 | P1 | 设计 | 普通会话分叉可能悄悄改变代码执行位置 | `plugins/host/sessions/src/fold-events.ts:172`、`plugins/host/sessions/src/run-turn.ts:698` | 按产品决定调整 | 995b878、5354c1e 按产品决定调整。实仓验证分叉沿用原工作树，可选主项目，720×480 双语选择器已看 |
| 56 | W01 | P1 | 源码 | 生成快照或比较失败可以返回空结果，外层仍可能标记为已经追踪。必须区分没有差异、追踪失败、部分追踪。 | `plugins/host/changes/src/git-snapshot.ts:633` | 已修复并验证 | 241f922 损坏 Git 基线时记录失败，重启后阻止联合恢复。fd084296 已核对桌面第 2 轮卡片显示追踪失败、恢复限制和工作树核对提示 |
| 57 | W01 | P1 | 源码 | 批量修改时逐文件调用 Git 查询对象大小和内容。1,000 个有旧版本的文件可能产生约 2,000 次对象查询进程。改用 `git cat-file --batch`。 | `plugins/host/changes/src/service.ts:500` | 已修复并验证 | 241f922 已验证，千文件快照 2,006→11 进程，单次 138,681→4,957 ms，旧内容逐个核验 |
| 58 | W01 | P1 | 源码 | 先收集大量修改前后内容，再应用快照磁盘预算。磁盘配额无法限制峰值内存。应流式读取、提前预算、及时释放。 | `plugins/host/changes/src/service.ts:584` | 已修复并验证 | 9a350c52 112 个混合文件，单轮采集后 GC 的 ArrayBuffer 42.7→5.8 MiB，双轮 33→9 MiB。结果一致，正常、删除、退出与强退均未留命名临时文件 |
| 59 | W08 | P1 | 源码 | Diff 加载时折叠会删除在途标记，回包被丢弃，再次展开命中相同的 loading 缓存，可能永久转圈。取消时同时失效缓存或保留请求。 | `plugins/desktop/changes/src/components/changes-review-tab.tsx:442` | 已修复并验证 | c7bc562 已验证，折叠取消后重开正常出正文，模拟 Host 的真实 Electron 组件 |
| 60 | W08 | P1 | 源码 | 滚动时反复测量全部文件的位置，大型 Diff 页面会出现同步布局压力。使用可见范围索引和虚拟列表。 | `plugins/desktop/changes/src/components/changes-review-tab.tsx:519` | 已修复并验证 | c7bc562 已验证，5,000 项组件滚动 30 次每次都有可见卡，跳到第 4,900 项后仅挂载 10 张 |
| 61 | W08 | P2 | 源码 | 成批文件卡片和已加载 Diff 缺少合理的挂载与字节上限。按视口加载并限制缓存。 | `plugins/desktop/changes/src/components/changes-review-tab.tsx:1170` | 已修复并验证 | 395a5d71、fbb289f9 12,002 行热挂载 P95 1155.6→34.1 ms，DOM 8827→1084。5,000 文件支持跳转和批注。三轮 15,000 次加载，最多 4 个在途、47 个缓存、24,661,088 B，重置清零 |
| 62 | W07 | P1 | 源码 | 切换另一条批注或轮次会丢失尚未提交的批注文稿。按会话、轮次、路径、行范围保存。 | `plugins/desktop/changes/src/components/changes-review-tab.tsx:266` | 已修复并验证 | 450a2da、b7f7d15c 双窗在同一行编辑，旧版只保留后写入的一份，现有两份均能从 IndexedDB 恢复，迟到移交与放弃不覆盖另一份 |
| 63 | W07 | P1 | 源码 | 已暂存批注进入内存引用后，没有随普通消息草稿完整持久化。关闭窗口可能丢掉一次完整代码审查的反馈。 | `plugins/desktop/changes/src/index.ts:521` | 开放 | 1e1a944、第七轮 150 ms WAN 代理三客户端（桌面+Web+Android）验证附件与 diff-comment 批注随修订 1→2→3 合并且旧修订清空被 `draft.conflict` 拒绝，待 Android 真机 |
| 64 | W07 | P2 | 源码 | 批注标记完整行范围，发送的代码只取前 20 行。明确截断范围，长选区使用文件引用或附件。 | `plugins/desktop/changes/src/store.ts:54` | 已修复并验证 | 450a2da 已验证，超长节选保留完整行并提示真实范围和 @路径 |
| 65 | W01 | P1 | 源码 | 空 diff 被用于推断未跟踪文件，刚刚变干净的已跟踪文件可能被展示为整份新增。先查询实际 Git 跟踪状态。 | `plugins/host/git/src/service.ts:554` | 已修复并验证 | 15c8b11 已验证，实仓干净文件、仅暂存变更、忽略和带方括号路径区分正确 |
| 66 | W01 | P2 | 源码 | 超过大小上限的未跟踪文本被标成二进制。应单独返回 `too_large`，允许查看摘要和外部打开。 | `plugins/host/git/src/service.ts:559` | 已修复并验证 | 15c8b11 已验证，超 2 MiB 未跟踪文本和二进制分开处理 |
| 67 | W08 | P1 | 源码 | AI 生成提交说明期间继续手写，生成回包会覆盖人工输入。按草稿修订确认，冲突时显示建议稿。 | `plugins/desktop/git/src/components/git-panel-tab.tsx:401` | 已修复并验证 | 557915e 已验证，模拟延迟生成期间手改输入不被覆盖 |
| 68 | W08 | P1 | 源码 | 提交成功后清空输入，可能清掉请求期间输入的下一条说明。只清空已提交的版本。 | `plugins/desktop/git/src/components/git-panel-tab.tsx:686` | 已修复并验证 | 557915e 已验证，提交中编辑下一条，成功回包保留新输入 |
| 69 | W08 | P2 | 源码 | 切项目和工作树时提交草稿缺少独立归属。按仓库根与工作树身份保存。 | `plugins/desktop/git/src/components/git-panel-tab.tsx:314` | 已修复并验证 | 557915e、5de2b933 已按项目、工作树和窗口隔离。四个真实 Electron 渲染进程各用两个工作树键和一个主仓键切换 30 轮。模拟迟到提交及生成回执，未覆盖新文字，未串稿。真实 Git 操作见验收记录 |
| 70 | W08 | P1 | 源码 | 提交说明生成只截取 Diff 前 16,000 字符，前几个大文件会遮掉其他修改。先列全部文件统计，再按文件分配预算。 | `plugins/host/git/src/service.ts:786` | 已修复并验证 | 557915e 已验证，17 MiB 首文件和尾部小文件均进入提交说明上下文，暂存变更使旧结果失效 |
| 71 | W08 | P1 | 源码 | 部分生成逻辑使用与模型协议不一致的中断状态，且对 Git 输出失败处理不足。统一消费 `completed / truncated / interrupted / failed`。 | `plugins/host/git/src/service.ts:864` | 已修复并验证 | 557915e 已验证，截断、中断、失败、无终态均不采纳建议 |
| 72 | W08 | P2 | 源码 | 频繁变化会反复触发状态、分支、工作树和选中 Diff 的整体刷新，持续变化还可能无限推迟尾防抖。拆分失效范围并设置最大等待时间。 | `plugins/desktop/git/src/index.ts:53` | 已修复并验证 | 5de2b933 六次连续变化，慢 Diff 最大在途 3→1，调用 7→4，分支与工作树各保持一次，实际 Git 进程取消通过 |
| 73 | W08 | P1 | 源码 | 不同文件与工作树的诊断会互相覆盖 | `plugins/host/diagnostics/src/service.ts:269` | 已修复并验证 | 5afb0aa8 已验证，隔离工作树，17 文件去重，最多并行 3 个。实际 Biome 同时检查两文件得到 3 条诊断，进度 2/2 |
| 74 | W08 | P1 | 源码 | 诊断命令失败可能被解释为没有错误 | `plugins/host/diagnostics/src/runners.ts:355` | 已修复并验证 | 5afb0aa8、f2e8cb80 已验证，检查器 exit 2保留过期项并禁引用。四客户端同项目合并为一个进程，不同工作区并发峰值 3 |
| 75 | W08 | P2 | 源码 | 诊断覆盖范围容易误导用户 | `plugins/host/diagnostics/src/service.ts:443`、`plugins/desktop/diagnostics/src/helpers.ts:73` | 已修复并验证 | 6df1b081、5afb0aa8 已验证，23 条引用 20 条并标明省略数，过期 2 条后仅能引用 1/3，界面显示未完成 1 个文件 |
| 76 | W05 | P1 | 源码 | 启动恢复会遍历所有会话历史 | `plugins/host/sessions/src/recover-turns.ts:16` | 已修复并验证 | 25ccd9b、2c1eadca、6db73059、719c56c8 只恢复未结束会话。万轮启动 136.59 ms，后台回填 2,497.36 ms。连续三次手动重建 2.52、2.52、2.54 秒，最慢调度间隔 36.2 ms，未出现逐轮恶化 |
| 77 | W05 | P1 | 源码 | 同一 Agent 步骤内反复完整读取历史 | `plugins/host/sessions/src/run-turn.ts:1998`、`plugins/host/sessions/src/run-turn.ts:2219` | 已修复并验证 | 88740890、f7b0d2e0 短会话 30 个，300 轮历史下普通、轮前 GC、步间 GC 均实际 grep 命中。热轮无全读，每轮解码 9 行。超出 8 会话缓存并 GC 后首次回填 1,730 行，次轮恢复 9 行。重启、超预算与回退仍需冷读 |
| 78 | W05 | P1 | 源码 | 工具密集型单轮存在平方级折叠成本 | `plugins/host/sessions/src/fold-events.ts:648` | 已修复并验证 | 25ccd9b、077366e4 按条目 ID 还原工具，1,000 个工具本地首屏 P95 335.32→30.96 ms，回环 210.05→32.77 ms。双向拼接覆盖全部 1,002 个条目 |
| 79 | W04 | P1 | 源码 | 并行工具完成结果没有及时持久化 | `plugins/host/sessions/src/run-turn.ts:1736` | 已修复并验证 | 57b10bfa 已验证，挂起首项时第二项已落库，实际事件顺序 fast→slow，下一步模型输入 slow→fast |
| 80 | W04 | P1 | 源码 | 外部执行器终态落库失败后，运行记录被清除 | `plugins/host/sessions/src/service.ts:2145` | 已修复并验证 | 6a92f4ac 已验证，注入 SQLite 终态提交失败，禁止覆盖执行，重试只补写一次终态，执行器与结束钩子各一次 |
| 81 | W06 | P1 | 源码 | 截断的摘要可以替换完整历史 | `plugins/host/sessions/src/compaction.ts:342` | 已修复并验证 | ebdcfa8 已验证，截断摘要失败，下一轮仍能读取原始请求及回答 |
| 82 | W06 | P1 | 源码 | 包含工具调用的非完整回答可能被接受为摘要 | `plugins/host/sessions/src/compaction.ts:195` | 已修复并验证 | ebdcfa8 已验证，文本混合工具调用不作为摘要，重试路径另测通过 |
| 83 | W06 | P1 | 源码 | 压缩对长用户指令进行固定字符截断 | `plugins/host/sessions/src/compaction.ts:552` | 已修复并验证 | ebdcfa8 真实模型压缩 24,367 字符长指令，摘要无断裂代理对，追问保留尾部规则 |
| 84 | W06 | P1 | 源码 | 上下文预算没有覆盖最终注入的全部内容 | `plugins/host/sessions/src/context-inspector.ts:180`、`plugins/host/sessions/src/build-request.ts:349` | 已修复并验证 | c508c03b、91876545 出站复现 512 被压为 1 或 16，修正后三协议均发 512。真实 12,000 窗口，三个协议各 4 轮全部返回本轮校验码，9 次压缩完成。截断摘要与 HTTP 500 保留边界，Gemini 仅本地夹具 |
| 85 | W06 | P1 | 源码 | 图片预算在读取原图之后才真正生效 | `plugins/host/sessions/src/run-turn.ts:857`、`plugins/host/sessions/src/build-request.ts:587` | 已修复并验证 | c312dd93 已验证，12 张估计各 3 MiB 的历史图片中只读取入选的最近 4 张 |
| 86 | W06 | P1 | 源码 | 图片读取失败时，用户与模型对实际输入的理解不一致 | `plugins/host/sessions/src/build-request.ts:483` | 已修复并验证 | c312dd93 已验证，当前图片读取失败阻止请求，历史缺图明确标记 |
| 87 | W06 | P2 | 源码 | 预压缩增加额外模型请求，实际消耗不够透明 | `plugins/host/sessions/src/run-turn.ts:451`、`plugins/host/sessions/src/stats.ts:176` | 已修复并验证 | 727585c7 已验证，预压缩回包即记账，复用 15,030 tokens 不重复累加，单列已废弃调用及辅助用量 |
| 88 | W06 | P2 | 设计 | 首字延迟无法代表用户真实等待 | `plugins/host/models/src/requests.ts:708` | 已修复并验证 | 727585c7、af36f799 保留模型最终尝试 TTFT，本窗详细用量另列实际提交到可见正文。模拟 RPC 的回执延迟约 983 ms，实测先出现的正文仍记作 138 ms，TTFT 独立为 11 ms |
| 89 | W06 | P2 | 设计 | 分叉后的统计可能重复计算继承的用量 | `plugins/host/sessions/src/store.ts:513`、`plugins/host/sessions/src/stats.ts:123` | 已修复并验证 | 727585c7 新分叉继承 200 tokens，新用量 0。旧子会话无可证边界时不猜测分摊比例 |
| 90 | W06 | P1 | 源码 | 部分工具完整结果依赖可重建搜索数据库 | `plugins/host/tools/src/offload.ts:149`、`plugins/host/search/src/index-db.ts:1176` | 已修复并验证 | 00178d65、be6eca33 重建索引后两份正文哈希一致。卡片和抽屉按会话归属和资源类型重查，缺失时保留摘要。旧索引唯一正文已丢失的不可恢复 |
| 91 | W06 | P1 | 源码 | 分叉会话可能继承无法访问的旧工具结果引用 | `plugins/host/sessions/src/store.ts:474`、`plugins/host/search/src/index-db.ts:1212` | 已修复并验证 | 00178d65、81d97720、e176701c 四条分叉路径的资源关联失败均回滚。重启并删除来源后独立分叉仍能读取附件和工具全文，旧库缺失正文保留预览与标记。当前重发缺附件时阻止创建分支。fc0e91ba、be6eca33 支持按原 ID 重查找回的图片、粘贴与工具正文 |
| 92 | W06 | P1 | 源码 | 撤回的工具全文可能仍然参与搜索和自动召回 | `plugins/host/search/src/service.ts:279`、`plugins/host/search/src/index-db.ts:1184` | 已修复并验证 | 00178d65、2c1eadca 已验证，回退即隔离原索引，重建中途撤回和重启不见废弃消息，分叉正文独立可读 |
| 93 | W06 | P1 | 源码 | 工具结果 ID 不足以区分跨步骤重复调用 | `plugins/host/tools/src/offload.ts:151`、`plugins/host/search/src/index-db.ts:1051` | 已修复并验证 | 00178d65 已验证，同会话两个轮次复用同一个提供方调用 ID 和相同正文产生两个不同句柄，另测同轮不同步骤 |
| 94 | W06 | P1 | 源码 | 文件检索工具先限量后过滤可能漏报 | `plugins/host/tool-files/src/tools.ts:618` | 已修复并验证 | f02d6210 已验证，5,000 条被排除的匹配不占 2 KiB 预算，limit=1 返回首条可见匹配与中文上下文。NUL 分隔保留文件名首空格 |
| 95 | W06 | P0 | 源码 | 项目范围搜索可能把其他项目的记忆正文送入远程向量服务 | `plugins/host/search/src/service.ts:820` | 已修复并验证 | 73906fb 已验证，向量待发送列表按全局、当前项目、其他项目及空项目隔离 |
| 96 | W06 | P1 | 源码 | 记忆索引判断使用了不存在的轮次结束事件 | `plugins/host/memory/src/service.ts:535`、`plugins/host/sessions/src/events.ts:351` | 已修复并验证 | 2653429 已验证，同轮延迟更新，turn.completed 后刷新 |
| 97 | W06 | P1 | 源码 | 记忆蒸馏失败后仍可能推进处理进度 | `plugins/host/memory/src/service.ts:678`、`plugins/host/memory/src/service.ts:817` | 已修复并验证 | 2653429 已验证，单项写入失败及缺少终态不推进对应进度，超长消息可重试 |
| 98 | W06 | P1 | 源码 | 删除会话时没有完整撤销正在执行的记忆蒸馏 | `plugins/host/memory/src/service.ts:586`、`plugins/host/memory/src/service.ts:786` | 已修复并验证 | 2653429 已验证，删除及历史失效中止旧请求，忽略取消的返回值不能更新进度 |
| 99 | W06 | P1 | 源码 | 每一步同步读取全部记忆正文 | `plugins/host/memory/src/files.ts:322`、`plugins/host/memory/src/service.ts:483` | 已修复并验证 | 1414c927、ab61447e 万项热刷新 P95 8.7 ms。补测 5 路冷查合并，暖查 P95 209.63 ms，外部改删、重建、断连取消准确。全量冷列举仍需 4.14 s |
| 100 | W06 | P1 | 源码 | 压缩后的自动召回可能使用上一轮问题 | `plugins/host/sessions/src/run-turn.ts:1173`、`plugins/host/search/src/service.ts:641` | 已修复并验证 | 88740890 已验证，首步使用待提交条目 ID 和当前文本，工具步复用；空输入不借用上一轮问题 |
| 101 | W04 | P1 | 源码 | 子 Agent 回执进入父轮内存队列后即标记已送达。父轮失败或停止会清空队列，后续等待又不再给出正文。应在 `context.message` 持久化后确认送达。 | `plugins/host/subagents/src/mailbox.ts:169` | 已修复并验证 | 36499194 已验证，父上下文与回执确认共用事务，模拟 SQLite 回滚后未确认，父轮失败重启后可重投 |
| 102 | W04 | P1 | 源码 | 达到有限重试次数后移除待投递项。父模型配置不可用等持续性问题会造成回执最终丢失。增加失败收件箱、人工重投和失败原因。 | `plugins/host/subagents/src/mailbox.ts:252` | 已修复并验证 | 36499194 失败回执跨重启保留。fd084296 冷启后实际点击重投，父会话从一轮增至两轮，失败标记和重投按钮消失。已核对前后截图及回执记录 |
| 103 | W04 | P1 | 源码 | 只看到队列存在就抑制部分子 Agent 完成通知。后续队列启动失败时，父代理可能一直等待。应在下一轮真正启动后切换交付路径。 | `plugins/host/sessions/src/run-turn.ts:2514` | 已修复并验证 | 36499194 已验证，下一轮真实启动后才接手交付，覆盖排队启动失败与父轮中止 |
| 104 | W04 | P1 | 源码 | 父 Agent 接收的部分结果使用约 1,600 字符的展示预览。长调查结论、文件位置和最终建议可能集中在尾部。提供完整结果资源与可分页读取接口。 | `plugins/host/subagents/src/service.ts:53` | 已修复并验证 | 75a7e50d 已验证，read_agent_result 按直属子会话和轮次分块读取原文，拒绝错误轮次和非直属关系 |
| 105 | W04 | P1 | 源码 | 批量停止使用 `allSettled`，返回值没有准确表达实际成功数量。应逐项返回已停止、失败、仍运行、状态未知。 | `plugins/host/subagents/src/service.ts:440` | 已修复并验证 | 39df305f 已验证，父子与嵌套成员、拒绝停止和已结束任务逐项返回，超时未计成功 |
| 106 | W04 | P1 | 源码 | 停止失败后仍可能将成员状态写成 stopped。状态必须以真实任务终态为准。 | `plugins/host/swarm/src/service.ts:1486` | 已修复并验证 | 758c077、97155e09 部分停止失败可重试。双 SSE 实测关团队只停 Worker，协调者随后单独停止并断开，退出前不误报已关 |
| 107 | W04 | P0 | 源码 | 总览的停止范围与实际执行范围不同 | `plugins/desktop/conversation/src/overview-helpers.ts:55` | 已修复并验证 | 4d387d2e、97155e09、78fc5b36 已测 120 次真实停止含 40 次断连。补齐团队与普通子 Agent 的待唤醒，重启未唤醒，手动重投一次，重放旧回执不影响新任务或独立终端 |
| 108 | W04 | P1 | 源码 | 后台 Shell 的终止状态过早 | `plugins/host/tool-shell/src/jobs.ts:580`、`plugins/host/tool-shell/src/index.ts:107` | 已修复并验证 | 9cc0f8e 已验证，真实进程树退出、并发停止只发一次终态、准备中清理不再派生进程 |
| 109 | W04 | P1 | 源码 | 交互终端超时后直接认为退出 | `plugins/host/terminals/src/pty-session.ts:347` | 已修复并验证 | 8b5d798 已验证，注入未生效的终止请求后返回 terminal.stop_unconfirmed，保持 running，无虚假通知，重试成功 |
| 110 | W09 | P1 | 源码 | 团队历史消息只能看到最近一部分 | `plugins/host/swarm/src/service.ts:887`、`plugins/desktop/swarm/src/index.ts:135` | 已修复并验证 | 4841b723 已验证，真实 Host 257 条分 9 页读回，桌面回看首条并保持阅读位置 |
| 111 | W07 | P2 | 源码 | 历史消息中的提及会随当前成员变化 | `apps/web/src/components/swarm-view.tsx:45` | 已修复并验证 | 4841b723 已验证，引用按发言时记录的身份解析，移除成员后仍保留，代码片段不替换 |
| 112 | W07 | P1 | 源码 | 切换团队或视图会丢失未发送发言 | `plugins/desktop/swarm/src/components/swarm-panel-tab.tsx:375`、`apps/web/src/components/swarm-view.tsx:88` | 已修复并验证 | 4841b723 已验证，切换团队与视图后按窗口恢复草稿。关闭窗口后不保证保留 |
| 113 | W03 | P2 | 设计 | 团队协作缺少统一工作区占用视图 | 见工作包 | 已修复并验证 | 4841b723、ae2a3073 已验占用展示。fd084296 两团队、普通子会话、作业、终端和文档在同一工作树汇总 6 类 9 项，强制清理被拒，目录保留，非 Git 返回 git.not_repo |
| 114 | W07 | P1 | 源码 | 草稿跨窗口没有可靠版本协调，慢回包可能覆盖新内容。增加修订号、冲突副本及保存状态。 | `plugins/desktop/composer/src/draft.ts:52` | 开放 | 15d43e47、fd084296、4a5cafca、第七轮 150 ms WAN 代理三客户端复验 `draft.conflict` 拒写并合并保留附件与批注。三端实体断网合流待验 |
| 115 | W07 | P1 | 源码 | 新会话草稿在项目间迁移时，快速往返切换可能让旧请求移动或清除新输入。校验来源版本与导航代次。 | `plugins/desktop/composer/src/draft.ts:153` | 已修复并验证 | b1c4b81 已验证，新会话按项目保留，切换不转移原稿，已测往返和空目标 |
| 116 | W07 | P1 | 源码 | 附件异步暂存没有完整的 pending 占位，用户立即发送可能遗漏附件。发送前固定附件集合，显示准备中状态。 | `plugins/desktop/composer/src/index.ts:280` | 已修复并验证 | 740f1a7 已验证，模拟选择资料.pdf 时显示准备中且按回车不发送，完成后可发 |
| 117 | W07 | P1 | 源码 | 发送请求过程中新增的附件可能随旧稿清空。只移除本次实际发送的附件 ID。 | `plugins/desktop/composer/src/view-store.ts:245` | 已修复并验证 | 740f1a7、fd084296 桌面实际 Composer 接延迟的暂存和发送 RPC，上传和选文件两条路径都在准备期间阻止发送，完成后仅发一次。回包前更新同 ID 批注，确认后保留新版并写回草稿。4a5cafca 同版补查确认后清空原批注，旧回执不清同文新稿 |
| 118 | W07 | P2 | 源码 | 断线时大段粘贴可能被拦截后无法暂存。保留原始文本并提示当前无法转换为附件。 | `plugins/desktop/composer/src/components/composer.tsx:425` | 已修复并验证 | 740f1a7 已验证，1 万汉字粘贴离线时保留浏览器原生输入 |
| 119 | W07 | P2 | 源码 | 缩略图 Data URL 缓存缺少完整的字节预算与引用回收。使用有上限的资源缓存。 | `plugins/desktop/composer/src/index.ts:138` | 已修复并验证 | 740f1a7、dba771ab 共享读取和取消测试通过。fd084296 打包态 20 张 4K 图，峰值并发 2，120 ms 切走后两路均取消，第 21 张冷图就绪 3,969.1→436.5 ms |
| 120 | W06 | P1 | 源码 | 新会话草稿附件与资源引用生命周期不一致，超过回收期限后可能留下失效附件 ID。建立草稿引用类型。 | `plugins/host/resources/src/index.ts:49` | 已修复并验证 | b04932f4 资源老化后 3 次重启保留草稿附件。80118363 Web 重新加载后从 IndexedDB 取回原件重试 |
| 121 | W06 | P2 | 源码 | 已有会话的部分草稿附件移除后仍保留资源引用，长期使用会积累磁盘占用。区分草稿引用和已提交消息引用。 | `plugins/host/resources/src/store.ts:911` | 已修复并验证 | b04932f4 已验证，移除草稿后下次启动可回收，消息失败未遗留授权。旧库无法确认的已关联资源保留至会话删除 |
| 122 | W07 | P1 | 源码 | Hook 拒绝排队消息时可能先删除队列项，客户端已有草稿时只提示失败。改为持久化 blocked 消息，可查看、编辑和重发。 | `plugins/host/sessions/src/service.ts:2504` | 已修复并验证 | 2f3ba615 已验证，队列与引导被阻断后原因持久化，显式重试或按修订恢复，保留已有草稿 |
| 123 | W07 | P1 | 源码 | 修改排队消息后尚未收到回执便退出编辑，失败时输入可能无法找回。等待成功或保留原稿。 | `plugins/desktop/composer/src/components/queue-bar.tsx:42` | 已修复并验证 | 0be82ff3 已验证，真实桌面组件模拟 RPC，回执中只读，拒绝保留文字，第二次成功后退出 |
| 124 | W07 | P2 | 源码 | 输入区长度限制没有完整包含代码引用和批注拼接结果，最终 RPC 才拒绝。显示实际请求总预算，超长内容转为附件。 | `plugins/desktop/composer/src/types.ts:79` | 已修复并验证 | 0be82ff3 已验证，正文和引用合计 1,048,580 超出 1,048,576 时禁发，转换附件入口触发回调 |
| 125 | W07 | P1 | 源码 | 部分长文本附件只读取前 128 KiB，展示和复制操作容易让人误以为拿到全文。显示已读取比例并支持完整复制。 | `plugins/desktop/conversation/src/index.ts:306` | 已修复并验证 | 2bd3992 已验证，1,324,291 字节 BOM、CRLF 和 Unicode 全文逐字核对，模拟复制中途失败未写入 |
| 126 | W05 | P1 | 源码 | 切换会话频繁全量订阅 | `plugins/desktop/sessions/src/model.ts:477` | 已修复并验证 | c79d5b12、077366e4 4,300 轮重开 30 次，精确首帧 P95 73.4 ms，连续两帧 91.4 ms。冷缓存定位由历史直达，30 次旧轮定位进入 DOM 的 P95 为 73 ms |
| 127 | W05 | P1 | 源码 | 聊天记录没有真正实现完整虚拟化 | `packages/ui-desktop/src/components/message-scroller.tsx:69` | 已修复并验证 | f18807f 已验证，4,300 轮最近 30 轮贴底只挂载 2 个轮次，实测全页 418 个元素 |
| 128 | W05 | P1 | 源码 | 流式更新重复扫描当轮条目 | `plugins/desktop/conversation/src/items-source.ts:28`、`plugins/desktop/conversation/src/trace-grouping.ts:445` | 已修复并验证 | f18807f、c79d5b12 10 至 1,000 工具各 30 组增量，未回读旧工具。1,000 工具下千次更新 P95 0.677 ms，仅数据源 |
| 129 | W05 | P1 | 源码 | 每轮反复过滤完整压缩记录 | `plugins/desktop/conversation/src/components/transcript.tsx:304` | 已修复并验证 | c79d5b12、a41378af 4,300 标记经 117 次渲染只读一遍锚点。摘要和切换标记按页传输，增量无变化保留原时间线 |
| 130 | W05 | P2 | 源码 | 历史消息存在过多独立尺寸观察和图片请求 | `plugins/desktop/conversation/src/components/user-message.tsx:69` | 已修复并验证 | 077366e4、c79d5b12、dba771ab、b65b6ab2 新包 20 张 4K 图片三轮翻页，最多挂载 3 张，关闭归零。同一 GPU 进程私有内存从 180.30 升至关闭后 604.68 MiB，空闲 60 秒后降至 109.36 MiB |
| 131 | W05 | P1 | 源码 | 用户阅读历史时被新轮次强制拉回底部 | `plugins/desktop/conversation/src/components/transcript.tsx:187`、`plugins/desktop/conversation/src/components/transcript.tsx:260` | 开放 | c79d5b12、077366e4 双窗异端新增保留阅读位置。发消息和旧定位交错 8 种、返回最新 4 种均距底 0。前 16 个工具各增高 20 px，重进漂移 320→0 px。跨设备待验 |
| 132 | W09 | P2 | 源码 | 滚动恢复依赖像素位置 | 见工作包 | 已修复并验证 | c79d5b12 已验证，前项高度交替变化 72 px，30 次重开均定位到回答的 -180.6 px 偏移 |
| 133 | W09 | P1 | 源码 | 多窗口布局会覆盖其他窗口的设置 | `plugins/desktop/panel/src/store.ts:224`、`plugins/desktop/panel/src/index.ts:238` | 已修复并验证 | 2e1f1b8、c0ee1ad2 已验证，两个 Electron 窗口同时写入、同时重载，各自恢复 82 和 3 个标签 |
| 134 | W09 | P2 | 源码 | 布局持久化上限导致当前标签无法恢复 | `plugins/desktop/panel/src/settings.ts:96` | 已修复并验证 | c0ee1ad2 已验证，120 个含 2,200 个汉字的模拟键超过 1 MiB 预算，最旧的当前项仍保留 |
| 135 | W09 | P2 | 源码 | 长文件路径可能让整份布局失效 | `plugins/desktop/panel/src/settings.ts:42`、`plugins/desktop/files/src/types.ts:41` | 已修复并验证 | c0ee1ad2 已验证，单个 9,000 字符无效键不影响其余布局。用模拟布局参数验证，未在 NTFS 创建超限路径 |
| 136 | W03 | P1 | 源码 | 同一项目不同工作树共用标签作用域 | `plugins/desktop/panel/src/index.ts:117` | 已修复并验证 | 7cd97bdb 主仓和两工作树同名文件各自独立。所有者与借用会话共享同一脏文档，修复前出现两标签，修复后一个 |
| 137 | W09 | P2 | 源码 | 标签悬停时相邻标签移动 | `plugins/desktop/panel/src/components/panel-shell.tsx:291` | 已修复并验证 | 2e1f1b8 已验证，悬停 30 次，每次测 3 帧，4 个标签横坐标与宽度变化均为 0 px |
| 138 | W04 | P1 | 源码 | 终端 attach 失败仍可能进入已附着状态，历史缺失后继续追加。应显示明确断档和重新连接按钮。 | `plugins/desktop/terminal/src/components/xterm-surface.tsx:260` | 已修复并验证 | 8b5d798 已验证，隔离 Electron 附着失败可重连，重复帧去重，序号缺口读取快照 |
| 139 | W04 | P1 | 源码 | 大段粘贴和窗口尺寸可能超过 RPC 上限，部分错误被忽略。输入按字节或字符分片，尺寸统一约束。 | `plugins/desktop/terminal/src/components/xterm-surface.tsx:186` | 已修复并验证 | 8b5d798、6d7e7728 已验证，双窗 ConPTY 粘贴 185,079 个 UTF-16 单元，316,153 B SHA-256 一致，含分片边界 emoji。5,300 px 宽不超过 400 列 |
| 140 | W04 | P1 | 源码 | PTY 输出广播到所有本地窗口，隐藏终端也可能继续解析。应按真实消费者订阅，后台保留有界历史。 | `plugins/host/terminals/src/index.ts:97` | 已修复并验证 | 8b5d798 已验证，两连接按附着状态接收序号，隐藏时仅另一连接接收，5 次附着与 5 次分离配对 |
| 141 | W04 | P2 | 源码 | 输出保留量按 UTF-16 长度计算，部分常量却以 Bytes 命名。中文、Emoji 与英文的实际占用不同。统一字节预算。 | `plugins/host/tool-shell/src/jobs.ts:137` | 已修复并验证 | a7c115e8 已验证，1,200,010 B 输出保留 524,287 B，尾部 4,094 B，多字节尾部 1,620 轮对照无乱码 |
| 142 | W04 | P1 | 源码 | “完整输出”实际可能只有尾部缓存，打开后也不一定继续更新。展示保留范围和截断状态，提供跟随输出。 | `plugins/desktop/terminal/src/components/terminal-workspace.tsx:105` | 已修复并验证 | a7c115e8 已验证，显示保留范围与截断，隔离 Electron 验证快照、刷新与跟随输出 |
| 143 | W04 | P1 | 源码 | `exitCode ?? 0` 会把某些信号退出或未知退出显示成成功。区分正常退出、信号终止、超时和未知。 | `plugins/desktop/terminal/src/components/terminal-workspace.tsx:147` | 已修复并验证 | a7c115e8 已验证，未知退出码、信号和正常退出分别展示，Shell 8 项及桌面 29 项检查通过 |
| 144 | W04 | P2 | 时序或资源风险 | 确认状态清空后，退出动画期间可能短暂显示另一个空命令的停止文案。本次实测也在关闭后读取到这一状态。动画结束后再清除展示数据。 | `plugins/desktop/terminal/src/components/terminal-workspace.tsx:588` | 已修复并验证 | a7c115e8 已验证，8b5d798 逐帧复现关闭终端变成停止空命令，修复后离场帧均保留 PTY-A |
| 145 | W10 | P1 | 源码 | 安全基线文档与当前沙箱实现直接冲突 | `docs/subsystems/security.md:5` | 已修复并验证 | 3fe12ad4 已核实，安全基线按实际入口列出沙箱后端、适用范围与可信插件权限 |
| 146 | W10 | P1 | 源码 | 沙箱状态容易让用户误解整个应用的权限范围 | 桌面主窗口的安全配置见 `apps/desktop/src/main/window.ts:59`，其隔离职责也与 [Electron 官方安全建议](https://www.electronjs.org/docs/latest/tutorial/security) 中描述的渲染进程防护一致。 | 开放 | f509525e 已验证，482 px 展示开启、关闭及重连失败状态，Windows ACL 探针通过。其他平台待验 |
| 147 | W10 | P1 | 源码 | 保留已有的可信插件提示，补充来源、版本和实际运行权限。 | `docs/subsystems/plugins.md:269`、`plugins/host/plugin-manager/src/host-loader.ts:332` | 已修复并验证 | d662b1ac 可信插件按来源、修订、运行进程与窗口确认展示；中英文设置页及挂载拒绝已验证 |
| 148 | W10 | P1 | 源码 | 权限模式存在多个入口、多个决策流程 | `plugins/desktop/permissions/src/components/mode-selector.tsx:205`、`plugins/desktop/palette/src/components/command-palette.tsx:464` | 已修复并验证 | 556b9ce9 已验证，桌面 Ctrl+K 切换完全访问取消后保留模式，统一选择入口与确认 |
| 149 | W10 | P1 | 源码 | 桌面与 Web 批准同一计划后，实际执行模式可能不同 | `plugins/desktop/permissions/src/components/plan-card.tsx:69`、`apps/web/src/app.tsx:1107`、`plugins/host/permissions/src/service.ts:766` | 已修复并验证 | 556b9ce9 已验证，Host 返回拟执行模式，受上限约束时为 ask，仅允许计划时禁用批准执行 |
| 150 | W10 | P1 | 源码 | 模式尚未加载时使用全局默认值显示 | `plugins/desktop/permissions/src/components/mode-selector.tsx:160` | 已修复并验证 | 556b9ce9 已验证，模式未就绪显示未知并允许重试，加载后只展示许可选项 |
| 151 | W10 | P1 | 源码 | 权限相关数据的加载故障相互影响 | `plugins/desktop/permissions/src/index.ts:48` | 开放 | 556b9ce9 读取失败独立重试，320 px Web 模拟故障与恢复通过。多设备并发重连待验 |
| 152 | W10 | P1 | 源码 | 不同类型的高危审批确认体验不一致 | `plugins/desktop/permissions/src/components/prompt-bar.tsx:181`、`apps/web/src/components/prompts-bar.tsx:475` | 已修复并验证 | d9f7bbe9 已验证，408 px 桌面和 320 px Web 的内置与自定义 critical 均须二次确认 |
| 153 | W10 | P1 | 源码 | Web 审批内容排版可能改变用户理解 | `apps/web/src/components/prompts-bar.tsx:414` | 已修复并验证 | d9f7bbe9 已验证，Web 窄屏保留命令空白、换行与目标信息 |
| 154 | W10 | P1 | 源码 | `ask_user` 问题 ID 与选项值缺少完整一致性约束 | `plugins/host/permissions/src/ask-user.ts:14`、`plugins/host/permissions/src/service.ts:700` | 已修复并验证 | 7e39a378 已验证，问题 ID、选项或答案不匹配时拒绝并保留待答项，23 项测试通过 |
| 155 | W10 | P2 | 源码 | 审批和计划反馈缺少长度反馈 | `plugins/desktop/permissions/src/components/prompt-bar.tsx:678`、`plugins/host/permissions/src/rpc.ts:73` | 开放 | d9f7bbe9、41f0d4b2 桌面和 Web 验证 1000、4000、8000 字符上限，Android 按问题隔离输入，实机待验 |
| 156 | W10 | P2 | 源码 | 多窗口通知缺少统一决策 | `plugins/desktop/notifications/src/index.ts:125`、`apps/desktop/src/main/notifications.ts:52` | 已修复并验证 | 100e4b70、1806a8c3、37e9cf6e 已验证。Windows 改用 koffi 直调 WinRT ToastNotificationManager（显式撤销事件与 Release + 20 条上限）及 AudioContext 5 秒空闲挂起。构建版四窗 160 次真实 WinRT 通知在 cap=20 后主进程句柄 +0（Semaphore 稳态 63，0 回退警告）；双窗 10 轮响铃选举精确 10/10 零重复，主进程 67 项通过 |
| 157 | W07 | P1 | 时序或资源风险 | 首发失败后无条件清理新建会话，改为按操作回执查询。单纯断线误删未证实。 | `apps/web/src/app.tsx:976` | 已修复并验证 | 15d43e47 模拟 Web 首发回包丢失与 1011 断连，查回执未重复首发或删除。fd084296 拒收缺少轮次的成功回复，重试被拒仍保留结果未知的原操作。单纯断线误删结论收窄 |
| 158 | W05 | P1 | 源码 | 订阅结果还要等待权限、审批和队列一起返回，期间通知可能被空状态丢弃，随后到达的快照也可能覆盖新通知。优先提交订阅快照，再按序回放暂存通知。 | `apps/web/src/app.tsx:414` | 已修复并验证 | f18807f 已验证，订阅与辅助请求分离，暂存通知按订阅游标有序回放，断连后单独恢复目标会话 |
| 159 | W10 | P1 | 源码 | 调整思考强度时没有保留现有协议覆盖，可能将用户在桌面指定的协议重置。更新时传递完整模型选择元组。 | `apps/web/src/app.tsx:1363` | 已修复并验证 | 15d43e47 API 34、Web 与真实 Host 同一会话，默认 completions、显式 responses，思考强度 medium→high→low 后仍是 responses |
| 160 | W10 | P1 | 源码 | 对部分外部执行器会话展示 Host 不允许的编辑、删除或运行操作。由 Host 返回会话能力，界面解释只读原因。 | `apps/web/src/app.tsx:1191` | 已修复并验证 | 0c413ce8 已验证，真实 Host 远程外部会话允许元数据，拒绝驱动、删除、分叉、上下文操作，Web 正确切换 |
| 161 | W10 | P2 | 源码 | 会话列表没有充分遵循置顶和归档关系。不同设备上进入的默认会话可能不同。统一排序与过滤投影。 | `apps/web/src/app.tsx:191` | 已修复并验证 | b1c4b81、11a91688 置顶优先、归档折叠，桌面、Web 和 API 36 远程冷开均进入同一置顶会话 |
| 162 | W07 | P1 | 源码 | 新会话草稿主要使用全局键，切换项目和刷新容易串稿或遗失。按 Host、项目、会话、客户端维护草稿。 | `apps/web/src/app.tsx:228` | 已修复并验证 | b1c4b81 草稿按浏览器、Host 和项目隔离，离线冲突测试通过。Web 两标签同步已有会话，登出清除本地草稿和令牌 |
| 163 | W10 | P1 | 源码 | 界面没有完整利用父级权限上限，可能显示不可选择的模式。直接展示 Host 当前允许集合。 | `apps/web/src/app.tsx:668` | 已修复并验证 | 556b9ce9 已验证，Host 下发上限和可选模式，Web 模拟受限子会话仅显示 plan 与 ask |
| 164 | W05 | P1 | 源码 | 流式增量复制轮次数组和部分增长文本。长会话下增加主线程工作量。按帧合并，分离历史与活动消息。 | `apps/web/src/session-reducer.ts:300` | 已修复并验证 | f18807f 1,000 次工具增量未重绘外围。补测 240 片、16,186 字符、12 张表与 12 个代码块完整渲染，未观察到超过 50 ms 的帧 |
| 165 | W05 | P1 | 源码 | 历史渲染与输入、审批、顶部导航共享较大的更新范围。拆分状态订阅与虚拟化历史列表。 | `apps/web/src/app.tsx:1634` | 已修复并验证 | f18807f 已验证，真实 Web 前翻 30 页 900 轮，最多 15 行，锚点偏移 0 px |
| 166 | W05 | P2 | 源码 | 工具块处于折叠状态仍可能拼接完整文本。只生成预览，展开时再格式化正文。 | `apps/web/src/components/message-items.tsx:91` | 已修复并验证 | f18807f 已验证，折叠工具接收 1,000 次增量时不格式化完整正文 |
| 167 | W11 | P1 | 实测 | 320 px 没有整页横向溢出，但关键设置藏在横向滚动区 | `apps/web/src/app.tsx:1292` | 已修复并验证 | a0f8595d Chrome 320 至 1280 px 五档宽度标题和配置浮层可用。810ca396 Web 入口默认 gzip 降至 252,989 字节，普通聊天只加载入口脚本。窄屏公式和交互卡片按需加载、失败保留原文和原地重试通过 |
| 168 | W11 | P2 | 设计 | 窄屏模型控件过小 | 见工作包 | 已修复并验证 | a0f8595d 已验证，窄屏设置入口命中高度 44 px，320×320 模拟软键盘时仍可发送 |
| 169 | W11 | P1 | 源码 | 自制模态层的键盘焦点管理不完整 | `apps/web/src/app.tsx:1260`、`apps/web/src/app.tsx:1737` | 已修复并验证 | a0f8595d 已验证，10 次 Tab 保持圈焦，嵌套 Escape 及取消后回焦 |
| 170 | W11 | P2 | 源码 | 切换 Swarm 后丢失聊天阅读位置 | `apps/web/src/app.tsx:1534` | 已修复并验证 | 4841b723 已验证，200 条团队消息切换 30 次，阅读位置偏移 0 |
| 171 | W11 | P2 | 源码 | Web 的减动效支持不足 | `apps/web/src/styles.css`、`apps/web/src/app.tsx:1181` | 开放 | a0f8595d 已验证，Chrome 减动效下非必要动画时长为 0，手机浏览器待验 |
| 172 | W11 | P2 | 源码 | 选择题只依赖颜色表达部分状态 | `apps/web/src/components/prompts-bar.tsx:132`、`apps/android/app/src/main/kotlin/com/mashiro/sokami` | 已修复并验证 | a0f8595d 已验证，选择题单选、多选显示选中语义，方向键与空格可操作 |
| 173 | W12 | P1 | 源码 | 相册附图和相册扫码存在确定性的提前返回错误 | `apps/android/app/src/main/kotlin/com/mashiro/sokami/AttachmentMediaLoader.kt:62` | 已修复并验证 | fb862dd、9e8de056 已验证，相册选图和相册扫码可用。PNG 转码后文件名、JPEG 声明与实际 44,750 B 文件头尾一致 |
| 174 | W07 | P0 | 源码 | 远程新会话首发超时可能删除已经开始执行的任务 | `apps/android/app/src/main/kotlin/com/mashiro/sokami/vm/MainShellViewModel.kt:557`、`SokamiRemoteSocketClient.kt:165` | 开放 | 0119e7f、15d43e47、a516ba71、44ae2a10 API 36 回包前断流，空白页恢复、新输入和已切走页面三种情况各新增 1 个会话和 1 轮，保留新输入与新页面。2ce95a81 新稿修订、首发在途切页、跨项目回填与零会话重连接入 JVM 回归。实体机真实断网待验 |
| 175 | W07 | P0 | 源码 | 本机编辑消息和重试先物理删除历史 | `plugins/android/local-agent/src/main/kotlin/com/mashiro/sokami/localagent/LocalSessionLifecycleOps.kt:382` | 已修复并验证 | 5fc1586a API 36 SQLite v8→v9，原发、两次重试、编辑后分叉请求均 45 条，源保留三次尝试，目标仅含新输入与新回复 |
| 176 | W07 | P1 | 源码 | 编辑 Steer 气泡时可能操作错误消息 | `MessageTimeline.kt:383–408`、`LocalSessionLifecycleOps.kt:388–446` | 开放 | 1ebecb5、676e4e03 API 36 编辑中途 Steer 后分叉，保留起始消息和被拒工具，仅替换指定条目。附件读取失败保留输入，修复后只发一次。跨设备仍待复验 |
| 177 | W07 | P0 | 源码 | Android 远程草稿可能清掉桌面草稿附件 | `RemoteSessionRpcOps.kt:373–424`、`plugins/host/sessions/src/store.ts:566` | 开放 | 15d43e47、805b0d4c、a516ba71、fd084296、b65b6ab2、4a5cafca、2ce95a81 与第七轮 150 ms WAN 代理三客户端验证 `draft.conflict` 拒绝旧版清空并保留附件与批注。跨物理设备离线合并待验 |
| 178 | W07 | P1 | 源码 | 快速切换会话可能把空白草稿写回 | `MainShellViewModel.kt:365–383`、`RemoteSessionRpcOps.kt:374–424` | 已修复并验证 | 15d43e47、47397323、805b0d4c 离线重连保留附件与修订，冷分享图文与相册结果分别返回原目标。两个后端来回切换未串入旧 ID |
| 179 | W07 | P1 | 源码 | 本机排队消息缺少持久化保障 | `LocalSessionLifecycleOps.kt:121–129`、`LocalHistoryRebuilder.kt:153–158` | 已修复并验证 | 1f91e46 API 36 旧库升级，排队后强停，重启暂停且未自动重发，手动仅一次请求。530 轮、1060 条旧消息核对一致，SQLite 完整性正常 |
| 180 | W12 | P1 | 源码 | 压缩先取最近 40 条、逐条截断，再取前 16,000 字符，可能同时损失早期约束和最近结论。采用分块摘要与近期原文保留。 | `LocalTurnEngine.kt:39–108` | 已修复并验证 | a595f34 API 36 本机 500 轮分两块压缩，首块读第 1 与 257 轮，次块继承摘要并含 499，500 保留原文 |
| 181 | W12 | P1 | 源码 | 本机降级摘要推进活动上下文边界，数据库中仍有原始历史。 | `LocalSessionLifecycleOps.kt:259–282` | 已修复并验证 | a595f34 API 36 压缩中强停、length 截断均未写检查点或推进边界。成功才提交一条。未模拟物理断电 |
| 182 | W12 | P1 | 源码 | 多种协议已有内容后，即使缺少正常终态也可能在 EOF 时报告完成，异常 JSON 还可能被跳过。逐协议验证结束条件。 | `ProtocolSseParsers.kt:119–128,254–258,396–406,485–497` | 已修复并验证 | 9ae680e 已验证，四协议结束条件及缺失终态测试通过 |
| 183 | W12 | P1 | 源码 | 显式 `truncated` 可能继续作为完成结果进入后续处理。应保留部分正文并停止依赖完整结果的后续调度。 | `LocalTurnEngine.kt:506–559` | 已修复并验证 | 9ae680e 已验证，截断工具调用不再调度 |
| 184 | W12 | P1 | 源码 | 单条巨大用户输入超过预算时，只处理工具结果无法解决超限。最终请求构造前统一核对全部输入。 | `ContextCompactor.kt:79–102,142–159` | 已修复并验证 | aaf5f22 已验证，超长用户任务不会绕过最终估算预算 |
| 185 | W12 | P1 | 源码 | 上下文预算遗漏部分工具声明，检查器又将其计入。实际可发容量与展示容量不一致。使用同一套估算源。 | `LocalTurnEngine.kt:329–335` | 已修复并验证 | aaf5f22 已验证，请求和检查器计入工具声明，仍为估算 |
| 186 | W12 | P1 | 源码 | 每步读取完整历史，长任务持续重复解码。以检查点和增量事件重建上下文。 | `LocalTurnEngine.kt:314–335` | 开放 | ae23010 API 36 的 500 轮压缩后下一次请求 5 条，含摘要与第 500 轮，不含旧第 1、257、499 轮。端到端设备延迟待测 |
| 187 | W12 | P1 | 源码 | 敏感记录存在重复解密及过早读取附件的成本。只对最终使用的数据执行一次解密。 | `LocalStoreCodec.kt:307–312`、`LocalHistoryRebuilder.kt:86–110` | 已修复并验证 | ae23010 已验证，预算外图片不读盘，选中敏感记录仅解密一次 |
| 188 | W12 | P1 | 源码 | 同步阻塞网络请求依赖任务完成回调触发取消，等待首包时取消可能拖到 I/O 超时。使用可取消异步调用并在取消时立即释放请求。 | `MultiProtocolModelClient.kt:577–582` | 已修复并验证 | 51c8924 已验证，4 秒模拟阻塞中，响应头和流式正文均能在 1 秒内取消 |
| 189 | W12 | P2 | 源码 | MCP 工具发现只处理第一页，并对不完整响应的处理过于宽松。遍历分页并核对请求与响应身份。 | `OpenEcosystem.kt:405–432` | 开放 | 2d8e2048 已验证，API 34 模拟器运行 Kotlin MCP 0.16.0，完成握手、两页发现、调用。覆盖重复游标与回复身份异常，待实际外部服务 |
| 190 | W12 | P1 | 源码 | 更换 MCP 端点后，旧工具清单、凭证关联与授权生命周期需要明确拆分。新端点重新建立身份并刷新能力。 | `LocalProviderEcosystemOps.kt:257–370` | 已修复并验证 | 2d8e2048 已验证，改变端点后工具及凭据授权失效，404 不重放调用。模拟服务与隔离 Android 验证 |
| 191 | W12 | P0 | 源码 | 必填文件内容缺失时有路径使用空字符串覆盖文件。参数应在进入执行前完成严格解码，写入前保存可恢复版本。 | `WorkspaceFileOrganizer.kt:142–150,576–593` | 已修复并验证 | aee7dc7 API 36 本机 42 B 文件，模型缺少必填 content 时明确报错，已有内容保持不变 |
| 192 | W12 | P1 | 源码 | 移动列表类型错误能够被视为省略参数，进而执行自动整理。错误参数必须拒绝执行。 | `WorkspaceFileOrganizer.kt:666–680` | 已修复并验证 | aee7dc7 已验证，拒绝错误列表类型 |
| 193 | W12 | P1 | 源码 | 批量操作回滚失败缺少完整回执，撤销还可能清理用户原有空目录。记录每项原始状态和本批创建目录。 | `WorkspaceFileOrganizer.kt:226–304,407–409` | 已修复并验证 | aee7dc7 API 36 模拟器系统 SAF 仅授权专用目录。两份 34 B 文件还原哈希一致，原有空目录保留，新建目录按需清除 |
| 194 | W12 | P1 | 源码 | 部分撤销成功后未逐项持久化结果，再次重试会将已经恢复的项视作缺失。使用可继续的逐项操作日志。 | `LocalAndroidBackend.kt:745–758` | 开放 | aee7dc7 API 36 SAF 原路径有手改时跳过，移走冲突后重试成功，保留冲突内容。多项部分成功为单元验证，待物理设备 |
| 195 | W07 | P1 | 源码 | 附件写盘失败可能被忽略，后续读取返回空列表。文件与元数据必须一致提交，失败明确反馈。 | `LocalAttachmentStorage.kt:68–113` | 开放 | 1f91e46、805b0d4c 附件目录占用会报错，相机写入失败保留临时副本，仍可能被系统回收。待真实设备磁盘不足 |
| 196 | W07 | P1 | 源码 | 分叉附件复制失败时缺少明显提示。分叉前核对全部引用，失败保留原会话。 | `LocalSessionLifecycleOps.kt:195–203` | 开放 | 1f91e46、676e4e03 API 36 移走附件后提示具体文件，原输入与会话保留，补齐后一次分叉和一次请求。设备断电另验 |
| 197 | W12 | P2 | 源码 | 打开会话时为了构造已有附件的元数据仍读取完整 Base64。应直接查询元数据表。 | `LocalAttachmentStorage.kt:141–154` | 开放 | 7f603f7e 打开会话只读取附件元数据，正文延迟读取。170 项检查通过，待物理设备压力测量 |
| 198 | W12 | P1 | 源码 | 粘贴图片先读完整流后判断大小，可能造成大块内存分配。改为有界读取和解码前尺寸检查。 | `FloatingPillComposer.kt:342–405` | 开放 | fb862dd、805b0d4c、95103f88 补齐 `BoundedInputStream`（24 MiB 源流硬上限）、`OpenableColumns.SIZE` 早拒与 100 MP 解压炸弹拦截，JVM 单测验证 30 MiB 合成流超限立即中止。实体手机剪贴板峰值 RSS 待验 |
| 199 | W07 | P1 | 源码 | 客户端允许的原图尺寸与远程 4 MiB 单帧限制不匹配。约 3 MiB 原件经 Base64 和 JSON 封装即可超过上限。改为分块上传或按最终编码大小预检。 | `RemoteTurnAndSwarmRpcOps.kt:50–59`、`remote/service.ts:73` | 已修复并验证 | 7f5b12e5 已验证，320 px Web 与回环服务上传 2.5 MiB，27 片，单请求最大 131,223 B，取消后重传只生成一个资源。Android 远程模拟请求通过 |
| 200 | W08 | P1 | 源码 | 256 KiB 附近的引用文件截断后加上标记，整体长度可能再次超标，最终被调用方丢弃。截断时预留标记空间，并展示引用结果。 | `LocalWorkspaceReader.kt:63–89` | 已修复并验证 | 7f603f7e 已验证，256 KiB 引用预算内保留截断标记和 UTF-8 边界 |
| 201 | W08 | P2 | 源码 | 本地文件引用候选存在深度、目录数和文件数量上限。大型工程深层文件不容易找到。提供按查询的分页检索。 | `MainShellViewModel.kt:309–324` | 已修复并验证 | 110c49b2 已验证，本机按查询分批分页，515 个文件无重复，能找到第 45 个目录下深度 6 的文件 |
| 202 | W12 | P2 | 设计 | 相机入口采用缩略图返回方式，代码截图和文档图片容易损失细节。改用原图 URI。[官方 TakePicturePreview 说明](https://developer.android.com/reference/androidx/activity/result/contract/ActivityResultContracts.TakePicturePreview) | `MainActivity.kt:80–83` | 开放 | fb862dd API 36 模拟器原图拍摄后 capture 图片回填且临时相机目录清空，待实体设备 |
| 203 | W06 | P1 | 设计 | 本机 PDF 主要传递文件占位信息，文本附件只处理有限前缀。发送前展示模型实际读取范围，并提供文档提取能力。 | `ProtocolRequestBuilder.kt:601–629` | 开放 | 按产品决定仅展示实际读取范围，7f603f7e 验证 PDF 元数据和 64 KiB 文本上限，中文样本读取 65,535 B。待真机复测 |
| 204 | W07 | P2 | 源码 | 纯附件消息可能被统一标记为图片，文件类型和展示语义不准确。按实际 MIME 和附件类型显示。 | `LocalAndroidBackend.kt:640` | 已修复并验证 | 7f603f7e、9e8de056 API 36 纯 TXT、相册图发送后重开仍区分文件名与 MIME，回环模型收到实际 image_url |
| 205 | W10 | P1 | 源码 | 切换会话后权限状态可能仍属于上一个会话 | `RemoteSessionRpcOps.kt:70–85`、`RemoteSessionSynchronizer.kt:389–446` | 已修复并验证 | 5a07cb58 已验证，未知模式禁发但可阅读，重试仅查权限，迟到的旧权限响应不能覆盖新通知 |
| 206 | W05 | P1 | 源码 | 合并流式增量时存在重试丢字风险 | `RemoteNotificationHandler.kt:247–274`、`RemoteDeltaCoalescer.kt:49–67` | 已修复并验证 | df7b738、f18807f 已验证，固定合流批次并按订阅水位消重，未将原始事件跳号当丢包 |
| 207 | W05 | P1 | 源码 | 订阅期间缓存溢出后缺少强制修复 | `RemoteNotificationHandler.kt:226–238` | 已修复并验证 | df7b738、f18807f 已验证，模拟服务 257 项溢出、跨代快照、过期分片和重同步 |
| 208 | W12 | P1 | 源码 | 删除会话后离线缓存可能仍然存在 | `RemoteNotificationHandler.kt:50–110`、`RemoteOfflineCache.kt:336–402` | 已修复并验证 | df7b738 API 36 模拟器离线升级远程缓存 v1→v2，有效项保留正文，归档仅留摘要，删除项不再出现，完整性检查通过 |
| 209 | W12 | P1 | 源码 | 远程全文搜索主要依赖本机缓存 | `RemoteSessionRpcOps.kt:253–310` | 开放 | 051b063、077366e4 API 36 连接真实 Host 直达 4,300 轮历史中的指定回答，支持前翻后翻和返回最新，待实体设备 |
| 210 | W12 | P2 | 源码 | 本机搜索排序晚于结果截取 | `SqliteSessionStoreOps.kt:97–165` | 已修复并验证 | 0e1fedd API 36 本机 530 轮排序已验。fe641ba2 修复标点误中占满前页。抽取实际 SQL 在 FTS4、FTS5 各验 14 组消息、2 组会话，归档、排序、标题去重和字面匹配通过。API 36 原生 SQLite 3.44.3 FTS4 同查询通过，两组各 60 个较新干扰项均未挤掉精确结果 |
| 211 | W12 | P1 | 源码 | 离线缓存防抖没有消除主要计算量 | `RemoteNotificationHandler.kt:286–303`、`RemoteOfflineCache.kt:89–121` | 已修复并验证 | df7b738、95103f88 已验证。`RemoteOfflineCacheCodec` 新增零分配 `utf8ByteLength` 与增量脱敏直出路径，避免每次落盘对 1.4 MiB 全量做 8 轮正则与二次拷贝。JVM 基准 843 KiB（250→310 轮）连续 60 次实时合流共 357 ms（约 5.95 ms/次），密钥脱敏与超限截断重置 seq=0 通过 |
| 212 | W12 | P1 | 源码 | 跨轮次同一路径的改动被铺平后使用相同 LazyColumn key，同时布局时存在重复键异常风险。按轮次分组并使用 `turnId + path`。[Compose 列表键规范](https://developer.android.com/develop/ui/compose/lists) | `SessionWorkbenchSheet.kt:1057`、`RemoteProtocolCodec.kt:755–777` | 已修复并验证 | 7ec0998 API 36 模拟器联真实 Host，128 轮 197 条改动含重复路径，36 次快速滑动到最早轮次，无重复键异常 |
| 213 | W12 | P2 | 源码 | 解析改动时丢失已恢复、可恢复、二进制或粗粒度状态，部分尾部空格被删。应保留结构化 Diff 和原始行内容。 | `RemoteProtocolCodec.kt:755–802` | 已修复并验证 | 7ec0998 API 36 实测 2,002 行补丁和 3 行文件头，显示二进制、恢复与粗粒度状态，64 次滑动到新增第 914 行，RPC 保留双空格 |
| 214 | W12 | P2 | 源码 | 简单前缀判断可能把实际代码行误认为 Diff 文件头。按统一 Diff 语法解析。 | `ExpressiveMarkdown.kt:1171–1172` | 已修复并验证 | 7ec0998 已验证，hunk 内类似文件头的行按补丁范围解析 |
| 215 | W12 | P1 | 源码 | 每批流式更新复制轮次、条目与增长文本，长消息出现重复分配。使用持久化集合与增量尾块。 | `SessionReducer.kt:238–288` | 开放 | ed846f8c JVM 10,000 轮下归约到分段 P95 2.35→0.081 ms，线程分配中位 4,570,752→8,672 B，真机待验 |
| 216 | W12 | P1 | 源码 | 已有增量缓存仍存在完整索引重建。将已完成历史与活动尾部单独管理。 | `TimelineGrouping.kt:334–345` | 开放 | ed846f8c 历史持久化集合和活动尾部分开复用，已测 10,000 轮、2,048 段文本，待物理设备复测 |
| 217 | W12 | P1 | 源码 | 长 Markdown 流式输入会反复全文分段，大表格与大型 Diff 仍整体布局。按不可变块缓存并对长内容分段绘制。 | `ExpressiveMarkdown.kt:372–423,544–564` | 开放 | ed846f8c API 36 模拟器验证 500 行表格末列与 1,001 行差异滚动，尚无真机帧时间 |
| 218 | W12 | P1 | 源码 | 切换会话后阅读位置不稳定，后台新轮次可能强制追底。按会话保存消息锚点。 | `MessageTimeline.kt:183–245` | 开放 | ae674eba、077366e4 500 与 20 轮切换和横竖屏坐标已核对。4,300 轮远端定位后切会话再返回保留 y=460，低内存待验 |
| 219 | W12 | P2 | 源码 | 搜索定位到整轮开头，流式更新可能重复启动滚动动画。按命中条目与字符位置定位。 | `MessageTimeline.kt:323–330` | 开放 | f18807f、ae674eba、077366e4、51a29eea、95103f88 已补齐 `SearchHit.query`、用户/Markdown/代码块字符级高亮、折叠自动展开与长消息字符位置滚动偏移（JVM 264 项及 Debug APK 通过），真机交互待验 |
| 220 | W10 | P2 | 源码 | 本机和远程归档后的列表表现不同，远程归档后缺少稳定的恢复入口。统一归档页与恢复操作。 | `SessionDrawer.kt:160–176` | 已修复并验证 | 87fb3441 已验证，归档后保留列表和恢复入口并清除离线正文，全归档可恢复，不自动选中归档会话 |
| 221 | W10 | P1 | 源码 | 审批出现时全局停止入口可能消失，且只展示有限的工具信息。急停应始终可达，审批必须展示后端、会话和目标。 | `FloatingControlOverlayService.kt:338–385` | 已修复并验证 | d4ac8c5、77994b4b API 36 展开软键盘时拒绝、仅允许一次、停止均可见，审查期间停止保住原文件 |
| 222 | W10 | P1 | 源码 | 全部停止对离线、超时和部分失败缺少逐任务提示。保留未确认状态并提供重试。 | `RemoteTurnAndSwarmRpcOps.kt:291–329` | 已修复并验证 | 57db4f38 已验证，本机等待退出，远程逐轮区分离线、超时、拒绝、已结束、退出与未确认。范围为按下时客户端已知任务 |
| 223 | W10 | P1 | 源码 | 远程端展示部分 Host 实际拒绝的权限模式，草稿和已有会话的表现又不同。根据真实后端能力决定可选项。 | `FloatingPillComposer.kt:966–1003` | 开放 | 556b9ce9 远程建立与既有会话均按 Host 返回集合选模式，Android 单测通过，真机待验 |
| 224 | W10 | P1 | 源码 | 审批信息没有完整展示危险原因、域名、MCP 服务和实际说明，部分决策在远程不可用。复用 Host 提供的结构化审批能力与本地化原因。 | `ExpressiveOverlays.kt:449–581` | 开放 | d4ac8c5、77994b4b、1a333408、51a29eea API 36 运行中审批带双附件，四次旋转均响应，横屏重开键盘，滚动可读命令、审批及停止。实际拒绝后 Host 待审批归零。多来源 MCP 与真机待验 |
| 225 | W10 | P1 | 设计 | 本机自动审查和工作区自动的实际判定没有体现用户预期的区别。能力尚未区分时应明确展示实际模式。 | `LocalToolExecutor.kt:368` | 已修复并验证 | 58d5fe5 独立 Guardian 回环请求及 SQLite 审查明细已验。API 36 公网模型下未置顶记忆删除自动放行。报告中的主轮 TTFT 不作为审查用量证据 |
| 226 | W10 | P2 | 源码 | 本机失败或中断也可能发送完成提醒，远程完成通知路径又不完整。按真实终态统一通知。 | `SokamiApplication.kt:259–313` | 开放 | 7c643ed、f75ea8a1 API 36 成功与截断分别通知完成和失败，前台空闲不再误报执行中，重启中断显示本机来源。跨机通知待验 |
| 227 | W13 | P1 | 源码 | 多窗口热重载缺少全体确认 | `plugins/host/plugin-manager/src/service.ts:1791`、`plugins/host/plugin-manager/src/service.ts:1909` | 已修复并验证 | d662b1ac 已验证，三个 Electron 窗口和 Host 经历一窗拒绝后同步回滚，再次全员确认方提交，部署代次递增 |
| 228 | W13 | P1 | 时序或资源风险 | 热重载的同进程模块长期驻留问题 | `plugins/host/plugin-manager/src/host-loader.ts:332` | 已修复并验证 | d662b1ac、82faaa6c、5e268bab 已验修订预算与重启。无界面重载 40 次私有内存增量 276.13→9.29 MiB。1806a8c3 打包版四窗 10 次全确认，空闲 30 秒 Host 129.28→126.12 MiB，编译进程无残留。长时资源验收见 #285 |
| 229 | W13 | P2 | 源码 | 预编译检查与文档声称的类型检查不一致 | `plugins/host/plugin-manager/src/compiler.ts:349`、`docs/subsystems/plugins.md:275` | 已修复并验证 | d662b1ac 已验证，故意的 TS 类型错误可通过打包，预检明确未类型检查、未实际挂载 |
| 230 | W13 | P2 | 设计 | 项目过度依赖跨插件的隐式调用时序 | `extensions/schedules/src/host.ts` | 已修复并验证 | d662b1ac、9c710805 三扩展启动及首包通过。fd084296 逐个重载与启停通过。本轮在投递待重试时按相反顺序停用、启用并重启完整 Host，三个扩展均恢复，任务未重复 |
| 231 | W13 | P1 | 源码 | 等待任务超时只结束等待，实际会话仍可能运行，锁却释放，下次触发可能重复执行。超时后协调取消并确认任务终态。 | `extensions/schedules/src` 270–275、348、418–442 | 已修复并验证 | 7c983476、472da39e 实际回环超时约 5,024 ms，确认退出后释放执行槽。重启回读为 schedule_timeout。后续人工请求未被旧任务误停，普通 RPC 不能指定中断来源 |
| 232 | W13 | P1 | 源码 | 下一触发时间主要在任务结束时推进，崩溃重启后同一时间槽可能重新执行。持久化唯一触发时间槽和执行身份。 | `extensions/schedules/src` 194–202、441–442 | 已修复并验证 | 7c983476 已验证，三次独立 Host 启动、流式阶段强制中止，保留一条未确认运行且未重复请求 |
| 233 | W13 | P1 | 源码 | 先加入运行集合，再在 try 外插入数据库记录。插入失败可能永久留下运行锁。将操作纳入统一的失败清理。 | `extensions/schedules/src` 317–320 | 已修复并验证 | 7c983476 已验证，数据库插入失败不遗留内存锁，旧库迁移和跨插件重载覆盖 |
| 234 | W13 | P1 | 源码 | Webhook 投递失败会覆盖已经成功完成的 Agent 任务状态和摘要。分离执行状态与通知投递状态。 | `extensions/schedules/src` 378–420 | 开放 | 7c983476 原交接调用不存在的 create。本轮用 upsert 和完整 Host，模拟 503 后重启，分别验证暂停取消和重试 204。同一运行只有一条完成记录，摘要不变。公网待验 |
| 235 | W13 | P2 | 设计 | 使用完成时间计算下一次触发，长任务期间错过的周期缺少明确处理策略。提供跳过、合并、补跑等可见策略。 | `extensions/schedules/src` 426–442 | 按产品决定调整 | 7c983476 已按产品决定验证，错过三个周期只补最近一槽，手动运行不消耗定时槽，保留 DST |
| 236 | W13 | P2 | 源码 | 关于重试的说明与实际调度路径不完全一致。明确区分任务重新执行、Webhook 重试与下一正常周期。 | `extensions/schedules/src` README 第 10 行附近 | 已修复并验证 | 7c983476 已验证，执行历史与投递重试分离，隔离 Electron 中英界面检查通过 |
| 237 | W13 | P1 | 源码 | 部分接收确认进度早于消息可靠落库。进程中断时可能丢失已经确认的消息。先写持久化收件箱。 | `extensions/channels/src` drivers 1134–1159 | 开放 | df620d65 已验证，本机模拟渠道收件后、派发前重启，再投相同消息，只有一次模型运行和一份回执。待真实 IM |
| 238 | W13 | P1 | 源码 | 已有轮次运行时直接启动下一轮，失败后主要写日志，用户收不到明确处理结果。按会话排队并返回接收回执。 | `extensions/channels/src` host 396–407、455–475 | 已修复并验证 | df620d65 已验证，忙会话可靠排队，同会话两个不同发件人分成两轮 |
| 239 | W13 | P1 | 源码 | 群聊短时间聚合可能把不同发送者的内容合并，再使用最后一人的身份。按发送者、会话以及回复上下文聚合。 | `extensions/channels/src` host 455–475、585–595 | 已修复并验证 | df620d65 已验证，模拟 Discord 3 条含 1 次重复，去重后两发件人未混合 |
| 240 | W13 | P1 | 源码 | 修改频道所属项目或权限后，旧绑定会话可能继续使用原配置。修改时明确重新绑定或同步更新已有会话。 | `extensions/channels/src` host 361–378、805–830 | 已修复并验证 | df620d65 已验证，项目或权限变化使原渠道绑定失效，插件聚焦检查通过 |
| 241 | W13 | P1 | 源码 | 禁用渠道后，已经进入内存合并队列的消息可能继续处理。引入配置代次并取消待派发项。 | `extensions/channels/src` host 391–407、606–614 | 已修复并验证 | df620d65 已验证，禁用或换代取消未派发消息，覆盖收件后的状态变化 |
| 242 | W13 | P2 | 源码 | 等待轮次超时与实际运行任务分离，可能出现渠道提示失败而后台继续执行。区分等待超时和任务失败。 | `extensions/channels/src` host 329–348 | 开放 | df620d65 等待超时、轮次失败、回复投递分开记录。待公网渠道与长任务实测 |
| 243 | W13 | P1 | 源码 | 适配器安装成功不代表可执行入口存在 | `extensions/acp/src/host.ts:1578` | 已修复并验证 | 1a6838b6 已验证，模拟包管理器退出 0 但无可执行入口时安装失败，安装不执行适配器，首次启动再握手 |
| 244 | W13 | P2 | 源码 | ACP 安装流程夹杂硬编码中文 | `extensions/acp/src/host.ts:1436`、`extensions/acp/src/host.ts:1542` | 开放 | 1a6838b6、4ef1ed77、fd2a212f、bdb12efd 消除便携交接硬编码中文并本地化内置扩展设置页文案，ACP 12 项与全仓双语巡检 0 中文泄漏。真实上游 npm 安装进度待验 |
| 245 | W09 | P1 | 时序或资源风险 | 浏览器标签列表请求缺少完整的版本协调 | `plugins/desktop/browser/src/index.ts:211` | 已修复并验证 | fbf76214 已验证，双窗切换、逆序响应与列表失败重试，导航代次约束结果 |
| 246 | W09 | P2 | 源码 | 浏览器诊断刷新失败没有明确错误状态 | `plugins/desktop/browser/src/index.ts:224` | 已修复并验证 | fbf76214 已验证，注入诊断错误可见且可重试，旧日志禁止引用 |
| 247 | W09 | P2 | 时序或资源风险 | 浏览器遮挡截图的生命周期需要绑定导航代次 | `plugins/desktop/browser/src/store.ts:49`、`plugins/desktop/browser/src/components/browser-panel-tab.tsx:181` | 已修复并验证 | fbf76214 已验证，同网址重载旧图立即失效，30 次取帧均有图，原生捕获路径 P95 25 ms |
| 248 | W09 | P2 | 设计 | 工作台中不同信息层级使用类似的视觉容器 | 见工作包 | 已修复并验证 | 720980f9、f08cc53a、fd084296、bdb12efd 已验证。构建版 12 组深浅/中英/视口矩阵实测失败错误卡片、代码块、输入状态托盘与 17 个设置页视觉层级清晰、零溢出 |
| 249 | W09 | P2 | 设计 | 设置结构的分组范围过宽 | 见工作包 | 已修复并验证 | 64d84fb9 已验证，中文多词搜索定位终端设置，取消保留编辑。英文 720×480 首次 Esc 清空、再次关闭 |
| 250 | W09 | P1 | 源码 | 快捷键处理排除 Meta，macOS 无法完整使用 Cmd，与编辑器的 Mod 快捷键不一致。建立跨平台主修饰键抽象。 | `plugins/desktop/commands/src/keys.ts:139` | 开放 | e6dbcebf Windows Ctrl 与模拟 MacIntel 的 Cmd、键帽和菜单通过，待 macOS 实机 |
| 251 | W09 | P2 | 源码 | 命令面板首字符检索可能挂载大量会话，长列表缺少可见范围限制。使用索引和虚拟列表。 | `plugins/desktop/palette/src/components/command-palette.tsx:379` | 已修复并验证 | 9864e6d5 已验证，10,001 候选挂载 17 行，30 次查询 P95 29.3 ms，End、上键与 Home 正常 |
| 252 | W09 | P2 | 源码 | 同名会话缺少项目或工作树标识，同名模型缺少服务商上下文。右侧显示来源和可区分信息。 | 同上 | 已修复并验证 | 9864e6d5 已验证，同名会话与模型分别显示路径和服务商来源 |
| 253 | W09 | P1 | 源码 | 选择当前模型仍可能触发重新设置、改变关闭的思考强度或丢失协议覆盖。与标准模型选择器共用同一操作。 | `plugins/desktop/palette/src/components/command-palette.tsx:402` | 已修复并验证 | fcbdeec2 已验证，命令与标准选择器共用操作，Electron 切换模型与思考强度未丢失协议 |
| 254 | W09 | P1 | 源码 | 模型、协议和思考强度通过多次异步写入更新默认值，断线或多窗口操作可能形成不匹配组合。一次提交完整选择。 | `plugins/desktop/models/src/model.ts:340` | 已修复并验证 | 224d292a 已验证，SQLite 第二个键写失败时全部回滚，两窗并发更新及重启均读取完整组合 |
| 255 | W09 | P2 | 源码 | 文件引用拼装固定中文，英文界面也可能向模型发送中文说明。使用当前语言生成用户可见的引用文本。 | `plugins/desktop/files/src/types.ts:67` | 已修复并验证 | 6df1b081 已验证，文件引用使用当前语言，代码围栏与内容分离，覆盖运行时切换 |
| 256 | W09 | P2 | 源码 | 改动批注引用存在相同语言问题。统一引用格式化服务。 | `plugins/desktop/changes/src/store.ts:59` | 已修复并验证 | 6df1b081 已验证，批注与文件引用共用格式化及语言选择 |
| 257 | W09 | P2 | 源码 | 诊断发送说明固定中文。运行时语言切换后应同步使用当前词典。 | `plugins/desktop/diagnostics/src/helpers.ts:54` | 已修复并验证 | 6df1b081 已验证，诊断引用按当前语言生成说明及省略数 |
| 258 | W09 | P2 | 实测 | 中文界面直接出现 `[attach failed]` 原始错误，本次已实测。用户描述和底层错误详情分层展示。 | `plugins/desktop/terminal/src/components/xterm-surface.tsx:260` | 已修复并验证 | 3b350cc1 已验证，隔离 Electron 注入列表、附着错误，原始错误仅展开详情显示，中英文重连均恢复真实 CMD |
| 259 | W09 | P2 | 实测 | 中文保存失败直接展示 `Invalid params`，无法指导恢复，本次已实测。映射为操作相关错误并提供具体下一步。 | `plugins/desktop/files/src/components/code-editor-tab.tsx:403` | 已修复并验证 | ef256c20 已验证，中文保存错误区分参数与占用，技术详情可展开。Win32 实际锁定保留脏状态，解锁重试成功 |
| 260 | W12 | P2 | 源码 | Android MCP 客户端自报 `0.2.0`，应用版本为 `0.1.0`。所有协议版本展示应由构建信息统一提供。 | `OpenEcosystem.kt:387` | 已修复并验证 | 0d7b8c2 已验证，Android 使用 BuildConfig，Web 取包版本，Node 浏览器条件握手协议 1、客户端 0.1.0 |
| 261 | W09 | P2 | 设计 | 双语覆盖统计不能说明实际交互已经完成本地化 | 见工作包 | 已修复并验证 | ebbea54f、410c5027、adf4a709、fd2a212f、bdb12efd 已验证。消除 ACP 便携交接与内置扩展设置页最后两处中文混显，全仓扫描 0 无标签图标按钮；构建版 12 组工作台含错误态与全部 17 个设置页在 en-US 下 0 中文泄漏、0 原始键名、0 无标签按钮 |
| 262 | W09 | P2 | 设计 | 过小的图标与仅悬停发现的操作增加学习成本 | 见工作包 | 已修复并验证 | 3b350cc1、1cdf8886、f08cc53a、366c5cbf 键盘与焦点检查通过。b65b6ab2 新包统一、分栏按钮各 56×24 px，Git 标签高 25 px，面板标签 28 px，追踪按钮 24 px |
| 263 | W09 | P2 | 设计 | 窗口活动状态与编辑焦点缺少足够明显的视觉区别 | 见工作包 | 已修复并验证 | cde5d14d 已验证，双窗口四区域区分活动焦点，720×480 快速打开连续 6 次保持输入焦点 |
| 264 | W02 | P0 | 源码 | 普通非空目录可以被切换为应用数据目录，后续清理具有误删风险 | `apps/desktop/src/main/home-migration.ts:134` | 已修复并验证 | 61305c7 已验证，非空父目录改用专属子目录，普通文件内容保持不变 |
| 265 | W02 | P0 | 源码 | 迁移完成前的验证不足以支持立即删除旧数据 | `apps/desktop/src/main/home-migration.ts:220` | 开放 | 1ddfbbac、7097c7d3、f4fa1226、878b7490、237a257c 新包隔离迁移后可实际鉴权并读回附件，拒绝路径保留旧根及无关文件。干净系统安装与升级待验 |
| 266 | W02 | P1 | 源码 | 迁移提交中间失败可能留下无法直接重试的目录 | `apps/desktop/src/main/home-migration.ts:238` | 已修复并验证 | 7097c7d3 已验证，复制核验后、目录发布后和切换前终止，均可同目录重试。候选被外部写入时保留并提示 |
| 267 | W02 | P1 | 源码 | Windows 目录链接迁移可能继续指向旧位置 | `apps/desktop/src/main/home-migration.ts:150` | 已修复并验证 | 7097c7d3 已验证，Windows 内部与外部目录联接经过迁移、删除源和再次启动均指向正确位置 |
| 268 | W02 | P2 | 源码 | 旧目录清理失败缺少可见结果 | `apps/desktop/src/main/index.ts:855` | 开放 | 7097c7d3 真实只读占用、清理中途强退均提示两处目录并保留残余数据，中文错误文本已测。系统弹窗待目检 |
| 269 | W14 | P1 | 实测 | 现有解包版启动记录了 Windows 运行目录权限警告 | `apps/desktop/src/main/index.ts:388` | 已修复并验证 | ab71de32 原解包版与 ZIP 无漫游目录时启动失败。fd084296 解包版、绿色 ZIP、单文件便携版均建库，日志未命中 error、EACCES 或 EPERM。便携版退出及安装版另见 #275 |
| 270 | W14 | P1 | 源码 | 更新签名能力存在配置和实际发布状态的区别 | `apps/desktop/src/main/updater.ts:938`、`apps/desktop/packaging/package.ts:235` | 开放 | c74e601 本地临时密钥与更新器测试通过，无正式证书和自动更新验收 |
| 271 | W02 | P1 | 源码 | 更新安装没有统一纳入未保存文档退出协议 | `apps/desktop/src/main/index.ts:476`、`apps/desktop/src/main/index.ts:1032` | 开放 | 346990a、fd2a212f 将 `documents.prepare()` 脏文档确认前置至 `onLaunchInstaller` 与 `forceQuitting` 置位之前，补测取消退出后状态保持 `"ready"` 可重试。真实 NSIS 安装升级待验 |
| 272 | W14 | P2 | 源码 | 跨平台更新仍主要围绕 Windows 安装包设计 | `apps/desktop/src/main/updater.ts:1012` | 开放 | c74e601 已区分安装格式与平台架构，待 macOS、Linux 实机 |
| 273 | W14 | P2 | 源码 | 生成更新清单时整份安装包读入内存 | `apps/desktop/packaging/package.ts:218` | 已修复并验证 | c74e601 已验证，清单流式哈希与 142,386,428 字节旧安装包一致 |
| 274 | W14 | P1 | 源码 | Android 未签名产物也可以进入发布草稿 | `.github/workflows/release.yml:352`、`.github/workflows/release.yml:382` | 开放 | c74e601 发布草稿排除未签名包。已核对交接 APK 哈希，验收报告记录本地 v3 签名。正式身份、签名升级和渠道演练待验 |
| 275 | W14 | P2 | 设计 | 构建成功与安装后的可用性没有统一验证闭环 | `.github/workflows/ci.yml`、`.github/workflows/release.yml` | 开放 | c74e601、f4fa1226、b65b6ab2 便携版和绿色 ZIP 对实际工作台窗口发出关闭请求后分别在 943、1,094 ms 内进程清零。NSIS 干净系统安装、签名升级和卸载待验 |
| 276 | W04 | P2 | 源码 | 无界面 Host 的关闭结果不够精确 | `apps/host/src/headless.ts:353` | 已修复并验证 | fd939e5 验证关闭超时、断连与完成，9c710805 等待扩展及监听就绪，30 次首包均成功，覆盖监听阶段超时 |
| 277 | W04 | P2 | 源码 | 无界面 Host 的 ready 状态与远程可用状态分离不足 | `apps/host/src/headless.ts:588` | 已修复并验证 | fd939e5 已验证，真实 CLI 端口占用不误报就绪，关闭远程时配对退出 1，释放端口后可用 |
| 278 | W09 | 方向 | 设计 | 保留对话主区，文件和 Diff 支持临时放大。 | 见工作包 | 按产品决定调整 | 98f4049 文件视图放大恢复已验。补测 Git Diff 宽度 480→1,106→480 px，滚动位置保持 383 px。保留对话主区 |
| 279 | W13 | 方向 | 设计 | “万物皆插件”需要明确不可拆散的业务一致性边界 | 见工作包 | 已修复并验证 | d662b1ac 插件子系统文档明确所有者与跨插件确认边界。工作流逐项验收，其他领域见对应条目 |
| 280 | W05 | 方向 | 设计 | 事件溯源应该演进为事件日志加持久化投影 | 见工作包 | 开放 | f18807f、2c1eadca 会话投影与逐会话检索水位已验证，空会话不触发反复回填。上下文及任务整体治理仍开放 |
| 281 | W10 | 方向 | 设计 | 跨端应该共享行为契约 | 见工作包 | 开放 | 556b9ce9、0c413ce8 Host 统一权限与外部执行器动作。a516ba71、fd084296 统一发送确认、未知回执和重试处理。跨设备真实审批及离线恢复仍开放 |
| 282 | W04 | 方向 | 设计 | “停止”必须是系统级一致性能力 | 见工作包 | 开放 | 4d387d2e、97155e09、78fc5b36 与第七轮真实模型流式中断实测（`turn/interrupt` 7 ms 终态 `interrupted`）。跨设备任务树仍开放 |
| 283 | W01 | 方向 | 设计 | Agent 工作区应该具备可验证的文件来源 | 见工作包 | 已修复并验证 | f83f8907 多轮连续写入核对版本链。真实并发会话中无逐文件回执的 Shell 标未知，内置文件工具独立撤销 |
| 284 | W15 | 方向 | 设计 | 需要真正的任务调度与资源治理 | 见工作包 | 已修复并验证 | 6db73059、719c56c8、5e268bab、37e9cf6e、da4ac273 已验证。引入跨服务前台优先调度器 `ctx.platform.scheduler`（接入 `rpc`、`search`、`memory`、`resources`）并根治 WinRT 通知泄漏。324 份文档并发重建期间前台 P95：`session/readPage` 0.32 ms、`workspace/readFile` 1.27 ms、`search/sessionMessages` 0.88 ms |
| 285 | W15 | 方向 | 设计 | 应统一建立性能预算 | 见工作包 | 已修复并验证 | 82faaa6c、c6b17495、5e268bab、37e9cf6e、2daa682b、da4ac273、bdb12efd 已验证。全链路性能预算达标并完成 4 窗 240.01 分钟无人值守长测（51 份官方脚本采样，470 轮+470 WinRT 通知+47 UI HMR+47 搜索+7 UI 重建，0 错误、0 WinRT 回退警告）；第 65–240 分钟 4 渲染进程句柄锁定 [423,417,417,423] 零漂移，Host 稳态 362 句柄、主进程 1,226→1,214 句柄，整树总私有内存 1,133.23→881.15 MiB，退出码 0、0 存活进程、WAL 归零且编译修订仅留 2 版 |
| 286 | W16 | P1 | 设计 | `STATUS.md` 对项目完成度的表述明显强于当前证据 | `docs/STATUS.md` | 已修复并验证 | f52d939e 已按证据改写状态页，区分已测、未达标及实机缺口，随整改继续更新 |
| 287 | W16 | P2 | 设计 | 安全文档已经不能作为可靠的统一入口 | 见工作包 | 已修复并验证 | 3fe12ad4 已核实，安全文档区分入口、平台、执行环境与可信边界 |
| 288 | W16 | P2 | 设计 | 模型“凭证池”表述与实际模型服务结构不一致 | `docs/STATUS.md:15`、`plugins/host/models/src/store.ts:65` | 已修复并验证 | 3fe12ad4 已核实，按当前每服务一份凭据修正文档和状态说明 |
| 289 | W16 | P2 | 设计 | 设置插件 README 仍然描述已经替换的导航方式 | `plugins/desktop/settings/README.md:235` | 已修复并验证 | 594529f4 已核实，文档改用 settings.open 弹窗入口 |
| 290 | W16 | P2 | 设计 | Android 架构统计已经漂移 | `docs/architecture.md:265` | 已修复并验证 | 594529f4 已核实，平台与版本从实际 Gradle 配置及构建信息读取，不再维护重复统计 |
| 291 | W16 | P2 | 设计 | 测试与 CI 描述缺少当前工作流的准确解释 | `docs/testing.md`、`.github/workflows/ci.yml` | 已修复并验证 | 594529f4 已核实，按工作流区分本地检查、PR、主分支与手工验收 |
| 292 | W16 | P2 | 设计 | 根 AGENTS 的“终态直达”容易激励过早宣告完成 | `AGENTS.md` | 按产品决定调整 | 06304eda 按产品决定调整，以可复核验收条件定义完成 |
| 293 | W16 | P2 | 设计 | 强制所有重大工作先扫 GitHub 排名，适用范围过宽 | 见工作包 | 按产品决定调整 | 06304eda、6c31708f 普通故障先复现。取舍不明先对照 Codex、DSH、Pi，再对照其他项目。核对本地版本及许可，登记新增决策依据 |
| 294 | W16 | P2 | 设计 | 过度强调组件来源可能牺牲高密度 IDE 体验 | 见工作包 | 按产品决定调整 | 06304eda 按产品决定调整，优先官方组件并允许专业编辑器、Diff 和虚拟列表底座 |
| 295 | W16 | P3 | 设计 | 文档内容组织存在大量历史决策和当前契约混杂 | 见工作包 | 已修复并验证 | 06304eda、594529f4、9948b9ac、48e00ef8、44a9ca0c、49f79550、0178adef 与第七轮全量复核全部子系统及开发长文（`protocol.md`、`desktop-gui.md`、`models.md`、`development.md` 补全全部 24 个 Host RPC 域与 17 个设置页插槽、清除旧阶段措辞与过时端口描述），`check-docs.py` 0 失败 |

## 复核说明

| 原编号 | 复核结论 |
|---|---|
| 3 | 已有实测足以确认大文件树与严重渲染阻塞相关，具体 React 提交、样式计算和布局成本需要实施时分别测量。 |
| 5–6 | 16 MiB 限制针对待发送缓冲与当前响应的合计大小。远程断连已复现，持续重连属于条件性风险。 |
| 13 | 已确认脏编辑器所在窗口可以直接关闭，源码确认编辑缓冲只驻留内存，重启恢复需要补充验证。 |
| 16 | 现有布局已经计算剩余宽度。缺陷在于最小尺寸设置和布局切换条件不足，没有考虑内容实际高度。 |
| 28–29 | 文件权限丢失涉及具有非默认权限的文件。Windows 数据丢失风险集中于占用回退后再发生写入异常的路径。 |
| **46** | **撤回。** 控件原文明确表示显示或隐藏 `.git` 目录，实际行为符合现有契约。仅允许改清楚内部字段命名。 |
| 47 | 文件树、快速打开和 `@` 引用允许使用不同的过滤规则，共享文件身份、底层索引和失效机制。 |
| 52 | 工作树继承信息仍存在于事件记录，丢失发生在 SQLite 摘要投影。因此已有记录具备部分可修复条件。 |
| 55 | 普通分叉脱离工作树是原有产品决策。本次按新决定调整为默认沿用原工作树。 |
| 57 | 大规模 Git 对象查询次数是源码估算，实施时加入实际进程数和耗时测量。 |
| 65 | 文件被误判为新增主要发生于未暂存差异为空、目标文件仍然存在的情况。 |
| 74–75 | 诊断工具的非零退出码可能表示发现问题。现有诊断引用已有部分省略提示，需进一步统一实际覆盖范围和按钮文案。 |
| 83 | 固定长度截断集中在序列化压缩路径，普通前缀回放路径另有处理。 |
| 87–89 | 属于使用量和时间统计口径问题。分叉复制历史不等于发生重复计费，TTFT 当前定义明确指向最终请求尝试。 |
| 90–93 | 完整工具输出依赖索引的现象具有限定条件。普通搜索重建不会直接清空全部工具正文，索引损坏或丢失仍有恢复问题。 |
| 95 | 远程 embedding 默认关闭。启用后存在补建范围与当前查询项目不一致的问题。 |
| 97 | 逐项保存失败可能推进蒸馏水位，整个模型请求失败或 JSON 解析失败已有其他处理。 |
| 100 | 首次模型步骤可能使用上一轮问题召回，后续工具步骤存在补齐机会。 |
| 104 | 父 Agent 主要得到结果预览，子会话完整正文仍然存在。需要补齐完整读取能力。 |
| 106 | 单成员停止已有部分真实退出检查，批量团队关闭路径仍需整改。 |
| 117 | 常规发送期间输入已锁定。实际风险主要来自发送前启动、发送过程中才完成的异步附件暂存和外部引用。 |
| 125 | 预览已有截断提示，完整复制和总长度仍可能只反映前 128 KiB。 |
| 126–129 | 桌面已有八份视图缓存及部分增量归约。重新订阅、历史投影和活动轮扫描仍有优化空间。 |
| 135–136 | 编辑器标签键已经包含部分隔离会话信息，主要问题在面板组、工作树辨别和超长布局条目。 |
| 140–143 | 隐藏终端持续处理限于已挂载的同作用域终端。输出已有手动刷新，后台 Job 的未知退出码与交互 PTY 应分别处理。 |
| 144 | 降为待视觉复现。已确定离场 DOM 文案变化，尚不能确定用户能否实际看到错误弹窗。 |
| 147 | 现有插件安装界面已经明确提示同进程完全信任。保留现有信任模型，补齐版本与运行状态表达。 |
| 152 | 外部自定义 critical 审批需要一致确认，当前捆绑 ACP 主要使用 high 和 medium。 |
| 156 | 主进程已有同标签通知替换，重复响铃和跨窗口可见性仍需治理。 |
| **157** | **从确定性 P0 降为条件性风险。** Web 普通首发没有独立本地超时，网络断开时删除请求也会失败。仍需消除无条件清理和多端提交竞态。 |
| 159 | Android 远程也存在修改思考强度时丢失协议覆盖的情况。 |
| 160、163 | 外部执行器仍允许部分元数据操作。Web 已禁止完全访问，需继续处理祖先权限上限。 |
| 167–172 | 页面整体宽度正常，问题属于内部横向操作区和控件信息层级。选择题已有基础键盘激活，缺少完整选择语义。 |
| 173 | 相册附图与相册二维码读取路径存在确定性错误，直接拍照和相机实时扫码需分别验证。 |
| 174 | Android 存在 30 秒请求超时后连接仍然有效的清理路径，误删风险成立。 |
| 177–178 | 已确认跨端草稿附件引用可能丢失，不直接等同于附件物理文件被删除。 |
| **181** | **降为 P1 上下文完整性故障。** 失败摘要推进活动上下文边界，原始历史仍保存在数据库中。 |
| 186–190 | 重复计算和取消时序风险有源码依据，模型读取的 120 秒属于超时配置，仍需设备测量。 |
| 191–194 | 缺少内容时覆盖空文件集中在本机私有工作区，批量撤销还涉及 SAF。 |
| 199 | Host 实际存在 2.5 MiB 远程单件业务限制，以及 4 MiB WebSocket 帧限制。两个限制需要共同处理。 |
| 200–204 | 区分普通附件、粘贴附件和文件引用。部分截断已经告知模型，用户界面仍缺少实际读取范围。 |
| 206–207 | 完整条目终态有机会修正临时缺字。Host 事件序号包含未广播事件，不能仅凭序号跳跃认定丢包。 |
| 209 | 搜索结果上限与缓存正文数量限制分别存在。标题可以遍历更多会话。 |
| 212–219 | 重复键风险成立。现有实现已有 28/36 ms 合流、部分增量分组和 Markdown 分块，需要继续治理剩余全量工作。 |
| 224–226 | Android 已经展示部分审批目标和风险信息，仍缺少完整原因与实际可选动作。自动审查按产品决定独立实现。 |
| 227 | 补充确认桌面渲染入口拒绝较低修订，现有跨端 HMR 回滚可能被已经成功的窗口拒收。 |
| 228 | Node ESM 模块驻留属于需要实测量化的资源风险，不能直接认定存在无限内存泄漏。 |
| 231–242 | Telegram 接收进度、延时聚合和任务超时分别具有不同条件。定时任务补跑规则已决定。 |
| 243 | 安装完成应验证可执行入口。首次协议握手遵循用户实际启动授权。 |
| 245–247 | 浏览器已有部分视口序号控制，需补齐导航代次、标签请求协调和错误展示。 |
| 251、253、254 | 命令面板并非同时展示全部候选。协议丢失集中在模型选择路径，默认值拆写与当前会话 RPC 需要分开整改。 |
| 260 | Android MCP、Web 客户端与应用版本使用统一构建来源，保持协议版本独立。 |
| 269–275 | 区分现有构建产物、签名配置能力、安装方式和实际发布状态。单次解包目录告警无法证明所有绿色版都故障。 |
| 278 | 按产品决定保留对话主区，撤销原报告中将编辑器提升为独立主工作区的建议。 |
| 286–295 | 作为文档一致性、维护流程与产品设计建议处理。 |

## 2026-12-15 全仓开源对标深度审计整改（Wave 0 + Wave 1 + Wave 2 + Wave 3）

在基线 `33b5ff1e` 之上对照 47 份本地参考仓完成专项安全、可靠性、跨端一致性与供应链审计，全量收口 **Wave 0（7 项 P0）**、**Wave 1 全部 P1（含 A 组 17 项收尾）**、**Wave 2 全部 21 项 P1（B 组）**，以及 **Wave 2/3 可直接代码落地的 P2/P3 缺陷（C 组）**，均已附回归单测验证：

| 波次/切片 | 审计编号 | 问题与修复摘要 | 提交 | 状态 |
|---|---|---|---|---|
| Wave 0 | `F-P0-01`、`F-P0-02` | 封堵 PowerShell 管道参数绑定与 `git blame --contents` / `git cat-file --filters`/`-p`/`--batch` 只读路径绕过 | `359898d0` | 已修复并验证 |
| Wave 0 | `F-P0-03` | `user.message` 引入 `actor` 溯源，阻断子代理/外部渠道/定时任务伪造 Guardian `<user-instruction>` 授权 | `08dae804` | 已修复并验证 |
| Wave 0 | `F-P0-04` | Computer Use 门控整屏截屏并为裸坐标与无目标按键补齐 Win32 HWND 反查与防自点/敏感窗口拦截 | `5769b134` | 已修复并验证 |
| Wave 0 | `F-P0-05` | 交互终端 PTY 接入 `@sokami/process-tree` Win32 Job Object 与 POSIX 进程组强杀，防 OpenConsole 孤儿泄漏 | `58faefa1` | 已修复并验证 |
| Wave 0 | `F-P0-06` | 透明记忆落盘、自动蒸馏与远端向量化接入全链路脱敏与常见密钥规则覆盖 | `c67ed29f` | 已修复并验证 |
| Wave 0 | `F-P0-07` | Android `screen_screenshot` / `virtual_display_capture` 完整回传视觉图像、四协议序列化及坐标反映射 | `b4966f57` | 已修复并验证 |
| Wave 1 · 切片 1 | `F-P1-62`、`F-P1-33` | 修复子进程 `scrubbedChildEnv` 绕过与环境清洗，ripgrep 统一加 `--no-config` | `86dece98` | 已修复并验证 |
| Wave 1 · 切片 4a | `F-P1-21/23/24/25/26` | 修复 Guardian 拒审熔断死代码与上下文载荷、外目录壳规则隔离及壳感知命令脱转义 | `674e66af` | 已修复并验证 |
| Wave 1 · 切片 4b | `F-P1-27`、`F-P1-29` | 加固 `full_access` 敏感篡改门禁、全局 hooks 摘要信任与只读包装脚本目录 ACL | `71cd82c4` | 已修复并验证 |
| Wave 1 · 切片 5 | `F-P1-51/52/53/54` | 补齐 `cleanup_agent_worktree` 等多代理权限门禁、Worktree 隔离硬锁与 Swarm Outbox 持久化确认 | `01471655` | 已修复并验证 |
| Wave 1 · 切片 18 | `F-P1-91..96` | 加固 Turn 队列与 Rewind 边界、Guardian 回退重置、两阶段停机与 ACP 崩溃恢复 | `4a8dc584` | 已修复并验证 |
| Wave 1 · 切片 2 | `F-P1-04` | `draft.conflict` 仅返 `currentRevision`，Desktop/Web/Android 统一重拉 `draft/get` 防 `redact()` 损坏草稿 | `0b569781` | 已修复并验证 |
| Wave 1 · 切片 11 | `F-P1-78`、`F-P1-79` | 桌面 Host 真停机等待（`before-quit` 容错）、Desktop/Headless 家目录独占锁与 Headless 盐值迁移兼容 | `4359e7b3` | 已修复并验证 |
| Wave 1 · 切片 16 | `F-P1-86`、`F-P1-87`、`F-P1-22` | 补齐 Anthropic 引导区缓存断点、Windows 文件锁退避重试与三平台沙箱保护表 | `8f968ddd` | 已修复并验证 |
| Wave 1 · 切片 7 | `F-P1-17/18/19` | 修复图像哈希缓存与未闭环思考签名保护、零密钥导出敏感头剥离及探活错误脱敏 | `4e19b011` | 已修复并验证 |
| Wave 1 · 切片 6 | `F-P1-38/39/40/42` | 修复截图坐标反向映射、`ref` fail-closed 策略、batch 上限与禁止 headed 重放及 `agent-desktop 1.4.1` 对齐 | `42dfacde` | 已修复并验证 |
| Wave 1 · 切片 8 | `F-P1-30/31/32/37` | 补齐写前 SHA-256 快照校验、隐藏 DOM 过滤与围栏、重定向上下游与 UTF-16/GBK 编码保真 | `3deb03ac` | 已修复并验证 |
| Wave 1 · 切片 3 | `F-P1-20`、`F-P1-41`、`F-P1-60` | 抽离 `@sokami/safe-net` 统一出站代理与钉死 IP 的 SSRF 传输层并全仓接入 | `a0b5c93f` | 已修复并验证 |
| Wave 1 · 切片 9 | `F-P1-63..67`、`F-P1-83` | 加固自动蒸馏全局隔离与 CAS 合并、`session_search` 范围审批、中文/保留词检索、隐藏会话隔离及降级防抹库 | `07b778dd` | 已修复并验证 |
| Wave 1 · 切片 10 | `F-P1-57`、`F-P1-80/81/82` | 修复微信控制面令牌与分片重试、`@session` 跨源隔离、`AGENTS` 有界无损读及 ACP 多源路径合并 | `97097a9b` | 已修复并验证 |
| Wave 1 · 切片 17 | `F-P1-88/89/90` | 修复桌面浏览器 RPC 错误解码与断连静默、Web/Android 模型报错与 0-token 重试及高危审批语义与无障碍 | `865e61af` | 已修复并验证 |
| Wave 1 · 切片 13 | `F-P2-25` | Web Markdown 替换为 CommonMark 严格线性 $O(N)$ 反引号扫描器，消除立方级 ReDoS | `541f5e98` | 已修复并验证 |
| Wave 1 · 切片 12 | `F-P1-72/74/75/76/77` | 统一 Android `SokamiJson`（保留 `encodeDefaults`/`isLenient`）、中文动态压缩与溢出重试、ADB 超时关闭、FGS 悬浮窗复用及 `FULL_ACCESS` 审批守卫 | `5b1849b4` | 已修复并验证 |
| Wave 1 · 切片 15 | `F-P1-84`、`F-P1-85` | 锁定 `ci.yml`/`release.yml` 全部 26 处外部 Action 为 40 位 Commit SHA 并拆离构建子进程代码签名私钥 | `e1804d77` | 已修复并验证 |
| Wave 1 · 切片 14 | `F-P2-26` | 同步 47 份参考仓登记与失效链接、将 `extensions/**/*.test.ts` 纳入根 `pnpm test` 并对齐台账与状态页 | `6a88ca81` | 已修复并验证 |
| Wave 1 收尾 · A1–A4 | `F-P1-01/02/05/07/08/10..13/34/35/44/45/49/59/61/71` | 补齐 ACP 凭据加密与 Hooks 摘要、Git 环境剥离与 Shell 取消超时、插件路由原子发布与两阶段停机、会话预压缩序/尾部保留/事务隔离、跨卷 Worktree 清理与 Android 推理协议对齐 | `419b57e5`、`93908b32`、`4b00118a`、`909133ff` | 已修复并验证 |
| Wave 2 · B1 | `F-P1-03/06/09/14..16/22/28/36/43/46..48/50/55/56/58` | 升级 `@deepseek-ai/cordis` 至 4.2.1、WS 短期票据与心跳看门狗、Gemini `thought_signature` 透传、三平台沙箱与 CDP 按键分发、256 目录监听与增量索引、无头 PTY/Worktree/MCP HTTP 自愈 | `ef87b427`、`c292e2f4`、`8c4a1e7d`、`72d63d72` | 已修复并验证 |
| Wave 2 · B2 | `F-P1-68/69/70/73` | 启用渲染器压缩与 `manualChunks` + 延迟外置共享模块（主入口 `12.51 MiB → 2.26 MiB`，降 81.9%）、单引擎滚动与浮层按需挂载、Android 虚拟屏 CJK 剪贴板粘贴与实时预览流 | `ac1b790a` | 已修复并验证 |
| Wave 2/3 · C1 | `F-P2-01..10`、`F-P2-28/30/37..40` | 调度前台优先抢占、插件保留名与 DNS 缓存上限、远程 WS 限流与 Web 发送队列自愈、SQLite 维护参数、崩溃恢复闭合悬挂审批/问答、交替死循环检测、休眠预热护栏与 64 条队列上限 | `a7dc31f7`、`84e7fcc9` | 已修复并验证 |
| Wave 2/3 · C2 | `F-P2-11..20`、`F-P2-23/24/29/31/32` | 路径守卫封堵 `\\.host\`/`\??\`/`\\\`、短选项区分大小写、`text-io` `fsync`、Web Mermaid 链接剥离、绝对路径加载 `wintrust.dll` 与 `realpathSync.native`、Git 嵌套 `patch-id`、Swarm 频道/线程过滤、ACP Diff 预算、`AGENTS` 相对路径基准与嵌入代理对安全截断 | `a8b67e81`、`cf39fd40` | 已修复并验证 |
| Wave 2/3 · C3 | `F-P2-21/22/27/33..35`、`F-P3-05` | 打包裁剪 `electronLanguages`（`zh-CN`/`en-US`）、Web 浅色 `--sw-danger` 与无边框聚焦环达 WCAG 2.2 AA、`RiskOverlay` 焦点保留、`Git` 全量错误码映射与 `Computer Use` 断连静默、Android Gemini Schema `properties` 保护、Binder 650 KiB 截屏上限、10 分钟有界 WakeLock、MCP `AUTO_REVIEW` 守卫、QR `TRY_HARDER`/`ALSO_INVERTED`、3 处 Kotlin 插值修复、跨端术语统一及 `idx_sessions_list` 复合索引 | `7f26cb22`、`6de0759e` | 已修复并验证 |
| Wave 3 · C4 | `F-P3-06`、`F-P3-08` | 去除 SVG 沙箱硬编码 `zh-CN`、Windows 大小写无关清除 `ELECTRON_RUN_AS_NODE`、Web Swarm 建队/更新报错会话隔离、Logger 非法时间戳兜底与跨日失败保修剪、Settings `deleteByPrefix` 变更通知、Windows 文件索引大小写前缀匹配、Projects 拒无盘符路径及 `sokami:ide:open` 拦截 CR/LF/BiDi 欺骗字符 | `e993bf5b` | 已修复并验证 |
| Wave 3 · B1 | `F-P2-36` | 补齐 Day-0 空模型引导可操作 Toast、首模型就绪返回对话 CTA、新增内置浏览器设置页（`browser`）与 `ComputerUseToggle` 渐进披露；随后实境巡检捕获并移除 `browser` 重复注册 `settings.page` 槽位缺陷并加全仓槽位去重回归 | `413ffcaa`、`2e145346` | 已修复并验证 |
| Wave 3 · B2 | `F-P2-34` | `model.context_overflow` 接入一键 `session/compact` + 新会话动作、MCP 错误横幅内联一键重连，以及 `mcp`/`hooks`/`skills` 非核心插件断连静默 | `3834cfc4` | 已修复并验证 |
| Wave 3 · B3 | `F-P3-02` | Web 端接入真实图片预览与灯箱缩放（工具输出图 + `resource/readImageDataUrl` 懒加载 40 项 LRU）、一键 `session/fork` 与溢出 `session/compact`、断连抛出规范 `RpcError(CONNECTION_CLOSED)`，并修复桌面 `applyStatsUpdated` 在 `!sub.live` 订阅窗口内丢失问题 | `cbaa7660` | 已修复并验证 |
| Wave 3 · C1 | `F-P3-04`、`F-P2-16`、`F-P3-03` | 以锁定版本 `yauzl@3.4.0` 替换 485 行手写 ZIP 解析器、补齐向上至 `.git` 根的 Monorepo 技能发现、新增 Hooks `command_windows` 覆写与无 `!` 破坏的 Windows 变量展开、并将 Guardian 多轮重试约束在单次总墙钟超时预算内 | `ff5ac8f6` | 已修复并验证 |
| Wave 3 · C2 | `F-P2-21` | 为剩余 10 个零测试桌面插件（`artifacts`、`computer-use`、`context`、`hooks`、`mcp`、`memory`、`notifications`、`remote`、`skills`、`swarm`）补齐状态机、安全边界与双语契约单测，实现 37/37 桌面插件全覆盖 | `4e746f9a` | 已修复并验证 |

### 中长期演进与跨平台/发布边界

以下事项属于产品长期路线图、外部发布签名设施或需物理真机环境验收的范围，明确留待后续独立立项，不在本轮代码收口中强行引入变更：

- **协议与生态演进**：OpenAI Responses WebSocket 持久连接、PTC/Code Mode、MCP Elicitation/Sampling、Web PWA 多 Host 切换与离线缓存；另 `remote/src/service.ts` 在 `serveWeb: false` 时保留 `/sandbox/artifact.html` 系反代同源部署的既有契约（见 `remote.test.ts:543`），予以保留。
- **发布签名与多架构构建（`F-P2-21` / `F-P2-29`）**：Windows Authenticode / macOS 公证、ARM64 构建矩阵、SLSA Provenance 及 `.blockmap` 差分下载。
- **跨平台真机与大型渲染测试债（`F-P2-21` / `F-P2-22` / `F-P2-31`）**：桌面全量 `.test.tsx` DOM 交互渲染测试、物理 Android 设备（Shizuku / 无线调试 / 相机 / OEM 保活）与 POSIX/macOS 真机实测。
