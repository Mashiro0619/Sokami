package com.mashiro.sokami.localtools

import android.content.Context
import android.content.pm.PackageManager
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.os.Build
import android.view.Surface
import com.mashiro.sokami.core.VirtualDisplayRoutingMode
import com.mashiro.sokami.core.VirtualDisplayStatus
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.withContext
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/** Discovered on-device Wireless ADB mDNS endpoint (`_adb-tls-pairing._tcp.` or `_adb-tls-connect._tcp.`). */
data class WirelessAdbEndpoint(
    val serviceName: String,
    val serviceType: String,
    val host: String,
    val port: Int,
    val isPairing: Boolean,
)

/**
 * Sidecar driver contract for L2 rootless background VirtualDisplay execution
 * (inspired by `Droidance` Apache-2.0: Shizuku UserService / Shell-UID `app_process` + `OWN_DISPLAY_GROUP`
 * PowerGroup WakeLock + 60fps `mirrorDisplay` Surface attachment).
 */
interface VirtualDisplaySidecarDriver {
    val isBinderAlive: Boolean
    fun createVirtualDisplay(width: Int, height: Int, densityDpi: Int): Int?
    fun releaseVirtualDisplay(displayId: Int)
    fun launchPackageOnDisplay(displayId: Int, packageName: String): Boolean
    fun captureDisplayPng(displayId: Int): ByteArray?
    fun mirrorDisplayToSurface(displayId: Int, surface: Surface?): Boolean
    fun acquirePowerGroupWakeLock(displayId: Int): Boolean
    fun releasePowerGroupWakeLock(displayId: Int)
    fun injectTap(displayId: Int, x: Int, y: Int): Boolean = false
    fun injectSwipe(displayId: Int, x1: Int, y1: Int, x2: Int, y2: Int, durationMs: Int = 300): Boolean = false
    fun injectText(displayId: Int, text: String): Boolean = false
    fun isFrameBlank(displayId: Int): Boolean = false
    fun listTasks(): String? = null
    fun moveTaskToDisplay(taskId: Int, displayId: Int): Boolean = false
}

/** Pending user takeover prompt (e.g. FLAG_SECURE login, CAPTCHA, 2FA, or payment wall on virtual display). */
data class PendingTakeover(
    val id: String,
    val reason: String,
    val packageName: String? = null,
    val displayId: Int? = null,
    val createdAt: Long = System.currentTimeMillis(),
)

/** Process-local handover bridge surfacing inline `TakeoverCard` in the chat UI. */
object TakeoverBridge {
    private val _pending = MutableStateFlow<PendingTakeover?>(null)
    val pending: StateFlow<PendingTakeover?> = _pending.asStateFlow()

    fun request(reason: String, packageName: String? = null, displayId: Int? = null): PendingTakeover {
        val item = PendingTakeover(
            id = "tkv_${System.currentTimeMillis()}",
            reason = reason.trim().ifEmpty { "Manual user interaction required" },
            packageName = packageName,
            displayId = displayId,
        )
        _pending.value = item
        return item
    }

    fun clear() {
        _pending.value = null
    }
}

/** Coordinates temporary hiding of the floating overlay capsule during screen captures so it never obscures frames. */
object OverlayVisibilityGuard {
    @Volatile var onToggleHidden: ((hidden: Boolean) -> Unit)? = null
    @Volatile var onToggleHiddenSuspend: (suspend (hidden: Boolean) -> Unit)? = null
    private val hideDepth = AtomicInteger(0)

    internal fun currentDepthForTest(): Int = hideDepth.get()

    internal fun resetForTest() {
        hideDepth.set(0)
    }

    inline fun <T> withOverlayHidden(block: () -> T): T {
        val first = enterHide()
        if (first) onToggleHidden?.invoke(true)
        return try {
            block()
        } finally {
            if (exitHide()) onToggleHidden?.invoke(false)
        }
    }

