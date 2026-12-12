package com.mashiro.sokami.remote

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import com.mashiro.sokami.core.SecretRedactor
import com.mashiro.sokami.core.SessionContent
import com.mashiro.sokami.core.SessionSummary
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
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
    fun saveSessionContentRaw(sessionId: String, seq: Long, rawSubscribeJson: String, alreadyRedacted: Boolean = false)
    fun loadSessionContentRaw(sessionId: String): String?
    fun loadSessionContent(sessionId: String): SessionContent?
    fun getCachedSeq(sessionId: String): Long?
    fun clear()
}

/** Merges incremental `session/subscribe` JSON frames safely, redacts secrets, and caps rows under 1.5 MiB. */
object RemoteOfflineCacheCodec {
    const val MAX_ROW_PAYLOAD_BYTES = 1_450_000
    private val AUTHORITATIVE_SNAPSHOT_KEYS = setOf("turns", "seq", "compactions", "markers", "todos", "stats", "forkedFrom", "_cacheTruncated")

    fun mergeSubscribePayload(
        baseRaw: String?,
        delta: JsonObject,
        json: Json = Json { ignoreUnknownKeys = true },
    ): Pair<Long, String> {
        val baseObj = baseRaw?.let { runCatching { json.parseToJsonElement(it) as? JsonObject }.getOrNull() }
        val baseTruncated = (baseObj?.get("_cacheTruncated") as? JsonPrimitive)?.contentOrNull == "true"
        val deltaTruncated = (delta["_cacheTruncated"] as? JsonPrimitive)?.contentOrNull == "true"
        val orderedTurns = LinkedHashMap<String, JsonObject>()
        var anonymousIdx = 0

        fun addTurnsFrom(obj: JsonObject?) {
            val arr = obj?.get("turns") as? JsonArray ?: return
            for (el in arr) {
                val entry = el as? JsonObject ?: continue
                val turnId = (entry["turn"] as? JsonObject)
                    ?.get("id")
                    ?.let { (it as? JsonPrimitive)?.contentOrNull }
                    ?: "__anon_${anonymousIdx++}"
                orderedTurns[turnId] = entry
            }
        }

        addTurnsFrom(baseObj)
        addTurnsFrom(delta)

        val baseSeq = (baseObj?.get("seq") as? JsonPrimitive)?.longOrNull ?: 0L
        val deltaSeq = (delta["seq"] as? JsonPrimitive)?.longOrNull ?: 0L
        val mergedSeq = maxOf(baseSeq, deltaSeq)

        fun buildPayload(turnList: List<JsonObject>, isTruncated: Boolean): String {
            val obj = buildJsonObject {
                // Keep non-snapshot metadata from base; whole-session projections come strictly from delta.
                if (baseObj != null) {
                    for ((k, v) in baseObj) {
                        if (k !in AUTHORITATIVE_SNAPSHOT_KEYS) put(k, v)
                    }
                }
                for ((k, v) in delta) {
                    if (k != "turns" && k != "seq" && k != "_cacheTruncated") put(k, v)
                }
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
        // Drop oldest turns if payload exceeds CursorWindow safety ceiling (1.45 MiB < 2 MiB hard Android limit).
        while (serialized.toByteArray(Charsets.UTF_8).size > MAX_ROW_PAYLOAD_BYTES && kept.size > 1) {
            truncated = true
            val drop = maxOf(1, kept.size / 4)
            kept = kept.drop(drop)
            serialized = buildPayload(kept, isTruncated = true)
        }
        if (serialized.toByteArray(Charsets.UTF_8).size > MAX_ROW_PAYLOAD_BYTES) {
            truncated = true
            serialized = buildPayload(emptyList(), isTruncated = true)
        }
        val persistedSeq = if (truncated) 0L else mergedSeq
        return persistedSeq to serialized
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
        json: Json = Json { ignoreUnknownKeys = true },
    ): Pair<Long, String>? {
        val baseObj = baseRaw?.let { runCatching { json.parseToJsonElement(it) as? JsonObject }.getOrNull() }
        val baseSeq = (baseObj?.get("seq") as? JsonPrimitive)?.longOrNull ?: 0L

        when (method) {
            "session/compactionUpdated" -> {
                if (baseObj == null) return null
                val compObj = params["compaction"] as? JsonObject ?: return null
                val compId = (compObj["id"] as? JsonPrimitive)?.contentOrNull ?: return null
                val afterSeq = (compObj["afterSeq"] as? JsonPrimitive)?.longOrNull ?: 0L
                val existingComps = (baseObj["compactions"] as? JsonArray)
                    ?.mapNotNull { it as? JsonObject }
                    ?.filterNot { (it["id"] as? JsonPrimitive)?.contentOrNull == compId }
                    .orEmpty()
                val nextSeq = maxOf(baseSeq, afterSeq)
                val rebuilt = buildJsonObject {
                    for ((k, v) in baseObj) {
                        if (k != "compactions" && k != "seq") put(k, v)
                    }
                    put("seq", nextSeq)
                    put("compactions", buildJsonArray {
                        existingComps.forEach(::add)
                        add(compObj)
                    })
                }
                return mergeSubscribePayload(baseRaw = null, delta = rebuilt, json = json)
            }
            "session/markersUpdated" -> {
                if (baseObj == null) return null
                val markersArr = params["markers"] as? JsonArray ?: return null
                val seq = (params["seq"] as? JsonPrimitive)?.longOrNull ?: 0L
                if (seq > 0L && seq < baseSeq) return null
                val nextSeq = maxOf(baseSeq, seq)
                val rebuilt = buildJsonObject {
                    for ((k, v) in baseObj) {
                        if (k != "markers" && k != "seq") put(k, v)
                    }
                    put("seq", nextSeq)
                    if (markersArr.isNotEmpty()) put("markers", markersArr)
                }
                return mergeSubscribePayload(baseRaw = null, delta = rebuilt, json = json)
            }
            "session/statsUpdated" -> {
                if (baseObj == null) return null
                val statsObj = params["stats"] as? JsonObject ?: return null
                val rebuilt = buildJsonObject {
                    for ((k, v) in baseObj) {
                        if (k != "stats") put(k, v)
                    }
                    put("stats", statsObj)
                }
                return mergeSubscribePayload(baseRaw = null, delta = rebuilt, json = json)
            }
        }

        // Never synthesize a high-water-mark cache row without an existing baseline snapshot;
        // doing so would cause online reconnects to pass `afterSeq = seq` and permanently hide prior turns (P1-34).
        if (baseObj == null) return null
        val seq = (params["seq"] as? JsonPrimitive)?.longOrNull ?: return null
        if (seq <= baseSeq) return null
        val orderedTurns = LinkedHashMap<String, JsonObject>()
        var anonymousIdx = 0
        (baseObj?.get("turns") as? JsonArray)?.forEach { el ->
            val entry = el as? JsonObject ?: return@forEach
            val tid = (entry["turn"] as? JsonObject)?.get("id")?.let { (it as? JsonPrimitive)?.contentOrNull }
                ?: "__anon_${anonymousIdx++}"
            orderedTurns[tid] = entry
        }
        when (method) {
            "turn/started", "turn/completed" -> {
                val turnObj = params["turn"] as? JsonObject ?: return null
                val tid = (turnObj["id"] as? JsonPrimitive)?.contentOrNull ?: return null
                val existingItems = orderedTurns[tid]?.get("items") as? JsonArray ?: buildJsonArray {}
                orderedTurns[tid] = buildJsonObject {
                    put("turn", turnObj)
                    put("items", existingItems)
                }
            }
            "item/started", "item/completed" -> {
                val tid = (params["turnId"] as? JsonPrimitive)?.contentOrNull ?: return null
                val itemObj = params["item"] as? JsonObject ?: return null
                val itemId = (itemObj["id"] as? JsonPrimitive)?.contentOrNull ?: return null
                val existingEntry = orderedTurns[tid]
                val turnObj = existingEntry?.get("turn") as? JsonObject ?: buildJsonObject {
                    put("id", tid)
                    put("status", "running")
                    put("startedAt", (itemObj["startedAt"] as? JsonPrimitive)?.longOrNull ?: 0L)
                }
                val itemsMap = LinkedHashMap<String, JsonObject>()
                (existingEntry?.get("items") as? JsonArray)?.forEach { el ->
                    val io = el as? JsonObject ?: return@forEach
                    val iid = (io["id"] as? JsonPrimitive)?.contentOrNull ?: return@forEach
                    itemsMap[iid] = io
                }
                itemsMap[itemId] = itemObj
                orderedTurns[tid] = buildJsonObject {
                    put("turn", turnObj)
                    put("items", buildJsonArray { itemsMap.values.forEach(::add) })
                }
            }
            "session/rewound" -> {
                val removed = (params["removedTurnIds"] as? JsonArray)
                    ?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }
                    ?.toSet()
                    .orEmpty()
                for (tid in removed) orderedTurns.remove(tid)
            }
            else -> return null
        }
        val rebuilt = buildJsonObject {
            if (baseObj != null) {
                for ((k, v) in baseObj) {
                    if (k == "turns" || k == "seq") continue
                    if (method == "session/rewound" && (k == "compactions" || k == "markers" || k == "todos")) continue
                    put(k, v)
                }
            }
            if (method == "session/rewound") {
                val nextComps = params["compactions"] as? JsonArray
                if (nextComps != null && nextComps.isNotEmpty()) put("compactions", nextComps)
                val nextMarkers = params["markers"] as? JsonArray
                if (nextMarkers != null && nextMarkers.isNotEmpty()) put("markers", nextMarkers)
                val nextTodos = params["todos"]
                if (nextTodos != null && nextTodos !is JsonNull) put("todos", nextTodos)
            }
            put("seq", seq)
            put("turns", buildJsonArray { orderedTurns.values.forEach(::add) })
        }
        return mergeSubscribePayload(baseRaw = null, delta = rebuilt, json = json)
    }
}

/** In-memory [RemoteOfflineCache] implementation for pure JVM unit tests. */
class InMemoryRemoteOfflineCache(
    private val json: Json = Json { ignoreUnknownKeys = true },
) : RemoteOfflineCache {
    @Volatile private var sessionsRaw: String? = null
    private val contents = ConcurrentHashMap<String, Pair<Long, String>>()

    override fun saveSessionsRaw(rawSessionsArrayJson: String) {
        val redacted = SecretRedactor.redact(rawSessionsArrayJson)
        if (redacted.toByteArray(Charsets.UTF_8).size <= RemoteOfflineCacheCodec.MAX_ROW_PAYLOAD_BYTES) {
            sessionsRaw = redacted
        }
    }

    override fun loadSessions(): List<SessionSummary> {
        val raw = sessionsRaw ?: return emptyList()
        val arr = runCatching { json.parseToJsonElement(raw) as? JsonArray }.getOrNull() ?: return emptyList()
        return arr.mapNotNull { (it as? JsonObject)?.let(RemoteProtocolCodec::parseSessionSummary) }
            .filter { it.archivedAt == null }
            .sortedWith(compareByDescending<SessionSummary> { it.pinned }.thenByDescending { it.lastActivityAt })
    }

    override fun saveSessionContentRaw(sessionId: String, seq: Long, rawSubscribeJson: String, alreadyRedacted: Boolean) {
        val redacted = if (alreadyRedacted) rawSubscribeJson else SecretRedactor.redact(rawSubscribeJson)
        if (redacted.toByteArray(Charsets.UTF_8).size <= RemoteOfflineCacheCodec.MAX_ROW_PAYLOAD_BYTES) {
            contents[sessionId] = seq to redacted
        }
    }

    override fun loadSessionContentRaw(sessionId: String): String? = contents[sessionId]?.second

    override fun loadSessionContent(sessionId: String): SessionContent? {
        val raw = contents[sessionId]?.second ?: return null
        val obj = runCatching { json.parseToJsonElement(raw) as? JsonObject }.getOrNull() ?: return null
        return RemoteProtocolCodec.parseSessionContent(obj)
    }

    override fun getCachedSeq(sessionId: String): Long? = contents[sessionId]?.first

    override fun clear() {
        sessionsRaw = null
        contents.clear()
    }
}

/**
 * WAL-enabled, synchronized, secret-redacted SQLite offline read cache persisted in app-private storage
 * (`sokami_remote_cache.db`). All payloads are capped strictly below Android's 2 MiB CursorWindow ceiling.
 */
class SqliteRemoteOfflineCache(
    context: Context,
    private val json: Json = Json { ignoreUnknownKeys = true },
) : SQLiteOpenHelper(context, DB_NAME, null, DB_VERSION), RemoteOfflineCache {
    private val dbLock = Any()

    override fun onConfigure(db: SQLiteDatabase) {
        super.onConfigure(db)
        runCatching { db.enableWriteAheadLogging() }
    }

    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL(
            """
            CREATE TABLE remote_meta (
                key TEXT PRIMARY KEY,
                payload TEXT NOT NULL,
                updated_at INTEGER NOT NULL
            )
            """.trimIndent(),
        )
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

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) = Unit

