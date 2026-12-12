package com.mashiro.sokami.ui.chat

import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import com.mashiro.sokami.core.BackendKind
import com.mashiro.sokami.core.ConversationItem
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
) {
    fun indexIn(segments: List<TimelineSegment>): Int =
        segments.indexOfFirst { it.turnId == turnId && it.key == segmentKey }
}
