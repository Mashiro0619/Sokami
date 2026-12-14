package com.mashiro.sokami.remote

import com.mashiro.sokami.core.AssistantBlock
import com.mashiro.sokami.core.GuardianAction
import com.mashiro.sokami.core.ApprovalDecision
import com.mashiro.sokami.core.ConversationItem
import com.mashiro.sokami.core.ItemDelta
import com.mashiro.sokami.core.SessionContent
import com.mashiro.sokami.core.ToolCallStatus
import com.mashiro.sokami.core.Turn
import com.mashiro.sokami.core.TurnEntry
import com.mashiro.sokami.core.TurnStatus
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RemotePhase6UnitTest {

    private fun streamingContent(): SessionContent = SessionContent(
        seq = 1L,
        turns = listOf(
            TurnEntry(
                Turn("t1", TurnStatus.RUNNING, startedAt = 100L),
                listOf(
                    ConversationItem.AssistantMessage(id = "a1", stepId = "s1", startedAt = 100L),
                    ConversationItem.ToolCall(id = "tc1", stepId = "s1", callId = "c1", toolName = "shell", status = ToolCallStatus.RUNNING, startedAt = 110L),
                    ConversationItem.ExecutorMessage(id = "em1", executorName = "codex", startedAt = 120L, text = ""),
                ),
            ),
        ),
    )

    @Test
    fun deltaCoalescerBatchesRapidTextDeltasInExactOrder() {
        val coalescer = RemoteDeltaCoalescer()
        assertTrue(coalescer.isEmpty())
        assertTrue(coalescer.tryEnqueue("s1", "t1", "a1", ItemDelta.TextDelta(0, "Hel")))
        assertTrue(coalescer.tryEnqueue("s1", "t1", "a1", ItemDelta.TextDelta(0, "lo ")))
        assertTrue(coalescer.tryEnqueue("s1", "t1", "a1", ItemDelta.TextDelta(0, "world!")))
        assertFalse(coalescer.isEmpty())

        val reduce = coalescer.takeBatch("s1")
        val reduced = reduce(streamingContent())
        assertEquals(reduced, reduce(streamingContent()))
        assertTrue(coalescer.isEmpty())
        val msg = reduced.turns[0].items[0] as ConversationItem.AssistantMessage
        assertEquals("Hello world!", (msg.blocks[0] as AssistantBlock.Text).text)
    }

    @Test
    fun deltaCoalescerSeparatesThinkingTextAndToolOutputAndRejectsStructuralDeltas() {
        val coalescer = RemoteDeltaCoalescer()
        assertTrue(coalescer.tryEnqueue("s1", "t1", "a1", ItemDelta.ThinkingDelta(0, "A")))
        assertTrue(coalescer.tryEnqueue("s1", "t1", "a1", ItemDelta.ThinkingDelta(0, "B")))
        assertTrue(coalescer.tryEnqueue("s1", "t1", "a1", ItemDelta.TextDelta(1, "C")))
        assertTrue(coalescer.tryEnqueue("s1", "t1", "tc1", ItemDelta.ToolOutputDelta("out1\n")))
        assertTrue(coalescer.tryEnqueue("s1", "t1", "tc1", ItemDelta.ToolOutputDelta("out2")))
        assertTrue(coalescer.tryEnqueue("s1", "t1", "em1", ItemDelta.ExecutorText("ex")))
        assertTrue(coalescer.tryEnqueue("s1", "t1", "em1", ItemDelta.ExecutorThinking("th")))

        // Structural deltas must return false so caller flushes immediately before applying
        assertFalse(coalescer.tryEnqueue("s1", "t1", "a1", ItemDelta.ToolCallStart(2, "c2", "read")))
        assertFalse(coalescer.tryEnqueue("s1", "t1", "a1", ItemDelta.BlockEnd(0, AssistantBlock.Thinking("AB"))))

        val reduced = coalescer.drainInto("s1", streamingContent())
        val msg = reduced.turns[0].items[0] as ConversationItem.AssistantMessage
        val tool = reduced.turns[0].items[1] as ConversationItem.ToolCall
        val exec = reduced.turns[0].items[2] as ConversationItem.ExecutorMessage
        assertEquals("AB", (msg.blocks[0] as AssistantBlock.Thinking).text)
        assertEquals("C", (msg.blocks[1] as AssistantBlock.Text).text)
        assertEquals("out1\nout2", tool.outputPreview)
        assertEquals("ex", exec.text)
        assertEquals("th", exec.thinking)
    }

    @Test
    fun deltaCoalescerIsolatesSessionsAndClearsCleanly() {
        val coalescer = RemoteDeltaCoalescer()
        coalescer.tryEnqueue("s1", "t1", "a1", ItemDelta.TextDelta(0, "S1"))
        coalescer.tryEnqueue("s2", "t1", "a1", ItemDelta.TextDelta(0, "S2"))

        // Draining s1 leaves s2 buffered
        val r1 = coalescer.drainInto("s1", streamingContent())
        assertEquals("S1", ((r1.turns[0].items[0] as ConversationItem.AssistantMessage).blocks[0] as AssistantBlock.Text).text)
        assertFalse(coalescer.isEmpty())

        coalescer.clearSession("s2")
        assertTrue(coalescer.isEmpty())

        coalescer.tryEnqueue("s1", "t1", "a1", ItemDelta.TextDelta(0, "drop"))
        coalescer.clearAll()
        assertTrue(coalescer.isEmpty())
    }

    @Test
    fun offlineCacheCodecMergesSubscribeDeltaRedactsSecretsAndTracksSeq() {
        val base = """{"sessionId":"s1","seq":5,"turns":[{"turn":{"id":"t1","status":"completed","startedAt":1},"items":[{"id":"u1","type":"user_message","startedAt":1,"completedAt":1,"text":"hi"}]}]}"""
        val delta = Json.parseToJsonElement(
            """{"seq":8,"turns":[{"turn":{"id":"t2","status":"completed","startedAt":2},"items":[{"id":"u2","type":"user_message","startedAt":2,"completedAt":2,"text":"Bearer skm_ABCDEFGHIJKLMNOPQRSTUVWXYZ01234567890123456"}]}]}""",
        ).jsonObject

        val (mergedSeq, payload) = RemoteOfflineCacheCodec.mergeSubscribePayload(base, delta)
        assertEquals(8L, mergedSeq)
        assertTrue(payload.contains("\"t1\""))
        assertTrue(payload.contains("\"t2\""))
        assertFalse("Secrets must be redacted before offline cache persistence", payload.contains("skm_ABCDEFGHIJKLMNOPQRSTUVWXYZ"))
    }

    @Test
    fun offlineCacheCodecTruncatesOversizedPayloadsAndResetsSeqToZero() {
        val bigText = "x".repeat(450_000)
        val turnsJson = (1..4).joinToString(",") { idx ->
            """{"turn":{"id":"t$idx","status":"completed","startedAt":$idx},"items":[{"id":"u$idx","type":"user_message","startedAt":$idx,"completedAt":$idx,"text":"$bigText"}]}"""
        }
        val delta = Json.parseToJsonElement("""{"seq":42,"turns":[$turnsJson]}""").jsonObject
        val (seq, payload) = RemoteOfflineCacheCodec.mergeSubscribePayload(null, delta)
        assertTrue("Payload must stay under CursorWindow ceiling", payload.toByteArray(Charsets.UTF_8).size <= RemoteOfflineCacheCodec.MAX_ROW_PAYLOAD_BYTES)
        assertEquals("Truncated cache must force seq=0 for full resync online", 0L, seq)
        assertTrue(payload.contains("\"_cacheTruncated\":true"))
    }

    @Test
    fun offlineCacheCodecAppliesLiveTurnAndRewindNotifications() {
        val base = """{"sessionId":"s1","seq":2,"turns":[{"turn":{"id":"t1","status":"completed","startedAt":1},"items":[]}]}"""
        val startParams = Json.parseToJsonElement("""{"sessionId":"s1","seq":3,"turn":{"id":"t2","status":"running","startedAt":10}}""").jsonObject
        val (seq3, raw3) = RemoteOfflineCacheCodec.applyLiveNotification(base, "turn/started", startParams)!!
        assertEquals(3L, seq3)
        assertTrue(raw3.contains("\"t2\""))

        val rewindParams = Json.parseToJsonElement("""{"sessionId":"s1","seq":4,"removedTurnIds":["t2"]}""").jsonObject
        val (seq4, raw4) = RemoteOfflineCacheCodec.applyLiveNotification(raw3, "session/rewound", rewindParams)!!
        assertEquals(4L, seq4)
        assertTrue(raw4.contains("\"t1\""))
        assertFalse(raw4.contains("\"t2\""))
    }

    @Test
    fun unbroadcastHostEventsMayLeaveSequenceGaps() {
        val base = """{"sessionId":"s1","seq":2,"turns":[{"turn":{"id":"t1","status":"completed","startedAt":1},"items":[]}]}"""
        val gapParams = Json.parseToJsonElement("""{"sessionId":"s1","seq":10,"turn":{"id":"t5","status":"running","startedAt":99}}""").jsonObject
        val res = RemoteOfflineCacheCodec.applyLiveNotification(base, "turn/started", gapParams)
        assertEquals(10L, res?.first)
    }

    @Test
    fun batchingStructuralEventsPreservesOrderAndPrunesRemovedOrArchivedContent() {
        val cache = InMemoryRemoteOfflineCache()
        cache.saveSessionsRaw("""[{"id":"s1","title":"Active"},{"id":"s2","title":"Other"}]""")
        val base = """{"seq":1,"sessionId":"s1","turns":[]}"""
        val notifications = listOf(
            "turn/started" to """{"seq":2,"turn":{"id":"t1","status":"running","startedAt":10}}""",
            "item/started" to """{"seq":3,"turnId":"t1","item":{"id":"u1","type":"userMessage","text":"partial"}}""",
            "item/completed" to """{"seq":4,"turnId":"t1","item":{"id":"u1","type":"userMessage","text":"complete"}}""",
            "turn/completed" to """{"seq":6,"turn":{"id":"t1","status":"completed","startedAt":10,"completedAt":13}}""",
        ).map { (method, text) -> method to Json.parseToJsonElement(text).jsonObject }
        val (seq, snapshot) = RemoteOfflineCacheCodec.applyLiveNotifications(base, notifications)!!
        assertEquals(6L, seq)
        assertTrue(snapshot.contains("complete"))
        assertFalse(snapshot.contains("partial"))
        cache.saveSessionContentRaw("s1", seq, snapshot)
        cache.saveSessionContentRaw("s2", seq, snapshot)
        cache.updateSession("s1", Json.parseToJsonElement("""{"id":"s1","archivedAt":1}""").jsonObject)
        assertEquals(listOf("s2"), cache.loadSessions().filter { it.archivedAt == null }.map { it.id })
        assertEquals("s1", cache.loadSessions().single { it.archivedAt != null }.id)
        assertNull(cache.loadSessionContentRaw("s1"))
        cache.updateSession("s2", null)
        assertEquals(listOf("s1"), cache.loadSessions().map { it.id })
        cache.updateSession("s1", null)
        assertTrue(cache.loadSessions().isEmpty())
        assertNull(cache.loadSessionContentRaw("s2"))
        cache.saveSessionContentRaw("s2", seq, snapshot)
        cache.saveSessionsRaw("[]")
        assertNull(cache.loadSessionContentRaw("s2"))
    }

    @Test
    fun inMemoryOfflineCacheStoresLoadsAndClearsSessionsAndContent() {
        val cache = InMemoryRemoteOfflineCache()
        cache.saveSessionsRaw("""[{"id":"s1","title":"Demo","modelId":"m1","createdAt":1,"lastActivityAt":2}]""")
        cache.saveSessionContentRaw("s1", 5L, """{"sessionId":"s1","seq":5,"turns":[]}""")

        assertEquals(1, cache.loadSessions().size)
        assertEquals(5L, cache.getCachedSeq("s1"))
        assertNotNull(cache.loadSessionContent("s1"))

        cache.clear()
        assertTrue(cache.loadSessions().isEmpty())
        assertNull(cache.getCachedSeq("s1"))
        assertNull(cache.loadSessionContent("s1"))
    }

    @Test
    fun protocolCodecParsesCompactionMarkerTodoAndContextUsage() {
        val cmp = RemoteProtocolCodec.parseCompactionCheckpoint(
            Json.parseToJsonElement("""{"id":"cmp_1","trigger":"auto","status":"completed","afterTurnId":"t1","tokensBefore":90000,"tokensAfter":12000,"summary":"Done","createdAt":500}""").jsonObject,
        )
        assertNotNull(cmp)
        assertEquals("auto", cmp!!.trigger)
        assertEquals(90000, cmp.tokensBefore)
        assertEquals(12000, cmp.tokensAfter)

        val marker = RemoteProtocolCodec.parseSessionMarker(
            Json.parseToJsonElement("""{"kind":"model","modelName":"gpt-5","turnId":"t1","seq":4,"createdAt":100}""").jsonObject,
        )
        assertNotNull(marker)
        assertEquals("gpt-5", marker!!.label)

        val usage = RemoteProtocolCodec.parseContextUsage(
            Json.parseToJsonElement("""{"totalTokens":50000,"contextWindow":100000,"promptOutdated":true}""").jsonObject,
        )
        assertNotNull(usage)
        assertEquals(50000, usage!!.usedTokens)
        assertEquals(100000, usage.contextWindow)
        assertTrue(usage.promptOutdated)
    }

    @Test
    fun remoteGuardianReadsTheHostVerdictWithoutInventingDurationOrUsage() {
        val audit = parseGuardianAudit(Json.parseToJsonElement(
            """{"guardian":{"verdict":"fallback","riskLevel":"high","userAuthorization":"low","modelName":"review","manualDecision":"deny","usage":{"inputTokens":22,"outputTokens":8}}}""",
        ).jsonObject)!!
        assertEquals(GuardianAction.MANUAL, audit.action)
        assertEquals("deny", audit.manualDecision)
        assertEquals(22, audit.inputTokens)
        assertEquals(8, audit.outputTokens)
        assertNull(audit.elapsedMs)
        assertNull(audit.cacheReadTokens)
        assertTrue(audit.request.isEmpty())
    }

    @Test
    fun approvalChoicesReflectRemoteCapabilitiesAndPreserveTargetDetails() {
        fun parse(fields: String) = RemoteProtocolCodec.parseApproval(
            Json.parseToJsonElement("""{"id":"a","sessionId":"s","turnId":"t","canAlwaysAllow":true,$fields}""").jsonObject,
        )!!
        val normal = parse(""" "canAllowSession":true,"command":"one\n  two","domain":"example.test","mcpServer":"m1","dangerousReason":"danger","riskLevel":"medium" """)
        assertEquals("one\n  two", normal.command)
        assertEquals("example.test", normal.domain)
        assertEquals("m1", normal.mcpServer)
        assertEquals("danger", normal.dangerousReason)
        assertTrue(normal.permits(ApprovalDecision.ALLOW_SESSION))
        assertFalse(normal.permits(ApprovalDecision.ALLOW_ALWAYS))
        assertFalse(parse(""" "canAllowSession":false """).permits(ApprovalDecision.ALLOW_SESSION))
        assertFalse(parse(""" "canAllowSession":true,"riskLevel":"critical" """).permits(ApprovalDecision.ALLOW_SESSION))
        val external = parse(""" "choices":[{"id":"yes","kind":"allow"},{"id":"always","kind":"allow_always"},{"id":"no","kind":"reject"}] """)
        assertEquals(listOf("yes", "no"), external.choices.map { it.id })
        assertTrue(external.permits(ApprovalDecision.ALLOW_ONCE, "yes"))
        assertTrue(external.permits(ApprovalDecision.DENY, "no"))
        assertFalse(external.permits(ApprovalDecision.ALLOW_ONCE, "no"))
        assertFalse(external.permits(ApprovalDecision.ALLOW_ONCE, "always"))
        val desktopOnly = parse(""" "choices":[{"id":"always","kind":"allow_always"}] """)
        assertTrue(desktopOnly.isExternal)
        assertFalse(desktopOnly.canQuickApprove)
        assertFalse(desktopOnly.permits(ApprovalDecision.DENY))
        assertFalse(desktopOnly.permits(ApprovalDecision.ALLOW_ONCE))
    }

    @Test
    fun protocolCodecParsesApprovalClarificationAndPlanPayloads() {
        val approval = RemoteProtocolCodec.parseApproval(
            Json.parseToJsonElement("""{"id":"ap1","sessionId":"s1","turnId":"t1","toolName":"shell","summary":"rm","riskLevel":"high","command":"rm -rf tmp","canAlwaysAllow":false}""").jsonObject,
        )
        assertNotNull(approval)
        assertEquals("shell", approval!!.toolName)
        assertEquals("rm -rf tmp", approval.command)

        val clarification = RemoteProtocolCodec.parseClarification(
            Json.parseToJsonElement("""{"id":"cl1","sessionId":"s1","turnId":"t1","questions":[{"id":"q1","title":"Pick","required":true,"options":[{"value":"a","label":"Option A"}]}]}""").jsonObject,
        )
        assertNotNull(clarification)
        assertEquals(1, clarification!!.questions.size)

        val plan = RemoteProtocolCodec.parsePlan(
            Json.parseToJsonElement("""{"id":"pl1","sessionId":"s1","turnId":"t1","title":"Refactor","markdown":"# Steps"}""").jsonObject,
        )
        assertNotNull(plan)
        assertEquals("Refactor", plan!!.title)
    }

    @Test
    fun protocolCodecParsesItemDeltasForAllSupportedKinds() {
        val textDelta = RemoteProtocolCodec.parseItemDelta(
            Json.parseToJsonElement("""{"type":"text.delta","index":0,"text":"abc"}""").jsonObject,
        )
        assertEquals(ItemDelta.TextDelta(0, "abc"), textDelta)

        val thinkDelta = RemoteProtocolCodec.parseItemDelta(
            Json.parseToJsonElement("""{"type":"thinking.delta","index":1,"text":"hmm"}""").jsonObject,
        )
        assertEquals(ItemDelta.ThinkingDelta(1, "hmm"), thinkDelta)

        val toolOut = RemoteProtocolCodec.parseItemDelta(
            Json.parseToJsonElement("""{"type":"tool.delta","text":"stdout"}""").jsonObject,
        )
        assertEquals(ItemDelta.ToolOutputDelta("stdout"), toolOut)
    }

    @Test
    fun protocolCodecParsesProvidersAndReasoningLevels() {
        val provider = RemoteProtocolCodec.parseProvider(
            Json.parseToJsonElement(
                """{"id":"pr1","name":"Anthropic","protocol":"anthropic-messages","baseUrl":"https://api.anthropic.com","apiKeySet":true,"models":[{"id":"m1","modelId":"claude-sonnet-4-6","name":"Claude","contextWindow":200000,"maxOutputTokens":16384,"reasoningLevels":["low","high"]}]}""",
            ).jsonObject,
        )
        assertNotNull(provider)
        assertEquals(1, provider!!.models.size)
        assertEquals(200000, provider.models[0].contextWindow)
        assertEquals(2, provider.models[0].reasoningLevels.size)
    }

    @Test
    fun protocolCodecHandlesMalformedJsonGracefullyWithoutThrowing() {
        val empty = Json.parseToJsonElement("{}").jsonObject
        assertNull(RemoteProtocolCodec.parseSessionSummary(empty))
        assertNull(RemoteProtocolCodec.parseTurn(empty))
        assertNull(RemoteProtocolCodec.parseApproval(empty))
        assertNull(RemoteProtocolCodec.parsePlan(empty))
        assertNull(RemoteProtocolCodec.parseItemDelta(empty))
    }

    @Test
    fun protocolCodecParsesSwarmSnapshotAndTasks() {
        val swarm = RemoteProtocolCodec.parseSwarmSnapshot(
            Json.parseToJsonElement(
                """{"team":{"id":"sw1","rootSessionId":"s1","title":"Team","status":"active"},"members":[{"sessionId":"s1","name":"Lead","role":"coordinator","state":"working"}],"tasks":[{"id":"tk1","title":"Audit","status":"in_progress"}],"messages":[{"id":"msg1","seq":1,"senderName":"Lead","body":"Start","createdAt":100}]}""",
            ).jsonObject,
        )
        assertNotNull(swarm)
        assertEquals("Team", swarm!!.team.title)
        assertEquals(1, swarm.members.size)
        assertEquals(1, swarm.tasks.size)
        assertEquals(1, swarm.messages.size)
    }

    @Test
    fun protocolCodecParsesSessionStatsAndAuxiliaryUsage() {
        val stats = RemoteProtocolCodec.parseSessionStats(
            Json.parseToJsonElement(
                """{"turns":3,"steps":7,"usage":{"inputTokens":1000,"outputTokens":500,"cacheReadTokens":400,"cacheWriteTokens":100,"reasoningTokens":120},"avgTokensPerSec":85.5,"avgTtftMs":420}""",
            ).jsonObject,
        )
        assertNotNull(stats)
        assertEquals(3, stats.turns)
        assertEquals(7, stats.steps)
        assertEquals(1000L, stats.usage.inputTokens)
        assertEquals(500L, stats.usage.outputTokens)
    }

    @Test
    fun safeCloseReplyCodeNormalizesAllReservedWebSocketCodes() {
        for (reserved in listOf(0, 999, 1004, 1005, 1006, 1015, 1999, 2500, 5000)) {
            assertEquals(1000, SokamiRemoteSocketClient.safeCloseReplyCode(reserved))
        }
        for (valid in listOf(1000, 1001, 1002, 1008, 1011, 3000, 4001, 4999)) {
            assertEquals(valid, SokamiRemoteSocketClient.safeCloseReplyCode(valid))
        }
    }

    @Test
    fun utf8ByteLengthMatchesStandardEncodingAcrossUnicodeAndSurrogates() {
        val samples = listOf("", "ascii-123", "café naïve", "中文汉字测试", "🚀🌍 surrogate pair 测试!")
        for (sample in samples) {
            assertEquals(
                "UTF-8 byte length mismatch for: $sample",
                sample.toByteArray(Charsets.UTF_8).size,
                RemoteOfflineCacheCodec.utf8ByteLength(sample),
            )
        }
    }

    @Test
    fun largeCacheContinuousLiveUpdatesRedactDeltasAndStayFastAndBounded() {
        val body = "x".repeat(3_200)
        val initialTurns = (1..250).joinToString(",") { i ->
            """{"turn":{"id":"t$i","status":"completed","startedAt":$i,"completedAt":${i + 1}},"items":[{"id":"u$i","type":"userMessage","text":"Turn $i $body"}]}"""
        }
        val initialDelta = Json.parseToJsonElement("""{"sessionId":"s_big","seq":250,"turns":[$initialTurns]}""").jsonObject
        var (curSeq, curRaw) = RemoteOfflineCacheCodec.mergeSubscribePayload(null, initialDelta)
        assertTrue("Initial ~900 KiB snapshot must fit without truncation", curSeq == 250L)
        assertTrue("Initial snapshot should be > 700 KiB", RemoteOfflineCacheCodec.utf8ByteLength(curRaw) > 700_000)

        val t0 = System.nanoTime()
        for (step in 1..60) {
            val nextSeq = 250L + step * 2L
            val secret = if (step == 1) "sk-proj-secret1234567890abcdef" else "clean-token"
            val updates = listOf(
                "turn/started" to Json.parseToJsonElement("""{"seq":${nextSeq - 1},"turn":{"id":"live_$step","status":"running","startedAt":$nextSeq}}""").jsonObject,
                "item/completed" to Json.parseToJsonElement("""{"seq":$nextSeq,"turnId":"live_$step","item":{"id":"m_$step","type":"userMessage","text":"Live update $step $secret"}}""").jsonObject,
            )
            val updated = RemoteOfflineCacheCodec.applyLiveNotifications(
                baseRaw = curRaw,
                updates = updates,
                baseAlreadyRedacted = true,
            )
            assertNotNull("Flush $step must succeed", updated)
            curSeq = updated!!.first
            curRaw = updated.second
            assertTrue(
                "Payload must remain within CursorWindow cap on flush $step",
                RemoteOfflineCacheCodec.utf8ByteLength(curRaw) <= RemoteOfflineCacheCodec.MAX_ROW_PAYLOAD_BYTES,
            )
        }
        val elapsedMs = (System.nanoTime() - t0) / 1_000_000L
        assertEquals(370L, curSeq)
        assertFalse("Secret injected in live delta must be redacted", curRaw.contains("sk-proj-secret1234567890abcdef"))
        assertTrue("Redacted placeholder must be present", curRaw.contains("[REDACTED]"))
        assertTrue("Latest live update must be persisted", curRaw.contains("Live update 60 clean-token"))
        println("BENCH_211_LARGE_CACHE_60_FLUSHES_MS=$elapsedMs payloadBytes=${RemoteOfflineCacheCodec.utf8ByteLength(curRaw)}")

        // Crossing MAX_ROW_PAYLOAD_BYTES during baseAlreadyRedacted fast path must automatically trim and reset seq=0
        val giantText = "z".repeat(700_000)
        val overflowUpdate = listOf(
            "item/completed" to Json.parseToJsonElement("""{"seq":999,"turnId":"live_60","item":{"id":"big_overflow","type":"userMessage","text":"$giantText"}}""").jsonObject,
        )
        val (trimmedSeq, trimmedRaw) = RemoteOfflineCacheCodec.applyLiveNotifications(
            baseRaw = curRaw,
            updates = overflowUpdate,
            baseAlreadyRedacted = true,
        )!!
        assertEquals("Overflowing cache must trim and force seq=0 for online resync", 0L, trimmedSeq)
        assertTrue(trimmedRaw.contains("\"_cacheTruncated\":true"))
        assertTrue(RemoteOfflineCacheCodec.utf8ByteLength(trimmedRaw) <= RemoteOfflineCacheCodec.MAX_ROW_PAYLOAD_BYTES)
    }
}
