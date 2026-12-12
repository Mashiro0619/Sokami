// Dictionary of the desktop plugin `files`.

import type { Dictionary } from "@sokami/desktop-i18n";

export const zhCN = {
  "files.tree.tabTitle": "文件",
  "files.tree.launcher": "文件",
  "files.tree.searchPlaceholder": "搜索文件名（Ctrl+P）…",
  "files.tree.clearSearch": "清除搜索",
  "files.tree.refresh": "刷新目录",
  "files.tree.toggleHidden": "显示或隐藏 .git 目录",
  "files.tree.emptyNoProjectTitle": "未选择项目",
  "files.tree.emptyNoProjectDesc": "选择一个本地项目后，可在这里浏览目录、搜索文件并进行轻量编辑。",
  "files.tree.emptyDir": "此目录为空",
  "files.tree.noMatches": "没有匹配的文件",
  "files.tree.loading": "正在加载目录…",
  "files.tree.loadFailed": "无法读取目录",
  "files.tree.retry": "重试",
  "files.tree.truncated": "结果已截断，请输入更精确的文件名",
  "files.tree.menuOpen": "在编辑区打开",
  "files.tree.menuQuotePath": "引用路径到对话框",
  "files.tree.menuOpenIde": "在外部编辑器中打开",
  "files.tree.menuCopyRelPath": "复制相对路径",
  "files.tree.menuReveal": "在资源管理器中显示",
  "files.tree.copiedPath": "已复制路径：{path}",

  "files.editor.closeUnavailable": "无法通知主窗口保护未保存内容，请先手动保存。",
  "files.editor.save": "保存",
  "files.editor.saving": "保存中…",
  "files.editor.saved": "已保存 {path}",
  "files.editor.unsaved": "未保存",
  "files.editor.quoteSelection": "引用到对话框",
  "files.editor.quoted": "已将代码选区加入对话框",
  "files.editor.openInIde": "在外部编辑器中打开",
  "files.editor.reload": "重新加载",
  "files.editor.ignore": "忽略",
  "files.editor.diskChangedBanner": "该文件已在磁盘上被外部修改。",
  "files.editor.loading": "正在读取文件…",
  "files.editor.loadFailed": "无法读取文件",
  "files.editor.binaryTitle": "二进制或非 UTF-8 文件",
  "files.editor.binaryDesc": "内置轻编辑器不支持直接查看二进制文件，可使用外部编辑器或系统程序打开。",
  "files.editor.tooLargeTitle": "文件过大",
  "files.editor.tooLargeDesc": "该文件超过 {maxMb} MB 的轻编辑上限，建议使用外部编辑器打开。",
  "files.editor.saveFailed": "保存失败：{reason}",
  "files.editor.lineCol": "第 {line} 行，第 {col} 列",
  "files.editor.diagnosticsCount": "{count} 项诊断",

  "files.conflict.title": "保存冲突：文件已被外部修改",
  "files.conflict.description": "「{path}」已变更。核对三个版本，可在本地栏合并修改。保存前会再次检查磁盘版本。",
  "files.conflict.cancel": "取消",
  "files.conflict.reload": "放弃改动并重新加载",
  "files.editor.saveAs": "另存副本",
  "files.conflict.original": "原始版本",
  "files.conflict.disk": "当前磁盘版本",
  "files.conflict.local": "本地版本 · 可手动合并",
  "files.conflict.absent": "文件已删除",
  "files.conflict.deleted": "磁盘上的「{path}」已删除。重新创建会保留本地内容、BOM 和换行格式。",
  "files.conflict.recreate": "重新创建文件",
  "files.conflict.overwrite": "保存合并内容并替换磁盘版本",

  "files.dirtyClose.title": "关闭未保存的文件？",
  "files.dirtyClose.description": "“{path}”有尚未保存的更改，关闭后这些修改将会丢失。",
  "files.dirtyClose.cancel": "继续编辑",
  "files.dirtyClose.discard": "不保存并关闭",
  "files.dirtyClose.saveAndClose": "保存并关闭",
  "files.reloadDirty.title": "放弃本地修改并重新加载？",
  "files.reloadDirty.description": "“{path}”包含尚未保存的修改，从磁盘重新加载后这些修改将会丢失。",
  "files.reloadDirty.cancel": "保留本地修改",
  "files.reloadDirty.confirm": "放弃并重新加载",

  "files.command.quickOpen": "快速打开项目文件",
  "files.tree.ariaLabel": "项目文件树",
  "files.tree.searchFailed": "搜索文件失败。",
} satisfies Dictionary<"files">;

declare module "@sokami/desktop-i18n" {
  interface Messages {
    files: typeof zhCN;
  }
}
