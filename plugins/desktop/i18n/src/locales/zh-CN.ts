// The dictionary of the desktop plugin `i18n` itself: the words its format functions use.

import type { Dictionary } from "../types.ts";

export const zhCN = {
  "i18n.time.justNow": "刚刚",
  "i18n.time.yesterday": "昨天",
  "i18n.duration.underSecond": "不到 1 秒",
  "i18n.duration.seconds": "{seconds} 秒",
  "i18n.duration.minutes": "{minutes} 分",
  "i18n.duration.minutesSeconds": "{minutes} 分 {seconds} 秒",
  "i18n.duration.hours": "{hours} 小时",
  "i18n.duration.hoursMinutes": "{hours} 小时 {minutes} 分",
  "i18n.markdown.image": "图片：{label}",
  "i18n.markdown.imagePending": "图片…",
  "i18n.markdown.openLink": "在外部浏览器中打开",
  "i18n.markdown.openLinkInBrowser": "在内置浏览器中打开",
  "i18n.markdown.copyLink": "复制链接地址",
  "i18n.markdown.copyCode": "复制",
  "i18n.markdown.copied": "已复制",
  "i18n.markdown.copyCodeStreaming": "正在生成，完成后可复制",
  "i18n.markdown.wrapCode": "自动换行",
  "i18n.markdown.unwrapCode": "取消换行",
  "i18n.markdown.preview": "预览",
  "i18n.markdown.source": "查看源码",
  "i18n.markdown.zoom": "放大查看",
  "i18n.markdown.zoomIn": "放大",
  "i18n.markdown.zoomOut": "缩小",
  "i18n.markdown.zoomReset": "重置缩放",
  "i18n.markdown.refresh": "重新运行",
  "i18n.markdown.download": "下载文件",
  "i18n.markdown.openInWorkbench": "在工作台打开",
  "i18n.markdown.rendering": "正在渲染图表…",
  "i18n.markdown.renderError": "渲染失败：{message}",
  "i18n.markdown.close": "关闭",
  "i18n.markdown.mathTitle": "数学公式",
  "i18n.markdown.mermaidTitle": "Mermaid 图表",
  "i18n.markdown.htmlTitle": "HTML 预览",
  "i18n.markdown.svgTitle": "SVG 预览",
  "i18n.markdown.sandboxBadge": "离线沙箱",
} satisfies Dictionary<"i18n">;

declare module "../types.ts" {
  interface Messages {
    i18n: typeof zhCN;
  }
}
