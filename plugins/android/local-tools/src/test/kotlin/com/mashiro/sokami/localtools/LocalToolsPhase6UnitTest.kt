package com.mashiro.sokami.localtools

import com.mashiro.sokami.core.VirtualDisplayRoutingMode
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.File
import java.nio.file.Files

class LocalToolsPhase6UnitTest {

    @Test
    fun virtualDisplayControllerResetsStaleDisplayWhenSidecarGenerationChanges() {
        var nextDisplayId = 10
        var activeDriverAlive = true
        val releasedIds = mutableListOf<Int>()

        fun makeDriver(): VirtualDisplaySidecarDriver = object : VirtualDisplaySidecarDriver {
            override val isBinderAlive: Boolean get() = activeDriverAlive
            override fun createVirtualDisplay(width: Int, height: Int, densityDpi: Int): Int = nextDisplayId++
            override fun releaseVirtualDisplay(displayId: Int) { releasedIds.add(displayId) }
            override fun launchPackageOnDisplay(displayId: Int, packageName: String): Boolean = true
            override fun captureDisplayPng(displayId: Int): ByteArray = byteArrayOf(1, 2)
            override fun mirrorDisplayToSurface(displayId: Int, surface: android.view.Surface?): Boolean = true
            override fun acquirePowerGroupWakeLock(displayId: Int): Boolean = true
            override fun releasePowerGroupWakeLock(displayId: Int) = Unit
        }

        var currentDriver = makeDriver()
        val ctrl = VirtualDisplayController(
            selfPackage = "com.mashiro.sokami",
            isDeviceSupportedFn = { true },
            driverProvider = { currentDriver },
        )

        val d1 = ctrl.launchApp("com.example.alpha").getOrThrow()
        assertEquals(10, d1)
        assertTrue(ctrl.status.value.active)

        // Simulate sidecar process crash + new binder instance (new generation)
        activeDriverAlive = false
        currentDriver = makeDriver()
        activeDriverAlive = true

        val d2 = ctrl.launchApp("com.example.beta").getOrThrow()
        assertEquals(11, d2)
        assertEquals("com.example.beta", ctrl.status.value.activePackage)
        assertEquals(11, ctrl.status.value.displayId)
    }

    @Test
    fun virtualDisplayControllerFailsClosedWhenDeviceUnsupportedOrDriverNull() {
        val unsupported = VirtualDisplayController(
            selfPackage = "com.mashiro.sokami",
            isDeviceSupportedFn = { false },
            driverProvider = { null },
        )
        assertTrue(unsupported.launchApp("com.example.app").isFailure)
        assertFalse(unsupported.status.value.active)

        val noDriver = VirtualDisplayController(
            selfPackage = "com.mashiro.sokami",
            isDeviceSupportedFn = { true },
            driverProvider = { null },
        )
        assertTrue(noDriver.launchApp("com.example.app").isFailure)
    }

    @Test
    fun overlayVisibilityGuardRefCountsNestedCallsAndRestoresOnException() {
        OverlayVisibilityGuard.resetForTest()
        val events = mutableListOf<Boolean>()
        OverlayVisibilityGuard.onToggleHidden = { events.add(it) }
        try {
            try {
                OverlayVisibilityGuard.withOverlayHidden {
                    assertEquals(1, OverlayVisibilityGuard.currentDepthForTest())
                    OverlayVisibilityGuard.withOverlayHidden {
                        assertEquals(2, OverlayVisibilityGuard.currentDepthForTest())
                    }
                    assertEquals(1, OverlayVisibilityGuard.currentDepthForTest())
                    assertEquals("Inner exit must not restore overlay early", listOf(true), events)
                    throw IllegalStateException("boom")
                }
                fail("Expected exception propagation")
            } catch (_: IllegalStateException) {
                // expected
            }
            assertEquals(0, OverlayVisibilityGuard.currentDepthForTest())
            assertEquals(listOf(true, false), events)
        } finally {
            OverlayVisibilityGuard.onToggleHidden = null
            OverlayVisibilityGuard.resetForTest()
        }
    }

    @Test
    fun overlayVisibilityGuardSuspendRefCountsNestedCallsCleanly() = runTest {
        OverlayVisibilityGuard.resetForTest()
        val events = mutableListOf<Boolean>()
        OverlayVisibilityGuard.onToggleHiddenSuspend = { events.add(it) }
        try {
            val result = OverlayVisibilityGuard.withOverlayHiddenSuspend {
                OverlayVisibilityGuard.withOverlayHiddenSuspend {
                    assertEquals(2, OverlayVisibilityGuard.currentDepthForTest())
                    "ok"
                }
            }
            assertEquals("ok", result)
            assertEquals(0, OverlayVisibilityGuard.currentDepthForTest())
            assertEquals(listOf(true, false), events)
        } finally {
            OverlayVisibilityGuard.onToggleHiddenSuspend = null
            OverlayVisibilityGuard.resetForTest()
        }
    }

