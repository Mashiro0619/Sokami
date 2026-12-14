package com.mashiro.sokami.ui.chat

import com.mashiro.sokami.core.ActiveTurns
import com.mashiro.sokami.core.AssistantBlock
import com.mashiro.sokami.core.CompactionCheckpoint
import com.mashiro.sokami.core.ConversationItem
import com.mashiro.sokami.core.FileOpBatch
import com.mashiro.sokami.core.SessionMarker
import com.mashiro.sokami.core.ToolCallStatus
import com.mashiro.sokami.core.TurnEntry
import com.mashiro.sokami.core.TurnStatus
import com.mashiro.sokami.core.SearchHit
import kotlinx.collections.immutable.persistentHashMapOf
import kotlinx.collections.immutable.persistentListOf
import kotlinx.collections.immutable.toPersistentList
import kotlinx.serialization.json.Json
import java.util.Locale

internal val lenientJson = Json { ignoreUnknownKeys = true }

/** A retry can only be appended to the current last turn, so its predecessor is adjacent. */
internal fun List<TurnEntry>.canReplayAt(index: Int): Boolean {
    val entry = getOrNull(index) ?: return false
    return !entry.isPartial && entry.turn.executorName == null && getOrNull(index + 1)?.turn?.retryOf != entry.turn.id
}

// ---- Desktop-Parity Two-Level Trace Grouping (zero UI dependencies; unit-tested) ----

internal enum class TraceToolGroupKind { READ, SHELL, EDIT, OTHER }

internal enum class TraceItemRenderMode { ALL, LEADING_THINKING_ONLY, WITHOUT_LEADING_THINKING }

internal sealed interface TraceEntry {
    val key: String

    data class Single(
        val item: ConversationItem,
        val renderMode: TraceItemRenderMode = TraceItemRenderMode.ALL,
    ) : TraceEntry {
        override val key: String = if (renderMode == TraceItemRenderMode.LEADING_THINKING_ONLY) {
            "thinking_${item.id}"
        } else {
            "entry_${item.id}"
        }
    }

    data class ToolGroup(
        val groupKind: TraceToolGroupKind,
        val tools: List<ConversationItem.ToolCall>,
        val totalDurationMs: Long,
    ) : TraceEntry {
        override val key: String = "grp_${groupKind.name}_${tools.first().id}"
    }
}

internal data class TraceSummary(
    val totalSteps: Int,
    val thinkingCount: Int,
    val readCount: Int,
    val searchCount: Int,
    val shellCount: Int,
    val editCount: Int,
    val otherToolCount: Int,
    val errorCount: Int,
    val hasRunning: Boolean,
    val totalDurationMs: Long,
)

internal data class TurnTelemetrySummary(
    val modelName: String,
    val inputTokens: Int,
    val outputTokens: Int,
    val cacheReadTokens: Int,
    val tokensPerSecond: Double?,
    val ttftMs: Long?,
)

internal sealed interface TurnMetaItem {
    val sortTimestamp: Long
    val sortSeq: Long

    data class Marker(val marker: SessionMarker) : TurnMetaItem {
        override val sortTimestamp: Long = marker.createdAt
        override val sortSeq: Long = marker.seq
    }

    data class Compaction(val checkpoint: CompactionCheckpoint) : TurnMetaItem {
        override val sortTimestamp: Long = checkpoint.createdAt
        override val sortSeq: Long = checkpoint.afterSeq ?: 0L
    }
}

internal fun mergeTurnMetaChronologically(
    markers: List<SessionMarker>,
    compactions: List<CompactionCheckpoint>,
): List<TurnMetaItem> {
    if (markers.isEmpty() && compactions.isEmpty()) return emptyList()
    val combined = buildList(markers.size + compactions.size) {
        markers.forEach { add(TurnMetaItem.Marker(it)) }
        compactions.forEach { add(TurnMetaItem.Compaction(it)) }
    }
    return combined.sortedWith(
        compareBy<TurnMetaItem>(
            { if (it.sortTimestamp > 0L) it.sortTimestamp else Long.MAX_VALUE },
            { it.sortSeq },
        ),
    )
}

