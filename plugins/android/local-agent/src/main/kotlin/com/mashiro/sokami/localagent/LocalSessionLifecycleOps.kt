package com.mashiro.sokami.localagent

import com.mashiro.sokami.core.ChatAttachment
import com.mashiro.sokami.core.CompactionCheckpoint
import com.mashiro.sokami.core.ContextInspection
import com.mashiro.sokami.core.ConversationItem
import com.mashiro.sokami.core.PermissionMode
import com.mashiro.sokami.core.QueueMode
import com.mashiro.sokami.core.ReasoningLevel
import com.mashiro.sokami.core.SessionSummary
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
) {
    if (expectedSessionId != null && _state.value.activeSessionId != expectedSessionId) {
        error("Active session changed before send completed")
    }
    if (sid in deletingSessions) error("Session is being deleted")
    val (session, freshContent) = withContext(Dispatchers.IO) {
        val s = store.listSessions().firstOrNull { it.id == sid } ?: error("Session not found")
        val fc = store.loadSessionContent(sid, secrets)
        if (fc.readOnlyUnreadable) {
            store.markSessionReadOnly(sid, "keystore_key_lost")
            val list = store.listSessions()
            _state.update { cur ->
                if (cur.activeSessionId == sid) cur.copy(content = fc, sessions = list)
                else cur.copy(sessions = list)
            }
        }
        s to fc
    }
    if (session.readOnlyReason != null || freshContent.readOnlyUnreadable || _state.value.content?.readOnlyUnreadable == true) {
        error("This session contains encrypted items whose Keystore key was lost and is read-only.")
    }

    val input = LocalAgentStore.PendingInput(
        LocalAndroidBackend.newId("itm"), sid, effectiveText, queueMode ?: QueueMode.STEER,
        attachments.map { it.copy(base64Data = "") },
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
            val now = System.currentTimeMillis()
            val forkTitle = if (source.title.isBlank()) "Fork" else "${source.title} (Fork)".take(100)
            val forked = SessionSummary(
                id = LocalAndroidBackend.newId("ses"),
                title = forkTitle,
                modelId = source.modelId,
                reasoning = source.reasoning,
                createdAt = now,
                lastActivityAt = now,
                parentSessionId = source.id,
                tags = source.tags,
            )
            val copiedIds = mutableMapOf<String, String>()
            try {
                for (entry in sourceContent.turns) {
                    for (item in entry.items.filterIsInstance<ConversationItem.UserMessage>()) {
                        currentCoroutineContext().ensureActive()
                        val files = attachmentStorage.loadUserAttachments(sessionId, item, fromDisk = true)
                        if (files.isEmpty()) continue
                        val newId = LocalAndroidBackend.newId("itm")
                        attachmentStorage.persistItemAttachments(forked.id, newId, files)
                        copiedIds[item.id] = newId
                    }
                }
                currentCoroutineContext().ensureActive()
                store.forkSessionCopy(sessionId, forked, copiedIds)
            } catch (failure: Exception) {
                try {
                    attachmentStorage.deleteSessionAttachments(forked.id)
                } catch (cleanup: Exception) {
                    failure.addSuppressed(cleanup)
                }
                throw failure
            }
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
                runCatching { attachmentStorage.attachmentFile(sid, iid).delete() }.getOrNull()
            }
            loadSessionSync(sid, expectedSeq = rewindSeq, onlyIfActive = true)
            removedTurns
        }
    }
}