    /** Suspends until the overlay hide frame has actually committed before running [block] (P1-39). */
    suspend fun <T> withOverlayHiddenSuspend(block: suspend () -> T): T {
        val first = enterHide()
        if (first) {
            val suspendToggle = onToggleHiddenSuspend
            if (suspendToggle != null) {
                suspendToggle(true)
            } else {
                onToggleHidden?.invoke(true)
            }
        }
        return try {
            block()
        } finally {
            withContext(NonCancellable) {
                if (exitHide()) {
                    val restoreToggle = onToggleHiddenSuspend
                    if (restoreToggle != null) {
                        runCatching { restoreToggle(false) }
                    } else {
                        onToggleHidden?.invoke(false)
                    }
                }
            }
        }
    }

    @PublishedApi
    internal fun enterHide(): Boolean = hideDepth.incrementAndGet() == 1

    @PublishedApi
    internal fun exitHide(): Boolean {
        while (true) {
            val cur = hideDepth.get()
            if (cur <= 0) return false
            if (hideDepth.compareAndSet(cur, cur - 1)) {
                return cur == 1
            }
        }
    }
}

/** Process-local bridge populated when a Shizuku / Wireless ADB shell-UID sidecar is bound. */
object VirtualDisplayBridge {
    @Volatile var driver: VirtualDisplaySidecarDriver? = null
    val isConnected: Boolean get() = driver?.isBinderAlive == true
}

/**
 * Passive mDNS discovery helper for Android 11+ Wireless Debugging pairing & connect ports.
 * Never initiates pairing or executes commands without explicit user action.
 */
class WirelessAdbDiscovery(private val context: Context) {
    private val _endpoints = MutableStateFlow<List<WirelessAdbEndpoint>>(emptyList())
    val endpoints: StateFlow<List<WirelessAdbEndpoint>> = _endpoints.asStateFlow()

    private val running = AtomicBoolean(false)
    private val leaseLock = Any()
    private val activeLeases = mutableSetOf<String>()
    private val callbackLock = Any()
    private val infoCallbacks = LinkedHashMap<String, NsdManager.ServiceInfoCallback>()
    private val callbackExecutor by lazy { Executors.newSingleThreadExecutor() }
    private var pairingListener: NsdManager.DiscoveryListener? = null
    private var connectListener: NsdManager.DiscoveryListener? = null

