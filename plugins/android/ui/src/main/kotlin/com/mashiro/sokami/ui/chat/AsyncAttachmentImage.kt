package com.mashiro.sokami.ui.chat

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.util.Base64
import android.util.LruCache
import androidx.compose.runtime.Composable
import androidx.compose.runtime.State
import androidx.compose.runtime.produceState
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/**
 * Bounded process-wide thumbnail cache + off-main-thread downsampled decoder for chat attachments.
 * Prevents main-thread `Base64.decode` / `BitmapFactory.decodeByteArray` jank and OOM spikes.
 */
internal object AttachmentBitmapPool {
    private const val MAX_CACHE_BYTES = 16 * 1024 * 1024

    private val cache = object : LruCache<String, Bitmap>(MAX_CACHE_BYTES) {
        override fun sizeOf(key: String, value: Bitmap): Int = value.allocationByteCount.coerceAtLeast(1)
    }

    fun get(key: String): ImageBitmap? = cache.get(key)?.takeIf { !it.isRecycled }?.asImageBitmap()

    fun decodeDownsampled(base64: String, maxDimPx: Int): Bitmap? = runCatching {
        if (base64.isBlank()) return null
        val bytes = Base64.decode(base64, Base64.DEFAULT)
        decodeBytesDownsampled(bytes, maxDimPx)
    }.getOrNull()

    fun decodeBytesDownsampled(bytes: ByteArray, maxDimPx: Int): Bitmap? = runCatching {
        if (bytes.isEmpty()) return null
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
        var sample = 1
        while (bounds.outWidth / (sample * 2) >= maxDimPx || bounds.outHeight / (sample * 2) >= maxDimPx) {
            sample *= 2
        }
        val opts = BitmapFactory.Options().apply {
            inSampleSize = sample
            inPreferredConfig = Bitmap.Config.RGB_565
        }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, opts)
    }.getOrNull()

    suspend fun getOrDecodeBase64(cacheKey: String, base64: String, maxDimPx: Int): ImageBitmap? {
        get(cacheKey)?.let { return it }
        if (base64.isBlank()) return null
        return withContext(Dispatchers.IO) {
            get(cacheKey)?.let { return@withContext it }
            val bmp = decodeDownsampled(base64, maxDimPx) ?: return@withContext null
            cache.put(cacheKey, bmp)
            bmp.asImageBitmap()
        }
    }

    suspend fun getOrLoadDataUrl(
        cacheKey: String,
        maxDimPx: Int,
        refresh: Boolean = false,
        loader: suspend () -> Result<String>,
    ): ImageBitmap? {
        if (!refresh) get(cacheKey)?.let { return it }
        return withContext(Dispatchers.IO) {
            if (!refresh) get(cacheKey)?.let { return@withContext it }
            val dataUrl = loader().getOrNull() ?: return@withContext null
            val b64 = dataUrl.substringAfter("base64,", "")
            if (b64.isEmpty()) return@withContext null
            val bmp = decodeDownsampled(b64, maxDimPx) ?: return@withContext null
            cache.put(cacheKey, bmp)
            bmp.asImageBitmap()
        }
    }
}

@Composable
internal fun rememberBase64Thumbnail(
    id: String,
    base64Data: String,
    maxDimPx: Int = 256,
): State<ImageBitmap?> {
    val cacheKey = "b64:${id}:${maxDimPx}:${base64Data.length}"
    return produceState(initialValue = AttachmentBitmapPool.get(cacheKey), cacheKey, base64Data) {
        if (value == null && base64Data.isNotBlank()) {
            value = AttachmentBitmapPool.getOrDecodeBase64(cacheKey, base64Data, maxDimPx)
        }
    }
}

internal sealed interface ResourceImageLoadState {
    data object Loading : ResourceImageLoadState
    data class Ready(val bitmap: ImageBitmap) : ResourceImageLoadState
    data object Failed : ResourceImageLoadState
}

@Composable
internal fun rememberResourceThumbnailState(
    resourceId: String,
    retryKey: Int = 0,
    maxDimPx: Int = 256,
    canLoad: Boolean = true,
    onLoadDataUrl: suspend (String) -> Result<String>,
): State<ResourceImageLoadState> {
    val cacheKey = "res:${resourceId}:${maxDimPx}"
    // A user-requested check must reach the Host, even if the source branch previously cached an image.
    val refresh = canLoad && retryKey > 0
    val cached = if (refresh) null else AttachmentBitmapPool.get(cacheKey)
    val initial: ResourceImageLoadState = cached?.let { ResourceImageLoadState.Ready(it) } ?: ResourceImageLoadState.Loading
    return produceState(initialValue = initial, cacheKey, canLoad, retryKey) {
        val hit = if (refresh) null else AttachmentBitmapPool.get(cacheKey)
        if (hit != null) {
            value = ResourceImageLoadState.Ready(hit)
        } else if (!canLoad) {
            value = ResourceImageLoadState.Failed
        } else {
            value = ResourceImageLoadState.Loading
            val loaded = AttachmentBitmapPool.getOrLoadDataUrl(cacheKey, maxDimPx, refresh) { onLoadDataUrl(resourceId) }
            value = if (loaded != null) ResourceImageLoadState.Ready(loaded) else ResourceImageLoadState.Failed
        }
    }
}

@Composable
internal fun rememberResourceThumbnail(
    resourceId: String,
    maxDimPx: Int = 256,
    onLoadDataUrl: suspend (String) -> Result<String>,
): State<ImageBitmap?> {
    val cacheKey = "res:${resourceId}:${maxDimPx}"
    return produceState(initialValue = AttachmentBitmapPool.get(cacheKey), cacheKey, resourceId) {
        if (value == null) {
            value = AttachmentBitmapPool.getOrLoadDataUrl(cacheKey, maxDimPx) { onLoadDataUrl(resourceId) }
        }
    }
}
