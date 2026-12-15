package com.mashiro.sokami.localagent

import com.mashiro.sokami.core.ChatAttachment
import com.mashiro.sokami.core.CompactionCheckpoint
import com.mashiro.sokami.core.ContextInspection
import com.mashiro.sokami.core.ConversationItem
import com.mashiro.sokami.core.PermissionMode
import com.mashiro.sokami.core.QueueMode
import com.mashiro.sokami.core.ReasoningLevel
import com.mashiro.sokami.core.SessionSummary
import com.mashiro.sokami.core.SessionContent
import com.mashiro.sokami.core.PlanProposalStatus
import com.mashiro.sokami.core.InterruptReason
import com.mashiro.sokami.core.TurnStatus
import com.mashiro.sokami.core.UserMessageDelivery
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import java.util.concurrent.ConcurrentLinkedQueue

internal suspend fun LocalAndroidBackend.deleteSessionImpl(sessionId: String): Result<Unit> = suspendRunCatching {
    val (job, compJob, titleJob) = synchronized(turnLock) {
        deletingSessions.add(sessionId)
        Triple(
            runningJobs.remove(sessionId),
            compactionJobs.remove(sessionId),
            autoTitleJobs.remove(sessionId),
        )
    }
    try {
        steerQueues.remove(sessionId)
        nextTurnQueues.remove(sessionId)
        pausedInputs.remove(sessionId)
        sessionAllowedTools.remove(sessionId)
        toolFrameCache.clearSession(sessionId)
        cancelPendingForSession(sessionId)
        job?.cancelAndJoin()
        compJob?.cancelAndJoin()
        titleJob?.cancelAndJoin()
        var cleared = false
        var nextActiveId: String? = null
        var seq: Long? = null
        sessionMutex(sessionId).withLock {
            val remaining = withContext(Dispatchers.IO) {
                store.deleteSession(sessionId)
                store.setKv("session_prompt_snapshot:$sessionId", null)
                store.setKv("session_prompt_rev:$sessionId", null)
                store.setKv("session_prompt_body:$sessionId", null)
                store.setKv("session_renamed:$sessionId", null)
                store.setKv("session_autotitled:$sessionId", null)
                store.listSessions()
            }
            _state.update { cur ->
                val isDeletingActive = cur.activeSessionId == sessionId
                val resolvedNext = if (isDeletingActive) remaining.firstOrNull { it.archivedAt == null }?.id else cur.activeSessionId
                cleared = isDeletingActive
                nextActiveId = resolvedNext
                if (isDeletingActive && seq == null) {
                    seq = selectionSeq.incrementAndGet()
                }
                val isDraftFallback = isDeletingActive && resolvedNext == null
                cur.copy(
                    sessions = remaining,
                    activeSessionId = resolvedNext,
                    content = if (isDeletingActive) null else cur.content,
                    permissionMode = if (isDraftFallback) PermissionMode.WORKSPACE_AUTO else cur.permissionMode,
                    contextUsage = if (isDraftFallback) null else cur.contextUsage,
                    queuedCount = if (isDraftFallback) 0 else cur.queuedCount,
                    queuedMessages = if (isDraftFallback) emptyList() else cur.queuedMessages,
                    sessionLoadError = if (isDeletingActive) null else cur.sessionLoadError,
                )
            }
        }
        val loadId = nextActiveId
        if (cleared && loadId != null) {
            loadSessionIo(loadId, expectedSeq = seq)
        }
        notifyRunningCount()
        withContext(Dispatchers.IO) { attachmentStorage.deleteSessionAttachments(sessionId) }
    } finally {
        synchronized(turnLock) {
            deletingSessions.remove(sessionId)
            compactingSessions.remove(sessionId)
        }
        sessionMutexes.remove(sessionId)
    }
}


