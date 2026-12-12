package com.mashiro.sokami.ui.chat

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.displayCutout
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.KeyboardActionHandler
import androidx.compose.foundation.text.input.TextFieldLineLimits
import androidx.compose.foundation.text.input.clearText
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.foundation.text.input.setTextAndPlaceCursorAtEnd
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.mashiro.sokami.core.SwarmSnapshot
import com.mashiro.sokami.core.SwarmTaskStatus
import com.mashiro.sokami.ui.R
import com.mashiro.sokami.ui.kit.SokamiConnectedButtonGroup
import com.mashiro.sokami.ui.kit.SokamiExpressiveDialog
import com.mashiro.sokami.ui.kit.SokamiFabMenu
import com.mashiro.sokami.ui.kit.SokamiFabMenuAction
import com.mashiro.sokami.ui.kit.SokamiHeroMorphEmblem
import com.mashiro.sokami.ui.kit.SokamiIconButton
import com.mashiro.sokami.ui.kit.SokamiIcons
import com.mashiro.sokami.ui.kit.SokamiPrimaryButton
import com.mashiro.sokami.ui.kit.SokamiSegmentOption
import com.mashiro.sokami.ui.kit.SokamiShapeBadge
import com.mashiro.sokami.ui.kit.SokamiShapes
import com.mashiro.sokami.ui.kit.SokamiStatusPill
import com.mashiro.sokami.ui.kit.SokamiTonalTextField
import com.mashiro.sokami.ui.kit.sokamiPressScale
import com.mashiro.sokami.ui.markdown.SokamiMarkdown
import com.mashiro.sokami.ui.theme.LocalReducedMotion
import com.mashiro.sokami.ui.theme.LocalSokamiColors
import com.mashiro.sokami.ui.theme.LocalSokamiHaptics
import com.mashiro.sokami.ui.theme.tabularNums

private enum class SwarmTab { BOARD, TASKS }

/**
 * Expressive MD3E 1.6 Swarm Multi-Agent Board Screen:
 * - Semantic deterministic `MaterialShapes` avatars for every Swarm member (`Clover4Leaf`, `Gem`, `Arch`, `Flower`, `Ghostish`...)
 * - Connected `SokamiConnectedButtonGroup` switching `[Message board | Tasks]`
 * - Floating `SokamiFabMenu` for quick `@all` mention & task creation
 */
