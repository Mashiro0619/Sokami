package com.mashiro.sokami.localtools

import android.annotation.SuppressLint
import android.content.ComponentName
import android.graphics.Bitmap
import android.graphics.PixelFormat
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.ImageReader
import android.os.Build
import android.os.Looper
import android.os.PowerManager
import android.util.Log
import android.view.Display
import java.io.ByteArrayOutputStream
import java.io.File
import java.util.concurrent.TimeUnit
import kotlin.system.exitProcess

/**
 * Shizuku UserService running as the Android `shell` user (`uid = 2000`).
 * Provides trusted/degraded background VirtualDisplays with per-display PowerGroup WakeLock,
 * local IME isolation, main-screen focus keeper, FLAG_SECURE blank-frame detection, task movement,
 * and timeout-bounded shell execution.
 * Adapted from DSH-Android (Apache-2.0, `ShellUserService.kt`).
 */
class SokamiShellUserService : ISokamiShellService.Stub() {
    private class Screen(val display: VirtualDisplay, val reader: ImageReader, val flags: Int) {
        var last: Bitmap? = null
        var awake: PowerManager.WakeLock? = null
    }

    private val displays = HashMap<Int, Screen>()
    private val trustedDenial by lazy {
        TrustedDenial(
            File("/data/local/tmp/sokami_vd_untrusted"),
            TrustedDenial.Key(Build.VERSION.SDK_INT, Build.FINGERPRINT.orEmpty(), TrustedDenial.bootId()),
        )
    }
    private val shellContext: ShellContext by lazy { ShellContext.create() }
    @Volatile private var displayError: String? = null
    private var keepingFocus = false

    override fun destroy() {
        synchronized(displays) {
            displays.values.forEach {
                runCatching { it.awake?.release() }
                runCatching { it.display.release() }
                runCatching { it.reader.close() }
                it.last?.let { b -> synchronized(b) { if (!b.isRecycled) b.recycle() } }
            }
            displays.clear()
        }
        exitProcess(0)
    }

    override fun exec(cmd: String, timeoutMs: Long): String {
        val safeTimeout = timeoutMs.coerceIn(500L, 60_000L)
        val p = ProcessBuilder("sh", "-c", cmd).directory(File("/")).redirectErrorStream(true).start()
        val out = StringBuilder()
        val reader = Thread {
            runCatching {
                p.inputStream.bufferedReader().use { r ->
                    val buf = CharArray(8192)
                    while (true) {
                        val n = r.read(buf)
                        if (n < 0) break
                        synchronized(out) {
                            if (out.length < MAX_OUTPUT_CHARS) {
                                out.append(buf, 0, minOf(n, MAX_OUTPUT_CHARS - out.length))
                            }
                        }
                    }
                }
            }
        }.apply { isDaemon = true; start() }
        val done = p.waitFor(safeTimeout, TimeUnit.MILLISECONDS)
        if (!done) p.destroyForcibly()
        reader.join(if (done) 2_000 else 500)
        return "${if (done) p.exitValue() else 124}\n${synchronized(out) { out.toString() }}"
    }

    @SuppressLint("WrongConstant")
    override fun createDisplay(width: Int, height: Int, dpi: Int): Int {
        val failures = ArrayList<String>()
        try {
            if (Looper.myLooper() == null) Looper.prepare()
            val dm = shellContext.getSystemService(DisplayManager::class.java) ?: error("no DisplayManager")
            val reader = ImageReader.newInstance(width, height, PixelFormat.RGBA_8888, 2)
            val denied = trustedDenial.reason()
            if (denied != null) failures += "trusted skipped ($denied)"
            var skipTrusted = denied != null
            for (flags in DisplayTiers.tiers(Build.VERSION.SDK_INT, skipTrusted)) {
                if (skipTrusted && DisplayTiers.trusted(flags)) continue
                val vd = try {
                    dm.createVirtualDisplay("sokami-agent", width, height, dpi, reader.surface, flags)
                } catch (t: Throwable) {
                    Log.w(TAG, "createVirtualDisplay(flags=0x${flags.toString(16)}) failed", t)
                    val why = ShellIdentity.describe(t)
                    failures += "flags 0x${flags.toString(16)}: $why"
                    if (DisplayTiers.trustedDenied(flags, t)) {
                        skipTrusted = true
                        trustedDenial.remember(why)
                    }
                    null
                } ?: continue
                val id = vd.display.displayId
                val screen = Screen(vd, reader, flags)
                if (DisplayTiers.ownGroup(flags)) screen.awake = keepAwake(id)
                synchronized(displays) { displays[id] = screen }
                if (DisplayTiers.ownFocus(flags)) startFocusKeeper()
                if (DisplayTiers.trusted(flags)) setImePolicy(id)
                displayError = null
                return id
            }
            reader.close()
        } catch (t: Throwable) {
            Log.w(TAG, "createDisplay failed", t)
            failures += ShellIdentity.describe(t)
        }
        displayError = failures.joinToString("; ").take(400)
        return -1
    }