internal suspend fun LocalAndroidBackend.sendMessageWithMutexHeld(
    sid: String,
    effectiveText: String,
    queueMode: QueueMode?,
    attachments: List<ChatAttachment>,
    expectedSessionId: String?,
    retryOf: String? = null,
) {
    if (expectedSessionId != null && _state.value.activeSessionId != expectedSessionId) {
        error("Active session changed before send completed")
    }
    if (sid in deletingSessions) error("Session is being deleted")
    val session = withContext(Dispatchers.IO) {
        store.listSessions().firstOrNull { it.id == sid } ?: error("Session not found")
    }
    val selected = _state.value
    if (session.readOnlyReason != null || (selected.activeSessionId == sid && selected.content?.readOnlyUnreadable == true)) {
        error("This session contains encrypted items whose Keystore key was lost and is read-only.")
    }

    val input = LocalAgentStore.PendingInput(
        LocalAndroidBackend.newId("itm"), sid, effectiveText, queueMode ?: QueueMode.STEER,
        attachments.map { it.copy(base64Data = "") },
        retryOf,
    )
    withContext(Dispatchers.IO) {
        attachmentStorage.persistItemAttachments(sid, input.id, attachments)
        val jobToStart = try {
            synchronized(turnLock) {
                check(sid !in deletingSessions) { "Session is being deleted" }
                val running = runningJobs[sid]?.isCompleted == false
                check(running || sid !in compactingSessions) { "Cannot start a turn during compaction" }
                store.enqueueInput(input)
                if (running) {
                    val queue = if (input.mode == QueueMode.STEER) steerQueues else nextTurnQueues
                    queue.getOrPut(sid) { ConcurrentLinkedQueue() }.add(input)
                    null
                } else {
                    createTurnJobLocked(sid, input, UserMessageDelivery.NORMAL)
                }
            }
        } catch (failure: Exception) {
            if (attachments.isNotEmpty() && store.pendingInputs().none { it.id == input.id }) {
                attachmentStorage.removeCachedAttachments(sid, input.id)
                java.nio.file.Files.deleteIfExists(attachmentStorage.attachmentFile(sid, input.id).toPath())
            }
            throw failure
        }
        if (jobToStart == null) {
            syncQueuedCount(sid)
        } else {
            jobToStart.start()
            notifyRunningCount()
        }
    }
}

internal suspend fun LocalAndroidBackend.setSessionModelImpl(modelId: String, reasoning: ReasoningLevel): Result<Unit> = suspendRunCatching {
    val sid = _state.value.activeSessionId ?: error("No active session")
    sessionMutex(sid).withLock {
        synchronized(turnLock) {
            val activeJob = runningJobs[sid]
            if (activeJob != null && !activeJob.isCompleted) error("Cannot switch models while a turn is running")
            if (sid in compactingSessions) error("Cannot switch models while compaction is running")
        }
        withContext(Dispatchers.IO) {
            val found = store.listProviders().flatMap { it.models }.any { it.id == modelId }
            require(found) { "Model not found: $modelId" }
            store.updateSessionModel(sid, modelId, reasoning)
            val content = _state.value.content
            val ctxUsage = computeContextUsage(sid, content)
            val freshSessions = store.listSessions()
            _state.update { cur ->
                cur.copy(
                    sessions = freshSessions,
                    contextUsage = if (cur.activeSessionId == sid) ctxUsage else cur.contextUsage,
                )
            }
        }
    }
}

internal suspend fun LocalAndroidBackend.forkSessionImpl(sessionId: String): Result<SessionSummary> = suspendRunCatching {
    sessionMutex(sessionId).withLock {
        synchronized(turnLock) {
            if (sessionId in deletingSessions) error("Session is being deleted")
            val activeJob = runningJobs[sessionId]
            if (activeJob != null && !activeJob.isCompleted) error("Cannot fork session while a turn is running")
            if (sessionId in compactingSessions) error("Cannot fork session while compaction is running")
        }
        val seq = selectionSeq.incrementAndGet()
        withContext(Dispatchers.IO) {
            val source = store.listSessions().firstOrNull { it.id == sessionId } ?: error("Session not found")
            val sourceContent = store.loadSessionContent(sessionId, secrets)
            if (sourceContent.turns.none { it.turn.status != TurnStatus.RUNNING }) {
                error("Cannot fork a session without any completed turns")
            }
            val forked = copyHistory(source, sourceContent)
            reloadMetadataSync()
            loadSessionSync(forked.id, expectedSeq = seq)
            store.listSessions().firstOrNull { it.id == forked.id } ?: forked
        }
    }
}

internal suspend fun LocalAndroidBackend.compactSessionImpl(sessionId: String, instructions: String?): Result<Unit> =
    compactSessionInternal(sessionId, instructions, trigger = "manual", insideActiveTurn = false)

