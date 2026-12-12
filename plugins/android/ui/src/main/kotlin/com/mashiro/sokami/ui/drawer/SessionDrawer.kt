package com.mashiro.sokami.ui.drawer

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.input.clearText
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.material3.DrawerState
import androidx.compose.material3.DrawerValue
import androidx.compose.material3.ExperimentalMaterial3ExpressiveApi
import androidx.compose.material3.rememberDrawerState
import androidx.compose.material3.Icon
import androidx.compose.material3.ListItemDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalDrawerSheet
import androidx.compose.material3.SegmentedListItem
import androidx.compose.material3.Surface
import androidx.compose.material3.SwipeToDismissBox
import androidx.compose.material3.SwipeToDismissBoxValue
import androidx.compose.material3.Text
import androidx.compose.material3.rememberSwipeToDismissBoxState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.mashiro.sokami.core.BackendKind
import com.mashiro.sokami.core.ConnectionPhase
import androidx.compose.material3.TextButton
import com.mashiro.sokami.ui.navigation.MessageSearchUiState
import com.mashiro.sokami.core.SearchHit
import com.mashiro.sokami.core.SessionSummary
import com.mashiro.sokami.core.DeletionWorkspace
import com.mashiro.sokami.core.SessionAction
import com.mashiro.sokami.core.TurnStatus
import com.mashiro.sokami.ui.R
import com.mashiro.sokami.ui.navigation.DrawerUiState
import com.mashiro.sokami.ui.kit.SokamiBackendMorphBadge
import com.mashiro.sokami.ui.kit.SokamiCircularWavyProgress
import com.mashiro.sokami.ui.kit.SokamiConnectedButtonGroup
import com.mashiro.sokami.ui.kit.SokamiExpressiveDialog
import com.mashiro.sokami.ui.kit.SokamiExpressiveMenu
import com.mashiro.sokami.ui.kit.SokamiIconButton
import com.mashiro.sokami.ui.kit.SokamiIcons
import com.mashiro.sokami.ui.kit.SokamiMenuAction
import com.mashiro.sokami.ui.kit.SokamiMenuGroup
import com.mashiro.sokami.ui.kit.SokamiPrimaryButton
import com.mashiro.sokami.ui.kit.SokamiPullToRefreshBox
import com.mashiro.sokami.ui.kit.SokamiSearchPill
import com.mashiro.sokami.ui.kit.SokamiSectionHeader
import com.mashiro.sokami.ui.kit.SokamiSegmentOption
import com.mashiro.sokami.ui.kit.SokamiShapeBadge
import com.mashiro.sokami.ui.kit.SokamiShapes
import com.mashiro.sokami.ui.kit.SokamiTonalTextField
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.KeyboardActionHandler
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import com.mashiro.sokami.ui.kit.sokamiPressScale
import com.mashiro.sokami.ui.theme.LocalReducedMotion
import com.mashiro.sokami.ui.theme.LocalSokamiColors
import com.mashiro.sokami.ui.theme.LocalSokamiHaptics
import com.mashiro.sokami.ui.theme.SokamiMotion
import com.mashiro.sokami.ui.theme.tabularNums
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.launch

/**
 * Flagship MD3E 1.6 Navigation Drawer:
 * - Sculpted Brand Header (`>_<` morphing badge + Sokami + compact New Session pill)
 * - High-contrast connected `[Local | Remote]` pill switcher
 * - Borderless `SokamiSearchPill` (zero harsh outline box, zero unintended auto-focus)
 * - Elevated card rows on tinted `pageCanvas`, full session actions, and sculpted Settings footer
 */
