// The text of the system dialogs the main process shows. zh-CN only, like the rest of the interface.

/** Every sentence a system dialog of the main process can show. `{name}` marks a parameter. */
export const strings = {
  "error.title": "Sokami 无法启动",
  "error.dataDirNotAbsolute": "环境变量 SOKAMI_DATA_DIR 必须是绝对路径。当前的值：{value}",
  "error.dataDirUnusable": "无法创建或写入数据目录：{path}（{reason}）",
  "error.rendererLoadFailed": "界面无法加载（{reason}）。",
  "renderer.gone": "界面进程已停止。",
  "renderer.reload": "重新加载",
  "renderer.quit": "退出",
  "error.mainCrashed": "Sokami 遇到错误，需要关闭。详情在日志文件夹的 main 日志里。",
} as const;

/** Returns the sentence for `key` with its parameters filled in. */
export function text(key: keyof typeof strings, params: Record<string, string> = {}): string {
  return strings[key].replace(/\{(\w+)\}/g, (placeholder, name: string) => params[name] ?? placeholder);
}
