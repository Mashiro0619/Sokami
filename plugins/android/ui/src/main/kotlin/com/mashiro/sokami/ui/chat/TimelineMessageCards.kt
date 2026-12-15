package com.mashiro.sokami.ui.chat

import androidx.annotation.StringRes
import android.graphics.BitmapFactory
import android.util.Base64
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateContentSize
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.togetherWith
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import com.mashiro.sokami.ui.theme.LocalReducedMotion
import com.mashiro.sokami.ui.theme.SokamiMotion
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.gestures.rememberTransformableState
import androidx.compose.foundation.gestures.transformable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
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
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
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
import com.mashiro.sokami.ui.kit.SokamiExpressiveMenu
import com.mashiro.sokami.ui.kit.SokamiFloatingToolbar
import com.mashiro.sokami.ui.kit.SokamiIconButton
import com.mashiro.sokami.ui.kit.SokamiIcons
import com.mashiro.sokami.ui.kit.SokamiLinearWavyProgress
import com.mashiro.sokami.ui.kit.SokamiMenuAction
import com.mashiro.sokami.ui.kit.SokamiMenuGroup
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
import com.mashiro.sokami.ui.markdown.applySearchHighlight
import com.mashiro.sokami.ui.markdown.copyToClipboard
import com.mashiro.sokami.ui.markdown.findSearchMatchRanges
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

