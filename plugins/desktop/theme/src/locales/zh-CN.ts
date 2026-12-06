// The dictionary of the desktop plugin `theme`.

import type { Dictionary } from "@sokami/desktop-i18n";

export const zhCN = {
  "theme.appearance.title": "外观",
  "theme.appearance.keywords":
    "主题 深色 浅色 暗黑 跟随系统 色盘 配色 中性 暖灰 锌灰 紫灰 橄榄 雾蓝 褐灰 字体 中文 英文 等宽 代码 Geist 微软雅黑 预览",
  "theme.appearance.themeGroup": "主题",
  "theme.appearance.mode": "主题模式",
  "theme.appearance.modeSystem": "跟随系统",
  "theme.appearance.modeLight": "浅色",
  "theme.appearance.modeDark": "深色",
  "theme.appearance.baseColor": "基础色盘",
  "theme.appearance.baseColorDesc": "shadcn 官方 7 套中性色阶，同时适配浅色与深色模式。",
  "theme.appearance.palette.neutral": "Neutral",
  "theme.appearance.palette.stone": "Stone",
  "theme.appearance.palette.zinc": "Zinc",
  "theme.appearance.palette.mauve": "Mauve",
  "theme.appearance.palette.olive": "Olive",
  "theme.appearance.palette.mist": "Mist",
  "theme.appearance.palette.taupe": "Taupe",
  "theme.appearance.baseColorSaveFailed": "无法保存色盘设置。",
  "theme.appearance.systemLight": "系统现在是浅色。",
  "theme.appearance.systemDark": "系统现在是深色。",
  "theme.appearance.disconnected": "与后台进程的连接已断开，暂时不能修改。",
  "theme.appearance.saveFailed": "无法保存主题设置。",
  "theme.appearance.fontsGroup": "字体",
  "theme.appearance.fontCjk": "中文字体",
  "theme.appearance.fontCjkDesc": "用于界面与对话中的中文字符和中文标点。",
  "theme.appearance.fontCjkDefault": "默认（微软雅黑）",
  "theme.appearance.fontLatin": "其他语言字体",
  "theme.appearance.fontLatinDesc": "单个字体，用于英文、数字、符号及其他非中文字符。",
  "theme.appearance.fontLatinDefault": "默认（Geist）",
  "theme.appearance.fontMono": "代码字体",
  "theme.appearance.fontMonoDesc": "用于代码块、行内代码与命令输出，其中的中文回退到中文字体。",
  "theme.appearance.fontMonoDefault": "默认（Geist Mono）",
  "theme.appearance.fontSearch": "搜索已安装字体…",
  "theme.appearance.fontEmpty": "没有匹配的字体。",
  "theme.appearance.fontLoading": "正在读取系统字体…",
  "theme.appearance.fontLoadFailed": "未能读取系统字体列表，当前可恢复为默认字体。",
  "theme.appearance.fontLoadRetry": "重试",
  "theme.appearance.fontGroupDefault": "默认",
  "theme.appearance.fontGroupCjk": "中文字体",
  "theme.appearance.fontGroupLatin": "西文与通用字体",
  "theme.appearance.fontGroupMono": "等宽字体",
  "theme.appearance.fontGroupOther": "其他已安装字体",
  "theme.appearance.fontGroupCurrent": "当前设置",
  "theme.appearance.fontResetAll": "恢复默认字体",
  "theme.appearance.fontSaveFailed": "无法保存字体设置。",
  "theme.appearance.fontPreviewLabel": "实时预览",
  "theme.appearance.fontPreviewHeading": "Sokami 界面与正文预览 · Typography 2026",
  "theme.appearance.fontPreviewBody": "中英文独立生效：The quick brown fox jumps over 0123456789（，。！？）",
  "theme.appearance.fontPreviewCode": 'const label = "你好，Sokami"; // 0O 1lI => !==',
} satisfies Dictionary<"theme">;

declare module "@sokami/desktop-i18n" {
  interface Messages {
    theme: typeof zhCN;
  }
}
