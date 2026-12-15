package com.mashiro.sokami.localtools

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.util.Base64
import kotlin.math.roundToInt

/** Maximum long edge (in pixels) sent to vision models for on-device screen captures. */
const val MAX_TOOL_IMAGE_EDGE = 1568

/** Default JPEG quality used when encoding downscaled screen captures for model transport. */
const val DEFAULT_TOOL_IMAGE_JPEG_QUALITY = 82

data class ScaledDimensions(
    val originalWidth: Int,
    val originalHeight: Int,
    val scaledWidth: Int,
    val scaledHeight: Int,
)

/**
 * Bidirectional pixel coordinate mapping between a downscaled screenshot returned to the model
 * and the underlying physical display resolution.
 */
data class CaptureCoordinateMapping(
    val originalWidth: Int,
    val originalHeight: Int,
    val scaledWidth: Int,
    val scaledHeight: Int,
) {
    val isScaled: Boolean
        get() = originalWidth > 0 && originalHeight > 0 &&
            scaledWidth > 0 && scaledHeight > 0 &&
            (originalWidth != scaledWidth || originalHeight != scaledHeight)

    /** Remaps coordinates from the model's scaled screenshot space back into physical display pixels. */
    fun toPhysicalPoint(x: Int, y: Int): Pair<Int, Int> {
        if (originalWidth <= 0 || originalHeight <= 0 || scaledWidth <= 0 || scaledHeight <= 0) {
            return x to y
        }
        if (!isScaled) {
            return x.coerceIn(0, originalWidth - 1) to y.coerceIn(0, originalHeight - 1)
        }
        val px = (x.toDouble() * originalWidth.toDouble() / scaledWidth.toDouble())
            .roundToInt()
            .coerceIn(0, originalWidth - 1)
        val py = (y.toDouble() * originalHeight.toDouble() / scaledHeight.toDouble())
            .roundToInt()
            .coerceIn(0, originalHeight - 1)
        return px to py
    }
}

fun interface ToolImageEncoder {
    fun encode(rawBytes: ByteArray, maxEdge: Int): ToolImagePayload?
}

/**
 * Downscales captured PNG/JPEG bytes so the longest edge is at most [MAX_TOOL_IMAGE_EDGE]
 * and compresses them to JPEG for compact vision model transport.
 */
object ToolImageCodec : ToolImageEncoder {
    fun computeScaledDimensions(width: Int, height: Int, maxEdge: Int = MAX_TOOL_IMAGE_EDGE): ScaledDimensions {
        if (width <= 0 || height <= 0 || maxEdge <= 0) {
            return ScaledDimensions(0, 0, 0, 0)
        }
        val longest = maxOf(width, height)
        if (longest <= maxEdge) {
            return ScaledDimensions(width, height, width, height)
        }
        val scale = maxEdge.toDouble() / longest.toDouble()
        val scaledW = (width * scale).roundToInt().coerceIn(1, maxEdge)
        val scaledH = (height * scale).roundToInt().coerceIn(1, maxEdge)
        return ScaledDimensions(width, height, scaledW, scaledH)
    }

    override fun encode(rawBytes: ByteArray, maxEdge: Int): ToolImagePayload? {
        if (rawBytes.isEmpty()) return null
        val limit = maxEdge.coerceAtLeast(1)
        encodeWithAndroidBitmap(rawBytes, limit)?.let { return it }
        return encodeWithJvmImageIoFallback(rawBytes, limit)
    }

