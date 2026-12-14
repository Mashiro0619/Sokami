package com.mashiro.sokami.ui.chat

import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.neverEqualPolicy
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.snapshots.Snapshot
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class TimelineTailTest {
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
