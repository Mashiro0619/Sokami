package com.mashiro.sokami.ui.chat

import android.graphics.BitmapFactory
import android.util.Base64
import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.gestures.rememberTransformableState
import androidx.compose.foundation.gestures.transformable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.mashiro.sokami.core.AssistantBlock
import com.mashiro.sokami.core.CompactionCheckpoint
import com.mashiro.sokami.core.ConversationItem
import com.mashiro.sokami.core.FileOpBatch
import com.mashiro.sokami.core.InterruptReason
import com.mashiro.sokami.core.PermissionMode
import com.mashiro.sokami.core.SensitiveMeta
import com.mashiro.sokami.core.SessionMarker
import com.mashiro.sokami.core.SessionTodoState
import com.mashiro.sokami.core.TodoStatus
import com.mashiro.sokami.core.ToolCallPhase
import com.mashiro.sokami.core.ToolCallStatus
import com.mashiro.sokami.core.TurnEntry
import com.mashiro.sokami.core.TurnStatus
import com.mashiro.sokami.core.UserMessageDelivery
import com.mashiro.sokami.ui.R
import com.mashiro.sokami.ui.kit.SokamiCircularWavyProgress
import com.mashiro.sokami.ui.kit.SokamiExpressiveDialog
import com.mashiro.sokami.ui.kit.SokamiFloatingToolbar
import com.mashiro.sokami.ui.kit.SokamiIconButton
import com.mashiro.sokami.ui.kit.SokamiIcons
import com.mashiro.sokami.ui.kit.SokamiLinearWavyProgress
import com.mashiro.sokami.ui.kit.SokamiModalBottomSheet
import com.mashiro.sokami.ui.kit.SokamiOutlinedButton
import com.mashiro.sokami.ui.kit.SokamiPrimaryButton
import com.mashiro.sokami.ui.kit.SokamiSegmentedRow
import com.mashiro.sokami.ui.kit.SokamiShapeBadge
import com.mashiro.sokami.ui.kit.SokamiShapes
import com.mashiro.sokami.ui.kit.SokamiStatusPill
import com.mashiro.sokami.ui.kit.SokamiTonalButton
import com.mashiro.sokami.ui.kit.SokamiTonalIconButton
import com.mashiro.sokami.ui.kit.SokamiTonalTextField
import com.mashiro.sokami.ui.kit.SokamiTracePill
import com.mashiro.sokami.ui.markdown.JsonTreeView
import com.mashiro.sokami.ui.markdown.SokamiMarkdown
import com.mashiro.sokami.ui.markdown.UnifiedDiffView
import com.mashiro.sokami.ui.markdown.copyToClipboard
import com.mashiro.sokami.ui.theme.LocalReducedMotion
import com.mashiro.sokami.ui.theme.LocalSokamiColors
import com.mashiro.sokami.ui.theme.LocalSokamiHaptics
import com.mashiro.sokami.ui.theme.SokamiMotion
import com.mashiro.sokami.ui.theme.SokamiMonoFontFamily
import com.mashiro.sokami.ui.theme.SyncDialogSystemBars
import com.mashiro.sokami.ui.theme.tabularNums
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import java.text.NumberFormat
import java.util.Locale

/**
 * Native MD3E 1.6 Trace Inspector ModalBottomSheet:
 * - Single-step trace -> renders full-width Thinking Markdown or Tool JSON/Output directly
 * - Multi-step trace -> renders official flat `SegmentedListItem` (`SokamiSegmentedRow`) step cards with
 *   `MaterialShapes` semantic polygon badges & `SokamiStatusPill`; tapping any step slides smoothly
 *   (`AnimatedContent`) into its full-width detail view with `← 全部步骤` back button & 1-tap copy!
 */
