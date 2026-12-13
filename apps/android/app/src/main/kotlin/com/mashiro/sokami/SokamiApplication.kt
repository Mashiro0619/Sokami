package com.mashiro.sokami

import android.app.Application
import android.content.Context
import android.content.SharedPreferences
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.util.Log
import com.mashiro.sokami.core.AppLocaleMode
import com.mashiro.sokami.core.AppPreferences
import com.mashiro.sokami.core.BackendKind
import com.mashiro.sokami.core.InterruptReason
import com.mashiro.sokami.core.StopResult
import com.mashiro.sokami.ui.chat.labelResource
import com.mashiro.sokami.ui.chat.interruptionLabel
import com.mashiro.sokami.core.CapabilityInfo
import com.mashiro.sokami.core.KeystoreSecretStore
import com.mashiro.sokami.core.SecretRedactor
import com.mashiro.sokami.core.StreamableHttpMcpClient
import com.mashiro.sokami.core.TurnStatus
import com.mashiro.sokami.localagent.LocalAndroidBackend
import com.mashiro.sokami.localagent.MultiProtocolModelClient
import com.mashiro.sokami.localagent.SqliteLocalAgentStore
import com.mashiro.sokami.localtools.DeviceCapabilityManager
import com.mashiro.sokami.localtools.LocalToolRegistry
import com.mashiro.sokami.localtools.RomKeepAlive
import com.mashiro.sokami.localtools.SafTreeHelper
import com.mashiro.sokami.localtools.SafeWebFetchTool
import com.mashiro.sokami.localtools.ShizukuAccessState
import com.mashiro.sokami.localtools.ShizukuVirtualDisplayDriver
import com.mashiro.sokami.localtools.VirtualDisplayController
import com.mashiro.sokami.localtools.WirelessAdbDiscovery
import com.mashiro.sokami.localtools.WorkspaceFileEngine
import com.mashiro.sokami.localtools.adb.LocalAdbManager
import com.mashiro.sokami.localtools.adb.LocalAdbState
import com.mashiro.sokami.localtools.buildAndroidDeviceTools
import com.mashiro.sokami.localtools.buildFileTools
import com.mashiro.sokami.remote.EncryptedPrefsRemoteCredentialStore
import com.mashiro.sokami.remote.RemoteDesktopBackend
import com.mashiro.sokami.remote.RemoteNetworkMonitor
import com.mashiro.sokami.remote.SqliteRemoteOfflineCache
import com.mashiro.sokami.service.AdbPairingNotifier
import com.mashiro.sokami.service.AgentForegroundService
import com.mashiro.sokami.service.FloatingControlOverlayService
import com.mashiro.sokami.ui.R as UiR
import kotlinx.coroutines.CoroutineExceptionHandler
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import okhttp3.OkHttpClient
import rikka.shizuku.Shizuku
import java.io.File
import java.util.Locale
import java.util.concurrent.TimeUnit

/** Static compile-time dependency container assembling both backends and all local tools. */
class AppContainer(private val appContext: Context) {
    private val exceptionHandler = CoroutineExceptionHandler { _, throwable ->
        Log.e("SokamiApp", SecretRedactor.redact(throwable.message ?: throwable.javaClass.simpleName))
    }
    val appScope = CoroutineScope(SupervisorJob() + Dispatchers.Default + exceptionHandler)
    val prefsRepo = AppPreferencesRepository.fromContext(appContext)
    val prefs: SharedPreferences get() = prefsRepo.prefs
    val preferences: StateFlow<AppPreferences> get() = prefsRepo.preferences
    val secrets = KeystoreSecretStore()

