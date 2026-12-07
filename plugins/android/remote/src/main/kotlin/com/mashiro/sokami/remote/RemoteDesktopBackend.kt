package com.mashiro.sokami.remote

import android.content.SharedPreferences
import com.mashiro.sokami.core.ApprovalDecision
import com.mashiro.sokami.core.AuthFailureReason
import com.mashiro.sokami.core.BackendKind
import com.mashiro.sokami.core.BackendUiState
import com.mashiro.sokami.core.ClarificationAnswer
import com.mashiro.sokami.core.ConnectionPhase
import com.mashiro.sokami.core.KeyLostException
import com.mashiro.sokami.core.PermissionMode
import com.mashiro.sokami.core.PlanDecision
import com.mashiro.sokami.core.QueueMode
import com.mashiro.sokami.core.ReasoningLevel
import com.mashiro.sokami.core.RemoteConnectionSnapshot
import com.mashiro.sokami.core.SecretRedactor
import com.mashiro.sokami.core.SecretStore
import com.mashiro.sokami.core.SensitiveMeta
import com.mashiro.sokami.core.SessionBackend
import com.mashiro.sokami.core.SessionContent
import com.mashiro.sokami.core.SessionExporter
import com.mashiro.sokami.core.SessionReducer
import com.mashiro.sokami.core.SessionSummary
import com.mashiro.sokami.core.SwarmTaskStatus
import com.mashiro.sokami.core.UrlSecurity
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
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

data class SavedRemoteCredentials(
    val serverOrigin: String,
    val token: String,
    val deviceName: String?,
)

interface RemoteCredentialStore {
    fun load(): SavedRemoteCredentials?
    fun lastServerOrigin(): String?
    fun save(creds: SavedRemoteCredentials)
    fun clearTokenOnly()
}

/** Persists the remote Host bearer token strictly encrypted via Android Keystore [SecretStore]. */
class EncryptedPrefsRemoteCredentialStore(
    private val prefs: SharedPreferences,
    private val secrets: SecretStore,
) : RemoteCredentialStore {
    override fun lastServerOrigin(): String? = prefs.getString(KEY_ORIGIN, null)

    override fun load(): SavedRemoteCredentials? {
        val origin = prefs.getString(KEY_ORIGIN, null)?.let(UrlSecurity::normalizeServerOrigin) ?: return null
        val encToken = prefs.getString(KEY_TOKEN_ENC, null) ?: return null
        val token = try {
            secrets.decrypt(encToken)
        } catch (_: KeyLostException) {
            clearTokenOnly()
            return null
        }
        if (!UrlSecurity.isValidBearerToken(token)) {
            clearTokenOnly()
            return null
        }
        return SavedRemoteCredentials(
            serverOrigin = origin,
            token = token,
            deviceName = prefs.getString(KEY_DEVICE_NAME, null),
        )
    }

    override fun save(creds: SavedRemoteCredentials) {
        prefs.edit()
            .putString(KEY_ORIGIN, creds.serverOrigin)
            .putString(KEY_TOKEN_ENC, secrets.encrypt(creds.token))
            .putString(KEY_DEVICE_NAME, creds.deviceName)
            .apply()
    }

    override fun clearTokenOnly() {
        prefs.edit().remove(KEY_TOKEN_ENC).apply()
    }

    companion object {
        private const val KEY_ORIGIN = "remote_server_origin"
        private const val KEY_TOKEN_ENC = "remote_token_enc"
        private const val KEY_DEVICE_NAME = "remote_device_name"
    }
}

