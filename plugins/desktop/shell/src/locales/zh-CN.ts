// The dictionary of the desktop plugin `shell`.

import type { Dictionary } from "@sokami/desktop-i18n";

export const zhCN = {
  "shell.command.toggleSidebar": "切换侧栏",
  "shell.titlebar.collapseSidebar": "收起侧栏",
  "shell.titlebar.expandSidebar": "展开侧栏",
  "shell.titlebar.sidebarUnavailable": "当前视图没有侧栏",
  "shell.sidebar.label": "侧栏",
  "shell.sidebar.resize": "调整侧栏宽度",
  "shell.connection.hostExitedTitle": "后台进程已退出",
  "shell.connection.hostExitedBody": "会话、项目和设置暂时不能读取和修改。重新启动后台进程后可以继续使用。",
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
  "shell.about.dataFolder": "数据目录",
  "shell.about.logsFolder": "日志目录",
  "shell.about.openFolder": "打开文件夹",
  "shell.about.changeLocation": "更改位置…",
  "shell.about.sourceEnv": "SOKAMI_HOME",
  "shell.about.sourceCustom": "自定义",
  "shell.about.pickHomeTitle": "选择新的数据目录",
  "shell.about.changeTitle": "更改数据目录",
  "shell.about.targetPath": "目标目录",
  "shell.about.modeMigrate": "迁移现有数据并重启",
  "shell.about.modeSwitch": "直接切换到目标目录并重启",
  "shell.about.targetHasData": "检测到已有 Sokami 数据",
  "shell.about.targetNonEmpty": "目录非空，仅支持直接切换",
  "shell.about.removeOld": "迁移完成后删除旧目录",
  "shell.about.confirmAndRestart": "确认并重启",
  "shell.about.migrating": "正在迁移并重启…",
  "shell.about.cancel": "取消",
  "shell.about.repick": "重新选择",
  "shell.about.rejectNotAbsolute": "路径不是绝对路径。",
  "shell.about.rejectSame": "所选目录就是当前数据目录。",
  "shell.about.rejectInside": "不能选择当前数据目录的子目录。",
  "shell.about.rejectContains": "不能选择包含当前数据目录的上级目录。",
  "shell.about.rejectNotDir": "所选路径不是文件夹。",
  "shell.about.rejectInaccessible": "无法访问所选目录，请检查文件夹权限。",
  "shell.about.changeFailed": "更改数据目录失败：{reason}",
  "shell.about.errorBusy": "数据目录更改正在进行中，请稍候。",
  "shell.about.errorEnv": "当前数据目录由环境变量 SOKAMI_HOME 指定，无法在界面中更改。",
  "shell.about.errorNotEmpty": "目标目录不为空，无法执行迁移，请改用“直接切换”或选择空目录。",
  "shell.about.errorVerify": "迁移文件校验失败（{file}），原数据未受影响。",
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
