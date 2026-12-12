package com.mashiro.sokami.localtools.adb

import android.content.Context
import android.content.pm.PackageManager
import android.net.ssl.SSLSockets
import android.os.Build
import android.provider.Settings
import android.util.Log
import com.mashiro.sokami.localtools.ShellCommandResult
import com.mashiro.sokami.localtools.ShizukuShellTransport
import com.mashiro.sokami.localtools.WirelessAdbDiscovery
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import java.io.File
import java.io.IOException
import java.net.ConnectException
import javax.net.ssl.SSLSocket

sealed interface LocalAdbState {
    data object NotPaired : LocalAdbState
    data object Off : LocalAdbState
    data object Connecting : LocalAdbState
    data class Ready(val connected: Boolean, val uid: Int?) : LocalAdbState
    data class Unreachable(val issue: Issue, val detail: String?) : LocalAdbState

    enum class Issue { WirelessDebuggingOff, PairingRemoved, Failed }

    val ready: Boolean get() = this is Ready

    companion object {
        fun failed(e: Throwable?): LocalAdbState = when (e) {
            is AdbNotPairedException -> Unreachable(Issue.PairingRemoved, e.message)
            is NoAdbPortException, is ConnectException -> Unreachable(Issue.WirelessDebuggingOff, e.message)
            else -> Unreachable(Issue.Failed, e?.message ?: e?.javaClass?.simpleName)
        }
    }
}

class NoAdbPortException(message: String) : IOException(message)

data class AdbPairingFlow(
    val port: Int? = null,
    val busy: Boolean = false,
    val error: AdbPairingException.Kind? = null,
    val errorDetail: String? = null,
)

/**
 * Pure-Kotlin Wireless Debugging ADB manager (Shizuku-free fallback for shell uid=2000).
 * Pairs once via SPAKE2 + TLS 1.3 (`AdbPairing`), connects on-demand via `127.0.0.1` (`AdbConnection`),
 * closes idle sockets automatically after 3 minutes, and exposes a [ShizukuShellTransport] bridge.
 * Adapted from DSH-Android (Apache-2.0, `LocalAdb.kt`).
 */
