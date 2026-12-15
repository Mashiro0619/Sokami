package com.mashiro.sokami

import android.Manifest
import android.app.LocaleManager
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.os.LocaleList
import android.speech.RecognizerIntent
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.viewModels
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.core.content.FileProvider
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.lifecycleScope
import com.mashiro.sokami.core.AppLocaleMode
import com.mashiro.sokami.core.BackendKind
import com.mashiro.sokami.vm.ComposerTarget
import com.mashiro.sokami.core.SokamiJson
import com.mashiro.sokami.core.RemoteConnectionSnapshot
import com.mashiro.sokami.core.SensitiveMeta
import com.mashiro.sokami.core.ThemeMode
import com.mashiro.sokami.localtools.RomKeepAlive
import com.mashiro.sokami.localtools.TakeoverBridge
import com.mashiro.sokami.service.AgentForegroundService
import com.mashiro.sokami.ui.ComposeQrScannerScreen
import com.mashiro.sokami.ui.R as UiR
import com.mashiro.sokami.ui.navigation.SokamiAppShell
import com.mashiro.sokami.ui.chat.StopResultsSheet
import com.mashiro.sokami.ui.navigation.SokamiRoute
import com.mashiro.sokami.ui.navigation.SokamiRuntimeFlows
import com.mashiro.sokami.ui.settings.L2BridgeSnapshotUi
import com.mashiro.sokami.ui.theme.SokamiStartupThemePrefs
import com.mashiro.sokami.ui.theme.SokamiTheme
import com.mashiro.sokami.vm.MainShellViewModel
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.util.Locale

/**
 * Slim Android 14+ (minSdk 34) host Activity:
 * - Synchronous zero-flash theme read via [SokamiStartupThemePrefs] before first frame
 * - Zero root-level 23-StateFlow waterfall: passes [SokamiRuntimeFlows] so each screen/slot collects only its own narrow slice
 * - Delegates all shell state, draft serialization, uninterruptible send/create, media decode, and search to [MainShellViewModel]
 */
class MainActivity : ComponentActivity() {
    private lateinit var container: AppContainer
    private val shellViewModel: MainShellViewModel by viewModels {
        MainShellViewModel.factory(applicationContext, (application as SokamiApplication).container)
    }

    private fun activeSessionKey(): Pair<BackendKind, String?> {
        val kind = container.preferences.value.activeBackend
        val sid = if (kind == BackendKind.LOCAL) {
            container.localBackend.state.value.activeSessionId
        } else {
            container.remoteBackend.state.value.activeSessionId
        }
        return kind to sid
    }

    private fun mediaTarget(): ComposerTarget {
        val (kind, sid) = activeSessionKey()
        val backend = if (kind == BackendKind.LOCAL) container.localBackend else container.remoteBackend
        return shellViewModel.composerTarget(kind, sid, backend)
    }

    private var galleryTarget: ComposerTarget? = null
    private var documentTarget: ComposerTarget? = null
    private val pickImageLauncher = registerForActivityResult(ActivityResultContracts.GetMultipleContents()) { uris ->
        val target = galleryTarget ?: return@registerForActivityResult
        galleryTarget = null
        shellViewModel.ingestMedia(target, uris, images = true)
    }

    private var pendingPhoto: File? = null
    private var photoTarget: ComposerTarget? = null

    private fun cameraUri(photo: File) = FileProvider.getUriForFile(this, "$packageName.camera", photo)

    private val takePhotoLauncher = registerForActivityResult(ActivityResultContracts.TakePicture()) { saved ->
        val photo = pendingPhoto ?: return@registerForActivityResult
        val target = photoTarget
        pendingPhoto = null
        photoTarget = null
        if (saved && target != null) {
            shellViewModel.ingestMedia(target, listOf(cameraUri(photo)), images = true) { photo.delete() }
        } else if (!saved) {
            photo.delete()
        }
    }

