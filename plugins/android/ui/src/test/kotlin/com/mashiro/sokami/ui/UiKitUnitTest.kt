package com.mashiro.sokami.ui

import com.mashiro.sokami.core.AssistantBlock
import com.mashiro.sokami.core.CompactionCheckpoint
import com.mashiro.sokami.core.ConversationItem
import com.mashiro.sokami.core.SessionMarker
import com.mashiro.sokami.core.ToolCallStatus
import com.mashiro.sokami.core.Turn
import com.mashiro.sokami.core.TurnEntry
import com.mashiro.sokami.core.TurnStatus
import com.mashiro.sokami.ui.chat.BuiltinSlashCommand
import com.mashiro.sokami.ui.chat.TimelineSegment
import com.mashiro.sokami.ui.chat.TraceItemRenderMode
import com.mashiro.sokami.ui.chat.TurnMetaItem
import com.mashiro.sokami.ui.chat.extractActiveAtMentionQuery
import com.mashiro.sokami.ui.chat.extractAtMentionPaths
import com.mashiro.sokami.ui.chat.formatAtMentionToken
import com.mashiro.sokami.ui.chat.groupTurnSegments
import com.mashiro.sokami.ui.chat.mergeTurnMetaChronologically
import com.mashiro.sokami.ui.chat.parseBuiltinSlashCommand
import com.mashiro.sokami.ui.chat.replaceActiveAtMention
import com.mashiro.sokami.ui.markdown.TableColumns
import com.mashiro.sokami.ui.markdown.splitStableMarkdownPrefix
import com.mashiro.sokami.ui.markdown.splitTopLevelMarkdownBlocks
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.w3c.dom.Element
import java.io.File
import javax.xml.parsers.DocumentBuilderFactory

class UiKitUnitTest {
    @Test
    fun tableColumnsAutoLayoutStretchesWrapsAndScrollsPredictably() {
        // 1. Fits comfortably unwrapped -> stretches proportionally to fill avail width
        val stretched = TableColumns.widths(
            min = intArrayOf(40, 50),
            max = intArrayOf(100, 200),
            avail = 600,
            floor = 80,
            cap = 320,
            readable = 200,
        )
        assertEquals(600, stretched.sum())
        assertEquals(200, stretched[0])
        assertEquals(400, stretched[1])

        // 2. Fits only when wrapped -> allocates spare space to columns needing more width
        val wrapped = TableColumns.widths(
            min = intArrayOf(50, 50),
            max = intArrayOf(90, 320),
            avail = 300,
            floor = 96,
            cap = 320,
            readable = 200,
        )
        assertEquals(300, wrapped.sum())
        assertEquals(90, wrapped[0]) // short col keeps its natural 90px
        assertEquals(210, wrapped[1]) // wide col gets remaining 210px

        // 3. Cannot fit even at floor -> horizontal scroll with readable widths
        val scrolled = TableColumns.widths(
            min = intArrayOf(60, 60, 60, 60),
            max = intArrayOf(280, 280, 280, 280),
            avail = 300,
            floor = 96,
            cap = 320,
            readable = 180,
        )
        assertArrayEquals(intArrayOf(180, 180, 180, 180), scrolled)
    }

    @Test
    fun splitStableMarkdownPrefixNeverSplitsInsideOpenCodeFence() {
        val shortDoc = "Hello world\n\nSecond paragraph"
        assertEquals("" to shortDoc, splitStableMarkdownPrefix(shortDoc))

        val longIntro = "Intro paragraph ".repeat(25)
        val openFenceDoc = "$longIntro\n\n```kotlin\nfun demo() {\n\n    println(1)\n"
        val (stable1, tail1) = splitStableMarkdownPrefix(openFenceDoc)
        assertEquals("$longIntro\n\n", stable1)
        assertTrue("Open code fence must stay intact in tail", tail1.startsWith("```kotlin"))
        assertEquals(openFenceDoc, stable1 + tail1)

        val closedFenceDoc = "$longIntro\n\n```kotlin\nfun demo() {}\n```\n\nFinal streaming line"
        val (stable2, tail2) = splitStableMarkdownPrefix(closedFenceDoc)
        assertTrue("Closed fence moves into stable prefix", stable2.contains("```kotlin") && stable2.contains("fun demo()"))
        assertEquals("Final streaming line", tail2)
        assertEquals(closedFenceDoc, stable2 + tail2)
    }

