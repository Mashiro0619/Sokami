package com.mashiro.sokami.localagent

import com.mashiro.sokami.core.AssistantBlock
import com.mashiro.sokami.core.ChatAttachment
import com.mashiro.sokami.core.ConversationItem
import com.mashiro.sokami.core.InterruptReason
import com.mashiro.sokami.core.ItemDelta
import com.mashiro.sokami.core.KeyLostException
import com.mashiro.sokami.core.LastTurnSummary
import com.mashiro.sokami.core.ModelError
import com.mashiro.sokami.core.PlanProposalStatus
import com.mashiro.sokami.core.PromptSlot
import com.mashiro.sokami.core.ReasoningLevel
import com.mashiro.sokami.core.SecretRedactor
import com.mashiro.sokami.core.SessionContent
import com.mashiro.sokami.core.SessionReducer
import com.mashiro.sokami.core.Turn
import com.mashiro.sokami.core.TurnStatus
import com.mashiro.sokami.core.UserAttachmentRef
import com.mashiro.sokami.core.UserMessageDelivery
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import java.util.concurrent.atomic.AtomicBoolean

internal suspend fun LocalAndroidBackend.summarizeHistoryForCompaction(
    sessionId: String,
    history: List<LlmMessage>,
    instructions: String? = null,
): String? {
    if (history.isEmpty()) return null
    val transcript = buildString {
        for (msg in history.takeLast(40)) {
            when (msg) {
                is LlmMessage.User -> appendLine("User: ${msg.text.take(800)}")
                is LlmMessage.Assistant -> {
                    val txt = msg.blocks.filterIsInstance<AssistantBlock.Text>().joinToString("\n") { it.text }
                    if (txt.isNotBlank()) appendLine("Assistant: ${txt.take(800)}")
                }
                is LlmMessage.ToolResult -> appendLine("Tool[${msg.toolName}]: ${msg.text.take(300)}")
            }
        }
    }.take(16_000)
    val resolved = resolveSessionModel(sessionId)
    if (resolved is LocalAndroidBackend.ResolvedModel.Ok) {
        val sb = StringBuilder()
        var endOut: LlmOutput? = null
        val basePrompt = resolveCustomPrompt(PromptSlot.COMPACTION)
        val fullCompactionPrompt = buildString {
            append(basePrompt)
            val focus = instructions?.trim()
            if (!focus.isNullOrEmpty()) {
                append("\n\nAdditional user preservation focus:\n")
                append(focus)
            }
        }
        val succeeded = try {
            modelClient.stream(
                LlmRequest(
                    provider = resolved.provider,
                    model = resolved.model,
                    apiKey = resolved.apiKey,
                    systemPrompt = fullCompactionPrompt,
                    messages = listOf(LlmMessage.User(transcript)),
                    reasoning = ReasoningLevel.OFF,
                    maxOutputTokens = 768,
                ),
            ).collect { ev ->
                when (ev) {
                    is LlmStreamEvent.TextDelta -> sb.append(ev.text)
                    is LlmStreamEvent.End -> endOut = ev.output
                    else -> Unit
                }
            }
            endOut?.outcome == "completed" || endOut?.outcome == "truncated"
        } catch (ce: CancellationException) {
            throw ce
        } catch (_: Exception) {
            false
        }
        val generated = sb.toString().trim()
        if (succeeded && generated.isNotEmpty()) return generated
    }
    // Heuristic fallback when no model is reachable.
    return buildString {
        appendLine("Previous conversation summary (heuristic):")
        if (!instructions.isNullOrBlank()) {
            appendLine("- Focus: ${instructions.trim()}")
        }
        for (msg in history.takeLast(8)) {
            when (msg) {
                is LlmMessage.User -> appendLine("- User: ${msg.text.replace('\n', ' ').take(220)}")
                is LlmMessage.Assistant -> {
                    val txt = msg.blocks.filterIsInstance<AssistantBlock.Text>().joinToString(" ") { it.text }
                        .replace('\n', ' ').take(220)
                    if (txt.isNotBlank()) appendLine("- Assistant: $txt")
                }
                else -> Unit
            }
        }
    }.trim()
}