@Composable
internal fun TraceInspectorBottomSheet(
    sheetKey: String,
    steps: List<TraceSheetStep>,
    totalDurationMs: Long,
    errorCount: Int,
    markdownScale: Float,
    showSensitivePlaintext: Boolean,
    onDecryptSensitive: (String) -> String?,
    onUndoFileBatch: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current
    val context = LocalContext.current
    val haptics = LocalSokamiHaptics.current
    val reducedMotion = LocalReducedMotion.current

    var selectedStepId by remember(sheetKey) { mutableStateOf<String?>(null) }
    val singleStep = steps.singleOrNull()
    val activeDetailStep = singleStep ?: selectedStepId?.let { id -> steps.firstOrNull { it.id == id } }
    val sheetBodyMaxHeight = (LocalConfiguration.current.screenHeightDp.dp * 0.58f).coerceIn(180.dp, 480.dp)

    SokamiModalBottomSheet(onDismissRequest = onDismiss) {
        BackHandler(enabled = activeDetailStep != null && steps.size >= 2) {
            selectedStepId = null
        }
        AnimatedContent(
            targetState = activeDetailStep?.id,
            transitionSpec = {
                when {
                    reducedMotion -> fadeIn() togetherWith fadeOut()
                    targetState != null && initialState == null ->
                        (slideInHorizontally { it / 5 } + fadeIn()) togetherWith (slideOutHorizontally { -it / 6 } + fadeOut())
                    targetState == null && initialState != null ->
                        (slideInHorizontally { -it / 5 } + fadeIn()) togetherWith (slideOutHorizontally { it / 6 } + fadeOut())
                    else -> fadeIn() togetherWith fadeOut()
                }
            },
            label = "traceInspectorSheetPage",
        ) { targetStepId ->
            val detailStep = if (targetStepId != null) {
                steps.firstOrNull { it.id == targetStepId } ?: singleStep
            } else {
                null
            }

            if (detailStep == null) {
                // Multi-step Overview: official MD3E 1.6 SegmentedListItem stack
                val durText = formatCompactDuration(totalDurationMs)
                val subtitle = buildString {
                    append(stringResource(R.string.chat_trace_sheet_steps_fmt, steps.size))
                    if (durText.isNotEmpty()) append(" · $durText")
                }

                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(bottom = 20.dp),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 16.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            Text(
                                text = stringResource(R.string.chat_trace_sheet_title),
                                style = MaterialTheme.typography.titleLarge,
                                fontWeight = FontWeight.SemiBold,
                            )
                            Text(
                                text = subtitle,
                                style = MaterialTheme.typography.bodySmall.tabularNums(),
                                color = cs.onSurfaceVariant,
                            )
                        }
                        if (errorCount > 0) {
                            SokamiStatusPill(
                                label = stringResource(R.string.chat_trace_error_count, errorCount),
                                accentColor = semantic.danger,
                                containerColor = semantic.dangerBg,
                                showDot = true,
                            )
                        }
                    }

                    LazyColumn(
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(max = sheetBodyMaxHeight),
                        contentPadding = PaddingValues(horizontal = 16.dp, vertical = 2.dp),
                        verticalArrangement = Arrangement.spacedBy(2.dp),
                    ) {
                        itemsIndexed(steps, key = { _, s -> s.id }) { idx, step ->
                            TraceOverviewSegmentedRow(
                                step = step,
                                index = idx,
                                count = steps.size,
                                onSelect = { selectedStepId = step.id },
                            )
                        }
                    }
                }
            } else {
                // Full-width Step Detail View
                TraceStepDetailPage(
                    step = detailStep,
                    canNavigateBack = steps.size >= 2,
                    markdownScale = markdownScale,
                    showSensitivePlaintext = showSensitivePlaintext,
                    onDecryptSensitive = onDecryptSensitive,
                    onUndoFileBatch = onUndoFileBatch,
                    onBack = { selectedStepId = null },
                    onCopyText = { text ->
                        haptics.confirm()
                        copyToClipboard(context, "sokami_trace", text)
                    },
                )
            }
        }
    }
}

