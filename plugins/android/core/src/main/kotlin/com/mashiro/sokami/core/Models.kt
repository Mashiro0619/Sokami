package com.mashiro.sokami.core

import kotlinx.serialization.json.JsonObject

/** The active backend source behind the unified `SessionBackend` UI. */
enum class BackendKind {
    LOCAL,
    REMOTE,
}

/** The five unified permission modes aligned with Sokami desktop `@sokami/host-permissions`. */
enum class PermissionMode(val wireValue: String) {
    PLAN("plan"),
    ASK("ask"),
    WORKSPACE_AUTO("workspace_auto"),
    AUTO_REVIEW("auto_review"),
    FULL_ACCESS("full_access"),
    ;

    companion object {
        fun fromWire(value: String?): PermissionMode =
            entries.firstOrNull { it.wireValue == value } ?: WORKSPACE_AUTO
    }
}

/** All four model wire protocols aligned with `@sokami/host-models`. */
enum class ModelProtocol(val wireValue: String) {
    OPENAI_COMPLETIONS("openai-completions"),
    OPENAI_RESPONSES("openai-responses"),
    ANTHROPIC_MESSAGES("anthropic-messages"),
    GOOGLE_GENERATIVE_AI("google-generative-ai"),
    ;

    companion object {
        fun fromWire(value: String?): ModelProtocol =
            entries.firstOrNull { it.wireValue == value } ?: OPENAI_COMPLETIONS
    }
}

enum class AuthMode(val wireValue: String) {
    DEFAULT("default"),
    BEARER("bearer"),
    ;

    companion object {
        fun fromWire(value: String?): AuthMode =
            entries.firstOrNull { it.wireValue == value } ?: DEFAULT
    }
}

enum class ReasoningLevel(val wireValue: String) {
    OFF("off"),
    MINIMAL("minimal"),
    LOW("low"),
    MEDIUM("medium"),
    HIGH("high"),
    XHIGH("xhigh"),
    MAX("max"),
    ;

    companion object {
        fun fromWire(value: String?): ReasoningLevel =
            entries.firstOrNull { it.wireValue == value } ?: OFF

        fun pickDefault(supported: List<ReasoningLevel>): ReasoningLevel {
            val active = supported.filter { it != OFF }
            if (active.isEmpty()) return OFF
            return if (MEDIUM in active) MEDIUM else active.first()
        }
    }
}

enum class RiskLevel(val wireValue: String) {
    LOW("low"),
    MEDIUM("medium"),
    HIGH("high"),
    CRITICAL("critical"),
    ;

    companion object {
        fun fromWire(value: String?): RiskLevel =
            entries.firstOrNull { it.wireValue == value } ?: MEDIUM
    }
}

enum class TurnStatus(val wireValue: String) {
    RUNNING("running"),
    COMPLETED("completed"),
    INTERRUPTED("interrupted"),
    FAILED("failed"),
    UNKNOWN("unknown"),
    ;

    companion object {
        fun fromWire(value: String?): TurnStatus =
            entries.firstOrNull { it.wireValue == value } ?: UNKNOWN
    }
}

enum class InterruptReason(val wireValue: String) {
    USER("user"),
    HOST_SHUTDOWN("host_shutdown"),
    HOST_RESTARTED("host_restarted"),
    SCHEDULE_TIMEOUT("schedule_timeout"),
    ;

    companion object {
        fun fromWire(value: String?): InterruptReason? =
            entries.firstOrNull { it.wireValue == value }
    }
}

enum class ToolCallStatus(val wireValue: String) {
    RUNNING("running"),
    COMPLETED("completed"),
    ERROR("error"),
    INTERRUPTED("interrupted"),
    DENIED("denied"),
    ;

    companion object {
        fun fromWire(value: String?): ToolCallStatus =
            entries.firstOrNull { it.wireValue == value } ?: COMPLETED
    }
}

enum class ToolCallPhase(val wireValue: String) {
    GUARDIAN_REVIEWING("guardian_reviewing"),
    AWAITING_APPROVAL("awaiting_approval"),
    ;

    companion object {
        fun fromWire(value: String?): ToolCallPhase? =
            entries.firstOrNull { it.wireValue == value }
    }
}

enum class UserMessageDelivery(val wireValue: String) {
    NORMAL("normal"),
    STEER("steer"),
    QUEUE("queue"),
    ;

    companion object {
        fun fromWire(value: String?): UserMessageDelivery =
            entries.firstOrNull { it.wireValue == value } ?: NORMAL
    }
}

