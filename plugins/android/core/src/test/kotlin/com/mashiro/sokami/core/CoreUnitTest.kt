package com.mashiro.sokami.core

import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.RecordedRequest
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.net.InetAddress
import java.nio.file.Files

class CoreUnitTest {
    @Test
    fun secretStoreRoundTripAndKeyLoss() {
        val store = InMemorySecretStore()
        val c1 = store.encrypt("sk-super-secret-value-123456")
        val c2 = store.encrypt("sk-super-secret-value-123456")
        assertTrue(store.isEncrypted(c1))
        assertNotEquals("Each encryption must use a fresh random IV", c1, c2)
        assertFalse(c1.contains("super-secret"))
        assertEquals("sk-super-secret-value-123456", store.decrypt(c1))

        // Tampering ciphertext fails GCM auth tag
        val tampered = c1.dropLast(2) + if (c1.endsWith("AA")) "BB" else "AA"
        try {
            store.decrypt(tampered)
            fail("Expected KeyLostException on tampered ciphertext")
        } catch (_: KeyLostException) {
            // expected
        }

        // Rotating/dropping key yields KeyLostException
        store.rotateAndDropKey()
        try {
            store.decrypt(c1)
            fail("Expected KeyLostException after key rotation")
        } catch (_: KeyLostException) {
            // expected
        }
    }

    @Test
    fun secretRedactorStripsSensitiveTokens() {
        val token = "skm_" + "a".repeat(43)
        val geminiKey = "AIzaSy" + "B".repeat(33)
        val input = "Authorization: Bearer $token https://user:pass123@example.com/ws bearer.secretValue1234567890 key=$geminiKey"
        val redacted = SecretRedactor.redact(input, listOf("myCustomSecret99"))
        assertFalse(redacted.contains(token))
        assertFalse(redacted.contains(geminiKey))
        assertFalse(redacted.contains("pass123"))
        assertFalse(redacted.contains("secretValue1234567890"))
        assertEquals("[REDACTED]", SecretRedactor.redact("myCustomSecret99", listOf("myCustomSecret99")))
    }

    @Test
    fun urlSecurityBlocksSsrfRangesAndAllowsPublic() {
        val blockedIps = listOf(
            "127.0.0.1",
            "127.255.0.1",
            "10.0.0.1",
            "172.16.0.1",
            "172.31.255.254",
            "192.168.1.1",
            "100.64.0.1",
            "100.127.255.254",
            "169.254.169.254",
            "0.0.0.0",
            "224.0.0.1",
            "::1",
            "fe80::1",
            "fc00::1",
            "fd7a:115c:a1e0::1",
            "::ffff:127.0.0.1",
            "::ffff:169.254.169.254",
            "64:ff9b::10.0.0.1",
            "2002:0a00:0001::1",
        )
        for (ip in blockedIps) {
            assertTrue("Expected blocked IP: $ip", UrlSecurity.isBlockedForPublicFetch(InetAddress.getByName(ip)))
        }
        val publicIps = listOf("93.184.216.34", "1.1.1.1", "2606:2800:220:1:248:1893:25c8:1946")
        for (ip in publicIps) {
            assertFalse("Expected public IP allowed: $ip", UrlSecurity.isBlockedForPublicFetch(InetAddress.getByName(ip)))
        }
        assertTrue(UrlSecurity.isBlockedHostname("metadata.google.internal"))
        assertTrue(UrlSecurity.isBlockedHostname("localhost."))
        assertFalse(UrlSecurity.isBlockedHostname("example.com"))

        // Pairing code & origin checks
        assertEquals("ABCD2345", UrlSecurity.normalizePairingCode("abcd-2345"))
        assertNull(UrlSecurity.normalizePairingCode("ABCD-ILOU")) // excluded from Crockford Base32
        assertEquals("http://192.168.1.5:7420", UrlSecurity.normalizeServerOrigin("http://192.168.1.5:7420/"))
        assertNull(UrlSecurity.normalizeServerOrigin("http://user:pw@192.168.1.5:7420"))
        assertFalse(UrlSecurity.isPublicCleartextHttp("http://192.168.1.5:7420"))
        assertFalse(UrlSecurity.isPublicCleartextHttp("http://100.72.10.2:7420"))
        assertFalse(UrlSecurity.isPublicCleartextHttp("http://127.0.0.1:7420"))
        assertFalse(UrlSecurity.isPublicCleartextHttp("https://host.example.com"))
        assertTrue(UrlSecurity.isPublicCleartextHttp("http://host.example.com:7420"))
        assertFalse(UrlSecurity.isSafeExternalUrl("https://github.com@evil.com/phish"))
        assertTrue(UrlSecurity.isSafeExternalUrl("https://github.com/mashiro/sokami"))
    }

