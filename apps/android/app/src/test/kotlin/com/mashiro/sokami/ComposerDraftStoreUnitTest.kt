package com.mashiro.sokami

import com.mashiro.sokami.core.BackendKind
import com.mashiro.sokami.core.ChatAttachment
import com.mashiro.sokami.core.ConnectionPhase
import com.mashiro.sokami.core.DraftConflict
import com.mashiro.sokami.core.DraftQuote
import com.mashiro.sokami.core.RemoteAttachment
import com.mashiro.sokami.core.RemoteConnectionSnapshot
import com.mashiro.sokami.core.RemoteSessionDrafts
import com.mashiro.sokami.core.SessionDraft
import com.mashiro.sokami.vm.ComposerDraftStore
import com.mashiro.sokami.vm.ComposerDrafts
import com.mashiro.sokami.vm.ComposerTarget
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

class ComposerDraftStoreUnitTest {
    @get:Rule
    val tempFolder = TemporaryFolder()

    private val origin = "https://host.test"

    private class StubRemoteDraftBackend(
        initialHost: SessionDraft = SessionDraft(),
        origin: String = "https://host.test",
        connected: Boolean = true,
    ) : AppPhase6UnitTest.FakeSessionBackend(BackendKind.REMOTE), RemoteSessionDrafts {
        init {
            mutableState.value = mutableState.value.copy(
                ready = connected,
                connection = RemoteConnectionSnapshot(
                    phase = if (connected) ConnectionPhase.CONNECTED else ConnectionPhase.DISCONNECTED,
                    serverOrigin = origin,
                ),
            )
        }

        var host: SessionDraft = initialHost
        var reads = 0
        var writes = 0

        fun setConnected(connected: Boolean) {
            val cur = mutableState.value
            mutableState.value = cur.copy(
                ready = connected,
                connection = cur.connection?.copy(
                    phase = if (connected) ConnectionPhase.CONNECTED else ConnectionPhase.DISCONNECTED,
                ),
            )
        }

        override suspend fun readSessionDraft(origin: String, sessionId: String): SessionDraft {
            reads++
            return host
        }

        override suspend fun writeSessionDraft(origin: String, sessionId: String, draft: SessionDraft): SessionDraft {
            writes++
            if (host.revision != draft.revision) throw DraftConflict(host)
            host = draft.copy(revision = draft.revision + 1)
            return host
        }
    }

    private fun localFile(id: String, name: String = "$id.txt", data: String = "YWJj") = ChatAttachment(
        id = id,
        filename = name,
        mimeType = "text/plain",
        base64Data = data,
        sizeBytes = 3,
        isImage = false,
    )

    private fun remoteRef(resourceId: String, name: String = "note.txt") = buildJsonObject {
        put("resourceId", resourceId)
        put("kind", "file")
        put("filename", name)
        put("mimeType", "text/plain")
        put("sizeBytes", 3)
    }

    private fun remoteAttachment(
        sessionId: String,
        resourceId: String,
        localId: String = resourceId,
        name: String = "note.txt",
        base64Data: String = "",
    ) = ChatAttachment(
        id = localId,
        filename = name,
        mimeType = "text/plain",
        base64Data = base64Data,
        sizeBytes = 3,
        isImage = false,
        remote = RemoteAttachment(origin, sessionId, remoteRef(resourceId, name)),
    )

    @Test
    fun newSessionDraftKeepsRevisionOnUnchangedRetryAndPersistsMonotonicBumpsAcrossRestarts() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val root = tempFolder.newFolder("drafts-f6")
        fun restart() = ComposerDrafts(ComposerDraftStore(root, dispatcher))
        val backend = StubRemoteDraftBackend(origin = origin)
        val target = ComposerTarget(BackendKind.REMOTE, null, origin, "p1")

        // First save on a brand-new project keeps revision 0 for backward compatibility.
        val first = restart().save(target, backend, "hello", emptyList())
        assertEquals(0L, first.revision)
        // Unchanged retry (in-memory and across restart) keeps the exact same revision (same operationId).
        assertEquals(0L, restart().save(target, backend, "hello", emptyList()).revision)
        assertEquals(SessionDraft("hello", revision = 0L), restart().open(target, backend))

        // Editing, clearing, restarting, and re-entering the same text advances revision monotonically.
        val edited = restart().save(target, backend, "hello edited", emptyList())
        assertEquals(1L, edited.revision)
        val cleared = restart().save(target, backend, "", emptyList())
        assertEquals(2L, cleared.revision)
        assertEquals(2L, restart().save(target, backend, "", emptyList()).revision)

