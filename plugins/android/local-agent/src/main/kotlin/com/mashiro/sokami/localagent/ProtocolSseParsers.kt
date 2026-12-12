package com.mashiro.sokami.localagent

import com.mashiro.sokami.core.AssistantBlock
import com.mashiro.sokami.core.ModelError
import com.mashiro.sokami.core.ModelUsage
import com.mashiro.sokami.core.SecretRedactor
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import java.io.BufferedReader
import java.util.UUID

/** Streaming SSE protocol parsers across OpenAI Completions, OpenAI Responses, Anthropic, and Gemini. */
internal class ProtocolSseParsers(
    private val json: Json,
) {
    private fun incompleteStream(blocks: List<AssistantBlock>, usage: ModelUsage?): LlmOutput {
        val error = if (blocks.isEmpty()) {
            ModelError("model.empty_response", "Provider returned an empty stream")
        } else {
            ModelError("model.incomplete_stream", "Provider stream ended without a completion signal")
        }
        return LlmOutput(blocks, "failed", usage, error)
    }

    /** Parses `openai-completions` SSE stream (`chat.completion.chunk`). */
    fun parseOpenAiCompletions(
        reader: BufferedReader,
        secrets: List<String> = emptyList(),
        emit: (LlmStreamEvent) -> Unit,
    ): LlmOutput {
        var thinkingIdx: Int? = null
        var textIdx: Int? = null
        var nextIdx = 0
        var nextSyntheticSlot = 10_000
        val thinkingBuf = StringBuilder()
        val textBuf = StringBuilder()
        data class CallAcc(val blockIndex: Int, var id: String, val name: StringBuilder, val args: StringBuilder = StringBuilder())
        val callsBySlot = linkedMapOf<Int, CallAcc>()
        var sawDone = false
        var finishReason: String? = null
        var usage: ModelUsage? = null
        var streamError: ModelError? = null

        SseParser.readEvents(reader) { ev ->
            if (ev.data.trim() == "[DONE]") {
                sawDone = true
                return@readEvents false
            }
            val obj = runCatching { json.parseToJsonElement(ev.data) as? JsonObject }.getOrNull()
            if (obj == null) {
                streamError = ModelError("model.invalid_response", "Invalid JSON event in provider stream")
                return@readEvents false
            }
            (obj["error"] as? JsonObject)?.let { errObj ->
                val raw = (errObj["message"] as? JsonPrimitive)?.contentOrNull ?: errObj.toString()
                streamError = ModelError("model.server_error", "Provider stream error", SecretRedactor.redact(raw, secrets).take(300))
                return@readEvents false
            }
            (obj["usage"] as? JsonObject)?.let { u ->
                val rawPrompt = (u["prompt_tokens"] as? JsonPrimitive)?.intOrNull ?: 0
                val cached = ((u["prompt_tokens_details"] as? JsonObject)?.get("cached_tokens") as? JsonPrimitive)?.intOrNull ?: 0
                usage = ModelUsage(
                    inputTokens = (rawPrompt - cached).coerceAtLeast(0),
                    outputTokens = (u["completion_tokens"] as? JsonPrimitive)?.intOrNull ?: 0,
                    cacheReadTokens = cached.coerceAtLeast(0),
                    reasoningTokens = ((u["completion_tokens_details"] as? JsonObject)?.get("reasoning_tokens") as? JsonPrimitive)?.intOrNull,
                )
            }
            val choice = (obj["choices"] as? JsonArray)?.firstOrNull() as? JsonObject ?: return@readEvents true
            (choice["finish_reason"] as? JsonPrimitive)?.contentOrNull?.let { finishReason = it }
            val delta = choice["delta"] as? JsonObject ?: return@readEvents true

            val think = (delta["reasoning_content"] as? JsonPrimitive)?.contentOrNull
                ?: (delta["reasoning"] as? JsonPrimitive)?.contentOrNull
            if (!think.isNullOrEmpty()) {
                val idx = thinkingIdx ?: (nextIdx++).also { thinkingIdx = it }
                thinkingBuf.append(think)
                emit(LlmStreamEvent.ThinkingDelta(idx, think))
            }
            val content = (delta["content"] as? JsonPrimitive)?.contentOrNull
            if (!content.isNullOrEmpty()) {
                val idx = textIdx ?: (nextIdx++).also { textIdx = it }
                textBuf.append(content)
                emit(LlmStreamEvent.TextDelta(idx, content))
            }
            (delta["tool_calls"] as? JsonArray)?.forEach { tcEl ->
                val tc = tcEl as? JsonObject ?: return@forEach
                val fn = tc["function"] as? JsonObject
                val id = (tc["id"] as? JsonPrimitive)?.contentOrNull
                val name = (fn?.get("name") as? JsonPrimitive)?.contentOrNull
                val argDelta = (fn?.get("arguments") as? JsonPrimitive)?.contentOrNull
                val slot = (tc["index"] as? JsonPrimitive)?.intOrNull
                    ?: if (!id.isNullOrEmpty()) nextSyntheticSlot++ else (callsBySlot.keys.lastOrNull() ?: nextSyntheticSlot++)
                val existing = callsBySlot[slot]
                val acc = if (existing == null) {
                    val idx = nextIdx++
                    val cid = id ?: "call_${UUID.randomUUID().toString().take(8)}"
                    val cname = name.orEmpty()
                    emit(LlmStreamEvent.ToolCallStart(idx, cid, cname))
                    CallAcc(idx, cid, StringBuilder(cname)).also { callsBySlot[slot] = it }
                } else {
                    if (!id.isNullOrEmpty()) existing.id = id
                    if (!name.isNullOrEmpty()) existing.name.append(name)
                    existing
                }
                if (!argDelta.isNullOrEmpty()) {
                    acc.args.append(argDelta)
                    emit(LlmStreamEvent.ToolCallDelta(acc.blockIndex, argDelta))
                }
            }
            true
        }

        val ordered = sortedMapOf<Int, AssistantBlock>()
        thinkingIdx?.let { ordered[it] = AssistantBlock.Thinking(thinkingBuf.toString()) }
        textIdx?.let { ordered[it] = AssistantBlock.Text(textBuf.toString()) }
        for (c in callsBySlot.values) {
            val rawArgs = c.args.toString()
            val err = validateJsonObjectError(rawArgs)
            val block = AssistantBlock.ToolCallRef(
                id = c.id,
                name = c.name.toString(),
                argumentsJson = if (err == null) rawArgs else "{}",
                argumentsError = err,
            )
            ordered[c.blockIndex] = block
            emit(LlmStreamEvent.BlockEnd(c.blockIndex, block))
        }
        val blocks = ordered.values.toList()
        streamError?.let { return LlmOutput(blocks = blocks, outcome = "failed", usage = usage, error = it) }
        if (finishReason == null && (!sawDone || blocks.isEmpty())) return incompleteStream(blocks, usage)
        val outcome = when (finishReason) {
            "length" -> "truncated"
            "content_filter" -> return LlmOutput(blocks, "failed", usage, ModelError("model.refused", "Provider refused to generate content"))
            "stop", "tool_calls", "function_call", null -> "completed"
            else -> return incompleteStream(blocks, usage)
        }
        return LlmOutput(blocks = blocks, outcome = outcome, usage = usage)
    }

    /** Parses `openai-responses` SSE stream. */
    fun parseOpenAiResponses(
        reader: BufferedReader,
        secrets: List<String> = emptyList(),
        emit: (LlmStreamEvent) -> Unit,
    ): LlmOutput {
        var thinkingIdx: Int? = null
        var textIdx: Int? = null
        var nextIdx = 0
        val thinkingBuf = StringBuilder()
        val textBuf = StringBuilder()
        data class CallAcc(val blockIndex: Int, val callId: String, val name: String, val args: StringBuilder = StringBuilder())
        val callsByItemId = linkedMapOf<String, CallAcc>()
        var usage: ModelUsage? = null
        var outcome = "completed"
        var sawTerminal = false
        var streamError: ModelError? = null

        SseParser.readEvents(reader) { ev ->
            if (ev.data.trim() == "[DONE]") return@readEvents false
            val obj = runCatching { json.parseToJsonElement(ev.data) as? JsonObject }.getOrNull()
            if (obj == null) {
                streamError = ModelError("model.invalid_response", "Invalid JSON event in provider stream")
                return@readEvents false
            }
            val type = (obj["type"] as? JsonPrimitive)?.contentOrNull ?: ev.event.orEmpty()
            when (type) {
                "error", "response.failed" -> {
                    val errObj = (obj["error"] as? JsonObject) ?: ((obj["response"] as? JsonObject)?.get("error") as? JsonObject)
                    val msg = (errObj?.get("message") as? JsonPrimitive)?.contentOrNull ?: "Responses stream failed"
                    streamError = ModelError("model.server_error", "Provider stream error", SecretRedactor.redact(msg, secrets).take(300))
                    return@readEvents false
                }
                "response.cancelled" -> {
                    sawTerminal = true
                    outcome = "interrupted"
                    return@readEvents false
                }
                "response.reasoning_summary_text.delta", "response.reasoning.delta" -> {
                    val delta = (obj["delta"] as? JsonPrimitive)?.contentOrNull.orEmpty()
                    if (delta.isNotEmpty()) {
                        val idx = thinkingIdx ?: (nextIdx++).also { thinkingIdx = it }
                        thinkingBuf.append(delta)
                        emit(LlmStreamEvent.ThinkingDelta(idx, delta))
                    }
                }
                "response.output_text.delta" -> {
                    val delta = (obj["delta"] as? JsonPrimitive)?.contentOrNull.orEmpty()
                    if (delta.isNotEmpty()) {
                        val idx = textIdx ?: (nextIdx++).also { textIdx = it }
                        textBuf.append(delta)
                        emit(LlmStreamEvent.TextDelta(idx, delta))
                    }
                }
                "response.output_item.added" -> {
                    val item = obj["item"] as? JsonObject ?: return@readEvents true
                    if ((item["type"] as? JsonPrimitive)?.contentOrNull == "function_call") {
                        val itemId = (item["id"] as? JsonPrimitive)?.contentOrNull ?: UUID.randomUUID().toString()
                        val callId = (item["call_id"] as? JsonPrimitive)?.contentOrNull ?: itemId
                        val name = (item["name"] as? JsonPrimitive)?.contentOrNull.orEmpty()
                        val idx = nextIdx++
                        callsByItemId[itemId] = CallAcc(idx, callId, name)
                        emit(LlmStreamEvent.ToolCallStart(idx, callId, name))
                    }
                }
                "response.function_call_arguments.delta" -> {
                    val itemId = (obj["item_id"] as? JsonPrimitive)?.contentOrNull ?: return@readEvents true
                    val delta = (obj["delta"] as? JsonPrimitive)?.contentOrNull.orEmpty()
                    val acc = callsByItemId[itemId] ?: return@readEvents true
                    if (delta.isNotEmpty()) {
                        acc.args.append(delta)
                        emit(LlmStreamEvent.ToolCallDelta(acc.blockIndex, delta))
                    }
                }
                "response.function_call_arguments.done" -> {
                    val itemId = (obj["item_id"] as? JsonPrimitive)?.contentOrNull ?: return@readEvents true
                    val full = (obj["arguments"] as? JsonPrimitive)?.contentOrNull ?: return@readEvents true
                    val acc = callsByItemId[itemId] ?: return@readEvents true
                    if (full.isNotEmpty()) {
                        acc.args.setLength(0)
                        acc.args.append(full)
                    }
                }
                "response.output_item.done" -> {
                    val item = obj["item"] as? JsonObject ?: return@readEvents true
                    if ((item["type"] as? JsonPrimitive)?.contentOrNull == "function_call") {
                        val itemId = (item["id"] as? JsonPrimitive)?.contentOrNull ?: return@readEvents true
                        val acc = callsByItemId[itemId] ?: return@readEvents true
                        val finalArgs = (item["arguments"] as? JsonPrimitive)?.contentOrNull
                        if (finalArgs != null) {
                            acc.args.setLength(0)
                            acc.args.append(finalArgs)
                        }
                    }
                }
                "response.completed", "response.incomplete" -> {
                    sawTerminal = true
                    if (type == "response.incomplete") outcome = "truncated"
                    val resp = obj["response"] as? JsonObject
                    (resp?.get("usage") as? JsonObject)?.let { u ->
                        val rawInput = (u["input_tokens"] as? JsonPrimitive)?.intOrNull ?: 0
                        val cached = ((u["input_tokens_details"] as? JsonObject)?.get("cached_tokens") as? JsonPrimitive)?.intOrNull ?: 0
                        usage = ModelUsage(
                            inputTokens = (rawInput - cached).coerceAtLeast(0),
                            outputTokens = (u["output_tokens"] as? JsonPrimitive)?.intOrNull ?: 0,
                            cacheReadTokens = cached.coerceAtLeast(0),
                            reasoningTokens = ((u["output_tokens_details"] as? JsonObject)?.get("reasoning_tokens") as? JsonPrimitive)?.intOrNull,
                        )
                    }
                }
            }
            true
        }

        val ordered = sortedMapOf<Int, AssistantBlock>()
        thinkingIdx?.let { ordered[it] = AssistantBlock.Thinking(thinkingBuf.toString()) }
        textIdx?.let { ordered[it] = AssistantBlock.Text(textBuf.toString()) }
        for (c in callsByItemId.values) {
            val rawArgs = c.args.toString()
            val err = validateJsonObjectError(rawArgs)
            val block = AssistantBlock.ToolCallRef(
                id = c.callId,
                name = c.name,
                argumentsJson = if (err == null) rawArgs else "{}",
                argumentsError = err,
            )
            ordered[c.blockIndex] = block
            emit(LlmStreamEvent.BlockEnd(c.blockIndex, block))
        }
        val outBlocks = ordered.values.toList()
        streamError?.let { return LlmOutput(outBlocks, "failed", usage, it) }
        if (!sawTerminal) return incompleteStream(outBlocks, usage)
        return LlmOutput(blocks = outBlocks, outcome = outcome, usage = usage)
    }

    /** Parses `anthropic-messages` SSE stream (including thinking `signature_delta` & `redacted_thinking`). */
    fun parseAnthropicMessages(
        reader: BufferedReader,
        secrets: List<String> = emptyList(),
        emit: (LlmStreamEvent) -> Unit,
    ): LlmOutput {
        data class BlockAcc(
            val kind: String,
            val input: JsonObject? = null,
            val buf: StringBuilder = StringBuilder(),
            val sigBuf: StringBuilder = StringBuilder(),
            var redactedData: String? = null,
            var id: String = "",
            var name: String = "",
        )
        val blocks = linkedMapOf<Int, BlockAcc>()
        val emittedBlockEnds = hashSetOf<Int>()
        fun toBlock(acc: BlockAcc): AssistantBlock = when (acc.kind) {
            "thinking" -> AssistantBlock.Thinking(
                text = acc.buf.toString(),
                signature = acc.sigBuf.toString().takeIf { it.isNotEmpty() },
            )
            "redacted_thinking" -> AssistantBlock.Thinking(
                text = "",
                redacted = true,
                redactedData = acc.redactedData,
            )
            "tool_use" -> {
                val raw = acc.buf.toString().ifBlank { acc.input?.toString().orEmpty() }
                val err = validateJsonObjectError(raw)
                AssistantBlock.ToolCallRef(acc.id, acc.name, if (err == null) raw else "{}", err)
            }
            else -> AssistantBlock.Text(acc.buf.toString())
        }
        var inputTokens = 0
        var outputTokens = 0
        var cacheRead = 0
        var cacheWrite = 0
        var stopReason: String? = null
        var streamError: ModelError? = null

        SseParser.readEvents(reader) { ev ->
            val obj = runCatching { json.parseToJsonElement(ev.data) as? JsonObject }.getOrNull()
            if (obj == null) {
                streamError = ModelError("model.invalid_response", "Invalid JSON event in provider stream")
                return@readEvents false
            }
            val type = (obj["type"] as? JsonPrimitive)?.contentOrNull ?: ev.event.orEmpty()
            when (type) {
                "error" -> {
                    val errObj = obj["error"] as? JsonObject
                    val eType = (errObj?.get("type") as? JsonPrimitive)?.contentOrNull.orEmpty()
                    val msg = (errObj?.get("message") as? JsonPrimitive)?.contentOrNull ?: ev.data
                    val code = if (eType == "rate_limit_error") "model.rate_limited" else "model.server_error"
                    streamError = ModelError(code, messageFor(code), SecretRedactor.redact(msg, secrets).take(300))
                    return@readEvents false
                }
                "message_start" -> {
                    val u = (obj["message"] as? JsonObject)?.get("usage") as? JsonObject
                    if (u != null) {
                        inputTokens = (u["input_tokens"] as? JsonPrimitive)?.intOrNull ?: 0
                        cacheRead = (u["cache_read_input_tokens"] as? JsonPrimitive)?.intOrNull ?: 0
                        cacheWrite = (u["cache_creation_input_tokens"] as? JsonPrimitive)?.intOrNull ?: 0
                    }
                }
                "content_block_start" -> {
                    val idx = (obj["index"] as? JsonPrimitive)?.intOrNull ?: return@readEvents true
                    val cb = obj["content_block"] as? JsonObject ?: return@readEvents true
                    val kind = (cb["type"] as? JsonPrimitive)?.contentOrNull ?: "text"
                    val acc = BlockAcc(
                        kind = kind,
                        input = cb["input"] as? JsonObject,
                        redactedData = (cb["data"] as? JsonPrimitive)?.contentOrNull,
                        id = (cb["id"] as? JsonPrimitive)?.contentOrNull.orEmpty(),
                        name = (cb["name"] as? JsonPrimitive)?.contentOrNull.orEmpty(),
                    )
                    blocks[idx] = acc
                    if (kind == "tool_use") {
                        emit(LlmStreamEvent.ToolCallStart(idx, acc.id, acc.name))
                    } else if (kind == "redacted_thinking" && !acc.redactedData.isNullOrEmpty()) {
                        emittedBlockEnds.add(idx)
                        emit(LlmStreamEvent.BlockEnd(idx, toBlock(acc)))
                    }
                }
                "content_block_delta" -> {
                    val idx = (obj["index"] as? JsonPrimitive)?.intOrNull ?: return@readEvents true
                    val delta = obj["delta"] as? JsonObject ?: return@readEvents true
                    val acc = blocks.getOrPut(idx) { BlockAcc("text") }
                    when ((delta["type"] as? JsonPrimitive)?.contentOrNull) {
                        "thinking_delta" -> {
                            val t = (delta["thinking"] as? JsonPrimitive)?.contentOrNull.orEmpty()
                            if (t.isNotEmpty()) {
                                acc.buf.append(t)
                                emit(LlmStreamEvent.ThinkingDelta(idx, t))
                            }
                        }
                        "signature_delta" -> {
                            val s = (delta["signature"] as? JsonPrimitive)?.contentOrNull.orEmpty()
                            if (s.isNotEmpty()) acc.sigBuf.append(s)
                        }
                        "text_delta" -> {
                            val t = (delta["text"] as? JsonPrimitive)?.contentOrNull.orEmpty()
                            if (t.isNotEmpty()) {
                                acc.buf.append(t)
                                emit(LlmStreamEvent.TextDelta(idx, t))
                            }
                        }
                        "input_json_delta" -> {
                            val t = (delta["partial_json"] as? JsonPrimitive)?.contentOrNull.orEmpty()
                            if (t.isNotEmpty()) {
                                acc.buf.append(t)
                                emit(LlmStreamEvent.ToolCallDelta(idx, t))
                            }
                        }
                    }
                }
                "content_block_stop" -> {
                    val idx = (obj["index"] as? JsonPrimitive)?.intOrNull ?: return@readEvents true
                    val acc = blocks[idx] ?: return@readEvents true
                    if (emittedBlockEnds.add(idx)) {
                        emit(LlmStreamEvent.BlockEnd(idx, toBlock(acc)))
                    }
                }
                "message_delta" -> {
                    ((obj["delta"] as? JsonObject)?.get("stop_reason") as? JsonPrimitive)?.contentOrNull?.let { stopReason = it }
                    ((obj["usage"] as? JsonObject)?.get("output_tokens") as? JsonPrimitive)?.intOrNull?.let { outputTokens = it }
                }
            }
            true
        }

        val finalBlocks = blocks.toSortedMap().map { (idx, acc) ->
            val b = toBlock(acc)
            if (b is AssistantBlock.ToolCallRef && emittedBlockEnds.add(idx)) {
                emit(LlmStreamEvent.BlockEnd(idx, b))
            }
            b
        }
        val usage = if (inputTokens > 0 || outputTokens > 0) {
            ModelUsage(inputTokens, outputTokens, cacheRead, cacheWrite)
        } else null
        streamError?.let { return LlmOutput(finalBlocks, "failed", usage, it) }
        if (stopReason == "refusal") {
            return LlmOutput(finalBlocks, "failed", usage, ModelError("model.refused", "Provider refused to generate content"))
        }
        val outcome = when (stopReason) {
            "max_tokens", "model_context_window_exceeded", "pause_turn" -> "truncated"
            "end_turn", "tool_use", "stop_sequence" -> "completed"
            else -> return incompleteStream(finalBlocks, usage)
        }
        return LlmOutput(
            blocks = finalBlocks,
            outcome = outcome,
            usage = usage,
        )
    }

    /** Parses `google-generative-ai` (`streamGenerateContent?alt=sse`) stream. */
    fun parseGeminiSse(
        reader: BufferedReader,
        secrets: List<String> = emptyList(),
        emit: (LlmStreamEvent) -> Unit,
    ): LlmOutput {
        var thinkingIdx: Int? = null
        var textIdx: Int? = null
        var nextIdx = 0
        val thinkingBuf = StringBuilder()
        val textBuf = StringBuilder()
        val toolCalls = mutableListOf<Pair<Int, AssistantBlock.ToolCallRef>>()
        var finishReason: String? = null
        var usage: ModelUsage? = null
        var streamError: ModelError? = null

        SseParser.readEvents(reader) { ev ->
            val obj = runCatching { json.parseToJsonElement(ev.data) as? JsonObject }.getOrNull()
            if (obj == null) {
                streamError = ModelError("model.invalid_response", "Invalid JSON event in provider stream")
                return@readEvents false
            }
            (obj["error"] as? JsonObject)?.let { errObj ->
                val raw = (errObj["message"] as? JsonPrimitive)?.contentOrNull ?: errObj.toString()
                streamError = ModelError("model.server_error", "Provider stream error", SecretRedactor.redact(raw, secrets).take(300))
                return@readEvents false
            }
            (obj["usageMetadata"] as? JsonObject)?.let { u ->
                val rawPrompt = (u["promptTokenCount"] as? JsonPrimitive)?.intOrNull ?: 0
                val cached = (u["cachedContentTokenCount"] as? JsonPrimitive)?.intOrNull ?: 0
                val candidates = (u["candidatesTokenCount"] as? JsonPrimitive)?.intOrNull ?: 0
                val thoughts = (u["thoughtsTokenCount"] as? JsonPrimitive)?.intOrNull ?: 0
                usage = ModelUsage(
                    inputTokens = (rawPrompt - cached).coerceAtLeast(0),
                    outputTokens = (candidates + thoughts).coerceAtLeast(0),
                    cacheReadTokens = cached.coerceAtLeast(0),
                    reasoningTokens = thoughts.takeIf { it > 0 },
                )
            }
            val candidate = (obj["candidates"] as? JsonArray)?.firstOrNull() as? JsonObject ?: return@readEvents true
            (candidate["finishReason"] as? JsonPrimitive)?.contentOrNull?.let { finishReason = it }
            val parts = (candidate["content"] as? JsonObject)?.get("parts") as? JsonArray ?: return@readEvents true
            for (partEl in parts) {
                val p = partEl as? JsonObject ?: continue
                val text = (p["text"] as? JsonPrimitive)?.contentOrNull
                val isThought = (p["thought"] as? JsonPrimitive)?.booleanOrNull == true
                if (!text.isNullOrEmpty()) {
                    if (isThought) {
                        val idx = thinkingIdx ?: (nextIdx++).also { thinkingIdx = it }
                        thinkingBuf.append(text)
                        emit(LlmStreamEvent.ThinkingDelta(idx, text))
                    } else {
                        val idx = textIdx ?: (nextIdx++).also { textIdx = it }
                        textBuf.append(text)
                        emit(LlmStreamEvent.TextDelta(idx, text))
                    }
                }
                val fc = p["functionCall"] as? JsonObject
                if (fc != null) {
                    val name = (fc["name"] as? JsonPrimitive)?.contentOrNull.orEmpty()
                    val args = fc["args"] as? JsonObject
                    val thoughtSig = (p["thoughtSignature"] as? JsonPrimitive)?.contentOrNull
                    val id = (fc["id"] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotBlank() }
                        ?: "gcall_${UUID.randomUUID().toString().replace("-", "").take(10)}"
                    val idx = nextIdx++
                    val block = AssistantBlock.ToolCallRef(
                        id, name, args?.toString() ?: "{}",
                        argumentsError = if (args == null) "Missing or invalid function arguments" else null,
                        thoughtSignature = thoughtSig,
                    )
                    toolCalls.add(idx to block)
                    emit(LlmStreamEvent.ToolCallStart(idx, id, name))
                    emit(LlmStreamEvent.BlockEnd(idx, block))
                }
            }
            true
        }

        val ordered = sortedMapOf<Int, AssistantBlock>()
        thinkingIdx?.let { ordered[it] = AssistantBlock.Thinking(thinkingBuf.toString()) }
        textIdx?.let { ordered[it] = AssistantBlock.Text(textBuf.toString()) }
        for ((idx, block) in toolCalls) ordered[idx] = block
        val finalBlocks = ordered.values.toList()
        streamError?.let { return LlmOutput(finalBlocks, "failed", usage, it) }
        val outcome = when (finishReason) {
            "MAX_TOKENS" -> "truncated"
            "SAFETY", "RECITATION", "PROHIBITED_CONTENT", "BLOCKLIST" ->
                return LlmOutput(finalBlocks, "failed", usage, ModelError("model.refused", "Provider blocked response ($finishReason)"))
            "MALFORMED_FUNCTION_CALL" ->
                return LlmOutput(finalBlocks, "failed", usage, ModelError("model.unknown", "Model emitted malformed function call"))
            "STOP" -> "completed"
            else -> return incompleteStream(finalBlocks, usage)
        }
        return LlmOutput(blocks = finalBlocks, outcome = outcome, usage = usage)
    }

    fun validateJsonObjectError(raw: String): String? {
        val el: JsonElement = try {
            json.parseToJsonElement(raw)
        } catch (e: Exception) {
            return e.message ?: "Invalid JSON arguments"
        }
        return if (el is JsonObject) null else "Tool arguments must be a JSON object"
    }


    fun classifyHttpStatus(status: Int, body: String): String {
        val lower = body.lowercase()
        return when (status) {
            401, 403 -> "model.unauthorized"
            404 -> "model.not_found"
            429 -> if ("quota" in lower || "billing" in lower) "model.quota_exceeded" else "model.rate_limited"
            400, 413, 422 -> if ("context" in lower || "token" in lower && "limit" in lower) "model.context_overflow" else "model.invalid_request"
            in 500..599 -> "model.server_error"
            else -> "model.unknown"
        }
    }

    fun messageFor(code: String): String = when (code) {
        "model.unauthorized" -> "Provider rejected the credentials"
        "model.not_found" -> "Model or endpoint not found"
        "model.rate_limited" -> "Provider rate limit reached"
        "model.quota_exceeded" -> "Provider quota exhausted"
        "model.context_overflow" -> "Input exceeds the model context window"
        "model.invalid_request" -> "Provider rejected the request"
        "model.server_error" -> "Provider server error"
        else -> "Model request failed"
    }
}
