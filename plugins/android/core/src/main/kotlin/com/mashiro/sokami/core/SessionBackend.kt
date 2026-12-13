package com.mashiro.sokami.core

import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.emptyFlow

data class WorkspaceFilePage(val files: List<WorkspaceFileItem>, val hasMore: Boolean)

/** Complete immutable state snapshot rendered by the shared Compose UI for either backend. */
data class BackendUiState(
    val kind: BackendKind,
    val ready: Boolean = false,
    val connection: RemoteConnectionSnapshot? = null,
    val sessions: List<SessionSummary> = emptyList(),
    val projects: List<ProjectSummary> = emptyList(),
    val providers: List<ModelProviderConfig> = emptyList(),
    val activeSessionId: String? = null,
    val content: SessionContent? = null,
    val sessionLoadError: String? = null,
    /** Remote drafts and sessions remain unconfirmed until the current Host answers. */
    val permissionMode: PermissionMode? = if (kind == BackendKind.LOCAL) PermissionMode.WORKSPACE_AUTO else null,
    val allowedModes: List<PermissionMode> = if (kind == BackendKind.LOCAL) PermissionMode.entries else emptyList(),
    val remotePlanMode: PermissionMode? = null,
    val approvals: List<PendingApproval> = emptyList(),
    val clarifications: List<PendingClarification> = emptyList(),
    val plans: List<PendingPlan> = emptyList(),
    val swarm: SwarmSnapshot? = null,
    val supportsSwarm: Boolean = false,
    val fileBatches: List<FileOpBatch> = emptyList(),
    val queuedCount: Int = 0,
    val queuedMessages: List<QueuedMessageItem> = emptyList(),
    val contextUsage: SessionContextUsage? = null,
    val sessionChanges: List<SessionChangeFile> = emptyList(),
    val draftUpdate: DraftUpdate? = null,
    val isOfflineCache: Boolean = false,
    val bannerError: String? = null,
) {
    val activeSession: SessionSummary?
        get() = sessions.firstOrNull { it.id == activeSessionId }

    val runningTurn: Turn?
        get() = content?.turns?.firstOrNull { it.turn.status == TurnStatus.RUNNING }?.turn

    val activeApprovals: List<PendingApproval>
        get() = approvals.filter { it.sessionId == activeSessionId }

    val activeClarifications: List<PendingClarification>
        get() = clarifications.filter { it.sessionId == activeSessionId }

    val activePlans: List<PendingPlan>
        get() = plans.filter { it.sessionId == activeSessionId }

    fun pendingCountFor(sessionId: String): Int =
        approvals.count { it.sessionId == sessionId } +
            clarifications.count { it.sessionId == sessionId } +
            plans.count { it.sessionId == sessionId }

    fun allModels(): List<Pair<ModelConfig, String>> =
        providers.flatMap { p -> p.models.map { m -> m to p.name } }
}

/**
 * Unified backend contract implemented by both `LocalAndroidBackend` (on-device Kotlin engine)
 * and `RemoteDesktopBackend` (WebSocket JSON-RPC 2.0 client to Windows/headless Sokami Host).
 */
interface SessionBackend {
    val kind: BackendKind
    val state: StateFlow<BackendUiState>

    suspend fun selectSession(sessionId: String)
    /**
     * Exits the current session into an unsaved draft state (`activeSessionId = null`)
     * without persisting an empty session row. A real session is created only when
     * the user sends the first message.
     */
    suspend fun clearActiveSession() {}
    suspend fun createSession(
        projectId: String? = null,
        modelId: String,
        reasoning: ReasoningLevel = ReasoningLevel.OFF,
        permissionMode: PermissionMode? = null,
    ): Result<SessionSummary>

    /** A null workspace is affirmative. Failure never grants permission to delete. */
    suspend fun prepareDeleteSession(sessionId: String): Result<DeletionWorkspace?>
    suspend fun deleteSession(sessionId: String): Result<Unit>
    suspend fun renameSession(sessionId: String, title: String): Result<Unit>
    suspend fun pinSession(sessionId: String, pinned: Boolean): Result<Unit> =
        Result.failure(UnsupportedOperationException("Pinning is not supported on this backend"))
    suspend fun archiveSession(sessionId: String, archived: Boolean): Result<Unit> =
        Result.failure(UnsupportedOperationException("Archiving is not supported on this backend"))
    suspend fun searchSessions(query: String): List<SessionSummary>
    suspend fun searchMessages(query: String): MessageSearchResult