internal sealed interface TimelineSegment {
    val key: String
    val turnId: String
    val contentTypeKey: String

    data class SingleItem(
        override val turnId: String,
        val turnRunning: Boolean,
        val item: ConversationItem,
        val renderMode: TraceItemRenderMode = TraceItemRenderMode.ALL,
    ) : TimelineSegment {
        override val key: String = "item_${item.id}"
        override val contentTypeKey: String = item::class.simpleName ?: "single_item"
    }

    data class Trace(
        override val turnId: String,
        val turnRunning: Boolean,
        override val key: String,
        val entries: List<TraceEntry>,
        val summary: TraceSummary,
        val shouldAutoCollapse: Boolean,
    ) : TimelineSegment {
        override val contentTypeKey: String = "trace"
    }

    data class TurnFooter(
        val entry: TurnEntry,
        val showStatusNotice: Boolean,
        val telemetry: TurnTelemetrySummary?,
    ) : TimelineSegment {
        override val turnId: String = entry.turn.id
        override val key: String = "tf_${entry.turn.id}"
        override val contentTypeKey: String = "turn_footer"
    }
}

internal val READ_EXACT_TOOLS = setOf("read", "read_file", "read_workspace_file", "list", "list_files", "list_workspace_files")
internal val SEARCH_TOOLS = setOf("glob", "glob_files", "grep", "search_files", "search_workspace")
internal val SHELL_TOOLS = setOf("shell", "shell_status", "shell_wait", "shell_kill", "run_command", "shizuku_shell", "adb_shell")
internal val EDIT_TOOLS = setOf("edit", "edit_file", "write", "write_file", "delete_file", "move_file", "organize_files", "organize_downloads")
private val STANDALONE_TOOLS = setOf("ask_user", "propose_plan")

internal fun classifyToolKind(toolName: String): TraceToolGroupKind {
    val n = toolName.lowercase(Locale.US)
    return when {
        n in READ_EXACT_TOOLS || n in SEARCH_TOOLS -> TraceToolGroupKind.READ
        n in SHELL_TOOLS -> TraceToolGroupKind.SHELL
        n in EDIT_TOOLS -> TraceToolGroupKind.EDIT
        else -> TraceToolGroupKind.OTHER
    }
}

internal fun isThinkingInProgress(item: ConversationItem.AssistantMessage, block: AssistantBlock.Thinking, blockIndex: Int): Boolean =
    item.completedAt == null &&
        block.durationMs == null &&
        blockIndex == item.blocks.lastIndex

internal fun isVisibleThinkingBlock(item: ConversationItem.AssistantMessage, block: AssistantBlock, blockIndex: Int): Boolean =
    block is AssistantBlock.Thinking &&
        (isThinkingInProgress(item, block, blockIndex) || block.redacted || block.content.hasText)

internal fun isVisibleTextBlock(item: ConversationItem.AssistantMessage, block: AssistantBlock, blockIndex: Int): Boolean =
    block is AssistantBlock.Text &&
        (block.content.hasText || (item.completedAt == null && blockIndex == item.blocks.lastIndex))

private fun isInvisibleToolOnlyAssistant(item: ConversationItem): Boolean {
    if (item !is ConversationItem.AssistantMessage) return false
    if (item.error != null || item.retrying != null || item.outcome == "truncated") return false
    if (item.completedAt == null && item.blocks.isEmpty()) return false // keep waiting spinner visible!
    return item.blocks.noneIndexed { idx, b -> isVisibleThinkingBlock(item, b, idx) || isVisibleTextBlock(item, b, idx) }
}

private inline fun <T> List<T>.noneIndexed(predicate: (Int, T) -> Boolean): Boolean {
    for (i in indices) {
        if (predicate(i, this[i])) return false
    }
    return true
}

private inline fun <T> List<T>.anyIndexed(predicate: (Int, T) -> Boolean): Boolean {
    for (i in indices) {
        if (predicate(i, this[i])) return true
    }
    return false
}