internal fun LocalAndroidBackend.createTurnJobLocked(
    sessionId: String,
    userText: String,
    delivery: UserMessageDelivery,
    attachments: List<ChatAttachment> = emptyList(),
): Job {
    val turnSucceeded = AtomicBoolean(false)
    val job = scope.launch(Dispatchers.IO, start = CoroutineStart.LAZY) {
        runTurnLoop(sessionId, userText, delivery, attachments, turnSucceeded)
    }
    runningJobs[sessionId] = job
    job.invokeOnCompletion { cause ->
        val shouldCheckQueue = synchronized(turnLock) {
            val removed = runningJobs.remove(sessionId, job)
            removed && cause == null && turnSucceeded.get() && sessionId !in deletingSessions
        }
        if (shouldCheckQueue) {
            // Dispatch queue follow-up on Dispatchers.IO so `invokeOnCompletion` never runs SQLite on cancelling thread (P1-34).
            scope.launch(Dispatchers.IO) {
                if (!store.sessionExists(sessionId)) {
                    notifyRunningCount()
                    return@launch
                }
                val followUp: Job? = synchronized(turnLock) {
                    val existing = runningJobs[sessionId]
                    if (sessionId in deletingSessions || (existing != null && !existing.isCompleted)) {
                        null
                    } else {
                        val lateSteer = steerQueues[sessionId]?.poll()
                        if (lateSteer != null) {
                            createTurnJobLocked(sessionId, lateSteer.text, UserMessageDelivery.STEER, lateSteer.attachments)
                        } else {
                            val queued = nextTurnQueues[sessionId]?.poll()
                            if (queued != null) {
                                createTurnJobLocked(sessionId, queued.text, UserMessageDelivery.QUEUE, queued.attachments)
                            } else null
                        }
                    }
                }
                if (followUp != null) {
                    followUp.start()
                }
                syncQueuedCount(sessionId)
                notifyRunningCount()
            }
        } else {
            notifyRunningCount()
        }
    }
    return job
}

internal class StreamBlockAcc(
    var kind: String,
    val buf: StringBuilder = StringBuilder(),
    var callId: String = "",
    var callName: String = "",
    var finalized: AssistantBlock? = null,
)

internal fun LocalAndroidBackend.applyStreamEventToAcc(accMap: MutableMap<Int, StreamBlockAcc>, ev: LlmStreamEvent) {
    when (ev) {
        is LlmStreamEvent.TextDelta -> {
            if (ev.index !in 0..64) return
            val acc = accMap.getOrPut(ev.index) { StreamBlockAcc("text") }
            acc.buf.append(ev.text)
        }
        is LlmStreamEvent.ThinkingDelta -> {
            if (ev.index !in 0..64) return
            val acc = accMap.getOrPut(ev.index) { StreamBlockAcc("thinking") }
            acc.buf.append(ev.text)
        }
        is LlmStreamEvent.ToolCallStart -> {
            if (ev.index !in 0..64) return
            accMap[ev.index] = StreamBlockAcc("tool", callId = ev.id, callName = ev.name)
        }
        is LlmStreamEvent.ToolCallDelta -> {
            val acc = accMap[ev.index] ?: return
            if (acc.kind == "tool") acc.buf.append(ev.delta)
        }
        is LlmStreamEvent.BlockEnd -> {
            if (ev.index !in 0..64) return
            accMap[ev.index] = StreamBlockAcc("done", finalized = ev.block)
        }
        is LlmStreamEvent.Retrying, is LlmStreamEvent.End -> Unit
    }
}

