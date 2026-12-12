package com.mashiro.sokami.core

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject

/** Content and source coordinates stay together on every draft write, including text-only edits. */
@Serializable
data class DraftQuote(
    val id: String,
    val kind: String,
    val label: String,
    val markdown: String,
    val detail: String? = null,
    val filePath: String? = null,
    val startLine: Int? = null,
    val endLine: Int? = null,
    val review: JsonObject? = null,
)

@Serializable
data class SessionDraft(
    val text: String = "",
    val attachments: List<ChatAttachment> = emptyList(),
    val revision: Long = 0,
    val quotes: List<DraftQuote> = emptyList(),
) {
    fun messageText(): String = (quotes.map { it.markdown.trim() } + text)
        .filter { it.isNotBlank() }
        .joinToString("\n\n")
}

data class DraftUpdate(val sessionId: String, val revision: Long)

class DraftConflict(val current: SessionDraft) : Exception("The session draft changed on another device")

/** Only established sessions synchronize with a Host. Unsaved new conversations stay on this device. */
interface RemoteSessionDrafts {
    suspend fun readSessionDraft(origin: String, sessionId: String): SessionDraft
    suspend fun writeSessionDraft(origin: String, sessionId: String, draft: SessionDraft): SessionDraft
}
