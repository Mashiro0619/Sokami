package com.mashiro.sokami.vm

import android.content.Context
import android.graphics.Bitmap
import android.net.Uri
import java.util.Base64
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.viewModelScope
import com.mashiro.sokami.AppContainer
import com.mashiro.sokami.AttachmentMediaLoader
import com.mashiro.sokami.core.BackendKind
import com.mashiro.sokami.core.ChatAttachment
import com.mashiro.sokami.core.ModelConfig
import com.mashiro.sokami.core.QueueMode
import com.mashiro.sokami.core.ReasoningLevel
import com.mashiro.sokami.core.SearchHit
import com.mashiro.sokami.core.SessionBackend
import com.mashiro.sokami.core.WorkspaceFileItem
import com.mashiro.sokami.ui.R as UiR
import com.mashiro.sokami.ui.chat.extractAtMentionPaths
import com.mashiro.sokami.ui.navigation.PendingNewSessionDraft
import com.mashiro.sokami.ui.navigation.ShellUiEffect
import com.mashiro.sokami.ui.navigation.SokamiRoute
import com.mashiro.sokami.ui.navigation.SokamiShellController
import com.mashiro.sokami.ui.settings.SettingsSection
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.FlowPreview
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.debounce
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOf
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
 * - Serialized draft state machine (`draftMutex` + generation counter + `NonCancellable` save, fixing `A->B->C` race)
 * - Uninterruptible `sendOrCreateAndSend` hosted on long-lived `appScope` (surviving rotation without orphan deletion)
 * - Debounced (250ms) `flatMapLatest` message search
 */
