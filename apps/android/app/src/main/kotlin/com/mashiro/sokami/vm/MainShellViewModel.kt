package com.mashiro.sokami.vm

import android.content.Context
import android.net.Uri
import java.util.Base64
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.viewModelScope
import com.mashiro.sokami.AppContainer
import com.mashiro.sokami.AttachmentMediaLoader
import com.mashiro.sokami.core.BackendKind
import com.mashiro.sokami.core.ChatAttachment
import com.mashiro.sokami.core.MODEL_ATTACHMENT_TEXT_BYTES
import com.mashiro.sokami.core.modelText
import com.mashiro.sokami.core.DraftConflict
import com.mashiro.sokami.core.DraftQuote
import com.mashiro.sokami.core.RemoteSessionDrafts
import com.mashiro.sokami.core.RemoteMessageSender
import com.mashiro.sokami.core.RemoteSendTarget
import com.mashiro.sokami.core.FirstTurnSettings
import com.mashiro.sokami.core.SendUnconfirmed
import com.mashiro.sokami.core.SessionDraft
import com.mashiro.sokami.core.ModelConfig
import com.mashiro.sokami.core.QueueMode
import com.mashiro.sokami.core.ReasoningLevel
import com.mashiro.sokami.ui.navigation.MessageSearchUiState
import com.mashiro.sokami.core.SessionBackend
import com.mashiro.sokami.ui.navigation.WorkspaceMentions
import com.mashiro.sokami.ui.R as UiR
import com.mashiro.sokami.ui.chat.extractAtMentionPaths
import com.mashiro.sokami.ui.navigation.PendingNewSessionDraft
import com.mashiro.sokami.ui.navigation.DraftVersions
import com.mashiro.sokami.ui.navigation.DraftQuotes
import com.mashiro.sokami.ui.navigation.ShellUiEffect
import com.mashiro.sokami.ui.navigation.SokamiRoute
import com.mashiro.sokami.ui.chat.SessionViewports
import com.mashiro.sokami.remote.RemoteUploadRejected
import com.mashiro.sokami.ui.navigation.SokamiShellController
import com.mashiro.sokami.ui.settings.SettingsSection
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Job
import kotlinx.coroutines.CoroutineStart
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import java.util.UUID
import java.util.concurrent.atomic.AtomicLong

/**
 * Activity-scoped shell ViewModel owning:
 * - Incoming intent / share / shortcut / voice / wireless-ADB scan flows (surviving rotation)
 * - Per-session pending attachments map `(BackendKind, sessionId?) -> List<ChatAttachment>` (cap 4 with explicit toast)
 * - Serialized draft state machine with per-target revisions and a durable device copy.
 * - Uninterruptible `sendOrCreateAndSend` hosted on long-lived `appScope` (surviving rotation without orphan deletion)
 * - Cancel the previous message search immediately, then debounce the new request.
 */
