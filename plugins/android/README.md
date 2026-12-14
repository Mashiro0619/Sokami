# Android 原生模块

本机和远程的模型回复达到输出上限时，消息下方显示截断提示。只有思考内容或没有正文的截断消息仍单独显示，避免提示被折进工具记录。

`plugins/android/` 存放纯原生 Kotlin + Jetpack Compose 库模块，由 [`apps/android/`](../../apps/android/README.md) 的 Gradle 9.8.2 + AGP 9.5.3（Built-in Kotlin）根工程在编译期静态装配。**本目录下不包含任何 `package.json`**，不依赖 Node.js，也不进入 pnpm workspace 或 Cordis。

## 远程草稿引用

发送前核对附件数量、顺序、Host 和会话归属。首发成功要求返回会话与轮次 ID，直接发送要求轮次 ID，排队要求消息 ID 和原会话 ID。缺少这些信息就按原操作 ID 查回执。成功回执必须包含对应会话和唯一的轮次或排队消息标识。重试被拒绝而先前请求仍未确认时，保留原操作 ID、草稿和附件。

已建立的空会话显示当前标题和已绑定的项目，只有新会话才提供项目选择器。历史尚在读取、加载失败或会话只读时不显示会直接发送消息的快捷建议。

切换本机和远程时，界面随所选后端重建状态订阅。草稿和改动请求从同一个快照读取会话 ID、Host 地址与连接状态。

已建会话的代码引用、诊断和批注与正文、附件共用修订。输入区点按引用标签可查看或移除。离线编辑与冲突选择保留原始来源和行号。发送、插话和排队都按草稿顺序拼接引用原文。

- 恢复草稿读取失败时，设备上的副本仍可查看。发送前须重新核对 Host 修订，读取失败期间不根据缓存自动清稿。
- 远端确认发送后，先核对原稿的修订、正文和批注，再按原修订清空。清稿与其他设备的新修订冲突时保留 Host 新稿。重复使用同一资源的附件也受修订保护。
- 保存排队期间增加或移除的附件，以获得草稿写入锁后的集合为准。连续添加文件会等待上一笔写入确认，移除正在上传的文件可取消传输。
- 新会话按设备、Host 和项目保存草稿修订。重试同一版输入沿用原操作，改稿后即使再次输入相同文字也会产生新修订。首次连接时没有可打开的会话，后续重连保留空白页。
- 新会话首发成功后，只有用户还在原 Host、原项目的空白对话页才自动打开新会话。用户已开始新输入或切换页面时保留当前位置。发送失败也只向原输入框恢复文字。
- 失去保存回执后，若更高修订的正文、批注和有序附件引用与本机完全一致，直接确认同步。Host 修订落后或同版内容分歧时保留冲突双方。

## 模块清单

会话流式更新保留不可变的历史前缀，单独归约活动轮。文本与思考块按 2,048 个 UTF-16 码元分段，复制和持久化时按需合并。Markdown 对已完成段落复用分段结果，并保留可能继续的列表、引用与代码围栏。超过 48 行或 320 个单元格的表格按可见行渲染。

本机打开会话时优先使用消息中保存的附件信息。只有旧消息仅记录数量时才扫描附件文件补齐名称、类型和大小，图片正文按需读取。本机发送纯附件消息时以名称和 MIME 类型标记。输入栏按模型请求的同一规则显示文本读取范围，最多取 64 KiB 的完整 UTF-8 前缀。PDF 和其他无法作为文本读取的文件只提供文件信息。工作区 `@` 引用的文本预览连同截断说明最多 256 KiB，实际给模型的前缀更短时会提示具体字节数。

打开相册、相机或文档选择器时即记住目标草稿。接收分享或粘贴图片时也按当时的后端、Host、会话和新会话项目固定目标。图片统一采样并校正方向，再编码为最长边 1,536 像素以内的 JPEG。文件名扩展名与实际编码一致，编码失败不会暂存空图片。

