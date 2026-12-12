import type { WorkspaceWriteIssue } from "@sokami/host-workspace/protocol";
import { businessCode, CONNECTION_CLOSED, isRpcError, RPC_CODE } from "@sokami/rpc";

const WRITE_MESSAGES = {
  diskTooLarge: "files.editor.disk.too_large",
  contentTooLarge: "files.editor.saveLimit",
  diskFull: "files.editor.diskFull",
  blocked: "files.editor.saveBlocked",
} as const satisfies Record<WorkspaceWriteIssue, string>;

/** The raw protocol diagnostic is available separately in expandable details. */
export function saveErrorKey(error: unknown) {
  if (isRpcError(error) && error.code === RPC_CODE.invalidParams) {
    if (error.data?.issues?.some((issue) => issue.path === "content")) return "files.editor.saveLimit";
    return "files.editor.saveRejected";
  }
  switch (businessCode(error)) {
    case CONNECTION_CLOSED:
      return "files.editor.saveOffline";
    case "workspace.not_found":
    case "workspace.target_changed":
    case "workspace.project_not_found":
    case "workspace.invalid_path":
    case "workspace.outside_project":
      return "files.editor.disk.moved";
    case "workspace.not_file":
      return "files.editor.saveNotText";
    case "workspace.io_failed": {
      const reason = isRpcError(error) ? error.data?.details?.reason : undefined;
      if (typeof reason === "string" && Object.hasOwn(WRITE_MESSAGES, reason))
        return WRITE_MESSAGES[reason as WorkspaceWriteIssue];
    }
  }
  return "files.editor.saveFailed";
}
