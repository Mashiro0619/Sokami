package com.mashiro.sokami.localtools

import android.content.ContextWrapper
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.awt.Color
import java.awt.image.BufferedImage
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.util.Base64
import javax.imageio.ImageIO

class ToolImageVisionUnitTest {

    private fun makePngBytes(width: Int, height: Int): ByteArray {
        val img = BufferedImage(width, height, BufferedImage.TYPE_INT_ARGB)
        val g = img.createGraphics()
        try {
            g.color = Color(0x22, 0x55, 0x99, 0xFF)
            g.fillRect(0, 0, width, height)
            g.color = Color.WHITE
            g.fillRect(width / 4, height / 4, width / 2, height / 2)
        } finally {
            g.dispose()
        }
        val out = ByteArrayOutputStream()
        assertTrue(ImageIO.write(img, "png", out))
        return out.toByteArray()
    }

    @Test
    fun toolImageCodecDownscalesOversizedPngToMaxEdge1568AndRejectsInvalidBytes() {
        val png = makePngBytes(2160, 3840)
        val encoded = ToolImageCodec.encode(png, MAX_TOOL_IMAGE_EDGE)
        assertNotNull("Valid oversized PNG must encode cleanly", encoded)
        requireNotNull(encoded)
        assertEquals("image/jpeg", encoded.mimeType)
        assertEquals(2160, encoded.originalWidth)
        assertEquals(3840, encoded.originalHeight)
        assertEquals(882, encoded.scaledWidth)
        assertEquals(1568, encoded.scaledHeight)
        assertTrue(maxOf(encoded.scaledWidth, encoded.scaledHeight) <= MAX_TOOL_IMAGE_EDGE)

        // Verify the base64 output is a real decodable JPEG with exact scaled dimensions.
        val jpegBytes = Base64.getDecoder().decode(encoded.base64Data)
        val decoded = ImageIO.read(ByteArrayInputStream(jpegBytes))
        assertNotNull("Encoded base64 must decode as valid JPEG", decoded)
        assertEquals(882, decoded.width)
        assertEquals(1568, decoded.height)

        // Smaller capture must not be upscaled.
        val smallPng = makePngBytes(720, 1280)
        val smallEncoded = ToolImageCodec.encode(smallPng, MAX_TOOL_IMAGE_EDGE)
        requireNotNull(smallEncoded)
        assertEquals(720, smallEncoded.scaledWidth)
        assertEquals(1280, smallEncoded.scaledHeight)

        // Empty or corrupt bytes fail closed.
        assertNull(ToolImageCodec.encode(ByteArray(0), MAX_TOOL_IMAGE_EDGE))
        assertNull(ToolImageCodec.encode("not-an-image".toByteArray(), MAX_TOOL_IMAGE_EDGE))
    }

    @Test
    fun screenScreenshotReturnsScaledImageWithoutEmbeddingRawBase64InText() = runTest {
        val png = makePngBytes(1080, 2340)
        val prevDriver = AccessibilityBridge.driver
        AccessibilityBridge.driver = object : AccessibilityDriver {
            override fun readScreenTree(maxNodes: Int): String = ""
            override fun clickNodeByTextOrId(query: String): Boolean = false
            override suspend fun clickCoordinates(x: Int, y: Int): Boolean = false
            override suspend fun takeScreenshotPng(): ByteArray = png
            override fun inputText(text: String): Boolean = false
            override fun performGlobal(action: String): Boolean = false
        }
        try {
            val ctrl = VirtualDisplayController("com.mashiro.sokami", { true }, { null })
            val tools = buildAndroidDeviceTools(ContextWrapper(null), ctrl)
            val screenshotTool = tools.first { it.name == "screen_screenshot" }

            val res = screenshotTool.execute(
                buildJsonObject {},
                ToolExecutionContext("ses_1", "trn_1") {},
            )
            assertFalse(res.isError)
            assertEquals("screen", res.sensitivePlaceholderLabel)
            assertEquals(1, res.images.size)
            val img = res.images.single()
            assertEquals("image/jpeg", img.mimeType)
            assertEquals(1080, img.originalWidth)
            assertEquals(2340, img.originalHeight)
            assertEquals(724, img.scaledWidth)
            assertEquals(1568, img.scaledHeight)
            assertTrue(res.text.contains("originalWidth=1080"))
            assertTrue(res.text.contains("scaledWidth=724"))
            assertTrue(res.text.contains("scaledHeight=1568"))
            assertFalse(
                "Persisted sensitive text must NOT embed raw base64 image data",
                res.text.contains(img.base64Data.take(24)),
            )
        } finally {
            AccessibilityBridge.driver = prevDriver
        }
    }

