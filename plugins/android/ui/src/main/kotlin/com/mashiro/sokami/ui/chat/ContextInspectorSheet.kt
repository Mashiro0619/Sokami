package com.mashiro.sokami.ui.chat

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.snap
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.input.clearText
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Icon
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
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
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.mashiro.sokami.core.CacheBreakDiagnostic
import com.mashiro.sokami.core.ContextBucketBreakdown
import com.mashiro.sokami.core.ContextInspection
import com.mashiro.sokami.ui.R
import com.mashiro.sokami.ui.kit.SokamiCircularWavyProgress
import com.mashiro.sokami.ui.kit.SokamiIconButton
import com.mashiro.sokami.ui.kit.SokamiIcons
import com.mashiro.sokami.ui.kit.SokamiLinearWavyProgress
import com.mashiro.sokami.ui.kit.SokamiLoadingIndicator
import com.mashiro.sokami.ui.kit.SokamiModalBottomSheet
import com.mashiro.sokami.ui.kit.SokamiPrimaryButton
import com.mashiro.sokami.ui.kit.SokamiSectionHeader
import com.mashiro.sokami.ui.kit.SokamiSegmentedColumn
import com.mashiro.sokami.ui.kit.SokamiSegmentedRow
import com.mashiro.sokami.ui.kit.SokamiShapeBadge
import com.mashiro.sokami.ui.kit.SokamiShapes
import com.mashiro.sokami.ui.kit.SokamiStatusPill
import com.mashiro.sokami.ui.kit.SokamiTonalButton
import com.mashiro.sokami.ui.kit.SokamiTonalTextField
import com.mashiro.sokami.ui.markdown.copyToClipboard
import com.mashiro.sokami.ui.theme.LocalReducedMotion
import com.mashiro.sokami.ui.theme.LocalSokamiColors
import com.mashiro.sokami.ui.theme.LocalSokamiHaptics
import com.mashiro.sokami.ui.theme.SokamiMonoFontFamily
import com.mashiro.sokami.ui.theme.SokamiMotion
import com.mashiro.sokami.ui.theme.tabularNums
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.text.NumberFormat
import java.util.Locale
import kotlin.math.roundToInt

/**
 * Razor-sharp mini circular context gauge ring for the composer pill:
 * renders an unmistakable full circular track plus a clean rounded sweep arc from 12 o'clock
 * (avoiding the tiny disconnected dot artifact produced by wavy indicators at 16dp & low %).
 */
@Composable
fun SokamiContextRingIcon(
    ratio: Float,
    color: Color,
    trackColor: Color,
    modifier: Modifier = Modifier,
    size: Dp = 15.dp,
    strokeWidth: Dp = 2.2.dp,
) {
    val clamped = ratio.coerceIn(0f, 1f)
    Canvas(modifier = modifier.size(size)) {
        val strokePx = strokeWidth.toPx()
        val inset = strokePx / 2f
        val arcSize = Size(this.size.width - strokePx, this.size.height - strokePx)
        val topLeft = Offset(inset, inset)
        drawArc(
            color = trackColor,
            startAngle = 0f,
            sweepAngle = 360f,
            useCenter = false,
            topLeft = topLeft,
            size = arcSize,
            style = Stroke(width = strokePx),
        )
        if (clamped > 0f) {
            val sweep = (clamped * 360f).coerceIn(18f, 360f)
            drawArc(
                color = color,
                startAngle = -90f,
                sweepAngle = sweep,
                useCenter = false,
                topLeft = topLeft,
                size = arcSize,
                style = Stroke(width = strokePx, cap = StrokeCap.Round),
            )
        }
    }
}

private fun formatCompactTokens(n: Int): String = when {
    n >= 1_000_000 -> String.format(Locale.US, "%.1fM", n / 1_000_000.0).removeSuffix(".0M").let {
        if (it.endsWith("M")) it else "${it}M"
    }
    n >= 1_000 -> String.format(Locale.US, "%.1fk", n / 1_000.0).replace(".0k", "k")
    else -> n.toString()
}

private fun formatIntGrouped(n: Int): String = NumberFormat.getIntegerInstance().format(n)

private data class BucketCardSpec(
    val labelRes: Int,
    val color: Color,
    val data: ContextBucketBreakdown,
)

