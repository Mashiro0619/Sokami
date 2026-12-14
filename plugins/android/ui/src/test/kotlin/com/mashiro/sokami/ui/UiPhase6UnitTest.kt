package com.mashiro.sokami.ui

import com.mashiro.sokami.core.AssistantBlock
import com.mashiro.sokami.core.AuthMode
import com.mashiro.sokami.core.BackendKind
import com.mashiro.sokami.core.BackendUiState
import com.mashiro.sokami.core.ConversationItem
import com.mashiro.sokami.core.InterruptReason
import com.mashiro.sokami.core.ModelConfig
import com.mashiro.sokami.core.ModelProtocol
import com.mashiro.sokami.core.ModelProviderConfig
import com.mashiro.sokami.core.PlanProposalStatus
import com.mashiro.sokami.core.ProviderPresets
import com.mashiro.sokami.core.ReasoningLevel
import com.mashiro.sokami.core.SessionContent
import com.mashiro.sokami.core.MessageText
import com.mashiro.sokami.core.ActiveTurns
import com.mashiro.sokami.core.SessionReducer
import com.mashiro.sokami.core.ItemDelta
import com.mashiro.sokami.core.SearchHit
import com.mashiro.sokami.core.SessionSummary
import com.mashiro.sokami.core.ToolCallStatus
import com.mashiro.sokami.core.Turn
import com.mashiro.sokami.core.TurnEntry
import com.mashiro.sokami.core.TurnStatus
import com.mashiro.sokami.ui.chat.TimelineSegment
import com.mashiro.sokami.ui.chat.TraceToolGroupKind
import com.mashiro.sokami.ui.chat.classifyToolKind
import com.mashiro.sokami.ui.chat.extractHumanToolArgHint
import com.mashiro.sokami.ui.chat.flattenTraceSteps
import com.mashiro.sokami.ui.chat.groupTurnSegments
import com.mashiro.sokami.ui.chat.TimelineProjection
import com.mashiro.sokami.ui.chat.canReplayAt
import com.mashiro.sokami.ui.chat.interruptionLabel
import com.mashiro.sokami.ui.chat.executorStatusLabel
import com.mashiro.sokami.ui.chat.planStatusLabel
import com.mashiro.sokami.ui.chat.reasoningLabel
import com.mashiro.sokami.ui.chat.reasoningRows
import com.mashiro.sokami.ui.chat.checkpointRanges
import com.mashiro.sokami.ui.chat.ReadingAnchor
import com.mashiro.sokami.ui.chat.SessionViewports
import com.mashiro.sokami.ui.chat.indexOfSearchHit
import com.mashiro.sokami.ui.chat.anchorItemId
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.mashiro.sokami.ui.chat.extractSegmentSearchText
import com.mashiro.sokami.ui.markdown.applySearchHighlight
import com.mashiro.sokami.ui.markdown.computeMarkdownBlockGap
import com.mashiro.sokami.ui.markdown.estimateSearchScrollOffsetPx
import com.mashiro.sokami.ui.markdown.findSearchMatchRanges
import com.mashiro.sokami.ui.markdown.MarkdownProjection
import com.mashiro.sokami.ui.markdown.markdownHeadingLevel
import com.mashiro.sokami.ui.markdown.splitStableMarkdownPrefix
import com.mashiro.sokami.ui.markdown.splitTopLevelMarkdownBlocks
import com.mashiro.sokami.ui.navigation.resolveEffectiveModel
import com.mashiro.sokami.ui.navigation.SokamiRoute
import com.mashiro.sokami.ui.navigation.computeSokamiBackPopCount
import com.mashiro.sokami.ui.navigation.toChatBodySlice
import com.mashiro.sokami.ui.navigation.toComposerSlice
import com.mashiro.sokami.ui.navigation.toDrawerSlice
import com.mashiro.sokami.ui.navigation.toShellSelection
import com.mashiro.sokami.ui.navigation.toOverlayCardsSlice
import com.mashiro.sokami.ui.navigation.toTopBarSlice
import com.mashiro.sokami.ui.settings.ExpressiveSettingsCallbacks
import com.mashiro.sokami.ui.settings.HeaderDraft
import com.mashiro.sokami.ui.settings.ModelPingResult
import com.mashiro.sokami.ui.settings.ModelsSettingsViewModel
import com.mashiro.sokami.ui.settings.ProviderDiagStepUi
import com.mashiro.sokami.ui.settings.ProviderPageTarget
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class UiPhase6UnitTest {
    @Test
    fun unifiedDiffOnlyTreatsPairedPathsOutsideTheHunkAsHeaders() {
        val kinds = com.mashiro.sokami.ui.markdown.classifyDiffLines(
            listOf("--- a/x", "+++ b/x", "@@ -1,2 +1,2 @@", "--- code", "+++ code  ", " same", "--- a/y", "+++ b/y"),
        )
        assertEquals(
            listOf("HEADER", "HEADER", "HUNK", "REMOVED", "ADDED", "CONTEXT", "HEADER", "HEADER"),
            kinds.map { it.name },
        )
    }

    private val testDispatcher = StandardTestDispatcher()

    @Before
    fun setUp() {
        Dispatchers.setMain(testDispatcher)
    }

    @After
    fun tearDown() {
        Dispatchers.resetMain()
    }

    private fun stubSettingsCallbacks(
        onSaveProvider: suspend (String?, String, ModelProtocol, String, Boolean, AuthMode, String?, Boolean, Map<String, String>) -> Result<ModelProviderConfig> = { id, name, proto, url, full, auth, _, _, headers ->
            Result.success(
                ModelProviderConfig(
                    id = id ?: "pr_saved",
                    name = name,
                    protocol = proto,
                    baseUrl = url,
                    fullUrl = full,
                    authMode = auth,
                    apiKeySet = true,
                    customHeaders = headers,
                ),
            )
        },
        onTestProvider: suspend (String) -> Result<Long> = { Result.success(142L) },
        onTestModel: suspend (String, String) -> Result<Long> = { _, _ -> Result.success(88L) },
        onDiagnoseProvider: suspend (String) -> List<ProviderDiagStepUi> = {
            listOf(ProviderDiagStepUi("Connection", true, "OK", 55L))
        },
    ): ExpressiveSettingsCallbacks = ExpressiveSettingsCallbacks(
        onCheckHealth = { Result.success(1) },
        onPairRemote = { _, _, _ -> Result.success("ok") },
        onConnectToken = { _, _, _ -> Result.success(Unit) },
        onReconnectRemote = {},
        onDisconnectRemote = {},
        onOpenQrScanner = {},
        onSaveProvider = onSaveProvider,
        onDeleteProvider = { Result.success(Unit) },
        onTestProvider = onTestProvider,
        onTestModel = onTestModel,
        onFetchProviderModels = { Result.success(emptyList()) },
        onAddDiscoveredModels = { _, m -> Result.success(m.size) },
        onDiagnoseProvider = onDiagnoseProvider,
        onSaveModel = { _, _, _, _, _, _, _, _, _, _, _ -> Result.success(Unit) },
        onDeleteModel = { Result.success(Unit) },
        onRefreshCapabilities = {},
        onPickSafFolder = {},
        onOpenAccessibilitySettings = {},
        onOpenNotificationSettings = {},
        onRequestPostNotifications = {},
        onRequestShizukuPermission = {},
        onConnectShizuku = { Result.success("ok") },
        onStartAdbPairing = {},
        onCancelAdbPairing = {},
        onSubmitAdbPairCode = { _, _ -> true },
        onConnectWirelessAdb = { Result.success("ok") },
        onDisconnectWirelessAdb = {},
        onToggleWirelessAdbScan = {},
        onSetVirtualDisplayRouting = {},
        onReleaseVirtualDisplay = {},
        onToggleFloatingOverlay = {},
        onOpenOverlayPermissionSettings = {},
        onSaveSkill = { _, _, _ -> Result.success(Unit) },
        onToggleSkillEnabled = { _, _ -> Result.success(Unit) },
        onDeleteSkill = { Result.success(Unit) },
        onSaveMcp = { _, _, _, _ -> Result.success(Unit) },
        onImportMcpJson = { Result.success(0) },
        onRefreshMcp = { Result.success(0) },
        onDeleteMcp = { Result.success(Unit) },
        onUpdatePreferences = {},
        onUndoFileBatch = { Result.success("ok") },
        onRevokeAlwaysAllowTool = {},
        onClearAlwaysAllowTools = {},
    )

    @Test
    fun markdownSplitterDoesNotTreatInlineTripleBackticksAsCodeFence() {
        val doc = "Use ```inline code``` inside prose.\n\nSecond paragraph cleanly separated."
        val blocks = splitTopLevelMarkdownBlocks(doc)
        assertEquals(2, blocks.size)
        assertEquals("Use ```inline code``` inside prose.", blocks[0])
        assertEquals("Second paragraph cleanly separated.", blocks[1])
    }

    @Test
    fun markdownSplitterHandlesTildeAndFourBacktickNestedFences() {
        val doc = "Intro\n\n~~~~markdown\n```kt\nval x = 1\n\nval y = 2\n```\n~~~~\n\nOutro"
        val blocks = splitTopLevelMarkdownBlocks(doc)
        assertEquals(3, blocks.size)
        assertTrue(blocks[1].startsWith("~~~~markdown") && blocks[1].endsWith("~~~~"))
        assertEquals("Outro", blocks[2])
    }

    @Test
    fun markdownSplitterPreservesLooseListsAndMultiParagraphBlockquotes() {
        val looseList = "- First item\n\n- Second item\n\n- Third item\n\nNormal paragraph"
        val listBlocks = splitTopLevelMarkdownBlocks(looseList)
        assertEquals(2, listBlocks.size)
        assertTrue(listBlocks[0].contains("- First item") && listBlocks[0].contains("- Third item"))
        assertEquals("Normal paragraph", listBlocks[1])

        val multiQuote = "> Quote paragraph one\n\n> Quote paragraph two\n\nAfter quote"
        val quoteBlocks = splitTopLevelMarkdownBlocks(multiQuote)
        assertEquals(2, quoteBlocks.size)
        assertTrue(quoteBlocks[0].contains("> Quote paragraph one") && quoteBlocks[0].contains("> Quote paragraph two"))
        assertEquals("After quote", quoteBlocks[1])
    }

    @Test
    fun markdownSplitterHandlesCrlfLineEndingsIdenticallyToLf() {
        val crlf = "First\r\n\r\n```kt\r\nval a = 1\r\n\r\nval b = 2\r\n```\r\n\r\nLast"
        val blocks = splitTopLevelMarkdownBlocks(crlf)
        assertEquals(3, blocks.size)
        assertEquals("First", blocks[0])
        assertEquals("Last", blocks[2])
    }

    @Test
    fun stableMarkdownPrefixPreservesLooseListInsideActiveTail() {
        val intro = "Heading intro text ".repeat(20)
        val doc = "$intro\n\n- Item 1\n\n- Item 2 streaming"
        val (stable, tail) = splitStableMarkdownPrefix(doc)
        assertEquals("$intro\n\n", stable)
        assertEquals("- Item 1\n\n- Item 2 streaming", tail)
    }

    @Test
    fun markdownHeadingLevelAndGestaltProximitySpacingEnforceGroupNearBetweenFar() {
        assertEquals(1, markdownHeadingLevel("# Overview"))
        assertEquals(2, markdownHeadingLevel("## Details"))
        assertEquals(3, markdownHeadingLevel("### Sub-section"))
        assertEquals(6, markdownHeadingLevel("###### Footnote"))
        assertEquals(1, markdownHeadingLevel("Title\n====="))
        assertEquals(2, markdownHeadingLevel("Subtitle\n-----"))
        assertEquals(0, markdownHeadingLevel("Normal body paragraph"))
        assertEquals(0, markdownHeadingLevel("#NotAHeadingWithoutSpace"))

        val afterHeadingGap = computeMarkdownBlockGap("## Section", "Body paragraph", compact = false)
        val bodyToBodyGap = computeMarkdownBlockGap("First paragraph", "Second paragraph", compact = false)
        val beforeH2Gap = computeMarkdownBlockGap("Previous paragraph", "## Next Section", compact = false)
        val beforeH3Gap = computeMarkdownBlockGap("Previous paragraph", "### Details", compact = false)
        assertEquals(5.dp, afterHeadingGap)
        assertEquals(10.dp, bodyToBodyGap)
        assertEquals(18.dp, beforeH2Gap)
        assertEquals(14.dp, beforeH3Gap)
        assertTrue(afterHeadingGap < bodyToBodyGap && bodyToBodyGap < beforeH3Gap && beforeH3Gap < beforeH2Gap)
        assertEquals(3.dp, computeMarkdownBlockGap("### Heading", "Compact text", compact = true))
        assertEquals(12.dp, computeMarkdownBlockGap("Paragraph", "---", compact = false))
    }

    @Test
    fun readingAnchorFollowsTheItemAcrossPagesAndOnlyOwnConfirmedSendsClearIt() {
        val views = SessionViewports()
        val selected = views.get(BackendKind.REMOTE, "https://host-a", "same")
        val local = views.get(BackendKind.LOCAL, null, "same")
        val other = views.get(BackendKind.REMOTE, "https://host-b", "same")
        val entry = TurnEntry(
            Turn("t", TurnStatus.COMPLETED, startedAt = 1),
            listOf(ConversationItem.UserMessage("user", 1, 1, "text")),
        )
        val segment = groupTurnSegments(listOf(entry)).first()
        val anchor = ReadingAnchor(segment.turnId, segment.key, 123, "later")
        selected.anchor = anchor
        assertNull(local.anchor)
        assertNull(other.anchor)
        val earlier = entry.copy(turn = entry.turn.copy(id = "another"))
        assertEquals(-1, anchor.indexIn(groupTurnSegments(listOf(earlier))))
        val withHistory = groupTurnSegments(listOf(earlier, entry))
        assertEquals(withHistory.indexOf(segment), anchor.indexIn(withHistory))
        other.onSendAccepted()
        assertSame(anchor, views.get(BackendKind.REMOTE, "https://host-a", "same").anchor)
        selected.onSendAccepted()
        assertNull(selected.anchor)
        assertEquals(1L, selected.confirmedSends.value)
        assertEquals(0L, local.confirmedSends.value)
        repeat(70) { views.get(BackendKind.LOCAL, null, "session_${it}") }
        assertTrue(local !== views.get(BackendKind.LOCAL, null, "same"))
    }

    @Test
    fun searchWaitsForTheExactItemWhenOnlyTheEndOfATurnWasLoaded() {
        val turn = Turn("turn", TurnStatus.COMPLETED, startedAt = 1)
        val first = ConversationItem.UserMessage("first", 1, 1, "start")
        val found = ConversationItem.UserMessage("hit", 2, 2, "find this")
        val target = SearchHit("s", "name", "turn", "hit", "find this")
        val incomplete = groupTurnSegments(listOf(TurnEntry(turn, listOf(first))))
        assertEquals(-1, incomplete.indexOfSearchHit(target))
        val complete = groupTurnSegments(listOf(TurnEntry(turn, listOf(first, found))))
        assertEquals(1, complete.indexOfSearchHit(target))
        val anchor = ReadingAnchor("turn", "previous_segment", 22, "newer", complete[1].anchorItemId())
        assertEquals(-1, anchor.indexIn(incomplete))
        assertEquals(1, anchor.indexIn(complete))
    }

    @Test
    fun incrementalMarkdownMatchesWholeDocumentAcrossLooseListsFencesAndUnicode() {
        val markdown = "One\n\nTwo\n\nThree\n\n- four\n\n- five\n\n> line\n\n> continued\n\n~~~kotlin\n  code\n\n~~~\n\n🌍\n\nlast"
        val projection = MarkdownProjection()
        var content = MessageText.of("")
        for (char in markdown) {
            content = content.append(char.toString())
            assertEquals(splitTopLevelMarkdownBlocks(content.toString()), projection.blocks(content))
        }
        val stable = projection.blocks(content)
        val next = projection.blocks(content.append(" changed"))
        assertSame(stable.first(), next.first())
        assertEquals(listOf("other"), projection.blocks(MessageText.of("other")))

        val long = "a".repeat(2047) + "🌍" + "后缀".repeat(5000)
        val buffer = long.chunked(37).fold(MessageText.of("")) { old, part -> old.append(part) }
        assertEquals(long, buffer.toString())
        assertEquals(MessageText.of(long), buffer)
        assertEquals(long.substring(2047), buffer.from(2047))
        assertFalse(content.append("2").continues(content.append("1")))
    }

    @Test
    fun activeDeltaReusesHistoryAndInvalidatesIndexesOnPastEdits() {
        val old = TurnEntry(Turn("past", TurnStatus.COMPLETED, startedAt = 1L), emptyList())
        val active = TurnEntry(Turn("now", TurnStatus.RUNNING, startedAt = 2L), listOf(ConversationItem.AssistantMessage("a", "s", 2)))
        val before = SessionContent(1, listOf(old, active))
        val first = SessionReducer.applyItemDelta(before, "now", "a", ItemDelta.TextDelta(0, "a"))
        val second = SessionReducer.applyItemDelta(first, "now", "a", ItemDelta.TextDelta(0, "b"))
        assertSame((first.turns as ActiveTurns).history, (second.turns as ActiveTurns).history)
        val expanded = SessionReducer.applyItemUpsert(second, 2, "past", ConversationItem.UserMessage("u", 1, 1, "prior"))
        val projector = TimelineProjection()
        projector.project(second.turns)
        assertEquals(groupTurnSegments(expanded.turns), projector.project(expanded.turns).segments)
        assertEquals(0, before.turns.last().items.filterIsInstance<ConversationItem.AssistantMessage>().single().blocks.size)
        val block = (second.turns.last().items.single() as ConversationItem.AssistantMessage).blocks.single() as AssistantBlock.Text
        assertEquals("ab", block.text)
    }

    @Test
    fun reasoningLevelsStaySelectableAcrossNarrowAndWideLayouts() {
        val levels = ReasoningLevel.entries
        assertEquals(levels.size, levels.map { it.reasoningLabel() }.distinct().size)
        for (width in 1..5) {
            val rows = reasoningRows(levels, width)
            assertEquals(levels, rows.flatten())
            assertTrue(rows.all { it.size in 1..width })
            assertEquals(1, rows.count { ReasoningLevel.MAX in it })
        }
    }

    @Test
    fun planAndExecutorStatesUseSpecificLabelsAndNeutralUnknownStates() {
        assertEquals(R.string.plan_status_keep, PlanProposalStatus.fromWire("approved_keep").planStatusLabel())
        assertEquals(R.string.plan_status_clear, PlanProposalStatus.fromWire("approved_clear").planStatusLabel())
        assertEquals(R.string.activity_status_unknown, PlanProposalStatus.fromWire("future").planStatusLabel())
        assertEquals(R.string.tool_status_interrupted, executorStatusLabel("interrupted"))
        assertEquals(R.string.tool_status_completed, executorStatusLabel("completed"))
        assertEquals(R.string.activity_status_unknown, executorStatusLabel("future"))
    }

    @Test
    fun missingForkResourcesRemainVisibleAndDoNotPermanentlyBlockReplay() {
        val tool = ConversationItem.ToolCall(
            id = "read", stepId = "s", callId = "call", toolName = "read",
            status = ToolCallStatus.COMPLETED, startedAt = 1,
        )
        val user = ConversationItem.UserMessage("u", 1, 1, "input", missingResourceIds = setOf("picture"))
        val missing = tool.copy(id = "lost", missingResourceIds = setOf("file"))
        val turn = TurnEntry(Turn("t", TurnStatus.COMPLETED, startedAt = 1), listOf(user, tool, missing))
        val segments = groupTurnSegments(listOf(turn))
        assertTrue(segments.any { it is TimelineSegment.Trace })
        assertTrue(segments.any { it is TimelineSegment.SingleItem && it.item == missing })
        assertTrue(listOf(turn).canReplayAt(0))
    }

    @Test
    fun interruptedTurnsOnlyAttributeAnExplicitUserStopToTheUser() {
        assertEquals(R.string.turn_interrupted_schedule_timeout, InterruptReason.SCHEDULE_TIMEOUT.interruptionLabel(BackendKind.REMOTE))
        assertEquals(R.string.turn_interrupted_user, InterruptReason.USER.interruptionLabel(BackendKind.REMOTE))
        assertEquals(R.string.notif_turn_interrupted, InterruptReason.fromWire("future").interruptionLabel(BackendKind.REMOTE))
        assertEquals(R.string.turn_interrupted_app_restarted, InterruptReason.HOST_RESTARTED.interruptionLabel(BackendKind.LOCAL))
        assertEquals(R.string.turn_interrupted_remote_restarted, InterruptReason.HOST_RESTARTED.interruptionLabel(BackendKind.REMOTE))
    }

    @Test
    fun incompleteTurnDoesNotOfferReplayOrShowPartialTokenTotals() {
        val answer = ConversationItem.AssistantMessage(
            "a", "s", 2L, 3L, blocks = listOf(AssistantBlock.Text("result")), modelName = "test",
        )
        val entry = TurnEntry(Turn("t", TurnStatus.COMPLETED, startedAt = 1L), listOf(answer))
        for (part in listOf(entry.copy(partialStart = true), entry.copy(partialEnd = true))) {
            assertFalse(listOf(part).canReplayAt(0))
            val segments = groupTurnSegments(listOf(part))
            assertTrue(segments.any { it is TimelineSegment.SingleItem && it.item == answer })
            assertTrue(segments.none { it is TimelineSegment.TurnFooter })
        }
        assertTrue(listOf(entry).canReplayAt(0))
        assertTrue(groupTurnSegments(listOf(entry)).any { it is TimelineSegment.TurnFooter && it.telemetry != null })
    }

    @Test
    fun groupTurnSegmentsIncrementalReusesUnchangedTurnSegmentInstances() {
        val turn1 = TurnEntry(
            Turn("t1", TurnStatus.COMPLETED, startedAt = 100L, completedAt = 200L),
            listOf(
                ConversationItem.UserMessage("u1", 100L, 100L, "Hello"),
                ConversationItem.AssistantMessage("a1", "s1", 110L, 200L, blocks = listOf(AssistantBlock.Text("Hi!"))),
            ),
        )
        val turn2a = TurnEntry(
            Turn("t2", TurnStatus.RUNNING, startedAt = 300L),
            listOf(
                ConversationItem.UserMessage("u2", 300L, 300L, "Write code"),
                ConversationItem.AssistantMessage("a2", "s2", 310L, blocks = listOf(AssistantBlock.Text("fun "))),
            ),
        )
        val cache = TimelineProjection()
        val firstSnapshot = cache.project(listOf(turn1, turn2a))
        val retried = listOf(turn1, turn2a.copy(turn = turn2a.turn.copy(retryOf = turn1.turn.id)))
        assertFalse(retried.canReplayAt(0))
        assertTrue(retried.canReplayAt(1))
        val first = firstSnapshot.segments

        // Streaming delta updates turn2 ONLY — turn1 segments MUST remain referentially identical!
        val turn2b = turn2a.copy(
            items = listOf(
                turn2a.items[0],
                ConversationItem.AssistantMessage("a2", "s2", 310L, blocks = listOf(AssistantBlock.Text("fun main() {}"))),
            ),
        )
        val secondSnapshot = cache.project(listOf(turn1, turn2b))
        val second = secondSnapshot.segments
        assertSame(firstSnapshot.turnIndexById, secondSnapshot.turnIndexById)
        assertEquals(second.last().key, secondSnapshot.lastSegmentKeyByTurn["t2"])
        assertTrue(secondSnapshot.running)
        val fresh = cache.project(listOf(turn1))
        assertFalse(fresh.running)
        assertEquals(setOf("t1"), fresh.turnIndexById.keys)
        assertFalse("t2" in fresh.lastSegmentKeyByTurn)
        assertSame("Unchanged turn1 user segment must reuse cached object", first[0], second[0])
        assertSame("Unchanged turn1 assistant segment must reuse cached object", first[1], second[1])
        assertTrue(second.all { it.contentTypeKey.isNotBlank() })
    }

    @Test
    fun classifyToolKindMapsAllToolFamiliesAccurately() {
        assertEquals(TraceToolGroupKind.READ, classifyToolKind("read_file"))
        assertEquals(TraceToolGroupKind.READ, classifyToolKind("grep"))
        assertEquals(TraceToolGroupKind.SHELL, classifyToolKind("run_command"))
        assertEquals(TraceToolGroupKind.SHELL, classifyToolKind("adb_shell"))
        assertEquals(TraceToolGroupKind.EDIT, classifyToolKind("edit_file"))
        assertEquals(TraceToolGroupKind.OTHER, classifyToolKind("device_info"))
    }

    @Test
    fun extractHumanToolArgHintParsesPathsCommandsAndQueriesCleanly() {
        assertEquals("MainActivity.kt", extractHumanToolArgHint("""{"file_path":"/very/long/project/path/src/main/MainActivity.kt"}"""))
        assertEquals("git status --short", extractHumanToolArgHint("""{"command":"git status --short"}"""))
        assertEquals("Compose performance", extractHumanToolArgHint("""{"query":"Compose performance"}"""))
        assertNull(extractHumanToolArgHint("{}"))
        assertNull(extractHumanToolArgHint("not-json"))
    }

    @Test
    fun flattenTraceStepsUnpacksGroupedToolsAndThinking() {
        val turn = Turn("t1", TurnStatus.COMPLETED, startedAt = 100L, completedAt = 500L)
        val t1 = ConversationItem.ToolCall(
            id = "tc1", stepId = "s1", callId = "c1", toolName = "read_file", argumentsJson = """{"path":"a.kt"}""",
            status = ToolCallStatus.COMPLETED, startedAt = 100L, completedAt = 150L, durationMs = 50L,
        )
        val t2 = ConversationItem.ToolCall(
            id = "tc2", stepId = "s1", callId = "c2", toolName = "list_files", argumentsJson = """{}""",
            status = ToolCallStatus.COMPLETED, startedAt = 160L, completedAt = 200L, durationMs = 40L,
        )
        val msg = ConversationItem.AssistantMessage("a1", "s2", 210L, 500L, blocks = listOf(AssistantBlock.Thinking("hmm"), AssistantBlock.Text("done")))
        val segs = groupTurnSegments(listOf(TurnEntry(turn, listOf(t1, t2, msg))))
        val trace = segs.filterIsInstance<TimelineSegment.Trace>().single()
        val flat = flattenTraceSteps(trace.entries, turnRunning = false, batchById = emptyMap())
        assertEquals(3, flat.size)
    }

    @Test
    fun longCheckpointRenderingKeepsTheExactTextAcrossBoundedRows() {
        val short = "## Markdown\n\nA short summary"
        assertEquals(listOf(short.indices), checkpointRanges(short))
        for (text in listOf("中文测试🙂abc".repeat(25_000), ("x".repeat(1023) + "\r\n").repeat(5), "line\n".repeat(1000))) {
            val rows = checkpointRanges(text).map { text.substring(it) }
            assertTrue(rows.size > 1)
            assertTrue(rows.all { it.length <= 1024 && it.count { c -> c == '\n' } <= 48 })
            assertTrue(rows.none { it.first().isLowSurrogate() || it.last().isHighSurrogate() || it.endsWith('\r') })
            assertEquals(text, rows.joinToString(""))
        }
    }

    @Test
    fun draftAndChangeRequestsUseOneSessionAndServerSnapshot() {
        val local = BackendUiState(kind = BackendKind.LOCAL, activeSessionId = "local")
        val remote = BackendUiState(
            kind = BackendKind.REMOTE, ready = true, activeSessionId = "remote",
            connection = com.mashiro.sokami.core.RemoteConnectionSnapshot(
                phase = com.mashiro.sokami.core.ConnectionPhase.CONNECTED, serverOrigin = "https://example.test",
            ),
            draftUpdate = com.mashiro.sokami.core.DraftUpdate("remote", 7L),
        )
        assertEquals("local", local.toShellSelection().sessionId)
        val selected = remote.toShellSelection()
        assertEquals("remote", selected.sessionId)
        assertEquals("https://example.test", selected.origin)
        assertEquals(7L, selected.draftUpdate?.revision)
        assertTrue(selected.connected)
        assertNull(remote.copy(activeSessionId = "other").toShellSelection().draftUpdate)
        assertEquals(selected, remote.copy(content = SessionContent(1, emptyList())).toShellSelection())
    }

    @Test
    fun pagesWithOnlyAnnotationsOrAnOlderCursorStillShowTheTimeline() {
        val session = SessionSummary(id = "s", title = "Chat", modelId = "m", reasoning = ReasoningLevel.MEDIUM, createdAt = 1L, lastActivityAt = 2L)
        val state = BackendUiState(kind = BackendKind.REMOTE, ready = true, sessions = listOf(session), activeSessionId = "s")
        val empty = SessionContent(15L, emptyList())
        fun visible(content: SessionContent) = state.copy(content = content).toChatBodySlice().hasSessionContent
        assertTrue(state.toChatBodySlice().historyPending)
        assertTrue(state.copy(sessionLoadError = "offline").toChatBodySlice().historyFailed)
        assertFalse(state.copy(content = empty).toChatBodySlice().historyPending)
        assertEquals("Chat", state.copy(content = empty).toChatBodySlice().activeSession?.title)
        assertFalse(visible(empty))
        assertTrue(visible(empty.copy(compactions = listOf(com.mashiro.sokami.core.CompactionCheckpoint("checkpoint")))))
        assertTrue(visible(empty.copy(markers = listOf(com.mashiro.sokami.core.SessionMarker("model", 4L)))))
        assertTrue(visible(empty.copy(olderCursor = com.mashiro.sokami.core.SessionHistoryCursor(1L, 9L))))
    }

    @Test
    fun narrowUiSlicesRemainEqualAcrossPureStreamingTextDeltas() {
        val model = ModelConfig(id = "m1", providerId = "p1", modelId = "gpt-5", name = "GPT-5")
        val provider = ModelProviderConfig("p1", "OpenAI", ModelProtocol.OPENAI_COMPLETIONS, "https://api.openai.com/v1", models = listOf(model))
        val session = SessionSummary(id = "s1", title = "Chat", modelId = "m1", reasoning = ReasoningLevel.MEDIUM, createdAt = 10L, lastActivityAt = 20L)
        val turnA = TurnEntry(
            Turn("t1", TurnStatus.RUNNING, startedAt = 100L),
            listOf(ConversationItem.AssistantMessage("a1", "st1", 100L, blocks = listOf(AssistantBlock.Text("Hello")))),
        )
        val turnB = TurnEntry(
            Turn("t1", TurnStatus.RUNNING, startedAt = 100L),
            listOf(ConversationItem.AssistantMessage("a1", "st1", 100L, blocks = listOf(AssistantBlock.Text("Hello world streaming delta")))),
        )
        val stateA = BackendUiState(
            kind = BackendKind.LOCAL, ready = true, sessions = listOf(session), providers = listOf(provider),
            activeSessionId = "s1", content = SessionContent(seq = 1L, turns = listOf(turnA)),
        )
        val stateB = stateA.copy(content = SessionContent(seq = 1L, turns = listOf(turnB)))

        // Pure text delta MUST leave TopBar, Composer, Drawer, and Overlays slices strictly equal (0 recompositions!)
        assertEquals(stateA.toTopBarSlice(), stateB.toTopBarSlice())
        assertEquals(stateA.toComposerSlice(), stateB.toComposerSlice())
        assertEquals(stateA.toDrawerSlice(), stateB.toDrawerSlice())
        assertEquals(stateA.toOverlayCardsSlice(), stateB.toOverlayCardsSlice())
        // While ChatBody slice DOES change so timeline renders the new tokens
        assertFalse(stateA.toChatBodySlice() == stateB.toChatBodySlice())
    }

    @Test
    fun resolveEffectiveModelFallsBackCleanlyBetweenActiveAndPendingSessions() {
        val m1 = ModelConfig(id = "m1", providerId = "p1", modelId = "gpt-5", name = "GPT-5")
        val m2 = ModelConfig(id = "m2", providerId = "p1", modelId = "claude-4", name = "Claude 4")
        val providers = listOf(ModelProviderConfig("p1", "P", ModelProtocol.OPENAI_COMPLETIONS, "https://a.test", models = listOf(m1, m2)))

        assertEquals(m2, resolveEffectiveModel(providers, activeSessionId = "s1", activeModelId = "m2", pendingModelId = "m1"))
        assertEquals(m2, resolveEffectiveModel(providers, activeSessionId = null, activeModelId = null, pendingModelId = "m2"))
        assertEquals(m1, resolveEffectiveModel(providers, activeSessionId = null, activeModelId = null, pendingModelId = "nonexistent"))
    }

    @Test
    fun modelsViewModelOpenNewAndDirtyTrackingDetectsEdits() {
        val vm = ModelsSettingsViewModel()
        val preset = ProviderPresets.ALL.first()
        vm.openNew(preset)
        assertTrue(vm.uiState.value.pageTarget is ProviderPageTarget.New)
        assertFalse("Fresh preset draft must not be dirty", vm.computeIsDirty(null, preset))

        vm.updateDraft { it.copy(name = "Custom Name") }
        assertTrue("Edited name must flip dirty flag", vm.computeIsDirty(null, preset))

        vm.updateDraft { it.copy(name = preset.name, customHeaders = listOf(HeaderDraft(1, "X-Key", "val"))) }
        assertTrue("Added custom header must flip dirty flag", vm.computeIsDirty(null, preset))
    }

    @Test
    fun modelsViewModelSaveProviderUpdatesStateAndResetsSavingOnError() = runTest {
        val vm = ModelsSettingsViewModel()
        vm.openNew(null)
        vm.updateDraft { it.copy(name = "MyLLM", baseUrl = "https://api.example.com") }

        var savedCallbackHit = false
        vm.saveProvider(
            existing = null,
            callbacks = stubSettingsCallbacks(),
            savedToast = "Saved!",
            onSaved = { savedCallbackHit = true },
        )
        advanceUntilIdle()
        assertTrue(savedCallbackHit)
        assertFalse(vm.uiState.value.saving)
        assertEquals("Saved!", vm.uiState.value.statusMsg)
        assertEquals(ProviderPageTarget.Edit("pr_saved"), vm.uiState.value.pageTarget)

        // Failure resets `saving = false` via try/finally and surfaces error
        vm.saveProvider(
            existing = null,
            callbacks = stubSettingsCallbacks(onSaveProvider = { _, _, _, _, _, _, _, _, _ ->
                Result.failure(IllegalStateException("Disk full"))
            }),
            savedToast = "Saved!",
        )
        advanceUntilIdle()
        assertFalse(vm.uiState.value.saving)
        assertEquals("Disk full", vm.uiState.value.errorMsg)
    }

    @Test
    fun modelsViewModelTestProviderAutoSavesDirtyDraftBeforeTesting() = runTest {
        val vm = ModelsSettingsViewModel()
        val existing = ModelProviderConfig(
            id = "p1", name = "OldName", protocol = ModelProtocol.OPENAI_COMPLETIONS,
            baseUrl = "https://api.openai.com/v1", apiKeySet = true,
        )
        vm.openEdit(existing)
        vm.updateDraft { it.copy(name = "NewName") }

        val callOrder = mutableListOf<String>()
        val cb = stubSettingsCallbacks(
            onSaveProvider = { id, name, proto, url, full, auth, _, _, headers ->
                callOrder.add("save:$name")
                Result.success(
                    ModelProviderConfig(
                        id = id ?: "p1",
                        name = name,
                        protocol = proto,
                        baseUrl = url,
                        fullUrl = full,
                        authMode = auth,
                        apiKeySet = true,
                        customHeaders = headers,
                    ),
                )
            },
            onTestProvider = { id ->
                callOrder.add("test:$id")
                Result.success(210L)
            },
        )
        vm.testProvider(existing, cb, savedToast = "Saved") { ms -> "OK ${ms}ms" }
        advanceUntilIdle()

        assertEquals(listOf("save:NewName", "test:p1"), callOrder)
        assertFalse(vm.uiState.value.testing)
        assertEquals("OK 210ms", vm.uiState.value.statusMsg)
    }

    @Test
    fun modelsViewModelDiagnoseProviderRecordsStepsAndResetsFlagOnException() = runTest {
        val vm = ModelsSettingsViewModel()
        val existing = ModelProviderConfig("p1", "OpenAI", ModelProtocol.OPENAI_COMPLETIONS, "https://api.openai.com/v1")
        vm.openEdit(existing)

        vm.diagnoseProvider(existing, stubSettingsCallbacks(), savedToast = "Saved")
        advanceUntilIdle()
        assertFalse(vm.uiState.value.diagnosing)
        assertEquals(1, vm.uiState.value.diagStepsByProvider["p1"]?.size)

        vm.diagnoseProvider(
            existing,
            stubSettingsCallbacks(onDiagnoseProvider = { throw RuntimeException("Network down") }),
            savedToast = "Saved",
        )
        advanceUntilIdle()
        assertFalse(vm.uiState.value.diagnosing)
        assertEquals("Network down", vm.uiState.value.errorMsg)
    }

    @Test
    fun modelsViewModelPingModelTracksOkAndErrorAndDeleteClearsPing() = runTest {
        val vm = ModelsSettingsViewModel()
        vm.pingModel("p1", "m1", stubSettingsCallbacks(onTestModel = { _, _ -> Result.success(95L) }))
        advanceUntilIdle()
        assertEquals(ModelPingResult.Ok(95L), vm.uiState.value.modelPings["m1"])

        vm.pingModel("p1", "m2", stubSettingsCallbacks(onTestModel = { _, _ -> Result.failure(IllegalStateException("404")) }))
        advanceUntilIdle()
        assertEquals(ModelPingResult.Err("404"), vm.uiState.value.modelPings["m2"])

        vm.deleteModel("m1", stubSettingsCallbacks())
        advanceUntilIdle()
        assertNull(vm.uiState.value.modelPings["m1"])
    }

    @Test
    fun modelsViewModelDeleteProviderReturnsToListPage() = runTest {
        val vm = ModelsSettingsViewModel()
        val existing = ModelProviderConfig("p1", "OpenAI", ModelProtocol.OPENAI_COMPLETIONS, "https://api.openai.com/v1")
        vm.openEdit(existing)
        vm.deleteProvider("p1", stubSettingsCallbacks())
        advanceUntilIdle()
        assertEquals(ProviderPageTarget.List, vm.uiState.value.pageTarget)
        assertNull(vm.uiState.value.draft)
    }

    @Test
    fun modelsViewModelApplyPresetOverwritesDraftFieldsCleanly() {
        val vm = ModelsSettingsViewModel()
        vm.openNew(null)
        val anthropic = ProviderPresets.ALL.first { it.protocol == ModelProtocol.ANTHROPIC_MESSAGES }
        vm.applyPreset(anthropic)
        assertEquals(anthropic.name, vm.uiState.value.draft?.name)
        assertEquals(anthropic.baseUrl, vm.uiState.value.draft?.baseUrl)
        assertEquals(ModelProtocol.ANTHROPIC_MESSAGES, vm.uiState.value.draft?.protocol)
    }

    @Test
    fun twoPaneBackPopCountExitsSettingsAtomicallyWithoutTrappingFirstBack() {
        assertEquals(0, computeSokamiBackPopCount(listOf(SokamiRoute.Chat), isTwoPane = true))
        // Portrait pops one pane at a time
        assertEquals(
            1,
            computeSokamiBackPopCount(
                listOf(SokamiRoute.Chat, SokamiRoute.SettingsHome, SokamiRoute.SettingsAppearance),
                isTwoPane = false,
            ),
        )
        // Two-pane split Settings pops both SettingsHome + SettingsDetail atomically
        assertEquals(
            2,
            computeSokamiBackPopCount(
                listOf(SokamiRoute.Chat, SokamiRoute.SettingsHome, SokamiRoute.SettingsAppearance),
                isTwoPane = true,
            ),
        )
        // Modal QrScanner above two-pane Settings only pops QrScanner
        assertEquals(
            1,
            computeSokamiBackPopCount(
                listOf(SokamiRoute.Chat, SokamiRoute.SettingsHome, SokamiRoute.SettingsRemote, SokamiRoute.QrScanner),
                isTwoPane = true,
            ),
        )
    }

    @Test
    fun searchHighlightMatchesPhraseMultiTermCjkAndPreservesExistingSpans() {
        // Case-insensitive exact phrase matches
        assertEquals(
            listOf(6..11, 20..25),
            findSearchMatchRanges("Hello Sokami world! SOKAMI!", "sokami"),
        )
        // CJK substring match
        assertEquals(
            listOf(2..5),
            findSearchMatchRanges("测试字符高亮功能", "字符高亮"),
        )
        // Multi-term FTS fallback when words appear apart
        assertEquals(
            listOf(0..4, 15..20),
            findSearchMatchRanges("alpha middle   beta22 end", "alpha beta22"),
        )
        // Blank or non-matching returns empty
        assertTrue(findSearchMatchRanges("hello", "   ").isEmpty())
        assertTrue(findSearchMatchRanges("hello", "missing").isEmpty())

        // Existing markdown spans are preserved when search highlight overlays them
        val existingStyle = SpanStyle(fontWeight = FontWeight.Bold)
        val highlightStyle = SpanStyle(background = Color.Yellow, color = Color.Black)
        val styled = buildAnnotatedString {
            append("bold token here")
            addStyle(existingStyle, 0, 4)
        }
        val highlighted = applySearchHighlight(styled, "token", highlightStyle)
        assertEquals("bold token here", highlighted.text)
        assertEquals(2, highlighted.spanStyles.size)
        assertEquals(0 to 4, highlighted.spanStyles[0].start to highlighted.spanStyles[0].end)
        assertEquals(5 to 10, highlighted.spanStyles[1].start to highlighted.spanStyles[1].end)
        assertEquals(highlightStyle, highlighted.spanStyles[1].item)
    }

    @Test
    fun estimateSearchScrollOffsetAndExtractSegmentTextPositionLongMessages() {
        // Short message that fits in viewport needs no inner offset
        assertEquals(0, estimateSearchScrollOffsetPx(itemHeightPx = 400, viewportHeightPx = 900, matchStartChar = 300, totalChars = 400))
        // Tall message with match near middle aligns near upper third
        val midOffset = estimateSearchScrollOffsetPx(itemHeightPx = 3000, viewportHeightPx = 900, matchStartChar = 1500, totalChars = 3000)
        assertEquals(1200, midOffset)
        // Match near bottom clamps cleanly to max scrollable offset
        val tailOffset = estimateSearchScrollOffsetPx(itemHeightPx = 3000, viewportHeightPx = 900, matchStartChar = 2950, totalChars = 3000)
        assertEquals(2100, tailOffset)

        val turn = Turn("t1", TurnStatus.COMPLETED, startedAt = 1L)
        val msg = ConversationItem.AssistantMessage(
            id = "a1",
            stepId = "s1",
            startedAt = 1L,
            completedAt = 2L,
            blocks = listOf(
                AssistantBlock.Text("First paragraph"),
                AssistantBlock.Text("Second paragraph with needle"),
            ),
        )
        val seg = groupTurnSegments(listOf(TurnEntry(turn, listOf(msg)))).first()
        val text = extractSegmentSearchText(seg)
        assertTrue(text.contains("First paragraph"))
        assertTrue(text.contains("needle"))
    }
}
