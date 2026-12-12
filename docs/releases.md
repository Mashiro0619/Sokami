# 发布与更新

[发布工作流](../.github/workflows/release.yml) 的手动构建只上传工作流产物。推送与版本匹配的 `v` 标签时，工作流准备 GitHub Release 草稿。正式发布、推送和安装验收都需单独处理。

## 渠道

| 目标 | 可交付产物 | 更新路径 |
|---|---|---|
| Windows x64 安装版 | `Sokami-Setup-<版本>.exe` | 仅可信通道可在应用中下载安装，其他构建打开发布页 |
| Windows x64 便携版和绿色版 | `Sokami-<版本>-Portable.exe`、`Sokami-<版本>-win.zip` | 手动下载 |
| macOS | `Sokami-<版本>-mac-<架构>.dmg` 和同名 ZIP | 手动下载与当前架构匹配的产物 |
| Linux x64 | `Sokami-<版本>-x86_64.AppImage`、`Sokami-<版本>-amd64.deb` | 手动下载 |
| Android | `Sokami-<版本>-android.apk` | 仅收集签名身份核对通过的 Release APK |

## Windows 更新信任

- 构建时设置 `SOKAMI_UPDATE_FEED_URL` 与 `SOKAMI_UPDATE_PUBLIC_KEY`，由受信任构建环境提供 `SOKAMI_UPDATE_ED25519_PRIVATE_KEY`。密钥须配对，私钥不传给打包子进程。缺少可信通道时安装版只显示手动更新入口。`SOKAMI_RELEASE_PAGE_URL` 可指定下载页，默认打开[本项目发布页](https://github.com/Mashiro0619/Sokami/releases/latest)。
- 打包器流式读取安装包，生成包含精确字节数和 SHA-512 的 `latest.yml`。客户端先校验原始清单字节的 Ed25519 签名。签名验证失败会撤销候选版本与待安装状态。安装包在下载、确认安装和进程退出后启动安装器前均校验哈希。
- `SOKAMI_UPDATE_REQUIRE_AUTHENTICODE=1` 或配置 `SOKAMI_UPDATE_PUBLISHER_THUMBPRINTS` 时，还会使用 [WinVerifyTrust](https://learn.microsoft.com/en-us/windows/win32/api/wintrust/nf-wintrust-winverifytrust) 核验 Authenticode。发布者列表使用逗号分隔的证书 SHA-256。签名或哈希不符时不启动安装器。安装前的关闭检查允许保存未提交的编辑或取消退出。

## Android 签名

工作流需要 `ANDROID_KEYSTORE_BASE64`、`ANDROID_KEYSTORE_PASSWORD`、`ANDROID_KEY_ALIAS`、`ANDROID_KEY_PASSWORD` 四项密钥配置。不完整的配置会使任务失败。全部缺省时仅构建内部产物 `internal-android-unsigned`，草稿不收录 APK 及其校验值。

工作流检查 APK 的应用 ID、版本号和版本代码，使用 [apksigner](https://developer.android.com/tools/apksigner) 验证签名并与配置的 keystore 别名证书比对。可设置 `ANDROID_RELEASE_CERT_SHA256` 固定已发行版本的签名身份，使用不含分隔符的 64 位十六进制字符串。

## 发布前复核

[候选产物收集脚本](../scripts/release-assets.ts) 在独立目录按版本、架构与文件名逐项复制，重新计算哈希，核对清单、签名和安装包的一致性。草稿附带 `SHA512SUMS.txt` 和 `release-evidence.json`。后者包含提交、版本、平台、架构、文件名、大小、校验值和签名检查信息。`runtimeAcceptance: pending` 表示仍需实机验收。

1. 在干净系统上逐个检查安装、启动、原生依赖、终端、浏览器与沙箱可用性。保留操作系统版本、架构、安装格式和对应产物的校验值。
2. 使用已有数据执行升级和迁移，验证数据库、凭据、附件和插件。测试取消退出、签名失效、未保存文件、卸载保留数据与显式清理。
3. Android 检查新装及从上一签名版本升级。macOS 和 Linux 各自运行对应架构的产物。没有实际运行的平台保留待验收状态。
