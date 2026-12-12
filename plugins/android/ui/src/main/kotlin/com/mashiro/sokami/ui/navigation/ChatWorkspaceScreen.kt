package com.mashiro.sokami.ui.navigation

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.tween
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.displayCutout
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarDuration
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.mashiro.sokami.core.AppPreferences
import com.mashiro.sokami.core.AttachmentUnavailable
import com.mashiro.sokami.core.BackendKind
import com.mashiro.sokami.core.ChatAttachment
import com.mashiro.sokami.core.ConnectionPhase
import com.mashiro.sokami.core.PermissionMode
import com.mashiro.sokami.core.QueueMode
import com.mashiro.sokami.core.ReasoningLevel
import com.mashiro.sokami.core.SearchHit
import com.mashiro.sokami.core.SessionBackend
import com.mashiro.sokami.core.SessionHistoryReader
import com.mashiro.sokami.ui.R
import com.mashiro.sokami.ui.chat.BuiltinSlashCommand
import com.mashiro.sokami.ui.chat.ChatExpressiveTopBar
import com.mashiro.sokami.ui.chat.DirectChatEmptyLanding
import com.mashiro.sokami.ui.chat.ExpressiveApprovalCard
import com.mashiro.sokami.ui.chat.ExpressiveClarificationCard
import com.mashiro.sokami.ui.chat.ExpressiveMessageTimeline
import com.mashiro.sokami.ui.chat.SessionViewports
import com.mashiro.sokami.ui.chat.ExpressivePlanReviewCard
import com.mashiro.sokami.ui.chat.FloatingPillComposer
import com.mashiro.sokami.ui.chat.TakeoverAndVirtualDisplayDock
import com.mashiro.sokami.ui.chat.WorkbenchTab
import com.mashiro.sokami.ui.kit.SokamiExpressiveSnackbarHost
import com.mashiro.sokami.ui.kit.SokamiIconButton
import com.mashiro.sokami.ui.kit.SokamiIcons
import com.mashiro.sokami.ui.settings.SettingsSection
import com.mashiro.sokami.ui.theme.LocalReducedMotion
import com.mashiro.sokami.ui.theme.LocalSokamiColors
import com.mashiro.sokami.ui.theme.LocalSokamiHaptics
import com.mashiro.sokami.ui.theme.tabularNums
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch

/**
 * Isolated chat workspace splitting subscriptions into 5 independent narrow slices:
 * - [ChatTopBarSliceSlot]: 0 recompositions during pure text deltas
 * - [ChatBannersSliceSlot] & [ChatOverlaysSliceSlot]: 0 recompositions during pure text deltas
 * - [ChatComposerSliceSlot]: 0 recompositions during pure text deltas
 * - [ChatTakeoverDockSliceSlot]: subscribes only to VirtualDisplay & Takeover state
 * - [ChatBodySliceSlot]: solely owns the streaming timeline / landing canvas
 */
