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
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.util.UUID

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
        assertFalse(sends.recover(target.copy(origin = "http://other.invalid"), message) { _, _ -> error("Wrong Host") })
        assertFalse(sends.recover(target, message.copy(text = "new")) { _, _ -> error("Changed draft") })
        assertTrue(sends.recover(target, message) { method, params ->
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
    fun interruptedQueueSubmissionCanStartANewAttempt() = runBlocking {
        val existing = target.copy(sessionId = "session", projectId = null)
        val sends = RemoteSends(directory.root)
        val ids = mutableSetOf<String>()
        suspend fun attempt() = sends.submit(existing, message, null, { QueueMode.QUEUE }, { it }) { method, params ->
            if (method == "session/getSendReceipt") return@submit receipt(params, "interrupted")
            assertEquals("turn/enqueue", method)
            assertTrue(ids.add(id(params)))
            if (ids.size == 1) throw RemoteRpcException(null, "lost")
            json("""{"message":{"id":"queued"}}""")
        }
        assertTrue(runCatching { attempt() }.isFailure)
        assertEquals("session", attempt().sessionId)
        assertEquals(2, ids.size)
    }
}
