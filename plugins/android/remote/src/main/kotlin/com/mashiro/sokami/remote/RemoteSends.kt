package com.mashiro.sokami.remote

import com.mashiro.sokami.core.ChatAttachment
import com.mashiro.sokami.core.FirstTurnSettings
import com.mashiro.sokami.core.QueueMode
import com.mashiro.sokami.core.RemoteSendTarget
import com.mashiro.sokami.core.SendUnconfirmed
import com.mashiro.sokami.core.SessionDraft
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.io.File
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.MessageDigest
import java.util.UUID

private typealias Request = suspend (String, JsonObject) -> JsonObject
internal data class AcceptedSend(val sessionId: String, val summary: JsonObject? = null)

/** Keep hashes and upload handles only. Text and binary content remain in the original device draft. */
internal class RemoteSends(
    private val root: File?,
    private val pause: suspend (Long) -> Unit = { delay(it) },
) {
    @Serializable
    private data class Pending(
        val operationId: String,
        val uploads: List<JsonObject>,
    )

    private val transient = mutableMapOf<String, Pending>()
    private val mutex = Mutex()

    private fun key(target: RemoteSendTarget, draft: SessionDraft): String {
        val hash = MessageDigest.getInstance("SHA-256")
        fun add(value: String) {
            val bytes = value.toByteArray()
            hash.update(bytes.size.toString().toByteArray())
            hash.update(':'.code.toByte())
            hash.update(bytes)
        }
        add(target.origin)
        add(target.sessionId ?: "new:${target.projectId.orEmpty()}")
        add(draft.revision.toString())
        add(draft.messageText())
        for (item in draft.attachments) {
            add(item.id)
            add(item.filename)
            add(item.mimeType)
            add(item.remote?.reference?.get("resourceId")?.jsonPrimitive?.contentOrNull ?: item.base64Data)
        }
        return hash.digest().toHexString()
    }

    private fun read(key: String): Pending? {
        if (root == null) return transient[key]
        val file = File(root, key)
        return if (file.isFile) Json.decodeFromString<Pending>(file.readText()) else null
    }

    private fun write(key: String, pending: Pending) {
        if (root == null) {
            transient[key] = pending
            return
        }
        Files.createDirectories(root.toPath())
        val staging = File.createTempFile(".send-", ".tmp", root)
        try {
            staging.outputStream().use {
                it.write(Json.encodeToString(pending).toByteArray())
                it.fd.sync()
            }
            Files.move(staging.toPath(), File(root, key).toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
        } finally {
            Files.deleteIfExists(staging.toPath())
        }
    }

    private fun remove(key: String) {
        if (root == null) transient.remove(key) else Files.deleteIfExists(File(root, key).toPath())
    }

    suspend fun forget(target: RemoteSendTarget, draft: SessionDraft) = withContext(Dispatchers.IO) {
        mutex.withLock { remove(key(target, draft)) }
    }

    private suspend fun receipt(pending: Pending, target: RemoteSendTarget, rpc: Request): JsonObject? {
        for (ms in listOf(0L, 120L, 350L, 850L)) {
            if (ms > 0) pause(ms)
            val response = rpc("session/getSendReceipt", buildJsonObject { put("operationId", pending.operationId) })
            val value = response["receipt"]
            if (value is JsonNull) return null
            val record = value as? JsonObject ?: throw SendUnconfirmed()
            if (record["operationId"]?.jsonPrimitive?.contentOrNull != pending.operationId) throw SendUnconfirmed()
            if (target.sessionId != null && record["sessionId"]?.jsonPrimitive?.contentOrNull != target.sessionId) throw SendUnconfirmed()
            when (record["status"]?.jsonPrimitive?.contentOrNull) {
                "pending" -> continue
                "succeeded", "failed", "interrupted" -> return record
                else -> throw SendUnconfirmed()
            }
        }
        throw SendUnconfirmed()
    }

    private fun accepted(receipt: JsonObject?): AcceptedSend? {
        if (receipt?.get("status")?.jsonPrimitive?.contentOrNull != "succeeded") return null
        return AcceptedSend(receipt["sessionId"]?.jsonPrimitive?.contentOrNull ?: throw SendUnconfirmed())
    }

    suspend fun recover(target: RemoteSendTarget, draft: SessionDraft, rpc: Request): Boolean = withContext(Dispatchers.IO) {
        mutex.withLock {
            val key = key(target, draft)
            val pending = read(key) ?: return@withLock false
            val record = receipt(pending, target, rpc) ?: return@withLock false
            if (accepted(record) != null) return@withLock true
            remove(key)
            false
        }
    }

    suspend fun submit(
        target: RemoteSendTarget,
        draft: SessionDraft,
        first: FirstTurnSettings?,
        queue: () -> QueueMode?,
        stage: suspend (List<ChatAttachment>) -> List<ChatAttachment>,
        rpc: Request,
    ): AcceptedSend = withContext(Dispatchers.IO) {
        mutex.withLock {
            require((first == null) == (target.sessionId != null))
            val key = key(target, draft)
            var pending = read(key)
            if (pending != null) {
                val record = receipt(pending, target, rpc)
                accepted(record)?.let { return@withLock it }
                if (record != null) {
                    remove(key)
                    pending = null
                }
            }
            val attachments = draft.attachments
            val refs = if (pending == null) {
                stage(attachments).map { requireNotNull(it.remote).reference }
            } else {
                require(pending.uploads.size == attachments.size)
                pending.uploads.zip(attachments).map { (saved, file) ->
                    file.remote?.reference ?: buildJsonObject {
                        put("resourceId", saved.getValue("resourceId"))
                        put("kind", saved.getValue("kind"))
                        put("filename", file.filename)
                        put("mimeType", saved.getValue("mimeType"))
                        put("sizeBytes", file.sizeBytes)
                    }
                }
            }
            val mode = queue()
            val method = when {
                first != null -> "session/start"
                mode != null -> "turn/enqueue"
                else -> "turn/start"
            }
            val input = buildJsonObject {
                put("text", draft.messageText().trim())
                if (refs.isNotEmpty()) put("attachments", JsonArray(refs))
            }
            val params = buildJsonObject {
                if (first != null) {
                    put("projectId", target.projectId)
                    put("modelId", first.modelId)
                    first.protocol?.let { put("protocol", it.wireValue) }
                    put("reasoning", first.reasoning.wireValue)
                    put("mode", first.mode.wireValue)
                } else put("sessionId", target.sessionId)
                if (first == null && mode != null) {
                    put("mode", mode.wireValue)
                    input.forEach { (name, value) -> put(name, value) }
                } else put("input", input)
            }
            // A null receipt can race the original request. Queue state and model changes must not mint another id.
            val row = pending ?: Pending(UUID.randomUUID().toString(), refs.map { ref ->
                JsonObject(ref.filterKeys { it == "resourceId" || it == "kind" || it == "mimeType" })
            }).also { write(key, it) }
            val response = try {
                rpc(method, buildJsonObject {
                    put("operationId", row.operationId)
                    params.forEach { (name, value) -> put(name, value) }
                })
            } catch (error: Exception) {
                if (error is CancellationException && error !is TimeoutCancellationException) throw error
                val record = try {
                    receipt(row, target, rpc)
                } catch (check: Exception) {
                    if (check is CancellationException && check !is TimeoutCancellationException) throw check
                    throw SendUnconfirmed()
                }
                accepted(record)?.let { return@withLock it }
                if (record == null && error is RemoteRpcException && error.errorDataCode == "session.operation_conflict") {
                    throw SendUnconfirmed()
                }
                if (record != null || error is RemoteRpcException && error.code != null) {
                    remove(key)
                    throw error
                }
                throw SendUnconfirmed()
            }
            if (first == null) return@withLock AcceptedSend(requireNotNull(target.sessionId))
            val summary = response["session"] as? JsonObject ?: throw SendUnconfirmed()
            AcceptedSend(summary["id"]?.jsonPrimitive?.contentOrNull ?: throw SendUnconfirmed(), summary)
        }
    }
}
