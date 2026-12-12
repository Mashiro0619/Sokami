package com.mashiro.sokami.remote

import com.mashiro.sokami.core.AssistantBlock
import com.mashiro.sokami.core.ConversationItem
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
                        head
                    }
                    "session/readPage" -> {
                        assertEquals("9", req["params"]!!.jsonObject["cursor"]!!.jsonObject["beforeSeq"].toString())
                        page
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
            backend.readOlder("s", cursor).getOrThrow()
            assertEquals(listOf("a", "b", "c"), items().map { it.id })
            backend.readFullItem("s", "t", items()[1] as ConversationItem.Deferred).getOrThrow()
            assertEquals("long message 你好 🌍", (items()[1] as ConversationItem.UserMessage).text)
            socket.get().send(delta(4, "gap"))
            withTimeout(6_000) { while (backend.state.value.content?.olderCursor != cursor) delay(15) }
            assertEquals(2, subscribes.get())
            backend.readFullItem("s", "t", items().first() as ConversationItem.Deferred).getOrThrow()
            assertEquals(3, subscribes.get())
            assertTrue(items().first() is ConversationItem.Deferred)
            val stale = items().first() as ConversationItem.Deferred
            assertTrue(backend.readFullItem("s", "t", stale).isFailure)
            assertSame(stale, items().first())
            socket.get().send("""{"jsonrpc":"2.0","method":"session/rewound","params":{"sessionId":"s","removedTurnIds":["t"],"seq":23}}""")
            withTimeout(6_000) { while (subscribes.get() != 4) delay(15) }
        } finally {
            backend.disconnect(clearToken = false)
            delay(50)
            scope.cancel()
            server.shutdown()
        }
    }
}
