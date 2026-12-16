package com.mashiro.sokami.remote

import com.mashiro.sokami.core.AssistantBlock
import com.mashiro.sokami.core.AttachmentUnavailable
import com.mashiro.sokami.core.ConversationItem
import com.mashiro.sokami.core.HistoryEntryTooLarge
import com.mashiro.sokami.core.HistoryPosition
import com.mashiro.sokami.core.HistoryPositionExpired
import com.mashiro.sokami.core.InterruptReason
import com.mashiro.sokami.core.SessionHistoryCursor
import com.mashiro.sokami.core.SessionReducer
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.OkHttpClient
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

class RemoteHistoryUnitTest {
    private val cursor = SessionHistoryCursor(4, 9)
    private val full = """{"id":"b","type":"userMessage","text":"long message 你好 🌍"}"""
    private val marker = """{"id":"b","type":"userMessage","text":"long","deferred":{"version":17,"bytes":${full.encodeToByteArray().size}}}"""
    private val head = """{"seq":22,"subscriptionCursor":1,"olderCursor":{"generation":4,"beforeSeq":9},
        "turns":[{"turn":{"id":"t","status":"running","startedAt":1},"items":[$marker,
        {"id":"c","type":"assistantMessage","blocks":[{"type":"text","text":"snapshot"}]}]}]}"""
    private val page = """{"seq":21,"turns":[
        {"turn":{"id":"t0","status":"completed","startedAt":0},"items":[]},
        {"turn":{"id":"t","status":"running","startedAt":1},"items":[
        {"id":"a","type":"userMessage","text":"first"},{"id":"b","type":"userMessage","text":"stale"}]}]}"""
    private fun parse(raw: String) = Json.parseToJsonElement(raw).jsonObject

    @Test
    fun forkAvailabilitySurvivesOfflineRestoreWithoutDroppingReadableContent() {
        val source = parse(
            """{"seq":12,"turns":[{"turn":{"id":"t","status":"completed"},"items":[
               {"id":"u","type":"userMessage","text":"keep","attachments":[
                {"resourceId":"a","filename":"removed.png","kind":"image"},
                {"resourceId":"b","filename":"still-available.png","kind":"image"}],"missingResourceIds":["a","a"]},
               {"id":"tc","type":"toolCall","content":[{"type":"text","text":"output"}],"missingResourceIds":["c","d"]},
               {"id":"p","type":"planProposal","markdown":"plan text","missingResourceIds":["e"]},
               {"id":"l","type":"userMessage","text":"preview","missingResourceIds":["f"],"deferred":{"version":11,"bytes":52000}},
               {"id":"unchanged","type":"userMessage","text":"normal"}
            ]}]}""",
        )
        val original = RemoteProtocolCodec.parseSessionContent(source)
        val disk = RemoteOfflineCacheCodec.mergeSubscribePayload(null, source).second
        val items = RemoteProtocolCodec.parseSessionContent(parse(disk)).turns.single().items
        assertEquals(original.turns.single().items, items)
        val user = items[0] as ConversationItem.UserMessage
        assertEquals("keep", user.text)
        assertEquals(setOf("a"), user.missingResourceIds)
        assertEquals(listOf("removed.png", "still-available.png"), user.attachmentRefs.map { it.filename })
        assertEquals(setOf("c", "d"), items[1].missingResourceIds)
        assertEquals("output", (items[1] as ConversationItem.ToolCall).outputText)
        assertEquals(setOf("e"), items[2].missingResourceIds)
        assertEquals("plan text", (items[2] as ConversationItem.PlanProposal).markdown)
        assertEquals(setOf("f"), (items[3] as ConversationItem.Deferred).missingResourceIds)
        assertTrue(items[4].missingResourceIds.isEmpty())
    }

    @Test
    fun replayReportsOnlyResourcesRejectedByTheCurrentHostCheck() {
        val error = RemoteRpcException(1, "unavailable", "resource.not_found", parse("""{"filename":"restored-later.png"}"""))
        assertEquals(listOf("restored-later.png"), (error.replayFailure("u") as AttachmentUnavailable).files)
        val unnamed = RemoteRpcException(1, "unreadable", "resource.read_failed")
        assertTrue((unnamed.replayFailure("u") as AttachmentUnavailable).files.isEmpty())
        val other = RemoteRpcException(1, "busy", "session.busy")
        assertSame(other, other.replayFailure("u"))
    }