@Composable
fun ExpressiveSwarmBoardScreen(
    swarm: SwarmSnapshot?,
    isSubagent: Boolean,
    markdownScale: Float,
    onBack: () -> Unit,
    onCreateSwarm: () -> Unit,
    onPostMessage: (String) -> Unit,
    onAddTask: (title: String) -> Unit,
    onUpdateTaskStatus: (taskId: String, nextStatus: SwarmTaskStatus) -> Unit,
    onSelectMemberSession: (sessionId: String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current
    val haptics = LocalSokamiHaptics.current
    val reducedMotion = LocalReducedMotion.current

    var activeTab by remember { mutableStateOf(SwarmTab.BOARD) }
    var fabExpanded by remember { mutableStateOf(false) }
    var showAddTaskDialog by remember { mutableStateOf(false) }
    val composerState = rememberTextFieldState()
    val boardListState = rememberLazyListState()
    val isClosed = swarm?.team?.status == "closed"

    LaunchedEffect(activeTab) {
        if (activeTab != SwarmTab.TASKS && fabExpanded) {
            fabExpanded = false
        }
    }
    LaunchedEffect(swarm?.messages?.size) {
        val count = swarm?.messages?.size ?: 0
        if (count > 0 && activeTab == SwarmTab.BOARD) {
            boardListState.animateScrollToItem(count - 1)
        }
    }

    Scaffold(
        modifier = modifier.fillMaxSize(),
        containerColor = semantic.pageCanvas,
            topBar = {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .windowInsetsPadding(WindowInsets.displayCutout.only(WindowInsetsSides.Horizontal))
                        .statusBarsPadding()
                        .padding(horizontal = 8.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    SokamiIconButton(onClick = onBack) {
                        Icon(SokamiIcons.ArrowBack, contentDescription = stringResource(R.string.action_back))
                    }
                    Column(modifier = Modifier.weight(1f)) {
                        Text(
                            text = swarm?.team?.title?.ifBlank { stringResource(R.string.tab_swarm) }
                                ?: stringResource(R.string.tab_swarm),
                            style = MaterialTheme.typography.titleLarge,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        if (swarm != null) {
                            Text(
                                text = stringResource(R.string.swarm_members_section, swarm.members.size),
                                style = MaterialTheme.typography.labelSmall.tabularNums(),
                                color = cs.primary,
                            )
                        }
                    }
                }
            },
            floatingActionButton = {
                if (swarm != null && !isClosed && activeTab == SwarmTab.TASKS) {
                    SokamiFabMenu(
                        expanded = fabExpanded,
                        onExpandedChange = { fabExpanded = it },
                        actions = listOf(
                            SokamiFabMenuAction(
                                label = stringResource(R.string.swarm_add_task),
                                icon = SokamiIcons.Checklist,
                                onClick = { showAddTaskDialog = true },
                            ),
                            SokamiFabMenuAction(
                                label = "@all",
                                icon = SokamiIcons.Swarm,
                                onClick = {
                                    activeTab = SwarmTab.BOARD
                                    composerState.setTextAndPlaceCursorAtEnd("@all ")
                                },
                            ),
                        ),
                    )
                }
            },
            bottomBar = {
                AnimatedVisibility(
                    visible = swarm != null && !isClosed && activeTab == SwarmTab.BOARD,
                    enter = fadeIn(),
                    exit = fadeOut(),
                ) {
                    Surface(
                        shape = RoundedCornerShape(26.dp),
                        color = semantic.composerSurface,
                        border = BorderStroke(0.75.dp, semantic.border),
                        modifier = Modifier
                            .fillMaxWidth()
                            .windowInsetsPadding(WindowInsets.displayCutout.only(WindowInsetsSides.Horizontal))
                            .navigationBarsPadding()
                            .imePadding()
                            .padding(horizontal = 12.dp, vertical = 8.dp),
                    ) {
                        Row(
                            modifier = Modifier.padding(start = 10.dp, end = 8.dp, top = 6.dp, bottom = 6.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            val atAllInteraction = remember { MutableInteractionSource() }
                            Surface(
                                onClick = {
                                    haptics.click()
                                    val cur = composerState.text.toString()
                                    if (!cur.contains("@all")) {
                                        composerState.setTextAndPlaceCursorAtEnd(if (cur.isBlank()) "@all " else "$cur @all ")
                                    }
                                },
                                interactionSource = atAllInteraction,
                                shape = CircleShape,
                                color = cs.primaryContainer.copy(alpha = 0.7f),
                                contentColor = cs.onPrimaryContainer,
                                modifier = Modifier
                                    .heightIn(min = 36.dp)
                                    .sokamiPressScale(atAllInteraction, reducedMotion = reducedMotion),
                            ) {
                                Box(
                                    modifier = Modifier.padding(horizontal = 10.dp, vertical = 7.dp),
                                    contentAlignment = Alignment.Center,
                                ) {
                                    Text(
                                        text = "@all",
                                        style = MaterialTheme.typography.labelMedium,
                                        fontWeight = FontWeight.SemiBold,
                                    )
                                }
                            }
                            Box(modifier = Modifier.weight(1f)) {
                                if (composerState.text.isEmpty()) {
                                    Text(
                                        stringResource(R.string.swarm_composer_hint),
                                        style = MaterialTheme.typography.bodyMedium,
                                        color = cs.onSurfaceVariant,
                                    )
                                }
                                BasicTextField(
                                    state = composerState,
                                    textStyle = MaterialTheme.typography.bodyMedium.copy(color = cs.onSurface),
                                    cursorBrush = SolidColor(cs.primary),
                                    keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences),
                                    lineLimits = TextFieldLineLimits.MultiLine(minHeightInLines = 1, maxHeightInLines = 4),
                                    modifier = Modifier.fillMaxWidth(),
                                )
                            }
                            val sendInteraction = remember { MutableInteractionSource() }
                            val sendEnabled = composerState.text.isNotBlank()
                            Surface(
                                onClick = {
                                    val body = composerState.text.toString().trim()
                                    if (body.isNotEmpty()) {
                                        haptics.confirm()
                                        composerState.clearText()
                                        onPostMessage(body)
                                    }
                                },
                                enabled = sendEnabled,
                                interactionSource = sendInteraction,
                                shape = CircleShape,
                                color = if (sendEnabled) cs.primary else cs.surfaceContainerHighest,
                                contentColor = if (sendEnabled) cs.onPrimary else cs.onSurfaceVariant,
                                modifier = Modifier
                                    .size(44.dp)
                                    .sokamiPressScale(sendInteraction, enabled = sendEnabled, reducedMotion = reducedMotion),
                            ) {
                                Box(contentAlignment = Alignment.Center) {
                                    Icon(SokamiIcons.Send, contentDescription = stringResource(R.string.composer_send), modifier = Modifier.size(18.dp))
                                }
                            }
                        }
                    }
                }
            },
        ) { padding ->
            if (swarm == null) {
                Column(
                    modifier = Modifier
                        .fillMaxSize()
                        .padding(padding)
                        .verticalScroll(rememberScrollState())
                        .padding(28.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.Center,
                ) {
                    SokamiHeroMorphEmblem(size = 88.dp, containerColor = cs.primaryContainer) {
                        Icon(SokamiIcons.Swarm, contentDescription = null, tint = cs.onPrimaryContainer, modifier = Modifier.size(38.dp))
                    }
                    Spacer(Modifier.height(18.dp))
                    Text(
                        text = stringResource(R.string.swarm_empty_title),
                        style = MaterialTheme.typography.titleLarge,
                        textAlign = TextAlign.Center,
                    )
                    Spacer(Modifier.height(8.dp))
                    Text(
                        text = stringResource(if (isSubagent) R.string.swarm_empty_subagent else R.string.swarm_empty_body),
                        style = MaterialTheme.typography.bodyMedium,
                        color = cs.onSurfaceVariant,
                        textAlign = TextAlign.Center,
                        modifier = Modifier.widthIn(max = 300.dp),
                    )
                    if (!isSubagent) {
                        Spacer(Modifier.height(20.dp))
                        SokamiPrimaryButton(onClick = onCreateSwarm) {
                            Icon(SokamiIcons.Add, contentDescription = null, modifier = Modifier.size(18.dp))
                            Spacer(Modifier.width(6.dp))
                            Text(stringResource(R.string.swarm_create_btn))
                        }
                    }
                }
                return@Scaffold
            }

            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .padding(padding),
            ) {
                Column(modifier = Modifier.fillMaxSize()) {
                if (isClosed) {
                    Surface(
                        shape = RoundedCornerShape(16.dp),
                        color = semantic.warningBg,
                        border = BorderStroke(0.75.dp, semantic.warning.copy(alpha = 0.35f)),
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 14.dp, vertical = 4.dp),
                    ) {
                        Row(
                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Icon(SokamiIcons.Lock, contentDescription = null, tint = semantic.warning, modifier = Modifier.size(15.dp))
                            Text(
                                text = stringResource(R.string.swarm_closed_notice),
                                style = MaterialTheme.typography.bodySmall,
                                color = semantic.warning,
                            )
                        }
                    }
                }

                // Semantic MaterialShapes member rail
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState())
                        .padding(horizontal = 14.dp, vertical = 6.dp),
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    swarm.members.forEach { m ->
                        val memberInteraction = remember { MutableInteractionSource() }
                        Surface(
                            onClick = {
                                haptics.click()
                                onSelectMemberSession(m.sessionId)
                            },
                            interactionSource = memberInteraction,
                            shape = RoundedCornerShape(18.dp),
                            color = semantic.cardSurface,
                            border = BorderStroke(0.5.dp, semantic.border),
                            modifier = Modifier.sokamiPressScale(memberInteraction, reducedMotion = reducedMotion),
                        ) {
                            Row(
                                modifier = Modifier.padding(horizontal = 10.dp, vertical = 8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Box(
                                    modifier = Modifier
                                        .size(30.dp)
                                        .clip(SokamiShapes.swarmAvatarShape(m.name))
                                        .background(cs.primaryContainer),
                                    contentAlignment = Alignment.Center,
                                ) {
                                    Text(
                                        text = m.name.take(1).uppercase(),
                                        style = MaterialTheme.typography.labelMedium,
                                        color = cs.onPrimaryContainer,
                                        fontWeight = FontWeight.Bold,
                                    )
                                }
                                Column(modifier = Modifier.widthIn(max = 140.dp)) {
                                    Text(
                                        text = m.name,
                                        style = MaterialTheme.typography.labelLarge,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    Text(
                                        text = m.state,
                                        style = MaterialTheme.typography.labelSmall,
                                        color = cs.onSurfaceVariant,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                            }
                        }
                    }
                }

                SokamiConnectedButtonGroup(
                    options = listOf(
                        SokamiSegmentOption(SwarmTab.BOARD, stringResource(R.string.swarm_messages_section, swarm.messages.size)),
                        SokamiSegmentOption(SwarmTab.TASKS, stringResource(R.string.swarm_tasks_section, swarm.tasks.size)),
                    ),
                    selected = activeTab,
                    onSelect = { activeTab = it },
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 14.dp, vertical = 6.dp),
                )

                AnimatedContent(
                    targetState = activeTab,
                    transitionSpec = {
                        val ms = if (reducedMotion) 60 else 180
                        fadeIn(tween(ms)) togetherWith fadeOut(tween(ms / 2))
                    },
                    modifier = Modifier.weight(1f).fillMaxWidth(),
                    label = "swarmTabContent",
                ) { tab ->
                    if (tab == SwarmTab.BOARD) {
                        if (swarm.messages.isEmpty()) {
                            Box(
                                modifier = Modifier.fillMaxSize().padding(24.dp),
                                contentAlignment = Alignment.Center,
                            ) {
                                Column(
                                    horizontalAlignment = Alignment.CenterHorizontally,
                                    verticalArrangement = Arrangement.spacedBy(10.dp),
                                ) {
                                    SokamiShapeBadge(
                                        icon = SokamiIcons.Chat,
                                        shape = SokamiShapes.CookieBadge,
                                        containerColor = cs.primaryContainer.copy(alpha = 0.6f),
                                        contentColor = cs.onPrimaryContainer,
                                        size = 52.dp,
                                        iconSize = 22.dp,
                                    )
                                    Text(
                                        text = stringResource(R.string.swarm_messages_empty),
                                        style = MaterialTheme.typography.bodyMedium,
                                        color = cs.onSurfaceVariant,
                                        textAlign = TextAlign.Center,
                                    )
                                }
                            }
                        } else {
                            LazyColumn(
                                state = boardListState,
                                modifier = Modifier.fillMaxSize(),
                                contentPadding = PaddingValues(start = 14.dp, end = 14.dp, top = 10.dp, bottom = 18.dp),
                                verticalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                items(swarm.messages, key = { it.id }) { msg ->
                                    Surface(
                                        shape = RoundedCornerShape(20.dp),
                                        color = semantic.cardSurface,
                                        border = BorderStroke(0.5.dp, semantic.border),
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .animateItem(),
                                    ) {
                                        Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                                Box(
                                                    modifier = Modifier
                                                        .size(24.dp)
                                                        .clip(SokamiShapes.swarmAvatarShape(msg.senderName))
                                                        .background(cs.secondaryContainer),
                                                    contentAlignment = Alignment.Center,
                                                ) {
                                                    Text(
                                                        msg.senderName.take(1).uppercase(),
                                                        style = MaterialTheme.typography.labelSmall,
                                                        color = cs.onSecondaryContainer,
                                                        fontWeight = FontWeight.Bold,
                                                    )
                                                }
                                                Text(msg.senderName, style = MaterialTheme.typography.labelLarge, color = cs.primary)
                                            }
                                            SokamiMarkdown(text = msg.body, compact = true, scale = markdownScale)
                                        }
                                    }
                                }
                            }
                        }
                    } else {
                        if (swarm.tasks.isEmpty()) {
                            Box(
                                modifier = Modifier.fillMaxSize().padding(24.dp),
                                contentAlignment = Alignment.Center,
                            ) {
                                Column(
                                    horizontalAlignment = Alignment.CenterHorizontally,
                                    verticalArrangement = Arrangement.spacedBy(10.dp),
                                ) {
                                    SokamiShapeBadge(
                                        icon = SokamiIcons.Checklist,
                                        shape = SokamiShapes.CookieBadge,
                                        containerColor = cs.primaryContainer.copy(alpha = 0.6f),
                                        contentColor = cs.onPrimaryContainer,
                                        size = 52.dp,
                                        iconSize = 22.dp,
                                    )
                                    Text(
                                        text = stringResource(R.string.swarm_tasks_empty),
                                        style = MaterialTheme.typography.bodyMedium,
                                        color = cs.onSurfaceVariant,
                                        textAlign = TextAlign.Center,
                                    )
                                }
                            }
                        } else {
                            LazyColumn(
                                modifier = Modifier.fillMaxSize(),
                                contentPadding = PaddingValues(start = 14.dp, end = 14.dp, top = 10.dp, bottom = 84.dp),
                                verticalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                items(swarm.tasks, key = { it.id }) { task ->
                                    val nextStatus = when (task.status) {
                                        SwarmTaskStatus.PENDING -> SwarmTaskStatus.IN_PROGRESS
                                        SwarmTaskStatus.IN_PROGRESS -> SwarmTaskStatus.DONE
                                        SwarmTaskStatus.BLOCKED -> SwarmTaskStatus.IN_PROGRESS
                                        SwarmTaskStatus.DONE -> SwarmTaskStatus.PENDING
                                        SwarmTaskStatus.FAILED -> SwarmTaskStatus.PENDING
                                    }
                                    val isDone = task.status == SwarmTaskStatus.DONE
                                    val taskInteraction = remember { MutableInteractionSource() }
                                    Surface(
                                        onClick = {
                                            if (nextStatus == SwarmTaskStatus.DONE) haptics.confirm() else haptics.segmentTick()
                                            onUpdateTaskStatus(task.id, nextStatus)
                                        },
                                        interactionSource = taskInteraction,
                                        shape = RoundedCornerShape(20.dp),
                                        color = semantic.cardSurface,
                                        border = BorderStroke(0.5.dp, semantic.border),
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .animateItem()
                                            .sokamiPressScale(taskInteraction, reducedMotion = reducedMotion),
                                    ) {
                                        Row(
                                            modifier = Modifier.padding(14.dp),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                                        ) {
                                            Icon(
                                                imageVector = if (isDone) SokamiIcons.Check else SokamiIcons.Checklist,
                                                contentDescription = null,
                                                tint = if (isDone) semantic.success else cs.primary,
                                                modifier = Modifier.size(18.dp),
                                            )
                                            Column(modifier = Modifier.weight(1f)) {
                                                Text(
                                                    text = task.title,
                                                    style = MaterialTheme.typography.titleSmall.copy(
                                                        textDecoration = if (isDone) TextDecoration.LineThrough else TextDecoration.None,
                                                    ),
                                                    color = if (isDone) cs.onSurfaceVariant else cs.onSurface,
                                                )
                                                if (!task.assignee.isNullOrBlank()) {
                                                    Text("@${task.assignee}", style = MaterialTheme.typography.labelSmall, color = cs.primary)
                                                }
                                            }
                                            val (statusLabel, statusAccent, statusBg) = when (task.status) {
                                                SwarmTaskStatus.PENDING -> Triple(
                                                    stringResource(R.string.swarm_status_pending),
                                                    cs.onSurfaceVariant,
                                                    cs.surfaceContainerHigh,
                                                )
                                                SwarmTaskStatus.IN_PROGRESS -> Triple(
                                                    stringResource(R.string.swarm_status_in_progress),
                                                    cs.primary,
                                                    cs.primaryContainer,
                                                )
                                                SwarmTaskStatus.BLOCKED -> Triple(
                                                    stringResource(R.string.swarm_status_blocked),
                                                    semantic.warning,
                                                    semantic.warningBg,
                                                )
                                                SwarmTaskStatus.DONE -> Triple(
                                                    stringResource(R.string.swarm_status_done),
                                                    semantic.success,
                                                    semantic.successContainer,
                                                )
                                                SwarmTaskStatus.FAILED -> Triple(
                                                    stringResource(R.string.swarm_status_failed),
                                                    semantic.danger,
                                                    semantic.dangerBg,
                                                )
                                            }
                                            SokamiStatusPill(
                                                label = statusLabel,
                                                accentColor = statusAccent,
                                                containerColor = statusBg,
                                                showDot = task.status == SwarmTaskStatus.IN_PROGRESS || task.status == SwarmTaskStatus.BLOCKED || task.status == SwarmTaskStatus.FAILED,
                                            )
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                // Translucent backdrop scrim inside Scaffold body (stays beneath FAB menu!)
                AnimatedVisibility(
                    visible = fabExpanded,
                    enter = fadeIn(),
                    exit = fadeOut(),
                    modifier = Modifier.fillMaxSize(),
                ) {
                    Box(
                        modifier = Modifier
                            .fillMaxSize()
                            .background(Color.Black.copy(alpha = 0.28f))
                            .clickable(
                                interactionSource = remember { MutableInteractionSource() },
                                indication = null,
                            ) {
                                haptics.click()
                                fabExpanded = false
                            },
                    )
                }
            }
        }
    }

    if (showAddTaskDialog) {
        val titleState = rememberTextFieldState()
        val taskFocus = remember { FocusRequester() }
        LaunchedEffect(Unit) {
            try {
                taskFocus.requestFocus()
            } catch (_: Throwable) {
                // Dialog attaching
            }
        }
        val submitTask = {
            val t = titleState.text.toString().trim()
            if (t.isNotEmpty()) {
                showAddTaskDialog = false
                onAddTask(t)
            }
        }
        SokamiExpressiveDialog(
            onDismissRequest = { showAddTaskDialog = false },
            title = stringResource(R.string.swarm_add_task),
            icon = SokamiIcons.Checklist,
            confirmLabel = stringResource(R.string.action_add),
            dismissLabel = stringResource(R.string.action_cancel),
            confirmEnabled = titleState.text.isNotBlank(),
            onConfirm = submitTask,
        ) {
            SokamiTonalTextField(
                state = titleState,
                placeholder = stringResource(R.string.swarm_task_title_hint),
                keyboardOptions = KeyboardOptions(
                    capitalization = KeyboardCapitalization.Sentences,
                    imeAction = ImeAction.Done,
                ),
                onKeyboardAction = KeyboardActionHandler { submitTask() },
                focusRequester = taskFocus,
            )
        }
    }
}