@Composable
internal fun ChatWorkspaceScreen(
    prefs: AppPreferences,
    activeBackend: SessionBackend,
    runtimeFlows: SokamiRuntimeFlows,
    shellController: SokamiShellController,
    pendingNewSession: PendingNewSessionDraft,
    composerTextState: TextFieldState,
    snackbarHostState: SnackbarHostState,
    scrollToHit: SearchHit?,
    onScrolledToHit: () -> Unit,
    isVoiceListening: Boolean,
    vdPreviewFramePng: ByteArray?,
    forkedToast: String,
    onOpenDrawer: () -> Unit,
    onOpenModelPicker: () -> Unit,
    onOpenWorkbench: (WorkbenchTab) -> Unit,
    onOpenSwarm: () -> Unit,
    onNewSession: () -> Unit,
    onSwitchBackend: (BackendKind) -> Unit,
    onNavigateToSettings: (SettingsSection) -> Unit,
    onOpenQrScanner: () -> Unit,
    onOpenRemoteProjectPicker: () -> Unit,
    onOpenContextInspector: () -> Unit,
    onReconnectRemote: () -> Unit,
    onSend: (text: String, queueMode: QueueMode?) -> Unit,
    onSlashCommand: (BuiltinSlashCommand, String) -> Unit,
    onRequestWorkspaceFiles: (String?, Boolean) -> Unit,
    onPickImageGallery: () -> Unit,
    onPickPhotoCamera: () -> Unit,
    onPickDocument: () -> Unit,
    onAddPastedAttachment: (ChatAttachment) -> Unit,
    onRemoveAttachment: (String) -> Unit,
    onChangePermissionMode: (PermissionMode) -> Unit,
    onToggleVoiceInput: () -> Unit,
    onDraftChanged: (String) -> Unit,
    onBringVdToMain: () -> Unit,
    onTakeoverDone: () -> Unit,
    onReleaseVirtualDisplay: () -> Unit,
    onDecryptSensitive: (String) -> String?,
    isTwoPane: Boolean = false,
) {
    val semantic = LocalSokamiColors.current
    val contentColumnModifier = if (isTwoPane) {
        Modifier.widthIn(max = 780.dp).fillMaxWidth()
    } else {
        Modifier.fillMaxWidth()
    }

    Scaffold(
        containerColor = semantic.pageCanvas,
        contentWindowInsets = WindowInsets(0, 0, 0, 0),
        snackbarHost = { SokamiExpressiveSnackbarHost(snackbarHostState) },
        topBar = {
            ChatTopBarSliceSlot(
                backendKind = prefs.activeBackend,
                activeBackend = activeBackend,
                pendingNewSession = pendingNewSession,
                onOpenDrawer = onOpenDrawer,
                onOpenModelPicker = onOpenModelPicker,
                onOpenWorkbench = onOpenWorkbench,
                onOpenSwarm = onOpenSwarm,
                onNewSession = onNewSession,
            )
        },
        bottomBar = {
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .windowInsetsPadding(WindowInsets.displayCutout.only(WindowInsetsSides.Horizontal))
                    .navigationBarsPadding()
                    .imePadding(),
                contentAlignment = Alignment.Center,
            ) {
                Column(modifier = contentColumnModifier) {
                    ChatTakeoverDockSliceSlot(
                        runtimeFlows = runtimeFlows,
                        vdPreviewFramePng = vdPreviewFramePng,
                        onBringVdToMain = onBringVdToMain,
                        onTakeoverDone = onTakeoverDone,
                        onReleaseVirtualDisplay = onReleaseVirtualDisplay,
                    )

                    ChatOverlaysSliceSlot(
                        activeBackend = activeBackend,
                        markdownScale = prefs.markdownScale,
                    )

                    ChatComposerSliceSlot(
                        backendKind = prefs.activeBackend,
                        activeBackend = activeBackend,
                        runtimeFlows = runtimeFlows,
                        shellController = shellController,
                        composerTextState = composerTextState,
                        isVoiceListening = isVoiceListening,
                        onSend = onSend,
                        onSlashCommand = onSlashCommand,
                        onRequestWorkspaceFiles = onRequestWorkspaceFiles,
                        onPickImageGallery = onPickImageGallery,
                        onPickPhotoCamera = onPickPhotoCamera,
                        onPickDocument = onPickDocument,
                        onAddPastedAttachment = onAddPastedAttachment,
                        onRemoveAttachment = onRemoveAttachment,
                        onChangePermissionMode = onChangePermissionMode,
                        onOpenContextInspector = onOpenContextInspector,
                        onToggleVoiceInput = onToggleVoiceInput,
                        onDraftChanged = onDraftChanged,
                    )
                }
            }
        },
    ) { innerPadding ->
        Box(
            modifier = Modifier
                .fillMaxSize()
                .windowInsetsPadding(WindowInsets.displayCutout.only(WindowInsetsSides.Horizontal))
                .padding(innerPadding)
                .consumeWindowInsets(innerPadding),
            contentAlignment = Alignment.TopCenter,
        ) {
            Column(modifier = contentColumnModifier.fillMaxSize()) {
                ChatBannersSliceSlot(
                    backendKind = prefs.activeBackend,
                    activeBackend = activeBackend,
                    onReconnectRemote = onReconnectRemote,
                    onOpenRemoteSettings = { onNavigateToSettings(SettingsSection.REMOTE) },
                )

                Box(modifier = Modifier.weight(1f).fillMaxWidth()) {
                    ChatBodySliceSlot(
                        prefs = prefs,
                        viewports = shellController.sessionViewports,
                        activeBackend = activeBackend,
                        pendingNewSession = pendingNewSession,
                        snackbarHostState = snackbarHostState,
                        scrollToHit = scrollToHit,
                        onScrolledToHit = onScrolledToHit,
                        forkedToast = forkedToast,
                        onSwitchBackend = onSwitchBackend,
                        onQuickPrompt = { prompt -> onSend(prompt, null) },
                        onNavigateToSettings = onNavigateToSettings,
                        onOpenQrScanner = onOpenQrScanner,
                        onOpenRemoteProjectPicker = onOpenRemoteProjectPicker,
                        onDecryptSensitive = onDecryptSensitive,
                    )
                    // Subtle 8dp top edge scrim softening scrolled prose/tables behind floating top bar
                    Box(
                        modifier = Modifier
                            .align(Alignment.TopCenter)
                            .fillMaxWidth()
                            .height(8.dp)
                            .background(
                                Brush.verticalGradient(
                                    colors = listOf(semantic.pageCanvas, Color.Transparent),
                                ),
                            ),
                    )
                    // Subtle 12dp edge scrim softening timeline scroll behind floating composer
                    Box(
                        modifier = Modifier
                            .align(Alignment.BottomCenter)
                            .fillMaxWidth()
                            .height(12.dp)
                            .background(
                                Brush.verticalGradient(
                                    colors = listOf(Color.Transparent, semantic.pageCanvas),
                                ),
                            ),
                    )
                }
            }
        }
    }
}

