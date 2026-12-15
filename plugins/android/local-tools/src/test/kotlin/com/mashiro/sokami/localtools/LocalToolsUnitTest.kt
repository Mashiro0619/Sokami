package com.mashiro.sokami.localtools

import com.mashiro.sokami.core.CapabilityId
import com.mashiro.sokami.localtools.adb.AdbConnection
import com.mashiro.sokami.localtools.adb.AdbKey
import com.mashiro.sokami.localtools.adb.AdbMessage
import com.mashiro.sokami.localtools.adb.ShellPacket
import com.mashiro.sokami.localtools.adb.Spake2
import kotlinx.coroutines.test.runTest
import java.io.ByteArrayInputStream
import java.io.DataInputStream
import java.security.SecureRandom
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
    fun malformedArgumentsCannotWriteOrImplicitlyOrganizeFiles() = runTest {
        val root = Files.createTempDirectory("sokami-bad-file-args").toFile()
        try {
            val engine = WorkspaceFileEngine(root)
            engine.writeTextFile("readme.txt", "keep")
            val registry = LocalToolRegistry(buildFileTools(engine, null)) { true }
            val ctx = ToolExecutionContext("session", "turn") { error("No batch should be created") }
            for (args in listOf(
                buildJsonObject { put("path", "readme.txt") },
                buildJsonObject { put("path", "readme.txt"); put("content", false) },
            )) assertTrue(registry.executeGuarded("write_text_file", args, ctx).isError)
            val args = buildJsonObject { put("moves", "bad") }
            assertTrue(registry.executeGuarded("organize_move_files", args, ctx).isError)
            assertEquals("keep", File(root, "readme.txt").readText())
        } finally {
            root.deleteRecursively()
        }
    }

    @Test
    fun partialUndoRetriesOnlyRemainingMovesAndKeepsPreexistingDirectories() {
        val root = Files.createTempDirectory("sokami-partial-undo").toFile()
        try {
            val engine = WorkspaceFileEngine(root)
            File(root, "existing").mkdir()
            engine.writeTextFile("a", "a")
            engine.writeTextFile("b", "b")
            var batch = engine.executeMoves(null, "test", listOf(
                MoveSpec("a", "existing/new/a"), MoveSpec("b", "existing/new/b"),
            ))
            engine.writeTextFile("a", "manual")
            val first = engine.undoBatch(batch) { index ->
                val records = batch.records.toMutableList()
                records[index] = records[index].copy(restored = true)
                batch = batch.copy(records = records)
            }
            assertEquals(1, first.skipped.size)
            assertEquals("manual", File(root, "a").readText())
            assertTrue(File(root, "a").renameTo(File(root, "manual")))
            val second = engine.undoBatch(batch)
            assertTrue(second.skipped.isEmpty())
            assertEquals(1, second.restoredCount)
            assertEquals("b", File(root, "b").readText())
            assertTrue(File(root, "existing").isDirectory)
            assertFalse(File(root, "existing/new").exists())
        } finally {
            root.deleteRecursively()
        }
    }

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

    @Test
    fun virtualDisplayControllerEnforcesSecurityPolicyAndSidecarLifecycle() {
        var releasedId: Int? = null
        var wakeReleased: Int? = null
        val launched = mutableListOf<Pair<Int, String>>()
        val fakeDriver = object : VirtualDisplaySidecarDriver {
            override var isBinderAlive: Boolean = true
            override fun createVirtualDisplay(width: Int, height: Int, densityDpi: Int): Int = 42
            override fun releaseVirtualDisplay(displayId: Int) { releasedId = displayId }
            override fun launchPackageOnDisplay(displayId: Int, packageName: String): Boolean {
                launched.add(displayId to packageName)
                return true
            }
            override fun captureDisplayPng(displayId: Int): ByteArray = byteArrayOf(1, 2, 3)
            override fun mirrorDisplayToSurface(displayId: Int, surface: android.view.Surface?): Boolean = true
            override fun acquirePowerGroupWakeLock(displayId: Int): Boolean = true
            override fun releasePowerGroupWakeLock(displayId: Int) { wakeReleased = displayId }
        }

        val ctrl = VirtualDisplayController(
            selfPackage = "com.mashiro.sokami",
            isDeviceSupportedFn = { true },
            driverProvider = { fakeDriver },
        )

        // Blocks self and sensitive Android packages fail-closed
        assertTrue(ctrl.launchApp("com.mashiro.sokami").isFailure)
        assertTrue(ctrl.launchApp("com.android.settings").isFailure)
        assertTrue(ctrl.launchApp("moe.shizuku.privileged.api").isFailure)

        // Launches ordinary app on allocated virtual display #42
        val ok = ctrl.launchApp("com.example.notes")
        assertTrue(ok.isSuccess)
        assertEquals(42, ok.getOrNull())
        assertEquals(listOf(42 to "com.example.notes"), launched)
        assertEquals(true, ctrl.status.value.active)
        assertEquals("com.example.notes", ctrl.status.value.activePackage)

        // Respects FOREGROUND_ONLY routing mode
        ctrl.setRoutingMode(com.mashiro.sokami.core.VirtualDisplayRoutingMode.FOREGROUND_ONLY)
        assertTrue(ctrl.launchApp("com.example.other").isFailure)

        // Cleanly releases wake lock and virtual display
        ctrl.release()
        assertEquals(42, releasedId)
        assertEquals(42, wakeReleased)
        assertEquals(false, ctrl.status.value.active)
    }

    @Test
    fun shizukuVirtualDisplayDriverExecutesLaunchAndScreencapOverShellTransport() {
        val ranCommands = mutableListOf<List<String>>()
        val fakeTransport = object : ShizukuShellTransport {
            override val isAlive: Boolean = true
            override val shellUid: Int = 2000
            override fun exec(command: Array<String>, timeoutMs: Long): ShellCommandResult {
                ranCommands.add(command.toList())
                return if (command.firstOrNull() == "screencap") {
                    ShellCommandResult(0, byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47))
                } else {
                    ShellCommandResult(0, "Starting: Intent".toByteArray())
                }
            }
        }
        val driver = ShizukuVirtualDisplayDriver(context = null, transport = fakeTransport)
        assertTrue(driver.isBinderAlive)
        assertFalse("Rejects malformed shell injection package name", driver.launchPackageOnDisplay(7, "com.foo; rm -rf /"))
        assertTrue(driver.launchPackageOnDisplay(7, "com.example.reader"))
        assertTrue(ranCommands.any { it.contains("--display") && it.contains("7") && it.contains("com.example.reader") })
        val png = driver.captureDisplayPng(7)
        assertTrue(png != null && png.size == 4)
        assertTrue(ranCommands.any { it == listOf("screencap", "-d", "7", "-p") })
        assertTrue(driver.injectTap(7, 120, 340))
        assertTrue(driver.injectSwipe(7, 10, 20, 300, 400, 250))
        assertTrue(driver.injectText(7, "hello world"))
        assertTrue(ranCommands.any { it == listOf("input", "-d", "7", "tap", "120", "340") })
        assertTrue(ranCommands.any { it == listOf("input", "-d", "7", "swipe", "10", "20", "300", "400", "250") })
        assertTrue(ranCommands.any { it == listOf("input", "-d", "7", "text", "hello%sworld") })
    }

    @Test
    fun spake2AgreesOnSharedKeyAndRejectsWrongPasswordOrInvalidPoint() {
        val aliceName = "adb pair client\u0000".toByteArray()
        val bobName = "adb pair server\u0000".toByteArray()
        val pass = "482913".toByteArray()
        val alice = Spake2(Spake2.Role.Alice, aliceName, bobName, SecureRandom())
        val bob = Spake2(Spake2.Role.Bob, bobName, aliceName, SecureRandom())

        val msgA = alice.generateMessage(pass)
        val msgB = bob.generateMessage(pass)
        assertEquals(32, msgA.size)
        assertEquals(32, msgB.size)

        val keyA = alice.processMessage(msgB)
        val keyB = bob.processMessage(msgA)
        assertEquals(64, keyA.size)
        assertTrue("Alice and Bob must derive identical SPAKE2 shared secrets", keyA.contentEquals(keyB))

        // Different password yields completely different shared secret
        val aliceWrong = Spake2(Spake2.Role.Alice, aliceName, bobName, SecureRandom())
        val bobRight = Spake2(Spake2.Role.Bob, bobName, aliceName, SecureRandom())
        val wMsgA = aliceWrong.generateMessage("000000".toByteArray())
        val rMsgB = bobRight.generateMessage(pass)
        assertFalse(aliceWrong.processMessage(rMsgB).contentEquals(bobRight.processMessage(wMsgA)))

        // Wrong-length peer message throws
        val aliceBad = Spake2(Spake2.Role.Alice, aliceName, bobName, SecureRandom())
        aliceBad.generateMessage(pass)
        try {
            aliceBad.processMessage(ByteArray(16))
            fail("Should reject non-32-byte SPAKE2 peer message")
        } catch (_: IllegalArgumentException) {
            // expected
        }
    }

    @Test
    fun adbKeyGeneratesValidAndroidPubkeyAndSelfSignedCertAndPersists() {
        val dir = Files.createTempDirectory("sokami-adbkey-test").toFile()
        try {
            val file = File(dir, "adbkey")
            val key1 = AdbKey.loadOrCreate(file, "sokami@test")
            assertTrue(file.isFile)
            val pubBytes = AdbKey.encodeAndroidPubkey(key1.publicKey)
            assertEquals(4 + 4 + 64 * 8 + 4, pubBytes.size) // 524 bytes exact Android RSAPublicKey wire size
            assertTrue(key1.adbPublicKey.endsWith(" sokami@test"))
            val sig = key1.signToken(ByteArray(20) { it.toByte() })
            assertEquals(256, sig.size)
            val cert = key1.certificate
            cert.checkValidity()
            assertTrue(cert.subjectX500Principal.name.contains("CN="))

            // Reloading from disk returns identical RSA key modulus
            val key2 = AdbKey.loadOrCreate(file, "sokami@test")
            assertEquals(key1.publicKey.modulus, key2.publicKey.modulus)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun adbMessageAndShellPacketReassembleChunkedFrames() {
        val original = AdbMessage(AdbMessage.CNXN, AdbMessage.VERSION, AdbMessage.MAX_PAYLOAD, "device::features=shell_v2,cmd".toByteArray())
        val encoded = original.encode()
        val decoded = AdbMessage.read(DataInputStream(ByteArrayInputStream(encoded)))
        assertEquals(AdbMessage.CNXN, decoded.command)
        assertEquals(AdbMessage.VERSION, decoded.arg0)
        assertEquals(setOf("shell_v2", "cmd"), AdbConnection.parseFeatures(String(decoded.data)))

        val stream = ShellPacket.encode(ShellPacket.STDOUT, "hello ".toByteArray()) +
            ShellPacket.encode(ShellPacket.STDERR, "warn".toByteArray()) +
            ShellPacket.encode(ShellPacket.STDOUT, "world".toByteArray()) +
            ShellPacket.encode(ShellPacket.EXIT, byteArrayOf(0))
        val decoder = ShellPacket.Decoder()
        val packets = mutableListOf<Pair<Int, ByteArray>>()
        // Feed 3 bytes at a time to test split headers & payloads
        var i = 0
        while (i < stream.size) {
            val end = (i + 3).coerceAtMost(stream.size)
            decoder.feed(stream.copyOfRange(i, end)) { id, payload -> packets.add(id to payload) }
            i = end
        }
        assertEquals(4, packets.size)
        assertEquals("hello world", packets.filter { it.first == ShellPacket.STDOUT }.joinToString("") { String(it.second) })
        assertEquals("warn", String(packets.first { it.first == ShellPacket.STDERR }.second))
        assertEquals(0, packets.last().second[0].toInt())
    }

    @Test
    fun displayTiersAndRomKeepAliveHandleSdkAndVendorRules() {
        val tiers34 = DisplayTiers.tiers(sdk = 34, skipTrusted = false)
        assertTrue(DisplayTiers.trusted(tiers34.first()))
        assertTrue(DisplayTiers.ownFocus(tiers34.first()))
        val tiersUntrusted = DisplayTiers.tiers(sdk = 35, skipTrusted = true)
        assertTrue(tiersUntrusted.all { !DisplayTiers.trusted(it) })
        assertTrue(DisplayTiers.trustedDenied(tiers34.first(), SecurityException("Caller lacks ADD_TRUSTED_DISPLAY for trusted virtual display")))
        assertFalse(DisplayTiers.trustedDenied(tiersUntrusted.first(), SecurityException("ADD_TRUSTED_DISPLAY")))
        assertTrue(DisplayTiers.reclaimMainFocus(focused = 5, ownFocusDisplays = setOf(5), mainOn = true))
        assertFalse(DisplayTiers.reclaimMainFocus(focused = 0, ownFocusDisplays = setOf(5), mainOn = true))

        val hyperOs = RomKeepAlive.detect("Xiaomi", "Redmi") { k -> if (k == "ro.mi.os.version.name") "OS2.0.5" else null }
        assertEquals(RomKeepAlive.Vendor.Xiaomi, hyperOs.vendor)
        assertEquals("HyperOS 2.0.5", hyperOs.os)
        assertTrue(hyperOs.label(zh = true).contains("HyperOS 2.0.5"))

        val pixel = RomKeepAlive.detect("Google", "google") { null }
        assertEquals(RomKeepAlive.Vendor.Google, pixel.vendor)
    }

    @Test
    fun takeoverBridgeAndOverlayVisibilityGuardWorkCleanly() {
        TakeoverBridge.clear()
        val req = TakeoverBridge.request("Please complete 2FA login", packageName = "com.example.bank", displayId = 9)
        assertEquals("Please complete 2FA login", TakeoverBridge.pending.value?.reason)
        assertEquals(req.id, TakeoverBridge.pending.value?.id)
        TakeoverBridge.clear()
        assertEquals(null, TakeoverBridge.pending.value)

        val states = mutableListOf<Boolean>()
        OverlayVisibilityGuard.onToggleHidden = { states.add(it) }
        try {
            val res = OverlayVisibilityGuard.withOverlayHidden { "captured" }
            assertEquals("captured", res)
            assertEquals(listOf(true, false), states)
        } finally {
            OverlayVisibilityGuard.onToggleHidden = null
        }
    }

    @Test
    fun adbConnectionExemptsSocketTimeoutFromNotPairedAndSendsClseOnExecTimeout() {
        val dir = Files.createTempDirectory("sokami-adb-s12").toFile()
        try {
            val key = AdbKey.loadOrCreate(File(dir, "adbkey"), "sokami@test")

            // 1. F-P1-75: SocketTimeoutException during TLS handshake MUST NOT be reclassified as AdbNotPairedException.
            java.net.ServerSocket(0, 1, InetAddress.getByName("127.0.0.1")).use { ss ->
                val serverThread = Thread {
                    runCatching {
                        ss.accept().use { s ->
                            val inp = DataInputStream(s.getInputStream())
                            val out = s.getOutputStream()
                            val cnxn = AdbMessage.read(inp)
                            if (cnxn.command == AdbMessage.CNXN) {
                                out.write(AdbMessage(AdbMessage.STLS, AdbMessage.STLS_VERSION, 0).encode())
                                out.flush()
                                // Read client STLS echo, then stall without completing TLS ServerHello.
                                AdbMessage.read(inp)
                                Thread.sleep(1_500L)
                            }
                        }
                    }
                }.apply { isDaemon = true; start() }
                try {
                    AdbConnection.open("127.0.0.1", ss.localPort, key, timeoutMs = 250)
                    fail("Expected SocketTimeoutException when TLS peer stalls")
                } catch (e: java.net.SocketTimeoutException) {
                    // Expected: preserved as SocketTimeoutException, NOT wrapped as AdbNotPairedException.
                } catch (e: com.mashiro.sokami.localtools.adb.AdbNotPairedException) {
                    fail("TLS handshake timeout must NOT be misclassified as AdbNotPairedException: ${e.message}")
                } finally {
                    serverThread.interrupt()
                }
            }

            // 2. F-P1-75: exec() timeout MUST send CLSE(local, remote) in finally so adbd does not leak the shell stream.
            val receivedClse = java.util.concurrent.CompletableFuture<AdbMessage>()
            java.net.ServerSocket(0, 1, InetAddress.getByName("127.0.0.1")).use { ss ->
                val serverThread = Thread {
                    runCatching {
                        ss.accept().use { s ->
                            val inp = DataInputStream(s.getInputStream())
                            val out = s.getOutputStream()
                            val cnxn = AdbMessage.read(inp)
                            assertEquals(AdbMessage.CNXN, cnxn.command)
                            out.write(
                                AdbMessage(
                                    AdbMessage.CNXN,
                                    AdbMessage.VERSION,
                                    AdbMessage.MAX_PAYLOAD,
                                    "device::features=shell_v2".toByteArray(),
                                ).encode(),
                            )
                            out.flush()
                            val open = AdbMessage.read(inp)
                            assertEquals(AdbMessage.OPEN, open.command)
                            val localId = open.arg0
                            val remoteId = 77
                            out.write(AdbMessage(AdbMessage.OKAY, remoteId, localId).encode())
                            out.flush()
                            // Drain CLOSE_STDIN WRTE and wait for CLSE triggered by exec() timeout.
                            while (!Thread.currentThread().isInterrupted) {
                                val next = AdbMessage.read(inp)
                                if (next.command == AdbMessage.CLSE) {
                                    receivedClse.complete(next)
                                    break
                                }
                            }
                        }
                    }
                }.apply { isDaemon = true; start() }

                AdbConnection.open("127.0.0.1", ss.localPort, key, timeoutMs = 2_000).use { conn ->
                    val res = conn.exec("sleep 60", timeoutMs = 150L)
                    assertEquals(AdbConnection.TIMED_OUT, res.exitCode)
                    val clse = receivedClse.get(2, java.util.concurrent.TimeUnit.SECONDS)
                    assertEquals(AdbMessage.CLSE, clse.command)
                    assertEquals(77, clse.arg1)
                }
                serverThread.interrupt()
            }
        } finally {
            dir.deleteRecursively()
        }
    }
}
