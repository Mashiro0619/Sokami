package com.mashiro.sokami.localagent

import com.mashiro.sokami.core.AssistantBlock
import com.mashiro.sokami.core.PromptSlot
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive

internal fun compactedSummaryMessage(summary: String): String =
    "[Compacted conversation summary from earlier turns]\n\n$summary"

internal fun formatCompactionMessage(message: LlmMessage): String = when (message) {
    is LlmMessage.User -> "User: ${message.text}\n"
    is LlmMessage.Assistant -> buildString {
        for (block in message.blocks) {
            when (block) {
                is AssistantBlock.Text -> appendLine("Assistant: ${block.text}")
                is AssistantBlock.ToolCallRef -> appendLine("Call[${block.name}]: ${block.argumentsJson}")
                is AssistantBlock.Thinking -> Unit
            }
        }
    }
    is LlmMessage.ToolResult -> "Tool[${message.toolName}, error=${message.isError}]: ${message.text}\n"
}

/** Binary-searches the longest surrogate-safe prefix of [text] whose token estimate is <= [maxTokens]. */
internal fun takePrefixWithinTokens(text: String, maxTokens: Int): String {
    if (text.isEmpty() || maxTokens <= 0) return ""
    if (ContextCompactor.estimateTokens(text) <= maxTokens) return text
    var lo = 1
    var hi = text.length
    while (lo < hi) {
        val mid = (lo + hi + 1) / 2
        val end = if (mid < text.length && text[mid - 1].isHighSurrogate() && text[mid].isLowSurrogate()) mid - 1 else mid
        if (end <= 0 || ContextCompactor.estimateTokens(text.substring(0, end)) <= maxTokens) {
            lo = mid
        } else {
            hi = mid - 1
        }
    }
    var finalEnd = lo.coerceAtMost(text.length)
    if (finalEnd > 1 && finalEnd < text.length && text[finalEnd - 1].isHighSurrogate() && text[finalEnd].isLowSurrogate()) {
        finalEnd--
    }
    // Guarantee forward progress even for a single multi-byte emoji / char.
    if (finalEnd <= 0) {
        finalEnd = if (text.length >= 2 && text[0].isHighSurrogate() && text[1].isLowSurrogate()) 2 else 1
    }
    return text.substring(0, finalEnd)
}

/**
 * Dynamically slices formatted [history] entries into token-bounded chunks, subtracting the real template header
 * and running summary tokens before every chunk so pure CJK multi-chunk compaction NEVER exceeds [transcriptBudget].
 */
internal fun takeNextCompactionChunk(
    pending: ArrayDeque<String>,
    prefix: String,
    transcriptBudget: Int,
    maxChunkChars: Int = 32_768,
): String {
    val prefixTokens = ContextCompactor.estimateTokens(prefix)
    val availableTokens = (transcriptBudget - prefixTokens).coerceAtLeast(1)
    val chunk = StringBuilder()
    while (pending.isNotEmpty()) {
        val next = pending.first()
        if (next.isEmpty()) {
            pending.removeFirst()
            continue
        }
        val candidateLen = chunk.length + next.length
        val candidateBody = if (chunk.isEmpty()) prefix + next else prefix + chunk.toString() + next
        if (candidateLen <= maxChunkChars && ContextCompactor.estimateTokens(candidateBody) <= transcriptBudget) {
            chunk.append(next)
            pending.removeFirst()
            continue
        }
        if (chunk.isNotEmpty()) break
        // Single oversized message: split surrogate-safely within both `availableTokens` and `maxChunkChars`.
        val cappedText = if (next.length > maxChunkChars) {
            var cut = maxChunkChars
            if (cut > 1 && next[cut - 1].isHighSurrogate() && next[cut].isLowSurrogate()) cut--
            next.substring(0, cut)
        } else next
        var piece = takePrefixWithinTokens(cappedText, availableTokens)
        // Verify full `prefix + piece` (handles edge rounding in `estimateTokens`!).
        while (piece.length > 2 && ContextCompactor.estimateTokens(prefix + piece) > transcriptBudget) {
            var cut = (piece.length * 3) / 4
            if (cut > 1 && piece[cut - 1].isHighSurrogate() && piece[cut].isLowSurrogate()) cut--
            piece = piece.substring(0, cut.coerceAtLeast(1))
        }
        chunk.append(piece)
        pending.removeFirst()
        if (piece.length < next.length) {
            pending.addFirst(next.substring(piece.length))
        }
        break
    }
    return chunk.toString()
}