enum class QueueMode(val wireValue: String) {
    STEER("steer"),
    QUEUE("queue"),
}

enum class ApprovalDecision(val wireValue: String) {
    ALLOW_ONCE("allow_once"),
    ALLOW_SESSION("allow_session"),
    ALLOW_ALWAYS("allow_always"),
    DENY("deny"),
}

enum class PlanDecision(val wireValue: String) {
    EXECUTE_KEEP_CONTEXT("execute_keep_context"),
    EXECUTE_CLEAR_CONTEXT("execute_clear_context"),
    REVISE("revise"),
}

enum class PlanProposalStatus(val wireValue: String) {
    PENDING("pending"),
    APPROVED_KEEP("approved_keep"),
    APPROVED_CLEAR("approved_clear"),
    REVISED("revised"),
    CANCELLED("cancelled"),
    UNKNOWN("unknown"),
    ;

    companion object {
        fun fromWire(value: String?): PlanProposalStatus =
            entries.firstOrNull { it.wireValue == value } ?: UNKNOWN
    }
}

data class ModelProviderConfig(
    val id: String,
    val name: String,
    val protocol: ModelProtocol,
    val baseUrl: String,
    val fullUrl: Boolean = false,
    val authMode: AuthMode = AuthMode.DEFAULT,
    val apiKeySet: Boolean = false,
    val apiKeyHint: String? = null,
    val apiKeyUnreadable: Boolean = false,
    val customHeaders: Map<String, String> = emptyMap(),
    val models: List<ModelConfig> = emptyList(),
)

data class ModelConfig(
    val id: String,
    val providerId: String,
    val modelId: String,
    val name: String,
    val protocol: ModelProtocol? = null,
    val baseUrl: String? = null,
    val fullUrl: Boolean = false,
    val contextWindow: Int = 128_000,
    val maxOutputTokens: Int = 8_192,
    val reasoningLevels: List<ReasoningLevel> = emptyList(),
    val authMode: AuthMode? = null,
)

data class ProjectSummary(
    val id: String,
    val name: String,
    val path: String,
)

data class LastTurnSummary(
    val id: String,
    val status: TurnStatus,
    val interruptReason: InterruptReason? = null,
)

/** RPC actions exposed by the current Host origin. Local sessions use their own backend rules. */
enum class SessionAction(val method: String) {
    SEND("turn/start"), ENQUEUE("turn/enqueue"), STOP("turn/interrupt"),
    EDIT("turn/edit"), RETRY("turn/retry"), DELETE("session/delete"),
    FORK("session/fork"), REWIND("session/rewind"), MODEL("session/setModel"),
    COMPACT("session/compact"), CONTEXT("session/inspectContext"),
    RENAME("session/rename"), UPDATE_META("session/updateMeta");

    companion object {
        val all = entries.toSet()
    }
}

data class SessionSummary(
    val id: String,
    val projectId: String? = null,
    val title: String,
    val modelId: String,
    val reasoning: ReasoningLevel = ReasoningLevel.OFF,
    val createdAt: Long,
    val lastActivityAt: Long,
    val lastTurn: LastTurnSummary? = null,
    val parentSessionId: String? = null,
    val isSubagent: Boolean = false,
    val agentRole: String? = null,
    val readOnlyReason: String? = null,
    val archivedAt: Long? = null,
    val pinned: Boolean = false,
    val tags: List<String> = emptyList(),
    val worktree: String? = null,
    val hasExternalExecutor: Boolean = false,
    val actions: Set<SessionAction> = SessionAction.all,
    val protocol: ModelProtocol? = null,
)

data class Turn(
    val id: String,
    val status: TurnStatus,
    val interruptReason: InterruptReason? = null,
    val error: String? = null,
    val startedAt: Long,
    val completedAt: Long? = null,
    val executorName: String? = null,
    val retryOf: String? = null,
)

data class TurnEntry(
    val turn: Turn,
    val items: List<ConversationItem>,
    val partialStart: Boolean = false,
    val partialEnd: Boolean = false,
) {
    val isPartial: Boolean get() = partialStart || partialEnd
}

enum class TodoStatus(val wireValue: String) {
    PENDING("pending"),
    IN_PROGRESS("in_progress"),
    COMPLETED("completed"),
    ;

    companion object {
        fun fromWire(value: String?): TodoStatus? =
            entries.firstOrNull { it.wireValue == value }
    }
}

data class TodoItem(
    val content: String,
    val status: TodoStatus,
)

data class SessionTodoState(
    val todos: List<TodoItem>,
    val explanation: String? = null,
    val updatedAt: Long = 0L,
    val turnId: String = "",
    val callId: String = "",
)