从系统分享冷启动时打开设备上的新会话草稿，保留原文并追加分享文字，避免自动选中的最近远程会话收到分享内容。应用已打开时，分享内容加入当前草稿。分享文字和文件绑定到同一目标，切换会话后文字等待原草稿重新打开。读取失败和超出数量的提示会等界面就绪后一起显示。

每条消息最多四个附件。开始读取就预留名额并显示处理中数量，读取结束前可继续编辑，暂不能发送、插话或排队。失败时提示本次选择中的序号并释放名额，已读成功的文件仍保留。期间切换会话或项目，迟到的附件会存回原草稿，保留本机旧草稿文字，重新打开时再同步。相机返回成功后，导入被取消或保存失败时不会主动删除相机临时文件。系统仍可能回收缓存。相册原图只读。

本机 `@` 文件候选按当前查询遍历工作区相对路径，每页 24 项。点“显示更多”继续读取。改词、退出候选或切换会话会取消旧查询。搜索不跟随符号链接，不读取回收站和内部临时文件。工作台目录列表的展示上限不限制引用范围。

在同一窗口内切换会话或旋转屏幕，时间线按轮次、条目与像素偏移恢复阅读位置。最近 64 个位置驻留在窗口的 ViewModel，按后端、Host 地址和会话隔离。恢复位置与查询结果比对同一份时间线，搜索指定的消息优先，用户拖动可以中止继续翻页。阅读历史时后台新轮次显示在回到底部按钮上，本窗口发送成功后回到底部。 审批、键盘或横屏使可用高度耗尽时暂停追底。布局恢复后按下一帧的实际可见范围判断是否需要滚动，重复测量相同布局不会连续跳转。

本机「自动审查」沿用当前会话选定的模型与服务，为每个待审查操作单独发送一次不带工具的 Guardian 请求。只有本轮直接输入和插话提供授权依据，工具参数、操作目标与事实均视为不可信数据。强制人工确认的工具仍交给用户。缺少授权、请求含敏感信息、超过预算、超时或模型结果无效时转人工；极高风险判定拒绝执行。用户停止或审查期间切换权限，当前审查不能授权执行。

工具详情记录实际审查输入、模型、耗时、判断理由、人工决定和服务端返回的用量。审查用量计入辅助请求。远程端展示 Host 返回的审查结果，不推断未上报的用量或耗时。

远程首屏通过 `session/subscribe` 读取最近 30 轮以内的内容，优先满足 256 KiB 的分页预算。顶部用 `session/readPage` 向前加载。同一轮可以跨页，按轮次与消息 ID 合并。超长消息和工具输出先展示预览与字节数，点开后通过 `session/readItem` 按版本分块读取。搜索定位到命中的具体消息，缺少该消息时继续请求前页。导出只包含已加载部分，未加载的历史与大条目会在导出中标明。

每次订阅使用独立的 `subscriptionCursor`。快照已包含的通知不再重放，通知缺口、游标失效和历史回退只重新订阅对应会话。离线缓存保留最近连续片段与历史游标，翻页不会推进实时同步进度。

远程会话分叉时，Host 用 `missingResourceIds` 标出当时不可用的资源。用户消息、工具结果、计划和长条目预览保留可读内容，并显示缺失数量及已知附件名。离线重开仍显示该记录。图片可手动重新检查，工具提示保持展开可见。编辑与重试由 Host 按当前文件状态重新校验，缺失时提示恢复原附件。

离线时优先显示已缓存的图片，未缓存的图片提示重连。图片读取、消息编辑和重试失败只在对应操作处显示，保留原连接提示。时间线和详情按当前语言展示计划与执行器状态。模型选择器按可用宽度和字体大小分行展示全部推理强度，保留实际选中项。

压缩记录和切换标记随历史分页，单页可以只有时间线。向前翻页时，内存与离线缓存分别按压缩记录 ID 和标记序号去重，重叠处保留较新内容。增量订阅仅在 `timelineUnchanged: true` 时沿用已有时间线，收到 `resync: true` 时重新订阅当前会话。

