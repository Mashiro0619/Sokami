package com.mashiro.sokami.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

class CorePhase6UnitTest {

    private fun baseContent(seq: Long = 1L, turns: List<TurnEntry> = emptyList()) = SessionContent(
        seq = seq,
        turns = turns,
    )

    @Test
    fun applyTurnStartedAppendsUpdatesAndRejectsStaleSeq() {
        val t1 = Turn(id = "t1", status = TurnStatus.RUNNING, startedAt = 100L)
        val c1 = SessionReducer.applyTurnStarted(baseContent(seq = 1L), seq = 2L, turn = t1)
        assertEquals(2L, c1.seq)
        assertEquals(1, c1.turns.size)

        // Stale seq <= current seq is ignored
        val stale = SessionReducer.applyTurnStarted(c1, seq = 2L, turn = Turn("t2", TurnStatus.RUNNING, startedAt = 200L))
        assertSame(c1, stale)

        // Updating existing turn id replaces metadata without duplicating turn entry
        val t1Updated = t1.copy(status = TurnStatus.COMPLETED, completedAt = 300L)
        val c2 = SessionReducer.applyTurnStarted(c1, seq = 3L, turn = t1Updated)
        assertEquals(1, c2.turns.size)
        assertEquals(TurnStatus.COMPLETED, c2.turns[0].turn.status)
    }

    @Test
    fun applyTurnStartedClearsCompletedTodosForNewNonRetryTurn() {
        val completedTodos = SessionTodoState(
            todos = listOf(TodoItem("Step A", TodoStatus.COMPLETED)),
            updatedAt = 50L,
            turnId = "t1",
            callId = "c1",
        )
        val initial = SessionContent(seq = 1L, turns = emptyList(), todos = completedTodos)

        // Retry turn keeps completed todos
        val retry = SessionReducer.applyTurnStarted(
            initial,
            seq = 2L,
            turn = Turn("t2", TurnStatus.RUNNING, startedAt = 100L, retryOf = "t1"),
        )
        assertNotNull(retry.todos)

        // Fresh turn clears all-completed todos
        val fresh = SessionReducer.applyTurnStarted(
            retry,
            seq = 3L,
            turn = Turn("t3", TurnStatus.RUNNING, startedAt = 200L),
        )
        assertNull(fresh.todos)
    }

    @Test
    fun applyItemUpsertAppendsReplacesAndUpdatesTodosFromTodoWrite() {
        val turn = Turn("t1", TurnStatus.RUNNING, startedAt = 100L)
        val c1 = SessionReducer.applyTurnStarted(baseContent(0L), 1L, turn)
        val user = ConversationItem.UserMessage(id = "u1", startedAt = 100L, completedAt = 100L, text = "hi")
        val c2 = SessionReducer.applyItemUpsert(c1, 2L, "t1", user)
        assertEquals(1, c2.turns[0].items.size)

        val updatedUser = user.copy(text = "edited")
        val c3 = SessionReducer.applyItemUpsert(c2, 3L, "t1", updatedUser)
        assertEquals(1, c3.turns[0].items.size)
        assertEquals("edited", (c3.turns[0].items[0] as ConversationItem.UserMessage).text)

        val todoTool = ConversationItem.ToolCall(
            id = "tc1",
            stepId = "s1",
            callId = "call_todo",
            toolName = "todo_write",
            argumentsJson = """{"todos":[{"content":"  Fix   bug  ","status":"in_progress"}],"explanation":"track"}""",
            status = ToolCallStatus.COMPLETED,
            startedAt = 120L,
            completedAt = 130L,
        )
        val c4 = SessionReducer.applyItemUpsert(c3, 4L, "t1", todoTool)
        assertEquals(1, c4.todos?.todos?.size)
        assertEquals("Fix bug", c4.todos?.todos?.first()?.content)
        assertEquals("track", c4.todos?.explanation)
    }

