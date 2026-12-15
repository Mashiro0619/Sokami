package com.mashiro.sokami.remote

import com.mashiro.sokami.core.ChatAttachment
import com.mashiro.sokami.core.DraftConflict
import com.mashiro.sokami.core.DraftQuote
import com.mashiro.sokami.core.RemoteAttachment
import com.mashiro.sokami.core.SessionDraft
import com.mashiro.sokami.core.SokamiJson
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
    val quotes = this["quotes"]?.let { SokamiJson.decodeFromJsonElement<List<DraftQuote>>(it) }.orEmpty()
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
    val staged = socket.stageAttachments(sessionId, draft.attachments)
    val response = try {
        socket.request("draft/set", buildJsonObject {
            put("target", target(sessionId))
            put("expectedRevision", draft.revision)
            put("text", draft.text)
            put("quotes", SokamiJson.encodeToJsonElement(draft.quotes))
            put("attachments", JsonArray(staged.map { requireNotNull(it.remote).reference }))
        })
    } catch (error: RemoteRpcException) {
        if (error.errorDataCode != "draft.conflict") throw error
        // Always re-fetch authoritative draft via `draft/get` (error details go through Host `redact()` and omit draft text).
        val latest = readSessionDraftImpl(origin, sessionId)
        throw DraftConflict(latest)
    }
    return draft.copy(attachments = staged, revision = response.revision())
}