    @Test
    fun splitTopLevelMarkdownBlocksKeepsFencedCodeIntactAndStable() {
        val doc = "Para 1\n\n```kotlin\nval a = 1\n\nval b = 2\n```\n\nPara 2"
        val blocks = splitTopLevelMarkdownBlocks(doc)
        assertEquals(3, blocks.size)
        assertEquals("Para 1", blocks[0])
        assertTrue(blocks[1].startsWith("```kotlin") && blocks[1].endsWith("```"))
        assertEquals("Para 2", blocks[2])
    }

    @Test
    fun groupTurnSegmentsFoldsToolsAndLeadingThinkingIntoOneTraceWithStableKey() {
        val turn = Turn(id = "trn_1", status = TurnStatus.COMPLETED, startedAt = 1_000L, completedAt = 5_000L)
        val user = ConversationItem.UserMessage(id = "u1", startedAt = 1_000L, completedAt = 1_000L, text = "Check device")
        val t1 = ConversationItem.ToolCall(
            id = "tc1",
            stepId = "s1",
            callId = "c1",
            toolName = "device_info",
            argumentsJson = "{}",
            status = ToolCallStatus.COMPLETED,
            startedAt = 1_200L,
            completedAt = 1_500L,
            durationMs = 300L,
        )
        val t2 = ConversationItem.ToolCall(
            id = "tc2",
            stepId = "s1",
            callId = "c2",
            toolName = "list_files",
            argumentsJson = "{}",
            status = ToolCallStatus.COMPLETED,
            startedAt = 1_500L,
            completedAt = 2_000L,
            durationMs = 500L,
        )
        val finalReply = ConversationItem.AssistantMessage(
            id = "a2",
            stepId = "s2",
            startedAt = 2_100L,
            completedAt = 5_000L,
            modelName = "deepseek-v4.1-flash",
            tokensPerSecond = 120.0,
            ttftMs = 900L,
            blocks = listOf(
                AssistantBlock.Thinking("Analyzing device info...", durationMs = 1_100L),
                AssistantBlock.Text("Here is your device summary."),
            ),
        )
        val segments = groupTurnSegments(listOf(TurnEntry(turn, listOf(user, t1, t2, finalReply))))
        // Expected: UserMessage, unified Trace(tc1 + tc2 + leading thinking of a2), AssistantMessage(withoutLeadingThinking), TurnFooter
        assertEquals(4, segments.size)
        assertTrue(segments[0] is TimelineSegment.SingleItem)
        val trace = segments[1] as TimelineSegment.Trace
        assertEquals("trace_trn_1_tc1", trace.key)
        assertTrue("Settled multi-step trace must auto-collapse", trace.shouldAutoCollapse)
        assertEquals(3, trace.summary.totalSteps)
        assertEquals(1, trace.summary.readCount)
        assertEquals(1, trace.summary.otherToolCount)
        assertEquals(1, trace.summary.thinkingCount)

        val replySeg = segments[2] as TimelineSegment.SingleItem
        assertEquals(TraceItemRenderMode.WITHOUT_LEADING_THINKING, replySeg.renderMode)
        assertTrue(segments[3] is TimelineSegment.TurnFooter)

        // While still running with only tc1, trace key must already be identical ("trace_trn_1_tc1") and not collapsed yet
        val runningTurn = turn.copy(status = TurnStatus.RUNNING, completedAt = null)
        val runningSegs = groupTurnSegments(listOf(TurnEntry(runningTurn, listOf(user, t1))))
        val runningTrace = runningSegs[1] as TimelineSegment.Trace
        assertEquals(runningTrace.key, "trace_trn_1_tc1")
        assertFalse(runningTrace.shouldAutoCollapse)
    }

    @Test
    fun slashCommandAndAtMentionParsersHandleEdgeCases() {
        assertEquals(BuiltinSlashCommand.CONTEXT to "", parseBuiltinSlashCommand("/context"))
        assertEquals(BuiltinSlashCommand.COMPACT to "keep schema", parseBuiltinSlashCommand("/compact keep schema"))
        assertEquals(BuiltinSlashCommand.STATS to "", parseBuiltinSlashCommand("  /STATS "))
        assertEquals(BuiltinSlashCommand.EXPORT to "", parseBuiltinSlashCommand("/export"))
        assertEquals(BuiltinSlashCommand.MODE to "plan", parseBuiltinSlashCommand("/mode plan"))
        assertEquals(null, parseBuiltinSlashCommand("/unknown-skill arg"))
        assertEquals(null, parseBuiltinSlashCommand("/context\nsecond line"))

        assertEquals("", extractActiveAtMentionQuery("@"))
        assertEquals("notes.md", extractActiveAtMentionQuery("read @notes.md"))
        assertEquals("src/app", extractActiveAtMentionQuery("check @src/app"))
        assertEquals(null, extractActiveAtMentionQuery("user@example.com"))
        assertEquals(null, extractActiveAtMentionQuery("check @notes.md please"))

        // Cursor-anchored @mention in the middle of text
        val midText = "compare @src/A with @src/B"
        assertEquals("src/A", extractActiveAtMentionQuery(midText, cursor = 14))
        val (replaced, newCursor) = replaceActiveAtMention(midText, cursor = 14, relativePath = "docs/my spec.md")
        assertEquals("compare @\"docs/my spec.md\" with @src/B", replaced)
        assertEquals("compare @\"docs/my spec.md\" ".length, newCursor)

        assertEquals("@\"folder/my file.txt\"", formatAtMentionToken("folder/my file.txt"))
        assertEquals("@src/Main.kt", formatAtMentionToken("src/Main.kt"))
        assertEquals(
            listOf("docs/my spec.md", "src/Main.kt"),
            extractAtMentionPaths("Check @\"docs/my spec.md\" and @src/Main.kt, ignore user@example.com and @../escape.txt"),
        )
    }