    @Test
    fun applyItemUpsertClearsTodosOnApprovedClearPlanProposal() {
        val turn = Turn("t1", TurnStatus.RUNNING, startedAt = 100L)
        val todos = SessionTodoState(listOf(TodoItem("Task", TodoStatus.IN_PROGRESS)), updatedAt = 100L, turnId = "t1", callId = "c1")
        val start = SessionContent(seq = 1L, turns = listOf(TurnEntry(turn, emptyList())), todos = todos)
        val plan = ConversationItem.PlanProposal(
            id = "p1",
            planId = "pl1",
            title = "Plan",
            markdown = "# Plan",
            status = PlanProposalStatus.APPROVED_CLEAR,
            startedAt = 150L,
        )
        val updated = SessionReducer.applyItemUpsert(start, 2L, "t1", plan)
        assertNull(updated.todos)
    }

    @Test
    fun applyItemDeltaStreamsTextThinkingToolRefAndClearsRetryingNotice() {
        val turn = Turn("t1", TurnStatus.RUNNING, startedAt = 100L)
        val asst = ConversationItem.AssistantMessage(id = "a1", stepId = "s1", startedAt = 110L)
        var c = SessionContent(seq = 2L, turns = listOf(TurnEntry(turn, listOf(asst))))

        c = SessionReducer.applyItemDelta(c, "t1", "a1", ItemDelta.Retrying(RetryNotice(1, 3, 1000L, 2000L, "rate_limit")))
        assertNotNull((c.turns[0].items[0] as ConversationItem.AssistantMessage).retrying)

        c = SessionReducer.applyItemDelta(c, "t1", "a1", ItemDelta.ThinkingDelta(0, "Plan "))
        c = SessionReducer.applyItemDelta(c, "t1", "a1", ItemDelta.ThinkingDelta(0, "steps"))
        c = SessionReducer.applyItemDelta(c, "t1", "a1", ItemDelta.TextDelta(1, "Hello "))
        c = SessionReducer.applyItemDelta(c, "t1", "a1", ItemDelta.TextDelta(1, "world"))
        c = SessionReducer.applyItemDelta(c, "t1", "a1", ItemDelta.ToolCallStart(2, "call_9", "read_file"))

        val msg = c.turns[0].items[0] as ConversationItem.AssistantMessage
        assertNull("Streaming delta must clear retrying notice", msg.retrying)
        assertEquals("Plan steps", (msg.blocks[0] as AssistantBlock.Thinking).text)
        assertEquals("Hello world", (msg.blocks[1] as AssistantBlock.Text).text)
        assertEquals("read_file", (msg.blocks[2] as AssistantBlock.ToolCallRef).name)

        // BlockEnd replaces block cleanly
        c = SessionReducer.applyItemDelta(c, "t1", "a1", ItemDelta.BlockEnd(0, AssistantBlock.Thinking("Final", durationMs = 450L)))
        val ended = (c.turns[0].items[0] as ConversationItem.AssistantMessage).blocks[0] as AssistantBlock.Thinking
        assertEquals(450L, ended.durationMs)
    }

