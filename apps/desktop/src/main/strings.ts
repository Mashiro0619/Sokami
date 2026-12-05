// The text of the system dialogs the main process shows. zh-CN only, like the rest of the interface.

/** Every sentence a system dialog of the main process can show. `{name}` marks a parameter. */
export const strings = {
  "error.title": "Sokami 无法启动",
  "error.homeNotAbsolute": "环境变量 SOKAMI_HOME 必须是绝对路径。当前的值：{value}",
  "error.bootstrapInvalid": "数据目录配置文件 bootstrap.json 无效：{path}（{reason}）",
  "error.dataDirUnusable": "无法创建或写入数据目录：{path}（{reason}）",
  "error.rendererLoadFailed": "界面无法加载（{reason}）。",
  "renderer.gone": "界面进程已停止。",
  "renderer.goneDetail": "你可以重新加载界面，或退出应用。",
  "renderer.goneDetailSafeMode": "你可以重新加载界面、禁用外部插件并重启，或退出应用。",
  "renderer.unresponsive": "界面暂时没有响应。",
  "renderer.unresponsiveDetail": "你可以继续等待，或重启应用。",
  "renderer.unresponsiveDetailSafeMode": "你可以继续等待、重启应用，或禁用外部插件并重启。",
  "renderer.wait": "继续等待",
  "renderer.reload": "重新加载",
  "renderer.restart": "重启",
  "renderer.restartSafeMode": "禁用外部插件并重启",
  "renderer.quit": "退出",
  "error.mainCrashed": "Sokami 遇到错误，需要关闭。详情在日志文件夹的 main 日志里。",
  "homeChange.title": "确认更改数据目录",
  "homeChange.migrateMessage": "将 Sokami 数据迁移到新目录并重启？",
  "homeChange.migrateRemoveMessage": "迁移数据并永久删除原数据目录？",
  "homeChange.switchMessage": "切换 Sokami 数据目录并重启？",
  "homeChange.detailMigrate":
    "当前目录：{source}\n目标目录：{target}\n\n确认后会暂停后台进程，将全部数据复制到目标目录并重启应用。原目录会保留。",
  "homeChange.detailMigrateRemove":
    "当前目录：{source}\n目标目录：{target}\n\n警告：迁移校验通过后，将永久删除原数据目录及其全部文件，且无法撤销。",
  "homeChange.detailSwitch":
    "当前目录：{source}\n目标目录：{target}\n\n确认后会直接切换到目标目录并重启应用，不复制也不修改原目录内容。\n\n提示：若目标目录来自其他设备或缺少对应的本机 Windows 加密密钥（DPAPI），原有 API 密钥与登录凭据可能无法解密，切换后需重新填写。",
  "homeChange.confirmMigrate": "迁移并重启",
  "homeChange.confirmMigrateRemove": "迁移并删除原目录",
  "homeChange.confirmSwitch": "切换并重启",
  "homeChange.cancel": "取消",
  "context.undo": "撤销",
  "context.redo": "重做",
  "context.cut": "剪切",
  "context.copy": "复制",
  "context.paste": "粘贴",
  "context.selectAll": "全选",
} as const;

/** Returns the sentence for `key` with its parameters filled in. */
export function text(key: keyof typeof strings, params: Record<string, string> = {}): string {
  return strings[key].replace(/\{(\w+)\}/g, (placeholder, name: string) => params[name] ?? placeholder);
}
