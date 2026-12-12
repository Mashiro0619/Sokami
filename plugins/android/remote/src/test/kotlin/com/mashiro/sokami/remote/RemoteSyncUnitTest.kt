package com.mashiro.sokami.remote

import com.mashiro.sokami.core.PermissionMode
import com.mashiro.sokami.core.SessionAction
import com.mashiro.sokami.core.ChatAttachment
import com.mashiro.sokami.core.StopOutcome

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

internal const val REMOTE_TEST_ACTIONS = """{"native":["session/rename","session/updateMeta","session/setModel","session/fork","session/rewind","session/delete","session/inspectContext","session/compact","turn/start","turn/interrupt","turn/retry","turn/edit","turn/enqueue"],"external":["session/rename","session/updateMeta"],"externalRestriction":"local_only"}"""

class RemoteSyncUnitTest {
    @Test
    fun onlyConfirmedEmptyOrUnownedWorkspacesCanBeDeletedRemotely() {
        fun parse(raw: String) = parseDeletionWorkspace(Json.parseToJsonElement(raw).jsonObject)
        assertEquals(null, parse("""{"workspace":null}"""))
        val empty = """{"workspace":{"version":"v","files":0,"directories":0,"bytes":0}}"""
        assertFalse(parse(empty)!!.requiresDesktop)
        for (field in listOf("files", "directories", "bytes")) {
            fun replace(value: String) = empty.replace("\"$field\":0", "\"$field\":$value")
            assertEquals(true, parse(replace("1"))!!.requiresDesktop)
            for (value in listOf("-1", "null", "\"0\"")) {
                assertEquals(true, runCatching { parse(replace(value)) }.isFailure)
            }
        }
        assertEquals(true, runCatching { parse("{}") }.isFailure)
        assertEquals(true, runCatching { parse("""{"workspace":{}}""") }.isFailure)
    }

    @Test
    fun executorChangesRebindTheActionListWithoutGrantingUnconfirmedChoices() {
        val policy = RemoteSessionActions(Json.parseToJsonElement(REMOTE_TEST_ACTIONS).jsonObject)
        val native = Json.parseToJsonElement("""{"id":"s"}""").jsonObject
        val external = Json.parseToJsonElement("""{"id":"s","executor":{"kind":"acp","id":"example"}}""").jsonObject
        assertEquals(emptySet<SessionAction>(), RemoteSessionActions().summary(native)?.actions)
        assertEquals(setOf(SessionAction.RENAME, SessionAction.UPDATE_META), policy.summary(external)?.actions)
        assertEquals(true, SessionAction.DELETE in policy.summary(native)!!.actions)
        assertEquals(false, SessionAction.SEND in policy.summary(external)!!.actions)
    }

    @Test
    fun attachmentFramesAreBoundedAndFailedOrCancelledTransfersKeepTheInput() = runBlocking {
        val requests = mutableListOf<String>()
        val chunks = mutableListOf<String>()
        var failAt = -1
        val file = ChatAttachment("x", "notes.txt", "text/plain", "YWJjZGVmZw==", 7)
        suspend fun upload(items: List<ChatAttachment>) = uploadAttachments("test", "session", items) { method, params ->
            requests.add(method)
            val reply = when (method) {
                "resource/uploadLimits" -> """{"mimeTypes":["text/plain"],"maxBytes":7,"chunkBytes":3,"maxFiles":2,"maxTotalBytes":14,"filenameMaxLength":100}"""
                "resource/beginUpload" -> """{"uploadId":"temp"}"""
                "resource/uploadChunk" -> {
                    val offset = params["offset"].toString().toInt()
                    if (offset == failAt) throw kotlinx.coroutines.CancellationException("stopped")
                    chunks.add(params.getValue("dataBase64").jsonPrimitive.content)
                    if (offset == 6) """{"nextOffset":7,"resource":{"id":"res_file","sizeBytes":7,"kind":"file"}}"""
                    else """{"nextOffset":${offset + 3}}"""
                }
                else -> "{}"
            }
            Json.parseToJsonElement(reply).jsonObject
        }
        assertEquals("res_file", upload(listOf(file)).single().remote!!.reference.getValue("resourceId").jsonPrimitive.content)
        assertEquals(listOf("YWJj", "ZGVm", "Zw=="), chunks)
        requests.clear()
        assertEquals(true, runCatching { upload(listOf(file, file.copy(sizeBytes = 8))) }.isFailure)
        assertEquals(listOf("resource/uploadLimits"), requests)
        failAt = 3
        assertEquals(true, runCatching { upload(listOf(file)) }.exceptionOrNull() is kotlinx.coroutines.CancellationException)
        assertEquals("resource/cancelUpload", requests.last())
        assertEquals("YWJjZGVmZw==", file.base64Data)
    }

