package com.mashiro.sokami

import com.mashiro.sokami.core.ApprovalDecision
import com.mashiro.sokami.core.BackendKind
import com.mashiro.sokami.core.BackendUiState
import com.mashiro.sokami.core.ChatAttachment
import com.mashiro.sokami.core.DeletionWorkspace
import com.mashiro.sokami.core.ConnectionPhase
import com.mashiro.sokami.core.DraftConflict
import com.mashiro.sokami.core.DraftQuote
import com.mashiro.sokami.core.RemoteConnectionSnapshot
import com.mashiro.sokami.core.RemoteSessionDrafts
import com.mashiro.sokami.core.RemoteMessageSender
import com.mashiro.sokami.core.RemoteSendTarget
import com.mashiro.sokami.core.FirstTurnSettings
import com.mashiro.sokami.core.SendUnconfirmed
import com.mashiro.sokami.core.SessionDraft
import com.mashiro.sokami.vm.ComposerDraftStore
import com.mashiro.sokami.vm.ComposerDrafts
import com.mashiro.sokami.vm.ComposerTarget
import com.mashiro.sokami.core.ClarificationAnswer
import com.mashiro.sokami.core.ModelConfig
import com.mashiro.sokami.core.PermissionMode
import com.mashiro.sokami.core.PlanDecision
import com.mashiro.sokami.core.QueueMode
import com.mashiro.sokami.core.ReasoningLevel
import com.mashiro.sokami.core.SearchHit
import com.mashiro.sokami.core.MessageSearchResult
import com.mashiro.sokami.core.SensitiveMeta
import com.mashiro.sokami.core.SessionBackend
import com.mashiro.sokami.core.SessionSummary
import com.mashiro.sokami.core.SwarmTaskStatus
import com.mashiro.sokami.core.WorkspaceFileItem
import com.mashiro.sokami.ui.navigation.ShellUiEffect
import com.mashiro.sokami.ui.navigation.SokamiRoute
import com.mashiro.sokami.vm.MainShellViewModel
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class AppPhase6UnitTest {
    private val testDispatcher = StandardTestDispatcher()

    @Before
    fun setUp() {
        Dispatchers.setMain(testDispatcher)
    }

    @After
    fun tearDown() {
        Dispatchers.resetMain()
    }

    internal open class FakeSessionBackend(
        override val kind: BackendKind = BackendKind.LOCAL,
    ) : SessionBackend {
        val mutableState = MutableStateFlow(BackendUiState(kind = kind, ready = true))
        override val state: StateFlow<BackendUiState> = mutableState.asStateFlow()

        val drafts = LinkedHashMap<String?, String>()
        val draftLoadDelaysMs = HashMap<String?, Long>()
        val sentMessages = mutableListOf<Triple<String, QueueMode?, List<ChatAttachment>>>()
        val workspaceFiles = mutableMapOf<String, ByteArray>()
        var searchHandler: suspend (String) -> List<SearchHit> = { emptyList() }
        var createdCounter = 0
        var failSendOnce: Throwable? = null
        val deletedSessions = mutableListOf<String>()

        override suspend fun selectSession(sessionId: String) {
            mutableState.value = mutableState.value.copy(activeSessionId = sessionId)
        }

        override suspend fun clearActiveSession() {
            mutableState.value = mutableState.value.copy(activeSessionId = null, content = null)
        }

        override suspend fun createSession(
            projectId: String?,
            modelId: String,
            reasoning: ReasoningLevel,
            permissionMode: PermissionMode?,
        ): Result<SessionSummary> {
            val s = SessionSummary(
                id = "ses_new_${++createdCounter}",
                title = "",
                modelId = modelId,
                createdAt = 1L,
                lastActivityAt = 1L,
                projectId = projectId,
                reasoning = reasoning,
            )
            mutableState.value = mutableState.value.copy(
                sessions = listOf(s) + mutableState.value.sessions,
                activeSessionId = s.id,
            )
            return Result.success(s)
        }

        override suspend fun prepareDeleteSession(sessionId: String): Result<DeletionWorkspace?> = Result.success(null)
        override suspend fun deleteSession(sessionId: String): Result<Unit> {
            deletedSessions.add(sessionId)
            return Result.success(Unit)
        }
        override suspend fun renameSession(sessionId: String, title: String) = Result.success(Unit)
        override suspend fun searchSessions(query: String): List<SessionSummary> = emptyList()
        override suspend fun searchMessages(query: String) = MessageSearchResult(searchHandler(query))

        override suspend fun sendMessage(
            text: String,
            queueMode: QueueMode?,
            attachments: List<ChatAttachment>,
            expectedSessionId: String?,
        ): Result<Unit> {
            failSendOnce?.let {
                failSendOnce = null
                return Result.failure(it)
            }
            sentMessages.add(Triple(text, queueMode, attachments))
            return Result.success(Unit)
        }

        override suspend fun interruptTurn() = Result.success(Unit)
        override suspend fun getDraft(sessionId: String?): String {
            val d = draftLoadDelaysMs[sessionId] ?: 0L
            if (d > 0L) delay(d)
            return drafts[sessionId].orEmpty()
        }

        override suspend fun saveDraft(sessionId: String?, text: String) {
            if (text.isEmpty()) drafts.remove(sessionId) else drafts[sessionId] = text
        }

        override suspend fun setPermissionMode(mode: PermissionMode) = Result.success(Unit)
        override suspend fun setSessionModel(modelId: String, reasoning: ReasoningLevel) = Result.success(Unit)
        override suspend fun forkSession(sessionId: String) = Result.failure<SessionSummary>(UnsupportedOperationException())
        override suspend fun compactSession(sessionId: String, instructions: String?) = Result.success(Unit)
        override suspend fun listWorkspaceFiles(relativePath: String) = Result.success(
            workspaceFiles.keys.map { WorkspaceFileItem(relativePath = it, name = it.substringAfterLast('/'), isDirectory = false, sizeBytes = workspaceFiles[it]!!.size.toLong(), lastModifiedAt = 1L) },
        )
        override fun workspaceFilePages(query: String) = kotlinx.coroutines.flow.flow {
            val matches = listWorkspaceFiles("").getOrThrow().filter { it.relativePath.contains(query) }
            matches.forEachIndexed { index, file ->
                emit(com.mashiro.sokami.core.WorkspaceFilePage(listOf(file), index < matches.lastIndex))
            }
        }
        override suspend fun readWorkspaceFile(relativePath: String): Result<String> {
            val bytes = workspaceFiles[relativePath] ?: return Result.failure(IllegalArgumentException("File not found"))
            if (bytes.any { it == 0.toByte() }) {
                return Result.failure(IllegalArgumentException("Binary file cannot be read as UTF-8 text"))
            }
            return Result.success(bytes.toString(Charsets.UTF_8))
        }
        override suspend fun readWorkspaceFileBytes(relativePath: String, maxBytes: Int): Result<ByteArray> =
            workspaceFiles[relativePath]?.let { Result.success(it) } ?: Result.failure(IllegalArgumentException("File not found"))

        override suspend fun respondApproval(approvalId: String, decision: ApprovalDecision, choiceId: String?) = Result.success(Unit)
        override suspend fun respondClarification(clarificationId: String, answers: List<ClarificationAnswer>, skippedAll: Boolean) = Result.success(Unit)
        override suspend fun respondPlan(planId: String, decision: PlanDecision, feedback: String?, nextMode: PermissionMode?) = Result.success(Unit)
        override suspend fun undoFileBatch(batchId: String) = Result.success("ok")
        override fun decryptSensitive(meta: SensitiveMeta) = Result.success("")
        override fun exportActiveSessionMarkdown(untitledLabel: String, maskedPlaceholder: (String) -> String) = ""
        override suspend fun refreshSwarm() = Unit
        override suspend fun createSwarm(title: String?) = Result.success(Unit)
        override suspend fun postSwarmMessage(body: String) = Result.success(Unit)
        override suspend fun createSwarmTask(title: String, description: String, assignee: String?) = Result.success(Unit)
        override suspend fun updateSwarmTask(taskId: String, status: SwarmTaskStatus, note: String?) = Result.success(Unit)
        override fun clearBannerError() = Unit
    }

    private fun makeAttachment(id: String) = ChatAttachment(
        id = id,
        filename = "$id.png",
        mimeType = "image/png",
        base64Data = "AQID",
        sizeBytes = 3,
        isImage = true,
    )

    @Test
    fun filenamesReflectTheJpegSentToTheModel() {
        assertEquals("20.jpg", AttachmentMediaLoader.jpegFilename("20.png"))
        assertEquals("示例.v2.jpg", AttachmentMediaLoader.jpegFilename("照片/示例.v2.HEIC"))
        assertEquals("input.JPEG", AttachmentMediaLoader.jpegFilename("input.JPEG"))
        assertEquals("preview.jpg", AttachmentMediaLoader.jpegFilename("preview"))
        assertEquals("image.jpg", AttachmentMediaLoader.jpegFilename(".webp"))
    }

    @Test
    fun lateAttachmentDoesNotDisplaceAnActiveDraftLoadedFromTheLocalBackend() = runTest {
        val drafts = ComposerDrafts(ComposerDraftStore(null, testDispatcher))
        val backend = FakeSessionBackend().apply { this.drafts["current"] = "preserve active draft" }
        val current = ComposerTarget(BackendKind.LOCAL, "current", null, null)
        assertEquals("preserve active draft", drafts.open(current, backend).text)
        val previous = current.copy(sessionId = "previous")
        assertEquals(1, drafts.appendInactive(previous, listOf(makeAttachment("late")), 4, backend::getDraft))
        assertEquals("preserve active draft", drafts.local(current).text)
        assertEquals("late", drafts.local(previous).attachments.single().id)
    }

    @Test
    fun lateAttachmentPreservesInactiveTextEvenWhenThereWasNoManifest() = runTest {
        val kind = BackendKind.LOCAL
        val backend = FakeSessionBackend()
        backend.drafts["A"] = "legacy A"
        val vm = MainShellViewModel(backgroundScope, { kind }, testDispatcher, readLocalText = backend::getDraft)
        var text = ""
        fun select(id: String) {
            vm.transitionDraftTarget(kind, id, backend, text, { text = "" }) { _, _, loaded -> text = loaded }
            runCurrent()
        }
        select("A")
        assertEquals("legacy A", text)
        val a = vm.composerTarget(kind, "A", backend)
        vm.stageAttachments(a, 1) {
            delay(100)
            makeAttachment("delayed")
        }
        select("B")
        advanceTimeBy(101)
        runCurrent()
        select("A")
        assertEquals("legacy A", text)
        assertEquals("delayed", vm.attachmentsFor(kind, "A").single().id)
    }

    @Test
    fun coldImportReportsFailuresAndCapacityOnceToTheFirstCollector() = runTest {
        val vm = MainShellViewModel(backgroundScope, { BackendKind.LOCAL }, testDispatcher)
        val target = ComposerTarget(BackendKind.LOCAL, null, null, null)
        vm.stageAttachments(target, 5) { null }
        runCurrent()
        val effects = mutableListOf<ShellUiEffect>()
        val collector = backgroundScope.launch { vm.effects.collect { effects.add(it) } }
        runCurrent()
        val message = (effects.single() as ShellUiEffect.ToastMessage).message
        assertTrue(message.contains("1, 2, 3, 4"))
        assertTrue(message.contains("Up to 4"))
        collector.cancel()
        runCurrent()
        backgroundScope.launch { vm.effects.collect { effects.add(it) } }
        runCurrent()
        assertEquals(1, effects.size)
    }

    @Test
    fun cancelledOrUnpersistedCameraResultKeepsTheSourceAndReleasesItsSlot() = runTest {
        val kind = BackendKind.LOCAL
        val backend = FakeSessionBackend()
        val vm = MainShellViewModel(backgroundScope, { kind }, testDispatcher)
        val target = vm.composerTarget(kind, "s", backend)
        vm.transitionDraftTarget(kind, "s", backend, "", {}) { _, _, _ -> }
        runCurrent()
        var released = 0
        vm.stageAttachments(target, 1, { released++ }) { throw kotlinx.coroutines.CancellationException("cancel") }
        vm.stageAttachments(target, 1, { released++ }) { null }
        runCurrent()
        assertEquals(0, released)
        assertEquals(0, vm.preparingAttachments.value)
        vm.stageAttachments(target, 1, { released++ }) { makeAttachment("ok") }
        runCurrent()
        assertEquals(1, released)
        assertEquals("ok", vm.attachmentsFor(kind, "s").single().id)
    }

    @Test
    fun coldShareWaitsForTheSelectedDraftBeforeMergingAttachments() = runTest {
        val kind = BackendKind.LOCAL
        val backend = FakeSessionBackend()
        backend.drafts["s"] = "Existing text"
        backend.draftLoadDelaysMs["s"] = 200L
        val vm = MainShellViewModel(backgroundScope, { kind }, testDispatcher)
        val target = vm.composerTarget(kind, "s", backend)
        vm.stageAttachments(target, 1) { makeAttachment("from-share") }
        runCurrent()
        assertTrue(vm.attachmentsFor(kind, "s").isEmpty())
        var restored = ""
        vm.transitionDraftTarget(kind, "s", backend, "", {}) { _, _, text -> restored = text }
        runCurrent()
        assertEquals(1, vm.preparingAttachments.value)
        advanceTimeBy(201)
        runCurrent()
        assertEquals("Existing text", restored)
        assertEquals("Existing text", backend.drafts["s"])
        assertEquals(listOf("from-share"), vm.attachmentsFor(kind, "s").map { it.id })
        assertEquals(0, vm.preparingAttachments.value)
    }

    @Test
    fun slowMediaStaysInItsOriginalDraftAcrossProjectAndHostSwitches() = runTest {
        val kind = BackendKind.REMOTE
        val backend = object : FakeSessionBackend(kind), RemoteSessionDrafts {
            override suspend fun readSessionDraft(origin: String, sessionId: String) = error("New drafts remain on device")
            override suspend fun writeSessionDraft(origin: String, sessionId: String, draft: SessionDraft) = error("Unexpected upload")
        }
        val vm = MainShellViewModel(backgroundScope, { kind }, testDispatcher)
        var draft = ""
        fun select(origin: String, project: String) {
            backend.mutableState.value = backend.state.value.copy(connection = RemoteConnectionSnapshot(ConnectionPhase.CONNECTED, origin))
            vm.updatePendingNewSession(kind) { it.copy(projectId = project) }
            vm.transitionDraftTarget(kind, null, backend, draft, { draft = "" }) { _, _, text -> draft = text }
            runCurrent()
        }
        select("https://first.test", "a")
        draft = "draft A"
        val original = vm.composerTarget(kind, null, backend)
        var cleaned = false
        vm.stageAttachments(original, 1, { cleaned = true }) {
            delay(500)
            makeAttachment("slow")
        }
        assertEquals(1, vm.preparingAttachments.value)
        assertFalse(vm.sendOrCreateAndSend(kind, backend, draft, null, null, emptyList()) { _, _, _ -> error("blocked") })
        select("https://first.test", "b")
        assertEquals(0, vm.preparingAttachments.value)
        draft = "draft B"
        select("https://second.test", "a")
        vm.addAttachments(kind, null, listOf(makeAttachment("other")))
        advanceTimeBy(501)
        runCurrent()
        assertTrue(cleaned)
        assertEquals(listOf("other"), vm.attachmentsFor(kind, null).map { it.id })
        select("https://first.test", "b")
        assertEquals("draft B", draft)
        assertTrue(vm.attachmentsFor(kind, null).isEmpty())
        select("https://first.test", "a")
        assertEquals("draft A", draft)
        assertEquals(listOf("slow"), vm.attachmentsFor(kind, null).map { it.id })
        assertEquals(0, vm.preparingAttachments.value)
        assertEquals(0, backend.createdCounter)
    }

    @Test
    fun mediaReservationsBoundOverlappingSelectionsAndReleaseFailedAndRejectedSlots() = runTest {
        val kind = BackendKind.LOCAL
        val backend = FakeSessionBackend()
        val vm = MainShellViewModel(backgroundScope, { kind }, testDispatcher)
        vm.transitionDraftTarget(kind, null, backend, "", {}) { _, _, _ -> }
        runCurrent()
        val target = vm.composerTarget(kind, null, backend)
        val cleanups = mutableListOf<String>()
        vm.stageAttachments(target, 3, { cleanups += "slow" }) {
            delay(100)
            if (it == 1) throw java.io.IOException("stream closed")
            makeAttachment("slow-$it")
        }
        vm.stageAttachments(target, 2, { cleanups += "fast" }) {
            assertEquals(0, it)
            makeAttachment("fast")
        }
        vm.stageAttachments(target, 1, { cleanups += "rejected" }) { error("No capacity") }
        assertEquals(4, vm.preparingAttachments.value)
        vm.addAttachments(kind, null, listOf(makeAttachment("overflow")))
        runCurrent()
        assertEquals(3, vm.preparingAttachments.value)
        assertEquals(listOf("fast"), vm.attachmentsFor(kind, null).map { it.id })
        advanceTimeBy(301)
        runCurrent()
        assertEquals(0, vm.preparingAttachments.value)
        assertEquals(listOf("fast", "slow"), cleanups)
        vm.addAttachments(kind, null, listOf(makeAttachment("retry")))
        assertEquals(listOf("fast", "slow-0", "slow-2", "retry"), vm.attachmentsFor(kind, null).map { it.id })
    }

    private class DelayedDraftBackend(var host: SessionDraft) :
        FakeSessionBackend(BackendKind.REMOTE), RemoteSessionDrafts, RemoteMessageSender {
        val accepted = CompletableDeferred<String>()
        var readGate: CompletableDeferred<Unit>? = null
        var ackGate: CompletableDeferred<Unit>? = null
        var sendCount = 0
        var recoveries = 0
        var failReads = false
        val writes = mutableListOf<SessionDraft>()

        init {
            mutableState.value = mutableState.value.copy(
                activeSessionId = "s",
                connection = RemoteConnectionSnapshot(ConnectionPhase.CONNECTED, "https://draft.test"),
            )
        }

        override suspend fun readSessionDraft(origin: String, sessionId: String): SessionDraft {
            if (sessionId != "s") return SessionDraft()
            check(!failReads) { "Read failed" }
            readGate?.await()
            return host
        }

        override suspend fun writeSessionDraft(origin: String, sessionId: String, draft: SessionDraft): SessionDraft {
            check(sessionId == "s")
            if (draft.revision != host.revision) throw DraftConflict(host)
            writes.add(draft)
            host = draft.copy(revision = draft.revision + 1)
            ackGate?.await()
            return host
        }

        override suspend fun sendDraft(
            target: RemoteSendTarget, draft: SessionDraft, first: FirstTurnSettings?, queueMode: QueueMode?,
        ): Result<String> {
            sendCount++
            return Result.success(accepted.await())
        }

        override suspend fun recoverDraftSend(target: RemoteSendTarget, draft: SessionDraft): String? {
            recoveries++
            return null
        }
        override suspend fun forgetDraftSend(target: RemoteSendTarget, draft: SessionDraft) = Unit
    }

    @Test
    fun lateSendReceiptDoesNotConsumeFilesReusedByANewerRemoteDraft() = runTest {
        val kind = BackendKind.REMOTE
        val files = listOf(makeAttachment("a"), makeAttachment("b"))
        val backend = DelayedDraftBackend(SessionDraft("same", files, revision = 1))
        val vm = MainShellViewModel(backgroundScope, { kind }, testDispatcher)
        vm.transitionDraftTarget(kind, "s", backend, "", {}) { _, _, _ -> }
        runCurrent()
        assertTrue(vm.sendOrCreateAndSend(kind, backend, "same", null, null, files, onConsumeAttachments = vm::consumeAttachments))
        runCurrent()
        vm.transitionDraftTarget(kind, "other", backend, "", {}) { _, _, _ -> }
        runCurrent()
        backend.host = backend.host.copy(revision = 3)
        vm.transitionDraftTarget(kind, "s", backend, "", {}) { _, _, _ -> }
        runCurrent()
        assertEquals(files, vm.attachmentsFor(kind, "s"))
        backend.accepted.complete("s")
        runCurrent()
        vm.saveCurrentDraft(kind, "s", backend, "same!")
        runCurrent()
        assertEquals(files, vm.attachmentsFor(kind, "s"))
        assertEquals(SessionDraft("same!", files, revision = 4), backend.host)
    }

    @Test
    fun aQueuedAttachmentSaveUsesTheFilesMergedDuringRefresh() = runTest {
        val kind = BackendKind.REMOTE
        val backend = DelayedDraftBackend(SessionDraft("old", revision = 1))
        val vm = MainShellViewModel(backgroundScope, { kind }, testDispatcher)
        vm.transitionDraftTarget(kind, "s", backend, "", {}) { _, _, _ -> }
        runCurrent()
        val remote = listOf(makeAttachment("a"), makeAttachment("b"))
        val local = makeAttachment("new")
        backend.host = SessionDraft("desktop", remote, revision = 2)
        val gate = CompletableDeferred<Unit>()
        backend.readGate = gate
        vm.transitionDraftTarget(kind, "s", backend, "old", {}) { _, _, _ -> }
        runCurrent()
        vm.addAttachments(kind, "s", listOf(local))
        runCurrent()
        gate.complete(Unit)
        runCurrent()
        assertEquals(remote + local, vm.attachmentsFor(kind, "s"))
        assertEquals(SessionDraft("desktop", remote + local, revision = 3), backend.host)
        assertEquals(1, backend.writes.size)
    }

    @Test
    fun newerHostDraftWinsIfItArrivesWhileSending() = runTest {
        val kind = BackendKind.REMOTE
        val files = listOf(makeAttachment("a"), makeAttachment("b"))
        val backend = DelayedDraftBackend(SessionDraft("old", files, revision = 1))
        val vm = MainShellViewModel(backgroundScope, { kind }, testDispatcher)
        vm.transitionDraftTarget(kind, "s", backend, "", {}) { _, _, _ -> }
        runCurrent()
        assertTrue(vm.sendOrCreateAndSend(kind, backend, "old", null, null, files, onConsumeAttachments = vm::consumeAttachments))
        runCurrent()
        val newer = SessionDraft("other device", files, revision = 3)
        backend.host = newer
        vm.transitionDraftTarget(kind, "s", backend, "", {}) { _, _, _ -> }
        backend.accepted.complete("s")
        runCurrent()
        assertEquals(newer, backend.host)
        assertEquals(files, vm.attachmentsFor(kind, "s"))
        assertEquals(null, vm.conflictingDrafts.value)
        assertTrue(backend.writes.isEmpty())
    }

    @Test
    fun failedRemoteReadAllowsNeitherStaleRecoveryNorAnUncheckedSend() = runTest {
        val kind = BackendKind.REMOTE
        val backend = DelayedDraftBackend(SessionDraft("old", revision = 1))
        val vm = MainShellViewModel(backgroundScope, { kind }, testDispatcher)
        vm.transitionDraftTarget(kind, "s", backend, "", {}) { _, _, _ -> }
        runCurrent()
        val recoveries = backend.recoveries
        backend.host = SessionDraft("new", listOf(makeAttachment("b")), revision = 2)
        backend.failReads = true
        vm.transitionDraftTarget(kind, "s", backend, "old", {}) { _, _, _ -> }
        runCurrent()
        assertEquals(recoveries, backend.recoveries)
        backend.failReads = false
        vm.sendOrCreateAndSend(kind, backend, "old", null, null, emptyList(), onConsumeAttachments = vm::consumeAttachments)
        runCurrent()
        assertEquals(0, backend.sendCount)
        assertEquals(backend.host, vm.conflictingDrafts.value?.host)
        assertEquals("old", vm.conflictingDrafts.value?.device?.text)
    }

    @Test
    fun switchingDuringRefreshNeverReattachesAFileRemovedElsewhere() = runTest {
        val kind = BackendKind.REMOTE
        val backend = DelayedDraftBackend(SessionDraft("old", listOf(makeAttachment("a")), revision = 1))
        val vm = MainShellViewModel(backgroundScope, { kind }, testDispatcher)
        vm.transitionDraftTarget(kind, "s", backend, "", {}) { _, _, _ -> }
        runCurrent()
        val gate = CompletableDeferred<Unit>()
        backend.readGate = gate
        backend.host = SessionDraft(revision = 2)
        vm.transitionDraftTarget(kind, "s", backend, "old", {}) { _, _, _ -> }
        runCurrent()
        vm.transitionDraftTarget(kind, "other", backend, "old", {}) { _, _, _ -> }
        gate.complete(Unit)
        runCurrent()
        vm.transitionDraftTarget(kind, "s", backend, "", {}) { _, _, _ -> }
        runCurrent()
        assertTrue(vm.attachmentsFor(kind, "s").isEmpty())
        assertEquals(SessionDraft(revision = 2), backend.host)
        assertTrue(backend.writes.isEmpty())
    }

    @Test
    fun firstSendOpensItsSessionOnlyWhileTheOriginatingComposerRemainsBlank() = runTest {
        val kind = BackendKind.REMOTE
        for (stillBlank in listOf(false, true)) {
            val backend = DelayedDraftBackend(SessionDraft())
            backend.mutableState.value = backend.state.value.copy(activeSessionId = null, permissionMode = PermissionMode.ASK)
            val vm = MainShellViewModel(backgroundScope, { kind }, testDispatcher)
            vm.transitionDraftTarget(kind, null, backend, "", {}) { _, _, _ -> }
            runCurrent()
            var blank = true
            assertTrue(vm.sendOrCreateAndSend(
                kind, backend, "first", null, ModelConfig("m", "p", "m", "model"), emptyList(),
                canOpenCreated = { blank }, onConsumeAttachments = vm::consumeAttachments,
            ))
            runCurrent()
            blank = stillBlank
            backend.accepted.complete("created")
            runCurrent()
            assertEquals(1, backend.sendCount)
            assertEquals(if (stillBlank) "created" else null, backend.state.value.activeSessionId)
        }
    }

    @Test
    fun addingAnotherFileWaitsForACommittedWriteInsteadOfCancellingItsReceipt() = runTest {
        val kind = BackendKind.REMOTE
        val backend = DelayedDraftBackend(SessionDraft("old", revision = 1))
        val vm = MainShellViewModel(backgroundScope, { kind }, testDispatcher)
        vm.transitionDraftTarget(kind, "s", backend, "", {}) { _, _, _ -> }
        runCurrent()
        val gate = CompletableDeferred<Unit>()
        backend.ackGate = gate
        val a = makeAttachment("a")
        val b = makeAttachment("b")
        vm.addAttachments(kind, "s", listOf(a))
        runCurrent()
        assertEquals(2L, backend.host.revision)
        vm.addAttachments(kind, "s", listOf(b))
        runCurrent()
        gate.complete(Unit)
        runCurrent()
        assertEquals(null, vm.conflictingDrafts.value)
        assertEquals(SessionDraft("old", listOf(a, b), revision = 3), backend.host)
    }

    @Test
    fun queuedTextSaveIncludesTheFileAddedBeforeTheWriterRuns() = runTest {
        val kind = BackendKind.REMOTE
        val original = makeAttachment("one")
        val added = makeAttachment("two")
        val backend = DelayedDraftBackend(SessionDraft("old", listOf(original), revision = 1))
        val vm = MainShellViewModel(backgroundScope, { kind }, testDispatcher)
        vm.transitionDraftTarget(kind, "s", backend, "", {}) { _, _, _ -> }
        runCurrent()
        vm.saveCurrentDraft(kind, "s", backend, "edited")
        vm.addAttachments(kind, "s", listOf(added))
        runCurrent()
        assertEquals(listOf(SessionDraft("edited", listOf(original, added), revision = 1)), backend.writes)
        assertEquals(listOf(original, added), backend.host.attachments)
    }

    @Test
    fun failedFirstSendCannotRestoreItsTextIntoAnotherProject() = runTest {
        val kind = BackendKind.REMOTE
        val backend = DelayedDraftBackend(SessionDraft())
        backend.mutableState.value = backend.state.value.copy(activeSessionId = null, permissionMode = PermissionMode.ASK)
        val vm = MainShellViewModel(backgroundScope, { kind }, testDispatcher)
        val effects = mutableListOf<ShellUiEffect>()
        val collector = launch { vm.effects.collect { effects.add(it) } }
        vm.updatePendingNewSession(kind) { it.copy(projectId = "first") }
        vm.transitionDraftTarget(kind, null, backend, "", {}) { _, _, _ -> }
        runCurrent()
        assertTrue(vm.sendOrCreateAndSend(
            kind, backend, "private", null, ModelConfig("m", "p", "m", "model"), emptyList(),
            onConsumeAttachments = vm::consumeAttachments,
        ))
        runCurrent()
        assertEquals(1, backend.sendCount)
        vm.updatePendingNewSession(kind) { it.copy(projectId = "second") }
        vm.transitionDraftTarget(kind, null, backend, "", {}) { _, _, _ -> }
        runCurrent()
        backend.accepted.completeExceptionally(SendUnconfirmed())
        runCurrent()
        assertTrue(effects.none { it is ShellUiEffect.RestoreComposerText })
        vm.updatePendingNewSession(kind) { it.copy(projectId = "first") }
        var restored = ""
        vm.transitionDraftTarget(kind, null, backend, "", {}) { _, _, text -> restored = text }
        runCurrent()
        assertEquals("private", restored)
        collector.cancel()
    }

    @Test
    fun removingAnInFlightRemoteAttachmentCancelsItsTransferAndKeepsTheText() = runTest {
        var cancelled = false
        var started = false
        var saved: SessionDraft? = null
        val backend = object : FakeSessionBackend(BackendKind.REMOTE), RemoteSessionDrafts {
            override suspend fun readSessionDraft(origin: String, sessionId: String) = SessionDraft("keep", revision = 4)
            override suspend fun writeSessionDraft(origin: String, sessionId: String, draft: SessionDraft): SessionDraft {
                if (draft.attachments.isNotEmpty()) {
                    started = true
                    try {
                        kotlinx.coroutines.awaitCancellation()
                    } finally {
                        cancelled = true
                    }
                }
                return draft.copy(revision = 5).also { saved = it }
            }
        }
        backend.mutableState.value = backend.state.value.copy(
            activeSessionId = "s",
            connection = RemoteConnectionSnapshot(ConnectionPhase.CONNECTED, "https://draft.test"),
        )
        val vm = MainShellViewModel(backgroundScope, { BackendKind.REMOTE }, testDispatcher)
        vm.transitionDraftTarget(BackendKind.REMOTE, "s", backend, "", {}) { _, _, _ -> }
        runCurrent()
        vm.addAttachments(BackendKind.REMOTE, "s", listOf(makeAttachment("pending")))
        runCurrent()
        assertTrue(started)
        vm.removeAttachment(BackendKind.REMOTE, "s", "pending")
        runCurrent()
        assertTrue(cancelled)
        assertEquals("keep", saved?.text)
        assertEquals(0, saved?.attachments?.size)
    }

    @Test
    fun deviceDraftsSurviveRestartKeepProjectsSeparateAndPreserveOfflineConflicts() = runTest {
        val root = java.nio.file.Files.createTempDirectory("android-drafts").toFile()
        try {
            fun restart() = ComposerDrafts(ComposerDraftStore(root, testDispatcher))
            val backend = object : FakeSessionBackend(BackendKind.REMOTE), RemoteSessionDrafts {
                var host = SessionDraft("original", revision = 3)
                var requests = 0
                override suspend fun readSessionDraft(origin: String, sessionId: String): SessionDraft {
                    requests++
                    return host
                }
                override suspend fun writeSessionDraft(origin: String, sessionId: String, draft: SessionDraft): SessionDraft {
                    requests++
                    if (host.revision != draft.revision) throw DraftConflict(host)
                    host = draft.copy(revision = draft.revision + 1)
                    return host
                }
            }
            val online = RemoteConnectionSnapshot(ConnectionPhase.CONNECTED, "https://host")
            backend.mutableState.value = backend.state.value.copy(connection = online)
            val project = ComposerTarget(BackendKind.REMOTE, null, online.serverOrigin, "p1")
            val picture = makeAttachment("image")
            restart().save(project, backend, "draft one", listOf(picture))
            assertEquals(SessionDraft("draft one", listOf(picture)), restart().open(project, backend))
            assertEquals(SessionDraft(), restart().open(project.copy(projectId = "p2"), backend))
            assertEquals(SessionDraft(), restart().open(project.copy(origin = "https://other"), backend))
            assertEquals(0, backend.requests)
            val key = project.copy(sessionId = "s", projectId = null)
            assertEquals(backend.host, restart().open(key, backend))
            backend.mutableState.value = backend.state.value.copy(connection = online.copy(phase = ConnectionPhase.DISCONNECTED))
            restart().save(key, backend, "offline edit", listOf(picture))
            backend.host = SessionDraft("edited elsewhere", revision = 4)
            backend.mutableState.value = backend.state.value.copy(connection = online)
            val error = runCatching { restart().open(key, backend) }.exceptionOrNull()
            assertEquals(backend.host, (error as DraftConflict).current)
            assertEquals(SessionDraft("offline edit", listOf(picture), 3), restart().local(key))
            assertEquals("edited elsewhere", backend.host.text)
            restart().save(key, backend, "offline edit", listOf(picture), expectedRevision = 4)
            assertEquals(SessionDraft("offline edit", listOf(picture), 5), backend.host)
            val quote = DraftQuote("q", "code", "a.kt:1", "val answer = 42")
            backend.host = SessionDraft("review", listOf(picture), 6, listOf(quote))
            val loaded = restart().open(key, backend)
            assertEquals("val answer = 42\n\nreview", loaded.messageText())
            restart().save(key, backend, "append", loaded.attachments)
            assertEquals(listOf(quote), backend.host.quotes)
            assertEquals(listOf(picture), backend.host.attachments)
            restart().save(key, backend, "", emptyList(), quotes = emptyList())
            assertEquals(SessionDraft(revision = 8), backend.host)
        } finally {
            root.deleteRecursively()
        }
    }

    @Test
    fun mainShellViewModelDraftTransitionPreventsABCRaceAndPreservesEachSessionDraft() = runTest {
        val backend = FakeSessionBackend()
        backend.drafts["A"] = "Saved A"
        backend.drafts["B"] = "Saved B"
        backend.drafts["C"] = "Saved C"
        // Make loading B much slower than loading C to simulate out-of-order async I/O
        backend.draftLoadDelaysMs["B"] = 400L
        backend.draftLoadDelaysMs["C"] = 10L

        val vm = MainShellViewModel(
            appScope = backgroundScope,
            currentBackendKindProvider = { BackendKind.LOCAL },
            ioDispatcher = testDispatcher,
            searchDebounceMs = 50L,
        )
        val loaded = mutableListOf<Triple<BackendKind, String?, String>>()

        // Enter A
        vm.transitionDraftTarget(BackendKind.LOCAL, "A", backend, departingText = "", onClearComposerBeforeSuspend = {}) { k, s, d ->
            loaded.add(Triple(k, s, d))
        }
        advanceUntilIdle()
        assertEquals(listOf(Triple(BackendKind.LOCAL, "A", "Saved A")), loaded)

        // Rapidly switch A -> B -> C while typing "Edited A"
        val jB = launch {
            vm.transitionDraftTarget(BackendKind.LOCAL, "B", backend, departingText = "Edited A", onClearComposerBeforeSuspend = {}) { k, s, d ->
                loaded.add(Triple(k, s, d))
            }
        }
        val jC = launch {
            vm.transitionDraftTarget(BackendKind.LOCAL, "C", backend, departingText = "", onClearComposerBeforeSuspend = {}) { k, s, d ->
                loaded.add(Triple(k, s, d))
            }
        }
        advanceUntilIdle()
        jB.join()
        jC.join()

        assertEquals("Departing text from A must be saved under A", "Edited A", backend.drafts["A"])
        assertEquals("Unloaded B must not be overwritten with a blank draft", "Saved B", backend.drafts["B"])
        assertEquals("Final restored draft must belong to C, never stale B", Triple(BackendKind.LOCAL, "C", "Saved C"), loaded.last())
    }

    @Test
    fun mainShellViewModelEnforces4AttachmentLimitAndIsolatesPerSession() = runTest {
        val vm = MainShellViewModel(
            appScope = backgroundScope,
            currentBackendKindProvider = { BackendKind.LOCAL },
            ioDispatcher = testDispatcher,
        )
        val effects = mutableListOf<ShellUiEffect>()
        val collectJob = launch { vm.effects.collect { effects.add(it) } }
        runCurrent()

        repeat(5) { idx ->
            vm.addAttachments(BackendKind.LOCAL, "ses_1", listOf(makeAttachment("a$idx")))
        }
        advanceUntilIdle()

        assertEquals(4, vm.attachmentsBySession.value[BackendKind.LOCAL to "ses_1"]?.size)
        assertTrue(
            "5th attachment must emit limit toast effect",
            effects.any { it is ShellUiEffect.ToastMessage && it.message.contains("4") },
        )

        // Different session & different backend have independent attachment buckets
        vm.addAttachments(BackendKind.LOCAL, "ses_2", listOf(makeAttachment("b1")))
        vm.addAttachments(BackendKind.REMOTE, "ses_1", listOf(makeAttachment("r1")))
        assertEquals(1, vm.attachmentsBySession.value[BackendKind.LOCAL to "ses_2"]?.size)
        assertEquals(1, vm.attachmentsBySession.value[BackendKind.REMOTE to "ses_1"]?.size)

        vm.removeAttachment(BackendKind.LOCAL, "ses_1", "a0")
        assertEquals(3, vm.attachmentsBySession.value[BackendKind.LOCAL to "ses_1"]?.size)

        vm.clearAttachments(BackendKind.LOCAL, "ses_1")
        assertNull(vm.attachmentsBySession.value[BackendKind.LOCAL to "ses_1"])
        collectJob.cancel()
    }

    @Test
    fun mainShellViewModelSendOrCreateAndSendCreatesSessionAndConsumesAttachments() = runTest {
        val backend = FakeSessionBackend()
        val vm = MainShellViewModel(
            appScope = backgroundScope,
            currentBackendKindProvider = { BackendKind.LOCAL },
            ioDispatcher = testDispatcher,
        )
        val att = makeAttachment("att1")
        vm.addAttachments(BackendKind.LOCAL, null, listOf(att))
        var consumed: List<String> = emptyList()

        vm.sendOrCreateAndSend(
            originKind = BackendKind.LOCAL,
            backend = backend,
            text = "Hello Sokami",
            queueMode = null,
            effectiveModel = ModelConfig(id = "m1", providerId = "p1", modelId = "gpt-5", name = "GPT-5"),
            baseAttachments = listOf(att),
            onConsumeAttachments = { _, _, ids -> consumed = ids },
        )
        runCurrent() // Also drain immediate work launched in backgroundScope.

        assertEquals(1, backend.createdCounter)
        assertEquals(1, backend.sentMessages.size)
        assertEquals("Hello Sokami", backend.sentMessages.single().first)
        assertEquals(listOf("att1"), consumed)
    }

    @Test
    fun mainShellViewModelSendAttachesAtMentionTextFilesAndRejectsBinary() = runTest {
        val backend = FakeSessionBackend()
        backend.mutableState.value = backend.mutableState.value.copy(activeSessionId = "s1")
        backend.workspaceFiles["notes.md"] = "# Hello".toByteArray(Charsets.UTF_8)
        backend.workspaceFiles["large.txt"] = ("a".repeat(65_535) + "测" + "b".repeat(100_000)).toByteArray()
        backend.workspaceFiles["img.bin"] = byteArrayOf(0x00, 0x01, 0x02, 0x03)

        val vm = MainShellViewModel(
            appScope = backgroundScope,
            currentBackendKindProvider = { BackendKind.LOCAL },
            ioDispatcher = testDispatcher,
        )
        val effects = mutableListOf<ShellUiEffect>()
        val collectJob = launch { vm.effects.collect { effects.add(it) } }

        vm.sendOrCreateAndSend(
            originKind = BackendKind.LOCAL,
            backend = backend,
            text = "Check @notes.md and @img.bin and @large.txt",
            queueMode = null,
            effectiveModel = ModelConfig(id = "m1", providerId = "p1", modelId = "gpt-5", name = "GPT-5"),
            baseAttachments = emptyList(),
            onConsumeAttachments = { _, _, _ -> },
        )
        runCurrent() // Also drain immediate work launched in backgroundScope.

        assertEquals(1, backend.sentMessages.size)
        assertEquals(listOf("notes.md", "large.txt"), backend.sentMessages.single().third.map { it.filename })
        assertTrue(effects.any { it is ShellUiEffect.ToastMessage && it.message.contains("65535") })
        assertTrue(
            "Binary @mention must emit user toast",
            effects.any { it is ShellUiEffect.ToastMessage && it.message.contains("img.bin") },
        )
        collectJob.cancel()
    }

    @Test
    fun remoteFirstSendRetainsTheSessionAndDraftWhenTheAcknowledgmentTimesOut() =
        checkFirstSendRecovery(canOpen = true)

    @Test
    fun recoveredFirstSendDoesNotNavigateAwayFromANewInput() =
        checkFirstSendRecovery(canOpen = false)

    private fun checkFirstSendRecovery(canOpen: Boolean) = runTest {
        var submitted: SessionDraft? = null
        var accepted = false
        var cleared = false
        val backend = object : FakeSessionBackend(BackendKind.REMOTE), RemoteMessageSender {
            override suspend fun sendDraft(
                target: RemoteSendTarget, draft: SessionDraft, first: FirstTurnSettings?, queueMode: QueueMode?,
            ): Result<String> {
                assertEquals(FirstTurnSettings("m", ReasoningLevel.OFF, PermissionMode.ASK), first)
                assertEquals(RemoteSendTarget("https://draft.test", null, null), target)
                submitted = draft
                return Result.failure(SendUnconfirmed())
            }
            override suspend fun recoverDraftSend(target: RemoteSendTarget, draft: SessionDraft) =
                "accepted-session".takeIf { accepted && submitted == draft }
            override suspend fun forgetDraftSend(target: RemoteSendTarget, draft: SessionDraft) {
                cleared = true
            }
        }
        backend.mutableState.value = backend.state.value.copy(
            permissionMode = PermissionMode.ASK,
            connection = RemoteConnectionSnapshot(ConnectionPhase.CONNECTED, "https://draft.test"),
        )
        val vm = MainShellViewModel(backgroundScope, { BackendKind.REMOTE }, testDispatcher)
        val attachment = makeAttachment("unsure")
        vm.addAttachments(BackendKind.REMOTE, null, listOf(attachment))
        val effects = mutableListOf<ShellUiEffect>()
        val collector = launch { vm.effects.collect { effects.add(it) } }
        vm.sendOrCreateAndSend(
            BackendKind.REMOTE, backend, "keep this", null, ModelConfig("m", "p", "m", "model"), listOf(attachment),
        ) { _, _, _ -> error("Unconfirmed attachment must not be consumed") }
        advanceTimeBy(30_001L)
        runCurrent()
        assertEquals(0, backend.createdCounter)
        assertTrue(backend.sentMessages.isEmpty())
        assertEquals("keep this", submitted?.text)
        assertEquals(null, backend.state.value.activeSessionId)
        assertTrue(backend.deletedSessions.isEmpty())
        assertEquals("keep this", backend.drafts[null])
        assertEquals(listOf(attachment), vm.attachmentsFor(BackendKind.REMOTE, null))
        assertTrue(effects.any { it is ShellUiEffect.ToastMessage })
        assertFalse(cleared)
        accepted = true
        vm.transitionDraftTarget(BackendKind.REMOTE, null, backend, "keep this", {}, { canOpen }) { _, _, _ -> }
        runCurrent()
        assertTrue(cleared)
        assertEquals(if (canOpen) "accepted-session" else null, backend.state.value.activeSessionId)
        assertEquals(null, backend.drafts[null])
        assertTrue(vm.attachmentsFor(BackendKind.REMOTE, null).isEmpty())
        collector.cancel()
    }

    @Test
    fun mainShellViewModelRestoresComposerTextWhenSendFails() = runTest {
        val backend = FakeSessionBackend()
        backend.mutableState.value = backend.mutableState.value.copy(activeSessionId = "s1")
        backend.failSendOnce = IllegalStateException("Offline")

        val vm = MainShellViewModel(
            appScope = backgroundScope,
            currentBackendKindProvider = { BackendKind.LOCAL },
            ioDispatcher = testDispatcher,
        )
        val effects = mutableListOf<ShellUiEffect>()
        val collectJob = launch { vm.effects.collect { effects.add(it) } }

        vm.sendOrCreateAndSend(
            originKind = BackendKind.LOCAL,
            backend = backend,
            text = "Important prompt",
            queueMode = null,
            effectiveModel = ModelConfig(id = "m1", providerId = "p1", modelId = "gpt-5", name = "GPT-5"),
            baseAttachments = emptyList(),
            onConsumeAttachments = { _, _, _ -> },
        )
        runCurrent() // Also drain immediate work launched in backgroundScope.

        assertTrue(
            "Failed send must restore composer text",
            effects.any { it is ShellUiEffect.RestoreComposerText && it.text == "Important prompt" },
        )
        collectJob.cancel()
    }

    @Test
    fun mainShellViewModelDebouncesSearchAndCancelsStaleOutOfOrderResults() = runTest {
        val backend = FakeSessionBackend()
        backend.searchHandler = { q ->
            if (q == "old") delay(500L) else delay(10L)
            listOf(SearchHit(sessionId = "s_$q", sessionTitle = "Title $q", turnId = "t1", snippet = "snippet $q", lastActivityAt = 10L))
        }
        val vm = MainShellViewModel(
            appScope = backgroundScope,
            currentBackendKindProvider = { BackendKind.LOCAL },
            ioDispatcher = testDispatcher,
            searchDebounceMs = 100L,
        )

        vm.onSearchQueryChanged(backend, "old")
        advanceTimeBy(120L) // starts "old" search (500ms)
        vm.onSearchQueryChanged(backend, "new")
        advanceUntilIdle()

        assertEquals(listOf("s_new"), vm.messageSearch.value.result.hits.map { it.sessionId })

        backend.searchHandler = { error("network") }
        vm.onSearchQueryChanged(backend, "new")
        assertTrue(vm.messageSearch.value.loading)
        assertTrue(vm.messageSearch.value.result.hits.isEmpty())
        advanceUntilIdle()
        assertTrue(vm.messageSearch.value.failed)

        // Clearing query immediately empties hits
        vm.onSearchQueryChanged(backend, "   ")
        advanceUntilIdle()
        assertTrue(vm.messageSearch.value.result.hits.isEmpty())
        assertFalse(vm.messageSearch.value.failed)
    }

    @Test
    fun mainShellViewModelEnterNewSessionDraftStoresProjectAndClearsActiveSession() = runTest {
        val backend = FakeSessionBackend()
        backend.mutableState.value = backend.mutableState.value.copy(activeSessionId = "ses_old")
        val vm = MainShellViewModel(
            appScope = backgroundScope,
            currentBackendKindProvider = { BackendKind.REMOTE },
            ioDispatcher = testDispatcher,
        )
        var cleared = false
        vm.enterNewSessionDraft(
            originKind = BackendKind.REMOTE,
            backend = backend,
            departingText = "half written",
            projectId = "proj_99",
            forceEnterDraft = true,
            onClearComposerAndAttachments = { cleared = true },
        )
        runCurrent() // Also drain immediate work launched in backgroundScope.

        assertTrue(cleared)
        assertNull(backend.state.value.activeSessionId)
        assertEquals("proj_99", vm.pendingNewSessionByBackend.value[BackendKind.REMOTE]?.projectId)
    }

    @Test
    fun mainShellViewModelIntentShareRouteAndVoiceFlowsWorkCleanly() = runTest {
        val vm = MainShellViewModel(
            appScope = backgroundScope,
            currentBackendKindProvider = { BackendKind.LOCAL },
            ioDispatcher = testDispatcher,
        )
        val target = ComposerTarget(BackendKind.REMOTE, null, "https://first.test", "A")
        vm.postSharedText(target, "Shared link")
        vm.postSharedText(target, "Second link")
        assertEquals(2L, vm.shareRevision.value)
        assertNull(vm.consumeSharedText(target.copy(projectId = "B")))
        assertNull(vm.consumeSharedText(target.copy(origin = "https://second.test")))
        assertNull(vm.consumeSharedText(target.copy(sessionId = "another")))
        assertEquals("Shared link\nSecond link", vm.consumeSharedText(target))
        assertNull(vm.consumeSharedText(target))

        vm.requestRoute(SokamiRoute.QrScanner)
        assertEquals(SokamiRoute.QrScanner, vm.incomingRoute.value)
        vm.consumeIncomingRoute()
        assertNull(vm.incomingRoute.value)

        vm.requestNewChat()
        assertTrue(vm.pendingNewChat.value)
        vm.consumePendingNewChat()
        assertFalse(vm.pendingNewChat.value)

        vm.setVoiceListening(true)
        assertTrue(vm.isVoiceListening.value)
        vm.setWirelessAdbScanning(true)
        assertTrue(vm.wirelessAdbScanning.value)
    }

    @Test
    fun mainShellViewModelRefreshWorkspaceFilesCachesLocalOnly() = runTest {
        val localBackend = FakeSessionBackend(BackendKind.LOCAL)
        localBackend.workspaceFiles["a.kt"] = "fun a() {}".toByteArray()
        val vm = MainShellViewModel(
            appScope = backgroundScope,
            currentBackendKindProvider = { BackendKind.LOCAL },
            ioDispatcher = testDispatcher,
        )
        localBackend.workspaceFiles["b.kt"] = "fun b() {}".toByteArray()
        vm.requestWorkspaceFiles(localBackend, "")
        advanceUntilIdle()
        assertEquals(listOf("a.kt"), vm.workspaceFilesCache.value.files.map { it.relativePath })
        vm.requestWorkspaceFiles(localBackend, "", more = true)
        advanceUntilIdle()
        assertEquals(listOf("a.kt", "b.kt"), vm.workspaceFilesCache.value.files.map { it.relativePath })
        vm.requestWorkspaceFiles(localBackend, "a")
        vm.requestWorkspaceFiles(localBackend, "b")
        vm.requestWorkspaceFiles(localBackend, "a", more = true)
        advanceUntilIdle()
        assertEquals(listOf("b.kt"), vm.workspaceFilesCache.value.files.map { it.relativePath })

        vm.requestWorkspaceFiles(FakeSessionBackend(BackendKind.REMOTE), "")
        advanceUntilIdle()
        assertTrue("Remote mode must clear local workspace file cache", vm.workspaceFilesCache.value.files.isEmpty())
    }

    @Test
    fun mainShellViewModelConsumeAttachmentsRemovesOnlyConsumedIds() = runTest {
        val vm = MainShellViewModel(
            appScope = backgroundScope,
            currentBackendKindProvider = { BackendKind.LOCAL },
            ioDispatcher = testDispatcher,
        )
        vm.addAttachments(BackendKind.LOCAL, "s1", listOf(makeAttachment("a1"), makeAttachment("a2")))
        vm.consumeAttachments(BackendKind.LOCAL, "s1", listOf("a1"))
        assertEquals(listOf("a2"), vm.attachmentsBySession.value[BackendKind.LOCAL to "s1"]?.map { it.id })
    }

    @Test
    fun mainShellViewModelEmitsOpenSettingsWhenLocalModelsEmpty() = runTest {
        val backend = FakeSessionBackend(BackendKind.LOCAL)
        val vm = MainShellViewModel(
            appScope = backgroundScope,
            currentBackendKindProvider = { BackendKind.LOCAL },
            ioDispatcher = testDispatcher,
        )
        val effects = mutableListOf<ShellUiEffect>()
        val collectJob = launch { vm.effects.collect { effects.add(it) } }

        vm.sendOrCreateAndSend(
            originKind = BackendKind.LOCAL,
            backend = backend,
            text = "No model yet",
            queueMode = null,
            effectiveModel = null,
            baseAttachments = emptyList(),
            onConsumeAttachments = { _, _, _ -> },
        )
        runCurrent() // Also drain immediate work launched in backgroundScope.

        assertTrue(effects.any { it is ShellUiEffect.OpenSettings })
        assertTrue(backend.sentMessages.isEmpty())
        collectJob.cancel()
    }

    @Test
    fun attachmentMediaLoaderRejectsOversizedClipboardStreamsAndDecompressionBombsEarly() {
        // Synthetic 30 MiB stream that counts exact bytes actually consumed (no 30 MiB heap allocation)
        class CountingZeroStream(private val totalBytes: Long) : java.io.InputStream() {
            var consumed: Long = 0L
                private set

            override fun read(): Int {
                if (consumed >= totalBytes) return -1
                consumed++
                return 0x41
            }

            override fun read(b: ByteArray, off: Int, len: Int): Int {
                val remaining = totalBytes - consumed
                if (remaining <= 0L) return -1
                val toRead = minOf(len.toLong(), remaining).toInt()
                java.util.Arrays.fill(b, off, off + toRead, 0x41.toByte())
                consumed += toRead
                return toRead
            }
        }

        // 1. Generic attachment bounded read aborts immediately after MAX_ATTACHMENT_BYTES (2 MiB)
        val hugeGeneric = CountingZeroStream(30L * 1024L * 1024L)
        assertNull(AttachmentMediaLoader.readBoundedBytes(hugeGeneric))
        assertTrue(
            "Bounded reader must abort immediately after 2 MiB instead of buffering 30 MiB (consumed=${hugeGeneric.consumed})",
            hugeGeneric.consumed <= AttachmentMediaLoader.MAX_ATTACHMENT_BYTES + 16_384L,
        )

        // 2. BoundedInputStream aborts oversized 30 MiB clipboard image stream right at MAX_SOURCE_IMAGE_BYTES (24 MiB)
        val hugeImage = CountingZeroStream(30L * 1024L * 1024L)
        var threwLimit = false
        try {
            AttachmentMediaLoader.BoundedInputStream(hugeImage, AttachmentMediaLoader.MAX_SOURCE_IMAGE_BYTES).use { stream ->
                val buf = ByteArray(64 * 1024)
                while (stream.read(buf) > 0) {
                    // consume until limit trips
                }
            }
        } catch (_: AttachmentMediaLoader.StreamLimitExceededException) {
            threwLimit = true
        }
        assertTrue("Oversized image stream must trip StreamLimitExceededException", threwLimit)
        assertTrue(
            "Bounded image stream must stop right after 24 MiB cap (consumed=${hugeImage.consumed})",
            hugeImage.consumed <= AttachmentMediaLoader.MAX_SOURCE_IMAGE_BYTES + 64L * 1024L,
        )

        // 3. Pre-decode dimension & decompression-bomb guard
        assertEquals(1, AttachmentMediaLoader.computeImageSampleSize(1200, 900))
        assertEquals(2, AttachmentMediaLoader.computeImageSampleSize(4000, 3000))
        assertEquals(4, AttachmentMediaLoader.computeImageSampleSize(8000, 6000)) // 48 MP camera photo allowed & downsampled
        assertNull("Zero/negative dimensions must be rejected", AttachmentMediaLoader.computeImageSampleSize(0, 100))
        assertNull("Decompression bomb (65535x65535) must be rejected before bitmap allocation", AttachmentMediaLoader.computeImageSampleSize(65535, 65535))
    }

    @Test
    fun manifestDeclaresBatteryExemptionAndOverlayReusesForegroundService() {
        val manifest = java.io.File("src/main/AndroidManifest.xml").readText()
        assertTrue(
            "AndroidManifest must declare REQUEST_IGNORE_BATTERY_OPTIMIZATIONS for keep-alive intent (F-P1-76)",
            manifest.contains("android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS"),
        )
        assertFalse(
            "FloatingControlOverlayService must not be declared as a separate background Service (F-P1-76)",
            manifest.contains(".service.FloatingControlOverlayService"),
        )
        assertFalse(
            "FloatingControlOverlayService must be an in-process controller reusing AgentForegroundService, not android.app.Service",
            android.app.Service::class.java.isAssignableFrom(com.mashiro.sokami.service.FloatingControlOverlayService::class.java),
        )
    }
}
