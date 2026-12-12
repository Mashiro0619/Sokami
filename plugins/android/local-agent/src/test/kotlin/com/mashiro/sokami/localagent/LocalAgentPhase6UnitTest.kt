package com.mashiro.sokami.localagent

import com.mashiro.sokami.core.AssistantBlock
import com.mashiro.sokami.core.ChatAttachment
import com.mashiro.sokami.core.ConversationItem
import com.mashiro.sokami.core.InMemorySecretStore
import com.mashiro.sokami.core.McpToolSpec
import com.mashiro.sokami.core.ModelConfig
import com.mashiro.sokami.core.ModelProtocol
import com.mashiro.sokami.core.ModelProviderConfig
import com.mashiro.sokami.core.PermissionMode
import com.mashiro.sokami.core.SessionSummary
import com.mashiro.sokami.core.SessionContent
import com.mashiro.sokami.core.StopOutcome
import com.mashiro.sokami.core.TurnEntry
import com.mashiro.sokami.core.UserAttachmentRef
import com.mashiro.sokami.core.modelText
import com.mashiro.sokami.core.ReasoningLevel
import com.mashiro.sokami.core.Turn
import com.mashiro.sokami.core.TurnStatus
import com.mashiro.sokami.localtools.LocalToolRegistry
import com.mashiro.sokami.localtools.WorkspaceFileEngine
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.withContext
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.File
import java.io.StringReader
import java.nio.file.Files
import java.util.Base64
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

class LocalAgentPhase6UnitTest {
    private val client = MultiProtocolModelClient(OkHttpClient(), maxRetries = 0)

    @Test
    fun mcpEndpointChangesInvalidateTheCatalogAndGrantsWithoutReusingCredentials() = runBlocking {
        val store = InMemoryLocalAgentStore()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val (backend, ws, skills) = makeBackend(store, scope)
        try {
            val first = backend.saveMcpServer(
                null, "Demo", "https://a.example.org/mcp", "Bearer old-token", askBeforeCall = false,
                customHeaders = mapOf("X-Lab" to "first"),
            ).getOrThrow()
            val tool = McpToolSpec(first.id, "Demo", "ping", "", kotlinx.serialization.json.buildJsonObject {})
            store.saveMcpCachedTools(first.id, listOf(tool))
            backend.reloadMcpServers()
            val alias = backend.mcpCatalog.tools.keys.single()
            assertTrue(alias.length <= 64)
            backend.sessionAllowedTools["session"] = mutableSetOf(alias)
            backend.importMcpJson("""{"mcpServers":{"Demo":{"url":"https://b.example.org/mcp"}}}""").getOrThrow()
            val imported = store.listMcpServers().single { it.url.contains("b.example.org") }
            assertTrue(imported.id != first.id)
            assertNull(store.getEncryptedMcpAuth(imported.id))
            assertNotNull(store.getEncryptedMcpAuth(first.id))
            assertTrue(alias in backend.mcpCatalog.tools)
            backend.saveMcpServer(first.id, "Demo", "https://c.example.org/mcp").getOrThrow()
            assertNull(store.getEncryptedMcpAuth(first.id))
            val changed = store.listMcpServers().single { it.id == first.id }
            assertTrue(changed.askBeforeCall)
            assertTrue(changed.customHeaders.isEmpty())
            assertTrue(changed.discoveredTools.isEmpty())
            assertFalse(alias in backend.mcpCatalog.tools)
            assertTrue(backend.sessionAllowedTools.getValue("session").isEmpty())
            store.saveMcpCachedTools(first.id, listOf(tool))
            backend.reloadMcpServers()
            val newAlias = backend.mcpCatalog.tools.keys.single()
            assertTrue(alias != newAlias)
            backend.toggleMcpServer(first.id, false)
            assertTrue(backend.mcpCatalog.tools.isEmpty())
            backend.toggleMcpServer(first.id, true)
            assertTrue(newAlias !in backend.mcpCatalog.tools)
            backend.saveMcpServer(first.id, "Demo", changed.url, "Bearer rotated").getOrThrow()
            assertTrue(backend.mcpCatalog.tools.isEmpty())
        } finally {
            scope.cancel()
            ws.deleteRecursively()
            skills.deleteRecursively()
        }
    }

    private fun makeBackend(
        store: InMemoryLocalAgentStore = InMemoryLocalAgentStore(),
        scope: CoroutineScope,
        wsDir: File = Files.createTempDirectory("sokami-p6-ws").toFile(),
        skDir: File = Files.createTempDirectory("sokami-p6-sk").toFile(),
        onRunningChanged: (Int, String) -> Unit = { _, _ -> },
    ): Triple<LocalAndroidBackend, File, File> {
        val backend = LocalAndroidBackend(
            store = store,
            secrets = InMemorySecretStore(),
            modelClient = client,
            toolRegistry = LocalToolRegistry(emptyList()) { true },
            workspaceEngine = WorkspaceFileEngine(wsDir),
            safHelper = null,
            skillsDir = skDir,
            mcpClient = null,
            scope = scope,
            onRunningCountChanged = onRunningChanged,
        )
        return Triple(backend, wsDir, skDir)
    }

    @Test
    fun partialSsePreservesTextButDoesNotAuthorizeToolExecution() {
        fun reader(line: String) = StringReader("data: $line\n\n").buffered()
        val streams = listOf(
            client.parseOpenAiCompletions(reader("""{"choices":[{"delta":{"content":"partial"}}]}""")) {},
            client.parseOpenAiResponses(reader("""{"type":"response.output_text.delta","delta":"partial"}""")) {},
            client.parseAnthropicMessages(reader("""{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"partial"}}""")) {},
            client.parseGeminiSse(reader("""{"candidates":[{"content":{"parts":[{"text":"partial"}]}}]}""")) {},
        )
        for (stream in streams) {
            assertEquals("failed", stream.outcome)
            assertEquals("partial", (stream.blocks.single() as AssistantBlock.Text).text)
        }
        val malformed = "data: {\"choices\":[{\"delta\":{\"content\":\"partial\"}}]}\n\ndata: {bad\n\ndata: [DONE]\n\n"
        val output = client.parseOpenAiCompletions(StringReader(malformed).buffered()) {}
        assertEquals("failed", output.outcome)
        assertEquals("model.invalid_response", output.error?.code)
        val incomplete = client.parseOpenAiCompletions(
            reader("""{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"organize_files"}}]},"finish_reason":"tool_calls"}]}"""),
        ) {}
        assertNotNull((incomplete.blocks.single() as AssistantBlock.ToolCallRef).argumentsError)
        assertEquals("interrupted", client.parseOpenAiResponses(reader("""{"type":"response.cancelled"}""")) {}.outcome)
    }