@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@Composable
fun ExpressiveSessionDrawer(
    activeBackend: BackendKind,
    uiState: DrawerUiState,
    messageSearch: MessageSearchUiState,
    isRefreshing: Boolean,
    drawerState: DrawerState = rememberDrawerState(DrawerValue.Closed),
    isDrawerOpen: Boolean = true,
    onRefresh: () -> Unit,
    onSwitchBackend: (BackendKind) -> Unit,
    onSearchQueryChanged: (String) -> Unit,
    onNewSession: () -> Unit,
    onSelectSession: (sessionId: String, hit: SearchHit?) -> Unit,
    onPinSession: (sessionId: String, pinned: Boolean) -> Unit,
    onArchiveSession: (sessionId: String, archived: Boolean) -> Unit,
    onRenameSession: (SessionSummary, String) -> Unit,
    onForkSession: (String) -> Unit,
    onCompactSession: (String) -> Unit,
    onExportMarkdown: () -> Unit,
    onPrepareDelete: suspend (String) -> Result<DeletionWorkspace?>,
    onDeleteSession: suspend (String) -> Result<Unit>,
    onOpenSettings: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current
    val haptics = LocalSokamiHaptics.current

    val searchState = rememberTextFieldState()
    val query = searchState.text.toString().trim()
    var renameTarget by remember { mutableStateOf<SessionSummary?>(null) }
    var deleteTarget by remember(activeBackend, uiState.connection?.serverOrigin) { mutableStateOf<SessionSummary?>(null) }

    val searchHits = messageSearch.result.hits.takeIf { query == messageSearch.query }.orEmpty()
    val loading = query.isNotBlank() && (query != messageSearch.query || messageSearch.loading)
    val tooLong = activeBackend == BackendKind.REMOTE && uiState.connection?.isConnected == true && query.length > 200
    LaunchedEffect(searchState, activeBackend, uiState.connection?.isConnected, uiState.connection?.serverOrigin, isDrawerOpen) {
        if (!isDrawerOpen) return@LaunchedEffect
        snapshotFlow { searchState.text.toString() }
            .distinctUntilChanged()
            .collect { value ->
                val blocked = activeBackend == BackendKind.REMOTE && uiState.connection?.isConnected == true && value.trim().length > 200
                onSearchQueryChanged(if (blocked) "" else value)
            }
    }

    val filteredSessions = remember(uiState.sessions, query) {
        if (query.isBlank()) uiState.sessions
        else uiState.sessions.filter { it.title.contains(query, ignoreCase = true) }
    }
    val modelLabelMap = remember(uiState.providers) {
        buildMap {
            uiState.providers.forEach { p ->
                p.models.forEach { m ->
                    val label = m.name.ifBlank { m.modelId }
                    put(m.id, label)
                    put(m.modelId, label)
                }
            }
        }
    }
    val pinned = remember(filteredSessions) { filteredSessions.filter { it.archivedAt == null && it.pinned } }
    val recent = remember(filteredSessions) { filteredSessions.filter { it.archivedAt == null && !it.pinned } }
    val archived = remember(filteredSessions) { filteredSessions.filter { it.archivedAt != null }.sortedByDescending { it.archivedAt } }
    var showArchive by remember(activeBackend, uiState.connection?.serverOrigin) { mutableStateOf(false) }

    ModalDrawerSheet(
        drawerState = drawerState,
        modifier = modifier
            .fillMaxWidth(0.84f)
            .widthIn(min = 280.dp, max = 336.dp)
            .fillMaxHeight(),
        drawerContainerColor = semantic.pageCanvas,
        drawerShape = RoundedCornerShape(topEnd = 28.dp, bottomEnd = 28.dp),
    ) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(horizontal = 16.dp, vertical = 14.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            // Brand Header Row + New Session CTA
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                SokamiBackendMorphBadge(
                    backend = activeBackend,
                    size = 36.dp,
                    containerColor = cs.primaryContainer,
                ) {
                    Icon(
                        painter = painterResource(R.drawable.ic_sokami_glyph),
                        contentDescription = null,
                        tint = cs.onPrimaryContainer,
                        modifier = Modifier.size(18.dp),
                    )
                }
                Text(
                    text = stringResource(R.string.app_name),
                    style = MaterialTheme.typography.titleLargeEmphasized,
                    color = cs.onSurface,
                    modifier = Modifier.weight(1f),
                )
                SokamiPrimaryButton(
                    onClick = onNewSession,
                    contentPadding = PaddingValues(horizontal = 14.dp, vertical = 9.dp),
                ) {
                    Icon(SokamiIcons.Add, contentDescription = null, modifier = Modifier.size(16.dp))
                    Spacer(Modifier.width(5.dp))
                    Text(stringResource(R.string.drawer_new_session), style = MaterialTheme.typography.labelMedium)
                }
            }

            // High-contrast Backend switcher
            SokamiConnectedButtonGroup(
                options = listOf(
                    SokamiSegmentOption(BackendKind.LOCAL, stringResource(R.string.backend_local), SokamiIcons.Phone),
                    SokamiSegmentOption(BackendKind.REMOTE, stringResource(R.string.backend_remote), SokamiIcons.Desktop),
                ),
                selected = activeBackend,
                onSelect = { next ->
                    searchState.clearText()
                    onSwitchBackend(next)
                },
                modifier = Modifier.fillMaxWidth(),
            )

            // Sleek borderless search pill (tap-to-focus prevents ModalDrawerSheet auto-focus caret!)
            SokamiSearchPill(
                state = searchState,
                placeholder = stringResource(R.string.drawer_search_placeholder),
                containerColor = semantic.cardSurface,
                tapToFocus = true,
                resetFocusKey = isDrawerOpen,
            )

            // Session & FTS5 Search List with Pull-to-Refresh
            if (query.isNotEmpty()) {
                val result = messageSearch.result
                val count = result.offlineBodyCount
                val note = when {
                    tooLong -> stringResource(R.string.drawer_search_query_limit)
                    loading -> stringResource(R.string.drawer_search_loading)
                    messageSearch.failed -> stringResource(R.string.drawer_search_error)
                    count != null -> stringResource(R.string.drawer_search_offline, count)
                    result.indexing -> stringResource(R.string.drawer_search_indexing)
                    else -> null
                }
                if (note != null) Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(note, modifier = Modifier.weight(1f), style = MaterialTheme.typography.bodySmall, color = cs.onSurfaceVariant)
                    if (!loading && (messageSearch.failed || result.indexing)) {
                        TextButton(onClick = { onSearchQueryChanged(query) }) { Text(stringResource(R.string.action_retry)) }
                    }
                }
                if (!loading && result.hasMore) {
                    Text(stringResource(R.string.drawer_search_more), style = MaterialTheme.typography.bodySmall, color = cs.onSurfaceVariant)
                }
            }
            SokamiPullToRefreshBox(
                isRefreshing = isRefreshing,
                onRefresh = onRefresh,
                modifier = Modifier.weight(1f),
            ) {
                if (query.isNotEmpty() && !loading && !messageSearch.failed && !messageSearch.result.indexing &&
                    filteredSessions.isEmpty() && searchHits.isEmpty()
                ) {
                    DrawerEmptyPlaceholder(
                        icon = SokamiIcons.Search,
                        message = stringResource(R.string.drawer_search_messages_empty),
                    )
                } else if (query.isEmpty() && uiState.sessions.isEmpty()) {
                    DrawerEmptyPlaceholder(
                        icon = SokamiIcons.Chat,
                        message = stringResource(R.string.drawer_empty_sessions),
                    )
                } else {
                    LazyColumn(
                        modifier = Modifier.fillMaxSize(),
                        verticalArrangement = Arrangement.spacedBy(ListItemDefaults.SegmentedGap),
                    ) {
                        if (query.isNotEmpty() && searchHits.isNotEmpty()) {
                            item(key = "hdr_hits") {
                                SokamiSectionHeader(
                                    title = stringResource(R.string.drawer_search_hits_header),
                                    modifier = Modifier.padding(top = 4.dp, bottom = 4.dp),
                                )
                            }
                            items(searchHits, key = { "hit_${it.sessionId}_${it.turnId}_${it.itemId}" }) { hit ->
                                val hitInteraction = remember { MutableInteractionSource() }
                                Surface(
                                    onClick = {
                                        haptics.click()
                                        onSelectSession(hit.sessionId, hit.takeIf { it.turnId != null })
                                    },
                                    interactionSource = hitInteraction,
                                    shape = RoundedCornerShape(16.dp),
                                    color = semantic.cardSurface,
                                    border = BorderStroke(0.5.dp, semantic.border),
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .animateItem()
                                        .padding(bottom = 4.dp)
                                        .sokamiPressScale(hitInteraction, reducedMotion = LocalReducedMotion.current),
                                ) {
                                    Column(modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp)) {
                                        Text(
                                            text = highlightDrawerQuery(
                                                text = hit.sessionTitle.ifBlank { stringResource(R.string.drawer_untitled) },
                                                query = query,
                                                highlightBg = cs.primaryContainer,
                                                highlightFg = cs.onPrimaryContainer,
                                            ),
                                            style = MaterialTheme.typography.labelLarge,
                                            color = cs.primary,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                        Text(
                                            text = highlightDrawerQuery(
                                                text = hit.snippet,
                                                query = query,
                                                highlightBg = cs.primaryContainer,
                                                highlightFg = cs.onPrimaryContainer,
                                            ),
                                            style = MaterialTheme.typography.bodySmall,
                                            color = cs.onSurfaceVariant,
                                            maxLines = 2,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                    }
                                }
                            }
                        }

                        if (archived.isNotEmpty()) {
                            item(key = "hdr_archived") {
                                TextButton(onClick = { showArchive = !showArchive }) {
                                    Icon(SokamiIcons.Archive, contentDescription = null, modifier = Modifier.size(16.dp))
                                    Spacer(Modifier.width(8.dp))
                                    Text(stringResource(
                                        if (showArchive) R.string.drawer_hide_archive else R.string.drawer_show_archive,
                                        archived.size,
                                    ))
                                }
                            }
                            if (showArchive) {
                                val offline = activeBackend == BackendKind.REMOTE && uiState.connection?.isConnected != true
                                itemsIndexed(archived, key = { _, it -> "archive_${it.id}" }) { _, session ->
                                    Row(
                                        modifier = Modifier.fillMaxWidth().padding(start = 12.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                    ) {
                                        Text(
                                            session.title.ifBlank { stringResource(R.string.drawer_untitled) },
                                            modifier = Modifier.weight(1f),
                                            style = MaterialTheme.typography.bodyMedium,
                                            maxLines = 2,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                        TextButton(
                                            enabled = !offline && SessionAction.UPDATE_META in session.actions,
                                            onClick = { onArchiveSession(session.id, false) },
                                        ) {
                                            Text(stringResource(if (offline) R.string.drawer_restore_offline else R.string.drawer_restore))
                                        }
                                    }
                                }
                            }
                        }

                        if (pinned.isNotEmpty()) {
                            item(key = "hdr_pinned") {
                                SokamiSectionHeader(
                                    title = stringResource(R.string.drawer_pinned_section),
                                    color = cs.primary,
                                    modifier = Modifier.padding(top = 6.dp, bottom = 4.dp),
                                )
                            }
                            itemsIndexed(pinned, key = { _, it -> it.id }) { idx, ses ->
                                SessionDrawerRow(
                                    index = idx,
                                    count = pinned.size,
                                    session = ses,
                                    highlightQuery = query,
                                    modelDisplayName = modelLabelMap[ses.modelId] ?: ses.modelId,
                                    selected = ses.id == uiState.activeSessionId,
                                    pendingCount = uiState.pendingCountFor(ses.id),
                                    onSelect = { onSelectSession(ses.id, null) },
                                    onPinToggle = { onPinSession(ses.id, !ses.pinned) },
                                    onRename = { renameTarget = ses },
                                    onFork = { onForkSession(ses.id) },
                                    onCompact = { onCompactSession(ses.id) },
                                    onExport = onExportMarkdown,
                                    onArchive = { onArchiveSession(ses.id, true) },
                                    onDelete = { deleteTarget = ses },
                                    modifier = Modifier.animateItem(),
                                )
                            }
                        }

                        if (recent.isNotEmpty()) {
                            item(key = "hdr_recent") {
                                SokamiSectionHeader(
                                    title = stringResource(R.string.drawer_recent_section),
                                    modifier = Modifier.padding(top = if (pinned.isNotEmpty()) 12.dp else 6.dp, bottom = 4.dp),
                                )
                            }
                            itemsIndexed(recent, key = { _, it -> it.id }) { idx, ses ->
                                SessionDrawerRow(
                                    index = idx,
                                    count = recent.size,
                                    session = ses,
                                    highlightQuery = query,
                                    modelDisplayName = modelLabelMap[ses.modelId] ?: ses.modelId,
                                    selected = ses.id == uiState.activeSessionId,
                                    pendingCount = uiState.pendingCountFor(ses.id),
                                    onSelect = { onSelectSession(ses.id, null) },
                                    onPinToggle = { onPinSession(ses.id, !ses.pinned) },
                                    onRename = { renameTarget = ses },
                                    onFork = { onForkSession(ses.id) },
                                    onCompact = { onCompactSession(ses.id) },
                                    onExport = onExportMarkdown,
                                    onArchive = { onArchiveSession(ses.id, true) },
                                    onDelete = { deleteTarget = ses },
                                    modifier = Modifier.animateItem(),
                                )
                            }
                        }
                    }
                }
            }

            // Sculpted Bottom Settings & Remote Connection Card
            val settingsCardInteraction = remember { MutableInteractionSource() }
            val reducedMotion = LocalReducedMotion.current
            Surface(
                onClick = {
                    haptics.click()
                    onOpenSettings()
                },
                interactionSource = settingsCardInteraction,
                shape = RoundedCornerShape(20.dp),
                color = semantic.cardSurface,
                border = BorderStroke(if (semantic.isDark) 1.dp else 0.5.dp, semantic.border),
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(bottom = 4.dp)
                    .sokamiPressScale(settingsCardInteraction, reducedMotion = reducedMotion),
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    SokamiShapeBadge(
                        icon = SokamiIcons.Settings,
                        shape = SokamiShapes.LocalBadge,
                        containerColor = cs.primaryContainer,
                        contentColor = cs.onPrimaryContainer,
                        size = 36.dp,
                        iconSize = 17.dp,
                    )
                    Column(modifier = Modifier.weight(1f)) {
                        Text(
                            text = stringResource(R.string.drawer_settings),
                            style = MaterialTheme.typography.titleSmall,
                            fontWeight = FontWeight.SemiBold,
                        )
                        if (activeBackend == BackendKind.REMOTE) {
                            val phase = uiState.connection?.phase
                            val dotColor = when (phase) {
                                ConnectionPhase.CONNECTED -> semantic.success
                                ConnectionPhase.CONNECTING, ConnectionPhase.RECONNECTING -> semantic.warning
                                else -> cs.onSurfaceVariant
                            }
                            val isPulsing = phase == ConnectionPhase.CONNECTING || phase == ConnectionPhase.RECONNECTING
                            val dotAlpha = if (isPulsing && !reducedMotion) {
                                val pulse = rememberInfiniteTransition(label = "drawerDotPulse")
                                val a by pulse.animateFloat(
                                    initialValue = 0.35f,
                                    targetValue = 1f,
                                    animationSpec = infiniteRepeatable(tween(750), RepeatMode.Reverse),
                                    label = "drawerDotAlpha",
                                )
                                a
                            } else {
                                1f
                            }
                            val statusLabel = when (phase) {
                                ConnectionPhase.CONNECTED -> stringResource(R.string.conn_connected)
                                ConnectionPhase.CONNECTING -> stringResource(R.string.conn_connecting)
                                ConnectionPhase.RECONNECTING -> stringResource(
                                    R.string.conn_reconnecting,
                                    uiState.connection.retryInSeconds,
                                )
                                else -> stringResource(R.string.conn_disconnected)
                            }
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(5.dp),
                            ) {
                                Box(
                                    Modifier
                                        .size(6.dp)
                                        .clip(CircleShape)
                                        .background(dotColor)
                                        .graphicsLayer { alpha = dotAlpha },
                                )
                                Text(statusLabel, style = MaterialTheme.typography.labelSmall.tabularNums(), color = cs.onSurfaceVariant)
                            }
                        }
                    }
                    Icon(SokamiIcons.ChevronRight, contentDescription = null, tint = cs.onSurfaceVariant, modifier = Modifier.size(18.dp))
                }
            }
        }
    }

    renameTarget?.let { target ->
        val titleState = rememberTextFieldState(target.title)
        val renameFocus = remember(target.id) { FocusRequester() }
        LaunchedEffect(target.id) {
            try {
                renameFocus.requestFocus()
            } catch (_: Throwable) {
                // Dialog attaching
            }
        }
        val submitRename = {
            val next = titleState.text.toString().trim()
            if (next.isNotEmpty()) {
                renameTarget = null
                onRenameSession(target, next)
            }
        }
        SokamiExpressiveDialog(
            onDismissRequest = { renameTarget = null },
            title = stringResource(R.string.drawer_rename_title),
            icon = SokamiIcons.Edit,
            confirmLabel = stringResource(R.string.action_save),
            dismissLabel = stringResource(R.string.action_cancel),
            confirmEnabled = titleState.text.isNotBlank(),
            onConfirm = submitRename,
        ) {
            SokamiTonalTextField(
                state = titleState,
                placeholder = stringResource(R.string.drawer_rename_hint),
                keyboardOptions = KeyboardOptions(
                    capitalization = KeyboardCapitalization.Sentences,
                    imeAction = ImeAction.Done,
                ),
                onKeyboardAction = KeyboardActionHandler { submitRename() },
                focusRequester = renameFocus,
            )
        }
    }

    deleteTarget?.let { target ->
        SessionDeletionDialog(target, activeBackend, onPrepareDelete, onDeleteSession) { deleteTarget = null }
    }
}

