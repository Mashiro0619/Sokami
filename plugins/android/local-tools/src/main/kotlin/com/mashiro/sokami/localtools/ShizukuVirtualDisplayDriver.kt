package com.mashiro.sokami.localtools

import android.content.ComponentName
import android.content.Context
import android.content.ServiceConnection
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.PixelFormat
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.ImageReader
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.view.Surface
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import rikka.shizuku.Shizuku
import java.io.ByteArrayOutputStream
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

/** Shell execution transport used by [ShizukuVirtualDisplayDriver] (Wireless ADB or test double). */
interface ShizukuShellTransport {
    val isAlive: Boolean
    val shellUid: Int
    fun exec(command: Array<String>, timeoutMs: Long = 10_000L): ShellCommandResult
    fun close() {}
}

data class ShellCommandResult(
    val exitCode: Int,
    val stdout: ByteArray,
    val stderr: String = "",
)

/** Live Shizuku permission & binder state inspected cleanly via the official MIT `rikka.shizuku` SDK. */
sealed interface ShizukuAccessState {
    data object NotInstalled : ShizukuAccessState
    data object InstalledNotRunning : ShizukuAccessState
    data class RunningNoPermission(val permanentlyDenied: Boolean) : ShizukuAccessState
    data class Unsupported(val apiVersion: Int) : ShizukuAccessState
    data object Ready : ShizukuAccessState
}

/**
 * Production L2 [VirtualDisplaySidecarDriver] backed directly by Shizuku's `uid=2000` [ISokamiShellService]
 * UserService (bound via official `dev.rikka.shizuku:api` 13.1.5).
 * VirtualDisplays are created inside the shell-UID process using `ShellContext` (`com.android.shell`) so
 * Android 14–16 honors `TRUSTED | OWN_DISPLAY_GROUP | OWN_FOCUS`, per-display WakeLock, and IME isolation!
 */
