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

data class RemoteSendTarget(val origin: String, val sessionId: String?, val projectId: String?)

data class FirstTurnSettings(
    val modelId: String,
    val reasoning: ReasoningLevel,
    val mode: PermissionMode,
    val protocol: ModelProtocol? = null,
)

/** The same target and draft must survive a timeout, reconnect or process restart. */
interface RemoteMessageSender {
    suspend fun sendDraft(
        target: RemoteSendTarget,
        draft: SessionDraft,
        first: FirstTurnSettings?,
        queueMode: QueueMode?,
    ): Result<String>

    /** The session that accepted this exact draft, or null if there is no confirmed delivery. */
    suspend fun recoverDraftSend(target: RemoteSendTarget, draft: SessionDraft): String?
    suspend fun forgetDraftSend(target: RemoteSendTarget, draft: SessionDraft)
}

class SendUnconfirmed : Exception("Message delivery is unconfirmed")
