package com.mashiro.sokami.ui.chat

import android.graphics.BitmapFactory
import android.util.Base64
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
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imeNestedScroll
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.text.input.KeyboardCapitalization
import com.mashiro.sokami.ui.kit.sokamiPressScale
import com.mashiro.sokami.ui.theme.LocalReducedMotion
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.referentialEqualityPolicy
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.nestedscroll.NestedScrollConnection
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import androidx.compose.ui.input.nestedscroll.nestedScroll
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
import com.mashiro.sokami.core.BackendKind
import com.mashiro.sokami.core.CompactionCheckpoint
import com.mashiro.sokami.core.HistoryEntryTooLarge
import com.mashiro.sokami.core.HistoryPosition
import com.mashiro.sokami.core.HistoryPositionExpired
import com.mashiro.sokami.core.ConversationItem
import com.mashiro.sokami.core.FileOpBatch
import com.mashiro.sokami.core.InterruptReason
import com.mashiro.sokami.core.PermissionMode
import com.mashiro.sokami.core.SensitiveMeta
import com.mashiro.sokami.core.SessionMarker
import com.mashiro.sokami.core.SessionHistoryCursor
import com.mashiro.sokami.core.SessionHistoryReader
import com.mashiro.sokami.core.SessionAction
import com.mashiro.sokami.core.SearchHit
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
import com.mashiro.sokami.ui.markdown.UnifiedDiffView
import com.mashiro.sokami.ui.markdown.copyToClipboard
import com.mashiro.sokami.ui.markdown.estimateSearchScrollOffsetPx
import com.mashiro.sokami.ui.markdown.findSearchMatchRanges
import com.mashiro.sokami.ui.theme.LocalSokamiColors
import com.mashiro.sokami.ui.theme.LocalSokamiHaptics
import com.mashiro.sokami.ui.theme.SokamiMonoFontFamily
import com.mashiro.sokami.ui.theme.SyncDialogSystemBars
import com.mashiro.sokami.ui.theme.tabularNums
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import java.text.NumberFormat
import java.util.Locale

// Compare geometry by value. scrollToItem itself triggers another layout pass.
internal data class TimelineTail(
    val count: Int,
    val lastVisible: Int,
    val overflow: Int,
    val viewport: Int,
    val canAdvance: Boolean,
) {
    fun needsScroll(): Boolean = count > 1 && viewport > 0 && lastVisible >= 0 && canAdvance &&
        (lastVisible < count - 1 || overflow > 4)
}