    @Test
    fun workspaceFileEngineListsNestedDirectoriesAndPlansCategoryMoves() {
        val root = Files.createTempDirectory("sokami-ws-p6").toFile()
        try {
            val engine = WorkspaceFileEngine(root)
            engine.writeTextFile("src/main/App.kt", "fun main() = Unit")
            engine.writeTextFile("README.md", "# Hello")
            File(root, "photo.png").writeBytes(byteArrayOf(0x00, 0x01, 0x02, 0x7F))

            val rootItems = engine.listFiles("", maxDepth = 3)
            assertTrue(rootItems.any { it.contains("src/") })
            assertTrue(rootItems.any { it.contains("README.md") })
            assertTrue(rootItems.any { it.contains("src/main/App.kt") })

            val subItems = engine.listFiles("src/main")
            assertEquals(1, subItems.size)
            assertTrue(subItems.single().contains("src/main/App.kt"))

            val (text, truncated) = engine.readTextFile("src/main/App.kt")
            assertEquals("fun main() = Unit", text)
            assertFalse(truncated)

            val plan = engine.planOrganizeByCategory("")
            assertTrue(plan.any { it.source == "README.md" && it.target == "Documents/README.md" })
            assertTrue(plan.any { it.source == "photo.png" && it.target == "Images/photo.png" })
            assertTrue(engine.previewMoves(plan).contains("OK"))
        } finally {
            root.deleteRecursively()
        }
    }

    @Test
    fun workspaceFileEngineUndoSkipsMissingTargetCleanly() {
        val root = Files.createTempDirectory("sokami-ws-undo").toFile()
        try {
            val engine = WorkspaceFileEngine(root)
            engine.writeTextFile("a.txt", "data")
            val batch = engine.executeMoves("s1", "Move", listOf(MoveSpec("a.txt", "sub/a.txt")))
            // Externally remove moved file before undo
            File(root, "sub/a.txt").delete()
            val report = engine.undoBatch(batch)
            assertEquals(0, report.restoredCount)
            assertEquals(1, report.skipped.size)
        } finally {
            root.deleteRecursively()
        }
    }

    @Test
    fun romKeepAliveDetectsAllMajorAndroidOems() {
        assertEquals(RomKeepAlive.Vendor.Samsung, RomKeepAlive.detect("samsung", "samsung") { null }.vendor)
        assertEquals(RomKeepAlive.Vendor.Oppo, RomKeepAlive.detect("OPPO", "OPPO") { null }.vendor)
        assertEquals(RomKeepAlive.Vendor.OnePlus, RomKeepAlive.detect("OnePlus", "OnePlus") { null }.vendor)
        assertEquals(RomKeepAlive.Vendor.Vivo, RomKeepAlive.detect("vivo", "vivo") { null }.vendor)
        assertEquals(RomKeepAlive.Vendor.Honor, RomKeepAlive.detect("HONOR", "HONOR") { null }.vendor)
        assertEquals(RomKeepAlive.Vendor.Huawei, RomKeepAlive.detect("HUAWEI", "HUAWEI") { null }.vendor)

        val colorOs = RomKeepAlive.detect("OPPO", "OPPO") { k -> if (k == "ro.build.version.oplusrom") "V15.0" else null }
        assertTrue(colorOs.label(zh = false).contains("ColorOS"))
    }

    @Test
    fun displayTiersCoverSdk34To36AndTrustedFallback() {
        val sdk36 = DisplayTiers.tiers(sdk = 36, skipTrusted = false)
        assertTrue(sdk36.isNotEmpty())
        assertTrue(DisplayTiers.trusted(sdk36.first()))
        val noTrusted = DisplayTiers.tiers(sdk = 36, skipTrusted = true)
        assertTrue(noTrusted.none { DisplayTiers.trusted(it) })
        assertFalse(DisplayTiers.reclaimMainFocus(focused = 0, ownFocusDisplays = setOf(2), mainOn = false))
    }

