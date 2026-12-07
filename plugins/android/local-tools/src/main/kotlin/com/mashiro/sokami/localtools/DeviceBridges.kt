package com.mashiro.sokami.localtools

import android.Manifest
import android.content.ClipboardManager
import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.BatteryManager
import android.os.Build
import android.os.Environment
import android.os.StatFs
import android.provider.Settings
import androidx.core.content.ContextCompat
import com.mashiro.sokami.core.CapabilityId
import com.mashiro.sokami.core.CapabilityInfo
import com.mashiro.sokami.core.CapabilityLevel
import com.mashiro.sokami.core.RiskLevel
import com.mashiro.sokami.core.UrlSecurity
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.util.Locale

data class ActiveNotificationRecord(
    val packageName: String,
    val title: String,
    val text: String,
    val postedAt: Long,
)

/** Global serialization lock ensuring screen-control gestures never interleave concurrently. */
object ScreenActionMutex {
    val mutex = Mutex()
}

/** High-privilege Android packages blocked from automated Accessibility interaction and `open_app` (P1-27). */
object SensitiveAndroidPackages {
    private val EXACT_BLOCKED = setOf(
        "com.android.settings",
        "com.android.permissioncontroller",
        "com.google.android.permissioncontroller",
        "com.android.packageinstaller",
        "com.google.android.packageinstaller",
        "com.android.systemui",
        "com.android.vpndialogs",
        "com.android.certinstaller",
        "com.android.keychain",
        "moe.shizuku.privileged.api",
    )

    /** Fail-closed check: blocks null/blank package names, Sokami itself, and sensitive system/privilege packages. */
    fun isBlocked(targetPackage: String?, selfPackage: String): Boolean {
        val pkg = targetPackage?.trim()?.lowercase(Locale.ROOT)
        if (pkg.isNullOrEmpty()) return true
        if (pkg == selfPackage.lowercase(Locale.ROOT)) return true
        if (pkg in EXACT_BLOCKED) return true
        return pkg.endsWith(".permissioncontroller") || pkg.endsWith(".packageinstaller")
    }
}

/** Process-local bridge registered by `SokamiAccessibilityService` while connected. */
interface AccessibilityDriver {
    fun readScreenTree(maxNodes: Int = 80): String
    fun clickNodeByTextOrId(query: String): Boolean
    suspend fun clickCoordinates(x: Int, y: Int): Boolean
    fun inputText(text: String): Boolean
    fun performGlobal(action: String): Boolean
}

object AccessibilityBridge {
    @Volatile var driver: AccessibilityDriver? = null
    val isConnected: Boolean get() = driver != null
}

/** Process-local bridge populated by `SokamiNotificationListenerService` while bound. */
interface NotificationDriver {
    fun listActiveNotifications(limit: Int = 30): List<ActiveNotificationRecord>
}

object NotificationBridge {
    @Volatile var driver: NotificationDriver? = null
    val isConnected: Boolean get() = driver != null
}

/**
 * Passive Level 0 / 1 / 2 Android capability inspector.
 * Calling [inspectAll] or [isGranted] NEVER triggers system permission prompts!
 */
