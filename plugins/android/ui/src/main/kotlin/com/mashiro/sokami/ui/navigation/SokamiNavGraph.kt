package com.mashiro.sokami.ui.navigation

import android.widget.Toast
import androidx.compose.animation.ExperimentalSharedTransitionApi
import androidx.compose.animation.SharedTransitionLayout
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.text.input.clearText
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.foundation.text.input.setTextAndPlaceCursorAtEnd
import androidx.compose.material3.DrawerState
import androidx.compose.material3.DrawerValue
import androidx.compose.material3.ExperimentalMaterial3ExpressiveApi
import androidx.compose.material3.HorizontalSharedAxisNavigationTransitions
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalNavigationDrawer
import androidx.compose.material3.SnackbarDuration
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.SnackbarResult
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.adaptive.ExperimentalMaterial3AdaptiveApi
import androidx.compose.material3.adaptive.currentWindowAdaptiveInfoV2
import androidx.compose.material3.adaptive.layout.calculatePaneScaffoldDirective
import androidx.compose.material3.adaptive.navigation3.rememberListDetailSceneStrategy
import androidx.compose.material3.rememberDrawerState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.blur
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.compose.dropUnlessResumed
import androidx.lifecycle.viewmodel.navigation3.rememberViewModelStoreNavEntryDecorator
import androidx.navigation3.runtime.NavKey
import androidx.navigation3.runtime.entryProvider
import androidx.navigation3.runtime.rememberNavBackStack
import androidx.navigation3.runtime.rememberSaveableStateHolderNavEntryDecorator
import androidx.navigation3.ui.NavDisplay
import com.mashiro.sokami.core.AppPreferences
import com.mashiro.sokami.core.BackendKind
import com.mashiro.sokami.core.ChatAttachment
import com.mashiro.sokami.core.PermissionMode
import com.mashiro.sokami.core.ReasoningLevel
import com.mashiro.sokami.core.SearchHit
import com.mashiro.sokami.core.SessionBackend
import com.mashiro.sokami.ui.R
import com.mashiro.sokami.ui.kit.SokamiExpressiveDialog
import com.mashiro.sokami.ui.kit.SokamiTonalButton
import com.mashiro.sokami.ui.chat.BuiltinSlashCommand
import com.mashiro.sokami.ui.chat.ContextInspectorBottomSheet
import com.mashiro.sokami.ui.chat.ExpressiveSwarmBoardScreen
import com.mashiro.sokami.ui.chat.ModelAndBackendSheet
import com.mashiro.sokami.ui.chat.RemoteProjectPickerSheet
import com.mashiro.sokami.ui.chat.SessionWorkbenchBottomSheet
import com.mashiro.sokami.ui.chat.WorkbenchTab
import com.mashiro.sokami.ui.chat.formatAtMentionToken
import com.mashiro.sokami.ui.chat.permissionModeLabel
import com.mashiro.sokami.ui.drawer.ExpressiveSessionDrawer
import com.mashiro.sokami.ui.markdown.copyToClipboard
import com.mashiro.sokami.ui.settings.ExpressiveSettingsCallbacks
import com.mashiro.sokami.ui.settings.SettingsSection
import com.mashiro.sokami.ui.theme.LocalReducedMotion
import com.mashiro.sokami.ui.theme.LocalSokamiColors
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch

/**
 * Root MD3E 1.6 + Navigation 3 + Adaptive 2-Pane Application Shell.
 * Subscribes only to lightweight routing/session-ID signals at root so streaming text deltas
 * trigger 0 recompositions in `SokamiAppShell`, `ExpressiveSessionDrawer`, `ChatExpressiveTopBar`,
 * and `FloatingPillComposer`!
 */