    @Test
    fun endpointResolutionNormalizesAcrossProtocols() {
        val openai = ModelProviderConfig("p1", "OpenAI", ModelProtocol.OPENAI_COMPLETIONS, "https://gw.example.com/v1")
        val mAnthropic = ModelConfig("m1", "p1", "claude-sonnet", "Claude", protocol = ModelProtocol.ANTHROPIC_MESSAGES)
        val mGemini = ModelConfig("m2", "p1", "gemini-2.5", "Gemini", protocol = ModelProtocol.GOOGLE_GENERATIVE_AI)
        assertEquals("https://gw.example.com", UrlSecurity.resolveEffectiveEndpoint(openai, mAnthropic).second)
        assertEquals("https://gw.example.com/v1beta", UrlSecurity.resolveEffectiveEndpoint(openai, mGemini).second)
    }

    @Test
    fun sessionReducerGuardsSeqAndSurrogates() {
        val base = SessionContent(seq = 5L, turns = emptyList())
        val t1 = Turn("t1", TurnStatus.RUNNING, startedAt = 1L)
        assertEquals(0, SessionReducer.applyTurnStarted(base, seq = 5L, t1).turns.size)
        val withTurn = SessionReducer.applyTurnStarted(base, seq = 6L, t1)
        assertEquals(1, withTurn.turns.size)

        val asst = ConversationItem.AssistantMessage(
            id = "a1",
            stepId = "s1",
            startedAt = 1L,
            retrying = RetryNotice(1, 3, 1000L, 2000L, "model.rate_limited"),
        )
        val withItem = SessionReducer.applyItemUpsert(withTurn, seq = 7L, "t1", asst)
        // Out-of-bounds index ignored
        val oob = SessionReducer.applyItemDelta(withItem, "t1", "a1", ItemDelta.TextDelta(999, "bad"))
        assertTrue(oob === withItem)
        // Normal delta clears retrying notice
        val streamed = SessionReducer.applyItemDelta(withItem, "t1", "a1", ItemDelta.TextDelta(0, "Hello"))
        val updated = streamed.turns[0].items[0] as ConversationItem.AssistantMessage
        assertNull(updated.retrying)
        assertEquals("Hello", (updated.blocks[0] as AssistantBlock.Text).text)

        // Surrogate-safe tail trim never starts with lone low surrogate
        val emoji = "\uD83D\uDE80" // rocket (2 UTF-16 code units)
        val trimmed = SessionReducer.trimTailSafe("abc$emoji$emoji", maxChars = 3)
        assertFalse(Character.isLowSurrogate(trimmed[0]))
    }