    private fun encodeWithAndroidBitmap(rawBytes: ByteArray, maxEdge: Int): ToolImagePayload? {
        val decoded = runCatching { BitmapFactory.decodeByteArray(rawBytes, 0, rawBytes.size) }.getOrNull()
            ?: return null
        var scaled: Bitmap? = null
        try {
            val origW = decoded.width
            val origH = decoded.height
            if (origW <= 0 || origH <= 0) return null
            val dims = computeScaledDimensions(origW, origH, maxEdge)
            val target = if (dims.scaledWidth != origW || dims.scaledHeight != origH) {
                Bitmap.createScaledBitmap(decoded, dims.scaledWidth, dims.scaledHeight, true).also {
                    if (it !== decoded) scaled = it
                }
            } else {
                decoded
            }
            val out = ByteArrayOutputStream()
            if (!target.compress(Bitmap.CompressFormat.JPEG, DEFAULT_TOOL_IMAGE_JPEG_QUALITY, out)) {
                return null
            }
            val jpegBytes = out.toByteArray()
            if (jpegBytes.isEmpty()) return null
            return ToolImagePayload(
                mimeType = "image/jpeg",
                base64Data = Base64.getEncoder().encodeToString(jpegBytes),
                originalWidth = dims.originalWidth,
                originalHeight = dims.originalHeight,
                scaledWidth = dims.scaledWidth,
                scaledHeight = dims.scaledHeight,
            )
        } finally {
            scaled?.let { try { it.recycle() } catch (_: Throwable) {} }
            try { decoded.recycle() } catch (_: Throwable) {}
        }
    }

    /**
     * Pure JVM fallback used only when running Android local unit tests under `isReturnDefaultValues = true`
     * (where `BitmapFactory.decodeByteArray` returns `null`). Never invoked on real Android devices because
     * `encodeWithAndroidBitmap` handles all valid bitmaps first.
     */
    private fun encodeWithJvmImageIoFallback(rawBytes: ByteArray, maxEdge: Int): ToolImagePayload? = runCatching {
        val imageIoClass = Class.forName("javax.imageio.ImageIO")
        val readMethod = imageIoClass.getMethod("read", java.io.InputStream::class.java)
        val src = readMethod.invoke(null, ByteArrayInputStream(rawBytes)) ?: return null
        val bufferedImageClass = Class.forName("java.awt.image.BufferedImage")
        val renderedImageClass = Class.forName("java.awt.image.RenderedImage")
        val imageClass = Class.forName("java.awt.Image")
        val origW = (bufferedImageClass.getMethod("getWidth").invoke(src) as Int)
        val origH = (bufferedImageClass.getMethod("getHeight").invoke(src) as Int)
        if (origW <= 0 || origH <= 0) return null

        val dims = computeScaledDimensions(origW, origH, maxEdge)
        val typeIntRgb = bufferedImageClass.getField("TYPE_INT_RGB").getInt(null)
        val dst = bufferedImageClass
            .getConstructor(Int::class.javaPrimitiveType, Int::class.javaPrimitiveType, Int::class.javaPrimitiveType)
            .newInstance(dims.scaledWidth, dims.scaledHeight, typeIntRgb)
        val graphics = bufferedImageClass.getMethod("createGraphics").invoke(dst)
        try {
            val scaleSmooth = imageClass.getField("SCALE_SMOOTH").getInt(null)
            val drawnSource = if (dims.scaledWidth != origW || dims.scaledHeight != origH) {
                imageClass
                    .getMethod(
                        "getScaledInstance",
                        Int::class.javaPrimitiveType,
                        Int::class.javaPrimitiveType,
                        Int::class.javaPrimitiveType,
                    )
                    .invoke(src, dims.scaledWidth, dims.scaledHeight, scaleSmooth)
            } else {
                src
            }
            val observerClass = Class.forName("java.awt.image.ImageObserver")
            val graphicsClass = Class.forName("java.awt.Graphics")
            graphicsClass
                .getMethod(
                    "drawImage",
                    imageClass,
                    Int::class.javaPrimitiveType,
                    Int::class.javaPrimitiveType,
                    observerClass,
                )
                .invoke(graphics, drawnSource, 0, 0, null)
        } finally {
            Class.forName("java.awt.Graphics").getMethod("dispose").invoke(graphics)
        }

        val out = ByteArrayOutputStream()
        val writeMethod = imageIoClass.getMethod("write", renderedImageClass, String::class.java, java.io.OutputStream::class.java)
        val ok = writeMethod.invoke(null, dst, "jpg", out) as Boolean
        if (!ok || out.size() == 0) return null
        ToolImagePayload(
            mimeType = "image/jpeg",
            base64Data = Base64.getEncoder().encodeToString(out.toByteArray()),
            originalWidth = dims.originalWidth,
            originalHeight = dims.originalHeight,
            scaledWidth = dims.scaledWidth,
            scaledHeight = dims.scaledHeight,
        )
    }.getOrNull()
}