/** [SessionBackend] implementation talking to a desktop/headless Sokami Host over WS/WSS JSON-RPC 2.0. */
class RemoteDesktopBackend(
    private val httpClient: OkHttpClient,
    private val credentialStore: RemoteCredentialStore,
    private val scope: CoroutineScope,
    private val onAttentionNeeded: (title: String, body: String, sessionId: String) -> Unit = { _, _, _ -> },
    private val formatAttentionTitle: (kind: String, detail: String?) -> String = { kind, detail ->
        when (kind) {
            "approval" -> "Approval required: ${detail.orEmpty()}"
            "clarification" -> "Question from Sokami"
            "plan" -> "Plan ready for review"
            else -> detail ?: "Sokami"
        }
    },
) : SessionBackend {
    override val kind: BackendKind = BackendKind.REMOTE

    private val pairApi = RemotePairApi(httpClient)
    private val _state = MutableStateFlow(
        BackendUiState(
            kind = BackendKind.REMOTE,
            ready = false,
            connection = RemoteConnectionSnapshot(serverOrigin = credentialStore.lastServerOrigin()),
        ),
    )
    override val state: StateFlow<BackendUiState> = _state.asStateFlow()

    private val hydrateSeq = AtomicLong(0L)
    private val subSeq = AtomicLong(0L)
    private val swarmSeq = AtomicLong(0L)
    private val pendingEventSeq = AtomicLong(0L)
    private val syncLock = Any()
    private var activeSubSeq: Long = 0L
    private var bufferingSessionId: String? = null
    private val bufferedContentEvents = ArrayList<Pair<String, JsonObject>>()
    private val addedApprovalSeq = LinkedHashMap<String, Long>()
    private val resolvedApprovalSeq = LinkedHashMap<String, Long>()
    private val addedClarificationSeq = LinkedHashMap<String, Long>()
    private val resolvedClarificationSeq = LinkedHashMap<String, Long>()
    private val addedPlanSeq = LinkedHashMap<String, Long>()
    private val resolvedPlanSeq = LinkedHashMap<String, Long>()

    private fun recordPendingSeq(map: LinkedHashMap<String, Long>, id: String, seq: Long) {
        map.remove(id)
        map[id] = seq
        while (map.size > 256) {
            val firstKey = map.entries.firstOrNull()?.key ?: break
            map.remove(firstKey)
        }
    }

    private fun <T> mergePendingLocked(
        current: List<T>,
        fetched: List<T>,
        snapStart: Long,
        idOf: (T) -> String,
        addedMap: Map<String, Long>,
        resolvedMap: Map<String, Long>,
    ): List<T> {
        val keptFromServer = fetched.filter { item ->
            (resolvedMap[idOf(item)] ?: 0L) <= snapStart
        }
        val seen = keptFromServer.mapTo(HashSet()) { idOf(it) }
        val liveAdditions = current.filter { item ->
            val id = idOf(item)
            if (id in seen) return@filter false
            val addedAt = addedMap[id] ?: 0L
            val resolvedAt = resolvedMap[id] ?: 0L
            addedAt > snapStart && resolvedAt <= addedAt
        }
        return keptFromServer + liveAdditions
    }

    @Volatile private var client: SokamiRemoteSocketClient? = null
    @Volatile private var statusJob: Job? = null
    @Volatile private var hydrateJob: Job? = null
    @Volatile private var swarmDebounceJob: Job? = null

    fun startIfPaired() {
        val saved = credentialStore.load() ?: return
        connectWith(saved)
    }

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
        val current = client
        if (current != null) {
            current.reconnectNow()
        } else {
            startIfPaired()
        }
    }

    fun disconnect(clearToken: Boolean) {
        hydrateJob?.cancel()
        swarmDebounceJob?.cancel()
        statusJob?.cancel()
        client?.dispose()
        client = null
        if (clearToken) {
            credentialStore.clearTokenOnly()
        }
        _state.value = BackendUiState(
            kind = BackendKind.REMOTE,
            ready = false,
            connection = RemoteConnectionSnapshot(
                phase = ConnectionPhase.DISCONNECTED,
                serverOrigin = credentialStore.lastServerOrigin(),
            ),
        )
    }

    private fun connectWith(creds: SavedRemoteCredentials) {
        hydrateJob?.cancel()
        swarmDebounceJob?.cancel()
        statusJob?.cancel()
        client?.dispose()

        lateinit var sock: SokamiRemoteSocketClient
        sock = SokamiRemoteSocketClient(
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
                    credentialStore.clearTokenOnly()
                    _state.value = BackendUiState(
                        kind = BackendKind.REMOTE,
                        ready = false,
                        connection = snap,
                    )
                } else {
                    _state.update { cur ->
                        cur.copy(
                            ready = snap.isConnected,
                            connection = snap,
                            supportsSwarm = "swarm" in snap.plugins,
                        )
                    }
                }
            }
        }
        sock.start()
    }

    private suspend fun hydrateAfterConnect(sock: SokamiRemoteSocketClient) {
        val hSeq = hydrateSeq.incrementAndGet()
        if (client !== sock) return
        val pendSnapStart = pendingEventSeq.get()
        try {
            val (sesRes, prjRes, provRes, pendRes) = coroutineScope {
                val s = async { sock.request("session/list") }
                val p = async { sock.request("project/list") }
                val m = async { sock.request("modelProvider/list") }
                val a = async { sock.request("approval/listPending") }
                listOf(s, p, m, a).awaitAll()
            }
            if (client !== sock || hydrateSeq.get() != hSeq) return

            val sessions = (sesRes["sessions"] as? JsonArray)
                ?.mapNotNull { (it as? JsonObject)?.let(RemoteProtocolCodec::parseSessionSummary) }
                ?.filter { it.archivedAt == null }
                ?.sortedByDescending { it.lastActivityAt }
                .orEmpty()
            val projects = (prjRes["projects"] as? JsonArray)
                ?.mapNotNull { (it as? JsonObject)?.let(RemoteProtocolCodec::parseProject) }
                .orEmpty()
            val providers = (provRes["providers"] as? JsonArray)
                ?.mapNotNull { (it as? JsonObject)?.let(RemoteProtocolCodec::parseProvider) }
                .orEmpty()
            val approvals = (pendRes["approvals"] as? JsonArray)
                ?.mapNotNull { (it as? JsonObject)?.let(RemoteProtocolCodec::parseApproval) }
                .orEmpty()
            val clarifications = (pendRes["clarifications"] as? JsonArray)
                ?.mapNotNull { (it as? JsonObject)?.let(RemoteProtocolCodec::parseClarification) }
                .orEmpty()
            val plans = (pendRes["plans"] as? JsonArray)
                ?.mapNotNull { (it as? JsonObject)?.let(RemoteProtocolCodec::parsePlan) }
                .orEmpty()

            var resolvedTargetId: String? = null
            synchronized(syncLock) {
                _state.update { cur ->
                    val prevId = cur.activeSessionId
                    val targetId = if (prevId != null && sessions.any { it.id == prevId }) {
                        prevId
                    } else {
                        sessions.firstOrNull()?.id
                    }
                    resolvedTargetId = targetId
                    val keepExisting = targetId != null && targetId == prevId
                    cur.copy(
                        sessions = sessions,
                        projects = projects,
                        providers = providers,
                        approvals = mergePendingLocked(
                            cur.approvals, approvals, pendSnapStart, { it.id }, addedApprovalSeq, resolvedApprovalSeq,
                        ),
                        clarifications = mergePendingLocked(
                            cur.clarifications, clarifications, pendSnapStart, { it.id }, addedClarificationSeq, resolvedClarificationSeq,
                        ),
                        plans = mergePendingLocked(
                            cur.plans, plans, pendSnapStart, { it.id }, addedPlanSeq, resolvedPlanSeq,
                        ),
                        activeSessionId = targetId,
                        bannerError = null,
                        sessionLoadError = if (keepExisting) cur.sessionLoadError else null,
                        content = if (keepExisting) cur.content else null,
                        swarm = if (keepExisting) cur.swarm else null,
                        queuedCount = if (keepExisting) cur.queuedCount else 0,
                    )
                }
            }
            val targetId = resolvedTargetId
            if (targetId != null) {
                loadSessionDetail(sock, targetId)
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (e: Exception) {
            if (client !== sock || hydrateSeq.get() != hSeq) return
            _state.update { it.copy(bannerError = SecretRedactor.redact(e.message ?: "Sync failed")) }
        }
    }

    private suspend fun loadSessionDetail(sock: SokamiRemoteSocketClient, sessionId: String) {
        val seq = subSeq.incrementAndGet()
        val pendSnapStart = pendingEventSeq.get()
        synchronized(syncLock) {
            activeSubSeq = seq
            bufferingSessionId = sessionId
            bufferedContentEvents.clear()
        }
        _state.update { it.copy(sessionLoadError = null) }
        try {
            coroutineScope {
                val subDef = async { sock.request("session/subscribe", buildJsonObject { put("sessionId", sessionId) }) }
                val modeDef = async { sock.request("permission/getMode", buildJsonObject { put("sessionId", sessionId) }) }
                val pendDef = async { sock.request("approval/listPending") }

                val sub = subDef.await()
                val fetchedContent = RemoteProtocolCodec.parseSessionContent(sub)
                synchronized(syncLock) {
                    if (client !== sock || subSeq.get() != seq || _state.value.activeSessionId != sessionId) {
                        if (activeSubSeq == seq) {
                            bufferingSessionId = null
                            bufferedContentEvents.clear()
                        }
                        return@coroutineScope
                    }
                    val buffered = bufferedContentEvents.toList()
                    bufferedContentEvents.clear()
                    if (activeSubSeq == seq) bufferingSessionId = null
                    _state.update { cur ->
                        if (cur.activeSessionId != sessionId) return@update cur
                        val existing = cur.content
                        var merged = if (existing != null && fetchedContent.seq < existing.seq) existing else fetchedContent
                        for ((evMethod, evParams) in buffered) {
                            merged = applyContentNotification(merged, evMethod, evParams)
                        }
                        cur.copy(content = merged, sessionLoadError = null)
                    }
                }

                val modeRes = modeDef.await()
                val mode = PermissionMode.fromWire(modeRes["mode"]?.jsonPrimitive?.contentOrNull)
                if (client === sock && subSeq.get() == seq && _state.value.activeSessionId == sessionId) {
                    _state.update { cur -> if (cur.activeSessionId == sessionId) cur.copy(permissionMode = mode) else cur }
                }

                val pendRes = pendDef.await()
                val approvals = (pendRes["approvals"] as? JsonArray)
                    ?.mapNotNull { (it as? JsonObject)?.let(RemoteProtocolCodec::parseApproval) }
                    .orEmpty()
                val clarifications = (pendRes["clarifications"] as? JsonArray)
                    ?.mapNotNull { (it as? JsonObject)?.let(RemoteProtocolCodec::parseClarification) }
                    .orEmpty()
                val plans = (pendRes["plans"] as? JsonArray)
                    ?.mapNotNull { (it as? JsonObject)?.let(RemoteProtocolCodec::parsePlan) }
                    .orEmpty()
                synchronized(syncLock) {
                    if (client === sock && subSeq.get() == seq && _state.value.activeSessionId == sessionId) {
                        _state.update { cur ->
                            cur.copy(
                                approvals = mergePendingLocked(
                                    cur.approvals, approvals, pendSnapStart, { it.id }, addedApprovalSeq, resolvedApprovalSeq,
                                ),
                                clarifications = mergePendingLocked(
                                    cur.clarifications, clarifications, pendSnapStart, { it.id }, addedClarificationSeq, resolvedClarificationSeq,
                                ),
                                plans = mergePendingLocked(
                                    cur.plans, plans, pendSnapStart, { it.id }, addedPlanSeq, resolvedPlanSeq,
                                ),
                            )
                        }
                    }
                }
            }
            if (client === sock && subSeq.get() == seq && _state.value.activeSessionId == sessionId) {
                refreshSwarmInternal(sock, sessionId)
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (e: Exception) {
            if (client !== sock || subSeq.get() != seq || _state.value.activeSessionId != sessionId) return
            _state.update { it.copy(sessionLoadError = SecretRedactor.redact(e.message ?: "Failed to load session")) }
        } finally {
            synchronized(syncLock) {
                if (activeSubSeq == seq) {
                    bufferingSessionId = null
                    bufferedContentEvents.clear()
                }
            }
        }
    }

    private fun applyContentNotification(
        content: SessionContent,
        method: String,
        params: JsonObject,
    ): SessionContent = when (method) {
        "turn/started" -> {
            val seq = params["seq"]?.jsonPrimitive?.longOrNull ?: return content
            val turn = (params["turn"] as? JsonObject)?.let(RemoteProtocolCodec::parseTurn) ?: return content
            SessionReducer.applyTurnStarted(content, seq, turn)
        }
        "turn/completed" -> {
            val seq = params["seq"]?.jsonPrimitive?.longOrNull ?: return content
            val turn = (params["turn"] as? JsonObject)?.let(RemoteProtocolCodec::parseTurn) ?: return content
            SessionReducer.applyTurnCompleted(content, seq, turn)
        }
        "item/started", "item/completed" -> {
            val seq = params["seq"]?.jsonPrimitive?.longOrNull ?: return content
            val turnId = params["turnId"]?.jsonPrimitive?.contentOrNull ?: return content
            val item = (params["item"] as? JsonObject)?.let(RemoteProtocolCodec::parseItem) ?: return content
            SessionReducer.applyItemUpsert(content, seq, turnId, item)
        }
        "item/delta" -> {
            val turnId = params["turnId"]?.jsonPrimitive?.contentOrNull ?: return content
            val itemId = params["itemId"]?.jsonPrimitive?.contentOrNull ?: return content
            val delta = (params["delta"] as? JsonObject)?.let(RemoteProtocolCodec::parseItemDelta) ?: return content
            SessionReducer.applyItemDelta(content, turnId, itemId, delta)
        }
        "session/rewound" -> {
            val seq = params["seq"]?.jsonPrimitive?.longOrNull ?: return content
            val removed = (params["removedTurnIds"] as? JsonArray)
                ?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }
                ?.toSet()
                .orEmpty()
            val explicitTodos = if ("todos" in params) {
                true to RemoteProtocolCodec.parseSessionTodos(params["todos"])
            } else {
                false to null
            }
            SessionReducer.applySessionRewound(content, seq, removed, explicitTodos)
        }
        else -> content
    }

    private suspend fun refreshSwarmInternal(sock: SokamiRemoteSocketClient, sessionId: String) {
        if ("swarm" !in sock.snapshot.value.plugins) {
            _state.update { it.copy(swarm = null) }
            return
        }
        val seq = swarmSeq.incrementAndGet()
        try {
            val res = sock.request("swarm/get", buildJsonObject { put("rootSessionId", sessionId) })
            if (client !== sock || swarmSeq.get() != seq || _state.value.activeSessionId != sessionId) return
            _state.update { it.copy(swarm = RemoteProtocolCodec.parseSwarmSnapshot(res["snapshot"])) }
        } catch (ce: CancellationException) {
            throw ce
        } catch (e: Exception) {
            if (client !== sock || swarmSeq.get() != seq || _state.value.activeSessionId != sessionId) return
            if (sock.snapshot.value.isConnected) {
                val msg = SecretRedactor.redact(e.message ?: "Failed to refresh Swarm")
                _state.update { cur -> cur.copy(bannerError = cur.bannerError ?: msg) }
            }
        }
    }

    private fun handleNotification(sock: SokamiRemoteSocketClient, method: String, params: JsonObject) {
        if (client !== sock) return
        when (method) {
            "session/updated" -> {
                val summary = (params["session"] as? JsonObject)?.let(RemoteProtocolCodec::parseSessionSummary) ?: return
                _state.update { cur ->
                    val without = cur.sessions.filterNot { it.id == summary.id }
                    val next = if (summary.archivedAt != null) {
                        without
                    } else {
                        (without + summary).sortedByDescending { it.lastActivityAt }
                    }
                    cur.copy(sessions = next)
                }
            }
            "session/removed" -> {
                val sid = params["sessionId"]?.jsonPrimitive?.contentOrNull ?: return
                _state.update { cur ->
                    val cleared = cur.activeSessionId == sid
                    cur.copy(
                        sessions = cur.sessions.filterNot { it.id == sid },
                        approvals = cur.approvals.filterNot { it.sessionId == sid },
                        clarifications = cur.clarifications.filterNot { it.sessionId == sid },
                        plans = cur.plans.filterNot { it.sessionId == sid },
                        activeSessionId = if (cleared) null else cur.activeSessionId,
                        content = if (cleared) null else cur.content,
                        swarm = if (cleared) null else cur.swarm,
                        queuedCount = if (cleared) 0 else cur.queuedCount,
                        sessionLoadError = if (cleared) null else cur.sessionLoadError,
                    )
                }
            }
            "session/queueUpdated" -> {
                val sid = (params["sessionId"] as? JsonPrimitive)?.contentOrNull ?: return
                val count = (params["items"] as? JsonArray)?.size
                    ?: (params["queue"] as? JsonArray)?.size
                    ?: (params["count"] as? JsonPrimitive)?.intOrNull
                    ?: 0
                _state.update { cur ->
                    if (sid == cur.activeSessionId) cur.copy(queuedCount = count.coerceAtLeast(0)) else cur
                }
            }
            "session/queueBlocked" -> {
                val sid = (params["sessionId"] as? JsonPrimitive)?.contentOrNull
                val reason = (params["reason"] as? JsonPrimitive)?.contentOrNull ?: "Message blocked by hook"
                _state.update { cur ->
                    if (sid == null || sid == cur.activeSessionId) cur.copy(bannerError = SecretRedactor.redact(reason))
                    else cur
                }
            }
            "project/updated" -> {
                val project = (params["project"] as? JsonObject)?.let(RemoteProtocolCodec::parseProject) ?: return
                _state.update { cur ->
                    val next = cur.projects.filterNot { it.id == project.id } + project
                    cur.copy(projects = next)
                }
            }
            "project/removed" -> {
                val pid = params["projectId"]?.jsonPrimitive?.contentOrNull ?: return
                _state.update { cur -> cur.copy(projects = cur.projects.filterNot { it.id == pid }) }
            }
            "modelProvider/updated" -> {
                val provider = (params["provider"] as? JsonObject)?.let(RemoteProtocolCodec::parseProvider) ?: return
                _state.update { cur ->
                    cur.copy(providers = cur.providers.filterNot { it.id == provider.id } + provider)
                }
            }
            "modelProvider/removed" -> {
                val pid = params["providerId"]?.jsonPrimitive?.contentOrNull ?: return
                _state.update { cur -> cur.copy(providers = cur.providers.filterNot { it.id == pid }) }
            }
            "model/updated" -> {
                val model = (params["model"] as? JsonObject)?.let(RemoteProtocolCodec::parseModel) ?: return
                _state.update { cur ->
                    cur.copy(
                        providers = cur.providers.map { p ->
                            if (p.id != model.providerId) p
                            else p.copy(models = p.models.filterNot { it.id == model.id } + model)
                        },
                    )
                }
            }
            "model/removed" -> {
                val mid = (params["modelId"] as? JsonPrimitive)?.contentOrNull ?: return
                val pid = (params["providerId"] as? JsonPrimitive)?.contentOrNull
                _state.update { cur ->
                    cur.copy(
                        providers = cur.providers.map { p ->
                            if (pid != null && p.id != pid) p
                            else p.copy(models = p.models.filterNot { it.id == mid })
                        },
                    )
                }
            }
            "turn/started", "turn/completed", "item/started", "item/completed", "item/delta", "session/rewound" -> {
                val sid = params["sessionId"]?.jsonPrimitive?.contentOrNull ?: return
                synchronized(syncLock) {
                    if (bufferingSessionId == sid) {
                        if (bufferedContentEvents.size < MAX_BUFFERED_CONTENT_EVENTS) {
                            bufferedContentEvents.add(method to params)
                        }
                        return
                    }
                    _state.update { cur ->
                        val content = cur.content
                        if (cur.activeSessionId != sid || content == null) cur
                        else cur.copy(content = applyContentNotification(content, method, params))
                    }
                }
            }
            "permission/modeChanged" -> {
                val sid = (params["sessionId"] as? JsonPrimitive)?.contentOrNull ?: return
                val mode = PermissionMode.fromWire((params["mode"] as? JsonPrimitive)?.contentOrNull)
                _state.update { cur ->
                    if (sid == cur.activeSessionId) cur.copy(permissionMode = mode) else cur
                }
            }
            "approval/requested" -> {
                val approval = (params["approval"] as? JsonObject)?.let(RemoteProtocolCodec::parseApproval) ?: return
                synchronized(syncLock) {
                    val evSeq = pendingEventSeq.incrementAndGet()
                    recordPendingSeq(addedApprovalSeq, approval.id, evSeq)
                    _state.update { cur ->
                        if (cur.approvals.any { it.id == approval.id }) cur
                        else cur.copy(approvals = cur.approvals + approval)
                    }
                }
                onAttentionNeeded(
                    formatAttentionTitle("approval", approval.toolName),
                    approval.summary.ifBlank { approval.reason },
                    approval.sessionId,
                )
            }
            "approval/resolved" -> {
                val id = params["approvalId"]?.jsonPrimitive?.contentOrNull ?: return
                synchronized(syncLock) {
                    recordPendingSeq(resolvedApprovalSeq, id, pendingEventSeq.incrementAndGet())
                    _state.update { cur -> cur.copy(approvals = cur.approvals.filterNot { it.id == id }) }
                }
            }
            "clarification/requested" -> {
                val clar = (params["clarification"] as? JsonObject)?.let(RemoteProtocolCodec::parseClarification) ?: return
                synchronized(syncLock) {
                    recordPendingSeq(addedClarificationSeq, clar.id, pendingEventSeq.incrementAndGet())
                    _state.update { cur ->
                        if (cur.clarifications.any { it.id == clar.id }) cur
                        else cur.copy(clarifications = cur.clarifications + clar)
                    }
                }
                onAttentionNeeded(
                    formatAttentionTitle("clarification", null),
                    clar.questions.firstOrNull()?.title.orEmpty(),
                    clar.sessionId,
                )
            }
            "clarification/resolved" -> {
                val id = params["clarificationId"]?.jsonPrimitive?.contentOrNull ?: return
                synchronized(syncLock) {
                    recordPendingSeq(resolvedClarificationSeq, id, pendingEventSeq.incrementAndGet())
                    _state.update { cur -> cur.copy(clarifications = cur.clarifications.filterNot { it.id == id }) }
                }
            }
            "plan/proposed" -> {
                val plan = (params["plan"] as? JsonObject)?.let(RemoteProtocolCodec::parsePlan) ?: return
                synchronized(syncLock) {
                    recordPendingSeq(addedPlanSeq, plan.id, pendingEventSeq.incrementAndGet())
                    _state.update { cur ->
                        if (cur.plans.any { it.id == plan.id }) cur
                        else cur.copy(plans = cur.plans + plan)
                    }
                }
                onAttentionNeeded(formatAttentionTitle("plan", plan.title), plan.title, plan.sessionId)
            }
            "plan/resolved" -> {
                val id = params["planId"]?.jsonPrimitive?.contentOrNull ?: return
                synchronized(syncLock) {
                    recordPendingSeq(resolvedPlanSeq, id, pendingEventSeq.incrementAndGet())
                    _state.update { cur -> cur.copy(plans = cur.plans.filterNot { it.id == id }) }
                }
            }
            "swarm/updated" -> {
                val swarmId = (params["swarmId"] as? JsonPrimitive)?.contentOrNull
                val rootId = (params["rootSessionId"] as? JsonPrimitive)?.contentOrNull
                if (swarmId == null && rootId == null) return
                val cur = _state.value
                val activeId = cur.activeSessionId ?: return
                val team = cur.swarm?.team
                val matches = (
                    rootId != null && (
                        rootId == activeId ||
                            team?.rootSessionId == rootId ||
                            lineageIncludes(cur.sessions, activeId, rootId)
                        )
                    ) || (swarmId != null && team?.id == swarmId)
                if (!matches) return
                swarmDebounceJob?.cancel()
                swarmDebounceJob = scope.launch {
                    delay(120L)
                    if (client === sock && _state.value.activeSessionId == activeId) {
                        refreshSwarmInternal(sock, activeId)
                    }
                }
            }
        }
    }

    private fun requireConnected(): SokamiRemoteSocketClient {
        val sock = client
        if (sock == null || !sock.snapshot.value.isConnected) {
            throw RemoteRpcException(null, "Not connected to remote Host")
        }
        return sock
    }

    override suspend fun selectSession(sessionId: String) {
        val prev = _state.value.activeSessionId
        if (prev == sessionId && _state.value.content != null && _state.value.sessionLoadError == null) return
        val sock = client
        if (prev != null && prev != sessionId && sock?.snapshot?.value?.isConnected == true) {
            scope.launch {
                runCatching { sock.request("session/unsubscribe", buildJsonObject { put("sessionId", prev) }) }
            }
        }
        _state.update { cur ->
            cur.copy(activeSessionId = sessionId, content = null, swarm = null, queuedCount = 0, sessionLoadError = null)
        }
        if (sock != null && sock.snapshot.value.isConnected) {
            loadSessionDetail(sock, sessionId)
        }
    }

    private inline fun <T> runRpc(block: () -> T): Result<T> = try {
        Result.success(block())
    } catch (ce: CancellationException) {
        throw ce
    } catch (e: Exception) {
        val msg = SecretRedactor.redact(e.message ?: "Request failed")
        _state.update { it.copy(bannerError = msg) }
        Result.failure(RuntimeException(msg, e))
    }

    override suspend fun createSession(
        projectId: String?,
        modelId: String,
        reasoning: ReasoningLevel,
    ): Result<SessionSummary> = runRpc {
        val sock = requireConnected()
        val res = sock.request(
            "session/create",
            buildJsonObject {
                if (projectId == null) put("projectId", JsonNull) else put("projectId", projectId)
                put("modelId", modelId)
                put("reasoning", reasoning.wireValue)
            },
        )
        val summary = RemoteProtocolCodec.parseSessionSummary(res["session"]?.jsonObject ?: error("Missing session"))
            ?: error("Malformed session")
        _state.update { cur ->
            val next = (cur.sessions.filterNot { it.id == summary.id } + summary).sortedByDescending { it.lastActivityAt }
            cur.copy(sessions = next)
        }
        selectSession(summary.id)
        summary
    }

    override suspend fun deleteSession(sessionId: String): Result<Unit> = runRpc {
        requireConnected().request("session/delete", buildJsonObject { put("sessionId", sessionId) })
        Unit
    }

    override suspend fun renameSession(sessionId: String, title: String): Result<Unit> = runRpc {
        requireConnected().request(
            "session/rename",
            buildJsonObject {
                put("sessionId", sessionId)
                put("title", title.trim().take(100))
            },
        )
        Unit
    }

    override suspend fun searchSessions(query: String): List<SessionSummary> {
        val q = query.trim().lowercase()
        val list = _state.value.sessions
        if (q.isEmpty()) return list
        return list.filter { it.title.lowercase().contains(q) }
    }

    override suspend fun sendMessage(text: String, queueMode: QueueMode?): Result<Unit> = runRpc {
        val trimmed = text.trim()
        if (trimmed.isEmpty()) return@runRpc
        val sock = requireConnected()
        val sid = _state.value.activeSessionId ?: error("No active session")
        val running = _state.value.runningTurn
        if (running != null && queueMode != null) {
            sock.request(
                "turn/enqueue",
                buildJsonObject {
                    put("sessionId", sid)
                    put("text", trimmed)
                    put("mode", queueMode.wireValue)
                },
            )
        } else {
            sock.request(
                "turn/start",
                buildJsonObject {
                    put("sessionId", sid)
                    put("input", buildJsonObject { put("text", trimmed) })
                },
            )
        }
        _state.update { it.copy(bannerError = null) }
    }

    override suspend fun interruptTurn(): Result<Unit> = runRpc {
        val sock = requireConnected()
        val sid = _state.value.activeSessionId ?: return@runRpc
        val turnId = _state.value.runningTurn?.id ?: return@runRpc
        sock.request(
            "turn/interrupt",
            buildJsonObject {
                put("sessionId", sid)
                put("turnId", turnId)
            },
        )
        Unit
    }

    override suspend fun setPermissionMode(mode: PermissionMode): Result<Unit> = runRpc {
        val sock = requireConnected()
        val sid = _state.value.activeSessionId ?: return@runRpc
        val res = sock.request(
            "permission/setMode",
            buildJsonObject {
                put("sessionId", sid)
                put("mode", mode.wireValue)
            },
        )
        val effective = (res["mode"] as? JsonPrimitive)?.contentOrNull?.let(PermissionMode::fromWire) ?: mode
        _state.update { cur -> if (cur.activeSessionId == sid) cur.copy(permissionMode = effective) else cur }
    }

    override suspend fun respondApproval(
        approvalId: String,
        decision: ApprovalDecision,
        choiceId: String?,
    ): Result<Unit> = runRpc {
        requireConnected().request(
            "approval/respond",
            buildJsonObject {
                put("approvalId", approvalId)
                put("decision", decision.wireValue)
                if (choiceId != null) put("choiceId", choiceId)
            },
        )
        synchronized(syncLock) {
            recordPendingSeq(resolvedApprovalSeq, approvalId, pendingEventSeq.incrementAndGet())
            _state.update { cur -> cur.copy(approvals = cur.approvals.filterNot { it.id == approvalId }) }
        }
        Unit
    }

    override suspend fun respondClarification(
        clarificationId: String,
        answers: List<ClarificationAnswer>,
        skippedAll: Boolean,
    ): Result<Unit> = runRpc {
        requireConnected().request(
            "clarification/respond",
            buildJsonObject {
                put("clarificationId", clarificationId)
                put(
                    "answers",
                    buildJsonArray {
                        for (a in answers) {
                            add(
                                buildJsonObject {
                                    put("questionId", a.questionId)
                                    put("selected", buildJsonArray { a.selected.forEach { add(JsonPrimitive(it)) } })
                                    if (!a.customText.isNullOrBlank()) put("customText", a.customText)
                                    if (a.skipped) put("skipped", true)
                                },
                            )
                        }
                    },
                )
                if (skippedAll) put("skippedAll", true)
            },
        )
        synchronized(syncLock) {
            recordPendingSeq(resolvedClarificationSeq, clarificationId, pendingEventSeq.incrementAndGet())
            _state.update { cur -> cur.copy(clarifications = cur.clarifications.filterNot { it.id == clarificationId }) }
        }
        Unit
    }

    override suspend fun respondPlan(
        planId: String,
        decision: PlanDecision,
        feedback: String?,
    ): Result<Unit> = runRpc {
        requireConnected().request(
            "plan/respond",
            buildJsonObject {
                put("planId", planId)
                put("decision", decision.wireValue)
                if (!feedback.isNullOrBlank()) put("feedback", feedback.trim())
            },
        )
        synchronized(syncLock) {
            recordPendingSeq(resolvedPlanSeq, planId, pendingEventSeq.incrementAndGet())
            _state.update { cur -> cur.copy(plans = cur.plans.filterNot { it.id == planId }) }
        }
        Unit
    }

    override suspend fun refreshSwarm() {
        val sock = client ?: return
        val sid = _state.value.activeSessionId ?: return
        if (sock.snapshot.value.isConnected) refreshSwarmInternal(sock, sid)
    }

    override suspend fun createSwarm(title: String?): Result<Unit> = runRpc {
        val sock = requireConnected()
        val sid = _state.value.activeSessionId ?: error("No active session")
        val seq = swarmSeq.incrementAndGet()
        val res = sock.request(
            "swarm/create",
            buildJsonObject {
                put("rootSessionId", sid)
                if (!title.isNullOrBlank()) put("title", title.trim())
            },
        )
        if (client === sock && swarmSeq.get() == seq) {
            _state.update { cur ->
                if (cur.activeSessionId == sid) cur.copy(swarm = RemoteProtocolCodec.parseSwarmSnapshot(res["snapshot"]))
                else cur
            }
        }
    }

    override suspend fun postSwarmMessage(body: String): Result<Unit> = runRpc {
        val sock = requireConnected()
        val swarmId = _state.value.swarm?.team?.id ?: error("No active Swarm")
        val trimmed = body.trim()
        if (trimmed.isEmpty()) return@runRpc
        sock.request(
            "swarm/postMessage",
            buildJsonObject {
                put("swarmId", swarmId)
                put("body", trimmed)
            },
        )
        refreshSwarm()
    }

    override suspend fun createSwarmTask(title: String, description: String, assignee: String?): Result<Unit> =
        runRpc {
            val sock = requireConnected()
            val swarmId = _state.value.swarm?.team?.id ?: error("No active Swarm")
            sock.request(
                "swarm/createTask",
                buildJsonObject {
                    put("swarmId", swarmId)
                    put("title", title.trim())
                    if (description.isNotBlank()) put("description", description.trim())
                    if (!assignee.isNullOrBlank()) put("assignee", assignee.trim())
                },
            )
            refreshSwarm()
        }

    override suspend fun updateSwarmTask(taskId: String, status: SwarmTaskStatus, note: String?): Result<Unit> =
        runRpc {
            val sock = requireConnected()
            val swarmId = _state.value.swarm?.team?.id ?: error("No active Swarm")
            sock.request(
                "swarm/updateTask",
                buildJsonObject {
                    put("swarmId", swarmId)
                    put("taskId", taskId)
                    put("status", status.wireValue)
                    if (note != null) put("note", note)
                },
            )
            refreshSwarm()
        }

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
        private const val MAX_BUFFERED_CONTENT_EVENTS = 256
        private const val MAX_LINEAGE_DEPTH = 16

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
