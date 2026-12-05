// Simplified Chinese strings for `@sokami/desktop-notifications`.

import type { Dictionary } from "@sokami/desktop-i18n";

export const zhCN = {
  "notifications.settings.title": "通知与提示音",
  "notifications.settings.keywords": "notifications 通知 提醒 音效 声音 提示音 审批 完成 失败 Windows",
  "notifications.settings.subtitle":
    "当窗口在后台或对应会话未在当前屏幕显示时发送 Windows 系统通知，点击通知即可直达该会话；正在注视的会话自动免打扰。",
  "notifications.settings.approvalTitle": "等待审批 / 澄清 / 计划确认时提醒",
  "notifications.settings.approvalDesc": "当 Agent 需要你批准危险操作、回答澄清问题或确认实施计划时发送通知。",
  "notifications.settings.completedTitle": "对话回合完成时提醒",
  "notifications.settings.completedDesc": "当后台或非当前可见会话的 Agent 完成回复时发送通知。",
  "notifications.settings.failedTitle": "对话出错或异常失败时提醒",
  "notifications.settings.failedDesc": "当会话请求出错或执行异常中止时发送通知。",
  "notifications.settings.soundTitle": "启用轻柔提示音",
  "notifications.settings.soundDesc": "默认关闭。开启后由应用播放轻柔提示音，并自动静音系统默认提示音避免叠音。",
  "notifications.settings.testNotify": "发送测试通知",
  "notifications.settings.testSound": "试听提示音",
  "notifications.settings.testSent": "已发送系统通知",
  "notifications.settings.testUnsupported": "当前环境不支持原生系统通知",
  "notifications.settings.testSoundPlayed": "已播放提示音",
  "notifications.settings.testSoundFailed": "提示音播放失败：系统音频不可用或被自动播放策略拦截",
  "notifications.settings.actionFailed": "操作失败：{message}",
  "notifications.toast.approvalTitle": "需要你的确认 · {session}",
  "notifications.toast.clarificationTitle": "Agent 需要你补充信息 · {session}",
  "notifications.toast.planTitle": "方案待确认 · {session}",
  "notifications.toast.completedTitle": "回复已完成 · {session}",
  "notifications.toast.completedBody": "点击回到该会话查看结果。",
  "notifications.toast.failedTitle": "会话执行失败 · {session}",
  "notifications.toast.failedBody": "点击查看错误详情并决定是否重试。",
  "notifications.toast.testTitle": "Sokami 测试通知",
  "notifications.toast.testBody": "Windows 系统通知已就绪，点击可聚焦 Sokami 窗口。",
  "notifications.toast.untitled": "未命名会话",
} satisfies Dictionary<"notifications">;

declare module "@sokami/desktop-i18n" {
  interface Messages {
    notifications: typeof zhCN;
  }
}