        val reentered = restart().save(target, backend, "hello", emptyList())
        assertEquals(3L, reentered.revision)
        assertEquals(3L, restart().open(target, backend).revision)
        assertEquals(3L, restart().save(target, backend, "hello", emptyList()).revision)
        assertEquals(0, backend.reads)
        assertEquals(0, backend.writes)

        // Existing legacy draft.json (revision=0, dirty=false) loads cleanly and bumps on edit.
        val legacyTarget = ComposerTarget(BackendKind.REMOTE, null, origin, "legacy")
        val legacyDir = legacyTarget.directory(root).apply { mkdirs() }
        File(legacyDir, "draft.json").writeText(
            """{"draft":{"value":{"text":"from-old-build","attachments":[],"revision":0,"quotes":[]},"dirty":false},"blobLengths":{}}""",
        )
        assertEquals(SessionDraft("from-old-build", revision = 0L), restart().open(legacyTarget, backend))
        assertEquals(0L, restart().save(legacyTarget, backend, "from-old-build", emptyList()).revision)
        assertEquals(1L, restart().save(legacyTarget, backend, "from-old-build updated", emptyList()).revision)
    }

    @Test
    fun appendInactiveBumpsNewSessionRevisionWithoutMutatingEstablishedSessionRevision() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val root = tempFolder.newFolder("drafts-append")
        fun restart() = ComposerDrafts(ComposerDraftStore(root, dispatcher))
        val backend = StubRemoteDraftBackend(initialHost = SessionDraft("existing", revision = 4), origin = origin)

        val newTarget = ComposerTarget(BackendKind.REMOTE, null, origin, "p1")
        restart().save(newTarget, backend, "draft text", emptyList())
        assertEquals(1, restart().appendInactive(newTarget, listOf(localFile("a1")), 4) { "" })
        val updatedNew = restart().local(newTarget)
        assertEquals(1L, updatedNew.revision)
        assertEquals(listOf("a1"), updatedNew.attachments.map { it.id })

        val sessionTarget = ComposerTarget(BackendKind.REMOTE, "ses_1", origin, null)
        restart().open(sessionTarget, backend)
        assertEquals(1, restart().appendInactive(sessionTarget, listOf(localFile("a2")), 4) { "" })
        val updatedSession = restart().local(sessionTarget)
        assertEquals(4L, updatedSession.revision)
        assertEquals(listOf("a2"), updatedSession.attachments.map { it.id })
    }

    @Test
    fun dirtyLocalDraftConvergesOnlyWhenTextQuotesAndAttachmentsAllMatchHigherHostRevision() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val root = tempFolder.newFolder("drafts-f9a")
        fun restart() = ComposerDrafts(ComposerDraftStore(root, dispatcher))
        val target = ComposerTarget(BackendKind.REMOTE, "s", origin, null)
        val quote1 = DraftQuote("q1", "code", "Main.kt:1", "val x = 1")
        val quote2 = DraftQuote("q2", "code", "Main.kt:2", "val x = 2")
        val localConfirmed = remoteAttachment("s", "res_1", localId = "local-uuid", base64Data = "YWJj")
        val hostConfirmed = remoteAttachment("s", "res_1", localId = "res_1", base64Data = "")

        val backend = StubRemoteDraftBackend(
            initialHost = SessionDraft("base", listOf(localConfirmed), revision = 2, quotes = listOf(quote1)),
            origin = origin,
        )
        restart().open(target, backend)

        // 1) Identical text, quotes, and confirmed remote attachment (despite different local id/base64) converges cleanly.
        backend.setConnected(false)
        restart().save(target, backend, "edited", listOf(localConfirmed), quotes = listOf(quote1))
        backend.host = SessionDraft("edited", listOf(hostConfirmed), revision = 3, quotes = listOf(quote1))
        backend.setConnected(true)
        val converged = restart().open(target, backend)
        assertEquals(backend.host, converged)
        assertEquals(0, backend.writes)

        // 2) Same text and attachments, but different quotes -> MUST conflict.
        backend.setConnected(false)
        restart().save(target, backend, "same text", listOf(hostConfirmed), quotes = listOf(quote1))
        backend.host = SessionDraft("same text", listOf(hostConfirmed), revision = 4, quotes = listOf(quote2))
        backend.setConnected(true)
        val quoteConflict = runCatching { restart().open(target, backend) }.exceptionOrNull()
        assertTrue("Different quotes must trigger DraftConflict", quoteConflict is DraftConflict)
        assertEquals(backend.host, (quoteConflict as DraftConflict).current)
        assertEquals(3L, restart().local(target).revision)
        assertEquals(listOf(quote1), restart().local(target).quotes)

        // 3) Same text and quotes, but different remote attachment -> MUST conflict.
        backend.host = SessionDraft("same text", listOf(remoteAttachment("s", "res_2")), revision = 4, quotes = listOf(quote1))
        val attConflict = runCatching { restart().open(target, backend) }.exceptionOrNull()
        assertTrue("Different remote attachment must trigger DraftConflict", attConflict is DraftConflict)
        assertEquals(3L, restart().local(target).revision)

        // 4) Same text and quotes, but local attachment is un-uploaded (remote == null) -> MUST conflict.
        backend.setConnected(false)
        val unuploaded = localFile("local-new", name = "note.txt")
        restart().save(target, backend, "same text", listOf(unuploaded), quotes = listOf(quote1))
        backend.host = SessionDraft("same text", listOf(hostConfirmed), revision = 5, quotes = listOf(quote1))
        backend.setConnected(true)
        val uploadConflict = runCatching { restart().open(target, backend) }.exceptionOrNull()
        assertTrue("Un-uploaded local attachment must never match remote attachment", uploadConflict is DraftConflict)
        assertEquals(3L, restart().local(target).revision)
        assertEquals(listOf(unuploaded), restart().local(target).attachments)
    }

    @Test
    fun regressedOrDivergentSameRevisionHostNeverDowngradesLocalDraft() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val root = tempFolder.newFolder("drafts-f9b")
        fun restart() = ComposerDrafts(ComposerDraftStore(root, dispatcher))
        val target = ComposerTarget(BackendKind.REMOTE, "s", origin, null)
        val quote = DraftQuote("q1", "code", "A.kt:1", "fun a()")
        val att = remoteAttachment("s", "res_1")
        val v5 = SessionDraft("local v5", listOf(att), revision = 5, quotes = listOf(quote))

        val backend = StubRemoteDraftBackend(initialHost = v5, origin = origin)
        assertEquals(v5, restart().open(target, backend))

        // 1) Clean local at rev=5, Host regresses to rev=2 with different text -> conflict, local untouched.
        backend.host = SessionDraft("older host", emptyList(), revision = 2)
        val regressedDiff = runCatching { restart().open(target, backend) }.exceptionOrNull()
        assertTrue(regressedDiff is DraftConflict)
        assertEquals(backend.host, (regressedDiff as DraftConflict).current)
        assertEquals(v5, restart().local(target))

        // 2) Clean local at rev=5, Host regresses to rev=2 even with identical content -> conflict, local stays rev=5.
        backend.host = v5.copy(revision = 2)
        val regressedSame = runCatching { restart().open(target, backend) }.exceptionOrNull()
        assertTrue(regressedSame is DraftConflict)
        assertEquals(v5, restart().local(target))

        // 3) Clean local at rev=5, Host returns rev=5 with divergent quotes -> conflict, local untouched.
        backend.host = v5.copy(quotes = emptyList())
        val sameRevDivergent = runCatching { restart().open(target, backend) }.exceptionOrNull()
        assertTrue(sameRevDivergent is DraftConflict)
        assertEquals(v5, restart().local(target))

        // 4) Clean local at rev=5, Host returns identical rev=5 -> succeeds without writing.
        backend.host = v5
        assertEquals(v5, restart().open(target, backend))
        assertEquals(0, backend.writes)

        // 5) Dirty local at rev=5, Host regresses to rev=3 (even identical content) -> conflict, local stays dirty at rev=5.
        backend.setConnected(false)
        restart().save(target, backend, "offline v5", listOf(att), quotes = listOf(quote))
        backend.host = SessionDraft("offline v5", listOf(att), revision = 3, quotes = listOf(quote))
        backend.setConnected(true)
        val dirtyRegressed = runCatching { restart().open(target, backend) }.exceptionOrNull()
        assertTrue(dirtyRegressed is DraftConflict)
        assertEquals(SessionDraft("offline v5", listOf(att), revision = 5, quotes = listOf(quote)), restart().local(target))

        // 6) Explicit user confirmation via acceptHost still resolves cleanly.
        val accepted = restart().acceptHost(target, backend.host)
        assertEquals(backend.host, accepted)
        assertEquals(backend.host, restart().local(target))
    }
}
