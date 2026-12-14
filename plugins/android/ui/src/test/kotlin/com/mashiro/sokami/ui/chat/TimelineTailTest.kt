package com.mashiro.sokami.ui.chat

import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.neverEqualPolicy
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.snapshots.Snapshot
import com.mashiro.sokami.core.AssistantBlock
import com.mashiro.sokami.core.ConversationItem
import com.mashiro.sokami.core.Turn
import com.mashiro.sokami.core.TurnEntry
import com.mashiro.sokami.core.TurnStatus
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class TimelineTailTest {
    @Test
    fun outputLimitRemainsVisibleWhenThereIsNoFinalText() {
        val turn = Turn("t", TurnStatus.COMPLETED, startedAt = 1, completedAt = 3)
        for (blocks in listOf(emptyList(), listOf(AssistantBlock.Thinking("working")), listOf(AssistantBlock.Text("partial")))) {
            val answer = ConversationItem.AssistantMessage(
                id = "a", stepId = "s", startedAt = 1, completedAt = 3, blocks = blocks, outcome = "truncated",
            )
            val segments = groupTurnSegments(listOf(TurnEntry(turn, listOf(answer))))
            val visible = segments.filterIsInstance<TimelineSegment.SingleItem>()
            assertEquals(listOf(answer), visible.map { it.item })
        }
    }

    private val below = TimelineTail(count = 5, lastVisible = 3, overflow = 80, viewport = 240, canAdvance = true)

    @OptIn(ExperimentalCoroutinesApi::class)
    @Test
    fun identicalRemeasurementsDoNotRequestAnotherScroll() = runTest {
        val reached = below.copy(lastVisible = 4, overflow = 0, canAdvance = false)
        val layout = mutableStateOf(below, neverEqualPolicy())
        val changed = mutableListOf<TimelineTail>()
        val observer = backgroundScope.launch {
            snapshotFlow { layout.value.copy() }.collect { changed.add(it) }
        }
        runCurrent()
        for (next in listOf(below, reached, reached, below)) {
            Snapshot.withMutableSnapshot { layout.value = next }
            runCurrent()
        }
        observer.cancel()
        assertEquals(listOf(below, reached, below), changed)
        assertEquals(2, changed.count { it.needsScroll() })
    }

    @Test
    fun aCollapsedOrEmptyViewportAndAnUnreachableAnchorDoNotScroll() {
        assertFalse(below.copy(viewport = 0).needsScroll())
        assertFalse(below.copy(viewport = -8).needsScroll())
        assertFalse(below.copy(lastVisible = -1).needsScroll())
        assertFalse(below.copy(count = 1, lastVisible = 0).needsScroll())
        assertFalse(below.copy(canAdvance = false).needsScroll())
        assertFalse(below.copy(lastVisible = 4, overflow = 4).needsScroll())
        assertTrue(below.copy(lastVisible = 4, overflow = 5).needsScroll())
        assertTrue(below.needsScroll())
    }
}
