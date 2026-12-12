package com.mashiro.sokami.localagent

import com.mashiro.sokami.core.AttachmentUnavailable
import com.mashiro.sokami.core.ChatAttachment
import com.mashiro.sokami.core.ConversationItem
import com.mashiro.sokami.core.SessionContent
import com.mashiro.sokami.core.UserAttachmentRef
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.decodeFromStream
import java.io.File
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.util.Base64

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

    private fun validate(attachments: List<ChatAttachment>) {
        require(attachments.distinctBy { it.id }.size == attachments.size) { "Duplicate attachment id" }
        for (item in attachments) {
            require(item.remote == null && item.id.isNotBlank() && item.mimeType.isNotBlank()) { "Invalid local attachment" }
            require(Base64.getDecoder().decode(item.base64Data).size == item.sizeBytes) {
                "Incomplete attachment: ${item.filename}"
            }
        }
    }

    fun persistItemAttachments(sessionId: String, itemId: String, attachments: List<ChatAttachment>) {
        if (attachments.isEmpty()) return
        validate(attachments)
        val file = attachmentFile(sessionId, itemId)
        val folder = requireNotNull(file.parentFile)
        Files.createDirectories(folder.toPath())
        val temporary = File.createTempFile(".attachment-", ".tmp", folder)
        try {
            temporary.outputStream().use { stream ->
                stream.write(json.encodeToString(attachments).toByteArray())
                stream.fd.sync()
            }
            Files.move(temporary.toPath(), file.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
            putCachedAttachments(sessionId, itemId, attachments)
        } finally {
            Files.deleteIfExists(temporary.toPath())
        }
    }

    fun loadItemAttachments(
        sessionId: String,
        itemId: String,
        expectedCount: Int? = null,
        references: List<UserAttachmentRef> = emptyList(),
        fromDisk: Boolean = false,
    ): List<ChatAttachment> {
        if (expectedCount == 0 && references.isEmpty()) return emptyList()
        val cached = if (fromDisk) null else getCachedAttachments(sessionId, itemId)
        val attachments = cached ?: run {
            val file = attachmentFile(sessionId, itemId)
            check(file.isFile) { "Missing attachment data for message $itemId" }
            json.decodeFromString<List<ChatAttachment>>(file.readText()).also(::validate)
        }
        check(expectedCount == null || attachments.size == expectedCount) { "Incomplete attachments for message $itemId" }
        if (references.isNotEmpty()) {
            check(references.size == attachments.size && references.indices.all { i ->
                val ref = references[i]
                val file = attachments[i]
                ref.id == file.id && ref.filename == file.filename && ref.mimeType == file.mimeType &&
                    ref.sizeBytes == file.sizeBytes && ref.isImage == file.isImage
            }) { "Attachment metadata mismatch for message $itemId" }
        }
        if (cached == null) putCachedAttachments(sessionId, itemId, attachments)
        return attachments
    }

    fun loadUserAttachments(sessionId: String, item: ConversationItem.UserMessage, fromDisk: Boolean = false) = try {
        loadItemAttachments(
            sessionId, item.id, maxOf(item.attachmentCount, item.attachmentRefs.size, item.attachments.size),
            item.attachmentRefs, fromDisk,
        )
    } catch (failure: Exception) {
        if (failure is kotlinx.coroutines.CancellationException) throw failure
        val files = item.attachmentRefs.map { it.filename }.ifEmpty { item.attachments.map { it.filename } }
        throw AttachmentUnavailable(files, item.id, failure)
    }

    fun deleteSessionAttachments(sessionId: String) {
        require(sessionId.isNotBlank())
        val safeSid = sessionId.replace(Regex("[^a-zA-Z0-9_-]"), "_")
        val dir = File(attachmentsRootDir, safeSid)
        synchronized(attachmentsLock) {
            turnAttachments.keys.filter { it.first == sessionId }.forEach { removeCachedAttachments(sessionId, it.second) }
        }
        check(!dir.exists() || dir.deleteRecursively()) { "Failed to remove session attachments" }
    }


    fun loadSingleAttachmentDataUrl(sessionId: String, itemId: String, attachmentId: String): String? {
        val list = loadItemAttachments(sessionId, itemId)
        val match = list.firstOrNull { it.id == attachmentId } ?: return null
        if (match.base64Data.isBlank()) return null
        return "data:${match.mimeType};base64,${match.base64Data}"
    }

    /** Only old count-only records need to scan the payload. Ignore Base64 fields and leave the byte cache cold. */
    @OptIn(kotlinx.serialization.ExperimentalSerializationApi::class)
    private fun legacyMetadata(sessionId: String, itemId: String, expectedCount: Int): List<ChatAttachment> {
        val file = attachmentFile(sessionId, itemId)
        if (!file.isFile) return emptyList()
        val refs = file.inputStream().buffered().use { json.decodeFromStream<List<StoredAttachmentRef>>(it) }
        check(refs.size == expectedCount) { "Incomplete attachments for message $itemId" }
        return refs.map { ChatAttachment(it.id, it.filename, it.mimeType, "", it.sizeBytes, it.isImage) }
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
                    val loaded = when {
                        item.attachmentRefs.size == expected -> item.attachmentRefs.map {
                            ChatAttachment(it.id, it.filename, it.mimeType, "", it.sizeBytes, it.isImage)
                        }
                        item.attachments.size == expected -> item.attachments
                        else -> legacyMetadata(sessionId, item.id, expected)
                    }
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