    @Test
    fun mergeTurnMetaChronologicallySortsCompactionsAndMarkersByTime() {
        val cmpEarly = CompactionCheckpoint(id = "cmp_1", afterTurnId = "trn_1", afterSeq = 8L, createdAt = 1_000L)
        val markerLate = SessionMarker(kind = "permission_mode_changed", turnId = "trn_1", seq = 12L, createdAt = 2_000L)
        val markerEarliest = SessionMarker(kind = "model_changed", turnId = "trn_1", seq = 5L, createdAt = 500L)

        val merged = mergeTurnMetaChronologically(
            markers = listOf(markerLate, markerEarliest),
            compactions = listOf(cmpEarly),
        )
        assertEquals(3, merged.size)
        assertEquals(markerEarliest, (merged[0] as TurnMetaItem.Marker).marker)
        assertEquals(cmpEarly, (merged[1] as TurnMetaItem.Compaction).checkpoint)
        assertEquals(markerLate, (merged[2] as TurnMetaItem.Marker).marker)
    }

    @Test
    fun stringResourcesHaveFullEnZhKeyAndPlaceholderParity() {
        val resRoot = findUiResDir()
        val enFile = File(resRoot, "values/strings.xml")
        val zhFile = File(resRoot, "values-zh-rCN/strings.xml")
        assertTrue("Missing ${enFile.path}", enFile.isFile)
        assertTrue("Missing ${zhFile.path}", zhFile.isFile)

        val enStrings = parseStringsXml(enFile)
        val zhStrings = parseStringsXml(zhFile)

        val missingInZh = enStrings.keys - zhStrings.keys
        val extraInZh = zhStrings.keys - enStrings.keys
        assertTrue("Strings missing in values-zh-rCN/strings.xml: $missingInZh", missingInZh.isEmpty())
        assertTrue("Extra strings only in values-zh-rCN/strings.xml: $extraInZh", extraInZh.isEmpty())

        val fmtRegex = Regex("%\\d+\\$[sdf]")
        val mismatchedPlaceholders = mutableListOf<String>()
        for ((key, enVal) in enStrings) {
            val zhVal = zhStrings[key].orEmpty()
            val enFmt = fmtRegex.findAll(enVal).map { it.value }.toList().sorted()
            val zhFmt = fmtRegex.findAll(zhVal).map { it.value }.toList().sorted()
            if (enFmt != zhFmt) {
                mismatchedPlaceholders.add("$key: en=$enFmt vs zh=$zhFmt")
            }
        }
        assertTrue("Format placeholder mismatch between EN and ZH: $mismatchedPlaceholders", mismatchedPlaceholders.isEmpty())
    }

    private fun findUiResDir(): File {
        val candidates = listOf(
            File("src/main/res"),
            File("plugins/android/ui/src/main/res"),
            File("../../plugins/android/ui/src/main/res"),
        )
        return candidates.firstOrNull { File(it, "values/strings.xml").isFile }
            ?: error("Could not locate :ui src/main/res from ${File(".").absolutePath}")
    }

    private fun parseStringsXml(file: File): Map<String, String> {
        val doc = DocumentBuilderFactory.newInstance().newDocumentBuilder().parse(file)
        val nodes = doc.getElementsByTagName("string")
        val map = LinkedHashMap<String, String>()
        for (i in 0 until nodes.length) {
            val el = nodes.item(i) as? Element ?: continue
            val name = el.getAttribute("name")
            if (name.isNotBlank()) map[name] = el.textContent.orEmpty()
        }
        return map
    }
}