    @Test
    fun virtualDisplayCaptureReturnsScaledImageAndTapSwipeRemapCoordinatesToPhysicalPixels() = runTest {
        val png = makePngBytes(1080, 2340)
        val taps = mutableListOf<Pair<Int, Int>>()
        val swipes = mutableListOf<List<Int>>()

        val driver = object : VirtualDisplaySidecarDriver {
            override val isBinderAlive: Boolean = true
            override fun createVirtualDisplay(width: Int, height: Int, densityDpi: Int): Int = 7
            override fun releaseVirtualDisplay(displayId: Int) = Unit
            override fun launchPackageOnDisplay(displayId: Int, packageName: String): Boolean = true
            override fun captureDisplayPng(displayId: Int): ByteArray = png
            override fun mirrorDisplayToSurface(displayId: Int, surface: android.view.Surface?): Boolean = true
            override fun acquirePowerGroupWakeLock(displayId: Int): Boolean = true
            override fun releasePowerGroupWakeLock(displayId: Int) = Unit
            override fun injectTap(displayId: Int, x: Int, y: Int): Boolean {
                taps.add(x to y)
                return true
            }
            override fun injectSwipe(displayId: Int, x1: Int, y1: Int, x2: Int, y2: Int, durationMs: Int): Boolean {
                swipes.add(listOf(x1, y1, x2, y2, durationMs))
                return true
            }
        }

        val ctrl = VirtualDisplayController("com.mashiro.sokami", { true }, { driver })
        assertTrue(ctrl.ensureDisplay(1080, 2340, 420).isSuccess)
        val tools = buildAndroidDeviceTools(ContextWrapper(null), ctrl)
        val captureTool = tools.first { it.name == "virtual_display_capture" }
        val tapTool = tools.first { it.name == "virtual_display_tap" }
        val swipeTool = tools.first { it.name == "virtual_display_swipe" }
        val execCtx = ToolExecutionContext("ses_vd", "trn_vd") {}

        // Before capture, coordinates pass through unscaled.
        val rawTap = tapTool.execute(buildJsonObject { put("x", 100); put("y", 200) }, execCtx)
        assertFalse(rawTap.isError)
        assertEquals(100 to 200, taps.last())

        // Capture downscales 1080x2340 -> 724x1568 and records coordinate mapping.
        val capRes = captureTool.execute(buildJsonObject {}, execCtx)
        assertFalse(capRes.isError)
        assertEquals("virtual_display", capRes.sensitivePlaceholderLabel)
        assertEquals(1, capRes.images.size)
        val img = capRes.images.single()
        assertEquals(1080, img.originalWidth)
        assertEquals(2340, img.originalHeight)
        assertEquals(724, img.scaledWidth)
        assertEquals(1568, img.scaledHeight)
        assertFalse(capRes.text.contains(img.base64Data.take(24)))

        // Model taps center of 724x1568 image (362, 784) -> remaps to physical center (540, 1170).
        val mappedTap = tapTool.execute(buildJsonObject { put("x", 362); put("y", 784) }, execCtx)
        assertFalse(mappedTap.isError)
        assertEquals(540 to 1170, taps.last())

        // Model swipes in scaled space -> remaps both endpoints to physical pixels.
        val mappedSwipe = swipeTool.execute(
            buildJsonObject {
                put("x1", 181)
                put("y1", 392)
                put("x2", 543)
                put("y2", 1176)
                put("durationMs", 280)
            },
            execCtx,
        )
        assertFalse(mappedSwipe.isError)
        assertEquals(listOf(270, 585, 810, 1755, 280), swipes.last())

        // Releasing the display clears any stale coordinate mapping.
        ctrl.release()
        assertNull(ctrl.currentCaptureMapping())
    }
}
