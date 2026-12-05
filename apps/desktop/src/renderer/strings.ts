// The dictionary of the startup view and the startup failure view. zh-CN only; the entry does not go through i18n.

/** Every sentence the two views can show. `{name}` marks a parameter. */
export const strings = {
  "boot.name": "Sokami",
  "boot.starting": "正在启动…",
  "failure.title": "Sokami 无法启动",
  "failure.profile": "配置文件 profile.patch.json 有错误。改好之后重新打开 Sokami。",
  "failure.hostPlugin": "后台的 {id} 没有启动：{message}",
  "failure.hostWaiting": "后台有插件缺少它依赖的服务，没有启动。",
  "failure.hostNotStarted": "后台进程没有启动。",
  "failure.versionMismatch": "界面与后台进程的版本不一致。重新安装 Sokami 可以解决。",
  "failure.desktopPlugin": "界面的 {id} 没有启动：{message}",
  "failure.desktopWaiting": "界面有插件缺少它依赖的服务，没有启动。",
  "failure.hostNoResponse": "后台进程没有响应。可以再等一次，或者退出后重新打开 Sokami。",
  "failure.desktopNoResult": "界面没有完成启动。可以再试一次。",
  "failure.entryError": "界面启动时出错。",
  "failure.rootEmpty": "没有可以显示的界面。请检查 profile.patch.json 里停用的插件。",
  "failure.rootFailed": "界面出错，无法继续显示。",
  "failure.code.storage.newer_schema": "数据由更新版本的 Sokami 创建，当前版本无法读取。",
  "failure.code.storage.open_failed": "无法打开数据库。",
  "failure.code.storage.migration_failed": "数据升级失败，数据保持原样。",
  "failure.code.logger.open_failed": "无法写入日志文件。",
  "failure.details": "详情",
  "failure.copy": "复制",
  "failure.copied": "已复制",
  "failure.retry": "重试",
  "failure.retrySafeMode": "不加载插件并重试",
  "failure.restartingHost": "正在重新启动后台进程，最多需要 10 秒…",
  "failure.openLogs": "打开日志文件夹",
  "failure.actionFailed": "操作没有完成。",
} as const;

/** A key of the dictionary. */
export type StringKey = keyof typeof strings;

/** Returns the sentence for `key` with its parameters filled in. */
export function t(key: StringKey, params: Record<string, string> = {}): string {
  return strings[key].replace(/\{(\w+)\}/g, (placeholder, name: string) => params[name] ?? placeholder);
}

/** The sentence for a startup error code of a plugin, when the dictionary has one. */
export function codeKey(code: string | undefined): StringKey | undefined {
  const key = `failure.code.${code}`;
  return key in strings ? (key as StringKey) : undefined;
}
