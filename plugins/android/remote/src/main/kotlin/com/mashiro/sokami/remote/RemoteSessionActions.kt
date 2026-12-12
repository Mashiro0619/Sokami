package com.mashiro.sokami.remote

import com.mashiro.sokami.core.SessionAction
import com.mashiro.sokami.core.SessionSummary
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/** One policy per connection. Apply it to the current executor on every summary replacement. */
internal class RemoteSessionActions(json: JsonObject? = null) {
    private val native = parse(json?.get("native") as? JsonArray)
    private val external = parse(json?.get("external") as? JsonArray)

    private fun parse(values: JsonArray?): Set<SessionAction> {
        if (values == null) return emptySet()
        val methods = values.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }.toSet()
        return SessionAction.entries.filterTo(mutableSetOf()) { it.method in methods }
    }

    fun summary(raw: JsonObject): SessionSummary? {
        val session = RemoteProtocolCodec.parseSessionSummary(raw) ?: return null
        return session.copy(actions = if (session.hasExternalExecutor) external else native)
    }
}
