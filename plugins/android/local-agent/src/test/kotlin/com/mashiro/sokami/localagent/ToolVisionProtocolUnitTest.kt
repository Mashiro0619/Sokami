package com.mashiro.sokami.localagent

import com.mashiro.sokami.core.AssistantBlock
import com.mashiro.sokami.core.AuthMode
import com.mashiro.sokami.core.ConversationItem
import com.mashiro.sokami.core.InMemorySecretStore
import com.mashiro.sokami.core.ModelConfig
import com.mashiro.sokami.core.ModelProtocol
import com.mashiro.sokami.core.ModelProviderConfig
import com.mashiro.sokami.core.PermissionMode
import com.mashiro.sokami.core.RiskLevel
import com.mashiro.sokami.localtools.LocalTool
import com.mashiro.sokami.localtools.LocalToolRegistry
import com.mashiro.sokami.localtools.ToolApprovalHint
import com.mashiro.sokami.localtools.ToolExecutionContext
import com.mashiro.sokami.localtools.ToolExecutionResult
import com.mashiro.sokami.localtools.ToolImagePayload
import com.mashiro.sokami.localtools.WorkspaceFileEngine
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files

class ToolVisionProtocolUnitTest {
    private val json = Json { ignoreUnknownKeys = true }
    private val builder = ProtocolRequestBuilder(json)

    private fun makeRequest(
        protocol: ModelProtocol,
        messages: List<LlmMessage>,
        geminiToolImagesInUserPart: Boolean = false,
    ): LlmRequest {
        val model = ModelConfig(id = "m1", providerId = "p1", modelId = "vision-model", name = "Vision")
        val provider = ModelProviderConfig(
            id = "p1",
            name = "Test",
            protocol = protocol,
            baseUrl = "https://api.example.test/v1",
            models = listOf(model),
        )
        return LlmRequest(
            provider = provider,
            model = model,
            apiKey = "sk-test",
            systemPrompt = "You are a vision agent.",
            messages = messages,
            geminiToolImagesInUserPart = geminiToolImagesInUserPart,
        )
    }

