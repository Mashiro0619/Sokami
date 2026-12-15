package com.mashiro.sokami.localtools

import android.content.ClipData
import android.content.ClipboardManager
import android.content.ComponentName
import android.content.Context
import android.content.ServiceConnection
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.PixelFormat
import android.graphics.Rect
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
import java.util.concurrent.atomic.AtomicBoolean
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
 * Pure-Kotlin helper classifying text injection for Android secondary displays (`input -d <id>`).
 * Android's `input text` only supports basic ASCII key-events and treats `%s` as space, which drops
 * CJK/Unicode characters and corrupts literal `%`. Non-ASCII, control/newline, and `%` inputs are
 * routed through clipboard write + `KEYCODE_PASTE` (279) instead.
 */
internal object VirtualDisplayTextInput {
    const val KEYCODE_PASTE = 279

    fun requiresClipboardPaste(text: String): Boolean {
        for (ch in text) {
            if (ch.code < 0x20 || ch.code > 0x7E || ch == '%') return true
        }
        return false
    }

    fun encodeAsciiInputArg(text: String): String = text.replace(" ", "%s")

    fun shellQuote(arg: String): String = "'" + arg.replace("'", "'\"'\"'") + "'"

    fun writeAndroidClipboard(context: Context?, text: String): Boolean {
        if (context == null) return false
        val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager ?: return false
        val clip = ClipData.newPlainText("sokami_vd_input", text)
        if (Looper.myLooper() == Looper.getMainLooper()) {
            return runCatching { cm.setPrimaryClip(clip); true }.getOrDefault(false)
        }
        val mainLooper = Looper.getMainLooper() ?: return runCatching { cm.setPrimaryClip(clip); true }.getOrDefault(false)
        val latch = CountDownLatch(1)
        val ok = AtomicBoolean(false)
        Handler(mainLooper).post {
            ok.set(runCatching { cm.setPrimaryClip(clip); true }.getOrDefault(false))
            latch.countDown()
        }
        return runCatching { latch.await(2, TimeUnit.SECONDS) && ok.get() }.getOrDefault(false)
    }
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
    private val clipboardWriter: (String) -> Boolean = { VirtualDisplayTextInput.writeAndroidClipboard(context, it) },
    private val onUnbind: () -> Unit = {},
) : VirtualDisplaySidecarDriver {
    private class MirrorPump(val stopFlag: AtomicBoolean, val thread: Thread)
    private val mirrorPumps = ConcurrentHashMap<Int, MirrorPump>()

    override val isBinderAlive: Boolean
        get() = runCatching { service.asBinder().pingBinder() }.getOrDefault(false)

    override fun createVirtualDisplay(width: Int, height: Int, densityDpi: Int): Int? {
        if (!isBinderAlive) return null
        val id = runCatching { service.createDisplay(width, height, densityDpi) }.getOrDefault(-1)
        return id.takeIf { it > 0 }
    }

    override fun releaseVirtualDisplay(displayId: Int) {
        stopMirrorPump(displayId)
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

    private fun stopMirrorPump(displayId: Int) {
        val prev = mirrorPumps.remove(displayId) ?: return
        prev.stopFlag.set(true)
        prev.thread.interrupt()
    }

    override fun mirrorDisplayToSurface(displayId: Int, surface: Surface?): Boolean {
        stopMirrorPump(displayId)
        if (surface == null) return true
        if (!isBinderAlive || !surface.isValid) return false
        val stop = AtomicBoolean(false)
        val thread = Thread {
            while (!stop.get() && isBinderAlive && surface.isValid) {
                val png = captureDisplayPng(displayId)
                if (png != null && png.isNotEmpty() && surface.isValid) {
                    val bmp = runCatching { BitmapFactory.decodeByteArray(png, 0, png.size) }.getOrNull()
                    if (bmp != null) {
                        try {
                            val canvas = runCatching { surface.lockCanvas(null) }.getOrNull()
                            if (canvas != null) {
                                try {
                                    canvas.drawBitmap(bmp, null, Rect(0, 0, canvas.width, canvas.height), null)
                                } finally {
                                    runCatching { surface.unlockCanvasAndPost(canvas) }
                                }
                            }
                        } finally {
                            if (!bmp.isRecycled) bmp.recycle()
                        }
                    }
                }
                try {
                    Thread.sleep(MIRROR_FRAME_INTERVAL_MS)
                } catch (_: InterruptedException) {
                    break
                }
            }
        }.apply {
            name = "sokami-vd-mirror-$displayId"
            isDaemon = true
        }
        mirrorPumps[displayId] = MirrorPump(stop, thread)
        thread.start()
        return true
    }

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
        if (text.isEmpty()) return true
        if (VirtualDisplayTextInput.requiresClipboardPaste(text)) {
            val copied = clipboardWriter(text) || runCatching {
                service.exec("cmd clipboard set-text ${shellQuote(text)}", 5_000L).substringBefore('\n') == "0"
            }.getOrDefault(false)
            if (!copied) return false
            val pasted = runCatching {
                service.exec("input -d $displayId keyevent ${VirtualDisplayTextInput.KEYCODE_PASTE}", 8_000L)
            }.getOrNull() ?: return false
            return pasted.substringBefore('\n') == "0"
        }
        val safe = VirtualDisplayTextInput.encodeAsciiInputArg(text)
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
        for (id in mirrorPumps.keys.toList()) {
            stopMirrorPump(id)
        }
        runCatching { onUnbind() }
    }

    companion object {
        private const val MIRROR_FRAME_INTERVAL_MS = 80L
        private val PACKAGE_NAME_RE = Regex("^[a-zA-Z][a-zA-Z0-9_]*(\\.[a-zA-Z][a-zA-Z0-9_]*)+$")
        private fun shellQuote(arg: String): String = VirtualDisplayTextInput.shellQuote(arg)
    }
}

/**
 * Shell-transport-backed [VirtualDisplaySidecarDriver] fallback used for Wireless ADB (`LocalAdbManager`)
 * when Shizuku (`uid=2000` [ShizukuUserServiceDriver] sidecar) is unavailable, and for pure-JVM tests.
 * Uses app-local `DisplayManager` VirtualDisplay + shell `am start --display` / `input -d` / `screencap -d`
 * over the authenticated `uid=2000` transport, with clipboard-paste fallback for Unicode and literal `%`.
 */
class ShizukuVirtualDisplayDriver(
    private val context: Context?,
    private val transport: ShizukuShellTransport,
    private val clipboardWriter: (String) -> Boolean = { VirtualDisplayTextInput.writeAndroidClipboard(context, it) },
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
        if (text.isEmpty()) return true
        if (VirtualDisplayTextInput.requiresClipboardPaste(text)) {
            val copied = clipboardWriter(text) ||
                transport.exec(arrayOf("cmd", "clipboard", "set-text", text), 5_000L).exitCode == 0
            if (!copied) return false
            return transport.exec(
                arrayOf("input", "-d", displayId.toString(), "keyevent", VirtualDisplayTextInput.KEYCODE_PASTE.toString()),
            ).exitCode == 0
        }
        return transport.exec(
            arrayOf("input", "-d", displayId.toString(), "text", VirtualDisplayTextInput.encodeAsciiInputArg(text)),
        ).exitCode == 0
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
            val driver = ShizukuUserServiceDriver(appCtx, svc, onUnbind = {
                mainHandler.post { runCatching { Shizuku.unbindUserService(args, conn, true) } }
            })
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
