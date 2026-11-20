// The dictionary of the desktop plugin `projects`.

import type { Dictionary } from "@sokami/desktop-i18n";

export const zhCN = {
  "projects.sidebar.label": "工程",
  "projects.sidebar.add": "添加工程",
  "projects.sidebar.emptyHint": "把一个文件夹添加为工程，相关的会话会归在它下面。",
  "projects.sidebar.loading": "正在加载工程…",
  "projects.sidebar.loadFailed": "无法加载工程。",
  "projects.sidebar.retry": "重试",
  "projects.sidebar.disconnected": "与后台进程的连接已断开",
  "projects.row.newSession": "在此工程新建会话",
  "projects.row.more": "更多操作",
  "projects.row.folderMissing": "找不到文件夹：{path}",
  "projects.row.dismissError": "关闭",
  "projects.menu.rename": "重命名",
  "projects.menu.reveal": "在文件管理器中显示",
  "projects.menu.relocate": "重新定位…",
  "projects.menu.remove": "移除工程",
  "projects.command.add": "添加工程",
  "projects.command.rename": "重命名工程",
  "projects.command.reveal": "在文件管理器中显示",
  "projects.command.relocate": "重新定位工程",
  "projects.command.remove": "移除工程",
  "projects.add.dialogTitle": "选择工程文件夹",
  "projects.add.exists": "这个文件夹已经添加过。",
  "projects.add.notFound": "无法添加：找不到这个文件夹。",
  "projects.add.inaccessible": "无法添加：无法访问这个文件夹。",
  "projects.add.failed": "无法添加工程。",
  "projects.rename.label": "工程名称",
  "projects.rename.failed": "无法重命名工程。",
  "projects.relocate.dialogTitle": "选择工程“{name}”的新位置",
  "projects.relocate.inUse": "这个文件夹已经是工程“{name}”。",
  "projects.relocate.inUseUnknown": "这个文件夹已经是另一个工程。",
  "projects.relocate.pathFailed": "无法使用这个文件夹。",
  "projects.relocate.failed": "无法重新定位工程。",
  "projects.reveal.failed": "无法在文件管理器中显示这个文件夹。",
  "projects.remove.title": "移除工程“{name}”？",
  "projects.remove.body": "只从 Sokami 中移除，不会删除磁盘上的文件。这个工程的会话会移到“会话”分组。",
  "projects.remove.cancel": "取消",
  "projects.remove.confirm": "移除工程",
  "projects.remove.failed": "无法移除工程。",
  "projects.error.notFound": "这个工程已不存在。",
} satisfies Dictionary<"projects">;

declare module "@sokami/desktop-i18n" {
  interface Messages {
    projects: typeof zhCN;
  }
}
