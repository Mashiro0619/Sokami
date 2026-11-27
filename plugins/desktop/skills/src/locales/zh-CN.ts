import type { Dictionary } from "@sokami/desktop-i18n";

export const zhCN = {
  "skills.settings.title": "技能",
  "skills.settings.keywords": "skills 技能 斜杠 命令 agents claude codex cursor 导入",
  "skills.settings.subtitle":
    "仅启用已安装到 Sokami 或显式信任的技能。可随时从 .agents、.claude、.codex 等外部工具目录浏览并按需导入，不会自动启用。",
  "skills.settings.tabInstalled": "已安装（{count}）",
  "skills.settings.tabDiscover": "发现外部技能（{count}）",
  "skills.settings.searchPlaceholder": "搜索技能名称、描述或来源…",
  "skills.settings.clearSearch": "清除搜索",
  "skills.settings.refresh": "重新扫描",
  "skills.settings.addDir": "添加目录",
  "skills.settings.pickDirTitle": "选择自定义技能扫描目录",
  "skills.settings.rootsTitle": "生效扫描目录",
  "skills.settings.rootsHint": "仅扫描 Sokami 托管目录、自定义目录与当前项目目录（共 {count} 个）",
  "skills.settings.openFolder": "在资源管理器中显示",
  "skills.settings.removeDir": "移除自定义目录",
  "skills.settings.removeSkill": "从 Sokami 移除此技能",
  "skills.settings.removeDone": "已从 Sokami 移除技能 /{name}（不影响外部原目录）。",
  "skills.settings.emptyTitle": "尚未安装任何技能",
  "skills.settings.empty":
    "Sokami 不会未经许可自动导入其他工具的技能。你可以前往「发现外部技能」挑选导入，或添加自定义技能目录。",
  "skills.settings.emptyDiscoverCta": "浏览发现的 {count} 个外部技能",
  "skills.settings.noMatch": "没有匹配当前筛选条件的技能。",
  "skills.settings.sourceProject": "项目技能",
  "skills.settings.sourceExtra": "自定义目录",
  "skills.settings.sourceUser": "Sokami 全局技能",
  "skills.settings.sourcePlugin": "插件与内置技能",
  "skills.settings.groupTitle": "{label}（{count}）",
  "skills.settings.sourceChip": "{label}（{count}）",
  "skills.settings.shadowed": "已被 {by} 覆盖",
  "skills.settings.manualOnly": "仅手动 / 调用",
  "skills.settings.diagnosticsTitle": "解析警告（{count}）",
  "skills.settings.toggleFailed": "更新技能状态失败。",
  "skills.settings.refreshDone": "已重新扫描：{count} 个已安装，发现 {externalCount} 个外部技能。",
  "skills.settings.actionFailed": "操作失败，请稍后重试。",
  "skills.settings.untrustedBanner": "当前项目包含 {count} 个项目级技能，尚未受信任，不会注入上下文或覆盖全局技能。",
  "skills.settings.trustedBanner": "已信任当前项目的 {count} 个项目级技能（按内容摘要校验，文件变更后自动失效）。",
  "skills.settings.trustProject": "信任项目技能",
  "skills.settings.revokeTrust": "撤销信任",
  "skills.settings.untrustedBadge": "未信任",
  "skills.settings.trustDone": "已信任当前项目的技能配置。",
  "skills.settings.revokeDone": "已撤销当前项目的技能信任。",
  "skills.settings.discoverHint":
    "以下为在本机 .agents、.claude、.codex、.cursor、.gemini 等目录只读发现的技能（相同内容已自动去重）。点击「导入」会复制到 Sokami 独立目录，不会修改原文件。",
  "skills.settings.discoverEmpty": "未在本机外部工具目录中发现可导入的技能。",
  "skills.settings.discoverListTitle": "可导入的外部技能（{count}）",
  "skills.settings.filterAllSources": "全部来源（{count}）",
  "skills.settings.companionCount": "+{count} 附件",
  "skills.settings.importAction": "导入",
  "skills.settings.reimportUpdate": "更新导入",
  "skills.settings.statusImported": "已导入",
  "skills.settings.importAll": "导入全部未导入（{count}）",
  "skills.settings.importDoneOne": "已导入技能 /{name} 到 Sokami。",
  "skills.settings.importSkipped": "技能 /{name} 已存在，已跳过。",
  "skills.settings.importBatchDone": "批量导入完成：成功 {imported} 个，跳过 {skipped} 个。",
} satisfies Dictionary<"skills">;

declare module "@sokami/desktop-i18n" {
  interface Messages {
    skills: typeof zhCN;
  }
}