internal suspend fun LocalAndroidBackend.compactSessionInternal(
    sessionId: String,
    instructions: String?,
    trigger: String,
    insideActiveTurn: Boolean = false,
): Result<Unit> = suspendRunCatching {
    val runBody: suspend () -> Unit = {
        val callerJob = currentCoroutineContext()[Job]
        synchronized(turnLock) {
            if (sessionId in deletingSessions) error("Session is being deleted")
            if (!insideActiveTurn) {
                val activeJob = runningJobs[sessionId]
                if (activeJob != null && !activeJob.isCompleted) {
                    error("Cannot compact while a turn is running")
                }
            }
            if (!compactingSessions.add(sessionId)) {
                error("Compaction is already running for this session")
            }
            if (!insideActiveTurn && callerJob != null) {
                compactionJobs[sessionId] = callerJob
            }
        }
        try {
            withContext(Dispatchers.IO) {
                val session = store.listSessions().firstOrNull { it.id == sessionId } ?: error("Session not found")
                val content = store.loadSessionContent(sessionId, secrets)
                if (session.readOnlyReason != null || content.readOnlyUnreadable) {
                    error("This session is read-only and cannot be compacted.")
                }
                if (content.seq <= 0L || content.turns.isEmpty()) error("No conversation turns to compact")
                val boundary = store.getContextBoundary(sessionId)
                val resetSeq = boundary.afterSeq ?: 0L
                val seqMap = store.getItemSeqMap(sessionId)
                val active = content.turns.filter { entry ->
                    entry.items.any { seqMap.getValue(it.id) > resetSeq }
                }
                check(active.isNotEmpty()) { "No new conversation turns since last compaction" }
                // Retain the latest turn verbatim unless the user explicitly compacts a single turn.
                val lastIncluded = if (active.size > 1) active[active.lastIndex - 1] else active.single()
                val throughSeq = lastIncluded.items.maxOf { seqMap.getValue(it.id) }
                val prefix = content.copy(turns = content.turns.take(content.turns.indexOf(lastIncluded) + 1))
                val tokensBefore = buildContextInspectionSync(sessionId, content, boundary, seqMap)?.usage?.usedTokens
                val history = rebuildMessagesFromStoreImpl(sessionId, prefix, boundary, seqMap, forCompaction = true)
                    ?: error("Session history cannot be decrypted")
                val startedAt = System.currentTimeMillis()
                val summary = summarizeHistoryForCompaction(sessionId, history, instructions?.trim())
                val completedAt = System.currentTimeMillis()
                val nextBoundary = LocalAgentStore.ContextBoundary(throughSeq, summary)
                val tokensAfter = buildContextInspectionSync(
                    sessionId, content, nextBoundary, seqMap, newCheckpoint = true,
                )?.usage?.usedTokens
                currentCoroutineContext().ensureActive()
                check(sessionId !in deletingSessions) { "Session is being deleted" }
                store.saveCompaction(
                    sessionId,
                    CompactionCheckpoint(
                        id = LocalAndroidBackend.newId("cmp"),
                        afterTurnId = content.turns.lastOrNull()?.turn?.id,
                        afterSeq = content.seq,
                        resetAfterSeq = throughSeq,
                        status = "completed",
                        trigger = trigger,
                        summary = summary,
                        tokensBefore = tokensBefore,
                        tokensAfter = tokensAfter,
                        createdAt = startedAt,
                        completedAt = completedAt,
                    ),
                )
                toolFrameCache.clearSession(sessionId)
                if (_state.value.activeSessionId == sessionId) {
                    loadSessionSync(sessionId, expectedSeq = selectionSeq.get(), onlyIfActive = true)
                }
            }
        } finally {
            synchronized(turnLock) {
                compactingSessions.remove(sessionId)
                if (!insideActiveTurn && callerJob != null) {
                    compactionJobs.remove(sessionId, callerJob)
                }
            }
        }
    }
    if (insideActiveTurn) runBody() else sessionMutex(sessionId).withLock { runBody() }
}

internal suspend fun LocalAndroidBackend.inspectContextImpl(sessionId: String): Result<ContextInspection> = suspendRunCatching {
    withContext(Dispatchers.IO) {
        val insp = buildContextInspectionSync(sessionId) ?: error("Session not found")
        _state.update { cur ->
            if (cur.activeSessionId == sessionId) cur.copy(contextUsage = insp.usage) else cur
        }
        insp
    }
}

