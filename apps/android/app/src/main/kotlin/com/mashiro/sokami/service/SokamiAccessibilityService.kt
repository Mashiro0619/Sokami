package com.mashiro.sokami.service

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.content.Intent
import android.graphics.Path
import android.graphics.Rect
import android.os.Build
import android.os.Bundle
import android.os.Looper
import android.view.WindowManager
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import com.mashiro.sokami.localtools.AccessibilityBridge
import com.mashiro.sokami.localtools.AccessibilityDriver
import com.mashiro.sokami.localtools.SensitiveAndroidPackages
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull
import kotlin.coroutines.resume

/**
 * Optional Level 1 rootless Android AccessibilityService bridging screen node reading,
 * clicks, text input, and navigation actions into `:local-tools`.
 * - Redacts `node.isPassword` fields (never sends passwords/PINs to LLMs).
 * - Blocks self-package clicks so the Agent can NEVER tap its own approval dialogs!
 * - Caps traversal depth/nodes to prevent `StackOverflowError`.
 * - Preserves full `pkg:id/name` view resource IDs so `clickNodeByTextOrId` matches reliably.
 * - Awaits gesture completion callback before returning so `ScreenActionMutex` serializes cleanly.
 */
class SokamiAccessibilityService : AccessibilityService(), AccessibilityDriver {
    override fun onServiceConnected() {
        super.onServiceConnected()
        AccessibilityBridge.driver = this
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) = Unit

    override fun onInterrupt() = Unit

    override fun onUnbind(intent: Intent?): Boolean {
        if (AccessibilityBridge.driver === this) AccessibilityBridge.driver = null
        return super.onUnbind(intent)
    }

    override fun onDestroy() {
        if (AccessibilityBridge.driver === this) AccessibilityBridge.driver = null
        super.onDestroy()
    }

    override fun readScreenTree(maxNodes: Int): String {
        val root = runCatching { rootInActiveWindow }.getOrNull() ?: return "(no active window accessible)"
        try {
            // Fail-closed: block missing package, Sokami itself, and sensitive system privilege windows.
            if (SensitiveAndroidPackages.isBlocked(root.packageName?.toString(), packageName)) {
                return "(blocked: active window is a protected/sensitive package)"
            }
            val lines = mutableListOf<String>()
            val rect = Rect()
            var visited = 0

            fun walk(node: AccessibilityNodeInfo?, depth: Int) {
                if (node == null || lines.size >= maxNodes || depth > MAX_DEPTH || visited >= MAX_VISITED) return
                visited++
                runCatching {
                    if (!node.isVisibleToUser) return
                    val isPwd = node.isPassword
                    val txt = if (isPwd) "" else node.text?.toString()?.trim().orEmpty()
                    val desc = if (isPwd) "" else node.contentDescription?.toString()?.trim().orEmpty()
                    val id = node.viewIdResourceName?.trim().orEmpty()
                    val interesting = isPwd || txt.isNotEmpty() || desc.isNotEmpty() || node.isClickable || node.isEditable
                    if (interesting) {
                        node.getBoundsInScreen(rect)
                        val indent = "  ".repeat(depth.coerceAtMost(6))
                        val cls = node.className?.toString()?.substringAfterLast('.') ?: "View"
                        val flags = buildList {
                            if (node.isClickable) add("click")
                            if (node.isEditable) add("edit")
                            if (node.isFocused) add("focus")
                            if (isPwd) add("password")
                        }.joinToString(",")
                        val label = when {
                            isPwd -> "[PASSWORD REDACTED]"
                            txt.isNotEmpty() -> "\"${txt.take(80)}\""
                            desc.isNotEmpty() -> "[${desc.take(80)}]"
                            else -> ""
                        }
                        val idTag = if (id.isNotEmpty()) "#$id " else ""
                        lines.add("$indent$cls $idTag$label ($flags) @${rect.centerX()},${rect.centerY()}")
                    }
                    val count = node.childCount
                    for (i in 0 until count) {
                        if (lines.size >= maxNodes || visited >= MAX_VISITED) break
                        val child = node.getChild(i) ?: continue
                        try {
                            walk(child, depth + 1)
                        } finally {
                            recycleCompat(child)
                        }
                    }
                }
            }
            walk(root, 0)
            return if (lines.isEmpty()) "(no visible nodes)" else lines.joinToString("\n")
        } finally {
            recycleCompat(root)
        }
    }

    override fun clickNodeByTextOrId(query: String): Boolean {
        val root = runCatching { rootInActiveWindow }.getOrNull() ?: return false
        try {
            // Fail-closed: block missing package, Sokami itself, and sensitive system privilege windows (P1-27).
            if (SensitiveAndroidPackages.isBlocked(root.packageName?.toString(), packageName)) return false
            val byId = if (query.contains(":id/")) {
                runCatching { root.findAccessibilityNodeInfosByViewId(query) }.getOrNull().orEmpty()
            } else emptyList()
            try {
                if (byId.any { clickOrParent(it) }) return true
            } finally {
                byId.forEach(::recycleCompat)
            }
            val byText = runCatching { root.findAccessibilityNodeInfosByText(query) }.getOrNull().orEmpty()
            return try {
                byText.any { clickOrParent(it) }
            } finally {
                byText.forEach(::recycleCompat)
            }
        } finally {
            recycleCompat(root)
        }
    }