@Composable
private fun ChatTopBarSliceSlot(
    backendKind: BackendKind,
    activeBackend: SessionBackend,
    pendingNewSession: PendingNewSessionDraft,
    onOpenDrawer: () -> Unit,
    onOpenModelPicker: () -> Unit,
    onOpenWorkbench: (WorkbenchTab) -> Unit,
    onOpenSwarm: () -> Unit,
    onNewSession: () -> Unit,
) {
    val sliceFlow = remember(activeBackend) {
        activeBackend.state.map { it.toTopBarSlice() }.distinctUntilChanged()
    }
    val topBarState by sliceFlow.collectAsStateWithLifecycle(initialValue = activeBackend.state.value.toTopBarSlice())
    val effectiveModel = remember(topBarState.providers, topBarState.hasActiveChat, topBarState.activeModelId, pendingNewSession.modelId) {
        resolveEffectiveModel(
            providers = topBarState.providers,
            activeSessionId = if (topBarState.activeModelId != null) "active" else null,
            activeModelId = topBarState.activeModelId,
            pendingModelId = pendingNewSession.modelId,
        )
    }
    val effectiveReasoning = topBarState.activeReasoning ?: pendingNewSession.reasoning

    ChatExpressiveTopBar(
        backendKind = backendKind,
        state = topBarState,
        modelDisplayName = effectiveModel?.name?.ifBlank { effectiveModel.modelId }.orEmpty(),
        reasoning = effectiveReasoning,
        onOpenDrawer = onOpenDrawer,
        onOpenModelPicker = onOpenModelPicker,
        onOpenWorkbench = onOpenWorkbench,
        onOpenSwarm = onOpenSwarm,
        onNewSession = onNewSession,
    )
}

private data class ChatBannerSlice(
    val bannerError: String?,
    val connPhase: ConnectionPhase?,
    val retrySec: Int?,
    val isOfflineCache: Boolean,
    val ready: Boolean,
    val failedSessionId: String?,
)

