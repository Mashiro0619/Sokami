package com.mashiro.sokami.core

/** Built-in mainstream LLM provider presets for zero-friction on-device onboarding. */
data class ProviderPresetModel(
    val modelId: String,
    val name: String,
    val contextWindow: Int = 128_000,
    val maxOutputTokens: Int = 16_384,
    val reasoningLevels: List<ReasoningLevel> = emptyList(),
)

data class ProviderPreset(
    val id: String,
    val name: String,
    val protocol: ModelProtocol,
    val baseUrl: String,
    val keysUrl: String,
    val requiresApiKey: Boolean = true,
    val models: List<ProviderPresetModel>,
)

object ProviderPresets {
    val ALL: List<ProviderPreset> = listOf(
        ProviderPreset(
            id = "openai",
            name = "OpenAI",
            protocol = ModelProtocol.OPENAI_RESPONSES,
            baseUrl = "https://api.openai.com/v1",
            keysUrl = "https://platform.openai.com/api-keys",
            models = listOf(
                ProviderPresetModel(
                    modelId = "gpt-5.2",
                    name = "GPT-5.2",
                    contextWindow = 400_000,
                    maxOutputTokens = 32_768,
                    reasoningLevels = listOf(ReasoningLevel.LOW, ReasoningLevel.MEDIUM, ReasoningLevel.HIGH, ReasoningLevel.XHIGH),
                ),
                ProviderPresetModel(
                    modelId = "gpt-4.1",
                    name = "GPT-4.1",
                    contextWindow = 1_000_000,
                    maxOutputTokens = 32_768,
                ),
                ProviderPresetModel(
                    modelId = "o4-mini",
                    name = "o4-mini",
                    contextWindow = 200_000,
                    maxOutputTokens = 32_768,
                    reasoningLevels = listOf(ReasoningLevel.LOW, ReasoningLevel.MEDIUM, ReasoningLevel.HIGH),
                ),
            ),
        ),
        ProviderPreset(
            id = "anthropic",
            name = "Anthropic",
            protocol = ModelProtocol.ANTHROPIC_MESSAGES,
            baseUrl = "https://api.anthropic.com",
            keysUrl = "https://console.anthropic.com/settings/keys",
            models = listOf(
                ProviderPresetModel(
                    modelId = "claude-sonnet-4-6",
                    name = "Claude Sonnet 4.6",
                    contextWindow = 200_000,
                    maxOutputTokens = 64_000,
                    reasoningLevels = listOf(ReasoningLevel.LOW, ReasoningLevel.MEDIUM, ReasoningLevel.HIGH, ReasoningLevel.MAX),
                ),
                ProviderPresetModel(
                    modelId = "claude-opus-4-6",
                    name = "Claude Opus 4.6",
                    contextWindow = 200_000,
                    maxOutputTokens = 64_000,
                    reasoningLevels = listOf(ReasoningLevel.LOW, ReasoningLevel.MEDIUM, ReasoningLevel.HIGH, ReasoningLevel.MAX),
                ),
                ProviderPresetModel(
                    modelId = "claude-haiku-4-5",
                    name = "Claude Haiku 4.5",
                    contextWindow = 200_000,
                    maxOutputTokens = 16_384,
                    reasoningLevels = listOf(ReasoningLevel.LOW, ReasoningLevel.MEDIUM),
                ),
            ),
        ),
        ProviderPreset(
            id = "gemini",
            name = "Google Gemini",
            protocol = ModelProtocol.GOOGLE_GENERATIVE_AI,
            baseUrl = "https://generativelanguage.googleapis.com/v1beta",
            keysUrl = "https://aistudio.google.com/apikey",
            models = listOf(
                ProviderPresetModel(
                    modelId = "gemini-2.5-pro",
                    name = "Gemini 2.5 Pro",
                    contextWindow = 1_000_000,
                    maxOutputTokens = 65_536,
                    reasoningLevels = listOf(ReasoningLevel.LOW, ReasoningLevel.MEDIUM, ReasoningLevel.HIGH),
                ),
                ProviderPresetModel(
                    modelId = "gemini-2.5-flash",
                    name = "Gemini 2.5 Flash",
                    contextWindow = 1_000_000,
                    maxOutputTokens = 65_536,
                    reasoningLevels = listOf(ReasoningLevel.MINIMAL, ReasoningLevel.LOW, ReasoningLevel.MEDIUM, ReasoningLevel.HIGH),
                ),
            ),
        ),
        ProviderPreset(
            id = "deepseek",
            name = "DeepSeek",
            protocol = ModelProtocol.OPENAI_COMPLETIONS,
            baseUrl = "https://api.deepseek.com/v1",
            keysUrl = "https://platform.deepseek.com/api_keys",
            models = listOf(
                ProviderPresetModel(
                    modelId = "deepseek-chat",
                    name = "DeepSeek Chat",
                    contextWindow = 128_000,
                    maxOutputTokens = 8_192,
                ),
                ProviderPresetModel(
                    modelId = "deepseek-reasoner",
                    name = "DeepSeek Reasoner",
                    contextWindow = 128_000,
                    maxOutputTokens = 64_000,
                    reasoningLevels = listOf(ReasoningLevel.MEDIUM, ReasoningLevel.HIGH),
                ),
            ),
        ),
        ProviderPreset(
            id = "openrouter",
            name = "OpenRouter",
            protocol = ModelProtocol.OPENAI_COMPLETIONS,
            baseUrl = "https://openrouter.ai/api/v1",
            keysUrl = "https://openrouter.ai/settings/keys",
            models = listOf(
                ProviderPresetModel(
                    modelId = "anthropic/claude-sonnet-4.6",
                    name = "Claude Sonnet 4.6",
                    contextWindow = 200_000,
                    maxOutputTokens = 32_768,
                    reasoningLevels = listOf(ReasoningLevel.LOW, ReasoningLevel.MEDIUM, ReasoningLevel.HIGH),
                ),
                ProviderPresetModel(
                    modelId = "openai/gpt-5.2",
                    name = "GPT-5.2",
                    contextWindow = 400_000,
                    maxOutputTokens = 32_768,
                    reasoningLevels = listOf(ReasoningLevel.LOW, ReasoningLevel.MEDIUM, ReasoningLevel.HIGH),
                ),
                ProviderPresetModel(
                    modelId = "google/gemini-2.5-pro",
                    name = "Gemini 2.5 Pro",
                    contextWindow = 1_000_000,
                    maxOutputTokens = 65_536,
                    reasoningLevels = listOf(ReasoningLevel.LOW, ReasoningLevel.MEDIUM, ReasoningLevel.HIGH),
                ),
            ),
        ),
        ProviderPreset(
            id = "xai",
            name = "xAI (Grok)",
            protocol = ModelProtocol.OPENAI_COMPLETIONS,
            baseUrl = "https://api.x.ai/v1",
            keysUrl = "https://console.x.ai/",
            models = listOf(
                ProviderPresetModel(
                    modelId = "grok-4",
                    name = "Grok 4",
                    contextWindow = 256_000,
                    maxOutputTokens = 32_768,
                    reasoningLevels = listOf(ReasoningLevel.LOW, ReasoningLevel.HIGH),
                ),
                ProviderPresetModel(
                    modelId = "grok-3-mini",
                    name = "Grok 3 Mini",
                    contextWindow = 131_072,
                    maxOutputTokens = 16_384,
                    reasoningLevels = listOf(ReasoningLevel.LOW, ReasoningLevel.HIGH),
                ),
            ),
        ),
        ProviderPreset(
            id = "ollama",
            name = "Ollama (LAN / Local)",
            protocol = ModelProtocol.OPENAI_COMPLETIONS,
            baseUrl = "http://192.168.1.100:11434/v1",
            keysUrl = "https://ollama.com/library",
            requiresApiKey = false,
            models = listOf(
                ProviderPresetModel(
                    modelId = "qwen3-coder:latest",
                    name = "Qwen3 Coder (Local)",
                    contextWindow = 128_000,
                    maxOutputTokens = 8_192,
                ),
            ),
        ),
    )

