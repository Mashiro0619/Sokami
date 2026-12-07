package com.mashiro.sokami.core

import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.OkHttpClient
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
    fun markdownParserSanitizesDangerousLinksAndHandlesNestedFences() {
        val md = """
            # Title

            Click [bad](javascript:alert(1)) and [evil](data:text/html,hi) and [ok](https://example.com).

            ````markdown
            ```kotlin
            println("nested")
            ```
            ````

            | Key | Value |
            | --- | ----- |
            | A   | `x`   |
        """.trimIndent()
        val blocks = MarkdownParser.parse(md)
        assertTrue(blocks[0] is MdBlock.Heading)
        val para = blocks[1] as MdBlock.Paragraph
        val links = para.inlines.filterIsInstance<MdInline.Link>()
        assertEquals(1, links.size)
        assertEquals("https://example.com", links[0].url)
        val code = blocks[2] as MdBlock.CodeBlock
        assertEquals("markdown", code.language)
        assertTrue(code.code.contains("```kotlin"))
        assertTrue(blocks[3] is MdBlock.Table)

        // Ordered list text preservation (not number-only)
        val olBlocks = MarkdownParser.parse("1. First\n2. Second")
        val ol = olBlocks.single() as MdBlock.OrderedList
        assertEquals(2, ol.items.size)
        assertEquals("First", (ol.items[0].single() as MdInline.Text).value)
        assertEquals("Second", (ol.items[1].single() as MdInline.Text).value)

        // Nested links blocked
        val nested = MarkdownParser.parse("[outer [inner](https://a.example)](https://b.example)")
        val nestedPara = nested.single() as MdBlock.Paragraph
        val outerLinks = nestedPara.inlines.filterIsInstance<MdInline.Link>()
        for (lnk in outerLinks) {
            assertTrue("Nested link annotation must not exist", lnk.label.none { it is MdInline.Link })
        }

        // Linear-time guard against pathological unclosed brackets
        val startNs = System.nanoTime()
        val nasty = MarkdownParser.parse("[".repeat(20_000))
        val elapsedMs = (System.nanoTime() - startNs) / 1_000_000
        assertTrue(nasty.isNotEmpty())
        assertTrue("Expected fast linear parse, took ${elapsedMs}ms", elapsedMs < 2_000)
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
        server.start()
        try {
            server.enqueue(
                MockResponse()
                    .setHeader("Content-Type", "application/json")
                    .setHeader("Mcp-Session-Id", "sess-1")
                    .setBody("""{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-03-26"}}"""),
            )
            // notifications/initialized
            server.enqueue(MockResponse().setResponseCode(202))
            server.enqueue(
                MockResponse()
                    .setHeader("Content-Type", "text/event-stream")
                    .setBody(
                        "data: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/progress\",\"params\":{}}\n\n" +
                            "data: {\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"tools\":[{\"name\":\"ping\",\"description\":\"Ping\",\"inputSchema\":{\"type\":\"object\"}}]}}\n\n",
                    ),
            )
            // Default client MUST block loopback SSRF and public cleartext HTTP before dialing
            val strictClient = StreamableHttpMcpClient(OkHttpClient())
            val loopbackCfg = McpServerConfig("srv0", "Loop", "http://127.0.0.1:${server.port}/mcp")
            val blocked = strictClient.listTools(loopbackCfg)
            assertTrue("Default MCP client must block loopback", blocked.isFailure)
            val cleartextBlocked = strictClient.listTools(McpServerConfig("srv_pub", "Pub", "http://example.com/mcp"))
            assertTrue("Default MCP client must block public cleartext HTTP", cleartextBlocked.isFailure)
            assertEquals(0, server.requestCount)

            val client = StreamableHttpMcpClient(OkHttpClient(), allowPrivateAddresses = true)
            val cfg = McpServerConfig("srv1", "Demo", server.url("/mcp").toString())
            val tools = client.listTools(cfg).getOrThrow()
            assertEquals(1, tools.size)
            assertEquals("ping", tools[0].name)

            server.takeRequest() // initialize
            val notifReq = server.takeRequest().body.readUtf8()
            assertTrue("Expected notifications/initialized", notifReq.contains("notifications/initialized"))
            server.takeRequest() // tools/list

            server.enqueue(MockResponse().setHeader("Content-Type", "application/json").setBody("""{"jsonrpc":"2.0","id":3,"result":{}}"""))
            server.enqueue(MockResponse().setResponseCode(202))
            server.enqueue(
                MockResponse()
                    .setHeader("Content-Type", "application/json")
                    .setBody("""{"jsonrpc":"2.0","id":4,"result":{"content":[{"type":"text","text":"pong!"}]}}"""),
            )
            val out = client.callTool(cfg, "ping", buildJsonObject { put("x", 1) }).getOrThrow()
            assertEquals("pong!", out)
        } finally {
            server.shutdown()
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

        // P2-36: pathological balanced brackets & unclosed parens complete in linear time
        val t0 = System.nanoTime()
        MarkdownParser.parse("[".repeat(8_000) + "]".repeat(8_000))
        MarkdownParser.parse("a]((".repeat(3_000))
        val ms = (System.nanoTime() - t0) / 1_000_000
        assertTrue("Pathological inline markdown took ${ms}ms", ms < 1_500)
    }

    @Test
    fun mcpStreamingSseReturnsImmediatelyWithoutWaitingForEof() {
        val pipedOut = java.io.PipedOutputStream()
        val pipedIn = java.io.PipedInputStream(pipedOut)
        try {
            val client = StreamableHttpMcpClient(OkHttpClient(), allowPrivateAddresses = true)
            val payload = (
                "data: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/log\",\"params\":{\"msg\":\"hi\"}}\n\n" +
                    "data: {\"jsonrpc\":\"2.0\",\"id\":7,\"result\":{\"ok\":true}}\n\n"
                ).toByteArray(Charsets.UTF_8)
            pipedOut.write(payload)
            pipedOut.flush()
            // Intentionally keep pipedOut OPEN (no EOF!) — readMatchingSseJson must return immediately on id=7.
            val obj = client.readMatchingSseJson(pipedIn, expectedId = 7, maxChars = 65_536)
            assertEquals("7", obj["id"].toString())
        } finally {
            runCatching { pipedIn.close() }
            runCatching { pipedOut.close() }
        }
    }
}
