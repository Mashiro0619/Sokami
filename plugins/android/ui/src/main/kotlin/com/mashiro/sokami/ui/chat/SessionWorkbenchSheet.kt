package com.mashiro.sokami.ui.chat

import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.snap
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.mashiro.sokami.core.ProjectSummary
import com.mashiro.sokami.core.SessionChangeDiff
import com.mashiro.sokami.core.SessionChangeFile
import com.mashiro.sokami.core.SessionContextUsage
import com.mashiro.sokami.core.SessionStats
import com.mashiro.sokami.core.SessionTodoState
import com.mashiro.sokami.core.TodoStatus
import com.mashiro.sokami.core.WorkspaceFileItem
import com.mashiro.sokami.ui.R
import com.mashiro.sokami.ui.kit.SokamiCircularWavyProgress
import com.mashiro.sokami.ui.kit.SokamiConnectedButtonGroup
import com.mashiro.sokami.ui.kit.SokamiIconButton
import com.mashiro.sokami.ui.kit.SokamiIcons
import com.mashiro.sokami.ui.kit.SokamiLinearWavyProgress
import com.mashiro.sokami.ui.kit.SokamiLoadingIndicator
import com.mashiro.sokami.ui.kit.SokamiModalBottomSheet
import com.mashiro.sokami.ui.kit.SokamiSegmentOption
import com.mashiro.sokami.ui.kit.SokamiSegmentedColumn
import com.mashiro.sokami.ui.kit.SokamiSegmentedRow
import com.mashiro.sokami.ui.kit.SokamiShapeBadge
import com.mashiro.sokami.ui.kit.SokamiShapes
import com.mashiro.sokami.ui.kit.SokamiStatusPill
import com.mashiro.sokami.ui.kit.SokamiTonalButton
import com.mashiro.sokami.ui.markdown.SokamiCodeCard
import com.mashiro.sokami.ui.markdown.SokamiMarkdown
import com.mashiro.sokami.ui.markdown.UnifiedDiffView
import com.mashiro.sokami.ui.markdown.copyToClipboard
import com.mashiro.sokami.ui.theme.LocalReducedMotion
import com.mashiro.sokami.ui.theme.LocalSokamiColors
import com.mashiro.sokami.ui.theme.LocalSokamiHaptics
import com.mashiro.sokami.ui.theme.SokamiMonoFontFamily
import com.mashiro.sokami.ui.theme.SokamiMotion
import com.mashiro.sokami.ui.theme.tabularNums
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.text.NumberFormat
import java.util.Locale
import kotlin.math.roundToInt

enum class WorkbenchTab {
    STATS,
    FILES,
    DIFF,
    TODO,
}

/**
 * Unified MD3E 1.6 Session Workbench Sheet:
 * Combines whole-session Stats, live Local Workspace File Browser (with `@mention`),
 * File Changes / Unified Diff viewer, Task Checklist, and a 1-tap Context Inspector shortcut.
 */
@Composable
fun SessionWorkbenchBottomSheet(
    initialTab: WorkbenchTab,
    sessionTitle: String,
    stats: SessionStats?,
    changes: List<SessionChangeFile>,
    todos: SessionTodoState?,
    contextUsage: SessionContextUsage?,
    isLocalBackend: Boolean,
    markdownScale: Float,
    onLoadDiff: suspend (SessionChangeFile) -> Result<SessionChangeDiff>,
    onListWorkspaceFiles: suspend (String) -> Result<List<WorkspaceFileItem>>,
    onReadWorkspaceFile: suspend (String) -> Result<String>,
    onInsertFileMention: (String) -> Unit,
    onOpenContextInspector: () -> Unit,
    onDismiss: () -> Unit,
    sessionId: String? = null,
    onRefreshChanges: (suspend () -> Result<List<SessionChangeFile>>)? = null,
) {
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current
    val haptics = LocalSokamiHaptics.current
    val reducedMotion = LocalReducedMotion.current
    var selectedTab by remember(initialTab, sessionId) { mutableStateOf(initialTab) }
    var currentDir by remember(sessionId) { mutableStateOf("") }

    val diffBadge = if (changes.isNotEmpty()) " ${changes.size}" else ""
    val todoCount = todos?.todos?.size ?: 0
    val todoBadge = if (todoCount > 0) " $todoCount" else ""

    SokamiModalBottomSheet(onDismissRequest = onDismiss) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 20.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            // Header row + Context Inspector shortcut pill
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = stringResource(R.string.workbench_title),
                        style = MaterialTheme.typography.titleLarge,
                        fontWeight = FontWeight.SemiBold,
                    )
                    if (sessionTitle.isNotBlank()) {
                        Text(
                            text = sessionTitle,
                            style = MaterialTheme.typography.labelMedium,
                            color = cs.onSurfaceVariant,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
                if (contextUsage != null && contextUsage.contextWindow > 0) {
                    val pct = (contextUsage.ratio * 100f).roundToInt().coerceAtLeast(0)
                    val ringColor = when {
                        pct >= 90 -> semantic.danger
                        pct >= 75 -> semantic.warning
                        else -> cs.primary
                    }
                    val usageDesc = stringResource(R.string.chat_context_usage_fmt, pct)
                    Surface(
                        onClick = {
                            haptics.click()
                            onDismiss()
                            onOpenContextInspector()
                        },
                        shape = CircleShape,
                        color = cs.surfaceContainerHighest,
                        modifier = Modifier.semantics(mergeDescendants = true) {
                            contentDescription = usageDesc
                        },
                    ) {
                        Row(
                            modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            SokamiContextRingIcon(
                                ratio = contextUsage.ratio,
                                color = ringColor,
                                trackColor = cs.onSurfaceVariant.copy(alpha = 0.24f),
                                size = 14.dp,
                                strokeWidth = 2.dp,
                            )
                            Text(
                                text = "$pct%",
                                style = MaterialTheme.typography.labelMedium.tabularNums(),
                                color = ringColor,
                                fontWeight = FontWeight.SemiBold,
                            )
                        }
                    }
                }
            }

            // 4-tab MD3E ConnectedButtonGroup
            SokamiConnectedButtonGroup(
                options = listOf(
                    SokamiSegmentOption(WorkbenchTab.STATS, stringResource(R.string.workbench_tab_stats)),
                    SokamiSegmentOption(WorkbenchTab.FILES, stringResource(R.string.workbench_tab_files)),
                    SokamiSegmentOption(WorkbenchTab.DIFF, "${stringResource(R.string.workbench_tab_diff)}$diffBadge"),
                    SokamiSegmentOption(WorkbenchTab.TODO, "${stringResource(R.string.workbench_tab_todo)}$todoBadge"),
                ),
                selected = selectedTab,
                onSelect = { selectedTab = it },
                modifier = Modifier.fillMaxWidth(),
            )

            val tabBodyMaxHeight = (LocalConfiguration.current.screenHeightDp.dp * 0.56f).coerceIn(220.dp, 460.dp)
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .weight(1f, fill = false)
                    .heightIn(min = 220.dp, max = tabBodyMaxHeight),
            ) {
                AnimatedContent(
                    targetState = selectedTab,
                    transitionSpec = {
                        if (reducedMotion) {
                            EnterTransition.None togetherWith ExitTransition.None
                        } else {
                            fadeIn(SokamiMotion.quickFloat()) togetherWith fadeOut(SokamiMotion.quickFloat())
                        }
                    },
                    label = "workbenchTab",
                ) { tab ->
                    when (tab) {
                        WorkbenchTab.STATS -> WorkbenchStatsTab(stats = stats)
                        WorkbenchTab.FILES -> WorkbenchFilesTab(
                            isLocalBackend = isLocalBackend,
                            currentDir = currentDir,
                            onCurrentDirChange = { currentDir = it },
                            markdownScale = markdownScale,
                            onListWorkspaceFiles = onListWorkspaceFiles,
                            onReadWorkspaceFile = onReadWorkspaceFile,
                            onInsertFileMention = { rel ->
                                onInsertFileMention(rel)
                                onDismiss()
                            },
                        )
                        WorkbenchTab.DIFF -> WorkbenchDiffTab(
                            sessionId = sessionId,
                            isLocalBackend = isLocalBackend,
                            changes = changes,
                            onLoadDiff = onLoadDiff,
                            onRefreshChanges = onRefreshChanges,
                        )
                        WorkbenchTab.TODO -> WorkbenchTodoTab(todos = todos)
                    }
                }
            }

            Spacer(Modifier.height(8.dp))
        }
    }
}

