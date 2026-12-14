package com.mashiro.sokami.ui.navigation

import com.mashiro.sokami.core.BackendKind
import com.mashiro.sokami.core.ChatAttachment
import com.mashiro.sokami.core.DraftQuote
import com.mashiro.sokami.core.ModelConfig
import com.mashiro.sokami.core.ModelProtocol
import com.mashiro.sokami.core.PermissionMode
import com.mashiro.sokami.core.QueueMode
import com.mashiro.sokami.core.ReasoningLevel
import com.mashiro.sokami.core.MessageSearchResult
import com.mashiro.sokami.core.SessionBackend
import com.mashiro.sokami.core.SessionDraft
import com.mashiro.sokami.core.WorkspaceFileItem
import com.mashiro.sokami.ui.chat.SessionViewports
import com.mashiro.sokami.ui.settings.SettingsSection
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow

/** Pending per-backend options before a fresh draft session is materialized on first send. */
data class PendingNewSessionDraft(
    val modelId: String? = null,
    val reasoning: ReasoningLevel = ReasoningLevel.OFF,
    val projectId: String? = null,
    val permissionMode: PermissionMode? = null,
    val protocol: ModelProtocol? = null,
)

/** One-shot UI effects emitted by the shell controller (surviving rotation without stale flags). */
sealed interface ShellUiEffect {
    data class ToastMessage(val message: String) : ShellUiEffect
    data class OpenSettings(val section: SettingsSection) : ShellUiEffect
    data class RestoreComposerText(
        val backendKind: BackendKind,
        val sessionId: String?,
        val text: String,
        val origin: String?,
        val projectId: String?,
    ) : ShellUiEffect
}

data class DraftQuotes(val sessionId: String, val origin: String, val items: List<DraftQuote>)

data class WorkspaceMentions(
    val query: String? = null,
    val files: List<WorkspaceFileItem> = emptyList(),
    val hasMore: Boolean = false,
    val loading: Boolean = false,
    val failed: Boolean = false,
)

data class DraftVersions(val device: SessionDraft, val host: SessionDraft)

data class MessageSearchUiState(
    val query: String = "",
    val loading: Boolean = false,
    val failed: Boolean = false,
    val result: MessageSearchResult = MessageSearchResult(),
)

/**
 * UI-module boundary contract implemented by `:app`'s `MainShellViewModel`.
 * Moves draft persistence serialization, uninterruptible send/create orchestration, debounced search,
 * and workspace `@mention` indexing out of Compose composition scopes so configuration changes
 * (screen rotation, folding) never cancel sends or corrupt drafts.
 */
interface SokamiShellController {
    val preparingAttachments: StateFlow<Int>
    fun pasteImage(uri: android.net.Uri)
    val sessionViewports: SessionViewports
    val conflictingDrafts: StateFlow<DraftVersions?>
    val draftQuotes: StateFlow<DraftQuotes?>
    fun removeDraftQuote(id: String)
    fun chooseDraft(useHost: Boolean, onSelected: (String) -> Unit)
    fun dismissDraftConflict()
    val messageSearch: StateFlow<MessageSearchUiState>
    val workspaceFilesCache: StateFlow<WorkspaceMentions>
    val pendingNewSessionByBackend: StateFlow<Map<BackendKind, PendingNewSessionDraft>>
    val effects: SharedFlow<ShellUiEffect>

    fun onSearchQueryChanged(backend: SessionBackend, query: String)

    fun clearSearchHits()

    fun requestWorkspaceFiles(backend: SessionBackend, query: String?, more: Boolean = false)

    fun updatePendingNewSession(
        backendKind: BackendKind,
        transform: (PendingNewSessionDraft) -> PendingNewSessionDraft,
    )

    /**
     * Serializes departing draft save (`NonCancellable`) and arriving draft load via a Mutex + generation counter,
     * completely preventing fast `A -> B -> C` switches from wiping B's draft or pasting stale text into C.
     */
    fun transitionDraftTarget(
        nextKind: BackendKind,
        nextSessionId: String?,
        nextBackend: SessionBackend,
        departingText: String,
        onClearComposerBeforeSuspend: () -> Unit,
        canOpenRecovered: () -> Boolean = { true },
        onDraftLoaded: (BackendKind, String?, String) -> Unit,
    )

    fun saveCurrentDraft(
        backendKind: BackendKind,
        sessionId: String?,
        backend: SessionBackend,
        text: String,
    )

    fun enterNewSessionDraft(
        originKind: BackendKind,
        backend: SessionBackend,
        departingText: String,
        projectId: String?,
        forceEnterDraft: Boolean,
        onClearComposerAndAttachments: () -> Unit,
    )

    fun sendOrCreateAndSend(
        originKind: BackendKind,
        backend: SessionBackend,
        text: String,
        queueMode: QueueMode?,
        effectiveModel: ModelConfig?,
        baseAttachments: List<ChatAttachment>,
        canOpenCreated: () -> Boolean = { true },
        onConsumeAttachments: (BackendKind, String?, List<String>) -> Unit,
    ): Boolean
}