@OptIn(ExperimentalFoundationApi::class)
@Composable
internal fun UserMessageCard(
    canEdit: Boolean,
    canRetry: Boolean,
    turnId: String,
    item: ConversationItem.UserMessage,
    showToolbar: Boolean,
    canRewind: Boolean,
    remoteBitmapCache: MutableMap<String, ImageBitmap>,
    canLoadImages: Boolean,
    onLoadRemoteImage: suspend (String) -> Result<String>,
    onToggleToolbar: () -> Unit,
    onOpenLightbox: (ImageBitmap) -> Unit,
    onEdit: () -> Unit,
    onRetry: () -> Unit,
    onRewind: () -> Unit,
    onSelectText: () -> Unit,
    highlightQuery: String? = null,
) {
    val context = LocalContext.current
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current
    val haptics = LocalSokamiHaptics.current
    val scope = rememberCoroutineScope()
    val isLong = remember(item.text) { item.text.count { it == '\n' } >= 10 || item.text.length > 650 }
    var expanded by remember(item.id) { mutableStateOf(false) }
    LaunchedEffect(item.id, highlightQuery) {
        if (!highlightQuery.isNullOrBlank() && findSearchMatchRanges(item.text, highlightQuery).isNotEmpty()) {
            expanded = true
        }
    }

    Column(
        modifier = Modifier.fillMaxWidth(),
        horizontalAlignment = Alignment.End,
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        // Inline local image attachments (with non-empty base64) + lazy local/remote attachment refs
        val inlineImages = remember(item.attachments) {
            item.attachments.filter { it.isImage && it.base64Data.isNotBlank() }
        }
        val inlineIds = remember(inlineImages) { inlineImages.mapTo(HashSet()) { it.id } }
        val lazyImgRefs = remember(item.attachmentRefs, inlineIds) {
            item.attachmentRefs.filter { it.isImage && !it.resourceId.isNullOrBlank() && it.id !in inlineIds }
        }
        if (inlineImages.isNotEmpty() || lazyImgRefs.isNotEmpty()) {
            Row(
                modifier = Modifier.horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                inlineImages.forEach { att ->
                    val thumb by rememberBase64Thumbnail(att.id, att.base64Data, maxDimPx = 256)
                    val bmp = thumb
                    if (bmp != null) {
                        Image(
                            bitmap = bmp,
                            contentDescription = att.filename,
                            contentScale = ContentScale.Crop,
                            modifier = Modifier
                                .size(104.dp)
                                .clip(RoundedCornerShape(18.dp))
                                .border(0.5.dp, semantic.border, RoundedCornerShape(18.dp))
                                .clickable {
                                    haptics.click()
                                    scope.launch {
                                        val full = AttachmentBitmapPool.getOrDecodeBase64(
                                            "full:${att.id}",
                                            att.base64Data,
                                            maxDimPx = 2048,
                                        ) ?: bmp
                                        onOpenLightbox(full)
                                    }
                                },
                        )
                    } else {
                        Surface(
                            shape = RoundedCornerShape(18.dp),
                            color = cs.surfaceContainerHigh,
                            modifier = Modifier.size(104.dp),
                        ) {
                            Box(contentAlignment = Alignment.Center) {
                                SokamiCircularWavyProgress(size = 24.dp)
                            }
                        }
                    }
                }
                lazyImgRefs.forEach { ref ->
                    val resId = ref.resourceId!!
                    val missingAtFork = resId in item.missingResourceIds
                    var retryAttempt by remember(resId, missingAtFork) { mutableIntStateOf(0) }
                    val manualCheck = missingAtFork && retryAttempt == 0
                    val thumbState = if (manualCheck) null else rememberResourceThumbnailState(
                        resourceId = resId,
                        retryKey = retryAttempt,
                        maxDimPx = 256,
                        canLoad = canLoadImages,
                        onLoadDataUrl = onLoadRemoteImage,
                    ).value
                    val cached = (thumbState as? ResourceImageLoadState.Ready)?.bitmap
                        ?: if (missingAtFork) null else remoteBitmapCache[resId]
                    when {
                        cached != null -> {
                            Image(
                                bitmap = cached,
                                contentDescription = ref.filename.ifBlank { stringResource(R.string.chat_edit_missing_attachment) },
                                contentScale = ContentScale.Crop,
                                modifier = Modifier
                                    .size(104.dp)
                                    .clip(RoundedCornerShape(18.dp))
                                    .border(0.5.dp, semantic.border, RoundedCornerShape(18.dp))
                                    .clickable {
                                        haptics.click()
                                        onOpenLightbox(cached)
                                        if (!canLoadImages) return@clickable
                                        scope.launch {
                                            val full = AttachmentBitmapPool.getOrLoadDataUrl(
                                                "full:$resId",
                                                maxDimPx = 2048,
                                            ) { onLoadRemoteImage(resId) }
                                            if (full != null) onOpenLightbox(full)
                                        }
                                    },
                            )
                        }
                        manualCheck || thumbState is ResourceImageLoadState.Failed -> {
                            Surface(
                                enabled = canLoadImages,
                                onClick = {
                                    haptics.click()
                                    retryAttempt++
                                },
                                shape = RoundedCornerShape(18.dp),
                                color = cs.surfaceContainerHigh,
                                border = BorderStroke(0.5.dp, semantic.danger.copy(alpha = 0.35f)),
                                modifier = Modifier.size(104.dp),
                            ) {
                                Column(
                                    modifier = Modifier.fillMaxSize().padding(8.dp),
                                    verticalArrangement = Arrangement.Center,
                                    horizontalAlignment = Alignment.CenterHorizontally,
                                ) {
                                    Icon(SokamiIcons.Refresh, contentDescription = null, tint = semantic.danger, modifier = Modifier.size(18.dp))
                                    Spacer(Modifier.height(4.dp))
                                    Text(
                                        text = stringResource(when {
                                            !canLoadImages -> R.string.image_offline
                                            manualCheck -> R.string.fork_check_image
                                            else -> R.string.image_load_failed
                                        }),
                                        style = MaterialTheme.typography.labelSmall,
                                        color = cs.onSurfaceVariant,
                                        textAlign = TextAlign.Center,
                                        maxLines = 2,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                            }
                        }
                        else -> {
                            Surface(
                                shape = RoundedCornerShape(18.dp),
                                color = cs.surfaceContainerHigh,
                                modifier = Modifier.size(104.dp),
                            ) {
                                Box(contentAlignment = Alignment.Center) {
                                    SokamiCircularWavyProgress(size = 24.dp)
                                }
                            }
                        }
                    }
                }
            }
        }

        val otherAttachments = if (item.missingResourceIds.isEmpty()) item.attachmentCount
            else item.attachmentRefs.count { it.resourceId !in item.missingResourceIds }
        if (item.text.isNotBlank() || item.attachmentCount > 0 || item.missingResourceIds.isNotEmpty()) {
            val bubbleShape = RoundedCornerShape(topStart = 22.dp, topEnd = 22.dp, bottomStart = 22.dp, bottomEnd = 6.dp)
            BoxWithConstraints(
                modifier = Modifier.fillMaxWidth(),
                contentAlignment = Alignment.CenterEnd,
            ) {
                val bubbleMaxWidth = (maxWidth * 0.82f).coerceAtMost(540.dp)
                val reducedMotion = LocalReducedMotion.current
                Surface(
                    shape = bubbleShape,
                    color = cs.primaryContainer,
                    contentColor = cs.onPrimaryContainer,
                    modifier = Modifier
                        .widthIn(max = bubbleMaxWidth)
                        .clip(bubbleShape)
                        .combinedClickable(
                            onClick = {
                                haptics.click()
                                onToggleToolbar()
                            },
                            onLongClick = {
                                haptics.longPress()
                                onToggleToolbar()
                            },
                        ),
                ) {
                    Column(
                        modifier = Modifier
                            .padding(horizontal = 15.dp, vertical = 11.dp)
                            .animateContentSize(SokamiMotion.satinSpatial(reducedMotion)),
                    ) {
                        if (item.delivery != UserMessageDelivery.NORMAL) {
                            Text(
                                text = stringResource(
                                    if (item.delivery == UserMessageDelivery.STEER) R.string.delivery_steer else R.string.delivery_queue,
                                ),
                                style = MaterialTheme.typography.labelSmall,
                                color = cs.onPrimaryContainer.copy(alpha = 0.86f),
                                fontWeight = FontWeight.Bold,
                                modifier = Modifier.padding(bottom = 3.dp),
                            )
                        }
                        if (item.text.isNotBlank()) {
                            val highlightedUserText = remember(item.text, highlightQuery, cs.primary, cs.onPrimary) {
                                if (highlightQuery.isNullOrBlank()) {
                                    AnnotatedString(item.text)
                                } else {
                                    applySearchHighlight(
                                        text = item.text,
                                        query = highlightQuery,
                                        highlightStyle = SpanStyle(
                                            background = cs.primary,
                                            color = cs.onPrimary,
                                            fontWeight = FontWeight.SemiBold,
                                        ),
                                    )
                                }
                            }
                            Text(
                                text = highlightedUserText,
                                style = MaterialTheme.typography.bodyLarge,
                                maxLines = if (isLong && !expanded) 8 else Int.MAX_VALUE,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                        if (isLong) {
                            Text(
                                text = stringResource(if (expanded) R.string.chat_show_less else R.string.chat_show_more),
                                style = MaterialTheme.typography.labelMedium,
                                fontWeight = FontWeight.SemiBold,
                                color = cs.onPrimaryContainer,
                                modifier = Modifier
                                    .padding(top = 5.dp)
                                    .clickable {
                                        haptics.click()
                                        expanded = !expanded
                                    },
                            )
                        }
                        if (otherAttachments > 0 && inlineImages.isEmpty() && lazyImgRefs.none { it.resourceId !in item.missingResourceIds }) {
                            Text(
                                text = stringResource(R.string.user_attachments_count, otherAttachments),
                                style = MaterialTheme.typography.labelSmall,
                                color = cs.onPrimaryContainer.copy(alpha = 0.78f),
                                modifier = Modifier.padding(top = 4.dp),
                            )
                        }
                        if (item.missingResourceIds.isNotEmpty()) ForkResourceNotice(item)
                    }
                }
            }
        }

        AnimatedVisibility(visible = showToolbar) {
            SokamiFloatingToolbar(expanded = true) {
                SokamiIconButton(
                    onClick = {
                        haptics.confirm()
                        copyToClipboard(context, "sokami_msg", item.text)
                        onToggleToolbar()
                    },
                    hapticClick = false,
                ) {
                    Icon(SokamiIcons.Copy, contentDescription = stringResource(R.string.action_copy), modifier = Modifier.size(18.dp))
                }
                if (canEdit) SokamiIconButton(onClick = onEdit) {
                    Icon(SokamiIcons.Edit, contentDescription = stringResource(R.string.chat_action_edit), modifier = Modifier.size(18.dp))
                }
                if (canRetry) SokamiIconButton(onClick = onRetry) {
                    Icon(SokamiIcons.Refresh, contentDescription = stringResource(R.string.action_retry), modifier = Modifier.size(18.dp))
                }
                if (canRewind) {
                    SokamiIconButton(onClick = onRewind) {
                        Icon(SokamiIcons.Undo, contentDescription = stringResource(R.string.chat_action_rewind), modifier = Modifier.size(18.dp))
                    }
                }
                SokamiIconButton(onClick = onSelectText) {
                    Icon(SokamiIcons.SelectText, contentDescription = stringResource(R.string.chat_action_select), modifier = Modifier.size(18.dp))
                }
            }
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
internal fun AssistantMessageCard(
    canRetry: Boolean,
    canFork: Boolean,
    turnId: String,
    item: ConversationItem.AssistantMessage,
    isStreaming: Boolean,
    renderMode: TraceItemRenderMode,
    markdownScale: Float,
    canRewind: Boolean,
    onInspectThinking: (blockIndex: Int) -> Unit,
    onRetry: () -> Unit,
    onFork: () -> Unit,
    onRewind: () -> Unit,
    onSelectText: (String) -> Unit,
    highlightQuery: String? = null,
) {
    val context = LocalContext.current
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current
    val haptics = LocalSokamiHaptics.current

    val firstTextIdx = remember(item.blocks) {
        item.blocks.indices.firstOrNull { idx -> isVisibleTextBlock(item, item.blocks[idx], idx) } ?: -1
    }
    val startIndex = if (renderMode == TraceItemRenderMode.WITHOUT_LEADING_THINKING && firstTextIdx >= 0) firstTextIdx else 0
    val fullText = remember(item.blocks, startIndex, isStreaming) {
        if (isStreaming) "" else item.blocks.drop(startIndex).filterIsInstance<AssistantBlock.Text>().joinToString("\n\n") { it.text }.trim()
    }
    var copied by remember(item.id) { mutableStateOf(false) }
    var moreMenuOpen by remember(item.id) { mutableStateOf(false) }
    var showErrorDetails by remember(item.id) { mutableStateOf(false) }

    LaunchedEffect(copied) {
        if (copied) {
            delay(2_000L)
            copied = false
        }
    }

    Column(
        modifier = Modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        // Retry notice banner
        item.retrying?.let { r ->
            Surface(
                shape = RoundedCornerShape(14.dp),
                color = semantic.warningBg,
                modifier = Modifier.fillMaxWidth(),
            ) {
                Column(modifier = Modifier.padding(10.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(
                        text = stringResource(
                            R.string.retrying_label,
                            r.attempt,
                            r.maxAttempts,
                            stringResource(modelErrorTitleRes(r.errorCode)),
                        ),
                        style = MaterialTheme.typography.labelMedium.tabularNums(),
                        color = semantic.warning,
                    )
                    SokamiLinearWavyProgress(color = semantic.warning)
                }
            }
        }

        // Render Thinking (MD3E pill) + Text blocks in order
        item.blocks.forEachIndexed { idx, block ->
            if (idx < startIndex) return@forEachIndexed
            when (block) {
                is AssistantBlock.Thinking -> {
                    if (isVisibleThinkingBlock(item, block, idx)) {
                        val isThinkingLive = isStreaming && isThinkingInProgress(item, block, idx)
                        ThinkingTracePill(
                            block = block,
                            startedAt = item.startedAt,
                            isLive = isThinkingLive,
                            onInspect = { onInspectThinking(idx) },
                        )
                    }
                }
                is AssistantBlock.Text -> {
                    if (block.content.hasText) {
                        SokamiMarkdown(
                            text = block.content,
                            streaming = isStreaming && idx == item.blocks.lastIndex,
                            scale = markdownScale,
                            highlightQuery = highlightQuery,
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }
                }
                is AssistantBlock.ToolCallRef -> Unit
            }
        }

        // Quiet waiting indicator before first token arrives (no boxy card)
        AnimatedVisibility(
            visible = isStreaming && item.blocks.isEmpty(),
            enter = fadeIn(),
            exit = fadeOut(),
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                modifier = Modifier.padding(vertical = 2.dp),
            ) {
                SokamiCircularWavyProgress(size = 15.dp)
                Text(
                    text = stringResource(R.string.chat_thinking_in_progress),
                    style = MaterialTheme.typography.bodySmall,
                    color = cs.onSurfaceVariant,
                )
            }
        }

        if (item.outcome == "truncated") {
            Text(
                text = stringResource(R.string.chat_reply_truncated),
                style = MaterialTheme.typography.bodySmall,
                color = semantic.warning,
                modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
            )
        }

        // Model error card
        AnimatedVisibility(
            visible = item.error != null,
            enter = expandVertically() + fadeIn(),
            exit = shrinkVertically() + fadeOut(),
        ) {
            item.error?.let { err ->
                Surface(
                    shape = RoundedCornerShape(16.dp),
                    color = semantic.dangerBg,
                    border = BorderStroke(1.dp, semantic.danger.copy(alpha = 0.45f)),
                    modifier = Modifier
                        .fillMaxWidth()
                        .semantics { liveRegion = LiveRegionMode.Polite },
                ) {
                    Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text(
                            text = stringResource(modelErrorTitleRes(err.code)),
                            style = MaterialTheme.typography.labelMedium,
                            color = semantic.danger,
                            fontWeight = FontWeight.Bold,
                        )
                        val detailToggleLabel = stringResource(
                            if (showErrorDetails) R.string.model_error_hide_details else R.string.model_error_show_details,
                        )
                        Text(
                            text = "$detailToggleLabel (${err.code})",
                            style = MaterialTheme.typography.labelSmall,
                            color = cs.onSurfaceVariant,
                            modifier = Modifier
                                .clickable { showErrorDetails = !showErrorDetails }
                                .padding(vertical = 2.dp),
                        )
                        AnimatedVisibility(visible = showErrorDetails) {
                            Text(
                                text = err.message,
                                style = MaterialTheme.typography.bodySmall,
                                color = cs.onSurface,
                            )
                        }
                    }
                }
            }
        }

        // Persistent low-noise bottom action row on completed assistant replies (including 0-token errors with retry)
        val reducedMotion = LocalReducedMotion.current
        AnimatedVisibility(
            visible = assistantActionRowVisible(
                isStreaming = isStreaming,
                fullText = fullText,
                hasError = item.error != null,
                canRetry = canRetry,
            ),
            enter = fadeIn(SokamiMotion.quickFloat(reducedMotion)),
            exit = fadeOut(SokamiMotion.quickFloat(reducedMotion)),
        ) {
            val actionTint = cs.onSurfaceVariant.copy(alpha = 0.78f)
            val forkLabel = stringResource(R.string.chat_action_fork)
            val rewindLabel = stringResource(R.string.chat_action_rewind)
            Row(
                modifier = Modifier.offset(x = (-12).dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(0.dp),
            ) {
                if (fullText.isNotEmpty()) {
                    SokamiIconButton(
                        onClick = {
                            haptics.confirm()
                            if (copyToClipboard(context, "sokami_reply", fullText)) {
                                copied = true
                            }
                        },
                        hapticClick = false,
                        modifier = Modifier.size(44.dp),
                    ) {
                        AnimatedContent(
                            targetState = copied,
                            transitionSpec = {
                                (fadeIn(SokamiMotion.quickFloat(reducedMotion)) + scaleIn(initialScale = 0.8f)) togetherWith
                                    fadeOut(SokamiMotion.quickFloat(reducedMotion))
                            },
                            label = "replyCopyIcon",
                        ) { isCopied ->
                            Icon(
                                imageVector = if (isCopied) SokamiIcons.Check else SokamiIcons.Copy,
                                contentDescription = stringResource(R.string.action_copy),
                                tint = if (isCopied) semantic.success else actionTint,
                                modifier = Modifier.size(17.dp),
                            )
                        }
                    }
                }
                if (canRetry) SokamiIconButton(
                    onClick = onRetry,
                    modifier = Modifier.size(44.dp),
                ) {
                    Icon(
                        imageVector = SokamiIcons.Refresh,
                        contentDescription = stringResource(R.string.action_retry),
                        tint = actionTint,
                        modifier = Modifier.size(17.dp),
                    )
                }
                if (fullText.isNotEmpty()) {
                    SokamiIconButton(
                        onClick = { onSelectText(fullText) },
                        modifier = Modifier.size(44.dp),
                    ) {
                        Icon(
                            imageVector = SokamiIcons.SelectText,
                            contentDescription = stringResource(R.string.chat_action_select),
                            tint = actionTint,
                            modifier = Modifier.size(17.dp),
                        )
                    }
                }
                if (canFork || canRewind) Box {
                    SokamiIconButton(
                        onClick = { moreMenuOpen = true },
                        modifier = Modifier.size(44.dp),
                    ) {
                        Icon(
                            imageVector = SokamiIcons.MoreVert,
                            contentDescription = stringResource(R.string.chat_action_more),
                            tint = actionTint,
                            modifier = Modifier.size(17.dp),
                        )
                    }
                    SokamiExpressiveMenu(
                        expanded = moreMenuOpen,
                        onDismissRequest = { moreMenuOpen = false },
                        groups = listOf(
                            SokamiMenuGroup(
                                actions = buildList {
                                    if (canFork) add(
                                        SokamiMenuAction(
                                            label = forkLabel,
                                            icon = SokamiIcons.Fork,
                                            onClick = onFork,
                                        ),
                                    )
                                    if (canRewind) {
                                        add(
                                            SokamiMenuAction(
                                                label = rewindLabel,
                                                icon = SokamiIcons.Undo,
                                                destructive = true,
                                                onClick = onRewind,
                                            ),
                                        )
                                    }
                                },
                            ),
                        ),
                    )
                }
            }
        }
    }
}

// ---- Official MD3E 1.6 Mobile Trace Pills & Full-Width ModalBottomSheet Inspector ----

@StringRes
internal fun modelErrorTitleRes(code: String): Int = when (code) {
    "model.unauthorized", "model.missing_api_key" -> R.string.model_error_unauthorized
    "model.forbidden" -> R.string.model_error_forbidden
    "model.rate_limited" -> R.string.model_error_rate_limited
    "model.quota_exceeded" -> R.string.model_error_quota_exceeded
    "model.context_overflow" -> R.string.model_error_context_overflow
    "model.network" -> R.string.model_error_network
    "model.timeout" -> R.string.model_error_timeout
    "model.server_error" -> R.string.model_error_server
    "model.invalid_request" -> R.string.model_error_invalid_request
    "model.not_found" -> R.string.model_error_not_found
    else -> R.string.model_error_generic
}

internal fun assistantActionRowVisible(
    isStreaming: Boolean,
    fullText: String,
    hasError: Boolean,
    canRetry: Boolean,
): Boolean = !isStreaming && (fullText.isNotEmpty() || (hasError && canRetry))


