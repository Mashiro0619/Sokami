package com.mashiro.sokami.remote

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import com.mashiro.sokami.core.SecretRedactor
import com.mashiro.sokami.core.SessionContent
import com.mashiro.sokami.core.SessionHistoryCursor
import com.mashiro.sokami.core.SessionReducer
import com.mashiro.sokami.core.SessionSummary
import com.mashiro.sokami.core.SokamiJson
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import java.util.concurrent.ConcurrentHashMap

/**
 * Offline read-cache for Remote Desktop sessions & transcripts so Android users can inspect
 * recent Host conversations without connectivity and resume via incremental `afterSeq` sync.
 */
interface RemoteOfflineCache {
    fun saveSessionsRaw(rawSessionsArrayJson: String)
    fun loadSessions(): List<SessionSummary>
    fun updateSession(sessionId: String, summary: JsonObject?)
    fun saveSessionContentRaw(sessionId: String, seq: Long, rawSubscribeJson: String, alreadyRedacted: Boolean = false)
    fun loadSessionContentRaw(sessionId: String): String?
    fun cachedSessionIds(): Set<String>
    fun loadSessionContent(sessionId: String): SessionContent?
    fun getCachedSeq(sessionId: String): Long?
    fun clear()
}

/** Merges incremental `session/subscribe` JSON frames safely, redacts secrets, and caps rows under 1.5 MiB. */
object RemoteOfflineCacheCodec {
    const val MAX_ROW_PAYLOAD_BYTES = 1_450_000
    private val AUTHORITATIVE_SNAPSHOT_KEYS = setOf("turns", "seq", "compactions", "markers", "todos", "stats", "forkedFrom", "_cacheTruncated")
    private val TIMELINE_KEYS = setOf("compactions", "markers")

