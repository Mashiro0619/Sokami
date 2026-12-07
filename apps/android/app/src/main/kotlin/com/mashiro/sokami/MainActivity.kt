package com.mashiro.sokami

import android.Manifest
import android.app.LocaleManager
import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.content.res.Configuration
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import android.os.LocaleList
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.Computer
import androidx.compose.material.icons.outlined.Menu
import androidx.compose.material.icons.outlined.PhoneAndroid
import androidx.compose.material.icons.outlined.Settings
import androidx.compose.material3.Button
import androidx.compose.material3.DrawerValue
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalNavigationDrawer
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SegmentedButton
import androidx.compose.material3.SegmentedButtonDefaults
import androidx.compose.material3.SingleChoiceSegmentedButtonRow
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.rememberDrawerState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalClipboard
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.toClipEntry
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.mashiro.sokami.core.AppLocaleMode
import com.mashiro.sokami.core.BackendKind
import com.mashiro.sokami.core.ConnectionPhase
import com.mashiro.sokami.core.RemoteConnectionSnapshot
import com.mashiro.sokami.core.SessionSummary
import com.mashiro.sokami.core.ThemeMode
import com.mashiro.sokami.remote.PairErrorKind
import com.mashiro.sokami.remote.PairOutcome
import com.mashiro.sokami.service.AgentForegroundService
import com.mashiro.sokami.ui.ApprovalPromptBar
import com.mashiro.sokami.ui.ComposerBar
import com.mashiro.sokami.ui.TodoDockStrip
import com.mashiro.sokami.ui.LocalSokamiColors
import com.mashiro.sokami.ui.MessageTimeline
import com.mashiro.sokami.ui.NewSessionDialog
import com.mashiro.sokami.ui.R as UiR
import com.mashiro.sokami.ui.SessionDrawerContent
import com.mashiro.sokami.ui.SettingsCallbacks
import com.mashiro.sokami.ui.SettingsScreen
import com.mashiro.sokami.ui.SettingsTab
import com.mashiro.sokami.ui.SokamiTheme
import com.mashiro.sokami.ui.SwarmBoardView
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.util.Locale

class MainActivity : ComponentActivity() {
    private val sharedTextFlow = MutableStateFlow<String?>(null)
    private lateinit var container: AppContainer

    private val safTreeLauncher = registerForActivityResult(ActivityResultContracts.OpenDocumentTree()) { uri ->
        if (uri != null) {
            val flags = Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION
            runCatching { contentResolver.takePersistableUriPermission(uri, flags) }
            container.saveSafTreeUri(uri)
        }
    }

    private val notifPermLauncher = registerForActivityResult(ActivityResultContracts.RequestPermission()) {
        container.refreshCapabilities()
    }

