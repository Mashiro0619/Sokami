package com.mashiro.sokami.vm

import com.mashiro.sokami.core.BackendKind
import com.mashiro.sokami.core.ChatAttachment
import com.mashiro.sokami.core.DraftConflict
import com.mashiro.sokami.core.DraftQuote
import com.mashiro.sokami.core.RemoteSessionDrafts
import com.mashiro.sokami.core.SessionBackend
import com.mashiro.sokami.core.SessionDraft
import com.mashiro.sokami.core.SokamiJson
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import java.io.File
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.MessageDigest

@Serializable
internal data class ComposerTarget(
    val kind: BackendKind,
    val sessionId: String?,
    val origin: String?,
    val projectId: String?,
) {
    val slot get() = kind to sessionId

    fun directory(root: File) = File(root, digest(listOf(kind.name, origin, sessionId, projectId).joinToString {
        if (it == null) "-" else "${it.length}:$it"
    }))
}

@Serializable
internal data class StoredDraft(val value: SessionDraft, val dirty: Boolean = false)

@Serializable
private data class DraftManifest(val draft: StoredDraft, val blobLengths: Map<String, Int>)

private fun digest(value: String) = MessageDigest.getInstance("SHA-256").digest(value.toByteArray())
    .joinToString("") { "%02x".format(it) }