internal suspend fun LocalAndroidBackend.refreshPromptImpl(sessionId: String): Result<Boolean> = suspendRunCatching {
    sessionMutex(sessionId).withLock {
        synchronized(turnLock) {
            if (sessionId in deletingSessions) error("Session is being deleted")
            val activeJob = runningJobs[sessionId]
            if (activeJob != null && !activeJob.isCompleted) error("Cannot refresh prompt while a turn is running")
            if (sessionId in compactingSessions) error("Cannot refresh prompt while compaction is running")
        }
        withContext(Dispatchers.IO) {
            if (!store.sessionExists(sessionId)) error("Session not found")
            val parts = buildSystemPromptParts()
            val currentRev = sha256Short(parts.fullPrompt)
            val prevRev = loadLockedPromptSnapshot(sessionId)?.rev
            saveLockedPromptSnapshot(sessionId, currentRev, parts)
            val updated = prevRev != currentRev
            val ctxUsage = computeContextUsage(sessionId, null)
            _state.update { cur ->
                if (cur.activeSessionId == sessionId) cur.copy(contextUsage = ctxUsage) else cur
            }
            updated
        }
    }
}

internal suspend fun LocalAndroidBackend.rewindToTurnImpl(turnId: String): Result<Int> = suspendRunCatching {
    val sid = _state.value.activeSessionId ?: error("No active session")
    val rewindSeq = selectionSeq.get()
    sessionMutex(sid).withLock {
        if (_state.value.activeSessionId != sid || selectionSeq.get() != rewindSeq) {
            error("Active session changed before rewind completed")
        }
        synchronized(turnLock) {
            if (sid in deletingSessions) error("Session is being deleted")
            val activeJob = runningJobs[sid]
            if (activeJob != null && !activeJob.isCompleted) error("Cannot rewind while a turn is running")
            if (sid in compactingSessions) error("Cannot rewind while compaction is running")
        }
        withContext(Dispatchers.IO) {
            val session = store.listSessions().firstOrNull { it.id == sid } ?: error("Session not found")
            val content = store.loadSessionContent(sid, secrets)
            if (session.readOnlyReason != null || content.readOnlyUnreadable) {
                error("This session is read-only and cannot be rewound.")
            }
            val idx = content.turns.indexOfFirst { it.turn.id == turnId }
            if (idx < 0) error("Turn not found")
            if (idx >= content.turns.lastIndex) return@withContext 0
            val nextTurnId = content.turns[idx + 1].turn.id
            val removedTurns = content.turns.size - (idx + 1)
            val removedIds = store.deleteTurnsFrom(sid, nextTurnId)
            for (iid in removedIds) {
                attachmentStorage.removeCachedAttachments(sid, iid)
                toolFrameCache.removeItem(sid, iid)
                runCatching { attachmentStorage.attachmentFile(sid, iid).delete() }.getOrNull()
            }
            loadSessionSync(sid, expectedSeq = rewindSeq, onlyIfActive = true)
            removedTurns
        }
    }
}

