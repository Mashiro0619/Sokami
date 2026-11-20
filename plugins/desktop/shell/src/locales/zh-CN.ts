// The dictionary of the desktop plugin `shell`.

import type { Dictionary } from "@sokami/desktop-i18n";

export const zhCN = {
  "shell.command.toggleSidebar": "切换侧栏",
  "shell.titlebar.collapseSidebar": "收起侧栏",
  "shell.titlebar.expandSidebar": "展开侧栏",
  "shell.titlebar.sidebarUnavailable": "设置视图里没有侧栏",
  "shell.sidebar.label": "侧栏",
  "shell.sidebar.resize": "调整侧栏宽度",
  "shell.connection.hostExitedTitle": "后台进程已退出",
  "shell.connection.hostExitedBody": "会话、工程和设置暂时不能读取和修改。重新启动后台进程后可以继续使用。",
  "shell.connection.startFailedTitle": "后台进程没能启动",
  "shell.connection.startFailedBody": "原因见详情。可以再试一次。",
  "shell.connection.restartFailedTitle": "没能重新启动后台进程",
  "shell.connection.restartFailedBody": "可以再试一次。",
  "shell.connection.reconnecting": "正在重新连接后台进程…",
  "shell.connection.closedTitle": "与后台进程的连接断开了",
  "shell.connection.closedBody": "后台进程仍在运行。重新加载这个窗口后会重新连接。",
  "shell.connection.handshakeFailedTitle": "没能连接后台进程",
  "shell.connection.handshakeFailedBody": "后台进程拒绝了这次连接，原因见详情。重新加载这个窗口后会再试一次。",
  "shell.connection.exitCode": "退出码：{code}",
  "shell.connection.restart": "重新启动",
  "shell.connection.restarting": "正在重新启动…",
  "shell.connection.reload": "重新加载",
  "shell.ui.details": "详情",
  "shell.ui.copy": "复制",
  "shell.ui.copied": "已复制",
  "shell.ui.copyFailed": "无法写入剪贴板。",
  "shell.about.title": "关于",
  "shell.about.appName": "Sokami",
  "shell.about.version": "版本 {version}",
  "shell.about.storageTitle": "数据与日志",
  "shell.about.dataFolder": "数据文件夹",
  "shell.about.logsFolder": "日志文件夹",
  "shell.about.openFolder": "打开文件夹",
  "shell.about.legalTitle": "许可与源码",
  "shell.about.license": "许可证",
  "shell.about.project": "项目地址",
  "shell.about.openLinkFailed": "没能打开链接。可以复制上面的地址，在浏览器里打开。",
} satisfies Dictionary<"shell">;

/** A key of this dictionary. */
export type ShellMessageKey = keyof typeof zhCN;

declare module "@sokami/desktop-i18n" {
  interface Messages {
    shell: typeof zhCN;
  }
}
