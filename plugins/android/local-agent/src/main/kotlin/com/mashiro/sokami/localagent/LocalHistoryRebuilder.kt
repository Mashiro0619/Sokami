package com.mashiro.sokami.localagent

import com.mashiro.sokami.core.AssistantBlock
import com.mashiro.sokami.core.ChatAttachment
import com.mashiro.sokami.core.ConversationItem
import com.mashiro.sokami.core.KeyLostException
import com.mashiro.sokami.core.LastTurnSummary
import com.mashiro.sokami.core.PlanProposalStatus
import com.mashiro.sokami.core.PromptSlot
import com.mashiro.sokami.core.ReasoningLevel
import com.mashiro.sokami.core.SessionContent
import com.mashiro.sokami.core.SessionReducer
import com.mashiro.sokami.core.Turn
import com.mashiro.sokami.core.TurnStatus
import com.mashiro.sokami.core.UserMessageDelivery
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.withLock
import java.util.IdentityHashMap

/**
 * Owned by one running turn. Between model steps all previous tool results are settled, so a strict
 * creation-sequence cursor is sufficient. A plan reset invalidates the prefix and every deferred read.
 */
internal class LocalRequestHistory(private val backend: LocalAndroidBackend, private val sessionId: String) {
    private val messages = mutableListOf<LlmMessage>()
    private val turns = hashSetOf<String>()
    private val deferred = IdentityHashMap<LlmMessage, () -> LlmMessage>()
    private var boundary: LocalAgentStore.ContextBoundary? = null
    private var fromSeq = 0L
    val activeTurns get() = turns.size

    fun defer(placeholder: LlmMessage, load: () -> LlmMessage) {
        deferred[placeholder] = load
    }

    fun prepare(
        systemPrompt: String,
        tools: List<ToolDeclaration>,
        contextWindow: Int,
        maxOutputTokens: Int,
    ): ContextCompactor.RequestPlan {
        val current = backend.store.getContextBoundary(sessionId)
        val reset = boundary != current
        if (reset) {
            fromSeq = current.afterSeq ?: 0L
            turns.clear()
            messages.clear()
            deferred.clear()
            boundary = current
        }
        val slice = backend.store.readContextSlice(sessionId, fromSeq)
        val appended = backend.rebuildMessagesFromStoreImpl(
            sessionId, slice.content, if (reset) current else LocalAgentStore.ContextBoundary(),
            slice.itemSeqs, deferredReads = this,
        ) ?: error("Cannot rebuild model messages")
        messages.addAll(appended)
        for (entry in slice.content.turns) {
            if (entry.items.any { slice.itemSeqs.getValue(it.id) > (current.afterSeq ?: 0L) }) {
                turns.add(entry.turn.id)
                entry.turn.retryOf?.let { turns.remove(it) }
            }
        }
        fromSeq = slice.content.seq + 1
        return ContextCompactor.planRequest(systemPrompt, messages, tools, contextWindow, maxOutputTokens) {
            deferred[it]?.invoke() ?: it
        }
    }
}