    override fun lastDisplayError(): String? = displayError
    override fun displayFlags(displayId: Int): Int = synchronized(displays) { displays[displayId]?.flags } ?: -1
    override fun trustedDisplayDenied(): String? = trustedDenial.reason()

    override fun wakeDisplay(displayId: Int): Boolean {
        val s = synchronized(displays) { displays[displayId] } ?: return false
        synchronized(s) {
            val old = s.awake ?: return false
            runCatching { old.release() }
            s.awake = keepAwake(displayId)
            return s.awake != null
        }
    }

    override fun releaseDisplay(displayId: Int) {
        val s = synchronized(displays) { displays.remove(displayId) } ?: return
        synchronized(s) {
            runCatching { s.awake?.release() }
            runCatching { s.display.release() }
            runCatching { s.reader.close() }
            s.last?.let { b -> synchronized(b) { if (!b.isRecycled) b.recycle() } }
        }
    }

    override fun captureDisplay(displayId: Int, maxWidth: Int): ByteArray? {
        val frame = frame(displayId) ?: return null
        val out = ByteArrayOutputStream()
        synchronized(frame) {
            if (frame.isRecycled) return null
            var targetWidth = if (maxWidth in 1 until frame.width) maxWidth else frame.width
            // Keep IPC payload well below Android's 1 MiB Binder transaction cap (F-P2-22/27).
            repeat(4) {
                out.reset()
                val scaled = if (targetWidth in 1 until frame.width) {
                    Bitmap.createScaledBitmap(frame, targetWidth, (frame.height * targetWidth / frame.width).coerceAtLeast(1), true)
                } else frame
                scaled.compress(Bitmap.CompressFormat.PNG, 100, out)
                if (scaled !== frame) scaled.recycle()
                if (out.size() <= MAX_BINDER_CAPTURE_BYTES || targetWidth <= 320) return out.toByteArray()
                targetWidth = (targetWidth * 3 / 4).coerceAtLeast(320)
            }
        }
        return out.toByteArray()
    }

    override fun frameBlank(displayId: Int): Int {
        val bmp = frame(displayId) ?: return -1
        synchronized(bmp) {
            if (bmp.isRecycled) return -1
            for (y in 0 until 32) {
                for (x in 0 until 32) {
                    val p = bmp.getPixel(x * (bmp.width - 1) / 31, y * (bmp.height - 1) / 31)
                    if ((p shr 16 and 0xff) + (p shr 8 and 0xff) + (p and 0xff) > 6) return 0
                }
            }
        }
        return 1
    }

    private fun frame(displayId: Int): Bitmap? {
        val s = synchronized(displays) { displays[displayId] } ?: return null
        synchronized(s) {
            val image = runCatching { s.reader.acquireLatestImage() }.getOrNull() ?: return s.last
            image.use {
                val plane = it.planes[0]
                val padding = plane.rowStride - plane.pixelStride * it.width
                val bmp = Bitmap.createBitmap(it.width + padding / plane.pixelStride, it.height, Bitmap.Config.ARGB_8888)
                bmp.copyPixelsFromBuffer(plane.buffer)
                val cropped = if (padding == 0) bmp else Bitmap.createBitmap(bmp, 0, 0, it.width, it.height).also { bmp.recycle() }
                s.last?.let { old -> synchronized(old) { if (!old.isRecycled) old.recycle() } }
                s.last = cropped
                return cropped
            }
        }
    }

    @get:SuppressLint("PrivateApi")
    private val taskManager: Any by lazy {
        Class.forName("android.app.ActivityTaskManager").getMethod("getService").invoke(null)!!
    }

    @get:SuppressLint("PrivateApi")
    private val taskInfo: Class<*> by lazy { Class.forName("android.app.TaskInfo") }

    override fun tasks(): String? = try {
        val f = { name: String -> runCatching { taskInfo.getField(name) }.getOrNull() }
        val id = f("taskId")!!
        val display = f("displayId")!!
        val top = f("topActivity")
        val base = f("baseActivity")
        val type = f("topActivityType")
        val visible = f("isVisible")
        allTasks().joinToString("\n") { t ->
            val topC = top?.get(t) as? ComponentName
            val pkg = topC?.packageName ?: (base?.get(t) as? ComponentName)?.packageName ?: ""
            val standard = type?.getInt(t)?.let { it == 0 || it == 1 } ?: true
            val vis = visible?.getBoolean(t)?.let { if (it) 1 else 0 } ?: -1
            "${id.getInt(t)}\t${display.getInt(t)}\t$pkg\t${topC?.className ?: ""}\t${if (standard) 1 else 0}\t$vis"
        }
    } catch (t: Throwable) {
        Log.w(TAG, "tasks failed", t)
        null
    }

