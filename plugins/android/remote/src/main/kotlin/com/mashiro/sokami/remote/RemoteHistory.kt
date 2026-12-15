package com.mashiro.sokami.remote

import com.mashiro.sokami.core.CompactionCheckpoint
import com.mashiro.sokami.core.ConversationItem
import com.mashiro.sokami.core.HistoryEntryTooLarge
import com.mashiro.sokami.core.HistoryPosition
import com.mashiro.sokami.core.HistoryPositionExpired
import com.mashiro.sokami.core.SessionContent
import com.mashiro.sokami.core.SessionHistoryCursor
import com.mashiro.sokami.core.SessionReducer
import com.mashiro.sokami.core.SokamiJson
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put

internal const val STALE_HISTORY = "session.history_stale"

internal fun requiresTimelineResync(method: String, params: JsonObject): Boolean =
    (method == "session/markersUpdated" || method == "session/rewound") && params["resync"] == JsonPrimitive(true)

/** Validate only connection-local progress. Host event seq can legitimately skip non-broadcast events. */
internal class SubscriptionProgress(var cursor: Long?) {
    fun accept(method: String, params: JsonObject): Boolean? {
        if (method == "session/rewound" || requiresTimelineResync(method, params)) return null
        if (method != "turn/started" && method != "turn/completed" &&
            method != "item/delta" && method != "item/started" && method != "item/completed"
        ) return true
        val previous = cursor
        val next = (params["subscriptionCursor"] as? JsonPrimitive)?.longOrNull
        if (previous == null && next == null) return true
        if (next == null || previous == null) return null
        if (next <= previous) return false
        if (next != previous + 1) return null
        cursor = next
        return true
    }
}

/** One subscription identity guards every await, including reads that finish after a session switch. */
private suspend fun RemoteDesktopBackend.historyRead(
    sessionId: String,
    operation: suspend (SokamiRemoteSocketClient, () -> Boolean) -> Unit,
): Result<Unit> = runRpc {
    val sock = requireConnected()
    val selection = subSeq.get()
    fun current() = client === sock && subSeq.get() == selection && state.value.activeSessionId == sessionId
    historyMutex.withLock {
        if (!current()) return@withLock
        try {
            withContext(Dispatchers.Default) { operation(sock, ::current) }
        } catch (e: RemoteRpcException) {
            if (e.errorDataCode != STALE_HISTORY) throw e
            if (current()) loadSessionDetail(sock, sessionId, forceFullSync = true)
        }
    }
}

private suspend fun SokamiRemoteSocketClient.readPage(sessionId: String, cursor: SessionHistoryCursor) =
    request("session/readPage", buildJsonObject {
        put("sessionId", sessionId)
        put("cursor", buildJsonObject {
            put("generation", cursor.generation)
            put("beforeSeq", cursor.beforeSeq)
        })
    })

/** Search and reading anchors never hydrate intervening pages or write a discontinuous cache. */
internal suspend fun RemoteDesktopBackend.readWindowImpl(
    sessionId: String,
    position: HistoryPosition,
): Result<SessionContent> {
    var result: SessionContent? = null
    return historyRead(sessionId) { sock, current ->
        val generation = when (position) {
            is HistoryPosition.Earlier -> position.cursor.generation
            is HistoryPosition.Later -> position.cursor.generation
            is HistoryPosition.Target -> position.generation
        }
        fun valid() = current() && state.value.content?.olderCursor?.generation == generation
        if (!valid()) return@historyRead
        val raw = when (position) {
            is HistoryPosition.Earlier -> sock.readPage(sessionId, position.cursor)
            is HistoryPosition.Later -> sock.request("session/readWindow", buildJsonObject {
                put("sessionId", sessionId)
                put("newerCursor", buildJsonObject {
                    put("generation", generation)
                    put("afterSeq", position.cursor.afterSeq)
                })
            })
            is HistoryPosition.Target -> sock.request("session/readWindow", buildJsonObject {
                put("sessionId", sessionId)
                put("generation", generation)
                put("turnId", position.turnId)
                position.itemId?.let { put("itemId", it) }
            })
        }
        if (!valid()) return@historyRead
        val page = RemoteProtocolCodec.parseSessionContent(raw)
        page.olderCursor?.let {
            require(it.generation == generation && (position !is HistoryPosition.Earlier || it.beforeSeq < position.cursor.beforeSeq))
        }
        page.newerCursor?.let {
            require(it.generation == generation && (position !is HistoryPosition.Later || it.afterSeq > position.cursor.afterSeq))
        }
        if (position is HistoryPosition.Target && page.turns.none { row ->
                row.turn.id == position.turnId && (position.itemId == null || row.items.any { it.id == position.itemId })
            }
        ) return@historyRead
        if (valid()) result = page
    }.mapCatching { result ?: throw HistoryPositionExpired() }
}

