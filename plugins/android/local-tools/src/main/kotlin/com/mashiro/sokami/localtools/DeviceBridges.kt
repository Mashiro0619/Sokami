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
    suspend fun swipe(x1: Int, y1: Int, x2: Int, y2: Int, durationMs: Long = 320L): Boolean = false
    suspend fun longPress(x: Int, y: Int, durationMs: Long = 650L): Boolean = false
    suspend fun takeScreenshotPng(): ByteArray? = null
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
        // Live binder authorization check: granted only when a Shizuku / Wireless ADB sidecar is bound and alive.
        CapabilityId.SHIZUKU_ADB -> VirtualDisplayBridge.isConnected
        CapabilityId.VIRTUAL_DISPLAY -> VirtualDisplayBridge.isConnected &&
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.R &&
            context.packageManager.hasSystemFeature(PackageManager.FEATURE_ACTIVITIES_ON_SECONDARY_DISPLAYS)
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
            granted = isGranted(CapabilityId.SHIZUKU_ADB),
            detail = when {
                VirtualDisplayBridge.isConnected -> "Sidecar connected"
                isShizukuInstalled() -> "Shizuku installed (authorize in Shizuku app)"
                else -> null
            },
        ),
        CapabilityInfo(
            CapabilityId.VIRTUAL_DISPLAY,
            CapabilityLevel.L2_ENHANCED,
            granted = isGranted(CapabilityId.VIRTUAL_DISPLAY),
            detail = when {
                isGranted(CapabilityId.VIRTUAL_DISPLAY) -> "Background VirtualDisplay ready"
                Build.VERSION.SDK_INT < Build.VERSION_CODES.R -> "Requires Android 11+"
                else -> "Pair Wireless ADB or Shizuku sidecar"
            },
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

fun buildAndroidDeviceTools(
    context: Context,
    virtualDisplayController: VirtualDisplayController = VirtualDisplayController(context),
    imageEncoder: ToolImageEncoder = ToolImageCodec,
): List<LocalTool> {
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

    val virtualDisplayStatusTool = object : LocalTool {
        override val name = "virtual_display_status"
        override val description = "Inspect L2 rootless background VirtualDisplay availability, resolution, and active app."
        override val requiredCapability = CapabilityId.VIRTUAL_DISPLAY
        override val isReadOnly = true
        override val parametersSchema = buildJsonObject { put("type", "object") }

        override fun describeApproval(arguments: JsonObject) = ToolApprovalHint(
            summary = "Inspect background VirtualDisplay status",
            riskLevel = RiskLevel.LOW,
            reason = "Read-only L2 virtual display status check",
            readOnly = true,
        )

        override suspend fun execute(arguments: JsonObject, ctx: ToolExecutionContext): ToolExecutionResult {
            val st = virtualDisplayController.refresh()
            return ToolExecutionResult(
                text = buildString {
                    appendLine("Supported: ${st.supported}")
                    appendLine("Sidecar connected: ${st.driverConnected}")
                    appendLine("Active: ${st.active} (displayId=${st.displayId ?: "none"})")
                    appendLine("Routing: ${st.routingMode.wireValue}")
                    st.activePackage?.let { appendLine("Active package: $it") }
                    st.detail?.let { appendLine("Detail: $it") }
                }.trimEnd(),
            )
        }
    }

    val virtualDisplayLaunchTool = object : LocalTool {
        override val name = "virtual_display_launch"
        override val description = "Launch a non-sensitive Android app inside the L2 background VirtualDisplay without interrupting the foreground screen."
        override val requiredCapability = CapabilityId.VIRTUAL_DISPLAY
        override val parametersSchema = buildJsonObject {
            put("type", "object")
            put("properties", buildJsonObject { put("packageName", buildJsonObject { put("type", "string") }) })
            put("required", buildJsonArray { add(JsonPrimitive("packageName")) })
        }

        override fun describeApproval(arguments: JsonObject) = ToolApprovalHint(
            summary = "Launch app on background VirtualDisplay: ${(arguments["packageName"] as? JsonPrimitive)?.contentOrNull.orEmpty()}",
            riskLevel = RiskLevel.HIGH,
            reason = "Launches an app inside an isolated L2 background VirtualDisplay",
        )

        override suspend fun execute(arguments: JsonObject, ctx: ToolExecutionContext): ToolExecutionResult {
            val pkg = arguments["packageName"]?.jsonPrimitive?.contentOrNull?.trim()
                ?: error("Missing 'packageName'")
            val res = virtualDisplayController.launchApp(pkg)
            return res.fold(
                onSuccess = { displayId ->
                    ToolExecutionResult("Launched $pkg on background VirtualDisplay #$displayId.")
                },
                onFailure = { err ->
                    ToolExecutionResult(err.message ?: "Failed to launch on VirtualDisplay", isError = true)
                },
            )
        }
    }

    val screenSwipeTool = object : LocalTool {
        override val name = "screen_swipe"
        override val description = "Swipe or scroll on the active screen via Accessibility using coordinates or direction (up/down/left/right)."
        override val requiredCapability = CapabilityId.ACCESSIBILITY
        override val parametersSchema = buildJsonObject {
            put("type", "object")
            put(
                "properties",
                buildJsonObject {
                    put("direction", buildJsonObject { put("type", "string") })
                    put("x1", buildJsonObject { put("type", "integer") })
                    put("y1", buildJsonObject { put("type", "integer") })
                    put("x2", buildJsonObject { put("type", "integer") })
                    put("y2", buildJsonObject { put("type", "integer") })
                    put("durationMs", buildJsonObject { put("type", "integer") })
                },
            )
        }

        override fun describeApproval(arguments: JsonObject): ToolApprovalHint {
            val dir = (arguments["direction"] as? JsonPrimitive)?.contentOrNull
            val summary = if (!dir.isNullOrBlank()) "Swipe screen: $dir" else "Swipe screen coordinates"
            return ToolApprovalHint(
                summary = summary,
                riskLevel = RiskLevel.HIGH,
                reason = "Performs a touch swipe gesture via Accessibility",
            )
        }

        override suspend fun execute(arguments: JsonObject, ctx: ToolExecutionContext): ToolExecutionResult =
            ScreenActionMutex.mutex.withLock {
                val driver = AccessibilityBridge.driver
                    ?: return@withLock ToolExecutionResult("Accessibility service disconnected", isError = true)
                val dm = context.resources.displayMetrics
                val w = dm.widthPixels.coerceAtLeast(360)
                val h = dm.heightPixels.coerceAtLeast(640)
                val dir = arguments["direction"]?.jsonPrimitive?.contentOrNull?.lowercase(Locale.ROOT)
                val (x1, y1, x2, y2) = when (dir) {
                    "up" -> listOf(w / 2, (h * 0.75f).toInt(), w / 2, (h * 0.25f).toInt())
                    "down" -> listOf(w / 2, (h * 0.25f).toInt(), w / 2, (h * 0.75f).toInt())
                    "left" -> listOf((w * 0.8f).toInt(), h / 2, (w * 0.2f).toInt(), h / 2)
                    "right" -> listOf((w * 0.2f).toInt(), h / 2, (w * 0.8f).toInt(), h / 2)
                    else -> {
                        val ax1 = arguments["x1"]?.jsonPrimitive?.intOrNull ?: error("Provide direction or (x1, y1, x2, y2)")
                        val ay1 = arguments["y1"]?.jsonPrimitive?.intOrNull ?: error("Provide direction or (x1, y1, x2, y2)")
                        val ax2 = arguments["x2"]?.jsonPrimitive?.intOrNull ?: error("Provide direction or (x1, y1, x2, y2)")
                        val ay2 = arguments["y2"]?.jsonPrimitive?.intOrNull ?: error("Provide direction or (x1, y1, x2, y2)")
                        listOf(ax1, ay1, ax2, ay2)
                    }
                }
                val duration = (arguments["durationMs"]?.jsonPrimitive?.intOrNull ?: 320).coerceIn(80, 2000).toLong()
                val ok = driver.swipe(x1, y1, x2, y2, duration)
                ToolExecutionResult(
                    text = if (ok) "Swiped ($x1,$y1) -> ($x2,$y2)." else "Swipe gesture was blocked or failed.",
                    isError = !ok,
                )
            }
    }

    val screenLongPressTool = object : LocalTool {
        override val name = "screen_long_press"
        override val description = "Long-press screen coordinates via Accessibility (serialized)."
        override val requiredCapability = CapabilityId.ACCESSIBILITY
        override val parametersSchema = buildJsonObject {
            put("type", "object")
            put(
                "properties",
                buildJsonObject {
                    put("x", buildJsonObject { put("type", "integer") })
                    put("y", buildJsonObject { put("type", "integer") })
                    put("durationMs", buildJsonObject { put("type", "integer") })
                },
            )
            put("required", buildJsonArray { add(JsonPrimitive("x")); add(JsonPrimitive("y")) })
        }

        override fun describeApproval(arguments: JsonObject): ToolApprovalHint {
            val x = (arguments["x"] as? JsonPrimitive)?.intOrNull
            val y = (arguments["y"] as? JsonPrimitive)?.intOrNull
            return ToolApprovalHint(
                summary = "Long-press on screen at ($x, $y)",
                riskLevel = RiskLevel.HIGH,
                reason = "Performs a long-press gesture via Accessibility",
            )
        }

        override suspend fun execute(arguments: JsonObject, ctx: ToolExecutionContext): ToolExecutionResult =
            ScreenActionMutex.mutex.withLock {
                val driver = AccessibilityBridge.driver
                    ?: return@withLock ToolExecutionResult("Accessibility service disconnected", isError = true)
                val x = arguments["x"]?.jsonPrimitive?.intOrNull ?: error("Missing 'x'")
                val y = arguments["y"]?.jsonPrimitive?.intOrNull ?: error("Missing 'y'")
                val duration = (arguments["durationMs"]?.jsonPrimitive?.intOrNull ?: 650).coerceIn(300, 2500).toLong()
                val ok = driver.longPress(x, y, duration)
                ToolExecutionResult(
                    text = if (ok) "Long-pressed ($x, $y)." else "Long-press was blocked or failed.",
                    isError = !ok,
                )
            }
    }

    val screenScreenshotTool = object : LocalTool {
        override val name = "screen_screenshot"
        override val description = "Capture a screenshot of the current screen via Accessibility (Android 14+; blocked on sensitive/protected apps)."
        override val requiredCapability = CapabilityId.ACCESSIBILITY
        override val isReadOnly = true
        override val parametersSchema = buildJsonObject { put("type", "object") }

        override fun describeApproval(arguments: JsonObject) = ToolApprovalHint(
            summary = "Capture active screen screenshot",
            riskLevel = RiskLevel.MEDIUM,
            reason = "Screenshot may contain private on-screen information",
            readOnly = true,
            requiresExplicitApproval = true,
        )

        override suspend fun execute(arguments: JsonObject, ctx: ToolExecutionContext): ToolExecutionResult =
            ScreenActionMutex.mutex.withLock {
                val driver = AccessibilityBridge.driver
                    ?: return@withLock ToolExecutionResult("Accessibility service disconnected", isError = true)
                val png = driver.takeScreenshotPng()
                    ?: return@withLock ToolExecutionResult("Screenshot unavailable or blocked by protected/sensitive window.", isError = true)
                val encoded = imageEncoder.encode(png, MAX_TOOL_IMAGE_EDGE)
                    ?: return@withLock ToolExecutionResult("Failed to decode or encode captured screenshot.", isError = true)
                ToolExecutionResult(
                    text = "Captured screenshot (originalWidth=${encoded.originalWidth}, originalHeight=${encoded.originalHeight}, scaledWidth=${encoded.scaledWidth}, scaledHeight=${encoded.scaledHeight}, mimeType=${encoded.mimeType}).",
                    sensitivePlaceholderLabel = "screen",
                    images = listOf(encoded),
                )
            }
    }

    val virtualDisplayCaptureTool = object : LocalTool {
        override val name = "virtual_display_capture"
        override val description = "Capture a frame from the L2 background VirtualDisplay and check for FLAG_SECURE protected screens."
        override val requiredCapability = CapabilityId.VIRTUAL_DISPLAY
        override val isReadOnly = true
        override val parametersSchema = buildJsonObject { put("type", "object") }

        override fun describeApproval(arguments: JsonObject) = ToolApprovalHint(
            summary = "Capture background VirtualDisplay frame",
            riskLevel = RiskLevel.LOW,
            reason = "Reads current frame from isolated background VirtualDisplay",
            readOnly = true,
        )

        override suspend fun execute(arguments: JsonObject, ctx: ToolExecutionContext): ToolExecutionResult {
            if (virtualDisplayController.isFrameBlank()) {
                val st = virtualDisplayController.status.value
                TakeoverBridge.request(
                    reason = "Protected screen (FLAG_SECURE) detected on background VirtualDisplay — please complete login/verification manually.",
                    packageName = st.activePackage,
                    displayId = st.displayId,
                )
                return ToolExecutionResult(
                    text = "VirtualDisplay frame is completely blank (FLAG_SECURE protected window). Requested user takeover.",
                    isError = true,
                )
            }
            val bytes = virtualDisplayController.captureFramePng()
                ?: return ToolExecutionResult("No frame available on VirtualDisplay.", isError = true)
            val encoded = imageEncoder.encode(bytes, MAX_TOOL_IMAGE_EDGE)
                ?: return ToolExecutionResult("Failed to decode or encode VirtualDisplay frame.", isError = true)
            virtualDisplayController.recordCaptureMapping(
                CaptureCoordinateMapping(
                    originalWidth = encoded.originalWidth,
                    originalHeight = encoded.originalHeight,
                    scaledWidth = encoded.scaledWidth,
                    scaledHeight = encoded.scaledHeight,
                ),
            )
            return ToolExecutionResult(
                text = "Captured VirtualDisplay frame (originalWidth=${encoded.originalWidth}, originalHeight=${encoded.originalHeight}, scaledWidth=${encoded.scaledWidth}, scaledHeight=${encoded.scaledHeight}, mimeType=${encoded.mimeType}). Coordinates in the ${encoded.scaledWidth}x${encoded.scaledHeight} image are automatically remapped to physical display pixels by virtual_display_tap and virtual_display_swipe.",
                sensitivePlaceholderLabel = "virtual_display",
                images = listOf(encoded),
            )
        }
    }

    val virtualDisplayTapTool = object : LocalTool {
        override val name = "virtual_display_tap"
        override val description = "Tap coordinates (x, y) inside the L2 background VirtualDisplay."
        override val requiredCapability = CapabilityId.VIRTUAL_DISPLAY
        override val parametersSchema = buildJsonObject {
            put("type", "object")
            put(
                "properties",
                buildJsonObject {
                    put("x", buildJsonObject { put("type", "integer") })
                    put("y", buildJsonObject { put("type", "integer") })
                },
            )
            put("required", buildJsonArray { add(JsonPrimitive("x")); add(JsonPrimitive("y")) })
        }

        override fun describeApproval(arguments: JsonObject) = ToolApprovalHint(
            summary = "Tap (${(arguments["x"] as? JsonPrimitive)?.intOrNull}, ${(arguments["y"] as? JsonPrimitive)?.intOrNull}) on background VirtualDisplay",
            riskLevel = RiskLevel.HIGH,
            reason = "Injects touch input inside background VirtualDisplay",
        )

        override suspend fun execute(arguments: JsonObject, ctx: ToolExecutionContext): ToolExecutionResult {
            val x = arguments["x"]?.jsonPrimitive?.intOrNull ?: error("Missing 'x'")
            val y = arguments["y"]?.jsonPrimitive?.intOrNull ?: error("Missing 'y'")
            val (px, py) = virtualDisplayController.mapCaptureCoordinates(x, y)
            return virtualDisplayController.tap(px, py).fold(
                onSuccess = {
                    val mappedNote = if (px != x || py != y) " (mapped from ($x, $y))" else ""
                    ToolExecutionResult("Tapped ($px, $py)$mappedNote on background VirtualDisplay.")
                },
                onFailure = { ToolExecutionResult(it.message ?: "VirtualDisplay tap failed", isError = true) },
            )
        }
    }

    val virtualDisplaySwipeTool = object : LocalTool {
        override val name = "virtual_display_swipe"
        override val description = "Swipe from (x1, y1) to (x2, y2) inside the L2 background VirtualDisplay."
        override val requiredCapability = CapabilityId.VIRTUAL_DISPLAY
        override val parametersSchema = buildJsonObject {
            put("type", "object")
            put(
                "properties",
                buildJsonObject {
                    put("x1", buildJsonObject { put("type", "integer") })
                    put("y1", buildJsonObject { put("type", "integer") })
                    put("x2", buildJsonObject { put("type", "integer") })
                    put("y2", buildJsonObject { put("type", "integer") })
                    put("durationMs", buildJsonObject { put("type", "integer") })
                },
            )
            put(
                "required",
                buildJsonArray {
                    add(JsonPrimitive("x1")); add(JsonPrimitive("y1"))
                    add(JsonPrimitive("x2")); add(JsonPrimitive("y2"))
                },
            )
        }

        override fun describeApproval(arguments: JsonObject) = ToolApprovalHint(
            summary = "Swipe inside background VirtualDisplay",
            riskLevel = RiskLevel.HIGH,
            reason = "Injects swipe gesture inside background VirtualDisplay",
        )

        override suspend fun execute(arguments: JsonObject, ctx: ToolExecutionContext): ToolExecutionResult {
            val x1 = arguments["x1"]?.jsonPrimitive?.intOrNull ?: error("Missing 'x1'")
            val y1 = arguments["y1"]?.jsonPrimitive?.intOrNull ?: error("Missing 'y1'")
            val x2 = arguments["x2"]?.jsonPrimitive?.intOrNull ?: error("Missing 'x2'")
            val y2 = arguments["y2"]?.jsonPrimitive?.intOrNull ?: error("Missing 'y2'")
            val dur = arguments["durationMs"]?.jsonPrimitive?.intOrNull ?: 300
            val (px1, py1) = virtualDisplayController.mapCaptureCoordinates(x1, y1)
            val (px2, py2) = virtualDisplayController.mapCaptureCoordinates(x2, y2)
            return virtualDisplayController.swipe(px1, py1, px2, py2, dur).fold(
                onSuccess = { ToolExecutionResult("Swiped ($px1,$py1)->($px2,$py2) on background VirtualDisplay.") },
                onFailure = { ToolExecutionResult(it.message ?: "VirtualDisplay swipe failed", isError = true) },
            )
        }
    }

    val virtualDisplayTextTool = object : LocalTool {
        override val name = "virtual_display_text"
        override val description = "Input text into the focused field inside the L2 background VirtualDisplay."
        override val requiredCapability = CapabilityId.VIRTUAL_DISPLAY
        override val parametersSchema = buildJsonObject {
            put("type", "object")
            put("properties", buildJsonObject { put("text", buildJsonObject { put("type", "string") }) })
            put("required", buildJsonArray { add(JsonPrimitive("text")) })
        }

        override fun describeApproval(arguments: JsonObject): ToolApprovalHint {
            val raw = (arguments["text"] as? JsonPrimitive)?.contentOrNull.orEmpty()
            return ToolApprovalHint(
                summary = "Type on VirtualDisplay: ${formatApprovalTextPreview(raw)}",
                riskLevel = RiskLevel.HIGH,
                reason = "Enters text inside background VirtualDisplay",
            )
        }

        override suspend fun execute(arguments: JsonObject, ctx: ToolExecutionContext): ToolExecutionResult {
            val text = arguments["text"]?.jsonPrimitive?.contentOrNull ?: error("Missing 'text'")
            return virtualDisplayController.inputText(text).fold(
                onSuccess = { ToolExecutionResult("Entered ${text.length} char(s) on background VirtualDisplay.") },
                onFailure = { ToolExecutionResult(it.message ?: "VirtualDisplay text input failed", isError = true) },
            )
        }
    }

    val virtualDisplayHandoverTool = object : LocalTool {
        override val name = "virtual_display_handover"
        override val description = "Pause automation and ask the user to take over manually (e.g. login, CAPTCHA, 2FA, payment)."
        override val requiredCapability = CapabilityId.VIRTUAL_DISPLAY
        override val parametersSchema = buildJsonObject {
            put("type", "object")
            put("properties", buildJsonObject { put("reason", buildJsonObject { put("type", "string") }) })
            put("required", buildJsonArray { add(JsonPrimitive("reason")) })
        }

        override fun describeApproval(arguments: JsonObject) = ToolApprovalHint(
            summary = "Hand over control to user",
            riskLevel = RiskLevel.LOW,
            reason = "Pauses background automation for manual user intervention",
            readOnly = true,
        )

        override suspend fun execute(arguments: JsonObject, ctx: ToolExecutionContext): ToolExecutionResult {
            val reason = arguments["reason"]?.jsonPrimitive?.contentOrNull.orEmpty()
            val st = virtualDisplayController.status.value
            TakeoverBridge.request(reason = reason, packageName = st.activePackage, displayId = st.displayId)
            return ToolExecutionResult("Handover card shown to user: ${reason.ifBlank { "manual takeover" }}")
        }
    }

    return listOf(
        deviceInfoTool,
        clipboardReadTool,
        clipboardWriteTool,
        notificationsListTool,
        screenReadTool,
        screenClickTool,
        screenSwipeTool,
        screenLongPressTool,
        screenScreenshotTool,
        screenInputTool,
        screenGlobalTool,
        openUrlTool,
        shareTextTool,
        openAppTool,
        virtualDisplayStatusTool,
        virtualDisplayLaunchTool,
        virtualDisplayCaptureTool,
        virtualDisplayTapTool,
        virtualDisplaySwipeTool,
        virtualDisplayTextTool,
        virtualDisplayHandoverTool,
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