    fun mergeSubscribePayload(
        baseRaw: String?,
        delta: JsonObject,
        json: Json = SokamiJson,
    ): Pair<Long, String> {
        val baseObj = baseRaw?.let { runCatching { json.parseToJsonElement(it) as? JsonObject }.getOrNull() }
        val baseTruncated = (baseObj?.get("_cacheTruncated") as? JsonPrimitive)?.contentOrNull == "true"
        val deltaTruncated = (delta["_cacheTruncated"] as? JsonPrimitive)?.contentOrNull == "true"
        val orderedTurns = LinkedHashMap<String, JsonObject>()
        var anonymousIdx = 0
        fun JsonObject.isPartial() = this["partialStart"] == JsonPrimitive(true) || this["partialEnd"] == JsonPrimitive(true)

        fun addTurnsFrom(obj: JsonObject?) {
            val arr = obj?.get("turns") as? JsonArray ?: return
            for (el in arr) {
                val entry = el as? JsonObject ?: continue
                val turnId = (entry["turn"] as? JsonObject)
                    ?.get("id")
                    ?.let { (it as? JsonPrimitive)?.contentOrNull }
                    ?: "__anon_${anonymousIdx++}"
                val earlier = orderedTurns[turnId]
                orderedTurns[turnId] = if (earlier == null || (earlier.isPartial() && !entry.isPartial())) entry else {
                    val items = linkedMapOf<String, JsonObject>()
                    for (part in listOf(earlier, entry)) {
                        for (item in (part["items"] as? JsonArray).orEmpty()) {
                            val row = item as? JsonObject ?: continue
                            val id = (row["id"] as? JsonPrimitive)?.contentOrNull ?: continue
                            items[id] = row
                        }
                    }
                    val joined = entry.toMutableMap()
                    joined["items"] = JsonArray(items.values.toList())
                    if (earlier["partialStart"] == JsonPrimitive(true)) joined["partialStart"] = JsonPrimitive(true)
                    else joined.remove("partialStart")
                    JsonObject(joined)
                }
            }
        }

        addTurnsFrom(baseObj)
        addTurnsFrom(delta)

        val baseSeq = (baseObj?.get("seq") as? JsonPrimitive)?.longOrNull ?: 0L
        val deltaSeq = (delta["seq"] as? JsonPrimitive)?.longOrNull ?: 0L
        val mergedSeq = maxOf(baseSeq, deltaSeq)
        val timelineSource = if (delta["timelineUnchanged"] == JsonPrimitive(true)) baseObj else delta
        val timeline = TIMELINE_KEYS.associateWith { timelineSource?.get(it) as? JsonArray }.toMutableMap()

        fun buildPayload(turnList: List<JsonObject>, isTruncated: Boolean): String {
            val obj = buildJsonObject {
                // Never persist the transport-only timelineUnchanged flag in a materialized snapshot.
                if (baseObj != null) {
                    for ((k, v) in baseObj) {
                        if (k !in AUTHORITATIVE_SNAPSHOT_KEYS) put(k, v)
                    }
                }
                for ((k, v) in delta) {
                    if (k != "turns" && k != "seq" && k != "_cacheTruncated" && k != "timelineUnchanged" && k !in TIMELINE_KEYS) put(k, v)
                }
                timeline.forEach { (key, rows) -> if (rows != null) put(key, rows) }
                // Force `seq = 0` whenever historical turns were truncated so online resume runs a full `session/subscribe`.
                put("seq", if (isTruncated) 0L else mergedSeq)
                if (isTruncated) put("_cacheTruncated", true)
                put("turns", buildJsonArray { turnList.forEach(::add) })
            }
            return SecretRedactor.redact(obj.toString())
        }

        var truncated = baseTruncated || deltaTruncated
        var kept = orderedTurns.values.toList()
        var serialized = buildPayload(kept, truncated)
        // A long sequence of marker-only updates can exceed CursorWindow even with no turns.
        // Trim the oldest rows from each projection but retain its newest row whenever possible.
        while (utf8ByteLength(serialized) > MAX_ROW_PAYLOAD_BYTES &&
            (kept.size > 1 || timeline.values.any { (it?.size ?: 0) > 1 })
        ) {
            truncated = true
            if (kept.size > 1) kept = kept.drop(maxOf(1, kept.size / 4))
            for ((key, rows) in timeline) {
                if (rows != null && rows.size > 1) timeline[key] = JsonArray(rows.drop(maxOf(1, rows.size / 4)))
            }
            serialized = buildPayload(kept, isTruncated = true)
        }
        if (utf8ByteLength(serialized) > MAX_ROW_PAYLOAD_BYTES) {
            truncated = true
            serialized = buildPayload(emptyList(), isTruncated = true)
        }
        val persistedSeq = if (truncated) 0L else mergedSeq
        return persistedSeq to serialized
    }

    /** Zero-allocation UTF-8 byte length calculation so hot cache writes avoid 1.4 MiB byte[] copies. */
    internal fun utf8ByteLength(text: CharSequence): Int {
        var bytes = 0
        var i = 0
        val len = text.length
        while (i < len) {
            val c = text[i].code
            when {
                c < 0x80 -> bytes += 1
                c < 0x800 -> bytes += 2
                c in 0xD800..0xDBFF && i + 1 < len && text[i + 1].code in 0xDC00..0xDFFF -> {
                    bytes += 4
                    i++
                }
                else -> bytes += 3
            }
            i++
        }
        return bytes
    }

    private fun redactJsonElement(element: JsonElement): JsonElement = when (element) {
        is JsonPrimitive -> if (element.isString) {
            val raw = element.content
            val clean = SecretRedactor.redact(raw)
            if (clean === raw) element else JsonPrimitive(clean)
        } else {
            element
        }
        is JsonArray -> JsonArray(element.map(::redactJsonElement))
        is JsonObject -> JsonObject(element.mapValues { (_, v) -> redactJsonElement(v) })
    }

