package com.mashiro.sokami.remote

import com.mashiro.sokami.core.AuthFailureReason
import com.mashiro.sokami.core.ConnectionPhase
import com.mashiro.sokami.core.ConversationItem
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import okhttp3.OkHttpClient
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

class RemoteUnitTest {
    private val validToken = "skm_" + "A".repeat(43)

    @Test
    fun codecFallsBackGracefullyOnUnknownItemType() {
        val raw = Json.parseToJsonElement(
            """{"type":"futureInteractiveWidget","id":"itm_1","startedAt":100,"foo":"bar"}""",
        ).jsonObject
        val item = RemoteProtocolCodec.parseItem(raw)
        assertTrue(item is ConversationItem.UnknownItem)
        assertEquals("futureInteractiveWidget", (item as ConversationItem.UnknownItem).rawType)
    }

    @Test
    fun pairApiHandlesSuccessAndRateLimit() = runBlocking {
        val server = MockWebServer()
        server.start()
        try {
            val api = RemotePairApi(OkHttpClient())
            val origin = server.url("").toString().trimEnd('/')

            server.enqueue(MockResponse().setBody("""{"ok":true,"protocolVersion":1}"""))
            assertEquals(1, api.checkHealth(origin).getOrThrow())

            server.enqueue(
                MockResponse().setBody(
                    """{"deviceId":"rdv_1","deviceName":"Pixel","token":"$validToken","protocolVersion":1,"hostVersion":"0.1.0"}""",
                ),
            )
            val ok = api.pair(origin, "abcd2345", "Pixel")
            assertTrue(ok is PairOutcome.Ok)
            assertEquals(validToken, (ok as PairOutcome.Ok).data.token)

            server.enqueue(MockResponse().setResponseCode(429).setHeader("Retry-After", "45"))
            val limited = api.pair(origin, "abcd-2345", "Pixel")
            assertTrue(limited is PairOutcome.Err)
            assertEquals(PairErrorKind.RATE_LIMITED, (limited as PairOutcome.Err).kind)
            assertEquals(45, limited.retryAfterSeconds)

            server.enqueue(MockResponse().setResponseCode(503))
            assertEquals(AuthCheckOutcome.SERVICE_UNAVAILABLE, api.checkAuth(origin, validToken).outcome)

            server.enqueue(MockResponse().setResponseCode(401))
            assertEquals(AuthCheckOutcome.UNAUTHORIZED, api.checkAuth(origin, validToken).outcome)
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun socketClientUsesAuthorizationHeaderNeverQueryTokenAndHandles4001Revocation() = runBlocking {
        val server = MockWebServer()
        server.start()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        try {
            val connectedLatch = CountDownLatch(1)
            val serverWsRef = AtomicReference<WebSocket?>()
            server.enqueue(
                MockResponse().withWebSocketUpgrade(
                    object : WebSocketListener() {
                        override fun onOpen(webSocket: WebSocket, response: Response) {
                            serverWsRef.set(webSocket)
                        }

                        override fun onMessage(webSocket: WebSocket, text: String) {
                            val obj = Json.parseToJsonElement(text).jsonObject
                            val id = obj["id"]?.toString() ?: "1"
                            if (text.contains("\"initialize\"")) {
                                webSocket.send(
                                    """{"jsonrpc":"2.0","id":$id,"result":{"host":{"version":"0.1.0"},"plugins":["sessions","swarm"]}}""",
                                )
                            }
                        }
                    },
                ),
            )

            val http = OkHttpClient()
            val origin = server.url("").toString().trimEnd('/')
            val client = SokamiRemoteSocketClient(
                serverOrigin = origin,
                token = validToken,
                deviceName = "TestPhone",
                httpClient = http,
                pairApi = RemotePairApi(http),
                scope = scope,
                onConnected = { connectedLatch.countDown() },
                onNotification = { _, _ -> },
            )
            client.start()
            assertTrue("Should connect and initialize", connectedLatch.await(5, TimeUnit.SECONDS))

            val upgradeReq = server.takeRequest(2, TimeUnit.SECONDS)!!
            assertEquals("Bearer $validToken", upgradeReq.getHeader("Authorization"))
            assertFalse("WS URL must never contain token query param", upgradeReq.path!!.contains("token="))
            assertEquals(ConnectionPhase.CONNECTED, client.snapshot.value.phase)
            assertTrue("swarm" in client.snapshot.value.plugins)

            // Revoke from server side with close code 4001
            serverWsRef.get()!!.close(4001, "Device revoked")
            var tries = 0
            while (client.snapshot.value.authFailure == null && tries++ < 40) delay(50)
            assertEquals(AuthFailureReason.REVOKED, client.snapshot.value.authFailure)
            assertEquals(ConnectionPhase.DISCONNECTED, client.snapshot.value.phase)
            client.dispose()
        } finally {
            scope.cancel()
            server.shutdown()
        }
    }

    @Test
    fun socketClientPreservesTokenOn503UpgradeFailure() = runBlocking {
        val server = MockWebServer()
        server.start()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        try {
            server.enqueue(MockResponse().setResponseCode(503)) // WS upgrade rejected
            server.enqueue(MockResponse().setResponseCode(503)) // /api/auth-check returns 503
            val http = OkHttpClient()
            val origin = server.url("").toString().trimEnd('/')
            val client = SokamiRemoteSocketClient(
                serverOrigin = origin,
                token = validToken,
                deviceName = "TestPhone",
                httpClient = http,
                pairApi = RemotePairApi(http),
                scope = scope,
                onConnected = {},
                onNotification = { _, _ -> },
                reconnectBaseMs = 5_000L,
            )
            client.start()
            var tries = 0
            while (client.snapshot.value.phase != ConnectionPhase.RECONNECTING && tries++ < 40) delay(50)
            assertEquals(ConnectionPhase.RECONNECTING, client.snapshot.value.phase)
            assertNull("503 must NOT set authFailure or wipe valid token", client.snapshot.value.authFailure)
            client.dispose()
        } finally {
            scope.cancel()
            server.shutdown()
        }
    }

    @Test
    fun socketClientStopsReconnectOnProtocolVersionMismatchAndSanitizesCloseCodes() = runBlocking {
        // P2-41: RFC 6455 reserved close codes must map to 1000 when echoing onClosing
        assertEquals(1000, SokamiRemoteSocketClient.safeCloseReplyCode(1004))
        assertEquals(1000, SokamiRemoteSocketClient.safeCloseReplyCode(1005))
        assertEquals(1000, SokamiRemoteSocketClient.safeCloseReplyCode(1006))
        assertEquals(1000, SokamiRemoteSocketClient.safeCloseReplyCode(1015))
        assertEquals(1000, SokamiRemoteSocketClient.safeCloseReplyCode(2000))
        assertEquals(1001, SokamiRemoteSocketClient.safeCloseReplyCode(1001))
        assertEquals(4001, SokamiRemoteSocketClient.safeCloseReplyCode(4001))

        // P2-42: protocol.version_mismatch sets VERSION_MISMATCH and halts infinite reconnect
        val server = MockWebServer()
        server.start()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        try {
            server.enqueue(
                MockResponse().withWebSocketUpgrade(
                    object : WebSocketListener() {
                        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                            webSocket.close(1000, "")
                        }

                        override fun onMessage(webSocket: WebSocket, text: String) {
                            val obj = Json.parseToJsonElement(text).jsonObject
                            val id = obj["id"]?.toString() ?: "1"
                            webSocket.send(
                                """{"jsonrpc":"2.0","id":$id,"error":{"code":-32001,"message":"Unsupported protocol version","data":{"code":"protocol.version_mismatch"}}}""",
                            )
                        }
                    },
                ),
            )
            val http = OkHttpClient()
            val origin = server.url("").toString().trimEnd('/')
            val client = SokamiRemoteSocketClient(
                serverOrigin = origin,
                token = validToken,
                deviceName = "TestPhone",
                httpClient = http,
                pairApi = RemotePairApi(http),
                scope = scope,
                onConnected = {},
                onNotification = { _, _ -> },
                reconnectBaseMs = 50L,
            )
            client.start()
            var tries = 0
            while (client.snapshot.value.authFailure == null && tries++ < 40) delay(50)
            assertEquals(AuthFailureReason.VERSION_MISMATCH, client.snapshot.value.authFailure)
            assertEquals(ConnectionPhase.DISCONNECTED, client.snapshot.value.phase)
            delay(200)
            assertEquals("Must not reconnect after VERSION_MISMATCH", 1, server.requestCount)
            client.dispose()
        } finally {
            scope.cancel()
            server.shutdown()
        }
    }

    @Test
    fun codecParsesArchivedAtRetryOfAndLineageCycleSafe() {
        val archivedObj = Json.parseToJsonElement(
            """{"id":"ses_1","title":"Old","modelId":"m","createdAt":10,"lastActivityAt":20,"archivedAt":30}""",
        ).jsonObject
        assertEquals(30L, RemoteProtocolCodec.parseSessionSummary(archivedObj)?.archivedAt)

        val retryTurnObj = Json.parseToJsonElement(
            """{"id":"t2","status":"completed","startedAt":50,"retryOf":"t1"}""",
        ).jsonObject
        assertEquals("t1", RemoteProtocolCodec.parseTurn(retryTurnObj)?.retryOf)

        val root = RemoteProtocolCodec.parseSessionSummary(
            Json.parseToJsonElement("""{"id":"root","title":"R","modelId":"m","createdAt":1,"lastActivityAt":1}""").jsonObject,
        )!!
        val child = RemoteProtocolCodec.parseSessionSummary(
            Json.parseToJsonElement("""{"id":"child","parentSessionId":"root","title":"C","modelId":"m","createdAt":2,"lastActivityAt":2}""").jsonObject,
        )!!
        val grand = RemoteProtocolCodec.parseSessionSummary(
            Json.parseToJsonElement("""{"id":"grand","parentSessionId":"child","title":"G","modelId":"m","createdAt":3,"lastActivityAt":3}""").jsonObject,
        )!!
        assertTrue(RemoteDesktopBackend.lineageIncludes(listOf(root, child, grand), "grand", "root"))
        assertFalse(RemoteDesktopBackend.lineageIncludes(listOf(root, child, grand), "root", "grand"))

        // Cycle must terminate cleanly without infinite loop
        val cycA = RemoteProtocolCodec.parseSessionSummary(
            Json.parseToJsonElement("""{"id":"a","parentSessionId":"b","title":"A","modelId":"m","createdAt":1,"lastActivityAt":1}""").jsonObject,
        )!!
        val cycB = RemoteProtocolCodec.parseSessionSummary(
            Json.parseToJsonElement("""{"id":"b","parentSessionId":"a","title":"B","modelId":"m","createdAt":1,"lastActivityAt":1}""").jsonObject,
        )!!
        assertFalse(RemoteDesktopBackend.lineageIncludes(listOf(cycA, cycB), "a", "root"))
    }

    @Test
    fun remoteBackendBuffersSubscribeNotificationsAndDoesNotResurrectResolvedApproval() = runBlocking {
        val server = MockWebServer()
        server.start()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        try {
            server.enqueue(
                MockResponse().withWebSocketUpgrade(
                    object : WebSocketListener() {
                        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                            webSocket.close(1000, "")
                        }

                        override fun onMessage(webSocket: WebSocket, text: String) {
                            val obj = Json.parseToJsonElement(text).jsonObject
                            val id = obj["id"]?.toString() ?: return
                            val method = obj["method"]?.toString()?.trim('"') ?: return
                            when (method) {
                                "initialize" -> webSocket.send(
                                    """{"jsonrpc":"2.0","id":$id,"result":{"host":{"version":"0.1.0"},"plugins":["sessions"]}}""",
                                )
                                "session/list" -> webSocket.send(
                                    """{"jsonrpc":"2.0","id":$id,"result":{"sessions":[""" +
                                        """{"id":"s_live","title":"Live","modelId":"m1","createdAt":1,"lastActivityAt":20},""" +
                                        """{"id":"s_arch","title":"Archived","modelId":"m1","createdAt":1,"lastActivityAt":30,"archivedAt":40}]}}""",
                                )
                                "project/list" -> webSocket.send("""{"jsonrpc":"2.0","id":$id,"result":{"projects":[]}}""")
                                "modelProvider/list" -> webSocket.send("""{"jsonrpc":"2.0","id":$id,"result":{"providers":[]}}""")
                                "permission/getMode" -> webSocket.send("""{"jsonrpc":"2.0","id":$id,"result":{"mode":"workspace_auto"}}""")
                                "session/subscribe" -> {
                                    // Emit a live turn/started + item/started notification BEFORE subscribe response arrives!
                                    webSocket.send(
                                        """{"jsonrpc":"2.0","method":"turn/started","params":{"sessionId":"s_live","seq":2,"turn":{"id":"t1","status":"running","startedAt":100}}}""",
                                    )
                                    webSocket.send(
                                        """{"jsonrpc":"2.0","method":"session/queueUpdated","params":{"sessionId":"s_live","items":[{"id":"q1"},{"id":"q2"}]}}""",
                                    )
                                    webSocket.send(
                                        """{"jsonrpc":"2.0","id":$id,"result":{"seq":1,"turns":[]}}""",
                                    )
                                }
                                "approval/listPending" -> {
                                    // Simulate approval resolved mid-flight right before stale listPending response returns
                                    webSocket.send(
                                        """{"jsonrpc":"2.0","method":"approval/resolved","params":{"approvalId":"apr_stale"}}""",
                                    )
                                    webSocket.send(
                                        """{"jsonrpc":"2.0","id":$id,"result":{"approvals":[{"id":"apr_stale","sessionId":"s_live","turnId":"t1","toolName":"shell","summary":"ls","riskLevel":"medium"}],"clarifications":[],"plans":[]}}""",
                                    )
                                }
                            }
                        }
                    },
                ),
            )
            val memStore = object : RemoteCredentialStore {
                private var creds: SavedRemoteCredentials? = null
                override fun load(): SavedRemoteCredentials? = creds
                override fun lastServerOrigin(): String? = creds?.serverOrigin
                override fun save(creds: SavedRemoteCredentials) { this.creds = creds }
                override fun clearTokenOnly() { creds = null }
            }
            val origin = server.url("").toString().trimEnd('/')
            val backend = RemoteDesktopBackend(OkHttpClient(), memStore, scope)
            backend.connectWithToken(origin, validToken, "UnitPhone").getOrThrow()

            var tries = 0
            while ((backend.state.value.content == null || backend.state.value.queuedCount != 2) && tries++ < 60) {
                delay(50)
            }
            val st = backend.state.value
            // Archived session filtered out
            assertEquals(listOf("s_live"), st.sessions.map { it.id })
            // Buffered seq=2 turn/started replayed on top of seq=1 subscribe snapshot!
            assertEquals(2L, st.content?.seq)
            assertEquals(listOf("t1"), st.content?.turns?.map { it.turn.id })
            // session/queueUpdated tracked
            assertEquals(2, st.queuedCount)
            // Stale approval resolved mid-flight was NOT resurrected!
            assertTrue("Resolved approval must not be resurrected", st.approvals.none { it.id == "apr_stale" })
            backend.disconnect(clearToken = false)
        } finally {
            scope.cancel()
            server.shutdown()
        }
    }