    @Test
    fun scheduleTimeoutSurvivesLiveCompletionAndOfflineReplay() {
        val params = parse("""{"seq":23,"turn":{"id":"t","status":"interrupted","interruptReason":"schedule_timeout"}}""")
        val live = RemoteContentNotificationApplier.applyContentNotification(
            RemoteProtocolCodec.parseSessionContent(parse(head)), "turn/completed", params,
        )
        val disk = RemoteOfflineCacheCodec.applyLiveNotification(head, "turn/completed", params)!!.second
        val cached = RemoteProtocolCodec.parseSessionContent(parse(disk))
        assertEquals(InterruptReason.SCHEDULE_TIMEOUT, live.turns.single().turn.interruptReason)
        assertEquals(live.turns.single().turn, cached.turns.single().turn)
    }

    @Test
    fun partialTurnEdgesSurviveLiveCompletionAndOfflineRestoreUntilAdjacentPagesMeet() {
        fun fragment(id: String, flags: String) =
            """{"seq":22,"olderCursor":{"generation":4,"beforeSeq":9},"newerCursor":{"generation":4,"afterSeq":13},
            "turns":[{"turn":{"id":"t","status":"running","startedAt":1},"items":[{"id":"$id","type":"userMessage","text":"$id"}],$flags}]}"""
        val middle = fragment("b", """"partialStart":true,"partialEnd":true""")
        val prefix = JsonObject(parse(fragment("a", """"partialEnd":true""")) - "olderCursor")
        val suffix = JsonObject(parse(fragment("c", """"partialStart":true""")) - "newerCursor")
        val initial = RemoteProtocolCodec.parseSessionContent(parse(middle))
        val earlier = RemoteProtocolCodec.parseSessionContent(prefix)
        val later = RemoteProtocolCodec.parseSessionContent(suffix)
        val next = checkNotNull(initial.newerCursor)
        val ab = SessionReducer.prependHistory(initial, cursor, earlier)
        assertTrue(ab.turns.single().partialEnd && !ab.turns.single().partialStart)
        val bc = SessionReducer.appendHistory(initial, next, later)
        assertTrue(bc.turns.single().partialStart && !bc.turns.single().partialEnd)
        val all = SessionReducer.appendHistory(ab, next, later)
        assertTrue(!all.turns.single().isPartial)
        assertEquals(listOf("a", "b", "c"), all.turns.single().items.map { it.id })
        assertEquals(all, SessionReducer.prependHistory(bc, cursor, earlier))

        val liveTail = head.replace(""""turn":""", """"partialStart":true,"turn":""")
        val finished = RemoteOfflineCacheCodec.applyLiveNotification(liveTail, "turn/completed", parse(
            """{"seq":23,"turn":{"id":"t","status":"completed","startedAt":1}}""",
        ))!!.second
        val cached = RemoteProtocolCodec.parseSessionContent(parse(finished))
        assertTrue(cached.turns.single().partialStart)
        val disk = RemoteOfflineCacheCodec.prependPage(finished, cursor, prefix)!!.second
        val complete = RemoteProtocolCodec.parseSessionContent(parse(disk))
        assertTrue(!complete.turns.single().isPartial)
        assertEquals(listOf("a", "b", "c"), complete.turns.single().items.map { it.id })
        val delta = parse(disk)
        assertEquals(complete.turns, SessionReducer.mergeDeltaContent(cached, complete).turns)
        val reloaded = RemoteOfflineCacheCodec.mergeSubscribePayload(finished, delta).second
        assertEquals(complete.turns, RemoteProtocolCodec.parseSessionContent(parse(reloaded)).turns)
    }