internal fun LocalAndroidBackend.rebuildMessagesFromStoreImpl(
    sessionId: String,
    content: SessionContent = store.loadSessionContent(sessionId, secrets),
    boundary: LocalAgentStore.ContextBoundary = store.getContextBoundary(sessionId),
    seqMap: Map<String, Long> = if (boundary.afterSeq != null) store.getItemSeqMap(sessionId) else emptyMap(),
    forCompaction: Boolean = false,
    deferredReads: LocalRequestHistory? = null,
): List<LlmMessage>? {
    if (content.readOnlyUnreadable) return null
    val resetAfterSeq = boundary.afterSeq
    val out = mutableListOf<LlmMessage>()

    if (resetAfterSeq != null) {
        val compactionSummary = boundary.summary
        if (!compactionSummary.isNullOrBlank()) {
            out.add(
                LlmMessage.User(
                    compactedSummaryMessage(compactionSummary),
                ),
            )
        }
        // Find the approved plan anchored strictly at `resetAfterSeq` so later compactions never re-inject old plans.
        var anchorPlan: ConversationItem.PlanProposal? = null
        for (entry in content.turns) {
            for (item in entry.items) {
                val itemSeq = seqMap[item.id] ?: Long.MAX_VALUE
                if (itemSeq == resetAfterSeq &&
                    item is ConversationItem.PlanProposal &&
                    item.status == PlanProposalStatus.APPROVED_CLEAR
                ) {
                    anchorPlan = item
                }
            }
        }
        if (anchorPlan != null) {
            val planBody = buildString {
                appendLine("Execute the approved plan below in this fresh context:")
                appendLine()
                appendLine("# ${anchorPlan.title}")
                appendLine()
                append(anchorPlan.markdown)
            }.trimEnd()
            out.add(LlmMessage.User(planBody))
        }
    }

    val pendingCalls = LinkedHashMap<String, AssistantBlock.ToolCallRef>()
    val superseded = content.turns.mapNotNullTo(hashSetOf()) { it.turn.retryOf }

    fun flushOrphanToolCalls() {
        if (pendingCalls.isEmpty()) return
        for (ref in pendingCalls.values) {
            out.add(
                LlmMessage.ToolResult(
                    callId = ref.id,
                    toolName = ref.name,
                    text = "Tool execution was interrupted before completion.",
                    isError = true,
                ),
            )
        }
        pendingCalls.clear()
    }

    for (entry in content.turns) {
        if (entry.turn.id in superseded) continue
        for (item in entry.items) {
            if (resetAfterSeq != null) {
                val itemSeq = seqMap[item.id] ?: Long.MAX_VALUE
                if (itemSeq <= resetAfterSeq) continue
            }
            when (item) {
                is ConversationItem.UserMessage -> {
                    flushOrphanToolCalls()
                    val expectedCount = maxOf(item.attachmentCount, item.attachments.size, item.attachmentRefs.size)
                    if (forCompaction && expectedCount > 0) {
                        val details = item.attachmentRefs.joinToString { "${it.filename} (${it.mimeType})" }
                        out.add(LlmMessage.User("${item.text}\n[$expectedCount attachments, metadata only: $details]"))
                        continue
                    }
                    if (deferredReads != null && expectedCount > 0) {
                        val metadata = item.attachmentRefs.map { ref ->
                            ChatAttachment(ref.id, ref.filename, ref.mimeType, "", ref.sizeBytes, ref.isImage)
                        }
                        val placeholder = LlmMessage.User(item.text, metadata, startsTurn = item.delivery != UserMessageDelivery.STEER)
                        deferredReads.defer(placeholder) {
                            placeholder.copy(attachments = attachmentStorage.loadUserAttachments(sessionId, item))
                        }
                        out.add(placeholder)
                        continue
                    }
                    val loaded = item.attachments.takeIf { list -> list.isNotEmpty() && list.all { it.base64Data.isNotEmpty() } }
                        ?: attachmentStorage.loadUserAttachments(sessionId, item)
                    out.add(LlmMessage.User(item.text, loaded, startsTurn = item.delivery != UserMessageDelivery.STEER))
                }
                is ConversationItem.AssistantMessage -> {
                    if (item.blocks.isNotEmpty() && item.completedAt != null) {
                        flushOrphanToolCalls()
                        out.add(LlmMessage.Assistant(item.blocks))
                        for (b in item.blocks) {
                            if (b is AssistantBlock.ToolCallRef) {
                                pendingCalls[b.id] = b
                            }
                        }
                    }
                }
                is ConversationItem.ToolCall -> {
                    // Only emit ToolResult for an emitted pending ToolCallRef (prevents duplicates/orphans, P1-31).
                    if (item.completedAt != null && pendingCalls.remove(item.callId) != null) {
                        val sens = item.sensitive
                        fun result(raw: String, images: List<ToolResultImage> = emptyList()): LlmMessage.ToolResult {
                            val body = if (raw.isNotBlank() && isUntrustedOutputTool(item.toolName)) {
                                LocalAndroidBackend.wrapUntrustedToolOutput(item.toolName, raw)
                            } else raw
                            return LlmMessage.ToolResult(item.callId, item.toolName, body, item.isError, images)
                        }
                        if (sens != null && deferredReads != null) {
                            val placeholder = result(sens.placeholderLabel)
                            // The resolved value is scoped to this turn only, never attached to UI or disk state.
                            val decrypted by lazy(LazyThreadSafetyMode.NONE) { secrets.decrypt(sens.encryptedPayload) }
                            deferredReads.defer(placeholder) {
                                val frames = if (forCompaction) emptyList() else toolFrameCache.get(sessionId, item.id)
                                result(decrypted, frames)
                            }
                            out.add(placeholder)
                            continue
                        }
                        val rawBody = if (sens != null) {
                            // Decrypt in memory solely for the model request!
                            try {
                                secrets.decrypt(sens.encryptedPayload)
                            } catch (_: KeyLostException) {
                                return null
                            }
                        } else {
                            item.outputText.orEmpty()
                        }
                        if (deferredReads != null && !forCompaction && toolFrameCache.get(sessionId, item.id).isNotEmpty()) {
                            val placeholder = result(rawBody)
                            deferredReads.defer(placeholder) {
                                placeholder.copy(images = toolFrameCache.get(sessionId, item.id))
                            }
                            out.add(placeholder)
                            continue
                        }
                        val frames = if (forCompaction) emptyList() else toolFrameCache.get(sessionId, item.id)
                        out.add(result(rawBody, frames))
                    }
                }
                else -> Unit
            }
        }
        flushOrphanToolCalls()
    }
    return out
}