    /** Keep the latest coherent window if an earlier page would force the cache to evict newer content. */
    fun prependPage(current: String, cursor: SessionHistoryCursor, page: JsonObject): Pair<Long, String>? {
        val recent = SokamiJson.parseToJsonElement(current).jsonObject
        val expected = recent["olderCursor"] as? JsonObject ?: return null
        if ((expected["generation"] as? JsonPrimitive)?.longOrNull != cursor.generation ||
            (expected["beforeSeq"] as? JsonPrimitive)?.longOrNull != cursor.beforeSeq
        ) return null
        val merged = recent.toMutableMap()
        merged.remove("olderCursor")
        if ((page["turns"] as? JsonArray)?.isNotEmpty() == true) {
            merged.remove("turnOffset")
            page["turnOffset"]?.let { merged["turnOffset"] = it }
        }
        page["olderCursor"]?.let { merged["olderCursor"] = it }
        for (key in TIMELINE_KEYS) {
            val rows = page[key] as? JsonArray ?: continue
            val identity = if (key == "markers") "seq" else "id"
            val order = if (key == "markers") "seq" else "afterSeq"
            merged[key] = JsonArray(SessionReducer.prependTimeline(
                rows, (recent[key] as? JsonArray).orEmpty(),
                { it.jsonObject.getValue(identity) }, { it.jsonObject.getValue(order).jsonPrimitive.longOrNull ?: 0L },
            ))
        }
        val older = JsonObject(mapOf("turns" to (page["turns"] as? JsonArray ?: return null)))
        return mergeSubscribePayload(older.toString(), JsonObject(merged)).takeIf { it.first > 0L }
    }

    /**
     * Applies a live settled notification (`turn/started`, `turn/completed`, `item/started`,
     * `item/completed`, `session/rewound`, `session/compactionUpdated`, `session/markersUpdated`,
     * `session/statsUpdated`) onto cached JSON.
     */
    fun applyLiveNotification(
        baseRaw: String?,
        method: String,
        params: JsonObject,
        json: Json = Json,
    ): Pair<Long, String>? = applyLiveNotifications(baseRaw, listOf(method to params), json)

