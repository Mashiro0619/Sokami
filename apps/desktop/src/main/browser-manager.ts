// Re-export facade preserving existing import paths for Sokami's modular persistent CDP 1.3 browser controller.

export {
  BROWSER_PERSIST_PARTITION,
  type BrowserConsoleEntry,
  type BrowserManager,
  BrowserManagerError,
  type BrowserManagerOptions,
  type BrowserNetworkErrorEntry,
  type BrowserPageErrorEntry,
  type BrowserTabRecordSummary,
  createBrowserManager,
  type DownloadLedgerEntry,
  type PendingJsDialog,
} from "./browser/manager.ts";