/** Copy the exact prefix, including any earlier messages in the same turn, without mutating the source. */
private suspend fun LocalAndroidBackend.copyHistory(
    source: SessionSummary,
    content: SessionContent,
    before: ConversationItem.UserMessage? = null,
): SessionSummary {
    val now = System.currentTimeMillis()
    val forked = source.copy(
        id = LocalAndroidBackend.newId("ses"),
        title = if (source.title.isBlank()) "Fork" else "${source.title} (Fork)".take(100),
        createdAt = now,
        lastActivityAt = now,
        parentSessionId = source.id,
        pinned = false,
        archivedAt = null,
        lastTurn = null,
    )
    var index = if (before == null) content.turns.size else content.turns.indexOfFirst { entry ->
        entry.items.any { it.id == before.id }
    }
    check(index >= 0) { "Message not found" }
    if (before != null && before.delivery != UserMessageDelivery.STEER) {
        // Dropping only the last attempt would reactivate its superseded predecessor in the child.
        while (true) {
            val retryOf = content.turns[index].turn.retryOf ?: break
            do { index-- } while (index >= 0 && content.turns[index].turn.id != retryOf)
            check(index >= 0) { "Original attempt not found" }
        }
    }
    val complete = content.turns.take(index)
    val prefix = complete.toMutableList()
    if (before?.delivery == UserMessageDelivery.STEER) {
        val entry = content.turns[index]
        val items = entry.items.takeWhile { it.id != before.id }
        if (items.isNotEmpty()) {
            prefix.add(entry.copy(
                turn = entry.turn.copy(
                    status = TurnStatus.INTERRUPTED,
                    interruptReason = InterruptReason.USER,
                    completedAt = before.startedAt,
                    error = null,
                ),
                items = items,
            ))
        }
    }
    val completedIds = complete.mapTo(hashSetOf()) { it.turn.id }
    val checkpoints = content.compactions.filter { it.afterTurnId in completedIds }
    val boundary = if (before == null) store.getContextBoundary(source.id) else {
        val seqs = store.getItemSeqMap(source.id)
        val checkpoint = checkpoints.lastOrNull { it.status == "completed" }
        val plan = prefix.asSequence().flatMap { it.items }.filterIsInstance<ConversationItem.PlanProposal>()
            .filter { it.status == PlanProposalStatus.APPROVED_CLEAR }.maxOfOrNull { seqs.getValue(it.id) }
        if (plan != null && plan > (checkpoint?.resetAfterSeq ?: 0)) LocalAgentStore.ContextBoundary(plan)
        else LocalAgentStore.ContextBoundary(checkpoint?.resetAfterSeq, checkpoint?.summary)
    }
    val copiedIds = mutableMapOf<String, String>()
    try {
        for (entry in prefix) {
            for (item in entry.items) {
                currentCoroutineContext().ensureActive()
                val newId = LocalAndroidBackend.newId("itm")
                copiedIds[item.id] = newId
                if (item !is ConversationItem.UserMessage) continue
                val files = attachmentStorage.loadUserAttachments(source.id, item, fromDisk = true)
                if (files.isNotEmpty()) attachmentStorage.persistItemAttachments(forked.id, newId, files)
            }
        }
        currentCoroutineContext().ensureActive()
        store.forkSessionCopy(source.id, forked, LocalAgentStore.ForkHistory(
            prefix.map { it.turn }, copiedIds, checkpoints.mapTo(hashSetOf()) { it.id }, boundary,
        ))
    } catch (failure: Exception) {
        try {
            attachmentStorage.deleteSessionAttachments(forked.id)
        } catch (cleanup: Exception) {
            failure.addSuppressed(cleanup)
        }
        throw failure
    }
    return forked
}

internal suspend fun LocalAndroidBackend.replayMessage(
    turnId: String,
    itemId: String?,
    edit: String? = null,
): Result<Unit> = suspendRunCatching {
    val sid = _state.value.activeSessionId ?: error("No active session")
    val selection = selectionSeq.get()
    sessionMutex(sid).withLock {
        synchronized(turnLock) {
            check(sid !in deletingSessions && sid !in compactingSessions && runningJobs[sid]?.isCompleted != false) {
                "Session is busy"
            }
        }
        withContext(Dispatchers.IO) {
            val source = store.listSessions().firstOrNull { it.id == sid } ?: error("Session not found")
            val content = store.loadSessionContent(sid, secrets)
            check(source.readOnlyReason == null && !content.readOnlyUnreadable) { "Session is read-only" }
            val target = content.turns.firstOrNull { it.turn.id == turnId } ?: error("Turn not found")
            check(content.turns.none { it.turn.retryOf == turnId }) { "This attempt has been superseded" }
            val user = target.items.filterIsInstance<ConversationItem.UserMessage>().firstOrNull {
                if (itemId == null) it.delivery != UserMessageDelivery.STEER else it.id == itemId
            } ?: error("Message not found in this turn")
            val attachments = attachmentStorage.loadUserAttachments(sid, user, fromDisk = true)
            val text = edit?.trim() ?: user.text
            check(text.isNotBlank() || attachments.isNotEmpty()) { "The message is empty" }
            check(_state.value.activeSessionId == sid && selectionSeq.get() == selection) { "Session selection changed" }
            if (edit == null && target.turn.id == content.turns.last().turn.id) {
                val retryId = if (user.delivery == UserMessageDelivery.STEER) null else turnId
                if (retryId != null) {
                    check(target.items.none { it is ConversationItem.ToolCall }) { "Cannot retry a turn with tool side effects" }
                    val reset = store.getContextBoundary(sid).afterSeq
                    check(reset == null || store.getItemSeqMap(sid).getValue(user.id) > reset) { "Turn precedes the context boundary" }
                }
                sendMessageWithMutexHeld(sid, text, null, attachments, sid, retryId)
            } else {
                val child = copyHistory(source, content, user)
                sessionMutex(child.id).withLock {
                    reloadMetadataSync()
                    loadSessionSync(child.id, expectedSeq = selection)
                    sendMessageWithMutexHeld(child.id, text, null, attachments, child.id)
                }
            }
        }
    }
}

