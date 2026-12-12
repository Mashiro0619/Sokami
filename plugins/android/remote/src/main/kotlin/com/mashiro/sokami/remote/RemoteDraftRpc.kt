package com.mashiro.sokami.remote

import com.mashiro.sokami.core.ChatAttachment
import com.mashiro.sokami.core.DraftConflict
import com.mashiro.sokami.core.DraftQuote
import com.mashiro.sokami.core.RemoteAttachment
import com.mashiro.sokami.core.SessionDraft
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put

private fun target(sessionId: String) = buildJsonObject {
    put("kind", "session")
    put("sessionId", sessionId)
}

private fun JsonObject.revision(): Long =
    requireNotNull(this["revision"]?.jsonPrimitive?.longOrNull?.takeIf { it >= 0 }) { "Missing draft revision" }

private fun JsonObject.decodeDraft(origin: String, sessionId: String): SessionDraft {
    val text = requireNotNull(this["text"]?.jsonPrimitive?.contentOrNull) { "Missing draft text" }
    val attachments = this["attachments"]?.let { value ->
        (value as JsonArray).map { element ->
            val ref = element.jsonObject
            val id = requireNotNull(ref["resourceId"]?.jsonPrimitive?.contentOrNull)
            val mimeType = requireNotNull(ref["mimeType"]?.jsonPrimitive?.contentOrNull)
            ChatAttachment(
                id = id,
                filename = ref["filename"]?.jsonPrimitive?.contentOrNull ?: id,
                mimeType = mimeType,
                sizeBytes = requireNotNull(ref["sizeBytes"]?.jsonPrimitive?.intOrNull),
                base64Data = "",
                isImage = ref["kind"]?.jsonPrimitive?.contentOrNull == "image",
                remote = RemoteAttachment(origin, sessionId, ref),
            )
        }
    }.orEmpty()
    val quotes = this["quotes"]?.let { Json.decodeFromJsonElement<List<DraftQuote>>(it) }.orEmpty()
    return SessionDraft(text, attachments, revision(), quotes)
}

internal suspend fun RemoteDesktopBackend.readSessionDraftImpl(origin: String, sessionId: String): SessionDraft {
    val socket = requireConnected()
    check(socket.serverOrigin == origin) { "Host changed before draft load" }
    return socket.request("draft/get", buildJsonObject { put("target", target(sessionId)) }).decodeDraft(origin, sessionId)
}

internal suspend fun RemoteDesktopBackend.writeSessionDraftImpl(
    origin: String,
    sessionId: String,
    draft: SessionDraft,
): SessionDraft {
    val socket = requireConnected()
    check(socket.serverOrigin == origin) { "Host changed before draft save" }
    val staged = draft.attachments.map { socket.stageAttachment(sessionId, it) }
    val response = try {
        socket.request("draft/set", buildJsonObject {
            put("target", target(sessionId))
            put("expectedRevision", draft.revision)
            put("text", draft.text)
            put("quotes", Json.encodeToJsonElement(draft.quotes))
            put("attachments", JsonArray(staged.map { requireNotNull(it.remote).reference }))
        })
    } catch (error: RemoteRpcException) {
        if (error.errorDataCode != "draft.conflict") throw error
        val current = error.errorDetails?.get("current") as? JsonObject ?: throw error
        throw DraftConflict(current.decodeDraft(origin, sessionId))
    }
    return draft.copy(attachments = staged, revision = response.revision())
}

internal suspend fun SokamiRemoteSocketClient.stageAttachment(sessionId: String, attachment: ChatAttachment): ChatAttachment {
    attachment.remote?.let { existing ->
        check(existing.origin == serverOrigin && existing.sessionId == sessionId) { "Attachment belongs to another session" }
        return attachment
    }
    val kind = if (attachment.isImage) "image" else "file"
    val result = request(
        "resource/stageUpload",
        buildJsonObject {
            put("sessionId", sessionId)
            put("kind", kind)
            put("filename", attachment.filename)
            put("mimeType", attachment.mimeType)
            put("dataBase64", attachment.base64Data)
        },
        timeoutMs = 60_000L,
    )
    val resource = result["resource"] as? JsonObject
    val id = (resource?.get("id") as? JsonPrimitive)?.contentOrNull
    check(!id.isNullOrBlank()) { "Host rejected attachment upload (${attachment.filename})" }
    val reference = buildJsonObject {
        put("resourceId", id)
        put("kind", kind)
        put("filename", attachment.filename)
        put("mimeType", attachment.mimeType)
        put("sizeBytes", resource?.get("sizeBytes")?.jsonPrimitive?.intOrNull ?: attachment.sizeBytes)
    }
    return attachment.copy(remote = RemoteAttachment(serverOrigin, sessionId, reference))
}