    suspend fun sendMessage(
        text: String,
        queueMode: QueueMode? = null,
        attachments: List<ChatAttachment> = emptyList(),
        expectedSessionId: String? = null,
    ): Result<Unit>
    suspend fun interruptTurn(): Result<Unit>
    suspend fun retryTurn(turnId: String, itemId: String? = null): Result<Unit> =
        Result.failure(UnsupportedOperationException("Retry turn is not supported on this backend"))
    suspend fun editTurn(turnId: String, itemId: String, newText: String): Result<Unit> =
        Result.failure(UnsupportedOperationException("Edit turn is not supported on this backend"))
    suspend fun removeQueuedMessage(messageId: String): Result<Unit> =
        Result.failure(UnsupportedOperationException("Queue editing is not supported on this backend"))
    suspend fun promoteQueuedMessage(messageId: String, mode: QueueMode = QueueMode.STEER): Result<Unit> =
        Result.failure(UnsupportedOperationException("Queue promotion is not supported on this backend"))
    suspend fun getDraft(sessionId: String?): String = ""
    suspend fun saveDraft(sessionId: String?, text: String) {}
    suspend fun setPermissionMode(mode: PermissionMode): Result<Unit>

    suspend fun setSessionModel(
        modelId: String,
        reasoning: ReasoningLevel = ReasoningLevel.OFF,
    ): Result<Unit>

    suspend fun forkSession(sessionId: String): Result<SessionSummary>

    suspend fun compactSession(sessionId: String, instructions: String? = null): Result<Unit>

    suspend fun inspectContext(sessionId: String): Result<ContextInspection> =
        Result.failure(UnsupportedOperationException("Context inspection is unavailable on this backend"))

    suspend fun refreshPrompt(sessionId: String): Result<Boolean> = Result.success(false)

    suspend fun rewindToTurn(turnId: String): Result<Int> =
        Result.failure(UnsupportedOperationException("Rewind is unavailable on this backend"))

    suspend fun listWorkspaceFiles(relativePath: String = ""): Result<List<WorkspaceFileItem>> =
        Result.success(emptyList())

    fun workspaceFilePages(query: String): Flow<WorkspaceFilePage> = emptyFlow()

    suspend fun readWorkspaceFile(relativePath: String): Result<String> =
        Result.failure(UnsupportedOperationException("Workspace file reading is unavailable on this backend"))

    suspend fun readWorkspaceFileBytes(relativePath: String, maxBytes: Int = 2 * 1024 * 1024): Result<ByteArray> =
        Result.failure(UnsupportedOperationException("Workspace file reading is unavailable on this backend"))

    suspend fun loadRemoteImageDataUrl(resourceId: String, maxDimension: Int = 1024): Result<String> =
        Result.failure(UnsupportedOperationException("Remote image preview is unavailable on this backend"))

    suspend fun loadSessionChanges(sessionId: String): Result<List<SessionChangeFile>> = Result.success(emptyList())

    suspend fun loadChangeDiff(sessionId: String, turnId: String, path: String): Result<SessionChangeDiff> =
        Result.failure(UnsupportedOperationException("Diff inspection is unavailable on this backend"))

    suspend fun respondApproval(
        approvalId: String,
        decision: ApprovalDecision,
        choiceId: String? = null,
    ): Result<Unit>

    suspend fun respondClarification(
        clarificationId: String,
        answers: List<ClarificationAnswer>,
        skippedAll: Boolean = false,
    ): Result<Unit>

    suspend fun respondPlan(
        planId: String,
        decision: PlanDecision,
        feedback: String? = null,
        nextMode: PermissionMode? = null,
    ): Result<Unit>

    /** Reverts a recorded local file move batch (`source -> target`). */
    suspend fun undoFileBatch(batchId: String): Result<String>

    /** Decrypts a sensitive encrypted tool output in memory for user reveal on tap. */
    fun decryptSensitive(meta: SensitiveMeta): Result<String>

    /** Exports the active session as Markdown — ALWAYS emits placeholders for sensitive items! */
    fun exportActiveSessionMarkdown(untitledLabel: String, maskedPlaceholder: (String) -> String): String

    suspend fun refreshSwarm()
    suspend fun createSwarm(title: String? = null): Result<Unit>

    suspend fun postSwarmMessage(body: String): Result<Unit>

    suspend fun createSwarmTask(title: String, description: String = "", assignee: String? = null): Result<Unit>

    suspend fun updateSwarmTask(taskId: String, status: SwarmTaskStatus, note: String? = null): Result<Unit>

    fun clearBannerError()
}

data class DeletionWorkspace(val version: String, val files: Long, val directories: Long, val bytes: Long) {
    val requiresDesktop: Boolean get() = files > 0L || directories > 0L || bytes > 0L
}

class HistoryEntryTooLarge : IllegalStateException("History entry exceeds the Android memory limit")
class HistoryPositionExpired : IllegalStateException("The requested position is no longer in the active history")