@Composable
private fun ChatBannersSliceSlot(
    backendKind: BackendKind,
    activeBackend: SessionBackend,
    onReconnectRemote: () -> Unit,
    onOpenRemoteSettings: () -> Unit,
) {
    val semantic = LocalSokamiColors.current
    val haptics = LocalSokamiHaptics.current
    val scope = rememberCoroutineScope()
    fun bannerSlice(state: com.mashiro.sokami.core.BackendUiState) = ChatBannerSlice(
        state.bannerError, state.connection?.phase, state.connection?.retryInSeconds, state.isOfflineCache, state.ready,
        state.activeSessionId?.takeIf { state.sessionLoadError != null },
    )
    val sliceFlow = remember(activeBackend) { activeBackend.state.map { bannerSlice(it) }.distinctUntilChanged() }
    val banner by sliceFlow.collectAsStateWithLifecycle(
        initialValue = bannerSlice(activeBackend.state.value),
    )
    var lastErrorText by remember { mutableStateOf("") }
    LaunchedEffect(banner.bannerError) {
        val err = banner.bannerError
        if (!err.isNullOrBlank()) {
            lastErrorText = err
            haptics.reject()
        }
    }

    AnimatedVisibility(
        visible = !banner.bannerError.isNullOrBlank(),
        enter = expandVertically() + fadeIn(),
        exit = shrinkVertically() + fadeOut(),
    ) {
        Surface(
            shape = RoundedCornerShape(18.dp),
            color = semantic.dangerBg,
            border = BorderStroke(1.dp, semantic.danger.copy(alpha = 0.35f)),
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 14.dp, vertical = 4.dp)
                .semantics { liveRegion = LiveRegionMode.Polite },
        ) {
            Row(
                modifier = Modifier.padding(start = 12.dp, end = 4.dp, top = 4.dp, bottom = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(SokamiIcons.Warning, contentDescription = null, tint = semantic.danger, modifier = Modifier.size(16.dp))
                Text(banner.bannerError ?: lastErrorText, style = MaterialTheme.typography.bodySmall, color = semantic.danger, modifier = Modifier.weight(1f))
                SokamiIconButton(onClick = { activeBackend.clearBannerError() }) {
                    Icon(
                        SokamiIcons.Close,
                        contentDescription = stringResource(R.string.action_close),
                        tint = semantic.danger,
                        modifier = Modifier.size(16.dp),
                    )
                }
            }
        }
    }
    val showReconnecting = backendKind == BackendKind.REMOTE && banner.connPhase == ConnectionPhase.RECONNECTING
    banner.failedSessionId?.takeIf { banner.connPhase == ConnectionPhase.CONNECTED }?.let { failedId ->
        Row(
            modifier = Modifier.fillMaxWidth().padding(horizontal = 14.dp).semantics { liveRegion = LiveRegionMode.Polite },
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                stringResource(R.string.history_read_failed), modifier = Modifier.weight(1f),
                color = semantic.danger, style = MaterialTheme.typography.bodySmall,
            )
            TextButton(onClick = { scope.launch { activeBackend.selectSession(failedId) } }) {
                Text(stringResource(R.string.action_retry))
            }
        }
    }
    val showOfflineCache = !showReconnecting && backendKind == BackendKind.REMOTE && banner.isOfflineCache && !banner.ready
    AnimatedVisibility(
        visible = showReconnecting,
        enter = expandVertically() + fadeIn(),
        exit = shrinkVertically() + fadeOut(),
    ) {
        Surface(
            shape = RoundedCornerShape(18.dp),
            color = semantic.warningBg,
            border = BorderStroke(1.dp, semantic.warning.copy(alpha = 0.35f)),
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 14.dp, vertical = 4.dp)
                .semantics { liveRegion = LiveRegionMode.Polite },
        ) {
            Row(
                modifier = Modifier.padding(start = 12.dp, end = 6.dp, top = 4.dp, bottom = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(SokamiIcons.Refresh, contentDescription = null, tint = semantic.warning, modifier = Modifier.size(15.dp))
                Text(
                    text = stringResource(R.string.conn_reconnecting, banner.retrySec ?: 1),
                    style = MaterialTheme.typography.bodySmall.tabularNums(),
                    color = semantic.warning,
                    modifier = Modifier.weight(1f),
                )
                TextButton(
                    onClick = {
                        haptics.click()
                        onReconnectRemote()
                    },
                    contentPadding = PaddingValues(horizontal = 10.dp, vertical = 4.dp),
                ) {
                    Text(stringResource(R.string.conn_reconnect_now), color = semantic.warning, maxLines = 1)
                }
            }
        }
    }
    AnimatedVisibility(
        visible = showOfflineCache,
        enter = expandVertically() + fadeIn(),
        exit = shrinkVertically() + fadeOut(),
    ) {
        Surface(
            shape = RoundedCornerShape(18.dp),
            color = semantic.warningBg,
            border = BorderStroke(1.dp, semantic.warning.copy(alpha = 0.35f)),
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 14.dp, vertical = 4.dp)
                .semantics { liveRegion = LiveRegionMode.Polite },
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(start = 12.dp, end = 8.dp, top = 8.dp, bottom = 4.dp),
                verticalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Icon(SokamiIcons.Lock, contentDescription = null, tint = semantic.warning, modifier = Modifier.size(15.dp))
                    Text(
                        text = stringResource(R.string.remote_offline_cache_banner),
                        style = MaterialTheme.typography.bodySmall,
                        color = semantic.warning,
                        modifier = Modifier.weight(1f),
                    )
                }
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(4.dp, Alignment.End),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    TextButton(
                        onClick = {
                            haptics.click()
                            onReconnectRemote()
                        },
                        contentPadding = PaddingValues(horizontal = 10.dp, vertical = 4.dp),
                    ) {
                        Text(stringResource(R.string.conn_reconnect_now), color = semantic.warning, maxLines = 1)
                    }
                    TextButton(
                        onClick = {
                            haptics.click()
                            onOpenRemoteSettings()
                        },
                        contentPadding = PaddingValues(horizontal = 10.dp, vertical = 4.dp),
                    ) {
                        Text(stringResource(R.string.settings_tab_remote), color = semantic.warning, maxLines = 1)
                    }
                }
            }
        }
    }
}

