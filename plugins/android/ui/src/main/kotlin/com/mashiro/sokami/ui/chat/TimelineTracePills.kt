package com.mashiro.sokami.ui.chat

import android.graphics.BitmapFactory
import android.util.Base64
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.animation.shrinkVertically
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
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.CompositingStrategy
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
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
import com.mashiro.sokami.ui.theme.LocalSokamiColors
import com.mashiro.sokami.ui.theme.LocalSokamiHaptics
import com.mashiro.sokami.ui.theme.SokamiMonoFontFamily
import com.mashiro.sokami.ui.theme.SyncDialogSystemBars
import com.mashiro.sokami.ui.theme.tabularNums
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import java.text.NumberFormat
import java.util.Locale

private val HUMAN_ARG_KEYS = listOf("path", "file_path", "filePath", "command", "cmd", "query", "pattern", "url", "package", "packageName", "app", "title")

internal fun extractHumanToolArgHint(argumentsJson: String): String? {
    val trimmed = argumentsJson.trim()
    if (trimmed.isEmpty() || trimmed == "{}") return null
    val obj = runCatching { lenientJson.parseToJsonElement(trimmed) as? JsonObject }.getOrNull() ?: return null
    for (k in HUMAN_ARG_KEYS) {
        val prim = obj[k] as? JsonPrimitive ?: continue
        val v = prim.content.trim()
        if (v.isNotEmpty()) {
            val compact = if (k.contains("path", ignoreCase = true) && v.length > 32) {
                v.substringAfterLast('/').substringAfterLast('\\').ifEmpty { v.takeLast(32) }
            } else {
                v.replace('\n', ' ')
            }
            return compact.take(44)
        }
    }
    return null
}


internal fun formatCompactDuration(ms: Long): String {
    if (ms < 1_000L) return ""
    val sec = (ms / 1_000L).toInt()
    return if (sec < 60) "${sec}s" else "${sec / 60}m ${sec % 60}s"
}

internal fun toolSemanticIcon(toolName: String): ImageVector {
    val n = toolName.lowercase(Locale.US)
    return when {
        n in SEARCH_TOOLS || n.contains("search") -> SokamiIcons.Search
        n in READ_EXACT_TOOLS || n in EDIT_TOOLS || n.contains("file") || n.contains("workspace") -> SokamiIcons.Folder
        n in SHELL_TOOLS || n.contains("shell") || n.contains("cmd") -> SokamiIcons.Terminal
        n.contains("web") || n.contains("http") || n.contains("fetch") -> SokamiIcons.Globe
        n.contains("device") || n.contains("battery") || n.contains("screen") || n.contains("phone") -> SokamiIcons.Phone
        else -> SokamiIcons.Code
    }
}

internal fun summarizeToolPreview(tool: ConversationItem.ToolCall): String? {
    val rawOut = (tool.outputText ?: tool.outputPreview)?.trim()
    if (!rawOut.isNullOrBlank() && tool.sensitive == null) {
        val firstLine = rawOut.lineSequence().firstOrNull { it.isNotBlank() }?.trim()
        if (!firstLine.isNullOrBlank()) return firstLine.take(72)
    }
    extractHumanToolArgHint(tool.argumentsJson)?.let { return it }
    val rawArgs = tool.argumentsJson.trim()
    if (rawArgs.isNotBlank() && rawArgs != "{}") {
        return rawArgs.replace('\n', ' ').take(72)
    }
    return null
}

@Composable
internal fun toolStatusLabel(tool: ConversationItem.ToolCall): String = when {
    tool.phase == ToolCallPhase.AWAITING_APPROVAL -> stringResource(R.string.tool_phase_approval)
    tool.phase == ToolCallPhase.GUARDIAN_REVIEWING -> stringResource(R.string.tool_phase_guardian)
    tool.status == ToolCallStatus.RUNNING -> stringResource(R.string.tool_status_running)
    tool.status == ToolCallStatus.ERROR -> stringResource(R.string.tool_status_error)
    tool.status == ToolCallStatus.DENIED -> stringResource(R.string.tool_status_denied)
    tool.status == ToolCallStatus.INTERRUPTED -> stringResource(R.string.tool_status_interrupted)
    tool.durationMs != null && tool.durationMs!! > 0L -> "${tool.durationMs}ms"
    else -> stringResource(R.string.tool_status_completed)
}

