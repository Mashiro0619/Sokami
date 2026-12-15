package com.mashiro.sokami.localagent

import com.mashiro.sokami.core.AssistantBlock
import com.mashiro.sokami.core.ChatAttachment
import com.mashiro.sokami.core.ModelConfig
import com.mashiro.sokami.core.ModelError
import com.mashiro.sokami.core.ModelProviderConfig
import com.mashiro.sokami.core.ModelUsage
import com.mashiro.sokami.core.ReasoningLevel
import com.mashiro.sokami.core.RetryNotice
import kotlinx.serialization.json.JsonObject

data class ToolDeclaration(
    val name: String,
    val description: String,
    val parameters: JsonObject,
)

data class ToolResultImage(
    val mimeType: String,
    val base64Data: String,
    val originalWidth: Int? = null,
    val originalHeight: Int? = null,
    val scaledWidth: Int? = null,
    val scaledHeight: Int? = null,
)

sealed interface LlmMessage {
    data class User(
        val text: String,
        val attachments: List<ChatAttachment> = emptyList(),
        val startsTurn: Boolean = true,
    ) : LlmMessage
    data class Assistant(val blocks: List<AssistantBlock>) : LlmMessage
    data class ToolResult(
        val callId: String,
        val toolName: String,
        val text: String,
        val isError: Boolean,
        val images: List<ToolResultImage> = emptyList(),
    ) : LlmMessage
}

data class LlmRequest(
    val provider: ModelProviderConfig,
    val model: ModelConfig,
    val apiKey: String?,
    val systemPrompt: String,
    val messages: List<LlmMessage>,
    val tools: List<ToolDeclaration> = emptyList(),
    val reasoning: ReasoningLevel = ReasoningLevel.OFF,
    val maxOutputTokens: Int = model.maxOutputTokens,
    /**
     * Compatibility switch for Gemini proxies or older models that reject `inlineData` nested inside
     * `functionResponse.parts`: when `true`, tool-result images are appended as trailing `user` `inlineData` parts.
     */
    val geminiToolImagesInUserPart: Boolean = false,
)

data class LlmOutput(
    val blocks: List<AssistantBlock>,
    val outcome: String, // completed | truncated | interrupted | failed
    val usage: ModelUsage? = null,
    val error: ModelError? = null,
    val ttftMs: Long? = null,
    val tokensPerSecond: Double? = null,
)

/** One remote model entry discovered from a provider's `/models` or Ollama `/api/tags` endpoint. */
data class DiscoveredModel(
    val modelId: String,
    val displayName: String,
    val contextWindow: Int = 128_000,
    val maxOutputTokens: Int = 8_192,
    val reasoningLevels: List<ReasoningLevel> = emptyList(),
)

data class DiagnosticCheck(
    val passed: Boolean,
    val latencyMs: Long = 0L,
    val detail: String = "",
)

data class ProviderDiagnosticReport(
    val connection: DiagnosticCheck,
    val streaming: DiagnosticCheck,
    val toolCalling: DiagnosticCheck,
) {
    val allPassed: Boolean get() = connection.passed && streaming.passed && toolCalling.passed
}

sealed interface LlmStreamEvent {
    data class TextDelta(val index: Int, val text: String) : LlmStreamEvent
    data class ThinkingDelta(val index: Int, val text: String) : LlmStreamEvent
    data class ToolCallStart(val index: Int, val id: String, val name: String) : LlmStreamEvent
    data class ToolCallDelta(val index: Int, val delta: String) : LlmStreamEvent
    data class BlockEnd(val index: Int, val block: AssistantBlock) : LlmStreamEvent
    data class Retrying(val notice: RetryNotice) : LlmStreamEvent
    data class End(val output: LlmOutput) : LlmStreamEvent
}

