package com.mashiro.sokami.localagent

import com.mashiro.sokami.core.isTextAttachmentMime
import com.mashiro.sokami.core.MODEL_ATTACHMENT_TEXT_BYTES
import com.mashiro.sokami.core.AssistantBlock
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * Token-aware context window compactor preserving system prompt + newest turns (with paired
 * assistant tool-calls and tool results) when approaching `contextWindow`.
 */
object ContextCompactor {
    private const val TRUNCATED_TOOL_HEAD_CHARS = 320
    private const val TRUNCATED_TOOL_TAIL_CHARS = 160
    /** Conservative per-image vision token budget (~1600 tokens for a 1536px tile set). */
    const val IMAGE_ATTACHMENT_TOKENS = 1_600
    /** Token estimate for non-text binary attachments sent only as a `[Attachment: name (mime, N B)]` placeholder. */
    const val BINARY_PLACEHOLDER_TOKENS = 24

    data class ToolCost(val tokens: Int, val chars: Int)
    data class RequestPlan(val messages: List<LlmMessage>, val inputTokens: Int, val maxOutputTokens: Int)

    fun toolCost(tools: List<ToolDeclaration>): ToolCost {
        if (tools.isEmpty()) return ToolCost(0, 0)
        val encoded = buildJsonArray {
            for (tool in tools) add(
                buildJsonObject {
                    put("name", tool.name)
                    put("description", tool.description)
                    put("parameters", tool.parameters)
                },
            )
        }.toString()
        return ToolCost(estimateTokens(encoded) + tools.size * 8, encoded.length)
    }

    /** Budget the complete request. Never drop the user task to make an oversized request fit. */
    fun planRequest(
        systemPrompt: String,
        messages: List<LlmMessage>,
        tools: List<ToolDeclaration>,
        contextWindow: Int,
        maxOutputTokens: Int,
        materialize: ((LlmMessage) -> LlmMessage)? = null,
    ): RequestPlan {
        val fixed = estimateTokens(systemPrompt) + 4 + toolCost(tools).tokens
        val available = contextWindow - fixed
        check(available > 0) { "System instructions and tool definitions exceed the model context window" }
        val reserve = minOf(maxOutputTokens, (available / 2).coerceAtLeast(1))
        val candidates = compact(messages, available - reserve)
        val selected = if (materialize == null) candidates else compact(candidates.map(materialize), available - reserve)
        val input = fixed + selected.sumOf(::estimateMessageTokens)
        val output = minOf(maxOutputTokens, contextWindow - input)
        check(output >= minOf(256, maxOutputTokens)) {
            "The current task exceeds the model context window. Shorten the input or select a model with more context."
        }
        return RequestPlan(selected, input, output)
    }

    /** Conservative mixed CJK/ASCII token estimate (~2.5 chars/token for mixed text). */
    fun estimateTokens(text: String): Int {
        if (text.isEmpty()) return 0
        var cjk = 0
        for (ch in text) {
            if (ch.code >= 0x2E80) cjk++
        }
        val ascii = text.length - cjk
        return (cjk + (ascii + 3) / 4).coerceAtLeast(1)
    }

    fun estimateNonImageAttachmentTokens(mimeType: String, filename: String, sizeBytes: Int): Int {
        if (!isTextAttachmentMime(mimeType, filename)) {
            return BINARY_PLACEHOLDER_TOKENS
        }
        val boundedBytes = sizeBytes.coerceIn(0, MODEL_ATTACHMENT_TEXT_BYTES)
        return if (boundedBytes > 0) kotlin.math.ceil(boundedBytes / 3.5).toInt().coerceAtLeast(8) else 8
    }

    fun estimateMessageTokens(msg: LlmMessage): Int = when (msg) {
        is LlmMessage.User -> 4 + estimateTokens(msg.text) + msg.attachments.sumOf { att ->
            if (att.isImage) {
                IMAGE_ATTACHMENT_TOKENS
            } else {
                estimateNonImageAttachmentTokens(att.mimeType, att.filename, att.sizeBytes)
            }
        }
        is LlmMessage.Assistant -> 4 + msg.blocks.sumOf { b ->
            when (b) {
                is AssistantBlock.Text -> estimateTokens(b.text)
                // Count signed/redacted Thinking blocks because Anthropic requires resending them (P1-28).
                is AssistantBlock.Thinking -> {
                    val redactedPayload = b.redactedData
                    val sig = b.signature
                    when {
                        b.redacted && !redactedPayload.isNullOrEmpty() -> 6 + estimateTokens(redactedPayload)
                        !sig.isNullOrEmpty() -> 6 + estimateTokens(b.text) + estimateTokens(sig)
                        else -> 0
                    }
                }
                is AssistantBlock.ToolCallRef -> 8 +
                    estimateTokens(b.name) +
                    estimateTokens(b.argumentsJson) +
                    (b.thoughtSignature?.let(::estimateTokens) ?: 0)
            }
        }
        is LlmMessage.ToolResult -> 6 +
            estimateTokens(msg.toolName) +
            estimateTokens(msg.text) +
            msg.images.size * IMAGE_ATTACHMENT_TOKENS
    }