    @Test
    fun newerWindowPagesMergeOnlyAtTheCurrentBoundaryAndRetainTheEarlierCursor() {
        val initial = RemoteProtocolCodec.parseSessionContent(parse(
            page.replace("\"seq\":21", """"seq":21,"turnOffset":31,"olderCursor":{"generation":4,"beforeSeq":9},"newerCursor":{"generation":4,"afterSeq":15}"""),
        ))
        val boundary = requireNotNull(initial.newerCursor)
        val next = RemoteProtocolCodec.parseSessionContent(parse(head))
        assertSame(initial, SessionReducer.appendHistory(initial, boundary.copy(afterSeq = 14), next))
        assertTrue(runCatching { SessionReducer.appendHistory(initial, boundary, initial) }.isFailure)
        assertTrue(runCatching { SessionReducer.appendHistory(initial, boundary, initial.copy(newerCursor = boundary.copy(generation = 5, afterSeq = 20))) }.isFailure)
        val merged = SessionReducer.appendHistory(initial, boundary, next)
        assertEquals(31, merged.turnOffset)
        assertEquals(cursor, merged.olderCursor)
        assertNull(merged.newerCursor)
        assertNull(merged.subscriptionCursor)
        assertEquals(listOf("t0", "t"), merged.turns.map { it.turn.id })
        assertEquals(listOf("a", "b", "c"), merged.turns.last().items.map { it.id })
        assertSame(next.turns.single().items.first(), merged.turns.last().items[1])
    }

    @Test
    fun annotationOnlyPagesAndUnchangedTimelineMergeIdenticallyOnlineAndOffline() {
        val latest = """{"seq":21,"turns":[],"olderCursor":{"generation":4,"beforeSeq":9},
            "compactions":[{"id":"b","afterSeq":10,"summary":"preview","deferred":true}],
            "markers":[{"kind":"model","seq":12,"modelName":"new"}]}"""
        val previous = parse("""{"seq":20,"turns":[],
            "compactions":[{"id":"a","afterSeq":4,"summary":"older"},{"id":"b","afterSeq":10,"summary":"stale"}],
            "markers":[{"kind":"model","seq":2,"modelName":"first"},{"kind":"model","seq":12,"modelName":"stale"}]}""")
        val loaded = SessionReducer.prependHistory(
            RemoteProtocolCodec.parseSessionContent(parse(latest)), cursor, RemoteProtocolCodec.parseSessionContent(previous),
        )
        assertEquals(listOf("a", "b"), loaded.compactions.map { it.id })
        assertEquals("preview", loaded.compactions.last().summary)
        assertTrue(loaded.compactions.last().deferred)
        assertEquals(listOf("first", "new"), loaded.markers.map { it.label })
        val cached = RemoteOfflineCacheCodec.prependPage(latest, cursor, previous)!!.second
        assertEquals(loaded, RemoteProtocolCodec.parseSessionContent(parse(cached)))
        val delta = parse("""{"seq":22,"turns":[],"timelineUnchanged":true}""")
        val unchanged = SessionReducer.mergeDeltaContent(loaded, RemoteProtocolCodec.parseSessionContent(delta), timelineUnchanged = true)
        assertSame(loaded.markers, unchanged.markers)
        assertSame(loaded.compactions, unchanged.compactions)
        val snapshot = parse(RemoteOfflineCacheCodec.mergeSubscribePayload(cached, delta).second)
        assertNull(snapshot["timelineUnchanged"])
        assertEquals(unchanged, RemoteProtocolCodec.parseSessionContent(snapshot))
        val replace = parse("""{"seq":23,"turns":[],"markers":[{"seq":19,"kind":"permissionMode","mode":"ask"}]}""")
        val replaced = SessionReducer.mergeDeltaContent(unchanged, RemoteProtocolCodec.parseSessionContent(replace))
        assertTrue(replaced.compactions.isEmpty())
        assertEquals("ask", replaced.markers.single().label)
        assertEquals(replaced, RemoteProtocolCodec.parseSessionContent(parse(RemoteOfflineCacheCodec.mergeSubscribePayload(snapshot.toString(), replace).second)))
        for (method in listOf("session/markersUpdated", "session/rewound")) {
            val params = parse("""{"sessionId":"s","seq":26,"markers":[],"removedTurnIds":[],"resync":true}""")
            assertNull(SubscriptionProgress(0).accept(method, params))
            assertNull(RemoteOfflineCacheCodec.applyLiveNotification(cached, method, params))
        }
    }