private fun File.writeAtomically(value: String) {
    val pending = File.createTempFile(".draft-", ".tmp", parentFile)
    try {
        pending.outputStream().use {
            it.write(value.toByteArray())
            it.fd.sync()
        }
        Files.move(pending.toPath(), toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
    } finally {
        Files.deleteIfExists(pending.toPath())
    }
}

/** Serialized by the composer mutex. Only replace the manifest after all immutable blobs are durable. */
internal class ComposerDraftStore(private val root: File?, private val io: CoroutineDispatcher) {
    private val transient = mutableMapOf<ComposerTarget, StoredDraft>()

    suspend fun read(target: ComposerTarget): StoredDraft? {
        if (root == null) return transient[target]
        return withContext(io) {
            val dir = target.directory(root)
            val manifest = File(dir, "draft.json")
            if (!manifest.isFile) return@withContext null
            val disk = SokamiJson.decodeFromString<DraftManifest>(manifest.readText())
            val saved = disk.draft
            val files = saved.value.attachments.map { item ->
                val expected = disk.blobLengths[item.id] ?: return@map item
                val file = File(dir, digest(item.id) + ".blob")
                check(file.length() == expected.toLong()) { "Incomplete draft attachment: ${item.filename}" }
                item.copy(base64Data = file.readText())
            }
            saved.copy(value = saved.value.copy(attachments = files))
        }
    }

    suspend fun write(target: ComposerTarget, draft: StoredDraft) {
        if (root == null) {
            transient[target] = draft
            return
        }
        withContext(io) {
            val dir = target.directory(root)
            Files.createDirectories(dir.toPath())
            val keep = mutableSetOf<String>()
            val lengths = mutableMapOf<String, Int>()
            val refs = draft.value.attachments.map { item ->
                if (item.base64Data.isEmpty()) return@map item
                val file = File(dir, digest(item.id) + ".blob")
                if (file.length() != item.base64Data.length.toLong()) file.writeAtomically(item.base64Data)
                keep.add(file.name)
                lengths[item.id] = item.base64Data.length
                item.copy(base64Data = "")
            }
            val manifest = DraftManifest(draft.copy(value = draft.value.copy(attachments = refs)), lengths)
            File(dir, "draft.json").writeAtomically(SokamiJson.encodeToString(manifest))
            dir.listFiles()?.filter { it.extension == "blob" && it.name !in keep }?.forEach { Files.deleteIfExists(it.toPath()) }
        }
    }
}

private fun hasPriorDraftVersion(draft: SessionDraft): Boolean =
    draft.revision > 0L || draft.text.isNotEmpty() || draft.attachments.isNotEmpty() || draft.quotes.isNotEmpty()

private fun sameAttachment(local: ChatAttachment, remote: ChatAttachment): Boolean =
    if (local.remote != null && remote.remote != null) local.remote == remote.remote
    else local == remote

private fun sameDraftContent(local: SessionDraft, remote: SessionDraft): Boolean =
    local.text == remote.text &&
        local.quotes == remote.quotes &&
        local.attachments.size == remote.attachments.size &&
        local.attachments.indices.all { sameAttachment(local.attachments[it], remote.attachments[it]) }

/** Device-only drafts never invoke the remote draft RPC. Unacknowledged edits retain their original base revision. */
internal class ComposerDrafts(private val storage: ComposerDraftStore) {
    private var active: Pair<ComposerTarget, StoredDraft>? = null

    private suspend fun cached(target: ComposerTarget): StoredDraft? =
        active?.takeIf { it.first == target }?.second ?: storage.read(target)

    private suspend fun remember(target: ComposerTarget, stored: StoredDraft): SessionDraft {
        storage.write(target, stored)
        active = target to stored
        return stored.value
    }

    suspend fun open(target: ComposerTarget, backend: SessionBackend): SessionDraft {
        val local = cached(target)
        if (backend !is RemoteSessionDrafts) {
            val value = local?.value ?: SessionDraft(text = backend.getDraft(target.sessionId))
            active = target to StoredDraft(value)
            return value
        }
        if (target.sessionId == null || target.origin == null || backend.state.value.connection?.isConnected != true) {
            val value = local ?: StoredDraft(SessionDraft())
            active = target to value
            return value.value
        }
        val remote = backend.readSessionDraft(target.origin, target.sessionId)
        if (local == null) return remember(target, StoredDraft(remote))
        if (local.dirty) {
            if (remote.revision == local.value.revision) return sync(target, backend, local.value)
            if (remote.revision > local.value.revision && sameDraftContent(local.value, remote)) {
                return remember(target, StoredDraft(remote))
            }
            throw DraftConflict(remote)
        }
        if (remote.revision > local.value.revision) return remember(target, StoredDraft(remote))
        if (remote.revision == local.value.revision && sameDraftContent(local.value, remote)) {
            active = target to local
            return local.value
        }
        throw DraftConflict(remote)
    }

    suspend fun local(target: ComposerTarget): SessionDraft = cached(target)?.value ?: SessionDraft()

    /** A picker can outlive its draft. Keep the result with that draft and sync on its next open. */
    suspend fun appendInactive(
        target: ComposerTarget,
        files: List<ChatAttachment>,
        limit: Int,
        readLocalText: suspend (String?) -> String,
    ): Int {
        val stored = cached(target)
        // A legacy text-only local draft need not have a device manifest yet.
        val previous = stored?.value ?: if (target.kind == BackendKind.LOCAL) {
            SessionDraft(text = readLocalText(target.sessionId))
        } else SessionDraft()
        val additions = files.take((limit - previous.attachments.size).coerceAtLeast(0))
        if (additions.isNotEmpty()) {
            val revision = if (target.sessionId == null && hasPriorDraftVersion(previous)) {
                previous.revision + 1
            } else {
                previous.revision
            }
            val draft = previous.copy(attachments = previous.attachments + additions, revision = revision)
            val dirty = stored?.dirty == true || (target.origin != null && target.sessionId != null)
            val next = StoredDraft(draft, dirty)
            storage.write(target, next)
            if (active?.first == target) active = target to next
        }
        return additions.size
    }

    suspend fun save(
        target: ComposerTarget,
        backend: SessionBackend,
        text: String,
        attachments: List<ChatAttachment>,
        expectedRevision: Long? = null,
        quotes: List<DraftQuote>? = null,
    ): SessionDraft {
        val stored = cached(target)
        val previous = stored?.value ?: SessionDraft()
        val withReferences = attachments.map { item ->
            if (item.remote != null) item else previous.attachments.firstOrNull { it.id == item.id } ?: item
        }
        val base = SessionDraft(text, withReferences, expectedRevision ?: previous.revision, quotes ?: previous.quotes)
        if (base == previous && expectedRevision == null && stored?.dirty != true) return base
        val draft = if (expectedRevision == null && target.sessionId == null && hasPriorDraftVersion(previous)) {
            base.copy(revision = previous.revision + 1)
        } else {
            base
        }
        if (backend !is RemoteSessionDrafts) {
            remember(target, StoredDraft(draft))
            backend.saveDraft(target.sessionId, draft.text)
            return draft
        }
        if (target.sessionId == null) return remember(target, StoredDraft(draft))
        remember(target, StoredDraft(draft, dirty = true))
        return if (backend.state.value.connection?.isConnected == true) sync(target, backend, draft) else draft
    }

    suspend fun acceptHost(target: ComposerTarget, current: SessionDraft): SessionDraft =
        remember(target, StoredDraft(current))

    private suspend fun sync(target: ComposerTarget, backend: RemoteSessionDrafts, draft: SessionDraft): SessionDraft {
        val result = backend.writeSessionDraft(requireNotNull(target.origin), requireNotNull(target.sessionId), draft)
        return remember(target, StoredDraft(result))
    }
}
