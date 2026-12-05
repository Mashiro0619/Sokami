// The dictionary of the desktop plugin `projects`.

import type { Dictionary } from "@sokami/desktop-i18n";

export const zhCN = {
  "projects.sidebar.label": "项目",
  "projects.sidebar.add": "添加项目",
  "projects.sidebar.emptyAdd": "添加本地项目文件夹…",
  "projects.sidebar.loading": "正在加载项目…",
  "projects.sidebar.loadFailed": "无法加载项目。",
  "projects.sidebar.retry": "重试",
  "projects.sidebar.disconnected": "与后台进程的连接已断开",
  "projects.row.newSession": "在此项目新建会话",
  "projects.row.more": "更多操作",
  "projects.row.folderMissing": "找不到文件夹：{path}",
  "projects.row.dismissError": "关闭",
  "projects.menu.rename": "重命名",
  "projects.menu.reveal": "在文件管理器中显示",
  "projects.menu.relocate": "重新定位…",
  "projects.menu.remove": "移除项目",
  "projects.command.add": "添加项目",
  "projects.command.rename": "重命名项目",
  "projects.command.reveal": "在文件管理器中显示",
  "projects.command.relocate": "重新定位项目",
  "projects.command.remove": "移除项目",
  "projects.add.dialogTitle": "选择项目文件夹",
  "projects.add.exists": "这个文件夹已经添加过。",
  "projects.add.notFound": "无法添加：找不到这个文件夹。",
  "projects.add.inaccessible": "无法添加：无法访问这个文件夹。",
  "projects.add.failed": "无法添加项目。",
  "projects.rename.label": "项目名称",
  "projects.rename.failed": "无法重命名项目。",
  "projects.relocate.dialogTitle": "选择项目“{name}”的新位置",
  "projects.relocate.inUse": "这个文件夹已经是项目“{name}”。",
  "projects.relocate.inUseUnknown": "这个文件夹已经是另一个项目。",
  "projects.relocate.pathFailed": "无法使用这个文件夹。",
  "projects.relocate.failed": "无法重新定位项目。",
  "projects.reveal.failed": "无法在文件管理器中显示这个文件夹。",
  "projects.remove.title": "移除项目“{name}”？",
  "projects.remove.body": "只从 Sokami 中移除，不会删除磁盘上的文件。这个项目的会话会移到“会话”分组。",
  "projects.remove.cancel": "取消",
  "projects.remove.confirm": "移除项目",
  "projects.remove.failed": "无法移除项目。",
  "projects.error.notFound": "这个项目已不存在。",
} satisfies Dictionary<"projects">;

declare module "@sokami/desktop-i18n" {
  interface Messages {
    projects: typeof zhCN;
  }
}
