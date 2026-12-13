package com.mashiro.sokami.remote

import com.mashiro.sokami.core.ApprovalDecision
import com.mashiro.sokami.core.AttachmentUnavailable
import com.mashiro.sokami.core.AuthFailureReason
import com.mashiro.sokami.core.BackendKind
import com.mashiro.sokami.core.BackendUiState
import com.mashiro.sokami.core.ChatAttachment
import com.mashiro.sokami.core.ClarificationAnswer
import com.mashiro.sokami.core.CompactionCheckpoint
import com.mashiro.sokami.core.ConnectionPhase
import com.mashiro.sokami.core.ContextInspection
import com.mashiro.sokami.core.HistoryEntryTooLarge
import com.mashiro.sokami.core.KeyLostException
import com.mashiro.sokami.core.LastTurnSummary
import com.mashiro.sokami.core.PendingApproval
import com.mashiro.sokami.core.PermissionMode
import com.mashiro.sokami.core.PlanDecision
import com.mashiro.sokami.core.QueueMode
import com.mashiro.sokami.core.QueuedMessageItem
import com.mashiro.sokami.core.ReasoningLevel
import com.mashiro.sokami.core.RemoteConnectionSnapshot
import com.mashiro.sokami.core.MessageSearchResult
import com.mashiro.sokami.core.SecretRedactor
import com.mashiro.sokami.core.SecretStore
import com.mashiro.sokami.core.SensitiveMeta
import com.mashiro.sokami.core.SessionBackend
import com.mashiro.sokami.core.SessionDraft
import com.mashiro.sokami.core.RemoteSessionDrafts
import com.mashiro.sokami.core.RemoteMessageSender
import com.mashiro.sokami.core.RemoteSendTarget
import com.mashiro.sokami.core.FirstTurnSettings
import com.mashiro.sokami.core.SessionChangeDiff
import com.mashiro.sokami.core.SessionChangeFile
import com.mashiro.sokami.core.SessionContent
import com.mashiro.sokami.core.SessionHistoryReader
import com.mashiro.sokami.core.HistoryPosition
import com.mashiro.sokami.core.SessionHistoryCursor
import com.mashiro.sokami.core.SessionContextUsage
import com.mashiro.sokami.core.SessionExporter
import com.mashiro.sokami.core.SessionReducer
import com.mashiro.sokami.core.SessionSummary
import com.mashiro.sokami.core.SwarmTaskStatus
import com.mashiro.sokami.core.TurnStatus
import com.mashiro.sokami.core.UrlSecurity
import com.mashiro.sokami.core.AssistantBlock
import com.mashiro.sokami.core.ConversationItem
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.supervisorScope
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import okhttp3.OkHttpClient
import java.util.concurrent.atomic.AtomicLong

