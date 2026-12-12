package com.mashiro.sokami.remote

import com.mashiro.sokami.core.GuardianAction
import com.mashiro.sokami.core.GuardianAudit
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull

/** Host tool details disclose a verdict and optional usage, never its private review prompt. */
internal fun parseGuardianAudit(details: JsonObject?): GuardianAudit? {
    val record = details?.get("guardian") as? JsonObject ?: return null
    fun field(name: String) = (record[name] as? JsonPrimitive)?.contentOrNull
    val usage = record["usage"] as? JsonObject
    fun tokens(key: String) = (usage?.get(key) as? JsonPrimitive)?.intOrNull?.takeIf { it >= 0 }
    val action = when (field("verdict")) {
        "approved" -> GuardianAction.ALLOW
        "denied" -> GuardianAction.DENY
        "fallback" -> GuardianAction.MANUAL
        "cancelled" -> GuardianAction.CANCELLED
        else -> return null
    }
    return GuardianAudit(
        action = action,
        modelName = field("modelName"),
        riskLevel = field("riskLevel") ?: "unknown",
        userAuthorization = field("userAuthorization") ?: "unknown",
        rationale = field("rationale").orEmpty(),
        manualDecision = when (field("manualDecision")) {
            "allow" -> "allow_once"
            "deny" -> "deny"
            else -> null
        },
        inputTokens = tokens("inputTokens"),
        outputTokens = tokens("outputTokens"),
        cacheReadTokens = tokens("cacheReadTokens"),
        cacheWriteTokens = tokens("cacheWriteTokens"),
        reasoningTokens = tokens("reasoningTokens"),
    )
}
