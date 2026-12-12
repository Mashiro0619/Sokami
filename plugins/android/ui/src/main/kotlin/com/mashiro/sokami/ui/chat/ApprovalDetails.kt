package com.mashiro.sokami.ui.chat

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.res.stringResource
import com.mashiro.sokami.core.PendingApproval
import com.mashiro.sokami.ui.R
import com.mashiro.sokami.ui.theme.LocalSokamiColors

/** Match Host diagnostics exactly. Preserve custom descriptions, paths and hook-provided context verbatim. */
internal fun approvalReasonLabel(raw: String): Int? = when (raw) {
    "Destructive disk/boot utility" -> R.string.approval_danger_disk_boot_utility
    "System shutdown/restart command" -> R.string.approval_danger_system_shutdown
    "Filesystem formatting command" -> R.string.approval_danger_filesystem_format
    "Raw block-device write via dd" -> R.string.approval_danger_raw_block_write
    "Recursive forced deletion of root/home path" -> R.string.approval_danger_rm_root_home
    "Recursive forced deletion of drive root" -> R.string.approval_danger_rm_drive_root
    "Remote download piped directly into shell execution" -> R.string.approval_danger_download_pipe_shell
    "Windows LOLBin execution" -> R.string.approval_danger_windows_lolbin
    "Windows certutil download abuse" -> R.string.approval_danger_windows_certutil
    "Windows Registry deletion" -> R.string.approval_danger_windows_registry_delete
    "Recursive forced delete (rm -rf)" -> R.string.approval_danger_rm_rf
    "Recursive forced delete (Remove-Item -Recurse -Force)" -> R.string.approval_danger_remove_item_rf
    "Forced delete (del /f)" -> R.string.approval_danger_del_force
    "Recursive directory removal (rd /s)" -> R.string.approval_danger_rd_recursive
    "Destructive git reset --hard" -> R.string.approval_danger_git_reset_hard
    "Force git push" -> R.string.approval_danger_git_force_push
    "Destructive git clean -f" -> R.string.approval_danger_git_clean_force
    "ShellExecute URL launch" -> R.string.approval_danger_shell_execute_url
    "Broad permission/ownership modification" -> R.string.approval_danger_broad_permission_change
    "Encoded or nested shell execution" -> R.string.approval_danger_encoded_or_nested_shell
    "Ask mode requires confirmation" -> R.string.approval_request_once
    "Lifecycle hook requested manual confirmation" -> R.string.approval_hook_prompt
    "Shell command may modify state and requires confirmation" -> R.string.approval_shell_reason
    "Modifies persistent transparent memory injected into future prompts" -> R.string.approval_memory_reason
    "Critical destructive command requires explicit confirmation even in Full Access mode" -> R.string.approval_critical_reason
    "Remote MCP Streamable HTTP call" -> R.string.approval_mcp_reason
    else -> null
}

@Composable
internal fun ApprovalDetails(approval: PendingApproval) {
    val style = MaterialTheme.typography.bodySmall
    val danger = LocalSokamiColors.current.danger
    approval.externalAgentName?.let { Text(stringResource(R.string.approval_external, it), style = style) }
    approval.domain?.let { Text(stringResource(R.string.approval_domain, it), style = style) }
    approval.mcpServer?.let { Text(stringResource(R.string.approval_mcp, it), style = style) }
    val reason = approval.reason
    if (reason.isNotBlank() && reason != approval.summary) {
        val id = if (approval.isExternal) null else approvalReasonLabel(reason)
        Text(stringResource(R.string.approval_reason_label, if (id != null) stringResource(id) else reason), style = style)
    }
    val details = approval.dangerousReason?.takeIf { it.isNotBlank() } ?: return
    val lines = if (approval.isExternal) listOf(details) else details.split("; ")
    for (line in lines) {
        val id = if (approval.isExternal) null else approvalReasonLabel(line)
        Text(
            stringResource(R.string.approval_danger_label, if (id != null) stringResource(id) else line),
            style = style,
            color = danger,
        )
    }
}