/** [SessionBackend] implementation talking to a desktop/headless Sokami Host over WS/WSS JSON-RPC 2.0. */
class RemoteDesktopBackend(
    private val httpClient: OkHttpClient,
    internal val credentialStore: RemoteCredentialStore,
    internal val scope: CoroutineScope,
    private val appVersion: String,
    internal val offlineCache: RemoteOfflineCache? = null,
    pendingSendsDir: java.io.File? = null,
    private val onRunningCountChanged: (activeTurns: Int, statusText: String) -> Unit = { _, _ -> },
    internal val onTurnCompleted: (sessionId: String, title: String, turn: LastTurnSummary) -> Unit = { _, _, _ -> },
    internal val onAttentionNeeded: (title: String, body: String, sessionId: String) -> Unit = { _, _, _ -> },
    internal val onApprovalAttention: ((PendingApproval) -> Unit)? = null,
    internal val onApprovalResolved: ((approvalId: String) -> Unit)? = null,
    private val formatRpcError: (String) -> String? = { null },
    private val formatRunningStatus: (activeTurns: Int) -> String = { count ->
        if (count > 0) "Remote Host running $count turn(s)" else "Idle"
    },
    internal val formatAttentionTitle: (kind: String, detail: String?) -> String = { kind, detail ->
        when (kind) {
            "approval" -> "Approval required: ${detail.orEmpty()}"
            "clarification" -> "Question from Sokami"
            "plan" -> "Plan ready for review"
            else -> detail ?: "Sokami"
        }
    },
) : SessionBackend, RemoteSessionDrafts, SessionHistoryReader, RemoteMessageSender {
    internal val sends = RemoteSends(pendingSendsDir)
    override val kind: BackendKind = BackendKind.REMOTE

    private val pairApi = RemotePairApi(httpClient)
    @OptIn(ExperimentalCoroutinesApi::class)
    internal val cacheDispatcher = Dispatchers.IO.limitedParallelism(1)
    internal val _state = MutableStateFlow(
        BackendUiState(
            kind = BackendKind.REMOTE,
            ready = false,
            connection = RemoteConnectionSnapshot(serverOrigin = credentialStore.lastServerOrigin()),
        ),
    )
    override val state: StateFlow<BackendUiState> = _state.asStateFlow()

    internal val hydrateSeq = AtomicLong(0L)
    internal val subSeq = AtomicLong(0L)
    internal val permissionSeq = AtomicLong(0L)
    internal val queueSeq = AtomicLong(0L)
    @Volatile internal var sessionActions = RemoteSessionActions()
    @Volatile internal var draftPermission: PermissionMode? = null
    internal val swarmSeq = AtomicLong(0L)
    internal val contextUsageSeq = AtomicLong(0L)
    internal val sessionChangesSeq = AtomicLong(0L)
    internal val pendingEventSeq = AtomicLong(0L)
    internal val cacheEpoch = AtomicLong(0L)
    // Accessed strictly on single-threaded `cacheDispatcher` to coalesce bursty cache writes without races.
    internal val pendingCacheEvents = LinkedHashMap<String, MutableList<Pair<String, JsonObject>>>()
    internal val cacheFlushJobs = LinkedHashMap<String, Job>()
    internal val syncLock = Any()
    internal var sessionListChanges: MutableMap<String, JsonObject?>? = null
    internal var activeSubSeq: Long = 0L
    internal var bufferingSessionId: String? = null
    internal var bufferOverflow = false
    internal var progress = SubscriptionProgress(null)
    internal var resyncPending = false
    internal val historyMutex = Mutex()
    internal val bufferedContentEvents = ArrayList<Pair<String, JsonObject>>()
    internal val deltaCoalescer = RemoteDeltaCoalescer()
    internal val notifiedTurns = linkedSetOf<Pair<String, String>>()
    internal var deltaFlushJob: Job? = null
    internal val addedApprovalSeq = LinkedHashMap<String, Long>()
    internal val resolvedApprovalSeq = LinkedHashMap<String, Long>()
    internal val addedClarificationSeq = LinkedHashMap<String, Long>()
    internal val resolvedClarificationSeq = LinkedHashMap<String, Long>()
    internal val addedPlanSeq = LinkedHashMap<String, Long>()
    internal val resolvedPlanSeq = LinkedHashMap<String, Long>()

    @Volatile internal var client: SokamiRemoteSocketClient? = null
    @Volatile private var statusJob: Job? = null
    @Volatile private var hydrateJob: Job? = null
    @Volatile internal var swarmDebounceJob: Job? = null
    @Volatile internal var manuallyDisconnected: Boolean = false
    @Volatile internal var inNewSessionDraft: Boolean = false
    @Volatile internal var pendingSelectTarget: String? = null
    @Volatile private var activeServerOrigin: String? = credentialStore.lastServerOrigin()
    internal val subRpcMutex = Mutex()

    private fun cancelAllPendingApprovalNotifications() {
        val pending = _state.value.approvals
        for (a in pending) {
            onApprovalResolved?.invoke(a.id)
        }
    }

    fun startIfPaired() {
        val saved = credentialStore.load()
        if (saved == null) {
            // Never expose stale cached remote transcripts when credentials were cleared or revoked!
            invalidateAndClearCache()
            return
        }
        manuallyDisconnected = false
        val epoch = cacheEpoch.get()
        scope.launch(cacheDispatcher) {
            hydrateFromOfflineCache(expectedEpoch = epoch)
        }
        connectWith(saved)
    }

    /** Hydrates cached remote sessions and transcript so disconnected users keep read-only offline access. */
    fun hydrateFromOfflineCache(expectedEpoch: Long = cacheEpoch.get()) =
        hydrateFromOfflineCacheImpl(expectedEpoch)

    fun lastServerOrigin(): String = credentialStore.lastServerOrigin() ?: "http://127.0.0.1:7420"

    suspend fun checkHealth(rawOrigin: String): Result<Int> = pairApi.checkHealth(rawOrigin)

    suspend fun pairAndConnect(rawOrigin: String, code: String, deviceName: String): PairOutcome {
        // Run on the backend's long-lived scope so UI rotation/navigation never drops a consumed single-use pairing code.
        return scope.async(Dispatchers.IO) {
            when (val outcome = pairApi.pair(rawOrigin, code, deviceName)) {
                is PairOutcome.Ok -> {
                    val creds = SavedRemoteCredentials(
                        serverOrigin = outcome.data.serverOrigin,
                        token = outcome.data.token,
                        deviceName = outcome.data.deviceName,
                    )
                    try {
                        credentialStore.save(creds)
                    } catch (e: Exception) {
                        val msg = SecretRedactor.redact(
                            e.message ?: "Failed to encrypt or persist remote credentials",
                            listOf(outcome.data.token),
                        )
                        return@async PairOutcome.Err(PairErrorKind.NETWORK, msg)
                    }
                    connectWith(creds)
                    outcome
                }
                is PairOutcome.Err -> outcome
            }
        }.await()
    }

    fun connectWithToken(rawOrigin: String, rawToken: String, deviceName: String? = null): Result<Unit> {
        val origin = UrlSecurity.normalizeServerOrigin(rawOrigin)
            ?: return Result.failure(IllegalArgumentException("Invalid Host URL"))
        val token = rawToken.trim()
        if (!UrlSecurity.isValidBearerToken(token)) {
            return Result.failure(IllegalArgumentException("Invalid bearer token format (expected skm_...)"))
        }
        val creds = SavedRemoteCredentials(origin, token, deviceName?.trim()?.takeIf { it.isNotEmpty() })
        try {
            credentialStore.save(creds)
        } catch (e: Exception) {
            val msg = SecretRedactor.redact(e.message ?: "Failed to encrypt or persist remote credentials", listOf(token))
            return Result.failure(RuntimeException(msg, e))
        }
        connectWith(creds)
        return Result.success(Unit)
    }

    fun reconnectNow() {
        manuallyDisconnected = false
        val current = client
        if (current != null) {
            current.reconnectNow()
        } else {
            startIfPaired()
        }
    }

    /** Called by [RemoteNetworkMonitor] on connectivity transitions: only wakes stalled/disconnected paired links. */
    fun reconnectIfNeeded() {
        if (manuallyDisconnected) return
        val snap = _state.value.connection
        if (snap?.authFailure != null) return
        if (snap?.phase == ConnectionPhase.CONNECTED || snap?.phase == ConnectionPhase.CONNECTING) return
        val current = client
        if (current != null) {
            val phase = current.snapshot.value.phase
            if (phase == ConnectionPhase.RECONNECTING || phase == ConnectionPhase.DISCONNECTED) {
                current.reconnectNow()
            }
        } else if (credentialStore.load() != null) {
            startIfPaired()
        }
    }

    internal fun sortSessions(list: List<SessionSummary>): List<SessionSummary> =
        list.sortedWith(compareByDescending<SessionSummary> { it.pinned }.thenByDescending { it.lastActivityAt })

    private fun countRunningUnion(
        sessions: List<SessionSummary>,
        activeSessionId: String?,
        content: SessionContent?,
    ): Int {
        val runningIds = HashSet<String>(sessions.size + 1)
        for (s in sessions) {
            if (s.lastTurn?.status == TurnStatus.RUNNING) runningIds.add(s.id)
        }
        if (activeSessionId != null && content?.turns?.any { it.turn.status == TurnStatus.RUNNING } == true) {
            runningIds.add(activeSessionId)
        }
        return runningIds.size
    }

    fun activeRunningCount(): Int {
        val snap = _state.value
        return countRunningUnion(snap.sessions, snap.activeSessionId, snap.content)
    }

    private fun resetPendingNavigationAndBuffers() {
        pendingSelectTarget = null
        inNewSessionDraft = false
        synchronized(syncLock) {
            bufferingSessionId = null
            bufferedContentEvents.clear()
            notifiedTurns.clear()
            deltaCoalescer.clearAll()
            deltaFlushJob?.cancel()
            deltaFlushJob = null
        }
    }

    internal fun notifyRemoteRunningCount(
        sessions: List<SessionSummary> = _state.value.sessions,
        content: SessionContent? = _state.value.content,
        activeSessionId: String? = _state.value.activeSessionId,
    ) {
        val count = countRunningUnion(sessions, activeSessionId, content)
        onRunningCountChanged(count, formatRunningStatus(count))
    }

    fun disconnect(clearToken: Boolean) {
        draftPermission = null
        manuallyDisconnected = true
        hydrateSeq.incrementAndGet()
        subSeq.incrementAndGet()
        resetPendingNavigationAndBuffers()
        hydrateJob?.cancel()
        swarmDebounceJob?.cancel()
        statusJob?.cancel()
        cancelAllPendingApprovalNotifications()
        client?.dispose()
        client = null
        if (clearToken) {
            credentialStore.clearTokenOnly()
            invalidateAndClearCache()
        } else if (offlineCache != null) {
            val epoch = cacheEpoch.get()
            scope.launch(cacheDispatcher) { flushAllPendingCacheOnDispatcher(epoch) }
        }
        _state.update {
            BackendUiState(
                kind = BackendKind.REMOTE,
                ready = false,
                connection = RemoteConnectionSnapshot(
                    phase = ConnectionPhase.DISCONNECTED,
                    serverOrigin = credentialStore.lastServerOrigin(),
                ),
            )
        }
        onRunningCountChanged(0, formatRunningStatus(0))
    }

    private fun connectWith(creds: SavedRemoteCredentials) {
        sessionActions = RemoteSessionActions()
        manuallyDisconnected = false
        hydrateSeq.incrementAndGet()
        subSeq.incrementAndGet()
        hydrateJob?.cancel()
        swarmDebounceJob?.cancel()
        statusJob?.cancel()
        client?.dispose()

        val prevOrigin = activeServerOrigin
        activeServerOrigin = creds.serverOrigin
        if (prevOrigin != null && prevOrigin != creds.serverOrigin) {
            draftPermission = null
            cancelAllPendingApprovalNotifications()
            invalidateAndClearCache()
            resetPendingNavigationAndBuffers()
            _state.update {
                BackendUiState(
                    kind = BackendKind.REMOTE,
                    ready = false,
                    connection = RemoteConnectionSnapshot(
                        phase = ConnectionPhase.CONNECTING,
                        serverOrigin = creds.serverOrigin,
                        deviceName = creds.deviceName,
                    ),
                )
            }
            onRunningCountChanged(0, formatRunningStatus(0))
        }

        lateinit var sock: SokamiRemoteSocketClient
        sock = SokamiRemoteSocketClient(
            appVersion = appVersion,
            serverOrigin = creds.serverOrigin,
            token = creds.token,
            deviceName = creds.deviceName,
            httpClient = httpClient,
            pairApi = pairApi,
            scope = scope,
            onConnected = {
                hydrateJob?.cancel()
                hydrateJob = scope.launch { hydrateAfterConnect(sock) }
            },
            onNotification = { method, params -> handleNotification(sock, method, params) },
        )
        client = sock
        // Publish CONNECTING synchronously before launching collector so UI sees it immediately after pairAndConnect returns.
        _state.update { cur ->
            cur.copy(
                ready = false,
                permissionMode = null,
                allowedModes = emptyList(),
                remotePlanMode = null,
                connection = RemoteConnectionSnapshot(
                    phase = ConnectionPhase.CONNECTING,
                    serverOrigin = creds.serverOrigin,
                    deviceName = creds.deviceName,
                ),
            )
        }
        statusJob = scope.launch {
            sock.snapshot.collect { snap ->
                if (client !== sock) return@collect
                if (snap.authFailure == AuthFailureReason.REVOKED ||
                    snap.authFailure == AuthFailureReason.UNAUTHORIZED
                ) {
                    hydrateSeq.incrementAndGet()
                    subSeq.incrementAndGet()
                    resetPendingNavigationAndBuffers()
                    hydrateJob?.cancel()
                    swarmDebounceJob?.cancel()
                    cancelAllPendingApprovalNotifications()
                    credentialStore.clearTokenOnly()
                    invalidateAndClearCache()
                    _state.update {
                        BackendUiState(
                            kind = BackendKind.REMOTE,
                            ready = false,
                            connection = snap,
                        )
                    }
                    onRunningCountChanged(0, formatRunningStatus(0))
                } else {
                    _state.update { cur ->
                        cur.copy(
                            ready = snap.isConnected,
                            permissionMode = cur.permissionMode.takeIf { snap.isConnected },
                            allowedModes = if (snap.isConnected) cur.allowedModes else emptyList(),
                            remotePlanMode = cur.remotePlanMode.takeIf { snap.isConnected },
                            connection = snap,
                            supportsSwarm = "swarm" in snap.plugins,
                        )
                    }
                }
            }
        }
        sock.start()
    }

    internal fun requireConnected(): SokamiRemoteSocketClient {
        val sock = client
        if (sock == null || !sock.snapshot.value.isConnected) {
            throw RemoteRpcException(null, "Not connected to remote Host")
        }
        return sock
    }

    internal inline fun <T> runRpc(showBanner: Boolean = true, block: () -> T): Result<T> = try {
        Result.success(block())
    } catch (ce: CancellationException) {
        throw ce
    } catch (e: HistoryEntryTooLarge) {
        Result.failure(e)
    } catch (e: AttachmentUnavailable) {
        Result.failure(e)
    } catch (e: Exception) {
        val msg = (e as? RemoteRpcException)?.errorDataCode?.let(formatRpcError)
            ?: SecretRedactor.redact(e.message ?: "Request failed")
        if (showBanner) _state.update { it.copy(bannerError = msg) }
        Result.failure(RuntimeException(msg, e))
    }


    // ---- SessionBackend RPC delegates (implementations in RemoteSessionRpcOps & RemoteTurnAndSwarmRpcOps) ----

    override suspend fun selectSession(sessionId: String) = selectSessionImpl(sessionId)
    override suspend fun readOlder(sessionId: String, cursor: SessionHistoryCursor): Result<Unit> =
        readOlderImpl(sessionId, cursor)
    override suspend fun readWindow(sessionId: String, position: HistoryPosition) = readWindowImpl(sessionId, position)
    override suspend fun readFullItem(sessionId: String, turnId: String, item: ConversationItem.Deferred) =
        readFullItemImpl(sessionId, turnId, item)
    override suspend fun readCompaction(sessionId: String, preview: CompactionCheckpoint): Result<CompactionCheckpoint> =
        readCompactionImpl(sessionId, preview)
    override suspend fun clearActiveSession() = clearActiveSessionImpl()
    override suspend fun sendDraft(target: RemoteSendTarget, draft: SessionDraft, first: FirstTurnSettings?, queueMode: QueueMode?) =
        sendDraftImpl(target, draft, first, queueMode)
    override suspend fun recoverDraftSend(target: RemoteSendTarget, draft: SessionDraft): Boolean {
        val sock = requireConnected()
        check(sock.serverOrigin == target.origin)
        return sends.recover(target, draft) { method, params -> sock.request(method, params, timeoutMs = 3_000L) }
    }
    override suspend fun forgetDraftSend(target: RemoteSendTarget, draft: SessionDraft) = sends.forget(target, draft)
    override suspend fun createSession(projectId: String?, modelId: String, reasoning: ReasoningLevel, permissionMode: PermissionMode?): Result<SessionSummary> =
        createSessionImpl(projectId, modelId, reasoning, permissionMode)
    override suspend fun prepareDeleteSession(sessionId: String) = prepareDeleteSessionImpl(sessionId)
    override suspend fun deleteSession(sessionId: String): Result<Unit> = deleteSessionImpl(sessionId)
    override suspend fun renameSession(sessionId: String, title: String): Result<Unit> = renameSessionImpl(sessionId, title)
    override suspend fun pinSession(sessionId: String, pinned: Boolean): Result<Unit> = pinSessionImpl(sessionId, pinned)
    override suspend fun archiveSession(sessionId: String, archived: Boolean): Result<Unit> = archiveSessionImpl(sessionId, archived)
    override suspend fun searchSessions(query: String): List<SessionSummary> = searchSessionsImpl(query)
    override suspend fun searchMessages(query: String): MessageSearchResult = searchMessagesImpl(query)
    override suspend fun retryTurn(turnId: String, itemId: String?): Result<Unit> = replayMessage(turnId, itemId)
    override suspend fun editTurn(turnId: String, itemId: String, newText: String): Result<Unit> =
        replayMessage(turnId, itemId, newText)
    override suspend fun removeQueuedMessage(messageId: String): Result<Unit> = removeQueuedMessageImpl(messageId)
    override suspend fun promoteQueuedMessage(messageId: String, mode: QueueMode): Result<Unit> = promoteQueuedMessageImpl(messageId, mode)
    override suspend fun readSessionDraft(origin: String, sessionId: String) = readSessionDraftImpl(origin, sessionId)
    override suspend fun writeSessionDraft(origin: String, sessionId: String, draft: SessionDraft) =
        writeSessionDraftImpl(origin, sessionId, draft)
    override suspend fun loadRemoteImageDataUrl(resourceId: String, maxDimension: Int): Result<String> = loadRemoteImageDataUrlImpl(resourceId, maxDimension)
    override suspend fun loadSessionChanges(sessionId: String): Result<List<SessionChangeFile>> = loadSessionChangesImpl(sessionId)
    override suspend fun loadChangeDiff(sessionId: String, turnId: String, path: String): Result<SessionChangeDiff> = loadChangeDiffImpl(sessionId, turnId, path)
    override suspend fun sendMessage(text: String, queueMode: QueueMode?, attachments: List<ChatAttachment>, expectedSessionId: String?): Result<Unit> =
        sendMessageImpl(text, queueMode, attachments, expectedSessionId)
    override suspend fun setSessionModel(modelId: String, reasoning: ReasoningLevel): Result<Unit> = setSessionModelImpl(modelId, reasoning)
    override suspend fun forkSession(sessionId: String): Result<SessionSummary> = forkSessionImpl(sessionId)
    override suspend fun compactSession(sessionId: String, instructions: String?): Result<Unit> = compactSessionImpl(sessionId, instructions)
    override suspend fun inspectContext(sessionId: String): Result<ContextInspection> = inspectContextImpl(sessionId)
    override suspend fun refreshPrompt(sessionId: String): Result<Boolean> = refreshPromptImpl(sessionId)
    override suspend fun rewindToTurn(turnId: String): Result<Int> = rewindToTurnImpl(turnId)
    override suspend fun interruptTurn(): Result<Unit> = interruptTurnImpl()
    suspend fun interruptAllRunningAndAwait(timeoutMs: Long = 2_500L) = interruptAllRunningAndAwaitImpl(timeoutMs)
    override suspend fun setPermissionMode(mode: PermissionMode): Result<Unit> = setPermissionModeImpl(mode)
    override suspend fun respondApproval(approvalId: String, decision: ApprovalDecision, choiceId: String?): Result<Unit> = respondApprovalImpl(approvalId, decision, choiceId)
    override suspend fun respondClarification(clarificationId: String, answers: List<ClarificationAnswer>, skippedAll: Boolean): Result<Unit> =
        respondClarificationImpl(clarificationId, answers, skippedAll)
    override suspend fun respondPlan(planId: String, decision: PlanDecision, feedback: String?, nextMode: PermissionMode?): Result<Unit> =
        respondPlanImpl(planId, decision, feedback, nextMode)
    override suspend fun refreshSwarm() = refreshSwarmImpl()
    override suspend fun createSwarm(title: String?): Result<Unit> = createSwarmImpl(title)
    override suspend fun postSwarmMessage(body: String): Result<Unit> = postSwarmMessageImpl(body)
    override suspend fun createSwarmTask(title: String, description: String, assignee: String?): Result<Unit> = createSwarmTaskImpl(title, description, assignee)
    override suspend fun updateSwarmTask(taskId: String, status: SwarmTaskStatus, note: String?): Result<Unit> = updateSwarmTaskImpl(taskId, status, note)

    override suspend fun undoFileBatch(batchId: String): Result<String> =
        Result.failure(UnsupportedOperationException("Undo file batch is local-only"))

    override fun decryptSensitive(meta: SensitiveMeta): Result<String> =
        Result.failure(UnsupportedOperationException("No local keystore for remote backend"))

    override fun exportActiveSessionMarkdown(untitledLabel: String, maskedPlaceholder: (String) -> String): String {
        val snap = _state.value
        val content = snap.content ?: return ""
        return SessionExporter.toMarkdown(
            title = snap.activeSession?.title?.takeIf { it.isNotBlank() } ?: untitledLabel,
            content = content,
            maskedPlaceholder = maskedPlaceholder,
        )
    }

    override fun clearBannerError() {
        _state.update { it.copy(bannerError = null) }
    }

    companion object {
        internal const val MAX_BUFFERED_CONTENT_EVENTS = 256
        private const val MAX_LINEAGE_DEPTH = 16
        internal const val CACHE_WRITE_DEBOUNCE_MS = 800L

        internal fun lineageIncludes(
            sessions: List<SessionSummary>,
            startId: String,
            targetId: String,
        ): Boolean {
            if (startId == targetId) return true
            val byId = sessions.associateBy { it.id }
            val visited = HashSet<String>()
            var curId: String? = startId
            var depth = 0
            while (curId != null && depth < MAX_LINEAGE_DEPTH && visited.add(curId)) {
                val parent = byId[curId]?.parentSessionId ?: return false
                if (parent == targetId) return true
                curId = parent
                depth += 1
            }
            return false
        }
    }
}