    @Test
    fun stopResultsRetainSuccessfulTargetsWhenPeersFailOrTimeout() = runBlocking {
        val targets = linkedMapOf("done" to "1", "late" to "2", "refused" to "3", "ended" to "4", "lost" to "5")
        val rows = stopRemoteTargets(targets, emptyMap(), { true }) { _, tid ->
            when (tid) {
                "2" -> withTimeout(10) { delay(500) }
                "3" -> throw RemoteRpcException(-32000, "Only desktop", "permission.forbidden")
                "4" -> throw RemoteRpcException(-32000, "Already finished", "turn.not_running")
                "5" -> throw RemoteRpcException(null, "No reply")
            }
        }
        assertEquals(targets.keys.toList(), rows.map { it.sessionId })
        assertEquals(
            listOf(StopOutcome.STOPPED, StopOutcome.TIMED_OUT, StopOutcome.REJECTED, StopOutcome.ALREADY_ENDED, StopOutcome.UNCONFIRMED),
            rows.map { it.outcome },
        )
        val offline = stopRemoteTargets(targets, emptyMap(), { false }) { _, _ -> error("Must not dispatch while offline") }
        assertEquals(5, offline.count { it.outcome == StopOutcome.OFFLINE && !it.confirmed })
        val blocked = stopRemoteTargets(targets, emptyMap(), { true }, { false }) { _, _ -> error("Must not drive external sessions") }
        assertEquals(5, blocked.count { it.outcome == StopOutcome.REJECTED && !it.confirmed })
    }

