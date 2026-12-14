package com.mashiro.sokami

import android.content.ContentResolver
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Matrix
import android.media.ExifInterface
import android.net.Uri
import android.provider.OpenableColumns
import android.util.Base64
import com.mashiro.sokami.core.ChatAttachment
import java.io.ByteArrayOutputStream
import java.io.FilterInputStream
import java.io.IOException
import java.io.InputStream
import java.util.UUID

/**
 * Off-main-thread media & document loader for chat attachments.
 * Uses bounded streaming, `inJustDecodeBounds` + power-of-two `inSampleSize` downsampling,
 * decompression-bomb pixel ceiling, EXIF orientation correction, and skips redundant
 * alpha-flattening bitmap copies when `!bmp.hasAlpha()`.
 */
object AttachmentMediaLoader {
    internal const val MAX_IMAGE_DIM = 1536
    internal const val MAX_ATTACHMENT_BYTES = 2 * 1024 * 1024
    internal const val MAX_SOURCE_IMAGE_BYTES = 24L * 1024L * 1024L
    internal const val MAX_SOURCE_IMAGE_PIXELS = 100_000_000L

    internal class StreamLimitExceededException(limitBytes: Long) :
        IOException("Attachment stream exceeded limit of $limitBytes bytes")

    /** Rejects any input stream the moment cumulative bytes read exceed [maxBytes]. */
    internal class BoundedInputStream(
        delegate: InputStream,
        private val maxBytes: Long,
    ) : FilterInputStream(delegate) {
        private var bytesRead = 0L

        private fun checkCount(n: Int): Int {
            if (n > 0) {
                bytesRead += n.toLong()
                if (bytesRead > maxBytes) throw StreamLimitExceededException(maxBytes)
            }
            return n
        }

        override fun read(): Int {
            val b = super.read()
            if (b >= 0) checkCount(1)
            return b
        }

        override fun read(b: ByteArray, off: Int, len: Int): Int = checkCount(super.read(b, off, len))
    }

    internal fun readBoundedBytes(stream: InputStream, maxBytes: Int = MAX_ATTACHMENT_BYTES): ByteArray? {
        val out = ByteArrayOutputStream()
        val buf = ByteArray(16 * 1024)
        var total = 0
        while (true) {
            val read = stream.read(buf)
            if (read <= 0) break
            total += read
            if (total > maxBytes) return null
            out.write(buf, 0, read)
        }
        return out.toByteArray()
    }

    internal fun computeImageSampleSize(width: Int, height: Int): Int? {
        if (width <= 0 || height <= 0) return null
        if (width.toLong() * height.toLong() > MAX_SOURCE_IMAGE_PIXELS) return null
        var sampleSize = 1
        while (width / (sampleSize * 2) >= MAX_IMAGE_DIM ||
            height / (sampleSize * 2) >= MAX_IMAGE_DIM
        ) {
            sampleSize *= 2
        }
        return sampleSize
    }

    fun readGenericAttachmentFromUri(contentResolver: ContentResolver, uri: Uri, mime: String): ChatAttachment? =
        runCatching {
            var displayName = "attachment"
            var reportedSize = -1L
            contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { c ->
                if (c.moveToFirst()) {
                    c.getString(0)?.takeIf { it.isNotBlank() }?.let { displayName = it }
                    if (!c.isNull(1)) reportedSize = c.getLong(1)
                }
            }
            if (reportedSize > MAX_ATTACHMENT_BYTES.toLong()) return null
            val bytes = contentResolver.openInputStream(uri)?.use { stream ->
                readBoundedBytes(stream, MAX_ATTACHMENT_BYTES)
            } ?: return null
            if (bytes.isEmpty()) return null
            ChatAttachment(
                id = UUID.randomUUID().toString(),
                filename = displayName,
                mimeType = mime,
                base64Data = Base64.encodeToString(bytes, Base64.NO_WRAP),
                sizeBytes = bytes.size,
                isImage = false,
            )
        }.getOrNull()

    fun decodeImageAttachmentFromUri(contentResolver: ContentResolver, uri: Uri): ChatAttachment? =
        runCatching {
            var displayName = "image.jpg"
            var reportedSize = -1L
            contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { c ->
                if (c.moveToFirst()) {
                    c.getString(0)?.takeIf { it.isNotBlank() }?.let { displayName = it }
                    if (!c.isNull(1)) reportedSize = c.getLong(1)
                }
            }
            if (reportedSize > MAX_SOURCE_IMAGE_BYTES) return null

            val boundsOpts = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            val boundsStream = contentResolver.openInputStream(uri) ?: return null
            boundsStream.use { raw ->
                BoundedInputStream(raw, MAX_SOURCE_IMAGE_BYTES).use { bounded ->
                    BitmapFactory.decodeStream(bounded, null, boundsOpts)
                }
            }
            val sampleSize = computeImageSampleSize(boundsOpts.outWidth, boundsOpts.outHeight) ?: return null

            val orientation = runCatching {
                contentResolver.openInputStream(uri)?.use { raw ->
                    BoundedInputStream(raw, MAX_SOURCE_IMAGE_BYTES).use { bounded ->
                        ExifInterface(bounded).getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL)
                    }
                }
            }.getOrNull() ?: ExifInterface.ORIENTATION_NORMAL

