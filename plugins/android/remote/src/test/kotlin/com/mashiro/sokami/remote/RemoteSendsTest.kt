package com.mashiro.sokami.remote

import com.mashiro.sokami.core.ChatAttachment
import com.mashiro.sokami.core.FirstTurnSettings
import com.mashiro.sokami.core.ModelProtocol
import com.mashiro.sokami.core.PermissionMode
import com.mashiro.sokami.core.QueueMode
import com.mashiro.sokami.core.ReasoningLevel
import com.mashiro.sokami.core.RemoteAttachment
import com.mashiro.sokami.core.RemoteSendTarget
import com.mashiro.sokami.core.SendUnconfirmed
import com.mashiro.sokami.core.SessionDraft
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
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
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.util.UUID
import java.util.concurrent.CopyOnWriteArrayList

class RemoteSendsTest {
    @get:Rule val directory = TemporaryFolder()
    private fun json(text: String) = Json.parseToJsonElement(text).jsonObject
    private val target = RemoteSendTarget("https://test.invalid", null, "project")
    private val first = FirstTurnSettings("model", ReasoningLevel.HIGH, PermissionMode.ASK, ModelProtocol.OPENAI_RESPONSES)
    private val message = SessionDraft("private instructions")
    private fun id(p: JsonObject) = UUID.fromString(p.getValue("operationId").jsonPrimitive.content).toString()
    private fun receipt(p: JsonObject, status: String) =
        json("""{"receipt":{"operationId":"${id(p)}","sessionId":"session","status":"$status","turnId":"turn"}}""")

    @Test
    fun aLostFirstResponseReusesTheOriginalUploadAndIdAcrossRestartWithoutCopyingDraftContent() = runBlocking {
        var uploads = 0
        val sends = mutableListOf<JsonObject>()
        val file = ChatAttachment("user-id", "private.txt", "text/plain", "YWJj", 3)
        val draft = message.copy(attachments = listOf(file))
        suspend fun attempt() = RemoteSends(directory.root).submit(target, draft, first, { null }, { items ->
            uploads++
            val ref = json("""{"resourceId":"res1","kind":"file","filename":"private.txt","mimeType":"text/plain","sizeBytes":3}""")
            listOf(items.single().copy(remote = RemoteAttachment(target.origin, "new:project", ref)))
        }) { method, params ->
            when (method) {
                "session/getSendReceipt" -> json("""{"receipt":null}""")
                "session/start" -> {
                    sends.add(params)
                    if (sends.size == 1) throw RemoteRpcException(null, "lost")
                    json("""{"session":{"id":"session"},"turnId":"turn"}""")
                }
                else -> error("Unexpected RPC $method")
            }
        }
        assertTrue(runCatching { attempt() }.exceptionOrNull() is SendUnconfirmed)
        val saved = directory.root.listFiles()!!.single().readText()
        assertFalse(saved.contains("private"))
        assertFalse(saved.contains("YWJj"))
        assertEquals("session", attempt().sessionId)
        assertEquals(1, uploads)
        assertEquals(sends.first(), sends.last())
        assertEquals("ask", sends.first().getValue("mode").jsonPrimitive.content)
        assertEquals("openai-responses", sends.first().getValue("protocol").jsonPrimitive.content)
        assertEquals("project", sends.first().getValue("projectId").jsonPrimitive.content)
        RemoteSends(directory.root).forget(target, draft)
        assertTrue(directory.root.listFiles()!!.isEmpty())
    }

    @Test
    fun pendingRecoveryIsBoundedAndNeitherMutatesOtherHostsNorIssuesAnotherSend() = runBlocking {
        val delays = mutableListOf<Long>()
        val sends = RemoteSends(directory.root) { delays.add(it) }
        val delivered = mutableListOf<String>()
        val failed = runCatching {
            sends.submit(target, message, first, { null }, { it }) { method, params ->
                if (method == "session/getSendReceipt") return@submit receipt(params, "pending")
                delivered.add(id(params))
                throw RemoteRpcException(null, "lost")
            }
        }
        assertTrue(failed.exceptionOrNull() is SendUnconfirmed)
        assertEquals(listOf(120L, 350L, 850L), delays)
        assertEquals(null, sends.recover(target.copy(origin = "http://other.invalid"), message) { _, _ -> error("Wrong Host") })
        assertEquals(null, sends.recover(target, message.copy(text = "new")) { _, _ -> error("Changed draft") })
        assertEquals("session", sends.recover(target, message) { method, params ->
            assertEquals("session/getSendReceipt", method)
            assertEquals(delivered.single(), id(params))
            receipt(params, "succeeded")
        })
    }