/** Keep message boundaries where possible. An oversized message continues in the next chunk. */
internal fun compactionChunks(history: List<LlmMessage>, maxChars: Int): Sequence<String> = sequence {
    require(maxChars >= 2) { "The model has no room for a compaction transcript" }
    val chunk = StringBuilder()
    for (message in history) {
        val text = formatCompactionMessage(message)
        if (chunk.isNotEmpty() && chunk.length + text.length > maxChars) {
            yield(chunk.toString())
            chunk.clear()
        }
        var start = 0
        while (text.length - start > maxChars) {
            var end = start + maxChars
            if (text[end - 1].isHighSurrogate() && text[end].isLowSurrogate()) end--
            yield(text.substring(start, end))
            start = end
        }
        chunk.append(text, start, text.length)
    }
    if (chunk.isNotEmpty()) yield(chunk.toString())
}

internal suspend fun LocalAndroidBackend.summarizeHistoryForCompaction(
    sessionId: String,
    history: List<LlmMessage>,
    instructions: String?,
): String {
    val resolved = resolveSessionModel(sessionId) as? LocalAndroidBackend.ResolvedModel.Ok
        ?: error("Compaction requires an available model and credentials")
    val prompt = buildString {
        append(resolveCustomPrompt(PromptSlot.COMPACTION))
        append("\nMerge any previous summary with the next transcript into one updated summary.")
        if (!instructions.isNullOrBlank()) append("\n\nAdditional user preservation focus:\n$instructions")
    }
    val model = resolved.model
    val outputBudget = minOf(4_096, model.maxOutputTokens, (model.contextWindow / 4).coerceAtLeast(1))
    val transcriptBudget = model.contextWindow - ContextCompactor.estimateTokens(prompt) - outputBudget - 32
    check(transcriptBudget >= 64) { "The model has no room for a compaction transcript" }

    val pending = ArrayDeque<String>(history.size)
    for (msg in history) {
        val formatted = formatCompactionMessage(msg)
        if (formatted.isNotEmpty()) pending.addLast(formatted)
    }
    check(pending.isNotEmpty()) { "No conversation content to compact" }

    var summary: String? = null
    while (pending.isNotEmpty()) {
        currentCoroutineContext().ensureActive()
        val boundedSummary = summary?.let { prev ->
            val maxPrevTokens = (transcriptBudget / 2).coerceAtLeast(32)
            takePrefixWithinTokens(prev, maxPrevTokens)
        }
        val prefix = if (boundedSummary == null) "" else "Previous summary:\n$boundedSummary\n\nNext transcript:\n"
        val chunk = takeNextCompactionChunk(pending, prefix, transcriptBudget)
        if (chunk.isEmpty()) break
        val body = prefix + chunk
        check(ContextCompactor.estimateTokens(body) <= transcriptBudget) { "Compaction exceeds the model context window" }
        var output: LlmOutput? = null
        modelClient.stream(
            LlmRequest(
                provider = resolved.provider,
                model = model,
                apiKey = resolved.apiKey,
                systemPrompt = prompt,
                messages = listOf(LlmMessage.User(body)),
                maxOutputTokens = outputBudget,
            ),
        ).collect { event ->
            if (event is LlmStreamEvent.End) output = event.output
        }
        val result = checkNotNull(output) { "Compaction stream ended without a result" }
        check(result.outcome == "completed") { result.error?.message ?: "Compaction ended with ${result.outcome}" }
        check(result.blocks.none { it is AssistantBlock.ToolCallRef }) { "Compaction returned a tool call" }
        summary = result.blocks.filterIsInstance<AssistantBlock.Text>().joinToString("\n") { it.text }.trim()
        check(summary.isNotEmpty()) { "Compaction produced an empty summary" }
    }
    return checkNotNull(summary) { "No conversation content to compact" }
}