    fun acquireLease(tag: String) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return
        synchronized(leaseLock) {
            val added = activeLeases.add(tag)
            if (added || !running.get()) {
                if (!running.get()) startInternalLocked()
            }
        }
    }

    fun releaseLease(tag: String) {
        synchronized(leaseLock) {
            if (activeLeases.remove(tag) && activeLeases.isEmpty()) {
                stopInternalLocked()
            }
        }
    }

    fun start() = acquireLease("default")

    fun stop() = releaseLease("default")

    private fun startInternalLocked() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return
        if (!running.compareAndSet(false, true)) return
        val nsd = context.getSystemService(Context.NSD_SERVICE) as? NsdManager ?: run {
            running.set(false)
            return
        }
        val pListener = registerServiceType(nsd, TYPE_PAIRING, isPairing = true)
        val cListener = registerServiceType(nsd, TYPE_CONNECT, isPairing = false)
        pairingListener = pListener
        connectListener = cListener
        if (pListener == null && cListener == null) {
            running.set(false)
        }
    }

    private fun stopInternalLocked() {
        if (!running.compareAndSet(true, false)) return
        val nsd = context.getSystemService(Context.NSD_SERVICE) as? NsdManager
        val callbacksToUnregister = synchronized(callbackLock) {
            val copy = infoCallbacks.values.toList()
            infoCallbacks.clear()
            copy
        }
        if (nsd != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            for (cb in callbacksToUnregister) {
                runCatching { nsd.unregisterServiceInfoCallback(cb) }
            }
        }
        _endpoints.value = emptyList()
        if (nsd != null) {
            pairingListener?.let { runCatching { nsd.stopServiceDiscovery(it) } }
            connectListener?.let { runCatching { nsd.stopServiceDiscovery(it) } }
        }
        pairingListener = null
        connectListener = null
    }

    private fun onListenerStartFailed(listener: NsdManager.DiscoveryListener) {
        synchronized(leaseLock) {
            if (pairingListener === listener) pairingListener = null
            if (connectListener === listener) connectListener = null
            if (pairingListener == null && connectListener == null) {
                running.set(false)
                activeLeases.clear()
            }
        }
    }

    private fun resolveServiceInfo(nsd: NsdManager, info: NsdServiceInfo, isPairing: Boolean) {
        if (!running.get()) return
        val serviceType = if (isPairing) TYPE_PAIRING else TYPE_CONNECT
        val key = "$serviceType:${info.serviceName}"
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            val cb = object : NsdManager.ServiceInfoCallback {
                override fun onServiceInfoCallbackRegistrationFailed(errorCode: Int) {
                    synchronized(callbackLock) { infoCallbacks.remove(key, this) }
                }

                override fun onServiceUpdated(resolved: NsdServiceInfo) {
                    if (!running.get()) return
                    val host = resolved.hostAddresses.firstOrNull()?.hostAddress ?: return
                    if (host.isNotBlank() && resolved.port > 0) {
                        val ep = WirelessAdbEndpoint(
                            serviceName = resolved.serviceName,
                            serviceType = serviceType,
                            host = host,
                            port = resolved.port,
                            isPairing = isPairing,
                        )
                        _endpoints.update { list ->
                            list.filterNot { it.serviceName == ep.serviceName && it.serviceType == ep.serviceType } + ep
                        }
                    }
                }

                override fun onServiceLost() {
                    _endpoints.update { list ->
                        list.filterNot { it.serviceName == info.serviceName && it.serviceType == serviceType }
                    }
                }

                override fun onServiceInfoCallbackUnregistered() {
                    synchronized(callbackLock) { infoCallbacks.remove(key, this) }
                }
            }
            val prev = synchronized(callbackLock) {
                if (!running.get()) return
                infoCallbacks.put(key, cb)
            }
            if (prev != null) {
                runCatching { nsd.unregisterServiceInfoCallback(prev) }
            }
            runCatching {
                nsd.registerServiceInfoCallback(info, callbackExecutor, cb)
            }.onFailure {
                synchronized(callbackLock) { infoCallbacks.remove(key, cb) }
            }
        } else {
            @Suppress("DEPRECATION")
            runCatching {
                nsd.resolveService(
                    info,
                    object : NsdManager.ResolveListener {
                        override fun onResolveFailed(serviceInfo: NsdServiceInfo?, errorCode: Int) = Unit
                        override fun onServiceResolved(resolved: NsdServiceInfo) {
                            val host = resolved.host?.hostAddress
                            if (running.get() && !host.isNullOrBlank() && resolved.port > 0) {
                                val ep = WirelessAdbEndpoint(
                                    serviceName = resolved.serviceName,
                                    serviceType = serviceType,
                                    host = host,
                                    port = resolved.port,
                                    isPairing = isPairing,
                                )
                                _endpoints.update { list ->
                                    list.filterNot { it.serviceName == ep.serviceName && it.serviceType == ep.serviceType } + ep
                                }
                            }
                        }
                    },
                )
            }
        }
    }

    private fun registerServiceType(
        nsd: NsdManager,
        serviceType: String,
        isPairing: Boolean,
    ): NsdManager.DiscoveryListener? {
        val listener = object : NsdManager.DiscoveryListener {
            override fun onDiscoveryStarted(regType: String?) = Unit
            override fun onDiscoveryStopped(serviceType: String?) = Unit
            override fun onStartDiscoveryFailed(serviceType: String?, errorCode: Int) {
                runCatching { nsd.stopServiceDiscovery(this) }
                onListenerStartFailed(this)
            }
            override fun onStopDiscoveryFailed(serviceType: String?, errorCode: Int) = Unit

            override fun onServiceFound(serviceInfo: NsdServiceInfo) {
                resolveServiceInfo(nsd, serviceInfo, isPairing)
            }

            override fun onServiceLost(serviceInfo: NsdServiceInfo) {
                val key = "$serviceType:${serviceInfo.serviceName}"
                val cb = synchronized(callbackLock) { infoCallbacks.remove(key) }
                if (cb != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                    runCatching { nsd.unregisterServiceInfoCallback(cb) }
                }
                _endpoints.update { list ->
                    list.filterNot { it.serviceName == serviceInfo.serviceName && it.serviceType == serviceType }
                }
            }
        }
        val ok = runCatching { nsd.discoverServices(serviceType, NsdManager.PROTOCOL_DNS_SD, listener) }.isSuccess
        return if (ok) listener else null
    }

    companion object {
        const val TYPE_PAIRING = "_adb-tls-pairing._tcp."
        const val TYPE_CONNECT = "_adb-tls-connect._tcp."
    }
}