/** Strips empty placeholders and repairs partial/invalid tool-call JSON on interruption (P1-31). */
internal fun LocalAndroidBackend.materializeStreamBlocks(accMap: Map<Int, StreamBlockAcc>, interrupted: Boolean): List<AssistantBlock> =
    accMap.toSortedMap().values.mapNotNull { acc ->
        acc.finalized ?: when (acc.kind) {
            "text" -> acc.buf.toString().takeIf { it.isNotEmpty() }?.let(AssistantBlock::Text)
            "thinking" -> acc.buf.toString().takeIf { it.isNotEmpty() }?.let { AssistantBlock.Thinking(it) }
            "tool" -> {
                val raw = acc.buf.toString().trim()
                val validObj = if (raw.isNotEmpty()) {
                    runCatching { json.parseToJsonElement(raw) as? JsonObject }.getOrNull() != null
                } else false
                if (validObj) {
                    AssistantBlock.ToolCallRef(acc.callId, acc.callName, raw)
                } else if (interrupted) {
                    AssistantBlock.ToolCallRef(
                        id = acc.callId,
                        name = acc.callName,
                        argumentsJson = "{}",
                        argumentsError = "Interrupted before tool arguments completed",
                    )
                } else {
                    AssistantBlock.ToolCallRef(
                        id = acc.callId,
                        name = acc.callName,
                        argumentsJson = "{}",
                        argumentsError = if (raw.isEmpty()) null else "Malformed tool arguments JSON",
                    )
                }
            }
            else -> null
        }
    }