private fun isThinkingOnlyAssistant(item: ConversationItem): Boolean {
    if (item !is ConversationItem.AssistantMessage) return false
    if (item.error != null || item.retrying != null || item.outcome == "truncated") return false
    return item.blocks.anyIndexed { idx, b -> isVisibleThinkingBlock(item, b, idx) } &&
        item.blocks.noneIndexed { idx, b -> isVisibleTextBlock(item, b, idx) }
}

private fun hasLeadingThinkingBeforeText(item: ConversationItem): Boolean {
    if (item !is ConversationItem.AssistantMessage || item.error != null) return false
    val firstTextIdx = item.blocks.indices.firstOrNull { idx -> isVisibleTextBlock(item, item.blocks[idx], idx) } ?: -1
    if (firstTextIdx <= 0) return false
    return (0 until firstTextIdx).any { idx -> isVisibleThinkingBlock(item, item.blocks[idx], idx) }
}

private fun isTraceCandidate(item: ConversationItem): Boolean = when (item) {
    // A historical resource warning must remain visible even when adjacent tool calls collapse.
    is ConversationItem.ToolCall -> item.missingResourceIds.isEmpty() && item.toolName !in STANDALONE_TOOLS
    is ConversationItem.AssistantMessage -> isThinkingOnlyAssistant(item)
    else -> false
}

private fun isGroupableTool(item: ConversationItem): Boolean =
    item is ConversationItem.ToolCall &&
        item.status == ToolCallStatus.COMPLETED &&
        item.sensitive == null &&
        item.fileBatchId == null

private data class RawTraceItem(
    val item: ConversationItem,
    val renderMode: TraceItemRenderMode,
)

private sealed interface RawSegment {
    data class Single(val item: ConversationItem, val renderMode: TraceItemRenderMode) : RawSegment
    data class Trace(val key: String, val items: MutableList<RawTraceItem>) : RawSegment
}

private fun computeTraceSummary(rawItems: List<RawTraceItem>): TraceSummary {
    var totalSteps = 0
    var thinkingCount = 0
    var readCount = 0
    var searchCount = 0
    var shellCount = 0
    var editCount = 0
    var otherToolCount = 0
    var errorCount = 0
    var hasRunning = false
    var totalDurationMs = 0L

    for ((item, renderMode) in rawItems) {
        when (item) {
            is ConversationItem.AssistantMessage -> {
                val firstTextIdx = if (renderMode == TraceItemRenderMode.LEADING_THINKING_ONLY) {
                    item.blocks.indices.firstOrNull { idx -> isVisibleTextBlock(item, item.blocks[idx], idx) } ?: item.blocks.size
                } else {
                    item.blocks.size
                }
                for (i in 0 until firstTextIdx) {
                    val b = item.blocks[i]
                    if (b !is AssistantBlock.Thinking) continue
                    if (isThinkingInProgress(item, b, i)) hasRunning = true
                    if (isVisibleThinkingBlock(item, b, i)) {
                        thinkingCount++
                        totalSteps++
                        totalDurationMs += (b.durationMs ?: 0L).coerceAtLeast(0L)
                    }
                }
            }
            is ConversationItem.ToolCall -> {
                totalSteps++
                if (item.status == ToolCallStatus.RUNNING) {
                    hasRunning = true
                } else if (item.status == ToolCallStatus.ERROR || item.status == ToolCallStatus.DENIED || item.status == ToolCallStatus.INTERRUPTED) {
                    errorCount++
                }
                totalDurationMs += (item.durationMs ?: 0L).coerceAtLeast(0L)
                val n = item.toolName.lowercase(Locale.US)
                when {
                    n in READ_EXACT_TOOLS -> readCount++
                    n in SEARCH_TOOLS -> searchCount++
                    n in SHELL_TOOLS -> shellCount++
                    n in EDIT_TOOLS -> editCount++
                    else -> otherToolCount++
                }
            }
            else -> Unit
        }
    }
    return TraceSummary(
        totalSteps = totalSteps,
        thinkingCount = thinkingCount,
        readCount = readCount,
        searchCount = searchCount,
        shellCount = shellCount,
        editCount = editCount,
        otherToolCount = otherToolCount,
        errorCount = errorCount,
        hasRunning = hasRunning,
        totalDurationMs = totalDurationMs,
    )
}

