package com.mashiro.sokami.remote

import com.mashiro.sokami.core.ChatAttachment
import com.mashiro.sokami.core.RemoteAttachment
import com.mashiro.sokami.core.SokamiJson
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put

class RemoteUploadRejected(val filename: String, val maxBytes: Int?, cause: Throwable? = null) :
    IllegalArgumentException("Attachment rejected: $filename", cause)

@Serializable
private data class UploadLimits(
    val mimeTypes: List<String>,
    val maxBytes: Int,
    val maxFiles: Int,
    val maxTotalBytes: Long,
    val chunkBytes: Int,
    val filenameMaxLength: Int,
)

internal suspend fun SokamiRemoteSocketClient.stageAttachments(sessionId: String, attachments: List<ChatAttachment>) =
    uploadAttachments(serverOrigin, sessionId, attachments) { method, params ->
        request(method, params, timeoutMs = 60_000L)
    }

/** Keep the original draft until all references are acknowledged. Never encode the whole batch into one RPC. */
internal suspend fun uploadAttachments(
    origin: String,
    sessionId: String,
    attachments: List<ChatAttachment>,
    rpc: suspend (String, JsonObject) -> JsonObject,
): List<ChatAttachment> {
    for (item in attachments) {
        val remote = item.remote ?: continue
        check(remote.origin == origin && remote.sessionId == sessionId) { "Attachment belongs to another session" }
    }
    if (attachments.all { it.remote != null }) return attachments
    val limits = SokamiJson.decodeFromJsonElement<UploadLimits>(rpc("resource/uploadLimits", buildJsonObject {}))
    require(limits.chunkBytes in 3..(1024 * 1024) && limits.chunkBytes % 3 == 0)
    require(attachments.size <= limits.maxFiles && attachments.sumOf { it.sizeBytes.toLong() } <= limits.maxTotalBytes) {
        "Attachment count or total size exceeds Host limits"
    }
    val pending = attachments.filter { it.remote == null }
    for (file in pending) {
        val mime = file.mimeType.substringBefore(';').trim().lowercase()
        if (mime !in limits.mimeTypes || file.filename.trim().length !in 1..limits.filenameMaxLength) {
            throw RemoteUploadRejected(file.filename, null)
        }
        if (file.sizeBytes !in 1..limits.maxBytes || file.base64Data.length.toLong() != ((file.sizeBytes + 2L) / 3L) * 4L) {
            throw RemoteUploadRejected(file.filename, limits.maxBytes)
        }
    }
    return attachments.map { file ->
        if (file.remote != null) return@map file
        val mime = file.mimeType.substringBefore(';').trim().lowercase()
        val begin = rpc("resource/beginUpload", buildJsonObject {
            put("filename", file.filename)
            put("mimeType", mime)
            put("sizeBytes", file.sizeBytes)
        })
        val uploadId = requireNotNull(begin["uploadId"]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotBlank() })
        try {
            var offset = 0
            var resource: JsonObject? = null
            while (offset < file.sizeBytes) {
                val end = offset + minOf(limits.chunkBytes, file.sizeBytes - offset)
                val reply = rpc("resource/uploadChunk", buildJsonObject {
                    put("uploadId", uploadId)
                    put("offset", offset)
                    put("dataBase64", file.base64Data.substring(offset / 3 * 4, (end + 2) / 3 * 4))
                })
                check(reply["nextOffset"]?.jsonPrimitive?.intOrNull == end) { "Invalid upload offset" }
                resource = reply["resource"] as? JsonObject
                check((resource != null) == (end == file.sizeBytes)) { "Invalid upload completion" }
                offset = end
            }
            val saved = requireNotNull(resource)
            val id = requireNotNull(saved["id"]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotBlank() })
            check(saved["sizeBytes"]?.jsonPrimitive?.intOrNull == file.sizeBytes) { "Attachment size changed" }
            val kind = requireNotNull(saved["kind"]?.jsonPrimitive?.contentOrNull?.takeIf { it == "image" || it == "file" })
            val reference = buildJsonObject {
                put("resourceId", id)
                put("kind", kind)
                put("filename", file.filename)
                put("mimeType", saved["mimeType"]?.jsonPrimitive?.contentOrNull ?: mime)
                put("sizeBytes", file.sizeBytes)
            }
            file.copy(remote = RemoteAttachment(origin, sessionId, reference))
        } catch (failure: Exception) {
            withContext(NonCancellable) {
                try {
                    withTimeoutOrNull(1_000) {
                        rpc("resource/cancelUpload", buildJsonObject { put("uploadId", uploadId) })
                    }
                } catch (cleanup: Exception) {
                    failure.addSuppressed(cleanup)
                }
            }
            if (failure is CancellationException) throw failure
            throw RemoteUploadRejected(file.filename, null, failure)
        }
    }
}