    @Test
    fun pairApiRejectsRedirectsAndBackendHandlesKeyLossAndConnectingSync() = runBlocking {
        val server = MockWebServer()
        val trap = MockWebServer()
        server.start()
        trap.start()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        try {
            val api = RemotePairApi(OkHttpClient())
            val origin = server.url("").toString().trimEnd('/')
            val trapUrl = trap.url("/steal").toString()

            server.enqueue(MockResponse().setResponseCode(307).setHeader("Location", trapUrl))
            val pairRes = api.pair(origin, "ABCD-EFGH", "TestPhone")
            assertTrue("307 redirect on /api/pair must fail closed", pairRes is PairOutcome.Err && pairRes.kind == PairErrorKind.NETWORK)

            server.enqueue(MockResponse().setResponseCode(302).setHeader("Location", trapUrl))
            val authRes = api.checkAuth(origin, validToken)
            assertEquals(AuthCheckOutcome.NETWORK_ERROR, authRes.outcome)

            server.enqueue(MockResponse().setResponseCode(301).setHeader("Location", trapUrl))
            val healthRes = api.checkHealth(origin)
            assertTrue("301 redirect on /api/health must fail closed", healthRes.isFailure)
            assertEquals("Redirect target must never receive credentials or pairing code", 0, trap.requestCount)

            val failingStore = object : RemoteCredentialStore {
                override fun load(): SavedRemoteCredentials? = null
                override fun lastServerOrigin(): String? = null
                override fun save(creds: SavedRemoteCredentials) {
                    throw com.mashiro.sokami.core.KeyLostException("Keystore key unavailable")
                }
                override fun clearTokenOnly() = Unit
            }
            val backendFail = RemoteDesktopBackend(OkHttpClient(), failingStore, scope)
            val tokRes = backendFail.connectWithToken(origin, validToken, "UnitPhone")
            assertTrue("connectWithToken must return Result.failure on KeyLostException", tokRes.isFailure)
            assertFalse("Error must redact bearer token", tokRes.exceptionOrNull()?.message?.contains(validToken) == true)

            server.enqueue(
                MockResponse()
                    .setResponseCode(200)
                    .setHeader("Content-Type", "application/json")
                    .setBody("""{"token":"$validToken","deviceId":"dev_1","deviceName":"UnitPhone","protocolVersion":1,"hostVersion":"0.1.0"}"""),
            )
            val pairSaveFail = backendFail.pairAndConnect(origin, "ABCD-EFGH", "UnitPhone")
            assertTrue("pairAndConnect must surface KeyLostException as Err", pairSaveFail is PairOutcome.Err && pairSaveFail.kind == PairErrorKind.NETWORK)

            val memStore = object : RemoteCredentialStore {
                private var creds: SavedRemoteCredentials? = null
                override fun load(): SavedRemoteCredentials? = creds
                override fun lastServerOrigin(): String? = creds?.serverOrigin
                override fun save(creds: SavedRemoteCredentials) { this.creds = creds }
                override fun clearTokenOnly() { creds = null }
            }
            val backendOk = RemoteDesktopBackend(OkHttpClient(), memStore, scope)
            server.enqueue(
                MockResponse()
                    .setResponseCode(200)
                    .setHeader("Content-Type", "application/json")
                    .setBody("""{"token":"$validToken","deviceId":"dev_2","deviceName":"UnitPhone","protocolVersion":1,"hostVersion":"0.1.0"}"""),
            )
            val okOutcome = backendOk.pairAndConnect(origin, "ABCD-EFGH", "UnitPhone")
            assertTrue(okOutcome is PairOutcome.Ok)
            assertEquals(ConnectionPhase.CONNECTING, backendOk.state.value.connection?.phase)
            backendOk.disconnect(clearToken = false)
        } finally {
            scope.cancel()
            server.shutdown()
            trap.shutdown()
        }
    }
}