class AttachmentUnavailable(val files: List<String>, itemId: String, cause: Throwable? = null) :
    IllegalStateException("Cannot restore attachments for message $itemId", cause)

/** Remote-only explicit paging and deferred reads. In-memory items stay scoped to one selected session. */
interface SessionHistoryReader {
    suspend fun readOlder(sessionId: String, cursor: SessionHistoryCursor): Result<Unit>
    suspend fun readWindow(sessionId: String, position: HistoryPosition): Result<SessionContent>
    suspend fun readFullItem(sessionId: String, turnId: String, item: ConversationItem.Deferred): Result<ConversationItem>
    suspend fun readCompaction(sessionId: String, preview: CompactionCheckpoint): Result<CompactionCheckpoint>
}

object SessionExporter {
    private val backtickRunRegex = Regex("""`{3,}""")

    private fun safeFence(body: String): String {
        val longest = backtickRunRegex.findAll(body).maxOfOrNull { it.value.length } ?: 2
        return "`".repeat(maxOf(3, longest + 1))
    }

    /**
     * Renders a portable Markdown transcript. Sensitive device tool outputs (notifications,
     * clipboard, screen reads) are ALWAYS exported as placeholders — never plaintext — and
     * all sections pass through [SecretRedactor.redact].
     */
    fun toMarkdown(
        title: String,
        content: SessionContent,
        maskedPlaceholder: (String) -> String,
    ): String = buildString {
        append("# ").append(SecretRedactor.redact(title)).append("\n\n")
        if (content.olderCursor != null) append("> Earlier history is not loaded.\n\n")
        for (entry in content.turns) {
            for (item in entry.items) {
                when (item) {
                    is ConversationItem.UserMessage -> {
                        append("## User\n\n").append(SecretRedactor.redact(item.text)).append("\n\n")
                    }
                    is ConversationItem.AssistantMessage -> {
                        append("## Assistant")
                        if (item.modelName.isNotBlank()) append(" (").append(item.modelName).append(')')
                        append("\n\n")
                        for (block in item.blocks) {
                            when (block) {
                                is AssistantBlock.Thinking -> {
                                    if (block.text.isNotBlank()) {
                                        append("<details><summary>Thinking</summary>\n\n")
                                        append(SecretRedactor.redact(block.text)).append("\n\n</details>\n\n")
                                    }
                                }
                                is AssistantBlock.Text -> {
                                    if (block.text.isNotBlank()) append(SecretRedactor.redact(block.text)).append("\n\n")
                                }
                                is AssistantBlock.ToolCallRef -> Unit
                            }
                        }
                        item.error?.let { err ->
                            append("> Error (`").append(err.code).append("`): ")
                                .append(SecretRedactor.redact(err.message)).append("\n\n")
                        }
                    }
                    is ConversationItem.ToolCall -> {
                        append("### Tool: `").append(item.toolName).append("` (").append(item.status.wireValue).append(")\n\n")
                        val body = when {
                            item.sensitive != null -> maskedPlaceholder(item.sensitive.placeholderLabel)
                            !item.outputText.isNullOrBlank() -> SecretRedactor.redact(item.outputText)
                            !item.outputPreview.isNullOrBlank() -> SecretRedactor.redact(item.outputPreview)
                            else -> ""
                        }
                        if (body.isNotBlank()) {
                            val fence = safeFence(body)
                            append(fence).append("text\n").append(body).append('\n').append(fence).append("\n\n")
                        }
                    }
                    is ConversationItem.PlanProposal -> {
                        append("### Plan: ").append(SecretRedactor.redact(item.title))
                            .append(" (").append(item.status.wireValue).append(")\n\n")
                        append(SecretRedactor.redact(item.markdown)).append("\n\n")
                    }
                    is ConversationItem.ExecutorMessage -> {
                        append("## ").append(item.executorName).append("\n\n")
                            .append(SecretRedactor.redact(item.text)).append("\n\n")
                    }
                    is ConversationItem.ExecutorActivity -> {
                        append("### ").append(SecretRedactor.redact(item.title))
                            .append(" (").append(item.status).append(")\n\n")
                        if (!item.output.isNullOrBlank()) {
                            val clean = SecretRedactor.redact(item.output)
                            val fence = safeFence(clean)
                            append(fence).append("text\n").append(clean).append('\n').append(fence).append("\n\n")
                        }
                    }
                    is ConversationItem.Deferred -> {
                        append("> Item not loaded (").append(item.bytes).append(" bytes)\n\n")
                    }
                    is ConversationItem.UnknownItem -> {
                        append("> Unsupported item type: `").append(item.rawType).append("`\n\n")
                    }
                }
            }
        }
    }
}