    @Test
    fun excessiveMarkerOnlyTimelineKeepsItsNewestRowAndForcesFreshSubscription() {
        val name = "x".repeat(4096)
        val rows = (1..360).joinToString(",") { """{"kind":"model","seq":$it,"modelName":"$name"}""" }
        val (seq, cached) = RemoteOfflineCacheCodec.mergeSubscribePayload(null, parse("""{"seq":360,"turns":[],"markers":[$rows]}"""))
        assertEquals(0L, seq)
        assertTrue(cached.toByteArray().size <= RemoteOfflineCacheCodec.MAX_ROW_PAYLOAD_BYTES)
        assertEquals(360L, RemoteProtocolCodec.parseSessionContent(parse(cached)).markers.last().seq)
    }

    @Test
    fun oversizedCheckpointAndInterruptedReadsNeverReturnPartialJson() = runBlocking {
        val raw = """{"chunk":"😀🌎","nextOffset":2}"""
        assertTrue(runCatching { readHistoryJson(3, { true }) { parse(raw) } }.exceptionOrNull() is HistoryEntryTooLarge)
        assertTrue(runCatching { readHistoryJson(100, { true }) { parse("""{"chunk":"😀🌎","nextOffset":4}""") } }.isFailure)
        var current = true
        assertNull(readHistoryJson(100, { current }) { current = false; parse(raw) })
    }

    @Test
    fun deferredToolOutputShowsItsPreviewWithoutTreatingItAsTheCompleteResult() {
        val item = RemoteProtocolCodec.parseItem(parse(
            """{"type":"toolCall","id":"tool","arguments":{},"content":[{"type":"text","text":"first line"}],"deferred":{"version":9,"bytes":850000}}""",
        )) as ConversationItem.Deferred
        assertEquals("toolCall", item.type)
        assertEquals("first line", item.preview)
        assertEquals(850000L, item.bytes)
    }

    @Test
    fun mergingPagesPreservesTheLiveTailAndTheDiskCursor() {
        val initial = RemoteProtocolCodec.parseSessionContent(parse(head))
        val paged = SessionReducer.prependHistory(initial, cursor, RemoteProtocolCodec.parseSessionContent(parse(page)))
        val preview = initial.turns.last().items.first() as ConversationItem.Deferred
        val loaded = RemoteProtocolCodec.parseItem(parse(full))
        assertSame(initial, SessionReducer.expandItem(initial, "t", preview.copy(version = 15), loaded))
        assertSame(initial, SessionReducer.expandItem(initial, "other", preview, loaded))
        assertEquals(22L, paged.seq)
        assertEquals(1L, paged.subscriptionCursor)
        assertNull(paged.olderCursor)
        assertEquals(listOf("t0", "t"), paged.turns.map { it.turn.id })
        assertEquals(listOf("a", "b", "c"), paged.turns.last().items.map { it.id })
        assertSame(initial.turns.last().items.first(), paged.turns.last().items[1])
        assertSame(paged, SessionReducer.prependHistory(paged, cursor, initial))
        val delta = parse("""{"seq":24,"subscriptionCursor":0,"turns":[{"turn":{"id":"t","status":"running","startedAt":1},"items":[{"id":"d","type":"userMessage","text":"more"}]}]}""")
        val latest = SessionReducer.mergeDeltaContent(initial, RemoteProtocolCodec.parseSessionContent(delta))
        assertEquals(cursor, latest.olderCursor)
        val (_, cached) = RemoteOfflineCacheCodec.mergeSubscribePayload(head, delta)
        val complete = RemoteOfflineCacheCodec.prependPage(cached, cursor, parse(page))!!
        val decoded = RemoteProtocolCodec.parseSessionContent(parse(complete.second))
        assertEquals(listOf("a", "b", "c", "d"), decoded.turns.last().items.map { it.id })
        assertEquals(24L, complete.first)
        assertNull(decoded.olderCursor)
    }

