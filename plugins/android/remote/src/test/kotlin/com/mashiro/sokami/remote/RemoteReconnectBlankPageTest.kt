package com.mashiro.sokami.remote

import com.mashiro.sokami.core.ConnectionPhase
import com.mashiro.sokami.core.FirstTurnSettings
import com.mashiro.sokami.core.PermissionMode
import com.mashiro.sokami.core.ReasoningLevel
import com.mashiro.sokami.core.RemoteSendTarget
import com.mashiro.sokami.core.SendUnconfirmed
import com.mashiro.sokami.core.SessionDraft
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.OkHttpClient
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.util.UUID
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicReference

class RemoteReconnectBlankPageTest {
    @get:Rule
    val tempFolder = TemporaryFolder()

    private companion object {
        const val TEST_ACTIONS =
            """{"native":["session/rename","session/updateMeta","session/setModel","session/fork","session/rewind","session/delete","session/inspectContext","session/compact","turn/start","turn/interrupt","turn/retry","turn/edit","turn/enqueue"],"external":["session/rename","session/updateMeta"],"externalRestriction":"local_only"}"""
    }

    private fun testCredentials(origin: String) = object : RemoteCredentialStore {
        override fun load() = SavedRemoteCredentials(origin, "skm_" + "A".repeat(43), "test")
        override fun lastServerOrigin() = origin
        override fun save(creds: SavedRemoteCredentials) = Unit
        override fun clearTokenOnly() = Unit
    }