    val httpClient: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(30, TimeUnit.SECONDS)
            .pingInterval(25, TimeUnit.SECONDS)
            .build()
    }

    @Volatile var isUiInForeground: Boolean = false

    val workspaceDir = File(appContext.filesDir, "workspace").apply { mkdirs() }
    val skillsDir = File(appContext.filesDir, "skills").apply { mkdirs() }
    val workspaceEngine = WorkspaceFileEngine(workspaceDir)

    fun getSafTreeUri(): Uri? = prefsRepo.getSafTreeUri()

    fun saveSafTreeUri(uri: Uri) {
        prefsRepo.saveSafTreeUri(uri)
        refreshCapabilitiesAsync()
    }

    fun updatePreferences(next: AppPreferences) = prefsRepo.updatePreferences(next)

    val safHelper = SafTreeHelper(appContext, ::getSafTreeUri)
    val capabilityManager = DeviceCapabilityManager(appContext, ::getSafTreeUri)
    val virtualDisplayController = VirtualDisplayController(appContext)
    val wirelessAdbDiscovery = WirelessAdbDiscovery(appContext)
    val oemRomInfo: RomKeepAlive.Rom by lazy { RomKeepAlive.detectCurrent() }

    val localAdbManager: LocalAdbManager = LocalAdbManager(
        context = appContext,
        discovery = wirelessAdbDiscovery,
        onPairingEvent = { ev -> AdbPairingNotifier.handleEvent(appContext, ev) },
        onStateChanged = { st ->
            if (st is LocalAdbState.Ready && st.connected) {
                ShizukuVirtualDisplayDriver.bindTransportFallback(appContext, localAdbManager.asShellTransport())
            }
            refreshCapabilitiesAsync()
        },
    )

    val shizukuState: StateFlow<ShizukuAccessState> = ShizukuVirtualDisplayDriver.shizukuState

    private val _floatingOverlayGranted = MutableStateFlow(false)
    val floatingOverlayGranted: StateFlow<Boolean> = _floatingOverlayGranted.asStateFlow()

    private val _floatingOverlayEnabled = MutableStateFlow(false)
    val floatingOverlayEnabled: StateFlow<Boolean> = _floatingOverlayEnabled.asStateFlow()

    fun setFloatingOverlayEnabled(enabled: Boolean): Boolean {
        val granted = Settings.canDrawOverlays(appContext)
        _floatingOverlayGranted.value = granted
        val allowed = enabled && granted
        prefsRepo.setFloatingOverlayPreferred(allowed)
        _floatingOverlayEnabled.value = allowed
        FloatingControlOverlayService.syncRunning(appContext, allowed)
        return allowed
    }

    fun syncFloatingOverlayPermission() {
        val granted = Settings.canDrawOverlays(appContext)
        _floatingOverlayGranted.value = granted
        val effective = prefsRepo.isFloatingOverlayPreferred() && granted
        _floatingOverlayEnabled.value = effective
        FloatingControlOverlayService.syncRunning(appContext, effective)
    }

    private val _capabilities = MutableStateFlow<List<CapabilityInfo>>(emptyList())
    val capabilities: StateFlow<List<CapabilityInfo>> = _capabilities.asStateFlow()

    fun refreshCapabilities() {
        ShizukuVirtualDisplayDriver.inspectShizukuState(appContext)
        virtualDisplayController.refresh()
        _capabilities.value = capabilityManager.inspectAll()
    }

    fun refreshCapabilitiesAsync() {
        appScope.launch(Dispatchers.IO) { refreshCapabilities() }
    }

    fun requestShizukuPermission(): Boolean {
        ShizukuVirtualDisplayDriver.inspectShizukuState(appContext)
        return ShizukuVirtualDisplayDriver.requestShizukuPermission()
    }

    fun connectShizukuSidecar(): Result<String> {
        val res = ShizukuVirtualDisplayDriver.tryBind(
            context = appContext,
            versionCode = BuildConfig.VERSION_CODE,
            debuggable = BuildConfig.DEBUG,
        )
        refreshCapabilities()
        return res
    }

    suspend fun connectWirelessAdb(manualPort: Int? = null): Result<String> {
        val c = localAdbManager.connect(manualPort = manualPort, userInitiated = true)
            ?: return Result.failure(IllegalStateException("Wireless ADB connection failed (${localAdbManager.state.value})"))
        val res = ShizukuVirtualDisplayDriver.bindTransportFallback(appContext, localAdbManager.asShellTransport())
        refreshCapabilities()
        return if (res.isSuccess) res else Result.success("Connected Wireless ADB (${c.isOpen})")
    }

    private val toolRegistry by lazy {
        LocalToolRegistry(
            tools = buildFileTools(workspaceEngine, safHelper) +
                SafeWebFetchTool(httpClient) +
                buildAndroidDeviceTools(appContext, virtualDisplayController),
            isCapabilityGranted = capabilityManager::isGranted,
        )
    }

    val localStore = SqliteLocalAgentStore(appContext)
    val modelClient by lazy { MultiProtocolModelClient(httpClient) }
    val mcpClient by lazy { StreamableHttpMcpClient(httpClient, BuildConfig.VERSION_NAME) }

    private fun localizedContext(): Context {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) return appContext
        val locale = when (preferences.value.locale) {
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

    private fun notifyTurnExit(
        backend: BackendKind,
        sessionId: String,
        title: String,
        status: TurnStatus,
        reason: InterruptReason? = null,
    ) {
        if (isUiInForeground) return
        val ctx = localizedContext()
        val heading = when (status) {
            TurnStatus.RUNNING -> return
            TurnStatus.COMPLETED -> UiR.string.notif_turn_done_title
            TurnStatus.INTERRUPTED -> reason.interruptionLabel(backend)
            TurnStatus.FAILED -> UiR.string.notif_turn_failed
            TurnStatus.UNKNOWN -> UiR.string.turn_status_unconfirmed
        }
        val source = ctx.getString(if (backend == BackendKind.LOCAL) UiR.string.backend_local else UiR.string.backend_remote)
        val name = title.ifBlank { ctx.getString(UiR.string.drawer_untitled) }
        AgentForegroundService.postAttentionNotification(
            appContext, backend, sessionId, ctx.getString(heading), ctx.getString(UiR.string.notif_turn_session, source, name),
        )
    }

    private fun formatUndoReport(restored: Int, skipped: List<String>): String {
        val ctx = localizedContext()
        val head = ctx.getString(UiR.string.undo_restored_fmt, restored)
        return if (skipped.isEmpty()) head else "$head ${ctx.getString(UiR.string.undo_skipped_fmt, skipped.joinToString(", "))}"
    }

    private val leaseCoordinator = ForegroundLeaseCoordinator(appContext, ::localizedContext)
    private val stopLock = Mutex()
    private val _stopResults = MutableStateFlow<List<StopResult>>(emptyList())
    val stopResults = _stopResults.asStateFlow()

    fun dismissStopResults(displayed: List<StopResult>) {
        _stopResults.compareAndSet(displayed, emptyList())
    }

    fun stopAllRunning() {
        appScope.launch { stopAllRunningAndAwait() }
    }

    suspend fun stopAllRunningAndAwait(timeoutMs: Long = 2_500L) = appScope.async {
        // The foreground service can be released by a task exiting before the other backend replies.
        stopLock.withLock {
            val results = coroutineScope {
                val local = async { localBackend.interruptAllRunningAndAwait(timeoutMs) }
                val remote = async { remoteBackend.interruptAllRunningAndAwait(timeoutMs) }
                (local.await() + remote.await()).sortedBy { it.confirmed }
            }
            leaseCoordinator.syncBothCounts(localBackend.activeRunningCount(), remoteBackend.activeRunningCount())
            if (results.isNotEmpty()) _stopResults.value = results
            if (!isUiInForeground) {
                val ctx = localizedContext()
                for (result in results.filterNot { it.confirmed }) {
                    val source = ctx.getString(if (result.backend == BackendKind.LOCAL) UiR.string.backend_local else UiR.string.backend_remote)
                    AgentForegroundService.postAttentionNotification(
                        appContext, result.backend, result.sessionId, ctx.getString(result.outcome.labelResource()),
                        ctx.getString(UiR.string.notif_turn_session, source, result.title.ifBlank { result.sessionId }),
                    )
                }
            }
        }
    }.await()

    val localBackend by lazy {
        LocalAndroidBackend(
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
            defaultAutoTitleEnabled = true,
            onRunningCountChanged = { count, _ -> leaseCoordinator.updateLocalCount(count) },
            onAttentionNeeded = { title, body, sessionId ->
                if (!isUiInForeground) {
                    AgentForegroundService.postAttentionNotification(appContext, BackendKind.LOCAL, sessionId, title, body)
                }
            },
            onApprovalAttention = { approval ->
                if (!isUiInForeground) {
                    AgentForegroundService.postApprovalNotification(
                        appContext,
                        BackendKind.LOCAL,
                        approval,
                        formatAttentionTitle("approval", approval.toolName),
                        approval.summary.ifBlank { approval.reason },
                    )
                }
            },
            onApprovalResolved = { approvalId ->
                AgentForegroundService.cancelApprovalNotification(appContext, BackendKind.LOCAL, approvalId)
            },
            onTurnCompleted = { sessionId, title, status ->
                notifyTurnExit(BackendKind.LOCAL, sessionId, title, status)
            },
            formatRunningStatus = { count ->
                val ctx = localizedContext()
                if (count > 0) ctx.getString(UiR.string.notif_running_turns_fmt, count) else ctx.getString(UiR.string.notif_running_idle)
            },
            formatAttentionTitle = ::formatAttentionTitle,
            formatUndoReport = ::formatUndoReport,
        )
    }

    private val remoteCredStore = EncryptedPrefsRemoteCredentialStore(prefs, secrets)
    private val remoteOfflineCache = SqliteRemoteOfflineCache(appContext)

    val remoteBackend by lazy {
        RemoteDesktopBackend(
            httpClient = httpClient,
            appVersion = BuildConfig.VERSION_NAME,
            credentialStore = remoteCredStore,
            scope = appScope,
            offlineCache = remoteOfflineCache,
            pendingSendsDir = java.io.File(appContext.noBackupFilesDir, "remote-sends"),
            formatRpcError = { code ->
                when (code) {
                    "session.workspace_in_use" -> localizedContext().getString(UiR.string.remote_err_workspace_in_use)
                    "session.workspace_confirmation_required" -> localizedContext().getString(UiR.string.remote_err_workspace_confirmation)
                    "session.workspace_changed" -> localizedContext().getString(UiR.string.remote_err_workspace_changed)
                    "session.workspace_export_failed" -> localizedContext().getString(UiR.string.remote_err_workspace_export_failed)
                    "turn.not_retryable" -> localizedContext().getString(UiR.string.remote_turn_not_retryable)
                    "turn.not_editable" -> localizedContext().getString(UiR.string.remote_turn_not_editable)
                    else -> null
                }
            },
            onRunningCountChanged = { count, _ -> leaseCoordinator.updateRemoteCount(count) },
            onTurnCompleted = { sessionId, title, turn ->
                notifyTurnExit(BackendKind.REMOTE, sessionId, title, turn.status, turn.interruptReason)
            },
            onAttentionNeeded = { title, body, sessionId ->
                if (!isUiInForeground) {
                    AgentForegroundService.postAttentionNotification(appContext, BackendKind.REMOTE, sessionId, title, body)
                }
            },
            onApprovalAttention = { approval ->
                if (!isUiInForeground) {
                    AgentForegroundService.postApprovalNotification(
                        appContext,
                        BackendKind.REMOTE,
                        approval,
                        formatAttentionTitle("approval", approval.toolName),
                        approval.summary.ifBlank { approval.reason },
                    )
                }
            },
            onApprovalResolved = { approvalId ->
                AgentForegroundService.cancelApprovalNotification(appContext, BackendKind.REMOTE, approvalId)
            },
            formatRunningStatus = { count ->
                val ctx = localizedContext()
                if (count > 0) ctx.getString(UiR.string.notif_running_turns_fmt, count) else ctx.getString(UiR.string.notif_running_idle)
            },
            formatAttentionTitle = ::formatAttentionTitle,
        )
    }

    private val networkMonitor = RemoteNetworkMonitor(appContext) {
        remoteBackend.reconnectIfNeeded()
    }

    val defaultDeviceName: String
        get() = "${Build.MANUFACTURER.replaceFirstChar(Char::uppercase)} ${Build.MODEL}".trim().ifEmpty { "Sokami Android" }

    init {
        // Offload notification channels, Keystore credential decryption, WS reconnect, network monitor,
        // Shizuku/ADB probing, and capability inspection strictly onto Dispatchers.IO so cold start stays snappy!
        appScope.launch(Dispatchers.IO) {
            AgentForegroundService.ensureChannels(appContext)
            AdbPairingNotifier.ensureChannel(appContext)
            val granted = Settings.canDrawOverlays(appContext)
            _floatingOverlayGranted.value = granted
            _floatingOverlayEnabled.value = prefsRepo.isFloatingOverlayPreferred() && granted
            // Touch lazy localBackend so its asyncInit starts immediately on IO thread
            localBackend
            remoteBackend.startIfPaired()
            networkMonitor.start()
            registerShizukuListeners()
            val shizukuRes = connectShizukuSidecar()
            if (shizukuRes.isFailure && localAdbManager.state.value is LocalAdbState.Ready) {
                localAdbManager.ensureConnected(force = false)
            }
            refreshCapabilities()
        }
    }

    private fun registerShizukuListeners() {
        runCatching {
            Shizuku.addBinderReceivedListenerSticky {
                appScope.launch(Dispatchers.IO) {
                    val st = ShizukuVirtualDisplayDriver.inspectShizukuState(appContext)
                    if (st is ShizukuAccessState.Ready) {
                        connectShizukuSidecar()
                    } else {
                        refreshCapabilities()
                    }
                }
            }
            Shizuku.addBinderDeadListener {
                appScope.launch(Dispatchers.IO) { refreshCapabilities() }
            }
            Shizuku.addRequestPermissionResultListener { reqCode, grantResult ->
                if (reqCode == ShizukuVirtualDisplayDriver.SHIZUKU_PERMISSION_REQUEST_CODE &&
                    grantResult == PackageManager.PERMISSION_GRANTED
                ) {
                    appScope.launch(Dispatchers.IO) { connectShizukuSidecar() }
                } else {
                    appScope.launch(Dispatchers.IO) { refreshCapabilities() }
                }
            }
        }.getOrNull()
    }

    companion object {
        const val PREFS_NAME = AppPreferencesRepository.PREFS_NAME
        const val KEY_LOCALE = AppPreferencesRepository.KEY_LOCALE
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