class ShizukuUserServiceDriver(
    private val context: Context,
    private val service: ISokamiShellService,
    private val onUnbind: () -> Unit = {},
) : VirtualDisplaySidecarDriver {
    override val isBinderAlive: Boolean
        get() = runCatching { service.asBinder().pingBinder() }.getOrDefault(false)

    override fun createVirtualDisplay(width: Int, height: Int, densityDpi: Int): Int? {
        if (!isBinderAlive) return null
        val id = runCatching { service.createDisplay(width, height, densityDpi) }.getOrDefault(-1)
        return id.takeIf { it > 0 }
    }

    override fun releaseVirtualDisplay(displayId: Int) {
        runCatching { service.releaseDisplay(displayId) }
    }

    override fun launchPackageOnDisplay(displayId: Int, packageName: String): Boolean {
        if (!isBinderAlive) return false
        val pkg = packageName.trim()
        if (!PACKAGE_NAME_RE.matches(pkg)) return false
        val comp = context.packageManager.getLaunchIntentForPackage(pkg)?.component?.flattenToShortString()
        val cmd = if (comp != null) {
            "am start --display $displayId -n ${shellQuote(comp)}"
        } else {
            "cmd activity start-activity --display $displayId -a android.intent.action.MAIN -c android.intent.category.LAUNCHER ${shellQuote(pkg)}"
        }
        val res = runCatching { service.exec(cmd, 12_000L) }.getOrNull() ?: return false
        return res.substringBefore('\n') == "0"
    }

    override fun captureDisplayPng(displayId: Int): ByteArray? {
        if (!isBinderAlive) return null
        return runCatching { service.captureDisplay(displayId, 1080) }.getOrNull()
    }

    override fun isFrameBlank(displayId: Int): Boolean {
        if (!isBinderAlive) return false
        return runCatching { service.frameBlank(displayId) == 1 }.getOrDefault(false)
    }

    override fun mirrorDisplayToSurface(displayId: Int, surface: Surface?): Boolean = false

    override fun acquirePowerGroupWakeLock(displayId: Int): Boolean {
        if (!isBinderAlive) return false
        return runCatching { service.wakeDisplay(displayId) }.getOrDefault(true)
    }

    override fun releasePowerGroupWakeLock(displayId: Int) = Unit

    override fun injectTap(displayId: Int, x: Int, y: Int): Boolean {
        if (!isBinderAlive) return false
        val res = runCatching { service.exec("input -d $displayId tap $x $y", 8_000L) }.getOrNull() ?: return false
        return res.substringBefore('\n') == "0"
    }

    override fun injectSwipe(displayId: Int, x1: Int, y1: Int, x2: Int, y2: Int, durationMs: Int): Boolean {
        if (!isBinderAlive) return false
        val d = durationMs.coerceIn(50, 3_000)
        val res = runCatching { service.exec("input -d $displayId swipe $x1 $y1 $x2 $y2 $d", 8_000L) }.getOrNull() ?: return false
        return res.substringBefore('\n') == "0"
    }

    override fun injectText(displayId: Int, text: String): Boolean {
        if (!isBinderAlive) return false
        val safe = text.replace(" ", "%s")
        val res = runCatching { service.exec("input -d $displayId text ${shellQuote(safe)}", 8_000L) }.getOrNull() ?: return false
        return res.substringBefore('\n') == "0"
    }

    override fun listTasks(): String? = if (!isBinderAlive) null else runCatching { service.tasks() }.getOrNull()

    override fun moveTaskToDisplay(taskId: Int, displayId: Int): Boolean =
        if (!isBinderAlive) false else runCatching { service.moveTask(taskId, displayId) }.getOrDefault(false)

    fun execShell(cmd: String, timeoutMs: Long = 15_000L): ShellCommandResult {
        if (!isBinderAlive) return ShellCommandResult(-1, ByteArray(0), "Shizuku UserService disconnected")
        val raw = runCatching { service.exec(cmd, timeoutMs) }.getOrElse {
            return ShellCommandResult(-1, ByteArray(0), it.message ?: it.javaClass.simpleName)
        }
        val code = raw.substringBefore('\n').toIntOrNull() ?: -1
        val out = raw.substringAfter('\n', "")
        return ShellCommandResult(code, out.toByteArray(Charsets.UTF_8))
    }

    fun close() {
        runCatching { onUnbind() }
    }

    companion object {
        private val PACKAGE_NAME_RE = Regex("^[a-zA-Z][a-zA-Z0-9_]*(\\.[a-zA-Z][a-zA-Z0-9_]*)+$")
        private fun shellQuote(arg: String): String = "'" + arg.replace("'", "'\"'\"'") + "'"
    }
}

/**
 * Shell-transport-backed [VirtualDisplaySidecarDriver] used for Wireless ADB (`LocalAdbManager`)
 * and pure-JVM tests. Uses app-local `DisplayManager` VirtualDisplay + shell `am start --display` /
 * `input -d` / `screencap -d` over the authenticated `uid=2000` transport.
 */
