package com.mashiro.sokami.ui.chat

import android.graphics.BitmapFactory
import android.util.Base64
import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.VectorConverter
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.displayCutout
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import com.mashiro.sokami.ui.theme.LocalReducedMotion
import com.mashiro.sokami.ui.theme.SokamiMotion
import kotlin.math.abs
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.detectTransformGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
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
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.mashiro.sokami.core.AssistantBlock
import com.mashiro.sokami.core.BackendKind
import com.mashiro.sokami.core.CompactionCheckpoint
import com.mashiro.sokami.core.ConversationItem
import com.mashiro.sokami.core.FileOpBatch
import com.mashiro.sokami.core.InterruptReason
import com.mashiro.sokami.core.PermissionMode
import com.mashiro.sokami.core.PlanProposalStatus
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
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import java.text.NumberFormat
import java.util.Locale

@Composable
internal fun SessionTodoBanner(
    todos: SessionTodoState,
    sessionId: String? = null,
) {
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current
    val haptics = LocalSokamiHaptics.current
    val reducedMotion = LocalReducedMotion.current
    val done = todos.todos.count { it.status == TodoStatus.COMPLETED }
    var expanded by remember(sessionId) { mutableStateOf(false) }
    val chevronRot by animateFloatAsState(
        targetValue = if (expanded) 180f else 0f,
        animationSpec = SokamiMotion.quickFloat(reducedMotion),
        label = "todoChevron",
    )
    val stateDesc = stringResource(if (expanded) R.string.state_expanded else R.string.state_collapsed)

    Surface(
        onClick = {
            haptics.click()
            expanded = !expanded
        },
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 14.dp, vertical = 4.dp)
            .semantics { stateDescription = stateDesc },
        shape = RoundedCornerShape(18.dp),
        color = semantic.cardSurface,
        border = BorderStroke(if (semantic.isDark) 1.dp else 0.5.dp, semantic.border),
    ) {
        Column(modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(SokamiIcons.Checklist, contentDescription = null, tint = cs.primary, modifier = Modifier.size(16.dp))
                Text(
                    text = stringResource(R.string.todo_updated_fmt, done, todos.todos.size),
                    style = MaterialTheme.typography.labelLarge.tabularNums(),
                    modifier = Modifier.weight(1f),
                )
                Icon(
                    imageVector = SokamiIcons.ChevronDown,
                    contentDescription = null,
                    tint = cs.onSurfaceVariant,
                    modifier = Modifier
                        .size(16.dp)
                        .graphicsLayer { rotationZ = chevronRot },
                )
            }
            AnimatedVisibility(
                visible = expanded,
                enter = expandVertically() + fadeIn(),
                exit = shrinkVertically() + fadeOut(),
            ) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(top = 6.dp)
                        .heightIn(max = 180.dp)
                        .verticalScroll(rememberScrollState()),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    todos.todos.forEach { t ->
                        val isDone = t.status == TodoStatus.COMPLETED
                        val isActive = t.status == TodoStatus.IN_PROGRESS
                        Row(
                            verticalAlignment = Alignment.Top,
                            horizontalArrangement = Arrangement.spacedBy(7.dp),
                            modifier = Modifier.padding(vertical = 1.dp),
                        ) {
                            Icon(
                                imageVector = when {
                                    isDone -> SokamiIcons.Check
                                    isActive -> SokamiIcons.Sparkle
                                    else -> SokamiIcons.ChevronRight
                                },
                                contentDescription = null,
                                tint = when {
                                    isDone -> semantic.success
                                    isActive -> cs.primary
                                    else -> cs.onSurfaceVariant.copy(alpha = 0.65f)
                                },
                                modifier = Modifier
                                    .padding(top = 2.dp)
                                    .size(14.dp),
                            )
                            Text(
                                text = t.content,
                                style = MaterialTheme.typography.bodySmall.copy(
                                    textDecoration = if (isDone) TextDecoration.LineThrough else TextDecoration.None,
                                ),
                                color = if (isDone) cs.onSurfaceVariant else cs.onSurface,
                                modifier = Modifier.weight(1f),
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
internal fun ForkResourceNotice(item: ConversationItem) {
    val count = item.missingResourceIds.size
    if (count == 0) return
    val names = if (item is ConversationItem.UserMessage) {
        item.attachmentRefs.filter { it.resourceId in item.missingResourceIds && it.filename.isNotBlank() }
            .distinctBy { it.resourceId }.joinToString("\n") { it.filename }
    } else ""
    val label = pluralStringResource(R.plurals.fork_resources_unavailable, count, count)
    Text(
        text = if (names.isEmpty()) label else "$label\n$names",
        style = MaterialTheme.typography.bodySmall,
        color = if (item is ConversationItem.UserMessage) MaterialTheme.colorScheme.onPrimaryContainer
            else MaterialTheme.colorScheme.error,
        modifier = Modifier.padding(vertical = 4.dp),
    )
}

internal fun PlanProposalStatus.planStatusLabel(): Int = when (this) {
    PlanProposalStatus.PENDING -> R.string.plan_status_pending
    PlanProposalStatus.APPROVED_KEEP -> R.string.plan_status_keep
    PlanProposalStatus.APPROVED_CLEAR -> R.string.plan_status_clear
    PlanProposalStatus.REVISED -> R.string.plan_status_revised
    PlanProposalStatus.CANCELLED -> R.string.plan_status_cancelled
    PlanProposalStatus.UNKNOWN -> R.string.activity_status_unknown
}

internal fun executorStatusLabel(status: String): Int = when (status.lowercase()) {
    "running", "in_progress" -> R.string.tool_status_running
    "completed" -> R.string.tool_status_completed
    "error", "failed" -> R.string.tool_status_error
    "interrupted" -> R.string.tool_status_interrupted
    else -> R.string.activity_status_unknown
}

@Composable
internal fun PlanProposalTimelineCard(item: ConversationItem.PlanProposal, markdownScale: Float) {
    val cs = MaterialTheme.colorScheme
    Surface(
        shape = RoundedCornerShape(18.dp),
        color = cs.surfaceContainerLow,
        border = BorderStroke(1.dp, cs.primary.copy(alpha = 0.35f)),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Text(
                text = stringResource(R.string.plan_title, item.title),
                style = MaterialTheme.typography.titleSmall,
                color = cs.primary,
            )
            Text(
                text = stringResource(item.status.planStatusLabel()),
                style = MaterialTheme.typography.labelMedium,
                color = cs.onSurfaceVariant,
            )
            SokamiMarkdown(text = item.markdown, compact = true, scale = markdownScale)
        }
    }
}

@Composable
internal fun ExecutorMessageCard(item: ConversationItem.ExecutorMessage, markdownScale: Float) {
    val cs = MaterialTheme.colorScheme
    Column(modifier = Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(item.executorName, style = MaterialTheme.typography.labelMedium, color = cs.primary)
        if (item.text.isNotBlank()) {
            SokamiMarkdown(text = item.text, scale = markdownScale)
        }
        val execErr = item.error
        if (!execErr.isNullOrBlank()) {
            Text(execErr, style = MaterialTheme.typography.bodySmall, color = cs.error)
        }
    }
}

@Composable
internal fun ExecutorActivityPill(
    item: ConversationItem.ExecutorActivity,
    onInspect: () -> Unit,
) {
    val isRunning = item.status.equals("running", ignoreCase = true) || item.status.equals("in_progress", ignoreCase = true)
    val isError = item.status.equals("error", ignoreCase = true) || item.status.equals("failed", ignoreCase = true)

    SokamiTracePill(
        title = "${item.executorName} · ${item.title}",
        meta = stringResource(executorStatusLabel(item.status)),
        running = isRunning,
        isError = isError,
        leadingIcon = SokamiIcons.Terminal,
        onClick = onInspect,
    )
}

@Composable
internal fun UnknownItemCard(item: ConversationItem.UnknownItem) {
    val cs = MaterialTheme.colorScheme
    Surface(
        shape = RoundedCornerShape(14.dp),
        color = cs.surfaceContainerLow,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(modifier = Modifier.padding(12.dp)) {
            Text(stringResource(R.string.unknown_item_title, item.rawType), style = MaterialTheme.typography.labelLarge)
            Text(stringResource(R.string.unknown_item_hint), style = MaterialTheme.typography.bodySmall, color = cs.onSurfaceVariant)
        }
    }
}

/** The transcript and system notification must agree on who stopped the turn. */
fun InterruptReason?.interruptionLabel(backend: BackendKind): Int = when (this) {
    InterruptReason.USER -> R.string.turn_interrupted_user
    InterruptReason.HOST_RESTARTED ->
        if (backend == BackendKind.LOCAL) R.string.turn_interrupted_app_restarted else R.string.turn_interrupted_remote_restarted
    InterruptReason.HOST_SHUTDOWN -> R.string.turn_interrupted_host
    InterruptReason.SCHEDULE_TIMEOUT -> R.string.turn_interrupted_schedule_timeout
    null -> R.string.notif_turn_interrupted
}

/** Unified whole-turn footer: status notice (if failed/interrupted) + aggregated subtle performance/token telemetry. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun TurnFooterView(
    entry: TurnEntry,
    backend: BackendKind,
    showStatusNotice: Boolean,
    telemetry: TurnTelemetrySummary?,
) {
    val semantic = LocalSokamiColors.current
    val cs = MaterialTheme.colorScheme
    Column(
        modifier = Modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        if (showStatusNotice) {
            val text = when {
                entry.turn.status == TurnStatus.UNKNOWN -> stringResource(R.string.turn_status_unconfirmed)
                entry.turn.status == TurnStatus.FAILED -> entry.turn.error ?: stringResource(R.string.err_generic_failed)
                else -> stringResource(entry.turn.interruptReason.interruptionLabel(backend))
            }
            Text(
                text = text,
                style = MaterialTheme.typography.labelSmall,
                color = if (entry.turn.status == TurnStatus.FAILED) semantic.danger else cs.onSurfaceVariant,
                modifier = Modifier.padding(horizontal = 2.dp),
            )
        }
        if (telemetry != null) {
            val mutedMeta = cs.onSurfaceVariant.copy(alpha = 0.85f)
            val perfText = when {
                telemetry.tokensPerSecond != null && telemetry.ttftMs != null -> {
                    val tps = String.format(Locale.US, "%.1f", telemetry.tokensPerSecond)
                    stringResource(R.string.chat_nerd_stats_fmt, tps, telemetry.ttftMs)
                }
                telemetry.inputTokens > 0 || telemetry.outputTokens > 0 -> {
                    stringResource(R.string.chat_tokens_fmt, telemetry.inputTokens, telemetry.outputTokens)
                }
                else -> null
            }
            val cacheText = if (telemetry.cacheReadTokens > 0 && telemetry.inputTokens > 0) {
                val cachePct = (telemetry.cacheReadTokens * 100 / (telemetry.inputTokens + telemetry.cacheReadTokens)).coerceIn(1, 100)
                stringResource(R.string.chat_cache_hit_fmt, cachePct)
            } else {
                null
            }
            val segmentsList = buildList<Pair<String, Color>> {
                if (telemetry.modelName.isNotBlank()) add(telemetry.modelName to mutedMeta)
                if (!perfText.isNullOrBlank()) add(perfText to mutedMeta)
                if (!cacheText.isNullOrBlank()) add(cacheText to semantic.success)
            }
            if (segmentsList.isNotEmpty()) {
                FlowRow(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                    verticalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    segmentsList.forEachIndexed { idx, (label, tint) ->
                        if (idx > 0) {
                            Text(
                                text = "·",
                                style = MaterialTheme.typography.labelSmall,
                                color = cs.onSurfaceVariant.copy(alpha = 0.45f),
                            )
                        }
                        Text(
                            text = label,
                            style = MaterialTheme.typography.labelSmall.tabularNums(),
                            color = tint,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }
        }
    }
}

@Composable
internal fun CompactionCheckpointPill(
    checkpoint: CompactionCheckpoint,
    onInspect: () -> Unit,
) {
    val cs = MaterialTheme.colorScheme
    val intFmt = remember { NumberFormat.getIntegerInstance() }
    val isRunning = checkpoint.status == "running"
    val isFailed = checkpoint.status == "failed"
    val title = when {
        isRunning -> stringResource(R.string.timeline_compaction_running)
        isFailed -> stringResource(R.string.timeline_compaction_failed)
        checkpoint.trigger == "manual" -> stringResource(R.string.timeline_compaction_title)
        else -> stringResource(R.string.timeline_compaction_auto)
    }
    val meta = when {
        isRunning -> null
        checkpoint.tokensBefore != null && checkpoint.tokensAfter != null ->
            "${intFmt.format(checkpoint.tokensBefore)} → ${intFmt.format(checkpoint.tokensAfter)}"
        else -> null
    }
    val clickable = checkpoint.deferred || checkpoint.summary.isNotBlank() || !checkpoint.error.isNullOrBlank()
    BoxWithConstraints(
        modifier = Modifier
            .fillMaxWidth()
            .padding(vertical = 4.dp),
    ) {
        val pillMaxWidth = (maxWidth - 48.dp).coerceAtLeast(140.dp)
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Box(
                modifier = Modifier
                    .weight(1f)
                    .widthIn(min = 12.dp)
                    .height(1.dp)
                    .background(cs.outlineVariant.copy(alpha = 0.55f)),
            )
            Box(modifier = Modifier.widthIn(max = pillMaxWidth)) {
                SokamiTracePill(
                    title = title,
                    meta = meta,
                    running = isRunning,
                    isError = isFailed,
                    leadingIcon = if (isFailed) SokamiIcons.Warning else SokamiIcons.Compact,
                    onClick = if (clickable) onInspect else null,
                )
            }
            Box(
                modifier = Modifier
                    .weight(1f)
                    .widthIn(min = 12.dp)
                    .height(1.dp)
                    .background(cs.outlineVariant.copy(alpha = 0.55f)),
            )
        }
    }
}

@Composable
internal fun SessionMarkerDivider(marker: SessionMarker) {
    val cs = MaterialTheme.colorScheme
    val label = when (marker.kind) {
        "model" -> stringResource(R.string.timeline_marker_model_fmt, marker.label)
        "permissionMode" -> stringResource(
            R.string.timeline_marker_mode_fmt,
            permissionModeLabel(PermissionMode.fromWire(marker.label)),
        )
        else -> marker.label
    }
    if (label.isBlank()) return
    BoxWithConstraints(
        modifier = Modifier
            .fillMaxWidth()
            .padding(vertical = 4.dp),
    ) {
        val textMaxWidth = (maxWidth - 48.dp).coerceAtLeast(140.dp)
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Box(
                modifier = Modifier
                    .weight(1f)
                    .widthIn(min = 12.dp)
                    .height(1.dp)
                    .background(cs.outlineVariant.copy(alpha = 0.4f)),
            )
            Text(
                text = label,
                style = MaterialTheme.typography.labelSmall,
                color = cs.onSurfaceVariant.copy(alpha = 0.82f),
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.widthIn(max = textMaxWidth),
            )
            Box(
                modifier = Modifier
                    .weight(1f)
                    .widthIn(min = 12.dp)
                    .height(1.dp)
                    .background(cs.outlineVariant.copy(alpha = 0.4f)),
            )
        }
    }
}

/** Full-screen pinch-to-zoom, double-tap (1x <-> 2.5x), and bounds-clamped pan Image Lightbox Dialog. */
@Composable
internal fun ImageLightboxDialog(
    bitmap: ImageBitmap,
    onDismiss: () -> Unit,
) {
    val haptics = LocalSokamiHaptics.current
    val reducedMotion = LocalReducedMotion.current
    val scope = rememberCoroutineScope()
    val scaleAnim = remember { Animatable(1f) }
    val offsetAnim = remember { Animatable(Offset.Zero, Offset.VectorConverter) }
    var dismissDragY by remember { mutableFloatStateOf(0f) }
    var containerSize by remember { mutableStateOf(IntSize.Zero) }

    fun clampOffset(raw: Offset, targetScale: Float): Offset {
        if (targetScale <= 1.01f || containerSize.width == 0 || containerSize.height == 0) return Offset.Zero
        val maxX = containerSize.width * (targetScale - 1f) * 0.5f
        val maxY = containerSize.height * (targetScale - 1f) * 0.5f
        return Offset(
            x = raw.x.coerceIn(-maxX, maxX),
            y = raw.y.coerceIn(-maxY, maxY),
        )
    }

    val backdropAlpha = (0.94f * (1f - (abs(dismissDragY) / 720f).coerceIn(0f, 0.72f)))

    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(
            usePlatformDefaultWidth = false,
            decorFitsSystemWindows = false,
        ),
    ) {
        SyncDialogSystemBars(isDark = true)
        BackHandler(enabled = scaleAnim.value > 1.05f) {
            scope.launch {
                val spec = SokamiMotion.satinSpatial<Float>(reducedMotion)
                launch { scaleAnim.animateTo(1f, spec) }
                launch { offsetAnim.animateTo(Offset.Zero, SokamiMotion.satinSpatial(reducedMotion)) }
            }
        }
        Box(
            modifier = Modifier
                .fillMaxSize()
                .background(Color.Black.copy(alpha = backdropAlpha))
                .onSizeChanged { containerSize = it }
                .pointerInput(Unit) {
                    detectTapGestures(
                        onTap = { if (scaleAnim.value <= 1.05f) onDismiss() },
                        onDoubleTap = { tapOffset ->
                            haptics.click()
                            scope.launch {
                                if (scaleAnim.value > 1.2f) {
                                    launch { scaleAnim.animateTo(1f, SokamiMotion.satinSpatial(reducedMotion)) }
                                    launch { offsetAnim.animateTo(Offset.Zero, SokamiMotion.satinSpatial(reducedMotion)) }
                                } else {
                                    val targetScale = 2.5f
                                    val center = Offset(containerSize.width / 2f, containerSize.height / 2f)
                                    val rawTarget = (center - tapOffset) * (targetScale - 1f)
                                    val clamped = clampOffset(rawTarget, targetScale)
                                    launch { scaleAnim.animateTo(targetScale, SokamiMotion.satinSpatial(reducedMotion)) }
                                    launch { offsetAnim.animateTo(clamped, SokamiMotion.satinSpatial(reducedMotion)) }
                                }
                            }
                        },
                    )
                },
        ) {
            Image(
                bitmap = bitmap,
                contentDescription = null,
                contentScale = ContentScale.Fit,
                modifier = Modifier
                    .fillMaxSize()
                    .pointerInput(Unit) {
                        detectTransformGestures { _, pan, zoom, _ ->
                            val curScale = scaleAnim.value
                            if (curScale <= 1.02f && zoom <= 1.01f && abs(pan.y) > abs(pan.x)) {
                                dismissDragY += pan.y
                                if (abs(dismissDragY) > 220f) {
                                    haptics.click()
                                    onDismiss()
                                }
                                return@detectTransformGestures
                            }
                            dismissDragY = 0f
                            val nextScale = (curScale * zoom).coerceIn(1f, 5f)
                            val nextOffset = clampOffset(offsetAnim.value + pan, nextScale)
                            scope.launch {
                                scaleAnim.snapTo(nextScale)
                                offsetAnim.snapTo(nextOffset)
                            }
                        }
                    }
                    .graphicsLayer {
                        scaleX = scaleAnim.value
                        scaleY = scaleAnim.value
                        translationX = offsetAnim.value.x
                        translationY = offsetAnim.value.y + dismissDragY
                    },
            )
            Surface(
                onClick = {
                    haptics.click()
                    onDismiss()
                },
                shape = CircleShape,
                color = Color.Black.copy(alpha = 0.55f),
                contentColor = Color.White,
                modifier = Modifier
                    .align(Alignment.TopEnd)
                    .windowInsetsPadding(WindowInsets.displayCutout.only(WindowInsetsSides.Horizontal))
                    .statusBarsPadding()
                    .padding(16.dp)
                    .size(48.dp),
            ) {
                Box(contentAlignment = Alignment.Center) {
                    Icon(SokamiIcons.Close, contentDescription = stringResource(R.string.action_close), modifier = Modifier.size(20.dp))
                }
            }
        }
    }
}
