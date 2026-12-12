// Simplified Chinese dictionary for `@sokami/desktop-computer-use`.

import type { Dictionary } from "@sokami/desktop-i18n";

export const zhCN = {
  "computer-use.toggle.label": "桌面操控",
  "computer-use.toggle.tooltipOff":
    "桌面操控（当前会话关闭）：开启后仅在本次内存中为该会话提供 agent-desktop 无障碍操控工具",
  "computer-use.toggle.tooltipOn": "桌面操控已开启（纯内存会话授权，重启自动关闭；点击撤销）",
  "computer-use.toggle.tooltipInherited": "桌面操控已由父会话继承授权（点击单独撤销本会话授权）",
  "computer-use.toggle.tooltipNewSession": "请先创建或进入一个会话再开启桌面操控授权",
  "computer-use.toggle.enabledToast": "已为当前会话开启桌面操控（纯内存授权，重启自动关闭）",
  "computer-use.toggle.disabledToast": "已关闭当前会话的桌面操控授权",
  "computer-use.toggle.failedToast": "切换桌面操控授权失败：{message}",

  "computer-use.settings.title": "桌面操控",
  "computer-use.settings.keywords": "computer use agent-desktop 桌面 操控 无障碍 uia 屏幕 自动化",
  "computer-use.settings.subtitle":
    "基于开源 agent-desktop（Apache-2.0）通过 OS 原生无障碍树操控桌面应用。默认关闭、按会话纯内存授权，且硬拦截 Sokami 自身窗口、密码管理器与系统 UAC 弹窗。",
  "computer-use.settings.statusTitle": "引擎状态与权限诊断（Doctor）",
  "computer-use.settings.recheck": "重新检测",
  "computer-use.settings.install": "一键安装引擎",
  "computer-use.settings.installing": "正在下载校验…",
  "computer-use.settings.installedBadge": "已就绪",
  "computer-use.settings.missingBadge": "未安装",
  "computer-use.settings.doctorFailed": "引擎状态检测失败：{message}",
  "computer-use.settings.platform": "平台与架构",
  "computer-use.settings.binarySource": "二进制来源",
  "computer-use.settings.binaryPath": "二进制路径",
  "computer-use.settings.version": "版本",
  "computer-use.settings.accessibility": "无障碍权限",
  "computer-use.settings.screenRecording": "屏幕录制权限",
  "computer-use.settings.selfGuard": "防自点击保护",
  "computer-use.settings.selfGuardValue": "已锁定 {pids} 个进程 PID / {hwnds} 个窗口句柄",
  "computer-use.settings.permGranted": "已授权",
  "computer-use.settings.permDenied": "未授权",
  "computer-use.settings.permUnknown": "未知 / 按需检测",
  "computer-use.settings.sourceConfigured": "自定义路径",
  "computer-use.settings.sourceManaged": "Sokami 托管目录",
  "computer-use.settings.sourcePath": "系统 PATH",
  "computer-use.settings.sourceMissing": "未找到",
  "computer-use.settings.customPathTitle": "自定义 agent-desktop 路径（可选）",
  "computer-use.settings.customPathDesc":
    "留空时自动按 Sokami 托管目录 → 系统 PATH 顺序查找。支持填写通过 npm 或自行编译的二进制完整路径。",
  "computer-use.settings.customPathPlaceholder": "例如 D:\\Tools\\agent-desktop.exe",
  "computer-use.settings.savePath": "保存路径",
  "computer-use.settings.pathSavedToast": "已保存 agent-desktop 路径配置",
  "computer-use.settings.pathSaveFailedToast": "保存 agent-desktop 路径失败：{message}",
  "computer-use.settings.installSuccessToast": "已安装 agent-desktop v{version}",
  "computer-use.settings.installFailedToast": "安装 agent-desktop 失败：{message}",
  "computer-use.settings.guardTitle": "强制安全护栏（始终启用）",
  "computer-use.settings.guard1": "纯内存会话级授权：默认 OFF，未开启时不注入任何工具定义，零 Prompt Cache 污染。",
  "computer-use.settings.guard2": "硬防自点击：实时屏蔽 Sokami 自身进程与全部窗口 HWND，防止循环误操作。",
  "computer-use.settings.guard3":
    "敏感窗口黑名单：强制阻断 1Password / Bitwarden / KeePass / UAC（CredentialUIBroker / consent）等窗口。",
  "computer-use.settings.guard4": "无头优先：默认走无障碍 API 不抢鼠标；需物理输入（--headed）时逐次弹窗确认。",
} satisfies Dictionary<"computer-use">;

declare module "@sokami/desktop-i18n" {
  interface Messages {
    "computer-use": typeof zhCN;
  }
}
