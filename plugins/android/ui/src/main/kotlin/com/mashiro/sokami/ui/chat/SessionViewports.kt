package com.mashiro.sokami.ui.chat

import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import com.mashiro.sokami.core.BackendKind
import com.mashiro.sokami.core.ConversationItem
import com.mashiro.sokami.core.HistoryPosition
import com.mashiro.sokami.core.SessionContent
import com.mashiro.sokami.core.SessionHistoryReader
import com.mashiro.sokami.core.SessionReducer
import com.mashiro.sokami.core.UserMessageDelivery
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.update

/** Window-local reading positions and unconfirmed edits, without retaining transcripts or attachments. */
class SessionViewports {
    private data class Target(val kind: BackendKind, val origin: String?, val sessionId: String)

    private val recent = LinkedHashMap<Target, SessionViewport>(64, 0.75f, true)

    @Synchronized
    fun get(kind: BackendKind, origin: String?, sessionId: String): SessionViewport {
        val key = Target(kind, origin, sessionId)
        return recent.getOrPut(key) { SessionViewport() }.also {
            if (recent.size > 64) recent.remove(recent.keys.first())
        }
    }
}

class SessionViewport internal constructor() {
    internal val confirmedSends = MutableStateFlow(0L)
    internal val edit = mutableStateOf<MessageEdit?>(null)
    @Volatile internal var anchor: ReadingAnchor? = null

    fun onSendAccepted() {
        anchor = null
        confirmedSends.update { it + 1L }
    }
}

/** The active conversation alone holds a disconnected history window. It is never cached as the live tail. */
internal class HistoryWindow {
    var target by mutableStateOf<HistoryPosition.Target?>(null)
        private set
    var page by mutableStateOf<SessionContent?>(null)
        private set
    var pending by mutableStateOf<HistoryPosition?>(null)
        private set

    suspend fun read(reader: SessionHistoryReader, sessionId: String, position: HistoryPosition): Result<Unit> {
        pending = position
        try {
            val reply = reader.readWindow(sessionId, position)
            if (pending !== position) return Result.success(Unit)
            return reply.map { next ->
                when (position) {
                    is HistoryPosition.Target -> {
                        page = next
                        target = position
                    }
                    is HistoryPosition.Earlier -> page = page?.let { SessionReducer.prependHistory(it, position.cursor, next) }
                    is HistoryPosition.Later -> page = page?.let { SessionReducer.appendHistory(it, position.cursor, next) }
                }
            }
        } finally {
            if (pending === position) pending = null
        }
    }

    fun expand(turnId: String, item: ConversationItem.Deferred, loaded: ConversationItem) {
        page = page?.let { SessionReducer.expandItem(it, turnId, item, loaded) }
    }

    fun close() {
        pending = null
        target = null
        page = null
    }
}

internal class MessageEdit(val turnId: String, message: ConversationItem.UserMessage) {
    val itemId = message.id
    val steer = message.delivery == UserMessageDelivery.STEER
    val text = TextFieldState(message.text)
    var submitting by mutableStateOf(false)
    var failure by mutableStateOf<String?>(null)
}

internal data class ReadingAnchor(
    val turnId: String,
    val segmentKey: String,
    val offsetPx: Int,
    val readThroughTurn: String?,
    val itemId: String? = null,
) {
    fun indexIn(segments: List<TimelineSegment>): Int {
        val exact = segments.indexOfFirst { it.turnId == turnId && it.key == segmentKey }
        if (exact >= 0 || itemId == null) return exact
        return segments.indexOfHistoryItem(turnId, itemId)
    }
}

/** A trace can regroup at a page boundary. Keep one real item ID to locate its turn slice again. */
internal fun TimelineSegment.anchorItemId(): String? = when (this) {
    is TimelineSegment.SingleItem -> item.id
    is TimelineSegment.TurnFooter -> entry.items.lastOrNull()?.id
    is TimelineSegment.Trace -> when (val first = entries.firstOrNull()) {
        is TraceEntry.Single -> first.item.id
        is TraceEntry.ToolGroup -> first.tools.firstOrNull()?.id
        null -> null
    }
}
