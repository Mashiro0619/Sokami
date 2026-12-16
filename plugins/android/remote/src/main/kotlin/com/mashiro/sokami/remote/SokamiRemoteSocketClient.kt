package com.mashiro.sokami.remote

import com.mashiro.sokami.core.AuthFailureReason
import com.mashiro.sokami.core.ConnectionPhase
import com.mashiro.sokami.core.RemoteConnectionSnapshot
import com.mashiro.sokami.core.SecretRedactor
import com.mashiro.sokami.core.UrlSecurity
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeout
import com.mashiro.sokami.core.SokamiJson
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.ceil
import kotlin.math.min
import kotlin.random.Random

class RemoteRpcException(
    val code: Int?,
    message: String,
    val errorDataCode: String? = null,
    val errorDetails: JsonObject? = null,
) : RuntimeException(message)

/**
 * Reconnecting OkHttp WebSocket JSON-RPC 2.0 client strictly aligned with Module 5 `@sokami/host-remote`.
 * - Monotonic `socketGen` eliminates race conditions between `newWebSocket()`, `onOpen`, `onFailure`,
 *   `probeUpgradeFailure()`, and `reconnectNow()`.
 * - Authenticates via `Authorization: Bearer <token>` header (NEVER URL query string!).
 * - Close code `4001` (captured in `onClosing` too against fast TCP RST!) signals instant device revocation.
 * - Pre-open upgrade failures probe `/api/auth-check` so `429`/`503`/network hiccups NEVER wipe valid tokens!
 */