    @Test
    fun applyItemDeltaRejectsOutOfRangeBlockIndexAndHandlesToolAndExecutorDeltas() {
        val turn = Turn("t1", TurnStatus.RUNNING, startedAt = 100L)
        val asst = ConversationItem.AssistantMessage(id = "a1", stepId = "s1", startedAt = 100L)
        val tool = ConversationItem.ToolCall(id = "tc1", stepId = "s1", callId = "c1", toolName = "shell", status = ToolCallStatus.RUNNING, startedAt = 100L)
        val execMsg = ConversationItem.ExecutorMessage(id = "em1", executorName = "codex", startedAt = 100L, text = "")
        val execAct = ConversationItem.ExecutorActivity(id = "ea1", activityId = "act1", executorName = "codex", kind = "command", title = "Run", status = "running", startedAt = 100L)
        var c = SessionContent(seq = 2L, turns = listOf(TurnEntry(turn, listOf(asst, tool, execMsg, execAct))))

        // Negative or >= MAX_BLOCK_INDEX is a no-op
        val unchangedNeg = SessionReducer.applyItemDelta(c, "t1", "a1", ItemDelta.TextDelta(-1, "x"))
        val unchangedHigh = SessionReducer.applyItemDelta(c, "t1", "a1", ItemDelta.TextDelta(SessionReducer.MAX_BLOCK_INDEX, "x"))
        assertSame(c, unchangedNeg)
        assertSame(c, unchangedHigh)

        // Tool output & phase deltas
        c = SessionReducer.applyItemDelta(c, "t1", "tc1", ItemDelta.ToolOutputDelta("line 1\n"))
        c = SessionReducer.applyItemDelta(c, "t1", "tc1", ItemDelta.ToolPhaseDelta(ToolCallPhase.AWAITING_APPROVAL))
        val updatedTool = c.turns[0].items[1] as ConversationItem.ToolCall
        assertEquals("line 1\n", updatedTool.outputPreview)
        assertEquals(ToolCallPhase.AWAITING_APPROVAL, updatedTool.phase)

        // Executor message & activity deltas
        c = SessionReducer.applyItemDelta(c, "t1", "em1", ItemDelta.ExecutorText("hello"))
        c = SessionReducer.applyItemDelta(c, "t1", "em1", ItemDelta.ExecutorThinking("ponder"))
        val updatedExecMsg = c.turns[0].items[2] as ConversationItem.ExecutorMessage
        assertEquals("hello", updatedExecMsg.text)
        assertEquals("ponder", updatedExecMsg.thinking)

        c = SessionReducer.applyItemDelta(c, "t1", "ea1", ItemDelta.ExecutorActivityDelta(appendOutput = "out1\n", status = "completed"))
        val updatedExecAct = c.turns[0].items[3] as ConversationItem.ExecutorActivity
        assertEquals("out1\n", updatedExecAct.output)
        assertEquals("completed", updatedExecAct.status)
    }

    @Test
    fun applySessionRewoundDropsRemovedTurnsCompactionsAndMarkersAndRederivesTodos() {
        val t1 = TurnEntry(
            Turn("t1", TurnStatus.COMPLETED, startedAt = 100L),
            listOf(
                ConversationItem.ToolCall(
                    id = "tc1", stepId = "s1", callId = "c1", toolName = "todo_write",
                    argumentsJson = """{"todos":[{"content":"Keep me","status":"pending"}]}""",
                    status = ToolCallStatus.COMPLETED, startedAt = 100L, completedAt = 110L,
                ),
            ),
        )
        val t2 = TurnEntry(
            Turn("t2", TurnStatus.COMPLETED, startedAt = 200L),
            listOf(
                ConversationItem.ToolCall(
                    id = "tc2", stepId = "s2", callId = "c2", toolName = "todo_write",
                    argumentsJson = """{"todos":[{"content":"Later task","status":"completed"}]}""",
                    status = ToolCallStatus.COMPLETED, startedAt = 200L, completedAt = 210L,
                ),
            ),
        )
        val content = SessionContent(
            seq = 5L,
            turns = listOf(t1, t2),
            compactions = listOf(
                CompactionCheckpoint("cmp1", afterTurnId = "t1", createdAt = 150L),
                CompactionCheckpoint("cmp2", afterTurnId = "t2", createdAt = 250L),
            ),
            markers = listOf(
                SessionMarker(kind = "model", seq = 3L, turnId = "t1", createdAt = 120L, label = "m1"),
                SessionMarker(kind = "model", seq = 5L, turnId = "t2", createdAt = 220L, label = "m2"),
            ),
        )

        val rewound = SessionReducer.applySessionRewound(content, seq = 6L, removedTurnIds = setOf("t2"))
        assertEquals(listOf("t1"), rewound.turns.map { it.turn.id })
        assertEquals(listOf("cmp1"), rewound.compactions.map { it.id })
        assertEquals(listOf("m1"), rewound.markers.map { it.label })
        assertEquals(listOf("Keep me"), rewound.todos?.todos?.map { it.content })
    }