@Composable
internal fun traceSummaryTitle(summary: TraceSummary): String {
    val parts = buildList {
        if (summary.thinkingCount > 0) add(stringResource(R.string.chat_trace_part_thinking, summary.thinkingCount))
        if (summary.shellCount > 0) add(stringResource(R.string.chat_trace_part_shell, summary.shellCount))
        if (summary.editCount > 0) add(stringResource(R.string.chat_trace_part_edit, summary.editCount))
        if (summary.readCount > 0) add(stringResource(R.string.chat_trace_part_read, summary.readCount))
        if (summary.searchCount > 0) add(stringResource(R.string.chat_trace_part_search, summary.searchCount))
        if (summary.otherToolCount > 0) add(stringResource(R.string.chat_trace_part_other, summary.otherToolCount))
    }
    return stringResource(R.string.chat_trace_summary_prefix, parts.joinToString(" · "))
}

/**
 * Smooth bottom-anchored 3-line live thinking preview window with top alpha dissolve
 * so streaming CJK/English reasoning always exposes the latest tail tokens cleanly.
 */
@Composable
private fun LiveThinkingWhisper(
    text: String,
    onInspect: () -> Unit,
) {
    val cs = MaterialTheme.colorScheme
    val scrollState = rememberScrollState()
    val tailText = remember(text) { text.trim().takeLast(600) }
    val whisperLineHeight = 18.sp
    val maxWhisperHeight = with(LocalDensity.current) { (whisperLineHeight * 3.25f).toDp() }
    LaunchedEffect(tailText.length) {
        scrollState.scrollTo(scrollState.maxValue)
    }
    Box(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(max = maxWhisperHeight)
            .clip(RoundedCornerShape(10.dp))
            .clickable(onClick = onInspect)
            .graphicsLayer(compositingStrategy = CompositingStrategy.Offscreen)
            .drawWithContent {
                drawContent()
                if (scrollState.canScrollBackward) {
                    drawRect(
                        brush = Brush.verticalGradient(
                            0f to Color.Transparent,
                            0.35f to Color.Black,
                        ),
                        blendMode = BlendMode.DstIn,
                    )
                }
            },
    ) {
        Text(
            text = tailText,
            style = MaterialTheme.typography.bodySmall.copy(lineHeight = whisperLineHeight),
            color = cs.onSurfaceVariant.copy(alpha = 0.74f),
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(scrollState, enabled = false)
                .padding(horizontal = 4.dp, vertical = 2.dp),
        )
    }
}

/**
 * Single sleek MD3E 1.6 morphing pill for a grouped Trace segment:
 * - Zero nested vertical bars and zero bulky inline cards in the chat stream
 * - While running, dynamically announces the active tool (`正在调用 device_info…`) or live thinking timer
 * - Tapping opens [TraceInspectorBottomSheet] with official `SegmentedListItem` steps + full-width detail view
 */