data class SessionHistoryCursor(val generation: Long, val beforeSeq: Long)
data class SessionNewerCursor(val generation: Long, val afterSeq: Long)

/** Reads a separate history window without changing the subscribed tail or its offline checkpoint. */
sealed interface HistoryPosition {
    data class Target(val generation: Long, val turnId: String, val itemId: String?) : HistoryPosition
    data class Earlier(val cursor: SessionHistoryCursor) : HistoryPosition
    data class Later(val cursor: SessionNewerCursor) : HistoryPosition
}

data class SessionContent(
    val seq: Long,
    val turns: List<TurnEntry>,
    val readOnlyUnreadable: Boolean = false,
    val todos: SessionTodoState? = null,
    val compactions: List<CompactionCheckpoint> = emptyList(),
    val markers: List<SessionMarker> = emptyList(),
    val stats: SessionStats? = null,
    val olderCursor: SessionHistoryCursor? = null,
    val subscriptionCursor: Long? = null,
    val newerCursor: SessionNewerCursor? = null,
    val turnOffset: Int = 0,
)

data class ModelUsage(
    val inputTokens: Int = 0,
    val outputTokens: Int = 0,
    val cacheReadTokens: Int = 0,
    val cacheWriteTokens: Int = 0,
    val reasoningTokens: Int? = null,
)

data class ModelError(
    val code: String,
    val message: String,
    val rawMessage: String? = null,
    val retryAfterMs: Long? = null,
)

data class RetryNotice(
    val attempt: Int,
    val maxAttempts: Int,
    val delayMs: Long,
    val retryAt: Long,
    val errorCode: String,
)

sealed interface AssistantBlock {
    data class Text(val content: MessageText) : AssistantBlock {
        constructor(text: String) : this(MessageText.of(text))
        val text: String get() = content.toString()
    }
    data class Thinking(
        val content: MessageText,
        val redacted: Boolean = false,
        val durationMs: Long? = null,
        val signature: String? = null,
        val redactedData: String? = null,
        val replayFingerprint: String? = null,
    ) : AssistantBlock {
        constructor(
            text: String, redacted: Boolean = false, durationMs: Long? = null,
            signature: String? = null, redactedData: String? = null, replayFingerprint: String? = null,
        ) : this(MessageText.of(text), redacted, durationMs, signature, redactedData, replayFingerprint)
        val text: String get() = content.toString()
    }
    data class ToolCallRef(
        val id: String,
        val name: String,
        val argumentsJson: String = "{}",
        val argumentsError: String? = null,
        val thoughtSignature: String? = null,
    ) : AssistantBlock
}

data class ExecutorDiff(
    val path: String,
    val oldText: String? = null,
    val newText: String? = null,
    val patch: String? = null,
)

/** Metadata attached to encrypted device tool outputs (notifications, clipboard, screen nodes). */
data class SensitiveMeta(
    val placeholderLabel: String,
    val encryptedPayload: String,
    val unreadable: Boolean = false,
)

/** Lightweight metadata reference for attachments attached to a historical user message. */
data class UserAttachmentRef(
    val id: String,
    val filename: String,
    val mimeType: String,
    val sizeBytes: Int = 0,
    val resourceId: String? = null,
    val isImage: Boolean = mimeType.startsWith("image/", ignoreCase = true),
)

/** A queued follow-up / steer message waiting while a turn is running. */
data class QueuedMessageItem(
    val id: String,
    val text: String,
    val mode: QueueMode = QueueMode.STEER,
    val attachmentCount: Int = 0,
    val paused: Boolean = false,
    val blockedReason: String? = null,
)

/** Single bucket breakdown inside Sokami's 6-category Context Inspector (`@sokami/host-sessions`). */
data class ContextBucketBreakdown(
    val tokens: Int = 0,
    val chars: Int = 0,
    val imageCount: Int = 0,
    val ratio: Float = 0f,
)

/** Full 6-category real-time token breakdown matching Desktop `ContextUsageSummary.buckets`. */
data class ContextBuckets(
    val systemPrompt: ContextBucketBreakdown = ContextBucketBreakdown(),
    val rulesAndEnv: ContextBucketBreakdown = ContextBucketBreakdown(),
    val toolDefinitions: ContextBucketBreakdown = ContextBucketBreakdown(),
    val conversation: ContextBucketBreakdown = ContextBucketBreakdown(),
    val toolOutputs: ContextBucketBreakdown = ContextBucketBreakdown(),
    val attachments: ContextBucketBreakdown = ContextBucketBreakdown(),
)