class SokamiRemoteSocketClient(
    private val appVersion: String,
    internal val serverOrigin: String,
    private val token: String,
    private val deviceName: String?,
    private val httpClient: OkHttpClient,
    private val pairApi: RemotePairApi,
    private val scope: CoroutineScope,
    private val onConnected: () -> Unit,
    private val onNotification: (method: String, params: JsonObject) -> Unit,
    private val json: Json = SokamiJson,
    private val reconnectBaseMs: Long = 1_000L,
    private val reconnectMaxMs: Long = 15_000L,
) {
    private val _snapshot = MutableStateFlow(
        RemoteConnectionSnapshot(
            phase = ConnectionPhase.DISCONNECTED,
            serverOrigin = serverOrigin,
            deviceName = deviceName,
        ),
    )
    val snapshot: StateFlow<RemoteConnectionSnapshot> = _snapshot.asStateFlow()

    private val disposed = AtomicBoolean(false)
    private val socketGen = AtomicLong(0L)
    private val attempt = AtomicInteger(0)
    private val nextRequestId = AtomicInteger(1)
    private val pending = ConcurrentHashMap<Int, CompletableDeferred<JsonElement>>()
    private val lifecycleLock = Any()

    @Volatile private var activeSocket: WebSocket? = null
    @Volatile private var reconnectJob: Job? = null
    @Volatile private var probeJob: Job? = null
    @Volatile private var everConnected = false

    fun start() {
        if (disposed.get()) return
        if (!UrlSecurity.isValidBearerToken(token)) {
            _snapshot.value = RemoteConnectionSnapshot(
                phase = ConnectionPhase.DISCONNECTED,
                serverOrigin = serverOrigin,
                deviceName = deviceName,
                authFailure = AuthFailureReason.UNAUTHORIZED,
                lastError = "unauthorized",
            )
            return
        }
        synchronized(lifecycleLock) {
            cancelTimersLocked()
            openSocketLocked()
        }
    }

    fun reconnectNow() {
        if (disposed.get() || _snapshot.value.authFailure != null) return
        attempt.set(0)
        synchronized(lifecycleLock) {
            cancelTimersLocked()
            openSocketLocked()
        }
    }

    fun dispose() {
        if (!disposed.compareAndSet(false, true)) return
        synchronized(lifecycleLock) {
            socketGen.incrementAndGet()
            cancelTimersLocked()
            teardownSocketLocked()
        }
    }

    suspend fun request(
        method: String,
        params: JsonObject = buildJsonObject {},
        timeoutMs: Long = DEFAULT_REQUEST_TIMEOUT_MS,
    ): JsonObject {
        val ws = activeSocket ?: throw RemoteRpcException(null, "Not connected to Host")
        return requestOn(ws, method, params, timeoutMs, allowPreConnect = method == "initialize")
    }

    private suspend fun requestOn(
        ws: WebSocket,
        method: String,
        params: JsonObject = buildJsonObject {},
        timeoutMs: Long = DEFAULT_REQUEST_TIMEOUT_MS,
        allowPreConnect: Boolean = false,
    ): JsonObject {
        if (!allowPreConnect && _snapshot.value.phase != ConnectionPhase.CONNECTED) {
            throw RemoteRpcException(null, "Not connected to Host")
        }
        val id = nextRequestId.getAndIncrement()
        val deferred = CompletableDeferred<JsonElement>()
        pending[id] = deferred

        val frame = buildJsonObject {
            put("jsonrpc", "2.0")
            put("id", id)
            put("method", method)
            put("params", params)
        }.toString()

        if (!ws.send(frame)) {
            pending.remove(id)
            throw RemoteRpcException(null, "Failed to enqueue WebSocket frame")
        }

        return try {
            val result = withTimeout(timeoutMs) { deferred.await() }
            result as? JsonObject ?: buildJsonObject {}
        } catch (t: Throwable) {
            // Only send `$/cancelRequest` if the request was STILL in flight (not already answered with an error!).
            if (pending.remove(id) != null) {
                val cancelFrame = buildJsonObject {
                    put("jsonrpc", "2.0")
                    put("method", "$/cancelRequest")
                    put("params", buildJsonObject { put("id", id) })
                }.toString()
                try {
                    ws.send(cancelFrame)
                } catch (_: Exception) {
                    // Best-effort cancel frame.
                }
            }
            throw t
        }
    }

    private fun cancelTimersLocked() {
        reconnectJob?.cancel()
        reconnectJob = null
        probeJob?.cancel()
        probeJob = null
    }

    private fun teardownSocketLocked() {
        val old = activeSocket
        activeSocket = null
        failAllPending("Connection closed")
        try {
            old?.close(1000, "Client closing")
        } catch (_: Exception) {
            // Best-effort socket close.
        }
    }

    private fun failAllPending(reason: String) {
        val it = pending.keys.iterator()
        while (it.hasNext()) {
            val k = it.next()
            pending.remove(k)?.completeExceptionally(RemoteRpcException(null, reason))
        }
    }

    private fun openSocketLocked() {
        if (disposed.get()) return
        teardownSocketLocked()
        val gen = socketGen.incrementAndGet()
        _snapshot.update {
            it.copy(
                phase = ConnectionPhase.CONNECTING,
                retryInSeconds = 0,
                lastError = null,
            )
        }

        val wsUrl = UrlSecurity.toWebSocketUrl(serverOrigin)
        val req = Request.Builder()
            .url(wsUrl)
            .header("Authorization", "Bearer $token")
            .header("Sec-WebSocket-Protocol", WS_PROTOCOL)
            .build()

        val opened = AtomicBoolean(false)
        val receivedCloseCode = AtomicInteger(-1)
        val listener = object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                val accepted = synchronized(lifecycleLock) {
                    if (disposed.get() || socketGen.get() != gen) {
                        false
                    } else {
                        activeSocket = webSocket
                        opened.set(true)
                        true
                    }
                }
                if (!accepted) {
                    try {
                        webSocket.close(1000, "Superseded")
                    } catch (_: Exception) {
                        // Best-effort socket close.
                    }
                    return
                }
                scope.launch {
                    try {
                        val init = requestOn(
                            ws = webSocket,
                            method = "initialize",
                            params = buildJsonObject {
                                put("protocolVersion", RemoteProtocolCodec.PROTOCOL_VERSION)
                                put(
                                    "client",
                                    buildJsonObject {
                                        put("name", "sokami-android")
                                        put("version", appVersion)
                                    },
                                )
                            },
                            timeoutMs = 10_000L,
                            allowPreConnect = true,
                        )
                        val hostVer = (init["host"] as? JsonObject)?.get("version")?.let {
                            (it as? JsonPrimitive)?.contentOrNull
                        }?.takeIf { it.isNotBlank() }
                        val plugins = init["plugins"]?.jsonArray
                            ?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }
                            .orEmpty()
                        val connected = synchronized(lifecycleLock) {
                            if (disposed.get() || socketGen.get() != gen || activeSocket !== webSocket) {
                                false
                            } else {
                                everConnected = true
                                attempt.set(0)
                                _snapshot.value = RemoteConnectionSnapshot(
                                    phase = ConnectionPhase.CONNECTED,
                                    serverOrigin = serverOrigin,
                                    deviceName = deviceName,
                                    retryInSeconds = 0,
                                    hostVersion = hostVer,
                                    plugins = plugins,
                                    authFailure = null,
                                    lastError = null,
                                )
                                true
                            }
                        }
                        if (connected) {
                            onConnected()
                        }
                    } catch (e: TimeoutCancellationException) {
                        if (disposed.get() || socketGen.get() != gen) return@launch
                        val msg = SecretRedactor.redact(e.message ?: "Handshake timed out", listOf(token))
                        synchronized(lifecycleLock) {
                            if (!disposed.get() && socketGen.get() == gen) {
                                _snapshot.update { it.copy(lastError = msg) }
                            }
                        }
                        try {
                            webSocket.cancel()
                        } catch (_: Exception) {
                            // Best-effort socket cancel.
                        }
                    } catch (ce: CancellationException) {
                        throw ce
                    } catch (e: Exception) {
                        if (disposed.get() || socketGen.get() != gen) return@launch
                        val msg = SecretRedactor.redact(e.message ?: "Handshake failed", listOf(token))
                        val dataCode = (e as? RemoteRpcException)?.errorDataCode
                        if (dataCode == "protocol.version_mismatch") {
                            synchronized(lifecycleLock) {
                                if (!disposed.get() && socketGen.get() == gen) {
                                    socketGen.incrementAndGet()
                                    activeSocket = null
                                    reconnectJob?.cancel()
                                    probeJob?.cancel()
                                    failAllPending(msg)
                                    _snapshot.value = RemoteConnectionSnapshot(
                                        phase = ConnectionPhase.DISCONNECTED,
                                        serverOrigin = serverOrigin,
                                        deviceName = deviceName,
                                        authFailure = AuthFailureReason.VERSION_MISMATCH,
                                        lastError = msg,
                                    )
                                }
                            }
                            try {
                                webSocket.close(1008, "Version mismatch")
                            } catch (_: Exception) {
                                // Best-effort socket close.
                            }
                        } else {
                            synchronized(lifecycleLock) {
                                if (!disposed.get() && socketGen.get() == gen) {
                                    _snapshot.update { it.copy(lastError = msg) }
                                }
                            }
                            try {
                                webSocket.close(1008, "Handshake failed")
                            } catch (_: Exception) {
                                // Best-effort socket close.
                            }
                        }
                    }
                }
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                if (disposed.get() || socketGen.get() != gen) return
                handleInboundFrame(text)
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                receivedCloseCode.compareAndSet(-1, code)
                // RFC 6455 §7.4 / OkHttp: exclude reserved status codes 1004, 1005, 1006, 1015, 1016..2999.
                val replyCode = safeCloseReplyCode(code)
                try {
                    webSocket.close(replyCode, "")
                } catch (_: Exception) {
                    // Best-effort close reply.
                }
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                receivedCloseCode.compareAndSet(-1, code)
                handleDisconnect(
                    gen = gen,
                    wasOpened = opened.get(),
                    closeCode = receivedCloseCode.get().takeIf { it > 0 } ?: code,
                    reason = reason.ifBlank { null },
                )
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                val httpStatus = response?.code
                val retryAfterSec = response?.header("Retry-After")?.toIntOrNull()?.coerceIn(1, 300)
                val msg = SecretRedactor.redact(t.message ?: t.javaClass.simpleName, listOf(token))
                handleDisconnect(
                    gen = gen,
                    wasOpened = opened.get(),
                    closeCode = receivedCloseCode.get().takeIf { it > 0 },
                    reason = msg,
                    httpStatus = httpStatus,
                    retryAfterSeconds = retryAfterSec,
                )
            }
        }
        val socket = httpClient.newWebSocket(req, listener)
        if (socketGen.get() == gen && !disposed.get()) {
            activeSocket = socket
        } else {
            try {
                socket.close(1000, "Superseded")
            } catch (_: Exception) {
                // Best-effort socket close.
            }
        }
    }

    private fun handleInboundFrame(raw: String) {
        val obj = runCatching { json.parseToJsonElement(raw) as? JsonObject }.getOrNull() ?: return
        if ((obj["jsonrpc"] as? JsonPrimitive)?.contentOrNull != "2.0") return
        val idEl = obj["id"] as? JsonPrimitive
        val method = (obj["method"] as? JsonPrimitive)?.contentOrNull

        if (idEl != null && method == null) {
            val id = idEl.intOrNull ?: return
            val waiter = pending.remove(id) ?: return
            val errObj = obj["error"] as? JsonObject
            if (errObj != null) {
                val code = (errObj["code"] as? JsonPrimitive)?.intOrNull
                val msg = (errObj["message"] as? JsonPrimitive)?.contentOrNull ?: "RPC error"
                val data = errObj["data"] as? JsonObject
                val dataCode = (data?.get("code") as? JsonPrimitive)?.contentOrNull
                waiter.completeExceptionally(
                    RemoteRpcException(
                        code, SecretRedactor.redact(msg, listOf(token)), errorDataCode = dataCode,
                        errorDetails = data?.get("details") as? JsonObject,
                    ),
                )
            } else {
                waiter.complete(obj["result"] ?: buildJsonObject {})
            }
            return
        }

        if (method != null && idEl == null) {
            val params = obj["params"] as? JsonObject ?: buildJsonObject {}
            try {
                onNotification(method, params)
            } catch (_: Exception) {
                // Keep socket loop alive if notification observer fails.
            }
        }
    }

    private fun handleDisconnect(
        gen: Long,
        wasOpened: Boolean,
        closeCode: Int?,
        reason: String?,
        httpStatus: Int? = null,
        retryAfterSeconds: Int? = null,
    ) {
        synchronized(lifecycleLock) {
            if (disposed.get() || socketGen.get() != gen) return
            activeSocket = null
            failAllPending(reason ?: "Disconnected")

            if (_snapshot.value.authFailure == AuthFailureReason.VERSION_MISMATCH) {
                return
            }

            if (closeCode == WS_CLOSE_REVOKED) {
                socketGen.incrementAndGet()
                reconnectJob?.cancel()
                probeJob?.cancel()
                _snapshot.value = RemoteConnectionSnapshot(
                    phase = ConnectionPhase.DISCONNECTED,
                    serverOrigin = serverOrigin,
                    deviceName = deviceName,
                    authFailure = AuthFailureReason.REVOKED,
                    lastError = "revoked",
                )
                return
            }

            if (httpStatus == 401) {
                socketGen.incrementAndGet()
                reconnectJob?.cancel()
                probeJob?.cancel()
                val authReason = if (everConnected) AuthFailureReason.REVOKED else AuthFailureReason.UNAUTHORIZED
                _snapshot.value = RemoteConnectionSnapshot(
                    phase = ConnectionPhase.DISCONNECTED,
                    serverOrigin = serverOrigin,
                    deviceName = deviceName,
                    authFailure = authReason,
                    lastError = authReason.name.lowercase(),
                )
                return
            }

            if (httpStatus == 403) {
                socketGen.incrementAndGet()
                reconnectJob?.cancel()
                probeJob?.cancel()
                _snapshot.value = RemoteConnectionSnapshot(
                    phase = ConnectionPhase.DISCONNECTED,
                    serverOrigin = serverOrigin,
                    deviceName = deviceName,
                    authFailure = AuthFailureReason.ORIGIN,
                    lastError = "origin",
                )
                return
            }

            if (httpStatus == 429) {
                val delayMs = ((retryAfterSeconds ?: 10) * 1000L).coerceAtMost(60_000L)
                scheduleReconnectLocked(gen, "Rate limited", overrideDelayMs = delayMs)
                return
            }

            if (!wasOpened) {
                probeJob?.cancel()
                probeJob = scope.launch { probeUpgradeFailure(gen, reason) }
                return
            }

            scheduleReconnectLocked(gen, reason)
        }
    }

    private suspend fun probeUpgradeFailure(gen: Long, fallbackReason: String?) {
        val check = pairApi.checkAuth(serverOrigin, token)
        synchronized(lifecycleLock) {
            if (disposed.get() || socketGen.get() != gen) return
            when (check.outcome) {
                AuthCheckOutcome.UNAUTHORIZED -> {
                    socketGen.incrementAndGet()
                    reconnectJob?.cancel()
                    val authReason = if (everConnected) AuthFailureReason.REVOKED else AuthFailureReason.UNAUTHORIZED
                    _snapshot.value = RemoteConnectionSnapshot(
                        phase = ConnectionPhase.DISCONNECTED,
                        serverOrigin = serverOrigin,
                        deviceName = deviceName,
                        authFailure = authReason,
                        lastError = authReason.name.lowercase(),
                    )
                }
                AuthCheckOutcome.FORBIDDEN_ORIGIN -> {
                    socketGen.incrementAndGet()
                    reconnectJob?.cancel()
                    _snapshot.value = RemoteConnectionSnapshot(
                        phase = ConnectionPhase.DISCONNECTED,
                        serverOrigin = serverOrigin,
                        deviceName = deviceName,
                        authFailure = AuthFailureReason.ORIGIN,
                        lastError = "origin",
                    )
                }
                AuthCheckOutcome.RATE_LIMITED -> {
                    val delayMs = ((check.retryAfterSeconds ?: 10) * 1000L).coerceAtMost(60_000L)
                    scheduleReconnectLocked(gen, "Rate limited", overrideDelayMs = delayMs)
                }
                AuthCheckOutcome.SERVICE_UNAVAILABLE,
                AuthCheckOutcome.OK,
                AuthCheckOutcome.NETWORK_ERROR,
                -> {
                    scheduleReconnectLocked(gen, fallbackReason)
                }
            }
        }
    }

    private fun scheduleReconnectLocked(gen: Long, reason: String?, overrideDelayMs: Long? = null) {
        if (disposed.get() || socketGen.get() != gen) return
        reconnectJob?.cancel()
        val expShift = min(attempt.getAndIncrement(), 5)
        val base = min(reconnectMaxMs, reconnectBaseMs shl expShift)
        val jitter = Random.nextLong(0L, 400L)
        val delayMs = overrideDelayMs ?: (base + jitter)
        val targetAt = System.currentTimeMillis() + delayMs

        reconnectJob = scope.launch {
            while (isActive && !disposed.get() && socketGen.get() == gen) {
                val remaining = targetAt - System.currentTimeMillis()
                if (remaining <= 0L) break
                val secs = ceil(remaining / 1000.0).toInt().coerceAtLeast(1)
                _snapshot.update { cur ->
                    cur.copy(
                        phase = ConnectionPhase.RECONNECTING,
                        retryInSeconds = secs,
                        lastError = reason ?: cur.lastError,
                    )
                }
                delay(min(500L, remaining))
            }
            if (isActive && !disposed.get()) {
                synchronized(lifecycleLock) {
                    if (!disposed.get() && socketGen.get() == gen) {
                        openSocketLocked()
                    }
                }
            }
        }
    }

    companion object {
        const val WS_PROTOCOL = "sokami-rpc"
        const val WS_CLOSE_REVOKED = 4001
        const val DEFAULT_REQUEST_TIMEOUT_MS = 30_000L

        internal fun safeCloseReplyCode(code: Int): Int =
            if (code in 1000..1003 || code in 1007..1014 || code in 3000..4999) code else 1000
    }
}