@Composable
internal fun TraceSegmentPill(
    segment: TimelineSegment.Trace,
    batchById: Map<String, FileOpBatch>,
    showSensitivePlaintext: Boolean,
    onDecryptSensitive: (String) -> String?,
    onUndoFileBatch: (String) -> Unit,
    onInspect: () -> Unit,
) {
    val steps = remember(segment.entries, segment.turnRunning, batchById) {
        flattenTraceSteps(segment.entries, segment.turnRunning, batchById)
    }
    if (steps.isEmpty()) return

    // Single-step traces reuse their focused single pill directly (no double wrapper!)
    if (steps.size == 1) {
        when (val only = steps.first()) {
            is TraceSheetStep.Thinking -> ThinkingTracePill(
                block = only.block,
                startedAt = only.startedAt,
                isLive = only.isRunning,
                onInspect = onInspect,
            )
            is TraceSheetStep.Tool -> ToolTracePill(
                tool = only.tool,
                fileBatch = only.fileBatch,
                showSensitivePlaintext = showSensitivePlaintext,
                onDecryptSensitive = onDecryptSensitive,
                onUndoFileBatch = onUndoFileBatch,
                onInspect = onInspect,
            )
            is TraceSheetStep.ExecutorActivity -> ExecutorActivityPill(
                item = only.item,
                onInspect = onInspect,
            )
        }
        return
    }

    val cs = MaterialTheme.colorScheme
    val activeTool = steps.lastOrNull { it is TraceSheetStep.Tool && it.isRunning } as? TraceSheetStep.Tool
    val activeThinking = steps.lastOrNull { it is TraceSheetStep.Thinking && it.isRunning } as? TraceSheetStep.Thinking
    val hasErrors = segment.summary.errorCount > 0
    val isRunning = segment.summary.hasRunning

    var liveElapsedSec by remember(activeThinking?.id, activeThinking?.startedAt) {
        mutableLongStateOf(
            if (activeThinking != null) ((System.currentTimeMillis() - activeThinking.startedAt).coerceAtLeast(0L)) / 1000L else 0L,
        )
    }
    LaunchedEffect(activeThinking?.id, activeThinking?.isRunning) {
        if (activeThinking != null && activeThinking.isRunning) {
            while (true) {
                liveElapsedSec = ((System.currentTimeMillis() - activeThinking.startedAt).coerceAtLeast(0L)) / 1000L
                delay(500L)
            }
        }
    }

    val title = when {
        activeTool != null -> stringResource(R.string.chat_trace_running_tool_fmt, activeTool.tool.toolName)
        activeThinking != null && liveElapsedSec > 0 -> stringResource(R.string.chat_thinking_live_fmt, liveElapsedSec.toInt())
        activeThinking != null -> stringResource(R.string.chat_thinking_in_progress)
        else -> traceSummaryTitle(segment.summary)
    }
    val durText = formatCompactDuration(segment.summary.totalDurationMs)
    val metaText = when {
        isRunning -> null
        hasErrors && durText.isNotEmpty() -> "${stringResource(R.string.chat_trace_error_count, segment.summary.errorCount)} · $durText"
        hasErrors -> stringResource(R.string.chat_trace_error_count, segment.summary.errorCount)
        durText.isNotEmpty() -> durText
        else -> null
    }
    val pillIcon = if (segment.summary.thinkingCount > 0 && segment.summary.totalSteps == segment.summary.thinkingCount) {
        SokamiIcons.Brain
    } else {
        SokamiIcons.Sparkle
    }

    // Surface actionable Undo batches & Keystore sensitive cards directly without hiding them behind the sheet
    val actionableBatches = remember(steps) {
        steps.filterIsInstance<TraceSheetStep.Tool>().mapNotNull { it.fileBatch }.distinctBy { it.id }
    }
    val sensitiveTools = remember(steps) {
        steps.filterIsInstance<TraceSheetStep.Tool>().map { it.tool }.filter { it.sensitive != null }
    }

    Column(
        modifier = Modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        SokamiTracePill(
            title = title,
            meta = metaText,
            running = isRunning,
            isError = hasErrors,
            leadingIcon = pillIcon,
            onClick = onInspect,
        )
        AnimatedVisibility(
            visible = activeThinking != null && activeThinking.block.text.isNotBlank(),
            enter = expandVertically() + fadeIn(),
            exit = shrinkVertically() + fadeOut(),
        ) {
            activeThinking?.let { live ->
                if (live.block.text.isNotBlank()) {
                    LiveThinkingWhisper(
                        text = live.block.text,
                        onInspect = onInspect,
                    )
                }
            }
        }
        sensitiveTools.forEach { t ->
            t.sensitive?.let { sens ->
                SensitiveRevealCard(
                    itemId = t.id,
                    sensitive = sens,
                    showSensitivePlaintext = showSensitivePlaintext,
                    onDecryptSensitive = onDecryptSensitive,
                )
            }
        }
        actionableBatches.forEach { batch ->
            FileBatchInlineCard(batch = batch, onUndo = { onUndoFileBatch(batch.id) })
        }
    }
}

/**
 * Compact MD3E 1.6 pill for a single Thinking block:
 * - While streaming: morphing tonal pill with wavy spinner + 3-line plain whisper preview (zero boxes/bars)
 * - Once settled: quiet morphing capsule (`思考了 1 秒 ›`), tapping opens full-width Markdown in `ModalBottomSheet`
 */