internal fun LocalAndroidBackend.resolveSessionModel(sessionId: String): LocalAndroidBackend.ResolvedModel {
    val session = store.listSessions().firstOrNull { it.id == sessionId } ?: return LocalAndroidBackend.ResolvedModel.Unavailable
    if (session.modelId.isBlank()) return LocalAndroidBackend.ResolvedModel.Unavailable
    val providers = store.listProviders()
    // Fail closed when the session's bound model/provider was removed instead of silently routing history to another provider.
    // Match primary config `id` first, then fall back to API wire `modelId` for resilience across legacy/imported sessions.
    val match = providers.firstNotNullOfOrNull { p ->
        p.models.firstOrNull { it.id == session.modelId }?.let { m -> p to m }
    } ?: providers.firstNotNullOfOrNull { p ->
        p.models.firstOrNull { it.modelId == session.modelId }?.let { m -> p to m }
    } ?: return LocalAndroidBackend.ResolvedModel.Unavailable
    val (provider, model) = match
    val enc = store.getEncryptedApiKey(provider.id)
    val key = if (enc != null) {
        runCatching { secrets.decrypt(enc) }.getOrNull() ?: return LocalAndroidBackend.ResolvedModel.CredentialUnavailable
    } else null
    return LocalAndroidBackend.ResolvedModel.Ok(provider, model, key)
}


internal fun LocalAndroidBackend.finishTurn(sessionId: String, doneTurn: Turn) {
    if (doneTurn.status != TurnStatus.COMPLETED) {
        pausePendingInputs(sessionId)
    }
    if (!store.sessionExists(sessionId)) return
    val seq = store.upsertTurnWithSeq(sessionId, doneTurn)
    if (seq == 0L) return
    store.touchSession(
        sessionId,
        doneTurn.completedAt ?: System.currentTimeMillis(),
        LastTurnSummary(doneTurn.id, doneTurn.status, doneTurn.interruptReason),
    )
    updateActiveContent(sessionId) { content ->
        val updated = SessionReducer.applyTurnCompleted(content, seq, doneTurn)
        updated.copy(stats = computeSessionStats(updated))
    }
    refreshSessionList()
    val title = store.listSessions().firstOrNull { it.id == sessionId }?.title.orEmpty()
    onTurnCompleted(sessionId, title, doneTurn.status)

    if (doneTurn.status == TurnStatus.COMPLETED) {
        val automation = _promptSettings.value.automation
        if (automation.autoTitleEnabled &&
            sessionId !in deletingSessions &&
            store.getKv("session_renamed:$sessionId") == null &&
            store.getKv("session_autotitled:$sessionId") == null
        ) {
            val contentSnapshot = store.loadSessionContent(sessionId, secrets)
            if (contentSnapshot.turns.size == 1) {
                store.setKv("session_autotitled:$sessionId", "1")
                val job = scope.launch(Dispatchers.IO) { runAutoTitle(sessionId, contentSnapshot) }
                autoTitleJobs[sessionId] = job
                job.invokeOnCompletion { autoTitleJobs.remove(sessionId, job) }
            }
        }
    }
}

internal fun LocalAndroidBackend.takeSurrogateSafe(text: String, maxChars: Int): String {
    if (text.length <= maxChars) return text
    var end = maxChars
    if (end > 0 && Character.isHighSurrogate(text[end - 1])) {
        end -= 1
    }
    return text.substring(0, end)
}

internal suspend fun LocalAndroidBackend.runAutoTitle(sessionId: String, content: SessionContent) {
    if (sessionId in deletingSessions || !store.sessionExists(sessionId)) return
    val resolved = resolveSessionModel(sessionId) as? LocalAndroidBackend.ResolvedModel.Ok ?: return
    val firstTurn = content.turns.firstOrNull() ?: return
    val userText = firstTurn.items.filterIsInstance<ConversationItem.UserMessage>().firstOrNull()?.text.orEmpty().take(500)
    val asstText = firstTurn.items.filterIsInstance<ConversationItem.AssistantMessage>()
        .flatMap { it.blocks }
        .filterIsInstance<AssistantBlock.Text>()
        .joinToString("\n") { it.text }
        .take(500)
    if (userText.isBlank()) return
    val sb = StringBuilder()
    var endOut: LlmOutput? = null
    val ok = try {
        modelClient.stream(
            LlmRequest(
                provider = resolved.provider,
                model = resolved.model,
                apiKey = resolved.apiKey,
                systemPrompt = resolveCustomPrompt(PromptSlot.TITLE),
                messages = listOf(LlmMessage.User("User: $userText\n\nAssistant: $asstText")),
                reasoning = ReasoningLevel.OFF,
                maxOutputTokens = 48,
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
    if (!ok || sessionId in deletingSessions) return
    val rawLine = sb.toString()
        .lineSequence()
        .firstOrNull { it.isNotBlank() }
        ?.trim()
        ?.replace(Regex("""^[#>*\-\s]+"""), "")
        ?.trim('"', '\'', '“', '”', '‘', '’', '「', '」', '《', '》', '【', '】', '`', '*', '.', '。')
        ?.trim()
        .orEmpty()
    val generated = takeSurrogateSafe(rawLine, 40).trim()
    if (generated.isNotEmpty()) {
        val renamed = sessionMutex(sessionId).withLock {
            if (sessionId in deletingSessions) false
            else store.renameSessionIfNotUserRenamed(sessionId, generated)
        }
        if (renamed) refreshSessionList()
    }
}