@Composable
private fun TraceOverviewSegmentedRow(
    step: TraceSheetStep,
    index: Int,
    count: Int,
    onSelect: () -> Unit,
) {
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current

    when (step) {
        is TraceSheetStep.Thinking -> {
            val durLabel = when {
                step.isRunning -> stringResource(R.string.chat_thinking_in_progress)
                step.block.durationMs != null && step.block.durationMs!! < 1_000L -> "<1s"
                step.block.durationMs != null -> formatCompactDuration(step.block.durationMs!!).ifEmpty { "<1s" }
                else -> null
            }
            val snippet = when {
                step.block.redacted -> stringResource(R.string.chat_thinking_redacted)
                step.block.text.isNotBlank() -> step.block.text.trim().replace('\n', ' ').take(72)
                else -> null
            }
            val clickable = !step.block.redacted && step.block.text.isNotBlank()
            SokamiSegmentedRow(
                index = index,
                count = count,
                headline = stringResource(R.string.chat_trace_thinking_step_title),
                supporting = snippet,
                supportingMaxLines = 1,
                leadingIcon = SokamiIcons.Brain,
                leadingBadgeShape = SokamiShapes.SunnyBadge,
                leadingBadgeColor = cs.tertiaryContainer,
                leadingTint = cs.onTertiaryContainer,
                leadingContent = if (step.isRunning) {
                    {
                        Box(
                            modifier = Modifier
                                .size(40.dp)
                                .clip(SokamiShapes.SunnyBadge)
                                .background(cs.tertiaryContainer),
                            contentAlignment = Alignment.Center,
                        ) {
                            SokamiCircularWavyProgress(size = 18.dp, color = cs.onTertiaryContainer)
                        }
                    }
                } else {
                    null
                },
                trailing = {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        if (!durLabel.isNullOrBlank()) {
                            SokamiStatusPill(
                                label = durLabel,
                                accentColor = if (step.isRunning) cs.onTertiaryContainer else cs.onSurfaceVariant,
                                containerColor = if (step.isRunning) cs.tertiaryContainer else cs.surfaceContainerHigh,
                                showDot = step.isRunning,
                            )
                        }
                        if (clickable) {
                            Icon(
                                imageVector = SokamiIcons.ChevronRight,
                                contentDescription = null,
                                tint = cs.onSurfaceVariant,
                                modifier = Modifier.size(16.dp),
                            )
                        }
                    }
                },
                onClick = if (clickable) onSelect else null,
            )
        }
        is TraceSheetStep.Tool -> {
            val tool = step.tool
            val badgeShape = if (step.isError) SokamiShapes.DangerBadge else SokamiShapes.toolShape(tool.toolName)
            val badgeBg = when {
                step.isError -> semantic.dangerBg
                step.isRunning -> cs.secondaryContainer
                else -> cs.primaryContainer
            }
            val badgeFg = when {
                step.isError -> semantic.danger
                step.isRunning -> cs.onSecondaryContainer
                else -> cs.onPrimaryContainer
            }
            val statusText = toolStatusLabel(tool)
            SokamiSegmentedRow(
                index = index,
                count = count,
                headline = tool.toolName,
                supporting = summarizeToolPreview(tool),
                supportingMaxLines = 1,
                leadingIcon = if (step.isError) SokamiIcons.Warning else toolSemanticIcon(tool.toolName),
                leadingBadgeShape = badgeShape,
                leadingBadgeColor = badgeBg,
                leadingTint = badgeFg,
                leadingContent = if (step.isRunning) {
                    {
                        Box(
                            modifier = Modifier
                                .size(40.dp)
                                .clip(badgeShape)
                                .background(badgeBg),
                            contentAlignment = Alignment.Center,
                        ) {
                            SokamiCircularWavyProgress(size = 18.dp, color = cs.primary)
                        }
                    }
                } else {
                    null
                },
                trailing = {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        SokamiStatusPill(
                            label = statusText,
                            accentColor = when {
                                step.isError -> semantic.danger
                                step.isRunning -> cs.primary
                                else -> cs.onSurfaceVariant
                            },
                            containerColor = when {
                                step.isError -> semantic.dangerBg
                                step.isRunning -> cs.secondaryContainer
                                else -> cs.surfaceContainerHigh
                            },
                            showDot = step.isRunning || step.isError,
                        )
                        Icon(
                            imageVector = SokamiIcons.ChevronRight,
                            contentDescription = null,
                            tint = cs.onSurfaceVariant,
                            modifier = Modifier.size(16.dp),
                        )
                    }
                },
                onClick = onSelect,
            )
        }
        is TraceSheetStep.ExecutorActivity -> {
            val exec = step.item
            SokamiSegmentedRow(
                index = index,
                count = count,
                headline = "${exec.executorName} · ${exec.title}",
                supporting = stringResource(executorStatusLabel(exec.status)),
                supportingMaxLines = 1,
                leadingIcon = if (step.isError) SokamiIcons.Warning else SokamiIcons.Terminal,
                leadingBadgeShape = if (step.isError) SokamiShapes.DangerBadge else SokamiShapes.DeviceToolBadge,
                leadingBadgeColor = if (step.isError) semantic.dangerBg else cs.secondaryContainer,
                leadingTint = if (step.isError) semantic.danger else cs.onSecondaryContainer,
                trailing = {
                    Icon(
                        imageVector = SokamiIcons.ChevronRight,
                        contentDescription = null,
                        tint = cs.onSurfaceVariant,
                        modifier = Modifier.size(16.dp),
                    )
                },
                onClick = onSelect,
            )
        }
    }
}