    private fun clickOrParent(node: AccessibilityNodeInfo): Boolean {
        if (node.isClickable) return runCatching { node.performAction(AccessibilityNodeInfo.ACTION_CLICK) }.getOrDefault(false)
        var cur = runCatching { node.parent }.getOrNull()
        var hops = 0
        while (cur != null && hops < 6) {
            val next = if (cur.isClickable) {
                val ok = runCatching { cur.performAction(AccessibilityNodeInfo.ACTION_CLICK) }.getOrDefault(false)
                recycleCompat(cur)
                return ok
            } else {
                runCatching { cur.parent }.getOrNull()
            }
            recycleCompat(cur)
            cur = next
            hops++
        }
        if (cur != null) recycleCompat(cur)
        return false
    }

    private fun currentScreenBounds(): Rect {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            val wm = getSystemService(WindowManager::class.java)
            if (wm != null) return wm.maximumWindowMetrics.bounds
        }
        val metrics = resources.displayMetrics
        return Rect(0, 0, metrics.widthPixels, metrics.heightPixels)
    }

    /** Fail-closed check ensuring `(x, y)` cannot hit Sokami or any sensitive system window (incl. split-screen/overlays). */
    private fun isCoordinateProtected(x: Int, y: Int): Boolean {
        val visibleWindows = runCatching { windows }.getOrNull().orEmpty()
        var inspectedAny = false
        val bounds = Rect()
        for (win in visibleWindows) {
            runCatching { win.getBoundsInScreen(bounds) }
            if (!bounds.contains(x, y)) continue
            inspectedAny = true
            val wRoot = runCatching { win.root }.getOrNull()
            val pkg = try {
                wRoot?.packageName?.toString()
            } finally {
                if (wRoot != null) recycleCompat(wRoot)
            }
            if (SensitiveAndroidPackages.isBlocked(pkg, packageName)) return true
        }
        val activeRoot = runCatching { rootInActiveWindow }.getOrNull() ?: return true
        val activePkg = try {
            activeRoot.packageName?.toString()
        } finally {
            recycleCompat(activeRoot)
        }
        if (SensitiveAndroidPackages.isBlocked(activePkg, packageName)) return true
        // If multi-window API returned windows but none covered (x, y), reject unverified tap coordinates.
        if (visibleWindows.isNotEmpty() && !inspectedAny) return true
        return false
    }

    override suspend fun clickCoordinates(x: Int, y: Int): Boolean {
        val screenBounds = currentScreenBounds()
        if (x < screenBounds.left || y < screenBounds.top || x >= screenBounds.right || y >= screenBounds.bottom) {
            return false
        }
        if (isCoordinateProtected(x, y)) return false

        val path = Path().apply { moveTo(x.toFloat(), y.toFloat()) }
        val stroke = GestureDescription.StrokeDescription(path, 0L, 60L)
        val desc = GestureDescription.Builder().addStroke(stroke).build()
        if (Looper.myLooper() == Looper.getMainLooper()) {
            return dispatchGesture(desc, null, null)
        }
        return withTimeoutOrNull(750L) {
            suspendCancellableCoroutine { cont ->
                val queued = dispatchGesture(
                    desc,
                    object : GestureResultCallback() {
                        override fun onCompleted(gestureDescription: GestureDescription?) {
                            if (cont.isActive) cont.resume(true)
                        }

                        override fun onCancelled(gestureDescription: GestureDescription?) {
                            if (cont.isActive) cont.resume(false)
                        }
                    },
                    null,
                )
                if (!queued && cont.isActive) cont.resume(false)
            }
        } ?: false
    }

    override fun inputText(text: String): Boolean {
        val root = runCatching { rootInActiveWindow }.getOrNull() ?: return false
        try {
            if (SensitiveAndroidPackages.isBlocked(root.packageName?.toString(), packageName)) return false
            val focused = runCatching { root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT) }.getOrNull() ?: return false
            return try {
                if (focused.isPassword) return false
                val args = Bundle().apply {
                    putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text)
                }
                focused.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
            } finally {
                recycleCompat(focused)
            }
        } finally {
            recycleCompat(root)
        }
    }

    override fun performGlobal(action: String): Boolean {
        val code = when (action) {
            "back" -> GLOBAL_ACTION_BACK
            "home" -> GLOBAL_ACTION_HOME
            "recents" -> GLOBAL_ACTION_RECENTS
            "notifications" -> GLOBAL_ACTION_NOTIFICATIONS
            else -> return false
        }
        return performGlobalAction(code)
    }

    @Suppress("DEPRECATION")
    private fun recycleCompat(node: AccessibilityNodeInfo) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            runCatching { node.recycle() }
        }
    }

    companion object {
        private const val MAX_DEPTH = 24
        private const val MAX_VISITED = 600
    }
}