    private val cameraPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (!granted) {
            photoTarget = null
            Toast.makeText(this, UiR.string.chat_camera_denied, Toast.LENGTH_SHORT).show()
            return@registerForActivityResult
        }
        try {
            val dir = File(cacheDir, "camera").apply { mkdirs() }
            val photo = File.createTempFile("capture-", ".jpg", dir)
            pendingPhoto = photo
            takePhotoLauncher.launch(cameraUri(photo))
        } catch (e: Exception) {
            pendingPhoto?.delete()
            pendingPhoto = null
            photoTarget = null
            Toast.makeText(this, UiR.string.attach_image_failed, Toast.LENGTH_SHORT).show()
        }
    }

    private val pickDocumentLauncher = registerForActivityResult(ActivityResultContracts.GetContent()) { uri ->
        val target = documentTarget ?: return@registerForActivityResult
        documentTarget = null
        if (uri != null) shellViewModel.ingestMedia(target, listOf(uri))
    }

    private val voiceRecognizerLauncher = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { res ->
        shellViewModel.setVoiceListening(false)
        val spoken = res.data?.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS)?.firstOrNull()?.trim()
        if (!spoken.isNullOrEmpty()) {
            shellViewModel.postSharedText(mediaTarget(), spoken)
        }
    }

    private val safTreeLauncher = registerForActivityResult(ActivityResultContracts.OpenDocumentTree()) { uri ->
        if (uri != null) {
            val flags = Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION
            runCatching { contentResolver.takePersistableUriPermission(uri, flags) }.getOrNull()
            container.saveSafTreeUri(uri)
        }
    }

    private val notifPermLauncher = registerForActivityResult(ActivityResultContracts.RequestPermission()) {
        container.refreshCapabilitiesAsync()
    }

    @OptIn(ExperimentalCoroutinesApi::class)
    private fun buildRuntimeFlows(): SokamiRuntimeFlows {
        val uiScope = lifecycleScope
        val localProvidersFlow = container.localBackend.state
            .map { it.providers }
            .distinctUntilChanged()
            .stateIn(uiScope, SharingStarted.WhileSubscribed(5_000), container.localBackend.state.value.providers)
        val remoteConnectionFlow = container.remoteBackend.state
            .map { it.connection ?: RemoteConnectionSnapshot() }
            .distinctUntilChanged()
            .stateIn(
                uiScope,
                SharingStarted.WhileSubscribed(5_000),
                container.remoteBackend.state.value.connection ?: RemoteConnectionSnapshot(),
            )
        val wirelessEndpointsFlow = container.wirelessAdbDiscovery.endpoints
            .map { list ->
                list.map { "${it.serviceName} (${if (it.isPairing) "pair" else "connect"}) · ${it.host}:${it.port}" }
            }
            .distinctUntilChanged()
            .stateIn(uiScope, SharingStarted.WhileSubscribed(5_000), emptyList())
        val takeoverFlow = TakeoverBridge.pending
            .map { it?.reason to it?.packageName }
            .distinctUntilChanged()
            .stateIn(uiScope, SharingStarted.WhileSubscribed(5_000), null to null)
        val l2BridgeFlow = combine(
            combine(
                container.shizukuState,
                container.localAdbManager.state,
                container.localAdbManager.pairing,
                container.floatingOverlayGranted,
                container.floatingOverlayEnabled,
            ) { shizuku, adb, pairing, overlayGranted, overlayEnabled ->
                listOf<Any?>(shizuku, adb, pairing, overlayGranted, overlayEnabled)
            },
            container.capabilities,
            shellViewModel.resumeTick,
        ) { coreList, _, _ ->
            val shizuku = coreList[0] as com.mashiro.sokami.localtools.ShizukuAccessState
            val adb = coreList[1] as com.mashiro.sokami.localtools.adb.LocalAdbState
            val pairing = coreList[2] as com.mashiro.sokami.localtools.adb.AdbPairingFlow?
            val overlayGranted = coreList[3] as Boolean
            val overlayEnabled = coreList[4] as Boolean
            val isZh = Locale.getDefault().language.equals("zh", ignoreCase = true)
            L2BridgeSnapshotMapper.build(
                context = this@MainActivity,
                rom = container.oemRomInfo,
                shizukuState = shizuku,
                adbState = adb,
                adbPairingPort = pairing?.port,
                adbPairingBusy = pairing?.busy == true,
                adbPairingError = pairing?.errorDetail,
                floatingOverlayGranted = overlayGranted,
                floatingOverlayEnabled = overlayEnabled,
                isZh = isZh,
                launchKeepAliveSettings = { vendor, kind -> RomKeepAlive.launchTarget(this@MainActivity, vendor, kind) },
            )
        }.distinctUntilChanged().stateIn(uiScope, SharingStarted.WhileSubscribed(5_000), L2BridgeSnapshotUi())

        val vdPreviewPngFlow = container.virtualDisplayController.status
            .map { it.active to it.displayId }
            .distinctUntilChanged()
            .flatMapLatest { (active, displayId) ->
                flow {
                    if (!active || displayId == null) {
                        emit(null)
                    } else {
                        while (true) {
                            val png = withContext(Dispatchers.IO) {
                                container.virtualDisplayController.captureFramePng()
                            }
                            emit(png)
                            delay(500L)
                        }
                    }
                }
            }
            .stateIn(uiScope, SharingStarted.WhileSubscribed(2_000), null)

        return SokamiRuntimeFlows(
            localProviders = localProvidersFlow,
            remoteConnection = remoteConnectionFlow,
            capabilities = container.capabilities,
            skills = container.localBackend.skills,
            mcpServers = container.localBackend.mcpServers,
            alwaysAllowTools = container.localBackend.alwaysAllowTools,
            memories = container.localBackend.memories,
            promptSettings = container.localBackend.promptSettings,
            virtualDisplayStatus = container.virtualDisplayController.status,
            virtualDisplayPreviewPng = vdPreviewPngFlow,
            wirelessAdbEndpoints = wirelessEndpointsFlow,
            l2Bridge = l2BridgeFlow,
            takeoverState = takeoverFlow,
            attachmentsBySession = shellViewModel.attachmentsBySession,
        )
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        galleryTarget?.let { outState.putString("galleryTarget", SokamiJson.encodeToString(it)) }
        documentTarget?.let { outState.putString("documentTarget", SokamiJson.encodeToString(it)) }
        photoTarget?.let {
            outState.putString("photoTarget", SokamiJson.encodeToString(it))
            outState.putString("photoName", pendingPhoto?.name)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        galleryTarget = savedInstanceState?.getString("galleryTarget")?.let {
            runCatching { SokamiJson.decodeFromString<ComposerTarget>(it) }.getOrNull()
        }
        documentTarget = savedInstanceState?.getString("documentTarget")?.let {
            runCatching { SokamiJson.decodeFromString<ComposerTarget>(it) }.getOrNull()
        }
        photoTarget = savedInstanceState?.getString("photoTarget")?.let {
            runCatching { SokamiJson.decodeFromString<ComposerTarget>(it) }.getOrNull()
        }
        pendingPhoto = savedInstanceState?.getString("photoName")?.takeIf { it.startsWith("capture-") && it == File(it).name }
            ?.let { File(File(cacheDir, "camera"), it) }
        container = (application as SokamiApplication).container
        val startup = SokamiStartupThemePrefs.readSync(this)
        val systemDarkInitial = (resources.configuration.uiMode and android.content.res.Configuration.UI_MODE_NIGHT_MASK) ==
            android.content.res.Configuration.UI_MODE_NIGHT_YES
        val initialDark = when (startup.mode) {
            ThemeMode.DARK -> true
            ThemeMode.LIGHT -> false
            ThemeMode.SYSTEM -> systemDarkInitial
        }
        applyEdgeToEdge(initialDark)
        reconcilePlatformLocale()
        if (savedInstanceState == null) {
            handleIncomingIntent(intent, initialLaunch = true)
        }

        val runtimeFlows = buildRuntimeFlows()

        setContent {
            // Root collects ONLY theme/backend prefs and lightweight Activity signals — ZERO streaming transcript recompositions!
            val prefs by container.preferences.collectAsStateWithLifecycle()
            val shareRevision by shellViewModel.shareRevision.collectAsStateWithLifecycle()
            val incomingRoute by shellViewModel.incomingRoute.collectAsStateWithLifecycle()
            val incomingNewChat by shellViewModel.pendingNewChat.collectAsStateWithLifecycle()
            val isVoiceListening by shellViewModel.isVoiceListening.collectAsStateWithLifecycle()
            val wirelessAdbScanning by shellViewModel.wirelessAdbScanning.collectAsStateWithLifecycle()

            var shellBlurDepth by remember { mutableIntStateOf(0) }

            DisposableEffect(wirelessAdbScanning) {
                if (wirelessAdbScanning) {
                    container.wirelessAdbDiscovery.acquireLease("ui_scan")
                } else {
                    container.wirelessAdbDiscovery.releaseLease("ui_scan")
                }
                onDispose {
                    container.wirelessAdbDiscovery.releaseLease("ui_scan")
                }
            }

            val effectiveDark = when (prefs.theme) {
                ThemeMode.DARK -> true
                ThemeMode.LIGHT -> false
                ThemeMode.SYSTEM -> isSystemInDarkTheme()
            }
            LaunchedEffect(effectiveDark) {
                applyEdgeToEdge(effectiveDark)
            }

            val activeBackend = if (prefs.activeBackend == BackendKind.LOCAL) container.localBackend else container.remoteBackend

            val settingsCallbacks = remember(container) {
                SettingsActionDispatcher.build(
                    appContext = applicationContext,
                    container = container,
                    onOpenQrScanner = { shellViewModel.requestRoute(SokamiRoute.QrScanner) },
                    onToggleScan = { enable -> shellViewModel.setWirelessAdbScanning(enable) },
                    onPickSafFolder = { safTreeLauncher.launch(null) },
                    onRequestPostNotifications = { notifPermLauncher.launch(Manifest.permission.POST_NOTIFICATIONS) },
                    onLaunchSystemIntent = { intent -> runCatching { startActivity(intent) }.getOrNull() },
                    onSyncPlatformLocale = ::syncPlatformLocale,
                )
            }

            SokamiTheme(
                mode = prefs.theme,
                palette = prefs.palette,
                amoledDark = prefs.amoledDark,
                activeBackend = prefs.activeBackend,
                onShellBlurChange = { active ->
                    shellBlurDepth = if (active) shellBlurDepth + 1 else (shellBlurDepth - 1).coerceAtLeast(0)
                },
            ) {
                val stopResults by container.stopResults.collectAsStateWithLifecycle()
                if (stopResults.isNotEmpty()) {
                    StopResultsSheet(stopResults) { container.dismissStopResults(stopResults) }
                }
                SokamiAppShell(
                    prefs = prefs,
                    activeBackend = activeBackend,
                    runtimeFlows = runtimeFlows,
                    shellController = shellViewModel,
                    initialRemoteUrl = container.remoteBackend.lastServerOrigin(),
                    defaultDeviceName = container.defaultDeviceName,
                    wirelessAdbScanning = wirelessAdbScanning,
                    vdPreviewFramePng = null,
                    shareRevision = shareRevision,
                    incomingRouteRequest = incomingRoute,
                    incomingNewChatRequest = incomingNewChat,
                    isVoiceListening = isVoiceListening,
                    shellBlurActive = shellBlurDepth > 0,
                    settingsCallbacks = settingsCallbacks,
                    onConsumeIncomingShare = { kind, sid, origin, project ->
                        shellViewModel.consumeSharedText(ComposerTarget(kind, sid, origin, project))
                    },
                    onConsumeIncomingRoute = { shellViewModel.consumeIncomingRoute() },
                    onConsumeIncomingNewChat = { shellViewModel.consumePendingNewChat() },
                    onSwitchBackend = { next -> container.updatePreferences(prefs.copy(activeBackend = next)) },
                    onPickImageGallery = {
                        galleryTarget = mediaTarget()
                        pickImageLauncher.launch("image/*")
                    },
                    onPickPhotoCamera = {
                        photoTarget = mediaTarget()
                        cameraPermission.launch(Manifest.permission.CAMERA)
                    },
                    onPickDocument = {
                        documentTarget = mediaTarget()
                        pickDocumentLauncher.launch("*/*")
                    },
                    onAddPastedAttachment = { att ->
                        val (k, sid) = activeSessionKey()
                        shellViewModel.addAttachments(k, sid, listOf(att))
                    },
                    onRemoveAttachment = { id ->
                        val (k, sid) = activeSessionKey()
                        shellViewModel.removeAttachment(k, sid, id)
                    },
                    onConsumeSessionAttachments = { kind, sid, ids ->
                        shellViewModel.consumeAttachments(kind, sid, ids)
                    },
                    onClearAttachments = {
                        val (k, sid) = activeSessionKey()
                        shellViewModel.clearAttachments(k, sid)
                    },
                    onToggleVoiceInput = { launchVoiceInput() },
                    onBringVdToMain = {
                        container.appScope.launch(Dispatchers.IO) {
                            container.virtualDisplayController.bringActiveAppToMainDisplay()
                        }
                    },
                    onTakeoverDone = { TakeoverBridge.clear() },
                    onDecryptSensitive = { enc ->
                        activeBackend.decryptSensitive(SensitiveMeta("", enc)).getOrNull()
                    },
                    onRefreshDrawer = {
                        if (prefs.activeBackend == BackendKind.REMOTE) {
                            container.remoteBackend.reconnectNow()
                        } else {
                            container.localBackend.refreshMetadataAsync()
                        }
                    },
                    qrScannerContent = { onScanned, onClose ->
                        ComposeQrScannerScreen(
                            onScanned = onScanned,
                            onClose = onClose,
                        )
                    },
                )
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIncomingIntent(intent)
    }

    override fun onStart() {
        super.onStart()
        container.isUiInForeground = true
        reconcilePlatformLocale()
        container.syncFloatingOverlayPermission()
        container.refreshCapabilitiesAsync()
        shellViewModel.bumpResumeTick()
    }

    override fun onStop() {
        container.isUiInForeground = false
        shellViewModel.setWirelessAdbScanning(false)
        container.wirelessAdbDiscovery.releaseLease("ui_scan")
        super.onStop()
    }

    private fun launchVoiceInput() {
        val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
            putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            putExtra(RecognizerIntent.EXTRA_PROMPT, getString(UiR.string.chat_voice_listening))
        }
        val launched = runCatching {
            shellViewModel.setVoiceListening(true)
            voiceRecognizerLauncher.launch(intent)
        }.isSuccess
        if (!launched) {
            shellViewModel.setVoiceListening(false)
            Toast.makeText(this, getString(UiR.string.err_generic_failed), Toast.LENGTH_SHORT).show()
        }
    }

    private fun syncPlatformLocale(mode: AppLocaleMode) {
        val lm = getSystemService(LocaleManager::class.java) ?: return
        val desired = when (mode) {
            AppLocaleMode.SYSTEM -> LocaleList.getEmptyLocaleList()
            AppLocaleMode.ZH_CN -> LocaleList(Locale.SIMPLIFIED_CHINESE)
            AppLocaleMode.EN_US -> LocaleList(Locale.US)
        }
        if (lm.applicationLocales != desired) {
            lm.applicationLocales = desired
        }
    }

    private fun reconcilePlatformLocale() {
        val lm = getSystemService(LocaleManager::class.java) ?: return
        val locales = lm.applicationLocales
        val platformMode = if (locales.isEmpty) {
            AppLocaleMode.SYSTEM
        } else {
            when (locales[0]?.language?.lowercase(Locale.ROOT)) {
                "zh" -> AppLocaleMode.ZH_CN
                "en" -> AppLocaleMode.EN_US
                else -> AppLocaleMode.SYSTEM
            }
        }
        val cur = container.preferences.value
        if (cur.locale != platformMode) {
            container.updatePreferences(cur.copy(locale = platformMode))
        }
    }

    private fun applyEdgeToEdge(isDark: Boolean) {
        val lightNavScrim = Color.argb(0x80, 0x1b, 0x1b, 0x1b)
        enableEdgeToEdge(
            statusBarStyle = if (isDark) SystemBarStyle.dark(Color.TRANSPARENT) else SystemBarStyle.light(Color.TRANSPARENT, lightNavScrim),
            navigationBarStyle = if (isDark) SystemBarStyle.dark(Color.TRANSPARENT) else SystemBarStyle.light(Color.TRANSPARENT, lightNavScrim),
        )
    }

    private fun handleIncomingIntent(intent: Intent?, initialLaunch: Boolean = false) {
        if (intent == null) return
        if (initialLaunch && (intent.action == Intent.ACTION_SEND || intent.action == Intent.ACTION_SEND_MULTIPLE ||
                intent.action == Intent.ACTION_PROCESS_TEXT)
        ) {
            // There is no visible recipient on a cold start. Pin the new draft before session hydration can
            // auto-select a recent conversation and silently route the share to that remote draft.
            val backend = if (container.preferences.value.activeBackend == BackendKind.LOCAL) container.localBackend else container.remoteBackend
            container.appScope.launch(start = CoroutineStart.UNDISPATCHED) { backend.clearActiveSession() }
        }
        when (intent.action) {
            Intent.ACTION_PROCESS_TEXT -> {
                val text = intent.getCharSequenceExtra(Intent.EXTRA_PROCESS_TEXT)?.toString()?.trim()
                if (!text.isNullOrEmpty()) shellViewModel.postSharedText(mediaTarget(), text)
                intent.action = Intent.ACTION_MAIN
            }
            Intent.ACTION_SEND -> {
                val target = mediaTarget()
                val text = intent.getStringExtra(Intent.EXTRA_TEXT)?.trim()
                if (!text.isNullOrEmpty()) shellViewModel.postSharedText(target, text)
                val streamUri = intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
                if (streamUri != null) shellViewModel.ingestMedia(target, listOf(streamUri), mimeHint = intent.type)
                intent.action = Intent.ACTION_MAIN
            }
            Intent.ACTION_SEND_MULTIPLE -> {
                val target = mediaTarget()
                intent.getStringExtra(Intent.EXTRA_TEXT)?.trim()?.let { shellViewModel.postSharedText(target, it) }
                val uris = intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri::class.java).orEmpty()
                shellViewModel.ingestMedia(target, uris, mimeHint = intent.type)
                intent.action = Intent.ACTION_MAIN
            }
            ACTION_SHORTCUT_SCAN_QR -> {
                shellViewModel.requestRoute(SokamiRoute.QrScanner)
                intent.action = Intent.ACTION_MAIN
            }
            ACTION_SHORTCUT_NEW_CHAT -> {
                shellViewModel.requestRoute(SokamiRoute.Chat)
                shellViewModel.requestNewChat()
                intent.action = Intent.ACTION_MAIN
            }
        }
        val navBackend = intent.getStringExtra(AgentForegroundService.EXTRA_NAV_BACKEND)
        val navSession = intent.getStringExtra(AgentForegroundService.EXTRA_NAV_SESSION_ID)
        if (navBackend != null && navSession != null) {
            intent.removeExtra(AgentForegroundService.EXTRA_NAV_BACKEND)
            intent.removeExtra(AgentForegroundService.EXTRA_NAV_SESSION_ID)
            val targetKind = runCatching { BackendKind.valueOf(navBackend) }.getOrNull() ?: return
            shellViewModel.requestRoute(SokamiRoute.Chat)
            container.updatePreferences(container.preferences.value.copy(activeBackend = targetKind))
            container.appScope.launch {
                val target = if (targetKind == BackendKind.LOCAL) container.localBackend else container.remoteBackend
                target.selectSession(navSession)
            }
        }
    }

    companion object {
        const val ACTION_SHORTCUT_NEW_CHAT = "com.mashiro.sokami.shortcut.NEW_CHAT"
        const val ACTION_SHORTCUT_SCAN_QR = "com.mashiro.sokami.shortcut.SCAN_QR"
    }
}
