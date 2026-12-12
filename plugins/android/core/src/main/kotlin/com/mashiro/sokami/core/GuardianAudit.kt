package com.mashiro.sokami.core

import kotlinx.serialization.Serializable

@Serializable
enum class GuardianAction { REVIEWING, ALLOW, DENY, MANUAL, CANCELLED }

/** A secondary request belongs to one tool item. Never replay its response as a main-model message. */
@Serializable
data class GuardianAudit(
    val action: GuardianAction,
    val providerId: String? = null,
    val modelId: String? = null,
    val modelName: String? = null,
    val systemPrompt: String = "",
    val request: String = "",
    val maxOutputTokens: Int? = null,
    val startedAt: Long? = null,
    val elapsedMs: Long? = null,
    val riskLevel: String,
    val userAuthorization: String = "unknown",
    val outcome: String? = null,
    val rationale: String = "",
    val fallbackReason: String? = null,
    val manualDecision: String? = null,
    val inputTokens: Int? = null,
    val outputTokens: Int? = null,
    val cacheReadTokens: Int? = null,
    val cacheWriteTokens: Int? = null,
    val reasoningTokens: Int? = null,
)