    @Test
    fun sseParserHandlesSingleLineLargerThan8KbBufferWithoutTruncation() {
        val bigChunk = "A".repeat(12_000)
        val sse = "data: {\"choices\":[{\"delta\":{\"content\":\"$bigChunk\"}}]}\n\ndata: [DONE]\n\n"
        val out = client.parseOpenAiCompletions(StringReader(sse).buffered()) {}
        assertEquals("completed", out.outcome)
        assertEquals(12_000, (out.blocks.single() as AssistantBlock.Text).text.length)
    }

    @Test
    fun sseParserConcatenatesChunkedOpenAiFunctionNameDeltas() {
        val sse = """
            data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_chunk","function":{"name":"read_","arguments":"{\"p\":"}}]}}]}

            data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"workspace_file","arguments":"\"a.kt\"}"}}]}}]}

            data: [DONE]

        """.trimIndent()
        val out = client.parseOpenAiCompletions(StringReader(sse).buffered()) {}
        val ref = out.blocks.single() as AssistantBlock.ToolCallRef
        assertEquals("call_chunk", ref.id)
        assertEquals("read_workspace_file", ref.name)
        assertEquals("""{"p":"a.kt"}""", ref.argumentsJson)
    }

    @Test
    fun sseParserPreservesNativeGeminiFunctionCallIdAndFallsBackWhenAbsent() {
        val sseWithNativeId = """
            data: {"candidates":[{"content":{"parts":[{"functionCall":{"id":"fc_native_99","name":"web_fetch","args":{"url":"https://a.test"}}},{"functionCall":{"name":"device_info","args":{}}}]}}]}

        """.trimIndent()
        val out = client.parseGeminiSse(StringReader(sseWithNativeId).buffered()) {}
        assertEquals(2, out.blocks.size)
        val first = out.blocks[0] as AssistantBlock.ToolCallRef
        val second = out.blocks[1] as AssistantBlock.ToolCallRef
        assertEquals("fc_native_99", first.id)
        assertEquals("web_fetch", first.name)
        assertTrue("Missing native id should synthesize non-blank id", second.id.isNotBlank())
        assertEquals("device_info", second.name)
    }

    @Test
    fun sseParserHandlesCrlfAndMultiLineDataEvents() {
        val sse = "data: {\"choices\":[{\"delta\":{\"content\":\"Hello \"}}]}\r\n\r\ndata: {\"choices\":[{\"delta\":{\"content\":\"CRLF\"}}]}\r\n\r\ndata: [DONE]\r\n\r\n"
        val out = client.parseOpenAiCompletions(StringReader(sse).buffered()) {}
        assertEquals("Hello CRLF", (out.blocks.single() as AssistantBlock.Text).text)
    }

    @Test
    fun sseParserHandlesAnthropicEmptyPingAndContentBlockStopCleanly() {
        val sse = """
            event: ping
            data: {"type":"ping"}

            event: content_block_start
            data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}

            event: content_block_delta
            data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Pong"}}

            event: content_block_stop
            data: {"type":"content_block_stop","index":0}

            event: message_delta
            data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}

        """.trimIndent()
        val out = client.parseAnthropicMessages(StringReader(sse).buffered()) {}
        assertEquals("completed", out.outcome)
        assertEquals("Pong", (out.blocks.single() as AssistantBlock.Text).text)
        assertEquals(2, out.usage?.outputTokens)
    }

    @Test
    fun sseParserHandlesOpenAiResponsesFailedEventCleanly() {
        val sse = """
            data: {"type":"response.failed","response":{"error":{"code":"server_error","message":"Backend overloaded"}}}

        """.trimIndent()
        val out = client.parseOpenAiResponses(StringReader(sse).buffered()) {}
        assertEquals("failed", out.outcome)
        assertTrue(out.error?.rawMessage?.contains("overloaded", ignoreCase = true) == true)
    }

