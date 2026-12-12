package com.mashiro.sokami.localagent

import com.mashiro.sokami.core.AssistantBlock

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
        if (!MultiProtocolModelClient.isTextAttachmentMime(mimeType, filename)) {
            return BINARY_PLACEHOLDER_TOKENS
        }
        val boundedBytes = sizeBytes.coerceIn(0, 64 * 1024)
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
        is LlmMessage.ToolResult -> 6 + estimateTokens(msg.toolName) + estimateTokens(msg.text)
    }

    /**
     * If `messages` exceeds 78% of `(contextWindow - maxOutputTokens)`, folds the oldest messages
     * into a compact transcript marker while strictly preserving tool-call/tool-result pairing.
     * For single-turn long tool chains (where no later `User` boundary exists), truncates older
     * `ToolResult` bodies in place instead of emitting orphan `ToolResult` messages (P1-28).
     */
    fun compactIfNeeded(
        systemPrompt: String,
        messages: List<LlmMessage>,
        contextWindow: Int,
        maxOutputTokens: Int,
    ): List<LlmMessage> {
        if (messages.isEmpty()) return messages
        val usable = ((contextWindow - maxOutputTokens).coerceAtLeast(4_096) * 0.78).toInt()
        val sysTokens = estimateTokens(systemPrompt)
        val budget = (usable - sysTokens).coerceAtLeast(2_048)
        val total = messages.sumOf(::estimateMessageTokens)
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
        // Advance forward to a User message if we landed inside an assistant/toolResult sequence.
        while (keepFrom < messages.size && messages[keepFrom] !is LlmMessage.User) {
            keepFrom++
        }
        // Guard against single-turn chains with no later User boundary (never emit orphan ToolResult!).
        if (keepFrom >= messages.size || keepFrom <= 1 || messages[keepFrom] !is LlmMessage.User) {
            return truncateOldToolResults(messages, budget)
        }

        val dropped = messages.subList(0, keepFrom)
        val summaryLines = dropped.mapNotNull { m ->
            when (m) {
                is LlmMessage.User -> "- User: ${m.text.replace('\n', ' ').take(140)}"
                is LlmMessage.Assistant -> {
                    val txt = m.blocks.filterIsInstance<AssistantBlock.Text>().joinToString(" ") { it.text }
                        .replace('\n', ' ').take(140)
                    if (txt.isNotBlank()) "- Assistant: $txt" else null
                }
                is LlmMessage.ToolResult -> "- Tool `${m.toolName}` (${if (m.isError) "error" else "ok"}): ${m.text.length} chars"
            }
        }.takeLast(24)

        val summaryMsg = LlmMessage.User(
            "[Compacted earlier conversation (${dropped.size} messages omitted to fit context window)]\n" +
                summaryLines.joinToString("\n"),
        )
        val combined = listOf(summaryMsg) + messages.subList(keepFrom, messages.size)
        return if (combined.sumOf(::estimateMessageTokens) > budget) {
            truncateOldToolResults(combined, budget)
        } else {
            combined
        }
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
            val tr = result[idx] as? LlmMessage.ToolResult ?: continue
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
