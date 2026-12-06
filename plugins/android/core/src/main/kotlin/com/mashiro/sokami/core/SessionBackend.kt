package com.mashiro.sokami.core

import kotlinx.coroutines.flow.StateFlow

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
    val permissionMode: PermissionMode = PermissionMode.WORKSPACE_AUTO,
    val approvals: List<PendingApproval> = emptyList(),
    val clarifications: List<PendingClarification> = emptyList(),
    val plans: List<PendingPlan> = emptyList(),
    val swarm: SwarmSnapshot? = null,
    val supportsSwarm: Boolean = false,
    val fileBatches: List<FileOpBatch> = emptyList(),
    val queuedCount: Int = 0,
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
    suspend fun createSession(
        projectId: String? = null,
        modelId: String,
        reasoning: ReasoningLevel = ReasoningLevel.OFF,
    ): Result<SessionSummary>

    suspend fun deleteSession(sessionId: String): Result<Unit>
    suspend fun renameSession(sessionId: String, title: String): Result<Unit>
    suspend fun searchSessions(query: String): List<SessionSummary>

    suspend fun sendMessage(text: String, queueMode: QueueMode? = null): Result<Unit>
    suspend fun interruptTurn(): Result<Unit>
    suspend fun setPermissionMode(mode: PermissionMode): Result<Unit>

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
                    is ConversationItem.UnknownItem -> {
                        append("> Unsupported item type: `").append(item.rawType).append("`\n\n")
                    }
                }
            }
        }
    }
}