    @Test
    fun exporterAlwaysMasksSensitiveOutputs() {
        val content = SessionContent(
            seq = 1L,
            turns = listOf(
                TurnEntry(
                    Turn("t1", TurnStatus.COMPLETED, startedAt = 1L),
                    listOf(
                        ConversationItem.ToolCall(
                            id = "tc1",
                            stepId = "s1",
                            callId = "c1",
                            toolName = "notifications_list",
                            status = ToolCallStatus.COMPLETED,
                            startedAt = 1L,
                            outputText = "SHOULD_NEVER_EXPORT",
                            sensitive = SensitiveMeta("notifications", "enc:v1:abc:def"),
                        ),
                    ),
                ),
            ),
        )
        val exported = SessionExporter.toMarkdown("Demo", content) { "[MASKED:$it]" }
        assertTrue(exported.contains("[MASKED:notifications]"))
        assertFalse(exported.contains("SHOULD_NEVER_EXPORT"))
        assertFalse(exported.contains("enc:v1:"))

        // Dynamic backtick fence escaping when tool output contains triple backticks
        val fenceContent = SessionContent(
            seq = 2L,
            turns = listOf(
                TurnEntry(
                    Turn("t2", TurnStatus.COMPLETED, startedAt = 1L),
                    listOf(
                        ConversationItem.ToolCall(
                            id = "tc2",
                            stepId = "s2",
                            callId = "c2",
                            toolName = "read_file",
                            status = ToolCallStatus.COMPLETED,
                            startedAt = 1L,
                            outputText = "before\n```\ninside\n```\nafter",
                        ),
                    ),
                ),
            ),
        )
        val fencedExport = SessionExporter.toMarkdown("FenceDemo", fenceContent) { it }
        assertTrue("Exporter must widen fence past triple backticks", fencedExport.contains("````"))
    }