@Composable
private fun SessionDeletionDialog(
    target: SessionSummary,
    backend: BackendKind,
    prepare: suspend (String) -> Result<DeletionWorkspace?>,
    delete: suspend (String) -> Result<Unit>,
    close: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    var attempt by remember(target.id) { mutableStateOf(0) }
    var check by remember(target.id, attempt) { mutableStateOf<Result<DeletionWorkspace?>?>(null) }
    var deleting by remember(target.id) { mutableStateOf(false) }
    LaunchedEffect(target.id, attempt) { check = prepare(target.id) }
    val workspace = check?.getOrNull()?.takeIf { it.requiresDesktop }
    val title = target.title.ifBlank { stringResource(R.string.drawer_untitled) }
    val ready = check?.isSuccess == true && workspace == null
    val failed = check?.isFailure == true
    SokamiExpressiveDialog(
        onDismissRequest = { if (!deleting) close() },
        title = stringResource(if (workspace == null) R.string.drawer_delete_title else R.string.drawer_delete_desktop),
        body = when {
            check == null -> stringResource(R.string.drawer_delete_checking)
            failed -> check?.exceptionOrNull()?.message ?: stringResource(R.string.err_generic_failed)
            workspace != null -> stringResource(
                R.string.drawer_delete_contents, title, workspace.files, workspace.directories, workspace.bytes,
            )
            backend == BackendKind.LOCAL -> stringResource(R.string.drawer_delete_local, title)
            else -> stringResource(R.string.drawer_delete_body, title)
        },
        icon = if (workspace == null) SokamiIcons.Delete else SokamiIcons.Desktop,
        destructive = ready,
        confirmEnabled = check != null && !deleting,
        confirmLabel = stringResource(when {
            workspace != null -> R.string.action_close
            failed -> R.string.action_retry
            deleting -> R.string.drawer_deleting
            else -> R.string.action_delete
        }),
        dismissLabel = if (workspace != null || deleting) null else stringResource(R.string.action_cancel),
        onConfirm = {
            when {
                workspace != null -> close()
                failed -> attempt++
                ready && !deleting -> {
                    deleting = true
                    scope.launch {
                        delete(target.id).fold(
                            onSuccess = { close() },
                            onFailure = { check = Result.failure(it); deleting = false },
                        )
                    }
                }
            }
        },
    )
}