/**
 * Full Desktop-parity Material 3 Expressive 1.6 Context Inspector ModalBottomSheet:
 * - Hero occupancy summary (`used / window`, `%`, anchored/estimated badge, `SokamiLinearWavyProgress`)
 * - Prompt Cache break diagnostic alert (when reported by Host)
 * - 6-bucket stacked proportion bar + 2×3 tonal metric cards (`系统提示词` / `规则与记忆` / `工具定义` / `对话消息` / `工具输出` / `附件与图片`)
 * - Manual Context Compaction with optional custom preservation focus instructions
 * - Loaded Rules, Skills & Memories list
 * - Locked System Prompt preview with 1-tap copy & `刷新提示词` action when outdated
 * - Expandable Model-Visible Messages preview
 */
@Composable
fun ContextInspectorBottomSheet(
    sessionId: String,
    isRunning: Boolean,
    onInspect: suspend () -> Result<ContextInspection>,
    onCompact: suspend (instructions: String?) -> Result<Unit>,
    onRefreshPrompt: suspend () -> Result<Boolean>,
    onDismiss: () -> Unit,
) {
    key(sessionId) {
        val cs = MaterialTheme.colorScheme
        val semantic = LocalSokamiColors.current
        val haptics = LocalSokamiHaptics.current
        val reducedMotion = LocalReducedMotion.current
        val context = LocalContext.current
        val scope = rememberCoroutineScope()

        var inspection by remember { mutableStateOf<ContextInspection?>(null) }
        var loading by remember { mutableStateOf(true) }
        var loadError by remember { mutableStateOf<String?>(null) }
        var compacting by remember { mutableStateOf(false) }
        var refreshingPrompt by remember { mutableStateOf(false) }
        var actionError by remember { mutableStateOf<String?>(null) }
        var promptExpanded by remember { mutableStateOf(false) }
        var messagesExpanded by remember { mutableStateOf(false) }
        var promptCopied by remember { mutableStateOf(false) }
        var inspectJob by remember { mutableStateOf<Job?>(null) }
        val instructionsState = rememberTextFieldState()

        LaunchedEffect(promptCopied) {
            if (promptCopied) {
                delay(2_000)
                promptCopied = false
            }
        }

        fun reload() {
            inspectJob?.cancel()
            inspectJob = scope.launch {
                loading = true
                loadError = null
                onInspect().fold(
                    onSuccess = { inspection = it },
                    onFailure = { loadError = it.message ?: context.getString(R.string.context_inspector_load_failed) },
                )
                loading = false
            }
        }

        fun triggerRefreshPrompt() {
            refreshingPrompt = true
            actionError = null
            scope.launch {
                onRefreshPrompt().fold(
                    onSuccess = {
                        haptics.confirm()
                        reload()
                    },
                    onFailure = {
                        haptics.reject()
                        actionError = it.message ?: context.getString(R.string.err_generic_failed)
                    },
                )
                refreshingPrompt = false
            }
        }

        LaunchedEffect(sessionId) { reload() }

        SokamiModalBottomSheet(onDismissRequest = onDismiss) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(bottom = 18.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                // Top Header
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 18.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    SokamiShapeBadge(
                        icon = SokamiIcons.Tune,
                        shape = SokamiShapes.CookieBadge,
                        containerColor = cs.primaryContainer,
                        contentColor = cs.onPrimaryContainer,
                        size = 38.dp,
                        iconSize = 18.dp,
                    )
                    Column(modifier = Modifier.weight(1f)) {
                        Text(
                            text = stringResource(R.string.context_inspector_title),
                            style = MaterialTheme.typography.titleLarge,
                            fontWeight = FontWeight.SemiBold,
                        )
                        if (inspection?.usage?.promptOutdated == true) {
                            Text(
                                text = stringResource(R.string.context_inspector_prompt_outdated),
                                style = MaterialTheme.typography.labelSmall,
                                color = cs.primary,
                            )
                        }
                    }
                    SokamiIconButton(
                        onClick = { reload() },
                        enabled = !loading && !compacting && !refreshingPrompt,
                    ) {
                        if (loading && inspection != null) {
                            SokamiCircularWavyProgress(size = 18.dp, color = cs.primary)
                        } else {
                            Icon(
                                imageVector = SokamiIcons.Refresh,
                                contentDescription = stringResource(R.string.context_inspector_refresh),
                                modifier = Modifier.size(19.dp),
                            )
                        }
                    }
                }

                // Pinned non-scrolling error banner (actionError or stale-refresh loadError)
                val pinnedError = actionError ?: if (inspection != null) loadError else null
                AnimatedVisibility(
                    visible = pinnedError != null,
                    enter = if (reducedMotion) EnterTransition.None else fadeIn(SokamiMotion.quickFloat()) + expandVertically(),
                    exit = if (reducedMotion) ExitTransition.None else fadeOut(SokamiMotion.quickFloat()) + shrinkVertically(),
                ) {
                    pinnedError?.let { errText ->
                        Surface(
                            shape = RoundedCornerShape(16.dp),
                            color = semantic.dangerBg,
                            border = BorderStroke(1.dp, semantic.danger.copy(alpha = 0.4f)),
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 18.dp)
                                .semantics { liveRegion = LiveRegionMode.Polite },
                        ) {
                            Row(
                                modifier = Modifier.padding(12.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Icon(SokamiIcons.Warning, contentDescription = null, tint = semantic.danger, modifier = Modifier.size(16.dp))
                                Text(errText, style = MaterialTheme.typography.bodySmall, color = semantic.danger)
                            }
                        }
                    }
                }

                // Scrollable Body
                val sheetBodyMaxHeight = (LocalConfiguration.current.screenHeightDp.dp * 0.62f).coerceIn(180.dp, 480.dp)
                val cardBorder = BorderStroke(if (semantic.isDark) 1.dp else 0.5.dp, semantic.border)
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .weight(1f, fill = false)
                        .heightIn(max = sheetBodyMaxHeight)
                        .verticalScroll(rememberScrollState())
                        .padding(horizontal = 18.dp, vertical = 4.dp),
                    verticalArrangement = Arrangement.spacedBy(14.dp),
                ) {

                when {
                    loading && inspection == null -> {
                        Box(
                            modifier = Modifier
                                .fillMaxWidth()
                                .height(180.dp),
                            contentAlignment = Alignment.Center,
                        ) {
                            SokamiLoadingIndicator(contained = true, size = 44.dp)
                        }
                    }
                    inspection == null -> {
                        Surface(
                            shape = RoundedCornerShape(20.dp),
                            color = semantic.cardSurface,
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Column(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(20.dp),
                                horizontalAlignment = Alignment.CenterHorizontally,
                                verticalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                Text(
                                    text = loadError ?: stringResource(R.string.context_inspector_load_failed),
                                    style = MaterialTheme.typography.bodyMedium,
                                    color = cs.onSurfaceVariant,
                                )
                                SokamiTonalButton(onClick = { reload() }) {
                                    Text(stringResource(R.string.action_retry))
                                }
                            }
                        }
                    }
                    else -> {
                        val insp = inspection!!
                        val usage = insp.usage
                        val pct = (usage.ratio * 100f).roundToInt().coerceAtLeast(0)
                        val barColor = when {
                            pct >= 90 -> semantic.danger
                            pct >= 75 -> semantic.warning
                            else -> cs.primary
                        }

                        // 1. Hero Context Occupancy Card
                        Surface(
                            shape = RoundedCornerShape(22.dp),
                            color = semantic.cardSurface,
                            border = cardBorder,
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Column(
                                modifier = Modifier.padding(16.dp),
                                verticalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    Text(
                                        text = "${formatCompactTokens(usage.usedTokens)} / ${formatCompactTokens(usage.contextWindow)}",
                                        style = MaterialTheme.typography.titleMedium.tabularNums(),
                                        fontWeight = FontWeight.Bold,
                                        color = cs.onSurface,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                        modifier = Modifier.weight(1f),
                                    )
                                    SokamiStatusPill(
                                        label = stringResource(
                                            if (usage.anchored) R.string.context_inspector_anchored else R.string.context_inspector_estimated,
                                        ),
                                        accentColor = if (usage.anchored) semantic.success else cs.onSurfaceVariant,
                                        containerColor = if (usage.anchored) semantic.successContainer else cs.surfaceContainerHigh,
                                        showDot = usage.anchored,
                                    )
                                }
                                SokamiLinearWavyProgress(
                                    progress = { usage.ratio },
                                    color = barColor,
                                )
                                Text(
                                    text = stringResource(
                                        R.string.context_inspector_summary_meta_fmt,
                                        pct,
                                        insp.messageCount,
                                        insp.toolCount,
                                    ),
                                    style = MaterialTheme.typography.bodySmall.tabularNums(),
                                    color = cs.onSurfaceVariant,
                                )
                            }
                        }

                        // 1.5 Compact 1-tap Refresh Prompt alert card when outdated (above the fold)
                        if (usage.promptOutdated) {
                            Surface(
                                shape = RoundedCornerShape(18.dp),
                                color = cs.primaryContainer.copy(alpha = if (semantic.isDark) 0.35f else 0.55f),
                                border = BorderStroke(1.dp, cs.primary.copy(alpha = 0.35f)),
                                modifier = Modifier.fillMaxWidth(),
                            ) {
                                Row(
                                    modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                                ) {
                                    Icon(
                                        imageVector = SokamiIcons.Sparkle,
                                        contentDescription = null,
                                        tint = cs.primary,
                                        modifier = Modifier.size(18.dp),
                                    )
                                    Text(
                                        text = stringResource(R.string.context_inspector_prompt_outdated_short),
                                        style = MaterialTheme.typography.bodySmall,
                                        color = cs.onSurface,
                                        modifier = Modifier.weight(1f),
                                    )
                                    SokamiTonalButton(
                                        enabled = !isRunning && !refreshingPrompt && !compacting && !loading,
                                        contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                                        onClick = { triggerRefreshPrompt() },
                                    ) {
                                        if (refreshingPrompt) {
                                            SokamiCircularWavyProgress(size = 14.dp, color = LocalContentColor.current)
                                        } else {
                                            Icon(SokamiIcons.Refresh, contentDescription = null, modifier = Modifier.size(14.dp))
                                        }
                                        Spacer(Modifier.width(5.dp))
                                        Text(
                                            text = stringResource(R.string.context_inspector_refresh_prompt),
                                            style = MaterialTheme.typography.labelMedium,
                                        )
                                    }
                                }
                            }
                        }

                        // 2. Cache Break Diagnostic Alert (when reported)
                        insp.lastCacheBreak?.let { cb ->
                            CacheBreakAlertCard(diagnostic = cb)
                        }

                        // 3. 6-Bucket Breakdown (Stacked Bar + 2×3 Metric Grid)
                        usage.buckets?.let { buckets ->
                            val specs = listOf(
                                BucketCardSpec(R.string.context_bucket_system_prompt, cs.primary, buckets.systemPrompt),
                                BucketCardSpec(R.string.context_bucket_rules_env, semantic.accentEmerald, buckets.rulesAndEnv),
                                BucketCardSpec(R.string.context_bucket_tool_defs, semantic.accentAmber, buckets.toolDefinitions),
                                BucketCardSpec(R.string.context_bucket_conversation, semantic.accentSky, buckets.conversation),
                                BucketCardSpec(R.string.context_bucket_tool_outputs, semantic.accentRose, buckets.toolOutputs),
                                BucketCardSpec(R.string.context_bucket_attachments, cs.tertiary, buckets.attachments),
                            )
                            val nonZero = specs.filter { it.data.tokens > 0 }

                            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                                SokamiSectionHeader(
                                    title = stringResource(R.string.context_inspector_buckets_title),
                                    color = cs.primary,
                                )
                                if (nonZero.isNotEmpty()) {
                                    Row(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .height(10.dp)
                                            .clip(CircleShape)
                                            .background(cs.surfaceContainerHighest),
                                        horizontalArrangement = Arrangement.spacedBy(2.dp),
                                    ) {
                                        val totalTok = nonZero.sumOf { it.data.tokens }.coerceAtLeast(1).toFloat()
                                        nonZero.forEach { sp ->
                                            val targetWeight = (sp.data.tokens / totalTok).coerceAtLeast(0.03f)
                                            val animatedWeight by animateFloatAsState(
                                                targetValue = targetWeight,
                                                animationSpec = if (reducedMotion) snap() else SokamiMotion.satinSpatial(),
                                                label = "bucketWeight_${sp.labelRes}",
                                            )
                                            Box(
                                                modifier = Modifier
                                                    .weight(animatedWeight.coerceAtLeast(0.01f))
                                                    .fillMaxHeight()
                                                    .background(sp.color),
                                            )
                                        }
                                    }
                                }
                                specs.chunked(2).forEach { pair ->
                                    Row(
                                        modifier = Modifier.fillMaxWidth(),
                                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                                    ) {
                                        pair.forEach { sp ->
                                            val bPct = (sp.data.ratio * 100f).roundToInt().coerceAtLeast(0)
                                            Surface(
                                                shape = RoundedCornerShape(18.dp),
                                                color = semantic.cardSurface,
                                                border = cardBorder,
                                                modifier = Modifier.weight(1f),
                                            ) {
                                                Column(
                                                    modifier = Modifier.padding(12.dp),
                                                    verticalArrangement = Arrangement.spacedBy(3.dp),
                                                ) {
                                                    Row(
                                                        verticalAlignment = Alignment.CenterVertically,
                                                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                                                    ) {
                                                        Box(
                                                            modifier = Modifier
                                                                .size(8.dp)
                                                                .clip(CircleShape)
                                                                .background(sp.color),
                                                        )
                                                        Text(
                                                            text = stringResource(sp.labelRes),
                                                            style = MaterialTheme.typography.labelSmall,
                                                            color = cs.onSurfaceVariant,
                                                            maxLines = 1,
                                                            overflow = TextOverflow.Ellipsis,
                                                        )
                                                    }
                                                    Text(
                                                        text = "${formatCompactTokens(sp.data.tokens)} tok",
                                                        style = MaterialTheme.typography.titleSmall.tabularNums(),
                                                        fontWeight = FontWeight.SemiBold,
                                                        color = cs.onSurface,
                                                        maxLines = 1,
                                                        overflow = TextOverflow.Ellipsis,
                                                    )
                                                    Text(
                                                        text = if (sp.data.imageCount > 0) {
                                                            stringResource(
                                                                R.string.context_inspector_bucket_meta_img_fmt,
                                                                bPct,
                                                                formatIntGrouped(sp.data.chars),
                                                                sp.data.imageCount,
                                                            )
                                                        } else {
                                                            stringResource(
                                                                R.string.context_inspector_bucket_meta_fmt,
                                                                bPct,
                                                                formatIntGrouped(sp.data.chars),
                                                            )
                                                        },
                                                        style = MaterialTheme.typography.labelSmall.tabularNums(),
                                                        color = cs.onSurfaceVariant.copy(alpha = 0.82f),
                                                        maxLines = 1,
                                                        overflow = TextOverflow.Ellipsis,
                                                    )
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }

                        // 4. Manual Compaction Card (with optional custom preservation instructions)
                        Surface(
                            shape = RoundedCornerShape(22.dp),
                            color = semantic.cardSurface,
                            border = cardBorder,
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Column(
                                modifier = Modifier.padding(14.dp),
                                verticalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                Text(
                                    text = stringResource(R.string.context_inspector_compact_title),
                                    style = MaterialTheme.typography.titleSmall,
                                    fontWeight = FontWeight.SemiBold,
                                )
                                SokamiTonalTextField(
                                    state = instructionsState,
                                    placeholder = stringResource(R.string.context_inspector_compact_hint),
                                    singleLine = false,
                                    minHeight = 52.dp,
                                    containerColor = semantic.inputSurface,
                                )
                                if (isRunning) {
                                    Text(
                                        text = stringResource(R.string.context_inspector_compact_running_err),
                                        style = MaterialTheme.typography.labelSmall,
                                        color = semantic.warning,
                                    )
                                }
                                SokamiPrimaryButton(
                                    enabled = !isRunning && !compacting && !refreshingPrompt && !loading,
                                    modifier = Modifier.fillMaxWidth(),
                                    onClick = {
                                        val focus = instructionsState.text.toString().trim().take(4_000).takeIf { it.isNotEmpty() }
                                        compacting = true
                                        actionError = null
                                        scope.launch {
                                            onCompact(focus).fold(
                                                onSuccess = {
                                                    instructionsState.clearText()
                                                    reload()
                                                },
                                                onFailure = { actionError = it.message ?: context.getString(R.string.err_generic_failed) },
                                            )
                                            compacting = false
                                        }
                                    },
                                ) {
                                    if (compacting) {
                                        SokamiCircularWavyProgress(size = 16.dp, color = cs.onPrimary)
                                        Spacer(Modifier.width(8.dp))
                                        Text(stringResource(R.string.context_inspector_compacting))
                                    } else {
                                        Icon(SokamiIcons.Compact, contentDescription = null, modifier = Modifier.size(16.dp))
                                        Spacer(Modifier.width(6.dp))
                                        Text(stringResource(R.string.context_inspector_compact_btn))
                                    }
                                }
                            }
                        }

                        // 5. Loaded Rules, Skills & Memories
                        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            SokamiSectionHeader(
                                title = stringResource(R.string.context_inspector_rules_title),
                                color = cs.primary,
                            )
                            if (insp.loadedRuleFiles.isEmpty()) {
                                Text(
                                    text = stringResource(R.string.context_inspector_rules_empty),
                                    style = MaterialTheme.typography.bodySmall,
                                    color = cs.onSurfaceVariant,
                                    modifier = Modifier.padding(horizontal = 4.dp),
                                )
                            } else {
                                SokamiSegmentedColumn {
                                    insp.loadedRuleFiles.forEachIndexed { idx, label ->
                                        SokamiSegmentedRow(
                                            index = idx,
                                            count = insp.loadedRuleFiles.size,
                                            headline = label,
                                            leadingIcon = SokamiIcons.Sparkle,
                                            leadingTint = cs.primary,
                                        )
                                    }
                                }
                            }
                        }

                        // 6. Locked System Prompt Preview + Refresh Prompt CTA
                        if (insp.systemPromptPreview.isNotBlank()) {
                            val promptChevronDeg by animateFloatAsState(
                                targetValue = if (promptExpanded) 180f else 0f,
                                animationSpec = if (reducedMotion) snap() else SokamiMotion.snapSpatial(),
                                label = "promptChevron",
                            )
                            val promptStateDesc = stringResource(
                                if (promptExpanded) R.string.state_expanded else R.string.state_collapsed,
                            )
                            Surface(
                                shape = RoundedCornerShape(20.dp),
                                color = semantic.cardSurface,
                                border = cardBorder,
                                modifier = Modifier.fillMaxWidth(),
                            ) {
                                Column(modifier = Modifier.fillMaxWidth()) {
                                    Row(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .clickable {
                                                haptics.click()
                                                promptExpanded = !promptExpanded
                                            }
                                            .semantics { stateDescription = promptStateDesc }
                                            .padding(horizontal = 14.dp, vertical = 8.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                                    ) {
                                        Text(
                                            text = stringResource(R.string.context_inspector_prompt_preview_title),
                                            style = MaterialTheme.typography.titleSmall,
                                            fontWeight = FontWeight.Medium,
                                            modifier = Modifier.weight(1f),
                                        )
                                        SokamiIconButton(
                                            onClick = {
                                                val ok = copyToClipboard(context, "sokami_system_prompt", insp.systemPromptPreview)
                                                if (ok) {
                                                    haptics.confirm()
                                                    promptCopied = true
                                                } else {
                                                    haptics.reject()
                                                    actionError = context.getString(R.string.err_copy_failed)
                                                }
                                            },
                                            hapticClick = false,
                                            modifier = Modifier.size(44.dp),
                                        ) {
                                            AnimatedContent(
                                                targetState = promptCopied,
                                                transitionSpec = {
                                                    if (reducedMotion) {
                                                        EnterTransition.None togetherWith ExitTransition.None
                                                    } else {
                                                        (fadeIn(SokamiMotion.quickFloat()) + scaleIn(initialScale = 0.8f)) togetherWith
                                                            (fadeOut(SokamiMotion.quickFloat()) + scaleOut(targetScale = 0.8f))
                                                    }
                                                },
                                                label = "promptCopyIcon",
                                            ) { isCopied ->
                                                Icon(
                                                    imageVector = if (isCopied) SokamiIcons.Check else SokamiIcons.Copy,
                                                    contentDescription = stringResource(if (isCopied) R.string.action_copied else R.string.action_copy),
                                                    tint = if (isCopied) semantic.success else cs.onSurfaceVariant,
                                                    modifier = Modifier.size(17.dp),
                                                )
                                            }
                                        }
                                        Icon(
                                            imageVector = SokamiIcons.ChevronDown,
                                            contentDescription = null,
                                            tint = cs.onSurfaceVariant,
                                            modifier = Modifier
                                                .size(18.dp)
                                                .graphicsLayer { rotationZ = promptChevronDeg },
                                        )
                                    }
                                    if (usage.promptOutdated || promptExpanded) {
                                        Column(
                                            modifier = Modifier.padding(start = 14.dp, end = 14.dp, bottom = 14.dp),
                                            verticalArrangement = Arrangement.spacedBy(8.dp),
                                        ) {
                                            if (usage.promptOutdated) {
                                                Text(
                                                    text = stringResource(R.string.context_inspector_prompt_outdated_hint),
                                                    style = MaterialTheme.typography.bodySmall,
                                                    color = cs.primary,
                                                )
                                                SokamiTonalButton(
                                                    enabled = !isRunning && !refreshingPrompt && !compacting && !loading,
                                                    contentPadding = PaddingValues(horizontal = 14.dp, vertical = 8.dp),
                                                    onClick = { triggerRefreshPrompt() },
                                                ) {
                                                    if (refreshingPrompt) {
                                                        SokamiCircularWavyProgress(size = 15.dp, color = LocalContentColor.current)
                                                    } else {
                                                        Icon(SokamiIcons.Refresh, contentDescription = null, modifier = Modifier.size(15.dp))
                                                    }
                                                    Spacer(Modifier.width(6.dp))
                                                    Text(stringResource(R.string.context_inspector_refresh_prompt))
                                                }
                                            }
                                            AnimatedVisibility(
                                                visible = promptExpanded,
                                                enter = if (reducedMotion) EnterTransition.None else fadeIn(SokamiMotion.quickFloat()) + expandVertically(),
                                                exit = if (reducedMotion) ExitTransition.None else fadeOut(SokamiMotion.quickFloat()) + shrinkVertically(),
                                            ) {
                                                Surface(
                                                    shape = RoundedCornerShape(14.dp),
                                                    color = semantic.codeBg,
                                                    border = BorderStroke(if (semantic.isDark) 1.dp else 0.75.dp, semantic.border),
                                                    modifier = Modifier.fillMaxWidth(),
                                                ) {
                                                    val previewText = if (insp.systemPromptPreview.length > 6_000) {
                                                        insp.systemPromptPreview.take(6_000) + "\n…"
                                                    } else {
                                                        insp.systemPromptPreview
                                                    }
                                                    SelectionContainer {
                                                        Text(
                                                            text = previewText,
                                                            style = MaterialTheme.typography.bodySmall.copy(
                                                                fontFamily = SokamiMonoFontFamily,
                                                                lineHeight = 18.sp,
                                                            ),
                                                            color = cs.onSurface,
                                                            modifier = Modifier.padding(12.dp),
                                                        )
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }

                        // 7. Model-Visible Messages Preview
                        if (insp.messagesPreview.isNotEmpty()) {
                            val messagesChevronDeg by animateFloatAsState(
                                targetValue = if (messagesExpanded) 180f else 0f,
                                animationSpec = if (reducedMotion) snap() else SokamiMotion.snapSpatial(),
                                label = "messagesChevron",
                            )
                            val messagesStateDesc = stringResource(
                                if (messagesExpanded) R.string.state_expanded else R.string.state_collapsed,
                            )
                            Surface(
                                shape = RoundedCornerShape(20.dp),
                                color = semantic.cardSurface,
                                border = cardBorder,
                                modifier = Modifier.fillMaxWidth(),
                            ) {
                                Column(modifier = Modifier.fillMaxWidth()) {
                                    Row(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .clickable {
                                                haptics.click()
                                                messagesExpanded = !messagesExpanded
                                            }
                                            .semantics { stateDescription = messagesStateDesc }
                                            .padding(horizontal = 14.dp, vertical = 12.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                    ) {
                                        Text(
                                            text = stringResource(R.string.context_inspector_messages_title_fmt, insp.messagesPreview.size),
                                            style = MaterialTheme.typography.titleSmall,
                                            fontWeight = FontWeight.Medium,
                                            modifier = Modifier.weight(1f),
                                        )
                                        Icon(
                                            imageVector = SokamiIcons.ChevronDown,
                                            contentDescription = null,
                                            tint = cs.onSurfaceVariant,
                                            modifier = Modifier
                                                .size(18.dp)
                                                .graphicsLayer { rotationZ = messagesChevronDeg },
                                        )
                                    }
                                    AnimatedVisibility(
                                        visible = messagesExpanded,
                                        enter = if (reducedMotion) EnterTransition.None else fadeIn(SokamiMotion.quickFloat()) + expandVertically(),
                                        exit = if (reducedMotion) ExitTransition.None else fadeOut(SokamiMotion.quickFloat()) + shrinkVertically(),
                                    ) {
                                        Column(
                                            modifier = Modifier.padding(start = 14.dp, end = 14.dp, bottom = 14.dp),
                                            verticalArrangement = Arrangement.spacedBy(8.dp),
                                        ) {
                                            insp.messagesPreview.forEach { msg ->
                                                Surface(
                                                    shape = RoundedCornerShape(14.dp),
                                                    color = cs.surfaceContainerLow,
                                                    modifier = Modifier.fillMaxWidth(),
                                                ) {
                                                    Column(
                                                        modifier = Modifier.padding(10.dp),
                                                        verticalArrangement = Arrangement.spacedBy(4.dp),
                                                    ) {
                                                        Row(
                                                            modifier = Modifier.fillMaxWidth(),
                                                            verticalAlignment = Alignment.CenterVertically,
                                                            horizontalArrangement = Arrangement.SpaceBetween,
                                                        ) {
                                                            val roleLabel = when (msg.role) {
                                                                "user" -> stringResource(R.string.context_role_user)
                                                                "assistant" -> stringResource(R.string.context_role_assistant)
                                                                "toolResult" -> stringResource(R.string.context_role_tool_result)
                                                                else -> msg.role.uppercase(Locale.US)
                                                            }
                                                            SokamiStatusPill(
                                                                label = roleLabel,
                                                                accentColor = when (msg.role) {
                                                                    "user" -> cs.primary
                                                                    "toolResult" -> semantic.accentAmber
                                                                    else -> cs.onSurfaceVariant
                                                                },
                                                                containerColor = cs.surfaceContainerHigh,
                                                                showDot = false,
                                                            )
                                                            Text(
                                                                text = stringResource(
                                                                    R.string.context_inspector_approx_tokens_fmt,
                                                                    formatIntGrouped(msg.estimatedTokens),
                                                                ),
                                                                style = MaterialTheme.typography.labelSmall.tabularNums(),
                                                                color = cs.onSurfaceVariant,
                                                            )
                                                        }
                                                        if (msg.preview.isNotBlank()) {
                                                            Text(
                                                                text = msg.preview,
                                                                style = MaterialTheme.typography.bodySmall,
                                                                color = cs.onSurface,
                                                                maxLines = 4,
                                                                overflow = TextOverflow.Ellipsis,
                                                            )
                                                        }
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }

                        Spacer(Modifier.height(4.dp))
                    }
                }
            }
        }
    }
    }
}

@Composable
private fun CacheBreakAlertCard(diagnostic: CacheBreakDiagnostic) {
    val semantic = LocalSokamiColors.current
    val cs = MaterialTheme.colorScheme
    val reasonLabel = when (diagnostic.reason) {
        "tools_changed" -> stringResource(R.string.context_cache_break_tools)
        "system_changed" -> stringResource(R.string.context_cache_break_system)
        "prefix_mutated" -> stringResource(R.string.context_cache_break_prefix)
        "params_changed" -> stringResource(R.string.context_cache_break_params)
        else -> stringResource(R.string.context_cache_break_ttl)
    }
    Surface(
        shape = RoundedCornerShape(18.dp),
        color = semantic.warningBg,
        border = BorderStroke(1.dp, semantic.warning.copy(alpha = 0.45f)),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Row(
            modifier = Modifier.padding(12.dp),
            verticalAlignment = Alignment.Top,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Icon(SokamiIcons.Warning, contentDescription = null, tint = semantic.warning, modifier = Modifier.size(17.dp))
            Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
                Text(
                    text = stringResource(R.string.context_inspector_cache_break_title, reasonLabel),
                    style = MaterialTheme.typography.labelMedium,
                    fontWeight = FontWeight.SemiBold,
                    color = cs.onSurface,
                )
                Text(
                    text = stringResource(
                        R.string.context_inspector_cache_break_meta_fmt,
                        formatIntGrouped(diagnostic.prevPromptTokens),
                        formatIntGrouped(diagnostic.cacheReadTokens),
                        formatIntGrouped(diagnostic.cacheWriteTokens),
                    ),
                    style = MaterialTheme.typography.labelSmall.tabularNums(),
                    color = cs.onSurfaceVariant,
                )
            }
        }
    }
}
