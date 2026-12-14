// Bilingual (`zh-CN` / `en-US`) strings for main-process system dialogs, tray menu, and context menus.

export type MainLocale = "zh-CN" | "en-US";

const zhCN = {
  "error.title": "Sokami 无法启动",
  "browser.processGone": "浏览器标签已停止运行。{reason}（{code}）。{hint}",
  "browser.installHint": "请检查当前程序目录是否允许沙箱应用读取和执行文件，也可使用 Windows 安装版。",
  "error.testProfile":
    "测试已停止。请在 SOKAMI_TEST_ROOT 指定的独立目录内配置数据目录和运行时路径。测试不能使用默认个人目录。",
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
  "homeChange.failedTitle": "数据迁移未完成",
  "update.homeOverlap": "请先将数据目录迁移到应用安装目录之外，再安装更新。",
  "homeChange.verifyFailed": "无法验证新目录中的数据或完成旧数据清理。请保留两处数据，并检查主进程日志。",
  "homeChange.candidateRetained":
    "仍在使用原目录。无法确认中断的迁移副本是否完整，已停止清理。请核对副本中的文件，选择空目录重试。\n\n原目录：{source}\n迁移副本：{target}",
  "homeChange.cleanupInterrupted":
    "正在使用新目录。原目录的清理已中断，不会自动继续删除。请核对两处内容后再处理原目录中的剩余文件。\n\n原目录：{source}\n新目录：{target}",
  "homeChange.migrateMessage": "将 Sokami 数据迁移到新目录并重启？",
  "homeChange.migrateRemoveMessage": "迁移数据并永久删除原数据目录？",
  "homeChange.switchMessage": "切换 Sokami 数据目录并重启？",
  "homeChange.detailMigrate":
    "当前目录：{source}\n目标目录：{target}\n\n确认后会暂停后台进程，将全部数据复制到目标目录并重启应用。原目录会保留。",
  "homeChange.detailMigrateRemove":
    "当前目录：{source}\n目标目录：{target}\n\n新目录成功启动并通过验证后，将永久删除已迁移的原数据，操作无法撤销。若旧目录有新修改，将停止清理。",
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
  "tray.tooltipIdle": "Sokami",
  "tray.tooltipBusy": "Sokami — {count} 项后台任务运行中",
  "tray.statusIdle": "状态：空闲",
  "tray.statusBusy": "状态：{count} 项后台任务运行中",
  "tray.open": "打开 Sokami",
  "tray.newWindow": "新建窗口",
  "tray.checkUpdate": "检查更新",
  "tray.restartToUpdate": "重启以更新到 {version}",
  "tray.quit": "退出 Sokami",
  "tray.firstHideTitle": "Sokami 仍在后台运行",
  "tray.firstHideBodyIdle": "点击托盘图标可恢复窗口，右键托盘图标可退出。",
  "tray.firstHideBodyBusy": "当前有 {count} 项后台任务运行中。点击托盘图标可恢复窗口，右键可退出。",
  "documents.title": "未保存的文件",
  "documents.message": "有 {count} 个文件尚未保存。要保存这些修改吗？",
  "documents.save": "全部保存",
  "documents.discard": "放弃修改",
  "documents.failed": "无法确认所有文件均已处理。操作已取消，请检查未保存的文件或冲突后重试。",
  "quitConfirm.title": "确认退出 Sokami",
  "quitConfirm.message": "当前仍有 {count} 项后台任务正在运行，确定要退出吗？",
  "quitConfirm.detail": "{summary}\n\n退出后这些任务将被中止。",
  "quitConfirm.detailTurns": "{count} 个运行中对话",
  "quitConfirm.detailJobs": "{count} 个后台命令",
  "quitConfirm.detailTerminals": "{count} 个存活终端",
  "quitConfirm.detailInstalls": "{count} 个插件安装",
  "quitConfirm.detailDownload": "正在下载应用更新",
  "quitConfirm.quit": "停止并退出",
  "quitConfirm.hideToTray": "最小化到托盘",
  "quitConfirm.cancel": "取消",
  "customIde.title": "确认运行自定义外部编辑器命令",
  "customIde.message": "允许启动以下自定义外部命令？",
  "customIde.detail":
    "命令模板：{command}\n目标路径：{target}\n\n确认后本次应用运行期间再次使用相同命令模板将不再重复提示。",
  "customIde.confirm": "允许运行",
  "customIde.cancel": "取消",
} as const;

export type MainStringKey = keyof typeof zhCN;