@OptIn(FlowPreview::class, ExperimentalCoroutinesApi::class)
class MainShellViewModel(
    private val appScope: CoroutineScope,
    private val currentBackendKindProvider: () -> BackendKind,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val searchDebounceMs: Long = 250L,
    private val stringProvider: ShellStrings = ShellStrings.Default,
    private val mediaDecoder: MediaAttachmentDecoder? = null,
) : ViewModel(), SokamiShellController {

    interface ShellStrings {
        fun attachImageFailed(): String
        fun attachLimitReached(maxCount: Int): String
        fun atMentionAttachFailed(path: String, reason: String): String
        fun atMentionBinaryUnsupported(path: String): String
        fun genericFailed(): String

        object Default : ShellStrings {
            override fun attachImageFailed(): String = "Could not attach image"
            override fun attachLimitReached(maxCount: Int): String = "Up to $maxCount attachments per message"
            override fun atMentionAttachFailed(path: String, reason: String): String = "Could not attach @$path: $reason"
            override fun atMentionBinaryUnsupported(path: String): String = "Binary file @$path is not supported"
            override fun genericFailed(): String = "Operation failed"
        }
    }

    interface MediaAttachmentDecoder {
        fun decodeImage(uri: Uri): ChatAttachment?
        fun decodeBitmap(bmp: Bitmap, displayName: String): ChatAttachment?
        fun decodeDocument(uri: Uri, mimeHint: String?): ChatAttachment?
    }

    private val _sharedText = MutableStateFlow<String?>(null)
    val sharedText: StateFlow<String?> = _sharedText.asStateFlow()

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

    private val _searchHits = MutableStateFlow<List<SearchHit>>(emptyList())
    override val searchHits: StateFlow<List<SearchHit>> = _searchHits.asStateFlow()

    private val _workspaceFilesCache = MutableStateFlow<List<WorkspaceFileItem>>(emptyList())
    override val workspaceFilesCache: StateFlow<List<WorkspaceFileItem>> = _workspaceFilesCache.asStateFlow()

    private val _pendingNewSessionByBackend = MutableStateFlow<Map<BackendKind, PendingNewSessionDraft>>(emptyMap())
    override val pendingNewSessionByBackend: StateFlow<Map<BackendKind, PendingNewSessionDraft>> =
        _pendingNewSessionByBackend.asStateFlow()

    private val _effects = MutableSharedFlow<ShellUiEffect>(extraBufferCapacity = 16)
    override val effects: SharedFlow<ShellUiEffect> = _effects.asSharedFlow()

    private val searchRequestFlow = MutableStateFlow<Pair<SessionBackend?, String>>(null to "")
    private val sendMutexes = mapOf(BackendKind.LOCAL to Mutex(), BackendKind.REMOTE to Mutex())

    // Serialized draft state machine
    private val draftMutex = Mutex()
    private val draftGeneration = AtomicLong(0L)
    @Volatile private var lastDraftTarget: Pair<BackendKind, String?>? = null
    @Volatile private var lastDraftBackendRef: SessionBackend? = null
    @Volatile private var suppressNextDraftSaveFor: Pair<BackendKind, String?>? = null

    init {
        viewModelScope.launch {
            searchRequestFlow
                .debounce { (_, q) -> if (q.isBlank()) 0L else searchDebounceMs }
                .flatMapLatest { (backend, q) ->
                    val trimmed = q.trim()
                    if (backend == null || trimmed.isEmpty()) {
                        flowOf(emptyList())
                    } else {
                        flow {
                            val hits = try {
                                backend.searchMessages(trimmed)
                            } catch (ce: CancellationException) {
                                throw ce
                            } catch (_: Exception) {
                                emptyList()
                            }
                            emit(hits)
                        }
                    }
                }
                .collect { hits -> _searchHits.value = hits }
        }
    }

    // ---- Activity / Intent / Media State ----

    fun postSharedText(text: String) {
        if (text.isNotBlank()) _sharedText.value = text
    }

    fun consumeSharedText() {
        _sharedText.value = null
    }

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
        var dropped = false
        _attachmentsBySession.update { map ->
            val current = map[key].orEmpty()
            val combined = current + additions
            if (combined.size > MAX_ATTACHMENTS) {
                dropped = true
            }
            map + (key to combined.take(MAX_ATTACHMENTS))
        }
        if (dropped) {
            _effects.tryEmit(ShellUiEffect.ToastMessage(stringProvider.attachLimitReached(MAX_ATTACHMENTS)))
        }
    }

    fun removeAttachment(kind: BackendKind, sessionId: String?, attachmentId: String) {
        val key = kind to sessionId
        _attachmentsBySession.update { map ->
            val current = map[key] ?: return@update map
            val next = current.filterNot { it.id == attachmentId }
            if (next.isEmpty()) map - key else map + (key to next)
        }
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

    fun ingestGalleryUris(kind: BackendKind, sessionId: String?, uris: List<Uri>) {
        val decoder = mediaDecoder ?: return
        if (uris.isEmpty()) return
        appScope.launch(ioDispatcher) {
            val remaining = (MAX_ATTACHMENTS - attachmentsFor(kind, sessionId).size).coerceAtLeast(0)
            if (remaining == 0) {
                _effects.tryEmit(ShellUiEffect.ToastMessage(stringProvider.attachLimitReached(MAX_ATTACHMENTS)))
                return@launch
            }
            val decoded = uris.take(MAX_ATTACHMENTS).mapNotNull { decoder.decodeImage(it) }
            if (decoded.isNotEmpty()) {
                addAttachments(kind, sessionId, decoded)
            } else {
                _effects.tryEmit(ShellUiEffect.ToastMessage(stringProvider.attachImageFailed()))
            }
        }
    }

    fun ingestCameraPhoto(kind: BackendKind, sessionId: String?, bmp: Bitmap) {
        val decoder = mediaDecoder ?: return
        appScope.launch(ioDispatcher) {
            val att = decoder.decodeBitmap(bmp, "camera-${System.currentTimeMillis() % 10000}.jpg")
            if (att != null) {
                addAttachments(kind, sessionId, listOf(att))
            } else {
                _effects.tryEmit(ShellUiEffect.ToastMessage(stringProvider.attachImageFailed()))
            }
        }
    }

    fun ingestDocumentUri(kind: BackendKind, sessionId: String?, uri: Uri, mimeHint: String? = null) {
        val decoder = mediaDecoder ?: return
        appScope.launch(ioDispatcher) {
            val att = decoder.decodeDocument(uri, mimeHint)
            if (att != null) {
                addAttachments(kind, sessionId, listOf(att))
            } else {
                _effects.tryEmit(ShellUiEffect.ToastMessage(stringProvider.attachImageFailed()))
            }
        }
    }

    // ---- Search & Workspace @Mentions ----

    override fun onSearchQueryChanged(backend: SessionBackend, query: String) {
        searchRequestFlow.value = backend to query
    }

    override fun clearSearchHits() {
        searchRequestFlow.value = null to ""
        _searchHits.value = emptyList()
    }

    override fun refreshWorkspaceFilesForMentions(backend: SessionBackend, backendKind: BackendKind) {
        if (backendKind != BackendKind.LOCAL) {
            _workspaceFilesCache.value = emptyList()
            return
        }
        viewModelScope.launch {
            val collected = mutableListOf<WorkspaceFileItem>()
            val queue = ArrayDeque<Pair<String, Int>>()
            queue.add("" to 0)
            var visitedDirs = 0
            while (queue.isNotEmpty() && collected.size < 150 && visitedDirs < 40) {
                val (dir, depth) = queue.removeFirst()
                visitedDirs++
                val entries = backend.listWorkspaceFiles(dir).getOrDefault(emptyList())
                for (entry in entries) {
                    if (entry.isDirectory) {
                        if (depth < 3 && visitedDirs + queue.size < 40) {
                            queue.add(entry.relativePath to (depth + 1))
                        }
                    } else {
                        collected.add(entry)
                        if (collected.size >= 150) break
                    }
                }
            }
            _workspaceFilesCache.value = collected.take(150)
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

    override fun transitionDraftTarget(
        nextKind: BackendKind,
        nextSessionId: String?,
        nextBackend: SessionBackend,
        departingText: String,
        onClearComposerBeforeSuspend: () -> Unit,
        onDraftLoaded: (BackendKind, String?, String) -> Unit,
    ) {
        val currentTarget = nextKind to nextSessionId
        val prevTarget = lastDraftTarget
        val prevBackend = lastDraftBackendRef
        val switching = prevTarget != null && prevTarget != currentTarget

        lastDraftTarget = currentTarget
        lastDraftBackendRef = nextBackend
        val gen = draftGeneration.incrementAndGet()

        val suppressed = switching && prevTarget == suppressNextDraftSaveFor && departingText.isEmpty()
        if (switching && prevTarget == suppressNextDraftSaveFor) {
            suppressNextDraftSaveFor = null
        }
        if (switching) {
            onClearComposerBeforeSuspend()
        }

        // Execute save + load strictly serialized on viewModelScope (save inside NonCancellable so fast A->B->C never drops B's draft)
        viewModelScope.launch {
            draftMutex.withLock {
                if (switching && prevBackend != null && prevTarget != null && !suppressed) {
                    withContext(NonCancellable) {
                        runCatching { prevBackend.saveDraft(prevTarget.second, departingText) }
                    }
                }
                if (draftGeneration.get() != gen) return@withLock
                val loaded = try {
                    nextBackend.getDraft(nextSessionId)
                } catch (ce: CancellationException) {
                    throw ce
                } catch (_: Exception) {
                    ""
                }
                if (draftGeneration.get() == gen && loaded.isNotEmpty()) {
                    onDraftLoaded(nextKind, nextSessionId, loaded)
                }
            }
        }
    }

    override fun saveCurrentDraft(
        backendKind: BackendKind,
        sessionId: String?,
        backend: SessionBackend,
        text: String,
    ) {
        val target = backendKind to sessionId
        val gen = draftGeneration.get()
        viewModelScope.launch {
            draftMutex.withLock {
                if (draftGeneration.get() != gen || lastDraftTarget != target) return@withLock
                withContext(NonCancellable) {
                    runCatching { backend.saveDraft(sessionId, text) }
                }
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

        if (!wasAlreadyDraft) {
            if (currentBackendKindProvider() == originKind) {
                lastDraftTarget = originKind to null
                lastDraftBackendRef = backend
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
                    if (currentBackendKindProvider() == originKind) {
                        withContext(NonCancellable) { runCatching { backend.saveDraft(prevSessionId, departingText) } }
                    }
                    withContext(NonCancellable) { runCatching { backend.saveDraft(null, "") } }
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
    ) {
        val mutex = sendMutexes.getValue(originKind)
        val initialSessionId = backend.state.value.activeSessionId
        val originTarget = originKind to initialSessionId
        val pendingSnapshot = _pendingNewSessionByBackend.value[originKind] ?: PendingNewSessionDraft()
        val baseAtts = baseAttachments.toList()
        suppressNextDraftSaveFor = originTarget

        // Hosted on `appScope` so Activity rotation / theme change NEVER cancels in-flight create+send or deletes active sessions!
        appScope.launch {
            var handedOff = false
            var createdFreshId: String? = null
            try {
                mutex.withLock {
                    val atts = baseAtts.toMutableList()
                    if (originKind == BackendKind.LOCAL && text.contains('@')) {
                        appendLocalAtMentionAttachments(backend, text, atts)
                    }
                    val trimmedText = text.trim()
                    if (trimmedText.isEmpty() && atts.isEmpty()) {
                        handedOff = true
                        return@withLock
                    }
                    val liveState = backend.state.value
                    if (liveState.activeSessionId != initialSessionId) {
                        if (text.isNotBlank()) {
                            withContext(NonCancellable) { runCatching { backend.saveDraft(initialSessionId, text) } }
                        }
                        handedOff = true
                        return@withLock
                    }
                    if (initialSessionId == null) {
                        val liveModels = liveState.allModels()
                        val modelToUse = pendingSnapshot.modelId?.let { id ->
                            liveModels.firstOrNull { it.first.id == id || it.first.modelId == id }?.first
                        } ?: effectiveModel ?: liveModels.firstOrNull()?.first
                        if (modelToUse == null) {
                            withContext(NonCancellable) { runCatching { backend.saveDraft(null, text) } }
                            handedOff = true
                            _effects.tryEmit(ShellUiEffect.RestoreComposerText(originKind, null, text))
                            _effects.tryEmit(
                                ShellUiEffect.OpenSettings(
                                    if (originKind == BackendKind.LOCAL) SettingsSection.MODELS else SettingsSection.REMOTE,
                                ),
                            )
                            return@withLock
                        }
                        val safeReasoning = if (pendingSnapshot.reasoning != ReasoningLevel.OFF &&
                            pendingSnapshot.reasoning in modelToUse.reasoningLevels
                        ) {
                            pendingSnapshot.reasoning
                        } else {
                            ReasoningLevel.OFF
                        }
                        val created = backend.createSession(
                            projectId = if (originKind == BackendKind.REMOTE) pendingSnapshot.projectId else null,
                            modelId = modelToUse.id.ifBlank { modelToUse.modelId },
                            reasoning = safeReasoning,
                            permissionMode = pendingSnapshot.permissionMode,
                        )
                        if (created.isFailure) {
                            withContext(NonCancellable) { runCatching { backend.saveDraft(null, text) } }
                            handedOff = true
                            _effects.tryEmit(ShellUiEffect.RestoreComposerText(originKind, null, text))
                            _effects.tryEmit(
                                ShellUiEffect.ToastMessage(created.exceptionOrNull()?.message ?: stringProvider.genericFailed()),
                            )
                            return@withLock
                        }
                        val freshId = created.getOrNull()?.id
                        createdFreshId = freshId
                        if (freshId == null || backend.state.value.activeSessionId != freshId) {
                            withContext(NonCancellable) {
                                if (text.isNotBlank()) runCatching { backend.saveDraft(null, text) }
                                if (freshId != null) runCatching { backend.deleteSession(freshId) }
                            }
                            createdFreshId = null
                            handedOff = true
                            return@withLock
                        }
                        val res = backend.sendMessage(
                            text = text,
                            queueMode = queueMode,
                            attachments = atts,
                            expectedSessionId = freshId,
                        )
                        if (res.isSuccess) {
                            handedOff = true
                            createdFreshId = null
                            updatePendingNewSession(originKind) { PendingNewSessionDraft() }
                            onConsumeAttachments(originKind, null, baseAtts.map { it.id })
                            withContext(NonCancellable) {
                                runCatching { backend.saveDraft(null, "") }
                                runCatching { backend.saveDraft(freshId, "") }
                            }
                        } else {
                            withContext(NonCancellable) {
                                val stillOnOrphan = backend.state.value.activeSessionId == freshId
                                runCatching { backend.saveDraft(null, text) }
                                if (stillOnOrphan) {
                                    if (currentBackendKindProvider() == originKind) {
                                        lastDraftTarget = originKind to null
                                        lastDraftBackendRef = backend
                                    }
                                    runCatching { backend.clearActiveSession() }
                                    _effects.tryEmit(ShellUiEffect.RestoreComposerText(originKind, null, text))
                                }
                                runCatching { backend.deleteSession(freshId) }
                            }
                            createdFreshId = null
                            handedOff = true
                            _effects.tryEmit(
                                ShellUiEffect.ToastMessage(res.exceptionOrNull()?.message ?: stringProvider.genericFailed()),
                            )
                        }
                        return@withLock
                    }

                    val targetSessionId = initialSessionId
                    val res = backend.sendMessage(
                        text = text,
                        queueMode = queueMode,
                        attachments = atts,
                        expectedSessionId = targetSessionId,
                    )
                    if (res.isSuccess) {
                        handedOff = true
                        onConsumeAttachments(originKind, targetSessionId, baseAtts.map { it.id })
                        withContext(NonCancellable) { runCatching { backend.saveDraft(targetSessionId, "") } }
                    } else {
                        withContext(NonCancellable) { runCatching { backend.saveDraft(targetSessionId, text) } }
                        handedOff = true
                        _effects.tryEmit(ShellUiEffect.RestoreComposerText(originKind, targetSessionId, text))
                        _effects.tryEmit(
                            ShellUiEffect.ToastMessage(res.exceptionOrNull()?.message ?: stringProvider.genericFailed()),
                        )
                    }
                }
            } catch (ce: CancellationException) {
                if (!handedOff) {
                    withContext(NonCancellable) {
                        if (text.isNotBlank()) runCatching { backend.saveDraft(initialSessionId, text) }
                        val orphanId = createdFreshId
                        if (orphanId != null) {
                            if (backend.state.value.activeSessionId == orphanId) {
                                runCatching { backend.clearActiveSession() }
                            }
                            runCatching { backend.deleteSession(orphanId) }
                        }
                    }
                }
                throw ce
            } finally {
                if (suppressNextDraftSaveFor == originTarget) {
                    suppressNextDraftSaveFor = null
                }
            }
        }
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
                        if (bytes.size <= 256 * 1024) {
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
                        override fun attachImageFailed(): String = app.getString(UiR.string.attach_image_failed)
                        override fun attachLimitReached(maxCount: Int): String =
                            app.getString(UiR.string.attach_limit_reached_fmt, maxCount)
                        override fun atMentionAttachFailed(path: String, reason: String): String =
                            app.getString(UiR.string.at_mention_attach_failed_fmt, path, reason)
                        override fun atMentionBinaryUnsupported(path: String): String =
                            app.getString(UiR.string.at_mention_binary_unsupported_fmt, path)
                        override fun genericFailed(): String = app.getString(UiR.string.err_generic_failed)
                    }
                    val decoder = object : MediaAttachmentDecoder {
                        override fun decodeImage(uri: Uri): ChatAttachment? =
                            AttachmentMediaLoader.decodeImageAttachmentFromUri(app.contentResolver, uri)

                        override fun decodeBitmap(bmp: Bitmap, displayName: String): ChatAttachment? =
                            AttachmentMediaLoader.encodeBitmapAsAttachment(bmp, displayName)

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
                    ) as T
                }
            }
    }
}