    @Test
    fun aMissingReceiptCannotMintANewIdAfterTheQueueOrModelChanges() = runBlocking {
        val journal = RemoteSends(directory.root)
        val ids = mutableListOf<String>()
        suspend fun attempt(settings: FirstTurnSettings?, mode: QueueMode?) {
            val scope = if (settings == null) target.copy(sessionId = "session", projectId = null) else target
            val result = runCatching {
                journal.submit(scope, message, settings, { mode }, { it }) { method, params ->
                    if (method == "session/getSendReceipt") return@submit json("""{"receipt":null}""")
                    ids.add(id(params))
                    if (method == "turn/enqueue") throw RemoteRpcException(-32000, "raced", "session.operation_conflict")
                    throw RemoteRpcException(null, "lost")
                }
            }
            assertTrue(result.exceptionOrNull() is SendUnconfirmed)
        }
        attempt(null, null)
        attempt(null, QueueMode.QUEUE)
        attempt(null, null)
        assertEquals(1, ids.distinct().size)
        attempt(first, null)
        attempt(first.copy(modelId = "another"), null)
        assertEquals(ids[3], ids[4])
        assertEquals(2, ids.distinct().size)
    }

    @Test
    fun firstSendSurvivesClosingTheActualSocketBeforeTheReply() = runBlocking {
        val server = MockWebServer()
        val http = OkHttpClient()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        val sent = CopyOnWriteArrayList<String>()
        val checked = CopyOnWriteArrayList<String>()
        val closed = CompletableDeferred<Unit>()
        val sockets = mutableListOf<SokamiRemoteSocketClient>()
        server.start()
        val origin = server.url("/").toString().trimEnd('/')
        val destination = target.copy(origin = origin)
        suspend fun connect(): SokamiRemoteSocketClient {
            val ready = CompletableDeferred<Unit>()
            server.enqueue(MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
                override fun onMessage(webSocket: WebSocket, text: String) {
                    val request = json(text)
                    val requestId = request["id"] ?: return
                    val params = request.getValue("params").jsonObject
                    val result = when (request["method"]?.jsonPrimitive?.content) {
                        "initialize" -> """{"host":{"version":"test"},"plugins":["sessions"]}"""
                        "session/start" -> {
                            sent.add(id(params))
                            webSocket.close(1001, "Dropped after acceptance")
                            return
                        }
                        "session/getSendReceipt" -> {
                            checked.add(id(params))
                            if (id(params) in sent) receipt(params, "succeeded").toString() else """{"receipt":null}"""
                        }
                        else -> return
                    }
                    webSocket.send("""{"jsonrpc":"2.0","id":$requestId,"result":$result}""")
                }

                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                    webSocket.close(1000, null)
                }

                override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                    closed.complete(Unit)
                }
            }))
            val client = SokamiRemoteSocketClient(
                appVersion = "test", serverOrigin = origin, token = "skm_" + "A".repeat(43), deviceName = "test",
                httpClient = http, pairApi = RemotePairApi(http), scope = scope,
                onConnected = { ready.complete(Unit) }, onNotification = { _, _ -> },
                reconnectBaseMs = 60_000L, reconnectMaxMs = 60_000L,
            )
            sockets.add(client)
            client.start()
            withTimeout(5_000L) { ready.await() }
            return client
        }

        try {
            val firstSocket = connect()
            val delivery = runCatching {
                RemoteSends(directory.root).submit(destination, message, first, { null }, { it }) { name, params ->
                    firstSocket.request(name, params, timeoutMs = 3_000L)
                }
            }
            assertTrue(delivery.exceptionOrNull() is SendUnconfirmed)
            withTimeout(5_000L) { closed.await() }
            firstSocket.dispose()
            val secondSocket = connect()
            val recovered = RemoteSends(directory.root).submit(destination, message, first, { null }, { error("must not upload twice") }) { name, params ->
                secondSocket.request(name, params, timeoutMs = 3_000L)
            }
            assertEquals("session", recovered.sessionId)
            assertEquals(1, sent.size)
            assertEquals(sent, checked)
        } finally {
            sockets.forEach { it.dispose() }
            scope.cancel()
            http.dispatcher.executorService.shutdown()
            http.connectionPool.evictAll()
            server.shutdown()
        }
    }

    @Test
    fun incompleteRepliesKeepTheDraftOperationAndCanRecoverAcrossRestart() = runBlocking {
        val existing = target.copy(sessionId = "session", projectId = null)
        val responses = listOf(
            "session/start" to """{"session":{"id":"session"}}""",
            "turn/start" to "{}",
            "turn/start" to """{"turnId":17}""",
            "turn/enqueue" to """{"message":{"id":"queued","sessionId":"other"}}""",
        )
        for ((method, invalid) in responses) {
            val scope = if (method == "session/start") target else existing
            val settings = if (scope == target) first else null
            val mode = if (method == "turn/enqueue") QueueMode.QUEUE else null
            var operation = ""
            val sent = runCatching {
                RemoteSends(directory.root).submit(scope, message, settings, { mode }, { it }) { name, params ->
                    if (name == "session/getSendReceipt") return@submit json("""{"receipt":null}""")
                    assertEquals(method, name)
                    operation = id(params)
                    json(invalid)
                }
            }
            assertTrue(method, sent.exceptionOrNull() is SendUnconfirmed)
            val resumed = RemoteSends(directory.root)
            val incomplete = runCatching {
                resumed.recover(scope, message) { _, params ->
                    json("""{"receipt":{"operationId":"${id(params)}","sessionId":"session","status":"succeeded"}}""")
                }
            }
            assertTrue(incomplete.exceptionOrNull() is SendUnconfirmed)
            assertEquals("session", resumed.recover(scope, message) { _, params ->
                assertEquals(operation, id(params))
                if (mode == null) receipt(params, "succeeded")
                else json("""{"receipt":{"operationId":"$operation","sessionId":"session","status":"succeeded","messageId":"queued"}}""")
            })
            resumed.forget(scope, message)
        }
    }

    @Test
    fun aRejectedRetryDoesNotEraseAnEarlierUnconfirmedSend() = runBlocking {
        val journal = RemoteSends(directory.root)
        val ids = mutableListOf<String>()
        repeat(3) {
            val attempt = runCatching {
                journal.submit(target, message, first, { null }, { it }) { method, params ->
                    if (method == "session/getSendReceipt") return@submit json("""{"receipt":null}""")
                    ids += id(params)
                    if (ids.size == 2) throw RemoteRpcException(-32000, "temporarily unavailable")
                    throw RemoteRpcException(null, "lost")
                }
            }
            assertTrue(attempt.isFailure)
        }
        assertEquals(3, ids.size)
        assertEquals(1, ids.distinct().size)
    }

    @Test
    fun incompleteAttachmentStagingNeverDispatchesPartialInput() = runBlocking {
        val file = ChatAttachment("id", "note.txt", "text/plain", "YWJj", 3)
        var requests = 0
        val result = runCatching {
            RemoteSends(directory.root).submit(target, message.copy(attachments = listOf(file)), first, { null }, { emptyList() }) { _, _ ->
                requests++
                json("""{"session":{"id":"session"},"turnId":"turn"}""")
            }
        }
        assertTrue(result.isFailure)
        assertEquals(0, requests)
        assertTrue(directory.root.listFiles()!!.isEmpty())
    }

    @Test
    fun interruptedQueueSubmissionCanStartANewAttempt() = runBlocking {
        val existing = target.copy(sessionId = "session", projectId = null)
        val sends = RemoteSends(directory.root)
        val ids = mutableSetOf<String>()
        suspend fun attempt() = sends.submit(existing, message, null, { QueueMode.QUEUE }, { it }) { method, params ->
            if (method == "session/getSendReceipt") return@submit receipt(params, "interrupted")
            assertEquals("turn/enqueue", method)
            assertTrue(ids.add(id(params)))
            if (ids.size == 1) throw RemoteRpcException(null, "lost")
            json("""{"message":{"id":"queued","sessionId":"session"}}""")
        }
        assertTrue(runCatching { attempt() }.isFailure)
        assertEquals("session", attempt().sessionId)
        assertEquals(2, ids.size)
    }
}