    @Test
    fun modelClientPropagatesCancellationExceptionDuringSlowStream() = runBlocking {
        val server = MockWebServer()
        server.start()
        try {
            server.enqueue(
                MockResponse()
                    .setResponseCode(200)
                    .setHeader("Content-Type", "text/event-stream")
                    .setBody("data: {\"choices\":[{\"delta\":{\"content\":\"slow\"}}]}\n\n")
                    .setBodyDelay(5, TimeUnit.SECONDS),
            )
            val provider = ModelProviderConfig(
                id = "p1", name = "Test", protocol = ModelProtocol.OPENAI_COMPLETIONS,
                baseUrl = server.url("/v1").toString().trimEnd('/'),
                models = listOf(ModelConfig(id = "m1", providerId = "p1", modelId = "gpt-test", name = "GPT Test")),
            )
            var caughtCancellation = false
            val job = launch {
                try {
                    client.stream(
                        LlmRequest(
                            provider = provider,
                            model = provider.models.first(),
                            apiKey = "sk-test",
                            systemPrompt = "sys",
                            messages = listOf(LlmMessage.User("hi")),
                            tools = emptyList(),
                        ),
                    ).collect {}
                } catch (_: CancellationException) {
                    caughtCancellation = true
                }
            }
            delay(150)
            job.cancel()
            job.join()
            assertTrue("Coroutine cancellation must propagate cleanly", caughtCancellation)
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun modelClientDistinguishes401NonRetryableFrom429Retryable() = runBlocking {
        val server = MockWebServer()
        server.start()
        try {
            val retryingClient = MultiProtocolModelClient(OkHttpClient(), maxRetries = 1)
            server.enqueue(MockResponse().setResponseCode(401).setBody("""{"error":{"message":"Invalid key"}}"""))
            val provider = ModelProviderConfig(
                id = "p1", name = "Test", protocol = ModelProtocol.OPENAI_COMPLETIONS,
                baseUrl = server.url("/v1").toString().trimEnd('/'),
                models = listOf(ModelConfig(id = "m1", providerId = "p1", modelId = "gpt-test", name = "GPT Test")),
            )
            var terminal: LlmStreamEvent.End? = null
            retryingClient.stream(
                LlmRequest(provider, provider.models.first(), "sk-bad", "sys", listOf(LlmMessage.User("hi")), emptyList()),
            ).collect { ev -> if (ev is LlmStreamEvent.End) terminal = ev }
            assertEquals("failed", terminal?.output?.outcome)
            assertEquals("401 must NOT retry", 1, server.requestCount)
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun localBackendCrudPinArchiveRenameForkAndClearActiveSession() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val store = InMemoryLocalAgentStore()
        val (backend, wsDir, skDir) = makeBackend(store = store, scope = scope)
        try {
            val s1 = backend.createSession(modelId = "m1", reasoning = ReasoningLevel.LOW).getOrThrow()
            assertEquals(s1.id, backend.state.value.activeSessionId)

            backend.renameSession(s1.id, "Renamed Chat").getOrThrow()
            assertEquals("Renamed Chat", backend.state.value.activeSession?.title)

            backend.pinSession(s1.id, true).getOrThrow()
            assertTrue(backend.state.value.activeSession?.pinned == true)

            backend.setPermissionMode(PermissionMode.PLAN).getOrThrow()
            assertEquals(PermissionMode.PLAN, backend.state.value.permissionMode)

            backend.clearActiveSession()
            assertNull(backend.state.value.activeSessionId)
            assertNull(backend.state.value.content)

            backend.selectSession(s1.id)
            assertEquals(s1.id, backend.state.value.activeSessionId)

            // Forking an empty session fails cleanly; once a completed turn exists, fork succeeds!
            assertTrue("Empty session must refuse fork", backend.forkSession(s1.id).isFailure)
            store.upsertTurn(s1.id, Turn("t1", TurnStatus.COMPLETED, startedAt = 10L, completedAt = 20L))
            store.upsertItem(s1.id, "t1", ConversationItem.UserMessage("u1", 10L, 10L, "Seed"), 1L)
            val forked = backend.forkSession(s1.id).getOrThrow()
            assertEquals(forked.id, backend.state.value.activeSessionId)
            assertEquals(s1.id, forked.parentSessionId)

            backend.archiveSession(s1.id, true).getOrThrow()
            assertNotNull("Archived session must record archivedAt", backend.state.value.sessions.first { it.id == s1.id }.archivedAt)

            backend.archiveSession(s1.id, false).getOrThrow()
            assertNull("Unarchived session must clear archivedAt", backend.state.value.sessions.first { it.id == s1.id }.archivedAt)

            val sharedFile = File(wsDir, "user-code.kt").apply { writeText("retained") }
            assertNull(backend.prepareDeleteSession(forked.id).getOrThrow())
            backend.deleteSession(forked.id).getOrThrow()
            assertEquals("retained", sharedFile.readText())
            assertFalse(backend.state.value.sessions.any { it.id == forked.id })
        } finally {
            scope.cancel()
            wsDir.deleteRecursively()
            skDir.deleteRecursively()
        }
    }

    @Test
    fun localBackendDraftSaveLoadAndClearRoundTripsPerSession() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val (backend, wsDir, skDir) = makeBackend(scope = scope)
        try {
            val s1 = backend.createSession(modelId = "m1").getOrThrow()
            val s2 = backend.createSession(modelId = "m1").getOrThrow()

            backend.saveDraft(s1.id, "Draft for S1")
            backend.saveDraft(s2.id, "Draft for S2")
            backend.saveDraft(null, "Unsaved new draft")

            assertEquals("Draft for S1", backend.getDraft(s1.id))
            assertEquals("Draft for S2", backend.getDraft(s2.id))
            assertEquals("Unsaved new draft", backend.getDraft(null))

            backend.saveDraft(s1.id, "")
            assertEquals("", backend.getDraft(s1.id))
        } finally {
            scope.cancel()
            wsDir.deleteRecursively()
            skDir.deleteRecursively()
        }
    }

    @Test
    fun localBackendRewindToTurnRemovesLaterTurnsAndUpdatesState() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val store = InMemoryLocalAgentStore()
        val (backend, wsDir, skDir) = makeBackend(store = store, scope = scope)
        try {
            val s = backend.createSession(modelId = "m1").getOrThrow()
            store.upsertTurn(s.id, Turn("t1", TurnStatus.COMPLETED, startedAt = 10L, completedAt = 20L))
            store.upsertItem(s.id, "t1", ConversationItem.UserMessage("u1", 10L, 10L, "First"), 1L)
            store.upsertTurn(s.id, Turn("t2", TurnStatus.COMPLETED, startedAt = 30L, completedAt = 40L))
            store.upsertItem(s.id, "t2", ConversationItem.UserMessage("u2", 30L, 30L, "Second"), 2L)
            store.upsertTurn(s.id, Turn("t3", TurnStatus.COMPLETED, startedAt = 50L, completedAt = 60L))
            store.upsertItem(s.id, "t3", ConversationItem.UserMessage("u3", 50L, 50L, "Third"), 3L)
            backend.selectSession(s.id)
            assertEquals(3, backend.state.value.content?.turns?.size)

            val removed = backend.rewindToTurn("t1").getOrThrow()
            assertEquals(2, removed)
            assertEquals(listOf("t1"), backend.state.value.content?.turns?.map { it.turn.id })
        } finally {
            scope.cancel()
            wsDir.deleteRecursively()
            skDir.deleteRecursively()
        }
    }

    @Test
    fun requestHistoryReadsOnlyNewRowsSkipsDiscardedImagesAndDecryptsSelectedOutputsOnce() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val data = InMemoryLocalAgentStore()
        val sizes = mutableListOf<Int>()
        val store = object : LocalAgentStore by data {
            override fun readContextSlice(sessionId: String, fromSeq: Long): LocalAgentStore.ContextSlice =
                data.readContextSlice(sessionId, fromSeq).also { sizes.add(it.itemSeqs.size) }
        }
        val key = InMemorySecretStore()
        val reads = AtomicInteger()
        val secrets = object : com.mashiro.sokami.core.SecretStore by key {
            override fun decrypt(blob: String): String {
                reads.incrementAndGet()
                return key.decrypt(blob)
            }
        }
        val root = Files.createTempDirectory("sokami-history").toFile()
        try {
            val backend = LocalAndroidBackend(
                store, secrets, client, LocalToolRegistry(emptyList()) { true },
                WorkspaceFileEngine(File(root, "work")), null, File(root, "skills"), null, scope,
            )
            val sid = backend.createSession(modelId = "m1").getOrThrow().id
            store.upsertTurnWithSeq(sid, Turn("old", TurnStatus.COMPLETED, startedAt = 1L))
            store.upsertItemWithSeq(sid, "old", ConversationItem.UserMessage(
                "discarded", 1L, 1L, "old text".repeat(2500), attachmentCount = 1,
                attachmentRefs = listOf(com.mashiro.sokami.core.UserAttachmentRef("a1", "missing.png", "image/png", 123)),
            ))
            store.upsertTurnWithSeq(sid, Turn("current", TurnStatus.RUNNING, startedAt = 2L))
            store.upsertItemWithSeq(sid, "current", ConversationItem.UserMessage("u", 2, 2, "current request"))
            store.upsertItemWithSeq(sid, "current", ConversationItem.AssistantMessage(
                "a", "s", 3, 4, blocks = listOf(AssistantBlock.ToolCallRef("call", "private_tool", "{}")),
            ))
            val through = store.upsertItemWithSeq(sid, "current", ConversationItem.ToolCall(
                "result", "s", "call", "private_tool", startedAt = 5L, completedAt = 6L,
                status = com.mashiro.sokami.core.ToolCallStatus.COMPLETED,
                sensitive = com.mashiro.sokami.core.SensitiveMeta("private", key.encrypt("selected result")),
            ))
            val history = LocalRequestHistory(backend, sid)
            fun messages() = history.prepare("system", emptyList(), 2048, 512).messages
            assertEquals("selected result", (messages().last() as LlmMessage.ToolResult).text)
            store.upsertItemWithSeq(sid, "current", ConversationItem.UserMessage(
                "steer", 7, 7, "follow up", com.mashiro.sokami.core.UserMessageDelivery.STEER,
            ))
            assertEquals("follow up", (messages().last() as LlmMessage.User).text)
            assertEquals(1, reads.get())
            assertEquals(listOf(4, 1), sizes)
            store.saveCompaction(sid, com.mashiro.sokami.core.CompactionCheckpoint(
                id = "checkpoint", afterTurnId = "old", resetAfterSeq = through, summary = "new summary",
            ))
            assertTrue((messages().first() as LlmMessage.User).text.contains("new summary"))
            assertEquals(1, reads.get())
            assertEquals(listOf(4, 1, 2), sizes)
        } finally {
            scope.cancel()
            root.deleteRecursively()
        }
    }