private fun summarizeTurnTelemetry(entry: TurnEntry): TurnTelemetrySummary? {
    if (entry.turn.status == TurnStatus.RUNNING) return null
    val assistants = entry.items.filterIsInstance<ConversationItem.AssistantMessage>()
    if (assistants.isEmpty()) return null
    val modelName = assistants.lastOrNull { it.modelName.isNotBlank() }?.modelName.orEmpty()
    val inputTokens = assistants.sumOf { it.usage?.inputTokens ?: 0 }
    val outputTokens = assistants.sumOf { it.usage?.outputTokens ?: 0 }
    val cacheRead = assistants.sumOf { it.usage?.cacheReadTokens ?: 0 }
    val lastTps = assistants.lastOrNull { it.tokensPerSecond != null }?.tokensPerSecond
    val lastTtft = assistants.lastOrNull { it.ttftMs != null }?.ttftMs
    if (modelName.isBlank() && inputTokens == 0 && outputTokens == 0 && lastTps == null && lastTtft == null) return null
    return TurnTelemetrySummary(
        modelName = modelName,
        inputTokens = inputTokens,
        outputTokens = outputTokens,
        cacheReadTokens = cacheRead,
        tokensPerSecond = lastTps,
        ttftMs = lastTtft,
    )
}

internal fun List<TimelineSegment>.indexOfSearchHit(hit: SearchHit): Int = indexOfHistoryItem(hit.turnId, hit.itemId)

internal fun List<TimelineSegment>.indexOfHistoryItem(turnId: String?, itemId: String?): Int {
    val primary = indexOfFirst {
        it.turnId == turnId && (itemId == null || it is TimelineSegment.SingleItem && it.item.id == itemId)
    }
    if (primary >= 0) return primary
    return indexOfFirst { segment ->
        segment.turnId == turnId && segment is TimelineSegment.Trace && segment.entries.any { step ->
            when (step) {
                is TraceEntry.Single -> step.item.id == itemId
                is TraceEntry.ToolGroup -> step.tools.any { it.id == itemId }
            }
        }
    }
}

internal fun groupTurnSegments(turns: List<TurnEntry>): List<TimelineSegment> {
    val out = ArrayList<TimelineSegment>(turns.size * 3)
    for (entry in turns) {
        out.addAll(groupSingleTurnSegments(entry))
    }
    return out
}

/** One window per selected session. A token update only changes the last turn's projection. */
internal class TimelineProjection {
    private var history: List<TurnEntry>? = null
    private var prefixSegments = persistentListOf<TimelineSegment>()
    private var prefixEndKeys = persistentHashMapOf<String, String>()
    private var prefixRunning = false
    private var tailId: String? = null
    private var positions: Map<String, Int> = emptyMap()

    data class Snapshot(
        val segments: List<TimelineSegment>,
        val turnIndexById: Map<String, Int>,
        val lastSegmentKeyByTurn: Map<String, String>,
        val running: Boolean,
    )

    fun project(turns: List<TurnEntry>): Snapshot {
        val last = turns.lastOrNull()
        val prefix = (turns as? ActiveTurns)?.history ?: turns.subList(0, turns.lastIndex.coerceAtLeast(0))
        val previous = history
        if (prefix !== previous) {
            if (previous == null || previous.size != prefix.size || prefix.indices.any { previous[it] !== prefix[it] }) {
                prefixSegments = groupTurnSegments(prefix).toPersistentList()
                val endKeys = persistentHashMapOf<String, String>().builder()
                for (segment in prefixSegments) endKeys[segment.turnId] = segment.key
                prefixEndKeys = endKeys.build()
                prefixRunning = prefix.any { it.turn.status == TurnStatus.RUNNING }
                positions = emptyMap()
            }
            history = prefix
        }
        if (tailId != last?.turn?.id || positions.size != turns.size) {
            tailId = last?.turn?.id
            positions = buildMap(turns.size) {
                turns.forEachIndexed { index, entry -> put(entry.turn.id, index) }
            }
        }
        val tail = if (last == null) emptyList() else groupSingleTurnSegments(last)
        val end = tail.lastOrNull()
        return Snapshot(
            prefixSegments.addingAll(tail), positions,
            if (end == null) prefixEndKeys else prefixEndKeys.putting(end.turnId, end.key),
            prefixRunning || last?.turn?.status == TurnStatus.RUNNING,
        )
    }
}

