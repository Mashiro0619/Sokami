package com.mashiro.sokami.localagent

import com.mashiro.sokami.core.AssistantBlock
import com.mashiro.sokami.core.PromptSlot
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive

internal fun compactedSummaryMessage(summary: String): String =
    "[Compacted conversation summary from earlier turns]\n\n$summary"

/** Keep message boundaries where possible. An oversized message continues in the next chunk. */
internal fun compactionChunks(history: List<LlmMessage>, maxChars: Int): Sequence<String> = sequence {
    require(maxChars >= 2) { "The model has no room for a compaction transcript" }
    val chunk = StringBuilder()
    for (message in history) {
        val text = when (message) {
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
    val outputBudget = minOf(768, model.maxOutputTokens, model.contextWindow / 4)
    val transcriptBudget = model.contextWindow - ContextCompactor.estimateTokens(prompt) - outputBudget - 32
    // Reserve another output's worth of room for the preceding chunk's summary.
    val chunkSize = minOf(32_768, transcriptBudget - outputBudget)
    var summary: String? = null
    for (chunk in compactionChunks(history, chunkSize)) {
        currentCoroutineContext().ensureActive()
        val body = if (summary == null) chunk else "Previous summary:\n$summary\n\nNext transcript:\n$chunk"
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