@OptIn(
    ExperimentalMaterial3AdaptiveApi::class,
    ExperimentalMaterial3ExpressiveApi::class,
    ExperimentalSharedTransitionApi::class,
)
@Composable
fun SokamiAppShell(
    prefs: AppPreferences,
    activeBackend: SessionBackend,
    runtimeFlows: SokamiRuntimeFlows,
    shellController: SokamiShellController,
    initialRemoteUrl: String,
    defaultDeviceName: String,
    wirelessAdbScanning: Boolean,
    vdPreviewFramePng: ByteArray?,
    incomingShareText: String?,
    incomingRouteRequest: SokamiRoute?,
    incomingNewChatRequest: Boolean = false,
    isVoiceListening: Boolean,
    shellBlurActive: Boolean,
    settingsCallbacks: ExpressiveSettingsCallbacks,
    onConsumeIncomingShare: () -> Unit,
    onConsumeIncomingRoute: () -> Unit,
    onConsumeIncomingNewChat: () -> Unit = {},
    onSwitchBackend: (BackendKind) -> Unit,
    onPickImageGallery: () -> Unit,
    onPickPhotoCamera: () -> Unit,
    onPickDocument: () -> Unit,
    onAddPastedAttachment: (ChatAttachment) -> Unit,
    onRemoveAttachment: (String) -> Unit,
    onConsumeSessionAttachments: (BackendKind, String?, List<String>) -> Unit,
    onClearAttachments: () -> Unit,
    onToggleVoiceInput: () -> Unit,
    onBringVdToMain: () -> Unit,
    onTakeoverDone: () -> Unit,
    onDecryptSensitive: (String) -> String?,
    onRefreshDrawer: () -> Unit,
    qrScannerContent: @Composable (onScanned: (origin: String, code: String) -> Unit, onClose: () -> Unit) -> Unit,
) {
    val context = LocalContext.current
    val focusManager = LocalFocusManager.current
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current
    val reducedMotion = LocalReducedMotion.current
    val scope = rememberCoroutineScope()

    val backStack = rememberNavBackStack(SokamiRoute.Chat)
    val drawerState = rememberDrawerState(initialValue = DrawerValue.Closed)
    val snackbarHostState = remember { SnackbarHostState() }
    val composerTextState = rememberTextFieldState()

    // Subscribe ONLY to tiny structural signals at shell root (ZERO streaming text deltas!)
    val shellMetaFlow = remember(activeBackend) {
        activeBackend.state.map {
            Triple(it.activeSessionId, it.ready, it.restoredDraftText)
        }.distinctUntilChanged()
    }
    val shellMeta by shellMetaFlow.collectAsStateWithLifecycle(
        initialValue = activeBackend.state.value.let { Triple(it.activeSessionId, it.ready, it.restoredDraftText) },
    )
    val (activeSessionId, backendReady, restoredDraftText) = shellMeta

    val pendingNewSessionMap by shellController.pendingNewSessionByBackend.collectAsStateWithLifecycle()
    val pendingNewSession = pendingNewSessionMap[prefs.activeBackend] ?: PendingNewSessionDraft()

    LaunchedEffect(drawerState.isOpen) {
        focusManager.clearFocus(force = true)
    }

    var showModelSheet by remember { mutableStateOf(false) }
    var workbenchTab by remember { mutableStateOf<WorkbenchTab?>(null) }
    var showContextInspector by remember { mutableStateOf(false) }
    var showRemoteProjectPicker by remember { mutableStateOf(false) }
    var isRefreshingDrawer by remember { mutableStateOf(false) }
    var qrPrefillOrigin by remember { mutableStateOf<String?>(null) }
    var qrPrefillCode by remember { mutableStateOf<String?>(null) }

    val blurRadius by animateDpAsState(
        targetValue = if (shellBlurActive && !reducedMotion) 10.dp else 0.dp,
        label = "shellBlur",
    )

    val windowAdaptiveInfo = currentWindowAdaptiveInfoV2()
    val paneDirective = remember(windowAdaptiveInfo) {
        calculatePaneScaffoldDirective(windowAdaptiveInfo).copy(horizontalPartitionSpacerSize = 0.dp)
    }
    val isTwoPane = paneDirective.maxHorizontalPartitions > 1
    val listDetailStrategy = rememberListDetailSceneStrategy<NavKey>(directive = paneDirective)

    fun navigateToSettings(section: SettingsSection? = null) {
        if (SokamiRoute.SettingsHome !in backStack) {
            backStack.add(SokamiRoute.SettingsHome)
        }
        if (section != null) {
            val target = section.toRoute()
            if (backStack.lastOrNull() != target) {
                if (backStack.lastOrNull()?.toSettingsSectionOrNull() != null) {
                    backStack.removeLastOrNull()
                }
                backStack.add(target)
            }
        }
    }

    fun openQrScanner() {
        if (backStack.lastOrNull() != SokamiRoute.QrScanner) {
            backStack.add(SokamiRoute.QrScanner)
        }
    }

    val currentBackendKind by rememberUpdatedState(prefs.activeBackend)
    val currentActiveSessionId by rememberUpdatedState(activeSessionId)

    fun showNotice(message: String) {
        if (backStack.lastOrNull() == SokamiRoute.Chat) {
            scope.launch {
                snackbarHostState.currentSnackbarData?.dismiss()
                snackbarHostState.showSnackbar(
                    message = message,
                    duration = SnackbarDuration.Short,
                    withDismissAction = true,
                )
            }
        } else {
            Toast.makeText(context, message, Toast.LENGTH_SHORT).show()
        }
    }

    LaunchedEffect(shellController) {
        shellController.effects.collect { eff ->
            when (eff) {
                is ShellUiEffect.ToastMessage -> showNotice(eff.message)
                is ShellUiEffect.OpenSettings -> navigateToSettings(eff.section)
                is ShellUiEffect.RestoreComposerText -> {
                    if (currentBackendKind == eff.backendKind &&
                        currentActiveSessionId == eff.sessionId &&
                        composerTextState.text.isBlank() &&
                        eff.text.isNotBlank()
                    ) {
                        composerTextState.setTextAndPlaceCursorAtEnd(eff.text)
                    }
                }
            }
        }
    }

    LaunchedEffect(incomingRouteRequest) {
        val req = incomingRouteRequest ?: return@LaunchedEffect
        onConsumeIncomingRoute()
        when (req) {
            SokamiRoute.Chat -> while (backStack.size > 1) backStack.removeLastOrNull()
            SokamiRoute.QrScanner -> if (backStack.lastOrNull() != SokamiRoute.QrScanner) backStack.add(SokamiRoute.QrScanner)
            else -> if (backStack.lastOrNull() != req) backStack.add(req)
        }
    }

    LaunchedEffect(incomingShareText) {
        val shared = incomingShareText
        if (!shared.isNullOrBlank()) {
            val cur = composerTextState.text.toString()
            composerTextState.setTextAndPlaceCursorAtEnd(if (cur.isBlank()) shared else "$cur\n$shared")
            onConsumeIncomingShare()
        }
    }

    val draftSignal by remember(activeBackend) {
        activeBackend.state.map {
            Triple(it.connection?.serverOrigin, it.connection?.isConnected, it.draftUpdate)
        }.distinctUntilChanged()
    }.collectAsStateWithLifecycle(initialValue = activeBackend.state.value.let {
        Triple(it.connection?.serverOrigin, it.connection?.isConnected, it.draftUpdate)
    })
    var scrollToHit by remember(activeBackend, draftSignal.first) { mutableStateOf<SearchHit?>(null) }
    val project = pendingNewSession.projectId.takeIf { activeSessionId == null }
    LaunchedEffect(prefs.activeBackend, activeSessionId, draftSignal, project) {
        val targetKind = prefs.activeBackend
        val targetSid = activeSessionId
        val before = composerTextState.text.toString()
        val refreshingSession = targetSid != null && draftSignal.third?.sessionId == targetSid
        var cleared = false
        shellController.transitionDraftTarget(
            nextKind = targetKind,
            nextSessionId = targetSid,
            nextBackend = activeBackend,
            departingText = before,
            onClearComposerBeforeSuspend = {
                cleared = true
                composerTextState.clearText()
            },
            onDraftLoaded = { loadedKind, loadedSid, draft ->
                if (currentBackendKind == loadedKind &&
                    currentActiveSessionId == loadedSid &&
                    (composerTextState.text.isEmpty() ||
                        (refreshingSession && !cleared && composerTextState.text.toString() == before)) &&
                    composerTextState.text.toString() != draft
                ) {
                    composerTextState.setTextAndPlaceCursorAtEnd(draft)
                }
            },
        )
    }

    val draftConflict by shellController.conflictingDrafts.collectAsStateWithLifecycle()
    draftConflict?.let { versions ->
        fun choose(useHost: Boolean) {
            shellController.chooseDraft(useHost) { composerTextState.setTextAndPlaceCursorAtEnd(it) }
        }
        SokamiExpressiveDialog(
            title = stringResource(R.string.draft_conflict_title),
            onDismissRequest = shellController::dismissDraftConflict,
            confirmLabel = stringResource(R.string.draft_keep_device),
            onConfirm = { choose(false) },
            dismissLabel = stringResource(R.string.draft_decide_later),
        ) {
            Text(stringResource(R.string.draft_device_preview, versions.device.attachments.size, versions.device.messageText()))
            Text(stringResource(R.string.draft_host_preview, versions.host.attachments.size, versions.host.messageText()))
            SokamiTonalButton(onClick = { choose(true) }) { Text(stringResource(R.string.draft_use_host)) }
        }
    }

    LaunchedEffect(prefs.activeBackend, activeSessionId, backendReady) {
        val sid = activeSessionId
        if (sid != null && backendReady) {
            activeBackend.loadSessionChanges(sid)
        }
    }

    LaunchedEffect(restoredDraftText) {
        val restored = restoredDraftText
        if (!restored.isNullOrEmpty()) {
            val cur = composerTextState.text.toString()
            composerTextState.setTextAndPlaceCursorAtEnd(if (cur.isBlank()) restored else "$cur\n$restored")
            activeBackend.consumeRestoredDraft()
        }
    }

    val wiredSettingsCallbacks = remember(settingsCallbacks, backStack) {
        settingsCallbacks.copy(onOpenQrScanner = { openQrScanner() })
    }

    fun enterNewSessionDraft(projectId: String?, forceEnterDraft: Boolean = false) {
        shellController.enterNewSessionDraft(
            originKind = prefs.activeBackend,
            backend = activeBackend,
            departingText = composerTextState.text.toString(),
            projectId = projectId,
            forceEnterDraft = forceEnterDraft,
            onClearComposerAndAttachments = {
                composerTextState.clearText()
                onClearAttachments()
            },
        )
    }

    fun startNewSession(closeDrawerFirst: Boolean = false) {
        scope.launch {
            if (closeDrawerFirst) drawerState.close()
            if (prefs.activeBackend == BackendKind.REMOTE && activeBackend.state.value.projects.isNotEmpty()) {
                showRemoteProjectPicker = true
                return@launch
            }
            enterNewSessionDraft(projectId = null, forceEnterDraft = true)
        }
    }

    LaunchedEffect(incomingNewChatRequest) {
        if (!incomingNewChatRequest) return@LaunchedEffect
        onConsumeIncomingNewChat()
        while (backStack.size > 1) backStack.removeLastOrNull()
        enterNewSessionDraft(projectId = null, forceEnterDraft = true)
    }

    val untitledLabel = stringResource(R.string.drawer_untitled)
    val exportedToast = stringResource(R.string.drawer_exported_toast)
    val forkedToast = stringResource(R.string.drawer_forked_toast)
    val compactedToast = stringResource(R.string.drawer_compacted_toast)
    val archivedToast = stringResource(R.string.drawer_archived_toast)
    val undoLabel = stringResource(R.string.action_undo)
    var isCompactingFromSlash by remember { mutableStateOf(false) }
    val modeNames = mapOf(
        PermissionMode.PLAN to permissionModeLabel(PermissionMode.PLAN),
        PermissionMode.ASK to permissionModeLabel(PermissionMode.ASK),
        PermissionMode.WORKSPACE_AUTO to permissionModeLabel(PermissionMode.WORKSPACE_AUTO),
        PermissionMode.AUTO_REVIEW to permissionModeLabel(PermissionMode.AUTO_REVIEW),
    )

    fun exportActiveSessionToClipboard() {
        val md = activeBackend.exportActiveSessionMarkdown(untitledLabel) { label ->
            context.getString(R.string.sensitive_export_placeholder, label)
        }
        when {
            md.isBlank() -> showNotice(context.getString(R.string.slash_err_export_empty))
            copyToClipboard(context, "sokami_session", md) -> showNotice(exportedToast)
            else -> showNotice(context.getString(R.string.err_copy_failed))
        }
    }

    fun handleSlashCommand(cmd: BuiltinSlashCommand, arg: String) {
        val live = activeBackend.state.value
        when (cmd) {
            BuiltinSlashCommand.CONTEXT -> {
                if (live.activeSessionId != null) showContextInspector = true
                else showNotice(context.getString(R.string.slash_err_no_session))
            }
            BuiltinSlashCommand.COMPACT -> {
                val sid = live.activeSessionId
                if (sid == null) {
                    showNotice(context.getString(R.string.slash_err_no_session))
                    return
                }
                if (arg.isNotBlank()) {
                    if (live.runningTurn != null || isCompactingFromSlash) {
                        showNotice(context.getString(R.string.slash_err_running))
                        return
                    }
                    isCompactingFromSlash = true
                    scope.launch {
                        try {
                            activeBackend.compactSession(sid, arg.take(4_000)).fold(
                                onSuccess = { showNotice(compactedToast) },
                                onFailure = { showNotice(it.message ?: context.getString(R.string.err_generic_failed)) },
                            )
                        } finally {
                            isCompactingFromSlash = false
                        }
                    }
                } else {
                    showContextInspector = true
                }
            }
            BuiltinSlashCommand.NEW -> startNewSession()
            BuiltinSlashCommand.MODEL -> showModelSheet = true
            BuiltinSlashCommand.MODE -> {
                val confirmedMode = live.permissionMode
                if (confirmedMode == null) {
                    showNotice(context.getString(R.string.chat_permission_retry))
                    return
                }
                val cycle = live.allowedModes.filter { it != PermissionMode.FULL_ACCESS }
                if (cycle.isEmpty()) return
                val target = if (arg.isBlank()) {
                    cycle[(cycle.indexOf(confirmedMode) + 1) % cycle.size]
                } else {
                    when (arg.lowercase()) {
                        "plan" -> PermissionMode.PLAN
                        "ask" -> PermissionMode.ASK
                        "auto", "workspace", "workspace_auto", "workspace-auto" -> PermissionMode.WORKSPACE_AUTO
                        "review", "auto_review", "auto-review" -> PermissionMode.AUTO_REVIEW
                        else -> {
                            showNotice(context.getString(R.string.slash_err_invalid_mode))
                            return
                        }
                    }
                }
                if (target !in cycle) {
                    showNotice(context.getString(R.string.slash_err_invalid_mode))
                    return
                }
                scope.launch {
                    activeBackend.setPermissionMode(target).fold(
                        onSuccess = {
                            if (prefs.activeBackend == BackendKind.LOCAL && live.activeSessionId == null) {
                                shellController.updatePendingNewSession(prefs.activeBackend) { it.copy(permissionMode = target) }
                            }
                            modeNames[target]?.let { label -> showNotice(label) }
                        },
                        onFailure = { err -> showNotice(err.message ?: context.getString(R.string.err_generic_failed)) },
                    )
                }
            }
            BuiltinSlashCommand.FILES -> {
                if (prefs.activeBackend != BackendKind.LOCAL) {
                    showNotice(context.getString(R.string.slash_err_local_only))
                } else {
                    workbenchTab = WorkbenchTab.FILES
                }
            }
            BuiltinSlashCommand.STATS -> workbenchTab = WorkbenchTab.STATS
            BuiltinSlashCommand.EXPORT -> exportActiveSessionToClipboard()
        }
    }

    val onChatRoot = backStack.lastOrNull() == SokamiRoute.Chat

    SharedTransitionLayout(
        modifier = Modifier
            .fillMaxSize()
            .then(if (blurRadius > 0.dp) Modifier.blur(blurRadius) else Modifier),
    ) {
        ModalNavigationDrawer(
            drawerState = drawerState,
            gesturesEnabled = onChatRoot,
            drawerContent = {
                DrawerSliceHost(
                    drawerState = drawerState,
                    backendKind = prefs.activeBackend,
                    activeBackend = activeBackend,
                    shellController = shellController,
                    isRefreshing = isRefreshingDrawer,
                    isDrawerOpen = drawerState.isOpen,
                    onRefresh = {
                        scope.launch {
                            isRefreshingDrawer = true
                            try {
                                onRefreshDrawer()
                            } finally {
                                isRefreshingDrawer = false
                            }
                        }
                    },
                    onSwitchBackend = { next ->
                        shellController.clearSearchHits()
                        onSwitchBackend(next)
                    },
                    onNewSession = { startNewSession(closeDrawerFirst = true) },
                    onSelectSession = { sid, hit ->
                        scope.launch {
                            drawerState.close()
                            shellController.updatePendingNewSession(prefs.activeBackend) {
                                it.copy(projectId = null, modelId = null, permissionMode = null)
                            }
                            activeBackend.selectSession(sid)
                            scrollToHit = hit?.takeIf { activeBackend.state.value.activeSessionId == sid }
                        }
                    },
                    onPinSession = { sid, pinned -> scope.launch { activeBackend.pinSession(sid, pinned) } },
                    onArchiveSession = { sid, archived ->
                        scope.launch {
                            if (archived) drawerState.close()
                            val res = activeBackend.archiveSession(sid, archived)
                            if (res.isFailure) {
                                showNotice(context.getString(R.string.err_generic_failed))
                            } else if (archived) {
                                val action = snackbarHostState.showSnackbar(
                                    message = archivedToast,
                                    actionLabel = undoLabel,
                                    duration = SnackbarDuration.Short,
                                )
                                if (action == SnackbarResult.ActionPerformed) {
                                    activeBackend.archiveSession(sid, archived = false).onFailure {
                                        showNotice(context.getString(R.string.err_generic_failed))
                                    }
                                }
                            }
                        }
                    },
                    onRenameSession = { target, title -> scope.launch { activeBackend.renameSession(target.id, title) } },
                    onForkSession = { sid ->
                        scope.launch {
                            drawerState.close()
                            activeBackend.forkSession(sid).onSuccess {
                                showNotice(forkedToast)
                            }
                        }
                    },
                    onCompactSession = { sid ->
                        scope.launch {
                            drawerState.close()
                            activeBackend.compactSession(sid).onSuccess {
                                showNotice(compactedToast)
                            }
                        }
                    },
                    onExportMarkdown = { exportActiveSessionToClipboard() },
                    onDeleteSession = { target -> scope.launch { activeBackend.deleteSession(target.id) } },
                    onOpenSettings = {
                        scope.launch { drawerState.close() }
                        navigateToSettings(if (isTwoPane) SettingsSection.APPEARANCE else null)
                    },
                )
            },
        ) {
            Surface(
                modifier = Modifier.fillMaxSize(),
                color = semantic.pageCanvas,
                contentColor = cs.onSurface,
            ) {
                NavDisplay(
                    backStack = backStack,
                    onBack = {
                        val popCount = computeSokamiBackPopCount(backStack, isTwoPane)
                        repeat(popCount) { backStack.removeLastOrNull() }
                    },
                    entryDecorators = listOf(
                        rememberSaveableStateHolderNavEntryDecorator(),
                        rememberViewModelStoreNavEntryDecorator(),
                    ),
                    sceneStrategies = listOf(listDetailStrategy),
                    sharedTransitionScope = this@SharedTransitionLayout,
                    transitionSpec = {
                        val isSiblingSettingsSwap = isTwoPane &&
                            initialState.entries.any { it.contentKey == SokamiRoute.SettingsHome } &&
                            targetState.entries.any { it.contentKey == SokamiRoute.SettingsHome }
                        when {
                            reducedMotion -> fadeIn(tween(80)) togetherWith fadeOut(tween(80))
                            isSiblingSettingsSwap -> fadeIn(tween(180)) togetherWith fadeOut(tween(120))
                            else -> HorizontalSharedAxisNavigationTransitions.forwardTransform()
                        }
                    },
                    popTransitionSpec = {
                        if (reducedMotion) {
                            fadeIn(tween(80)) togetherWith fadeOut(tween(80))
                        } else {
                            HorizontalSharedAxisNavigationTransitions.backwardTransform()
                        }
                    },
                    predictivePopTransitionSpec = {
                        if (reducedMotion) {
                            fadeIn(tween(80)) togetherWith fadeOut(tween(80))
                        } else {
                            HorizontalSharedAxisNavigationTransitions.backwardTransform()
                        }
                    },
                    entryProvider = entryProvider {
                        entry<SokamiRoute.Chat> {
                            ChatWorkspaceScreen(
                                prefs = prefs,
                                activeBackend = activeBackend,
                                runtimeFlows = runtimeFlows,
                                shellController = shellController,
                                pendingNewSession = pendingNewSession,
                                composerTextState = composerTextState,
                                snackbarHostState = snackbarHostState,
                                scrollToHit = scrollToHit,
                                onScrolledToHit = { scrollToHit = null },
                                isVoiceListening = isVoiceListening,
                                vdPreviewFramePng = vdPreviewFramePng,
                                forkedToast = forkedToast,
                                onOpenDrawer = { scope.launch { drawerState.open() } },
                                onOpenModelPicker = { showModelSheet = true },
                                onOpenWorkbench = { tab -> workbenchTab = tab },
                                onOpenSwarm = dropUnlessResumed {
                                    if (backStack.lastOrNull() != SokamiRoute.Swarm) backStack.add(SokamiRoute.Swarm)
                                },
                                onNewSession = { startNewSession() },
                                onSwitchBackend = onSwitchBackend,
                                onNavigateToSettings = { sec -> navigateToSettings(sec) },
                                onOpenQrScanner = { openQrScanner() },
                                onOpenRemoteProjectPicker = { showRemoteProjectPicker = true },
                                onOpenContextInspector = { showContextInspector = true },
                                onReconnectRemote = settingsCallbacks.onReconnectRemote,
                                onSend = { text, qMode ->
                                    val snap = activeBackend.state.value
                                    val effModel = resolveEffectiveModel(
                                        providers = snap.providers,
                                        activeSessionId = snap.activeSessionId,
                                        activeModelId = snap.activeSession?.modelId,
                                        pendingModelId = pendingNewSession.modelId,
                                    )
                                    val baseAtts = runtimeFlows.attachmentsBySession.value[prefs.activeBackend to snap.activeSessionId].orEmpty()
                                    shellController.sendOrCreateAndSend(
                                        originKind = prefs.activeBackend,
                                        backend = activeBackend,
                                        text = text,
                                        queueMode = qMode,
                                        effectiveModel = effModel,
                                        baseAttachments = baseAtts,
                                        onConsumeAttachments = onConsumeSessionAttachments,
                                    )
                                },
                                onSlashCommand = ::handleSlashCommand,
                                onRequestWorkspaceFiles = { query, more ->
                                    shellController.requestWorkspaceFiles(activeBackend, query, more)
                                },
                                onPickImageGallery = onPickImageGallery,
                                onPickPhotoCamera = onPickPhotoCamera,
                                onPickDocument = onPickDocument,
                                onAddPastedAttachment = onAddPastedAttachment,
                                onRemoveAttachment = onRemoveAttachment,
                                onChangePermissionMode = { m ->
                                    scope.launch {
                                        activeBackend.setPermissionMode(m).onSuccess {
                                            if (prefs.activeBackend == BackendKind.LOCAL && activeBackend.state.value.activeSessionId == null) {
                                                shellController.updatePendingNewSession(prefs.activeBackend) { it.copy(permissionMode = m) }
                                            }
                                        }.onFailure { showNotice(context.getString(R.string.err_generic_failed)) }
                                    }
                                },
                                onToggleVoiceInput = onToggleVoiceInput,
                                onDraftChanged = { draft ->
                                    shellController.saveCurrentDraft(
                                        prefs.activeBackend,
                                        activeBackend.state.value.activeSessionId,
                                        activeBackend,
                                        draft,
                                    )
                                },
                                onBringVdToMain = onBringVdToMain,
                                onTakeoverDone = onTakeoverDone,
                                onReleaseVirtualDisplay = settingsCallbacks.onReleaseVirtualDisplay,
                                onDecryptSensitive = onDecryptSensitive,
                                isTwoPane = isTwoPane,
                            )
                        }

                        entry<SokamiRoute.Swarm> {
                            val swarmFlow = remember(activeBackend) {
                                activeBackend.state.map { it.swarm to (it.activeSession?.isSubagent == true) }.distinctUntilChanged()
                            }
                            val swarmPair by swarmFlow.collectAsStateWithLifecycle(
                                initialValue = activeBackend.state.value.let { it.swarm to (it.activeSession?.isSubagent == true) },
                            )
                            val (swarm, isSubagent) = swarmPair
                            ExpressiveSwarmBoardScreen(
                                swarm = swarm,
                                isSubagent = isSubagent,
                                markdownScale = prefs.markdownScale,
                                onBack = dropUnlessResumed { backStack.removeLastOrNull() },
                                onCreateSwarm = { scope.launch { activeBackend.createSwarm(null) } },
                                onPostMessage = { body -> scope.launch { activeBackend.postSwarmMessage(body) } },
                                onAddTask = { title -> scope.launch { activeBackend.createSwarmTask(title) } },
                                onUpdateTaskStatus = { tid, st -> scope.launch { activeBackend.updateSwarmTask(tid, st) } },
                                onSelectMemberSession = { sid ->
                                    scope.launch {
                                        shellController.updatePendingNewSession(prefs.activeBackend) {
                                            it.copy(projectId = null, modelId = null, permissionMode = null)
                                        }
                                        activeBackend.selectSession(sid)
                                        backStack.removeLastOrNull()
                                    }
                                },
                            )
                        }

                        registerSettingsAndQrEntries(
                            backStack = backStack,
                            isTwoPane = isTwoPane,
                            prefs = prefs,
                            activeBackend = activeBackend,
                            runtimeFlows = runtimeFlows,
                            initialRemoteUrl = initialRemoteUrl,
                            defaultDeviceName = defaultDeviceName,
                            wirelessAdbScanning = wirelessAdbScanning,
                            qrPrefillOrigin = qrPrefillOrigin,
                            qrPrefillCode = qrPrefillCode,
                            onSetQrPrefill = { orig, code ->
                                qrPrefillOrigin = orig
                                qrPrefillCode = code
                            },
                            wiredSettingsCallbacks = wiredSettingsCallbacks,
                            navigateToSettings = { sec -> navigateToSettings(sec) },
                            qrScannerContent = qrScannerContent,
                        )
                    },
                )
            }
        }
    }

    // Modal Sheets subscribe to activeBackend.state ONLY while visibly mounted!
    if (showModelSheet) {
        val snap by activeBackend.state.collectAsStateWithLifecycle()
        val effModel = remember(snap.providers, snap.activeSessionId, snap.activeSession?.modelId, pendingNewSession.modelId) {
            resolveEffectiveModel(snap.providers, snap.activeSessionId, snap.activeSession?.modelId, pendingNewSession.modelId)
        }
        val effReasoning = snap.activeSession?.reasoning ?: pendingNewSession.reasoning
        ModelAndBackendSheet(
            backendKind = prefs.activeBackend,
            providers = snap.providers,
            currentModelId = effModel?.id?.ifBlank { effModel.modelId }.orEmpty(),
            currentReasoning = effReasoning,
            onSwitchBackend = onSwitchBackend,
            onSelectModel = { model, reasoning ->
                if (snap.activeSessionId != null) {
                    scope.launch {
                        activeBackend.setSessionModel(model.id.ifBlank { model.modelId }, reasoning)
                    }
                } else {
                    shellController.updatePendingNewSession(prefs.activeBackend) {
                        it.copy(modelId = model.id, reasoning = reasoning)
                    }
                }
            },
            onOpenModelSettings = {
                navigateToSettings(
                    if (prefs.activeBackend == BackendKind.REMOTE) SettingsSection.REMOTE else SettingsSection.MODELS,
                )
            },
            onDismiss = { showModelSheet = false },
        )
    }

    workbenchTab?.let { initialTab ->
        val snap by activeBackend.state.collectAsStateWithLifecycle()
        val sid = snap.activeSessionId
        SessionWorkbenchBottomSheet(
            initialTab = initialTab,
            sessionTitle = snap.activeSession?.title.orEmpty(),
            stats = snap.content?.stats,
            changes = snap.sessionChanges,
            todos = snap.content?.todos,
            contextUsage = snap.contextUsage,
            isLocalBackend = prefs.activeBackend == BackendKind.LOCAL,
            markdownScale = prefs.markdownScale,
            onLoadDiff = { file ->
                if (sid == null) Result.failure(IllegalStateException("No active session"))
                else activeBackend.loadChangeDiff(sid, file.turnId, file.path)
            },
            onListWorkspaceFiles = { rel -> activeBackend.listWorkspaceFiles(rel) },
            onReadWorkspaceFile = { rel -> activeBackend.readWorkspaceFile(rel) },
            onInsertFileMention = { rel ->
                val cur = composerTextState.text.toString()
                val token = formatAtMentionToken(rel)
                composerTextState.setTextAndPlaceCursorAtEnd(if (cur.isBlank()) "$token " else "${cur.trimEnd()} $token ")
                showNotice(context.getString(R.string.workbench_files_mentioned_toast, rel))
            },
            onOpenContextInspector = { if (sid != null) showContextInspector = true },
            onDismiss = { workbenchTab = null },
            sessionId = sid,
            onRefreshChanges = sid?.let { id -> { activeBackend.loadSessionChanges(id) } },
        )
    }

    if (showRemoteProjectPicker) {
        val snap by activeBackend.state.collectAsStateWithLifecycle()
        RemoteProjectPickerSheet(
            projects = snap.projects,
            onSelectProject = { projId -> enterNewSessionDraft(projId, forceEnterDraft = true) },
            onDismiss = { showRemoteProjectPicker = false },
            currentProjectId = if (snap.activeSessionId == null) pendingNewSession.projectId else snap.activeSession?.projectId,
        )
    }

    if (showContextInspector) {
        val snap by activeBackend.state.collectAsStateWithLifecycle()
        val sid = snap.activeSessionId
        if (sid != null) {
            ContextInspectorBottomSheet(
                sessionId = sid,
                isRunning = snap.runningTurn != null,
                onInspect = { activeBackend.inspectContext(sid) },
                onCompact = { instructions ->
                    activeBackend.compactSession(sid, instructions).onSuccess {
                        showNotice(compactedToast)
                    }
                },
                onRefreshPrompt = { activeBackend.refreshPrompt(sid) },
                onDismiss = { showContextInspector = false },
            )
        } else {
            LaunchedEffect(Unit) { showContextInspector = false }
        }
    }
}

