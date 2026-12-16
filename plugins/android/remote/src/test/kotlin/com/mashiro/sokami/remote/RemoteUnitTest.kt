package com.mashiro.sokami.remote

import com.mashiro.sokami.core.AuthFailureReason
import com.mashiro.sokami.core.ConnectionPhase
import com.mashiro.sokami.core.ConversationItem
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.async
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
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
                                assertTrue(text.contains("\"version\":\"test-build\""))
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
                appVersion = "test-build",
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
                appVersion = "test-build",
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
                appVersion = "test-build",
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
                                    """{"jsonrpc":"2.0","id":$id,"result":{"actions":$REMOTE_TEST_ACTIONS,"sessions":[""" +
                                        """{"id":"s_live","title":"Live","modelId":"m1","createdAt":1,"lastActivityAt":20},""" +
                                        """{"id":"s_arch","title":"Archived","modelId":"m1","createdAt":1,"lastActivityAt":30,"archivedAt":40}]}}""",
                                )
                                "session/updateMeta" -> {
                                    val archived = obj["params"]?.jsonObject?.get("archived").toString() == "true"
                                    val at = if (archived) "45" else "null"
                                    webSocket.send("""{"jsonrpc":"2.0","id":$id,"result":{"session":{"id":"s_arch","title":"Archived","modelId":"m1","createdAt":1,"lastActivityAt":30,"archivedAt":$at}}}""")
                                }
                                "project/list" -> webSocket.send("""{"jsonrpc":"2.0","id":$id,"result":{"projects":[]}}""")
                                "modelProvider/list" -> webSocket.send("""{"jsonrpc":"2.0","id":$id,"result":{"providers":[]}}""")
                                "permission/getMode" -> webSocket.send("""{"jsonrpc":"2.0","id":$id,"result":{"mode":"workspace_auto","allowedModes":["plan","ask","workspace_auto","auto_review"],"planMode":"workspace_auto"}}""")
                                "session/subscribe" -> {
                                    // Emit a live turn/started + item/started notification BEFORE subscribe response arrives!
                                    webSocket.send(
                                        """{"jsonrpc":"2.0","method":"turn/started","params":{"sessionId":"s_live","seq":2,"turn":{"id":"t1","status":"running","startedAt":100}}}""",
                                    )
                                    webSocket.send(
                                        """{"jsonrpc":"2.0","method":"session/queueUpdated","params":{"sessionId":"s_live","messages":[{"id":"q1","text":"one","mode":"queue"},{"id":"q2","text":"two","mode":"queue"}]}}""",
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
            val backend = RemoteDesktopBackend(OkHttpClient(), memStore, scope, "test-build")
            backend.connectWithToken(origin, validToken, "UnitPhone").getOrThrow()

            var tries = 0
            while ((backend.state.value.content == null || backend.state.value.queuedCount != 2) && tries++ < 60) {
                delay(50)
            }
            val st = backend.state.value
            // The latest archived session remains discoverable without displacing the live conversation.
            assertEquals("s_live", st.activeSessionId)
            assertEquals(listOf("s_live"), st.sessions.filter { it.archivedAt == null }.map { it.id })
            assertEquals("s_arch", st.sessions.single { it.archivedAt != null }.id)
            backend.archiveSession("s_arch", false).getOrThrow()
            assertEquals(2, backend.searchSessions("").size)
            backend.archiveSession("s_arch", true).getOrThrow()
            assertEquals(listOf("s_live"), backend.searchSessions("").map { it.id })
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
            val backendFail = RemoteDesktopBackend(OkHttpClient(), failingStore, scope, "test-build")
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
            val backendOk = RemoteDesktopBackend(OkHttpClient(), memStore, scope, "test-build")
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

    @Test
    fun blockedQueuePreservesInputAndAttachmentsWithoutWritingTheDraftOrReplayingStaleResponses() = runBlocking {
        val resumeResponse = java.util.concurrent.CountDownLatch(1)
        val draftWrites = java.util.concurrent.atomic.AtomicInteger()
        val promotions = java.util.concurrent.atomic.AtomicInteger()
        val server = MockWebServer()
        server.start()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        var wsRef: WebSocket? = null
        try {
            server.enqueue(
                MockResponse().withWebSocketUpgrade(
                    object : WebSocketListener() {
                        override fun onOpen(webSocket: WebSocket, response: okhttp3.Response) {
                            wsRef = webSocket
                        }

                        override fun onMessage(webSocket: WebSocket, text: String) {
                            val obj = Json.parseToJsonElement(text).jsonObject
                            val id = obj["id"]?.toString() ?: return
                            val method = obj["method"]?.jsonPrimitive?.contentOrNull ?: return
                            val resultJson = when (method) {
                                "initialize" -> """{"protocolVersion":1,"hostVersion":"0.1.0","capabilities":{"swarm":false}}"""
                                "session/list" -> """{"actions":$REMOTE_TEST_ACTIONS,"sessions":[{"id":"ses_q","title":"QueueTest","modelId":"m1","createdAt":1,"lastActivityAt":2}]}"""
                                "project/list" -> """{"projects":[]}"""
                                "modelProvider/list" -> """{"providers":[]}"""
                                "approval/listPending" -> """{"approvals":[],"clarifications":[],"plans":[]}"""
                                "permission/getMode" -> """{"mode":"workspace_auto","allowedModes":["plan","ask","workspace_auto","auto_review"],"planMode":"workspace_auto"}"""
                                "session/subscribe" -> """{"sessionId":"ses_q","seq":1,"turns":[]}"""
                                "turn/queueList" -> """{"messages":[{"id":"q1","text":"first"},{"id":"q2","text":"second"}]}"""
                                "draft/set" -> { draftWrites.incrementAndGet(); """{"revision":2}""" }
                                "turn/queuePromote" -> {
                                    promotions.incrementAndGet()
                                    webSocket.send("""{"jsonrpc":"2.0","method":"session/queueUpdated","params":{"sessionId":"ses_q","messages":[{"id":"q1","text":"one","mode":"steer","attachments":[{"resourceId":"res_1"}],"paused":true,"blockedReason":"Still paused"}]}}""")
                                    check(resumeResponse.await(6, java.util.concurrent.TimeUnit.SECONDS))
                                    """{"messages":[]}"""
                                }
                                else -> """{}"""
                            }
                            webSocket.send("""{"jsonrpc":"2.0","id":$id,"result":$resultJson}""")
                        }
                    },
                ),
            )
            val origin = server.url("").toString().trimEnd('/')
            val store = object : RemoteCredentialStore {
                private var creds: SavedRemoteCredentials? = SavedRemoteCredentials(origin, validToken, "UnitPhone")
                override fun load(): SavedRemoteCredentials? = creds
                override fun lastServerOrigin(): String? = creds?.serverOrigin
                override fun save(creds: SavedRemoteCredentials) { this.creds = creds }
                override fun clearTokenOnly() { creds = null }
            }
            val backend = RemoteDesktopBackend(OkHttpClient(), store, scope, "test-build")
            backend.startIfPaired()

            var tries = 0
            while ((backend.state.value.content == null || backend.state.value.queuedCount != 2) && tries++ < 80) delay(50)
            assertEquals("Initial turn/queueList must hydrate queuedCount from messages[]", 2, backend.state.value.queuedCount)

            wsRef?.send("""{"jsonrpc":"2.0","method":"session/queueUpdated","params":{"sessionId":"ses_q","messages":[{"id":"q1","text":"one","mode":"queue","paused":true,"blockedReason":"Blocked by test hook","attachments":[{"resourceId":"res_1"}]}]}}""")
            tries = 0
            while (backend.state.value.queuedCount != 1 && tries++ < 40) delay(30)
            assertEquals("session/queueUpdated must read Host messages[] field", 1, backend.state.value.queuedCount)

            wsRef?.send("""{"jsonrpc":"2.0","method":"session/queueBlocked","params":{"sessionId":"ses_q","messageId":"q1","reason":"Blocked by test hook"}}""")
            tries = 0
            while (backend.state.value.bannerError == null && tries++ < 40) delay(30)
            assertTrue(backend.state.value.bannerError?.contains("Blocked by test hook") == true)
            val item = backend.state.value.queuedMessages.single()
            assertEquals("one", item.text)
            assertTrue(item.paused)
            assertEquals(1, item.attachmentCount)
            assertEquals("Blocked by test hook", item.blockedReason)
            assertEquals(0, promotions.get())
            val resending = scope.async { backend.promoteQueuedMessage(item.id).getOrThrow() }
            try {
                withTimeout(4_000L) {
                    while (backend.state.value.queuedMessages.singleOrNull()?.blockedReason != "Still paused") delay(10)
                }
            } finally {
                resumeResponse.countDown()
            }
            resending.await()
            assertEquals(1, promotions.get())
            assertEquals("Still paused", backend.state.value.queuedMessages.single().blockedReason)
            assertEquals(0, draftWrites.get())

            backend.disconnect(clearToken = false)
            wsRef?.close(1000, "done")
            delay(50)
        } finally {
            scope.cancel()
            server.shutdown()
        }
    }

    @Test
    fun offlineCacheHydratesDisconnectedAndUploadsMultimodalAttachments() = runBlocking {
        val cache = InMemoryRemoteOfflineCache()
        cache.saveSessionsRaw("""[{"id":"ses_c","title":"Cached Session","modelId":"m1","createdAt":1,"lastActivityAt":5}]""")
        cache.saveSessionContentRaw(
            "ses_c",
            7L,
            """{"sessionId":"ses_c","seq":7,"turns":[{"turn":{"id":"t1","status":"completed","startedAt":1},"items":[{"id":"u1","type":"user_message","startedAt":1,"completedAt":1,"text":"Offline hello"}]}]}""",
        )

        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        val server = MockWebServer()
        server.start()
        try {
            val capturedMethods = java.util.Collections.synchronizedList(mutableListOf<Pair<String, String>>())
            var wsRef: WebSocket? = null
            server.enqueue(
                MockResponse().withWebSocketUpgrade(
                    object : WebSocketListener() {
                        override fun onOpen(webSocket: WebSocket, response: okhttp3.Response) { wsRef = webSocket }
                        override fun onMessage(webSocket: WebSocket, text: String) {
                            val obj = Json.parseToJsonElement(text).jsonObject
                            val id = obj["id"]?.toString() ?: return
                            val method = obj["method"]?.jsonPrimitive?.contentOrNull ?: return
                            capturedMethods.add(method to (obj["params"]?.toString() ?: "{}"))
                            val resultJson = when (method) {
                                "initialize" -> """{"protocolVersion":1,"hostVersion":"0.1.0","capabilities":{"swarm":false}}"""
                                "session/list" -> """{"actions":$REMOTE_TEST_ACTIONS,"sessions":[{"id":"ses_c","title":"Cached Session","modelId":"m1","protocol":"openai-responses","createdAt":1,"lastActivityAt":5}]}"""
                                "project/list" -> """{"projects":[]}"""
                                "modelProvider/list" -> """{"providers":[]}"""
                                "approval/listPending" -> """{"approvals":[],"clarifications":[],"plans":[]}"""
                                "permission/getMode" -> """{"mode":"workspace_auto","allowedModes":["plan","ask","workspace_auto","auto_review"],"planMode":"workspace_auto"}"""
                                "session/subscribe" -> {
                                    // Simulate real Host `foldContent(..., afterSeq)`: when afterSeq=7 and nothing changed, turns is `[]`!
                                    if (obj["params"]?.toString()?.contains("\"afterSeq\":7") == true) {
                                        """{"sessionId":"ses_c","seq":7,"turns":[]}"""
                                    } else {
                                        """{"sessionId":"ses_c","seq":7,"turns":[{"turn":{"id":"t1","status":"completed","startedAt":1},"items":[{"id":"u1","type":"user_message","startedAt":1,"completedAt":1,"text":"Offline hello"}]}]}"""
                                    }
                                }
                                "turn/queueList" -> """{"messages":[]}"""
                                "resource/uploadLimits" -> """{"mimeTypes":["image/jpeg"],"maxBytes":100,"chunkBytes":3,"maxFiles":4,"maxTotalBytes":400,"filenameMaxLength":255}"""
                                "resource/beginUpload" -> """{"uploadId":"upload1"}"""
                                "resource/uploadChunk" -> """{"nextOffset":3,"resource":{"id":"res_img_1","kind":"image","sizeBytes":3}}"""
                                "turn/start" -> """{"turnId":"t2"}"""
                                "session/setModel" -> """{"ok":true}"""
                                "session/fork" -> """{"session":{"id":"ses_forked","title":"Forked","modelId":"m1","createdAt":10,"lastActivityAt":10}}"""
                                "session/compact" -> """{"ok":true}"""
                                else -> """{}"""
                            }
                            webSocket.send("""{"jsonrpc":"2.0","id":$id,"result":$resultJson}""")
                        }
                    },
                ),
            )

            val origin = server.url("").toString().trimEnd('/')
            val store = object : RemoteCredentialStore {
                private var creds: SavedRemoteCredentials? = SavedRemoteCredentials(origin, validToken, "CachePhone")
                override fun load(): SavedRemoteCredentials? = creds
                override fun lastServerOrigin(): String? = creds?.serverOrigin
                override fun save(creds: SavedRemoteCredentials) { this.creds = creds }
                override fun clearTokenOnly() { creds = null }
            }
            val backend = RemoteDesktopBackend(OkHttpClient(), store, scope, "test-build", offlineCache = cache)
            backend.hydrateFromOfflineCache()
            assertEquals("Offline cache should populate sessions before connect", 1, backend.state.value.sessions.size)
            assertEquals(true, backend.state.value.isOfflineCache)
            assertEquals(7L, backend.state.value.content?.seq)

            backend.startIfPaired()
            var tries = 0
            while (
                (!backend.state.value.ready ||
                    backend.state.value.isOfflineCache ||
                    backend.state.value.permissionMode == null ||
                    capturedMethods.none { it.first == "session/subscribe" }) &&
                tries++ < 80
            ) {
                delay(50)
            }
            assertEquals(true, backend.state.value.ready)
            assertEquals(false, backend.state.value.isOfflineCache)

            val subCall = capturedMethods.firstOrNull { it.first == "session/subscribe" }
            assertTrue("session/subscribe should pass cached afterSeq=7", subCall?.second?.contains("\"afterSeq\":7") == true)
            // P0-9: empty delta `turns: []` MUST preserve existing turn `t1` in state AND offlineCache!
            assertEquals("Empty afterSeq delta must preserve existing turns", 1, backend.state.value.content?.turns?.size)
            assertEquals("t1", backend.state.value.content?.turns?.firstOrNull()?.turn?.id)
            assertEquals("Offline cache must still preserve turn t1", 1, cache.loadSessionContent("ses_c")?.turns?.size)

            val img = com.mashiro.sokami.core.ChatAttachment(
                id = "a1",
                filename = "pic.jpg",
                mimeType = "image/jpeg",
                base64Data = "AQID",
                sizeBytes = 3,
                isImage = true,
            )
            backend.sendMessage("check image", attachments = listOf(img)).getOrThrow()
            val uploadCall = capturedMethods.firstOrNull { it.first == "resource/uploadChunk" }
            assertTrue(uploadCall?.second?.contains("\"dataBase64\":\"AQID\"") == true && uploadCall.second.contains("\"offset\":0"))
            val startCall = capturedMethods.firstOrNull { it.first == "turn/start" }
            assertTrue("turn/start must attach resource.id", startCall?.second?.contains("res_img_1") == true)

            backend.setSessionModel("m1", com.mashiro.sokami.core.ReasoningLevel.HIGH).getOrThrow()
            assertTrue(capturedMethods.last { it.first == "session/setModel" }.second.contains("\"protocol\":\"openai-responses\""))
            backend.setSessionModel("gpt-5", com.mashiro.sokami.core.ReasoningLevel.HIGH).getOrThrow()
            assertFalse(capturedMethods.last { it.first == "session/setModel" }.second.contains("\"protocol\""))
            backend.compactSession("ses_c").getOrThrow()
            assertEquals("ses_forked", backend.forkSession("ses_c").getOrThrow().id)
            val forkCall = capturedMethods.firstOrNull { it.first == "session/fork" }
            assertTrue("session/fork must send turnId and cut=after", forkCall?.second?.contains("\"turnId\":\"t1\"") == true && forkCall.second.contains("\"cut\":\"after\""))
            assertTrue(capturedMethods.any { it.first == "session/setModel" })
            assertTrue(capturedMethods.any { it.first == "session/compact" })

            // P1-13: reconnectIfNeeded must be a no-op after manual disconnect
            backend.disconnect(clearToken = false)
            backend.reconnectIfNeeded()
            assertEquals(ConnectionPhase.DISCONNECTED, backend.state.value.connection?.phase)
            wsRef?.close(1000, "done")
            delay(50)

            // P0-25: startIfPaired without credentials must clear stale offline cache and never expose it
            val unauthStore = object : RemoteCredentialStore {
                override fun load(): SavedRemoteCredentials? = null
                override fun lastServerOrigin(): String? = origin
                override fun save(creds: SavedRemoteCredentials) = Unit
                override fun clearTokenOnly() = Unit
            }
            val revokedBackend = RemoteDesktopBackend(OkHttpClient(), unauthStore, scope, "test-build", offlineCache = cache)
            revokedBackend.startIfPaired()
            delay(80)
            assertTrue("Unpaired/revoked start must not expose cached sessions", revokedBackend.state.value.sessions.isEmpty())
            assertTrue("Unpaired/revoked start must wipe offline cache", cache.loadSessions().isEmpty())
        } finally {
            scope.cancel()
            server.shutdown()
        }
    }

    @Test
    fun parsesTelemetryAttachmentsChangesDiffsAndHandlesFullRemoteProtocolClosure() = runBlocking {
        // 1. Codec coverage: pinned/tags/worktree, user attachmentRefs, assistant timing/tps, changes & unified diff
        val summary = RemoteProtocolCodec.parseSessionSummary(
            Json.parseToJsonElement(
                """{"id":"ses_p","title":"Pinned","modelId":"m1","createdAt":1,"lastActivityAt":2,"pinned":true,"tags":["mobile","urgent"],"worktree":{"branch":"feat/md3e"}}""",
            ).jsonObject,
        )!!
        assertTrue(summary.pinned)
        assertEquals(listOf("mobile", "urgent"), summary.tags)
        assertEquals("feat/md3e", summary.worktree)

        val userItem = RemoteProtocolCodec.parseItem(
            Json.parseToJsonElement(
                """{"type":"userMessage","id":"u1","startedAt":1,"completedAt":1,"text":"Look","attachments":[{"resourceId":"res_1","kind":"image","filename":"ui.png","mimeType":"image/png","sizeBytes":2048}]}""",
            ).jsonObject,
        ) as ConversationItem.UserMessage
        assertEquals(1, userItem.attachmentCount)
        assertEquals("res_1", userItem.attachmentRefs.single().resourceId)
        assertTrue(userItem.attachmentRefs.single().isImage)

        val asstItem = RemoteProtocolCodec.parseItem(
            Json.parseToJsonElement(
                """{"type":"assistantMessage","id":"a1","stepId":"s1","startedAt":10,"completedAt":210,"blocks":[{"type":"text","text":"ok"}],"usage":{"inputTokens":50,"outputTokens":100},"timing":{"durationMs":2000,"ttftMs":320,"decodeMs":2000}}""",
            ).jsonObject,
        ) as ConversationItem.AssistantMessage
        assertEquals(320L, asstItem.ttftMs)
        assertEquals(50.0, asstItem.tokensPerSecond!!, 0.1)

        val changes = RemoteProtocolCodec.parseSessionChanges(
            Json.parseToJsonElement(
                """{"turns":[{"turnId":"trn_1","files":[{"path":"/repo/a.kt","display":"a.kt","status":"modified","additions":12,"deletions":3}]},{"turnId":"trn_2","canRedo":true,"files":[{"path":"/repo/a.kt","state":"reverted","binary":true,"hasOverrideBackup":true,"additions":null,"deletions":null}]}]}""",
            ).jsonObject,
        )
        assertEquals(2, changes.size)
        assertTrue(changes[0].key != changes[1].key)
        assertTrue(changes[1].reverted && changes[1].canRedo && changes[1].binary && changes[1].hasOverrideBackup)
        assertNull(changes[1].added)
        assertEquals("/repo/a.kt", changes[0].path)
        assertEquals("a.kt", changes[0].display)
        val diff = RemoteProtocolCodec.parseFileDiff(
            "trn_1",
            Json.parseToJsonElement(
                """{"kind":"text","path":"/repo/a.kt","display":"a.kt","status":"modified","coarse":true,"hunks":[{"oldStart":1,"oldLines":1,"newStart":1,"newLines":2,"lines":["-old","+new1","+new2  "]}]}""",
            ).jsonObject,
        )
        assertTrue(diff.patch!!.contains("+new1"))
        assertTrue(diff.coarse && diff.patch!!.endsWith("+new2  "))
        assertEquals("+new2  ", diff.hunks.single().lines.last())

        // 2. End-to-end backend: contextUsage, statsUpdated, live cache writes, pin/archive, retry/edit, queue edit, drafts, image & changes RPCs
        val server = MockWebServer()
        server.start()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        val cache = InMemoryRemoteOfflineCache()
        val capturedMethods = java.util.Collections.synchronizedList(mutableListOf<String>())
        var lastRunningCount = -1
        var savedDraftParams = ""
        var wsRef: WebSocket? = null
        try {
            server.enqueue(
                MockResponse().withWebSocketUpgrade(
                    object : WebSocketListener() {
                        override fun onOpen(webSocket: WebSocket, response: Response) { wsRef = webSocket }
                        override fun onMessage(webSocket: WebSocket, text: String) {
                            val obj = Json.parseToJsonElement(text).jsonObject
                            val id = obj["id"]?.toString() ?: return
                            val method = obj["method"]?.jsonPrimitive?.contentOrNull ?: return
                            capturedMethods.add(method)
                            val resultJson = when (method) {
                                "initialize" -> """{"protocolVersion":1,"hostVersion":"0.2.0","plugins":["sessions","changes"]}"""
                                "session/list" -> """{"actions":$REMOTE_TEST_ACTIONS,"sessions":[{"id":"ses_1","title":"Main","modelId":"m1","createdAt":1,"lastActivityAt":10}]}"""
                                "project/list" -> """{"projects":[]}"""
                                "modelProvider/list" -> """{"providers":[]}"""
                                "approval/listPending" -> """{"approvals":[],"clarifications":[],"plans":[]}"""
                                "permission/getMode" -> """{"mode":"workspace_auto","allowedModes":["plan","ask","workspace_auto","auto_review"],"planMode":"workspace_auto"}"""
                                "session/subscribe" -> """{"seq":1,"turns":[{"turn":{"id":"trn_1","status":"completed","startedAt":1},"items":[{"id":"u1","type":"userMessage","startedAt":1,"completedAt":1,"text":"Hello"}]}]}"""
                                "turn/queueList" -> """{"messages":[{"id":"que_1","text":"Wait","mode":"queue"}]}"""
                                "session/updateMeta" -> """{"session":{"id":"ses_1","title":"Main","modelId":"m1","createdAt":1,"lastActivityAt":10,"pinned":true}}"""
                                "turn/retry", "turn/edit" -> """{"sessionId":"ses_1","turnId":"trn_2"}"""
                                "turn/queuePromote" -> """{"messages":[{"id":"que_1","text":"Wait","mode":"steer"}]}"""
                                "draft/get" -> if (savedDraftParams.contains("stale")) {
                                    """{"text":"changed elsewhere","revision":10,"quotes":[{"id":"ref","label":"a.kt:1","kind":"diff-comment","markdown":"new review"}]}"""
                                } else {
                                    """{"text":"saved host draft","revision":8,"quotes":[{"id":"ref","label":"a.kt:1","kind":"diff-comment","markdown":"review","review":{"side":"old"}}],"attachments":[{"resourceId":"paste_1","mimeType":"text/plain","filename":null,"kind":"paste","sizeBytes":3,"inlineText":"abc","lineCount":1}]}"""
                                }
                                "draft/set" -> {
                                    savedDraftParams = obj["params"].toString()
                                    if (savedDraftParams.contains("stale")) {
                                        webSocket.send("""{"jsonrpc":"2.0","id":$id,"error":{"code":-32000,"message":"Conflict","data":{"code":"draft.conflict","details":{"currentRevision":10}}}}""")
                                        return
                                    }
                                    """{"revision":9}"""
                                }
                                "resource/readImageDataUrl" -> """{"dataUrl":"data:image/png;base64,AAAA"}"""
                                "changes/listSession" -> """{"turns":[{"turnId":"trn_1","files":[{"path":"/repo/a.kt","display":"a.kt","status":"modified","additions":4,"deletions":1}]}]}"""
                                "changes/diff" -> """{"kind":"text","path":"/repo/a.kt","display":"a.kt","status":"modified","hunks":[{"oldStart":1,"oldLines":1,"newStart":1,"newLines":1,"lines":["-a","+b"]}]}"""
                                else -> """{}"""
                            }
                            webSocket.send("""{"jsonrpc":"2.0","id":$id,"result":$resultJson}""")
                        }
                    },
                ),
            )
            val origin = server.url("").toString().trimEnd('/')
            val store = object : RemoteCredentialStore {
                private var creds: SavedRemoteCredentials? = SavedRemoteCredentials(origin, validToken, "Phone")
                override fun load(): SavedRemoteCredentials? = creds
                override fun lastServerOrigin(): String? = creds?.serverOrigin
                override fun save(creds: SavedRemoteCredentials) { this.creds = creds }
                override fun clearTokenOnly() { creds = null }
            }
            val backend = RemoteDesktopBackend(
                appVersion = "test-build",
                httpClient = OkHttpClient(),
                credentialStore = store,
                scope = scope,
                offlineCache = cache,
                onRunningCountChanged = { count, _ -> lastRunningCount = count },
            )
            backend.startIfPaired()
            var tries = 0
            while ((backend.state.value.content == null || backend.state.value.queuedMessages.isEmpty()) && tries++ < 80) delay(40)
            assertEquals("que_1", backend.state.value.queuedMessages.single().id)

            // Push live contextUsage & turn/started/completed notifications
            wsRef?.send("""{"jsonrpc":"2.0","method":"session/contextUsage","params":{"sessionId":"ses_1","usage":{"totalTokens":64000,"contextWindow":128000}}}""")
            wsRef?.send("""{"jsonrpc":"2.0","method":"turn/started","params":{"sessionId":"ses_1","seq":2,"turn":{"id":"trn_live","status":"running","startedAt":50}}}""")
            tries = 0
            while ((backend.state.value.contextUsage == null || lastRunningCount != 1) && tries++ < 60) delay(30)
            assertEquals(64000, backend.state.value.contextUsage?.usedTokens)
            assertEquals(1, lastRunningCount)

            wsRef?.send("""{"jsonrpc":"2.0","method":"turn/completed","params":{"sessionId":"ses_1","seq":3,"turn":{"id":"trn_live","status":"completed","startedAt":50,"completedAt":90}}}""")
            tries = 0
            while ((cache.getCachedSeq("ses_1") ?: 0L) < 3L && tries++ < 60) delay(30)
            assertEquals(3L, cache.getCachedSeq("ses_1"))

            // Exercise all new remote SessionBackend RPCs
            backend.pinSession("ses_1", true).getOrThrow()
            assertTrue(backend.state.value.sessions.single().pinned)
            backend.promoteQueuedMessage("que_1", com.mashiro.sokami.core.QueueMode.STEER).getOrThrow()
            assertEquals(com.mashiro.sokami.core.QueueMode.STEER, backend.state.value.queuedMessages.single().mode)
            backend.removeQueuedMessage("que_1").getOrThrow()
            backend.retryTurn("trn_1").getOrThrow()
            backend.editTurn("trn_1", "u1", "New prompt").getOrThrow()
            val draft = backend.readSessionDraft(origin, "ses_1")
            assertEquals("saved host draft", draft.text)
            assertEquals("review\n\nsaved host draft", draft.messageText())
            val committed = backend.writeSessionDraft(origin, "ses_1", draft.copy(text = "updated draft"))
            assertEquals(9L, committed.revision)
            assertTrue(savedDraftParams.contains("\"expectedRevision\":8"))
            assertTrue(savedDraftParams.contains("\"side\":\"old\""))
            assertTrue(savedDraftParams.contains("\"inlineText\":\"abc\""))
            assertTrue(savedDraftParams.contains("\"filename\":null"))
            assertFalse("Host references must not be uploaded again", "resource/beginUpload" in capturedMethods)
            val conflict = runCatching { backend.writeSessionDraft(origin, "ses_1", draft.copy(text = "stale")) }.exceptionOrNull()
            assertEquals("changed elsewhere", (conflict as com.mashiro.sokami.core.DraftConflict).current.text)
            assertEquals("new review", conflict.current.quotes.single().markdown)
            assertTrue(runCatching { backend.writeSessionDraft(origin, "ses_other", draft) }.isFailure)
            wsRef?.send("""{"jsonrpc":"2.0","method":"draft/updated","params":{"sessionId":"ses_1","revision":10}}""")
            kotlinx.coroutines.withTimeout(2_000L) {
                while (backend.state.value.draftUpdate?.revision != 10L) delay(10L)
            }
            assertEquals("data:image/png;base64,AAAA", backend.loadRemoteImageDataUrl("res_1").getOrThrow())
            val files = backend.loadSessionChanges("ses_1").getOrThrow()
            assertEquals(1, files.size)
            val fileDiff = backend.loadChangeDiff("ses_1", "trn_1", "/repo/a.kt").getOrThrow()
            assertTrue(fileDiff.patch!!.contains("+b"))
            assertTrue(capturedMethods.containsAll(listOf("session/updateMeta", "turn/retry", "turn/edit", "turn/queueRemove", "turn/queuePromote", "draft/get", "draft/set", "resource/readImageDataUrl", "changes/listSession", "changes/diff")))

            backend.disconnect(clearToken = false)
            wsRef?.close(1000, "done")
            delay(40)
        } finally {
            scope.cancel()
            server.shutdown()
        }
    }

    @Test
    fun parsesContextInspectionCompactionsMarkersStatsAndHandlesNewRemoteRpcs() = runBlocking {
        // 1. Codec parsing for 6-bucket ContextInspection, CacheBreakDiagnostic, CompactionCheckpoint, SessionMarker, SessionStats
        val inspJson = Json.parseToJsonElement(
            """{
                "usage": {
                    "totalTokens": 12000,
                    "contextWindow": 200000,
                    "anchored": true,
                    "promptOutdated": true,
                    "buckets": {
                        "systemPrompt": {"tokens": 2000, "chars": 6000, "ratio": 0.01},
                        "rulesAndEnv": {"tokens": 1000, "chars": 3000, "ratio": 0.005},
                        "toolDefinitions": {"tokens": 3000, "chars": 9000, "ratio": 0.015},
                        "conversation": {"tokens": 4000, "chars": 12000, "ratio": 0.02},
                        "toolOutputs": {"tokens": 1500, "chars": 4500, "ratio": 0.0075},
                        "attachments": {"tokens": 500, "chars": 0, "imageCount": 1, "ratio": 0.0025}
                    }
                },
                "lockedPromptRevision": "rev_old",
                "currentPromptRevision": "rev_new",
                "loadedRuleFiles": ["AGENTS.md"],
                "systemPromptPreview": "You are Sokami",
                "toolCount": 14,
                "messageCount": 3,
                "messagesPreview": [{"role": "user", "preview": "Inspect context", "estimatedTokens": 24}],
                "lastCacheBreak": {"reason": "tools_changed", "prevPromptTokens": 8000, "cacheReadTokens": 1000, "addedTools": ["memory_save"]}
            }""",
        ).jsonObject
        val insp = RemoteProtocolCodec.parseContextInspection(inspJson)!!
        assertEquals(12000, insp.usage.usedTokens)
        assertTrue(insp.usage.anchored)
        assertTrue(insp.usage.promptOutdated)
        assertEquals(3000, insp.usage.buckets!!.toolDefinitions.tokens)
        assertEquals(1, insp.usage.buckets!!.attachments.imageCount)
        assertEquals("tools_changed", insp.lastCacheBreak!!.reason)
        assertEquals(listOf("memory_save"), insp.lastCacheBreak!!.addedTools)
        assertEquals(listOf("AGENTS.md"), insp.loadedRuleFiles)

        val cmp = RemoteProtocolCodec.parseCompactionCheckpoint(
            Json.parseToJsonElement(
                """{"id":"cmp_1","afterTurnId":"trn_1","afterSeq":12,"status":"failed","trigger":"threshold","summary":"Kept schema","error":"rate limited","tokensBefore":90000,"tokensAfter":18000}""",
            ).jsonObject,
        )!!
        assertEquals("cmp_1", cmp.id)
        assertEquals(12L, cmp.afterSeq)
        assertEquals("failed", cmp.status)
        assertEquals("threshold", cmp.trigger)
        assertEquals("rate limited", cmp.error)
        assertEquals(90000, cmp.tokensBefore)
        assertEquals(18000, cmp.tokensAfter)

        val marker = RemoteProtocolCodec.parseSessionMarker(
            Json.parseToJsonElement("""{"kind":"model","seq":9,"turnId":"trn_1","modelName":"Claude 4.6","reasoning":"high","previousModelName":"GPT-5","previousReasoning":"medium"}""").jsonObject,
        )!!
        assertEquals("Claude 4.6 · high", marker.label)
        assertEquals("GPT-5 · medium", marker.previousLabel)

        val stats = RemoteProtocolCodec.parseSessionStats(
            Json.parseToJsonElement(
                """{"turns":3,"steps":5,"llmMs":4200,"toolMs":800,"ttftMs":1500,"ttftSteps":3,"decodeMs":2000,"decodeTokens":200,"usage":{"inputTokens":1000,"outputTokens":200,"cacheReadTokens":3000,"cacheWriteTokens":0}}""",
            ).jsonObject,
        )
        assertEquals(3, stats.turns)
        assertEquals(500L, stats.avgTtftMs)
        assertEquals(100.0, stats.avgTokensPerSec!!, 0.1)
        assertEquals(75, stats.usage.cacheHitPercent)

        val legacyStats = RemoteProtocolCodec.parseSessionStats(
            Json.parseToJsonElement(
                """{"turns":1,"steps":1,"llmMs":1000,"toolMs":0,"legacyOutputMs":2000,"legacyOutputTokens":120,"usage":{"inputTokens":500,"outputTokens":120,"cacheReadTokens":0,"cacheWriteTokens":0}}""",
            ).jsonObject,
        )
        assertEquals(60.0, legacyStats.avgTokensPerSec!!, 0.1)
        assertEquals(0, legacyStats.usage.cacheHitPercent)

        val extSummary = RemoteProtocolCodec.parseSessionSummary(
            Json.parseToJsonElement(
                """{"id":"ses_acp","title":"ACP","modelId":"m1","createdAt":1,"lastActivityAt":2,"executor":{"kind":"acp","id":"codex"}}""",
            ).jsonObject,
        )!!
        assertTrue(extSummary.hasExternalExecutor)

        // 2. Live RemoteDesktopBackend calls inspectContext, refreshPrompt, compact(instructions), rewindToTurn + notifications
        val server = MockWebServer()
        server.start()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        val captured = java.util.Collections.synchronizedList(mutableListOf<Pair<String, String>>())
        var wsRef: WebSocket? = null
        try {
            server.enqueue(
                MockResponse().withWebSocketUpgrade(
                    object : WebSocketListener() {
                        override fun onOpen(webSocket: WebSocket, response: Response) { wsRef = webSocket }
                        override fun onMessage(webSocket: WebSocket, text: String) {
                            val obj = Json.parseToJsonElement(text).jsonObject
                            val id = obj["id"]?.toString() ?: return
                            val method = obj["method"]?.jsonPrimitive?.contentOrNull ?: return
                            captured.add(method to (obj["params"]?.toString() ?: "{}"))
                            val resultJson = when (method) {
                                "initialize" -> """{"protocolVersion":1,"hostVersion":"0.2.0","plugins":["sessions"]}"""
                                "session/list" -> """{"actions":$REMOTE_TEST_ACTIONS,"sessions":[{"id":"ses_r","title":"Remote","modelId":"m1","createdAt":1,"lastActivityAt":2}]}"""
                                "project/list" -> """{"projects":[{"id":"prj_1","name":"Sokami","path":"D:/Project/Sokami"}]}"""
                                "modelProvider/list" -> """{"providers":[]}"""
                                "approval/listPending" -> """{"approvals":[],"clarifications":[],"plans":[]}"""
                                "permission/getMode" -> """{"mode":"workspace_auto","allowedModes":["plan","ask","workspace_auto","auto_review"],"planMode":"workspace_auto"}"""
                                "session/subscribe" -> """{"seq":2,"turns":[{"turn":{"id":"trn_1","status":"completed","startedAt":1},"items":[{"id":"u1","type":"userMessage","startedAt":1,"completedAt":1,"text":"T1"}]}]}"""
                                "turn/queueList" -> """{"messages":[]}"""
                                "session/inspectContext" -> inspJson.toString()
                                "session/refreshPrompt" -> """{"revision":"rev_new","updated":true}"""
                                "session/compact" -> """{"compaction":{"id":"cmp_2","afterTurnId":"trn_1","afterSeq":3,"status":"completed","trigger":"manual","summary":"Focused"}}"""
                                "session/rewind" -> """{"removedTurnIds":["trn_2","trn_3"],"seq":4}"""
                                else -> """{}"""
                            }
                            webSocket.send("""{"jsonrpc":"2.0","id":$id,"result":$resultJson}""")
                        }
                    },
                ),
            )
            val origin = server.url("").toString().trimEnd('/')
            val store = object : RemoteCredentialStore {
                private var creds: SavedRemoteCredentials? = SavedRemoteCredentials(origin, validToken, "Phone")
                override fun load(): SavedRemoteCredentials? = creds
                override fun lastServerOrigin(): String? = creds?.serverOrigin
                override fun save(creds: SavedRemoteCredentials) { this.creds = creds }
                override fun clearTokenOnly() { creds = null }
            }
            val backend = RemoteDesktopBackend(OkHttpClient(), store, scope, "test-build")
            backend.startIfPaired()
            var tries = 0
            while (backend.state.value.content == null && tries++ < 80) delay(40)

            assertEquals(1, backend.state.value.projects.size)
            val remoteInsp = backend.inspectContext("ses_r").getOrThrow()
            assertEquals(12000, remoteInsp.usage.usedTokens)
            assertTrue(backend.refreshPrompt("ses_r").getOrThrow())
            backend.compactSession("ses_r", "Keep SQL tables").getOrThrow()
            val rewound = backend.rewindToTurn("trn_1").getOrThrow()
            assertEquals(2, rewound)

            assertTrue(captured.any { it.first == "session/inspectContext" })
            assertTrue(captured.any { it.first == "session/refreshPrompt" })
            assertTrue(captured.any { it.first == "session/compact" && it.second.contains("Keep SQL tables") })
            assertTrue(captured.any { it.first == "session/rewind" && it.second.contains("throughTurnId") })

            // Push live statsUpdated, compactionUpdated & markersUpdated notifications
            wsRef?.send("""{"jsonrpc":"2.0","method":"session/statsUpdated","params":{"sessionId":"ses_r","stats":{"turns":4,"steps":6,"llmMs":1000,"toolMs":200,"usage":{"inputTokens":500,"outputTokens":100}}}}""")
            wsRef?.send("""{"jsonrpc":"2.0","method":"session/compactionUpdated","params":{"sessionId":"ses_r","compaction":{"id":"cmp_live","afterTurnId":"trn_1","afterSeq":5,"status":"completed","trigger":"threshold","summary":"Auto summary"}}}""")
            wsRef?.send("""{"jsonrpc":"2.0","method":"session/markersUpdated","params":{"sessionId":"ses_r","seq":6,"markers":[{"kind":"permissionMode","seq":6,"turnId":"trn_1","mode":"plan","previousMode":"ask"}]}}""")
            tries = 0
            while ((backend.state.value.content?.stats?.turns != 4 ||
                    backend.state.value.content?.compactions?.any { it.id == "cmp_live" } != true ||
                    backend.state.value.content?.markers?.isEmpty() != false) &&
                tries++ < 60
            ) delay(30)
            assertEquals(4, backend.state.value.content?.stats?.turns)
            assertTrue(backend.state.value.content?.compactions?.any { it.id == "cmp_live" } == true)
            assertEquals("plan", backend.state.value.content?.markers?.single()?.label)
            // statsUpdated must NOT pollute contextUsage single-request inputTokens with cumulative totals!
            assertEquals(12000, backend.state.value.contextUsage?.usedTokens)
            assertEquals(0, backend.state.value.contextUsage?.inputTokens)

            backend.disconnect(clearToken = false)
            wsRef?.close(1000, "done")
            delay(40)
        } finally {
            scope.cancel()
            server.shutdown()
        }
    }

    @Test
    fun incrementalSyncRewindDbResetAndOfflineCacheStayStrictlyConsistent() = runBlocking {
        // 1. Pinned sorting in offline cache
        val cache = InMemoryRemoteOfflineCache()
        cache.saveSessionsRaw(
            """[
                {"id":"ses_recent","title":"Recent","modelId":"m1","createdAt":1,"lastActivityAt":500,"pinned":false},
                {"id":"ses_pinned","title":"Pinned","modelId":"m1","createdAt":1,"lastActivityAt":100,"pinned":true}
            ]""",
        )
        assertEquals(listOf("ses_pinned", "ses_recent"), cache.loadSessions().map { it.id })

        // 2. Seed offline cache with seq=10, 2 turns, active todos, compaction, marker
        cache.saveSessionContentRaw(
            "ses_sync",
            10L,
            """{
                "seq":10,
                "turns":[
                    {"turn":{"id":"t1","status":"completed","startedAt":1},"items":[{"id":"u1","type":"userMessage","startedAt":1,"completedAt":1,"text":"Turn 1"}]},
                    {"turn":{"id":"t2","status":"completed","startedAt":2},"items":[{"id":"u2","type":"userMessage","startedAt":2,"completedAt":2,"text":"Turn 2"}]}
                ],
                "todos":{"todos":[{"content":"Old task","status":"pending"}],"updatedAt":5,"turnId":"t2","callId":"c1"},
                "compactions":[{"id":"cmp_old","afterTurnId":"t1","afterSeq":4,"status":"completed","trigger":"manual","summary":"Old"}],
                "markers":[{"kind":"permissionMode","seq":6,"turnId":"t2","mode":"plan","previousMode":"ask"}]
            }""",
        )

        // 3. mergeSubscribePayload + SessionReducer.mergeDeltaContent:
        //    delta with seq=11, turns=[], omitted todos (cleared!), updated compactions & stats
        val deltaJson = Json.parseToJsonElement(
            """{
                "seq":11,
                "turns":[],
                "compactions":[{"id":"cmp_old","afterTurnId":"t1","afterSeq":4,"status":"completed","trigger":"manual","summary":"Old"}],
                "markers":[{"kind":"permissionMode","seq":6,"turnId":"t2","mode":"plan","previousMode":"ask"}],
                "stats":{"turns":2,"steps":2,"llmMs":500,"toolMs":0,"usage":{"inputTokens":100,"outputTokens":50}}
            }""",
        ).jsonObject
        val baseContent = cache.loadSessionContent("ses_sync")!!
        val deltaContent = RemoteProtocolCodec.parseSessionContent(deltaJson, isDelta = true)
        val mergedMem = com.mashiro.sokami.core.SessionReducer.mergeDeltaContent(baseContent, deltaContent)
        assertEquals(2, mergedMem.turns.size)
        assertNull("Omitted todos in delta must clear stale cached todos", mergedMem.todos)
        assertEquals(1, mergedMem.compactions.size)
        assertEquals(1, mergedMem.markers.size)
        assertEquals(2, mergedMem.stats?.turns)

        val (mergedCacheSeq, mergedCacheRaw) = RemoteOfflineCacheCodec.mergeSubscribePayload(
            cache.loadSessionContentRaw("ses_sync"),
            deltaJson,
        )
        assertEquals(11L, mergedCacheSeq)
        cache.saveSessionContentRaw("ses_sync", mergedCacheSeq, mergedCacheRaw)
        val reloaded = cache.loadSessionContent("ses_sync")!!
        assertEquals(2, reloaded.turns.size)
        assertNull("Offline cache merge must drop cleared todos", reloaded.todos)
        assertEquals(1, reloaded.compactions.size)
        assertEquals(2, reloaded.stats?.turns)

        // 4. Live session/rewound prunes turns, compactions, markers & todos in offline cache too
        val rewindParams = Json.parseToJsonElement(
            """{"sessionId":"ses_sync","seq":12,"fromTurnId":"t2","removedTurnIds":["t2"],"todos":null}""",
        ).jsonObject
        val rewoundPair = RemoteOfflineCacheCodec.applyLiveNotification(
            cache.loadSessionContentRaw("ses_sync"),
            "session/rewound",
            rewindParams,
        )!!
        cache.saveSessionContentRaw("ses_sync", rewoundPair.first, rewoundPair.second)
        val afterRewind = cache.loadSessionContent("ses_sync")!!
        assertEquals(listOf("t1"), afterRewind.turns.map { it.turn.id })
        assertTrue("Rewind omitting compactions must clear cached compactions", afterRewind.compactions.isEmpty())
        assertTrue("Rewind omitting markers must clear cached markers", afterRewind.markers.isEmpty())
        assertNull(afterRewind.todos)

        // 5. DB-reset full-sync fallback: cached seq=12 rejected by Host -> full sync returns seq=2 -> must replace stale state!
        cache.saveSessionsRaw("""[{"id":"ses_sync","title":"Reset","modelId":"m1","createdAt":1,"lastActivityAt":20}]""")
        val server = MockWebServer()
        server.start()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        val subCount = java.util.concurrent.atomic.AtomicInteger(0)
        val inspectCount = java.util.concurrent.atomic.AtomicInteger(0)
        var wsRef: WebSocket? = null
        try {
            server.enqueue(
                MockResponse().withWebSocketUpgrade(
                    object : WebSocketListener() {
                        override fun onOpen(webSocket: WebSocket, response: Response) {
                            wsRef = webSocket
                        }

                        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                            webSocket.close(1000, "")
                        }

                        override fun onMessage(webSocket: WebSocket, text: String) {
                            val obj = Json.parseToJsonElement(text).jsonObject
                            val id = obj["id"]?.toString() ?: return
                            val method = obj["method"]?.jsonPrimitive?.contentOrNull ?: return
                            val params = obj["params"] as? kotlinx.serialization.json.JsonObject
                            when (method) {
                                "initialize" -> webSocket.send(
                                    """{"jsonrpc":"2.0","id":$id,"result":{"protocolVersion":1,"hostVersion":"0.2.0","plugins":["sessions","changes"]}}""",
                                )
                                "session/list" -> webSocket.send(
                                    """{"jsonrpc":"2.0","id":$id,"result":{"actions":$REMOTE_TEST_ACTIONS,"sessions":[{"id":"ses_sync","title":"Reset","modelId":"m1","createdAt":1,"lastActivityAt":20}]}}""",
                                )
                                "project/list" -> webSocket.send("""{"jsonrpc":"2.0","id":$id,"result":{"projects":[]}}""")
                                "modelProvider/list" -> webSocket.send("""{"jsonrpc":"2.0","id":$id,"result":{"providers":[]}}""")
                                "approval/listPending" -> webSocket.send("""{"jsonrpc":"2.0","id":$id,"result":{"approvals":[],"clarifications":[],"plans":[]}}""")
                                "permission/getMode" -> webSocket.send("""{"jsonrpc":"2.0","id":$id,"result":{"mode":"workspace_auto","allowedModes":["plan","ask","workspace_auto","auto_review"],"planMode":"workspace_auto"}}""")
                                "turn/queueList" -> webSocket.send("""{"jsonrpc":"2.0","id":$id,"result":{"messages":[]}}""")
                                "session/inspectContext" -> {
                                    inspectCount.incrementAndGet()
                                    webSocket.send(
                                        """{"jsonrpc":"2.0","id":$id,"result":{"usage":{"totalTokens":4200,"contextWindow":128000,"anchored":false,"promptOutdated":false},"loadedRuleFiles":[],"systemPromptPreview":"","toolCount":5,"messageCount":1,"messagesPreview":[]}}""",
                                    )
                                }
                                "session/subscribe" -> {
                                    subCount.incrementAndGet()
                                    if (params?.containsKey("afterSeq") == true) {
                                        // Host rejects afterSeq after DB reset / rewind
                                        webSocket.send(
                                            """{"jsonrpc":"2.0","id":$id,"error":{"code":-32602,"message":"afterSeq is past last event"}}""",
                                        )
                                    } else {
                                        // Full sync returns lower seq=2 with fresh turn t_fresh
                                        webSocket.send(
                                            """{"jsonrpc":"2.0","id":$id,"result":{"seq":2,"turns":[{"turn":{"id":"t_fresh","status":"completed","startedAt":10},"items":[{"id":"uf","type":"userMessage","startedAt":10,"completedAt":10,"text":"Fresh after reset"}]}]}}""",
                                        )
                                    }
                                }
                            }
                        }
                    },
                ),
            )
            val origin = server.url("").toString().trimEnd('/')
            val store = object : RemoteCredentialStore {
                private var creds: SavedRemoteCredentials? = SavedRemoteCredentials(origin, validToken, "Phone")
                override fun load(): SavedRemoteCredentials? = creds
                override fun lastServerOrigin(): String? = creds?.serverOrigin
                override fun save(creds: SavedRemoteCredentials) { this.creds = creds }
                override fun clearTokenOnly() { creds = null }
            }
            val backend = RemoteDesktopBackend(OkHttpClient(), store, scope, "test-build", offlineCache = cache)
            backend.hydrateFromOfflineCache()
            assertEquals(12L, backend.state.value.content?.seq)

            backend.startIfPaired()
            var tries = 0
            while ((backend.state.value.content?.seq != 2L || backend.state.value.contextUsage == null) && tries++ < 80) {
                delay(40)
            }
            assertEquals("Full-sync fallback must replace higher cached seq=12 with reset seq=2", 2L, backend.state.value.content?.seq)
            assertEquals(listOf("t_fresh"), backend.state.value.content?.turns?.map { it.turn.id })
            assertEquals("Best-effort inspectContext must hydrate contextUsage after connect", 4200, backend.state.value.contextUsage?.usedTokens)
            assertTrue(subCount.get() >= 2)
            assertTrue(inspectCount.get() >= 1)

            // Live compactionUpdated, statsUpdated & markersUpdated persist into offlineCache too!
            wsRef?.send("""{"jsonrpc":"2.0","method":"session/compactionUpdated","params":{"sessionId":"ses_sync","compaction":{"id":"cmp_c","afterTurnId":"t_fresh","afterSeq":3,"status":"completed","trigger":"manual","summary":"Cached compaction"}}}""")
            wsRef?.send("""{"jsonrpc":"2.0","method":"session/statsUpdated","params":{"sessionId":"ses_sync","stats":{"turns":1,"steps":1,"llmMs":300,"toolMs":0,"usage":{"inputTokens":200,"outputTokens":40}}}}""")
            wsRef?.send("""{"jsonrpc":"2.0","method":"session/markersUpdated","params":{"sessionId":"ses_sync","seq":4,"markers":[{"kind":"permissionMode","seq":4,"turnId":"t_fresh","mode":"plan","previousMode":"workspace_auto"}]}}""")
            tries = 0
            while ((cache.getCachedSeq("ses_sync") ?: 0L) < 4L && tries++ < 80) delay(30)
            val cachedFinal = cache.loadSessionContent("ses_sync")!!
            assertEquals("cmp_c", cachedFinal.compactions.single().id)
            assertEquals(1, cachedFinal.stats?.turns)
            assertEquals("plan", cachedFinal.markers.single().label)

            // Entering new-session draft clears activeSessionId without creating a Host session,
            // and allows changing local draft permissionMode before the first message is sent!
            backend.clearActiveSession()
            assertEquals(null, backend.state.value.activeSessionId)
            assertEquals(null, backend.state.value.content)
            assertTrue(backend.setPermissionMode(com.mashiro.sokami.core.PermissionMode.FULL_ACCESS).isFailure)
            assertTrue(backend.createSession(null, "m1", com.mashiro.sokami.core.ReasoningLevel.OFF, com.mashiro.sokami.core.PermissionMode.FULL_ACCESS).isFailure)
            backend.setPermissionMode(com.mashiro.sokami.core.PermissionMode.PLAN).getOrThrow()
            assertEquals(com.mashiro.sokami.core.PermissionMode.PLAN, backend.state.value.permissionMode)

            backend.disconnect(clearToken = false)
            wsRef?.close(1000, "done")
            delay(40)
        } finally {
            scope.cancel()
            server.shutdown()
        }
    }

    @Test
    fun offlineCacheRejectsBaselineLessLiveNotificationAndHonorsDraftAndDisconnectEpoch() = runBlocking {
        // P1-34: live notification without a baseline snapshot must return null instead of writing a high seq row!
        val noBaseline = RemoteOfflineCacheCodec.applyLiveNotification(
            baseRaw = null,
            method = "turn/started",
            params = Json.parseToJsonElement(
                """{"sessionId":"ses_nb","seq":99,"turn":{"id":"t99","status":"running","startedAt":100}}""",
            ).jsonObject,
        )
        assertEquals("applyLiveNotification with null baseRaw must return null", null, noBaseline)

        // P1-31 & P1-35: hydrateFromOfflineCache respects inNewSessionDraft and refuses stale hydration after disconnect.
        val cache = InMemoryRemoteOfflineCache()
        cache.saveSessionsRaw("""[{"id":"ses_c1","title":"Cached 1","modelId":"m1","createdAt":1,"lastActivityAt":2}]""")
        cache.saveSessionContentRaw("ses_c1", 5L, """{"seq":5,"turns":[]}""")
        val store = object : RemoteCredentialStore {
            private var creds: SavedRemoteCredentials? = SavedRemoteCredentials("http://127.0.0.1:7420", validToken, "Phone")
            override fun load(): SavedRemoteCredentials? = creds
            override fun lastServerOrigin(): String? = creds?.serverOrigin
            override fun save(creds: SavedRemoteCredentials) { this.creds = creds }
            override fun clearTokenOnly() { creds = null }
        }
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        try {
            val backend = RemoteDesktopBackend(OkHttpClient(), store, scope, "test-build", offlineCache = cache)
            backend.clearActiveSession()
            backend.hydrateFromOfflineCache()
            assertEquals("Offline cache must load session list", 1, backend.state.value.sessions.size)
            assertEquals("Offline cache must NOT hijack user out of New Session draft", null, backend.state.value.activeSessionId)

            backend.disconnect(clearToken = false)
            backend.hydrateFromOfflineCache()
            assertEquals("Offline cache must NOT hydrate while manuallyDisconnected", 0, backend.state.value.sessions.size)
        } finally {
            scope.cancel()
        }
    }
}