const enUS: Record<MainStringKey, string> = {
  "error.title": "Sokami Failed to Start",
  "browser.processGone": "Browser tab stopped. {reason} ({code}).{hint}",
  "browser.installHint":
    " Check that the application folder allows sandboxed apps to read and run files, or try the Windows installer.",
  "error.testProfile":
    "Test stopped. Configure data and runtime paths under SOKAMI_TEST_ROOT. The default personal profile cannot be used for tests.",
  "error.homeNotAbsolute": "Environment variable SOKAMI_HOME must be an absolute path. Current value: {value}",
  "error.bootstrapInvalid": "Data directory config bootstrap.json is invalid: {path} ({reason})",
  "error.dataDirUnusable": "Cannot create or write to data directory: {path} ({reason})",
  "error.rendererLoadFailed": "Interface failed to load ({reason}).",
  "renderer.gone": "The renderer process has stopped.",
  "renderer.goneDetail": "You can reload the interface or quit the application.",
  "renderer.goneDetailSafeMode": "You can reload the interface, restart with external plugins disabled, or quit.",
  "renderer.unresponsive": "The interface is temporarily unresponsive.",
  "renderer.unresponsiveDetail": "You can keep waiting or restart the application.",
  "renderer.unresponsiveDetailSafeMode": "You can keep waiting, restart, or restart with external plugins disabled.",
  "renderer.wait": "Keep Waiting",
  "renderer.reload": "Reload",
  "renderer.restart": "Restart",
  "renderer.restartSafeMode": "Disable Plugins & Restart",
  "renderer.quit": "Quit",
  "error.mainCrashed": "Sokami encountered an error and needs to close. Details are in the main log file.",
  "homeChange.title": "Confirm Data Directory Change",
  "homeChange.failedTitle": "Data migration incomplete",
  "update.homeOverlap": "Move the data folder outside the installation directory before installing this update.",
  "homeChange.candidateRetained":
    "Sokami is still using the original folder. Cleanup stopped because the interrupted copy could not be verified. Review the files and retry with an empty folder.\n\nOriginal: {source}\nMigration copy: {target}",
  "homeChange.cleanupInterrupted":
    "Sokami is using the new folder. Cleanup of the original folder was interrupted and will not resume automatically. Compare both folders before removing any remaining files.\n\nOriginal: {source}\nNew: {target}",
  "homeChange.verifyFailed":
    "Could not verify the migrated data or finish cleanup. Keep both directories and check the main log.",
  "homeChange.migrateMessage": "Migrate Sokami data to the new directory and restart?",
  "homeChange.migrateRemoveMessage": "Migrate data and permanently delete the original directory?",
  "homeChange.switchMessage": "Switch Sokami data directory and restart?",
  "homeChange.detailMigrate":
    "Current directory: {source}\nTarget directory: {target}\n\nAfter confirming, the background process will pause, copy all data to the target directory, and restart. The original directory is kept.",
  "homeChange.detailMigrateRemove":
    "Current directory: {source}\nTarget directory: {target}\n\nAfter the new home starts and passes verification, the migrated source files will be permanently deleted. Cleanup stops if the original directory changes.",
  "homeChange.detailSwitch":
    "Current directory: {source}\nTarget directory: {target}\n\nAfter confirming, Sokami will switch directly to the target directory and restart without copying or modifying the original folder.\n\nNote: If the target folder comes from another device or lacks this machine's Windows DPAPI key, saved API keys and credentials may need to be re-entered.",
  "homeChange.confirmMigrate": "Migrate & Restart",
  "homeChange.confirmMigrateRemove": "Migrate & Delete Original",
  "homeChange.confirmSwitch": "Switch & Restart",
  "homeChange.cancel": "Cancel",
  "context.undo": "Undo",
  "context.redo": "Redo",
  "context.cut": "Cut",
  "context.copy": "Copy",
  "context.paste": "Paste",
  "context.selectAll": "Select All",
  "tray.tooltipIdle": "Sokami",
  "tray.tooltipBusy": "Sokami — {count} background task(s) running",
  "tray.statusIdle": "Status: Idle",
  "tray.statusBusy": "Status: {count} background task(s) running",
  "tray.open": "Open Sokami",
  "tray.newWindow": "New Window",
  "tray.checkUpdate": "Check for Updates",
  "tray.restartToUpdate": "Restart to Update ({version})",
  "tray.quit": "Quit Sokami",
  "tray.firstHideTitle": "Sokami is still running in the background",
  "tray.firstHideBodyIdle": "Click the tray icon to restore the window, or right-click it to quit.",
  "tray.firstHideBodyBusy":
    "{count} background task(s) still running. Click the tray icon to restore, or right-click to quit.",
  "documents.title": "Unsaved files",
  "documents.message": "Save changes to {count} file(s)?",
  "documents.save": "Save All",
  "documents.discard": "Discard Changes",
  "documents.failed": "The operation was cancelled. Check for unsaved edits or conflicts in all windows and try again.",
  "quitConfirm.title": "Confirm Quit",
  "quitConfirm.message": "{count} background task(s) are still running. Quit anyway?",
  "quitConfirm.detail": "{summary}\n\nThese tasks will be stopped if you quit.",
  "quitConfirm.detailTurns": "{count} active conversation(s)",
  "quitConfirm.detailJobs": "{count} background command(s)",
  "quitConfirm.detailTerminals": "{count} running terminal(s)",
  "quitConfirm.detailInstalls": "{count} plugin installation(s)",
  "quitConfirm.detailDownload": "Update download in progress",
  "quitConfirm.quit": "Stop & Quit",
  "quitConfirm.hideToTray": "Minimize to Tray",
  "quitConfirm.cancel": "Cancel",
  "customIde.title": "Confirm Custom External Editor Command",
  "customIde.message": "Allow launching this custom external command?",
  "customIde.detail":
    "Command template: {command}\nTarget path: {target}\n\nOnce confirmed, this exact command template will not prompt again during this app session.",
  "customIde.confirm": "Allow",
  "customIde.cancel": "Cancel",
};

export const strings = zhCN;
export { enUS };

let currentLocale: MainLocale = "zh-CN";

export function setMainLocale(locale: MainLocale): void {
  currentLocale = locale;
}

export function getMainLocale(): MainLocale {
  return currentLocale;
}

/** Returns the localized sentence for `key` with `{name}` parameters filled in. */
export function text(key: MainStringKey, params: Record<string, string> = {}, locale?: MainLocale): string {
  const table = (locale ?? currentLocale) === "en-US" ? enUS : zhCN;
  return table[key].replace(/\{(\w+)\}/g, (placeholder, name: string) =>
    Object.hasOwn(params, name) ? (params[name] ?? placeholder) : placeholder,
  );
}