private fun groupSingleTurnSegments(entry: TurnEntry): List<TimelineSegment> {
    val out = ArrayList<TimelineSegment>(4)
    run {
        val turnId = entry.turn.id
        val running = entry.turn.status == TurnStatus.RUNNING
        val rawSegments = mutableListOf<RawSegment>()

        for (item in entry.items) {
            if (isInvisibleToolOnlyAssistant(item)) continue
            val prev = rawSegments.lastOrNull()
            when {
                isTraceCandidate(item) -> {
                    if (prev is RawSegment.Trace) {
                        prev.items.add(RawTraceItem(item, TraceItemRenderMode.ALL))
                    } else {
                        rawSegments.add(RawSegment.Trace(key = "trace_${turnId}_${item.id}", items = mutableListOf(RawTraceItem(item, TraceItemRenderMode.ALL))))
                    }
                }
                prev is RawSegment.Trace && hasLeadingThinkingBeforeText(item) -> {
                    // Mirror Desktop `trace-grouping.ts`: pull leading thinking of the reply into the preceding trace fold!
                    prev.items.add(RawTraceItem(item, TraceItemRenderMode.LEADING_THINKING_ONLY))
                    rawSegments.add(RawSegment.Single(item, TraceItemRenderMode.WITHOUT_LEADING_THINKING))
                }
                else -> {
                    rawSegments.add(RawSegment.Single(item, TraceItemRenderMode.ALL))
                }
            }
        }

        rawSegments.forEachIndexed { segIdx, raw ->
            when (raw) {
                is RawSegment.Single -> {
                    out.add(TimelineSegment.SingleItem(turnId, running, raw.item, raw.renderMode))
                }
                is RawSegment.Trace -> {
                    val entries = mutableListOf<TraceEntry>()
                    var i = 0
                    while (i < raw.items.size) {
                        val cur = raw.items[i]
                        if (cur.renderMode == TraceItemRenderMode.ALL && isGroupableTool(cur.item)) {
                            val firstTool = cur.item as ConversationItem.ToolCall
                            val kind = classifyToolKind(firstTool.toolName)
                            val run = mutableListOf(firstTool)
                            var j = i + 1
                            while (j < raw.items.size) {
                                val next = raw.items[j]
                                if (next.renderMode != TraceItemRenderMode.ALL || !isGroupableTool(next.item)) break
                                val nextTool = next.item as ConversationItem.ToolCall
                                if (classifyToolKind(nextTool.toolName) != kind) break
                                run.add(nextTool)
                                j++
                            }
                            if (run.size >= 2) {
                                entries.add(
                                    TraceEntry.ToolGroup(
                                        groupKind = kind,
                                        tools = run,
                                        totalDurationMs = run.sumOf { (it.durationMs ?: 0L).coerceAtLeast(0L) },
                                    ),
                                )
                                i = j
                                continue
                            }
                        }
                        entries.add(TraceEntry.Single(cur.item, cur.renderMode))
                        i++
                    }
                    val summary = computeTraceSummary(raw.items)
                    val hasFollowing = segIdx < rawSegments.lastIndex
                    val isSettled = hasFollowing || !running
                    val shouldAutoCollapse = isSettled && !summary.hasRunning && summary.totalSteps >= 2
                    out.add(
                        TimelineSegment.Trace(
                            turnId = turnId,
                            turnRunning = running,
                            key = raw.key,
                            entries = entries,
                            summary = summary,
                            shouldAutoCollapse = shouldAutoCollapse,
                        ),
                    )
                }
            }
        }

        val hasItemLevelError = entry.items.any { it is ConversationItem.AssistantMessage && it.error != null }
        val showStatusNotice = !entry.partialEnd && (entry.turn.status == TurnStatus.UNKNOWN || entry.turn.status == TurnStatus.INTERRUPTED ||
            (entry.turn.status == TurnStatus.FAILED && !hasItemLevelError))
        val telemetry = if (!entry.isPartial && !hasItemLevelError) summarizeTurnTelemetry(entry) else null
        if (showStatusNotice || telemetry != null) {
            out.add(TimelineSegment.TurnFooter(entry, showStatusNotice = showStatusNotice, telemetry = telemetry))
        }
    }
    return out
}

