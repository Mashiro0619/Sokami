package com.mashiro.sokami.localagent

import com.mashiro.sokami.core.isTextAttachmentMime
import com.mashiro.sokami.core.MODEL_ATTACHMENT_TEXT_BYTES
import com.mashiro.sokami.core.AssistantBlock
import com.mashiro.sokami.core.ContextBucketBreakdown
import com.mashiro.sokami.core.ContextBuckets
import com.mashiro.sokami.core.ContextInspection
import com.mashiro.sokami.core.ContextMessagePreview
import com.mashiro.sokami.core.ConversationItem
import com.mashiro.sokami.core.PlanProposalStatus
import com.mashiro.sokami.core.SessionContent
import com.mashiro.sokami.core.SessionContextUsage
import com.mashiro.sokami.core.SessionStats
import com.mashiro.sokami.core.SessionUsageTotals
import com.mashiro.sokami.localagent.ContextCompactor.estimateTokens
import kotlin.math.floor

internal fun LocalAndroidBackend.calibrateBucketTokens(rawTokens: IntArray, targetTotal: Int): IntArray {
    val clamped = IntArray(rawTokens.size) { i -> rawTokens[i].coerceAtLeast(0) }
    val sum = clamped.fold(0L) { acc, v -> acc + v.toLong() }
    if (sum <= 0L || targetTotal <= 0) return IntArray(rawTokens.size)
    if (sum == targetTotal.toLong()) return clamped
    val exact = DoubleArray(clamped.size) { i -> (clamped[i].toDouble() * targetTotal.toDouble()) / sum.toDouble() }
    val floors = IntArray(clamped.size) { i -> floor(exact[i]).toInt().coerceAtLeast(0) }
    var remainder = targetTotal.toLong() - floors.fold(0L) { acc, v -> acc + v.toLong() }
    val nonZeroOrder = clamped.indices
        .filter { clamped[it] > 0 }
        .sortedWith(compareByDescending<Int> { exact[it] - floors[it] }.thenBy { it })
    if (nonZeroOrder.isEmpty()) return IntArray(rawTokens.size)
    var k = 0
    while (remainder > 0L && k < nonZeroOrder.size) {
        floors[nonZeroOrder[k]] += 1
        remainder -= 1L
        k += 1
    }
    var d = nonZeroOrder.lastIndex
    while (remainder < 0L && d >= 0) {
        val idx = nonZeroOrder[d]
        if (floors[idx] > 0) {
            floors[idx] -= 1
            remainder += 1L
        }
        d -= 1
    }
    return floors
}

internal fun LocalAndroidBackend.computeSessionStats(content: SessionContent?): SessionStats? {
    if (content == null || content.turns.isEmpty()) return null
    var turns = 0
    var steps = 0
    var llmMs = 0L
    var toolMs = 0L
    var ttftMs = 0L
    var ttftSteps = 0
    var decodeMs = 0L
    var decodeTokens = 0L
    var inTok = 0L
    var outTok = 0L
    var cacheRead = 0L
    var cacheWrite = 0L
    var reasonTok = 0L
    var auxiliary = SessionUsageTotals()

    for (entry in content.turns) {
        var turnHasSettled = false
        for (item in entry.items) {
            when (item) {
                is ConversationItem.AssistantMessage -> {
                    val doneAt = item.completedAt
                    if (doneAt != null) {
                        turnHasSettled = true
                        steps += 1
                        val dur = (doneAt - item.startedAt).coerceAtLeast(0L)
                        llmMs += dur
                        val ttft = item.ttftMs
                        if (ttft != null && ttft >= 0L) {
                            ttftMs += ttft
                            ttftSteps += 1
                        }
                        val u = item.usage
                        if (u != null) {
                            inTok += u.inputTokens.toLong()
                            outTok += u.outputTokens.toLong()
                            cacheRead += u.cacheReadTokens.toLong()
                            cacheWrite += u.cacheWriteTokens.toLong()
                            reasonTok += (u.reasoningTokens ?: 0).toLong()
                            val decDur = if (ttft != null && dur > ttft) dur - ttft else dur
                            if (u.outputTokens > 0 && decDur > 0L) {
                                decodeMs += decDur
                                decodeTokens += u.outputTokens.toLong()
                            }
                        }
                    }
                }
                is ConversationItem.ToolCall -> {
                    toolMs += (item.durationMs ?: 0L).coerceAtLeast(0L)
                    item.guardianAudit?.let { audit ->
                        auxiliary = SessionUsageTotals(
                            inputTokens = auxiliary.inputTokens + (audit.inputTokens ?: 0),
                            outputTokens = auxiliary.outputTokens + (audit.outputTokens ?: 0),
                            cacheReadTokens = auxiliary.cacheReadTokens + (audit.cacheReadTokens ?: 0),
                            cacheWriteTokens = auxiliary.cacheWriteTokens + (audit.cacheWriteTokens ?: 0),
                            reasoningTokens = auxiliary.reasoningTokens + (audit.reasoningTokens ?: 0),
                        )
                    }
                }
                else -> Unit
            }
        }
        if (turnHasSettled) turns += 1
    }
    if (steps == 0 && toolMs == 0L) return null
    return SessionStats(
        turns = turns,
        steps = steps,
        llmMs = llmMs,
        toolMs = toolMs,
        ttftMs = ttftMs,
        ttftSteps = ttftSteps,
        decodeMs = decodeMs,
        decodeTokens = decodeTokens,
        auxiliaryUsage = auxiliary,
        usage = SessionUsageTotals(
            inputTokens = inTok,
            outputTokens = outTok,
            cacheReadTokens = cacheRead,
            cacheWriteTokens = cacheWrite,
            reasoningTokens = reasonTok,
        ),
    )
}