@Composable
internal fun ThinkingTracePill(
    block: AssistantBlock.Thinking,
    startedAt: Long,
    isLive: Boolean,
    onInspect: () -> Unit,
) {
    val cs = MaterialTheme.colorScheme
    if (block.redacted) {
        SokamiTracePill(
            title = stringResource(R.string.chat_thinking_redacted),
            leadingIcon = SokamiIcons.Brain,
            onClick = null,
        )
        return
    }
    if (!isLive && block.text.isBlank()) return

    var elapsedSec by remember(startedAt, block.durationMs) {
        mutableLongStateOf(((block.durationMs ?: (System.currentTimeMillis() - startedAt)).coerceAtLeast(0L)) / 1000L)
    }
    LaunchedEffect(isLive, startedAt, block.durationMs) {
        if (isLive) {
            while (true) {
                elapsedSec = ((System.currentTimeMillis() - startedAt).coerceAtLeast(0L)) / 1000L
                delay(500L)
            }
        } else if (block.durationMs != null) {
            elapsedSec = (block.durationMs!! / 1000L).coerceAtLeast(0L)
        }
    }

    val title = when {
        isLive && elapsedSec > 0 -> stringResource(R.string.chat_thinking_live_fmt, elapsedSec.toInt())
        isLive -> stringResource(R.string.chat_thinking_in_progress)
        block.durationMs != null && block.durationMs!! < 1_000L -> stringResource(R.string.chat_thinking_under_second)
        elapsedSec >= 1L -> stringResource(R.string.chat_thinking_sec_fmt, elapsedSec.toInt())
        else -> stringResource(R.string.thinking_label)
    }

    Column(
        modifier = Modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        SokamiTracePill(
            title = title,
            running = isLive,
            leadingIcon = SokamiIcons.Brain,
            onClick = if (block.text.isNotBlank()) onInspect else null,
        )
        AnimatedVisibility(
            visible = isLive && block.text.isNotBlank(),
            enter = expandVertically() + fadeIn(),
            exit = shrinkVertically() + fadeOut(),
        ) {
            LiveThinkingWhisper(
                text = block.text,
                onInspect = onInspect,
            )
        }
    }
}

/**
 * Compact MD3E 1.6 pill for a standalone Tool call (opens full-width inspector sheet on tap),
 * keeping Keystore tap-to-reveal & 1-tap File Batch Undo immediately actionable in chat.
 */
@Composable
internal fun ToolTracePill(
    tool: ConversationItem.ToolCall,
    fileBatch: FileOpBatch?,
    showSensitivePlaintext: Boolean,
    onDecryptSensitive: (String) -> String?,
    onUndoFileBatch: (String) -> Unit,
    onInspect: () -> Unit,
) {
    val isRunning = tool.status == ToolCallStatus.RUNNING
    val isError = tool.status == ToolCallStatus.ERROR || tool.status == ToolCallStatus.DENIED
    val statusMeta = when {
        tool.phase == ToolCallPhase.AWAITING_APPROVAL -> stringResource(R.string.tool_phase_approval)
        tool.phase == ToolCallPhase.GUARDIAN_REVIEWING -> stringResource(R.string.tool_phase_guardian)
        isRunning -> null
        tool.status == ToolCallStatus.ERROR -> stringResource(R.string.tool_status_error)
        tool.status == ToolCallStatus.DENIED -> stringResource(R.string.tool_status_denied)
        tool.status == ToolCallStatus.INTERRUPTED -> stringResource(R.string.tool_status_interrupted)
        tool.durationMs != null && tool.durationMs!! > 0L -> "${tool.durationMs}ms"
        else -> null
    }
    val argHint = remember(tool.argumentsJson) { extractHumanToolArgHint(tool.argumentsJson) }
    val title = when {
        isRunning && argHint != null -> "${stringResource(R.string.chat_trace_running_tool_fmt, tool.toolName)} · $argHint"
        isRunning -> stringResource(R.string.chat_trace_running_tool_fmt, tool.toolName)
        argHint != null -> "${tool.toolName} · $argHint"
        else -> tool.toolName
    }

    Column(
        modifier = Modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        SokamiTracePill(
            title = title,
            meta = statusMeta,
            running = isRunning,
            isError = isError,
            leadingIcon = toolSemanticIcon(tool.toolName),
            onClick = onInspect,
        )
        tool.sensitive?.let { sens ->
            SensitiveRevealCard(
                itemId = tool.id,
                sensitive = sens,
                showSensitivePlaintext = showSensitivePlaintext,
                onDecryptSensitive = onDecryptSensitive,
            )
        }
        if (fileBatch != null) {
            FileBatchInlineCard(batch = fileBatch, onUndo = { onUndoFileBatch(fileBatch.id) })
        }
    }
}

