package com.mashiro.sokami.remote

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.OkHttpClient
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test
import java.util.concurrent.atomic.AtomicInteger

class RemoteSyncUnitTest {
    @Test
    fun subscribeBufferOverflowForcesFreshSnapshotWithoutPublishingPartialHistory() = runBlocking {
        val attempts = AtomicInteger()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        val server = MockWebServer()
        server.start()
        val session = """{"id":"ses_active","title":"Current","modelId":"m1","createdAt":1,"lastActivityAt":2}"""
        server.enqueue(MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                webSocket.close(1000, null)
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                val req = Json.parseToJsonElement(text).jsonObject
                val id = req["id"] ?: return
                val response = when (req["method"]?.jsonPrimitive?.content) {
                    "initialize" -> """{"protocolVersion":1,"hostVersion":"0.1.0","capabilities":{"swarm":false}}"""
                    "session/list" -> {
                        webSocket.send("""{"jsonrpc":"2.0","method":"session/removed","params":{"sessionId":"ses_gone"}}""")
                        """{"sessions":[$session,${session.replace("ses_active", "ses_gone")}]}"""
                    }
                    "permission/getMode" -> """{"mode":"workspace_auto"}"""
                    "search/sessionMessages" -> {
                        assertEquals("""{"query":"beyond cache"}""", req["params"].toString())
                        """{"hits":[{"sessionId":"ses_active","turnId":"t10","itemId":"itm_remote","snippet":"beyond cache"},{"sessionId":"ses_gone","turnId":null,"itemId":null,"snippet":"deleted"}],"indexing":true,"hasMore":false}"""
                    }
                    "session/subscribe" -> if (attempts.incrementAndGet() == 1) {
                        repeat(RemoteDesktopBackend.MAX_BUFFERED_CONTENT_EVENTS + 1) { index ->
                            webSocket.send("""{"jsonrpc":"2.0","method":"turn/started","params":{"sessionId":"ses_active","seq":${index+2},"turn":{"id":"t$index","status":"running","startedAt":1}}}""")
                        }
                        """{"sessionId":"ses_active","seq":1,"turns":[]}"""
                    } else {
                        assertFalse(req["params"].toString().contains("afterSeq"))
                        """{"sessionId":"ses_active","seq":500,"turns":[{"turn":{"id":"settled","status":"completed","startedAt":5},"items":[]}]}"""
                    }
                    else -> "{}"
                }
                webSocket.send("""{"jsonrpc":"2.0","id":$id,"result":$response}""")
            }
        }))
        val origin = server.url("/").toString().trimEnd('/')
        val credentials = object : RemoteCredentialStore {
            override fun load() = SavedRemoteCredentials(origin, "skm_" + "A".repeat(43), "test")
            override fun lastServerOrigin() = origin
            override fun save(creds: SavedRemoteCredentials) = Unit
            override fun clearTokenOnly() = Unit
        }
        val cache = InMemoryRemoteOfflineCache()
        val backend = RemoteDesktopBackend(OkHttpClient(), credentials, scope, "test-build", cache)
        try {
            cache.saveSessionsRaw("[$session]")
            cache.saveSessionContentRaw(
                "ses_active", 1,
                """{"sessionId":"ses_active","seq":1,"turns":[{"turn":{"id":"t1","status":"completed","startedAt":1},"items":[{"id":"u1","type":"user_message","startedAt":2,"completedAt":2,"text":"cached word"}]}]}""",
            )
            backend.hydrateFromOfflineCache()
            val offline = backend.searchMessages("word")
            assertEquals(1, offline.offlineBodyCount)
            assertEquals("u1", offline.hits.single().itemId)
            backend.startIfPaired()
            withTimeout(8_000L) {
                while (backend.state.value.content?.seq != 500L || cache.getCachedSeq("ses_active") != 500L) delay(20)
            }
            assertEquals(2, attempts.get())
            assertEquals("ses_active", backend.state.value.sessions.single().id)
            assertEquals("ses_active", cache.loadSessions().single().id)
            assertEquals("settled", backend.state.value.content!!.turns.single().turn.id)
            val online = backend.searchMessages("beyond cache")
            assertEquals(null, online.offlineBodyCount)
            assertEquals(true, online.indexing)
            assertEquals("itm_remote", online.hits.single().itemId)
        } finally {
            backend.disconnect(clearToken = false)
            delay(40)
            scope.cancel()
            server.shutdown()
        }
    }
}