    /** Decode, index, redact and serialize each snapshot once per flush, independent of notification count. */
    fun applyLiveNotifications(
        baseRaw: String?,
        updates: List<Pair<String, JsonObject>>,
        json: Json = Json,
        baseAlreadyRedacted: Boolean = false,
    ): Pair<Long, String>? {
        if (baseRaw == null || updates.isEmpty()) return null
        val base = runCatching { json.parseToJsonElement(baseRaw) as? JsonObject }.getOrNull() ?: return null
        val metadata = base.toMutableMap()
        val turns = linkedMapOf<String, JsonObject>()
        val items = mutableMapOf<String, LinkedHashMap<String, JsonObject>>()
        fun JsonObject.string(key: String) = (get(key) as? JsonPrimitive)?.contentOrNull
        fun JsonObject.number(key: String) = (get(key) as? JsonPrimitive)?.longOrNull
        var seq = base.number("seq") ?: 0L
        var changed = false
        for (raw in (metadata.remove("turns") as? JsonArray).orEmpty()) {
            val entry = raw as? JsonObject ?: return null
            val id = (entry["turn"] as? JsonObject)?.string("id") ?: return null
            turns[id] = entry
        }
        for ((method, rawParams) in updates) {
            if (requiresTimelineResync(method, rawParams)) continue
            val params = if (baseAlreadyRedacted) redactJsonElement(rawParams) as JsonObject else rawParams
            val candidate = params.number("seq")
            when (method) {
                "session/statsUpdated" -> metadata["stats"] = params["stats"] as? JsonObject ?: continue
                "session/markersUpdated" -> {
                    if (candidate != null && candidate > 0 && candidate < seq) continue
                    metadata["markers"] = params["markers"] as? JsonArray ?: continue
                    seq = maxOf(seq, candidate ?: 0L)
                }
                "session/compactionUpdated" -> {
                    val compaction = params["compaction"] as? JsonObject ?: continue
                    val id = compaction.string("id") ?: continue
                    val others = (metadata["compactions"] as? JsonArray).orEmpty().filterNot {
                        (it as? JsonObject)?.string("id") == id
                    }
                    metadata["compactions"] = JsonArray(others + compaction)
                    seq = maxOf(seq, compaction.number("afterSeq") ?: 0L)
                }
                "turn/started", "turn/completed" -> {
                    if (candidate == null || candidate <= seq) continue
                    val turn = params["turn"] as? JsonObject ?: return null
                    val id = turn.string("id") ?: return null
                    val previous = turns[id]
                    turns[id] = if (previous != null) JsonObject(previous + ("turn" to turn))
                    else buildJsonObject {
                        put("turn", turn)
                        put("items", JsonArray(emptyList()))
                    }
                    seq = candidate
                }
                "item/started", "item/completed" -> {
                    if (candidate == null || candidate <= seq) continue
                    val turnId = params.string("turnId") ?: return null
                    val item = params["item"] as? JsonObject ?: return null
                    val itemId = item.string("id") ?: return null
                    val entry = turns.getOrPut(turnId) {
                        buildJsonObject {
                            put("turn", buildJsonObject {
                                put("id", turnId)
                                put("status", "running")
                                put("startedAt", item.number("startedAt") ?: 0L)
                            })
                        }
                    }
                    val index = items.getOrPut(turnId) {
                        val existing = linkedMapOf<String, JsonObject>()
                        for (raw in (entry["items"] as? JsonArray).orEmpty()) {
                            val obj = raw as? JsonObject ?: return null
                            existing[obj.string("id") ?: return null] = obj
                        }
                        existing
                    }
                    index[itemId] = item
                    seq = candidate
                }
                "session/rewound" -> {
                    if (candidate == null || candidate <= seq) continue
                    if (metadata.remove("olderCursor") != null) metadata["_cacheTruncated"] = JsonPrimitive(true)
                    for (raw in params["removedTurnIds"] as? JsonArray ?: return null) {
                        val removed = (raw as? JsonPrimitive)?.contentOrNull ?: return null
                        turns.remove(removed)
                        items.remove(removed)
                    }
                    for (key in listOf("compactions", "markers", "todos")) {
                        val value = params[key]
                        if (value == null || value is JsonNull) metadata.remove(key) else metadata[key] = value
                    }
                    seq = candidate
                }
                else -> continue
            }
            changed = true
        }
        if (!changed) return null
        for ((id, rows) in items) {
            turns[id] = JsonObject(turns.getValue(id) + ("items" to JsonArray(rows.values.toList())))
        }
        val wasTruncated = (metadata["_cacheTruncated"] as? JsonPrimitive)?.contentOrNull == "true"
        metadata["seq"] = JsonPrimitive(if (wasTruncated) 0L else seq)
        metadata["turns"] = JsonArray(turns.values.toList())
        if (baseAlreadyRedacted && !wasTruncated) {
            val direct = JsonObject(metadata).toString()
            if (utf8ByteLength(direct) <= MAX_ROW_PAYLOAD_BYTES) {
                return seq to direct
            }
        }
        return mergeSubscribePayload(null, JsonObject(metadata), json)
    }
}