class LocalAdbManager(
    private val context: Context,
    private val discovery: WirelessAdbDiscovery = WirelessAdbDiscovery(context),
    private val onPairingEvent: (PairingEvent) -> Unit = {},
    private val onStateChanged: (LocalAdbState) -> Unit = {},
) {
    sealed interface PairingEvent {
        data object Waiting : PairingEvent
        data class FoundPort(val port: Int) : PairingEvent
        data object Busy : PairingEvent
        data class Failed(val kind: AdbPairingException.Kind, val port: Int?) : PairingEvent
        data class Done(val connected: Boolean) : PairingEvent
        data object Cancelled : PairingEvent
    }

    private val prefs = context.getSharedPreferences("sokami_local_adb", Context.MODE_PRIVATE)
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val connectLock = Mutex()
    private val pairingMutex = Mutex()
    private val pairingStateLock = Any()
    @Volatile private var conn: AdbConnection? = null
    @Volatile private var lastFailureAt = 0L
    private var idleJob: Job? = null
    private var pairingWatchJob: Job? = null
    private var pairingTimeoutJob: Job? = null

    private val _state = MutableStateFlow(initialState())
    val state: StateFlow<LocalAdbState> = _state.asStateFlow()

    private val _pairing = MutableStateFlow<AdbPairingFlow?>(null)
    val pairing: StateFlow<AdbPairingFlow?> = _pairing.asStateFlow()

    private val paired: Boolean get() = prefs.getBoolean(KEY_PAIRED, false)
    private val enabled: Boolean get() = prefs.getBoolean(KEY_ENABLED, true)

    private val key: AdbKey by lazy {
        val model = (Build.MODEL ?: "android").replace(' ', '_')
        AdbKey.loadOrCreate(File(context.noBackupFilesDir, "adb/adbkey"), "sokami@$model")
    }

    private fun initialState(): LocalAdbState = when {
        !prefs.getBoolean(KEY_PAIRED, false) -> LocalAdbState.NotPaired
        !prefs.getBoolean(KEY_ENABLED, true) -> LocalAdbState.Off
        else -> LocalAdbState.Ready(connected = false, uid = prefs.getInt(KEY_UID, -1).takeIf { it >= 0 })
    }

    private fun setState(next: LocalAdbState) {
        _state.value = next
        onStateChanged(next)
    }

    suspend fun ensureConnected(force: Boolean = false): Boolean {
        if (!paired || !enabled) return false
        if (conn?.isOpen == true) return true
        if (!force && _state.value is LocalAdbState.Unreachable && System.currentTimeMillis() - lastFailureAt < RETRY_AFTER_MS) {
            return false
        }
        return connect(userInitiated = force) != null
    }

    suspend fun exec(command: String, timeoutMs: Long = 15_000L): ShellCommandResult {
        repeat(2) { attempt ->
            if (!ensureConnected(force = attempt > 0)) {
                return ShellCommandResult(-1, ByteArray(0), "Wireless ADB unavailable (${_state.value})")
            }
            val c = conn ?: return@repeat
            touchIdle()
            try {
                return withContext(Dispatchers.IO) { c.exec(command, timeoutMs) }
            } catch (_: AdbClosedException) {
                // Retry once on a fresh connection.
            } finally {
                touchIdle()
            }
        }
        return ShellCommandResult(-1, ByteArray(0), "Wireless ADB command failed")
    }

    fun asShellTransport(): ShizukuShellTransport = object : ShizukuShellTransport {
        override val isAlive: Boolean
            get() = _state.value.ready || conn?.isOpen == true

        override val shellUid: Int
            get() = (_state.value as? LocalAdbState.Ready)?.uid ?: 2000

        override fun exec(command: Array<String>, timeoutMs: Long): ShellCommandResult {
            val escaped = command.joinToString(" ") { arg ->
                "'" + arg.replace("'", "'\"'\"'") + "'"
            }
            return runBlocking(Dispatchers.IO) { this@LocalAdbManager.exec(escaped, timeoutMs) }
        }

        override fun close() {
            disconnect()
        }
    }

    private fun touchIdle() {
        idleJob?.cancel()
        idleJob = scope.launch {
            delay(IDLE_MS)
            connectLock.withLock {
                conn?.let { it.onClosed = null; it.close() }
                conn = null
                val cur = _state.value
                if (cur is LocalAdbState.Ready) setState(cur.copy(connected = false))
            }
        }
    }

    suspend fun connect(manualPort: Int? = null, userInitiated: Boolean = false): AdbConnection? = connectLock.withLock {
        conn?.takeIf { it.isOpen }?.let { return it }
        if (!paired) return null
        if (userInitiated) prefs.edit().putBoolean(KEY_ENABLED, true).apply()
        if (!enabled) return null
        setState(LocalAdbState.Connecting)
        val c = try {
            withContext(Dispatchers.IO) { open(manualPort) }
        } catch (ce: kotlinx.coroutines.CancellationException) {
            if (_state.value == LocalAdbState.Connecting) {
                setState(initialState())
            }
            throw ce
        } catch (e: Exception) {
            Log.i(TAG, "Wireless ADB connect failed: $e")
            lastFailureAt = System.currentTimeMillis()
            setState(LocalAdbState.failed(e))
            return null
        }
        c.onClosed = { err -> onLost(c, err) }
        conn = c
        val uid = runCatching {
            c.exec("id -u", 8_000L).stdout.toString(Charsets.UTF_8).trim().toIntOrNull()
        }.getOrNull()
        if (uid != null) prefs.edit().putInt(KEY_UID, uid).apply()
        setState(LocalAdbState.Ready(connected = true, uid = uid))
        selfGrantSecureSettings(c)
        touchIdle()
        return c
    }

    private fun onLost(c: AdbConnection, err: Throwable?) {
        if (conn !== c) return
        conn = null
        Log.i(TAG, "Wireless ADB connection lost: $err")
        scope.launch {
            delay(1_000L)
            connect()
        }
    }

    fun disconnect() {
        prefs.edit().putBoolean(KEY_ENABLED, false).apply()
        discovery.releaseLease(LEASE_CONNECT)
        scope.launch {
            connectLock.withLock {
                conn?.let { it.onClosed = null; it.close() }
                conn = null
                idleJob?.cancel()
                setState(if (paired) LocalAdbState.Off else LocalAdbState.NotPaired)
            }
        }
    }

    private suspend fun open(manualPort: Int?): AdbConnection {
        val candidates = buildList {
            manualPort?.let(::add)
            prefs.getInt(KEY_PORT, 0).takeIf { it > 0 && it != manualPort }?.let(::add)
        }
        var last: Exception? = null
        for (port in candidates) {
            try {
                return openOn(port)
            } catch (e: AdbNotPairedException) {
                throw e
            } catch (e: IOException) {
                last = e
            }
        }
        if (manualPort != null) throw last ?: NoAdbPortException("Port $manualPort did not answer")
        val port = findConnectPort(MDNS_WAIT_MS)
            ?: (if (turnOnWirelessDebugging()) findConnectPort(MDNS_WAIT_AFTER_ENABLE_MS) else null)
            ?: throw NoAdbPortException("No Wireless Debugging connect port found (enable Wireless Debugging over Wi-Fi)")
        return openOn(port)
    }

    private fun openOn(port: Int): AdbConnection =
        AdbConnection.open(LOCALHOST, port, key).also { prefs.edit().putInt(KEY_PORT, port).apply() }

    private suspend fun findConnectPort(waitMs: Long): Int? {
        discovery.acquireLease(LEASE_CONNECT)
        return try {
            withTimeoutOrNull(waitMs) {
                discovery.endpoints.first { list -> list.any { !it.isPairing } }
                    .firstOrNull { !it.isPairing }
                    ?.port
            }
        } finally {
            discovery.releaseLease(LEASE_CONNECT)
        }
    }

    private fun canWriteSecureSettings(): Boolean =
        context.checkSelfPermission(WRITE_SECURE_SETTINGS) == PackageManager.PERMISSION_GRANTED

    private fun turnOnWirelessDebugging(): Boolean {
        if (!canWriteSecureSettings()) return false
        val on = runCatching { Settings.Global.getInt(context.contentResolver, ADB_WIFI_ENABLED, 0) == 1 }.getOrDefault(false)
        if (on) return false
        return runCatching { Settings.Global.putInt(context.contentResolver, ADB_WIFI_ENABLED, 1) }.getOrDefault(false)
    }

    private fun selfGrantSecureSettings(c: AdbConnection) {
        if (canWriteSecureSettings()) return
        runCatching { c.exec("pm grant ${context.packageName} $WRITE_SECURE_SETTINGS", 8_000L) }
    }

    fun startPairing() {
        synchronized(pairingStateLock) {
            cancelPairingLocked(emitCancel = false)
            _pairing.value = AdbPairingFlow()
            discovery.acquireLease(LEASE_PAIRING)
            pairingWatchJob = scope.launch {
                var lastNotifiedPort: Int? = null
                discovery.endpoints.collect { list ->
                    val pairEp = list.firstOrNull { it.isPairing } ?: return@collect
                    _pairing.update { it?.copy(port = pairEp.port) }
                    if (pairEp.port != lastNotifiedPort) {
                        lastNotifiedPort = pairEp.port
                        onPairingEvent(PairingEvent.FoundPort(pairEp.port))
                    }
                }
            }
            pairingTimeoutJob = scope.launch {
                delay(PAIRING_WINDOW_MS)
                val shouldCancel = synchronized(pairingStateLock) {
                    if (_pairing.value?.busy == false) {
                        cancelPairingLocked(emitCancel = false)
                        true
                    } else false
                }
                if (shouldCancel) onPairingEvent(PairingEvent.Cancelled)
            }
        }
        onPairingEvent(PairingEvent.Waiting)
    }

    fun cancelPairing(emitCancel: Boolean = true) {
        synchronized(pairingStateLock) {
            cancelPairingLocked(emitCancel = false)
        }
        if (emitCancel) onPairingEvent(PairingEvent.Cancelled)
    }

    private fun cancelPairingLocked(emitCancel: Boolean) {
        pairingWatchJob?.cancel()
        pairingWatchJob = null
        pairingTimeoutJob?.cancel()
        pairingTimeoutJob = null
        _pairing.value = null
        discovery.releaseLease(LEASE_PAIRING)
        if (emitCancel) onPairingEvent(PairingEvent.Cancelled)
    }

    suspend fun pair(code: String, port: Int? = null): Boolean = pairingMutex.withLock {
        val digits = code.filter(Char::isDigit)
        val (p, adHocFlow) = synchronized(pairingStateLock) {
            val resolvedPort = port ?: _pairing.value?.port ?: discovery.endpoints.value.firstOrNull { it.isPairing }?.port
            val isAdHoc = _pairing.value == null
            if (isAdHoc) _pairing.value = AdbPairingFlow(port = resolvedPort)
            resolvedPort to isAdHoc
        }
        if (p == null) {
            failPairing(AdbPairingException.Kind.NoService, "Pairing port not found", clearIfAdHoc = adHocFlow)
            return@withLock false
        }
        synchronized(pairingStateLock) {
            _pairing.update { it?.copy(busy = true, error = null, errorDetail = null) }
        }
        onPairingEvent(PairingEvent.Busy)
        val err: Exception? = try {
            withContext(Dispatchers.IO) {
                AdbPairing(key, ::exportKeyingMaterial).pair(LOCALHOST, p, digits)
            }
            null
        } catch (ce: kotlinx.coroutines.CancellationException) {
            synchronized(pairingStateLock) {
                if (adHocFlow) _pairing.value = null else _pairing.update { it?.copy(busy = false) }
            }
            throw ce
        } catch (e: Exception) {
            e
        }
        if (err != null) {
            val e = err as? AdbPairingException
                ?: AdbPairingException(AdbPairingException.Kind.Other, err.message ?: err.javaClass.simpleName, err)
            failPairing(e.kind, e.message, clearIfAdHoc = adHocFlow)
            return@withLock false
        }
        prefs.edit().putBoolean(KEY_PAIRED, true).putBoolean(KEY_ENABLED, true).remove(KEY_PORT).apply()
        cancelPairing(emitCancel = false)
        val connected = connect(userInitiated = true) != null
        onPairingEvent(PairingEvent.Done(connected))
        true
    }

    private fun failPairing(kind: AdbPairingException.Kind, detail: String?, clearIfAdHoc: Boolean = false) {
        val currentPort = _pairing.value?.port
        if (clearIfAdHoc) {
            _pairing.value = null
        } else {
            _pairing.update { (it ?: AdbPairingFlow()).copy(busy = false, error = kind, errorDetail = detail) }
        }
        onPairingEvent(PairingEvent.Failed(kind, currentPort))
    }

    private fun exportKeyingMaterial(socket: SSLSocket, label: String, length: Int): ByteArray =
        SSLSockets.exportKeyingMaterial(socket, label, null, length)
            ?: throw AdbPairingException(AdbPairingException.Kind.Unsupported, "TLS keying material export returned null")

    companion object {
        private const val TAG = "SokamiLocalAdb"
        const val LOCALHOST = "127.0.0.1"
        private const val KEY_PAIRED = "paired"
        private const val KEY_ENABLED = "enabled"
        private const val KEY_PORT = "port"
        private const val KEY_UID = "uid"
        private const val WRITE_SECURE_SETTINGS = "android.permission.WRITE_SECURE_SETTINGS"
        private const val ADB_WIFI_ENABLED = "adb_wifi_enabled"
        private const val RETRY_AFTER_MS = 20_000L
        private const val IDLE_MS = 3 * 60_000L
        private const val LEASE_CONNECT = "local_adb_connect"
        private const val LEASE_PAIRING = "local_adb_pairing"
        private const val MDNS_WAIT_MS = 4_000L
        private const val MDNS_WAIT_AFTER_ENABLE_MS = 8_000L
        private const val PAIRING_WINDOW_MS = 10 * 60_000L
    }
}
