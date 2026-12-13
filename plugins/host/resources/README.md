# @sokami/host-resources

图片读取遵循 RPC 取消信号。同一原件和规格的缩放任务由各请求共享。最后一位使用者离开时取消等待或终止缩放 Worker，其他窗口和模型仍需使用时继续。

`imageVariantBytes` 只查原图和目标变体的元数据。模型请求先按 Base64 字节预算筛选历史图片。尚无变体大小时以单张上限预留，再按实际变体校验。当前用户图片优先读取。

内容寻址资源存储与图片懒缩放服务：为工具超长输出落盘、用户附件（图片 / 大段粘贴 / 任意文件）、Plan 文档提供统一的 `res_` 资源句柄、引用计数垃圾回收与按模型上限生成的图片变体缓存。

- 依赖的服务：`platform`（数据目录路径）、`storage`（SQLite）、`rpc`（`resource/*` 方法）。
- 提供的服务：`ctx.resources`（[`ResourceService`](src/service.ts)）。
- 磁盘布局：
  - 原文件 Blob：`<dataDir>/resources/blobs/<sha256[0..2]>/<sha256>`（原子临时文件 + `rename` 写入，按 `sha256` 去重）。
  - 图片缩放变体：`<dataDir>/resources/variants/<variantSha[0..2]>/<variantSha>`（随源 Blob 引用归零一并删除）。
- 图片处理：魔数与尺寸嗅探零外部依赖；超过分辨率或字节上限时在短生命周期 `worker_threads` 中调用 `@silvia-odwyer/photon-node`（WASM）缩放，不阻塞 Host 事件循环并在退出后即时回收 WASM 内存。

## 数据表

- `resources_blob`：`sha256` 主键、`size_bytes`、`mime_type`、`ref_count`、`created_at`。
- `resources_resource`：`id`（`res_`）主键、`sha256` 外键、`session_id`（主归属会话，可空）、`kind`（`image` / `paste` / `file` / `tool_output` / `plan`）、`filename`、`mime_type`、`size_bytes`、`width`、`height`、`meta_json`、`created_at`。
- `resources_session_ref`：`(resource_id, session_id)` 多对多关联表。分叉会话共享完全相同的 `ResourceId`，移除最后一个会话引用时仍需核对草稿与队列。`sessions` 注册待发送引用读取器后才启动孤儿清理。新建和已有会话的未发送附件都保留原件，暂存本身不授予文件工具读取权限。随消息事务提交才通过 `attachToSession()` 建立会话引用。移除最后一份输入引用后，超过暂存期限的无主资源可由下次清理回收。
- `resources_variant`：`(source_sha256, profile_key)` 复合主键、缓存按目标分辨率与字节上限生成的图片变体（受单飞去重、Worker 并发上限 2、15 秒超时、最大像素炸弹防护及严格 `maxBytes` 校验保护）。

分叉复用原资源 ID。会话插件在复制事件的同一事务内调用 `cloneForSession` 登记继承的引用。重复关联幂等，新关联写入失败时分叉一并回滚。仅出现在分叉草稿中的附件由待发送引用保护，实际发送前不授予文件工具读取权限。

`cloneForSession` 每个 ID 只关联一次，同一内容哈希只检查一次原文件。返回值仅列出分叉时有记录且文件存在的资源。文件暂缺时仍为已有元数据建立引用，供恢复后使用。文件类型或大小异常、权限及 I/O 错误会中止分叉。发送必需的附件缺失时返回 `resource.not_found`，检查失败返回 `resource.read_failed`。两种错误都在 `details` 中提供 `resourceId` 和 `filename`，无文件名时为 `null`。

## RPC 方法

| 方法 | 参数 | 返回 | 说明 |
|---|---|---|---|
| `resource/getMeta` | `{ resourceId }` | `{ resource }` | 本机读取单条资源元信息 |
| `resource/readText` | `{ resourceId, offsetBytes?, maxBytes? }` | `{ text, totalBytes, truncated }` | 分片读取文本资源（UTF-8 安全截断），默认 64 KiB，单次上限 512 KiB |
| `resource/readToolOutput` | `{ sessionId, resourceIds, offsetBytes?, maxBytes? }` | 同 `resource/readText` | 仅本机。最多 64 个候选 ID，去重后必须只有一个 `tool_output` 且当前会话持有引用。读取范围与文本分片相同。 |
| `resource/readImageDataUrl` | `{ resourceId, maxDimension? }` | `{ dataUrl, width, height, mimeType }` | 返回图片 Data URL（支持按预览尺寸生成缓存变体；对远程客户端开放 `allowRemote: true` 并将 `maxDimension` 硬上限钳位在 `1600px`） |
| `resource/stageUpload` | `{ dataBase64, kind, mimeType, filename?, meta? }` | `{ resource }` | 本地上传或粘贴资源（上限 25 MiB） |
| `resource/uploadLimits` | `{}` | `{ mimeTypes, maxBytes, maxFiles, maxTotalBytes, chunkBytes, filenameMaxLength }` | 远程单件 2.5 MiB，每次最多 20 件、共 50 MiB |
| `resource/beginUpload` | `{ filename, mimeType, sizeBytes }` | `{ uploadId }` | 校验文件信息并为当前连接预留名额 |
| `resource/uploadChunk` | `{ uploadId, offset, dataBase64 }` | `{ nextOffset, resource? }` | 偏移量按解码后的字节计算。完整收到文件后才返回资源 |
| `resource/cancelUpload` | `{ uploadId }` | `{}` | 释放当前连接未提交的上传 |
| `resource/stageFile` | `{ filePath, kind }` | `{ resource }` | 经路径守卫（拦截相对/UNC/设备/ADS/受保护路径与 Sokami 根目录）并按有界文件句柄复制暂存资源 |

## 错误码

远程附件按 `uploadLimits` 逐片提交，当前每片 96 KiB，末片按剩余长度发送。每个连接最多保留 4 个上传，Host 同时最多 32 个。60 秒没有新片、连接断开或插件卸载时释放未提交的缓冲。上传完成后，草稿或消息提交时建立会话引用，未被引用的资源遵循现有孤儿回收规则。

- `resource.not_found`：资源不存在
- `resource.invalid_image`：图像数据损坏或非 PNG/JPEG/GIF/WebP
- `resource.too_large`：超出大小上限
- `resource.upload_busy`：上传并发数已满
- `resource.invalid_chunk`：上传偏移或片段内容无效
- `resource.read_failed`：读取源文件或磁盘 Blob 失败
- `resource.unsupported_format`：不支持的资源格式