@Composable
private fun TraceStepDetailPage(
    step: TraceSheetStep,
    canNavigateBack: Boolean,
    markdownScale: Float,
    showSensitivePlaintext: Boolean,
    onDecryptSensitive: (String) -> String?,
    onUndoFileBatch: (String) -> Unit,
    onBack: () -> Unit,
    onCopyText: (String) -> Unit,
) {
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current

    val headerTitle = when (step) {
        is TraceSheetStep.Thinking -> stringResource(R.string.chat_trace_thinking_step_title)
        is TraceSheetStep.Tool -> step.tool.toolName
        is TraceSheetStep.ExecutorActivity -> "${step.item.executorName} · ${step.item.title}"
    }
    val headerSubtitle = when (step) {
        is TraceSheetStep.Thinking -> when {
            step.isRunning -> stringResource(R.string.chat_thinking_in_progress)
            step.block.durationMs != null && step.block.durationMs!! < 1_000L -> stringResource(R.string.chat_thinking_under_second)
            step.block.durationMs != null -> stringResource(R.string.chat_thinking_sec_fmt, (step.block.durationMs!! / 1_000L).toInt().coerceAtLeast(1))
            else -> null
        }
        is TraceSheetStep.Tool -> toolStatusLabel(step.tool)
        is TraceSheetStep.ExecutorActivity -> stringResource(executorStatusLabel(step.item.status))
    }
    val copyableText: String? = remember(step) {
        when (step) {
            is TraceSheetStep.Thinking -> step.block.text.takeIf { !step.block.redacted && it.isNotBlank() }
            is TraceSheetStep.Tool -> {
                if (step.tool.sensitive != null) {
                    null
                } else {
                    (step.tool.outputText ?: step.tool.outputPreview ?: step.tool.argumentsJson)
                        .takeIf { it.isNotBlank() && it.trim() != "{}" }
                }
            }
            is TraceSheetStep.ExecutorActivity -> step.item.output?.takeIf { it.isNotBlank() }
        }
    }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(bottom = 18.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            if (canNavigateBack) {
                SokamiTonalIconButton(
                    onClick = onBack,
                ) {
                    Icon(
                        imageVector = SokamiIcons.ArrowBack,
                        contentDescription = stringResource(R.string.chat_trace_sheet_back),
                        modifier = Modifier.size(18.dp),
                    )
                }
            } else {
                when (step) {
                    is TraceSheetStep.Thinking -> SokamiShapeBadge(
                        icon = SokamiIcons.Brain,
                        shape = SokamiShapes.SunnyBadge,
                        containerColor = cs.tertiaryContainer,
                        contentColor = cs.onTertiaryContainer,
                        size = 38.dp,
                        iconSize = 18.dp,
                    )
                    is TraceSheetStep.Tool -> SokamiShapeBadge(
                        icon = if (step.isError) SokamiIcons.Warning else toolSemanticIcon(step.tool.toolName),
                        shape = if (step.isError) SokamiShapes.DangerBadge else SokamiShapes.toolShape(step.tool.toolName),
                        containerColor = if (step.isError) semantic.dangerBg else cs.primaryContainer,
                        contentColor = if (step.isError) semantic.danger else cs.onPrimaryContainer,
                        size = 38.dp,
                        iconSize = 18.dp,
                    )
                    is TraceSheetStep.ExecutorActivity -> SokamiShapeBadge(
                        icon = if (step.isError) SokamiIcons.Warning else SokamiIcons.Terminal,
                        shape = if (step.isError) SokamiShapes.DangerBadge else SokamiShapes.DeviceToolBadge,
                        containerColor = if (step.isError) semantic.dangerBg else cs.secondaryContainer,
                        contentColor = if (step.isError) semantic.danger else cs.onSecondaryContainer,
                        size = 38.dp,
                        iconSize = 18.dp,
                    )
                }
            }

            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
                Text(
                    text = headerTitle,
                    style = MaterialTheme.typography.titleMedium,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (!headerSubtitle.isNullOrBlank()) {
                    Text(
                        text = headerSubtitle,
                        style = MaterialTheme.typography.labelSmall.tabularNums(),
                        color = if (step.isError) semantic.danger else cs.onSurfaceVariant,
                        maxLines = 1,
                    )
                }
            }

            if (copyableText != null) {
                var copied by remember(step.id) { mutableStateOf(false) }
                val reducedMotion = LocalReducedMotion.current
                LaunchedEffect(copied) {
                    if (copied) {
                        delay(2_000L)
                        copied = false
                    }
                }
                SokamiIconButton(
                    onClick = {
                        onCopyText(copyableText)
                        copied = true
                    },
                    hapticClick = false,
                ) {
                    AnimatedContent(
                        targetState = copied,
                        transitionSpec = {
                            (fadeIn(SokamiMotion.quickFloat(reducedMotion)) + scaleIn(initialScale = 0.8f)) togetherWith
                                fadeOut(SokamiMotion.quickFloat(reducedMotion))
                        },
                        label = "traceCopyIcon",
                    ) { isCopied ->
                        Icon(
                            imageVector = if (isCopied) SokamiIcons.Check else SokamiIcons.Copy,
                            contentDescription = stringResource(R.string.action_copy),
                            tint = if (isCopied) semantic.success else cs.onSurfaceVariant,
                            modifier = Modifier.size(18.dp),
                        )
                    }
                }
            }
        }

        val detailBodyMaxHeight = (LocalConfiguration.current.screenHeightDp.dp * 0.58f).coerceIn(180.dp, 480.dp)
        val detailScroll = rememberScrollState()
        val liveThinkingLen = if (step is TraceSheetStep.Thinking && step.isRunning) step.block.text.length else -1
        LaunchedEffect(liveThinkingLen) {
            if (liveThinkingLen > 0 && detailScroll.maxValue > 0 && (detailScroll.maxValue - detailScroll.value) < 160) {
                detailScroll.scrollTo(detailScroll.maxValue)
            }
        }
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(max = detailBodyMaxHeight)
                .verticalScroll(detailScroll)
                .padding(horizontal = 16.dp, vertical = 4.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            when (step) {
                is TraceSheetStep.Thinking -> {
                    if (step.block.redacted) {
                        Text(
                            text = stringResource(R.string.chat_thinking_redacted),
                            style = MaterialTheme.typography.bodyMedium,
                            color = cs.onSurfaceVariant,
                        )
                    } else {
                        SelectionContainer {
                            SokamiMarkdown(
                                text = step.block.text,
                                scale = markdownScale,
                                color = cs.onSurface,
                                modifier = Modifier.fillMaxWidth(),
                            )
                        }
                    }
                }
                is TraceSheetStep.Tool -> {
                    val tool = step.tool
                    tool.guardianAudit?.let { GuardianReviewCard(it) }
                    val sens = tool.sensitive
                    if (sens != null) {
                        SensitiveRevealCard(
                            itemId = tool.id,
                            sensitive = sens,
                            showSensitivePlaintext = showSensitivePlaintext,
                            onDecryptSensitive = onDecryptSensitive,
                        )
                    }
                    if (step.fileBatch != null) {
                        FileBatchInlineCard(
                            batch = step.fileBatch,
                            onUndo = { onUndoFileBatch(step.fileBatch.id) },
                        )
                    }
                    val parsedArgs = remember(tool.argumentsJson) {
                        runCatching { lenientJson.parseToJsonElement(tool.argumentsJson) }.getOrNull()
                    }
                    if (parsedArgs != null && tool.argumentsJson.trim() != "{}") {
                        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            Text(
                                text = stringResource(R.string.tool_args_label),
                                style = MaterialTheme.typography.labelMedium,
                                color = cs.onSurfaceVariant,
                            )
                            JsonTreeView(element = parsedArgs)
                        }
                    }
                    val outText = tool.outputText ?: tool.outputPreview
                    if (!outText.isNullOrBlank() && sens == null) {
                        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            Text(
                                text = stringResource(R.string.tool_output_label),
                                style = MaterialTheme.typography.labelMedium,
                                color = cs.onSurfaceVariant,
                            )
                            Surface(
                                shape = RoundedCornerShape(16.dp),
                                color = semantic.codeBg,
                                border = BorderStroke(if (semantic.isDark) 1.dp else 0.75.dp, semantic.border),
                                modifier = Modifier.fillMaxWidth(),
                            ) {
                                SelectionContainer {
                                    Text(
                                        text = outText.take(6_000),
                                        style = MaterialTheme.typography.bodySmall.copy(
                                            fontFamily = SokamiMonoFontFamily,
                                            lineHeight = 19.sp,
                                        ),
                                        color = cs.onSurface,
                                        modifier = Modifier.padding(14.dp),
                                    )
                                }
                            }
                            if (tool.truncated) {
                                Text(
                                    text = stringResource(R.string.tool_truncated),
                                    style = MaterialTheme.typography.labelSmall,
                                    color = semantic.warning,
                                )
                            }
                        }
                    }
                }
                is TraceSheetStep.ExecutorActivity -> {
                    val exec = step.item
                    exec.diffs.forEach { d ->
                        val patch = d.patch?.takeIf { it.isNotBlank() } ?: buildString {
                            d.oldText?.lines()?.forEach { appendLine("-$it") }
                            d.newText?.lines()?.forEach { appendLine("+$it") }
                        }
                        if (patch.isNotBlank()) {
                            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                Text(
                                    text = d.path,
                                    style = MaterialTheme.typography.labelSmall.copy(fontFamily = SokamiMonoFontFamily),
                                    color = cs.primary,
                                )
                                UnifiedDiffView(diff = patch)
                            }
                        }
                    }
                    val execOut = exec.output
                    if (!execOut.isNullOrBlank()) {
                        Surface(
                            shape = RoundedCornerShape(16.dp),
                            color = semantic.codeBg,
                            border = BorderStroke(if (semantic.isDark) 1.dp else 0.75.dp, semantic.border),
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            SelectionContainer {
                                Text(
                                    text = execOut.take(6_000),
                                    style = MaterialTheme.typography.bodySmall.copy(
                                        fontFamily = SokamiMonoFontFamily,
                                        lineHeight = 19.sp,
                                    ),
                                    color = cs.onSurface,
                                    modifier = Modifier.padding(14.dp),
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