    @Test
    fun takeoverBridgeReplacesPendingRequestAndHandlesBlankReason() {
        TakeoverBridge.clear()
        val first = TakeoverBridge.request("   ", packageName = "com.example.a", displayId = 1)
        assertEquals("Manual user interaction required", first.reason)
        assertEquals(first, TakeoverBridge.pending.value)

        val second = TakeoverBridge.request("Complete CAPTCHA", packageName = "com.example.b", displayId = 2)
        assertEquals("Complete CAPTCHA", TakeoverBridge.pending.value?.reason)
        assertEquals("com.example.b", TakeoverBridge.pending.value?.packageName)

        TakeoverBridge.clear()
        assertNull(TakeoverBridge.pending.value)
    }

    @Test
    fun virtualDisplayControllerRespectsRoutingModeTransitions() {
        val ctrl = VirtualDisplayController(
            selfPackage = "com.mashiro.sokami",
            isDeviceSupportedFn = { true },
            driverProvider = { null },
        )
        assertEquals(VirtualDisplayRoutingMode.AUTO, ctrl.status.value.routingMode)
        ctrl.setRoutingMode(VirtualDisplayRoutingMode.VIRTUAL_ONLY)
        assertEquals(VirtualDisplayRoutingMode.VIRTUAL_ONLY, ctrl.status.value.routingMode)
        ctrl.setRoutingMode(VirtualDisplayRoutingMode.FOREGROUND_ONLY)
        assertEquals(VirtualDisplayRoutingMode.FOREGROUND_ONLY, ctrl.status.value.routingMode)
    }

    @Test
    fun shizukuDriverRejectsInvalidPackageNamesAndQuotesShellText() {
        val cmds = mutableListOf<List<String>>()
        val transport = object : ShizukuShellTransport {
            override val isAlive: Boolean = true
            override val shellUid: Int = 2000
            override fun exec(command: Array<String>, timeoutMs: Long): ShellCommandResult {
                cmds.add(command.toList())
                return ShellCommandResult(0, ByteArray(0))
            }
        }
        val driver = ShizukuVirtualDisplayDriver(context = null, transport = transport)
        assertFalse(driver.launchPackageOnDisplay(3, ""))
        assertFalse(driver.launchPackageOnDisplay(3, "bad package"))
        assertFalse(driver.launchPackageOnDisplay(3, "../etc"))
        assertTrue(driver.injectText(3, "a b c"))
        assertNotNull(cmds.firstOrNull { it.contains("a%sb%sc") })
    }

    @Test
    fun shizukuDriverRoutesUnicodePercentAndNewlinesViaClipboardPaste() {
        val cmds = mutableListOf<List<String>>()
        val pastedClips = mutableListOf<String>()
        val transport = object : ShizukuShellTransport {
            override val isAlive: Boolean = true
            override val shellUid: Int = 2000
            override fun exec(command: Array<String>, timeoutMs: Long): ShellCommandResult {
                cmds.add(command.toList())
                return ShellCommandResult(0, ByteArray(0))
            }
        }
        val driver = ShizukuVirtualDisplayDriver(
            context = null,
            transport = transport,
            clipboardWriter = { text ->
                pastedClips.add(text)
                true
            },
        )

        assertFalse(VirtualDisplayTextInput.requiresClipboardPaste("hello world 123"))
        assertTrue(VirtualDisplayTextInput.requiresClipboardPaste("你好世界"))
        assertTrue(VirtualDisplayTextInput.requiresClipboardPaste("100% done"))
        assertTrue(VirtualDisplayTextInput.requiresClipboardPaste("line1\nline2"))

        // Pure ASCII without `%` continues to use `input -d <id> text` without touching clipboard.
        assertTrue(driver.injectText(7, "hello world"))
        assertTrue(pastedClips.isEmpty())
        assertEquals(listOf("input", "-d", "7", "text", "hello%sworld"), cmds.last())

        // CJK, literal `%`, and multiline inputs MUST use clipboard + KEYCODE_PASTE (279), never `input text`.
        for (sample in listOf("你好，Sokami", "50% off", "first\nsecond")) {
            val beforeCmdCount = cmds.size
            assertTrue(driver.injectText(7, sample))
            assertEquals(sample, pastedClips.last())
            val issued = cmds.subList(beforeCmdCount, cmds.size)
            assertFalse("Must not invoke `input text` for $sample", issued.any { it.contains("text") })
            assertEquals(listOf("input", "-d", "7", "keyevent", "279"), issued.last())
        }
    }

    @Test
    fun formatApprovalTextPreviewHandlesUnicodeAndBoundaries() {
        assertEquals("\"你好世界\"", formatApprovalTextPreview("你好世界", maxChars = 10))
        val exact = "a".repeat(20)
        assertEquals("\"$exact\"", formatApprovalTextPreview(exact, maxChars = 20))
    }
}
