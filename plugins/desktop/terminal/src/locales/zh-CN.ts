// Dictionary of the desktop plugin `terminal`.

import type { Dictionary } from "@sokami/desktop-i18n";

export const zhCN = {
  "terminal.title": "终端",
  "terminal.launcher": "终端",
  "terminal.new": "新建终端",
  "terminal.newWithShell": "选择 Shell 新建终端",
  "terminal.closeTab": "关闭终端",
  "terminal.kill": "停止进程",
  "terminal.dockToAside": "停靠到右侧面板",
  "terminal.dockToBottom": "停靠到底部抽屉",
  "terminal.closeDrawer": "隐藏终端抽屉",
  "terminal.loading": "正在初始化终端…",
  "terminal.emptyTitle": "暂无活动终端",
  "terminal.emptyDescription": "点击下方按钮在当前项目目录启动交互式 Shell。",
  "terminal.createFailed": "无法启动终端：{reason}",
  "terminal.exited": "已退出（代码 {code}）",
  "terminal.exitedUnknown": "已退出",
  "terminal.running": "运行中",
  "terminal.relaunch": "新建终端",
  "terminal.dockedElsewhere": "终端当前停靠在右侧面板。",
  "terminal.moveBackHere": "移回底部抽屉",

  "terminal.jobs.group": "后台任务",
  "terminal.jobs.badge": "后台",
  "terminal.jobs.barBadge": "后台运行中",
  "terminal.jobs.inspect": "查看输出",
  "terminal.jobs.running": "运行中",
  "terminal.jobs.exited": "已完成（{code}）",
  "terminal.jobs.killed": "已终止",
  "terminal.jobs.stop": "终止任务",
  "terminal.jobs.stopping": "终止中…",
  "terminal.jobs.stopped": "已终止后台任务",
  "terminal.jobs.stopFailed": "无法终止后台任务，请检查连接后重试。",
  "terminal.jobs.emptyOutput": "暂无输出。",
  "terminal.jobs.cwd": "工作目录：{cwd}",

  "terminal.settings.group": "内置终端",
  "terminal.settings.defaultShell": "默认 Shell",
  "terminal.settings.defaultShellDesc": "在内置终端新建标签时默认启动的命令行环境。",
  "terminal.settings.shellAuto": "自动选择（优先 PowerShell 7）",
  "terminal.settings.shellPwsh": "PowerShell 7 (pwsh)",
  "terminal.settings.shellPowershell": "Windows PowerShell",
  "terminal.settings.shellCmd": "命令提示符 (CMD)",
  "terminal.settings.shellGitBash": "Git Bash",
  "terminal.settings.shellWsl": "WSL",
  "terminal.settings.dockPosition": "默认停靠位置",
  "terminal.settings.dockPositionDesc": "内置终端默认显示在主对话区下方还是右侧工作台面板中。",
  "terminal.settings.dockBottom": "底部抽屉",
  "terminal.settings.dockAside": "右侧面板",
  "terminal.settings.saveFailed": "无法保存终端设置。",
} satisfies Dictionary<"terminal">;

declare module "@sokami/desktop-i18n" {
  interface Messages {
    terminal: typeof zhCN;
  }
}
