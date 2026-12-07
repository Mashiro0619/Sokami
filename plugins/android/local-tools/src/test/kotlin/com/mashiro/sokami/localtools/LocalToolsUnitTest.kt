package com.mashiro.sokami.localtools

import com.mashiro.sokami.core.CapabilityId
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.File
import java.io.IOException
import java.net.InetAddress
import java.nio.file.Files

class LocalToolsUnitTest {
    @Test
    fun workspaceOrganizerConfinesPathsMovesAndUndoesCleanly() {
        val root = Files.createTempDirectory("sokami-ws-test").toFile()
        try {
            val engine = WorkspaceFileEngine(root)
            // Path traversal and direct .sokami-trash/ writes blocked
            for (bad in listOf("../outside.txt", "a/../../escape", "/etc/passwd", "C:\\Windows\\win.ini", "a\u0000b", ".sokami-trash/x.txt", ".sokami-trash")) {
                try {
                    engine.resolveConfined(bad)
                    fail("Should have rejected path: $bad")
                } catch (_: IllegalArgumentException) {
                    // expected
                }
            }
            try {
                engine.writeTextFile(".sokami-trash/x", "nope")
                fail("Should have rejected direct write to .sokami-trash/x")
            } catch (_: IllegalArgumentException) {
                // expected
            }

            engine.writeTextFile("photo.jpg", "jpeg-bytes")
            engine.writeTextFile("notes.md", "# Notes")
            engine.writeTextFile("archive.zip", "zip-bytes")

            val plan = engine.planOrganizeByCategory()
            assertEquals(3, plan.size)
            val preview = engine.previewMoves(plan)
            assertTrue(preview.contains("photo.jpg -> Images/photo.jpg [OK]"))
            assertTrue(preview.contains("notes.md -> Documents/notes.md [OK]"))
            assertTrue(preview.contains("archive.zip -> Archives/archive.zip [OK]"))

            val batch = engine.executeMoves("ses_1", "Organize by category", plan)
            assertEquals(3, batch.records.size)
            assertFalse(File(root, "photo.jpg").exists())
            assertTrue(File(root, "Images/photo.jpg").exists())
            assertTrue(File(root, "Documents/notes.md").exists())
            assertTrue(File(root, "Archives/archive.zip").exists())

            // Full undo restores every single file back to its original path!
            val undo = engine.undoBatch(batch)
            assertEquals(3, undo.restoredCount)
            assertTrue(undo.skipped.isEmpty())
            assertTrue(File(root, "photo.jpg").exists())
            assertTrue(File(root, "notes.md").exists())
            assertTrue(File(root, "archive.zip").exists())

            // Trash moves to .sokami-trash/ instead of hard deleting, and restores cleanly
            val trashBatch = engine.trashFile("ses_1", "notes.md")
            assertFalse(File(root, "notes.md").exists())
            assertTrue(trashBatch.records[0].targetPath.startsWith(".sokami-trash/"))
            val restoredTrash = engine.undoBatch(trashBatch)
            assertEquals(1, restoredTrash.restoredCount)
            assertEquals("# Notes", engine.readTextFile("notes.md").first)
        } finally {
            root.deleteRecursively()
        }
    }

