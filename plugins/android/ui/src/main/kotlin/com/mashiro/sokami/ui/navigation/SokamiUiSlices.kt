package com.mashiro.sokami.ui.navigation

import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.Stable
import androidx.compose.runtime.State
import androidx.compose.runtime.key
import androidx.compose.runtime.remember
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.mashiro.sokami.core.BackendKind
import com.mashiro.sokami.core.BackendUiState
import com.mashiro.sokami.core.CapabilityInfo
import com.mashiro.sokami.core.ChatAttachment
import com.mashiro.sokami.core.CompactionCheckpoint
import com.mashiro.sokami.core.ConnectionPhase
import com.mashiro.sokami.core.DraftUpdate
import com.mashiro.sokami.core.FileOpBatch
import com.mashiro.sokami.core.McpServerConfig
import com.mashiro.sokami.core.MemoryDocument
import com.mashiro.sokami.core.ModelConfig
import com.mashiro.sokami.core.ModelProviderConfig
import com.mashiro.sokami.core.PendingApproval
import com.mashiro.sokami.core.PendingClarification
import com.mashiro.sokami.core.PendingPlan
import com.mashiro.sokami.core.PermissionMode
import com.mashiro.sokami.core.ProjectSummary
import com.mashiro.sokami.core.PromptSettingsSnapshot
import com.mashiro.sokami.core.QueuedMessageItem
import com.mashiro.sokami.core.ReasoningLevel
import com.mashiro.sokami.core.RemoteConnectionSnapshot
import com.mashiro.sokami.core.SessionContextUsage
import com.mashiro.sokami.core.SessionAction
import com.mashiro.sokami.core.SessionBackend
import com.mashiro.sokami.core.SessionMarker
import com.mashiro.sokami.core.SessionHistoryCursor
import com.mashiro.sokami.core.SessionSummary
import com.mashiro.sokami.core.SessionTodoState
import com.mashiro.sokami.core.SkillEntry
import com.mashiro.sokami.core.TodoStatus
import com.mashiro.sokami.core.TurnEntry
import com.mashiro.sokami.core.VirtualDisplayStatus
import com.mashiro.sokami.ui.settings.L2BridgeSnapshotUi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map

/** Replacing just the flow retains the previous producer's last value for one composition. */
@Composable
internal fun <T> SessionBackend.collectUiSlice(select: (BackendUiState) -> T): State<T> = key(this) {
    val initial = remember { select(state.value) }
    val updates = remember { state.map { select(it) }.distinctUntilChanged() }
    updates.collectAsStateWithLifecycle(initialValue = initial)
}

/** One snapshot supplies both draft identity and the target for session-scoped RPCs. */
internal data class ShellSelection(
    val sessionId: String?,
    val ready: Boolean,
    val origin: String?,
    val connected: Boolean,
    val draftUpdate: DraftUpdate?,
)

internal fun BackendUiState.toShellSelection() = ShellSelection(
    activeSessionId, ready, connection?.serverOrigin, connection?.isConnected == true,
    draftUpdate?.takeIf { it.sessionId == activeSessionId },
)

/** Narrow UI slice for the navigation drawer — excludes streaming transcript turns so drawer recomposes 0× on delta! */
@Immutable
data class DrawerUiState(
    val sessions: List<SessionSummary> = emptyList(),
    val activeSessionId: String? = null,
    val providers: List<ModelProviderConfig> = emptyList(),
    val connection: RemoteConnectionSnapshot? = null,
    val pendingCountsBySession: Map<String, Int> = emptyMap(),
) {
    fun pendingCountFor(sessionId: String): Int = pendingCountsBySession[sessionId] ?: 0
}

/** Narrow UI slice for the chat top bar — excludes streaming text deltas so TopBar recomposes 0× during generation! */
@Immutable
data class TopBarUiState(
    val canPickModel: Boolean = true,
    val activeSessionTitle: String? = null,
    val activeModelId: String? = null,
    val activeReasoning: ReasoningLevel? = null,
    val hasActiveChat: Boolean = false,
    val providers: List<ModelProviderConfig> = emptyList(),
    val diffCount: Int = 0,
    val pendingBadge: Int = 0,
    val activeTodoCount: Int = 0,
    val connectionPhase: ConnectionPhase? = null,
    val supportsSwarm: Boolean = false,
    val hasSwarm: Boolean = false,
)