internal sealed interface TraceInspectorTarget {
    val sheetKey: String

    data class SegmentTrace(val segmentKey: String) : TraceInspectorTarget {
        override val sheetKey: String = "seg_$segmentKey"
    }

    data class SingleThinking(val itemId: String, val blockIndex: Int) : TraceInspectorTarget {
        override val sheetKey: String = "think_${itemId}_$blockIndex"
    }

    data class SingleTool(val itemId: String) : TraceInspectorTarget {
        override val sheetKey: String = "tool_$itemId"
    }

    data class SingleExecutorActivity(val itemId: String) : TraceInspectorTarget {
        override val sheetKey: String = "exec_$itemId"
    }
}

internal sealed interface TraceSheetStep {
    val id: String
    val isRunning: Boolean
    val isError: Boolean

    data class Thinking(
        override val id: String,
        val block: AssistantBlock.Thinking,
        val startedAt: Long,
        override val isRunning: Boolean,
    ) : TraceSheetStep {
        override val isError: Boolean = false
    }

    data class Tool(
        val tool: ConversationItem.ToolCall,
        val fileBatch: FileOpBatch?,
    ) : TraceSheetStep {
        override val id: String = "tool_${tool.id}"
        override val isRunning: Boolean = tool.status == ToolCallStatus.RUNNING
        override val isError: Boolean = tool.status == ToolCallStatus.ERROR || tool.status == ToolCallStatus.DENIED
    }

    data class ExecutorActivity(
        val item: ConversationItem.ExecutorActivity,
    ) : TraceSheetStep {
        override val id: String = "exec_${item.id}"
        override val isRunning: Boolean =
            item.status.equals("running", ignoreCase = true) || item.status.equals("in_progress", ignoreCase = true)
        override val isError: Boolean =
            item.status.equals("error", ignoreCase = true) || item.status.equals("failed", ignoreCase = true)
    }
}

internal fun flattenTraceSteps(
    entries: List<TraceEntry>,
    turnRunning: Boolean,
    batchById: Map<String, FileOpBatch>,
): List<TraceSheetStep> = buildList {
    for (entry in entries) {
        when (entry) {
            is TraceEntry.ToolGroup -> {
                for (t in entry.tools) {
                    add(TraceSheetStep.Tool(tool = t, fileBatch = t.fileBatchId?.let { batchById[it] }))
                }
            }
            is TraceEntry.Single -> when (val item = entry.item) {
                is ConversationItem.ToolCall -> {
                    add(TraceSheetStep.Tool(tool = item, fileBatch = item.fileBatchId?.let { batchById[it] }))
                }
                is ConversationItem.AssistantMessage -> {
                    val limit = if (entry.renderMode == TraceItemRenderMode.LEADING_THINKING_ONLY) {
                        item.blocks.indices.firstOrNull { idx -> isVisibleTextBlock(item, item.blocks[idx], idx) } ?: item.blocks.size
                    } else {
                        item.blocks.size
                    }
                    for (idx in 0 until limit) {
                        val block = item.blocks[idx]
                        if (block is AssistantBlock.Thinking && isVisibleThinkingBlock(item, block, idx)) {
                            add(
                                TraceSheetStep.Thinking(
                                    id = "think_${item.id}_$idx",
                                    block = block,
                                    startedAt = item.startedAt,
                                    isRunning = turnRunning && isThinkingInProgress(item, block, idx),
                                ),
                            )
                        }
                    }
                }
                else -> Unit
            }
        }
    }
}