    private fun enqueueSessionSocket(
        server: MockWebServer,
        sessionsJson: String,
        subscribedIds: CopyOnWriteArrayList<String>,
        socketRef: AtomicReference<WebSocket?> = AtomicReference(null),
        connectedGate: CompletableDeferred<Unit>? = null,
    ) {
        server.enqueue(MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: okhttp3.Response) {
                socketRef.set(webSocket)
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                webSocket.close(1000, null)
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                val req = Json.parseToJsonElement(text).jsonObject
                val id = req["id"] ?: return
                val sid = req["params"]?.jsonObject?.get("sessionId")?.jsonPrimitive?.content
                val result = when (req["method"]?.jsonPrimitive?.content) {
                    "initialize" -> """{"protocolVersion":1,"hostVersion":"0.1.0","capabilities":{"swarm":false}}"""
                    "session/list" -> """{"actions":$TEST_ACTIONS,"sessions":[$sessionsJson]}"""
                    "session/subscribe" -> {
                        if (sid != null) subscribedIds.add(sid)
                        """{"sessionId":"$sid","seq":1,"subscriptionCursor":0,"turns":[{"turn":{"id":"t_$sid","status":"completed","startedAt":1},"items":[]}]}"""
                    }
                    "permission/getMode" -> {
                        connectedGate?.complete(Unit)
                        """{"mode":"ask","allowedModes":["plan","ask"],"planMode":"ask"}"""
                    }
                    else -> "{}"
                }
                webSocket.send("""{"jsonrpc":"2.0","id":$id,"result":$result}""")
            }
        }))
    }

    @Test
    fun coldStartStillAutoSelectsFirstNonArchivedSession() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        val server = MockWebServer()
        server.start()
        val subscribed = CopyOnWriteArrayList<String>()
        val sessions = listOf(
            """{"id":"ses_arch","title":"Archived","modelId":"m","createdAt":1,"lastActivityAt":10,"archivedAt":11}""",
            """{"id":"ses_live","title":"Live","modelId":"m","createdAt":1,"lastActivityAt":5}""",
        ).joinToString(",")
        enqueueSessionSocket(server, sessions, subscribed)
        val backend = RemoteDesktopBackend(OkHttpClient(), testCredentials(server.url("/").toString().trimEnd('/')), scope, "test-build")
        try {
            backend.startIfPaired()
            withTimeout(8_000L) {
                while (backend.state.value.activeSessionId != "ses_live" || backend.state.value.content == null) delay(20)
            }
            assertEquals("ses_live", backend.state.value.activeSessionId)
            assertEquals(listOf("ses_live"), subscribed.toList())
        } finally {
            backend.disconnect(clearToken = false)
            delay(40)
            scope.cancel()
            server.shutdown()
        }
    }

    @Test
    fun reconnectAfterInitialZeroSessionHostStaysOnBlankPageUntilUserSelectsASession() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        val server = MockWebServer()
        server.start()
        val subscribed = CopyOnWriteArrayList<String>()
        val firstSock = AtomicReference<WebSocket?>(null)
        val secondSock = AtomicReference<WebSocket?>(null)
        val secondHydrated = CompletableDeferred<Unit>()
        val createdJson = """{"id":"ses_created","title":"Created","modelId":"m","createdAt":1,"lastActivityAt":5}"""

        enqueueSessionSocket(server, "", subscribed, firstSock)
        enqueueSessionSocket(server, createdJson, subscribed, secondSock, secondHydrated)
        enqueueSessionSocket(server, createdJson, subscribed)

        val backend = RemoteDesktopBackend(OkHttpClient(), testCredentials(server.url("/").toString().trimEnd('/')), scope, "test-build")
        try {
            backend.startIfPaired()
            withTimeout(8_000L) {
                while (!backend.state.value.ready || backend.state.value.permissionMode != PermissionMode.ASK) delay(20)
            }
            assertNull(backend.state.value.activeSessionId)

            // Drop the socket after a first-send created `ses_created` on Host, then reconnect.
            firstSock.get()!!.close(1001, "drop")
            withTimeout(8_000L) {
                while (backend.state.value.connection?.phase == ConnectionPhase.CONNECTED) delay(20)
            }
            backend.reconnectNow()
            withTimeout(8_000L) {
                secondHydrated.await()
                while (!backend.state.value.ready ||
                    backend.state.value.sessions.none { it.id == "ses_created" } ||
                    backend.state.value.permissionMode != PermissionMode.ASK
                ) {
                    delay(20)
                }
            }
            assertNull("Reconnect from blank page must not hijack activeSessionId", backend.state.value.activeSessionId)
            assertTrue("Blank page reconnect must not subscribe to new session", subscribed.isEmpty())

            // Once the user explicitly selects the session, a subsequent reconnect preserves it.
            backend.selectSession("ses_created")
            withTimeout(8_000L) {
                while (backend.state.value.activeSessionId != "ses_created" || backend.state.value.content == null) delay(20)
            }
            secondSock.get()!!.close(1001, "drop-2")
            withTimeout(8_000L) {
                while (backend.state.value.connection?.phase == ConnectionPhase.CONNECTED) delay(20)
            }
            backend.reconnectNow()
            withTimeout(8_000L) {
                while (!backend.state.value.ready || subscribed.size < 2) delay(20)
            }
            assertEquals("ses_created", backend.state.value.activeSessionId)
        } finally {
            backend.disconnect(clearToken = false)
            delay(40)
            scope.cancel()
            server.shutdown()
        }
    }

    @Test
    fun reconnectAfterAllArchivedInitialHostStaysOnBlankPage() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        val server = MockWebServer()
        server.start()
        val subscribed = CopyOnWriteArrayList<String>()
        val firstSock = AtomicReference<WebSocket?>(null)
        val secondHydrated = CompletableDeferred<Unit>()
        val archivedOnly = """{"id":"ses_arch","title":"Archived","modelId":"m","createdAt":1,"lastActivityAt":2,"archivedAt":3}"""
        val withNew = "$archivedOnly," + """{"id":"ses_new","title":"New","modelId":"m","createdAt":4,"lastActivityAt":5}"""

        enqueueSessionSocket(server, archivedOnly, subscribed, firstSock)
        enqueueSessionSocket(server, withNew, subscribed, connectedGate = secondHydrated)

        val backend = RemoteDesktopBackend(OkHttpClient(), testCredentials(server.url("/").toString().trimEnd('/')), scope, "test-build")
        try {
            backend.startIfPaired()
            withTimeout(8_000L) {
                while (!backend.state.value.ready || backend.state.value.permissionMode != PermissionMode.ASK) delay(20)
            }
            assertNull(backend.state.value.activeSessionId)

            firstSock.get()!!.close(1001, "drop")
            withTimeout(8_000L) {
                while (backend.state.value.connection?.phase == ConnectionPhase.CONNECTED) delay(20)
            }
            backend.reconnectNow()
            withTimeout(8_000L) {
                secondHydrated.await()
                while (!backend.state.value.ready || backend.state.value.sessions.none { it.id == "ses_new" }) delay(20)
            }
            assertNull(backend.state.value.activeSessionId)
            assertTrue(subscribed.isEmpty())
        } finally {
            backend.disconnect(clearToken = false)
            delay(40)
            scope.cancel()
            server.shutdown()
        }
    }

    @Test
    fun newSessionSendsReuseOperationIdForSameRevisionAndMintNewIdWhenRevisionAdvances() = runBlocking {
        fun json(raw: String): JsonObject = Json.parseToJsonElement(raw).jsonObject
        fun opId(params: JsonObject) = UUID.fromString(params.getValue("operationId").jsonPrimitive.content).toString()

        val root = tempFolder.newFolder("pending-sends")
        val target = RemoteSendTarget("https://test.invalid", null, "p1")
        val first = FirstTurnSettings("model", ReasoningLevel.OFF, PermissionMode.ASK)
        val sentIds = mutableListOf<String>()

        suspend fun trySend(draft: SessionDraft, failFirst: Boolean): String? {
            val sends = RemoteSends(root) { }
            return runCatching {
                sends.submit(target, draft, first, { null }, { it }) { method, params ->
                    when (method) {
                        "session/getSendReceipt" -> json("""{"receipt":null}""")
                        "session/start" -> {
                            sentIds.add(opId(params))
                            if (failFirst) throw RemoteRpcException(null, "lost")
                            json("""{"session":{"id":"ses_${sentIds.size}"},"turnId":"turn_${sentIds.size}"}""")
                        }
                        else -> error("Unexpected RPC $method")
                    }
                }
            }.getOrElse { error ->
                assertTrue(error is SendUnconfirmed)
                null
            }?.sessionId
        }

        val initial = SessionDraft("same text", revision = 0L)
        assertNull(trySend(initial, failFirst = true))
        val firstOpId = sentIds.single()

        // Unchanged retry at the same local revision keeps the exact same operationId.
        assertEquals("ses_2", trySend(initial, failFirst = false))
        assertEquals(firstOpId, sentIds[1])

        // Re-entered identical text at a higher local revision never matches the stale receipt and mints a new operationId.
        val reentered = SessionDraft("same text", revision = 2L)
        val staleRecovered = RemoteSends(root) { }.recover(target, reentered) { _, _ ->
            error("Stale receipt from revision 0 must not match revision 2")
        }
        assertNull(staleRecovered)
        assertEquals("ses_3", trySend(reentered, failFirst = false))
        assertNotEquals(firstOpId, sentIds[2])
    }
}