    @Test
    fun protocolRequestBuilderSerializesToolResultImagesAcrossAllFourProtocols() {
        val sampleImg = ToolResultImage(
            mimeType = "image/jpeg",
            base64Data = "QUJDREVGR0hJSktMTU5PUA==",
            originalWidth = 1080,
            originalHeight = 2340,
            scaledWidth = 724,
            scaledHeight = 1568,
        )
        val messages = listOf(
            LlmMessage.User("Look at the screen and inspect both panels."),
            LlmMessage.Assistant(
                listOf(
                    AssistantBlock.ToolCallRef("call_img_1", "screen_screenshot", "{}"),
                    AssistantBlock.ToolCallRef("call_txt_2", "device_info", "{}"),
                ),
            ),
            LlmMessage.ToolResult(
                callId = "call_img_1",
                toolName = "screen_screenshot",
                text = "Captured screenshot (originalWidth=1080, originalHeight=2340, scaledWidth=724, scaledHeight=1568).",
                isError = false,
                images = listOf(sampleImg),
            ),
            LlmMessage.ToolResult(
                callId = "call_txt_2",
                toolName = "device_info",
                text = "Battery: 90%",
                isError = false,
                images = emptyList(),
            ),
        )

        // 1. Anthropic Messages: tool_result.content array with text + image(base64) block; text-only stays string.
        val anth = builder.buildRequestBody(ModelProtocol.ANTHROPIC_MESSAGES, makeRequest(ModelProtocol.ANTHROPIC_MESSAGES, messages))
        val anthMsgs = anth["messages"]!!.jsonArray
        val anthToolUserParts = anthMsgs.last().jsonObject["content"]!!.jsonArray
        assertEquals(2, anthToolUserParts.size)
        val anthImgResult = anthToolUserParts[0].jsonObject
        assertEquals("tool_result", anthImgResult["type"]!!.jsonPrimitive.content)
        val anthBlocks = anthImgResult["content"]!!.jsonArray
        assertEquals("text", anthBlocks[0].jsonObject["type"]!!.jsonPrimitive.content)
        assertEquals("image", anthBlocks[1].jsonObject["type"]!!.jsonPrimitive.content)
        val anthSource = anthBlocks[1].jsonObject["source"]!!.jsonObject
        assertEquals("base64", anthSource["type"]!!.jsonPrimitive.content)
        assertEquals("image/jpeg", anthSource["media_type"]!!.jsonPrimitive.content)
        assertEquals(sampleImg.base64Data, anthSource["data"]!!.jsonPrimitive.content)
        // Non-regression: text-only tool_result remains plain string.
        assertTrue(anthToolUserParts[1].jsonObject["content"] is JsonPrimitive)

        // 2. OpenAI Responses: function_call_output.output array with input_text + input_image; text-only stays string.
        val resp = builder.buildRequestBody(ModelProtocol.OPENAI_RESPONSES, makeRequest(ModelProtocol.OPENAI_RESPONSES, messages))
        val respItems = resp["input"]!!.jsonArray
        val respImgOut = respItems.first {
            it.jsonObject["type"]?.jsonPrimitive?.content == "function_call_output" &&
                it.jsonObject["call_id"]?.jsonPrimitive?.content == "call_img_1"
        }.jsonObject
        val respOutArr = respImgOut["output"]!!.jsonArray
        assertEquals("input_text", respOutArr[0].jsonObject["type"]!!.jsonPrimitive.content)
        assertEquals("input_image", respOutArr[1].jsonObject["type"]!!.jsonPrimitive.content)
        assertEquals(
            "data:image/jpeg;base64,${sampleImg.base64Data}",
            respOutArr[1].jsonObject["image_url"]!!.jsonPrimitive.content,
        )
        val respTxtOut = respItems.first {
            it.jsonObject["type"]?.jsonPrimitive?.content == "function_call_output" &&
                it.jsonObject["call_id"]?.jsonPrimitive?.content == "call_txt_2"
        }.jsonObject
        assertTrue(respTxtOut["output"] is JsonPrimitive)

        // 3. OpenAI Completions: emits ALL consecutive `tool` messages first, then a synthetic `user` image message.
        val comp = builder.buildRequestBody(ModelProtocol.OPENAI_COMPLETIONS, makeRequest(ModelProtocol.OPENAI_COMPLETIONS, messages))
        val compMsgs = comp["messages"]!!.jsonArray
        val roles = compMsgs.map { it.jsonObject["role"]!!.jsonPrimitive.content }
        assertEquals(listOf("system", "user", "assistant", "tool", "tool", "user"), roles)
        val syntheticUserContent = compMsgs.last().jsonObject["content"]!!.jsonArray
        assertEquals("text", syntheticUserContent[0].jsonObject["type"]!!.jsonPrimitive.content)
        assertEquals("image_url", syntheticUserContent[1].jsonObject["type"]!!.jsonPrimitive.content)
        assertEquals(
            "data:image/jpeg;base64,${sampleImg.base64Data}",
            syntheticUserContent[1].jsonObject["image_url"]!!.jsonObject["url"]!!.jsonPrimitive.content,
        )

        // 4a. Google Gemini (default): inlineData nested inside functionResponse.parts.
        val gemNative = builder.buildRequestBody(
            ModelProtocol.GOOGLE_GENERATIVE_AI,
            makeRequest(ModelProtocol.GOOGLE_GENERATIVE_AI, messages, geminiToolImagesInUserPart = false),
        )
        val gemNativeParts = gemNative["contents"]!!.jsonArray.last().jsonObject["parts"]!!.jsonArray
        assertEquals(2, gemNativeParts.size)
        val fnRespNative = gemNativeParts[0].jsonObject["functionResponse"]!!.jsonObject
        val fnRespInline = fnRespNative["parts"]!!.jsonArray[0].jsonObject["inlineData"]!!.jsonObject
        assertEquals("image/jpeg", fnRespInline["mimeType"]!!.jsonPrimitive.content)
        assertEquals(sampleImg.base64Data, fnRespInline["data"]!!.jsonPrimitive.content)
        assertNull("Text-only tool result must not add parts to functionResponse", gemNativeParts[1].jsonObject["functionResponse"]!!.jsonObject["parts"])

        // 4b. Google Gemini (compat proxy fallback): inlineData appended as trailing user parts.
        val gemCompat = builder.buildRequestBody(
            ModelProtocol.GOOGLE_GENERATIVE_AI,
            makeRequest(ModelProtocol.GOOGLE_GENERATIVE_AI, messages, geminiToolImagesInUserPart = true),
        )
        val gemCompatParts = gemCompat["contents"]!!.jsonArray.last().jsonObject["parts"]!!.jsonArray
        assertNull(gemCompatParts[0].jsonObject["functionResponse"]!!.jsonObject["parts"])
        val trailingInline = gemCompatParts.firstNotNullOfOrNull { it.jsonObject["inlineData"]?.jsonObject }
        assertNotNull("Compat mode must append trailing inlineData part", trailingInline)
        assertEquals("image/jpeg", trailingInline!!["mimeType"]!!.jsonPrimitive.content)
        assertEquals(sampleImg.base64Data, trailingInline["data"]!!.jsonPrimitive.content)
    }

