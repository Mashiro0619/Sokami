// Simplified Chinese strings for `@sokami/desktop-memory`.

import type { Dictionary } from "@sokami/desktop-i18n";

export const zhCN = {
  "memory.settings.title": "透明记忆",
  "memory.settings.keywords": "memory 记忆 MEMORY.md 长期记忆 墓碑 提炼 偏好",
  "memory.settings.subtitle":
    "所有记忆均以透明 Markdown 文件保存在本机磁盘，可随时手动增删改；删除记忆会写入防复活墓碑，防止后台提炼再次写回。",
  "memory.settings.distillTitle": "启用后台自动提炼（可选）",
  "memory.settings.distillDesc":
    "默认关闭。开启后将在多轮对话空闲 5 分钟后自动提炼增量记忆（始终跳过已被墓碑屏蔽的主题与内容）。",
  "memory.settings.distillModelLabel": "提炼使用模型",
  "memory.settings.distillModelDefault": "使用默认模型",
  "memory.settings.distillNow": "从当前会话提炼",
  "memory.settings.distillRunning": "提炼中…",
  "memory.settings.distillNoSession": "请先打开一个已有会话再手动提炼",
  "memory.settings.distillDone": "提炼完成：新增/更新 {saved} 条，跳过墓碑 {skipped} 条",
  "memory.settings.tabGlobal": "全局记忆（{count}）",
  "memory.settings.tabProject": "当前项目记忆（{count}）",
  "memory.settings.tabTombstones": "防复活墓碑（{count}）",
  "memory.settings.newMemory": "新建记忆",
  "memory.settings.openDir": "打开目录",
  "memory.settings.refresh": "刷新",
  "memory.settings.noProject": "当前未选中项目。切换至任意项目会话后可管理项目级记忆。",
  "memory.settings.emptyScope": "此作用域下暂无记忆文件。你可以手动新建，或在对话中让 Agent 使用 memory_save 保存。",
  "memory.settings.emptyTombstones": "暂无墓碑记录。删除任何记忆后，其防复活摘要会显示在这里。",
  "memory.settings.indexHeading": "MEMORY.md 索引预览",
  "memory.settings.indexEmpty": "（暂无索引条目）",
  "memory.settings.editorTitleCreate": "新建记忆文件",
  "memory.settings.editorTitleEdit": "编辑记忆：{slug}",
  "memory.settings.fieldSlug": "文件名标识（Slug，英文/数字/连字符）",
  "memory.settings.fieldSlugPlaceholder": "user-coding-style",
  "memory.settings.fieldName": "记忆标题",
  "memory.settings.fieldNamePlaceholder": "代码风格偏好",
  "memory.settings.fieldType": "类型",
  "memory.settings.fieldDesc": "一句话摘要（展示在 MEMORY.md 索引）",
  "memory.settings.fieldDescPlaceholder": "用户偏好简短结论与零冗余文档",
  "memory.settings.fieldBody": "Markdown 正文",
  "memory.settings.fieldBodyPlaceholder": "在此编写长期有效的偏好、规范、决策背景或参考链接…",
  "memory.settings.typeUser": "用户画像（user）",
  "memory.settings.typeFeedback": "协作反馈（feedback）",
  "memory.settings.typeProject": "项目背景（project）",
  "memory.settings.typeReference": "外部参考（reference）",
  "memory.settings.save": "保存记忆",
  "memory.settings.cancel": "取消",
  "memory.settings.edit": "编辑",
  "memory.settings.delete": "删除",
  "memory.settings.locateFile": "定位文件",
  "memory.settings.clearTombstone": "清除墓碑",
  "memory.settings.saveSuccess": "记忆已保存并同步 MEMORY.md 索引",
  "memory.settings.deleteSuccess": "已删除记忆并写入防复活墓碑",
  "memory.settings.clearTombstoneSuccess": "已清除该条墓碑，允许后续重新学习该主题",
  "memory.settings.scopeGlobalBadge": "全局",
  "memory.settings.scopeProjectBadge": "项目",
  "memory.settings.tombstoneHash": "内容指纹：{hash}",
  "memory.settings.actionFailed": "操作失败：{message}",
  "memory.settings.deleteConfirmTitle": "删除这条记忆？",
  "memory.settings.deleteConfirmBody": "将删除“{name}”并写入防复活墓碑，此操作无法撤回。",
  "memory.settings.deleteConfirmCancel": "取消",
  "memory.settings.deleteConfirmAction": "删除记忆",
  "memory.settings.discardConfirmTitle": "放弃未保存的修改？",
  "memory.settings.discardConfirmBody": "当前记忆编辑内容尚未保存，离开后将丢失这些修改。",
  "memory.settings.discardConfirmAction": "放弃修改",
} satisfies Dictionary<"memory">;

declare module "@sokami/desktop-i18n" {
  interface Messages {
    memory: typeof zhCN;
  }
}
