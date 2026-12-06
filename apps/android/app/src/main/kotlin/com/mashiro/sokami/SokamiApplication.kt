package com.mashiro.sokami

import android.app.Application
import android.content.Context
import android.content.SharedPreferences
import android.content.res.Configuration
import android.net.Uri
import android.os.Build
import android.util.Log
import java.util.Locale
import com.mashiro.sokami.core.AppLocaleMode
import com.mashiro.sokami.core.AppPreferences
import com.mashiro.sokami.core.BackendKind
import com.mashiro.sokami.core.CapabilityInfo
import com.mashiro.sokami.core.KeystoreSecretStore
import com.mashiro.sokami.core.SecretRedactor
import com.mashiro.sokami.core.StreamableHttpMcpClient
import com.mashiro.sokami.core.ThemeMode
import com.mashiro.sokami.localagent.LocalAndroidBackend
import com.mashiro.sokami.localagent.MultiProtocolModelClient
import com.mashiro.sokami.localagent.SqliteLocalAgentStore
import com.mashiro.sokami.localtools.DeviceCapabilityManager
import com.mashiro.sokami.localtools.LocalToolRegistry
import com.mashiro.sokami.localtools.SafTreeHelper
import com.mashiro.sokami.localtools.SafeWebFetchTool
import com.mashiro.sokami.localtools.WorkspaceFileEngine
import com.mashiro.sokami.localtools.buildAndroidDeviceTools
import com.mashiro.sokami.localtools.buildFileTools
import com.mashiro.sokami.remote.EncryptedPrefsRemoteCredentialStore
import com.mashiro.sokami.remote.RemoteDesktopBackend
import com.mashiro.sokami.service.AgentForegroundService
import com.mashiro.sokami.ui.R as UiR
import kotlinx.coroutines.CoroutineExceptionHandler
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import okhttp3.OkHttpClient
import java.io.File
import java.util.concurrent.TimeUnit

/** Static compile-time dependency container assembling both backends and all local tools. */
class AppContainer(private val appContext: Context) {
    private val exceptionHandler = CoroutineExceptionHandler { _, throwable ->
        Log.e("SokamiApp", SecretRedactor.redact(throwable.message ?: throwable.javaClass.simpleName))
    }
    val appScope = CoroutineScope(SupervisorJob() + Dispatchers.Default + exceptionHandler)
    val prefs: SharedPreferences = appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    val secrets = KeystoreSecretStore()

    val httpClient: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(30, TimeUnit.SECONDS)
        .pingInterval(25, TimeUnit.SECONDS)
        .build()

    @Volatile var isUiInForeground: Boolean = false

    private val _preferences = MutableStateFlow(loadPreferences())
    val preferences: StateFlow<AppPreferences> = _preferences.asStateFlow()

    val workspaceDir = File(appContext.filesDir, "workspace").apply { mkdirs() }
    val skillsDir = File(appContext.filesDir, "skills").apply { mkdirs() }
    val workspaceEngine = WorkspaceFileEngine(workspaceDir)

    fun getSafTreeUri(): Uri? = prefs.getString(KEY_SAF_URI, null)?.let { runCatching { Uri.parse(it) }.getOrNull() }

    fun saveSafTreeUri(uri: Uri) {
        prefs.edit().putString(KEY_SAF_URI, uri.toString()).apply()
        refreshCapabilities()
    }

    val safHelper = SafTreeHelper(appContext, ::getSafTreeUri)
    val capabilityManager = DeviceCapabilityManager(appContext, ::getSafTreeUri)

    private val _capabilities = MutableStateFlow(capabilityManager.inspectAll())
    val capabilities: StateFlow<List<CapabilityInfo>> = _capabilities.asStateFlow()

    fun refreshCapabilities() {
        _capabilities.value = capabilityManager.inspectAll()
    }

    private val toolRegistry = LocalToolRegistry(
        tools = buildFileTools(workspaceEngine, safHelper) +
            SafeWebFetchTool(httpClient) +
            buildAndroidDeviceTools(appContext),
        isCapabilityGranted = capabilityManager::isGranted,
    )

    val localStore = SqliteLocalAgentStore(appContext)
    val modelClient = MultiProtocolModelClient(httpClient)
    val mcpClient = StreamableHttpMcpClient(httpClient)