@Composable
private fun ChatBodySliceSlot(
    prefs: AppPreferences,
    viewports: SessionViewports,
    activeBackend: SessionBackend,
    pendingNewSession: PendingNewSessionDraft,
    snackbarHostState: SnackbarHostState,
    scrollToHit: SearchHit?,
    onScrolledToHit: () -> Unit,
    forkedToast: String,
    onSwitchBackend: (BackendKind) -> Unit,
    onQuickPrompt: (String) -> Unit,
    onNavigateToSettings: (SettingsSection) -> Unit,
    onOpenQrScanner: () -> Unit,
    onOpenRemoteProjectPicker: () -> Unit,
    onDecryptSensitive: (String) -> String?,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val reducedMotion = LocalReducedMotion.current
    val bodyFlow = remember(activeBackend) {
        activeBackend.state.map { it.toChatBodySlice() }.distinctUntilChanged()
    }
    val body by bodyFlow.collectAsStateWithLifecycle(initialValue = activeBackend.state.value.toChatBodySlice())
    val selectedPendingRemoteProject = remember(pendingNewSession.projectId, body.projects) {
        pendingNewSession.projectId?.let { pid -> body.projects.firstOrNull { it.id == pid } }
    }

    fun showChatSnack(msg: String) {
        scope.launch {
            snackbarHostState.currentSnackbarData?.dismiss()
            snackbarHostState.showSnackbar(
                message = msg,
                duration = SnackbarDuration.Short,
                withDismissAction = true,
            )
        }
    }

    fun describeReplayError(error: Throwable): String {
        if (error is AttachmentUnavailable) {
            val names = error.files.joinToString(", ").ifBlank { context.getString(R.string.chat_edit_missing_attachment) }
            return context.getString(R.string.chat_edit_attachment_error, names)
        }
        return error.message ?: context.getString(R.string.err_generic_failed)
    }

    AnimatedContent(
        targetState = body.hasSessionContent,
        transitionSpec = {
            val ms = if (reducedMotion) 60 else 200
            fadeIn(tween(ms)) togetherWith fadeOut(tween(ms / 2))
        },
        label = "landingTimelineSwap",
    ) { hasContent ->
        if (!hasContent) {
            DirectChatEmptyLanding(
                backendKind = prefs.activeBackend,
                state = remember(body, prefs.activeBackend) { body.toLandingState(prefs.activeBackend) },
                onSelectBackend = onSwitchBackend,
                onQuickPrompt = onQuickPrompt,
                onOpenModelSettings = { onNavigateToSettings(SettingsSection.MODELS) },
                onOpenRemoteSettings = { onNavigateToSettings(SettingsSection.REMOTE) },
                onOpenQrScanner = onOpenQrScanner,
                selectedRemoteProjectName = selectedPendingRemoteProject?.let { it.name.ifBlank { it.path } },
                onPickRemoteProject = if (prefs.activeBackend == BackendKind.REMOTE && body.projects.isNotEmpty()) {
                    onOpenRemoteProjectPicker
                } else null,
            )
        } else if (body.hasSessionContent) {
            val sid = body.activeSessionId ?: return@AnimatedContent
            val viewport = remember(viewports, activeBackend.kind, body.connection?.serverOrigin, sid) {
                viewports.get(activeBackend.kind, body.connection?.serverOrigin, sid)
            }
            key(viewport) {
                ExpressiveMessageTimeline(
                    viewport = viewport,
                    backend = activeBackend.kind,
                    turns = body.turns,
                    sessionActions = body.activeSession?.actions.orEmpty(),
                    olderCursor = body.olderCursor,
                    historyReader = (activeBackend as? SessionHistoryReader)?.takeIf { body.connection?.isConnected == true },
                    onHistoryUnavailable = { showChatSnack(context.getString(R.string.history_read_failed)) },
                    todos = body.todos,
                    fileBatches = body.fileBatches,
                    markdownScale = prefs.markdownScale,
                    showSensitivePlaintext = prefs.showSensitivePlaintext,
                    scrollToHit = scrollToHit,
                    onScrolledToHit = onScrolledToHit,
                    onDecryptSensitive = onDecryptSensitive,
                    onUndoFileBatch = { batchId ->
                        scope.launch {
                            val res = activeBackend.undoFileBatch(batchId)
                            showChatSnack(res.getOrElse { it.message ?: context.getString(R.string.err_undo_failed) })
                        }
                    },
                    onLoadRemoteImageDataUrl = { resId -> activeBackend.loadRemoteImageDataUrl(resId) },
                    onRetryTurn = { tid, itemId ->
                        scope.launch {
                            activeBackend.retryTurn(tid, itemId).onFailure {
                                showChatSnack(describeReplayError(it))
                            }
                        }
                    },
                    onEditTurn = { tid, itemId, newTxt, finish ->
                        // Selecting the new branch disposes its source timeline. Finish the request in the parent scope.
                        scope.launch {
                            var error: String? = context.getString(R.string.err_generic_failed)
                            try {
                                error = activeBackend.editTurn(tid, itemId, newTxt).exceptionOrNull()?.let(::describeReplayError)
                            } finally {
                                finish(error)
                            }
                        }
                    },
                    onForkSession = {
                        val sid = body.activeSessionId ?: return@ExpressiveMessageTimeline
                        scope.launch {
                            activeBackend.forkSession(sid).onSuccess {
                                showChatSnack(forkedToast)
                            }.onFailure { showChatSnack(describeReplayError(it)) }
                        }
                    },
                    sessionId = body.activeSessionId,
                    onRewindTurn = { tid ->
                        activeBackend.rewindToTurn(tid).fold(
                            onSuccess = { removed ->
                                if (removed > 0) {
                                    showChatSnack(context.getString(R.string.chat_rewind_done_toast, removed))
                                }
                            },
                            onFailure = { err ->
                                showChatSnack(err.message ?: context.getString(R.string.err_generic_failed))
                            },
                        )
                    },
                    compactions = body.compactions,
                    markers = body.markers,
                )
            }
        }
    }
}