/** Narrow UI slice for the composer bar — excludes streaming text deltas so Composer recomposes 0× during generation! */
@Immutable
data class ComposerUiState(
    val externalReadOnly: Boolean = false,
    val activeSessionId: String? = null,
    val isRunning: Boolean = false,
    val readOnlyUnreadable: Boolean = false,
    val isOfflineCache: Boolean = false,
    val ready: Boolean = true,
    val permissionMode: PermissionMode? = PermissionMode.WORKSPACE_AUTO,
    val allowedModes: List<PermissionMode> = emptyList(),
    val contextUsage: SessionContextUsage? = null,
    val queuedMessages: List<QueuedMessageItem> = emptyList(),
)

/** Narrow UI slice for banners & interactive approval/clarification/plan overlays. */
@Immutable
data class OverlayCardsUiState(
    val bannerError: String? = null,
    val connectionPhase: ConnectionPhase? = null,
    val retryInSeconds: Int? = null,
    val activeApproval: PendingApproval? = null,
    val activeClarification: PendingClarification? = null,
    val activePlan: PendingPlan? = null,
    val planMode: PermissionMode? = null,
)

/** Narrow UI slice for the timeline & empty landing canvas. */
@Immutable
data class ChatBodyUiState(
    val activeSessionId: String? = null,
    val activeSession: SessionSummary? = null,
    val hasSessionContent: Boolean = false,
    val historyPending: Boolean = false,
    val historyFailed: Boolean = false,
    val turns: List<TurnEntry> = emptyList(),
    val olderCursor: SessionHistoryCursor? = null,
    val turnOffset: Int = 0,
    val todos: SessionTodoState? = null,
    val fileBatches: List<FileOpBatch> = emptyList(),
    val compactions: List<CompactionCheckpoint> = emptyList(),
    val markers: List<SessionMarker> = emptyList(),
    val projects: List<ProjectSummary> = emptyList(),
    val providers: List<ModelProviderConfig> = emptyList(),
    val connection: RemoteConnectionSnapshot? = null,
    val isOfflineCache: Boolean = false,
    val ready: Boolean = true,
)

internal fun BackendUiState.toDrawerSlice(): DrawerUiState {
    val counts = HashMap<String, Int>()
    for (a in approvals) counts[a.sessionId] = (counts[a.sessionId] ?: 0) + 1
    for (c in clarifications) counts[c.sessionId] = (counts[c.sessionId] ?: 0) + 1
    for (p in plans) counts[p.sessionId] = (counts[p.sessionId] ?: 0) + 1
    return DrawerUiState(
        sessions = sessions,
        activeSessionId = activeSessionId,
        providers = providers,
        connection = connection,
        pendingCountsBySession = counts,
    )
}

internal fun BackendUiState.toTopBarSlice(): TopBarUiState {
    val ses = activeSession
    val todoCount = content?.todos?.todos?.count { it.status != TodoStatus.COMPLETED } ?: 0
    return TopBarUiState(
        canPickModel = ses == null || SessionAction.MODEL in ses.actions,
        activeSessionTitle = ses?.title?.takeIf { it.isNotBlank() },
        activeModelId = ses?.modelId,
        activeReasoning = ses?.reasoning,
        hasActiveChat = ses != null && !content?.turns.isNullOrEmpty(),
        providers = providers,
        diffCount = sessionChanges.size,
        pendingBadge = approvals.size + clarifications.size + plans.size,
        activeTodoCount = todoCount,
        connectionPhase = connection?.phase,
        supportsSwarm = supportsSwarm,
        hasSwarm = swarm != null,
    )
}