/** Live context-window occupancy telemetry for the active session (powers Composer ContextRing & Inspector). */
data class SessionContextUsage(
    val usedTokens: Int,
    val contextWindow: Int,
    val inputTokens: Int = 0,
    val outputTokens: Int = 0,
    val cacheReadTokens: Int = 0,
    val anchored: Boolean = false,
    val promptOutdated: Boolean = false,
    val buckets: ContextBuckets? = null,
) {
    val ratio: Float
        get() = if (contextWindow <= 0) 0f else (usedTokens.toFloat() / contextWindow.toFloat()).coerceIn(0f, 1f)
}

/** Attribution diagnostic when a prompt cache prefix drops below 50% hit rate. */
data class CacheBreakDiagnostic(
    val reason: String,
    val prevPromptTokens: Int = 0,
    val cacheReadTokens: Int = 0,
    val cacheWriteTokens: Int = 0,
    val inputTokens: Int = 0,
    val elapsedMs: Long = 0L,
    val addedTools: List<String> = emptyList(),
    val removedTools: List<String> = emptyList(),
    val modifiedTools: List<String> = emptyList(),
    val firstDiffIndex: Int? = null,
    val changedParams: List<String> = emptyList(),
)

/** Single model-visible message preview row in Context Inspector. */
data class ContextMessagePreview(
    val role: String,
    val preview: String,
    val estimatedTokens: Int,
)

/** Full dual-metric Context Inspection snapshot (Desktop `session/inspectContext` parity). */
data class ContextInspection(
    val usage: SessionContextUsage,
    val lockedPromptRevision: String? = null,
    val currentPromptRevision: String? = null,
    val loadedRuleFiles: List<String> = emptyList(),
    val systemPromptPreview: String = "",
    val toolCount: Int = 0,
    val messageCount: Int = 0,
    val messagesPreview: List<ContextMessagePreview> = emptyList(),
    val lastCacheBreak: CacheBreakDiagnostic? = null,
)

/** Compaction checkpoint rendered as a collapsible Marker card in the chat timeline. */
data class CompactionCheckpoint(
    val id: String,
    val afterTurnId: String? = null,
    val afterSeq: Long? = null,
    val resetAfterSeq: Long? = null,
    val status: String = "completed",
    val trigger: String = "manual",
    val summary: String = "",
    val tokensBefore: Int? = null,
    val tokensAfter: Int? = null,
    val error: String? = null,
    val createdAt: Long = 0L,
    val completedAt: Long? = null,
    val deferred: Boolean = false,
)

/** Model or permission-mode switch marker divider in the chat timeline. */
data class SessionMarker(
    val kind: String,
    val seq: Long = 0L,
    val turnId: String = "",
    val createdAt: Long = 0L,
    val label: String = "",
    val previousLabel: String = "",
)

/** Aggregated provider token usage totals across one session category. */
data class SessionUsageTotals(
    val inputTokens: Long = 0L,
    val outputTokens: Long = 0L,
    val cacheReadTokens: Long = 0L,
    val cacheWriteTokens: Long = 0L,
    val reasoningTokens: Long = 0L,
) {
    val totalPromptTokens: Long get() = inputTokens + cacheReadTokens + cacheWriteTokens
    val totalBilledTokens: Long get() = totalPromptTokens + outputTokens
    val cacheHitPercent: Int?
        get() = if (totalPromptTokens > 0L) {
            ((cacheReadTokens * 100L) / totalPromptTokens).toInt().coerceIn(0, 100)
        } else {
            null
        }
}

/** Whole-session conversation telemetry (Desktop `SessionStats` parity). */
data class SessionStats(
    val turns: Int = 0,
    val steps: Int = 0,
    val llmMs: Long = 0L,
    val toolMs: Long = 0L,
    val ttftMs: Long = 0L,
    val ttftSteps: Int = 0,
    val decodeMs: Long = 0L,
    val decodeTokens: Long = 0L,
    val legacyOutputMs: Long = 0L,
    val legacyOutputTokens: Long = 0L,
    val usage: SessionUsageTotals = SessionUsageTotals(),
    val auxiliaryUsage: SessionUsageTotals = SessionUsageTotals(),
) {
    val avgTtftMs: Long? get() = if (ttftSteps > 0) ttftMs / ttftSteps else null
    val avgTokensPerSec: Double?
        get() {
            val (tokens, ms) = when {
                decodeMs > 0L && decodeTokens > 0L -> decodeTokens to decodeMs
                legacyOutputMs > 0L && legacyOutputTokens > 0L -> legacyOutputTokens to legacyOutputMs
                else -> return null
            }
            val rate = tokens.toDouble() / (ms.toDouble() / 1000.0)
            return if (rate.isFinite() && rate > 0.0) kotlin.math.round(rate * 10.0) / 10.0 else null
        }
}