    @Test
    fun resumesFromWatermarkReadsChunksAndResubscribesOnGapOrStaleReference() = runBlocking {
        val subscribes = AtomicInteger()
        val reads = AtomicInteger()
        val checkpointReads = AtomicInteger()
        val preview = """{"id":"checkpoint","afterSeq":11,"summary":"small","deferred":true}"""
        val first = """{"summary":"🧩摘要 """
        val socket = AtomicReference<WebSocket>()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        val server = MockWebServer()
        server.start()
        fun delta(n: Int, text: String) =
            """{"jsonrpc":"2.0","method":"item/delta","params":{"sessionId":"s","turnId":"t","itemId":"c","subscriptionCursor":$n,"delta":{"type":"text.delta","index":0,"text":"$text"}}}"""
        server.enqueue(MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) { webSocket.close(1000, null) }
            override fun onMessage(webSocket: WebSocket, text: String) {
                socket.set(webSocket)
                val req = parse(text)
                val id = req["id"] ?: return
                val reply = when (req["method"]?.jsonPrimitive?.content) {
                    "initialize" -> """{"host":{"version":"v1"},"plugins":["sessions"]}"""
                    "session/list" -> """{"actions":$REMOTE_TEST_ACTIONS,"sessions":[{"id":"s","title":"current"}]}"""
                    "permission/getMode" -> """{"mode":"workspace_auto","allowedModes":["plan","ask","workspace_auto","auto_review"],"planMode":"workspace_auto"}"""
                    "session/subscribe" -> {
                        if (subscribes.incrementAndGet() == 1) {
                            webSocket.send(delta(1, "duplicate"))
                            webSocket.send(delta(2, "-live"))
                        }
                        head.replace("\"seq\":22", "\"seq\":22,\"compactions\":[$preview]")
                    }
                    "session/readCompaction" -> {
                        val params = req["params"]!!.jsonObject
                        assertEquals("checkpoint", params["itemId"]!!.jsonPrimitive.content)
                        assertEquals("11", params["version"].toString())
                        val offset = params["offset"].toString().toInt()
                        val attempt = checkpointReads.incrementAndGet()
                        val next = first.codePointCount(0, first.length)
                        if (offset == 0) {
                            """{"chunk":${JsonPrimitive(first)},"nextOffset":$next}"""
                        } else {
                            assertEquals(next, offset)
                            val itemId = if (attempt == 2) "other" else "checkpoint"
                            val version = if (attempt == 4) 12 else 11
                            val deferred = attempt == 6
                            val tail = """全文","id":"$itemId","afterSeq":$version,"deferred":$deferred}"""
                            """{"chunk":${JsonPrimitive(tail)},"nextOffset":null}"""
                        }
                    }
                    "session/readPage" -> {
                        assertEquals("9", req["params"]!!.jsonObject["cursor"]!!.jsonObject["beforeSeq"].toString())
                        page
                    }
                    "session/readWindow" -> {
                        val params = req["params"]!!.jsonObject
                        if ("newerCursor" in params) {
                            assertEquals(parse("""{"sessionId":"s","newerCursor":{"generation":4,"afterSeq":8}}"""), params)
                            head
                        } else {
                            assertEquals("4", params["generation"].toString())
                            assertEquals("t", params["turnId"]?.jsonPrimitive?.content)
                            page.replace("\"seq\":21", """"seq":21,"newerCursor":{"generation":4,"afterSeq":8}""")
                        }
                    }
                    "session/readItem" -> {
                        val offset = req["params"]!!.jsonObject["offset"].toString().toInt()
                        assertEquals("17", req["params"]!!.jsonObject["version"].toString())
                        val attempt = reads.incrementAndGet()
                        if (attempt == 4) {
                            webSocket.send("""{"jsonrpc":"2.0","id":$id,"result":{"chunk":"x","nextOffset":0}}""")
                            return
                        }
                        if (attempt > 2) {
                            webSocket.send("""{"jsonrpc":"2.0","id":$id,"error":{"code":-32001,"message":"stale","data":{"code":"session.history_stale"}}}""")
                            return
                        }
                        val end = if (offset == 0) 19 else full.length
                        """{"chunk":${JsonPrimitive(full.substring(offset, end))},"nextOffset":${if (offset == 0) "19" else "null"}}"""
                    }
                    else -> "{}"
                }
                webSocket.send("""{"jsonrpc":"2.0","id":$id,"result":$reply}""")
            }
        }))
        val origin = server.url("/").toString().trimEnd('/')
        val credentials = object : RemoteCredentialStore {
            override fun load() = SavedRemoteCredentials(origin, "skm_" + "A".repeat(43), "test")
            override fun lastServerOrigin() = origin
            override fun save(creds: SavedRemoteCredentials) = Unit
            override fun clearTokenOnly() = Unit
        }
        val backend = RemoteDesktopBackend(OkHttpClient(), credentials, scope, "test-build", InMemoryRemoteOfflineCache())
        try {
            backend.startIfPaired()
            withTimeout(6_000) { while (backend.state.value.content?.subscriptionCursor != 2L) delay(15) }
            fun items() = backend.state.value.content!!.turns.last().items
            val reply = items().last() as ConversationItem.AssistantMessage
            assertEquals("snapshot-live", (reply.blocks.single() as AssistantBlock.Text).text)
            val live = backend.state.value.content
            val hit = HistoryPosition.Target(4, "t", "a")
            val isolated = backend.readWindow("s", hit).getOrThrow()
            assertEquals(listOf("a", "b"), isolated.turns.last().items.map { it.id })
            val next = HistoryPosition.Later(requireNotNull(isolated.newerCursor))
            assertEquals("t", backend.readWindow("s", next).getOrThrow().turns.single().turn.id)
            assertTrue(backend.readWindow("s", hit.copy(itemId = "missing")).exceptionOrNull() is HistoryPositionExpired)
            assertTrue(backend.readWindow("s", hit.copy(generation = 0)).exceptionOrNull() is HistoryPositionExpired)
            assertSame(live, backend.state.value.content)
            assertEquals(1, subscribes.get())
            backend.readOlder("s", cursor).getOrThrow()
            assertEquals(listOf("a", "b", "c"), items().map { it.id })
            val checkpoint = backend.state.value.content!!.compactions.single()
            repeat(3) { assertTrue(backend.readCompaction("s", checkpoint).isFailure) }
            assertEquals("🧩摘要 全文", backend.readCompaction("s", checkpoint).getOrThrow().summary)
            assertSame(checkpoint, backend.state.value.content!!.compactions.single())
            assertEquals("long message 你好 🌍", (backend.readFullItem("s", "t", items()[1] as ConversationItem.Deferred).getOrThrow() as ConversationItem.UserMessage).text)
            assertEquals("long message 你好 🌍", (items()[1] as ConversationItem.UserMessage).text)
            socket.get().send(delta(4, "gap"))
            withTimeout(6_000) { while (backend.state.value.content?.olderCursor != cursor) delay(15) }
            assertEquals(2, subscribes.get())
            assertTrue(backend.readFullItem("s", "t", items().first() as ConversationItem.Deferred).exceptionOrNull() is HistoryPositionExpired)
            assertEquals(3, subscribes.get())
            assertTrue(items().first() is ConversationItem.Deferred)
            val stale = items().first() as ConversationItem.Deferred
            assertTrue(backend.readFullItem("s", "t", stale).isFailure)
            assertSame(stale, items().first())
            socket.get().send("""{"jsonrpc":"2.0","method":"session/rewound","params":{"sessionId":"s","removedTurnIds":["t"],"seq":23}}""")
            withTimeout(6_000) { while (subscribes.get() != 4) delay(15) }
            socket.get().send("""{"jsonrpc":"2.0","method":"session/markersUpdated","params":{"sessionId":"s","seq":24,"markers":[],"resync":true}}""")
            withTimeout(6_000) { while (subscribes.get() < 5) delay(15) }
        } finally {
            backend.disconnect(clearToken = false)
            delay(50)
            scope.cancel()
            server.shutdown()
        }
    }
}