    private fun compact(messages: List<LlmMessage>, budget: Int): List<LlmMessage> {
        if (messages.isEmpty()) return messages
        var total = 0L
        for (index in messages.indices.reversed()) {
            total += estimateMessageTokens(messages[index])
            if (total > budget) break
        }
        if (total <= budget) return messages

        // Keep newest messages starting on a User message boundary so tool_use/tool_result stay paired!
        val targetTail = (budget * 0.72).toInt()
        var acc = 0
        var keepFrom = messages.size
        for (i in messages.indices.reversed()) {
            val t = estimateMessageTokens(messages[i])
            if (acc + t > targetTail && keepFrom < messages.size) break
            acc += t
            keepFrom = i
        }
        // Steer messages belong to their current turn. Never detach them from the original task.
        val latestStart = messages.indexOfLast { it is LlmMessage.User && it.startsTurn }
        if (latestStart <= 0) return truncateOldToolResults(messages, budget)
        keepFrom = minOf(keepFrom, latestStart)
        while (keepFrom < latestStart && (messages[keepFrom] as? LlmMessage.User)?.startsTurn != true) keepFrom++
        if (keepFrom == 0) return truncateOldToolResults(messages, budget)

        val dropped = messages.subList(0, keepFrom)
        val summaryLines = dropped.takeLast(24).mapNotNull { m ->
            when (m) {
                is LlmMessage.User -> "- User: ${m.text.replace('\n', ' ').take(140)}"
                is LlmMessage.Assistant -> {
                    val txt = m.blocks.filterIsInstance<AssistantBlock.Text>().joinToString(" ") { it.text }
                        .replace('\n', ' ').take(140)
                    if (txt.isNotBlank()) "- Assistant: $txt" else null
                }
                is LlmMessage.ToolResult -> "- Tool `${m.toolName}` (${if (m.isError) "error" else "ok"}): ${m.text.length} chars"
            }
        }

        val marker = "[Compacted earlier conversation (${dropped.size} messages omitted to fit context window)]"
        val tail = truncateOldToolResults(messages.subList(keepFrom, messages.size), budget)
        val remaining = budget - tail.sumOf(::estimateMessageTokens) - estimateTokens(marker) - 4
        if (remaining < 0) return tail
        var available = remaining
        val selectedLines = summaryLines.asReversed().takeWhile {
            available -= estimateTokens("\n$it")
            available >= 0
        }.asReversed()
        return listOf(LlmMessage.User((listOf(marker) + selectedLines).joinToString("\n"))) + tail
    }

    /** Truncates oldest `ToolResult` payloads in place while preserving every `ToolCallRef <-> ToolResult` pair. */
    private fun truncateOldToolResults(messages: List<LlmMessage>, budget: Int): List<LlmMessage> {
        val result = messages.toMutableList()
        var current = result.sumOf(::estimateMessageTokens)
        if (current <= budget) return result

        val toolIndices = result.indices.filter { result[it] is LlmMessage.ToolResult }
        val passOrder = if (toolIndices.size > 2) {
            toolIndices.dropLast(2) + toolIndices.takeLast(2)
        } else {
            toolIndices
        }
        val minKeepLen = TRUNCATED_TOOL_HEAD_CHARS + TRUNCATED_TOOL_TAIL_CHARS + 64
        for (idx in passOrder) {
            if (current <= budget) break
            var tr = result[idx] as? LlmMessage.ToolResult ?: continue
            if (tr.images.isNotEmpty()) {
                val beforeImg = estimateMessageTokens(tr)
                tr = tr.copy(images = emptyList())
                result[idx] = tr
                current -= (beforeImg - estimateMessageTokens(tr))
                if (current <= budget) break
            }
            if (tr.text.length <= minKeepLen) continue
            val before = estimateMessageTokens(tr)
            val omitted = tr.text.length - TRUNCATED_TOOL_HEAD_CHARS - TRUNCATED_TOOL_TAIL_CHARS
            val compactText = buildString {
                append(tr.text.take(TRUNCATED_TOOL_HEAD_CHARS))
                append("\n… [truncated ")
                append(omitted)
                append(" chars to fit context window] …\n")
                append(tr.text.takeLast(TRUNCATED_TOOL_TAIL_CHARS))
            }
            val updated = tr.copy(text = compactText)
            result[idx] = updated
            current -= (before - estimateMessageTokens(updated))
        }
        return result
    }
}