/** In-memory [RemoteOfflineCache] implementation for pure JVM unit tests. */
class InMemoryRemoteOfflineCache(
    private val json: Json = SokamiJson,
) : RemoteOfflineCache {
    private val sessions = ConcurrentHashMap<String, SessionSummary>()
    private val contents = ConcurrentHashMap<String, Pair<Long, String>>()

    override fun saveSessionsRaw(rawSessionsArrayJson: String) {
        val all = (json.parseToJsonElement(SecretRedactor.redact(rawSessionsArrayJson)) as JsonArray)
            .mapNotNull { (it as? JsonObject)?.let(RemoteProtocolCodec::parseSessionSummary) }
            .associateBy { it.id }
        sessions.keys.retainAll(all.keys)
        sessions.putAll(all)
        contents.keys.retainAll(all.filterValues { it.archivedAt == null }.keys)
    }

    override fun updateSession(sessionId: String, summary: JsonObject?) {
        val parsed = summary?.let { RemoteProtocolCodec.parseSessionSummary(json.parseToJsonElement(SecretRedactor.redact(it.toString())) as JsonObject) }
        if (parsed == null) sessions.remove(sessionId) else sessions[sessionId] = parsed
        if (parsed == null || parsed.archivedAt != null) contents.remove(sessionId)
    }

    override fun loadSessions(): List<SessionSummary> =
        sessions.values.sortedWith(compareByDescending<SessionSummary> { it.pinned }.thenByDescending { it.lastActivityAt })

    override fun saveSessionContentRaw(sessionId: String, seq: Long, rawSubscribeJson: String, alreadyRedacted: Boolean) {
        val redacted = if (alreadyRedacted) rawSubscribeJson else SecretRedactor.redact(rawSubscribeJson)
        if (RemoteOfflineCacheCodec.utf8ByteLength(redacted) <= RemoteOfflineCacheCodec.MAX_ROW_PAYLOAD_BYTES) {
            contents[sessionId] = seq to redacted
        }
    }

    override fun loadSessionContentRaw(sessionId: String): String? = contents[sessionId]?.second

    override fun cachedSessionIds(): Set<String> = contents.keys.toSet()

    override fun loadSessionContent(sessionId: String): SessionContent? {
        val raw = contents[sessionId]?.second ?: return null
        val obj = runCatching { json.parseToJsonElement(raw) as? JsonObject }.getOrNull() ?: return null
        return RemoteProtocolCodec.parseSessionContent(obj)
    }

    override fun getCachedSeq(sessionId: String): Long? = contents[sessionId]?.first

    override fun clear() {
        sessions.clear()
        contents.clear()
    }
}

/**
 * WAL-enabled, synchronized, secret-redacted SQLite offline read cache persisted in app-private storage
 * (`sokami_remote_cache.db`). All payloads are capped strictly below Android's 2 MiB CursorWindow ceiling.
 */