class MainShellViewModel(
    private val appScope: CoroutineScope,
    private val currentBackendKindProvider: () -> BackendKind,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val searchDebounceMs: Long = 250L,
    private val stringProvider: ShellStrings = ShellStrings.Default,
    private val mediaDecoder: MediaAttachmentDecoder? = null,
    draftDirectory: java.io.File? = null,
    private val readLocalText: suspend (String?) -> String = { "" },
) : ViewModel(), SokamiShellController {
    override val sessionViewports = SessionViewports()

    interface ShellStrings {
        fun importFailed(positions: String): String
        fun attachLimitReached(maxCount: Int): String
        fun atMentionAttachFailed(path: String, reason: String): String
        fun atMentionBinaryUnsupported(path: String): String
        fun atMentionPrefix(path: String, bytes: Int): String
        fun genericFailed(): String
        fun sendUnconfirmed(): String
        fun draftSyncFailed(): String
        fun uploadRejected(filename: String, maxBytes: Int?): String

        object Default : ShellStrings {
            override fun importFailed(positions: String): String = "Could not read attachment(s) $positions"
            override fun attachLimitReached(maxCount: Int): String = "Up to $maxCount attachments per message"
            override fun atMentionAttachFailed(path: String, reason: String): String = "Could not attach @$path: $reason"
            override fun atMentionBinaryUnsupported(path: String): String = "Binary file @$path is not supported"
            override fun atMentionPrefix(path: String, bytes: Int): String = "@$path · First $bytes bytes"
            override fun genericFailed(): String = "Operation failed"
            override fun sendUnconfirmed(): String = "Delivery is unconfirmed. Check the session before resending."
            override fun draftSyncFailed(): String = "Could not sync the draft. Check your connection and storage."
            override fun uploadRejected(filename: String, maxBytes: Int?): String = "Attachment failed: $filename"
        }
    }

    interface MediaAttachmentDecoder {
        fun decodeImage(uri: Uri): ChatAttachment?
        fun decodeDocument(uri: Uri, mimeHint: String?): ChatAttachment?
    }

    private val pendingShares = mutableMapOf<ComposerTarget, String>()
    private val _shareRevision = MutableStateFlow(0L)
    val shareRevision = _shareRevision.asStateFlow()

    private val _incomingRoute = MutableStateFlow<SokamiRoute?>(null)
    val incomingRoute: StateFlow<SokamiRoute?> = _incomingRoute.asStateFlow()

    private val _pendingNewChat = MutableStateFlow(false)
    val pendingNewChat: StateFlow<Boolean> = _pendingNewChat.asStateFlow()

    private val _isVoiceListening = MutableStateFlow(false)
    val isVoiceListening: StateFlow<Boolean> = _isVoiceListening.asStateFlow()

    private val _wirelessAdbScanning = MutableStateFlow(false)
    val wirelessAdbScanning: StateFlow<Boolean> = _wirelessAdbScanning.asStateFlow()

    private val _resumeTick = MutableStateFlow(0L)
    val resumeTick: StateFlow<Long> = _resumeTick.asStateFlow()

    private val _attachmentsBySession = MutableStateFlow<Map<Pair<BackendKind, String?>, List<ChatAttachment>>>(emptyMap())
    val attachmentsBySession: StateFlow<Map<Pair<BackendKind, String?>, List<ChatAttachment>>> = _attachmentsBySession.asStateFlow()
    private val preparing = mutableMapOf<ComposerTarget, Int>()
    private val initialDraftSelected = CompletableDeferred<Unit>()
    private val _preparingAttachments = MutableStateFlow(0)
    override val preparingAttachments = _preparingAttachments.asStateFlow()

    private val _messageSearch = MutableStateFlow(MessageSearchUiState())
    override val messageSearch: StateFlow<MessageSearchUiState> = _messageSearch.asStateFlow()

    private val _workspaceFilesCache = MutableStateFlow(WorkspaceMentions())
    override val workspaceFilesCache = _workspaceFilesCache.asStateFlow()
    private var workspaceSearchJob: Job? = null
    private var nextWorkspacePage: CompletableDeferred<Unit>? = null

    private val _pendingNewSessionByBackend = MutableStateFlow<Map<BackendKind, PendingNewSessionDraft>>(emptyMap())
    override val pendingNewSessionByBackend: StateFlow<Map<BackendKind, PendingNewSessionDraft>> =
        _pendingNewSessionByBackend.asStateFlow()

    private val _effects = MutableSharedFlow<ShellUiEffect>(extraBufferCapacity = 16)
    override val effects: SharedFlow<ShellUiEffect> = _effects.asSharedFlow()

    private var searchJob: Job? = null
    private val sendMutexes = mapOf(BackendKind.LOCAL to Mutex(), BackendKind.REMOTE to Mutex())

    // Serialized draft state machine
    private val draftMutex = Mutex()
    private val attachmentSaves = ConcurrentHashMap<ComposerTarget, Job>()
    private val drafts = ComposerDrafts(ComposerDraftStore(draftDirectory, ioDispatcher))
    private val _conflictingDrafts = MutableStateFlow<DraftVersions?>(null)
    override val conflictingDrafts: StateFlow<DraftVersions?> = _conflictingDrafts.asStateFlow()
    private val _draftQuotes = MutableStateFlow<DraftQuotes?>(null)
    override val draftQuotes: StateFlow<DraftQuotes?> = _draftQuotes.asStateFlow()
    private val draftGeneration = AtomicLong(0L)
    @Volatile private var lastDraftTarget: ComposerTarget? = null
    @Volatile private var readyDraftTarget: ComposerTarget? = null
    @Volatile private var lastDraftBackendRef: SessionBackend? = null
    @Volatile private var suppressNextDraftSaveFor: ComposerTarget? = null

    // ---- Activity / Intent / Media State ----

    internal fun postSharedText(target: ComposerTarget, text: String) {
        if (text.isBlank()) return
        pendingShares[target] = pendingShares[target]?.let { "$it\n$text" } ?: text
        _shareRevision.value++
    }

    internal fun consumeSharedText(target: ComposerTarget): String? = pendingShares.remove(target)

    fun requestRoute(route: SokamiRoute) {
        _incomingRoute.value = route
    }

    fun consumeIncomingRoute() {
        _incomingRoute.value = null
    }

    fun requestNewChat() {
        _pendingNewChat.value = true
    }

    fun consumePendingNewChat() {
        _pendingNewChat.value = false
    }

    fun setVoiceListening(listening: Boolean) {
        _isVoiceListening.value = listening
    }

    fun setWirelessAdbScanning(scanning: Boolean) {
        _wirelessAdbScanning.value = scanning
    }

    fun bumpResumeTick() {
        _resumeTick.update { it + 1L }
    }

    // ---- Per-Session Attachments ----

    fun attachmentsFor(kind: BackendKind, sessionId: String?): List<ChatAttachment> =
        _attachmentsBySession.value[kind to sessionId].orEmpty()

    fun addAttachments(kind: BackendKind, sessionId: String?, additions: List<ChatAttachment>) {
        if (additions.isEmpty()) return
        val key = kind to sessionId
        val reserved = lastDraftTarget?.takeIf { it.slot == key }?.let { preparing[it] } ?: 0
        var dropped = false
        _attachmentsBySession.update { map ->
            val current = map[key].orEmpty()
            val accepted = additions.take((MAX_ATTACHMENTS - current.size - reserved).coerceAtLeast(0))
            dropped = accepted.size < additions.size
            if (accepted.isEmpty()) map else map + (key to current + accepted)
        }
        if (dropped) {
            _effects.tryEmit(ShellUiEffect.ToastMessage(stringProvider.attachLimitReached(MAX_ATTACHMENTS)))
        }
        persistAttachments(kind, sessionId)
    }

    fun removeAttachment(kind: BackendKind, sessionId: String?, attachmentId: String) {
        val key = kind to sessionId
        _attachmentsBySession.update { map ->
            val current = map[key] ?: return@update map
            val next = current.filterNot { it.id == attachmentId }
            if (next.isEmpty()) map - key else map + (key to next)
        }
        persistAttachments(kind, sessionId)
    }

    fun consumeAttachments(kind: BackendKind, sessionId: String?, ids: List<String>) {
        if (ids.isEmpty()) return
        val idSet = ids.toSet()
        val key = kind to sessionId
        _attachmentsBySession.update { map ->
            val current = map[key] ?: return@update map
            val next = current.filterNot { it.id in idSet }
            if (next.isEmpty()) map - key else map + (key to next)
        }
    }

    fun clearAttachments(kind: BackendKind, sessionId: String?) {
        val key = kind to sessionId
        _attachmentsBySession.update { it - key }
    }

    override fun pasteImage(uri: Uri) {
        val target = lastDraftTarget
        if (target == null) {
            _effects.tryEmit(ShellUiEffect.ToastMessage(stringProvider.draftSyncFailed()))
            return
        }
        ingestMedia(target, listOf(uri), images = true)
    }

    internal fun ingestMedia(
        target: ComposerTarget,
        uris: List<Uri>,
        images: Boolean = false,
        mimeHint: String? = null,
        onStored: () -> Unit = {},
    ) {
        stageAttachments(target, uris.size, onStored) { index ->
            if (images) mediaDecoder?.decodeImage(uris[index])
            else mediaDecoder?.decodeDocument(uris[index], mimeHint)
        }
    }

    private fun reportImport(message: String) {
        // A cold ACTION_SEND may fail before setContent installs the first collector.
        viewModelScope.launch {
            _effects.subscriptionCount.first { it > 0 }
            _effects.emit(ShellUiEffect.ToastMessage(message))
        }
    }

    /** Reserve slots before decoding. Only release a camera source once the draft owns a copy. */
    internal fun stageAttachments(
        target: ComposerTarget,
        count: Int,
        onStored: () -> Unit = {},
        decode: suspend (Int) -> ChatAttachment?,
    ) {
        val used = if (lastDraftTarget == target) attachmentsFor(target.kind, target.sessionId).size else 0
        val pending = preparing[target] ?: 0
        val reserved = count.coerceAtMost((MAX_ATTACHMENTS - used - pending).coerceAtLeast(0))
        if (reserved == 0) {
            if (count > 0) reportImport(stringProvider.attachLimitReached(MAX_ATTACHMENTS))
            return
        }
        preparing[target] = pending + reserved
        if (target == lastDraftTarget) _preparingAttachments.value = pending + reserved
        viewModelScope.launch(start = CoroutineStart.UNDISPATCHED) {
            val notices = mutableListOf<String>()
            var limited = reserved < count
            try {
                val decoded = withContext(ioDispatcher) {
                    (0 until reserved).map { index ->
                        try {
                            decode(index)
                        } catch (cancelled: CancellationException) {
                            throw cancelled
                        } catch (_: Exception) {
                            null
                        }
                    }
                }
                val files = decoded.filterNotNull()
                if (files.size != reserved) {
                    val failed = decoded.indices.filter { decoded[it] == null }.joinToString { (it + 1).toString() }
                    notices.add(stringProvider.importFailed(failed))
                }
                if (files.isEmpty()) return@launch
                // ACTION_SEND can decode before the first composition has even requested its draft.
                initialDraftSelected.await()
                draftMutex.withLock {
                    if (lastDraftTarget == target) {
                        val current = attachmentsFor(target.kind, target.sessionId)
                        val accepted = files.take((MAX_ATTACHMENTS - current.size).coerceAtLeast(0))
                        if (accepted.size < files.size) limited = true
                        if (accepted.isNotEmpty()) {
                            applyAttachments(target, current + accepted)
                            persistAttachments(target.kind, target.sessionId, onStored)
                        }
                    } else {
                        val accepted = drafts.appendInactive(target, files, MAX_ATTACHMENTS, readLocalText)
                        if (accepted < files.size) limited = true
                        if (accepted > 0) onStored()
                    }
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                notices.add(stringProvider.draftSyncFailed())
            } finally {
                val remaining = preparing.getValue(target) - reserved
                if (remaining == 0) preparing.remove(target) else preparing[target] = remaining
                if (lastDraftTarget == target) _preparingAttachments.value = remaining
                if (limited) notices.add(stringProvider.attachLimitReached(MAX_ATTACHMENTS))
                if (notices.isNotEmpty()) reportImport(notices.joinToString("\n"))
            }
        }
    }

    // ---- Search & Workspace @Mentions ----

    override fun onSearchQueryChanged(backend: SessionBackend, query: String) {
        searchJob?.cancel()
        val trimmed = query.trim()
        _messageSearch.value = MessageSearchUiState(query = trimmed, loading = trimmed.isNotEmpty())
        if (trimmed.isEmpty()) return
        searchJob = viewModelScope.launch {
            delay(searchDebounceMs)
            val completed = try {
                MessageSearchUiState(query = trimmed, result = backend.searchMessages(trimmed))
            } catch (ce: CancellationException) {
                throw ce
            } catch (_: Exception) {
                MessageSearchUiState(query = trimmed, failed = true)
            }
            if (isActive) _messageSearch.value = completed
        }
    }

    override fun clearSearchHits() {
        searchJob?.cancel()
        _messageSearch.value = MessageSearchUiState()
    }

    override fun requestWorkspaceFiles(backend: SessionBackend, query: String?, more: Boolean) {
        if (more) {
            val current = _workspaceFilesCache.value
            if (query != null && current.query == query && current.hasMore && !current.loading) {
                _workspaceFilesCache.value = current.copy(loading = true)
                nextWorkspacePage?.complete(Unit)
            }
            return
        }
        workspaceSearchJob?.cancel()
        nextWorkspacePage = null
        if (backend.kind != BackendKind.LOCAL || query == null) {
            _workspaceFilesCache.value = WorkspaceMentions()
            return
        }
        _workspaceFilesCache.value = WorkspaceMentions(query = query, loading = true)
        workspaceSearchJob = viewModelScope.launch {
            if (query.isNotEmpty()) delay(120L)
            try {
                backend.workspaceFilePages(query).collect { page ->
                    val morePages = if (page.hasMore) CompletableDeferred<Unit>() else null
                    nextWorkspacePage = morePages
                    _workspaceFilesCache.value = WorkspaceMentions(
                        query = query,
                        files = _workspaceFilesCache.value.files + page.files,
                        hasMore = page.hasMore,
                    )
                    morePages?.await()
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                _workspaceFilesCache.value = _workspaceFilesCache.value.copy(loading = false, hasMore = false, failed = true)
            }
        }
    }

    override fun updatePendingNewSession(
        backendKind: BackendKind,
        transform: (PendingNewSessionDraft) -> PendingNewSessionDraft,
    ) {
        _pendingNewSessionByBackend.update { cur ->
            val existing = cur[backendKind] ?: PendingNewSessionDraft()
            cur + (backendKind to transform(existing))
        }
    }

    // ---- Serialized Draft State Machine ----

    internal fun composerTarget(kind: BackendKind, sessionId: String?, backend: SessionBackend) = ComposerTarget(
        kind, sessionId,
        origin = backend.state.value.connection?.serverOrigin.takeIf { kind == BackendKind.REMOTE },
        projectId = if (sessionId == null) _pendingNewSessionByBackend.value[kind]?.projectId else null,
    )

    private fun ComposerTarget.remoteTarget() = RemoteSendTarget(requireNotNull(origin), sessionId, projectId)

    private fun applyAttachments(target: ComposerTarget, attachments: List<ChatAttachment>) {
        _attachmentsBySession.update { current ->
            if (attachments.isEmpty()) current - target.slot else current + (target.slot to attachments)
        }
    }

    private fun showQuotes(target: ComposerTarget, quotes: List<DraftQuote>) {
        if (lastDraftTarget != target) return
        _draftQuotes.value = if (target.origin != null && target.sessionId != null && quotes.isNotEmpty()) {
            DraftQuotes(target.sessionId, target.origin, quotes)
        } else null
    }

    override fun removeDraftQuote(id: String) {
        val target = lastDraftTarget ?: return
        val backend = lastDraftBackendRef ?: return
        viewModelScope.launch {
            draftMutex.withLock {
                if (readyDraftTarget != target || lastDraftTarget != target) return@withLock
                val local = drafts.local(target)
                val remaining = local.quotes.filterNot { it.id == id }
                if (remaining.size == local.quotes.size) return@withLock
                editDraft(target, backend, local.text, local.attachments, quotes = remaining)
            }
        }
    }

    private suspend fun editDraft(
        target: ComposerTarget,
        backend: SessionBackend,
        text: String,
        files: List<ChatAttachment>,
        revision: Long? = null,
        quotes: List<DraftQuote>? = null,
    ): SessionDraft? {
        return try {
            val saved = drafts.save(target, backend, text, files, revision, quotes)
            showQuotes(target, saved.quotes)
            if (lastDraftTarget == target && attachmentsFor(target.kind, target.sessionId) == files) {
                applyAttachments(target, saved.attachments)
            }
            saved
        } catch (conflict: DraftConflict) {
            if (lastDraftTarget == target) _conflictingDrafts.value = DraftVersions(drafts.local(target), conflict.current)
            null
        } catch (_: TimeoutCancellationException) {
            _effects.tryEmit(ShellUiEffect.ToastMessage(stringProvider.draftSyncFailed()))
            null
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Exception) {
            _effects.tryEmit(ShellUiEffect.ToastMessage(uploadFailure(error) ?: stringProvider.draftSyncFailed()))
            null
        }
    }

    private fun uploadFailure(error: Exception): String? {
        val rejected = error as? RemoteUploadRejected ?: error.cause as? RemoteUploadRejected ?: return null
        return stringProvider.uploadRejected(rejected.filename, rejected.maxBytes)
    }

    private fun persistAttachments(kind: BackendKind, sessionId: String?, onStored: () -> Unit = {}) {
        val target = lastDraftTarget?.takeIf { it.slot == (kind to sessionId) } ?: return
        val backend = lastDraftBackendRef ?: return
        val files = attachmentsFor(kind, sessionId)
        val job = appScope.launch(start = CoroutineStart.LAZY) {
            draftMutex.withLock {
                if (readyDraftTarget != target) return@withLock
                if (editDraft(target, backend, drafts.local(target).text, files) != null) onStored()
            }
        }
        val previous = attachmentSaves.put(target, job)
        job.invokeOnCompletion { attachmentSaves.remove(target, job) }
        previous?.cancel()
        job.start()
    }

    override fun dismissDraftConflict() {
        _conflictingDrafts.value = null
    }

    override fun chooseDraft(useHost: Boolean, onSelected: (String) -> Unit) {
        val conflict = _conflictingDrafts.value ?: return
        val target = lastDraftTarget ?: return
        val backend = lastDraftBackendRef ?: return
        viewModelScope.launch {
            draftMutex.withLock {
                if (lastDraftTarget != target || _conflictingDrafts.value != conflict) return@withLock
                val selected = if (useHost) {
                    drafts.acceptHost(target, conflict.host)
                } else {
                    editDraft(target, backend, conflict.device.text, conflict.device.attachments, conflict.host.revision)
                        ?: return@withLock
                }
                if (lastDraftTarget == target) {
                    _conflictingDrafts.value = null
                    showQuotes(target, selected.quotes)
                    applyAttachments(target, selected.attachments)
                    onSelected(selected.text)
                }
            }
        }
    }

    override fun transitionDraftTarget(
        nextKind: BackendKind,
        nextSessionId: String?,
        nextBackend: SessionBackend,
        departingText: String,
        onClearComposerBeforeSuspend: () -> Unit,
        canOpenRecovered: () -> Boolean,
        onDraftLoaded: (BackendKind, String?, String) -> Unit,
    ) {
        val currentTarget = composerTarget(nextKind, nextSessionId, nextBackend)
        val prevTarget = lastDraftTarget
        val prevBackend = lastDraftBackendRef
        val switching = prevTarget != null && prevTarget != currentTarget
        val previouslyReady = prevTarget != null && readyDraftTarget == prevTarget
        val prevFiles = prevTarget?.let { attachmentsFor(it.kind, it.sessionId) }.orEmpty()
        val suppressed = prevTarget != null && prevTarget == suppressNextDraftSaveFor
        if (!switching && suppressed) return
        lastDraftTarget = currentTarget
        _preparingAttachments.value = preparing[currentTarget] ?: 0
        lastDraftBackendRef = nextBackend
        readyDraftTarget = null
        val gen = draftGeneration.incrementAndGet()
        if (switching) {
            _draftQuotes.value = null
            _conflictingDrafts.value = null
            onClearComposerBeforeSuspend()
            if (previouslyReady || prevTarget.slot == currentTarget.slot) applyAttachments(prevTarget, emptyList())
        }

        viewModelScope.launch {
            var recoveredFirst: String? = null
            draftMutex.withLock {
                if (previouslyReady && prevBackend != null && !suppressed) {
                    editDraft(prevTarget, prevBackend, departingText, prevFiles)
                }
                if (draftGeneration.get() != gen) return@withLock
                var loaded = try {
                    drafts.open(currentTarget, nextBackend)
                } catch (conflict: DraftConflict) {
                    val local = drafts.local(currentTarget)
                    if (draftGeneration.get() == gen) _conflictingDrafts.value = DraftVersions(local, conflict.current)
                    local
                } catch (failure: Exception) {
                    if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
                    _effects.tryEmit(ShellUiEffect.ToastMessage(stringProvider.draftSyncFailed()))
                    try {
                        drafts.local(currentTarget)
                    } catch (cancelled: CancellationException) {
                        throw cancelled
                    } catch (_: Exception) {
                        // A broken on-disk record must never authorize a blank write.
                        return@withLock
                    }
                }
                if (draftGeneration.get() != gen) return@withLock
                var deliveredFiles = emptySet<String>()
                if (nextBackend is RemoteMessageSender && nextBackend.state.value.connection?.isConnected == true &&
                    currentTarget.origin != null && _conflictingDrafts.value == null &&
                    (loaded.text.isNotEmpty() || loaded.attachments.isNotEmpty() || loaded.quotes.isNotEmpty())
                ) {
                    val target = currentTarget.remoteTarget()
                    try {
                        val accepted = nextBackend.recoverDraftSend(target, loaded)
                        if (draftGeneration.get() != gen) return@withLock
                        if (accepted != null) {
                            val previous = loaded
                            val cleared = editDraft(currentTarget, nextBackend, "", emptyList(), quotes = emptyList())
                            if (cleared != null) {
                                loaded = cleared
                                deliveredFiles = previous.attachments.mapTo(hashSetOf()) { it.id }
                                nextBackend.forgetDraftSend(target, previous)
                                if (nextSessionId == null) recoveredFirst = accepted
                            }
                        }
                    } catch (failure: Exception) {
                        if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
                        _effects.tryEmit(ShellUiEffect.ToastMessage(stringProvider.sendUnconfirmed()))
                    }
                }
                if (draftGeneration.get() != gen) return@withLock
                readyDraftTarget = currentTarget
                showQuotes(currentTarget, loaded.quotes)
                val additions = attachmentsFor(nextKind, nextSessionId)
                    .filterNot { item -> item.id in deliveredFiles || (!switching && prevFiles.any { it.id == item.id }) }
                val files = (loaded.attachments + additions).distinctBy { it.id }
                applyAttachments(currentTarget, files)
                if (files != loaded.attachments) editDraft(currentTarget, nextBackend, loaded.text, files)
                onDraftLoaded(nextKind, nextSessionId, loaded.text)
            }
            // Navigation can subscribe over the network. Never hold the draft lock while doing so.
            val sessionId = recoveredFirst ?: return@launch
            val state = nextBackend.state.value
            if (draftGeneration.get() != gen || lastDraftTarget != currentTarget ||
                currentBackendKindProvider() != nextKind || state.connection?.isConnected != true ||
                state.activeSessionId != null || composerTarget(nextKind, null, nextBackend) != currentTarget ||
                currentTarget in preparing || attachmentsFor(nextKind, null).isNotEmpty() || !canOpenRecovered()
            ) return@launch
            sessionViewports.get(nextKind, currentTarget.origin, sessionId).onSendAccepted()
            nextBackend.selectSession(sessionId)
        }
        initialDraftSelected.complete(Unit)
    }

    override fun saveCurrentDraft(
        backendKind: BackendKind,
        sessionId: String?,
        backend: SessionBackend,
        text: String,
    ) {
        val target = composerTarget(backendKind, sessionId, backend)
        if (target != lastDraftTarget || (target == suppressNextDraftSaveFor && text.isEmpty())) return
        val gen = draftGeneration.get()
        val files = attachmentsFor(backendKind, sessionId)
        viewModelScope.launch {
            draftMutex.withLock {
                if (draftGeneration.get() != gen || readyDraftTarget != target) return@withLock
                editDraft(target, backend, text, files)
            }
        }
    }

    override fun enterNewSessionDraft(
        originKind: BackendKind,
        backend: SessionBackend,
        departingText: String,
        projectId: String?,
        forceEnterDraft: Boolean,
        onClearComposerAndAttachments: () -> Unit,
    ) {
        val live = backend.state.value
        val prevSessionId = live.activeSessionId
        val prevActiveModelId = live.activeSession?.modelId
        val prevActiveReasoning = live.activeSession?.reasoning
        val wasAlreadyDraft = prevSessionId == null
        val previous = lastDraftTarget
        val previousFiles = attachmentsFor(originKind, prevSessionId)
        val shouldSave = previous != null && readyDraftTarget == previous && previous != suppressNextDraftSaveFor

        if (!wasAlreadyDraft) {
            if (currentBackendKindProvider() == originKind) {
                _draftQuotes.value = null
                lastDraftTarget = null
                _preparingAttachments.value = 0
                readyDraftTarget = null
                draftGeneration.incrementAndGet()
                onClearComposerAndAttachments()
            }
            val liveModels = live.allModels()
            val matchedModel = prevActiveModelId?.let { id ->
                liveModels.firstOrNull { it.first.id == id || it.first.modelId == id }?.first
            }
            val nextReasoning = if (
                prevActiveReasoning != null &&
                matchedModel != null &&
                prevActiveReasoning in matchedModel.reasoningLevels
            ) {
                prevActiveReasoning
            } else {
                ReasoningLevel.OFF
            }
            updatePendingNewSession(originKind) { cur ->
                cur.copy(
                    modelId = prevActiveModelId?.takeIf { it.isNotBlank() } ?: cur.modelId,
                    protocol = live.activeSession?.protocol,
                    reasoning = nextReasoning,
                    projectId = projectId,
                    permissionMode = null,
                )
            }
        } else {
            updatePendingNewSession(originKind) { it.copy(projectId = projectId) }
        }

        appScope.launch {
            draftMutex.withLock {
                if (!wasAlreadyDraft) {
                    if (shouldSave) editDraft(previous, backend, departingText, previousFiles)
                    backend.clearActiveSession()
                } else if (forceEnterDraft) {
                    backend.clearActiveSession()
                }
            }
        }
    }

    // ---- Uninterruptible Send / Create Orchestration (appScope) ----

    override fun sendOrCreateAndSend(
        originKind: BackendKind,
        backend: SessionBackend,
        text: String,
        queueMode: QueueMode?,
        effectiveModel: ModelConfig?,
        baseAttachments: List<ChatAttachment>,
        onConsumeAttachments: (BackendKind, String?, List<String>) -> Unit,
    ): Boolean {
        val mutex = sendMutexes.getValue(originKind)
        val initialSessionId = backend.state.value.activeSessionId
        val originTarget = composerTarget(originKind, initialSessionId, backend)
        if (originTarget in preparing || (lastDraftTarget != null && lastDraftTarget != originTarget)) return false
        val pendingSnapshot = _pendingNewSessionByBackend.value[originKind] ?: PendingNewSessionDraft()
        val baseAtts = baseAttachments.toList()
        val visibleQuotes = _draftQuotes.value?.takeIf { it.sessionId == originTarget.sessionId && it.origin == originTarget.origin }?.items.orEmpty()
        suppressNextDraftSaveFor = originTarget

        // Persist the precise input before any network side effect. A missing response never proves rejection.
        appScope.launch {
            try {
                mutex.withLock {
                    if (text.isBlank() && baseAtts.isEmpty() && visibleQuotes.isEmpty()) return@withLock
                    val snapshot = draftMutex.withLock {
                        if (backend is RemoteSessionDrafts && initialSessionId != null &&
                            (readyDraftTarget != originTarget || drafts.local(originTarget).quotes != visibleQuotes)
                        ) {
                            _effects.tryEmit(ShellUiEffect.ToastMessage(stringProvider.draftSyncFailed()))
                            null
                        } else editDraft(originTarget, backend, text, baseAtts)
                    }
                    if (snapshot == null) {
                        _effects.tryEmit(ShellUiEffect.RestoreComposerText(originKind, initialSessionId, text))
                        return@withLock
                    }
                    val atts = snapshot.attachments.toMutableList()
                    if (originKind == BackendKind.LOCAL && text.contains('@')) {
                        appendLocalAtMentionAttachments(backend, text, atts)
                    }
                    val liveState = backend.state.value
                    if (liveState.activeSessionId != initialSessionId ||
                        composerTarget(originKind, initialSessionId, backend) != originTarget
                    ) return@withLock
                    val remote = if (originKind == BackendKind.REMOTE) backend as RemoteMessageSender else null
                    val sid = initialSessionId ?: run {
                        val liveModels = liveState.allModels()
                        val model = pendingSnapshot.modelId?.let { id ->
                            liveModels.firstOrNull { it.first.id == id || it.first.modelId == id }?.first
                        } ?: effectiveModel ?: liveModels.firstOrNull()?.first
                        if (model == null) {
                            _effects.tryEmit(ShellUiEffect.RestoreComposerText(originKind, null, text))
                            _effects.tryEmit(ShellUiEffect.OpenSettings(
                                if (originKind == BackendKind.LOCAL) SettingsSection.MODELS else SettingsSection.REMOTE,
                            ))
                            return@withLock
                        }
                        if (remote != null) {
                            val first = FirstTurnSettings(
                                modelId = model.id.ifBlank { model.modelId },
                                reasoning = pendingSnapshot.reasoning.takeIf { it in model.reasoningLevels } ?: ReasoningLevel.OFF,
                                mode = checkNotNull(liveState.permissionMode),
                                protocol = pendingSnapshot.protocol.takeIf { model.id == pendingSnapshot.modelId },
                            )
                            return@run remote.sendDraft(originTarget.remoteTarget(), snapshot, first, null).getOrThrow()
                        }
                        val created = backend.createSession(
                            projectId = null,
                            modelId = model.id.ifBlank { model.modelId },
                            reasoning = pendingSnapshot.reasoning.takeIf { it in model.reasoningLevels } ?: ReasoningLevel.OFF,
                            permissionMode = pendingSnapshot.permissionMode,
                        ).getOrThrow()
                        if (backend.state.value.activeSessionId != created.id) return@withLock
                        created.id
                    }
                    if (remote == null) {
                        backend.sendMessage(snapshot.messageText(), queueMode, atts, expectedSessionId = sid).getOrThrow()
                    } else if (initialSessionId != null) {
                        remote.sendDraft(originTarget.remoteTarget(), snapshot, null, queueMode).getOrThrow()
                    }
                    sessionViewports.get(originKind, originTarget.origin, sid).onSendAccepted()
                    if (initialSessionId == null && _pendingNewSessionByBackend.value[originKind] == pendingSnapshot) {
                        updatePendingNewSession(originKind) { PendingNewSessionDraft() }
                    }
                    val sentIds = baseAtts.map { it.id }
                    onConsumeAttachments(originKind, initialSessionId, sentIds)
                    draftMutex.withLock {
                        val current = drafts.local(originTarget)
                        if (current.revision == snapshot.revision && current.text == snapshot.text && current.quotes == snapshot.quotes) {
                            val cleared = editDraft(originTarget, backend, "", current.attachments.filterNot { it.id in sentIds }, quotes = emptyList())
                            if (cleared != null) remote?.forgetDraftSend(originTarget.remoteTarget(), snapshot)
                        } else {
                            remote?.forgetDraftSend(originTarget.remoteTarget(), snapshot)
                        }
                    }
                }
            } catch (timeout: TimeoutCancellationException) {
                _effects.tryEmit(ShellUiEffect.RestoreComposerText(originKind, initialSessionId, text))
                _effects.tryEmit(ShellUiEffect.ToastMessage(stringProvider.sendUnconfirmed()))
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Exception) {
                _effects.tryEmit(ShellUiEffect.RestoreComposerText(originKind, initialSessionId, text))
                val detail = if (error is SendUnconfirmed || error.cause is SendUnconfirmed) stringProvider.sendUnconfirmed() else uploadFailure(error) ?: error.message
                _effects.tryEmit(ShellUiEffect.ToastMessage(detail ?: stringProvider.genericFailed()))
            } finally {
                if (suppressNextDraftSaveFor == originTarget) suppressNextDraftSaveFor = null
            }
        }
        return true
    }

    private suspend fun appendLocalAtMentionAttachments(
        backend: SessionBackend,
        text: String,
        atts: MutableList<ChatAttachment>,
    ) {
        val existingNames = atts.map { it.filename }.toMutableSet()
        val refs = extractAtMentionPaths(text).take(4)
        for (relPath in refs) {
            if (relPath.isBlank() || relPath in existingNames) continue
            val imgMime = imageMimeForPath(relPath)
            if (imgMime != null) {
                backend.readWorkspaceFileBytes(relPath).fold(
                    onSuccess = { bytes ->
                        atts.add(
                            ChatAttachment(
                                id = "ref_${UUID.randomUUID().toString().take(8)}",
                                filename = relPath,
                                mimeType = imgMime,
                                base64Data = Base64.getEncoder().encodeToString(bytes),
                                sizeBytes = bytes.size,
                                isImage = true,
                            ),
                        )
                        existingNames.add(relPath)
                    },
                    onFailure = { err ->
                        val msg = err.message.orEmpty()
                        if (!msg.contains("File not found", ignoreCase = true) &&
                            !msg.contains("Not a regular file", ignoreCase = true)
                        ) {
                            _effects.tryEmit(
                                ShellUiEffect.ToastMessage(
                                    stringProvider.atMentionAttachFailed(relPath, msg.ifBlank { stringProvider.genericFailed() }),
                                ),
                            )
                        }
                    },
                )
            } else {
                backend.readWorkspaceFile(relPath).fold(
                    onSuccess = { content ->
                        val bytes = content.toByteArray(Charsets.UTF_8)
                        if (bytes.size > 256 * 1024) {
                            _effects.tryEmit(ShellUiEffect.ToastMessage(stringProvider.atMentionAttachFailed(relPath, "256 KiB")))
                        } else {
                            atts.add(
                                ChatAttachment(
                                    id = "ref_${UUID.randomUUID().toString().take(8)}",
                                    filename = relPath,
                                    mimeType = "text/plain",
                                    base64Data = Base64.getEncoder().encodeToString(bytes),
                                    sizeBytes = bytes.size,
                                    isImage = false,
                                ),
                            )
                            existingNames.add(relPath)
                            if (bytes.size > MODEL_ATTACHMENT_TEXT_BYTES) {
                                val read = atts.last().modelText()?.bytes ?: 0
                                _effects.tryEmit(ShellUiEffect.ToastMessage(stringProvider.atMentionPrefix(relPath, read)))
                            }
                        }
                    },
                    onFailure = { err ->
                        val msg = err.message.orEmpty()
                        when {
                            msg.contains("Binary", ignoreCase = true) -> {
                                _effects.tryEmit(ShellUiEffect.ToastMessage(stringProvider.atMentionBinaryUnsupported(relPath)))
                            }
                            !msg.contains("File not found", ignoreCase = true) &&
                                !msg.contains("Not a regular file", ignoreCase = true) -> {
                                _effects.tryEmit(
                                    ShellUiEffect.ToastMessage(
                                        stringProvider.atMentionAttachFailed(relPath, msg.ifBlank { stringProvider.genericFailed() }),
                                    ),
                                )
                            }
                        }
                    },
                )
            }
        }
    }

    private fun imageMimeForPath(path: String): String? = when (path.substringAfterLast('.', "").lowercase()) {
        "png" -> "image/png"
        "jpg", "jpeg" -> "image/jpeg"
        "webp" -> "image/webp"
        "gif" -> "image/gif"
        else -> null
    }

    companion object {
        const val MAX_ATTACHMENTS = 4

        fun factory(appContext: Context, container: AppContainer): ViewModelProvider.Factory =
            object : ViewModelProvider.Factory {
                @Suppress("UNCHECKED_CAST")
                override fun <T : ViewModel> create(modelClass: Class<T>): T {
                    val app = appContext.applicationContext
                    val strings = object : ShellStrings {
                        override fun importFailed(positions: String): String = app.getString(UiR.string.attach_import_failed, positions)
                        override fun attachLimitReached(maxCount: Int): String =
                            app.getString(UiR.string.attach_limit_reached_fmt, maxCount)
                        override fun atMentionAttachFailed(path: String, reason: String): String =
                            app.getString(UiR.string.at_mention_attach_failed_fmt, path, reason)
                        override fun atMentionPrefix(path: String, bytes: Int): String =
                            app.getString(UiR.string.at_mention_prefix, path, bytes)
                        override fun atMentionBinaryUnsupported(path: String): String =
                            app.getString(UiR.string.at_mention_binary_unsupported_fmt, path)
                        override fun genericFailed(): String = app.getString(UiR.string.err_generic_failed)
                        override fun sendUnconfirmed(): String = app.getString(UiR.string.err_send_unconfirmed)
                        override fun draftSyncFailed(): String = app.getString(UiR.string.err_draft_sync_failed)
                        override fun uploadRejected(filename: String, maxBytes: Int?): String =
                            if (maxBytes != null) app.getString(UiR.string.err_upload_size, filename, maxBytes)
                            else app.getString(UiR.string.err_upload_file, filename)
                    }
                    val decoder = object : MediaAttachmentDecoder {
                        override fun decodeImage(uri: Uri): ChatAttachment? =
                            AttachmentMediaLoader.decodeImageAttachmentFromUri(app.contentResolver, uri)

                        override fun decodeDocument(uri: Uri, mimeHint: String?): ChatAttachment? {
                            val mime = app.contentResolver.getType(uri) ?: mimeHint ?: "application/octet-stream"
                            return if (mime.startsWith("image/")) {
                                AttachmentMediaLoader.decodeImageAttachmentFromUri(app.contentResolver, uri)
                            } else {
                                AttachmentMediaLoader.readGenericAttachmentFromUri(app.contentResolver, uri, mime)
                            }
                        }
                    }
                    return MainShellViewModel(
                        appScope = container.appScope,
                        currentBackendKindProvider = { container.preferences.value.activeBackend },
                        stringProvider = strings,
                        mediaDecoder = decoder,
                        draftDirectory = java.io.File(app.noBackupFilesDir, "composer-drafts"),
                        readLocalText = { container.localBackend.getDraft(it) },
                    ) as T
                }
            }
    }
}