    @Test
    fun safeWebFetchBlocksSsrfDirectDnsAndRedirectHops() = runTest {
        val ctx = ToolExecutionContext("s1", "t1") {}
        val tool = SafeWebFetchTool(
            baseClient = OkHttpClient(),
            dnsResolver = { host ->
                when (host) {
                    "rebind.example" -> listOf(InetAddress.getByName("10.0.0.5"))
                    "meta.example" -> listOf(InetAddress.getByName("169.254.169.254"))
                    else -> listOf(InetAddress.getByName("127.0.0.1"))
                }
            },
        )
        for (bad in listOf(
            "file:///etc/passwd",
            "http://user:pass@example.com/",
        )) {
            val threw = try {
                tool.execute(buildJsonObject { put("url", bad) }, ctx)
                false
            } catch (_: IOException) {
                true
            }
            assertTrue("Expected invalid URL rejection for $bad", threw)
        }
        for (bad in listOf(
            "http://localhost:7420/api/health",
            "http://127.0.0.1:7420/",
            "http://169.254.169.254/latest/meta-data/",
            "https://rebind.example/secret",
            "https://meta.example/token",
        )) {
            val errMsg = try {
                tool.execute(buildJsonObject { put("url", bad) }, ctx)
                null
            } catch (e: IOException) {
                e.message.orEmpty()
            }
            assertTrue("Expected Blocked SSRF for $bad, got: $errMsg", errMsg != null && errMsg.contains("Blocked SSRF", ignoreCase = true))
        }

        // Live loopback IP-literal URL MUST be blocked before OkHttp ever dials the socket!
        val server = MockWebServer()
        server.start(InetAddress.getByName("127.0.0.1"), 0)
        try {
            server.enqueue(MockResponse().setResponseCode(200).setBody("TOP_SECRET"))
            val directIpUrl = "http://127.0.0.1:${server.port}/secret"
            val directErr = try {
                tool.execute(buildJsonObject { put("url", directIpUrl) }, ctx)
                null
            } catch (e: IOException) {
                e.message.orEmpty()
            }
            assertTrue("Expected Blocked SSRF on live loopback IP literal, got: $directErr", directErr != null && directErr.contains("Blocked SSRF", ignoreCase = true))
            assertEquals("OkHttp must NOT dial loopback IP literal", 0, server.requestCount)

            val fakePublicUrl = "http://public.test:${server.port}/start"
            val dnsErr = try {
                tool.execute(buildJsonObject { put("url", fakePublicUrl) }, ctx)
                null
            } catch (e: IOException) {
                e.message.orEmpty()
            }
            assertTrue("Expected Blocked SSRF on DNS loopback resolution, got: $dnsErr", dnsErr != null && dnsErr.contains("Blocked SSRF", ignoreCase = true))
            assertEquals("OkHttp must NOT dial DNS-resolved loopback", 0, server.requestCount)
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun registryDropsToolImmediatelyWhenPermissionRevoked() = runTest {
        var granted = true
        val dummy = object : LocalTool {
            override val name = "notifications_list"
            override val description = "Read notifications"
            override val requiredCapability = CapabilityId.NOTIFICATIONS
            override val parametersSchema = buildJsonObject { put("type", "object") }
            override fun describeApproval(arguments: kotlinx.serialization.json.JsonObject) =
                ToolApprovalHint("Read", com.mashiro.sokami.core.RiskLevel.LOW, "r")
            override suspend fun execute(arguments: kotlinx.serialization.json.JsonObject, ctx: ToolExecutionContext) =
                ToolExecutionResult("secret notification")
        }
        val reg = LocalToolRegistry(listOf(dummy)) { granted }
        assertEquals(1, reg.availableTools().size)
        assertFalse(reg.executeGuarded("notifications_list", buildJsonObject {}, ToolExecutionContext("s", "t") {}).isError)

        // Simulate user revoking permission in Android System Settings mid-run
        granted = false
        assertTrue(reg.availableTools().isEmpty())
        val res = reg.executeGuarded("notifications_list", buildJsonObject {}, ToolExecutionContext("s", "t") {})
        assertTrue(res.isError)
        assertTrue(res.text.contains("revoked", ignoreCase = true))
    }

    @Test
    fun formatApprovalTextPreviewSanitizesControlCharsAndTruncates() {
        assertEquals("(empty)", formatApprovalTextPreview(""))
        assertEquals("(whitespace)", formatApprovalTextPreview(" \n\t\r "))
        assertEquals("\"hello world\"", formatApprovalTextPreview("hello\r\n\tworld"))
        val longText = "a".repeat(200)
        val preview = formatApprovalTextPreview(longText, maxChars = 40)
        assertTrue("Expected ellipsis truncation: $preview", preview.endsWith("…\""))
        assertEquals(43, preview.length) // quote + 40 + ellipsis + quote
    }
}