internal suspend fun LocalAndroidBackend.runTurnLoop(
    sessionId: String,
    userText: String,
    delivery: UserMessageDelivery,
    attachments: List<ChatAttachment>,
    turnSucceeded: AtomicBoolean,
) {
    if (!store.sessionExists(sessionId)) return
    val now = System.currentTimeMillis()
    val turnId = LocalAndroidBackend.newId("trn")
    val turn = Turn(id = turnId, status = TurnStatus.RUNNING, startedAt = now)
    val seqTurn = store.upsertTurnWithSeq(sessionId, turn)
    if (seqTurn == 0L) return
    store.touchSession(sessionId, now, LastTurnSummary(turnId, TurnStatus.RUNNING))
    // Auto-title empty session from first user message
    val session = store.listSessions().firstOrNull { it.id == sessionId }
    if (session != null && session.title.isBlank()) {
        store.renameSession(sessionId, userText.replace('\n', ' ').trim().take(48))
    }
    updateActiveContent(sessionId) { SessionReducer.applyTurnStarted(it, seqTurn, turn) }
    refreshSessionList()

    val userItemId = LocalAndroidBackend.newId("itm")
    if (attachments.isNotEmpty()) {
        attachmentStorage.persistItemAttachments(sessionId, userItemId, attachments)
    }
    val userItem = ConversationItem.UserMessage(
        id = userItemId,
        startedAt = now,
        completedAt = now,
        text = userText,
        delivery = delivery,
        attachmentCount = attachments.size,
        attachments = attachments.map { if (it.base64Data.isEmpty()) it else it.copy(base64Data = "") },
        attachmentRefs = attachments.map {
            UserAttachmentRef(
                id = it.id,
                filename = it.filename,
                mimeType = it.mimeType,
                sizeBytes = it.sizeBytes,
                resourceId = if (it.isImage) "local:$sessionId:$userItemId:${it.id}" else null,
                isImage = it.isImage,
            )
        },
    )
    val seqUser = store.upsertItemWithSeq(sessionId, turnId, userItem)
    updateActiveContent(sessionId) { SessionReducer.applyItemUpsert(it, seqUser, turnId, userItem) }

    val resolved = resolveSessionModel(sessionId)
    if (resolved !is LocalAndroidBackend.ResolvedModel.Ok) {
        val errObj = when (resolved) {
            LocalAndroidBackend.ResolvedModel.CredentialUnavailable -> ModelError(
                "model.credential_unavailable",
                "Stored API key cannot be decrypted (Keystore key lost). Re-enter it in Settings -> Models.",
            )
            LocalAndroidBackend.ResolvedModel.Unavailable -> ModelError(
                "model.unavailable",
                "Model or provider is not configured. Open Settings -> Models.",
            )
            is LocalAndroidBackend.ResolvedModel.Ok -> error("unreachable")
        }
        val errItem = ConversationItem.AssistantMessage(
            id = LocalAndroidBackend.newId("itm"),
            stepId = LocalAndroidBackend.newId("stp"),
            startedAt = System.currentTimeMillis(),
            completedAt = System.currentTimeMillis(),
            outcome = "failed",
            error = errObj,
        )
        val s = store.upsertItemWithSeq(sessionId, turnId, errItem)
        updateActiveContent(sessionId) { SessionReducer.applyItemUpsert(it, s, turnId, errItem) }
        finishTurn(sessionId, turn.copy(status = TurnStatus.FAILED, error = errObj.message, completedAt = System.currentTimeMillis()))
        return
    }
    val (provider, model, apiKey) = resolved
    var turnFinalized = false

    try {
        var stepCount = 0
        while (stepCount < LocalAndroidBackend.MAX_STEPS_PER_TURN) {
            stepCount++
            val mode = store.getPermissionMode(sessionId)
            val systemPrompt = resolveLockedSystemPrompt(sessionId, mode)
            val history = rebuildMessagesFromStoreImpl(sessionId)
            if (history == null) {
                store.markSessionReadOnly(sessionId, "keystore_key_lost")
                finishTurn(
                    sessionId,
                    turn.copy(
                        status = TurnStatus.FAILED,
                        error = "Keystore key lost; cannot decrypt encrypted history.",
                        completedAt = System.currentTimeMillis(),
                    ),
                )
                return
            }
            val compacted = ContextCompactor.compactIfNeeded(
                systemPrompt = systemPrompt,
                messages = history,
                contextWindow = model.contextWindow,
                maxOutputTokens = model.maxOutputTokens,
            )
            val activeTools = buildActiveToolDeclarations(mode)
            val stepId = LocalAndroidBackend.newId("stp")
            val asstId = LocalAndroidBackend.newId("itm")
            val stepStart = System.currentTimeMillis()
            var asstItem = ConversationItem.AssistantMessage(
                id = asstId,
                stepId = stepId,
                startedAt = stepStart,
                modelName = model.name,
            )
            val startSeq = store.upsertItemWithSeq(sessionId, turnId, asstItem)
            updateActiveContent(sessionId) { SessionReducer.applyItemUpsert(it, startSeq, turnId, asstItem) }

            val streamAcc = linkedMapOf<Int, StreamBlockAcc>()
            val thinkingStarts = mutableMapOf<Int, Long>()
            val thinkingDurations = mutableMapOf<Int, Long>()
            val pendingTextDeltas = linkedMapOf<Int, StringBuilder>()
            val pendingThinkingDeltas = linkedMapOf<Int, StringBuilder>()
            val pendingToolDeltas = linkedMapOf<Int, StringBuilder>()
            var lastUiFlushAt = 0L
            val uiFlushIntervalMs = 36L

            fun flushPendingDeltas() {
                if (pendingTextDeltas.isEmpty() && pendingThinkingDeltas.isEmpty() && pendingToolDeltas.isEmpty()) return
                val textBatch = pendingTextDeltas.entries.map { it.key to it.value.toString() }
                val thinkingBatch = pendingThinkingDeltas.entries.map { it.key to it.value.toString() }
                val toolBatch = pendingToolDeltas.entries.map { it.key to it.value.toString() }
                pendingTextDeltas.clear()
                pendingThinkingDeltas.clear()
                pendingToolDeltas.clear()
                lastUiFlushAt = System.currentTimeMillis()
                updateActiveContent(sessionId) { content ->
                    var cur = content
                    for ((idx, chunk) in thinkingBatch) {
                        cur = SessionReducer.applyItemDelta(cur, turnId, asstId, ItemDelta.ThinkingDelta(idx, chunk))
                    }
                    for ((idx, chunk) in textBatch) {
                        cur = SessionReducer.applyItemDelta(cur, turnId, asstId, ItemDelta.TextDelta(idx, chunk))
                    }
                    for ((idx, chunk) in toolBatch) {
                        cur = SessionReducer.applyItemDelta(cur, turnId, asstId, ItemDelta.ToolCallDelta(idx, chunk))
                    }
                    cur
                }
            }

            var finalOut: LlmOutput? = null
            val reasoning = store.listSessions().firstOrNull { it.id == sessionId }?.reasoning ?: ReasoningLevel.OFF
            try {
                modelClient.stream(
                    LlmRequest(
                        provider = provider,
                        model = model,
                        apiKey = apiKey,
                        systemPrompt = systemPrompt,
                        messages = compacted,
                        tools = activeTools,
                        reasoning = reasoning,
                    ),
                ).collect { ev ->
                    applyStreamEventToAcc(streamAcc, ev)
                    when (ev) {
                        is LlmStreamEvent.TextDelta -> {
                            val nowEv = System.currentTimeMillis()
                            for ((tIdx, startTs) in thinkingStarts) {
                                if (tIdx !in thinkingDurations) thinkingDurations[tIdx] = (nowEv - startTs).coerceAtLeast(0L)
                            }
                            pendingTextDeltas.getOrPut(ev.index) { StringBuilder() }.append(ev.text)
                            if (nowEv - lastUiFlushAt >= uiFlushIntervalMs) {
                                flushPendingDeltas()
                            }
                        }
                        is LlmStreamEvent.ThinkingDelta -> {
                            val nowEv = System.currentTimeMillis()
                            thinkingStarts.putIfAbsent(ev.index, nowEv)
                            pendingThinkingDeltas.getOrPut(ev.index) { StringBuilder() }.append(ev.text)
                            if (nowEv - lastUiFlushAt >= uiFlushIntervalMs) {
                                flushPendingDeltas()
                            }
                        }
                        is LlmStreamEvent.ToolCallStart -> {
                            flushPendingDeltas()
                            updateActiveContent(sessionId) {
                                SessionReducer.applyItemDelta(it, turnId, asstId, ItemDelta.ToolCallStart(ev.index, ev.id, ev.name))
                            }
                        }
                        is LlmStreamEvent.ToolCallDelta -> {
                            val nowEv = System.currentTimeMillis()
                            pendingToolDeltas.getOrPut(ev.index) { StringBuilder() }.append(ev.delta)
                            if (nowEv - lastUiFlushAt >= uiFlushIntervalMs) {
                                flushPendingDeltas()
                            }
                        }
                        is LlmStreamEvent.BlockEnd -> {
                            flushPendingDeltas()
                            val nowEv = System.currentTimeMillis()
                            val enrichedBlock = if (ev.block is AssistantBlock.Thinking && ev.block.durationMs == null) {
                                val dur = thinkingDurations[ev.index]
                                    ?: thinkingStarts[ev.index]?.let { (nowEv - it).coerceAtLeast(0L) }
                                ev.block.copy(durationMs = dur)
                            } else ev.block
                            updateActiveContent(sessionId) {
                                SessionReducer.applyItemDelta(it, turnId, asstId, ItemDelta.BlockEnd(ev.index, enrichedBlock))
                            }
                        }
                        is LlmStreamEvent.Retrying -> {
                            flushPendingDeltas()
                            updateActiveContent(sessionId) {
                                SessionReducer.applyItemDelta(it, turnId, asstId, ItemDelta.Retrying(ev.notice))
                            }
                        }
                        is LlmStreamEvent.End -> {
                            flushPendingDeltas()
                            finalOut = ev.output
                        }
                    }
                }
                flushPendingDeltas()
            } catch (ce: CancellationException) {
                withContext(NonCancellable) {
                    if (store.sessionExists(sessionId)) {
                        val partial = asstItem.copy(
                            completedAt = System.currentTimeMillis(),
                            blocks = finalOut?.blocks ?: materializeStreamBlocks(streamAcc, interrupted = true),
                            retrying = null,
                            outcome = "interrupted",
                            ttftMs = finalOut?.ttftMs,
                            tokensPerSecond = finalOut?.tokensPerSecond,
                        )
                        val pSeq = store.upsertItemWithSeq(sessionId, turnId, partial)
                        updateActiveContent(sessionId) { SessionReducer.applyItemUpsert(it, pSeq, turnId, partial) }
                    }
                }
                throw ce
            }

            val out = finalOut ?: LlmOutput(
                materializeStreamBlocks(streamAcc, interrupted = false),
                "failed",
                error = ModelError("model.empty_response", "Empty stream"),
            )
            val stepDoneMs = System.currentTimeMillis()
            val enrichedBlocks = out.blocks.mapIndexed { idx, block ->
                if (block is AssistantBlock.Thinking && block.durationMs == null) {
                    val dur = thinkingDurations[idx]
                        ?: thinkingDurations.values.firstOrNull()
                        ?: thinkingStarts[idx]?.let { (stepDoneMs - it).coerceAtLeast(0L) }
                        ?: thinkingStarts.values.firstOrNull()?.let { (stepDoneMs - it).coerceAtLeast(0L) }
                    block.copy(durationMs = dur)
                } else block
            }
            asstItem = asstItem.copy(
                completedAt = stepDoneMs,
                blocks = enrichedBlocks,
                retrying = null,
                outcome = out.outcome,
                error = out.error,
                usage = out.usage,
                ttftMs = out.ttftMs,
                tokensPerSecond = out.tokensPerSecond,
            )
            val endSeq = store.upsertItemWithSeq(sessionId, turnId, asstItem)
            updateActiveContent(sessionId) { SessionReducer.applyItemUpsert(it, endSeq, turnId, asstItem) }
            val activeSnap = _state.value
            if (activeSnap.activeSessionId == sessionId) {
                val computedCtx = computeContextUsage(sessionId, activeSnap.content)
                _state.update { cur ->
                    if (cur.activeSessionId == sessionId) cur.copy(contextUsage = computedCtx) else cur
                }
            }

            if (out.outcome != "completed" && out.outcome != "interrupted") {
                turnFinalized = true
                val reason = if (out.outcome == "truncated") "Model response was truncated" else out.error?.message
                finishTurn(sessionId, turn.copy(status = TurnStatus.FAILED, error = reason, completedAt = System.currentTimeMillis()))
                return
            }
            if (out.outcome == "interrupted") {
                turnFinalized = true
                finishTurn(sessionId, turn.copy(status = TurnStatus.INTERRUPTED, interruptReason = InterruptReason.USER, completedAt = System.currentTimeMillis()))
                return
            }

            val toolCalls = out.blocks.filterIsInstance<AssistantBlock.ToolCallRef>()
            if (toolCalls.isEmpty()) {
                // Check if user sent a mid-turn Steer message right before completion.
                val steered = drainSteerMessages(sessionId, turnId)
                if (steered) continue
                turnSucceeded.set(true)
                turnFinalized = true
                finishTurn(sessionId, turn.copy(status = TurnStatus.COMPLETED, completedAt = System.currentTimeMillis()))
                // Threshold auto-compaction is strictly best-effort and runs AFTER `turnFinalized = true` so
                // compaction failures or cancellation NEVER overwrite the already-COMPLETED turn!
                try {
                    val automation = _promptSettings.value.automation
                    if (automation.autoCompactionEnabled && sessionId !in deletingSessions && store.sessionExists(sessionId)) {
                        val contentSnap = store.loadSessionContent(sessionId, secrets)
                        val resetSeq = store.getContextResetAfterSeq(sessionId) ?: 0L
                        val seqMap = store.getItemSeqMap(sessionId)
                        val turnsSinceReset = contentSnap.turns.count { entry ->
                            entry.items.any { (seqMap[it.id] ?: Long.MAX_VALUE) > resetSeq }
                        }
                        if (turnsSinceReset >= 2) {
                            val usage = buildContextInspectionSync(sessionId, contentSnap)?.usage
                            if (usage != null && usage.ratio >= automation.autoCompactionThreshold) {
                                compactSessionInternal(
                                    sessionId = sessionId,
                                    instructions = null,
                                    trigger = "threshold",
                                    insideActiveTurn = true,
                                )
                            }
                        }
                    }
                } catch (ce: CancellationException) {
                    throw ce
                } catch (_: Exception) {
                    // Best-effort auto-compaction must never mark a completed turn failed.
                }
                return
            }

            for (call in toolCalls) {
                // Re-read permission mode before every tool call in case the user changed it mid-turn.
                val currentMode = store.getPermissionMode(sessionId)
                executeSingleToolCall(sessionId, turnId, stepId, call, currentMode)
            }
            drainSteerMessages(sessionId, turnId)
        }
        // Surface LocalAndroidBackend.MAX_STEPS_PER_TURN clearly instead of silently marking the turn COMPLETED (P3).
        turnFinalized = true
        finishTurn(
            sessionId,
            turn.copy(
                status = TurnStatus.FAILED,
                error = "Reached maximum step limit ($LocalAndroidBackend.MAX_STEPS_PER_TURN) for one turn.",
                completedAt = System.currentTimeMillis(),
            ),
        )
    } catch (ce: CancellationException) {
        if (!turnFinalized) {
            turnFinalized = true
            withContext(NonCancellable) {
                cancelPendingForSession(sessionId)
                finishTurn(
                    sessionId,
                    turn.copy(
                        status = TurnStatus.INTERRUPTED,
                        interruptReason = InterruptReason.USER,
                        completedAt = System.currentTimeMillis(),
                    ),
                )
            }
        }
        throw ce
    } catch (e: Exception) {
        if (!turnFinalized) {
            turnFinalized = true
            cancelPendingForSession(sessionId)
            finishTurn(
                sessionId,
                turn.copy(
                    status = TurnStatus.FAILED,
                    error = SecretRedactor.redact(e.message ?: "Turn failed"),
                    completedAt = System.currentTimeMillis(),
                ),
            )
        }
    } finally {
        attachmentStorage.removeCachedAttachments(sessionId, userItemId)
    }
}