/**
 * Computes how many entries a single system Back press should pop from [routes].
 * In adaptive two-pane mode, `[..., SettingsHome, Settings<Detail>]` is visually a single split
 * screen, so popping both atomically returns straight to Chat without trapping the first Back press.
 */
internal fun computeSokamiBackPopCount(routes: List<NavKey>, isTwoPane: Boolean): Int {
    if (routes.size <= 1) return 0
    if (isTwoPane &&
        routes.last().toSettingsSectionOrNull() != null &&
        routes.getOrNull(routes.lastIndex - 1) == SokamiRoute.SettingsHome
    ) {
        return 2
    }
    return 1
}

@Composable
private fun DrawerSliceHost(
    drawerState: DrawerState,
    backendKind: BackendKind,
    activeBackend: SessionBackend,
    shellController: SokamiShellController,
    isRefreshing: Boolean,
    isDrawerOpen: Boolean,
    onRefresh: () -> Unit,
    onSwitchBackend: (BackendKind) -> Unit,
    onNewSession: () -> Unit,
    onSelectSession: (sessionId: String, hit: SearchHit?) -> Unit,
    onPinSession: (sessionId: String, pinned: Boolean) -> Unit,
    onArchiveSession: (sessionId: String, archived: Boolean) -> Unit,
    onRenameSession: (com.mashiro.sokami.core.SessionSummary, String) -> Unit,
    onForkSession: (String) -> Unit,
    onCompactSession: (String) -> Unit,
    onExportMarkdown: () -> Unit,
    onDeleteSession: (com.mashiro.sokami.core.SessionSummary) -> Unit,
    onOpenSettings: () -> Unit,
) {
    val drawerFlow = remember(activeBackend) {
        activeBackend.state.map { it.toDrawerSlice() }.distinctUntilChanged()
    }
    val drawerUiState by drawerFlow.collectAsStateWithLifecycle(initialValue = activeBackend.state.value.toDrawerSlice())
    val messageSearch by shellController.messageSearch.collectAsStateWithLifecycle()

    ExpressiveSessionDrawer(
        drawerState = drawerState,
        activeBackend = backendKind,
        uiState = drawerUiState,
        messageSearch = messageSearch,
        isRefreshing = isRefreshing,
        isDrawerOpen = isDrawerOpen,
        onRefresh = onRefresh,
        onSwitchBackend = onSwitchBackend,
        onSearchQueryChanged = { q -> shellController.onSearchQueryChanged(activeBackend, q) },
        onNewSession = onNewSession,
        onSelectSession = onSelectSession,
        onPinSession = onPinSession,
        onArchiveSession = onArchiveSession,
        onRenameSession = onRenameSession,
        onForkSession = onForkSession,
        onCompactSession = onCompactSession,
        onExportMarkdown = onExportMarkdown,
        onDeleteSession = onDeleteSession,
        onOpenSettings = onOpenSettings,
    )
}
