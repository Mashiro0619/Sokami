package com.mashiro.sokami.localagent

import com.mashiro.sokami.core.ChatAttachment
import com.mashiro.sokami.core.ConversationItem
import com.mashiro.sokami.core.SessionContent
import com.mashiro.sokami.core.UserAttachmentRef
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.put
import java.io.File

/** Bounded LRU cache and private disk storage for local session user attachments. */
internal class LocalAttachmentStorage(
    private val attachmentsRootDir: File,
    private val json: Json,
) {
    private val attachmentsLock = Any()
    private val turnAttachments = LinkedHashMap<Pair<String, String>, List<ChatAttachment>>(32, 0.75f, true)
    private var turnAttachmentsBytes: Long = 0L

    fun estimateAttachmentsBytes(attachments: List<ChatAttachment>): Long =
        attachments.sumOf { maxOf(it.base64Data.length.toLong(), it.sizeBytes.toLong()) }

    fun putCachedAttachments(sessionId: String, itemId: String, attachments: List<ChatAttachment>) {
        val key = sessionId to itemId
        val addedBytes = estimateAttachmentsBytes(attachments)
        synchronized(attachmentsLock) {
            turnAttachments.remove(key)?.let { prev ->
                turnAttachmentsBytes = (turnAttachmentsBytes - estimateAttachmentsBytes(prev)).coerceAtLeast(0L)
            }
            if (addedBytes <= MAX_ATTACHMENT_CACHE_BYTES) {
                while (turnAttachmentsBytes + addedBytes > MAX_ATTACHMENT_CACHE_BYTES && turnAttachments.isNotEmpty()) {
                    val eldest = turnAttachments.entries.iterator().next()
                    turnAttachmentsBytes = (turnAttachmentsBytes - estimateAttachmentsBytes(eldest.value)).coerceAtLeast(0L)
                    turnAttachments.remove(eldest.key)
                }
                turnAttachments[key] = attachments
                turnAttachmentsBytes += addedBytes
            }
        }
    }

    fun getCachedAttachments(sessionId: String, itemId: String): List<ChatAttachment>? = synchronized(attachmentsLock) {
        turnAttachments[sessionId to itemId]
    }

    fun removeCachedAttachments(sessionId: String, itemId: String) {
        synchronized(attachmentsLock) {
            turnAttachments.remove(sessionId to itemId)?.let { prev ->
                turnAttachmentsBytes = (turnAttachmentsBytes - estimateAttachmentsBytes(prev)).coerceAtLeast(0L)
            }
        }
    }

    fun attachmentFile(sessionId: String, itemId: String): File {
        val safeSid = sessionId.replace(Regex("[^a-zA-Z0-9_-]"), "_")
        val safeIid = itemId.replace(Regex("[^a-zA-Z0-9_-]"), "_")
        return File(File(attachmentsRootDir, safeSid), "$safeIid.json")
    }

    fun persistItemAttachments(sessionId: String, itemId: String, attachments: List<ChatAttachment>) {
        if (attachments.isEmpty()) return
        putCachedAttachments(sessionId, itemId, attachments)
        runCatching {
            val f = attachmentFile(sessionId, itemId)
            f.parentFile?.mkdirs()
            val arr = buildJsonArray {
                for (a in attachments) {
                    add(
                        buildJsonObject {
                            put("id", a.id)
                            put("filename", a.filename)
                            put("mimeType", a.mimeType)
                            put("base64Data", a.base64Data)
                            put("sizeBytes", a.sizeBytes)
                            put("isImage", a.isImage)
                        },
                    )
                }
            }
            f.writeText(arr.toString(), Charsets.UTF_8)
        }
    }

    fun loadItemAttachments(sessionId: String, itemId: String, expectedCount: Int): List<ChatAttachment> {
        getCachedAttachments(sessionId, itemId)?.let { return it }
        if (expectedCount <= 0) return emptyList()
        val f = attachmentFile(sessionId, itemId)
        if (!f.isFile) return emptyList()
        val parsed = runCatching {
            val arr = json.parseToJsonElement(f.readText(Charsets.UTF_8)) as? JsonArray ?: return@runCatching emptyList()
            arr.mapNotNull { el ->
                val obj = el as? JsonObject ?: return@mapNotNull null
                val id = (obj["id"] as? JsonPrimitive)?.contentOrNull ?: return@mapNotNull null
                val filename = (obj["filename"] as? JsonPrimitive)?.contentOrNull ?: "image.jpg"
                val mimeType = (obj["mimeType"] as? JsonPrimitive)?.contentOrNull ?: "image/jpeg"
                val base64 = (obj["base64Data"] as? JsonPrimitive)?.contentOrNull ?: return@mapNotNull null
                val sizeBytes = (obj["sizeBytes"] as? JsonPrimitive)?.intOrNull ?: base64.length
                val isImage = (obj["isImage"] as? JsonPrimitive)?.booleanOrNull ?: true
                ChatAttachment(id, filename, mimeType, base64, sizeBytes, isImage)
            }
        }.getOrDefault(emptyList())
        if (parsed.isNotEmpty()) {
            putCachedAttachments(sessionId, itemId, parsed)
        }
        return parsed
    }

    fun deleteSessionAttachments(sessionId: String) {
        val safeSid = sessionId.replace(Regex("[^a-zA-Z0-9_-]"), "_")
        val dir = File(attachmentsRootDir, safeSid)
        runCatching {
            dir.listFiles()?.forEach { f ->
                val itemId = f.nameWithoutExtension
                removeCachedAttachments(sessionId, itemId)
            }
            dir.deleteRecursively()
        }
    }


    fun loadSingleAttachmentDataUrl(sessionId: String, itemId: String, attachmentId: String): String? {
        val list = loadItemAttachments(sessionId, itemId, expectedCount = 1)
        val match = list.firstOrNull { it.id == attachmentId } ?: return null
        if (match.base64Data.isBlank()) return null
        return "data:${match.mimeType};base64,${match.base64Data}"
    }

    /**
     * Hydrates lightweight attachment metadata + `"local:<sid>:<iid>:<attId>"` lazy resource refs
     * WITHOUT keeping multi-MB Base64 blobs pinned in `BackendUiState` RAM!
     * Full Base64 bytes stay on disk / bounded LRU and are loaded on-demand for LLM requests or image thumbnails.
     */
    fun hydrateSessionContent(sessionId: String, raw: SessionContent): SessionContent {
        var changed = false
        val hydratedTurns = raw.turns.map { entry ->
            val hydratedItems = entry.items.map { item ->
                if (item is ConversationItem.UserMessage &&
                    (item.attachmentCount > 0 || item.attachmentRefs.isNotEmpty() || item.attachments.any { it.base64Data.isNotEmpty() })
                ) {
                    val expected = maxOf(item.attachmentCount, item.attachmentRefs.size, item.attachments.size)
                    val loaded = item.attachments.ifEmpty { loadItemAttachments(sessionId, item.id, expected) }
                    if (loaded.isNotEmpty()) {
                        changed = true
                        val lightweightAttachments = loaded.map { att ->
                            if (att.base64Data.isEmpty()) att else att.copy(base64Data = "")
                        }
                        val refs = loaded.map { att ->
                            UserAttachmentRef(
                                id = att.id,
                                filename = att.filename,
                                mimeType = att.mimeType,
                                sizeBytes = att.sizeBytes,
                                resourceId = if (att.isImage) "local:$sessionId:${item.id}:${att.id}" else null,
                                isImage = att.isImage,
                            )
                        }
                        item.copy(
                            attachments = lightweightAttachments,
                            attachmentCount = maxOf(expected, loaded.size),
                            attachmentRefs = refs,
                        )
                    } else item
                } else item
            }
            entry.copy(items = hydratedItems)
        }
        return if (changed) raw.copy(turns = hydratedTurns) else raw
    }


    companion object {
        private const val MAX_ATTACHMENT_CACHE_BYTES = 20L * 1024 * 1024
    }
}
