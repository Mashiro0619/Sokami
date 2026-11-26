// The dictionary of the desktop plugin `composer`.

import type { Dictionary } from "@sokami/desktop-i18n";

export const zhCN = {
  "composer.input.placeholder": "输入消息…",
  "composer.input.label": "消息",
  "composer.input.tooLong": "内容太长，超出的部分没有粘贴进来。",
  "composer.input.noFiles": "现在还不能发送文件和图片。",
  "composer.send.send": "发送",
  "composer.send.sending": "正在发送…",
  "composer.send.stop": "停止",
  "composer.send.stopping": "正在停止…",
  "composer.send.disconnected": "与后台进程的连接已断开",
  "composer.send.modelsFailed": "无法加载模型配置",
  "composer.send.noModel": "先添加一个模型",
  "composer.send.modelMissing": "先选择一个模型",
  "composer.send.protocolUnsupported": "先重新选择协议",
  "composer.send.reasoningUnsupported": "先重新选择思考强度",
  "composer.send.waitForReply": "回复结束后才能发送。",
  "composer.error.alreadyRunning": "上一条回复还在进行。等它结束，或先停止它。",
  "composer.error.sessionNotFound": "这个会话已不存在。",
  "composer.error.projectNotFound": "这个项目已不存在。换一个项目，或不使用项目。",
  "composer.error.modelUnavailable": "选定的模型已不存在。重新选择一个模型。",
  "composer.error.protocolUnsupported": "这个模型不支持当前的协议。重新选择协议。",
  "composer.error.reasoningUnsupported": "这个模型不支持当前的思考强度。重新选择思考强度。",
  "composer.error.invalid": "这条消息无法发送。原因见详情。",
  "composer.error.failed": "无法发送。原因见详情。",
  "composer.error.stopFailed": "无法停止这次回复。",
  "composer.error.dismiss": "关闭",
  "composer.command.send": "发送",
  "composer.command.stop": "停止",
  "composer.command.focus": "聚焦输入区",
  "composer.settings.inputGroup": "输入",
  "composer.settings.sendKey": "发送消息",
  "composer.settings.sendKey.enter": "Enter",
  "composer.settings.sendKey.ctrlEnter": "Ctrl+Enter",
  "composer.settings.saveFailed": "无法保存设置。",
} satisfies Dictionary<"composer">;

declare module "@sokami/desktop-i18n" {
  interface Messages {
    composer: typeof zhCN;
  }
}