internal suspend fun LocalAndroidBackend.retryTurnImpl(turnId: String): Result<Unit> = suspendRunCatching {
    val sid = _state.value.activeSessionId ?: error("No active session")
    val retrySeq = selectionSeq.get()
    sessionMutex(sid).withLock {
        if (_state.value.activeSessionId != sid || selectionSeq.get() != retrySeq) {
            error("Active session changed before retry completed")
        }
        synchronized(turnLock) {
            if (sid in deletingSessions) error("Session is being deleted")
            val activeJob = runningJobs[sid]
            if (activeJob != null && !activeJob.isCompleted) error("Cannot retry while a turn is running")
            if (sid in compactingSessions) error("Cannot retry while compaction is running")
        }
        val (promptText, promptAttachments) = withContext(Dispatchers.IO) {
            val session = store.listSessions().firstOrNull { it.id == sid } ?: error("Session not found")
            val content = store.loadSessionContent(sid, secrets)
            if (session.readOnlyReason != null || content.readOnlyUnreadable) {
                error("This session is read-only and cannot be retried.")
            }
            val targetTurn = content.turns.firstOrNull { it.turn.id == turnId } ?: error("Turn not found")
            val userMsg = targetTurn.items.firstOrNull { it is ConversationItem.UserMessage } as? ConversationItem.UserMessage
                ?: error("Turn has no user message to retry")
            val atts = attachmentStorage.loadUserAttachments(sid, userMsg, fromDisk = true)
            // Re-check active session right before destructive delete.
            if (_state.value.activeSessionId != sid || selectionSeq.get() != retrySeq) {
                error("Active session changed before retry completed")
            }
            val removedIds = store.deleteTurnsFrom(sid, turnId)
            for (iid in removedIds) {
                attachmentStorage.removeCachedAttachments(sid, iid)
                runCatching { attachmentStorage.attachmentFile(sid, iid).delete() }.getOrNull()
            }
            loadSessionSync(sid, expectedSeq = retrySeq, onlyIfActive = true)
            userMsg.text to atts
        }
        sendMessageWithMutexHeld(sid, promptText, queueMode = null, attachments = promptAttachments, expectedSessionId = sid)
    }
}

internal suspend fun LocalAndroidBackend.editTurnImpl(turnId: String, newText: String): Result<Unit> = suspendRunCatching {
    val clean = newText.trim()
    require(clean.isNotEmpty()) { "Edited message cannot be empty" }
    val sid = _state.value.activeSessionId ?: error("No active session")
    val editSeq = selectionSeq.get()
    sessionMutex(sid).withLock {
        if (_state.value.activeSessionId != sid || selectionSeq.get() != editSeq) {
            error("Active session changed before edit completed")
        }
        synchronized(turnLock) {
            if (sid in deletingSessions) error("Session is being deleted")
            val activeJob = runningJobs[sid]
            if (activeJob != null && !activeJob.isCompleted) error("Cannot edit while a turn is running")
            if (sid in compactingSessions) error("Cannot edit while compaction is running")
        }
        val promptAttachments = withContext(Dispatchers.IO) {
            val session = store.listSessions().firstOrNull { it.id == sid } ?: error("Session not found")
            val content = store.loadSessionContent(sid, secrets)
            if (session.readOnlyReason != null || content.readOnlyUnreadable) {
                error("This session is read-only and cannot be edited.")
            }
            val targetTurn = content.turns.firstOrNull { it.turn.id == turnId } ?: error("Turn not found")
            val userMsg = targetTurn.items.firstOrNull { it is ConversationItem.UserMessage } as? ConversationItem.UserMessage
            val atts = if (userMsg != null) {
                attachmentStorage.loadUserAttachments(sid, userMsg, fromDisk = true)
            } else emptyList()
            // Re-check active session right before destructive delete.
            if (_state.value.activeSessionId != sid || selectionSeq.get() != editSeq) {
                error("Active session changed before edit completed")
            }
            val removedIds = store.deleteTurnsFrom(sid, turnId)
            for (iid in removedIds) {
                attachmentStorage.removeCachedAttachments(sid, iid)
                runCatching { attachmentStorage.attachmentFile(sid, iid).delete() }.getOrNull()
            }
            loadSessionSync(sid, expectedSeq = editSeq, onlyIfActive = true)
            atts
        }
        sendMessageWithMutexHeld(sid, clean, queueMode = null, attachments = promptAttachments, expectedSessionId = sid)
    }
}