@Composable
private fun WorkbenchStatsTab(stats: SessionStats?) {
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current

    if (stats == null || (stats.turns == 0 && stats.usage.totalPromptTokens == 0L && stats.usage.outputTokens == 0L)) {
        WorkbenchEmptyCard(
            icon = SokamiIcons.Sparkle,
            message = stringResource(R.string.workbench_stats_empty),
        )
        return
    }

    val totalTokens = stats.usage.totalBilledTokens
    val cachePct = stats.usage.cacheHitPercent
    val avgTps = stats.avgTokensPerSec
    val avgTtft = stats.avgTtftMs
    val avgStepsSubtitle = if (stats.turns > 0) {
        stringResource(R.string.workbench_stats_avg_steps_fmt, String.format(Locale.US, "%.1f", stats.steps.toDouble() / stats.turns.toDouble()))
    } else {
        "—"
    }
    val intFmt = remember { NumberFormat.getIntegerInstance() }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .verticalScroll(rememberScrollState()),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        // 2x2 Hero Metric Grid (equal-height paired rows)
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .height(IntrinsicSize.Min),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            StatsHeroCard(
                label = stringResource(R.string.workbench_stats_turns_steps),
                value = "${stats.turns} / ${stats.steps}",
                subtitle = avgStepsSubtitle,
                modifier = Modifier
                    .weight(1f)
                    .fillMaxHeight(),
            )
            StatsHeroCard(
                label = stringResource(R.string.workbench_stats_tokens),
                value = formatCompactCount(totalTokens),
                subtitle = stringResource(
                    R.string.workbench_stats_prompt_output_fmt,
                    formatCompactCount(stats.usage.totalPromptTokens),
                    formatCompactCount(stats.usage.outputTokens),
                ),
                modifier = Modifier
                    .weight(1f)
                    .fillMaxHeight(),
            )
        }
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .height(IntrinsicSize.Min),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            StatsHeroCard(
                label = stringResource(R.string.workbench_stats_cache),
                value = if (cachePct != null) "$cachePct%" else "—",
                subtitle = "R ${formatCompactCount(stats.usage.cacheReadTokens)} · W ${formatCompactCount(stats.usage.cacheWriteTokens)}",
                highlight = (cachePct ?: 0) >= 50,
                modifier = Modifier
                    .weight(1f)
                    .fillMaxHeight(),
            )
            StatsHeroCard(
                label = stringResource(R.string.workbench_stats_speed),
                value = if (avgTps != null) String.format(Locale.US, "%.1f tok/s", avgTps) else "—",
                subtitle = if (avgTtft != null) stringResource(R.string.workbench_stats_ttft_fmt, avgTtft) else "—",
                modifier = Modifier
                    .weight(1f)
                    .fillMaxHeight(),
            )
        }

        // LLM vs Tool Time proportional split
        val totalTime = (stats.llmMs + stats.toolMs).coerceAtLeast(0L)
        if (totalTime > 0L) {
            val llmWeight = (stats.llmMs.toFloat() / totalTime.toFloat()).coerceIn(0.05f, 0.95f)
            Surface(
                shape = RoundedCornerShape(18.dp),
                color = semantic.cardSurface,
                border = BorderStroke(if (semantic.isDark) 1.dp else 0.5.dp, semantic.border),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(
                        text = stringResource(R.string.workbench_stats_time_split),
                        style = MaterialTheme.typography.labelLarge,
                        color = cs.primary,
                    )
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(10.dp)
                            .clip(CircleShape)
                            .background(cs.surfaceContainerHighest),
                    ) {
                        if (stats.llmMs > 0L) {
                            Box(
                                modifier = Modifier
                                    .weight(if (stats.toolMs > 0L) llmWeight else 1f)
                                    .height(10.dp)
                                    .background(cs.primary),
                            )
                        }
                        if (stats.toolMs > 0L) {
                            Box(
                                modifier = Modifier
                                    .weight(if (stats.llmMs > 0L) (1f - llmWeight) else 1f)
                                    .height(10.dp)
                                    .background(semantic.accentSky),
                            )
                        }
                    }
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Text(
                            text = stringResource(R.string.workbench_stats_llm_time, formatDurationCompact(stats.llmMs)),
                            style = MaterialTheme.typography.labelSmall.tabularNums(),
                            color = cs.primary,
                        )
                        Text(
                            text = stringResource(R.string.workbench_stats_tool_time, formatDurationCompact(stats.toolMs)),
                            style = MaterialTheme.typography.labelSmall.tabularNums(),
                            color = semantic.accentSky,
                        )
                    }
                }
            }
        }

        // Detailed token breakdown list
        val rows = buildList {
            add(stringResource(R.string.workbench_stats_input) to intFmt.format(stats.usage.inputTokens))
            add(stringResource(R.string.workbench_stats_output) to intFmt.format(stats.usage.outputTokens))
            add(stringResource(R.string.workbench_stats_cache_read) to intFmt.format(stats.usage.cacheReadTokens))
            add(stringResource(R.string.workbench_stats_cache_write) to intFmt.format(stats.usage.cacheWriteTokens))
            if (stats.usage.reasoningTokens > 0L) {
                add(stringResource(R.string.workbench_stats_reasoning_subset) to intFmt.format(stats.usage.reasoningTokens))
            }
        }
        SokamiSegmentedColumn {
            rows.forEachIndexed { idx, (label, value) ->
                SokamiSegmentedRow(
                    index = idx,
                    count = rows.size,
                    headline = label,
                    trailing = {
                        Text(
                            text = value,
                            style = MaterialTheme.typography.labelLarge.tabularNums(),
                            color = cs.onSurface,
                            fontWeight = FontWeight.SemiBold,
                        )
                    },
                )
            }
        }

        if (stats.auxiliaryUsage.totalBilledTokens > 0L) {
            val aux = stats.auxiliaryUsage
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(
                    text = stringResource(R.string.workbench_stats_auxiliary_title),
                    style = MaterialTheme.typography.labelLarge,
                    color = cs.primary,
                    modifier = Modifier.padding(start = 2.dp),
                )
                val auxRows = listOf(
                    stringResource(R.string.workbench_stats_input) to intFmt.format(aux.totalPromptTokens),
                    stringResource(R.string.workbench_stats_output) to intFmt.format(aux.outputTokens),
                )
                SokamiSegmentedColumn {
                    auxRows.forEachIndexed { idx, (label, value) ->
                        SokamiSegmentedRow(
                            index = idx,
                            count = auxRows.size,
                            headline = label,
                            trailing = {
                                Text(
                                    text = value,
                                    style = MaterialTheme.typography.labelLarge.tabularNums(),
                                    color = cs.onSurface,
                                    fontWeight = FontWeight.SemiBold,
                                )
                            },
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun StatsHeroCard(
    label: String,
    value: String,
    subtitle: String,
    modifier: Modifier = Modifier,
    highlight: Boolean = false,
) {
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current
    Surface(
        shape = RoundedCornerShape(18.dp),
        color = if (highlight) semantic.successContainer.copy(alpha = 0.45f) else semantic.cardSurface,
        border = BorderStroke(
            if (semantic.isDark) 1.dp else 0.5.dp,
            if (highlight) semantic.success.copy(alpha = 0.4f) else semantic.border,
        ),
        modifier = modifier,
    ) {
        Column(
            modifier = Modifier.padding(12.dp),
            verticalArrangement = Arrangement.spacedBy(3.dp),
        ) {
            Text(
                text = label,
                style = MaterialTheme.typography.labelSmall,
                color = cs.onSurfaceVariant,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                text = value,
                style = MaterialTheme.typography.titleMedium.tabularNums(),
                fontWeight = FontWeight.Bold,
                color = if (highlight) semantic.success else cs.onSurface,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                text = subtitle,
                style = MaterialTheme.typography.labelSmall.tabularNums(),
                color = cs.onSurfaceVariant,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
private fun WorkbenchFilesTab(
    isLocalBackend: Boolean,
    currentDir: String,
    onCurrentDirChange: (String) -> Unit,
    markdownScale: Float,
    onListWorkspaceFiles: suspend (String) -> Result<List<WorkspaceFileItem>>,
    onReadWorkspaceFile: suspend (String) -> Result<String>,
    onInsertFileMention: (String) -> Unit,
) {
    val context = LocalContext.current
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current
    val haptics = LocalSokamiHaptics.current
    val reducedMotion = LocalReducedMotion.current
    val scope = rememberCoroutineScope()

    if (!isLocalBackend) {
        WorkbenchEmptyCard(
            icon = SokamiIcons.Folder,
            message = stringResource(R.string.workbench_files_remote_hint),
        )
        return
    }

    var items by remember { mutableStateOf<List<WorkspaceFileItem>>(emptyList()) }
    var loadingDir by remember { mutableStateOf(true) }
    var dirError by remember { mutableStateOf<String?>(null) }
    var dirJob by remember { mutableStateOf<Job?>(null) }

    var previewFile by remember { mutableStateOf<WorkspaceFileItem?>(null) }
    var previewContent by remember { mutableStateOf<String?>(null) }
    var loadingPreview by remember { mutableStateOf(false) }
    var previewError by remember { mutableStateOf<String?>(null) }
    var previewJob by remember { mutableStateOf<Job?>(null) }
    var fileCopied by remember(previewFile?.relativePath) { mutableStateOf(false) }

    LaunchedEffect(fileCopied) {
        if (fileCopied) {
            delay(2_000)
            fileCopied = false
        }
    }

    fun loadDirectory(path: String) {
        dirJob?.cancel()
        dirJob = scope.launch {
            loadingDir = true
            dirError = null
            onListWorkspaceFiles(path).fold(
                onSuccess = { items = it },
                onFailure = { dirError = it.message ?: context.getString(R.string.err_generic_failed) },
            )
            loadingDir = false
        }
    }

    LaunchedEffect(currentDir) {
        loadDirectory(currentDir)
    }

    BackHandler(enabled = previewFile != null || currentDir.isNotEmpty()) {
        if (previewFile != null) {
            previewJob?.cancel()
            previewFile = null
            previewContent = null
            previewError = null
            loadingPreview = false
        } else if (currentDir.isNotEmpty()) {
            val parent = currentDir.substringBeforeLast('/', "")
            onCurrentDirChange(parent)
        }
    }

    AnimatedContent(
        targetState = previewFile,
        transitionSpec = {
            if (reducedMotion) {
                EnterTransition.None togetherWith ExitTransition.None
            } else {
                fadeIn(SokamiMotion.quickFloat()) togetherWith fadeOut(SokamiMotion.quickFloat())
            }
        },
        label = "workbenchFilesView",
    ) { activePreview ->
        if (activePreview != null) {
            Column(modifier = Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    SokamiIconButton(
                        onClick = {
                            previewJob?.cancel()
                            previewFile = null
                            previewContent = null
                            previewError = null
                            loadingPreview = false
                        },
                        modifier = Modifier.size(44.dp),
                    ) {
                        Icon(SokamiIcons.ArrowBack, contentDescription = stringResource(R.string.action_back), modifier = Modifier.size(18.dp))
                    }
                    Text(
                        text = activePreview.relativePath,
                        style = MaterialTheme.typography.labelLarge.copy(fontFamily = SokamiMonoFontFamily),
                        color = cs.primary,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f),
                    )
                    if (previewContent != null) {
                        SokamiIconButton(
                            onClick = {
                                val ok = copyToClipboard(context, activePreview.name, previewContent!!)
                                if (ok) {
                                    haptics.confirm()
                                    fileCopied = true
                                } else {
                                    haptics.reject()
                                }
                            },
                            hapticClick = false,
                            modifier = Modifier.size(44.dp),
                        ) {
                            AnimatedContent(
                                targetState = fileCopied,
                                transitionSpec = {
                                    if (reducedMotion) {
                                        EnterTransition.None togetherWith ExitTransition.None
                                    } else {
                                        (fadeIn(SokamiMotion.quickFloat()) + scaleIn(initialScale = 0.8f)) togetherWith
                                            (fadeOut(SokamiMotion.quickFloat()) + scaleOut(targetScale = 0.8f))
                                    }
                                },
                                label = "fileCopyIcon",
                            ) { copied ->
                                Icon(
                                    imageVector = if (copied) SokamiIcons.Check else SokamiIcons.Copy,
                                    contentDescription = stringResource(if (copied) R.string.action_copied else R.string.action_copy),
                                    tint = if (copied) semantic.success else cs.onSurfaceVariant,
                                    modifier = Modifier.size(17.dp),
                                )
                            }
                        }
                    }
                    SokamiTonalButton(
                        enabled = !loadingPreview,
                        contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                        onClick = { onInsertFileMention(activePreview.relativePath) },
                    ) {
                        Text(stringResource(R.string.workbench_files_mention), style = MaterialTheme.typography.labelMedium)
                    }
                }

                when {
                    loadingPreview -> Box(Modifier.fillMaxWidth().weight(1f), contentAlignment = Alignment.Center) {
                        SokamiLoadingIndicator()
                    }
                    previewError != null -> {
                        val isBinaryErr = previewError!!.contains("Binary", ignoreCase = true)
                        if (isBinaryErr) {
                            WorkbenchEmptyCard(
                                icon = SokamiIcons.Code,
                                message = stringResource(R.string.workbench_files_binary_notice),
                                modifier = Modifier.weight(1f),
                            )
                        } else {
                            Text(previewError!!, color = cs.error, style = MaterialTheme.typography.bodySmall)
                        }
                    }
                    previewContent != null -> {
                        val isMarkdown = activePreview.name.endsWith(".md", ignoreCase = true) ||
                            activePreview.name.endsWith(".markdown", ignoreCase = true)
                        if (isMarkdown) {
                            Surface(
                                shape = RoundedCornerShape(16.dp),
                                color = semantic.cardSurface,
                                border = BorderStroke(if (semantic.isDark) 1.dp else 0.75.dp, semantic.border),
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .weight(1f),
                            ) {
                                Box(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .verticalScroll(rememberScrollState())
                                        .padding(14.dp),
                                ) {
                                    SokamiMarkdown(
                                        text = previewContent!!,
                                        scale = markdownScale,
                                        modifier = Modifier.fillMaxWidth(),
                                    )
                                }
                            }
                        } else {
                            Box(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .weight(1f)
                                    .verticalScroll(rememberScrollState()),
                            ) {
                                SokamiCodeCard(
                                    code = previewContent!!,
                                    language = activePreview.name.substringAfterLast('.', ""),
                                    collapsibleThresholdLines = Int.MAX_VALUE,
                                    modifier = Modifier.fillMaxWidth(),
                                )
                            }
                        }
                    }
                }
            }
        } else {
            val breadcrumbScroll = rememberScrollState()
            val dirSegments = remember(currentDir) {
                if (currentDir.isBlank()) emptyList() else currentDir.split('/').filter { it.isNotBlank() }
            }
            LaunchedEffect(currentDir) {
                breadcrumbScroll.animateScrollTo(breadcrumbScroll.maxValue)
            }
            Column(
                modifier = if (items.isNotEmpty()) Modifier.fillMaxSize() else Modifier.fillMaxWidth(),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                // Horizontally scrollable tappable breadcrumb bar
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    if (currentDir.isNotEmpty()) {
                        SokamiIconButton(
                            onClick = {
                                onCurrentDirChange(currentDir.substringBeforeLast('/', ""))
                            },
                            modifier = Modifier.size(40.dp),
                        ) {
                            Icon(SokamiIcons.ArrowBack, contentDescription = stringResource(R.string.action_back), modifier = Modifier.size(18.dp))
                        }
                    }
                    Row(
                        modifier = Modifier
                            .weight(1f)
                            .horizontalScroll(breadcrumbScroll),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(2.dp),
                    ) {
                        val rootSelected = dirSegments.isEmpty()
                        Text(
                            text = stringResource(R.string.workbench_files_root),
                            style = MaterialTheme.typography.labelLarge,
                            fontWeight = if (rootSelected) FontWeight.SemiBold else FontWeight.Medium,
                            color = if (rootSelected) cs.primary else cs.onSurfaceVariant,
                            modifier = Modifier
                                .clip(RoundedCornerShape(8.dp))
                                .clickable(enabled = !rootSelected) {
                                    haptics.click()
                                    onCurrentDirChange("")
                                }
                                .padding(horizontal = 6.dp, vertical = 6.dp),
                        )
                        dirSegments.forEachIndexed { idx, seg ->
                            Icon(
                                imageVector = SokamiIcons.ChevronRight,
                                contentDescription = null,
                                tint = cs.onSurfaceVariant.copy(alpha = 0.6f),
                                modifier = Modifier.size(14.dp),
                            )
                            val targetPath = dirSegments.take(idx + 1).joinToString("/")
                            val isCurrent = idx == dirSegments.lastIndex
                            Text(
                                text = seg,
                                style = MaterialTheme.typography.labelLarge.copy(fontFamily = SokamiMonoFontFamily),
                                fontWeight = if (isCurrent) FontWeight.SemiBold else FontWeight.Normal,
                                color = if (isCurrent) cs.primary else cs.onSurfaceVariant,
                                modifier = Modifier
                                    .clip(RoundedCornerShape(8.dp))
                                    .clickable(enabled = !isCurrent) {
                                        haptics.click()
                                        onCurrentDirChange(targetPath)
                                    }
                                    .padding(horizontal = 6.dp, vertical = 6.dp),
                            )
                        }
                    }
                    SokamiIconButton(
                        onClick = { loadDirectory(currentDir) },
                        enabled = !loadingDir,
                        modifier = Modifier.size(40.dp),
                    ) {
                        if (loadingDir && items.isNotEmpty()) {
                            SokamiCircularWavyProgress(size = 16.dp, color = cs.primary)
                        } else {
                            Icon(SokamiIcons.Refresh, contentDescription = stringResource(R.string.action_refresh), modifier = Modifier.size(17.dp))
                        }
                    }
                }

                when {
                    loadingDir && items.isEmpty() -> Box(
                        Modifier
                            .fillMaxWidth()
                            .height(180.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        SokamiLoadingIndicator()
                    }
                    dirError != null -> Text(dirError!!, color = cs.error, style = MaterialTheme.typography.bodySmall)
                    items.isEmpty() -> WorkbenchEmptyCard(
                        icon = SokamiIcons.Folder,
                        message = stringResource(R.string.workbench_files_empty),
                    )
                    else -> LazyColumn(
                        modifier = Modifier
                            .fillMaxWidth()
                            .weight(1f),
                        verticalArrangement = Arrangement.spacedBy(2.dp),
                    ) {
                        itemsIndexed(items, key = { _, entry -> entry.relativePath }) { idx, entry ->
                            SokamiSegmentedRow(
                                index = idx,
                                count = items.size,
                                headline = entry.name,
                                supporting = if (entry.isDirectory) entry.relativePath else formatFileSize(entry.sizeBytes),
                                leadingIcon = if (entry.isDirectory) SokamiIcons.Folder else SokamiIcons.Code,
                                leadingBadgeShape = if (entry.isDirectory) SokamiShapes.FileToolBadge else SokamiShapes.WebToolBadge,
                                leadingBadgeColor = if (entry.isDirectory) semantic.accentAmberContainer else cs.secondaryContainer,
                                leadingTint = if (entry.isDirectory) semantic.accentAmber else cs.onSecondaryContainer,
                                trailing = {
                                    if (entry.isDirectory) {
                                        Icon(SokamiIcons.ChevronRight, contentDescription = null, tint = cs.onSurfaceVariant, modifier = Modifier.size(18.dp))
                                    } else {
                                        TextButton(
                                            onClick = { onInsertFileMention(entry.relativePath) },
                                            contentPadding = PaddingValues(horizontal = 10.dp, vertical = 4.dp),
                                        ) {
                                            Text(stringResource(R.string.workbench_files_mention), style = MaterialTheme.typography.labelSmall)
                                        }
                                    }
                                },
                                onClick = {
                                    if (entry.isDirectory) {
                                        onCurrentDirChange(entry.relativePath)
                                    } else {
                                        previewJob?.cancel()
                                        previewFile = entry
                                        loadingPreview = true
                                        previewError = null
                                        previewContent = null
                                        previewJob = scope.launch {
                                            onReadWorkspaceFile(entry.relativePath).fold(
                                                onSuccess = { previewContent = it },
                                                onFailure = { previewError = it.message ?: context.getString(R.string.err_generic_failed) },
                                            )
                                            loadingPreview = false
                                        }
                                    }
                                },
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun unavailableDiffReason(reason: String?) = stringResource(when (reason) {
    "oversized" -> R.string.diff_oversized
    "budget" -> R.string.diff_budget
    else -> R.string.diff_incomplete
})

@Composable
private fun changeSummary(file: SessionChangeFile): String {
    val state = stringResource(when (file.kind) {
        "added" -> R.string.diff_added
        "deleted" -> R.string.diff_deleted
        else -> R.string.diff_modified
    })
    val details = mutableListOf(state)
    if (file.reverted) details.add(stringResource(R.string.diff_reverted))
    if (file.hasOverrideBackup) details.add(stringResource(R.string.diff_has_backup))
    if (file.reverted && file.canRedo) details.add(stringResource(R.string.diff_can_redo))
    if (!file.reverted && file.canUndo) details.add(stringResource(R.string.diff_can_undo))
    if (file.binary) details.add(stringResource(R.string.diff_binary))
    if (!file.stored) details.add(unavailableDiffReason(file.unstoredReason))
    return details.joinToString(" · ")
}

@Composable
private fun WorkbenchDiffTab(
    sessionId: String?,
    isLocalBackend: Boolean,
    changes: List<SessionChangeFile>,
    onLoadDiff: suspend (SessionChangeFile) -> Result<SessionChangeDiff>,
    onRefreshChanges: (suspend () -> Result<List<SessionChangeFile>>)? = null,
) {
    val context = LocalContext.current
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current
    val reducedMotion = LocalReducedMotion.current
    val scope = rememberCoroutineScope()
    var selectedFile by remember(sessionId) { mutableStateOf<SessionChangeFile?>(null) }
    var diffContent by remember(sessionId) { mutableStateOf<SessionChangeDiff?>(null) }
    var diffError by remember(sessionId) { mutableStateOf<String?>(null) }
    var loadingDiff by remember(sessionId) { mutableStateOf(false) }
    var diffJob by remember(sessionId) { mutableStateOf<Job?>(null) }
    var refreshing by remember(sessionId) { mutableStateOf(false) }

    var refreshError by remember(sessionId) { mutableStateOf<String?>(null) }
    val groups = remember(changes) { changes.groupBy { it.turnId } }
    suspend fun refresh() {
        if (isLocalBackend || onRefreshChanges == null) return
        refreshing = true
        try {
            val error = onRefreshChanges().exceptionOrNull()
            refreshError = error?.let { it.message ?: context.getString(R.string.err_generic_failed) }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Exception) {
            refreshError = error.message ?: context.getString(R.string.err_generic_failed)
        } finally {
            refreshing = false
        }
    }

    LaunchedEffect(sessionId, isLocalBackend) { refresh() }

    BackHandler(enabled = selectedFile != null) {
        diffJob?.cancel()
        selectedFile = null
        diffContent = null
        diffError = null
        loadingDiff = false
    }

    AnimatedContent(
        targetState = selectedFile,
        transitionSpec = {
            if (reducedMotion) {
                EnterTransition.None togetherWith ExitTransition.None
            } else {
                fadeIn(SokamiMotion.quickFloat()) togetherWith fadeOut(SokamiMotion.quickFloat())
            }
        },
        label = "workbenchDiffView",
    ) { activeDiffFile ->
        if (activeDiffFile != null) {
            Column(modifier = Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    SokamiIconButton(
                        onClick = {
                            diffJob?.cancel()
                            selectedFile = null
                            diffContent = null
                            diffError = null
                            loadingDiff = false
                        },
                        modifier = Modifier.size(44.dp),
                    ) {
                        Icon(
                            SokamiIcons.ArrowBack,
                            contentDescription = stringResource(R.string.action_back),
                            modifier = Modifier.size(18.dp),
                        )
                    }
                    Text(
                        text = activeDiffFile.display,
                        style = MaterialTheme.typography.labelLarge.copy(fontFamily = SokamiMonoFontFamily),
                        color = cs.primary,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f),
                    )
                }
                when {
                    loadingDiff -> Box(Modifier.fillMaxWidth().weight(1f), contentAlignment = Alignment.Center) {
                        SokamiLoadingIndicator()
                    }
                    diffError != null -> Text(diffError!!, color = cs.error, style = MaterialTheme.typography.bodySmall)
                    diffContent != null -> {
                        val result = requireNotNull(diffContent)
                        when (result.kind) {
                            "binary" -> Text(stringResource(R.string.diff_binary))
                            "unavailable" -> Text(unavailableDiffReason(result.reason))
                            else -> {
                                if (result.coarse) Text(stringResource(R.string.diff_coarse), style = MaterialTheme.typography.bodySmall)
                                Box(Modifier.fillMaxWidth().weight(1f).verticalScroll(rememberScrollState())) {
                                    UnifiedDiffView(diff = requireNotNull(result.patch))
                                }
                            }
                        }
                    }
                }
            }
        } else {
            Column(
                modifier = if (changes.isNotEmpty()) Modifier.fillMaxSize() else Modifier.fillMaxWidth(),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                if (!isLocalBackend && onRefreshChanges != null) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Text(
                            text = stringResource(R.string.chat_diff_title),
                            style = MaterialTheme.typography.labelLarge,
                            color = cs.primary,
                        )
                        SokamiIconButton(
                            onClick = {
                                scope.launch {
                                    refresh()
                                }
                            },
                            enabled = !refreshing,
                        ) {
                            if (refreshing) {
                                SokamiCircularWavyProgress(size = 16.dp, color = cs.primary)
                            } else {
                                Icon(SokamiIcons.Refresh, contentDescription = stringResource(R.string.action_refresh), modifier = Modifier.size(17.dp))
                            }
                        }
                    }
                }

                refreshError?.let { Text(it, color = cs.error, style = MaterialTheme.typography.bodySmall) }
                if (changes.isEmpty() && (refreshing || refreshError != null)) {
                    if (refreshing) SokamiLoadingIndicator()
                } else if (changes.isEmpty()) {
                    WorkbenchEmptyCard(
                        icon = SokamiIcons.Diff,
                        message = stringResource(if (isLocalBackend) R.string.workbench_diff_local_hint else R.string.chat_diff_empty),
                    )
                } else {
                    LazyColumn(
                        modifier = Modifier
                            .fillMaxWidth()
                            .weight(1f),
                        verticalArrangement = Arrangement.spacedBy(2.dp),
                    ) {
                        for ((turnId, files) in groups) {
                            item(key = "turn:$turnId") {
                                Text(
                                    stringResource(R.string.diff_turn, turnId.takeLast(8)),
                                    style = MaterialTheme.typography.labelMedium,
                                    color = cs.onSurfaceVariant,
                                    modifier = Modifier.padding(vertical = 6.dp),
                                )
                            }
                            itemsIndexed(files, key = { _, file -> file.key }) { idx, file ->
                                SokamiSegmentedRow(
                                    index = idx,
                                    count = files.size,
                                    headline = file.display,
                                    supporting = changeSummary(file),
                                    leadingIcon = SokamiIcons.Diff,
                                    trailing = {
                                        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                            if ((file.added ?: 0) > 0) {
                                                Text(
                                                    "+${file.added}",
                                                    style = MaterialTheme.typography.labelMedium.tabularNums(),
                                                    color = semantic.success,
                                                    fontWeight = FontWeight.SemiBold,
                                                )
                                            }
                                            if ((file.removed ?: 0) > 0) {
                                                Text(
                                                    "-${file.removed}",
                                                    style = MaterialTheme.typography.labelMedium.tabularNums(),
                                                    color = semantic.danger,
                                                    fontWeight = FontWeight.SemiBold,
                                                )
                                            }
                                        }
                                    },
                                    onClick = {
                                        diffJob?.cancel()
                                        selectedFile = file
                                        loadingDiff = true
                                        diffError = null
                                        diffContent = null
                                        diffJob = scope.launch {
                                            onLoadDiff(file).fold(
                                                onSuccess = { if (selectedFile == file) diffContent = it },
                                                onFailure = { if (selectedFile == file) diffError = it.message ?: context.getString(R.string.err_generic_failed) },
                                            )
                                            if (selectedFile == file) loadingDiff = false
                                        }
                                    },
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun WorkbenchTodoTab(todos: SessionTodoState?) {
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current
    val reducedMotion = LocalReducedMotion.current
    val items = todos?.todos.orEmpty()
    if (items.isEmpty()) {
        WorkbenchEmptyCard(
            icon = SokamiIcons.Checklist,
            message = stringResource(R.string.workbench_todo_empty),
        )
        return
    }
    val completed = items.count { it.status == TodoStatus.COMPLETED }
    val progress = (completed.toFloat() / items.size.toFloat()).coerceIn(0f, 1f)
    val animatedProgress by animateFloatAsState(
        targetValue = progress,
        animationSpec = if (reducedMotion) snap() else SokamiMotion.satinSpatial(),
        label = "todoProgress",
    )
    val completedDesc = stringResource(R.string.workbench_todo_status_completed)
    val inProgressDesc = stringResource(R.string.workbench_todo_status_in_progress)
    val pendingDesc = stringResource(R.string.workbench_todo_status_pending)

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .verticalScroll(rememberScrollState()),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(
                text = stringResource(R.string.workbench_todo_progress_fmt, completed, items.size),
                style = MaterialTheme.typography.labelLarge.tabularNums(),
                color = cs.primary,
                fontWeight = FontWeight.SemiBold,
            )
            SokamiStatusPill(
                label = "${(progress * 100f).roundToInt()}%",
                accentColor = if (completed == items.size) semantic.success else cs.primary,
                containerColor = if (completed == items.size) semantic.successContainer else cs.primaryContainer,
                showDot = false,
            )
        }
        SokamiLinearWavyProgress(
            progress = { animatedProgress },
            color = if (completed == items.size) semantic.success else cs.primary,
        )
        val explanation = todos?.explanation?.takeIf { it.isNotBlank() }
        if (explanation != null) {
            Text(
                text = explanation,
                style = MaterialTheme.typography.bodySmall,
                color = cs.onSurfaceVariant,
                modifier = Modifier.padding(horizontal = 2.dp),
            )
        }
        SokamiSegmentedColumn {
            items.forEachIndexed { idx, task ->
                val done = task.status == TodoStatus.COMPLETED
                val active = task.status == TodoStatus.IN_PROGRESS
                val statusDesc = when {
                    done -> completedDesc
                    active -> inProgressDesc
                    else -> pendingDesc
                }
                SokamiSegmentedRow(
                    index = idx,
                    count = items.size,
                    headline = task.content,
                    headlineMaxLines = Int.MAX_VALUE,
                    headlineDecoration = if (done) TextDecoration.LineThrough else TextDecoration.None,
                    headlineColor = if (done) cs.onSurfaceVariant else cs.onSurface,
                    leadingContent = {
                        Box(
                            modifier = Modifier
                                .size(18.dp)
                                .semantics { contentDescription = statusDesc },
                            contentAlignment = Alignment.Center,
                        ) {
                            when {
                                done -> Icon(SokamiIcons.Check, contentDescription = null, tint = semantic.success, modifier = Modifier.size(18.dp))
                                active -> SokamiCircularWavyProgress(size = 18.dp)
                                else -> Box(
                                    modifier = Modifier
                                        .size(8.dp)
                                        .clip(CircleShape)
                                        .background(cs.outlineVariant),
                                )
                            }
                        }
                    },
                )
            }
        }
    }
}

@Composable
private fun WorkbenchEmptyCard(
    icon: androidx.compose.ui.graphics.vector.ImageVector,
    message: String,
    modifier: Modifier = Modifier,
) {
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current
    Box(
        modifier = modifier
            .fillMaxWidth()
            .heightIn(min = 216.dp),
        contentAlignment = Alignment.Center,
    ) {
        Surface(
            shape = RoundedCornerShape(22.dp),
            color = semantic.cardSurface,
            border = BorderStroke(if (semantic.isDark) 1.dp else 0.5.dp, semantic.border),
            modifier = Modifier.fillMaxWidth(),
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 20.dp, vertical = 28.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                SokamiShapeBadge(
                    icon = icon,
                    shape = SokamiShapes.CookieBadge,
                    containerColor = cs.secondaryContainer,
                    contentColor = cs.onSecondaryContainer,
                    size = 46.dp,
                    iconSize = 21.dp,
                )
                Text(
                    text = message,
                    style = MaterialTheme.typography.bodyMedium,
                    color = cs.onSurfaceVariant,
                    textAlign = TextAlign.Center,
                )
            }
        }
    }
}

/**
 * Remote Project Picker Bottom Sheet shown when creating a new Remote session while Desktop Host has projects.
 */
@Composable
fun RemoteProjectPickerSheet(
    projects: List<ProjectSummary>,
    onSelectProject: (projectId: String?) -> Unit,
    onDismiss: () -> Unit,
    currentProjectId: String? = null,
) {
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current
    val totalCount = projects.size + 1

    SokamiModalBottomSheet(onDismissRequest = onDismiss) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 20.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text(
                text = stringResource(R.string.remote_project_picker_title),
                style = MaterialTheme.typography.titleLarge,
                fontWeight = FontWeight.SemiBold,
            )
            val projectListMaxHeight = (LocalConfiguration.current.screenHeightDp.dp * 0.55f).coerceIn(200.dp, 440.dp)
            LazyColumn(
                modifier = Modifier
                    .fillMaxWidth()
                    .weight(1f, fill = false)
                    .heightIn(max = projectListMaxHeight),
                verticalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                item(key = "remote_project_none") {
                    SokamiSegmentedRow(
                        index = 0,
                        count = totalCount,
                        headline = stringResource(R.string.remote_project_none),
                        supporting = stringResource(R.string.remote_project_none_sub),
                        leadingIcon = SokamiIcons.Chat,
                        leadingBadgeShape = SokamiShapes.CookieBadge,
                        leadingBadgeColor = cs.secondaryContainer,
                        leadingTint = cs.onSecondaryContainer,
                        trailing = if (currentProjectId == null) {
                            {
                                SokamiStatusPill(
                                    label = stringResource(R.string.remote_project_current),
                                    accentColor = cs.primary,
                                    containerColor = cs.primaryContainer,
                                    showDot = false,
                                )
                            }
                        } else null,
                        onClick = {
                            onDismiss()
                            onSelectProject(null)
                        },
                    )
                }
                itemsIndexed(projects, key = { _, proj -> proj.id }) { idx, proj ->
                    val isCurrent = proj.id == currentProjectId
                    SokamiSegmentedRow(
                        index = idx + 1,
                        count = totalCount,
                        headline = proj.name.ifBlank { proj.path },
                        supporting = proj.path,
                        leadingIcon = SokamiIcons.Folder,
                        leadingBadgeShape = SokamiShapes.FileToolBadge,
                        leadingBadgeColor = semantic.accentAmberContainer,
                        leadingTint = semantic.accentAmber,
                        trailing = if (isCurrent) {
                            {
                                SokamiStatusPill(
                                    label = stringResource(R.string.remote_project_current),
                                    accentColor = cs.primary,
                                    containerColor = cs.primaryContainer,
                                    showDot = false,
                                )
                            }
                        } else null,
                        onClick = {
                            onDismiss()
                            onSelectProject(proj.id)
                        },
                    )
                }
            }
            Spacer(Modifier.height(10.dp))
        }
    }
}

private fun formatCompactCount(n: Long): String = when {
    n >= 1_000_000L -> String.format(Locale.US, "%.2fM", n / 1_000_000.0)
    n >= 1_000L -> String.format(Locale.US, "%.1fK", n / 1_000.0)
    else -> n.toString()
}

private fun formatDurationCompact(ms: Long): String = when {
    ms < 1_000L -> "${ms}ms"
    ms < 60_000L -> String.format(Locale.US, "%.1fs", ms / 1_000.0)
    else -> "${ms / 60_000L}m ${(ms % 60_000L) / 1_000L}s"
}

private fun formatFileSize(bytes: Long): String = when {
    bytes < 1024L -> "${bytes} B"
    bytes < 1024L * 1024L -> String.format(Locale.US, "%.1f KB", bytes / 1024.0)
    else -> String.format(Locale.US, "%.2f MB", bytes / (1024.0 * 1024.0))
}