@Composable
private fun ChatTakeoverDockSliceSlot(
    runtimeFlows: SokamiRuntimeFlows,
    vdPreviewFramePng: ByteArray?,
    onBringVdToMain: () -> Unit,
    onTakeoverDone: () -> Unit,
    onReleaseVirtualDisplay: () -> Unit,
) {
    val vdStatus by runtimeFlows.virtualDisplayStatus.collectAsStateWithLifecycle()
    val takeoverPair by runtimeFlows.takeoverState.collectAsStateWithLifecycle()
    val (takeoverReason, takeoverPackage) = takeoverPair
    TakeoverAndVirtualDisplayDock(
        takeoverReason = takeoverReason,
        takeoverPackage = takeoverPackage,
        vdStatus = vdStatus,
        previewFramePng = vdPreviewFramePng,
        onBringToMain = onBringVdToMain,
        onTakeoverDone = onTakeoverDone,
        onReleaseDisplay = onReleaseVirtualDisplay,
    )
}

@Composable
private fun ChatOverlaysSliceSlot(
    activeBackend: SessionBackend,
    markdownScale: Float,
) {
    val scope = rememberCoroutineScope()
    val sliceFlow = remember(activeBackend) {
        activeBackend.state.map { it.toOverlayCardsSlice() }.distinctUntilChanged()
    }
    val overlays by sliceFlow.collectAsStateWithLifecycle(initialValue = activeBackend.state.value.toOverlayCardsSlice())

    val activeApproval = overlays.activeApproval
    val activeClarification = overlays.activeClarification
    val activePlan = overlays.activePlan
    val density = LocalDensity.current
    val imeBottomDp = with(density) { WindowInsets.ime.getBottom(density).toDp() }
    val availableHeightDp = (LocalConfiguration.current.screenHeightDp.dp - imeBottomDp).coerceAtLeast(240.dp)
    val overlayMaxHeight = (availableHeightDp * 0.45f).coerceIn(160.dp, 420.dp)
    val activeKey = activeApproval?.id ?: activeClarification?.id ?: activePlan?.id
    AnimatedVisibility(
        visible = activeKey != null,
        enter = expandVertically() + fadeIn(),
        exit = shrinkVertically() + fadeOut(),
    ) {
        when {
            activeApproval != null -> {
                key(activeApproval.id) {
                    var submitting by remember { mutableStateOf(false) }
                    var responseFailed by remember { mutableStateOf(false) }
                    Box(Modifier.padding(horizontal = 12.dp, vertical = 4.dp)) {
                        ExpressiveApprovalCard(
                            approval = activeApproval,
                            backend = activeBackend.kind,
                            responseFailed = responseFailed,
                            submitting = submitting,
                            onRespond = { decision, choiceId ->
                                if (!submitting) {
                                    submitting = true
                                    responseFailed = false
                                    scope.launch {
                                        try {
                                            responseFailed = activeBackend.respondApproval(activeApproval.id, decision, choiceId).isFailure
                                        } finally {
                                            submitting = false
                                        }
                                    }
                                }
                            },
                            modifier = Modifier.heightIn(max = overlayMaxHeight),
                        )
                    }
                }
            }
            activeClarification != null -> {
                key(activeClarification.id) {
                    Box(Modifier.padding(horizontal = 12.dp, vertical = 4.dp)) {
                        ExpressiveClarificationCard(
                            clarification = activeClarification,
                            onSubmit = { answers ->
                                scope.launch {
                                    activeBackend.respondClarification(
                                        activeClarification.id,
                                        answers,
                                        skippedAll = answers.all { it.skipped },
                                    )
                                }
                            },
                            modifier = Modifier.heightIn(max = overlayMaxHeight),
                        )
                    }
                }
            }
            activePlan != null -> {
                key(activePlan.id) {
                    var submitting by remember { mutableStateOf(false) }
                    var responseFailed by remember { mutableStateOf(false) }
                    val executionMode = overlays.planMode
                    Box(Modifier.padding(horizontal = 12.dp, vertical = 4.dp)) {
                        ExpressivePlanReviewCard(
                            plan = activePlan,
                            executionMode = executionMode,
                            responseFailed = responseFailed,
                            submitting = submitting,
                            markdownScale = markdownScale,
                            onRespond = { decision, feedback ->
                                if (!submitting) {
                                    submitting = true
                                    responseFailed = false
                                    scope.launch {
                                        try {
                                            responseFailed = activeBackend.respondPlan(activePlan.id, decision, feedback, executionMode).isFailure
                                        } finally {
                                            submitting = false
                                        }
                                    }
                                }
                            },
                            modifier = Modifier.heightIn(max = overlayMaxHeight),
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun ChatComposerSliceSlot(
    backendKind: BackendKind,
    activeBackend: SessionBackend,
    runtimeFlows: SokamiRuntimeFlows,
    shellController: SokamiShellController,
    composerTextState: TextFieldState,
    isVoiceListening: Boolean,
    onSend: (text: String, queueMode: QueueMode?) -> Unit,
    onSlashCommand: (BuiltinSlashCommand, String) -> Unit,
    onRequestWorkspaceFiles: (String?, Boolean) -> Unit,
    onPickImageGallery: () -> Unit,
    onPickPhotoCamera: () -> Unit,
    onPickDocument: () -> Unit,
    onAddPastedAttachment: (ChatAttachment) -> Unit,
    onRemoveAttachment: (String) -> Unit,
    onChangePermissionMode: (PermissionMode) -> Unit,
    onOpenContextInspector: () -> Unit,
    onToggleVoiceInput: () -> Unit,
    onDraftChanged: (String) -> Unit,
) {
    val scope = rememberCoroutineScope()
    val sliceFlow = remember(activeBackend) {
        activeBackend.state.map { it.toComposerSlice() }.distinctUntilChanged()
    }
    val comp by sliceFlow.collectAsStateWithLifecycle(initialValue = activeBackend.state.value.toComposerSlice())
    val hasClarificationFlow = remember(activeBackend) {
        activeBackend.state.map { it.activeClarifications.isNotEmpty() }.distinctUntilChanged()
    }
    val hasActiveClarification by hasClarificationFlow.collectAsStateWithLifecycle(
        initialValue = activeBackend.state.value.activeClarifications.isNotEmpty(),
    )
    val skills by runtimeFlows.skills.collectAsStateWithLifecycle()
    val workspaceFilesCache by shellController.workspaceFilesCache.collectAsStateWithLifecycle()
    val attachmentsMap by runtimeFlows.attachmentsBySession.collectAsStateWithLifecycle()
    val pendingAttachments = attachmentsMap[backendKind to comp.activeSessionId].orEmpty()
    val quotes by shellController.draftQuotes.collectAsStateWithLifecycle()
    val currentQuotes = quotes?.takeIf {
        backendKind == BackendKind.REMOTE && it.sessionId == comp.activeSessionId &&
            it.origin == activeBackend.state.value.connection?.serverOrigin
    }?.items.orEmpty()

    val readOnly = comp.readOnlyUnreadable || comp.externalReadOnly || (backendKind == BackendKind.REMOTE && comp.isOfflineCache && !comp.ready)
    val readOnlyMsg = when {
        comp.readOnlyUnreadable -> stringResource(R.string.composer_readonly_banner)
        backendKind == BackendKind.REMOTE && comp.isOfflineCache && !comp.ready ->
            stringResource(R.string.remote_offline_cache_banner)
        comp.externalReadOnly -> stringResource(R.string.composer_external_readonly)
        else -> null
    }

    AnimatedVisibility(
        visible = !hasActiveClarification,
        enter = expandVertically() + fadeIn(),
        exit = shrinkVertically() + fadeOut(),
    ) {
        FloatingPillComposer(
            textState = composerTextState,
            attachments = pendingAttachments,
            quotes = currentQuotes,
            onRemoveQuote = shellController::removeDraftQuote,
            isRunning = comp.isRunning,
            readOnly = readOnly,
            readOnlyMessage = readOnlyMsg,
            permissionMode = comp.permissionMode,
            allowedModes = comp.allowedModes,
            onRetryPermission = {
                val sid = comp.activeSessionId
                scope.launch {
                    if (activeBackend.state.value.activeSessionId == sid) {
                        if (sid == null) activeBackend.clearActiveSession() else activeBackend.selectSession(sid)
                    }
                }
            },
            contextUsage = comp.contextUsage,
            queuedMessages = comp.queuedMessages,
            skills = skills,
            workspaceFiles = workspaceFilesCache,
            isLocalBackend = backendKind == BackendKind.LOCAL,
            draftSessionKey = "$backendKind:${comp.activeSessionId}",
            isVoiceListening = isVoiceListening,
            onSend = onSend,
            onSlashCommand = onSlashCommand,
            onRequestWorkspaceFiles = onRequestWorkspaceFiles,
            onStop = { scope.launch { activeBackend.interruptTurn() } },
            onAttachImageFromGallery = onPickImageGallery,
            onAttachPhotoFromCamera = onPickPhotoCamera,
            onAttachDocument = onPickDocument,
            onAddPastedAttachment = onAddPastedAttachment,
            onRemoveAttachment = onRemoveAttachment,
            onChangePermissionMode = onChangePermissionMode,
            onOpenContextInspector = onOpenContextInspector,
            onPromoteQueued = { id -> activeBackend.promoteQueuedMessage(id, QueueMode.STEER) },
            onRemoveQueued = { id -> activeBackend.removeQueuedMessage(id) },
            onToggleVoiceInput = onToggleVoiceInput,
            onDraftChanged = onDraftChanged,
        )
    }
}