/**
 * Manages the lifecycle and routing policy of Sokami's optional L2 rootless background VirtualDisplay.
 * Respects [SensitiveAndroidPackages.isBlocked] so privileged system apps and Sokami itself are never automated.
 */
class VirtualDisplayController(
    private val selfPackage: String,
    private val isDeviceSupportedFn: () -> Boolean,
    private val driverProvider: () -> VirtualDisplaySidecarDriver? = { VirtualDisplayBridge.driver },
) {
    constructor(context: Context) : this(
        selfPackage = context.packageName,
        isDeviceSupportedFn = {
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.R &&
                context.packageManager.hasSystemFeature(PackageManager.FEATURE_ACTIVITIES_ON_SECONDARY_DISPLAYS)
        },
    )

    // `stateLock` protects fast in-memory status updates only (never held across Binder/ADB IPC so UI never ANRs).
    // `ioLock` serializes blocking sidecar RPC calls (`createVirtualDisplay`, `launchApp`, `captureFramePng`, `release`).
    private val stateLock = Any()
    private val ioLock = Any()
    @Volatile private var boundDriverRef: VirtualDisplaySidecarDriver? = null
    @Volatile private var lastCaptureMapping: CaptureCoordinateMapping? = null
    private val _status = MutableStateFlow(refreshStatusLocked(null, 0, 0, 0, VirtualDisplayRoutingMode.AUTO, null))
    val status: StateFlow<VirtualDisplayStatus> = _status.asStateFlow()

    fun recordCaptureMapping(mapping: CaptureCoordinateMapping?) {
        lastCaptureMapping = mapping
    }

    fun currentCaptureMapping(): CaptureCoordinateMapping? = lastCaptureMapping

    /** Remaps model coordinates from the latest scaled capture back into physical VirtualDisplay pixels. */
    fun mapCaptureCoordinates(x: Int, y: Int): Pair<Int, Int> =
        lastCaptureMapping?.toPhysicalPoint(x, y) ?: (x to y)

    fun refresh(): VirtualDisplayStatus = synchronized(stateLock) {
        val cur = _status.value
        val driver = driverProvider()
        val alive = driver?.isBinderAlive == true
        // Reset stale displayId whenever sidecar died OR reconnected to a brand-new driver instance!
        val staleDriver = cur.displayId != null && (driver == null || !alive || (boundDriverRef != null && driver !== boundDriverRef))
        if (staleDriver || !alive) {
            boundDriverRef = null
            lastCaptureMapping = null
        }
        val next = if (!alive || staleDriver) {
            refreshStatusLocked(null, 0, 0, 0, cur.routingMode, null)
        } else {
            refreshStatusLocked(cur.displayId, cur.width, cur.height, cur.densityDpi, cur.routingMode, cur.activePackage)
        }
        _status.value = next
        next
    }

    fun setRoutingMode(mode: VirtualDisplayRoutingMode): VirtualDisplayStatus = synchronized(stateLock) {
        val cur = _status.value
        val next = cur.copy(routingMode = mode)
        _status.value = next
        next
    }

    private fun resolveActiveDisplayLocked(): Pair<Int, VirtualDisplaySidecarDriver>? {
        val driver = driverProvider()?.takeIf { it.isBinderAlive }
        return synchronized(stateLock) {
            val cur = _status.value
            val displayId = cur.displayId
            if (driver == null || displayId == null || (boundDriverRef != null && driver !== boundDriverRef)) {
                if (displayId != null) {
                    boundDriverRef = null
                    lastCaptureMapping = null
                    _status.value = refreshStatusLocked(null, 0, 0, 0, cur.routingMode, null)
                }
                null
            } else {
                displayId to driver
            }
        }
    }

    fun ensureDisplay(
        width: Int = DEFAULT_WIDTH,
        height: Int = DEFAULT_HEIGHT,
        densityDpi: Int = DEFAULT_DPI,
    ): Result<Int> = synchronized(ioLock) {
        if (!isDeviceSupportedFn()) {
            return Result.failure(UnsupportedOperationException("Secondary virtual displays require Android 11+"))
        }
        val driver = driverProvider()?.takeIf { it.isBinderAlive }
            ?: return Result.failure(IllegalStateException("L2 VirtualDisplay sidecar is not connected (pair Wireless ADB / Shizuku first)"))
        val existing = synchronized(stateLock) {
            val cur = _status.value
            val id = cur.displayId
            if (cur.active && id != null && boundDriverRef === driver) {
                id
            } else {
                if (id != null && boundDriverRef !== driver) {
                    boundDriverRef = null
                    _status.value = refreshStatusLocked(null, 0, 0, 0, cur.routingMode, null)
                }
                null
            }
        }
        if (existing != null) {
            return Result.success(existing)
        }
        val w = width.coerceIn(360, 2160)
        val h = height.coerceIn(640, 3840)
        val dpi = densityDpi.coerceIn(160, 640)
        val displayId = driver.createVirtualDisplay(w, h, dpi)
            ?: return Result.failure(IllegalStateException("Sidecar failed to allocate VirtualDisplay"))
        driver.acquirePowerGroupWakeLock(displayId)
        synchronized(stateLock) {
            val cur = _status.value
            boundDriverRef = driver
            lastCaptureMapping = null
            _status.value = refreshStatusLocked(displayId, w, h, dpi, cur.routingMode, cur.activePackage)
        }
        Result.success(displayId)
    }

    fun launchApp(packageName: String): Result<Int> = synchronized(ioLock) {
        val pkg = packageName.trim()
        if (SensitiveAndroidPackages.isBlocked(pkg, selfPackage)) {
            return Result.failure(SecurityException("Blocked launching sensitive system or self package on virtual display: $pkg"))
        }
        val routingMode = synchronized(stateLock) { _status.value.routingMode }
        if (routingMode == VirtualDisplayRoutingMode.FOREGROUND_ONLY) {
            return Result.failure(IllegalStateException("Virtual display routing is set to foreground_only"))
        }
        val displayId = ensureDisplay().getOrElse { return Result.failure(it) }
        val driver = driverProvider()?.takeIf { it.isBinderAlive }
            ?: return Result.failure(IllegalStateException("L2 sidecar disconnected"))
        val ok = driver.launchPackageOnDisplay(displayId, pkg)
        if (!ok) {
            return Result.failure(IllegalStateException("Failed to launch $pkg on virtual display #$displayId"))
        }
        synchronized(stateLock) {
            if (_status.value.displayId == displayId) {
                _status.value = _status.value.copy(activePackage = pkg)
            }
        }
        Result.success(displayId)
    }

    fun attachMirrorSurface(surface: Surface?): Boolean = synchronized(ioLock) {
        val (displayId, driver) = resolveActiveDisplayLocked() ?: return false
        driver.mirrorDisplayToSurface(displayId, surface)
    }

    fun captureFramePng(): ByteArray? = synchronized(ioLock) {
        val (displayId, driver) = resolveActiveDisplayLocked() ?: return null
        driver.captureDisplayPng(displayId)
    }

    fun isFrameBlank(): Boolean = synchronized(ioLock) {
        val (displayId, driver) = resolveActiveDisplayLocked() ?: return false
        driver.isFrameBlank(displayId)
    }

    fun tap(x: Int, y: Int): Result<Unit> = synchronized(ioLock) {
        val (displayId, driver) = resolveActiveDisplayLocked()
            ?: return Result.failure(IllegalStateException("No active VirtualDisplay"))
        if (driver.injectTap(displayId, x, y)) Result.success(Unit)
        else Result.failure(IllegalStateException("Failed to inject tap on VirtualDisplay #$displayId"))
    }

    fun swipe(x1: Int, y1: Int, x2: Int, y2: Int, durationMs: Int = 300): Result<Unit> = synchronized(ioLock) {
        val (displayId, driver) = resolveActiveDisplayLocked()
            ?: return Result.failure(IllegalStateException("No active VirtualDisplay"))
        if (driver.injectSwipe(displayId, x1, y1, x2, y2, durationMs)) Result.success(Unit)
        else Result.failure(IllegalStateException("Failed to inject swipe on VirtualDisplay #$displayId"))
    }

    fun inputText(text: String): Result<Unit> = synchronized(ioLock) {
        val (displayId, driver) = resolveActiveDisplayLocked()
            ?: return Result.failure(IllegalStateException("No active VirtualDisplay"))
        if (driver.injectText(displayId, text)) Result.success(Unit)
        else Result.failure(IllegalStateException("Failed to enter text on VirtualDisplay #$displayId"))
    }

    fun bringActiveAppToMainDisplay(): Result<Unit> = synchronized(ioLock) {
        val (displayId, driver) = resolveActiveDisplayLocked()
            ?: return Result.failure(IllegalStateException("No active VirtualDisplay"))
        val tasksRaw = driver.listTasks().orEmpty()
        val taskId = tasksRaw.lineSequence()
            .map { it.split('\t') }
            .firstOrNull { cols -> cols.size >= 2 && cols[1].toIntOrNull() == displayId }
            ?.getOrNull(0)
            ?.toIntOrNull()
            ?: return Result.failure(IllegalStateException("No task found on VirtualDisplay #$displayId"))
        if (driver.moveTaskToDisplay(taskId, 0)) Result.success(Unit)
        else Result.failure(IllegalStateException("Failed to move task #$taskId to main display"))
    }

    fun release() = synchronized(ioLock) {
        val (displayId, prevDriver) = synchronized(stateLock) {
            val cur = _status.value
            val id = cur.displayId
            val drv = boundDriverRef ?: driverProvider()
            boundDriverRef = null
            lastCaptureMapping = null
            _status.value = refreshStatusLocked(null, 0, 0, 0, cur.routingMode, null)
            id to drv
        }
        if (displayId != null && prevDriver != null) {
            runCatching { prevDriver.mirrorDisplayToSurface(displayId, null) }
            runCatching { prevDriver.releasePowerGroupWakeLock(displayId) }
            runCatching { prevDriver.releaseVirtualDisplay(displayId) }
        }
    }

    private fun refreshStatusLocked(
        displayId: Int?,
        width: Int,
        height: Int,
        densityDpi: Int,
        routingMode: VirtualDisplayRoutingMode,
        activePackage: String?,
    ): VirtualDisplayStatus {
        val supported = isDeviceSupportedFn()
        val connected = driverProvider()?.isBinderAlive == true
        val active = connected && displayId != null
        val detail = when {
            !supported -> "Requires Android 11+ secondary display support"
            !connected -> ShizukuVirtualDisplayDriver.lastProbeDetail
                ?: "Bind Shizuku or Wireless ADB sidecar to run apps in background"
            active -> "VirtualDisplay #$displayId (${width}x${height} @ ${densityDpi}dpi)"
            else -> ShizukuVirtualDisplayDriver.lastProbeDetail ?: "Sidecar ready (idle)"
        }
        return VirtualDisplayStatus(
            supported = supported,
            driverConnected = connected,
            active = active,
            displayId = if (active) displayId else null,
            width = if (active) width else 0,
            height = if (active) height else 0,
            densityDpi = if (active) densityDpi else 0,
            routingMode = routingMode,
            activePackage = if (active) activePackage else null,
            detail = detail,
        )
    }

    companion object {
        const val DEFAULT_WIDTH = 1080
        const val DEFAULT_HEIGHT = 2340
        const val DEFAULT_DPI = 420
    }
}