/** Full-text search hit pointing to a specific session & turn/item with highlighted snippet text. */
data class SearchHit(
    val sessionId: String,
    val sessionTitle: String,
    val turnId: String? = null,
    val itemId: String? = null,
    val snippet: String,
    val lastActivityAt: Long = 0L,
    val query: String = "",
)

data class MessageSearchResult(
    val hits: List<SearchHit> = emptyList(),
    val offlineBodyCount: Int? = null,
    val indexing: Boolean = false,
    val hasMore: Boolean = false,
)

/** Summary of a file modified during a session turn (from Host `changes/listSession`). */
data class SessionChangeFile(
    val path: String,
    val display: String = path,
    val kind: String = "modified",
    val added: Int? = null,
    val removed: Int? = null,
    val turnId: String,
    val reverted: Boolean = false,
    val canUndo: Boolean = false,
    val canRedo: Boolean = false,
    val hasOverrideBackup: Boolean = false,
    val binary: Boolean = false,
    val stored: Boolean = true,
    val unstoredReason: String? = null,
    val source: String? = null,
    val origin: String? = null,
) {
    val key: String get() = "file:${turnId.length}:$turnId:$path"
}

data class SessionDiffHunk(
    val oldStart: Int,
    val oldLines: Int,
    val newStart: Int,
    val newLines: Int,
    val lines: List<String>,
)

/** Detailed diff payload for one modified file (from Host `changes/diff`). */
data class SessionChangeDiff(
    val path: String,
    val turnId: String,
    val display: String,
    val kind: String,
    val coarse: Boolean = false,
    val reason: String? = null,
    val before: Boolean = true,
    val after: Boolean = true,
    val hunks: List<SessionDiffHunk> = emptyList(),
) {
    val patch: String? by lazy {
        if (kind != "text") null else buildString {
            append("--- ").append(if (before) "a/$display" else "/dev/null")
            append("\n+++ ").append(if (after) "b/$display" else "/dev/null")
            for (hunk in hunks) {
                append("\n@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@")
                hunk.lines.forEach { append('\n').append(it) }
            }
        }
    }
}

sealed interface ConversationItem {
    val id: String
    val startedAt: Long
    /** A historical observation. The Host rechecks the original resources on each replay. */
    val missingResourceIds: Set<String> get() = emptySet()

    data class UserMessage(
        override val id: String,
        override val startedAt: Long,
        val completedAt: Long,
        val text: String,
        val delivery: UserMessageDelivery = UserMessageDelivery.NORMAL,
        val attachmentCount: Int = 0,
        val attachments: List<ChatAttachment> = emptyList(),
        val attachmentRefs: List<UserAttachmentRef> = emptyList(),
        override val missingResourceIds: Set<String> = emptySet(),
    ) : ConversationItem

    data class AssistantMessage(
        override val id: String,
        val stepId: String,
        override val startedAt: Long,
        val completedAt: Long? = null,
        val modelName: String = "",
        val blocks: List<AssistantBlock> = emptyList(),
        val retrying: RetryNotice? = null,
        val outcome: String? = null,
        val error: ModelError? = null,
        val usage: ModelUsage? = null,
        val ttftMs: Long? = null,
        val tokensPerSecond: Double? = null,
    ) : ConversationItem

    data class ToolCall(
        override val id: String,
        val stepId: String,
        val callId: String,
        val toolName: String,
        val argumentsJson: String = "{}",
        val status: ToolCallStatus = ToolCallStatus.RUNNING,
        val phase: ToolCallPhase? = null,
        override val startedAt: Long,
        val completedAt: Long? = null,
        val outputPreview: String? = null,
        val outputText: String? = null,
        val isError: Boolean = false,
        val truncated: Boolean = false,
        val durationMs: Long? = null,
        val sensitive: SensitiveMeta? = null,
        val fileBatchId: String? = null,
        val guardianAudit: GuardianAudit? = null,
        override val missingResourceIds: Set<String> = emptySet(),
    ) : ConversationItem

    data class PlanProposal(
        override val id: String,
        val planId: String,
        val title: String,
        val markdown: String,
        val status: PlanProposalStatus = PlanProposalStatus.PENDING,
        val feedback: String? = null,
        override val startedAt: Long,
        val completedAt: Long? = null,
        override val missingResourceIds: Set<String> = emptySet(),
    ) : ConversationItem