internal fun LocalAndroidBackend.buildContextInspectionSync(
    sessionId: String,
    contentOverride: SessionContent? = null,
    boundary: LocalAgentStore.ContextBoundary = store.getContextBoundary(sessionId),
    itemSeqMap: Map<String, Long> = store.getItemSeqMap(sessionId),
    newCheckpoint: Boolean = false,
): ContextInspection? {
    val session = store.listSessions().firstOrNull { it.id == sessionId } ?: return null
    val allModels = store.listProviders().flatMap { it.models }
    val model = allModels.firstOrNull { it.id == session.modelId }
        ?: allModels.firstOrNull { it.modelId == session.modelId }
    val contextWindow = model?.contextWindow ?: 128_000
    val mode = store.getPermissionMode(sessionId)
    val content = contentOverride ?: hydrateSessionContent(sessionId, store.loadSessionContent(sessionId, secrets))

    val currentParts = buildSystemPromptParts()
    val currentRev = sha256Short(currentParts.fullPrompt)
    val lockedSnapshot = loadLockedPromptSnapshot(sessionId)
    val effectiveParts = lockedSnapshot?.parts ?: currentParts
    val effectiveCorePrompt = appendPermissionDirective(effectiveParts.corePrompt, mode)
    val effectiveRulesAndEnv = effectiveParts.rulesAndEnvPrompt
    val effectiveSystemBody = if (effectiveRulesAndEnv.isBlank()) {
        effectiveCorePrompt
    } else {
        "$effectiveCorePrompt\n\n$effectiveRulesAndEnv"
    }
    val promptOutdated = lockedSnapshot != null && lockedSnapshot.rev != currentRev

    val activeTools = buildActiveToolDeclarations(mode)
    val toolCost = ContextCompactor.toolCost(activeTools)
    val sysChars = effectiveCorePrompt.length
    val sysTok = estimateTokens(effectiveCorePrompt) + 4
    val rulesChars = effectiveRulesAndEnv.length
    val rulesTok = estimateTokens(effectiveSystemBody) + 4 - sysTok
    val toolDefChars = toolCost.chars
    val toolDefTok = toolCost.tokens

    val resetSeq = boundary.afterSeq ?: 0L

    var convChars = 0
    var convTok = 0
    var toolOutChars = 0
    var toolOutTok = 0
    var attChars = 0
    var attTok = 0
    var attImages = 0

    var anchorSeq = 0L
    var anchorUsage: com.mashiro.sokami.core.ModelUsage? = null
    var tailTok = 0

    val compactionSummary = boundary.summary
    val previews = mutableListOf<ContextMessagePreview>()
    if (resetSeq > 0L) {
        if (!compactionSummary.isNullOrBlank()) {
            val sumText = compactedSummaryMessage(compactionSummary)
            val st = estimateTokens(sumText) + 4
            convChars += sumText.length
            convTok += st
            previews.add(ContextMessagePreview(role = "user", preview = sumText.take(320), estimatedTokens = st))
        }
        var anchorPlan: ConversationItem.PlanProposal? = null
        for (entry in content.turns) {
            for (item in entry.items) {
                val seq = itemSeqMap[item.id] ?: Long.MAX_VALUE
                if (seq == resetSeq && item is ConversationItem.PlanProposal && item.status == PlanProposalStatus.APPROVED_CLEAR) {
                    anchorPlan = item
                }
            }
        }
        if (anchorPlan != null) {
            val planBody = "Execute the approved plan below in this fresh context:\n\n# ${anchorPlan.title}\n\n${anchorPlan.markdown}"
            val pt = estimateTokens(planBody) + 4
            convChars += planBody.length
            convTok += pt
            previews.add(ContextMessagePreview(role = "user", preview = planBody.take(320), estimatedTokens = pt))
        }
    }

    // The retained raw turn was sent before compaction. Its usage includes the old, longer prefix.
    val lastCompactedTurn = content.compactions.lastOrNull { it.status == "completed" }?.afterTurnId
    val anchorAfter = when {
        newCheckpoint -> content.turns.lastIndex
        lastCompactedTurn == null -> -1
        else -> content.turns.indexOfLast { it.turn.id == lastCompactedTurn }
    }
    for (index in anchorAfter + 1..content.turns.lastIndex) {
        val entry = content.turns[index]
        for (item in entry.items) {
            val seq = itemSeqMap[item.id] ?: Long.MAX_VALUE
            if (seq <= resetSeq) continue
            if (item is ConversationItem.AssistantMessage) {
                val u = item.usage
                if (u != null && (u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens) > 0) {
                    anchorSeq = seq
                    anchorUsage = u
                }
            }
        }
    }

    // Second pass: accumulate bucket chars/tokens + message previews + tail after anchor
    for (entry in content.turns) {
        for (item in entry.items) {
            val seq = itemSeqMap[item.id] ?: Long.MAX_VALUE
            if (seq <= resetSeq) continue
            val isTail = anchorUsage != null && seq > anchorSeq
            when (item) {
                is ConversationItem.UserMessage -> {
                    val t = estimateTokens(item.text) + 4
                    convChars += item.text.length
                    convTok += t
                    if (isTail) tailTok += t
                    val imgCount = item.attachments.count { it.isImage }.takeIf { it > 0 }
                        ?: item.attachmentRefs.count { it.isImage }
                    if (imgCount > 0) {
                        val itok = imgCount * ContextCompactor.IMAGE_ATTACHMENT_TOKENS
                        attImages += imgCount
                        attTok += itok
                        if (isTail) tailTok += itok
                    }
                    var nonImgChars = 0
                    var ntok = 0
                    if (item.attachments.isNotEmpty()) {
                        for (att in item.attachments) {
                            if (att.isImage) continue
                            if (isTextAttachmentMime(att.mimeType, att.filename)) {
                                nonImgChars += att.sizeBytes.coerceIn(0, MODEL_ATTACHMENT_TEXT_BYTES)
                            } else {
                                nonImgChars += att.filename.length + att.mimeType.length + 32
                            }
                            ntok += ContextCompactor.estimateNonImageAttachmentTokens(att.mimeType, att.filename, att.sizeBytes)
                        }
                    } else {
                        for (ref in item.attachmentRefs) {
                            if (ref.isImage) continue
                            if (isTextAttachmentMime(ref.mimeType, ref.filename)) {
                                nonImgChars += ref.sizeBytes.coerceIn(0, MODEL_ATTACHMENT_TEXT_BYTES)
                            } else {
                                nonImgChars += ref.filename.length + ref.mimeType.length + 32
                            }
                            ntok += ContextCompactor.estimateNonImageAttachmentTokens(ref.mimeType, ref.filename, ref.sizeBytes)
                        }
                    }
                    if (ntok > 0) {
                        attChars += nonImgChars
                        attTok += ntok
                        if (isTail) tailTok += ntok
                    }
                    previews.add(
                        ContextMessagePreview(
                            role = "user",
                            preview = item.text.ifBlank { "[${item.attachmentCount} attachment(s)]" }.take(320),
                            estimatedTokens = t + imgCount * ContextCompactor.IMAGE_ATTACHMENT_TOKENS + ntok,
                        ),
                    )
                }
                is ConversationItem.AssistantMessage -> {
                    var msgChars = 0
                    val msgTok = ContextCompactor.estimateMessageTokens(LlmMessage.Assistant(item.blocks))
                    val previewParts = mutableListOf<String>()
                    for (b in item.blocks) {
                        when (b) {
                            is AssistantBlock.Text -> {
                                msgChars += b.text.length
                                if (b.text.isNotBlank()) previewParts.add(b.text.take(280))
                            }
                            is AssistantBlock.Thinking -> {
                                // Only signed/redacted Anthropic thinking blocks are replayed back to the model.
                                if (!b.signature.isNullOrEmpty() || !b.redactedData.isNullOrEmpty()) {
                                    val thinkingLen = if (b.redacted) (b.redactedData?.length ?: 0) else b.text.length
                                    msgChars += thinkingLen
                                }
                            }
                            is AssistantBlock.ToolCallRef -> {
                                msgChars += b.name.length + b.argumentsJson.length
                                previewParts.add("[call: ${b.name}]")
                            }
                        }
                    }
                    convChars += msgChars
                    convTok += msgTok
                    if (isTail) tailTok += msgTok
                    if (previewParts.isNotEmpty()) {
                        previews.add(
                            ContextMessagePreview(
                                role = "assistant",
                                preview = previewParts.joinToString("\n").take(320),
                                estimatedTokens = msgTok,
                            ),
                        )
                    }
                }
                is ConversationItem.ToolCall -> {
                    val txt = item.outputText ?: item.outputPreview.orEmpty()
                    val cachedFrames = toolFrameCache.get(sessionId, item.id)
                    val t = ContextCompactor.estimateMessageTokens(
                        LlmMessage.ToolResult(item.callId, item.toolName, txt, item.isError, cachedFrames),
                    )
                    toolOutChars += txt.length
                    toolOutTok += t
                    if (isTail) tailTok += t
                    previews.add(
                        ContextMessagePreview(
                            role = "toolResult",
                            preview = "[${item.toolName}] ${if (item.sensitive != null) "(encrypted)" else txt.take(260)}",
                            estimatedTokens = t,
                        ),
                    )
                }
                else -> Unit
            }
        }
    }

    val rawBuckets = intArrayOf(sysTok, rulesTok, toolDefTok, convTok, toolOutTok, attTok)
    val rawSum = rawBuckets.sum()
    val u = anchorUsage
    val anchored = u != null
    val totalTokens = if (u != null) {
        (u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens + u.outputTokens + tailTok).coerceAtLeast(0)
    } else {
        rawSum.coerceAtLeast(0)
    }
    val calibrated = calibrateBucketTokens(rawBuckets, totalTokens)
    val denom = totalTokens.coerceAtLeast(1).toFloat()

    val buckets = ContextBuckets(
        systemPrompt = ContextBucketBreakdown(calibrated[0], sysChars, 0, calibrated[0] / denom),
        rulesAndEnv = ContextBucketBreakdown(calibrated[1], rulesChars, 0, calibrated[1] / denom),
        toolDefinitions = ContextBucketBreakdown(calibrated[2], toolDefChars, 0, calibrated[2] / denom),
        conversation = ContextBucketBreakdown(calibrated[3], convChars, 0, calibrated[3] / denom),
        toolOutputs = ContextBucketBreakdown(calibrated[4], toolOutChars, 0, calibrated[4] / denom),
        attachments = ContextBucketBreakdown(calibrated[5], attChars, attImages, calibrated[5] / denom),
    )

    val usage = SessionContextUsage(
        usedTokens = totalTokens,
        contextWindow = contextWindow,
        inputTokens = u?.inputTokens ?: 0,
        outputTokens = u?.outputTokens ?: 0,
        cacheReadTokens = u?.cacheReadTokens ?: 0,
        anchored = anchored,
        promptOutdated = promptOutdated,
        buckets = buckets,
    )

    return ContextInspection(
        usage = usage,
        lockedPromptRevision = lockedSnapshot?.rev ?: currentRev,
        currentPromptRevision = currentRev,
        loadedRuleFiles = effectiveParts.loadedRuleLabels,
        systemPromptPreview = effectiveSystemBody,
        toolCount = activeTools.size,
        messageCount = previews.size,
        messagesPreview = previews.takeLast(40),
        lastCacheBreak = null,
    )
}

internal fun LocalAndroidBackend.computeContextUsage(sessionId: String, content: SessionContent?): SessionContextUsage? =
    buildContextInspectionSync(sessionId, content)?.usage

