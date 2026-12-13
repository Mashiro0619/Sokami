package com.mashiro.sokami.core

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.collections.immutable.toPersistentList

/** Streaming deltas applied live onto [SessionContent] items (mirrors `apps/web/src/session-reducer.ts`). */
sealed interface ItemDelta {
    data class TextDelta(val index: Int, val text: String) : ItemDelta
    data class ThinkingDelta(val index: Int, val text: String) : ItemDelta
    data class ToolCallStart(val index: Int, val id: String, val name: String) : ItemDelta
    data class ToolCallDelta(val index: Int, val delta: String) : ItemDelta
    data class BlockEnd(val index: Int, val block: AssistantBlock) : ItemDelta
    data class Retrying(val notice: RetryNotice) : ItemDelta
    data class ToolOutputDelta(val text: String) : ItemDelta
    data class ToolPhaseDelta(val phase: ToolCallPhase?) : ItemDelta
    data class ExecutorText(val text: String) : ItemDelta
    data class ExecutorThinking(val text: String) : ItemDelta
    data class ExecutorActivityDelta(
        val title: String? = null,
        val detail: String? = null,
        val status: String? = null,
        val output: String? = null,
        val appendOutput: String? = null,
        val diffs: List<ExecutorDiff>? = null,
    ) : ItemDelta
}

object SessionReducer {
    const val MAX_BLOCK_INDEX = 256
    const val MAX_STREAM_PREVIEW_CHARS = 16_384
    private val todoJson = Json { ignoreUnknownKeys = true }