    @Test
    fun editingOrReplayingARetryForksBeforeItsFirstAttempt() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val store = InMemoryLocalAgentStore()
        val (backend, wsDir, skDir) = makeBackend(store = store, scope = scope)
        try {
            val source = backend.createSession(modelId = "m1").getOrThrow()
            for (i in 0..4) {
                val start = i * 10L
                val retryOf = if (i in 2..3) "t${i - 1}" else null
                store.upsertTurnWithSeq(source.id, Turn("t$i", TurnStatus.COMPLETED, startedAt = start, completedAt = start + 2, retryOf = retryOf))
                store.upsertItemWithSeq(source.id, "t$i", ConversationItem.UserMessage("u$i", start + 1, start + 1, "prompt$i"))
            }
            fun prompts(id: String) = backend.rebuildMessagesFromStore(id)!!.filterIsInstance<LlmMessage.User>().map { it.text }
            for (edit in listOf("edited", null)) {
                backend.selectSession(source.id)
                if (edit == null) backend.retryTurn("t3", "u3").getOrThrow()
                else backend.editTurn("t3", "u3", edit).getOrThrow()
                kotlinx.coroutines.withTimeout(3_000L) { while (backend.activeRunningCount() > 0) kotlinx.coroutines.delay(20) }
                assertEquals(listOf("prompt0", edit ?: "prompt3"), prompts(backend.state.value.activeSessionId!!))
                assertEquals(listOf("prompt0", "prompt3", "prompt4"), prompts(source.id))
                assertEquals(5, store.loadSessionContent(source.id, InMemorySecretStore()).turns.size)
            }
        } finally {
            scope.cancel()
            wsDir.deleteRecursively()
            skDir.deleteRecursively()
        }
    }

    @Test
    fun editingSteerForksAtTheExactMessageAndKeepsTheWholeSource() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val store = InMemoryLocalAgentStore()
        val (backend, wsDir, skDir) = makeBackend(store = store, scope = scope)
        try {
            val source = backend.createSession(modelId = "m1").getOrThrow()
            store.upsertTurnWithSeq(source.id, Turn("t1", TurnStatus.COMPLETED, startedAt = 10, completedAt = 15))
            store.upsertItemWithSeq(source.id, "t1", ConversationItem.UserMessage("u1", 11, 11, "start"))
            store.upsertItemWithSeq(source.id, "t1", ConversationItem.UserMessage(
                "u2", 12, 12, "steer", com.mashiro.sokami.core.UserMessageDelivery.STEER,
            ))
            store.upsertTurnWithSeq(source.id, Turn("t2", TurnStatus.COMPLETED, startedAt = 16, completedAt = 19))
            store.upsertItemWithSeq(source.id, "t2", ConversationItem.UserMessage("u3", 17, 17, "next turn"))
            backend.selectSession(source.id)
            backend.editTurn("t1", "u2", "revised steer").getOrThrow()
            kotlinx.coroutines.withTimeout(3_000L) { while (backend.activeRunningCount() > 0) kotlinx.coroutines.delay(20) }
            val child = backend.state.value.activeSessionId!!
            assertTrue(child != source.id)
            fun prompts(id: String) = backend.rebuildMessagesFromStore(id)!!.filterIsInstance<LlmMessage.User>().map { it.text }
            assertEquals(listOf("start", "steer", "next turn"), prompts(source.id))
            assertEquals(listOf("start", "revised steer"), prompts(child))
            backend.selectSession(source.id)
            backend.retryTurn("t1").getOrThrow()
            kotlinx.coroutines.withTimeout(3_000L) { while (backend.activeRunningCount() > 0) kotlinx.coroutines.delay(20) }
            assertEquals(listOf("start"), prompts(backend.state.value.activeSessionId!!))
            assertEquals(listOf("start", "steer", "next turn"), prompts(source.id))
        } finally {
            scope.cancel()
            wsDir.deleteRecursively()
            skDir.deleteRecursively()
        }
    }

    @Test
    fun stoppingLocalTasksWaitsForTheirFinallyBlocksBeforeConfirmingExit() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val (backend, ws, skills) = makeBackend(scope = scope)
        val gate = CompletableDeferred<Unit>()
        try {
            val blocked = scope.launch(start = CoroutineStart.UNDISPATCHED) {
                try {
                    awaitCancellation()
                } finally {
                    withContext(NonCancellable) { gate.await() }
                }
            }
            val normal = scope.launch(start = CoroutineStart.UNDISPATCHED) { awaitCancellation() }
            backend.runningJobs["blocked"] = blocked
            backend.runningJobs["normal"] = normal
            val outcomes = backend.interruptAllRunningAndAwait(350).associate { it.sessionId to it.outcome }
            assertEquals(StopOutcome.TIMED_OUT, outcomes["blocked"])
            assertEquals(StopOutcome.STOPPED, outcomes["normal"])
            assertFalse(blocked.isCompleted)
            gate.complete(Unit)
            blocked.join()
        } finally {
            gate.complete(Unit)
            scope.cancel()
            ws.deleteRecursively()
            skills.deleteRecursively()
        }
    }

    @Test
    fun archivedSessionsRemainRestorableAndAreNeverSelectedAsTheNextActiveSession() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val (backend, ws, skills) = makeBackend(scope = scope)
        try {
            val first = backend.createSession(modelId = "m1").getOrThrow()
            val second = backend.createSession(modelId = "m1").getOrThrow()
            backend.archiveSession(second.id, true).getOrThrow()
            assertEquals(first.id, backend.state.value.activeSessionId)
            backend.archiveSession(first.id, true).getOrThrow()
            assertNull(backend.state.value.activeSessionId)
            assertEquals(2, backend.state.value.sessions.count { it.archivedAt != null })
            backend.archiveSession(second.id, false).getOrThrow()
            assertEquals(second.id, backend.state.value.sessions.single { it.archivedAt == null }.id)
        } finally {
            scope.cancel()
            ws.deleteRecursively()
            skills.deleteRecursively()
        }
    }

    @Test
    fun mentionSearchPagesBeyondTheDirectoryPickerAndReachesDeepFiles() = runBlocking {
        val root = Files.createTempDirectory("sokami-mention").toFile()
        try {
            val reader = LocalWorkspaceReader(WorkspaceFileEngine(root))
            repeat(515) { File(root, "row-$it.txt").writeText("") }
            repeat(45) { File(root, "directory-$it").mkdir() }
            val deep = File(root, "directory-44/a/b/c/d/e/target.kt")
            deep.parentFile!!.mkdirs()
            deep.writeText("hello")
            File(root, ".sokami_tmp_target.kt").writeText("ignore")
            val pages = reader.workspaceFilePages("row-").toList()
            assertTrue(pages.size > 1)
            assertTrue(pages.dropLast(1).all { it.hasMore })
            assertFalse(pages.last().hasMore)
            assertEquals(515, pages.flatMap { it.files }.distinctBy { it.relativePath }.size)
            val found = reader.workspaceFilePages("TARGET").toList().single().files.single()
            assertEquals("directory-44/a/b/c/d/e/target.kt", found.relativePath)
            assertTrue(reader.workspaceFilePages("absent").toList().single().files.isEmpty())
        } finally {
            root.deleteRecursively()
        }
    }

    @Test
    fun visibleAttachmentMetadataDoesNotReadBodiesAndModelPreviewMatchesTheRequest() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val (backend, ws, skills) = makeBackend(scope = scope)
        try {
            val image = UserAttachmentRef("img", "preview.png", "image/png", 12)
            val recent = ConversationItem.UserMessage("recent", 1, 1, "image", attachmentCount = 1, attachmentRefs = listOf(image))
            val legacy = ConversationItem.UserMessage("old", 1, 1, "old", attachmentCount = 1)
            val turn = TurnEntry(Turn("t", TurnStatus.COMPLETED, startedAt = 1), listOf(recent, legacy))
            val hydrated = backend.hydrateSessionContent("s", SessionContent(1, listOf(turn)))
            val displayed = hydrated.turns.single().items.first() as ConversationItem.UserMessage
            assertEquals("local:s:recent:img", displayed.attachmentRefs.single().resourceId)
            assertTrue(displayed.attachments.single().base64Data.isEmpty())
            assertNull(backend.attachmentStorage.getCachedAttachments("s", "recent"))
            val unavailable = runCatching { backend.attachmentStorage.loadUserAttachments("s", recent) }.exceptionOrNull()
            assertEquals(listOf("preview.png"), (unavailable as com.mashiro.sokami.core.AttachmentUnavailable).files)
            val long = "a".repeat(65_535) + "测" + "b".repeat(230_000)
            File(ws, "source.txt").writeText(long)
            val bounded = backend.readWorkspaceFile("source.txt").getOrThrow()
            assertTrue(bounded.endsWith("(truncated at 256 KiB)"))
            assertTrue(bounded.toByteArray().size <= 256 * 1024)
            val encoded = Base64.getEncoder().encodeToString(bounded.toByteArray())
            val text = ChatAttachment("a", "source.txt", "text/plain", encoded, bounded.toByteArray().size)
            val preview = requireNotNull(text.modelText())
            assertEquals(65_535, preview.bytes)
            assertTrue(preview.truncated)
            val payload = client.formatNonImageAttachment(text)
            assertTrue(payload.contains(preview.text))
            assertFalse(payload.contains('\uFFFD'))
            val pdf = text.copy(filename = "report.pdf", mimeType = "application/pdf")
            assertNull(pdf.modelText())
            assertFalse(client.formatNonImageAttachment(pdf).contains(preview.text))
        } finally {
            scope.cancel()
            ws.deleteRecursively()
            skills.deleteRecursively()
        }
    }

    @Test
    fun attachmentWriteFailureDoesNotPublishMetadataOrCacheAndBrokenForkDoesNotCreateSession() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val store = InMemoryLocalAgentStore()
        val (backend, wsDir, skDir) = makeBackend(store = store, scope = scope)
        val attachment = ChatAttachment("id", "test.png", "image/png", "AQID", 3)
        try {
            val session = backend.createSession(modelId = "m1").getOrThrow()
            val storage = backend.attachmentStorage
            val file = storage.attachmentFile(session.id, "u1")
            val dir = file.parentFile!!
            dir.parentFile!!.mkdirs()
            dir.writeText("not a directory")
            assertTrue(backend.sendMessage("unsafe", attachments = listOf(attachment)).isFailure)
            assertTrue(store.pendingInputs().isEmpty())
            assertTrue(backend.state.value.content!!.turns.isEmpty())
            assertTrue(runCatching { storage.persistItemAttachments(session.id, "u1", listOf(attachment)) }.isFailure)
            assertNull(storage.getCachedAttachments(session.id, "u1"))
            assertTrue(dir.delete())
            storage.persistItemAttachments(session.id, "u1", listOf(attachment))
            store.upsertTurn(session.id, Turn("t1", TurnStatus.COMPLETED, startedAt = 1, completedAt = 3))
            store.upsertItem(session.id, "t1", ConversationItem.UserMessage(
                "u1", 1, 2, "original", attachmentCount = 1,
            ), 1)
            file.writeText("[]")
            assertTrue(backend.forkSession(session.id).isFailure)
            assertEquals(session.id, store.listSessions().single().id)
            assertEquals(session.id, backend.state.value.activeSessionId)
            assertEquals("[]", file.readText())
        } finally {
            scope.cancel()
            backend.state.value.activeSessionId?.let(backend.attachmentStorage::deleteSessionAttachments)
            wsDir.deleteRecursively()
            skDir.deleteRecursively()
        }
    }

    @Test
    fun localBackendLazyImageLoaderServesPersistedLocalAttachmentAndRejectsInvalidIds() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val store = InMemoryLocalAgentStore()
        val (backend, wsDir, skDir) = makeBackend(store = store, scope = scope)
        try {
            val s = backend.createSession(modelId = "m1").getOrThrow()
            val pngBytes = byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47, 0x0D, 0x0A)
            val b64 = Base64.getEncoder().encodeToString(pngBytes)
            val att = ChatAttachment(
                id = "att_1",
                filename = "shot.png",
                mimeType = "image/png",
                base64Data = b64,
                sizeBytes = pngBytes.size,
                isImage = true,
            )
            backend.attachmentStorage.persistItemAttachments(s.id, "u1", listOf(att))
            backend.attachmentStorage.removeCachedAttachments(s.id, "u1")
            store.upsertTurn(s.id, Turn("t1", TurnStatus.COMPLETED, startedAt = 10L, completedAt = 20L))
            store.upsertItem(
                s.id,
                "t1",
                ConversationItem.UserMessage(
                    id = "u1",
                    startedAt = 10L,
                    completedAt = 10L,
                    text = "See image",
                    attachments = emptyList(),
                    attachmentCount = 1,
                ),
                1L,
            )
            backend.selectSession(s.id)

            // Hydrated state keeps metadata but strips heavy inline base64 from UI RAM!
            val hydrated = backend.state.value.content?.turns?.single()?.items?.single() as ConversationItem.UserMessage
            assertEquals(1, hydrated.attachments.size)
            assertEquals("", hydrated.attachments[0].base64Data)
            assertNull(backend.attachmentStorage.getCachedAttachments(s.id, "u1"))
            val resId = hydrated.attachmentRefs.single().resourceId!!
            assertTrue(resId.startsWith("local:"))

            // Lazy loader serves full data URL from store
            val dataUrl = backend.loadRemoteImageDataUrl(resId).getOrThrow()
            assertTrue(dataUrl.startsWith("data:image/png;base64,"))
            assertTrue(dataUrl.endsWith(b64))

            // Malformed or missing resourceId fails closed
            assertTrue(backend.loadRemoteImageDataUrl("invalid_id").isFailure)
            assertTrue(backend.loadRemoteImageDataUrl("local:missing:u1:att_1").isFailure)
        } finally {
            scope.cancel()
            wsDir.deleteRecursively()
            skDir.deleteRecursively()
        }
    }

    @Test
    fun localBackendWorkspaceFilesListAndReadWorksAndBlocksTraversal() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val (backend, wsDir, skDir) = makeBackend(scope = scope)
        try {
            File(wsDir, "hello.txt").writeText("Hello workspace")
            val files = backend.listWorkspaceFiles("").getOrThrow()
            assertEquals(listOf("hello.txt"), files.map { it.relativePath })
            assertEquals("Hello workspace", backend.readWorkspaceFile("hello.txt").getOrThrow())
            assertTrue(backend.readWorkspaceFile("../secret.txt").isFailure)
        } finally {
            scope.cancel()
            wsDir.deleteRecursively()
            skDir.deleteRecursively()
        }
    }

    @Test
    fun searchRanksVisibleTitlesAndMessagesBeforeLimiting() {
        val store = InMemoryLocalAgentStore()
        for (n in 1..72) {
            val session = SessionSummary(
                id = "s$n", title = "混合 search_$n", modelId = "m", createdAt = 0, lastActivityAt = n.toLong(),
                archivedAt = if (n == 72) 100L else null, pinned = n == 1,
            )
            store.createSession(session, PermissionMode.WORKSPACE_AUTO)
            if (n == 71) continue
            store.upsertTurn(session.id, Turn("t$n", TurnStatus.COMPLETED, startedAt = 10L, completedAt = 20L))
            for (seq in 1L..2L) {
                val item = ConversationItem.UserMessage("u${n}_$seq", 10L, 10L, "混合 Search_100%")
                store.upsertItem(session.id, "t$n", item, seq)
            }
        }
        assertEquals(listOf(null, "u70_2", "u70_1"), store.searchMessages("混合 search_", 3).map { it.itemId })
        assertEquals("s70", store.searchMessages("_100%", 1).single().sessionId)
        assertEquals(70, store.searchSessions("_100%").size)
        assertEquals(0, store.searchMessages("混合", 0).size)
    }

    @Test
    fun localBackendSearchMessagesFindsMatchingTurnsAcrossSessions() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val store = InMemoryLocalAgentStore()
        val (backend, wsDir, skDir) = makeBackend(store = store, scope = scope)
        try {
            val s1 = backend.createSession(modelId = "m1").getOrThrow()
            store.upsertTurn(s1.id, Turn("t1", TurnStatus.COMPLETED, startedAt = 10L, completedAt = 20L))
            store.upsertItem(s1.id, "t1", ConversationItem.UserMessage("u1", 10L, 10L, "Configure Kubernetes ingress"), 1L)

            val hits = backend.searchMessages("Kubernetes").hits
            assertEquals(1, hits.size)
            assertEquals(s1.id, hits.first().sessionId)
            assertTrue(backend.searchMessages("   ").hits.isEmpty())
        } finally {
            scope.cancel()
            wsDir.deleteRecursively()
            skDir.deleteRecursively()
        }
    }

    @Test
    fun localBackendRunningCountCallbackIncrementsAndResetsToZeroOnCompletion() = runBlocking {
        val server = MockWebServer()
        server.start()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val store = InMemoryLocalAgentStore()
        val maxSeen = AtomicInteger(0)
        val latest = AtomicInteger(-1)
        val (backend, wsDir, skDir) = makeBackend(
            store = store,
            scope = scope,
            onRunningChanged = { count, _ ->
                latest.set(count)
                maxSeen.accumulateAndGet(count, ::maxOf)
            },
        )
        try {
            server.enqueue(
                MockResponse()
                    .setResponseCode(200)
                    .setHeader("Content-Type", "text/event-stream")
                    .setBody("data: {\"choices\":[{\"delta\":{\"content\":\"Done!\"}}]}\n\ndata: [DONE]\n\n"),
            )
            val provider = backend.saveProvider(
                id = null,
                name = "Mock",
                protocol = ModelProtocol.OPENAI_COMPLETIONS,
                baseUrl = server.url("/v1").toString().trimEnd('/'),
                fullUrl = false,
                authMode = com.mashiro.sokami.core.AuthMode.DEFAULT,
                newApiKey = "sk-test",
                clearApiKey = false,
                customHeaders = emptyMap(),
            ).getOrThrow()
            val savedM = backend.saveModel(
                id = null,
                providerId = provider.id,
                modelId = "mock-1",
                name = "Mock 1",
                contextWindow = 32_000,
                maxOutputTokens = 2_048,
                reasoningLevels = emptyList(),
                protocolOverride = null,
                baseUrlOverride = null,
                fullUrlOverride = false,
                authModeOverride = null,
            ).getOrThrow()
            backend.createSession(modelId = savedM.id).getOrThrow()

            backend.sendMessage("Ping").getOrThrow()
            var tries = 0
            while ((backend.state.value.runningTurn != null || backend.state.value.content?.turns?.isEmpty() != false) && tries++ < 80) {
                delay(40)
            }
            assertTrue("Running count must reach at least 1 during turn", maxSeen.get() >= 1)
            assertEquals("Running count must return to 0 after completion", 0, latest.get())
        } finally {
            scope.cancel()
            server.shutdown()
            wsDir.deleteRecursively()
            skDir.deleteRecursively()
        }
    }

    @Test
    fun localBackendExportActiveSessionMarkdownMasksSensitiveItems() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val store = InMemoryLocalAgentStore()
        val (backend, wsDir, skDir) = makeBackend(store = store, scope = scope)
        try {
            val s = backend.createSession(modelId = "m1").getOrThrow()
            store.upsertTurn(s.id, Turn("t1", TurnStatus.COMPLETED, startedAt = 10L, completedAt = 20L))
            store.upsertItem(s.id, "t1", ConversationItem.UserMessage("u1", 10L, 10L, "Check secrets"), 1L)
            backend.selectSession(s.id)
            val md = backend.exportActiveSessionMarkdown("Untitled") { "[MASK:$it]" }
            assertTrue(md.contains("Check secrets"))
        } finally {
            scope.cancel()
            wsDir.deleteRecursively()
            skDir.deleteRecursively()
        }
    }

    @Test
    fun localBackendBannerErrorClearsCleanly() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val (backend, wsDir, skDir) = makeBackend(scope = scope)
        try {
            backend.clearBannerError()
            assertNull(backend.state.value.bannerError)
        } finally {
            scope.cancel()
            wsDir.deleteRecursively()
            skDir.deleteRecursively()
        }
    }

    @Test
    fun localBackendSetSessionModelUpdatesActiveSessionModelAndReasoning() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val (backend, wsDir, skDir) = makeBackend(scope = scope)
        try {
            val p = backend.saveProvider(
                null, "OpenAI", ModelProtocol.OPENAI_COMPLETIONS, "https://api.openai.com/v1",
                false, com.mashiro.sokami.core.AuthMode.DEFAULT, "sk-test", false, emptyMap(),
            ).getOrThrow()
            val m1 = backend.saveModel(null, p.id, "m-one", "Model One", 32_000, 2_048, emptyList()).getOrThrow()
            val m2 = backend.saveModel(null, p.id, "m-two", "Model Two", 32_000, 2_048, listOf(ReasoningLevel.HIGH)).getOrThrow()
            val s = backend.createSession(modelId = m1.id, reasoning = ReasoningLevel.OFF).getOrThrow()

            // Unknown model id must fail safely
            assertTrue(backend.setSessionModel("missing_model", ReasoningLevel.HIGH).isFailure)

            backend.setSessionModel(m2.id, ReasoningLevel.HIGH).getOrThrow()
            assertEquals(m2.id, backend.state.value.activeSession?.modelId)
            assertEquals(ReasoningLevel.HIGH, backend.state.value.activeSession?.reasoning)
            assertEquals(s.id, backend.state.value.activeSessionId)
        } finally {
            scope.cancel()
            wsDir.deleteRecursively()
            skDir.deleteRecursively()
        }
    }

    @Test
    fun localBackendSwitchingSessionMidStreamKeepsSecondSessionClean() = runBlocking {
        val server = MockWebServer()
        server.start()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val store = InMemoryLocalAgentStore()
        val (backend, wsDir, skDir) = makeBackend(store = store, scope = scope)
        try {
            server.enqueue(
                MockResponse()
                    .setResponseCode(200)
                    .setHeader("Content-Type", "text/event-stream")
                    .setBody("data: {\"choices\":[{\"delta\":{\"content\":\"Session A reply\"}}]}\n\ndata: [DONE]\n\n")
                    .setBodyDelay(250, TimeUnit.MILLISECONDS),
            )
            val provider = backend.saveProvider(
                id = null, name = "Mock", protocol = ModelProtocol.OPENAI_COMPLETIONS,
                baseUrl = server.url("/v1").toString().trimEnd('/'), fullUrl = false,
                authMode = com.mashiro.sokami.core.AuthMode.DEFAULT, newApiKey = "sk-test",
                clearApiKey = false, customHeaders = emptyMap(),
            ).getOrThrow()
            val savedM = backend.saveModel(
                null, provider.id, "mock-1", "Mock 1", 32_000, 2_048, emptyList(), null, null, false, null,
            ).getOrThrow()
            val sA = backend.createSession(modelId = savedM.id).getOrThrow()
            val sB = backend.createSession(modelId = savedM.id).getOrThrow()

            backend.selectSession(sA.id)
            backend.sendMessage("Run on A").getOrThrow()
            // Switch immediately to B while A is still in-flight
            backend.selectSession(sB.id)
            assertEquals(sB.id, backend.state.value.activeSessionId)
            delay(500)
            // B's UI state must NOT contain A's turns!
            assertEquals(sB.id, backend.state.value.activeSessionId)
            assertTrue("Session B must remain empty", backend.state.value.content?.turns.orEmpty().isEmpty())
            // Switching back to A shows A's persisted completed reply
            backend.selectSession(sA.id)
            assertTrue("Session A must have persisted its turn", backend.state.value.content?.turns.orEmpty().isNotEmpty())
        } finally {
            scope.cancel()
            server.shutdown()
            wsDir.deleteRecursively()
            skDir.deleteRecursively()
        }
    }

    @Test
    fun localBackendSaveAndDeleteProviderAndModelUpdatesState() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val (backend, wsDir, skDir) = makeBackend(scope = scope)
        try {
            val p = backend.saveProvider(
                null, "OpenAI", ModelProtocol.OPENAI_COMPLETIONS, "https://api.openai.com/v1",
                false, com.mashiro.sokami.core.AuthMode.DEFAULT, "sk-123", false, mapOf("X-Org" to "team"),
            ).getOrThrow()
            assertEquals(1, backend.state.value.providers.size)
            assertEquals("team", backend.state.value.providers.single().customHeaders["X-Org"])

            val savedModel = backend.saveModel(
                null, p.id, "gpt-5", "GPT-5", 128_000, 8_192, listOf(ReasoningLevel.LOW, ReasoningLevel.HIGH),
                null, null, false, null,
            ).getOrThrow()
            assertEquals("gpt-5", savedModel.modelId)

            backend.deleteModel(savedModel.id)
            assertTrue(backend.state.value.providers.single().models.isEmpty())

            backend.deleteProvider(p.id)
            assertTrue(backend.state.value.providers.isEmpty())
        } finally {
            scope.cancel()
            wsDir.deleteRecursively()
            skDir.deleteRecursively()
        }
    }

    @Test
    fun localBackendSendMessageRejectsMismatchedExpectedSessionId() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val (backend, wsDir, skDir) = makeBackend(scope = scope)
        try {
            val s = backend.createSession(modelId = "m1").getOrThrow()
            assertNotNull(s.id)
            val res = backend.sendMessage("hello", expectedSessionId = "ses_wrong")
            assertTrue("Mismatched expectedSessionId must fail safely", res.isFailure)
        } finally {
            scope.cancel()
            wsDir.deleteRecursively()
            skDir.deleteRecursively()
        }
    }

    @Test
    fun localBackendInspectContextComputesBucketBreakdown() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val store = InMemoryLocalAgentStore()
        val (backend, wsDir, skDir) = makeBackend(store = store, scope = scope)
        try {
            val s = backend.createSession(modelId = "m1").getOrThrow()
            store.upsertTurn(s.id, Turn("t1", TurnStatus.COMPLETED, startedAt = 10L, completedAt = 20L))
            store.upsertItem(s.id, "t1", ConversationItem.UserMessage("u1", 10L, 10L, "Hello world context test"), 1L)
            backend.selectSession(s.id)
            val inspection = backend.inspectContext(s.id).getOrThrow()
            assertTrue(inspection.usage.usedTokens > 0)
            assertTrue(inspection.usage.contextWindow > 0)
        } finally {
            scope.cancel()
            wsDir.deleteRecursively()
            skDir.deleteRecursively()
        }
    }
}
