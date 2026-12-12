package com.mashiro.sokami.ui.chat

import com.mashiro.sokami.core.BackendKind
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.update

/** Window-local reading positions, kept across navigation and rotation without retaining any messages. */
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
    @Volatile internal var anchor: ReadingAnchor? = null

    fun onSendAccepted() {
        anchor = null
        confirmedSends.update { it + 1L }
    }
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
