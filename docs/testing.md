# 测试

本地用针对性测试验证业务逻辑和插件协作，在真实界面和目标平台上检查交互与运行环境。一次改动的检查范围见[开发流程](development.md#检查)。

## 本地检查、CI 与发布

| 阶段 | 依据与范围 |
|---|---|
| 本地提交 | 按改动执行类型、边界、相关测试和人工检查。仓库没有统一的本地 Git hook 或覆盖率门槛。交付记录列出实际运行的命令与结果 |
| 持续集成 | [CI 工作流](../.github/workflows/ci.yml)由推送到 `main`、拉取请求或手动运行触发。Windows、Linux、macOS 分别检查代码、类型、Node 测试和官方扩展，执行 Web 与桌面构建和许可证清单校验。Windows 作业额外检查文档链接 |
| Android CI | 同一工作流的 Ubuntu 作业运行原生模块与应用的 Debug 单元测试，生成 Debug APK |
| 合并条件 | 需要哪些检查、是否阻止合并由远端仓库规则决定。看对应提交的检查结果和目标分支设置 |
| 发布验收 | [发布工作流](../.github/workflows/release.yml)与[发布要求](releases.md)分别描述构建和交付。安装、升级、签名、卸载与平台行为需要对应产物和实测记录，不能从普通 CI 结果推断 |

本地通过、工作流配置、远端运行结果和实机验收分别记录。只有确认了具体提交、运行环境与结果，才把该项记为通过。

## 策略

| 对象 | 怎么验证 |
|---|---|
| 纯逻辑：给定输入就有确定输出，不需要界面和真实的外部服务 | 自动化测试，与代码同一次改动 |
| 几个 Host 插件配合的行为（轮次运行、重开后的恢复） | 自动化测试：真实的插件装进一个 Cordis 上下文，只替换模型服务和平台连接 |
| 界面的外观与交互 | 人工操作（[界面的人工检查](#界面的人工检查)） |
| 需要真实模型服务的行为 | 人工：用真实连接发请求 |
| Electron 的窗口、进程、打包产物 | 人工：启动、退出、运行产物 |

- 对高风险、反复修改和界面难以察觉的分支保留可重复运行的测试。临时探针记录输入、操作步骤和观察结果，不把大体积测试数据写入仓库。
- 测试描述行为。行为变了，连同测试一起改，并在提交说明里写明；不为了让旧测试通过而保留旧行为。

## Windows 桌面资源采样

用本次隔离启动拿到的 Electron 主进程 PID 采样。便携版启动器和打包脚本的 PID 都不适用。以下命令在仓库根执行，`$sampleFile` 指向本次 F 盘隔离目录里的 JSONL 文件。

```powershell
& .\scripts\measure-desktop-resources.ps1 -RootProcessId $mainProcessId |
    Add-Content -LiteralPath $sampleFile -Encoding UTF8
```

每次输出一行，记录时间、PID、父 PID、启动时间、进程角色、句柄数、私有字节数和工作集。角色按 Chromium 进程参数标记，无法辨别的后代记为 `child`。`utility` 可能包含多种服务。输出不含命令行。按 PID 与启动时间配对，进程退出后重新取基线，不要把进程树合计归给主进程。

排查通知时固定四窗、前台会话、轮次和采样间隔。先关闭 HMR，分别在禁用通知、启用且确有后台通知时采样。同步记下实际展示次数，区分任务完成和发送系统通知。若两组增长相近，再只切换 HMR，核对停止操作和空闲后的变化。原始日志仅保留在本次隔离目录。

## 必须有测试的逻辑

写或改到下表的逻辑时，同一次改动里带上测试。

| 逻辑 | 所在单元 | 测试要证明的 |
|---|---|---|
| 错误的编码与解码 | `packages/rpc` | `SokamiError` 变成 JSON-RPC 错误对象再还原，`code` 与 `details` 不丢；非 `SokamiError` 的异常不把内部信息带出去 |
| 方法的分发与握手 | `plugins/host/rpc` | `initialize` 之前的请求被拒绝；参数不合法返回 `-32602` 并带出问题字段；处理函数抛出的两类错误各自映射到正确的错误码 |
| 每个方法的参数 schema | 各 Host 插件的 `rpc.ts` | 合法参数通过；缺字段、类型错、多余字段、超长字符串按 README 写的方式被拒绝 |
| 迁移的执行 | `plugins/host/storage` | 按顺序执行、重复执行无变化、中途失败整体回滚、数据库版本高于代码时拒绝打开 |
| 各插件的迁移文件 | 拥有表的 Host 插件 | 在一个空的数据库上全部执行后，表、列、索引与 README 一致；带数据的迁移保住已有数据 |
| 会话事件的折叠与投影 | `plugins/host/sessions` | 每种事件对会话状态和 `sessions_summary` 的影响；重放同一串事件得到同一个结果；失败、中断、重试的轮次各自的终态 |
| 上下文的构建 | `plugins/host/sessions` | 哪些历史进入请求；失败与中断的轮次怎么处理；重试链上的轮次不进上下文；助手消息的 `output` 原样交给模型层，不裁剪 |
| 补记 | `plugins/host/sessions` | 应用意外结束后重开，未结束的轮次被补上 `interrupted` 的结束事件；再执行一次不重复补 |
| 草稿的键 | `plugins/host/sessions` | 会话的草稿与“新会话”位置的草稿互不覆盖；删除会话时草稿一并删除；项目被移除时它“新会话”位置的草稿被删除 |
| 重建一次请求的输入 | `plugins/host/sessions` | 按一条 `step.started` 重建出的 `ModelRequest` 与当时发出的逐字相同；之后项目改名、被移除，或有了更晚的重试，结果不变 |
| 自动标题 | `plugins/host/sessions` | 触发条件（每个会话至多一次，用户改过名就不触发）；标题的归一化与截断；请求期间用户改名时结果被丢弃 |
| 项目被移除后的会话摘要 | `plugins/host/sessions` | 摘要的 `projectId` 为 `null`，`removedProject` 给出项目的 ID 和移除前的名称、路径；会话事件和摘要表没有被改写 |
| 流事件的转换 | `plugins/host/model-pi-ai` | pi-ai 的每种流事件转成 Sokami 的流事件；文本、思考的增量顺序不乱；中止与出错时的收尾事件 |
| 模型错误的分类 | `plugins/host/model-pi-ai` | 每一类错误至少一个错误字符串样本，注明来源：能在真实服务上触发的用实际收到的文本，触发不了的按服务文档里的错误体构造（[样本的规则](../plugins/host/model-pi-ai/README.md#测试)）；认不出的归入未知，不误报成别的类别 |
| 模型目录的取值 | `plugins/host/model-pi-ai` | 同名条目按接口地址的主机名选；主机名对不上时只取不随提供方变化的键；让服务换模型回答的键不进入请求 |
| `replay` 的读写 | `plugins/host/model-pi-ai` | 写出再读回得到等价的原生消息；版本不认识或来自别的适配器时放弃 `replay`、只用正文；模型服务、模型、协议、地址有一样不同时只用正文，思考内容不带过去 |
| 接口地址 | `plugins/host/models`、`plugins/host/model-pi-ai` | `models`：不是 `http:`、`https:` 的地址、带查询串或片段的地址、带用户名或口令的地址被拒绝，合法的地址原样保存。`model-pi-ai`：获取模型列表时地址的规整（OpenAI 的两种协议是 `{地址}/models`；`anthropic-messages` 去掉末尾的一个 `/v1` 再接 `/v1/models`），带不带末尾斜杠结果相同；模型请求用的地址不被改动 |
| 路径的规范化与比较 | `plugins/host/projects` | 盘符大小写、末尾分隔符、正反斜杠、含空格与中文的路径；同一个目录不会登记成两个项目 |
| 项目的移除 | `plugins/host/projects` | 移除后 `list()` 不再返回它，`get()` 仍返回带 `removedAt` 的记录；对已移除的项目改名、重新定位、再次移除返回 `project.not_found`；再次添加同一个文件夹得到新的项目 ID |
| 日志脱敏 | `plugins/host/logger` | 凭据样式的字段名和值被替换；嵌套对象与数组里的也被替换；正常字段不受影响 |
| 凭据文件的读写 | `plugins/host/credentials` | 写入、读回、删除；平台加密不可用时失败而不是落明文 |
| 设置的校验与默认值 | `plugins/host/settings` | Host 插件声明的键：不合 schema 的值被拒绝，没写过的键返回声明的默认值。`view.` 开头的键：值原样保存、原样读回，不校验内容。未声明的键按 README 写的方式处理 |
| 组合补丁的叠加 | `profiles/desktop` 的 `resolveProfile` | 停用条目、按顶层字段覆盖配置的结果；补丁有多余的键、`id` 不在清单里、`config` 没通过插件的 schema 时抛出带字段路径的错误 |
| 装配结果的判定 | `profiles/desktop` 的判定函数 | 用真实的 Cordis 上下文和几个测试插件：全部就绪判为成功；`apply` 抛错的条目进失败表并带出错误；缺服务的条目进等待表并指出缺哪个服务；还有插件在加载或卸载时不下结论 |
| ID、时间、文本的小工具 | `packages/contracts` 及使用处 | ID 是前缀加 26 位小写 ULID；先后生成的 ID 按字典序递增，同一毫秒内也是；校验函数拒绝大写、长度不对、前缀不对的字符串；截断不切断代理对 |
| 快照存储 | `packages/store` | 相等的值不通知；一个微任务内的多次修改合并成一次通知；变回原值时不通知；订阅者在回调里增删订阅不影响这一轮；一个订阅者抛错不影响其余 |
| 客户端模型随通知更新 | 桌面插件的 `model.ts` | 列表在 `updated`、`removed` 通知后的结果，同一个对象的通知到两次不产生重复项；会话内容的通知按到达顺序应用、不去重（[位置与缺口](subsystems/protocol.md#位置与缺口)），订阅的响应到达之前到的被丢弃；`item/delta` 的累加，不同块的增量交错时按 `index` 归并 |
| 插槽注册表 | `plugins/desktop/slots` 的非 React 部分 | 按 `order` 排序；基数的检查；往未声明的插槽注册时的行为；撤销注册后恢复原状 |
| 快捷键的解析与匹配 | `plugins/desktop/commands` | 组合键的规范化；冲突的判定；输入框聚焦时让路的规则 |
| 视觉系统的非界面部分 | `packages/ui-desktop` | `cn()` 的合并；`theme.css` 里浅色与深色两组变量名相同，`--sidebar` 与 `--sidebar-foreground` 是六位小写的 `#rrggbb` |
| 词典 | `plugins/desktop/i18n` | 命名参数替换；按 `Intl.PluralRules` 的类别选形式；缺词时返回键本身并记一条警告；注册别的插件名开头的键失败（`i18n.foreign_key`），同一个键注册两次失败（`i18n.duplicate_key`） |

表里没有的新逻辑按这条判断：它是不是纯逻辑、会不会被反复修改、改坏了会不会损坏数据或让模型看到错误的内容。三条里中了两条就写测试。

修缺陷时先写一个能复现它的测试，看到它失败，再修到它通过。一个从没失败过的测试证明不了它守得住这个缺陷。

## 不写自动化测试的

- 界面的外观和交互：组件的渲染、布局、动效、焦点。`.tsx` 文件没有测试，所以要测的逻辑不写在组件里，放进 `model.ts` 或别的 `.ts` 文件。
- 需要真实模型服务的行为：四种协议在真实接口上的流式、停止、鉴权失败。没有密钥的环境跑不了，结果也不确定。
- Electron 的行为：窗口、单实例、`utilityProcess`、preload、安装包。
- 静态类型已经保证的东西：不给有类型的同进程调用写“传入错误类型会怎样”的测试。
- 第三方库自身的行为：不测 Zod 会不会校验、SQLite 会不会回滚；测的是 Sokami 用它们写出的规则。
- 只做转发的代码：把服务方法接到 RPC 方法上的一行注册。

## 放在哪、怎么命名

- 测试文件与被测文件放在一起，同名加 `.test.ts`：`fold-events.ts` 旁边是 `fold-events.test.ts`。
- 跨几个文件的行为测试放在主导这个行为的文件旁边，用行为命名：`run-turn.test.ts`。
- 测试直接导入包内文件的相对路径（带 `.ts` 后缀），可以导入不在 `exports` 里的内部文件。不为了测试而扩大包的导出。
- 测试名用英文写行为，读起来是一句陈述：`interrupted turn keeps the partial reply`。不写 `test fold 3`、`works`。
- 一个测试只验证一件事。准备数据用测试文件里的小构造函数（`makeEvent({ type: "turn.started" })`），不在测试之间共享可变状态。
- 几个测试文件都要用的构造函数放在同目录以用途命名的文件里（`event-fixtures.ts`），不建跨插件的测试工具包。例外有两个，都是包自己的 `./testing` 入口，产品代码不导入：一对连通的传输，`@sokami/rpc/testing` 的 `memoryTransportPair()`，各单元的 README 里说的“内存里的一对传输”都是它（[理由](../packages/rpc/README.md#接口)）；接在 pi-ai 的 faux 入口上的真实适配器，`@sokami/host-model-pi-ai/testing` 的 `createFauxAdapter()`（[说明](../plugins/host/model-pi-ai/README.md#测试)）。
- 测试需要一个只在测试里存在的 RPC 方法、通知或设置键时，在测试文件里用声明合并登记，名字用保留的前缀：方法和通知是 `test/<名字>`，Host 的设置键是 `test.<名字>`（配一个 `name` 为 `test` 的测试插件）。这些名字会进入 Host 程序的类型，所以前缀是保留的：产品代码不登记、不调用以 `test/`、`test.` 开头的名字。Host `rpc` 的分发测试、`settings` 的声明与读写测试这样做，它们在各自的包还没有真实使用者的工作项里就能写。

## 怎么跑

用 Node 自带的测试运行器，不引入测试框架和转译步骤。Node 直接运行使用可擦除语法的 `.ts` 文件，跨包导入经各包指向源码的 `exports` 解析。

```ts
// 示意：plugins/host/sessions/src/fold-events.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { foldEvents } from "./fold-events.ts";

test("interrupted turn keeps the partial reply", () => {
  const state = foldEvents([userMessage("hi"), assistantDelta("par"), turnCompleted("interrupted")]);
  assert.equal(state.turns[0]?.outcome, "interrupted");
  assert.equal(state.turns[0]?.reply, "par");
});
```

| 要做什么 | 命令 |
|---|---|
| 运行一个文件 | `node --test plugins/host/sessions/src/fold-events.test.ts` |
| 只运行名字匹配的测试 | `node --test --test-name-pattern="interrupted turn" <文件>` |
| 改代码时持续运行 | `node --test --watch <文件>` |
| 运行根脚本覆盖的 Node 测试 | `pnpm test`，范围见[根脚本](../package.json) |
| 单独运行捆绑扩展测试 | `node --test extensions/acp/src/acp.test.ts extensions/channels/src/channels.test.ts extensions/schedules/src/schedules.test.ts` |
| Android 单元测试与 Debug APK | 按 [Android 工程说明](../apps/android/README.md)或 [CI](../.github/workflows/ci.yml) 调用 Gradle Wrapper |
| 在 Electron 内嵌的 Node 上运行 | `pnpm test:electron "plugins/host/storage/**/*.test.ts"` |

- 命令在[环境脚本](development.md#环境脚本)之后运行。
- 改了测试文件就运行它，直到通过。改了被测文件就运行它的测试。
- 不主动跑全量，除非改动范围很广或项目所有者要求（[规则](development.md#检查)）。
- 测试文件也在 `pnpm typecheck` 的范围里：Host 一侧的测试在 Host 程序里检查，桌面一侧的测试由单独一份配置检查（[代码规范](conventions.md#typescript)）。测试里同样不用 `any` 和非空断言，例外是凭空构造品牌 ID 的 `as`。
- Host 在桌面端运行于 Electron 内嵌的 Node。涉及原生组件、`node:sqlite` 或环境差异时，用 `pnpm test:electron` 复核并在应用里走通对应流程。版本以[工具链说明](development.md#需要的工具)及实际运行环境为准。
- Node 不能直接运行 `.tsx`（不含 JSX 的 `.tsx` 也不行），带 JSX 的文件进不了测试。
- Electron 内嵌的 Node 对 `.asar` 文件启用归档语义。只需验证普通文件读写的用例可显式关闭归档处理。涉及实际打包行为时保留应用运行时配置。

## 替身

优先用真实的实现。只替换开销高或结果不确定的边界，边界以内的一切保持真实；不 mock 自己的模块。

| 边界 | 用什么 | 说明 |
|---|---|---|
| 模型服务 | pi-ai 的 faux 入口 | `@earendil-works/pi-ai/providers/faux` 的 `createFauxCore()` 给出一个内存里的协议入口，`setResponses()` 排好要返回的回复（`fauxAssistantMessage`、`fauxText`、`fauxThinking`、`fauxToolCall`），支持流式、中止和返回错误。`model-pi-ai` 的适配器把协议入口做成可以替换的（`createAdapter()` 的 `apis`），测试把 faux 入口放进去，走的是真实的流事件转换。别的插件的测试用 `@sokami/host-model-pi-ai/testing` 的 `createFauxAdapter()` 拿到这样一个适配器，登记到真实的 `models` 上 |
| 数据库 | 临时目录里的真实数据库文件 | 真实的 `storage` 插件从假平台拿到一个临时目录，在里面建 `sokami.db` 并执行真实的迁移。不用 `:memory:`：内存数据库不支持 WAL，而 `storage` 把读不回 `wal` 当作打开失败（[`storage` 的测试](../plugins/host/storage/README.md#测试)）。每个测试自己建库，不共用 |
| 平台连接 | 测试里的假平台 | 主进程不在场。假平台给出临时目录作为路径，加解密用可逆的假实现；它只实现 `ctx.platform` 的接口，不模拟 Electron |
| 时钟 | 把时间作为参数传入 | 纯逻辑不自己取“现在”；需要推进时间的测试用 `node:test` 的 `mock.timers` |
| 磁盘上的目录 | 临时目录 | `mkdtemp` 建在系统临时目录下，测试结束时在 `t.after()` 里删除，不留残余（[临时目录的收尾](#临时目录的收尾)） |
| GUI 与 Host 的连接 | 不替换，或用内存里的一对传输 | 测 RPC 处理时直接调用注册好的处理函数；测编解码和连接行为时用 `@sokami/rpc/testing` 的 `memoryTransportPair()` |
| 桌面插件数据层用到的别的服务（`ctx.host`、`ctx.settings`、`ctx.native`、`ctx.shell`） | 测试里手写的对象，只实现被测代码用到的方法 | 桌面的数据层（`src/model.ts`、视图 store、命令的处理函数）不导入 Cordis，依赖从参数进来，所以测试直接传入假的依赖，不建 Cordis 上下文。假的 `host` 记下收到的请求、按测试的安排兑现或拒绝、能推送通知和触发 `onConnected`。下面“不手写一个假的 `ctx.sessions`”说的是 Host 一侧几个插件配合的测试，不约束这里 |

`node --test` 里只能加载 `vscode-jsonrpc/node` 这个入口（在探针的依赖上实测，vscode-jsonrpc 10.0.0）：`vscode-jsonrpc/browser` 在 Node 下解析不到（`ERR_PACKAGE_PATH_NOT_EXPORTED`，它的 `exports` 只有 `browser` 条件）；包根入口能加载，但建出的连接一收发消息就报 `No runtime abstraction layer installed`。所以 `@sokami/rpc` 里导入 `vscode-jsonrpc/browser` 的文件不进自动化测试，要测的逻辑（错误的编解码）放在不依赖具体入口的文件里。

规则：

- 需要几个插件配合的测试，在测试里建一个 Cordis `Context`，按真实的 `inject` 依赖装上真实的插件，在 `t.after()` 里销毁上下文。不手写一个假的 `ctx.sessions` 去测依赖它的代码。
- 从真实的入口进去：测 RPC 方法就调注册的处理函数并让参数经过它的 schema，测服务就调 `ctx.<键>` 的公开方法，不绕过它们直接调内部函数来凑结果。内部的纯函数另有自己的测试。
- 断言落在外部可见的结果上：读回数据库里的行、收到的通知、追加的会话事件。不只断言函数返回了“成功”。
- 断言没发生的事也要写：失败的轮次没有产生助手消息，被拒绝的请求没有写库。
- 测试之间不依赖顺序，不依赖本机状态（已有的开发数据、环境变量、网络）。只在单独运行时通过的测试是有缺陷的测试。
- 不留跳过的测试（`test.skip`、`todo`）而不说明原因和恢复的条件。

自动化测试不覆盖组合的真实装配和构建产物：这两条入口由人工检查覆盖，见[开发](development.md#检查)表里“组合、插件的装配与生命周期”和“构建配置、依赖”两行。

### 临时目录的收尾

用了临时目录的测试，在同一个 `t.after()` 钩子里先关闭自己打开的东西（卸载插件、关闭文件或数据库），再删目录。

- 一个测试的多个 `after` 钩子按登记的先后运行，先登记的“删目录”会跑在后登记的“卸载”之前。
- 临时目录清理失败时检查未关闭的数据库、文件句柄、Worker 和子进程。先确认资源已经释放，再处理仅由本次验证创建的目录。

## 界面的人工检查

界面的改动必须在运行的应用里实际操作过。按改动的范围看什么，在[交互](design/interaction.md#检查界面改动)的检查表里；评审一块界面的完整清单在 [sokami-ui-design](../.agents/skills/sokami-ui-design/SKILL.md)。每次至少：

1. 用 `pnpm dev` 启动，走一遍这次改动的主路径：从用户的入口操作到看到结果。
2. 看所属插件 README 的“界面”一节列出的每个状态：空、加载、错误、首次使用。首次使用用一套空的[开发数据](development.md#开发数据)。
3. 深色和浅色两个主题各看一遍。
4. 只用键盘走一遍：Tab 顺序、焦点可见、`Enter` 与 `Esc` 的结果；涉及输入的，用中文输入法输入一次。
5. 把窗口缩到最小尺寸和窄窗的断点以下各看一遍。
6. 看 DevTools 控制台和 Host 日志，没有新的错误和警告。

涉及模型请求的改动，用真实的模型服务各发一次：正常完成、中途停止、一种失败（错误的 Key 或地址）。

### 由脚本经调试协议操作应用

使用 Chromium 调试协议时，先载入[开发环境](development.md#环境脚本)，清除 `ELECTRON_RUN_AS_NODE`，将应用数据、Electron 用户配置、测试工程和输出文件都放在 `F:\work\sokami\<任务名>\`。只开放本机调试连接，不在用户默认数据上执行探针。

- 启动桌面探针前，在 F 盘创建专用目录，设置 `SOKAMI_TEST_ROOT` 为它的绝对路径。将 `LOCALAPPDATA`、`APPDATA`、`TEMP`、`TMP` 和 `SOKAMI_HOME` 设为其中不同的子目录，确认子进程继承这些值。无界面 Host 显式传入隔离的 `homeDir`。
- 迁移测试需要应用读取引导文件时，先在隔离的 `%LOCALAPPDATA%\Sokami\bootstrap.json` 写入指向测试源目录的 `home`，再在子进程环境中移除 `SOKAMI_HOME`，保留 `SOKAMI_TEST_ROOT`。仅改 `USERPROFILE` 无法保证 Electron 的主目录随之改变。
- 启动前用 [resolveDataPaths](../apps/desktop/src/main/data-root.ts) 核对 `source` 为 `env` 或 `custom`，且业务目录、引导文件及运行时都在本次目录内。旧包可能不识别测试变量，不能省略核对。启动后先确认实际路径，再提交测试项目或凭据。路径无法确认就中止，禁止自动清理用户目录。

- 同时检查实际渲染、控件命中、焦点、键盘与滚动。DOM 尺寸和截图各自只能说明一部分结果。
- 先确认窗口是否可见、是否得到动画帧。最小化或被遮挡会影响时序。记录实际窗口、显示缩放和刷新率，以及是否使用离屏渲染或调整了后台节流。
- 性能对照采用相同机型、数据量和场景。分开报告冷启动、热启动、并发和缓存命中。常规操作至少采样 30 次，列出中位数与 P95。

## 人工检查怎么记录

交付说明记录真实操作和未覆盖范围。影响当前状态的结论同步到[状态页](STATUS.md)。整改项目将对应编号、提交和可复核结果记入[追踪表](remediation.md)。

| 部分 | 写什么 |
|---|---|
| 环境 | 开发态还是打包产物；数据的配置名；用了哪个模型服务和协议；窗口尺寸与主题（与结论有关时） |
| 动作 | 实际做的操作，按顺序 |
| 结果 | 实际看到的，包括不符合预期的 |

- 只写实际做过的。没做的检查写明没做和原因，不写“应该没问题”。
- 截图、探针、数据与原始日志仅放在 F 盘隔离目录。保留必要的结论和复现步骤，结束时清理本轮创建的临时目录。
- 人工检查发现的缺陷如果出在纯逻辑里，修的时候补一个测试，让它以后由测试守住。