internal fun BackendUiState.toComposerSlice(): ComposerUiState = ComposerUiState(
    externalReadOnly = activeSession?.let { it.hasExternalExecutor && SessionAction.SEND !in it.actions } == true,
    activeSessionId = activeSessionId,
    isRunning = runningTurn != null,
    readOnlyUnreadable = content?.readOnlyUnreadable == true,
    isOfflineCache = isOfflineCache,
    ready = ready,
    permissionMode = permissionMode,
    allowedModes = allowedModes,
    contextUsage = contextUsage.takeIf { activeSession?.actions?.contains(SessionAction.CONTEXT) != false },
    queuedMessages = queuedMessages,
)

internal fun BackendUiState.toOverlayCardsSlice(): OverlayCardsUiState = OverlayCardsUiState(
    bannerError = bannerError,
    connectionPhase = connection?.phase,
    retryInSeconds = connection?.retryInSeconds,
    activeApproval = activeApprovals.firstOrNull(),
    activeClarification = activeClarifications.firstOrNull(),
    activePlan = activePlans.firstOrNull(),
    planMode = when {
        kind == BackendKind.REMOTE -> remotePlanMode
        permissionMode == PermissionMode.PLAN -> PermissionMode.WORKSPACE_AUTO
        else -> permissionMode
    },
)

internal fun BackendUiState.toChatBodySlice(): ChatBodyUiState {
    val ses = activeSession
    val c = content
    return ChatBodyUiState(
        activeSessionId = activeSessionId,
        activeSession = ses,
        hasSessionContent = ses != null && c != null &&
            (c.turns.isNotEmpty() || c.olderCursor != null || c.compactions.isNotEmpty() || c.markers.isNotEmpty()),
        historyPending = activeSessionId != null && c == null && sessionLoadError == null,
        historyFailed = sessionLoadError != null,
        turns = c?.turns.orEmpty(),
        olderCursor = c?.olderCursor,
        turnOffset = c?.turnOffset ?: 0,
        todos = c?.todos,
        fileBatches = fileBatches,
        compactions = c?.compactions.orEmpty(),
        markers = c?.markers.orEmpty(),
        projects = projects,
        providers = providers,
        connection = connection,
        isOfflineCache = isOfflineCache,
        ready = ready,
    )
}

internal fun resolveEffectiveModel(
    providers: List<ModelProviderConfig>,
    activeSessionId: String?,
    activeModelId: String?,
    pendingModelId: String?,
): ModelConfig? {
    val all = providers.flatMap { it.models }
    val active = activeModelId?.let { mid -> all.firstOrNull { it.id == mid || it.modelId == mid } }
        ?: all.firstOrNull()
    return if (activeSessionId != null) {
        active
    } else {
        pendingModelId?.let { id -> all.firstOrNull { it.id == id || it.modelId == id } } ?: active
    }
}

/**
 * Stable bundle of runtime [StateFlow]s passed down from `MainActivity` so each screen/slot
 * subscribes ONLY to the flows it renders (eliminating root-level 23-StateFlow recomposition storms!).
 */
@Stable
class SokamiRuntimeFlows(
    val localProviders: StateFlow<List<ModelProviderConfig>>,
    val remoteConnection: StateFlow<RemoteConnectionSnapshot>,
    val capabilities: StateFlow<List<CapabilityInfo>>,
    val skills: StateFlow<List<SkillEntry>>,
    val mcpServers: StateFlow<List<McpServerConfig>>,
    val alwaysAllowTools: StateFlow<Set<String>>,
    val memories: StateFlow<List<MemoryDocument>>,
    val promptSettings: StateFlow<PromptSettingsSnapshot>,
    val virtualDisplayStatus: StateFlow<VirtualDisplayStatus>,
    val virtualDisplayPreviewPng: StateFlow<ByteArray?> = MutableStateFlow(null),
    val wirelessAdbEndpoints: StateFlow<List<String>>,
    val l2Bridge: StateFlow<L2BridgeSnapshotUi>,
    val takeoverState: StateFlow<Pair<String?, String?>>,
    val attachmentsBySession: StateFlow<Map<Pair<BackendKind, String?>, List<ChatAttachment>>>,
)