internal suspend fun RemoteDesktopBackend.readOlderImpl(sessionId: String, cursor: SessionHistoryCursor): Result<Unit> =
    historyRead(sessionId) { sock, current ->
        if (state.value.content?.olderCursor != cursor) return@historyRead
        val raw = sock.readPage(sessionId, cursor)
        if (!current()) return@historyRead
        val page = RemoteProtocolCodec.parseSessionContent(raw)
        _state.update { old ->
            val content = old.content
            if (!current() || old.activeSessionId != sessionId || content?.olderCursor != cursor) old
            else old.copy(content = SessionReducer.prependHistory(content, cursor, page))
        }
        val cache = offlineCache ?: return@historyRead
        val epoch = cacheEpoch.get()
        if (!current()) return@historyRead
        scope.launch(cacheDispatcher) {
            if (cacheEpoch.get() != epoch) return@launch
            cacheAccess {
                flushPendingCacheOnDispatcher(sessionId, epoch)
                val rawBase = cache.loadSessionContentRaw(sessionId) ?: return@cacheAccess
                val row = RemoteOfflineCacheCodec.prependPage(rawBase, cursor, raw) ?: return@cacheAccess
                if (cacheEpoch.get() == epoch) cache.saveSessionContentRaw(sessionId, row.first, row.second, alreadyRedacted = true)
            }
        }
    }

internal suspend fun RemoteDesktopBackend.readFullItemImpl(
    sessionId: String,
    turnId: String,
    item: ConversationItem.Deferred,
): Result<ConversationItem> {
    var result: ConversationItem? = null
    return historyRead(sessionId) { sock, current ->
        val raw = readHistoryJson(item.bytes, current, liveItem = true) { offset ->
            sock.request("session/readItem", buildJsonObject {
                put("sessionId", sessionId)
                put("turnId", turnId)
                put("itemId", item.id)
                put("version", item.version)
                put("offset", offset)
            })
        } ?: return@historyRead
        require((raw["type"] as? JsonPrimitive)?.contentOrNull == item.type)
        val loaded = RemoteProtocolCodec.parseItem(raw)
        require(loaded.id == item.id && loaded !is ConversationItem.Deferred)
        _state.update { old ->
            val content = old.content
            if (!current() || old.activeSessionId != sessionId || content == null) old
            else old.copy(content = SessionReducer.expandItem(content, turnId, item, loaded))
        }
        if (current()) result = loaded
    }.mapCatching { result ?: throw HistoryPositionExpired() }
}

// Unlike an item preview, a compaction preview carries no byte count. Bound the assembled
// JSON independently of frame size. Keep the full result only while its details are open.
private const val MAX_COMPACTION_CHARS = 8L * 1024 * 1024

internal suspend fun RemoteDesktopBackend.readCompactionImpl(
    sessionId: String,
    preview: CompactionCheckpoint,
): Result<CompactionCheckpoint> {
    var loaded: CompactionCheckpoint? = null
    return historyRead(sessionId) { sock, current ->
        require(preview.deferred)
        val version = requireNotNull(preview.afterSeq)
        val raw = readHistoryJson(MAX_COMPACTION_CHARS, current) { offset ->
            sock.request("session/readCompaction", buildJsonObject {
                put("sessionId", sessionId)
                put("itemId", preview.id)
                put("version", version)
                put("offset", offset)
            })
        } ?: return@historyRead
        require((raw["summary"] as? JsonPrimitive)?.isString == true)
        val full = requireNotNull(RemoteProtocolCodec.parseCompactionCheckpoint(raw))
        require(full.id == preview.id && full.afterSeq == version && !full.deferred)
        if (current() && state.value.content?.compactions?.contains(preview) == true) loaded = full
    }.mapCatching { checkNotNull(loaded) }
}

/** SQLite offsets count code points. Only live in-memory items may advance in UTF-16 units. */
internal suspend fun readHistoryJson(
    maxChars: Long,
    current: () -> Boolean,
    liveItem: Boolean = false,
    request: suspend (Long) -> JsonObject,
): JsonObject? {
    var offset = 0L
    val buffer = StringBuilder()
    while (current()) {
        val reply = request(offset)
        if (!current()) return null
        val chunk = requireNotNull((reply["chunk"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull)
        val points = chunk.codePointCount(0, chunk.length)
        require(points in 1..16_384)
        if (buffer.length.toLong() + chunk.length > maxChars) throw HistoryEntryTooLarge()
        buffer.append(chunk)
        if (reply["nextOffset"] is JsonNull) return SokamiJson.parseToJsonElement(buffer.toString()).jsonObject
        val next = requireNotNull((reply["nextOffset"] as? JsonPrimitive)?.longOrNull)
        require(next == offset + points || (liveItem && next == offset + chunk.length))
        offset = next
    }
    return null
}