    @Test
    fun skillLoaderRoundTrip() {
        val dir = Files.createTempDirectory("sokami-skills-test").toFile()
        try {
            MarkdownSkillLoader.saveSkill(dir, "clean-downloads", "Clean Downloads", "Group files", "Always preview first.")
            val loaded = MarkdownSkillLoader.loadFromDirectory(dir)
            assertEquals(1, loaded.size)
            assertEquals("Clean Downloads", loaded[0].name)
            assertEquals("Always preview first.", loaded[0].body)
            assertFalse(MarkdownSkillLoader.deleteSkill(dir, "../escape"))
            assertTrue(MarkdownSkillLoader.deleteSkill(dir, "clean-downloads"))
            assertTrue(MarkdownSkillLoader.loadFromDirectory(dir).isEmpty())

            // Non-ASCII names must produce unique deterministic slugs instead of colliding on "custom-skill"
            val zh1 = MarkdownSkillLoader.saveSkill(dir, "每日总结", "每日总结", "总结今日事项", "步骤 1")
            val zh2 = MarkdownSkillLoader.saveSkill(dir, "周报润色", "周报润色", "润色周报", "步骤 2")
            assertTrue("Expected hashed slug prefix, got ${zh1.id}", zh1.id.startsWith("skill-"))
            assertTrue("Expected hashed slug prefix, got ${zh2.id}", zh2.id.startsWith("skill-"))
            assertTrue("Distinct Chinese skill names must not collide", zh1.id != zh2.id)
            assertEquals(2, MarkdownSkillLoader.loadFromDirectory(dir).size)

            // Updating the same Chinese skill name updates in place
            val zh1Updated = MarkdownSkillLoader.saveSkill(dir, "每日总结", "每日总结", "新说明", "新步骤")
            assertEquals(zh1.id, zh1Updated.id)
            assertEquals(2, MarkdownSkillLoader.loadFromDirectory(dir).size)

            // Colliding ASCII slug with different display name disambiguates rather than overwriting
            val a1 = MarkdownSkillLoader.saveSkill(dir, "My Skill", "My Skill", "", "Body A")
            val a2 = MarkdownSkillLoader.saveSkill(dir, "My/Skill", "My/Skill", "", "Body B")
            assertTrue("Colliding display names must not overwrite each other", a1.id != a2.id)
            assertEquals(4, MarkdownSkillLoader.loadFromDirectory(dir).size)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun streamableHttpMcpListsAndCallsTools() = runTest {
        val server = MockWebServer()
        val handshake = """{"protocolVersion":"2025-03-26","serverInfo":{"name":"lab","version":"1"},"capabilities":{"tools":{}}}"""
        val replies = java.util.concurrent.ConcurrentLinkedQueue<(String) -> MockResponse>()
        fun reply(result: String, session: String? = null, sse: Boolean = false) {
            replies.add { id ->
                val payload = """{"jsonrpc":"2.0","id":$id,"result":$result}"""
                MockResponse().apply {
                    session?.let { setHeader("Mcp-Session-Id", it) }
                    if (sse) {
                        setHeader("Content-Type", "text/event-stream")
                        setBody("data: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/progress\",\"params\":{}}\n\ndata: $payload\n\n")
                    } else setBody(payload).setHeader("Content-Type", "application/json")
                }
            }
        }
        fun initialize(id: String) {
            reply(handshake, id)
            replies.add { MockResponse().setResponseCode(202) }
        }
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val id = Json.parseToJsonElement(request.body.clone().readUtf8()).jsonObject["id"]
                return replies.poll()?.invoke(id.toString()) ?: MockResponse().setResponseCode(500)
            }
        }
        server.start()
        try {
            val strictClient = StreamableHttpMcpClient(OkHttpClient(), "test-build")
            val loopbackCfg = McpServerConfig("srv0", "Loop", "http://127.0.0.1:${server.port}/mcp")
            assertTrue(strictClient.listTools(loopbackCfg).isFailure)
            assertTrue(strictClient.listTools(McpServerConfig("srv_pub", "Pub", "http://example.com/mcp")).isFailure)
            assertEquals(0, server.requestCount)

            val client = StreamableHttpMcpClient(OkHttpClient(), "test-build", allowPrivateAddresses = true)
            val cfg = McpServerConfig("srv1", "Demo", server.url("/mcp").toString())
            initialize("sess-1")
            reply("""{"tools":[{"name":"ping","description":"Ping","inputSchema":{"type":"object","additionalProperties":false}}],"nextCursor":"page2"}""", sse = true)
            reply("""{"tools":[{"name":"other","inputSchema":{"type":"object"}}]}""")
            val tools = client.listTools(cfg).getOrThrow()
            assertEquals(listOf("ping", "other"), tools.map { it.name })
            assertEquals(JsonPrimitive(false), tools.first().inputSchema["additionalProperties"])

            val initialize = server.takeRequest().body.readUtf8()
            assertTrue(initialize.contains("\"version\":\"test-build\""))
            assertTrue(initialize.contains("\"protocolVersion\":\"2025-11-25\""))
            assertTrue(server.takeRequest().body.readUtf8().contains("notifications/initialized"))
            assertEquals("2025-03-26", server.takeRequest().getHeader("MCP-Protocol-Version"))
            assertTrue(server.takeRequest().body.readUtf8().contains("\"cursor\":\"page2\""))

            reply("""{"content":[{"type":"text","text":"pong!"}]}""")
            assertEquals("pong!", client.callTool(cfg, "ping", buildJsonObject { put("x", 1) }).getOrThrow())
            val reusedReq = server.takeRequest()
            assertEquals("sess-1", reusedReq.getHeader("Mcp-Session-Id"))
            assertTrue(reusedReq.body.readUtf8().contains("\"method\":\"tools/call\""))

            replies.add { MockResponse().setResponseCode(404) }
            initialize("sess-2")
            reply("""{"content":[{"type":"text","text":"pong-2!"}]}""")
            assertEquals("pong-2!", client.callTool(cfg, "ping", buildJsonObject {}).getOrThrow())
            assertEquals("sess-1", server.takeRequest().getHeader("Mcp-Session-Id"))
            assertNull(server.takeRequest().getHeader("Mcp-Session-Id"))
            server.takeRequest()
            assertEquals("sess-2", server.takeRequest().getHeader("Mcp-Session-Id"))

            val before = server.requestCount
            replies.add { MockResponse().setResponseCode(400) }
            assertTrue(client.callTool(cfg, "ping", buildJsonObject {}).isFailure)
            assertEquals(before + 1, server.requestCount)
            server.takeRequest()
            initialize("new-auth")
            reply("""{"tools":[],"nextCursor":"same"}""")
            reply("""{"tools":[],"nextCursor":"same"}""")
            assertTrue(client.listTools(cfg, "new-token").isFailure)
            val changed = server.takeRequest()
            assertNull(changed.getHeader("Mcp-Session-Id"))
            assertEquals("new-token", changed.getHeader("Authorization"))
            assertTrue(changed.body.readUtf8().contains("\"initialize\""))
            replies.add { MockResponse().setBody("""{"jsonrpc":"2.0","id":"wrong","result":{"tools":[]}}""") }
            assertTrue(client.listTools(cfg, "new-token").isFailure)
            client.invalidateSession(cfg.id)
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun providerPresetsPairingCodecAndMcpJsonImporterWork() {
        assertEquals(7, ProviderPresets.ALL.size)
        assertNull(ProviderPresets.findById("dashscope"))
        assertNull(ProviderPresets.findById("siliconflow"))
        val deepseek = ProviderPresets.findById("deepseek")!!
        assertEquals(ModelProtocol.OPENAI_COMPLETIONS, deepseek.protocol)
        val inferred = ProviderPresets.inferModelDefaults("claude-sonnet-4-5")
        assertTrue(inferred.contextWindow >= 200_000)
        assertTrue(inferred.reasoningLevels.isNotEmpty())
        assertEquals(
            "https://api.openai.com/v1",
            ProviderPresets.normalizeBaseUrl("https://api.openai.com/v1/", ModelProtocol.OPENAI_COMPLETIONS),
        )

        val qrUri = PairingQrCodec.encode("http://192.168.1.5:7420", "abcd-2345")
        assertTrue(qrUri.startsWith("sokami://pair?"))
        val decoded = PairingQrCodec.parse(qrUri).getOrThrow()
        assertEquals("http://192.168.1.5:7420", decoded.origin)
        assertEquals("ABCD-2345", decoded.code)
        val twoLine = PairingQrCodec.parse("http://100.72.10.2:7420\nABCD-2345").getOrThrow()
        assertEquals("http://100.72.10.2:7420", twoLine.origin)
        assertEquals("ABCD-2345", twoLine.code)
        assertTrue(PairingQrCodec.parse("https://evil.com/not-sokami").isFailure)

        val mcpJson = """
            {
              "mcpServers": {
                "remote-docs": {
                  "url": "https://mcp.example.com/sse",
                  "headers": { "Authorization": "Bearer secret123", "X-Team": "core" }
                },
                "local-stdio": {
                  "command": "npx",
                  "args": ["-y", "@modelcontextprotocol/server-filesystem"]
                }
              }
            }
        """.trimIndent()
        val res = McpJsonImporter.parse(mcpJson).getOrThrow()
        assertEquals(1, res.imported.size)
        assertEquals("remote-docs", res.imported[0].name)
        assertEquals("Bearer secret123", res.imported[0].authHeader)
        assertEquals("core", res.imported[0].customHeaders["X-Team"])
        assertEquals(listOf("local-stdio"), res.skippedStdio)
    }

    @Test
    fun skillEnabledFlagPersistsInFrontmatter() {
        val dir = Files.createTempDirectory("sokami-skill-toggle").toFile()
        try {
            val saved = MarkdownSkillLoader.saveSkill(dir, "review", "Code Review", "Review PRs", "Check edge cases.")
            assertTrue(saved.enabled)
            val disabled = MarkdownSkillLoader.setSkillEnabled(dir, "review", enabled = false)!!
            assertFalse(disabled.enabled)
            val reloaded = MarkdownSkillLoader.loadFromDirectory(dir).single()
            assertFalse(reloaded.enabled)
            val reenabled = MarkdownSkillLoader.setSkillEnabled(dir, "review", enabled = true)!!
            assertTrue(reenabled.enabled)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun urlSecurityBlocksIpv6CompatMetadataEmptyUserinfoAndUppercaseHex() {
        // P2-31: ::0.0.0.128..255 signed-byte bypass check
        val compat128 = java.net.InetAddress.getByAddress(
            byteArrayOf(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x80.toByte()),
        )
        assertTrue("::0.0.0.128 must be blocked", UrlSecurity.isBlockedForPublicFetch(compat128))
        val awsIpv6Imds = java.net.InetAddress.getByName("fd00:ec2::254")
        assertTrue("AWS IPv6 IMDS must be blocked", UrlSecurity.isLinkLocalOrMetadata(awsIpv6Imds))
        val aliImds = java.net.InetAddress.getByName("100.100.100.200")
        assertTrue("Alibaba IMDS must be blocked", UrlSecurity.isLinkLocalOrMetadata(aliImds))
        assertFalse("Empty userinfo http://@example.com must be rejected", UrlSecurity.isValidEndpointUrl("http://@example.com/v1", false))
        assertFalse("Empty userinfo external link must be rejected", UrlSecurity.isSafeExternalUrl("https://@example.com"))
        assertNull("Empty userinfo origin must be rejected", UrlSecurity.normalizeServerOrigin("https://@example.com"))
        assertTrue("Uppercase 0X hex IP literal must be detected", UrlSecurity.looksLikeIpLiteral("0X7f000001"))
        assertTrue(UrlSecurity.isPublicCleartextEndpoint("http://api.example.com/v1"))
        assertFalse(UrlSecurity.isPublicCleartextEndpoint("http://127.0.0.1:8080/v1"))
        assertFalse(UrlSecurity.isPublicCleartextEndpoint("http://192.168.1.10:11434/v1"))
        assertFalse(UrlSecurity.isPublicCleartextEndpoint("https://api.example.com/v1"))
    }

    @Test
    fun mcpStreamingSseReturnsImmediatelyWithoutWaitingForEof() {
        val pipedOut = java.io.PipedOutputStream()
        val pipedIn = java.io.PipedInputStream(pipedOut)
        try {
            val client = StreamableHttpMcpClient(OkHttpClient(), "test-build", allowPrivateAddresses = true)
            val payload = (
                "data: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/log\",\"params\":{\"msg\":\"hi\"}}\n\n" +
                    "data: {\"jsonrpc\":\"2.0\",\"id\":7,\"result\":{\"ok\":true}}\n\n"
                ).toByteArray(Charsets.UTF_8)
            pipedOut.write(payload)
            pipedOut.flush()
            // Intentionally keep pipedOut OPEN (no EOF!) — readMatchingSseJson must return immediately on id=7.
            val obj = client.readMatchingSseJson(pipedIn, expectedId = JsonPrimitive(7), maxChars = 65_536)
            assertEquals("7", obj["id"].toString())
        } finally {
            runCatching { pipedIn.close() }
            runCatching { pipedOut.close() }
        }
    }

    @Test
    fun sokamiJsonIgnoresUnknownKeysAndCoercesDefaultsWhileMcpImporterStaysLenient() {
        val quote = SokamiJson.decodeFromString<DraftQuote>(
            """{"id":"q1","kind":"message","label":"Quote","markdown":"hi","detail":null,"futureField":{"nested":123}}""",
        )
        assertEquals("q1", quote.id)
        assertEquals("hi", quote.markdown)
        assertNull(quote.detail)

        // OpenEcosystem derives `Json(SokamiJson) { isLenient = true }` so unquoted keys / lenient JSON still parse (F-P1-74).
        val lenientMcp = """{ mcpServers: { docs: { url: "https://mcp.example.com/sse", unknownExtra: true } } }"""
        val imported = McpJsonImporter.parse(lenientMcp).getOrThrow()
        assertEquals(1, imported.imported.size)
        assertEquals("docs", imported.imported.single().name)
    }
}