            val decoded = contentResolver.openInputStream(uri)?.use { raw ->
                BoundedInputStream(raw, MAX_SOURCE_IMAGE_BYTES).use { bounded ->
                    BitmapFactory.decodeStream(bounded, null, BitmapFactory.Options().apply { inSampleSize = sampleSize })
                }
            } ?: return null

            val oriented = applyExifOrientation(decoded, orientation)
            var scaled = oriented
            try {
                if (oriented.width > MAX_IMAGE_DIM || oriented.height > MAX_IMAGE_DIM) {
                    val ratio = minOf(MAX_IMAGE_DIM.toFloat() / oriented.width, MAX_IMAGE_DIM.toFloat() / oriented.height)
                    scaled = Bitmap.createScaledBitmap(
                        oriented,
                        (oriented.width * ratio).toInt().coerceAtLeast(1),
                        (oriented.height * ratio).toInt().coerceAtLeast(1),
                        true,
                    )
                }
                encodeBitmapAsAttachment(scaled, displayName)
            } finally {
                if (scaled !== oriented) scaled.recycle()
                if (oriented !== decoded) oriented.recycle()
                decoded.recycle()
            }
        }.getOrNull()

    internal fun jpegFilename(displayName: String): String {
        val name = displayName.substringAfterLast('/').substringAfterLast('\\').trim()
        val stem = name.substringBeforeLast('.').trimEnd('.', ' ')
        if (stem.isBlank()) return "image.jpg"
        return if (name.endsWith(".jpg", true) || name.endsWith(".jpeg", true)) name else "$stem.jpg"
    }

    private fun encodeBitmapAsAttachment(bmp: Bitmap, displayName: String): ChatAttachment? {
        val needsFlatten = bmp.hasAlpha()
        val source: Bitmap = if (needsFlatten) {
            Bitmap.createBitmap(bmp.width, bmp.height, Bitmap.Config.ARGB_8888).also { flat ->
                Canvas(flat).apply {
                    drawColor(Color.WHITE)
                    drawBitmap(bmp, 0f, 0f, null)
                }
            }
        } else {
            bmp
        }
        var encodedBytes: ByteArray? = null
        try {
            for (quality in intArrayOf(82, 68, 52)) {
                val out = ByteArrayOutputStream()
                if (!source.compress(Bitmap.CompressFormat.JPEG, quality, out)) continue
                if (out.size() in 1..MAX_ATTACHMENT_BYTES) {
                    encodedBytes = out.toByteArray()
                    break
                }
            }
        } finally {
            if (needsFlatten) source.recycle()
        }
        val finalBytes = encodedBytes ?: return null
        return ChatAttachment(
            id = UUID.randomUUID().toString(),
            filename = jpegFilename(displayName),
            mimeType = "image/jpeg",
            base64Data = Base64.encodeToString(finalBytes, Base64.NO_WRAP),
            sizeBytes = finalBytes.size,
            isImage = true,
        )
    }

    private fun applyExifOrientation(bitmap: Bitmap, orientation: Int): Bitmap {
        val matrix = Matrix()
        when (orientation) {
            ExifInterface.ORIENTATION_ROTATE_90 -> matrix.postRotate(90f)
            ExifInterface.ORIENTATION_ROTATE_180 -> matrix.postRotate(180f)
            ExifInterface.ORIENTATION_ROTATE_270 -> matrix.postRotate(270f)
            ExifInterface.ORIENTATION_FLIP_HORIZONTAL -> matrix.postScale(-1f, 1f)
            ExifInterface.ORIENTATION_FLIP_VERTICAL -> matrix.postScale(1f, -1f)
            ExifInterface.ORIENTATION_TRANSPOSE -> { matrix.postRotate(90f); matrix.postScale(-1f, 1f) }
            ExifInterface.ORIENTATION_TRANSVERSE -> { matrix.postRotate(270f); matrix.postScale(-1f, 1f) }
            else -> return bitmap
        }
        return runCatching {
            Bitmap.createBitmap(bitmap, 0, 0, bitmap.width, bitmap.height, matrix, true)
        }.getOrDefault(bitmap)
    }
}