    override fun attachBaseContext(newBase: Context) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            super.attachBaseContext(newBase)
            return
        }
        val prefs = newBase.getSharedPreferences(AppContainer.PREFS_NAME, Context.MODE_PRIVATE)
        val mode = AppLocaleMode.fromTag(prefs.getString(AppContainer.KEY_LOCALE, AppLocaleMode.SYSTEM.tag))
        val wrapped = when (mode) {
            AppLocaleMode.SYSTEM -> newBase
            AppLocaleMode.ZH_CN -> wrapLocale(newBase, Locale.SIMPLIFIED_CHINESE)
            AppLocaleMode.EN_US -> wrapLocale(newBase, Locale.US)
        }
        super.attachBaseContext(wrapped)
    }

    private fun wrapLocale(base: Context, locale: Locale): Context {
        val config = Configuration(base.resources.configuration)
        config.setLocale(locale)
        return base.createConfigurationContext(config)
    }

    private fun syncPlatformLocale(mode: AppLocaleMode) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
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
    }

    private fun reconcilePlatformLocale() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
        val lm = getSystemService(LocaleManager::class.java) ?: return
        val locales = lm.applicationLocales
        val platformMode = if (locales.isEmpty) {
            AppLocaleMode.SYSTEM
        } else {
            val primary = locales[0]
            when (primary?.language?.lowercase(Locale.ROOT)) {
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

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        container = (application as SokamiApplication).container
        reconcilePlatformLocale()
        applyEdgeToEdge(container.preferences.value.theme == ThemeMode.DARK)
        if (savedInstanceState == null) {
            handleIncomingIntent(intent)
        }

        setContent {
            val prefs by container.preferences.collectAsStateWithLifecycle()
            val isDark = prefs.theme == ThemeMode.DARK
            LaunchedEffect(isDark) {
                applyEdgeToEdge(isDark)
            }
            SokamiTheme(mode = prefs.theme) {
                SokamiRootScreen(
                    container = container,
                    sharedTextFlow = sharedTextFlow,
                    onPickSafFolder = { safTreeLauncher.launch(null) },
                    onOpenAccessibility = { runCatching { startActivity(container.capabilityManager.accessibilitySettingsIntent()) } },
                    onOpenNotificationAccess = { runCatching { startActivity(container.capabilityManager.notificationListenerSettingsIntent()) } },
                    onRequestPostNotifications = {
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                            notifPermLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
                        }
                    },
                    onLocaleChanged = { mode ->
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                            syncPlatformLocale(mode)
                        } else {
                            recreate()
                        }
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
        container.refreshCapabilities()
    }

    override fun onStop() {
        container.isUiInForeground = false
        super.onStop()
    }

    private fun handleIncomingIntent(intent: Intent?) {
        if (intent == null) return
        if (intent.action == Intent.ACTION_SEND && intent.type == "text/plain") {
            val text = intent.getStringExtra(Intent.EXTRA_TEXT)?.trim()
            intent.removeExtra(Intent.EXTRA_TEXT)
            intent.action = Intent.ACTION_MAIN
            if (!text.isNullOrEmpty()) sharedTextFlow.value = text
        }
        val navBackend = intent.getStringExtra(AgentForegroundService.EXTRA_NAV_BACKEND)
        val navSession = intent.getStringExtra(AgentForegroundService.EXTRA_NAV_SESSION_ID)
        if (navBackend != null && navSession != null) {
            intent.removeExtra(AgentForegroundService.EXTRA_NAV_BACKEND)
            intent.removeExtra(AgentForegroundService.EXTRA_NAV_SESSION_ID)
            val kind = runCatching { BackendKind.valueOf(navBackend) }.getOrNull() ?: return
            container.updatePreferences(container.preferences.value.copy(activeBackend = kind))
            container.appScope.launch {
                val target = if (kind == BackendKind.LOCAL) container.localBackend else container.remoteBackend
                target.selectSession(navSession)
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun SokamiRootScreen(
    container: AppContainer,
    sharedTextFlow: MutableStateFlow<String?>,
    onPickSafFolder: () -> Unit,
    onOpenAccessibility: () -> Unit,
    onOpenNotificationAccess: () -> Unit,
    onRequestPostNotifications: () -> Unit,
    onLocaleChanged: (AppLocaleMode) -> Unit,
) {
    val context = LocalContext.current
    val clipboard = LocalClipboard.current
    val scope = rememberCoroutineScope()

    val prefs by container.preferences.collectAsStateWithLifecycle()
    val localState by container.localBackend.state.collectAsStateWithLifecycle()
    val remoteState by container.remoteBackend.state.collectAsStateWithLifecycle()
    val capabilities by container.capabilities.collectAsStateWithLifecycle()
    val skills by container.localBackend.skills.collectAsStateWithLifecycle()
    val mcpServers by container.localBackend.mcpServers.collectAsStateWithLifecycle()
    val alwaysAllowTools by container.localBackend.alwaysAllowTools.collectAsStateWithLifecycle()
    val incomingShare by sharedTextFlow.collectAsStateWithLifecycle()

    val activeKind = prefs.activeBackend
    val activeBackend = if (activeKind == BackendKind.LOCAL) container.localBackend else container.remoteBackend
    val uiState = if (activeKind == BackendKind.LOCAL) localState else remoteState

    var settingsTab by rememberSaveable { mutableStateOf<SettingsTab?>(null) }
    var newSessionOpen by rememberSaveable { mutableStateOf(false) }
    var activeTab by rememberSaveable(activeKind, uiState.activeSessionId) { mutableIntStateOf(0) } // 0 = Chat, 1 = Swarm
    var composerText by rememberSaveable { mutableStateOf("") }
    var searchQuery by rememberSaveable { mutableStateOf("") }
    var filteredSessions by remember { mutableStateOf(uiState.sessions) }
    var isSending by remember { mutableStateOf(false) }
    var isStopping by remember { mutableStateOf(false) }

    val drawerState = rememberDrawerState(initialValue = DrawerValue.Closed)

    LaunchedEffect(incomingShare) {
        val text = incomingShare
        if (!text.isNullOrEmpty()) {
            composerText = if (composerText.isBlank()) text else "$composerText\n$text"
            sharedTextFlow.value = null
        }
    }

    LaunchedEffect(activeKind, searchQuery, uiState.sessions) {
        filteredSessions = if (searchQuery.isBlank()) {
            uiState.sessions
        } else {
            activeBackend.searchSessions(searchQuery)
        }
    }

    val currentPickSaf by rememberUpdatedState(onPickSafFolder)
    val currentOpenA11y by rememberUpdatedState(onOpenAccessibility)
    val currentOpenNotif by rememberUpdatedState(onOpenNotificationAccess)
    val currentReqPostNotif by rememberUpdatedState(onRequestPostNotifications)
    val currentOnLocaleChanged by rememberUpdatedState(onLocaleChanged)

    val settingsCallbacks = remember(container, context) {
        SettingsCallbacks(
            onCheckHealth = { url -> container.remoteBackend.checkHealth(url) },
            onPairRemote = { origin, code, devName ->
                when (val outcome = container.remoteBackend.pairAndConnect(origin, code, devName)) {
                    is PairOutcome.Ok -> {
                        container.updatePreferences(container.preferences.value.copy(activeBackend = BackendKind.REMOTE))
                        Result.success("${context.getString(UiR.string.remote_paired_connecting)} (${outcome.data.deviceName})")
                    }
                    is PairOutcome.Err -> {
                        val msg = when (outcome.kind) {
                            PairErrorKind.INVALID_URL -> context.getString(UiR.string.remote_err_invalid_url)
                            PairErrorKind.INVALID_CODE -> context.getString(UiR.string.remote_err_code_rejected)
                            PairErrorKind.INVALID_DEVICE -> context.getString(UiR.string.remote_err_invalid_device)
                            PairErrorKind.RATE_LIMITED -> context.getString(UiR.string.remote_err_rate_limited, outcome.retryAfterSeconds ?: 60)
                            PairErrorKind.ORIGIN -> context.getString(UiR.string.conn_error_origin)
                            PairErrorKind.NETWORK -> outcome.message.ifBlank { context.getString(UiR.string.err_unreachable) }
                        }
                        Result.failure(RuntimeException(msg))
                    }
                }
            },
            onConnectToken = { origin, token, devName ->
                withContext(Dispatchers.IO) {
                    container.remoteBackend.connectWithToken(origin, token, devName)
                }.also { r ->
                    if (r.isSuccess) {
                        container.updatePreferences(container.preferences.value.copy(activeBackend = BackendKind.REMOTE))
                    }
                }
            },
            onReconnectRemote = { container.remoteBackend.reconnectNow() },
            onDisconnectRemote = { clear -> container.remoteBackend.disconnect(clear) },
            onSaveProvider = { name, proto, url, auth, key ->
                container.localBackend.saveProvider(null, name, proto, url, authMode = auth, newApiKey = key).map { }
            },
            onDeleteProvider = { id -> container.localBackend.deleteProvider(id) },
            onTestProvider = { id -> container.localBackend.testProviderConnection(id) },
            onAddModel = { pid, mid, name, ctx, reasoning ->
                container.localBackend.saveModel(null, pid, mid, name, ctx, reasoningLevels = reasoning).map { }
            },
            onDeleteModel = { id -> container.localBackend.deleteModel(id) },
            onRefreshCapabilities = { container.refreshCapabilities() },
            onPickSafFolder = { currentPickSaf() },
            onOpenAccessibilitySettings = { currentOpenA11y() },
            onOpenNotificationSettings = { currentOpenNotif() },
            onRequestPostNotifications = { currentReqPostNotif() },
            onSaveSkill = { name, desc, body ->
                container.localBackend.saveSkill(name, name, desc, body)
            },
            onDeleteSkill = { id -> container.localBackend.deleteSkill(id) },
            onSaveMcp = { name, url, auth ->
                container.localBackend.saveMcpServer(null, name, url, auth).map { }
            },
            onRefreshMcp = { id -> container.localBackend.refreshMcpTools(id) },
            onDeleteMcp = { id -> container.localBackend.deleteMcpServer(id) },
            onUpdatePreferences = { next ->
                val localeChanged = next.locale != container.preferences.value.locale
                container.updatePreferences(next)
                if (localeChanged) currentOnLocaleChanged(next.locale)
            },
            onUndoFileBatch = { batchId -> container.localBackend.undoFileBatch(batchId) },
            onRevokeAlwaysAllowTool = { toolName -> container.localBackend.revokeAlwaysAllowTool(toolName) },
            onClearAlwaysAllowTools = { container.localBackend.clearAlwaysAllowTools() },
        )
    }

    val openedTab = settingsTab
    if (openedTab != null) {
        BackHandler { settingsTab = null }
        SettingsScreen(
            initialTab = openedTab,
            initialRemoteUrl = container.remoteBackend.lastServerOrigin(),
            defaultDeviceName = container.defaultDeviceName,
            remoteSnapshot = remoteState.connection ?: RemoteConnectionSnapshot(),
            localProviders = localState.providers,
            capabilities = capabilities,
            skills = skills,
            mcpServers = mcpServers,
            fileBatches = localState.fileBatches,
            alwaysAllowTools = alwaysAllowTools,
            prefs = prefs,
            callbacks = settingsCallbacks,
            onClose = { settingsTab = null },
        )
        return
    }

    val untitledLabel = stringResource(UiR.string.drawer_untitled)
    val exportedToast = stringResource(UiR.string.drawer_exported_toast)
    val copyFailedToast = stringResource(UiR.string.err_copy_failed)
    val maskFmt = stringResource(UiR.string.sensitive_export_placeholder, "%s")

    BackHandler(enabled = drawerState.isOpen) {
        scope.launch { drawerState.close() }
    }

    ModalNavigationDrawer(
        drawerState = drawerState,
        drawerContent = {
            SessionDrawerContent(
                activeBackend = activeKind,
                onSwitchBackend = { next ->
                    searchQuery = ""
                    container.updatePreferences(prefs.copy(activeBackend = next))
                },
                uiState = uiState,
                filteredSessions = filteredSessions,
                searchQuery = searchQuery,
                onSearchChange = { searchQuery = it },
                onNewSession = {
                    scope.launch { drawerState.close() }
                    newSessionOpen = true
                },
                onSelectSession = { sid ->
                    scope.launch {
                        drawerState.close()
                        activeBackend.selectSession(sid)
                    }
                },
                onDeleteSession = { target ->
                    scope.launch { activeBackend.deleteSession(target.id) }
                },
                onExportMarkdown = {
                    val md = activeBackend.exportActiveSessionMarkdown(untitledLabel) { label ->
                        maskFmt.replace("%s", label)
                    }
                    if (md.isNotBlank()) {
                        scope.launch {
                            val ok = runCatching {
                                clipboard.setClipEntry(ClipData.newPlainText("sokami-session", md).toClipEntry())
                            }.isSuccess
                            Toast.makeText(
                                context,
                                if (ok) exportedToast else copyFailedToast,
                                Toast.LENGTH_SHORT,
                            ).show()
                        }
                    }
                },
                onOpenSettings = {
                    scope.launch { drawerState.close() }
                    settingsTab = if (activeKind == BackendKind.REMOTE) SettingsTab.REMOTE else SettingsTab.MODELS
                },
            )
        },
    ) {
        val semantic = LocalSokamiColors.current
        val cs = MaterialTheme.colorScheme
        val session = uiState.activeSession

        Scaffold(
            topBar = {
                TopAppBar(
                    navigationIcon = {
                        IconButton(onClick = { scope.launch { drawerState.open() } }) {
                            Icon(Icons.Outlined.Menu, contentDescription = stringResource(UiR.string.action_menu))
                        }
                    },
                    title = {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Icon(
                                imageVector = if (activeKind == BackendKind.LOCAL) Icons.Outlined.PhoneAndroid else Icons.Outlined.Computer,
                                contentDescription = null,
                                tint = semantic.subtleText,
                                modifier = Modifier.size(16.dp),
                            )
                            Text(
                                text = session?.title?.takeIf { it.isNotBlank() }
                                    ?: if (session != null) untitledLabel else stringResource(UiR.string.app_name),
                                style = MaterialTheme.typography.titleMedium,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    },
                    actions = {
                        if (activeKind == BackendKind.REMOTE) {
                            val phase = uiState.connection?.phase
                            val dot = when (phase) {
                                ConnectionPhase.CONNECTED -> semantic.success
                                ConnectionPhase.CONNECTING, ConnectionPhase.RECONNECTING -> semantic.warning
                                else -> semantic.subtleText
                            }
                            val statusDesc = when (phase) {
                                ConnectionPhase.CONNECTED -> stringResource(UiR.string.conn_connected)
                                ConnectionPhase.CONNECTING -> stringResource(UiR.string.conn_connecting)
                                ConnectionPhase.RECONNECTING -> stringResource(
                                    UiR.string.conn_reconnecting,
                                    uiState.connection?.retryInSeconds ?: 1,
                                )
                                else -> stringResource(UiR.string.conn_disconnected)
                            }
                            Box(
                                modifier = Modifier
                                    .padding(end = 4.dp)
                                    .size(8.dp)
                                    .clip(CircleShape)
                                    .background(dot)
                                    .semantics { contentDescription = statusDesc },
                            )
                        }
                        IconButton(onClick = {
                            settingsTab = if (activeKind == BackendKind.REMOTE) SettingsTab.REMOTE else SettingsTab.GENERAL
                        }) {
                            Icon(Icons.Outlined.Settings, contentDescription = stringResource(UiR.string.drawer_settings))
                        }
                    },
                )
            },
        ) { innerPadding ->
            Column(
                modifier = Modifier
                    .fillMaxSize()
                    .padding(innerPadding)
                    .consumeWindowInsets(innerPadding)
                    .imePadding(),
            ) {
                HorizontalDivider(color = semantic.border)

                // Banner error
                uiState.bannerError?.let { err ->
                    Surface(color = semantic.dangerBg, modifier = Modifier.fillMaxWidth()) {
                        Row(
                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Text(err, style = MaterialTheme.typography.bodySmall, color = semantic.danger, modifier = Modifier.weight(1f))
                            IconButton(onClick = { activeBackend.clearBannerError() }) {
                                Icon(Icons.Outlined.Close, contentDescription = stringResource(UiR.string.action_close), tint = semantic.danger, modifier = Modifier.size(18.dp))
                            }
                        }
                    }
                }

                // Reconnecting banner on Remote
                if (activeKind == BackendKind.REMOTE && uiState.connection?.phase == ConnectionPhase.RECONNECTING) {
                    Surface(color = semantic.warningBg, modifier = Modifier.fillMaxWidth()) {
                        Row(
                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Text(
                                text = stringResource(UiR.string.conn_reconnecting, uiState.connection?.retryInSeconds ?: 1),
                                style = MaterialTheme.typography.bodySmall,
                                color = semantic.warning,
                            )
                            TextButton(onClick = { container.remoteBackend.reconnectNow() }) {
                                Text(stringResource(UiR.string.conn_reconnect_now), color = semantic.warning)
                            }
                        }
                    }
                }

                // Chat / Swarm toggle when Remote Host supports Swarm and a session is open
                if (session != null && uiState.supportsSwarm) {
                    SingleChoiceSegmentedButtonRow(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 14.dp, vertical = 6.dp),
                    ) {
                        SegmentedButton(
                            selected = activeTab == 0,
                            onClick = { activeTab = 0 },
                            shape = SegmentedButtonDefaults.itemShape(0, 2),
                        ) { Text(stringResource(UiR.string.tab_chat)) }
                        SegmentedButton(
                            selected = activeTab == 1,
                            onClick = {
                                activeTab = 1
                                scope.launch { activeBackend.refreshSwarm() }
                            },
                            shape = SegmentedButtonDefaults.itemShape(1, 2),
                        ) { Text(stringResource(UiR.string.tab_swarm)) }
                    }
                }

                val conn = uiState.connection
                val remoteNeedsLanding = activeKind == BackendKind.REMOTE && !uiState.ready && (
                    conn?.authFailure != null ||
                        session == null ||
                        conn?.phase == ConnectionPhase.DISCONNECTED
                    )
                when {
                    remoteNeedsLanding -> {
                        EmptyLanding(
                            icon = { Icon(Icons.Outlined.Computer, contentDescription = null, modifier = Modifier.size(36.dp), tint = semantic.subtleText) },
                            title = stringResource(UiR.string.empty_remote_disconnected_title),
                            body = stringResource(UiR.string.empty_remote_disconnected_body),
                            primaryLabel = stringResource(UiR.string.empty_remote_pair_btn),
                            onPrimary = { settingsTab = SettingsTab.REMOTE },
                            secondaryLabel = stringResource(UiR.string.backend_local),
                            onSecondary = { container.updatePreferences(prefs.copy(activeBackend = BackendKind.LOCAL)) },
                            modifier = Modifier.weight(1f),
                        )
                    }
                    session == null && activeKind == BackendKind.LOCAL && uiState.allModels().isEmpty() -> {
                        EmptyLanding(
                            icon = { Icon(painterResource(UiR.drawable.ic_sokami_glyph), contentDescription = null, modifier = Modifier.size(width = 48.dp, height = 24.dp), tint = MaterialTheme.colorScheme.onSurface.copy(alpha = 0.9f)) },
                            title = stringResource(UiR.string.empty_local_title),
                            body = stringResource(UiR.string.empty_local_no_model),
                            primaryLabel = stringResource(UiR.string.empty_local_open_models),
                            onPrimary = { settingsTab = SettingsTab.MODELS },
                            secondaryLabel = stringResource(UiR.string.empty_remote_pair_btn),
                            onSecondary = {
                                container.updatePreferences(prefs.copy(activeBackend = BackendKind.REMOTE))
                                settingsTab = SettingsTab.REMOTE
                            },
                            modifier = Modifier.weight(1f),
                        )
                    }
                    session == null -> {
                        EmptyLanding(
                            icon = { Icon(painterResource(UiR.drawable.ic_sokami_glyph), contentDescription = null, modifier = Modifier.size(width = 48.dp, height = 24.dp), tint = MaterialTheme.colorScheme.onSurface.copy(alpha = 0.9f)) },
                            title = stringResource(
                                if (activeKind == BackendKind.LOCAL) UiR.string.empty_local_title else UiR.string.empty_remote_ready_title,
                            ),
                            body = stringResource(
                                if (activeKind == BackendKind.LOCAL) UiR.string.empty_local_ready else UiR.string.empty_remote_ready_body,
                            ),
                            primaryLabel = stringResource(UiR.string.drawer_new_session),
                            onPrimary = { newSessionOpen = true },
                            modifier = Modifier.weight(1f),
                        )
                    }
                    activeTab == 1 && uiState.supportsSwarm -> {
                        key(session.id) {
                            SwarmBoardView(
                                snapshot = uiState.swarm,
                                isSubagent = session.isSubagent,
                                connected = uiState.ready,
                                onCreateSwarm = { activeBackend.createSwarm() },
                                onPostMessage = { body -> activeBackend.postSwarmMessage(body) },
                                onCreateTask = { title -> activeBackend.createSwarmTask(title) },
                                onUpdateTaskStatus = { tid, st -> activeBackend.updateSwarmTask(tid, st) },
                                modifier = Modifier.weight(1f),
                            )
                        }
                    }
                    else -> {
                        if (uiState.sessionLoadError != null) {
                            Box(modifier = Modifier.weight(1f).fillMaxWidth().padding(24.dp), contentAlignment = Alignment.Center) {
                                Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                    Text(uiState.sessionLoadError!!, color = semantic.danger, style = MaterialTheme.typography.bodySmall)
                                    OutlinedButton(onClick = { scope.launch { activeBackend.selectSession(session.id) } }) {
                                        Text(stringResource(UiR.string.action_retry))
                                    }
                                }
                            }
                        } else {
                            val content = uiState.content
                            if (content != null) {
                                key(session.id) {
                                    MessageTimeline(
                                        content = content,
                                        fileBatches = uiState.fileBatches,
                                        showSensitivePlaintext = prefs.showSensitivePlaintext,
                                        isRemote = activeKind == BackendKind.REMOTE,
                                        onDecryptSensitive = activeBackend::decryptSensitive,
                                        onUndoBatch = activeBackend::undoFileBatch,
                                        modifier = Modifier.weight(1f),
                                    )
                                }
                            } else {
                                Spacer(Modifier.weight(1f))
                            }
                        }

                        ApprovalPromptBar(
                            approvals = uiState.activeApprovals,
                            clarifications = uiState.activeClarifications,
                            plans = uiState.activePlans,
                            enabled = uiState.ready,
                            isRemote = activeKind == BackendKind.REMOTE,
                            onRespondApproval = activeBackend::respondApproval,
                            onRespondClarification = activeBackend::respondClarification,
                            onRespondPlan = activeBackend::respondPlan,
                        )

                        TodoDockStrip(
                            todoState = uiState.content?.todos,
                            isRunning = uiState.runningTurn != null,
                            sessionKey = session.id,
                        )

                        ComposerBar(
                            text = composerText,
                            onTextChange = { composerText = it },
                            isRunning = uiState.runningTurn != null,
                            isConnected = uiState.ready,
                            isReadOnly = session.readOnlyReason != null || uiState.content?.readOnlyUnreadable == true,
                            isRemote = activeKind == BackendKind.REMOTE,
                            isSending = isSending,
                            isStopping = isStopping,
                            queuedCount = uiState.queuedCount,
                            permissionMode = uiState.permissionMode,
                            onChangeMode = { mode -> scope.launch { activeBackend.setPermissionMode(mode) } },
                            onSend = { qMode ->
                                if (isSending) return@ComposerBar
                                val raw = composerText
                                val targetSid = session.id
                                isSending = true
                                scope.launch {
                                    try {
                                        val r = activeBackend.sendMessage(raw, qMode)
                                        if (r.isSuccess && activeBackend.state.value.activeSessionId == targetSid && composerText == raw) {
                                            composerText = ""
                                        }
                                    } finally {
                                        isSending = false
                                    }
                                }
                            },
                            onStop = {
                                if (isStopping) return@ComposerBar
                                isStopping = true
                                scope.launch {
                                    try {
                                        activeBackend.interruptTurn()
                                    } finally {
                                        isStopping = false
                                    }
                                }
                            },
                        )
                    }
                }
            }
        }
    }

    if (newSessionOpen) {
        NewSessionDialog(
            projects = uiState.projects,
            models = uiState.allModels(),
            onDismiss = { newSessionOpen = false },
            onCreate = { pid, mid, reasoning ->
                newSessionOpen = false
                scope.launch { activeBackend.createSession(pid, mid, reasoning) }
            },
        )
    }
}

@Composable
private fun EmptyLanding(
    icon: @Composable () -> Unit,
    title: String,
    body: String,
    primaryLabel: String,
    onPrimary: () -> Unit,
    secondaryLabel: String? = null,
    onSecondary: (() -> Unit)? = null,
    modifier: Modifier = Modifier,
) {
    val semantic = LocalSokamiColors.current
    val cs = MaterialTheme.colorScheme
    Box(modifier = modifier.fillMaxWidth().padding(28.dp), contentAlignment = Alignment.Center) {
        Column(
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(12.dp),
            modifier = Modifier.fillMaxWidth(),
        ) {
            Surface(
                shape = RoundedCornerShape(16.dp),
                color = cs.surfaceContainerHigh,
                border = BorderStroke(1.dp, semantic.border),
                modifier = Modifier.size(64.dp),
            ) {
                Box(contentAlignment = Alignment.Center) { icon() }
            }
            Text(title, style = MaterialTheme.typography.titleLarge, textAlign = TextAlign.Center)
            Text(body, style = MaterialTheme.typography.bodyMedium, color = semantic.subtleText, textAlign = TextAlign.Center)
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp), modifier = Modifier.padding(top = 4.dp)) {
                Button(onClick = onPrimary, shape = RoundedCornerShape(10.dp)) {
                    Icon(Icons.Outlined.Add, contentDescription = null, modifier = Modifier.size(16.dp))
                    Spacer(Modifier.width(4.dp))
                    Text(primaryLabel)
                }
                if (secondaryLabel != null && onSecondary != null) {
                    OutlinedButton(onClick = onSecondary, shape = RoundedCornerShape(10.dp)) {
                        Text(secondaryLabel)
                    }
                }
            }
        }
    }
}
