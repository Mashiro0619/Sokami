package com.mashiro.sokami.localtools

import android.annotation.SuppressLint
import android.content.AttributionSource
import android.content.Context
import android.content.ContextWrapper
import android.hardware.display.DisplayManager
import android.os.SystemClock
import android.util.Log
import java.io.File
import java.lang.reflect.InvocationTargetException
import java.lang.reflect.UndeclaredThrowableException

/**
 * Shell identity helpers & VirtualDisplay flag tiers for Sokami's Shizuku `uid=2000` UserService.
 * Adapted from DSH-Android (Apache-2.0, `ShellIdentity.kt` & `DisplayTiers.kt`).
 */
internal object ShellIdentity {
    const val PACKAGE = "com.android.shell"
    const val UID = 2000
    val ATTRIBUTION_TAG: String? = null
    const val MAX_ERROR = 400

    fun describe(t: Throwable): String {
        var e = t
        while ((e is InvocationTargetException || e is UndeclaredThrowableException) && e.cause != null) {
            e = e.cause!!
        }
        val msg = e.message?.replace(Regex("\\s+"), " ")?.trim().orEmpty()
        return (e.javaClass.simpleName.ifEmpty { e.javaClass.name } + if (msg.isNotEmpty()) ": $msg" else "").take(MAX_ERROR)
    }
}

/**
 * Wraps the system context inside Shizuku's shell-UID process so system services (notably
 * `DisplayManagerService.createVirtualDisplay`) see `com.android.shell` matching uid 2000.
 */
@SuppressLint("PrivateApi", "DiscouragedPrivateApi")
internal class ShellContext(base: Context) : ContextWrapper(base) {
    override fun getPackageName(): String = ShellIdentity.PACKAGE
    override fun getOpPackageName(): String = ShellIdentity.PACKAGE
    override fun getAttributionTag(): String? = ShellIdentity.ATTRIBUTION_TAG
    override fun getApplicationContext(): Context = this

    override fun getAttributionSource(): AttributionSource =
        AttributionSource.Builder(ShellIdentity.UID)
            .setPackageName(ShellIdentity.PACKAGE)
            .setAttributionTag(ShellIdentity.ATTRIBUTION_TAG)
            .build()

    private val displayManager: DisplayManager? by lazy {
        runCatching {
            DisplayManager::class.java.getDeclaredConstructor(Context::class.java)
                .apply { isAccessible = true }
                .newInstance(this)
        }.onFailure { Log.w("SokamiShell", "DisplayManager(ShellContext) unavailable", it) }.getOrNull()
    }

    override fun getSystemService(name: String): Any? = when (name) {
        DISPLAY_SERVICE -> displayManager ?: super.getSystemService(name)
        else -> super.getSystemService(name)
    }

    companion object {
        fun create(): ShellContext {
            val at = Class.forName("android.app.ActivityThread")
            val thread = at.getMethod("currentActivityThread").invoke(null) ?: at.getMethod("systemMain").invoke(null)
            return ShellContext(at.getMethod("getSystemContext").invoke(thread) as Context)
        }
    }
}

/**
 * Ordered `VIRTUAL_DISPLAY_FLAG_*` tiers from full Android 14+ trusted+own-focus isolation
 * down to degraded untrusted virtual displays for OEM ROMs that deny `ADD_TRUSTED_DISPLAY` to shell.
 */
object DisplayTiers {
    const val PUBLIC = 1 shl 0
    const val OWN_CONTENT_ONLY = 1 shl 3
    const val SUPPORTS_TOUCH = 1 shl 6
    const val ROTATES_WITH_CONTENT = 1 shl 7
    const val DESTROY_CONTENT_ON_REMOVAL = 1 shl 8
    const val TRUSTED = 1 shl 10
    const val OWN_DISPLAY_GROUP = 1 shl 11
    const val ALWAYS_UNLOCKED = 1 shl 12
    const val TOUCH_FEEDBACK_DISABLED = 1 shl 13
    const val OWN_FOCUS = 1 shl 14
    const val STEAL_TOP_FOCUS_DISABLED = 1 shl 16

    const val UNTRUSTED = PUBLIC or OWN_CONTENT_ONLY or SUPPORTS_TOUCH or ROTATES_WITH_CONTENT or DESTROY_CONTENT_ON_REMOVAL

    fun tiers(sdk: Int, skipTrusted: Boolean): List<Int> {
        val base = UNTRUSTED or TRUSTED
        val t = base or OWN_DISPLAY_GROUP or ALWAYS_UNLOCKED or TOUCH_FEEDBACK_DISABLED
        val u = t or OWN_FOCUS or STEAL_TOP_FOCUS_DISABLED
        val trusted = listOfNotNull(
            u.takeIf { sdk >= 34 },
            t.takeIf { sdk >= 33 },
            base,
            PUBLIC or OWN_CONTENT_ONLY or TRUSTED,
        )
        val untrusted = listOf(UNTRUSTED, PUBLIC or OWN_CONTENT_ONLY)
        return if (skipTrusted) untrusted else trusted + untrusted
    }

    fun trusted(flags: Int): Boolean = flags and TRUSTED != 0
    fun ownGroup(flags: Int): Boolean = flags and OWN_DISPLAY_GROUP != 0
    fun ownFocus(flags: Int): Boolean = flags and OWN_FOCUS != 0 && trusted(flags)

    fun reclaimMainFocus(focused: Int?, ownFocusDisplays: Set<Int>, mainOn: Boolean): Boolean =
        mainOn && focused != null && focused in ownFocusDisplays

    fun trustedDenied(flags: Int, error: Throwable): Boolean {
        if (!trusted(flags) || error !is SecurityException) return false
        val msg = error.message.orEmpty()
        if (!msg.contains("ADD_TRUSTED_DISPLAY")) return false
        return !ownGroup(flags) || msg.contains("trusted virtual display", ignoreCase = true)
    }

    fun degradedReason(flags: Int, sdk: Int): String? =
        if (trusted(flags)) null else "untrusted display: no ADD_TRUSTED_DISPLAY, SDK $sdk"
}

/** Persists per-boot/per-build `ADD_TRUSTED_DISPLAY` denial so subsequent display creations fail-fast to untrusted. */
internal class TrustedDenial(private val file: File?, private val key: Key) {
    data class Key(val sdk: Int, val fingerprint: String, val bootId: String) {
        fun line(reason: String): String = "$sdk\t${fingerprint.clean()}\t${bootId.clean()}\t${reason.clean()}\n"
        private fun String.clean(): String = replace(Regex("[\\t\\r\\n]"), " ")
    }

    @Volatile private var reason: String? = load()

    fun reason(): String? = reason

    fun remember(reason: String) {
        this.reason = reason
        runCatching { file?.writeText(key.line(reason)) }
    }

    private fun load(): String? = runCatching {
        val p = file?.takeIf { it.exists() }?.readText()?.trimEnd('\n')?.split('\t') ?: return null
        if (p.size < 4) return null
        val now = key.line("").split('\t')
        if (p[0] != now[0] || p[1] != now[1] || p[2] != now[2]) return null
        p[3].ifBlank { null }
    }.getOrNull()

    companion object {
        fun bootId(): String = runCatching { File("/proc/sys/kernel/random/boot_id").readText().trim() }
            .getOrNull()
            ?.takeIf { it.isNotEmpty() }
            ?: ((System.currentTimeMillis() - SystemClock.elapsedRealtime()) / 60_000).toString()
    }
}