private fun LazyListState.tailLayout(): TimelineTail {
    val info = layoutInfo
    val last = info.visibleItemsInfo.lastOrNull()
    return TimelineTail(
        count = info.totalItemsCount,
        lastVisible = last?.index ?: -1,
        overflow = last?.let { it.offset + it.size - info.viewportEndOffset } ?: 0,
        viewport = info.viewportEndOffset - info.afterContentPadding,
        canAdvance = canScrollForward,
    )
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun ExpressiveMessageTimeline(
    viewport: SessionViewport,
    backend: BackendKind,
    liveTurns: List<TurnEntry>,
    sessionActions: Set<SessionAction>,
    todos: SessionTodoState?,
    fileBatches: List<FileOpBatch>,
    markdownScale: Float,
    showSensitivePlaintext: Boolean,
    scrollToHit: SearchHit?,
    onScrolledToHit: () -> Unit,
    liveOlderCursor: SessionHistoryCursor?,
    liveTurnOffset: Int,
    historyReader: SessionHistoryReader?,
    onHistoryUnavailable: () -> Unit,
    onHistoryExpired: () -> Unit,
    onDecryptSensitive: (String) -> String?,
    onUndoFileBatch: (String) -> Unit,
    onLoadRemoteImageDataUrl: suspend (String) -> Result<String>,
    onRetryTurn: (turnId: String, itemId: String?) -> Unit,
    onEditTurn: (turnId: String, itemId: String, newText: String, onResult: (String?) -> Unit) -> Unit,
    onForkSession: () -> Unit,
    modifier: Modifier = Modifier,
    sessionId: String? = null,
    onRewindTurn: (suspend (turnId: String) -> Unit)? = null,
    liveCompactions: List<CompactionCheckpoint> = emptyList(),
    liveMarkers: List<SessionMarker> = emptyList(),
) {
    val cs = MaterialTheme.colorScheme
    val haptics = LocalSokamiHaptics.current
    val reducedMotion = LocalReducedMotion.current
    val scope = rememberCoroutineScope()
    val sheetBodyMaxHeight = (LocalConfiguration.current.screenHeightDp.dp * 0.56f).coerceIn(180.dp, 460.dp)
    val acceptedSends by viewport.confirmedSends.collectAsState()
    val reading = remember(viewport, acceptedSends, liveOlderCursor?.generation) { HistoryWindow() }
    val window = reading.page
    val turns = window?.turns ?: liveTurns
    val olderCursor = if (window != null) window.olderCursor else liveOlderCursor
    val compactions = window?.compactions ?: liveCompactions
    val markers = window?.markers ?: liveMarkers
    val listState = remember(sessionId, reading.target) { LazyListState() }
    val projection = remember(sessionId) { TimelineProjection() }
    val timeline = remember(turns, projection) { projection.project(turns) }
    val segments = timeline.segments

    var activeToolbarKey by remember(sessionId) { mutableStateOf<String?>(null) }
    var selectCopyText by remember(sessionId) { mutableStateOf<String?>(null) }
    var editingTurn by viewport.edit
    var lightboxImage by remember(sessionId) { mutableStateOf<ImageBitmap?>(null) }
    var traceInspectorTarget by remember(sessionId) { mutableStateOf<TraceInspectorTarget?>(null) }
    var inspectedCompaction by remember(sessionId) { mutableStateOf<CompactionCheckpoint?>(null) }
    var rewindCandidate by remember(sessionId) { mutableStateOf<Pair<String, Int>?>(null) }
    var isRewinding by remember(sessionId) { mutableStateOf(false) }
    var activeSearchHighlight by remember(sessionId) { mutableStateOf<SearchHit?>(null) }

    val isAnyTurnRunning = timeline.running || (window != null && liveTurns.lastOrNull()?.turn?.status == TurnStatus.RUNNING)
    fun laterTurnCount(index: Int): Int = when {
        index < 0 || turns[index].isPartial -> 0
        window == null -> turns.lastIndex - index
        liveTurns.isEmpty() -> 0
        else -> (liveTurnOffset + liveTurns.lastIndex - window.turnOffset - index).coerceAtLeast(0)
    }
    val turnIndexById = timeline.turnIndexById

    val compactionsAfterTurn = remember(compactions) {
        compactions.groupBy { it.afterTurnId.orEmpty() }
    }
    val markersByTurn = remember(markers) {
        markers.groupBy { it.turnId }
    }
    val lastSegmentKeyByTurn = timeline.lastSegmentKeyByTurn
    // A page may consist only of annotations whose owning turns are still on an earlier page.
    val leadingMeta = remember(markers, compactions, lastSegmentKeyByTurn) {
        mergeTurnMetaChronologically(
            markers.filter { it.turnId !in lastSegmentKeyByTurn },
            compactions.filter { it.afterTurnId.orEmpty() !in lastSegmentKeyByTurn },
        )
    }
    val leadingItemCount = leadingMeta.size + (if (olderCursor != null) 1 else 0)

    val remoteBitmapCache = remember(sessionId) { mutableStateMapOf<String, ImageBitmap>() }
    val batchById = remember(fileBatches) { fileBatches.associateBy { it.id } }

    // Pixel-accurate bottom detection keyed on `listState` so session switches never read a stale closure!
    val isAtBottom by remember(listState) {
        derivedStateOf {
            val info = listState.layoutInfo
            val total = info.totalItemsCount
            if (total <= 1) return@derivedStateOf true
            val lastVisible = info.visibleItemsInfo.lastOrNull() ?: return@derivedStateOf false
            lastVisible.index >= total - 1 && (lastVisible.offset + lastVisible.size) <= info.viewportEndOffset + 72
        }
    }
    val hit = scrollToHit?.takeIf { it.sessionId == sessionId }
    var restore by remember(viewport, acceptedSends) { mutableStateOf(viewport.anchor) }
    var userPinnedAway by remember(viewport) { mutableStateOf(restore != null || hit != null) }
    var readThrough by remember(viewport) { mutableStateOf(restore?.readThroughTurn ?: turns.lastOrNull()?.turn?.id) }
    val unread = readThrough?.let { turnIndexById[it] }?.let { turns.lastIndex - it } ?: 0
    val currentTail by rememberUpdatedState(turns.lastOrNull()?.turn?.id)
    val currentSegments by remember { mutableStateOf(segments, referentialEqualityPolicy()) }.apply { value = segments }
    val currentLeadingCount by rememberUpdatedState(leadingItemCount)
    val pendingPosition by rememberUpdatedState(restore != null || hit != null)
    var programmaticScrollInFlight by remember(sessionId) { mutableStateOf(false) }
    var readingOlder by remember(sessionId, olderCursor) { mutableStateOf(false) }

    // Read `listState.isScrollInProgress` strictly via `snapshotFlow` (never in composition),
    // and ignore programmatic Jump-to-Latest flights so tapping the pill never re-pins mid-animation!
    LaunchedEffect(listState, sessionId) {
        snapshotFlow { listState.isScrollInProgress to isAtBottom }
            .collect { (scrolling, atBottom) ->
                if (pendingPosition) return@collect
                if (scrolling && !atBottom && !programmaticScrollInFlight) {
                    userPinnedAway = true
                } else if (atBottom && reading.page == null) {
                    userPinnedAway = false
                }
            }
    }

    // Keep only IDs and a pixel offset. Never capture a layout from the previous page or during a jump.
    LaunchedEffect(viewport, listState) {
        snapshotFlow {
            if (pendingPosition || programmaticScrollInFlight) return@snapshotFlow null
            if (!userPinnedAway) return@snapshotFlow null
            val index = listState.firstVisibleItemIndex
            val row = listState.layoutInfo.visibleItemsInfo.firstOrNull { it.index >= maxOf(index, currentLeadingCount) }
                ?: return@snapshotFlow null
            val segment = currentSegments.getOrNull(row.index - currentLeadingCount)
                ?.takeIf { it.key == row.key } ?: return@snapshotFlow null
            ReadingAnchor(
                turnId = segment.turnId,
                segmentKey = segment.key,
                offsetPx = if (row.index == index) listState.firstVisibleItemScrollOffset else 0,
                readThroughTurn = readThrough,
                itemId = segment.anchorItemId(),
            )
        }.collect { anchor ->
            if (anchor != null) viewport.anchor = anchor
        }
    }

    LaunchedEffect(viewport, userPinnedAway, isAtBottom, hit, restore, currentTail) {
        if (hit == null && restore == null && !userPinnedAway && isAtBottom) {
            readThrough = currentTail
            viewport.anchor = null
        }
    }

    // Creation and confirmed sends by this window follow the latest item. Background work does not unpin a reader.
    LaunchedEffect(viewport, acceptedSends, listState) {
        if (hit == null && restore == null && window == null) {
            if (acceptedSends > 0L) activeSearchHighlight = null
            userPinnedAway = false
            val total = snapshotFlow { listState.layoutInfo.totalItemsCount }.first { it > 0 }
            if (!userPinnedAway) listState.scrollToItem(total - 1)
        }
    }

    // A manual scroll wins over an outstanding search or anchor request.
    val cancelPosition by rememberUpdatedState {
        restore = null
        if (hit != null) onScrolledToHit()
    }
    val scrollPinConnection = remember(sessionId) {
        object : NestedScrollConnection {
            override fun onPreScroll(available: Offset, source: NestedScrollSource): Offset {
                if (source == NestedScrollSource.UserInput && available.y != 0f) {
                    if (pendingPosition) cancelPosition()
                    if (available.y > 4f) userPinnedAway = true
                }
                return Offset.Zero
            }
        }
    }

    // Auto-follow true bottom after each layout pass AND preserve bottom when IME shrinks viewport
    val lastTurnStreaming = turns.lastOrNull()?.turn?.status == TurnStatus.RUNNING
    val currentStreaming by rememberUpdatedState(lastTurnStreaming)

    LaunchedEffect(sessionId, segments.size, compactions.size, markers.size) {
        if (!userPinnedAway && !pendingPosition && segments.isNotEmpty()) {
            val total = listState.layoutInfo.totalItemsCount
            if (total > 0) {
                listState.scrollToItem(total - 1)
            }
        }
    }

    LaunchedEffect(listState, sessionId) {
        var previousHeight: Int? = null
        snapshotFlow { listState.tailLayout() }.collect { tail ->
            val before = previousHeight
            previousHeight = tail.viewport
            val resized = before != null && (tail.viewport < before || before <= 0)
            if ((!currentStreaming && !resized) || !tail.needsScroll() || userPinnedAway || pendingPosition) {
                return@collect
            }
            // Let layout settle and give touch/IME input a chance to cancel or change the target.
            withFrameNanos { }
            if (userPinnedAway || pendingPosition || programmaticScrollInFlight || listState.isScrollInProgress) return@collect
            val current = listState.tailLayout()
            if (current.needsScroll()) listState.scrollToItem(current.count - 1)
        }
    }

    fun returnToLatest() {
        cancelPosition()
        activeSearchHighlight = null
        viewport.anchor = null
        userPinnedAway = false
        // Leaving a detached page creates a fresh list state. Cancelling a pending seek keeps the current list.
        if (reading.page == null) {
            val last = listState.layoutInfo.totalItemsCount - 1
            if (last >= 0) scope.launch { listState.scrollToItem(last) }
        }
        reading.close()
    }

    fun historyFailure(error: Throwable) {
        if (error is HistoryPositionExpired) {
            returnToLatest()
            onHistoryExpired()
        } else {
            onHistoryUnavailable()
        }
    }

    // Resolve one bounded page. Neither a distant search nor an old anchor should walk every intervening turn.
    LaunchedEffect(reading, hit, historyReader, restore, reading.target) {
        val saved = restore
        if (saved == null && hit == null) return@LaunchedEffect
        userPinnedAway = true
        val target = if (hit != null) segments.indexOfSearchHit(hit) else requireNotNull(saved).indexIn(segments)
        val turnId = hit?.turnId ?: saved?.turnId
        if (target < 0 && liveOlderCursor != null && sessionId != null && turnId != null) {
            if (historyReader == null && hit == null) return@LaunchedEffect
            val position = HistoryPosition.Target(liveOlderCursor.generation, turnId, if (hit != null) hit.itemId else saved?.itemId)
            if (historyReader != null && position != reading.target) {
                val result = reading.read(historyReader, sessionId, position)
                if (result.isSuccess) return@LaunchedEffect
                val error = requireNotNull(result.exceptionOrNull())
                if (error !is HistoryPositionExpired) cancelPosition()
                historyFailure(error)
                return@LaunchedEffect
            }
        }
        if (target >= 0) {
            val activeHit = hit?.takeIf { it.query.isNotBlank() }
            if (hit != null) activeSearchHighlight = activeHit
            val listIndex = leadingItemCount + target
            listState.scrollToItem(listIndex, if (hit == null) saved?.offsetPx ?: 0 else 0)
            if (activeHit != null) {
                val targetText = extractSegmentSearchText(segments[target])
                val matchStart = findSearchMatchRanges(targetText, activeHit.query).firstOrNull()?.first
                if (matchStart != null && targetText.isNotEmpty()) {
                    // Wait one frame for long-item expansion/measurement, then align match char offset in viewport.
                    withFrameNanos { }
                    val info = listState.layoutInfo
                    val measured = info.visibleItemsInfo.firstOrNull { it.index == listIndex }
                    val viewportHeight = (info.viewportEndOffset - info.viewportStartOffset).coerceAtLeast(0)
                    if (measured != null) {
                        val charOffsetPx = estimateSearchScrollOffsetPx(
                            itemHeightPx = measured.size,
                            viewportHeightPx = viewportHeight,
                            matchStartChar = matchStart,
                            totalChars = targetText.length,
                        )
                        if (charOffsetPx > 0) {
                            listState.scrollToItem(listIndex, charOffsetPx)
                        }
                    }
                }
            }
            userPinnedAway = window != null || !isAtBottom
        } else {
            historyFailure(HistoryPositionExpired())
            return@LaunchedEffect
        }
        restore = null
        if (hit != null) onScrolledToHit()
    }

    Box(modifier = modifier.fillMaxSize()) {
        Column(modifier = Modifier.fillMaxSize()) {
            if (window != null || reading.pending is HistoryPosition.Target) {
                Row(
                    modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Text(
                        stringResource(if (reading.pending is HistoryPosition.Target) R.string.history_loading else R.string.history_reading),
                        style = MaterialTheme.typography.labelLarge,
                        modifier = Modifier.weight(1f),
                    )
                    SokamiTonalButton(onClick = { returnToLatest() }) {
                        Text(stringResource(R.string.chat_scroll_bottom))
                    }
                }
            }
            if (activeSearchHighlight != null) {
                val hl = activeSearchHighlight!!
                Row(
                    modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Icon(
                        imageVector = SokamiIcons.Search,
                        contentDescription = null,
                        tint = cs.primary,
                        modifier = Modifier.size(16.dp),
                    )
                    Text(
                        text = hl.query,
                        style = MaterialTheme.typography.labelLarge,
                        color = cs.primary,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f),
                    )
                    SokamiTonalButton(onClick = { activeSearchHighlight = null }) {
                        Text(stringResource(R.string.action_clear))
                    }
                }
            }
            if (todos != null && todos.todos.isNotEmpty()) {
                SessionTodoBanner(todos = todos, sessionId = sessionId)
            }

            LazyColumn(
                state = listState,
                modifier = Modifier
                    .fillMaxSize()
                    .nestedScroll(scrollPinConnection)
                    .imeNestedScroll(),
                contentPadding = PaddingValues(horizontal = 16.dp, vertical = 14.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                if (olderCursor != null && sessionId != null) {
                    item(key = "history_older") {
                        SokamiOutlinedButton(
                            modifier = Modifier.fillMaxWidth(),
                            enabled = historyReader != null && !readingOlder && reading.pending == null,
                            onClick = {
                                if (historyReader == null || readingOlder) return@SokamiOutlinedButton
                                userPinnedAway = true
                                readingOlder = true
                                scope.launch {
                                    try {
                                        if (window == null) historyReader.readOlder(sessionId, olderCursor).onFailure(::historyFailure)
                                        else reading.read(historyReader, sessionId, HistoryPosition.Earlier(olderCursor)).onFailure(::historyFailure)
                                    } finally {
                                        readingOlder = false
                                    }
                                }
                            },
                        ) {
                            Text(stringResource(when {
                                historyReader == null -> R.string.history_offline
                                readingOlder -> R.string.history_loading
                                turns.firstOrNull()?.partialStart == true -> R.string.history_turn_earlier
                                else -> R.string.history_earlier
                            }))
                        }
                    }
                }
                itemsIndexed(
                    items = leadingMeta,
                    key = { _, meta ->
                        when (meta) {
                            is TurnMetaItem.Marker -> "marker_${meta.marker.seq}"
                            is TurnMetaItem.Compaction -> "checkpoint_${meta.checkpoint.id}"
                        }
                    },
                ) { _, meta ->
                    when (meta) {
                        is TurnMetaItem.Marker -> SessionMarkerDivider(marker = meta.marker)
                        is TurnMetaItem.Compaction -> CompactionCheckpointPill(
                            checkpoint = meta.checkpoint,
                            onInspect = { inspectedCompaction = meta.checkpoint },
                        )
                    }
                }
                itemsIndexed(
                    items = segments,
                    key = { _, it -> it.key },
                    contentType = { _, it -> it.contentTypeKey },
                ) { idx, seg ->
                    val prevSeg = segments.getOrNull(idx - 1)
                    if (prevSeg != null) {
                        val extraGap = when {
                            seg.turnId != prevSeg.turnId -> 14.dp
                            seg !is TimelineSegment.TurnFooter -> 4.dp
                            else -> 0.dp
                        }
                        if (extraGap > 0.dp) {
                            Spacer(Modifier.height(extraGap))
                        }
                    }
                    when (seg) {
                        is TimelineSegment.SingleItem -> {
                            val itemHighlightQuery = activeSearchHighlight?.takeIf { hl ->
                                hl.query.isNotBlank() && (
                                    hl.itemId == seg.item.id ||
                                        (hl.itemId == null && hl.turnId == seg.turnId)
                                    )
                            }?.query
                            when (val item = seg.item) {
                                is ConversationItem.UserMessage -> {
                                    val tIdx = turnIndexById[seg.turnId] ?: -1
                                    val canReplay = !isAnyTurnRunning && turns.canReplayAt(tIdx)
                                    val laterTurns = laterTurnCount(tIdx)
                                    UserMessageCard(
                                        turnId = seg.turnId,
                                        item = item,
                                        showToolbar = activeToolbarKey == item.id,
                                        canEdit = SessionAction.EDIT in sessionActions && canReplay,
                                        canRetry = SessionAction.RETRY in sessionActions && canReplay,
                                        canRewind = SessionAction.REWIND in sessionActions && onRewindTurn != null && !isAnyTurnRunning && laterTurns > 0,
                                        remoteBitmapCache = remoteBitmapCache,
                                        canLoadImages = backend != BackendKind.REMOTE || historyReader != null,
                                        onLoadRemoteImage = onLoadRemoteImageDataUrl,
                                        onToggleToolbar = {
                                            activeToolbarKey = if (activeToolbarKey == item.id) null else item.id
                                        },
                                        onOpenLightbox = { lightboxImage = it },
                                        onEdit = {
                                            activeToolbarKey = null
                                            editingTurn = MessageEdit(seg.turnId, item)
                                        },
                                        onRetry = {
                                            activeToolbarKey = null
                                            onRetryTurn(seg.turnId, item.id)
                                        },
                                        onRewind = {
                                            activeToolbarKey = null
                                            rewindCandidate = seg.turnId to laterTurns
                                        },
                                        onSelectText = {
                                            activeToolbarKey = null
                                            selectCopyText = item.text
                                        },
                                        highlightQuery = itemHighlightQuery,
                                    )
                                }
                                is ConversationItem.AssistantMessage -> {
                                    val tIdx = turnIndexById[seg.turnId] ?: -1
                                    val laterTurns = laterTurnCount(tIdx)
                                    AssistantMessageCard(
                                        turnId = seg.turnId,
                                        item = item,
                                        isStreaming = seg.turnRunning && item.completedAt == null,
                                        renderMode = seg.renderMode,
                                        markdownScale = markdownScale,
                                        canFork = SessionAction.FORK in sessionActions && turns.getOrNull(tIdx)?.isPartial == false,
                                        canRetry = SessionAction.RETRY in sessionActions && !isAnyTurnRunning && turns.canReplayAt(tIdx),
                                        canRewind = SessionAction.REWIND in sessionActions && onRewindTurn != null && !isAnyTurnRunning && laterTurns > 0,
                                        onInspectThinking = { blockIndex ->
                                            traceInspectorTarget = TraceInspectorTarget.SingleThinking(item.id, blockIndex)
                                        },
                                        onRetry = {
                                            activeToolbarKey = null
                                            onRetryTurn(seg.turnId, null)
                                        },
                                        onFork = {
                                            activeToolbarKey = null
                                            onForkSession()
                                        },
                                        onRewind = {
                                            activeToolbarKey = null
                                            rewindCandidate = seg.turnId to laterTurns
                                        },
                                        onSelectText = { fullText ->
                                            activeToolbarKey = null
                                            selectCopyText = fullText
                                        },
                                        highlightQuery = itemHighlightQuery,
                                    )
                                }
                                is ConversationItem.ToolCall -> ToolTracePill(
                                    tool = item,
                                    fileBatch = item.fileBatchId?.let { batchById[it] },
                                    showSensitivePlaintext = showSensitivePlaintext,
                                    onDecryptSensitive = onDecryptSensitive,
                                    onUndoFileBatch = onUndoFileBatch,
                                    onInspect = {
                                        traceInspectorTarget = TraceInspectorTarget.SingleTool(item.id)
                                    },
                                )
                                is ConversationItem.PlanProposal -> PlanProposalTimelineCard(
                                    item = item,
                                    markdownScale = markdownScale,
                                )
                                is ConversationItem.ExecutorMessage -> ExecutorMessageCard(
                                    item = item,
                                    markdownScale = markdownScale,
                                )
                                is ConversationItem.ExecutorActivity -> ExecutorActivityPill(
                                    item = item,
                                    onInspect = {
                                        traceInspectorTarget = TraceInspectorTarget.SingleExecutorActivity(item.id)
                                    },
                                )
                                is ConversationItem.Deferred -> {
                                    var loading by remember(item) { mutableStateOf(false) }
                                    if (item.preview.isNotBlank()) Text(item.preview, maxLines = 6, overflow = TextOverflow.Ellipsis)
                                    SokamiTonalButton(
                                        enabled = historyReader != null && !loading,
                                        onClick = {
                                            if (sessionId == null || historyReader == null || loading) return@SokamiTonalButton
                                            loading = true
                                            scope.launch {
                                                try {
                                                    historyReader.readFullItem(sessionId, seg.turnId, item)
                                                        .onSuccess { loaded -> reading.expand(seg.turnId, item, loaded) }
                                                        .onFailure(::historyFailure)
                                                } finally {
                                                    loading = false
                                                }
                                            }
                                        },
                                    ) {
                                        Text(when {
                                            historyReader == null -> stringResource(R.string.history_offline)
                                            loading -> stringResource(R.string.history_loading)
                                            else -> stringResource(R.string.history_expand, item.bytes)
                                        })
                                    }
                                }
                                is ConversationItem.UnknownItem -> UnknownItemCard(item = item)
                            }
                            if (seg.item !is ConversationItem.UserMessage && seg.item.missingResourceIds.isNotEmpty()) {
                                ForkResourceNotice(seg.item)
                            }
                        }
                        is TimelineSegment.Trace -> TraceSegmentPill(
                            segment = seg,
                            batchById = batchById,
                            showSensitivePlaintext = showSensitivePlaintext,
                            onDecryptSensitive = onDecryptSensitive,
                            onUndoFileBatch = onUndoFileBatch,
                            onInspect = {
                                traceInspectorTarget = TraceInspectorTarget.SegmentTrace(seg.key)
                            },
                        )
                        is TimelineSegment.TurnFooter -> TurnFooterView(
                            entry = seg.entry,
                            backend = backend,
                            showStatusNotice = seg.showStatusNotice,
                            telemetry = seg.telemetry,
                        )
                    }
                    if (lastSegmentKeyByTurn[seg.turnId] == seg.key) {
                        val turnMeta = mergeTurnMetaChronologically(
                            markers = markersByTurn[seg.turnId].orEmpty(),
                            compactions = compactionsAfterTurn[seg.turnId].orEmpty(),
                        )
                        turnMeta.forEach { meta ->
                            Spacer(Modifier.height(6.dp))
                            when (meta) {
                                is TurnMetaItem.Marker -> SessionMarkerDivider(marker = meta.marker)
                                is TurnMetaItem.Compaction -> CompactionCheckpointPill(
                                    checkpoint = meta.checkpoint,
                                    onInspect = { inspectedCompaction = meta.checkpoint },
                                )
                            }
                        }
                    }
                }
                val later = window?.newerCursor
                if (later != null && sessionId != null) {
                    item(key = "history_newer") {
                        SokamiOutlinedButton(
                            modifier = Modifier.fillMaxWidth(),
                            enabled = historyReader != null && reading.pending == null,
                            onClick = {
                                if (historyReader == null || reading.pending != null) return@SokamiOutlinedButton
                                scope.launch {
                                    reading.read(historyReader, sessionId, HistoryPosition.Later(later)).onFailure(::historyFailure)
                                }
                            },
                        ) {
                            Text(stringResource(when {
                                historyReader == null -> R.string.history_offline
                                reading.pending is HistoryPosition.Later -> R.string.history_loading
                                turns.lastOrNull()?.partialEnd == true -> R.string.history_turn_later
                                else -> R.string.history_later
                            }))
                        }
                    }
                }
                // Trailing 1dp bottom sentinel so bottom auto-follow aligns cleanly
                item(key = "timeline_bottom_anchor") {
                    Spacer(Modifier.height(1.dp))
                }
            }
        }

        // Jump-to-latest floating pill when scrolled up (with live streaming cue while generating)
        AnimatedVisibility(
            visible = window == null && !pendingPosition && userPinnedAway && !isAtBottom && segments.isNotEmpty(),
            enter = fadeIn() + scaleIn(initialScale = 0.85f),
            exit = fadeOut() + scaleOut(targetScale = 0.85f),
            modifier = Modifier
                .align(Alignment.BottomCenter)
                .padding(bottom = 12.dp),
        ) {
            val jumpInteraction = remember { MutableInteractionSource() }
            Surface(
                onClick = {
                    haptics.click()
                    cancelPosition()
                    userPinnedAway = false
                    scope.launch {
                        programmaticScrollInFlight = true
                        try {
                            val total = listState.layoutInfo.totalItemsCount
                            if (total > 0) listState.animateScrollToItem(total - 1)
                        } finally {
                            programmaticScrollInFlight = false
                        }
                    }
                },
                interactionSource = jumpInteraction,
                shape = CircleShape,
                color = cs.primaryContainer,
                contentColor = cs.onPrimaryContainer,
                tonalElevation = 6.dp,
                shadowElevation = 4.dp,
                modifier = Modifier
                    .heightIn(min = 44.dp)
                    .sokamiPressScale(jumpInteraction, reducedMotion = reducedMotion),
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 16.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(7.dp),
                ) {
                    if (isAnyTurnRunning) {
                        SokamiCircularWavyProgress(size = 14.dp, color = cs.onPrimaryContainer)
                    } else {
                        Icon(SokamiIcons.ArrowDown, contentDescription = null, modifier = Modifier.size(16.dp))
                    }
                    Text(
                        if (unread > 0) stringResource(R.string.chat_scroll_new_turns, unread)
                        else stringResource(R.string.chat_scroll_bottom),
                        style = MaterialTheme.typography.labelLarge,
                    )
                }
            }
        }
    }

    // Select-Text Modal Sheet
    if (selectCopyText != null) {
        SokamiModalBottomSheet(onDismissRequest = { selectCopyText = null }) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 20.dp, vertical = 10.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Text(stringResource(R.string.chat_select_copy_title), style = MaterialTheme.typography.titleMedium)
                SelectionContainer {
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(max = sheetBodyMaxHeight)
                            .verticalScroll(rememberScrollState()),
                    ) {
                        Text(selectCopyText!!, style = MaterialTheme.typography.bodyLarge)
                    }
                }
                Spacer(Modifier.height(12.dp))
            }
        }
    }

    // Edit & Resend User Turn Modal Sheet
    editingTurn?.let { edit ->
        val editFocusRequester = remember(edit) { FocusRequester() }
        LaunchedEffect(edit) {
            try {
                editFocusRequester.requestFocus()
            } catch (_: Throwable) {
                // Sheet attaching
            }
        }
        SokamiModalBottomSheet(onDismissRequest = { editingTurn = null }, dismissible = !edit.submitting) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState())
                    .padding(horizontal = 20.dp, vertical = 10.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Text(stringResource(R.string.chat_edit_turn_title), style = MaterialTheme.typography.titleMedium)
                Text(
                    stringResource(if (edit.steer)
                        R.string.chat_edit_steer_hint else R.string.chat_edit_turn_hint),
                    style = MaterialTheme.typography.bodyMedium,
                )
                SokamiTonalTextField(
                    state = edit.text,
                    readOnly = edit.submitting,
                    errorText = edit.failure,
                    singleLine = false,
                    minHeight = 120.dp,
                    containerColor = LocalSokamiColors.current.cardSurface,
                    keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences),
                    focusRequester = editFocusRequester,
                )
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
                ) {
                    SokamiOutlinedButton(enabled = !edit.submitting, onClick = { editingTurn = null }) {
                        Text(stringResource(R.string.action_cancel))
                    }
                    SokamiPrimaryButton(
                        enabled = !edit.submitting && edit.text.text.isNotBlank(),
                        onClick = {
                            if (!edit.submitting) {
                                edit.submitting = true
                                edit.failure = null
                                onEditTurn(edit.turnId, edit.itemId, edit.text.text.toString().trim()) { error ->
                                    edit.submitting = false
                                    edit.failure = error
                                    if (error == null && editingTurn === edit) editingTurn = null
                                }
                            }
                        },
                    ) {
                        Text(stringResource(if (edit.submitting) R.string.chat_edit_sending else R.string.composer_send))
                    }
                }
                Spacer(Modifier.height(12.dp))
            }
        }
    }

    // Pinch-to-Zoom Image Lightbox Dialog
    lightboxImage?.let { bmp ->
        ImageLightboxDialog(bitmap = bmp, onDismiss = { lightboxImage = null })
    }

    // Rewind Confirmation Dialog
    rewindCandidate?.let { (turnId, laterCount) ->
        SokamiExpressiveDialog(
            onDismissRequest = { if (!isRewinding) rewindCandidate = null },
            title = stringResource(R.string.chat_rewind_title),
            body = stringResource(R.string.chat_rewind_body, laterCount),
            icon = SokamiIcons.Undo,
            destructive = true,
            confirmLabel = stringResource(R.string.chat_rewind_confirm),
            dismissLabel = stringResource(R.string.action_cancel),
            onConfirm = {
                if (!isRewinding) {
                    isRewinding = true
                    rewindCandidate = null
                    scope.launch {
                        try {
                            onRewindTurn?.invoke(turnId)
                        } finally {
                            isRewinding = false
                        }
                    }
                }
            },
        )
    }

    // Compaction Checkpoint Detail Modal Sheet
    inspectedCompaction?.let { selected ->
        val preview = compactions.firstOrNull { it.id == selected.id } ?: return@let
        var attempt by remember(preview) { mutableStateOf(0) }
        var result by remember(preview, attempt) { mutableStateOf<Result<CompactionCheckpoint>?>(null) }
        LaunchedEffect(sessionId, preview, attempt, historyReader) {
            if (preview.deferred && sessionId != null && historyReader != null && result?.isSuccess != true) {
                result = null
                result = historyReader.readCompaction(sessionId, preview)
            }
        }
        val cmp = result?.getOrNull() ?: preview
        val intFmt = remember { NumberFormat.getIntegerInstance() }
        SokamiModalBottomSheet(onDismissRequest = { inspectedCompaction = null }) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 20.dp, vertical = 10.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    SokamiShapeBadge(
                        icon = if (cmp.status == "failed") SokamiIcons.Warning else SokamiIcons.Compact,
                        shape = SokamiShapes.CookieBadge,
                        containerColor = if (cmp.status == "failed") LocalSokamiColors.current.dangerBg else cs.secondaryContainer,
                        contentColor = if (cmp.status == "failed") LocalSokamiColors.current.danger else cs.onSecondaryContainer,
                        size = 38.dp,
                        iconSize = 18.dp,
                    )
                    Column(modifier = Modifier.weight(1f)) {
                        Text(
                            text = when {
                                cmp.status == "failed" -> stringResource(R.string.timeline_compaction_failed)
                                cmp.trigger == "manual" -> stringResource(R.string.timeline_compaction_title)
                                else -> stringResource(R.string.timeline_compaction_auto)
                            },
                            style = MaterialTheme.typography.titleMedium,
                            fontWeight = FontWeight.SemiBold,
                        )
                        if (cmp.tokensBefore != null && cmp.tokensAfter != null) {
                            Text(
                                text = stringResource(
                                    R.string.timeline_compaction_tokens_fmt,
                                    intFmt.format(cmp.tokensBefore),
                                    intFmt.format(cmp.tokensAfter),
                                ),
                                style = MaterialTheme.typography.labelSmall.tabularNums(),
                                color = cs.onSurfaceVariant,
                            )
                        }
                    }
                }
                if (cmp.deferred) {
                    Text(stringResource(R.string.history_compaction_preview), style = MaterialTheme.typography.labelLarge)
                    val failed = result?.isFailure == true
                    Text(
                        text = stringResource(when {
                            historyReader == null -> R.string.history_offline
                            result?.exceptionOrNull() is HistoryEntryTooLarge -> R.string.history_compaction_too_large
                            failed -> R.string.history_read_failed
                            else -> R.string.history_loading
                        }),
                        style = MaterialTheme.typography.bodySmall,
                        color = if (failed) LocalSokamiColors.current.danger else cs.onSurfaceVariant,
                    )
                    if (failed && historyReader != null) {
                        SokamiOutlinedButton(onClick = { attempt++ }) { Text(stringResource(R.string.action_retry)) }
                    }
                }
                CheckpointBody(cmp, markdownScale, sheetBodyMaxHeight)
                Spacer(Modifier.height(10.dp))
            }
        }
    }

    // Native MD3E 1.6 Trace Inspector ModalBottomSheet (live-bound to `segments` for real-time updates)
    traceInspectorTarget?.let { target ->
        val resolvedSteps = remember(target, segments, batchById) {
            when (target) {
                is TraceInspectorTarget.SegmentTrace -> {
                    val seg = segments.firstOrNull { it is TimelineSegment.Trace && it.key == target.segmentKey } as? TimelineSegment.Trace
                    if (seg != null) flattenTraceSteps(seg.entries, seg.turnRunning, batchById) else emptyList()
                }
                is TraceInspectorTarget.SingleThinking -> {
                    val seg = segments.firstOrNull { it is TimelineSegment.SingleItem && it.item.id == target.itemId } as? TimelineSegment.SingleItem
                    val msg = seg?.item as? ConversationItem.AssistantMessage
                    val block = msg?.blocks?.getOrNull(target.blockIndex) as? AssistantBlock.Thinking
                    if (msg != null && block != null) {
                        listOf(
                            TraceSheetStep.Thinking(
                                id = "think_${msg.id}_${target.blockIndex}",
                                block = block,
                                startedAt = msg.startedAt,
                                isRunning = seg.turnRunning && isThinkingInProgress(msg, block, target.blockIndex),
                            ),
                        )
                    } else {
                        emptyList()
                    }
                }
                is TraceInspectorTarget.SingleTool -> {
                    val seg = segments.firstOrNull { it is TimelineSegment.SingleItem && it.item.id == target.itemId } as? TimelineSegment.SingleItem
                    val tool = seg?.item as? ConversationItem.ToolCall
                    if (tool != null) {
                        listOf(TraceSheetStep.Tool(tool = tool, fileBatch = tool.fileBatchId?.let { batchById[it] }))
                    } else {
                        emptyList()
                    }
                }
                is TraceInspectorTarget.SingleExecutorActivity -> {
                    val seg = segments.firstOrNull { it is TimelineSegment.SingleItem && it.item.id == target.itemId } as? TimelineSegment.SingleItem
                    val exec = seg?.item as? ConversationItem.ExecutorActivity
                    if (exec != null) listOf(TraceSheetStep.ExecutorActivity(exec)) else emptyList()
                }
            }
        }
        val totalDurationMs = remember(target, segments) {
            when (target) {
                is TraceInspectorTarget.SegmentTrace -> {
                    (segments.firstOrNull { it is TimelineSegment.Trace && it.key == target.segmentKey } as? TimelineSegment.Trace)
                        ?.summary?.totalDurationMs ?: 0L
                }
                else -> 0L
            }
        }
        val errorCount = remember(resolvedSteps) { resolvedSteps.count { it.isError } }

        if (resolvedSteps.isNotEmpty()) {
            TraceInspectorBottomSheet(
                sheetKey = target.sheetKey,
                steps = resolvedSteps,
                totalDurationMs = totalDurationMs,
                errorCount = errorCount,
                markdownScale = markdownScale,
                showSensitivePlaintext = showSensitivePlaintext,
                onDecryptSensitive = onDecryptSensitive,
                onUndoFileBatch = onUndoFileBatch,
                onDismiss = { traceInspectorTarget = null },
            )
        } else {
            LaunchedEffect(target) { traceInspectorTarget = null }
        }
    }
}

internal fun extractSegmentSearchText(segment: TimelineSegment): String {
    val item = (segment as? TimelineSegment.SingleItem)?.item ?: return ""
    return when (item) {
        is ConversationItem.UserMessage -> item.text
        is ConversationItem.AssistantMessage ->
            item.blocks.filterIsInstance<AssistantBlock.Text>().joinToString("\n\n") { it.text }
        is ConversationItem.PlanProposal -> item.markdown
        is ConversationItem.ExecutorMessage -> item.text
        else -> ""
    }
}