internal fun LocalAndroidBackend.drainSteerMessages(sessionId: String, turnId: String): Boolean {
    val q = steerQueues[sessionId] ?: return false
    var drained = false
    while (true) {
        val queued = q.poll() ?: break
        val now = System.currentTimeMillis()
        val itemId = LocalAndroidBackend.newId("itm")
        if (queued.attachments.isNotEmpty()) {
            attachmentStorage.persistItemAttachments(sessionId, itemId, queued.attachments)
        }
        val item = ConversationItem.UserMessage(
            id = itemId,
            startedAt = now,
            completedAt = now,
            text = queued.text,
            delivery = UserMessageDelivery.STEER,
            attachmentCount = queued.attachments.size,
            attachments = queued.attachments.map { if (it.base64Data.isEmpty()) it else it.copy(base64Data = "") },
            attachmentRefs = queued.attachments.map {
                UserAttachmentRef(
                    id = it.id,
                    filename = it.filename,
                    mimeType = it.mimeType,
                    sizeBytes = it.sizeBytes,
                    resourceId = if (it.isImage) "local:$sessionId:$itemId:${it.id}" else null,
                    isImage = it.isImage,
                )
            },
        )
        val seq = store.upsertItemWithSeq(sessionId, turnId, item)
        updateActiveContent(sessionId) { SessionReducer.applyItemUpsert(it, seq, turnId, item) }
        drained = true
    }
    if (drained) syncQueuedCount(sessionId)
    return drained
}