    @Test
    fun sessionToolFrameCacheEvictsOldestBeyondThreeAndReleasesOnSessionClear() {
        val cache = SessionToolFrameCache(maxFramesPerSession = 3)
        fun img(tag: String) = ToolResultImage("image/jpeg", "DATA_$tag", 1080, 2340, 724, 1568)

        cache.put("ses_a", "itm_1", listOf(img("1")))
        cache.put("ses_a", "itm_2", listOf(img("2")))
        cache.put("ses_a", "itm_3", listOf(img("3")))
        assertEquals(3, cache.sessionFrameCount("ses_a"))
        assertEquals(listOf("itm_1", "itm_2", "itm_3"), cache.cachedItemIds("ses_a"))

        // 4th frame evicts oldest ("itm_1") while keeping the latest 3 frames.
        cache.put("ses_a", "itm_4", listOf(img("4")))
        assertEquals(3, cache.sessionFrameCount("ses_a"))
        assertEquals(listOf("itm_2", "itm_3", "itm_4"), cache.cachedItemIds("ses_a"))
        assertTrue(cache.get("ses_a", "itm_1").isEmpty())
        assertEquals("DATA_4", cache.get("ses_a", "itm_4").single().base64Data)

        // Independent session unaffected.
        cache.put("ses_b", "itm_b1", listOf(img("b1")))
        cache.clearSession("ses_a")
        assertEquals(0, cache.sessionFrameCount("ses_a"))
        assertEquals(1, cache.sessionFrameCount("ses_b"))
    }

