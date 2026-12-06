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
    ;

    companion object {
        fun fromWire(value: String?): TurnStatus =
            entries.firstOrNull { it.wireValue == value } ?: COMPLETED
    }
}

enum class InterruptReason(val wireValue: String) {
    USER("user"),
    HOST_SHUTDOWN("host_shutdown"),
    HOST_RESTARTED("host_restarted"),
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
    ;

    companion object {
        fun fromWire(value: String?): PlanProposalStatus =
            entries.firstOrNull { it.wireValue == value } ?: PENDING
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
)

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

data class SessionContent(
    val seq: Long,
    val turns: List<TurnEntry>,
    val readOnlyUnreadable: Boolean = false,
    val todos: SessionTodoState? = null,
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
    data class Text(val text: String) : AssistantBlock
    data class Thinking(
        val text: String,
        val redacted: Boolean = false,
        val durationMs: Long? = null,
        val signature: String? = null,
        val redactedData: String? = null,
    ) : AssistantBlock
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

sealed interface ConversationItem {
    val id: String
    val startedAt: Long

    data class UserMessage(
        override val id: String,
        override val startedAt: Long,
        val completedAt: Long,
        val text: String,
        val delivery: UserMessageDelivery = UserMessageDelivery.NORMAL,
        val attachmentCount: Int = 0,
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
    val canAlwaysAllow: Boolean = false,
    val externalAgentName: String? = null,
    val choices: List<ExternalApprovalChoice> = emptyList(),
    val createdAt: Long = 0L,
)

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
)

data class McpToolSpec(
    val serverId: String,
    val serverName: String,
    val name: String,
    val description: String,
    val inputSchema: JsonObject,
)

enum class ThemeMode {
    DARK,
    LIGHT,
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
    val theme: ThemeMode = ThemeMode.DARK,
    val locale: AppLocaleMode = AppLocaleMode.SYSTEM,
    val showSensitivePlaintext: Boolean = false,
    val activeBackend: BackendKind = BackendKind.LOCAL,
)