    @Test
    fun mergeDeltaContentPreservesBaseTurnsAndRejectsLowerSeq() {
        val base = SessionContent(
            seq = 10L,
            turns = listOf(TurnEntry(Turn("t1", TurnStatus.COMPLETED, startedAt = 100L), emptyList())),
            readOnlyUnreadable = false,
        )
        val olderDelta = SessionContent(seq = 9L, turns = emptyList())
        assertSame(base, SessionReducer.mergeDeltaContent(base, olderDelta))

        val emptyDelta = SessionContent(seq = 12L, turns = emptyList())
        val mergedEmpty = SessionReducer.mergeDeltaContent(base, emptyDelta)
        assertEquals(12L, mergedEmpty.seq)
        assertEquals(listOf("t1"), mergedEmpty.turns.map { it.turn.id })

        val newTurnDelta = SessionContent(
            seq = 15L,
            turns = listOf(TurnEntry(Turn("t2", TurnStatus.RUNNING, startedAt = 200L), emptyList())),
        )
        val merged = SessionReducer.mergeDeltaContent(mergedEmpty, newTurnDelta)
        assertEquals(listOf("t1", "t2"), merged.turns.map { it.turn.id })
    }

    @Test
    fun parseTodoArgsRejectsInvalidPayloadsAndNormalizesWhitespace() {
        assertNull(SessionReducer.parseTodoArgs("not json"))
        assertNull(SessionReducer.parseTodoArgs("""{"todos":"wrong"}"""))
        assertNull(SessionReducer.parseTodoArgs("""{"todos":[{"content":"   ","status":"pending"}]}"""))
        assertNull(SessionReducer.parseTodoArgs("""{"todos":[{"content":"x","status":"bogus"}]}"""))

        val ok = SessionReducer.parseTodoArgs("""{"todos":[{"content":"Line\n\tTwo","status":"completed"}],"explanation":"  done  "}""")
        assertNotNull(ok)
        assertEquals("Line Two", ok!!.first.single().content)
        assertEquals(TodoStatus.COMPLETED, ok.first.single().status)
        assertEquals("done", ok.second)
    }

    @Test
    fun trimTailSafeHandlesExactLengthEmptyAndSurrogateBoundaries() {
        assertEquals("", SessionReducer.trimTailSafe("", maxChars = 5))
        assertEquals("hello", SessionReducer.trimTailSafe("hello", maxChars = 5))
        assertEquals("world", SessionReducer.trimTailSafe("hello world", maxChars = 5))
        val rocket = "\uD83D\uDE80"
        val trimmed = SessionReducer.trimTailSafe("ab$rocket$rocket", maxChars = 3)
        assertFalse(Character.isLowSurrogate(trimmed[0]))
        assertEquals(rocket, trimmed)
    }

    @Test
    fun reasoningLevelWireParsingAndDefaultPicking() {
        assertEquals(ReasoningLevel.OFF, ReasoningLevel.fromWire("off"))
        assertEquals(ReasoningLevel.MINIMAL, ReasoningLevel.fromWire("minimal"))
        assertEquals(ReasoningLevel.LOW, ReasoningLevel.fromWire("low"))
        assertEquals(ReasoningLevel.MEDIUM, ReasoningLevel.fromWire("medium"))
        assertEquals(ReasoningLevel.HIGH, ReasoningLevel.fromWire("high"))
        assertEquals(ReasoningLevel.XHIGH, ReasoningLevel.fromWire("xhigh"))
        assertEquals(ReasoningLevel.MAX, ReasoningLevel.fromWire("max"))
        assertEquals(ReasoningLevel.OFF, ReasoningLevel.fromWire("unknown_value"))

        assertEquals(ReasoningLevel.OFF, ReasoningLevel.pickDefault(emptyList()))
        assertEquals(ReasoningLevel.MEDIUM, ReasoningLevel.pickDefault(listOf(ReasoningLevel.LOW, ReasoningLevel.MEDIUM, ReasoningLevel.HIGH)))
        assertEquals(ReasoningLevel.LOW, ReasoningLevel.pickDefault(listOf(ReasoningLevel.LOW, ReasoningLevel.HIGH)))
    }

    @Test
    fun permissionModeWireParsingRoundTripsAllFiveModes() {
        for (mode in PermissionMode.entries) {
            assertEquals(mode, PermissionMode.fromWire(mode.wireValue))
        }
        assertEquals(PermissionMode.WORKSPACE_AUTO, PermissionMode.fromWire("invalid"))
    }