class SqliteRemoteOfflineCache(
    context: Context,
    private val json: Json = SokamiJson,
) : SQLiteOpenHelper(context, DB_NAME, null, DB_VERSION), RemoteOfflineCache {
    private val dbLock = Any()

    override fun onConfigure(db: SQLiteDatabase) {
        super.onConfigure(db)
        try {
            db.enableWriteAheadLogging()
        } catch (_: Exception) {
            // Fallback to default journal mode if WAL is unavailable.
        }
    }

    private fun createSummaryTable(db: SQLiteDatabase) {
        db.execSQL("CREATE TABLE remote_session_meta (session_id TEXT PRIMARY KEY, payload TEXT NOT NULL)")
    }

    override fun onCreate(db: SQLiteDatabase) {
        createSummaryTable(db)
        db.execSQL(
            """
            CREATE TABLE remote_session_content (
                session_id TEXT PRIMARY KEY,
                seq INTEGER NOT NULL,
                payload TEXT NOT NULL,
                updated_at INTEGER NOT NULL
            )
            """.trimIndent(),
        )
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
        if (oldVersion < 2) {
            createSummaryTable(db)
            val previous = db.rawQuery("SELECT payload FROM remote_meta WHERE key = 'sessions'", null).use {
                if (it.moveToFirst()) it.getString(0) else null
            }
            if (previous != null) replaceSessions(db, previous)
            db.execSQL("DROP TABLE remote_meta")
        }
    }

    private fun write(db: SQLiteDatabase, id: String, summary: JsonObject?) {
        if (summary == null || summary["archivedAt"]?.let { it !is JsonNull } == true) {
            db.delete("remote_session_content", "session_id = ?", arrayOf(id))
        }
        if (summary == null) {
            db.delete("remote_session_meta", "session_id = ?", arrayOf(id))
            return
        }
        val values = ContentValues().apply {
            put("session_id", id)
            put("payload", SecretRedactor.redact(summary.toString()))
        }
        db.insertWithOnConflict("remote_session_meta", null, values, SQLiteDatabase.CONFLICT_REPLACE)
    }

    private fun replaceSessions(db: SQLiteDatabase, raw: String) {
        val all = json.parseToJsonElement(raw) as JsonArray
        db.delete("remote_session_meta", null, null)
        for (record in all) {
            val summary = record as JsonObject
            val id = requireNotNull((summary["id"] as? JsonPrimitive)?.contentOrNull)
            write(db, id, summary)
        }
        db.execSQL("DELETE FROM remote_session_content WHERE session_id NOT IN (SELECT session_id FROM remote_session_meta)")
    }

    private fun transaction(commit: (SQLiteDatabase) -> Unit) = synchronized(dbLock) {
        val db = writableDatabase
        db.beginTransaction()
        try {
            commit(db)
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    override fun saveSessionsRaw(rawSessionsArrayJson: String) = transaction { db -> replaceSessions(db, rawSessionsArrayJson) }

    override fun updateSession(sessionId: String, summary: JsonObject?) = transaction { db -> write(db, sessionId, summary) }

    override fun loadSessions(): List<SessionSummary> = buildList {
        readableDatabase.rawQuery("SELECT payload FROM remote_session_meta", null).use { c ->
            while (c.moveToNext()) {
                val obj = json.parseToJsonElement(c.getString(0)) as JsonObject
                RemoteProtocolCodec.parseSessionSummary(obj)?.let { add(it) }
            }
        }
    }.sortedWith(compareByDescending<SessionSummary> { it.pinned }.thenByDescending { it.lastActivityAt })

    override fun saveSessionContentRaw(sessionId: String, seq: Long, rawSubscribeJson: String, alreadyRedacted: Boolean) {
        val redacted = if (alreadyRedacted) rawSubscribeJson else SecretRedactor.redact(rawSubscribeJson)
        if (RemoteOfflineCacheCodec.utf8ByteLength(redacted) > RemoteOfflineCacheCodec.MAX_ROW_PAYLOAD_BYTES) return
        transaction { db ->
            db.insertWithOnConflict(
                "remote_session_content",
                null,
                ContentValues().apply {
                    put("session_id", sessionId)
                    put("seq", seq)
                    put("payload", redacted)
                    put("updated_at", System.currentTimeMillis())
                },
                SQLiteDatabase.CONFLICT_REPLACE,
            )
            // Keep at most 40 cached remote sessions to bound mobile storage.
            db.execSQL(
                """
                DELETE FROM remote_session_content
                WHERE session_id NOT IN (
                    SELECT session_id FROM remote_session_content ORDER BY updated_at DESC LIMIT 40
                )
                """.trimIndent(),
            )
        }
    }

    override fun cachedSessionIds(): Set<String> = buildSet {
        readableDatabase.rawQuery("SELECT session_id FROM remote_session_content", null).use { c ->
            while (c.moveToNext()) add(c.getString(0))
        }
    }

    override fun loadSessionContentRaw(sessionId: String): String? =
        runCatching {
            readableDatabase.rawQuery(
                "SELECT payload FROM remote_session_content WHERE session_id = ? LIMIT 1",
                arrayOf(sessionId),
            ).use { c -> if (c.moveToFirst()) c.getString(0) else null }
        }.getOrNull()

    override fun loadSessionContent(sessionId: String): SessionContent? {
        val raw = loadSessionContentRaw(sessionId) ?: return null
        val obj = runCatching { json.parseToJsonElement(raw) as? JsonObject }.getOrNull() ?: return null
        return RemoteProtocolCodec.parseSessionContent(obj)
    }

    override fun getCachedSeq(sessionId: String): Long? =
        runCatching {
            readableDatabase.rawQuery(
                "SELECT seq FROM remote_session_content WHERE session_id = ? LIMIT 1",
                arrayOf(sessionId),
            ).use { c -> if (c.moveToFirst()) c.getLong(0) else null }
        }.getOrNull()

    override fun clear() {
        synchronized(dbLock) {
            try {
                val db = writableDatabase
                db.beginTransaction()
                try {
                    db.delete("remote_session_meta", null, null)
                    db.delete("remote_session_content", null, null)
                    db.setTransactionSuccessful()
                } finally {
                    db.endTransaction()
                }
            } catch (_: Exception) {
                // Best-effort cache wipe.
            }
        }
    }

    companion object {
        private const val DB_NAME = "sokami_remote_cache.db"
        private const val DB_VERSION = 2
    }
}
