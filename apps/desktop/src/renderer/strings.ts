// Bilingual (`zh-CN` / `en-US`) dictionary for the startup view and startup failure view (runs before i18n mounts).

const zhCN = {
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
  "failure.code.storage.backup_failed": "升级前无法创建数据库备份，已中止启动以保护原有数据。",
  "failure.code.protocol.forbidden": "无权执行此操作。",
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

/** Every sentence the two views can show. `{name}` marks a parameter. */
export const strings = zhCN;

/** A key of the dictionary. */
export type StringKey = keyof typeof zhCN;

export const enUS: Record<StringKey, string> = {
  "boot.name": "Sokami",
  "boot.starting": "Starting…",
  "failure.title": "Sokami Failed to Start",
  "failure.profile": "There is an error in profile.patch.json. Fix it and reopen Sokami.",
  "failure.hostPlugin": "Host plugin {id} failed to start: {message}",
  "failure.hostWaiting": "Some Host plugins are waiting on missing dependencies.",
  "failure.hostNotStarted": "The Host background process did not start.",
  "failure.versionMismatch": "The UI and Host versions do not match. Reinstalling Sokami should fix this.",
  "failure.desktopPlugin": "Desktop plugin {id} failed to start: {message}",
  "failure.desktopWaiting": "Some desktop plugins are waiting on missing dependencies.",
  "failure.hostNoResponse": "The Host process is not responding. Wait again or quit and reopen Sokami.",
  "failure.desktopNoResult": "The interface did not finish starting. Please try again.",
  "failure.entryError": "An error occurred while starting the interface.",
  "failure.rootEmpty": "No interface could be rendered. Check disabled plugins in profile.patch.json.",
  "failure.rootFailed": "The interface encountered an error and could not continue.",
  "failure.code.storage.newer_schema": "Data was created by a newer version of Sokami and cannot be read.",
  "failure.code.storage.open_failed": "Could not open the database.",
  "failure.code.storage.migration_failed": "Data upgrade failed. Your previous data remains intact.",
  "failure.code.storage.backup_failed":
    "Could not create a pre-upgrade database backup. Startup was halted to protect your data.",
  "failure.code.protocol.forbidden": "Permission denied for this operation.",
  "failure.code.logger.open_failed": "Could not write to the log file.",
  "failure.details": "Details",
  "failure.copy": "Copy",
  "failure.copied": "Copied",
  "failure.retry": "Retry",
  "failure.retrySafeMode": "Retry Without Plugins",
  "failure.restartingHost": "Restarting background process (up to 10s)…",
  "failure.openLogs": "Open Logs Folder",
  "failure.actionFailed": "Action could not be completed.",
};

function currentBootLocale(): "zh-CN" | "en-US" {
  // Prefer live `<html lang>` over immutable `boot.locale` so mid-session switches update late crash views.
  if (typeof document !== "undefined") {
    const lang = document.documentElement?.lang;
    if (lang === "en-US" || lang === "zh-CN") return lang;
  }
  const fromBridge =
    typeof window !== "undefined"
      ? (window as unknown as { sokami?: { boot?: { locale?: string } } }).sokami?.boot?.locale
      : undefined;
  return fromBridge === "en-US" ? "en-US" : "zh-CN";
}

/** Returns the sentence for `key` with its parameters filled in. */
export function t(key: StringKey, params: Record<string, string> = {}, locale?: "zh-CN" | "en-US"): string {
  const table = (locale ?? currentBootLocale()) === "en-US" ? enUS : zhCN;
  return table[key].replace(/\{(\w+)\}/g, (placeholder, name: string) =>
    Object.hasOwn(params, name) ? (params[name] ?? placeholder) : placeholder,
  );
}

/** The sentence for a startup error code of a plugin, when the dictionary has one. */
export function codeKey(code: string | undefined): StringKey | undefined {
  const key = `failure.code.${code}`;
  return key in zhCN ? (key as StringKey) : undefined;
}