    fun findById(id: String): ProviderPreset? = ALL.firstOrNull { it.id == id }

    /**
     * Normalizes user-typed provider URLs without mutating explicit `fullUrl` paths:
     * strips trailing slashes and appends `/v1` when an OpenAI-compatible host omits a path.
     */
    fun normalizeBaseUrl(raw: String, protocol: ModelProtocol, fullUrl: Boolean = false): String {
        val trimmed = raw.trim().trimEnd('/')
        if (trimmed.isEmpty() || fullUrl) return trimmed
        return when (protocol) {
            ModelProtocol.OPENAI_COMPLETIONS, ModelProtocol.OPENAI_RESPONSES -> {
                val afterScheme = trimmed.substringAfter("://", "")
                if (afterScheme.isNotEmpty() && !afterScheme.contains('/')) "$trimmed/v1" else trimmed
            }
            ModelProtocol.GOOGLE_GENERATIVE_AI -> {
                val afterScheme = trimmed.substringAfter("://", "")
                if (afterScheme.isNotEmpty() && !afterScheme.contains('/')) "$trimmed/v1beta" else trimmed
            }
            ModelProtocol.ANTHROPIC_MESSAGES -> trimmed
        }
    }

    /** Infers reasonable metadata defaults when auto-discovering models via `/models`. */
    fun inferModelDefaults(modelId: String): ProviderPresetModel {
        val lower = modelId.lowercase()
        val presetHit = ALL.asSequence().flatMap { it.models.asSequence() }
            .firstOrNull { it.modelId.equals(modelId, ignoreCase = true) || lower.endsWith("/${it.modelId.lowercase()}") }
        if (presetHit != null) return presetHit.copy(modelId = modelId)
        val ctx = when {
            "gemini-2" in lower || "gemini-3" in lower || "gpt-4.1" in lower || "qwen3-coder" in lower -> 1_000_000
            "gpt-5" in lower -> 400_000
            "grok-4" in lower -> 256_000
            "claude" in lower || "o3" in lower || "o4" in lower -> 200_000
            else -> 128_000
        }
        val maxOut = when {
            "claude-sonnet-4" in lower || "claude-opus-4" in lower || "gemini-2.5" in lower -> 64_000
            "gpt-5" in lower || "o3" in lower || "o4" in lower || "reasoner" in lower || "r1" in lower -> 32_768
            else -> 8_192
        }
        val reasoning = when {
            "claude-sonnet-4" in lower || "claude-opus-4" in lower || "claude-3-7" in lower ->
                listOf(ReasoningLevel.LOW, ReasoningLevel.MEDIUM, ReasoningLevel.HIGH, ReasoningLevel.MAX)
            "gpt-5" in lower ->
                listOf(ReasoningLevel.LOW, ReasoningLevel.MEDIUM, ReasoningLevel.HIGH, ReasoningLevel.XHIGH)
            "o1" in lower || "o3" in lower || "o4" in lower || "gemini-2.5" in lower || "grok-4" in lower || "grok-3-mini" in lower ->
                listOf(ReasoningLevel.LOW, ReasoningLevel.MEDIUM, ReasoningLevel.HIGH)
            "reasoner" in lower || "r1" in lower || "qwq" in lower || "thinking" in lower ->
                listOf(ReasoningLevel.MEDIUM, ReasoningLevel.HIGH)
            else -> emptyList()
        }
        val cleanName = modelId.substringAfterLast('/').ifBlank { modelId }
        return ProviderPresetModel(
            modelId = modelId,
            name = cleanName,
            contextWindow = ctx,
            maxOutputTokens = maxOut,
            reasoningLevels = reasoning,
        )
    }
}