压缩记录标有 `deferred` 时，详情先展示明确标注的预览，按记录 ID 和 `afterSeq` 通过 `session/readCompaction` 分块读取。完整摘要只在打开详情期间保留，校验失败可重试。普通摘要渲染 Markdown，过长的摘要和错误信息以纯文本按可见范围排版，支持跳到开头或末尾。单份 JSON 超过 8,388,608 个 UTF-16 代码单元时，手机保留预览并提示转到桌面阅读。

本机和远程会话归档后移入抽屉的“查看已归档”，按标题可查，并可随时恢复。归档会话不会自动成为下一条活动会话。远程离线缓存只保留归档摘要，清除本机缓存的正文，恢复归档需要重新连接 Host。删除会话时摘要和缓存正文一并移除。

审批卡保留原始命令、路径、域名、MCP 服务和说明。新审批出现时收起软键盘，保留草稿。高度充足时详情与操作分开滚动，不足 360dp 时整卡滚动，右侧显示可滚动范围。远程端遵循 Host 的 `canAllowSession`，不能创建永久规则。外部审批仅显示实际可选动作，若必须在桌面处理会给出提示。高风险批准与会话授权都需再次确认，失败后仍可重试。

澄清补充说明按请求和问题分别保存输入状态，计划反馈按计划区分。输入框显示已用长度及 [Host 上限](../../packages/contracts/README.md#协议版本与类型登记)，提交时直接读取当前文本。

远程草稿和会话的权限都要等 Host 确认。选择器和斜杠命令只提供 Host 允许的模式。收到权限变更通知后重查，旧查询结果失效。读取失败或返回未知值时，可以继续阅读历史与编辑在线草稿，发送暂停，点权限按钮重试。批准计划时提交界面展示的执行模式，祖先限制执行时只能退回修改。

首次发送通过 `session/start` 一次提交项目、模型、协议覆盖、思考强度、权限和消息。从已有会话开始新草稿时保留同一模型的协议覆盖，换模型后使用其默认协议。已有会话发送与排队也带唯一操作 ID。应用私有目录只为待核实请求记录操作 ID、输入摘要和上传句柄。网络超时、重连及重复提交先查 Host 回执，等待中有界复查，原消息未确认时沿用操作 ID。确认成功后只清理对应草稿，失败和中断保留原输入。 首发断线后查到成功回执时，若用户仍停在同一个空白新会话，自动打开已受理的会话。已切换页面、项目或 Host，或开始了新输入、添加了附件时保留当前页面。

远程操作由 `session/list.actions` 按当前执行器决定。外部执行器会话可阅读、审批、重命名、置顶和归档。执行、停止、分叉、删除和模型切换需回到桌面。已结束的外部轮次在切换回内置执行器后仍不可编辑或重试。

远程删除前通过 `session/prepareDelete` 检查工作区。独立会话中有文件或子目录时，手机显示文件数、目录数与总字节数，并引导在桌面端保留会话、导出后删除或明确选择连文件一起删除。手机不提交工作区清理选项或导出路径。检查失败、文件仍被占用或目录已变化时保留会话，重试会重新检查。

本机各会话共用应用私有工作区和已授权的 SAF 目录。删除本机会话会清理其消息、草稿和会话附件，保留这两个工作区中的文件。

排队消息被阻止时由 Host 保留原消息和附件。Android 仅显示原因，草稿不变。队列显示暂停状态和附件数，点“立即发送”才重新投递。断线重连后以 Host 队列为准，晚到的旧请求不能覆盖新的队列通知。

通知与悬浮控件中的“全部停止”会固定当时已知的本机任务和远程轮次，并行等待最多 2.5 秒。本机以协程退出为准，远程逐项使用 `turn/interrupt` 的回执。应用内按来源和会话显示已停止、已结束、离线、超时、拒绝或未确认，未确认的任务不会显示为停止成功。后台遇到未确认结果时，在系统允许通知的情况下可从对应提醒进入会话。

应用在后台时，轮次结束通知区分完成、失败和中断，并标明来源与会话。前台服务空闲等待退出时不再显示 Agent 正在运行。时间线区分本机应用重启和远程 Host 重启。远程定时任务因超时中断（`schedule_timeout`）时，时间线和系统通知都显示超时原因。未识别或缺失的中断来源只显示已中断。

在线时，远程端通过 Host 的 `search/sessionMessages` 检索未归档主会话的标题、用户消息和助手正文，明确提示回填进度、查询失败与结果上限。离线时只检索本机已有的标题和最近缓存的正文，显示本次检索的正文份数。重新连接后按当前关键词再次检索。

搜索命中或阅读锚点超出当前已加载范围时，Android 使用当前代次、轮次和条目 ID 调用 `session/readWindow`，直接打开目标附近的一页。点“加载更早的消息”通过 `session/readPage` 补前页，点“加载后续消息”通过 `newerCursor` 补后页。历史阅读与实时订阅分开，离线缓存仍保留实时会话末尾。点“跳到最新”或在当前设备发送成功后返回实时会话。历史失效时重新拉取最新内容。

一轮内容跨页时，页边按钮会说明该轮还有前文或后文。可复制已加载的单条消息，补齐该轮后才显示整轮用量和编辑、重试、分叉、回退操作。内存和离线缓存都保留 `partialStart` 与 `partialEnd` 标记，合并相邻页时保留两侧未读边界，完整的订阅增量按 Host 的条目顺序替换片段。

远程会话列表与正文分开缓存。删除、归档和重新连接时同时清理失效的摘要与正文，列表请求期间收到的变更优先。订阅时若本机缓冲溢出，丢弃不完整的快照并重新拉取该会话，连续溢出则显示加载失败。流式文本在归约前固定批次，离线缓存每批只合并一次结构事件，轮次完成或回退时立即写入。

远程工作台按轮次分组显示文件改动。撤销状态、恢复前副本、二进制、快照不可用原因和整文件替换均来自 Host。补丁保留行尾空白，文件头和代码行按差异区块区分，长补丁按可见行渲染。

本机和远程编辑按消息 ID 定位，从指定消息之前分叉。编辑插话时保留本轮此前的步骤。重试较早的轮次也会分叉。对同一问题多次重试后，编辑最新尝试会从首次尝试之前分叉，原会话保留所有尝试。已被替代的尝试不再显示编辑与重试按钮。末轮普通重试保留原尝试与新尝试的关联，已执行工具、有外部执行器或超出活动上下文边界的轮次不能直接重试。文件不会因编辑或重试自动撤销。

编辑弹层在提交成功后关闭。提交期间禁止重复发送，失败保留输入并在编辑框下说明原因。若本机分叉所需的历史附件不可读，提示受影响的文件名，恢复附件后可直接重试。

本机模型按各协议的结束信号确认响应完成。异常断流、格式错误、截断或取消时保留已收到的内容，停止本轮工具调度。工具参数缺失或无效时返回工具错误，避免误用空参数执行。

本机先把附件写入同目录的临时文件并原子替换，再将待处理消息及附件元数据写入 SQLite。用户消息入库和移出队列在同一事务中完成。中断、失败和重启会把未交付消息保留为暂停状态，用户可以逐条发送或移除。分叉先从磁盘核对并复制所需附件，成功后才创建会话记录。

压缩依次处理历史文本与附件元数据，多轮会话保留最新一轮原文。只有每一段都成功生成完整、非空且不包含工具调用的摘要后，才在同一事务中保存检查点、摘要和活动边界。失败或取消保留原上下文。

请求预算与检查器共用文本、工具声明、助手块和附件的估算规则。每次请求保留当前任务及轮中纠正，按剩余空间限制最大输出。必要输入已超出模型窗口时在本机报错。检查器有真实用量时以服务返回值校准。

本机每轮从活动检查点读取历史。后续模型步骤只在工具和插话落库后读取新增条目，计划清空上下文时重新定位边界。先按元数据选择消息，再按需读取附件并解密敏感结果。解密结果只在当前轮内复用，界面仍保留密文与占位说明。

本机会话搜索在非敏感正文和标题中查找字面子串，保留标识符中的下划线、空格和标点。先排除归档会话，再按最近活动时间和消息顺序取前一页。只在该会话没有正文命中时展示标题匹配。SQLite 内置 `lower` 对 ASCII 字母不区分大小写，不提供完整的 Unicode 大小写折叠。

模型请求、连接检查、远程配对、MCP 与网页读取通过 OkHttp 异步收取响应。取消操作会一直关联到响应体读取结束，等待响应头和流式读取期间均可取消。

远程附件在上传前向 Host 读取类型、文件名、单件、总数和总容量限制。草稿同步和发送共用分片上传逻辑，分片大小与偏移按原始字节计算。取消上传时通知 Host 释放预留，未确认的修改保留在本机。已属于当前 Host 和会话的引用直接复用。

Android 本机的 Streamable HTTP MCP 由[官方 Kotlin 客户端](https://github.com/modelcontextprotocol/kotlin-sdk/tree/0.16.0)处理握手、能力协商、请求关联和工具结果。OkHttp 传输保留地址和重定向限制，响应 ID 必须与请求一致。发现工具时沿 `nextCursor` 获取完整清单，最多 128 页、累计 4 MiB。重复游标、重名工具或超限都会报告失败，只有完整清单能够替换缓存。只有携带已建立会话标识的请求收到 HTTP 404 时才重新握手并重试一次。

导入 MCP 配置时按 URL 匹配服务。地址改变会清除原凭据、请求头与工具清单，需要为新地址重新配置和刷新。更新凭据或请求头会清除旧工具清单。禁用、删除或重新配置服务后，之前声明的工具名和会话授权失效，进行中的旧发现结果不能覆盖新配置。

远程首发超时会保留创建的会话和未确认的草稿，提示先核对原会话再重发。切换会话、取消或发送失败均不会自动删除会话。只修改思考强度会沿用当前会话的协议覆盖，切换模型则使用新模型的协议。

手机将草稿与附件保存在应用私有目录，新会话按 Host 与项目分开，设备之间不共享。已有远程会话通过 `draft/get` 读取文本、完整附件引用和修订号，`draft/set` 提交时附带 `expectedRevision`，收到 `draft/updated` 或重连后重新核对。离线编辑保留原修订号。出现冲突时可以比较本机和 Host 两份草稿，选择保留哪一份或稍后决定。切换期间没有读完的草稿不会被空白覆盖。

本机文件工具要求明确传入字符串内容。文件整理只在省略 `moves` 时自动分类。撤销时逐项保存还原结果，跳过已还原的文件，保留被占用的路径和原有目录。用户处理冲突后可再次撤销剩余文件。

| Gradle 模块 | 路径 | 职责 |
|---|---|---|
| `:core` | `plugins/android/core/` | 统一 `SessionBackend` 契约（含 `clearActiveSession()` 草稿态延迟新建与 `readWorkspaceFileBytes()`）与状态模型（含六维 `ContextInspection`、`CompactionCheckpoint`、`SessionMarker`、`SessionStats`、透明记忆 `MemoryDocument`、提示词模板/预设/自动化配置、工作区文件项 `WorkspaceFileItem`、置顶/归档/标签/变更 Diff/草稿/图片预览/队列操控/时间线回退）、`SessionReducer`、`SecretStore`（Android Keystore AES-256-GCM）、`SecretRedactor`、`UrlSecurity`（SSRF 网段拦截与受守卫 `SocketFactory`）、`ProviderPresets`（7 家模型服务预设）、`PairingQrCodec`（`sokami://pair` URI 编解码）、`SessionExporter`（强制脱敏占位与动态反引号围栏）、`MarkdownSkillLoader`、`StreamableHttpMcpClient`（`Mcp-Session-Id`、自定义 Header、JSON 导入器 `McpJsonImporter`） |
| `:ui` | `plugins/android/ui/` | Material 3 Expressive 1.6 全套设计系统与 120Hz 旗舰界面：`ui/theme/`（`SokamiTheme` Android 16 反转色阶层次、动态取色 + 4 套手工调色板共 5 套主题且 8 套自定义浅/深色板对齐 `inverseSurface`/`inverseOnSurface`、AMOLED 纯黑、Local ↔ Remote 450ms 语义色与主色/第三色对称渐变、3 轴固化并保留 `wght`/`opsz` 的 `Google Sans Flex` + `JetBrains Mono` 可变字体、`SokamiMotion` 物理弹簧与全端 `LocalReducedMotion` 减动效守卫、`SokamiHaptics` API 34+ 语义触觉与系统触觉开关感知）、`ui/kit/`（按职责拆分为 `SokamiTactile`、`SokamiShapes` 含 `SokamiHeroMorphEmblem` 前台 `RESUMED` 慢转光晕与默认点击变形彩蛋、`SokamiButtons`、`SokamiGroupsAndMenus`、`SokamiInputsAndControls`、`SokamiFeedbackAndToolbars`、`SokamiSegmentedLists`、`SokamiSheetsAndDialogs`、`SokamiIcons` 67 枚无损 Lucide v1.73.0 ISC 矢量图标集）、`ui/markdown/`（`ExpressiveMarkdown` + `multiplatform-markdown-renderer` + 悬挂缩进列表 + `drawBehind` 引用块内嵌右缘滚动渐隐自适应 GFM 表格 + 后台线程高亮与顶栏右对齐 `SokamiCodeCard` + `diff`/`patch` 红绿行高亮与 `+N/-N` 统计 + 统宽 `UnifiedDiffView` + `JsonTreeView` + 稳定前缀流式节流）、`ui/chat/`（`ChatTopBarAndLanding` 对称居中顶栏胶囊、远程状态灯与横屏紧凑首屏英雄区、`FloatingPillComposer` 360dp 窄屏适配、语音聆听活态胶囊、紧急停止触觉护栏与安全 IO 剪贴板、`MessageTimeline` + 增量缓存 `TimelineGrouping` + `TimelineMessageCards` 常驻轻操作行 + `TimelineTracePills` 3 行尾滚实时思考 + `TimelineTraceInspector` + `TimelineAuxComponents` 双击/双指缩放与下滑关闭灯箱 + `AsyncAttachmentImage` 16 MiB 异步位图池、`ContextInspectorSheet`、`SessionWorkbenchSheet`、`ExpressiveOverlays` 按 ID 隔离与限高滚动审批/问答/Plan/模型/接管卡、`SwarmBoardScreen`）、`ui/drawer/`（分组会话抽屉、`tapToFocus` 搜索胶囊与检索词高亮、滑钉触觉、长按菜单与无冲突手势）、`ui/navigation/`（`SokamiNavGraph` + `ChatWorkspaceScreen` 单层 `imePadding` + `displayCutout` 挖孔避让 + `SettingsNavEntries` + `SokamiUiSlices` 窄状态切片 + `SokamiShellController` + Material 3 Adaptive 1.4 宽屏双栏设置与单次返回直达对话）、`ui/settings/`（8 页表达力设置、表单焦点链与校验、`ModelsSettingsViewModel` 路由作用域草稿保护、拆分的 `ProviderDetailView`/`ModelEditorSheet`/`RemoteModelsPickerSheet`、外观实时预览持续形变、可搜索开源许可底栏、仅本机生效提示横幅与技能/MCP 点击编辑删除确认），以及 100% 对等的中英双语资源（`values/` + `values-zh-rCN/`，728 项） |
| `:remote` | `plugins/android/remote/` | 远程桌面 / 无界面 Host 客户端：`RemotePairApi`（`/api/health`、`/api/pair`、`/api/auth-check`）、`SokamiRemoteSocketClient`（`/ws` JSON-RPC 2.0、带代际围栏、WS 关闭码清洗与 `4001` 撤销识别的断线重连）、`RemoteNetworkMonitor`、`RemoteDeltaCoalescer`（28ms `StringBuilder` 批量合流）、`RemoteOfflineCache` & `RemoteOfflineCacheCodec`（SQLite WAL 离线缓存、CursorWindow 限幅/事件缺口保护与吊销清空）、`RemoteProtocolCodec`、`RemoteDesktopBackend`（拆分为 `RemoteRpcSessionOps` 与 `RemoteNotificationHandler`：单线程串行缓存 I/O、草稿态延迟新建与断线保草稿、完整覆盖远端安全 RPC 与增量通知、`afterSeq` 增量合并、变更 Diff 与图片预览、重发/编辑/队列/草稿与多端点连接配置） |
| `:local-tools` | `plugins/android/local-tools/` | `LocalToolRegistry`（权限撤销立即隐藏并阻断执行）、`SafeWebFetchTool`（IP 字面量 + `SocketFactory` + `Dns` + `Proxy.NO_PROXY` + 逐跳重定向防 SSRF）、`WorkspaceFileOrganizer` & `SafTreeHelper`（预览、批量移动、`.sokami-trash/` 软回收站与整批撤回）、`DeviceBridges`（无障碍树/点击/输入/滑动/长按/API 34+ 截图、通知、剪贴板、设备信息）、真实 L2 后台虚拟屏与免 Root 引擎（`ISokamiShellService.aidl`、`SokamiShellUserService` `uid=2000`、`ShellDisplayCore` 可信/降级虚拟屏与焦点守护、`ShizukuVirtualDisplayDriver`、`VirtualDisplayController` 代际围栏防 ANR、`OverlayVisibilityGuard` 引用计数防遮挡、`adb/{Spake2,AdbKey,AdbPairing,AdbConnection,LocalAdbManager}.kt` 纯 Kotlin SPAKE2 + TLS 1.3 无线 ADB 兜底）、`RomKeepAlive`（小米/OPPO/vivo/华为/荣耀/三星/Pixel 保活自检与跳转） |
| `:local-agent` | `plugins/android/local-agent/` | 模块化拆解的本机独立 Agent 引擎：`SqliteLocalAgentStore`（拆分为 `LocalStoreSchema` / `LocalStoreCodec` / `SqliteSessionStoreOps` / `SqliteTurnItemStoreOps`：SQLite `SCHEMA_VERSION = 9` 含 `parent_session_id`、无锁 WAL 读 + `writeLock`、事务外加解密、`JOIN` 检索 + FTS5/CJK 回退、透明记忆库 `memories`、压缩检查点 `session_compactions` + `reset_after_seq`、提示词与自动化 `agent_kv`、非级联安全 `upsertTurn` 与启动崩溃恢复）、`MultiProtocolModelClient`（拆分为 `ModelClientTypes` / `ProtocolRequestBuilder` / `ProtocolSseParsers` / `SseParser` 8KB 缓冲：四协议 `<attached_file>` 注入、缓存用量归一、`/models` 发现与三点诊断、禁用自动重定向）、`ContextCompactor`、`LocalAndroidBackend`（拆分为 `LocalTurnEngine` / `LocalToolExecutor` / `LocalSessionLifecycleOps` / `LocalProviderEcosystemOps` / `LocalMemoryAndPromptManager` / `LocalHistoryRebuilder` / `LocalContextEstimator` / `LocalAttachmentStorage` 会话隔离懒加载 / `LocalWorkspaceReader` / `LocalToolDeclarations`） |

界面遵循[设计规范](../../docs/design/README.md#概念在各平台的对应)：概念、状态、文案与桌面端/Web 端一致，布局和控件充分发挥原生 Jetpack Compose + Material 3 Expressive 1.6 能力。详细架构决策见 [Android MD3E 1.6 旗舰重构与免 Root L2 系统能力](../../.agents/notes/implemented/architecture/2026-12-09-android-md3e-flagship-redesign.md) 与早期提案 [Android 架构记录](../../.agents/notes/proposed/architecture/2026-11-16-android.md)。