    @Test
    fun endToEndLocalAgentHydratesVisionToolFramesWithoutPersistingRawBase64InStore() = runBlocking {
        val server = MockWebServer()
        server.start()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val root = Files.createTempDirectory("sokami-vision-e2e").toFile()
        val store = InMemoryLocalAgentStore()
        val secrets = InMemorySecretStore()
        val fakeBase64 = "U09LQU1JX1ZJU0lPTl9GUkFNRV9CQVNFNjRfU0VOVElORUw="
        var captureSeq = 0

        val fakeCaptureTool = object : LocalTool {
            override val name = "virtual_display_capture"
            override val description = "Capture virtual display"
            override val isReadOnly = true
            override val parametersSchema = buildJsonObject { put("type", "object") }
            override fun describeApproval(arguments: JsonObject) = ToolApprovalHint(
                summary = "Capture virtual display",
                riskLevel = RiskLevel.LOW,
                reason = "Read virtual display frame",
                readOnly = true,
            )
            override suspend fun execute(arguments: JsonObject, ctx: ToolExecutionContext): ToolExecutionResult {
                val n = ++captureSeq
                return ToolExecutionResult(
                    text = "Captured VirtualDisplay frame #$n (originalWidth=1080, originalHeight=2340, scaledWidth=724, scaledHeight=1568).",
                    sensitivePlaceholderLabel = "virtual_display",
                    images = listOf(
                        ToolImagePayload(
                            mimeType = "image/jpeg",
                            base64Data = "${fakeBase64}_$n",
                            originalWidth = 1080,
                            originalHeight = 2340,
                            scaledWidth = 724,
                            scaledHeight = 1568,
                        ),
                    ),
                )
            }
        }

        val backend = LocalAndroidBackend(
            store = store,
            secrets = secrets,
            modelClient = MultiProtocolModelClient(OkHttpClient(), maxRetries = 0),
            toolRegistry = LocalToolRegistry(listOf(fakeCaptureTool)) { true },
            workspaceEngine = WorkspaceFileEngine(File(root, "work")),
            safHelper = null,
            skillsDir = File(root, "skills"),
            mcpClient = null,
            scope = scope,
        )

        try {
            // Step 1: Model asks for 4 captures sequentially (to verify bounded <=3 frame eviction across steps),
            // then Step 5 responds with text.
            for (step in 1..4) {
                val sse = """
                    event: content_block_start
                    data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"tu_$step","name":"virtual_display_capture"}}

                    event: content_block_delta
                    data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{}"}}

                    event: message_delta
                    data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":5}}

                """.trimIndent() + "\n\n"
                server.enqueue(MockResponse().setResponseCode(200).setHeader("Content-Type", "text/event-stream").setBody(sse))
            }
            val finalSse = """
                event: content_block_start
                data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}

                event: content_block_delta
                data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Saw the virtual display!"}}

                event: message_delta
                data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":6}}

            """.trimIndent() + "\n\n"
            server.enqueue(MockResponse().setResponseCode(200).setHeader("Content-Type", "text/event-stream").setBody(finalSse))

            val provider = backend.saveProvider(
                id = null,
                name = "Anthropic Mock",
                protocol = ModelProtocol.ANTHROPIC_MESSAGES,
                baseUrl = server.url("/v1").toString().trimEnd('/'),
                fullUrl = false,
                authMode = AuthMode.DEFAULT,
                newApiKey = "sk-ant-test",
                clearApiKey = false,
                customHeaders = emptyMap(),
            ).getOrThrow()
            val model = backend.saveModel(
                id = null,
                providerId = provider.id,
                modelId = "claude-vision",
                name = "Claude Vision",
                contextWindow = 64_000,
                maxOutputTokens = 2_048,
                reasoningLevels = emptyList(),
            ).getOrThrow()
            val session = backend.createSession(modelId = model.id).getOrThrow()
            backend.setPermissionMode(PermissionMode.WORKSPACE_AUTO).getOrThrow()

            backend.sendMessage("Inspect virtual display").getOrThrow()
            withTimeout(10_000L) {
                while (backend.activeRunningCount() > 0 || backend.state.value.content?.turns?.isEmpty() != false) {
                    delay(25)
                }
            }

            // Capture all 5 HTTP requests sent to the mock Anthropic server.
            assertEquals(5, server.requestCount)
            val reqBodies = (1..5).map { server.takeRequest().body.readUtf8() }

            // Request #2 (after first capture) MUST contain frame #1 image base64!
            assertTrue("Step 2 request must carry frame #1", reqBodies[1].contains("${fakeBase64}_1"))
            // Request #5 (after 4th capture) MUST carry frames #2, #3, #4 and MUST have evicted frame #1!
            assertFalse("Evicted frame #1 must NOT be resent after 4th capture", reqBodies[4].contains("${fakeBase64}_1"))
            assertTrue(reqBodies[4].contains("${fakeBase64}_2"))
            assertTrue(reqBodies[4].contains("${fakeBase64}_3"))
            assertTrue(reqBodies[4].contains("${fakeBase64}_4"))

            // Frame cache bounded to 3 frames for this session.
            assertEquals(3, backend.toolFrameCache.sessionFrameCount(session.id))

            // Verify persisted store has ZERO raw base64 anywhere (neither plaintext nor encrypted SensitiveMeta)!
            val persisted = store.loadSessionContent(session.id, secrets)
            val toolItems = persisted.turns.flatMap { it.items }.filterIsInstance<ConversationItem.ToolCall>()
            assertEquals(4, toolItems.size)
            for (item in toolItems) {
                assertNull("Sensitive tool outputText must be null in store", item.outputText)
                assertNotNull("SensitiveMeta must be preserved", item.sensitive)
                assertEquals("virtual_display", item.sensitive!!.placeholderLabel)
                assertFalse(
                    "Encrypted payload must NOT contain raw base64 sentinel",
                    secrets.decrypt(item.sensitive!!.encryptedPayload).contains(fakeBase64),
                )
            }

            // Archiving or deleting the session immediately releases the in-memory frame cache.
            backend.archiveSession(session.id, true).getOrThrow()
            assertEquals(0, backend.toolFrameCache.sessionFrameCount(session.id))
        } finally {
            scope.cancel()
            server.shutdown()
            root.deleteRecursively()
        }
    }
}