    override fun saveSessionsRaw(rawSessionsArrayJson: String) {
        val redacted = SecretRedactor.redact(rawSessionsArrayJson)
        if (redacted.toByteArray(Charsets.UTF_8).size > RemoteOfflineCacheCodec.MAX_ROW_PAYLOAD_BYTES) return
        synchronized(dbLock) {
            runCatching {
                val db = writableDatabase
                db.beginTransaction()
                try {
                    db.insertWithOnConflict(
                        "remote_meta",
                        null,
                        ContentValues().apply {
                            put("key", KEY_SESSIONS)
                            put("payload", redacted)
                            put("updated_at", System.currentTimeMillis())
                        },
                        SQLiteDatabase.CONFLICT_REPLACE,
                    )
                    db.setTransactionSuccessful()
                } finally {
                    db.endTransaction()
                }
            }
        }
    }

    override fun loadSessions(): List<SessionSummary> {
        val raw = runCatching {
            readableDatabase.rawQuery(
                "SELECT payload FROM remote_meta WHERE key = ? LIMIT 1",
                arrayOf(KEY_SESSIONS),
            ).use { c -> if (c.moveToFirst()) c.getString(0) else null }
        }.getOrNull() ?: return emptyList()
        val arr = runCatching { json.parseToJsonElement(raw) as? JsonArray }.getOrNull() ?: return emptyList()
        return arr.mapNotNull { (it as? JsonObject)?.let(RemoteProtocolCodec::parseSessionSummary) }
            .filter { it.archivedAt == null }
            .sortedWith(compareByDescending<SessionSummary> { it.pinned }.thenByDescending { it.lastActivityAt })
    }

    override fun saveSessionContentRaw(sessionId: String, seq: Long, rawSubscribeJson: String, alreadyRedacted: Boolean) {
        val redacted = if (alreadyRedacted) rawSubscribeJson else SecretRedactor.redact(rawSubscribeJson)
        if (redacted.toByteArray(Charsets.UTF_8).size > RemoteOfflineCacheCodec.MAX_ROW_PAYLOAD_BYTES) return
        synchronized(dbLock) {
            runCatching {
                val db = writableDatabase
                db.beginTransaction()
                try {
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
                    db.setTransactionSuccessful()
                } finally {
                    db.endTransaction()
                }
            }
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
            runCatching {
                val db = writableDatabase
                db.beginTransaction()
                try {
                    db.delete("remote_meta", null, null)
                    db.delete("remote_session_content", null, null)
                    db.setTransactionSuccessful()
                } finally {
                    db.endTransaction()
                }
            }
        }
    }

    companion object {
        private const val DB_NAME = "sokami_remote_cache.db"
        private const val DB_VERSION = 1
        private const val KEY_SESSIONS = "sessions"
    }
}