    @Test
    fun providerPresetsNormalizeBaseUrlsAcrossProtocols() {
        assertEquals("https://api.openai.com/v1", ProviderPresets.normalizeBaseUrl("https://api.openai.com/", ModelProtocol.OPENAI_COMPLETIONS, false))
        assertEquals("https://api.openai.com/v1/chat/completions", ProviderPresets.normalizeBaseUrl("https://api.openai.com/v1/chat/completions/", ModelProtocol.OPENAI_COMPLETIONS, false))
        assertEquals("https://generativelanguage.googleapis.com/v1beta", ProviderPresets.normalizeBaseUrl("https://generativelanguage.googleapis.com/", ModelProtocol.GOOGLE_GENERATIVE_AI, false))
        assertEquals("https://api.anthropic.com", ProviderPresets.normalizeBaseUrl("https://api.anthropic.com/", ModelProtocol.ANTHROPIC_MESSAGES, false))
        assertEquals("https://custom.proxy/my/exact/path", ProviderPresets.normalizeBaseUrl("https://custom.proxy/my/exact/path/", ModelProtocol.OPENAI_COMPLETIONS, true))
    }

    @Test
    fun providerPresetsInferModelDefaultsForMajorFamilies() {
        val claude = ProviderPresets.inferModelDefaults("claude-sonnet-4-6")
        assertTrue(claude.contextWindow >= 200_000)
        assertTrue(claude.reasoningLevels.isNotEmpty())

        val o3 = ProviderPresets.inferModelDefaults("o3-mini")
        assertTrue(o3.reasoningLevels.isNotEmpty())

        val gemini = ProviderPresets.inferModelDefaults("gemini-2.5-pro")
        assertTrue(gemini.contextWindow >= 1_000_000)
        assertTrue(gemini.reasoningLevels.isNotEmpty())

        val unknown = ProviderPresets.inferModelDefaults("my-local-llama")
        assertTrue(unknown.contextWindow > 0)
        assertTrue(unknown.maxOutputTokens > 0)
    }

    @Test
    fun pairingQrCodecParsesValidAndRejectsInvalidPayloads() {
        val ok = PairingQrCodec.parse("sokami://pair?origin=https%3A%2F%2F192.168.1.5%3A7420&code=ABCD-2345")
        assertTrue(ok.isSuccess)
        assertEquals("https://192.168.1.5:7420", ok.getOrThrow().origin)
        assertEquals("ABCD-2345", ok.getOrThrow().code)

        assertTrue(PairingQrCodec.parse("https://example.com/pair").isFailure)
        assertTrue(PairingQrCodec.parse("sokami://pair?origin=https://a.com").isFailure)
        assertTrue(PairingQrCodec.parse("sokami://pair?code=1234").isFailure)
        assertTrue(PairingQrCodec.parse("not a uri at all").isFailure)
    }

    @Test
    fun backendUiStateHelpersComputeActiveFiltersAndModelPairs() {
        val m1 = ModelConfig(id = "m1", providerId = "p1", modelId = "gpt-5", name = "GPT-5")
        val provider = ModelProviderConfig(id = "p1", name = "OpenAI", protocol = ModelProtocol.OPENAI_COMPLETIONS, baseUrl = "https://api.openai.com/v1", models = listOf(m1))
        val st = BackendUiState(
            kind = BackendKind.LOCAL,
            activeSessionId = "s1",
            providers = listOf(provider),
            approvals = listOf(
                PendingApproval(id = "a1", sessionId = "s1", turnId = "t1", toolName = "shell", summary = "cmd", riskLevel = RiskLevel.LOW),
                PendingApproval(id = "a2", sessionId = "s2", turnId = "t2", toolName = "shell", summary = "cmd", riskLevel = RiskLevel.HIGH),
            ),
            clarifications = listOf(PendingClarification("c1", "s1", "t1", emptyList())),
            plans = listOf(PendingPlan("pl1", "s2", "t2", "Plan", "md")),
        )
        assertEquals(2, st.pendingCountFor("s1"))
        assertEquals(2, st.pendingCountFor("s2"))
        assertEquals(0, st.pendingCountFor("s3"))
        assertEquals(1, st.activeApprovals.size)
        assertEquals(1, st.activeClarifications.size)
        assertEquals(0, st.activePlans.size)
        assertEquals(listOf(m1 to "OpenAI"), st.allModels())
    }

