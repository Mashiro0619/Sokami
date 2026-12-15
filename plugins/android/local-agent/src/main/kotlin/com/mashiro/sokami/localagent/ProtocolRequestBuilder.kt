package com.mashiro.sokami.localagent

import com.mashiro.sokami.core.AssistantBlock
import com.mashiro.sokami.core.AuthMode
import com.mashiro.sokami.core.ChatAttachment
import com.mashiro.sokami.core.MODEL_ATTACHMENT_TEXT_BYTES
import com.mashiro.sokami.core.modelText
import com.mashiro.sokami.core.ModelProtocol
import com.mashiro.sokami.core.ReasoningLevel
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.Request
import java.net.URLEncoder
import java.security.MessageDigest

/** Request URL, header, and JSON body builders across all 4 Sokami model protocols. */
internal class ProtocolRequestBuilder(
    private val json: Json,
) {
    private fun isSafeHeaderValue(value: String): Boolean =
        value.none { ch -> ch == '\r' || ch == '\n' || ch.code < 0x20 || ch.code >= 0x7F }

    private fun isSafeHeaderName(name: String): Boolean =
        name.isNotEmpty() && name.none { ch -> ch.code <= 0x20 || ch.code >= 0x7F || ch == ':' }

    internal fun buildEndpointUrl(
        protocol: ModelProtocol,
        baseUrl: String,
        fullUrl: Boolean,
        modelId: String,
    ): String {
        val trimmed = baseUrl.trim()
        if (fullUrl) return trimmed
        val root = trimmed.trimEnd('/')
        return when (protocol) {
            ModelProtocol.OPENAI_COMPLETIONS -> "$root/chat/completions"
            ModelProtocol.OPENAI_RESPONSES -> "$root/responses"
            ModelProtocol.ANTHROPIC_MESSAGES -> {
                if (root.endsWith("/v1", ignoreCase = true)) "$root/messages" else "$root/v1/messages"
            }
            ModelProtocol.GOOGLE_GENERATIVE_AI -> {
                val cleanModel = modelId.trim().removePrefix("models/")
                val encodedModel = URLEncoder.encode(cleanModel, "UTF-8").replace("+", "%20")
                val prefix = if (root.endsWith("/v1beta", ignoreCase = true) || root.endsWith("/v1", ignoreCase = true)) {
                    root
                } else {
                    "$root/v1beta"
                }
                "$prefix/models/$encodedModel:streamGenerateContent?alt=sse"
            }
        }
    }

    fun applyAuthHeaders(
        rb: Request.Builder,
        protocol: ModelProtocol,
        authMode: AuthMode,
        apiKey: String?,
        customHeaders: Map<String, String>,
    ) {
        if (protocol == ModelProtocol.ANTHROPIC_MESSAGES) {
            rb.header("anthropic-version", "2023-06-01")
        }
        val key = apiKey?.trim().orEmpty()
        if (key.isNotEmpty()) {
            require(isSafeHeaderValue(key)) { "API key contains illegal control or non-ASCII characters" }
            when {
                authMode == AuthMode.BEARER -> rb.header("Authorization", "Bearer $key")
                protocol == ModelProtocol.ANTHROPIC_MESSAGES -> rb.header("x-api-key", key)
                protocol == ModelProtocol.GOOGLE_GENERATIVE_AI -> rb.header("x-goog-api-key", key)
                else -> rb.header("Authorization", "Bearer $key")
            }
        }
        for ((k, v) in customHeaders) {
            val ck = k.trim()
            val cv = v.trim()
            if (isSafeHeaderName(ck) && isSafeHeaderValue(cv)) {
                rb.header(ck, cv)
            }
        }
    }

    internal fun buildRequestBody(protocol: ModelProtocol, req: LlmRequest): JsonObject = when (protocol) {
        ModelProtocol.OPENAI_COMPLETIONS -> buildOpenAiCompletionsBody(req)
        ModelProtocol.OPENAI_RESPONSES -> buildOpenAiResponsesBody(req)
        ModelProtocol.ANTHROPIC_MESSAGES -> buildAnthropicBody(req)
        ModelProtocol.GOOGLE_GENERATIVE_AI -> buildGeminiBody(req)
    }

    private fun buildOpenAiCompletionsBody(req: LlmRequest): JsonObject = buildJsonObject {
        put("model", req.model.modelId)
        put("stream", true)
        put("stream_options", buildJsonObject { put("include_usage", true) })
        if (req.reasoning != ReasoningLevel.OFF) {
            put("max_completion_tokens", req.maxOutputTokens)
            put("reasoning_effort", mapOpenAiReasoning(req.reasoning))
        } else {
            put("max_tokens", req.maxOutputTokens)
        }
        put(
            "messages",
            buildJsonArray {
                if (req.systemPrompt.isNotBlank()) {
                    add(buildJsonObject { put("role", "system"); put("content", req.systemPrompt) })
                }
                var idx = 0
                while (idx < req.messages.size) {
                    when (val msg = req.messages[idx]) {
                        is LlmMessage.User -> add(
                            buildJsonObject {
                                put("role", "user")
                                if (msg.attachments.isEmpty()) {
                                    put("content", msg.text)
                                } else {
                                    put(
                                        "content",
                                        buildJsonArray {
                                            if (msg.text.isNotEmpty()) {
                                                add(buildJsonObject { put("type", "text"); put("text", msg.text) })
                                            }
                                            for (att in msg.attachments) {
                                                if (att.isImage) {
                                                    add(
                                                        buildJsonObject {
                                                            put("type", "image_url")
                                                            put(
                                                                "image_url",
                                                                buildJsonObject {
                                                                    put("url", "data:${att.mimeType};base64,${att.base64Data}")
                                                                },
                                                            )
                                                        },
                                                    )
                                                } else {
                                                    add(
                                                        buildJsonObject {
                                                            put("type", "text")
                                                            put("text", formatNonImageAttachment(att))
                                                        },
                                                    )
                                                }
                                            }
                                        },
                                    )
                                }
                            },
                        )
                        is LlmMessage.Assistant -> {
                            val text = msg.blocks.filterIsInstance<AssistantBlock.Text>().joinToString("") { it.text }
                            val thinking = msg.blocks.filterIsInstance<AssistantBlock.Thinking>()
                                .filter { !it.redacted && it.text.isNotEmpty() }
                                .joinToString("") { it.text }
                            val calls = msg.blocks.filterIsInstance<AssistantBlock.ToolCallRef>()
                            val isDeepSeek = req.model.modelId.contains("deepseek", ignoreCase = true) ||
                                req.provider.baseUrl.contains("deepseek", ignoreCase = true)
                            add(
                                buildJsonObject {
                                    put("role", "assistant")
                                    if (text.isNotEmpty() || calls.isEmpty()) put("content", text)
                                    // F-P1-71: Replay DeepSeek/reasoning_content on openai-completions tool loops.
                                    if (thinking.isNotEmpty() && (calls.isNotEmpty() || isDeepSeek)) {
                                        put("reasoning_content", thinking)
                                    }
                                    if (calls.isNotEmpty()) {
                                        put(
                                            "tool_calls",
                                            buildJsonArray {
                                                for (c in calls) {
                                                    add(
                                                        buildJsonObject {
                                                            put("id", c.id)
                                                            put("type", "function")
                                                            put(
                                                                "function",
                                                                buildJsonObject {
                                                                    put("name", c.name)
                                                                    put("arguments", c.argumentsJson)
                                                                },
                                                            )
                                                        },
                                                    )
                                                }
                                            },
                                        )
                                    }
                                },
                            )
                        }
                        is LlmMessage.ToolResult -> {
                            // Emit all consecutive `tool` messages before any synthetic `user` image message so
                            // parallel tool calls never get split by an intervening user turn.
                            val pendingImages = mutableListOf<ToolResultImage>()
                            var j = idx
                            while (j < req.messages.size && req.messages[j] is LlmMessage.ToolResult) {
                                val tr = req.messages[j] as LlmMessage.ToolResult
                                val contentText = if (tr.text.isNotEmpty()) {
                                    tr.text
                                } else if (tr.images.isNotEmpty()) {
                                    "(see attached image)"
                                } else {
                                    ""
                                }
                                add(
                                    buildJsonObject {
                                        put("role", "tool")
                                        put("tool_call_id", tr.callId)
                                        put("content", contentText)
                                    },
                                )
                                pendingImages.addAll(tr.images)
                                j++
                            }
                            if (pendingImages.isNotEmpty()) {
                                add(
                                    buildJsonObject {
                                        put("role", "user")
                                        put(
                                            "content",
                                            buildJsonArray {
                                                add(
                                                    buildJsonObject {
                                                        put("type", "text")
                                                        put("text", "Attached image(s) from tool result:")
                                                    },
                                                )
                                                for (img in pendingImages) {
                                                    add(
                                                        buildJsonObject {
                                                            put("type", "image_url")
                                                            put(
                                                                "image_url",
                                                                buildJsonObject {
                                                                    put("url", "data:${img.mimeType};base64,${img.base64Data}")
                                                                },
                                                            )
                                                        },
                                                    )
                                                }
                                            },
                                        )
                                    },
                                )
                            }
                            idx = j - 1
                        }
                    }
                    idx++
                }
            },
        )
        if (req.tools.isNotEmpty()) {
            put(
                "tools",
                buildJsonArray {
                    for (t in req.tools) {
                        add(
                            buildJsonObject {
                                put("type", "function")
                                put(
                                    "function",
                                    buildJsonObject {
                                        put("name", t.name)
                                        put("description", t.description)
                                        put("parameters", t.parameters)
                                    },
                                )
                            },
                        )
                    }
                },
            )
        }
    }

    private fun buildOpenAiResponsesBody(req: LlmRequest): JsonObject = buildJsonObject {
        put("model", req.model.modelId)
        put("stream", true)
        put("max_output_tokens", req.maxOutputTokens)
        if (req.systemPrompt.isNotBlank()) put("instructions", req.systemPrompt)
        if (req.reasoning != ReasoningLevel.OFF) {
            put("reasoning", buildJsonObject { put("effort", mapOpenAiReasoning(req.reasoning)); put("summary", "auto") })
        }
        put(
            "input",
            buildJsonArray {
                for (msg in req.messages) {
                    when (msg) {
                        is LlmMessage.User -> add(
                            buildJsonObject {
                                put("type", "message")
                                put("role", "user")
                                if (msg.attachments.isEmpty()) {
                                    put("content", msg.text)
                                } else {
                                    put(
                                        "content",
                                        buildJsonArray {
                                            if (msg.text.isNotEmpty()) {
                                                add(buildJsonObject { put("type", "input_text"); put("text", msg.text) })
                                            }
                                            for (att in msg.attachments) {
                                                if (att.isImage) {
                                                    add(
                                                        buildJsonObject {
                                                            put("type", "input_image")
                                                            put("image_url", "data:${att.mimeType};base64,${att.base64Data}")
                                                        },
                                                    )
                                                } else {
                                                    add(
                                                        buildJsonObject {
                                                            put("type", "input_text")
                                                            put("text", formatNonImageAttachment(att))
                                                        },
                                                    )
                                                }
                                            }
                                        },
                                    )
                                }
                            },
                        )
                        is LlmMessage.Assistant -> {
                            val text = msg.blocks.filterIsInstance<AssistantBlock.Text>().joinToString("") { it.text }
                            if (text.isNotEmpty()) {
                                add(
                                    buildJsonObject {
                                        put("type", "message")
                                        put("role", "assistant")
                                        put("content", text)
                                    },
                                )
                            }
                            for (c in msg.blocks.filterIsInstance<AssistantBlock.ToolCallRef>()) {
                                add(
                                    buildJsonObject {
                                        put("type", "function_call")
                                        put("call_id", c.id)
                                        put("name", c.name)
                                        put("arguments", c.argumentsJson)
                                    },
                                )
                            }
                        }
                        is LlmMessage.ToolResult -> add(
                            buildJsonObject {
                                put("type", "function_call_output")
                                put("call_id", msg.callId)
                                if (msg.images.isEmpty()) {
                                    put("output", msg.text)
                                } else {
                                    put(
                                        "output",
                                        buildJsonArray {
                                            if (msg.text.isNotEmpty()) {
                                                add(buildJsonObject { put("type", "input_text"); put("text", msg.text) })
                                            }
                                            for (img in msg.images) {
                                                add(
                                                    buildJsonObject {
                                                        put("type", "input_image")
                                                        put("detail", "auto")
                                                        put("image_url", "data:${img.mimeType};base64,${img.base64Data}")
                                                    },
                                                )
                                            }
                                        },
                                    )
                                }
                            },
                        )
                    }
                }
            },
        )
        if (req.tools.isNotEmpty()) {
            put(
                "tools",
                buildJsonArray {
                    for (t in req.tools) {
                        add(
                            buildJsonObject {
                                put("type", "function")
                                put("name", t.name)
                                put("description", t.description)
                                put("parameters", t.parameters)
                            },
                        )
                    }
                },
            )
        }
    }

    /**
     * Computes a deterministic SHA-256 fingerprint binding an Anthropic `thinking` signature to the exact
     * provider endpoint, model ID, system prompt, and preceding conversation prefix (F-P1-71).
     */
    internal fun computeAnthropicReplayFingerprint(req: LlmRequest, prefixMessageCount: Int): String {
        val md = MessageDigest.getInstance("SHA-256")
        fun feed(s: String) {
            val bytes = s.toByteArray(Charsets.UTF_8)
            md.update(bytes.size.toString().toByteArray(Charsets.UTF_8))
            md.update(':'.code.toByte())
            md.update(bytes)
            md.update('\n'.code.toByte())
        }
        feed(req.provider.baseUrl.trim().trimEnd('/').lowercase())
        feed(req.model.modelId.trim())
        feed(req.systemPrompt)
        val count = prefixMessageCount.coerceIn(0, req.messages.size)
        for (i in 0 until count) {
            when (val m = req.messages[i]) {
                is LlmMessage.User -> {
                    feed("U:${m.text}")
                    for (att in m.attachments) feed("A:${att.filename}:${att.mimeType}:${att.sizeBytes}")
                }
                is LlmMessage.Assistant -> {
                    feed("M:")
                    for (b in m.blocks) {
                        when (b) {
                            is AssistantBlock.Text -> feed("T:${b.text}")
                            is AssistantBlock.Thinking -> feed("H:${b.redacted}:${b.text.length}")
                            is AssistantBlock.ToolCallRef -> feed("C:${b.id}:${b.name}:${b.argumentsJson}")
                        }
                    }
                }
                is LlmMessage.ToolResult -> {
                    feed("R:${m.callId}:${m.toolName}:${m.isError}:${m.text}:${m.images.size}")
                }
            }
        }
        return md.digest().joinToString("") { "%02x".format(it) }
    }

    private fun withEphemeralCacheControl(obj: JsonObject): JsonObject = buildJsonObject {
        for ((k, v) in obj) put(k, v)
        put("cache_control", buildJsonObject { put("type", "ephemeral") })
    }

    private fun buildAnthropicBody(req: LlmRequest): JsonObject = buildJsonObject {
        put("model", req.model.modelId)
        put("stream", true)
        put("max_tokens", req.maxOutputTokens)
        if (req.systemPrompt.isNotBlank()) {
            // F-P1-71: Explicit Anthropic ephemeral prompt cache breakpoint on static system prompt.
            put(
                "system",
                buildJsonArray {
                    add(
                        buildJsonObject {
                            put("type", "text")
                            put("text", req.systemPrompt)
                            put("cache_control", buildJsonObject { put("type", "ephemeral") })
                        },
                    )
                },
            )
        }
        if (req.reasoning != ReasoningLevel.OFF && req.maxOutputTokens > 1280) {
            val desired = when (req.reasoning) {
                ReasoningLevel.MINIMAL -> 1024
                ReasoningLevel.LOW -> 2048
                ReasoningLevel.MEDIUM -> 4096
                ReasoningLevel.HIGH -> 8192
                ReasoningLevel.XHIGH, ReasoningLevel.MAX -> 16384
                ReasoningLevel.OFF -> 0
            }
            // Reserve minimum answer output tokens above thinking budget so `HIGH`/`MAX` never leaves 1 token (P1-32).
            val reserve = (req.maxOutputTokens / 4).coerceIn(256, 2048)
            val maxBudget = req.maxOutputTokens - reserve
            if (maxBudget >= 1024) {
                val budget = desired.coerceIn(1024, maxBudget)
                put("thinking", buildJsonObject { put("type", "enabled"); put("budget_tokens", budget) })
            }
        }
        val mergedAnthropic = mutableListOf<Pair<String, MutableList<JsonObject>>>()
        fun appendAnthropicTurn(role: String, parts: List<JsonObject>) {
            if (parts.isEmpty()) return
            val last = mergedAnthropic.lastOrNull()
            if (last != null && last.first == role) {
                last.second.addAll(parts)
            } else {
                mergedAnthropic.add(role to parts.toMutableList())
            }
        }
        for ((msgIdx, cur) in req.messages.withIndex()) {
            when (cur) {
                is LlmMessage.Assistant -> {
                    val expectedFp = computeAnthropicReplayFingerprint(req, msgIdx)
                    val contentParts = mutableListOf<JsonObject>()
                    for (b in cur.blocks) {
                        when (b) {
                            is AssistantBlock.Thinking -> {
                                // F-P1-71: Replay thinking signatures ONLY when prefixFingerprint matches AND text was not truncated.
                                val fpMatches = !b.replayFingerprint.isNullOrEmpty() && b.replayFingerprint == expectedFp
                                val notTruncated = !b.text.endsWith(LOCAL_STORAGE_TRUNCATION_SUFFIX)
                                if (fpMatches && b.redacted && !b.redactedData.isNullOrEmpty()) {
                                    contentParts.add(buildJsonObject { put("type", "redacted_thinking"); put("data", b.redactedData) })
                                } else if (fpMatches && notTruncated && !b.signature.isNullOrEmpty()) {
                                    contentParts.add(buildJsonObject { put("type", "thinking"); put("thinking", b.text); put("signature", b.signature) })
                                }
                            }
                            is AssistantBlock.Text -> if (b.text.isNotEmpty()) {
                                contentParts.add(buildJsonObject { put("type", "text"); put("text", b.text) })
                            }
                            is AssistantBlock.ToolCallRef -> contentParts.add(
                                buildJsonObject {
                                    put("type", "tool_use")
                                    put("id", sanitizeToolCallId(b.id))
                                    put("name", b.name)
                                    put("input", parseJsonObjectOrEmpty(b.argumentsJson))
                                },
                            )
                        }
                    }
                    appendAnthropicTurn("assistant", contentParts)
                }
                is LlmMessage.User -> appendAnthropicTurn(
                    "user",
                    buildList {
                        for (att in cur.attachments) {
                            if (att.isImage) {
                                add(
                                    buildJsonObject {
                                        put("type", "image")
                                        put(
                                            "source",
                                            buildJsonObject {
                                                put("type", "base64")
                                                put("media_type", att.mimeType)
                                                put("data", att.base64Data)
                                            },
                                        )
                                    },
                                )
                            } else {
                                add(
                                    buildJsonObject {
                                        put("type", "text")
                                        put("text", formatNonImageAttachment(att))
                                    },
                                )
                            }
                        }
                        if (cur.text.isNotEmpty() || cur.attachments.isEmpty()) {
                            add(buildJsonObject { put("type", "text"); put("text", cur.text) })
                        }
                    },
                )
                is LlmMessage.ToolResult -> appendAnthropicTurn(
                    "user",
                    listOf(
                        buildJsonObject {
                            put("type", "tool_result")
                            put("tool_use_id", sanitizeToolCallId(cur.callId))
                            if (cur.images.isEmpty()) {
                                put("content", cur.text)
                            } else {
                                put(
                                    "content",
                                    buildJsonArray {
                                        if (cur.text.isNotEmpty()) {
                                            add(buildJsonObject { put("type", "text"); put("text", cur.text) })
                                        }
                                        for (img in cur.images) {
                                            add(
                                                buildJsonObject {
                                                    put("type", "image")
                                                    put(
                                                        "source",
                                                        buildJsonObject {
                                                            put("type", "base64")
                                                            put("media_type", img.mimeType)
                                                            put("data", img.base64Data)
                                                        },
                                                    )
                                                },
                                            )
                                        }
                                    },
                                )
                            }
                            if (cur.isError) put("is_error", true)
                        },
                    ),
                )
            }
        }
        // F-P1-71: Place ephemeral prompt cache breakpoint on the penultimate message's last cacheable content block.
        if (mergedAnthropic.size >= 2) {
            val targetParts = mergedAnthropic[mergedAnthropic.lastIndex - 1].second
            val cacheIdx = targetParts.indexOfLast { part ->
                val typeStr = (part["type"] as? JsonPrimitive)?.content
                typeStr != "thinking" && typeStr != "redacted_thinking"
            }
            if (cacheIdx >= 0) {
                targetParts[cacheIdx] = withEphemeralCacheControl(targetParts[cacheIdx])
            }
        }
        put(
            "messages",
            buildJsonArray {
                for ((role, parts) in mergedAnthropic) {
                    add(
                        buildJsonObject {
                            put("role", role)
                            put("content", buildJsonArray { parts.forEach(::add) })
                        },
                    )
                }
            },
        )
        if (req.tools.isNotEmpty()) {
            put(
                "tools",
                buildJsonArray {
                    for ((idx, t) in req.tools.withIndex()) {
                        add(
                            buildJsonObject {
                                put("name", t.name)
                                put("description", t.description)
                                put("input_schema", t.parameters)
                                if (idx == req.tools.lastIndex) {
                                    put("cache_control", buildJsonObject { put("type", "ephemeral") })
                                }
                            },
                        )
                    }
                },
            )
        }
    }

    private fun buildGeminiBody(req: LlmRequest): JsonObject = buildJsonObject {
        if (req.systemPrompt.isNotBlank()) {
            put(
                "systemInstruction",
                buildJsonObject {
                    put("parts", buildJsonArray { add(buildJsonObject { put("text", req.systemPrompt) }) })
                },
            )
        }
        put(
            "generationConfig",
            buildJsonObject {
                put("maxOutputTokens", req.maxOutputTokens)
                if (req.reasoning != ReasoningLevel.OFF && req.maxOutputTokens > 512) {
                    val desired = when (req.reasoning) {
                        ReasoningLevel.MINIMAL -> 512
                        ReasoningLevel.LOW -> 2048
                        ReasoningLevel.MEDIUM -> 4096
                        ReasoningLevel.HIGH -> 8192
                        ReasoningLevel.XHIGH, ReasoningLevel.MAX -> 16384
                        ReasoningLevel.OFF -> 0
                    }
                    // Clamp Gemini `thinkingBudget` strictly below `maxOutputTokens` leaving output room (P1-32).
                    val reserve = (req.maxOutputTokens / 4).coerceIn(256, 2048)
                    val maxBudget = (req.maxOutputTokens - reserve).coerceAtLeast(256)
                    val budget = desired.coerceAtMost(maxBudget)
                    put("thinkingConfig", buildJsonObject { put("thinkingBudget", budget); put("includeThoughts", true) })
                }
            },
        )
        val mergedGemini = mutableListOf<Pair<String, MutableList<JsonObject>>>()
        fun appendGeminiTurn(role: String, parts: List<JsonObject>) {
            if (parts.isEmpty()) return
            val last = mergedGemini.lastOrNull()
            if (last != null && last.first == role) {
                last.second.addAll(parts)
            } else {
                mergedGemini.add(role to parts.toMutableList())
            }
        }
        for (cur in req.messages) {
            when (cur) {
                is LlmMessage.Assistant -> {
                    val parts = mutableListOf<JsonObject>()
                    for (b in cur.blocks) {
                        when (b) {
                            is AssistantBlock.Text -> if (b.text.isNotEmpty()) {
                                parts.add(buildJsonObject { put("text", b.text) })
                            }
                            is AssistantBlock.ToolCallRef -> parts.add(
                                buildJsonObject {
                                    put(
                                        "functionCall",
                                        buildJsonObject {
                                            if (b.id.isNotBlank()) put("id", b.id)
                                            put("name", b.name)
                                            put("args", parseJsonObjectOrEmpty(b.argumentsJson))
                                        },
                                    )
                                    if (!b.thoughtSignature.isNullOrEmpty()) {
                                        put("thoughtSignature", b.thoughtSignature)
                                    }
                                },
                            )
                            is AssistantBlock.Thinking -> Unit
                        }
                    }
                    appendGeminiTurn("model", parts)
                }
                is LlmMessage.User -> appendGeminiTurn(
                    "user",
                    buildList {
                        for (att in cur.attachments) {
                            if (att.isImage) {
                                add(
                                    buildJsonObject {
                                        put(
                                            "inlineData",
                                            buildJsonObject {
                                                put("mimeType", att.mimeType)
                                                put("data", att.base64Data)
                                            },
                                        )
                                    },
                                )
                            } else {
                                add(
                                    buildJsonObject {
                                        put("text", formatNonImageAttachment(att))
                                    },
                                )
                            }
                        }
                        if (cur.text.isNotEmpty() || cur.attachments.isEmpty()) {
                            add(buildJsonObject { put("text", cur.text) })
                        }
                    },
                )
                is LlmMessage.ToolResult -> {
                    val imageParts = cur.images.map { img ->
                        buildJsonObject {
                            put(
                                "inlineData",
                                buildJsonObject {
                                    put("mimeType", img.mimeType)
                                    put("data", img.base64Data)
                                },
                            )
                        }
                    }
                    val responseText = if (cur.text.isNotEmpty()) {
                        cur.text
                    } else if (imageParts.isNotEmpty()) {
                        "(see attached image)"
                    } else {
                        ""
                    }
                    val fnResponsePart = buildJsonObject {
                        put(
                            "functionResponse",
                            buildJsonObject {
                                if (cur.callId.isNotBlank()) put("id", cur.callId)
                                put("name", cur.toolName)
                                put("response", buildJsonObject { put("output", responseText); put("isError", cur.isError) })
                                if (imageParts.isNotEmpty() && !req.geminiToolImagesInUserPart) {
                                    put("parts", buildJsonArray { imageParts.forEach(::add) })
                                }
                            },
                        )
                    }
                    if (imageParts.isNotEmpty() && req.geminiToolImagesInUserPart) {
                        appendGeminiTurn(
                            "user",
                            buildList {
                                add(fnResponsePart)
                                add(buildJsonObject { put("text", "Tool result image:") })
                                addAll(imageParts)
                            },
                        )
                    } else {
                        appendGeminiTurn("user", listOf(fnResponsePart))
                    }
                }
            }
        }
        put(
            "contents",
            buildJsonArray {
                for ((role, parts) in mergedGemini) {
                    add(buildJsonObject { put("role", role); put("parts", buildJsonArray { parts.forEach(::add) }) })
                }
            },
        )
        if (req.tools.isNotEmpty()) {
            put(
                "tools",
                buildJsonArray {
                    add(
                        buildJsonObject {
                            put(
                                "functionDeclarations",
                                buildJsonArray {
                                    for (t in req.tools) {
                                        add(
                                            buildJsonObject {
                                                put("name", t.name)
                                                put("description", t.description)
                                                put("parameters", sanitizeGeminiSchema(t.parameters))
                                            },
                                        )
                                    }
                                },
                            )
                        },
                    )
                },
            )
        }
    }

    internal fun formatNonImageAttachment(att: ChatAttachment): String {
        val placeholder = "[Attachment: ${att.filename} (${att.mimeType}, ${att.sizeBytes} B)]"
        val prefix = att.modelText() ?: return placeholder
        val body = prefix.text
            .replace(ATTACHED_FILE_CLOSE_TAG_REGEX) { "<\\/attached_file>" }
        val safeName = att.filename.replace(Regex("""[\r\n"<>]"""), "_").take(200)
        val safeMime = att.mimeType.replace(Regex("""[\r\n"<>]"""), "").take(80)
        val suffix = if (prefix.truncated) "\n… (truncated at ${MODEL_ATTACHMENT_TEXT_BYTES / 1024} KiB)" else ""
        return "<attached_file name=\"$safeName\" mimeType=\"$safeMime\" sizeBytes=\"${att.sizeBytes}\">\n$body$suffix\n</attached_file>"
    }

    private fun parseJsonObjectOrEmpty(raw: String): JsonObject =
        runCatching { json.parseToJsonElement(raw) as? JsonObject }.getOrNull() ?: buildJsonObject {}


    private fun mapOpenAiReasoning(level: ReasoningLevel): String = when (level) {
        ReasoningLevel.MINIMAL -> "minimal"
        ReasoningLevel.LOW -> "low"
        ReasoningLevel.MEDIUM -> "medium"
        ReasoningLevel.HIGH -> "high"
        ReasoningLevel.XHIGH, ReasoningLevel.MAX -> "high"
        ReasoningLevel.OFF -> "none"
    }


    private fun sanitizeToolCallId(raw: String): String {
        val cleaned = raw.replace(INVALID_TOOL_ID_REGEX, "_").take(64)
        return cleaned.ifEmpty { "call_anon" }
    }

    /** Recursively removes JSON Schema keywords rejected by Gemini `functionDeclarations.parameters` without stripping user parameter names under `properties` (F-P2-27). */
    internal fun sanitizeGeminiSchema(element: JsonElement, insidePropertiesMap: Boolean = false): JsonElement = when (element) {
        is JsonObject -> buildJsonObject {
            for ((k, v) in element) {
                if (!insidePropertiesMap && k in GEMINI_UNSUPPORTED_SCHEMA_KEYS) continue
                val childInsideProperties = !insidePropertiesMap && k == "properties"
                put(k, sanitizeGeminiSchema(v, insidePropertiesMap = childInsideProperties))
            }
        }
        is JsonArray -> buildJsonArray {
            for (item in element) add(sanitizeGeminiSchema(item, insidePropertiesMap = false))
        }
        else -> element
    }


    companion object {
        private val INVALID_TOOL_ID_REGEX = Regex("""[^A-Za-z0-9_-]""")
        private val ATTACHED_FILE_CLOSE_TAG_REGEX = Regex("""</\s*attached_file\s*>""", RegexOption.IGNORE_CASE)
        private val GEMINI_UNSUPPORTED_SCHEMA_KEYS = setOf(
            "\$schema",
            "\$id",
            "\$defs",
            "definitions",
            "additionalProperties",
            "patternProperties",
            "exclusiveMinimum",
            "exclusiveMaximum",
            "minProperties",
            "maxProperties",
        )
    }
}