@Composable
internal fun SensitiveRevealCard(
    itemId: String,
    sensitive: SensitiveMeta,
    showSensitivePlaintext: Boolean,
    onDecryptSensitive: (String) -> String?,
) {
    val cs = MaterialTheme.colorScheme
    val haptics = LocalSokamiHaptics.current
    var wantRevealed by remember(itemId, showSensitivePlaintext) {
        mutableStateOf(showSensitivePlaintext && !sensitive.unreadable)
    }
    var revealedPlaintext by remember(itemId, showSensitivePlaintext) { mutableStateOf<String?>(null) }

    LaunchedEffect(itemId, wantRevealed, sensitive.encryptedPayload, sensitive.unreadable) {
        if (!wantRevealed || sensitive.unreadable) {
            revealedPlaintext = null
        } else {
            revealedPlaintext = withContext(Dispatchers.IO) {
                onDecryptSensitive(sensitive.encryptedPayload)
            }
        }
    }

    Surface(
        onClick = {
            if (sensitive.unreadable) {
                haptics.reject()
                return@Surface
            }
            haptics.click()
            wantRevealed = !wantRevealed
        },
        shape = RoundedCornerShape(16.dp),
        color = cs.surfaceContainerHigh,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Icon(
                    imageVector = if (revealedPlaintext != null) SokamiIcons.EyeOff else SokamiIcons.Lock,
                    contentDescription = null,
                    tint = cs.primary,
                    modifier = Modifier.size(15.dp),
                )
                Text(
                    text = stringResource(R.string.sensitive_masked_title, sensitive.placeholderLabel),
                    style = MaterialTheme.typography.labelMedium,
                    fontWeight = FontWeight.SemiBold,
                )
            }
            Text(
                text = when {
                    sensitive.unreadable -> stringResource(R.string.sensitive_unreadable)
                    revealedPlaintext != null -> stringResource(R.string.sensitive_hide_hint)
                    else -> stringResource(R.string.sensitive_masked_hint)
                },
                style = MaterialTheme.typography.labelSmall,
                color = cs.onSurfaceVariant,
            )
            AnimatedVisibility(
                visible = revealedPlaintext != null,
                enter = expandVertically() + fadeIn(),
                exit = shrinkVertically() + fadeOut(),
            ) {
                revealedPlaintext?.let { plain ->
                    SelectionContainer {
                        Text(
                            text = plain,
                            style = MaterialTheme.typography.bodySmall.copy(fontFamily = SokamiMonoFontFamily),
                            color = cs.onSurface,
                            modifier = Modifier.padding(top = 4.dp),
                        )
                    }
                }
            }
        }
    }
}

@Composable
internal fun FileBatchInlineCard(
    batch: FileOpBatch,
    onUndo: () -> Unit,
) {
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current
    Surface(
        shape = RoundedCornerShape(16.dp),
        color = cs.surfaceContainerLow,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 14.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Text(
                text = "${batch.summary} (${stringResource(R.string.file_batch_items_count, batch.records.size)})",
                style = MaterialTheme.typography.bodySmall,
                color = cs.onSurfaceVariant,
                modifier = Modifier.weight(1f),
            )
            AnimatedContent(
                targetState = batch.rolledBackAt != null,
                transitionSpec = { fadeIn() togetherWith fadeOut() },
                label = "fileBatchUndoState",
            ) { rolledBack ->
                if (rolledBack) {
                    Text(
                        text = stringResource(R.string.file_batch_undone),
                        style = MaterialTheme.typography.labelMedium,
                        color = semantic.success,
                    )
                } else {
                    SokamiTonalButton(
                        onClick = onUndo,
                        contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                    ) {
                        Icon(SokamiIcons.Undo, contentDescription = null, modifier = Modifier.size(15.dp))
                        Spacer(Modifier.width(4.dp))
                        Text(stringResource(R.string.file_batch_undo_all), style = MaterialTheme.typography.labelMedium)
                    }
                }
            }
        }
    }
}

