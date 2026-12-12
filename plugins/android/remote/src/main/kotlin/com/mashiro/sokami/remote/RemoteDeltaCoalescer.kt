package com.mashiro.sokami.remote

import com.mashiro.sokami.core.ItemDelta
import com.mashiro.sokami.core.SessionContent
import com.mashiro.sokami.core.SessionReducer

/**
 * Coalesces bursty streaming text/thinking/tool-output `item/delta` notifications (50–150 Hz)
 * into a single ~35 Hz (`28ms`) batch using [StringBuilder] per `(turnId, itemId, kind, blockIndex)`,
 * and flushes synchronously before any structural notification so ordering stays 100% lossless.
 *
 * Caller MUST hold [RemoteDesktopBackend.syncLock] for all mutating calls.
 */
internal class RemoteDeltaCoalescer {
    private enum class Kind { TEXT, THINKING, TOOL_CALL_ARGS, TOOL_OUTPUT, EXEC_TEXT, EXEC_THINKING }

    private data class Key(
        val sessionId: String,
        val turnId: String,
        val itemId: String,
        val kind: Kind,
        val index: Int,
    )

    private val buffers = LinkedHashMap<Key, StringBuilder>()

    fun isEmpty(): Boolean = buffers.isEmpty()

    /**
     * Attempts to buffer [delta] for coalescing. Returns `true` if buffered; returns `false` if
     * [delta] is structural (e.g. `BlockEnd`, `ToolCallStart`) and requires an immediate flush + apply.
     */
    fun tryEnqueue(sessionId: String, turnId: String, itemId: String, delta: ItemDelta): Boolean {
        val (kind, idx, text) = when (delta) {
            is ItemDelta.TextDelta -> Triple(Kind.TEXT, delta.index, delta.text)
            is ItemDelta.ThinkingDelta -> Triple(Kind.THINKING, delta.index, delta.text)
            is ItemDelta.ToolCallDelta -> Triple(Kind.TOOL_CALL_ARGS, delta.index, delta.delta)
            is ItemDelta.ToolOutputDelta -> Triple(Kind.TOOL_OUTPUT, -1, delta.text)
            is ItemDelta.ExecutorText -> Triple(Kind.EXEC_TEXT, -1, delta.text)
            is ItemDelta.ExecutorThinking -> Triple(Kind.EXEC_THINKING, -1, delta.text)
            else -> return false
        }
        val key = Key(sessionId, turnId, itemId, kind, idx)
        buffers.getOrPut(key) { StringBuilder(text.length + 64) }.append(text)
        return true
    }

    /** Consume the buffer once, before StateFlow.update. The returned reducer can run more than once. */
    fun takeBatch(sessionId: String): (SessionContent) -> SessionContent {
        if (buffers.isEmpty()) return { it }
        val batch = mutableListOf<Pair<Key, ItemDelta>>()
        val iter = buffers.entries.iterator()
        while (iter.hasNext()) {
            val (key, sb) = iter.next()
            if (key.sessionId != sessionId) continue
            iter.remove()
            val text = sb.toString()
            if (text.isEmpty()) continue
            val delta: ItemDelta = when (key.kind) {
                Kind.TEXT -> ItemDelta.TextDelta(key.index, text)
                Kind.THINKING -> ItemDelta.ThinkingDelta(key.index, text)
                Kind.TOOL_CALL_ARGS -> ItemDelta.ToolCallDelta(key.index, text)
                Kind.TOOL_OUTPUT -> ItemDelta.ToolOutputDelta(text)
                Kind.EXEC_TEXT -> ItemDelta.ExecutorText(text)
                Kind.EXEC_THINKING -> ItemDelta.ExecutorThinking(text)
            }
            batch.add(key to delta)
        }
        return { content ->
            batch.fold(content) { current, (key, delta) ->
                SessionReducer.applyItemDelta(current, key.turnId, key.itemId, delta)
            }
        }
    }

    fun drainInto(sessionId: String, content: SessionContent) = takeBatch(sessionId)(content)

    fun clearSession(sessionId: String) {
        val iter = buffers.keys.iterator()
        while (iter.hasNext()) {
            if (iter.next().sessionId == sessionId) iter.remove()
        }
    }

    fun clearAll() {
        buffers.clear()
    }
}