    data class ExecutorMessage(
        override val id: String,
        val executorName: String,
        override val startedAt: Long,
        val completedAt: Long? = null,
        val text: String,
        val thinking: String? = null,
        val handoffSummary: String? = null,
        val outcome: String? = null,
        val error: String? = null,
    ) : ConversationItem

    data class ExecutorActivity(
        override val id: String,
        val activityId: String,
        val executorName: String,
        val kind: String,
        val title: String,
        val status: String,
        val detail: String? = null,
        val output: String? = null,
        val diffs: List<ExecutorDiff> = emptyList(),
        override val startedAt: Long,
        val completedAt: Long? = null,
        val durationMs: Long? = null,
    ) : ConversationItem

    /** Immutable reference to an oversized remote item. The preview must never be submitted as the original. */
    data class Deferred(
        override val id: String,
        override val startedAt: Long,
        val type: String,
        val preview: String,
        val version: Long,
        val bytes: Long,
        override val missingResourceIds: Set<String> = emptySet(),
    ) : ConversationItem

    /** Forward-compatible fallback card for unseen Host protocol item types. */
    data class UnknownItem(
        override val id: String,
        val rawType: String,
        val rawJson: String,
        override val startedAt: Long,
    ) : ConversationItem
}

data class GuardianReviewSummary(
    val riskLevel: RiskLevel,
    val outcome: String,
    val rationale: String,
    val userAuthorization: String? = null,
    val fallbackToManual: Boolean = false,
    val audit: GuardianAudit? = null,
)

data class ExternalApprovalChoice(
    val id: String,
    val label: String,
    val kind: String,
)

data class PendingApproval(
    val id: String,
    val sessionId: String,
    val turnId: String,
    val toolName: String,
    val summary: String,
    val command: String? = null,
    val paths: List<String> = emptyList(),
    val domain: String? = null,
    val mcpServer: String? = null,
    val riskLevel: RiskLevel = RiskLevel.MEDIUM,
    val dangerousReason: String? = null,
    val reason: String = "",
    val guardian: GuardianReviewSummary? = null,
    val canAllowSession: Boolean = false,
    val canAlwaysAllow: Boolean = false,
    val externalAgentName: String? = null,
    val choices: List<ExternalApprovalChoice> = emptyList(),
    val isExternal: Boolean = externalAgentName != null || choices.isNotEmpty(),
    val createdAt: Long = 0L,
) {
    val canQuickApprove: Boolean get() = !isExternal && (riskLevel == RiskLevel.LOW || riskLevel == RiskLevel.MEDIUM)

    fun permits(decision: ApprovalDecision, choiceId: String? = null): Boolean {
        if (isExternal) {
            return choices.any { choice ->
                when (decision) {
                    ApprovalDecision.DENY -> choice.kind == "reject" && (choiceId == null || choice.id == choiceId)
                    ApprovalDecision.ALLOW_ONCE -> choice.kind == "allow" && choice.id == choiceId
                    else -> false
                }
            }
        }
        if (choiceId != null) return false
        return when (decision) {
            ApprovalDecision.ALLOW_SESSION -> canAllowSession && riskLevel != RiskLevel.CRITICAL
            ApprovalDecision.ALLOW_ALWAYS -> canAlwaysAllow && riskLevel != RiskLevel.CRITICAL
            ApprovalDecision.ALLOW_ONCE, ApprovalDecision.DENY -> true
        }
    }
}

data class ClarificationOption(
    val value: String,
    val label: String,
    val description: String? = null,
)

data class ClarificationQuestion(
    val id: String,
    val title: String,
    val description: String? = null,
    val multiple: Boolean = false,
    val required: Boolean = true,
    val allowCustom: Boolean = false,
    val options: List<ClarificationOption> = emptyList(),
)

data class PendingClarification(
    val id: String,
    val sessionId: String,
    val turnId: String,
    val questions: List<ClarificationQuestion>,
    val createdAt: Long = 0L,
)

data class ClarificationAnswer(
    val questionId: String,
    val selected: List<String>,
    val customText: String? = null,
    val skipped: Boolean = false,
)

data class PendingPlan(
    val id: String,
    val sessionId: String,
    val turnId: String,
    val title: String,
    val markdown: String,
    val createdAt: Long = 0L,
)