    /** Parses a completed `todo_write` call's arguments JSON into a normalized checklist snapshot. */
    fun parseTodoArgs(argumentsJson: String): Pair<List<TodoItem>, String?>? {
        val obj = runCatching { todoJson.parseToJsonElement(argumentsJson) as? JsonObject }.getOrNull() ?: return null
        val arr = obj["todos"] as? JsonArray ?: return null
        val items = mutableListOf<TodoItem>()
        for (el in arr) {
            val row = el as? JsonObject ?: return null
            val rawContent = (row["content"] as? JsonPrimitive)?.contentOrNull ?: return null
            val content = rawContent.trim().replace(Regex("\\s+"), " ")
            if (content.isEmpty()) return null
            val status = TodoStatus.fromWire((row["status"] as? JsonPrimitive)?.contentOrNull) ?: return null
            items.add(TodoItem(content = content, status = status))
        }
        val explanation = (obj["explanation"] as? JsonPrimitive)?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }
        return items to explanation
    }

    /** Reconstructs the active in-session `todo_write` checklist from loaded turns (mirrors Host `foldSessionTodos`). */
    fun deriveTodosFromTurns(turns: List<TurnEntry>): SessionTodoState? {
        val superseded = turns.mapNotNull { it.turn.retryOf }.toSet()
        var state: SessionTodoState? = null
        for (entry in turns) {
            if (entry.turn.id in superseded) continue
            if (entry.turn.retryOf == null && state != null && state.todos.all { it.status == TodoStatus.COMPLETED }) {
                state = null
            }
            for (item in entry.items) {
                when (item) {
                    is ConversationItem.PlanProposal -> {
                        if (item.status == PlanProposalStatus.APPROVED_CLEAR) state = null
                    }
                    is ConversationItem.ToolCall -> {
                        if (item.toolName == "todo_write" && item.status == ToolCallStatus.COMPLETED && !item.isError) {
                            val parsed = parseTodoArgs(item.argumentsJson) ?: continue
                            state = if (parsed.first.isEmpty()) {
                                null
                            } else {
                                SessionTodoState(
                                    todos = parsed.first,
                                    explanation = parsed.second,
                                    updatedAt = item.completedAt ?: item.startedAt,
                                    turnId = entry.turn.id,
                                    callId = item.callId,
                                )
                            }
                        }
                    }
                    else -> Unit
                }
            }
        }
        return state
    }

    /** Trims from the head without stranding a lone UTF-16 low surrogate (`U+DC00..U+DFFF`). */
    fun trimTailSafe(text: String, maxChars: Int = MAX_STREAM_PREVIEW_CHARS): String {
        if (text.length <= maxChars) return text
        var start = text.length - maxChars
        if (start < text.length && Character.isLowSurrogate(text[start]) && start + 1 < text.length) {
            start += 1
        }
        return text.substring(start)
    }

    fun applyTurnStarted(content: SessionContent, seq: Long, turn: Turn): SessionContent {
        if (seq <= content.seq) return content
        val index = content.turns.indexOfLast { it.turn.id == turn.id }
        val nextTurns = if (index >= 0) {
            content.turns.replaceTurn(index, content.turns[index].copy(turn = turn))
        } else {
            content.turns.appendTurn(TurnEntry(turn = turn, items = emptyList()))
        }
        val clearDone = turn.retryOf == null && content.todos != null && content.todos.todos.all { it.status == TodoStatus.COMPLETED }
        return content.copy(seq = seq, turns = nextTurns, todos = if (clearDone) null else content.todos)
    }

    fun applyTurnCompleted(content: SessionContent, seq: Long, turn: Turn): SessionContent {
        if (seq <= content.seq) return content
        val index = content.turns.indexOfLast { it.turn.id == turn.id }
        if (index < 0) return content.copy(seq = seq)
        return content.copy(seq = seq, turns = content.turns.replaceTurn(index, content.turns[index].copy(turn = turn)))
    }

    fun applyItemUpsert(
        content: SessionContent,
        seq: Long,
        turnId: String,
        item: ConversationItem,
    ): SessionContent {
        if (seq <= content.seq) return content
        val turnIndex = content.turns.indexOfLast { it.turn.id == turnId }
        if (turnIndex < 0) return content.copy(seq = seq)
        val entry = content.turns[turnIndex]
        val items = entry.items.toPersistentList()
        val idx = items.indexOfLast { it.id == item.id }
        val nextItems = if (idx == -1) items.adding(item) else items.replacingAt(idx, item)
        val nextTurns = content.turns.replaceTurn(turnIndex, entry.copy(items = nextItems))
        val nextTodos = when (item) {
            is ConversationItem.PlanProposal -> if (item.status == PlanProposalStatus.APPROVED_CLEAR) null else content.todos
            is ConversationItem.ToolCall -> {
                if (item.toolName == "todo_write" && item.status == ToolCallStatus.COMPLETED && !item.isError) {
                    val parsed = parseTodoArgs(item.argumentsJson)
                    when {
                        parsed == null -> content.todos
                        parsed.first.isEmpty() -> null
                        else -> SessionTodoState(
                            todos = parsed.first,
                            explanation = parsed.second,
                            updatedAt = item.completedAt ?: item.startedAt,
                            turnId = turnId,
                            callId = item.callId,
                        )
                    }
                } else {
                    content.todos
                }
            }
            else -> content.todos
        }
        return content.copy(seq = seq, turns = nextTurns, todos = nextTodos)
    }

    fun applySessionRewound(
        content: SessionContent,
        seq: Long,
        removedTurnIds: Set<String>,
        explicitTodos: Pair<Boolean, SessionTodoState?> = false to null,
        compactions: List<CompactionCheckpoint>? = null,
        replaceCompactions: Boolean = false,
        markers: List<SessionMarker>? = null,
        replaceMarkers: Boolean = false,
    ): SessionContent {
        if (seq <= content.seq) return content
        val keptTurns = content.turns.filterNot { it.turn.id in removedTurnIds }
        val nextTodos = if (explicitTodos.first) explicitTodos.second else deriveTodosFromTurns(keptTurns)
        val nextCompactions = if (replaceCompactions) {
            compactions.orEmpty()
        } else {
            content.compactions.filterNot { it.afterTurnId != null && it.afterTurnId in removedTurnIds }
        }
        val nextMarkers = if (replaceMarkers) {
            markers.orEmpty()
        } else {
            content.markers.filterNot { it.turnId.isNotEmpty() && it.turnId in removedTurnIds }
        }
        return content.copy(
            seq = seq,
            turns = keptTurns,
            olderCursor = null,
            todos = nextTodos,
            compactions = nextCompactions,
            markers = nextMarkers,
        )
    }

    /**
     * Merges an incremental `session/subscribe({ afterSeq })` delta onto an existing [SessionContent]
     * without wiping prior turns when `delta.turns` only contains newly touched turns (or is empty).
     * The Host explicitly signals when the loaded timeline can be reused. Otherwise even omission clears it.
     */
    fun mergeDeltaContent(
        base: SessionContent,
        delta: SessionContent,
        hasTodosField: Boolean = true,
        timelineUnchanged: Boolean = false,
    ): SessionContent {
        if (delta.seq < base.seq) return base
        return SessionContent(
            seq = maxOf(base.seq, delta.seq),
            turns = mergeTurnPages(base.turns, delta.turns),
            todos = if (hasTodosField) delta.todos else (delta.todos ?: base.todos),
            compactions = if (timelineUnchanged) base.compactions else delta.compactions,
            markers = if (timelineUnchanged) base.markers else delta.markers,
            stats = delta.stats,
            readOnlyUnreadable = base.readOnlyUnreadable || delta.readOnlyUnreadable,
            olderCursor = base.olderCursor,
            subscriptionCursor = delta.subscriptionCursor,
            turnOffset = base.turnOffset,
        )
    }

    /** Pages may split one turn. Newer data wins for the same ID without changing the item's original position. */
    private fun mergeTurnPages(earlier: List<TurnEntry>, newer: List<TurnEntry>): List<TurnEntry> {
        if (earlier.isEmpty()) return newer
        if (newer.isEmpty()) return earlier
        val turns = earlier.associateByTo(linkedMapOf()) { it.turn.id }
        for (entry in newer) {
            val old = turns[entry.turn.id]
            // A complete subscription delta supersedes a partial snapshot, including the original item order.
            turns[entry.turn.id] = if (old == null || (old.isPartial && !entry.isPartial)) entry else {
                val items = old.items.associateByTo(linkedMapOf()) { it.id }
                for (item in entry.items) items[item.id] = item
                entry.copy(items = items.values.toList(), partialStart = old.partialStart)
            }
        }
        return turns.values.toList()
    }

    fun prependHistory(current: SessionContent, cursor: SessionHistoryCursor, page: SessionContent): SessionContent {
        if (current.olderCursor != cursor) return current
        page.olderCursor?.let { next ->
            require(next.generation == cursor.generation && next.beforeSeq < cursor.beforeSeq) { "Invalid history page cursor" }
        }
        return current.copy(
            turns = mergeTurnPages(page.turns, current.turns),
            compactions = prependTimeline(page.compactions, current.compactions, { it.id }, { it.afterSeq ?: 0L }),
            markers = prependTimeline(page.markers, current.markers, { it.seq }, { it.seq }),
            olderCursor = page.olderCursor,
            turnOffset = if (page.turns.isEmpty()) current.turnOffset else page.turnOffset,
        )
    }

    /** Only adjacent pages belong together. An isolated search result must never bridge a gap to the live tail. */
    fun appendHistory(current: SessionContent, cursor: SessionNewerCursor, page: SessionContent): SessionContent {
        if (current.newerCursor != cursor) return current
        page.newerCursor?.let { next ->
            require(next.generation == cursor.generation && next.afterSeq > cursor.afterSeq) { "Invalid newer history cursor" }
        }
        return current.copy(
            turns = mergeTurnPages(current.turns, page.turns),
            compactions = prependTimeline(current.compactions, page.compactions, { it.id }, { it.afterSeq ?: 0L }),
            markers = prependTimeline(current.markers, page.markers, { it.seq }, { it.seq }),
            newerCursor = page.newerCursor,
            seq = maxOf(current.seq, page.seq),
        )
    }

    /** Also used for the on-disk JSON projection. An overlapping row from the live window wins. */
    fun <T, K> prependTimeline(older: List<T>, current: List<T>, key: (T) -> K, seq: (T) -> Long): List<T> {
        if (older.isEmpty()) return current
        val byKey = older.associateByTo(linkedMapOf(), key)
        current.associateByTo(byKey, key)
        return byKey.values.sortedBy(seq)
    }

    fun expandItem(current: SessionContent, turnId: String, preview: ConversationItem.Deferred, loaded: ConversationItem): SessionContent {
        require(loaded.id == preview.id && loaded !is ConversationItem.Deferred)
        val index = current.turns.indexOfFirst { it.turn.id == turnId }
        val turn = current.turns.getOrNull(index) ?: return current
        val itemIndex = turn.items.indexOfFirst { it == preview }
        if (itemIndex < 0) return current
        val items = turn.items.toPersistentList().replacingAt(itemIndex, loaded)
        return current.copy(turns = current.turns.replaceTurn(index, turn.copy(items = items)))
    }

    fun applyItemDelta(
        content: SessionContent,
        turnId: String,
        itemId: String,
        delta: ItemDelta,
    ): SessionContent {
        val turnIdx = content.turns.indexOfLast { it.turn.id == turnId }
        if (turnIdx == -1) return content
        val entry = content.turns[turnIdx]
        val itemIdx = entry.items.indexOfLast { it.id == itemId }
        if (itemIdx == -1) return content
        val existing = entry.items[itemIdx]
        val updated = reduceSingleItem(existing, delta)
        if (updated === existing) return content

        val nextItems = entry.items.toPersistentList().replacingAt(itemIdx, updated)
        val nextTurns = content.turns.replaceTurn(turnIdx, entry.copy(items = nextItems))
        return content.copy(turns = nextTurns)
    }

    private fun isValidBlockIndex(index: Int): Boolean = index in 0 until MAX_BLOCK_INDEX

    private fun patchBlocks(
        blocks: List<AssistantBlock>,
        index: Int,
        next: AssistantBlock,
    ): List<AssistantBlock> {
        val copy = blocks.toMutableList()
        while (copy.size <= index) {
            copy.add(AssistantBlock.Text(""))
        }
        copy[index] = next
        return copy
    }

    private fun stripRetrying(item: ConversationItem.AssistantMessage): ConversationItem.AssistantMessage =
        if (item.retrying == null) item else item.copy(retrying = null)

    private fun reduceSingleItem(item: ConversationItem, delta: ItemDelta): ConversationItem = when (item) {
        is ConversationItem.AssistantMessage -> when (delta) {
            is ItemDelta.Retrying -> item.copy(retrying = delta.notice)
            is ItemDelta.TextDelta -> {
                if (!isValidBlockIndex(delta.index) || (delta.text.isEmpty() && item.retrying == null)) {
                    item
                } else {
                    val base = stripRetrying(item)
                    val prev = base.blocks.getOrNull(delta.index) as? AssistantBlock.Text
                    val next = prev?.content?.append(delta.text) ?: MessageText.of(delta.text)
                    base.copy(blocks = patchBlocks(base.blocks, delta.index, AssistantBlock.Text(next)))
                }
            }
            is ItemDelta.ThinkingDelta -> {
                if (!isValidBlockIndex(delta.index) || (delta.text.isEmpty() && item.retrying == null)) {
                    item
                } else {
                    val base = stripRetrying(item)
                    val prev = base.blocks.getOrNull(delta.index) as? AssistantBlock.Thinking
                    val next = prev?.copy(content = prev.content.append(delta.text)) ?: AssistantBlock.Thinking(delta.text)
                    base.copy(blocks = patchBlocks(base.blocks, delta.index, next))
                }
            }
            is ItemDelta.ToolCallStart -> {
                if (!isValidBlockIndex(delta.index)) {
                    item
                } else {
                    val base = stripRetrying(item)
                    base.copy(
                        blocks = patchBlocks(
                            base.blocks,
                            delta.index,
                            AssistantBlock.ToolCallRef(id = delta.id, name = delta.name),
                        ),
                    )
                }
            }
            is ItemDelta.ToolCallDelta -> stripRetrying(item)
            is ItemDelta.BlockEnd -> {
                if (!isValidBlockIndex(delta.index)) {
                    item
                } else {
                    val base = stripRetrying(item)
                    base.copy(blocks = patchBlocks(base.blocks, delta.index, delta.block))
                }
            }
            else -> item
        }

        is ConversationItem.ToolCall -> when (delta) {
            is ItemDelta.ToolOutputDelta -> {
                if (delta.text.isEmpty()) item
                else item.copy(outputPreview = trimTailSafe((item.outputPreview.orEmpty()) + delta.text))
            }
            is ItemDelta.ToolPhaseDelta -> {
                if (item.phase == delta.phase) item else item.copy(phase = delta.phase)
            }
            else -> item
        }

        is ConversationItem.ExecutorMessage -> when (delta) {
            is ItemDelta.ExecutorText -> {
                if (delta.text.isEmpty()) item else item.copy(text = item.text + delta.text)
            }
            is ItemDelta.ExecutorThinking -> {
                if (delta.text.isEmpty()) item else item.copy(thinking = item.thinking.orEmpty() + delta.text)
            }
            else -> item
        }

        is ConversationItem.ExecutorActivity -> when (delta) {
            is ItemDelta.ExecutorActivityDelta -> {
                val nextOutput = when {
                    delta.output != null -> trimTailSafe(delta.output)
                    delta.appendOutput != null -> trimTailSafe(item.output.orEmpty() + delta.appendOutput)
                    else -> item.output
                }
                item.copy(
                    title = delta.title ?: item.title,
                    detail = delta.detail ?: item.detail,
                    status = delta.status ?: item.status,
                    output = nextOutput,
                    diffs = delta.diffs ?: item.diffs,
                )
            }
            else -> item
        }

        else -> item
    }
}
