package com.mashiro.sokami.remote

import com.mashiro.sokami.core.SessionContent
import com.mashiro.sokami.core.SessionReducer
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull

/** Applies inbound live session content notifications onto an immutable [SessionContent] snapshot. */
internal object RemoteContentNotificationApplier {
    fun applyContentNotification(
        content: SessionContent,
        method: String,
        params: JsonObject,
    ): SessionContent = when (method) {
        "turn/started" -> {
            val seq = params["seq"]?.jsonPrimitive?.longOrNull ?: return content
            val turn = (params["turn"] as? JsonObject)?.let(RemoteProtocolCodec::parseTurn) ?: return content
            SessionReducer.applyTurnStarted(content, seq, turn)
        }
        "turn/completed" -> {
            val seq = params["seq"]?.jsonPrimitive?.longOrNull ?: return content
            val turn = (params["turn"] as? JsonObject)?.let(RemoteProtocolCodec::parseTurn) ?: return content
            SessionReducer.applyTurnCompleted(content, seq, turn)
        }
        "item/started", "item/completed" -> {
            val seq = params["seq"]?.jsonPrimitive?.longOrNull ?: return content
            val turnId = params["turnId"]?.jsonPrimitive?.contentOrNull ?: return content
            val item = (params["item"] as? JsonObject)?.let(RemoteProtocolCodec::parseItem) ?: return content
            SessionReducer.applyItemUpsert(content, seq, turnId, item)
        }
        "item/delta" -> {
            val turnId = params["turnId"]?.jsonPrimitive?.contentOrNull ?: return content
            val itemId = params["itemId"]?.jsonPrimitive?.contentOrNull ?: return content
            val delta = (params["delta"] as? JsonObject)?.let(RemoteProtocolCodec::parseItemDelta) ?: return content
            SessionReducer.applyItemDelta(content, turnId, itemId, delta)
        }
        "session/rewound" -> {
            val seq = params["seq"]?.jsonPrimitive?.longOrNull ?: return content
            val removed = (params["removedTurnIds"] as? JsonArray)
                ?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }
                ?.toSet()
                .orEmpty()
            val explicitTodos = if ("todos" in params) {
                true to RemoteProtocolCodec.parseSessionTodos(params["todos"])
            } else {
                false to null
            }
            val compactions = (params["compactions"] as? JsonArray)
                ?.mapNotNull { (it as? JsonObject)?.let(RemoteProtocolCodec::parseCompactionCheckpoint) }
                .orEmpty()
            val markers = (params["markers"] as? JsonArray)
                ?.mapNotNull { (it as? JsonObject)?.let(RemoteProtocolCodec::parseSessionMarker) }
                .orEmpty()
            SessionReducer.applySessionRewound(
                content = content,
                seq = seq,
                removedTurnIds = removed,
                explicitTodos = explicitTodos,
                compactions = compactions,
                replaceCompactions = true,
                markers = markers,
                replaceMarkers = true,
            )
        }
        "session/compactionUpdated" -> {
            val parsedComp = (params["compaction"] as? JsonObject)?.let(RemoteProtocolCodec::parseCompactionCheckpoint)
                ?: return content
            val nextComps = content.compactions.filterNot { it.id == parsedComp.id } + parsedComp
            val nextSeq = maxOf(content.seq, parsedComp.afterSeq ?: 0L)
            content.copy(seq = nextSeq, compactions = nextComps)
        }
        "session/markersUpdated" -> {
            val markersArr = params["markers"] as? JsonArray ?: return content
            val seq = (params["seq"] as? JsonPrimitive)?.longOrNull ?: 0L
            if (seq > 0L && seq < content.seq) return content
            val parsedMarkers = markersArr.mapNotNull { (it as? JsonObject)?.let(RemoteProtocolCodec::parseSessionMarker) }
            content.copy(seq = maxOf(content.seq, seq), markers = parsedMarkers)
        }
        "session/statsUpdated" -> {
            val statsObj = params["stats"] as? JsonObject ?: return content
            val parsedStats = RemoteProtocolCodec.parseSessionStats(statsObj)
            content.copy(stats = parsedStats)
        }
        else -> content
    }

}