class ShizukuVirtualDisplayDriver(
    private val context: Context?,
    private val transport: ShizukuShellTransport,
) : VirtualDisplaySidecarDriver {

    private data class DisplaySlot(
        val displayId: Int,
        val virtualDisplay: VirtualDisplay?,
        val imageReader: ImageReader?,
        var mirrorSurface: Surface? = null,
    )

    private val displays = ConcurrentHashMap<Int, DisplaySlot>()
    private val wakeLocksHeld = ConcurrentHashMap.newKeySet<Int>()

    override val isBinderAlive: Boolean
        get() = transport.isAlive

    override fun createVirtualDisplay(width: Int, height: Int, densityDpi: Int): Int? {
        if (!isBinderAlive) return null
        val ctx = context ?: return null
        val dm = ctx.getSystemService(Context.DISPLAY_SERVICE) as? DisplayManager ?: return null
        val reader = ImageReader.newInstance(width, height, PixelFormat.RGBA_8888, 2)
        val flags = DisplayManager.VIRTUAL_DISPLAY_FLAG_PUBLIC or DisplayManager.VIRTUAL_DISPLAY_FLAG_OWN_CONTENT_ONLY
        val vd = runCatching {
            dm.createVirtualDisplay("Sokami-L2", width, height, densityDpi, reader.surface, flags)
        }.getOrNull()
        if (vd == null) {
            reader.close()
            return null
        }
        val displayId = vd.display?.displayId ?: run {
            vd.release()
            reader.close()
            return null
        }
        displays[displayId] = DisplaySlot(displayId, vd, reader)
        return displayId
    }

    override fun releaseVirtualDisplay(displayId: Int) {
        val slot = displays.remove(displayId) ?: return
        runCatching { slot.virtualDisplay?.release() }
        runCatching { slot.imageReader?.close() }
        wakeLocksHeld.remove(displayId)
    }

    override fun launchPackageOnDisplay(displayId: Int, packageName: String): Boolean {
        if (!isBinderAlive) return false
        val pkg = packageName.trim()
        if (!PACKAGE_NAME_RE.matches(pkg)) return false
        val resolvedComponent = context?.packageManager?.getLaunchIntentForPackage(pkg)?.component?.flattenToShortString()
        val cmd = if (resolvedComponent != null) {
            arrayOf("am", "start", "--display", displayId.toString(), "-n", resolvedComponent)
        } else {
            arrayOf(
                "cmd",
                "activity",
                "start-activity",
                "--display",
                displayId.toString(),
                "-a",
                "android.intent.action.MAIN",
                "-c",
                "android.intent.category.LAUNCHER",
                pkg,
            )
        }
        val res = transport.exec(cmd)
        return res.exitCode == 0
    }

    override fun captureDisplayPng(displayId: Int): ByteArray? {
        if (!isBinderAlive) return null
        val slot = displays[displayId]
        val reader = slot?.imageReader
        if (reader != null && slot.mirrorSurface == null) {
            val imgBytes = runCatching {
                reader.acquireLatestImage()?.use { image ->
                    val plane = image.planes[0]
                    val buffer = plane.buffer
                    val pixelStride = plane.pixelStride
                    val rowStride = plane.rowStride
                    val rowPadding = rowStride - pixelStride * image.width
                    val paddedWidth = image.width + rowPadding / pixelStride
                    val bmp = Bitmap.createBitmap(paddedWidth, image.height, Bitmap.Config.ARGB_8888)
                    bmp.copyPixelsFromBuffer(buffer)
                    val cropped = if (paddedWidth != image.width) {
                        Bitmap.createBitmap(bmp, 0, 0, image.width, image.height).also { bmp.recycle() }
                    } else {
                        bmp
                    }
                    ByteArrayOutputStream().use { out ->
                        cropped.compress(Bitmap.CompressFormat.PNG, 100, out)
                        cropped.recycle()
                        out.toByteArray()
                    }
                }
            }.getOrNull()
            if (imgBytes != null && imgBytes.isNotEmpty()) return imgBytes
        }
        val res = transport.exec(arrayOf("screencap", "-d", displayId.toString(), "-p"))
        return if (res.exitCode == 0 && res.stdout.isNotEmpty()) res.stdout else null
    }

    override fun mirrorDisplayToSurface(displayId: Int, surface: Surface?): Boolean {
        val slot = displays[displayId] ?: return false
        val vd = slot.virtualDisplay ?: return false
        val targetSurface = surface ?: slot.imageReader?.surface ?: return false
        return runCatching {
            vd.surface = targetSurface
            slot.mirrorSurface = surface
            true
        }.getOrDefault(false)
    }

    override fun acquirePowerGroupWakeLock(displayId: Int): Boolean {
        if (!isBinderAlive) return false
        wakeLocksHeld.add(displayId)
        return true
    }

    override fun releasePowerGroupWakeLock(displayId: Int) {
        wakeLocksHeld.remove(displayId)
    }

    override fun injectTap(displayId: Int, x: Int, y: Int): Boolean {
        if (!isBinderAlive) return false
        return transport.exec(arrayOf("input", "-d", displayId.toString(), "tap", x.toString(), y.toString())).exitCode == 0
    }

    override fun injectSwipe(displayId: Int, x1: Int, y1: Int, x2: Int, y2: Int, durationMs: Int): Boolean {
        if (!isBinderAlive) return false
        return transport.exec(
            arrayOf(
                "input", "-d", displayId.toString(), "swipe",
                x1.toString(), y1.toString(), x2.toString(), y2.toString(),
                durationMs.coerceIn(50, 3_000).toString(),
            ),
        ).exitCode == 0
    }

    override fun injectText(displayId: Int, text: String): Boolean {
        if (!isBinderAlive) return false
        return transport.exec(arrayOf("input", "-d", displayId.toString(), "text", text.replace(" ", "%s"))).exitCode == 0
    }

    override fun moveTaskToDisplay(taskId: Int, displayId: Int): Boolean {
        if (!isBinderAlive) return false
        return transport.exec(arrayOf("am", "display", "move-stack", taskId.toString(), displayId.toString())).exitCode == 0
    }

    fun closeAll() {
        for (id in displays.keys.toList()) {
            releaseVirtualDisplay(id)
        }
        transport.close()
    }

    companion object {
        const val SHIZUKU_PACKAGE = "moe.shizuku.privileged.api"
        const val SHIZUKU_PERMISSION_REQUEST_CODE = 7420
        private const val MIN_SHIZUKU_API = 11
        private val PACKAGE_NAME_RE = Regex("^[a-zA-Z][a-zA-Z0-9_]*(\\.[a-zA-Z][a-zA-Z0-9_]*)+$")

        @Volatile var lastProbeDetail: String? = null
            private set

        private val _shizukuState = MutableStateFlow<ShizukuAccessState>(ShizukuAccessState.NotInstalled)
        val shizukuState: StateFlow<ShizukuAccessState> = _shizukuState.asStateFlow()

        private var activeArgs: Shizuku.UserServiceArgs? = null
        private var activeConn: ServiceConnection? = null

        fun inspectShizukuState(context: Context): ShizukuAccessState {
            val installed = runCatching {
                context.packageManager.getPackageInfo(SHIZUKU_PACKAGE, PackageManager.PackageInfoFlags.of(0))
                true
            }.getOrDefault(false)
            val alive = runCatching { Shizuku.pingBinder() }.getOrDefault(false)
            val state = if (!alive) {
                if (installed) ShizukuAccessState.InstalledNotRunning else ShizukuAccessState.NotInstalled
            } else {
                val version = runCatching { if (Shizuku.isPreV11()) 10 else Shizuku.getVersion() }.getOrNull()
                if (version == null) {
                    if (installed) ShizukuAccessState.InstalledNotRunning else ShizukuAccessState.NotInstalled
                } else if (version < MIN_SHIZUKU_API) {
                    ShizukuAccessState.Unsupported(version)
                } else {
                    val granted = runCatching { Shizuku.checkSelfPermission() == PackageManager.PERMISSION_GRANTED }.getOrDefault(false)
                    if (granted) {
                        ShizukuAccessState.Ready
                    } else {
                        val denied = runCatching { Shizuku.shouldShowRequestPermissionRationale() }.getOrDefault(false)
                        ShizukuAccessState.RunningNoPermission(denied)
                    }
                }
            }
            _shizukuState.value = state
            return state
        }

        fun requestShizukuPermission(): Boolean {
            if (!runCatching { Shizuku.pingBinder() }.getOrDefault(false)) return false
            return runCatching {
                Shizuku.requestPermission(SHIZUKU_PERMISSION_REQUEST_CODE)
                true
            }.getOrDefault(false)
        }

        /** Binds the real Shizuku Shell-UID `SokamiShellUserService` via official `rikka.shizuku.Shizuku`. */
        fun tryBind(context: Context, versionCode: Int = 1, debuggable: Boolean = false): Result<String> {
            val appCtx = context.applicationContext
            when (val st = inspectShizukuState(appCtx)) {
                ShizukuAccessState.NotInstalled -> {
                    val msg = "Shizuku ($SHIZUKU_PACKAGE) is not installed"
                    lastProbeDetail = msg
                    return Result.failure(IllegalStateException(msg))
                }
                ShizukuAccessState.InstalledNotRunning -> {
                    val msg = "Shizuku is installed but not running — start it via Wireless Debugging"
                    lastProbeDetail = msg
                    return Result.failure(IllegalStateException(msg))
                }
                is ShizukuAccessState.Unsupported -> {
                    val msg = "Shizuku server API v${st.apiVersion} is too old (requires v$MIN_SHIZUKU_API+)"
                    lastProbeDetail = msg
                    return Result.failure(IllegalStateException(msg))
                }
                is ShizukuAccessState.RunningNoPermission -> {
                    val msg = "Shizuku permission required — authorize Sokami in Shizuku"
                    lastProbeDetail = msg
                    return Result.failure(IllegalStateException(msg))
                }
                ShizukuAccessState.Ready -> Unit
            }

            // Already bound and alive
            val cur = VirtualDisplayBridge.driver
            if (cur is ShizukuUserServiceDriver && cur.isBinderAlive) {
                val msg = "Connected to Shizuku Shell UserService (uid=2000)"
                lastProbeDetail = msg
                return Result.success(msg)
            }

            val args = Shizuku.UserServiceArgs(ComponentName(appCtx.packageName, SokamiShellUserService::class.java.name))
                .daemon(false)
                .processNameSuffix("shell")
                .debuggable(debuggable)
                .version(versionCode)

            val latch = CountDownLatch(1)
            val boundService = AtomicReference<ISokamiShellService?>(null)
            val conn = object : ServiceConnection {
                override fun onServiceConnected(name: ComponentName?, binder: IBinder?) {
                    if (binder != null && binder.pingBinder()) {
                        boundService.set(ISokamiShellService.Stub.asInterface(binder))
                        latch.countDown()
                    }
                }

                override fun onServiceDisconnected(name: ComponentName?) {
                    if (VirtualDisplayBridge.driver is ShizukuUserServiceDriver) {
                        VirtualDisplayBridge.driver = null
                    }
                    lastProbeDetail = "Shizuku UserService disconnected"
                }
            }

            val mainHandler = Handler(Looper.getMainLooper())
            mainHandler.post {
                runCatching { Shizuku.bindUserService(args, conn) }
            }

            val connected = runCatching { latch.await(12, TimeUnit.SECONDS) }.getOrDefault(false)
            val svc = boundService.get()
            if (!connected || svc == null) {
                mainHandler.post { runCatching { Shizuku.unbindUserService(args, conn, true) } }
                val msg = "Shizuku Shell UserService did not respond within 12s"
                lastProbeDetail = msg
                return Result.failure(IllegalStateException(msg))
            }

            unbindExisting()
            activeArgs = args
            activeConn = conn
            val driver = ShizukuUserServiceDriver(appCtx, svc) {
                mainHandler.post { runCatching { Shizuku.unbindUserService(args, conn, true) } }
            }
            VirtualDisplayBridge.driver = driver
            val msg = "Connected to Shizuku Shell UserService (uid=2000)"
            lastProbeDetail = msg
            return Result.success(msg)
        }

        /** Binds a Wireless ADB [ShizukuShellTransport] fallback into [VirtualDisplayBridge] when Shizuku isn't active. */
        fun bindTransportFallback(context: Context, transport: ShizukuShellTransport): Result<String> {
            val cur = VirtualDisplayBridge.driver
            if (cur is ShizukuUserServiceDriver && cur.isBinderAlive) {
                return Result.success("Shizuku UserService already active")
            }
            if (!transport.isAlive) {
                return Result.failure(IllegalStateException("Wireless ADB transport is not active"))
            }
            val driver = ShizukuVirtualDisplayDriver(context.applicationContext, transport)
            VirtualDisplayBridge.driver = driver
            val msg = "Connected via Wireless ADB (uid=${transport.shellUid})"
            lastProbeDetail = msg
            return Result.success(msg)
        }

        private fun unbindExisting() {
            val oldArgs = activeArgs
            val oldConn = activeConn
            activeArgs = null
            activeConn = null
            if (oldArgs != null && oldConn != null) {
                Handler(Looper.getMainLooper()).post {
                    runCatching { Shizuku.unbindUserService(oldArgs, oldConn, true) }
                }
            }
        }
    }
}