    private fun allTasks(): List<Any> {
        val m = taskManager.javaClass.methods.filter { it.name == "getTasks" }.maxByOrNull { it.parameterTypes.size }
            ?: return emptyList()
        var ints = 0
        val args: List<Any?> = m.parameterTypes.map { p ->
            when (p) {
                Int::class.javaPrimitiveType -> if (ints++ == 0) MAX_TASKS else -1
                Boolean::class.javaPrimitiveType -> false
                else -> null
            }
        }
        return (m.invoke(taskManager, *args.toTypedArray()) as? List<*>).orEmpty().filterNotNull()
    }

    override fun moveTask(taskId: Int, displayId: Int): Boolean {
        val viaApi = runCatching {
            taskManager.javaClass.getMethod("moveRootTaskToDisplay", Int::class.java, Int::class.java)
                .invoke(taskManager, taskId, displayId)
            true
        }.onFailure { Log.w(TAG, "moveTask via API failed, trying am", it) }.getOrDefault(false)
        return viaApi || exec("am display move-stack $taskId $displayId", 10_000).substringBefore('\n') == "0"
    }

    private fun startFocusKeeper() {
        synchronized(displays) {
            if (keepingFocus) return
            keepingFocus = true
        }
        Thread {
            while (true) {
                val own = synchronized(displays) {
                    displays.filterValues { DisplayTiers.ownFocus(it.flags) }.keys.toSet().also {
                        if (it.isEmpty()) keepingFocus = false
                    }
                }
                if (own.isEmpty()) return@Thread
                val stuck = runCatching {
                    DisplayTiers.reclaimMainFocus(focusedDisplay(), own, mainOn()) && run {
                        focusMain()
                        focusedDisplay() in own
                    }
                }.onFailure { Log.w(TAG, "focus keeper stopped", it) }
                if (stuck.isFailure) {
                    synchronized(displays) { keepingFocus = false }
                    return@Thread
                }
                Thread.sleep(if (stuck.getOrDefault(false)) FOCUS_POLL_MS * 10 else FOCUS_POLL_MS)
            }
        }.apply { name = "sokami-focus-keeper"; isDaemon = true }.start()
    }

    private fun focusedDisplay(): Int? {
        val info = taskManager.javaClass.getMethod("getFocusedRootTaskInfo").invoke(taskManager) ?: return null
        return taskInfo.getField("displayId").getInt(info)
    }

    private fun mainOn(): Boolean =
        shellContext.getSystemService(DisplayManager::class.java)?.getDisplay(Display.DEFAULT_DISPLAY)?.state == Display.STATE_ON

    private fun focusMain() {
        val viaTop = runCatching {
            taskManager.javaClass.getMethod("focusTopTask", Int::class.java).invoke(taskManager, Display.DEFAULT_DISPLAY)
        }
        if (viaTop.isSuccess) return
        val top = allTasks().firstOrNull { taskInfo.getField("displayId").getInt(it) == Display.DEFAULT_DISPLAY } ?: return
        taskManager.javaClass.getMethod("setFocusedTask", Int::class.java)
            .invoke(taskManager, taskInfo.getField("taskId").getInt(top))
    }

    private fun keepAwake(displayId: Int): PowerManager.WakeLock? = runCatching {
        val pm = shellContext.getSystemService(PowerManager::class.java) ?: error("no PowerManager")
        @Suppress("DEPRECATION")
        val flags = PowerManager.SCREEN_BRIGHT_WAKE_LOCK or PowerManager.ACQUIRE_CAUSES_WAKEUP
        val m = PowerManager::class.java.getMethod("newWakeLock", Int::class.java, String::class.java, Int::class.java)
        (m.invoke(pm, flags, "sokami:agent-screen", displayId) as PowerManager.WakeLock).apply {
            setReferenceCounted(false)
            acquire(WAKE_LOCK_TIMEOUT_MS)
        }
    }.onFailure { Log.w(TAG, "agent display wake lock failed", it) }.getOrNull()

    @SuppressLint("PrivateApi")
    private fun setImePolicy(displayId: Int) {
        runCatching {
            val wm = Class.forName("android.view.WindowManagerGlobal").getMethod("getWindowManagerService").invoke(null)!!
            wm.javaClass.getMethod("setDisplayImePolicy", Int::class.java, Int::class.java).invoke(wm, displayId, 0)
        }.onFailure { Log.w(TAG, "setDisplayImePolicy failed", it) }
    }

    companion object {
        private const val TAG = "SokamiShellSvc"
        private const val MAX_OUTPUT_CHARS = 64_000
        private const val MAX_TASKS = 64
        private const val FOCUS_POLL_MS = 350L
        private const val MAX_BINDER_CAPTURE_BYTES = 650 * 1024
        private const val WAKE_LOCK_TIMEOUT_MS = 10 * 60 * 1000L
    }
}