enum class SwarmTaskStatus(val wireValue: String) {
    PENDING("pending"),
    IN_PROGRESS("in_progress"),
    BLOCKED("blocked"),
    DONE("done"),
    FAILED("failed"),
    ;

    companion object {
        fun fromWire(value: String?): SwarmTaskStatus =
            entries.firstOrNull { it.wireValue == value } ?: PENDING
    }
}

data class SwarmTeam(
    val id: String,
    val rootSessionId: String,
    val title: String,
    val status: String,
)

data class SwarmMember(
    val name: String,
    val role: String,
    val sessionId: String,
    val modelName: String,
    val state: String,
    val pendingApprovalCount: Int = 0,
    val brief: String = "",
)

data class SwarmMessage(
    val id: String,
    val seq: Long,
    val senderName: String,
    val senderKind: String,
    val body: String,
    val mentions: List<String> = emptyList(),
    val createdAt: Long,
)

data class SwarmTask(
    val id: String,
    val title: String,
    val description: String = "",
    val status: SwarmTaskStatus = SwarmTaskStatus.PENDING,
    val assignee: String? = null,
    val note: String? = null,
)

data class SwarmSnapshot(
    val team: SwarmTeam,
    val members: List<SwarmMember>,
    val messages: List<SwarmMessage>,
    val tasks: List<SwarmTask>,
)

/** One reversible move operation ("source -> destination") recorded for batch rollback. */
data class FileOpRecord(
    val sourcePath: String,
    val targetPath: String,
    val isSafUri: Boolean = false,
    /** Paths relative to the authorized root; never prune a pre-existing directory. */
    val createdParents: List<String> = emptyList(),
    val restored: Boolean = false,
)

data class FileOpBatch(
    val id: String,
    val sessionId: String?,
    val summary: String,
    val records: List<FileOpRecord>,
    val createdAt: Long,
    val rolledBackAt: Long? = null,
    val safTreeUri: String? = null,
)

/** Image or file attachment submitted with a user turn (local 4-protocol vision or remote upload). */
@kotlinx.serialization.Serializable
data class ChatAttachment(
    val id: String,
    val filename: String,
    val mimeType: String,
    val base64Data: String,
    val sizeBytes: Int,
    val isImage: Boolean = mimeType.startsWith("image/", ignoreCase = true),
    val remote: RemoteAttachment? = null,
)

/** Keep every wire field, including paste text, dimensions and counts, when editing from another device. */
@kotlinx.serialization.Serializable
data class RemoteAttachment(val origin: String, val sessionId: String, val reference: JsonObject)

/** Routing policy for L2 rootless background virtual display automation (inspired by Droidance). */
enum class VirtualDisplayRoutingMode(val wireValue: String) {
    AUTO("auto"),
    FOREGROUND_ONLY("foreground_only"),
    VIRTUAL_ONLY("virtual_only"),
}

/** Live state snapshot of the optional L2 background VirtualDisplay sidecar. */
data class VirtualDisplayStatus(
    val supported: Boolean = false,
    val driverConnected: Boolean = false,
    val active: Boolean = false,
    val displayId: Int? = null,
    val width: Int = 0,
    val height: Int = 0,
    val densityDpi: Int = 0,
    val routingMode: VirtualDisplayRoutingMode = VirtualDisplayRoutingMode.AUTO,
    val activePackage: String? = null,
    val detail: String? = null,
)

enum class CapabilityLevel {
    L0_BUILTIN,
    L1_SYSTEM_PERMISSION,
    L2_ENHANCED,
}

enum class CapabilityId {
    LOCAL_WORKSPACE,
    WEB_FETCH,
    DEVICE_INFO,
    SAF_STORAGE,
    ACCESSIBILITY,
    NOTIFICATIONS,
    CLIPBOARD,
    POST_NOTIFICATIONS,
    SHIZUKU_ADB,
    VIRTUAL_DISPLAY,
}

data class CapabilityInfo(
    val id: CapabilityId,
    val level: CapabilityLevel,
    val granted: Boolean,
    val detail: String? = null,
)

enum class ConnectionPhase {
    DISCONNECTED,
    CONNECTING,
    CONNECTED,
    RECONNECTING,
}

enum class AuthFailureReason {
    REVOKED,
    UNAUTHORIZED,
    ORIGIN,
    VERSION_MISMATCH,
}

data class RemoteConnectionSnapshot(
    val phase: ConnectionPhase = ConnectionPhase.DISCONNECTED,
    val serverOrigin: String? = null,
    val deviceName: String? = null,
    val retryInSeconds: Int = 0,
    val hostVersion: String? = null,
    val plugins: List<String> = emptyList(),
    val authFailure: AuthFailureReason? = null,
    val lastError: String? = null,
) {
    val isConnected: Boolean get() = phase == ConnectionPhase.CONNECTED
}