@Composable
private fun DrawerEmptyPlaceholder(
    icon: androidx.compose.ui.graphics.vector.ImageVector,
    message: String,
) {
    val cs = MaterialTheme.colorScheme
    Column(
        modifier = Modifier
            .fillMaxSize()
            .padding(24.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center,
    ) {
        SokamiShapeBadge(
            icon = icon,
            shape = SokamiShapes.CookieBadge,
            containerColor = cs.primaryContainer.copy(alpha = 0.6f),
            contentColor = cs.onPrimaryContainer,
            size = 56.dp,
            iconSize = 24.dp,
        )
        Spacer(Modifier.height(12.dp))
        Text(
            text = message,
            style = MaterialTheme.typography.bodyMedium,
            color = cs.onSurfaceVariant,
            textAlign = TextAlign.Center,
        )
    }
}

@OptIn(ExperimentalMaterial3ExpressiveApi::class, ExperimentalFoundationApi::class)
@Composable
private fun SessionDrawerRow(
    index: Int,
    count: Int,
    session: SessionSummary,
    highlightQuery: String,
    modelDisplayName: String,
    selected: Boolean,
    pendingCount: Int,
    onSelect: () -> Unit,
    onPinToggle: () -> Unit,
    onRename: () -> Unit,
    onFork: () -> Unit,
    onCompact: () -> Unit,
    onExport: () -> Unit,
    onArchive: () -> Unit,
    onDelete: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current
    val haptics = LocalSokamiHaptics.current
    val reducedMotion = LocalReducedMotion.current
    val scope = rememberCoroutineScope()
    var menuOpen by remember { mutableStateOf(false) }
    val isRunning = session.lastTurn?.status == TurnStatus.RUNNING
    val shapes = ListItemDefaults.segmentedShapes(index = index, count = count)
    val rowColors = ListItemDefaults.segmentedColors(
        containerColor = if (selected) cs.primaryContainer else semantic.cardSurface,
    )
    val pinLabel = stringResource(if (session.pinned) R.string.drawer_unpin else R.string.drawer_pin)
    val renameLabel = stringResource(R.string.action_rename)
    val forkLabel = stringResource(R.string.drawer_fork_session)
    val compactLabel = stringResource(R.string.drawer_compact_session)
    val exportLabel = stringResource(R.string.drawer_export_md)
    val archiveLabel = stringResource(R.string.drawer_archive)
    val deleteLabel = stringResource(R.string.action_delete)

    val dismissState = rememberSwipeToDismissBoxState(
        positionalThreshold = { it * 0.35f },
    )
    var swipeArmed by remember { mutableStateOf(false) }
    LaunchedEffect(dismissState.targetValue) {
        val nextArmed = dismissState.targetValue == SwipeToDismissBoxValue.StartToEnd
        if (nextArmed && !swipeArmed) {
            haptics.thresholdActivate()
        } else if (!nextArmed && swipeArmed) {
            haptics.thresholdDeactivate()
        }
        swipeArmed = nextArmed
    }

    SwipeToDismissBox(
        state = dismissState,
        enableDismissFromStartToEnd = SessionAction.UPDATE_META in session.actions,
        enableDismissFromEndToStart = false,
        modifier = modifier
            .fillMaxWidth()
            .clip(shapes.shape),
        onDismiss = { direction ->
            if (direction == SwipeToDismissBoxValue.StartToEnd) {
                onPinToggle()
                scope.launch { dismissState.reset() }
            }
        },
        backgroundContent = {
            val direction = dismissState.dismissDirection
            val bgColor = if (direction == SwipeToDismissBoxValue.StartToEnd) cs.primaryContainer else Color.Transparent
            val fgColor = if (direction == SwipeToDismissBoxValue.StartToEnd) cs.onPrimaryContainer else Color.Transparent
            val iconScale by animateFloatAsState(
                targetValue = if (swipeArmed) 1.18f else 0.92f,
                animationSpec = SokamiMotion.snapSpatial(reducedMotion),
                label = "pinSwipeScale",
            )
            Row(
                modifier = Modifier
                    .fillMaxSize()
                    .background(bgColor)
                    .padding(horizontal = 16.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.Start,
            ) {
                if (direction == SwipeToDismissBoxValue.StartToEnd) {
                    Icon(
                        SokamiIcons.Pin,
                        contentDescription = null,
                        tint = fgColor,
                        modifier = Modifier
                            .size(18.dp)
                            .graphicsLayer {
                                scaleX = iconScale
                                scaleY = iconScale
                            },
                    )
                    Spacer(Modifier.width(8.dp))
                    Text(
                        text = pinLabel,
                        style = MaterialTheme.typography.labelLarge,
                        fontWeight = FontWeight.SemiBold,
                        color = fgColor,
                    )
                }
            }
        },
    ) {
        val relativeTime = formatRelativeSessionTime(session.lastActivityAt)
        val supportingMeta = remember(modelDisplayName, relativeTime) {
            listOf(modelDisplayName.trim(), relativeTime)
                .filter { it.isNotEmpty() }
                .joinToString(" · ")
        }
        SegmentedListItem(
            onClick = {
                haptics.click()
                onSelect()
            },
            onLongClick = {
                haptics.longPress()
                menuOpen = true
            },
            shapes = shapes,
            colors = rowColors,
            modifier = Modifier.fillMaxWidth(),
            contentPadding = PaddingValues(start = 14.dp, end = 4.dp, top = 8.dp, bottom = 8.dp),
            leadingContent = if (isRunning) {
                { SokamiCircularWavyProgress(size = 16.dp) }
            } else {
                null
            },
            supportingContent = if (supportingMeta.isNotBlank()) {
                {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        if (session.pinned) {
                            Icon(
                                imageVector = SokamiIcons.Pin,
                                contentDescription = null,
                                tint = if (selected) cs.onPrimaryContainer.copy(alpha = 0.78f) else cs.primary.copy(alpha = 0.8f),
                                modifier = Modifier.size(11.dp),
                            )
                        }
                        Text(
                            text = supportingMeta,
                            style = MaterialTheme.typography.labelSmall.tabularNums(),
                            color = if (selected) cs.onPrimaryContainer.copy(alpha = 0.78f) else cs.onSurfaceVariant,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            } else {
                null
            },
            trailingContent = {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    if (pendingCount > 0) {
                        Surface(shape = CircleShape, color = cs.error) {
                            Text(
                                text = pendingCount.toString(),
                                style = MaterialTheme.typography.labelSmall.tabularNums(),
                                color = cs.onError,
                                modifier = Modifier.padding(horizontal = 6.dp, vertical = 1.dp),
                            )
                        }
                    }
                    Box {
                        SokamiIconButton(
                            onClick = { menuOpen = true },
                            modifier = Modifier.size(44.dp),
                        ) {
                            Icon(
                                SokamiIcons.MoreVert,
                                contentDescription = stringResource(R.string.chat_action_more),
                                tint = if (selected) cs.onPrimaryContainer else cs.onSurfaceVariant,
                                modifier = Modifier.size(17.dp),
                            )
                        }
                        SokamiExpressiveMenu(
                            expanded = menuOpen,
                            onDismissRequest = { menuOpen = false },
                            groups = listOf(
                                SokamiMenuGroup(
                                    actions = buildList {
                                        if (SessionAction.UPDATE_META in session.actions) add(SokamiMenuAction(label = pinLabel, icon = SokamiIcons.Pin, onClick = onPinToggle))
                                        if (SessionAction.RENAME in session.actions) add(SokamiMenuAction(label = renameLabel, icon = SokamiIcons.Edit, onClick = onRename))
                                    },
                                ),
                                SokamiMenuGroup(
                                    actions = buildList {
                                        if (SessionAction.FORK in session.actions) add(SokamiMenuAction(label = forkLabel, icon = SokamiIcons.Fork, onClick = onFork))
                                        if (SessionAction.COMPACT in session.actions) add(SokamiMenuAction(label = compactLabel, icon = SokamiIcons.Compact, onClick = onCompact))
                                        if (selected) {
                                            add(SokamiMenuAction(label = exportLabel, icon = SokamiIcons.Share, onClick = onExport))
                                        }
                                    },
                                ),
                                SokamiMenuGroup(
                                    actions = buildList {
                                        if (SessionAction.UPDATE_META in session.actions) add(SokamiMenuAction(label = archiveLabel, icon = SokamiIcons.Archive, onClick = onArchive))
                                        if (SessionAction.DELETE in session.actions) add(SokamiMenuAction(label = deleteLabel, icon = SokamiIcons.Delete, destructive = true, onClick = onDelete))
                                    },
                                ),
                            ),
                        )
                    }
                }
            },
        ) {
            Text(
                text = highlightDrawerQuery(
                    text = session.title.ifBlank { stringResource(R.string.drawer_untitled) },
                    query = highlightQuery,
                    highlightBg = if (selected) cs.surface.copy(alpha = 0.25f) else cs.primaryContainer,
                    highlightFg = if (selected) cs.onPrimaryContainer else cs.onPrimaryContainer,
                ),
                style = MaterialTheme.typography.titleSmall,
                fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                color = if (selected) cs.onPrimaryContainer else cs.onSurface,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

private fun highlightDrawerQuery(
    text: String,
    query: String,
    highlightBg: Color,
    highlightFg: Color,
): AnnotatedString {
    if (query.isBlank()) return AnnotatedString(text)
    val lowerText = text.lowercase()
    val lowerQuery = query.lowercase()
    return buildAnnotatedString {
        append(text)
        var cursor = 0
        while (cursor < lowerText.length) {
            val match = lowerText.indexOf(lowerQuery, startIndex = cursor)
            if (match < 0) break
            addStyle(
                style = SpanStyle(
                    fontWeight = FontWeight.Bold,
                    background = highlightBg,
                    color = highlightFg,
                ),
                start = match,
                end = (match + lowerQuery.length).coerceAtMost(text.length),
            )
            cursor = match + lowerQuery.length.coerceAtLeast(1)
        }
    }
}

@Composable
private fun formatRelativeSessionTime(lastActivityAt: Long): String {
    if (lastActivityAt <= 0L) return ""
    val elapsedMs = (System.currentTimeMillis() - lastActivityAt).coerceAtLeast(0L)
    val mins = (elapsedMs / 60_000L).toInt()
    return when {
        mins < 1 -> stringResource(R.string.time_just_now)
        mins < 60 -> stringResource(R.string.time_minutes_ago_fmt, mins)
        mins < 60 * 24 -> stringResource(R.string.time_hours_ago_fmt, mins / 60)
        else -> stringResource(R.string.time_days_ago_fmt, (mins / (60 * 24)).coerceAtLeast(1))
    }
}