    private fun localizedContext(): Context {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) return appContext
        val locale = when (_preferences.value.locale) {
            AppLocaleMode.SYSTEM -> return appContext
            AppLocaleMode.ZH_CN -> Locale.SIMPLIFIED_CHINESE
            AppLocaleMode.EN_US -> Locale.US
        }
        val cfg = Configuration(appContext.resources.configuration)
        cfg.setLocale(locale)
        return appContext.createConfigurationContext(cfg)
    }

    private fun formatAttentionTitle(kind: String, detail: String?): String {
        val ctx = localizedContext()
        return when (kind) {
            "approval" -> ctx.getString(UiR.string.notif_approval_title, detail.orEmpty())
            "clarification" -> ctx.getString(UiR.string.notif_question_title)
            "plan" -> ctx.getString(UiR.string.notif_plan_title)
            else -> detail ?: ctx.getString(UiR.string.app_name)
        }
    }

    private fun formatUndoReport(restored: Int, skipped: List<String>): String {
        val ctx = localizedContext()
        val head = ctx.getString(UiR.string.undo_restored_fmt, restored)
        return if (skipped.isEmpty()) head else "$head ${ctx.getString(UiR.string.undo_skipped_fmt, skipped.joinToString(", "))}"
    }

    val localBackend = LocalAndroidBackend(
        store = localStore,
        secrets = secrets,
        modelClient = modelClient,
        toolRegistry = toolRegistry,
        workspaceEngine = workspaceEngine,
        safHelper = safHelper,
        skillsDir = skillsDir,
        mcpClient = mcpClient,
        scope = appScope,
        interruptedBgMessage = localizedContext().getString(UiR.string.turn_interrupted_bg),
        asyncInit = true,
        onRunningCountChanged = { count, status ->
            AgentForegroundService.updateLease(appContext, count, status)
        },
        onAttentionNeeded = { title, body, sessionId ->
            if (!isUiInForeground) {
                AgentForegroundService.postAttentionNotification(appContext, BackendKind.LOCAL, sessionId, title, body)
            }
        },
        formatAttentionTitle = ::formatAttentionTitle,
        formatUndoReport = ::formatUndoReport,
    )

    private val remoteCredStore = EncryptedPrefsRemoteCredentialStore(prefs, secrets)

    val remoteBackend = RemoteDesktopBackend(
        httpClient = httpClient,
        credentialStore = remoteCredStore,
        scope = appScope,
        onAttentionNeeded = { title, body, sessionId ->
            if (!isUiInForeground) {
                AgentForegroundService.postAttentionNotification(appContext, BackendKind.REMOTE, sessionId, title, body)
            }
        },
        formatAttentionTitle = ::formatAttentionTitle,
    )

    val defaultDeviceName: String
        get() = "${Build.MANUFACTURER.replaceFirstChar(Char::uppercase)} ${Build.MODEL}".trim().ifEmpty { "Sokami Android" }

    init {
        AgentForegroundService.ensureChannels(appContext)
        remoteBackend.startIfPaired()
    }

    fun updatePreferences(next: AppPreferences) {
        _preferences.value = next
        prefs.edit()
            .putString(KEY_THEME, next.theme.name)
            .putString(KEY_LOCALE, next.locale.tag)
            .putBoolean(KEY_SENSITIVE_PLAIN, next.showSensitivePlaintext)
            .putString(KEY_BACKEND, next.activeBackend.name)
            .apply()
    }

    private fun loadPreferences(): AppPreferences {
        val theme = runCatching { ThemeMode.valueOf(prefs.getString(KEY_THEME, ThemeMode.DARK.name)!!) }
            .getOrDefault(ThemeMode.DARK)
        val locale = AppLocaleMode.fromTag(prefs.getString(KEY_LOCALE, AppLocaleMode.SYSTEM.tag))
        val plain = prefs.getBoolean(KEY_SENSITIVE_PLAIN, false)
        val backend = runCatching { BackendKind.valueOf(prefs.getString(KEY_BACKEND, BackendKind.LOCAL.name)!!) }
            .getOrDefault(BackendKind.LOCAL)
        return AppPreferences(theme, locale, plain, backend)
    }

    companion object {
        const val PREFS_NAME = "sokami_prefs"
        const val KEY_LOCALE = "pref_locale"
        private const val KEY_THEME = "pref_theme"
        private const val KEY_SENSITIVE_PLAIN = "pref_sensitive_plain"
        private const val KEY_BACKEND = "pref_backend"
        private const val KEY_SAF_URI = "saf_tree_uri"
    }
}

class SokamiApplication : Application() {
    lateinit var container: AppContainer
        private set

    override fun onCreate() {
        super.onCreate()
        container = AppContainer(this)
    }
}