data class SkillEntry(
    val id: String,
    val name: String,
    val description: String,
    val body: String,
    val sourcePath: String,
    val enabled: Boolean = true,
)

data class McpServerConfig(
    val id: String,
    val name: String,
    val url: String,
    val enabled: Boolean = true,
    val authHeaderHint: String? = null,
    val askBeforeCall: Boolean = true,
    val customHeaders: Map<String, String> = emptyMap(),
    val discoveredTools: List<McpToolSpec> = emptyList(),
)

data class McpToolSpec(
    val serverId: String,
    val serverName: String,
    val name: String,
    val description: String,
    val inputSchema: JsonObject,
)

enum class ThemeMode {
    SYSTEM,
    DARK,
    LIGHT,
}

enum class ColorPalettePreset {
    DYNAMIC,
    NEUTRAL,
    SAGE,
    INDIGO,
    AMBER,
}

enum class AppLocaleMode(val tag: String) {
    SYSTEM("system"),
    ZH_CN("zh-CN"),
    EN_US("en-US"),
    ;

    companion object {
        fun fromTag(tag: String?): AppLocaleMode =
            entries.firstOrNull { it.tag == tag } ?: SYSTEM
    }
}

data class AppPreferences(
    val theme: ThemeMode = ThemeMode.SYSTEM,
    val palette: ColorPalettePreset = ColorPalettePreset.DYNAMIC,
    val amoledDark: Boolean = false,
    val markdownScale: Float = 1.0f,
    val locale: AppLocaleMode = AppLocaleMode.SYSTEM,
    val showSensitivePlaintext: Boolean = false,
    val activeBackend: BackendKind = BackendKind.LOCAL,
)

/** Transparent persistent Memory taxonomy aligned with `@sokami/host-memory`. */
enum class MemoryType(val wireValue: String) {
    USER("user"),
    FEEDBACK("feedback"),
    PROJECT("project"),
    REFERENCE("reference"),
    ;

    companion object {
        fun fromWire(value: String?): MemoryType =
            entries.firstOrNull { it.wireValue == value } ?: USER
    }
}

/** One user-inspectable transparent memory item stored on-device. */
data class MemoryDocument(
    val slug: String,
    val name: String,
    val description: String = "",
    val type: MemoryType = MemoryType.USER,
    val body: String,
    val pinned: Boolean = false,
    val createdAt: Long = 0L,
    val updatedAt: Long = 0L,
)

/** Customizable prompt template slots aligned with `@sokami/host-prompts`. */
enum class PromptSlot(val wireValue: String) {
    SYSTEM("system"),
    COMPACTION("compaction"),
    TITLE("title"),
    ;

    companion object {
        fun fromWire(value: String?): PromptSlot =
            entries.firstOrNull { it.wireValue == value } ?: SYSTEM
    }
}

enum class PromptOverlayMode(val wireValue: String) {
    APPEND("append"),
    REPLACE("replace"),
    ;

    companion object {
        fun fromWire(value: String?): PromptOverlayMode =
            entries.firstOrNull { it.wireValue == value } ?: APPEND
    }
}

data class PromptTemplateConfig(
    val slot: PromptSlot,
    val mode: PromptOverlayMode = PromptOverlayMode.APPEND,
    val content: String = "",
    val updatedAt: Long = 0L,
)

data class PromptPreset(
    val name: String,
    val content: String,
    val mode: PromptOverlayMode = PromptOverlayMode.APPEND,
    val updatedAt: Long = 0L,
)

data class ChatAutomationConfig(
    val autoTitleEnabled: Boolean = true,
    val autoCompactionEnabled: Boolean = true,
    val autoCompactionThreshold: Float = 0.85f,
)

data class PromptSettingsSnapshot(
    val defaults: Map<PromptSlot, String> = emptyMap(),
    val templates: Map<PromptSlot, PromptTemplateConfig> = emptyMap(),
    val presets: List<PromptPreset> = emptyList(),
    val activePreset: String? = null,
    val automation: ChatAutomationConfig = ChatAutomationConfig(),
)

/** One file or directory entry surfaced in the Mobile Session Workbench & `@` file picker. */
data class WorkspaceFileItem(
    val relativePath: String,
    val name: String,
    val isDirectory: Boolean,
    val sizeBytes: Long = 0L,
    val lastModifiedAt: Long = 0L,
)