class DeviceCapabilityManager(
    private val context: Context,
    private val getSafTreeUri: () -> Uri?,
) {
    fun isGranted(id: CapabilityId): Boolean = when (id) {
        CapabilityId.LOCAL_WORKSPACE,
        CapabilityId.WEB_FETCH,
        CapabilityId.DEVICE_INFO,
        CapabilityId.CLIPBOARD,
        -> true
        CapabilityId.SAF_STORAGE -> {
            val uri = getSafTreeUri() ?: return false
            context.contentResolver.persistedUriPermissions.any {
                it.uri == uri && it.isReadPermission && it.isWritePermission
            }
        }
        CapabilityId.ACCESSIBILITY -> AccessibilityBridge.isConnected
        CapabilityId.NOTIFICATIONS -> NotificationBridge.isConnected
        CapabilityId.POST_NOTIFICATIONS -> {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) true
            else ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) ==
                PackageManager.PERMISSION_GRANTED
        }
        // Aligned with `inspectAll()`: L2 Shizuku is never reported granted without live binder authorization.
        CapabilityId.SHIZUKU_ADB -> false
    }

    fun inspectAll(): List<CapabilityInfo> = listOf(
        CapabilityInfo(CapabilityId.LOCAL_WORKSPACE, CapabilityLevel.L0_BUILTIN, granted = true),
        CapabilityInfo(CapabilityId.WEB_FETCH, CapabilityLevel.L0_BUILTIN, granted = true),
        CapabilityInfo(CapabilityId.DEVICE_INFO, CapabilityLevel.L0_BUILTIN, granted = true),
        CapabilityInfo(
            CapabilityId.SAF_STORAGE,
            CapabilityLevel.L1_SYSTEM_PERMISSION,
            granted = isGranted(CapabilityId.SAF_STORAGE),
            detail = getSafTreeUri()?.lastPathSegment,
        ),
        CapabilityInfo(
            CapabilityId.ACCESSIBILITY,
            CapabilityLevel.L1_SYSTEM_PERMISSION,
            granted = isGranted(CapabilityId.ACCESSIBILITY),
        ),
        CapabilityInfo(
            CapabilityId.NOTIFICATIONS,
            CapabilityLevel.L1_SYSTEM_PERMISSION,
            granted = isGranted(CapabilityId.NOTIFICATIONS),
        ),
        CapabilityInfo(
            CapabilityId.CLIPBOARD,
            CapabilityLevel.L1_SYSTEM_PERMISSION,
            granted = true,
        ),
        CapabilityInfo(
            CapabilityId.POST_NOTIFICATIONS,
            CapabilityLevel.L1_SYSTEM_PERMISSION,
            granted = isGranted(CapabilityId.POST_NOTIFICATIONS),
        ),
        CapabilityInfo(
            CapabilityId.SHIZUKU_ADB,
            CapabilityLevel.L2_ENHANCED,
            granted = false,
            detail = if (isShizukuInstalled()) "Shizuku installed (authorize in Shizuku app)" else null,
        ),
    )

    private fun isShizukuInstalled(): Boolean = runCatching {
        context.packageManager.getPackageInfo("moe.shizuku.privileged.api", 0)
        true
    }.getOrDefault(false)

    fun accessibilitySettingsIntent(): Intent =
        Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)

    fun notificationListenerSettingsIntent(): Intent =
        Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
}