    @Test
    fun switchingSessionsClearsThePermissionUntilConfirmedAndRetryCannotOverwriteANewerNotification() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        val reads = AtomicInteger()
        val subscriptions = AtomicInteger()
        val server = MockWebServer()
        server.start()
        server.enqueue(MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                webSocket.close(1000, null)
            }
            override fun onMessage(webSocket: WebSocket, text: String) {
                val req = Json.parseToJsonElement(text).jsonObject
                val id = req["id"] ?: return
                val sid = req["params"]?.jsonObject?.get("sessionId")?.jsonPrimitive?.content
                val result = when (req["method"]?.jsonPrimitive?.content) {
                    "initialize" -> """{"protocolVersion":1,"hostVersion":"0.1.0","capabilities":{"swarm":false}}"""
                    "session/list" -> """{"actions":$REMOTE_TEST_ACTIONS,"sessions":[{"id":"a","title":"A","modelId":"m","createdAt":1,"lastActivityAt":3},{"id":"b","title":"B","modelId":"m","createdAt":1,"lastActivityAt":2}]}"""
                    "session/prepareDelete" -> {
                        assertEquals(setOf("sessionId"), req["params"]!!.jsonObject.keys)
                        if (sid == "a") """{"workspace":{"version":"v2","files":2,"directories":1,"bytes":312}}"""
                        else """{"workspace":null}"""
                    }
                    "session/delete" -> {
                        assertEquals(setOf("sessionId"), req["params"]!!.jsonObject.keys)
                        webSocket.send("""{"jsonrpc":"2.0","id":$id,"error":{"code":-32000,"message":"busy","data":{"code":"session.workspace_in_use"}}}""")
                        return
                    }
                    "session/subscribe" -> {
                        subscriptions.incrementAndGet()
                        """{"sessionId":"$sid","seq":1,"subscriptionCursor":0,"turns":[{"turn":{"id":"turn_$sid","status":"completed","startedAt":1},"items":[]}]}"""
                    }
                    "permission/getMode" -> when {
                        sid == "a" -> """{"mode":"plan","allowedModes":["plan"],"planMode":null}"""
                        reads.incrementAndGet() == 1 -> """{"mode":"unrecognized"}"""
                        reads.get() > 2 -> """{"mode":"ask","allowedModes":["plan","ask"],"planMode":"ask"}"""
                        else -> {
                            webSocket.send("""{"jsonrpc":"2.0","method":"permission/modeChanged","params":{"sessionId":"b","mode":"ask"}}""")
                            """{"mode":"workspace_auto","allowedModes":["plan","ask","workspace_auto","auto_review"],"planMode":"workspace_auto"}"""
                        }
                    }
                    else -> "{}"
                }
                webSocket.send("""{"jsonrpc":"2.0","id":$id,"result":$result}""")
            }
        }))
        val origin = server.url("/").toString().trimEnd('/')
        val credentials = object : RemoteCredentialStore {
            override fun load() = SavedRemoteCredentials(origin, "skm_" + "A".repeat(43), "test")
            override fun lastServerOrigin() = origin
            override fun save(creds: SavedRemoteCredentials) = Unit
            override fun clearTokenOnly() = Unit
        }
        val backend = RemoteDesktopBackend(
            OkHttpClient(), credentials, scope, "test-build", InMemoryRemoteOfflineCache(),
            formatRpcError = { if (it == "session.workspace_in_use") "Recover files on desktop" else null },
        )
        try {
            backend.startIfPaired()
            withTimeout(8_000L) {
                while (backend.state.value.permissionMode != PermissionMode.PLAN || backend.state.value.content == null) delay(20)
            }
            backend.selectSession("b")
            assertEquals(null, backend.state.value.permissionMode)
            assertEquals("turn_b", backend.state.value.content?.turns?.single()?.turn?.id)
            assertEquals(true, backend.sendMessage("wait", expectedSessionId = "b").isFailure)
            backend.selectSession("b")
            withTimeout(8_000L) {
                while (backend.state.value.permissionMode != PermissionMode.ASK) delay(20)
            }
            assertEquals(listOf(PermissionMode.PLAN, PermissionMode.ASK), backend.state.value.allowedModes)
            assertEquals(PermissionMode.ASK, backend.state.value.remotePlanMode)
            assertEquals(true, backend.setPermissionMode(PermissionMode.AUTO_REVIEW).isFailure)
            assertEquals(2, subscriptions.get())
            val inspected = backend.prepareDeleteSession("a").getOrThrow()!!
            assertEquals(312L, inspected.bytes)
            assertEquals(true, inspected.requiresDesktop)
            assertEquals(null, backend.prepareDeleteSession("b").getOrThrow())
            assertEquals("Recover files on desktop", backend.deleteSession("b").exceptionOrNull()?.message)
            assertEquals("Recover files on desktop", backend.state.value.bannerError)
            assertEquals("b", backend.state.value.activeSessionId)
            assertEquals("turn_b", backend.state.value.content?.turns?.single()?.turn?.id)
        } finally {
            backend.disconnect(clearToken = false)
            delay(40)
            scope.cancel()
            server.shutdown()
        }
    }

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
                        """{"actions":$REMOTE_TEST_ACTIONS,"sessions":[$session,${session.replace("ses_active", "ses_gone")}]}"""
                    }
                    "permission/getMode" -> """{"mode":"workspace_auto","allowedModes":["plan","ask","workspace_auto","auto_review"],"planMode":"workspace_auto"}"""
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
            assertEquals(null, backend.state.value.permissionMode)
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