    @Test
    fun sessionExporterRedactsSecretsAndUsesSafeNestedCodeFences() {
        val content = SessionContent(
            seq = 2L,
            turns = listOf(
                TurnEntry(
                    Turn("t1", TurnStatus.COMPLETED, startedAt = 100L),
                    listOf(
                        ConversationItem.UserMessage("u1", 100L, 100L, "Token sk-1234567890abcdefghijklmnop"),
                        ConversationItem.AssistantMessage(
                            id = "a1", stepId = "s1", startedAt = 110L, completedAt = 150L, modelName = "test-model",
                            blocks = listOf(
                                AssistantBlock.Thinking("Internal thought"),
                                AssistantBlock.Text("Visible reply"),
                            ),
                        ),
                        ConversationItem.ToolCall(
                            id = "tc1", stepId = "s1", callId = "c1", toolName = "read_file",
                            status = ToolCallStatus.COMPLETED, startedAt = 120L, completedAt = 130L,
                            outputText = "Here is triple backtick:\n```kotlin\nval x = 1\n```",
                        ),
                    ),
                ),
            ),
        )
        val md = SessionExporter.toMarkdown("Export Test", content) { "[MASKED:$it]" }
        assertTrue(md.contains("# Export Test"))
        assertTrue(md.contains("<details><summary>Thinking</summary>"))
        assertTrue(md.contains("Visible reply"))
        assertFalse("Raw sk- API key must be redacted", md.contains("sk-1234567890abcdefghijklmnop"))
        assertTrue("Nested backticks must elevate outer fence to 4+ backticks", md.contains("````text"))
    }

    @Test
    fun secretRedactorMasksCommonCredentialPatterns() {
        val input = "Bearer skm_ABCDEFGHIJKLMNOPQRSTUVWXYZ01234567890123456 and sk-proj-abcdef1234567890abcdef123456"
        val redacted = SecretRedactor.redact(input)
        assertFalse(redacted.contains("skm_ABCDEFGHIJKLMNOPQRSTUVWXYZ"))
        assertFalse(redacted.contains("sk-proj-abcdef1234567890"))
    }

    @Test
    fun urlSecurityBlocksPrivateAndCleartextPublicUrlsAccurately() {
        assertTrue(UrlSecurity.isPublicCleartextHttp("http://example.com:7420"))
        assertFalse(UrlSecurity.isPublicCleartextHttp("https://example.com:7420"))
        assertFalse(UrlSecurity.isPublicCleartextHttp("http://192.168.1.5:7420"))
        assertFalse(UrlSecurity.isPublicCleartextHttp("http://127.0.0.1:7420"))
        assertFalse(UrlSecurity.isPublicCleartextHttp("http://10.0.0.2:7420"))
        assertEquals("https://host.local:7420", UrlSecurity.normalizeServerOrigin("https://host.local:7420/"))
        assertNull(UrlSecurity.normalizeServerOrigin("ftp://host.local"))
    }

    @Test
    fun deriveTodosFromTurnsIgnoresSupersededRetryTurns() {
        val t1 = TurnEntry(
            Turn("t1", TurnStatus.COMPLETED, startedAt = 100L),
            listOf(
                ConversationItem.ToolCall(
                    id = "tc1", stepId = "s1", callId = "c1", toolName = "todo_write",
                    argumentsJson = """{"todos":[{"content":"Old attempt","status":"pending"}]}""",
                    status = ToolCallStatus.COMPLETED, startedAt = 100L, completedAt = 110L,
                ),
            ),
        )
        val t2 = TurnEntry(
            Turn("t2", TurnStatus.COMPLETED, startedAt = 200L, retryOf = "t1"),
            listOf(
                ConversationItem.ToolCall(
                    id = "tc2", stepId = "s2", callId = "c2", toolName = "todo_write",
                    argumentsJson = """{"todos":[{"content":"Retried task","status":"in_progress"}]}""",
                    status = ToolCallStatus.COMPLETED, startedAt = 200L, completedAt = 210L,
                ),
            ),
        )
        val derived = SessionReducer.deriveTodosFromTurns(listOf(t1, t2))
        assertEquals(listOf("Retried task"), derived?.todos?.map { it.content })
    }
}