fun buildAndroidDeviceTools(context: Context): List<LocalTool> {
    val deviceInfoTool = object : LocalTool {
        override val name = "device_info"
        override val description = "Read basic Android device status (OS version, ABI, battery, free storage, connectivity)."
        override val isReadOnly = true
        override val parametersSchema = buildJsonObject { put("type", "object") }

        override fun describeApproval(arguments: JsonObject) = ToolApprovalHint(
            summary = "Read basic device status",
            riskLevel = RiskLevel.LOW,
            reason = "Read-only Level 0 device info",
            readOnly = true,
        )

        override suspend fun execute(arguments: JsonObject, ctx: ToolExecutionContext): ToolExecutionResult {
            val bm = context.getSystemService(Context.BATTERY_SERVICE) as? BatteryManager
            val batteryPct = bm?.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY) ?: -1
            val charging = bm?.isCharging ?: false
            val stat = StatFs(Environment.getDataDirectory().path)
            val freeGb = stat.availableBytes / (1024.0 * 1024.0 * 1024.0)
            val totalGb = stat.totalBytes / (1024.0 * 1024.0 * 1024.0)
            val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
            val caps = cm?.getNetworkCapabilities(cm.activeNetwork)
            val net = when {
                caps == null -> "offline"
                caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"
                caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "cellular"
                caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "ethernet"
                else -> "connected"
            }
            val text = buildString {
                appendLine("Model: ${Build.MANUFACTURER} ${Build.MODEL}")
                appendLine("Android: ${Build.VERSION.RELEASE} (API ${Build.VERSION.SDK_INT})")
                appendLine("ABI: ${Build.SUPPORTED_ABIS.firstOrNull() ?: "unknown"}")
                appendLine("Battery: ${if (batteryPct >= 0) "$batteryPct%" else "unknown"} (charging=$charging)")
                appendLine(String.format(Locale.ROOT, "Storage: %.2f GB free / %.2f GB total", freeGb, totalGb))
                appendLine("Network: $net")
            }.trimEnd()
            return ToolExecutionResult(text = text)
        }
    }

    val clipboardReadTool = object : LocalTool {
        override val name = "clipboard_read"
        override val description = "Read current Android clipboard text (encrypted at rest as sensitive content)."
        override val requiredCapability = CapabilityId.CLIPBOARD
        override val isReadOnly = true
        override val parametersSchema = buildJsonObject { put("type", "object") }

        override fun describeApproval(arguments: JsonObject) = ToolApprovalHint(
            summary = "Read clipboard text",
            riskLevel = RiskLevel.MEDIUM,
            reason = "Clipboard may contain sensitive user text (stored encrypted via Keystore)",
            readOnly = true,
            requiresExplicitApproval = true,
        )

        override suspend fun execute(arguments: JsonObject, ctx: ToolExecutionContext): ToolExecutionResult {
            val rawText = withContext(Dispatchers.Main) {
                val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                    ?: return@withContext null
                val clip = cm.primaryClip ?: return@withContext ""
                if (clip.itemCount <= 0) "" else clip.getItemAt(0).text?.toString()?.take(65_536)
                    ?: clip.getItemAt(0).htmlText?.take(65_536)
                    ?: ""
            } ?: return ToolExecutionResult("Clipboard service unavailable", isError = true)
            return ToolExecutionResult(
                text = rawText.ifEmpty { "(clipboard empty, non-text URI, or restricted in background on Android 10+)" },
                sensitivePlaceholderLabel = "clipboard",
            )
        }
    }

    val clipboardWriteTool = object : LocalTool {
        override val name = "clipboard_write"
        override val description = "Copy text into the Android clipboard."
        override val requiredCapability = CapabilityId.CLIPBOARD
        override val parametersSchema = buildJsonObject {
            put("type", "object")
            put("properties", buildJsonObject { put("text", buildJsonObject { put("type", "string") }) })
            put("required", buildJsonArray { add(JsonPrimitive("text")) })
        }

        override fun describeApproval(arguments: JsonObject): ToolApprovalHint {
            val raw = (arguments["text"] as? JsonPrimitive)?.contentOrNull.orEmpty()
            return ToolApprovalHint(
                summary = "Copy to clipboard (${raw.length} chars): ${formatApprovalTextPreview(raw)}",
                riskLevel = RiskLevel.MEDIUM,
                reason = "Replaces system clipboard content",
            )
        }

        override suspend fun execute(arguments: JsonObject, ctx: ToolExecutionContext): ToolExecutionResult =
            withContext(Dispatchers.Main) {
                val text = arguments["text"]?.jsonPrimitive?.contentOrNull ?: error("Missing 'text'")
                val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                    ?: return@withContext ToolExecutionResult("Clipboard service unavailable", isError = true)
                cm.setPrimaryClip(ClipData.newPlainText("Sokami", text))
                ToolExecutionResult(text = "Copied ${text.length} character(s) to clipboard.")
            }
    }

    val notificationsListTool = object : LocalTool {
        override val name = "notifications_list"
        override val description = "Read currently active Android notifications (encrypted at rest as sensitive content)."
        override val requiredCapability = CapabilityId.NOTIFICATIONS
        override val isReadOnly = true
        override val parametersSchema = buildJsonObject {
            put("type", "object")
            put("properties", buildJsonObject { put("limit", buildJsonObject { put("type", "integer") }) })
        }

        override fun describeApproval(arguments: JsonObject) = ToolApprovalHint(
            summary = "Read active system notifications",
            riskLevel = RiskLevel.MEDIUM,
            reason = "Notifications may include private messages (stored encrypted via Keystore)",
            readOnly = true,
            requiresExplicitApproval = true,
        )

        override suspend fun execute(arguments: JsonObject, ctx: ToolExecutionContext): ToolExecutionResult {
            val driver = NotificationBridge.driver
                ?: return ToolExecutionResult("Notification listener service is not connected", isError = true)
            val limit = (arguments["limit"]?.jsonPrimitive?.intOrNull ?: 20).coerceIn(1, 50)
            val list = driver.listActiveNotifications(limit)
            val formatted = if (list.isEmpty()) {
                "(no active notifications)"
            } else {
                list.joinToString("\n") { n ->
                    "[${n.packageName}] ${n.title}: ${n.text}".trim()
                }
            }
            return ToolExecutionResult(
                text = formatted,
                sensitivePlaceholderLabel = "notifications",
            )
        }
    }

    val screenReadTool = object : LocalTool {
        override val name = "screen_read_nodes"
        override val description = "Read interactive UI accessibility nodes on the active screen (encrypted at rest)."
        override val requiredCapability = CapabilityId.ACCESSIBILITY
        override val isReadOnly = true
        override val parametersSchema = buildJsonObject {
            put("type", "object")
            put("properties", buildJsonObject { put("maxNodes", buildJsonObject { put("type", "integer") }) })
        }

        override fun describeApproval(arguments: JsonObject) = ToolApprovalHint(
            summary = "Read active screen accessibility nodes",
            riskLevel = RiskLevel.MEDIUM,
            reason = "Screen content may contain private data (stored encrypted via Keystore)",
            readOnly = true,
            requiresExplicitApproval = true,
        )

        override suspend fun execute(arguments: JsonObject, ctx: ToolExecutionContext): ToolExecutionResult =
            ScreenActionMutex.mutex.withLock {
                val driver = AccessibilityBridge.driver
                    ?: return@withLock ToolExecutionResult("Accessibility service disconnected", isError = true)
                val maxNodes = (arguments["maxNodes"]?.jsonPrimitive?.intOrNull ?: 80).coerceIn(10, 200)
                ToolExecutionResult(
                    text = driver.readScreenTree(maxNodes),
                    sensitivePlaceholderLabel = "screen",
                )
            }
    }

    val screenClickTool = object : LocalTool {
        override val name = "screen_click"
        override val description = "Click a UI element by text/view-id or screen coordinates via Accessibility (serialized)."
        override val requiredCapability = CapabilityId.ACCESSIBILITY
        override val parametersSchema = buildJsonObject {
            put("type", "object")
            put(
                "properties",
                buildJsonObject {
                    put("query", buildJsonObject { put("type", "string") })
                    put("x", buildJsonObject { put("type", "integer") })
                    put("y", buildJsonObject { put("type", "integer") })
                },
            )
        }

        override fun describeApproval(arguments: JsonObject): ToolApprovalHint {
            val q = (arguments["query"] as? JsonPrimitive)?.contentOrNull
            val x = (arguments["x"] as? JsonPrimitive)?.intOrNull
            val y = (arguments["y"] as? JsonPrimitive)?.intOrNull
            val target = q ?: "($x, $y)"
            return ToolApprovalHint(
                summary = "Tap on screen: $target",
                riskLevel = RiskLevel.HIGH,
                reason = "Interacts directly with device UI via Accessibility",
                dangerousReason = "Simulated taps can trigger actions in other apps",
            )
        }

        override suspend fun execute(arguments: JsonObject, ctx: ToolExecutionContext): ToolExecutionResult =
            ScreenActionMutex.mutex.withLock {
                val driver = AccessibilityBridge.driver
                    ?: return@withLock ToolExecutionResult("Accessibility service disconnected", isError = true)
                val q = arguments["query"]?.jsonPrimitive?.contentOrNull
                val ok = if (!q.isNullOrBlank()) {
                    driver.clickNodeByTextOrId(q)
                } else {
                    val x = arguments["x"]?.jsonPrimitive?.intOrNull ?: error("Provide 'query' or ('x', 'y')")
                    val y = arguments["y"]?.jsonPrimitive?.intOrNull ?: error("Provide 'query' or ('x', 'y')")
                    driver.clickCoordinates(x, y)
                }
                ToolExecutionResult(
                    text = if (ok) "Click performed successfully." else "No matching clickable node found.",
                    isError = !ok,
                )
            }
    }

    val screenInputTool = object : LocalTool {
        override val name = "screen_input_text"
        override val description = "Enter text into the currently focused editable field via Accessibility (serialized)."
        override val requiredCapability = CapabilityId.ACCESSIBILITY
        override val parametersSchema = buildJsonObject {
            put("type", "object")
            put("properties", buildJsonObject { put("text", buildJsonObject { put("type", "string") }) })
            put("required", buildJsonArray { add(JsonPrimitive("text")) })
        }

        override fun describeApproval(arguments: JsonObject): ToolApprovalHint {
            val raw = (arguments["text"] as? JsonPrimitive)?.contentOrNull.orEmpty()
            return ToolApprovalHint(
                summary = "Type text (${raw.length} chars): ${formatApprovalTextPreview(raw)}",
                riskLevel = RiskLevel.HIGH,
                reason = "Inputs text into another app via Accessibility",
            )
        }

        override suspend fun execute(arguments: JsonObject, ctx: ToolExecutionContext): ToolExecutionResult =
            ScreenActionMutex.mutex.withLock {
                val driver = AccessibilityBridge.driver
                    ?: return@withLock ToolExecutionResult("Accessibility service disconnected", isError = true)
                val text = arguments["text"]?.jsonPrimitive?.contentOrNull ?: error("Missing 'text'")
                val ok = driver.inputText(text)
                ToolExecutionResult(
                    text = if (ok) "Entered ${text.length} character(s)." else "No focused editable input field found.",
                    isError = !ok,
                )
            }
    }

    val screenGlobalTool = object : LocalTool {
        override val name = "screen_global_action"
        override val description = "Perform an Android global navigation action: back, home, recents, or notifications."
        override val requiredCapability = CapabilityId.ACCESSIBILITY
        override val parametersSchema = buildJsonObject {
            put("type", "object")
            put("properties", buildJsonObject { put("action", buildJsonObject { put("type", "string") }) })
            put("required", buildJsonArray { add(JsonPrimitive("action")) })
        }

        override fun describeApproval(arguments: JsonObject) = ToolApprovalHint(
            summary = "Global action: ${(arguments["action"] as? JsonPrimitive)?.contentOrNull.orEmpty()}",
            riskLevel = RiskLevel.MEDIUM,
            reason = "Performs system navigation via Accessibility",
        )

        override suspend fun execute(arguments: JsonObject, ctx: ToolExecutionContext): ToolExecutionResult =
            ScreenActionMutex.mutex.withLock {
                val driver = AccessibilityBridge.driver
                    ?: return@withLock ToolExecutionResult("Accessibility service disconnected", isError = true)
                val action = arguments["action"]?.jsonPrimitive?.contentOrNull?.lowercase(Locale.ROOT)
                    ?: error("Missing 'action'")
                val ok = driver.performGlobal(action)
                ToolExecutionResult(
                    text = if (ok) "Performed '$action'." else "Unsupported or failed global action '$action'.",
                    isError = !ok,
                )
            }
    }

    val openUrlTool = object : LocalTool {
        override val name = "open_url"
        override val description = "Open an external http(s) URL in the user's browser."
        override val parametersSchema = buildJsonObject {
            put("type", "object")
            put("properties", buildJsonObject { put("url", buildJsonObject { put("type", "string") }) })
            put("required", buildJsonArray { add(JsonPrimitive("url")) })
        }

        override fun describeApproval(arguments: JsonObject): ToolApprovalHint {
            val url = (arguments["url"] as? JsonPrimitive)?.contentOrNull.orEmpty()
            return ToolApprovalHint(
                summary = "Open URL in browser: $url",
                riskLevel = RiskLevel.MEDIUM,
                reason = "Launches external browser activity",
                domain = runCatching { Uri.parse(url).host }.getOrNull(),
            )
        }

        override suspend fun execute(arguments: JsonObject, ctx: ToolExecutionContext): ToolExecutionResult =
            withContext(Dispatchers.Main) {
                val url = arguments["url"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
                if (!UrlSecurity.isSafeExternalUrl(url, allowMailto = false)) {
                    return@withContext ToolExecutionResult("Blocked disallowed URL scheme (only http/https)", isError = true)
                }
                val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                context.startActivity(intent)
                ToolExecutionResult("Opened $url")
            }
    }

    val shareTextTool = object : LocalTool {
        override val name = "share_text"
        override val description = "Open the Android system share sheet with plain text."
        override val parametersSchema = buildJsonObject {
            put("type", "object")
            put("properties", buildJsonObject { put("text", buildJsonObject { put("type", "string") }) })
            put("required", buildJsonArray { add(JsonPrimitive("text")) })
        }

        override fun describeApproval(arguments: JsonObject): ToolApprovalHint {
            val raw = (arguments["text"] as? JsonPrimitive)?.contentOrNull.orEmpty()
            return ToolApprovalHint(
                summary = "Share text (${raw.length} chars): ${formatApprovalTextPreview(raw)}",
                riskLevel = RiskLevel.MEDIUM,
                reason = "Opens system share chooser",
            )
        }

        override suspend fun execute(arguments: JsonObject, ctx: ToolExecutionContext): ToolExecutionResult =
            withContext(Dispatchers.Main) {
                val text = arguments["text"]?.jsonPrimitive?.contentOrNull ?: error("Missing 'text'")
                val send = Intent(Intent.ACTION_SEND).apply {
                    type = "text/plain"
                    putExtra(Intent.EXTRA_TEXT, text)
                }
                val chooser = Intent.createChooser(send, null).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                context.startActivity(chooser)
                ToolExecutionResult("Opened share sheet.")
            }
    }

    val openAppTool = object : LocalTool {
        override val name = "open_app"
        override val description = "Launch an installed Android app by package name."
        override val parametersSchema = buildJsonObject {
            put("type", "object")
            put("properties", buildJsonObject { put("packageName", buildJsonObject { put("type", "string") }) })
            put("required", buildJsonArray { add(JsonPrimitive("packageName")) })
        }

        override fun describeApproval(arguments: JsonObject) = ToolApprovalHint(
            summary = "Launch app: ${(arguments["packageName"] as? JsonPrimitive)?.contentOrNull.orEmpty()}",
            riskLevel = RiskLevel.MEDIUM,
            reason = "Launches another installed Android app",
        )

        override suspend fun execute(arguments: JsonObject, ctx: ToolExecutionContext): ToolExecutionResult =
            withContext(Dispatchers.Main) {
                val pkg = arguments["packageName"]?.jsonPrimitive?.contentOrNull?.trim()
                    ?: error("Missing 'packageName'")
                if (SensitiveAndroidPackages.isBlocked(pkg, context.packageName)) {
                    return@withContext ToolExecutionResult("Blocked launching sensitive system or self package: $pkg", isError = true)
                }
                val launch = context.packageManager.getLaunchIntentForPackage(pkg)
                    ?: return@withContext ToolExecutionResult("App not installed or no launcher activity: $pkg", isError = true)
                launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                context.startActivity(launch)
                ToolExecutionResult("Launched $pkg")
            }
    }

    return listOf(
        deviceInfoTool,
        clipboardReadTool,
        clipboardWriteTool,
        notificationsListTool,
        screenReadTool,
        screenClickTool,
        screenInputTool,
        screenGlobalTool,
        openUrlTool,
        shareTextTool,
        openAppTool,
    )
}

/** Single-line sanitized preview for approval cards so users can verify the actual text being copied/typed/shared. */
internal fun formatApprovalTextPreview(raw: String, maxChars: Int = 160): String {
    if (raw.isEmpty()) return "(empty)"
    val sb = StringBuilder(minOf(raw.length, maxChars + 1))
    var prevSpace = false
    for (ch in raw) {
        val isCtrlOrSpace = ch.code < 0x20 || ch.code == 0x7F || ch == '\u2028' || ch == '\u2029'
        if (isCtrlOrSpace || ch.isWhitespace()) {
            if (!prevSpace) {
                sb.append(' ')
                prevSpace = true
            }
        } else {
            sb.append(ch)
            prevSpace = false
        }
        if (sb.length > maxChars) break
    }
    val cleaned = sb.toString().trim()
    return when {
        cleaned.isEmpty() -> "(whitespace)"
        cleaned.length > maxChars -> "\"${cleaned.take(maxChars)}…\""
        raw.length > cleaned.length && sb.length > maxChars -> "\"${cleaned}…\""
        else -> "\"$cleaned\""
    }
}
