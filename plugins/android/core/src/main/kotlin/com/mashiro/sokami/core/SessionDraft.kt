package com.mashiro.sokami.core

import kotlinx.serialization.Serializable

@Serializable
data class SessionDraft(
    val text: String = "",
    val attachments: List<ChatAttachment> = emptyList(),
    val revision: Long = 0,
)

data class DraftUpdate(val sessionId: String, val revision: Long)

class DraftConflict(val current: SessionDraft) : Exception("The session draft changed on another device")

/** Only established sessions synchronize with a Host. Unsaved new conversations stay on this device. */
interface RemoteSessionDrafts {
    suspend fun readSessionDraft(origin: String, sessionId: String): SessionDraft
    suspend fun writeSessionDraft(origin: String, sessionId: String, draft: SessionDraft): SessionDraft
}
