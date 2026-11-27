// Dictionary for the desktop plugin `panel`.

import type { Dictionary } from "@sokami/desktop-i18n";

export const zhCN = {
  "panel.title": "工作台",
  "panel.backToChat": "返回对话",
  "panel.closePanel": "收起工作台",
  "panel.closeTab": "关闭标签页",
  "panel.tabsLabel": "工作台标签页",
  "panel.emptyTitle": "工作台已就绪",
  "panel.emptyDescription": "在这里查看本轮代码改动、浏览与编辑项目文件、管理 Git 或检查代码问题。",
  "panel.emptyNoProject": "选择或打开一个项目会话后，即可在此使用工作台工具。",
  "panel.unknownKindTitle": "无法显示此标签页",
  "panel.unknownKindDescription": "提供「{kind}」视图的插件当前未启用。",
  "panel.ide.open": "打开",
  "panel.ide.openIn": "在 {name} 中打开",
  "panel.ide.openInCustom": "使用自定义命令打开",
  "panel.ide.openInExplorer": "在文件资源管理器中显示",
  "panel.ide.chooseMenu": "选择外部编辑器",
  "panel.ide.detectedGroup": "已安装的编辑器",
  "panel.ide.noneDetected": "未检测到已安装的编辑器",
  "panel.ide.refresh": "重新检测编辑器",
  "panel.ide.refreshing": "正在检测…",
  "panel.ide.openSettings": "工作台设置…",
  "panel.ide.openFailed": "无法打开外部编辑器：{reason}",
  "panel.ide.errorNotFound": "未找到所选编辑器，请重新检测或检查设置。",
  "panel.ide.errorTargetMissing": "目标路径不存在，请检查项目文件夹位置。",
  "panel.ide.errorInvalidCustom": "自定义命令模板无效，请到设置 → 工作台中检查。",
  "panel.settings.title": "工作台",
  "panel.settings.keywords":
    "工作台 面板 外部 编辑器 IDE VS Code Cursor Windsurf Antigravity JetBrains 终端 Diff 审查 诊断 LSP",
  "panel.settings.ideGroup": "外部编辑器",
  "panel.settings.preferredIde": "默认编辑器",
  "panel.settings.preferredIdeDesc": "点击标题栏「打开」或在文件树、编辑器中跳转时使用的外部工具。",
  "panel.settings.ideAuto": "自动选择（{name}）",
  "panel.settings.ideAutoEmpty": "自动选择（未检测到编辑器）",
  "panel.settings.ideCustom": "自定义命令",
  "panel.settings.redetect": "重新检测",
  "panel.settings.customCommand": "自定义命令模板",
  "panel.settings.customCommandDesc":
    "支持占位符 {dir}、{file}、{line}、{col}，例如 code {dir} --goto {file}:{line}:{col}。",
  "panel.settings.customCommandPlaceholder": '例如 "D:\\Tools\\editor.exe" {dir}',
  "panel.settings.save": "保存",
  "panel.settings.saved": "已保存",
  "panel.settings.saveFailed": "无法保存设置。",
  "panel.settings.disconnected": "与后台进程的连接已断开。",
} satisfies Dictionary<"panel">;

export type PanelMessageKey = keyof typeof zhCN;

declare module "@sokami/desktop-i18n" {
  interface Messages {
    panel: typeof zhCN;
  }
}
