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
import java.util.UUID

/**
 * Off-main-thread media & document loader for chat attachments.
 * Uses `inJustDecodeBounds` + power-of-two `inSampleSize` downsampling, EXIF orientation correction,
 * and skips redundant alpha-flattening bitmap copies when `!bmp.hasAlpha()`.
 */
object AttachmentMediaLoader {
    private const val MAX_IMAGE_DIM = 1536
    private const val MAX_ATTACHMENT_BYTES = 2 * 1024 * 1024

    fun readGenericAttachmentFromUri(contentResolver: ContentResolver, uri: Uri, mime: String): ChatAttachment? =
        runCatching {
            var displayName = "attachment"
            contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
                if (c.moveToFirst()) c.getString(0)?.takeIf { it.isNotBlank() }?.let { displayName = it }
            }
            val bytes = contentResolver.openInputStream(uri)?.use { stream ->
                val out = ByteArrayOutputStream()
                val buf = ByteArray(16 * 1024)
                var total = 0
                while (true) {
                    val read = stream.read(buf)
                    if (read <= 0) break
                    total += read
                    if (total > MAX_ATTACHMENT_BYTES) return@use null
                    out.write(buf, 0, read)
                }
                out.toByteArray()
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
            contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
                if (c.moveToFirst()) c.getString(0)?.takeIf { it.isNotBlank() }?.let { displayName = it }
            }
            val boundsOpts = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            val boundsStream = contentResolver.openInputStream(uri) ?: return null
            boundsStream.use { BitmapFactory.decodeStream(it, null, boundsOpts) }
            if (boundsOpts.outWidth <= 0 || boundsOpts.outHeight <= 0) return null

            var sampleSize = 1
            while (boundsOpts.outWidth / (sampleSize * 2) >= MAX_IMAGE_DIM ||
                boundsOpts.outHeight / (sampleSize * 2) >= MAX_IMAGE_DIM
            ) {
                sampleSize *= 2
            }
            val orientation = runCatching {
                contentResolver.openInputStream(uri)?.use {
                    ExifInterface(it).getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL)
                }
            }.getOrNull() ?: ExifInterface.ORIENTATION_NORMAL

            val decoded = contentResolver.openInputStream(uri)?.use {
                BitmapFactory.decodeStream(it, null, BitmapFactory.Options().apply { inSampleSize = sampleSize })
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
