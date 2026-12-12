package com.mashiro.sokami.localagent

import android.content.ContentValues
import android.database.sqlite.SQLiteDatabase
import com.mashiro.sokami.core.CompactionCheckpoint
import com.mashiro.sokami.core.ConversationItem
import com.mashiro.sokami.core.InterruptReason
import com.mashiro.sokami.core.LastTurnSummary
import com.mashiro.sokami.core.PermissionMode
import com.mashiro.sokami.core.PlanProposalStatus
import com.mashiro.sokami.core.ReasoningLevel
import com.mashiro.sokami.core.SearchHit
import com.mashiro.sokami.core.SecretStore
import com.mashiro.sokami.core.SessionContent
import com.mashiro.sokami.core.SessionReducer
import com.mashiro.sokami.core.SessionSummary
import com.mashiro.sokami.core.Turn
import com.mashiro.sokami.core.TurnEntry
import com.mashiro.sokami.core.TurnStatus
import kotlinx.serialization.encodeToString
import java.util.UUID

/** Session, turn, item, FTS search, draft, rewind, and fork SQLite operations for [SqliteLocalAgentStore]. */
internal class SqliteSessionStoreOps(
    private val helper: SqliteLocalAgentStore,
    private val writeLock: Any,
) {
    fun listSessions(): List<SessionSummary> {
        val out = mutableListOf<SessionSummary>()
        helper.readableDatabase.rawQuery(
            "SELECT id, title, model_id, reasoning, created_at, last_activity_at, last_turn_id, last_turn_status, last_turn_interrupt, read_only_reason, pinned, archived_at, tags_json, parent_session_id FROM sessions ORDER BY pinned DESC, last_activity_at DESC",
            null,
        ).use { c ->
            while (c.moveToNext()) {
                val lt = if (!c.isNull(6)) {
                    LastTurnSummary(
                        id = c.getString(6),
                        status = TurnStatus.fromWire(c.getString(7)),
                        interruptReason = if (c.isNull(8)) null else InterruptReason.fromWire(c.getString(8)),
                    )
                } else null
                val tags = runCatching {
                    storeJson.decodeFromString<List<String>>(c.getString(12))
                }.getOrDefault(emptyList())
                out.add(
                    SessionSummary(
                        id = c.getString(0),
                        title = c.getString(1),
                        modelId = c.getString(2),
                        reasoning = ReasoningLevel.fromWire(c.getString(3)),
                        createdAt = c.getLong(4),
                        lastActivityAt = c.getLong(5),
                        lastTurn = lt,
                        readOnlyReason = if (c.isNull(9)) null else c.getString(9),
                        pinned = c.getInt(10) != 0,
                        archivedAt = if (c.isNull(11)) null else c.getLong(11),
                        tags = tags,
                        parentSessionId = if (c.isNull(13)) null else c.getString(13),
                    ),
                )
            }
        }
        return out
    }

    fun searchSessions(query: String): List<SessionSummary> {
        val clean = query.trim()
        val all = listSessions()
        if (clean.isEmpty()) return all
        val matchedIds = mutableSetOf<String>()
        val lower = clean.lowercase()
        all.filter { it.title.lowercase().contains(lower) }.forEach { matchedIds.add(it.id) }
        // Safe sanitized FTS + CJK substring search on non-sensitive `items_fts.text` ONLY.
        val token = clean.replace("\u0000", "").replace("\"", "").trim()
        if (token.isNotEmpty()) {
            runCatching {
                helper.readableDatabase.rawQuery(
                    "SELECT DISTINCT session_id FROM items_fts WHERE text MATCH ? LIMIT 50",
                    arrayOf("\"$token\""),
                ).use { c ->
                    while (c.moveToNext()) matchedIds.add(c.getString(0))
                }
            }
            val escaped = token.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
            runCatching {
                helper.readableDatabase.rawQuery(
                    "SELECT DISTINCT session_id FROM items_fts WHERE text LIKE ? ESCAPE '\\' LIMIT 50",
                    arrayOf("%$escaped%"),
                ).use { c ->
                    while (c.moveToNext()) matchedIds.add(c.getString(0))
                }
            }
        }
        return all.filter { it.id in matchedIds }
    }

    fun searchMessages(query: String, limit: Int): List<SearchHit> {
        val clean = query.trim()
        if (clean.isEmpty()) return emptyList()
        val sessionsById = listSessions().associateBy { it.id }
        val hits = linkedMapOf<String, SearchHit>()
        val token = clean.replace("\u0000", "").replace("\"", "").trim()
        if (token.isNotEmpty()) {
            fun addRow(itemId: String, sessionId: String, text: String, turnId: String?) {
                if (hits.size >= limit || itemId in hits) return
                val session = sessionsById[sessionId] ?: return
                hits[itemId] = SearchHit(
                    sessionId = sessionId,
                    sessionTitle = session.title,
                    turnId = turnId,
                    itemId = itemId,
                    snippet = buildSearchSnippet(text, token),
                    lastActivityAt = session.lastActivityAt,
                )
            }
            runCatching {
                helper.readableDatabase.rawQuery(
                    """
                    SELECT f.item_id, f.session_id, f.text, i.turn_id
                    FROM items_fts f
                    LEFT JOIN items i ON i.id = f.item_id
                    WHERE f.text MATCH ?
                    LIMIT ?
                    """.trimIndent(),
                    arrayOf("\"$token\"", limit.toString()),
                ).use { c ->
                    while (c.moveToNext()) {
                        addRow(c.getString(0), c.getString(1), c.getString(2), if (c.isNull(3)) null else c.getString(3))
                    }
                }
            }
            if (hits.size < limit) {
                val escaped = token.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
                runCatching {
                    helper.readableDatabase.rawQuery(
                        """
                        SELECT f.item_id, f.session_id, f.text, i.turn_id
                        FROM items_fts f
                        LEFT JOIN items i ON i.id = f.item_id
                        WHERE f.text LIKE ? ESCAPE '\'
                        LIMIT ?
                        """.trimIndent(),
                        arrayOf("%$escaped%", limit.toString()),
                    ).use { c ->
                        while (c.moveToNext()) {
                            addRow(c.getString(0), c.getString(1), c.getString(2), if (c.isNull(3)) null else c.getString(3))
                        }
                    }
                }
            }
        }
        // Include title matches not already represented
        val lower = clean.lowercase()
        for (s in sessionsById.values) {
            if (hits.size >= limit) break
            if (s.title.lowercase().contains(lower) && hits.values.none { it.sessionId == s.id }) {
                hits["title:${s.id}"] = SearchHit(
                    sessionId = s.id,
                    sessionTitle = s.title,
                    snippet = s.title,
                    lastActivityAt = s.lastActivityAt,
                )
            }
        }
        return hits.values.sortedByDescending { it.lastActivityAt }
    }

    fun createSession(summary: SessionSummary, permissionMode: PermissionMode) = synchronized(writeLock) {
        val cv = ContentValues().apply {
            put("id", summary.id)
            put("title", summary.title)
            put("model_id", summary.modelId)
            put("reasoning", summary.reasoning.wireValue)
            put("permission_mode", permissionMode.wireValue)
            put("seq", 0L)
            put("created_at", summary.createdAt)
            put("last_activity_at", summary.lastActivityAt)
            put("pinned", if (summary.pinned) 1 else 0)
            if (summary.archivedAt == null) putNull("archived_at") else put("archived_at", summary.archivedAt)
            put("tags_json", storeJson.encodeToString(summary.tags))
            if (summary.parentSessionId == null) putNull("parent_session_id") else put("parent_session_id", summary.parentSessionId)
        }
        helper.writableDatabase.insertOrThrow("sessions", null, cv)
        Unit
    }

    fun renameSession(sessionId: String, title: String) = synchronized(writeLock) {
        val cv = ContentValues().apply { put("title", title.take(100)) }
        helper.writableDatabase.update("sessions", cv, "id = ?", arrayOf(sessionId))
        Unit
    }

    fun renameSessionIfNotUserRenamed(sessionId: String, title: String): Boolean {
        return synchronized(writeLock) {
        val db = helper.writableDatabase
        db.beginTransaction()
        try {
            val renamedByUser = db.rawQuery(
                "SELECT 1 FROM agent_kv WHERE k = ? LIMIT 1",
                arrayOf("session_renamed:$sessionId"),
            ).use { it.moveToFirst() }
            if (renamedByUser) {
                db.setTransactionSuccessful()
                return false
            }
            val cv = ContentValues().apply { put("title", title.take(100)) }
            val updated = db.update("sessions", cv, "id = ?", arrayOf(sessionId))
            db.setTransactionSuccessful()
            updated > 0
        } finally {
            db.endTransaction()
        }
        }
    }

    fun updateSessionModel(sessionId: String, modelId: String, reasoning: ReasoningLevel) = synchronized(writeLock) {
        val cv = ContentValues().apply {
            put("model_id", modelId)
            put("reasoning", reasoning.wireValue)
        }
        helper.writableDatabase.update("sessions", cv, "id = ?", arrayOf(sessionId))
        Unit
    }

    fun updateSessionMeta(
        sessionId: String,
        pinned: Boolean?,
        archivedAt: Long?,
        clearArchive: Boolean,
        tags: List<String>?,
    ) = synchronized(writeLock) {
        val cv = ContentValues()
        if (pinned != null) cv.put("pinned", if (pinned) 1 else 0)
        if (clearArchive) cv.putNull("archived_at")
        else if (archivedAt != null) cv.put("archived_at", archivedAt)
        if (tags != null) cv.put("tags_json", storeJson.encodeToString(tags))
        if (cv.size() > 0) {
            helper.writableDatabase.update("sessions", cv, "id = ?", arrayOf(sessionId))
        }
    }

    fun touchSession(sessionId: String, lastActivityAt: Long, lastTurn: LastTurnSummary?) = synchronized(writeLock) {
        val cv = ContentValues().apply {
            put("last_activity_at", lastActivityAt)
            if (lastTurn != null) {
                put("last_turn_id", lastTurn.id)
                put("last_turn_status", lastTurn.status.wireValue)
                val ir = lastTurn.interruptReason
                if (ir == null) putNull("last_turn_interrupt")
                else put("last_turn_interrupt", ir.wireValue)
            }
        }
        helper.writableDatabase.update("sessions", cv, "id = ?", arrayOf(sessionId))
        Unit
    }

    fun markSessionReadOnly(sessionId: String, reason: String) = synchronized(writeLock) {
        val cv = ContentValues().apply { put("read_only_reason", reason) }
        helper.writableDatabase.update("sessions", cv, "id = ?", arrayOf(sessionId))
        Unit
    }

    fun deleteSession(sessionId: String) = synchronized(writeLock) {
        val db = helper.writableDatabase
        db.beginTransaction()
        try {
            db.delete("items_fts", "session_id = ?", arrayOf(sessionId))
            db.delete("drafts", "session_key = ? OR session_key = ?", arrayOf(sessionId, "local:$sessionId"))
            for (prefix in SqliteLocalAgentStore.SESSION_KV_PREFIXES) {
                db.delete("agent_kv", "k = ?", arrayOf("$prefix$sessionId"))
            }
            db.delete("sessions", "id = ?", arrayOf(sessionId))
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    fun deleteTurnsFrom(sessionId: String, fromTurnId: String): List<String> {
        return synchronized(writeLock) {
        val db = helper.writableDatabase
        val removedItemIds = mutableListOf<String>()
        db.beginTransaction()
        try {
            val orderedTurnIds = mutableListOf<String>()
            db.rawQuery(
                "SELECT id FROM turns WHERE session_id = ? ORDER BY started_at ASC, rowid ASC",
                arrayOf(sessionId),
            ).use { c ->
                while (c.moveToNext()) orderedTurnIds.add(c.getString(0))
            }
            val startIdx = orderedTurnIds.indexOf(fromTurnId)
            if (startIdx < 0) {
                db.setTransactionSuccessful()
                return emptyList()
            }
            val survivingTurnIds = orderedTurnIds.subList(0, startIdx).toSet()
            val toDelete = orderedTurnIds.subList(startIdx, orderedTurnIds.size)
            for (tid in toDelete) {
                db.rawQuery("SELECT id FROM items WHERE turn_id = ?", arrayOf(tid)).use { c ->
                    while (c.moveToNext()) removedItemIds.add(c.getString(0))
                }
            }
            for (iid in removedItemIds) {
                db.delete("items_fts", "item_id = ?", arrayOf(iid))
            }
            for (tid in toDelete) {
                db.delete("turns", "id = ? AND session_id = ?", arrayOf(tid, sessionId))
            }
            // Prune compaction checkpoints anchored on deleted/non-surviving turns (or all if no turns survive).
            val compactionsToRemove = mutableListOf<String>()
            db.rawQuery(
                "SELECT id, after_turn_id FROM session_compactions WHERE session_id = ?",
                arrayOf(sessionId),
            ).use { c ->
                while (c.moveToNext()) {
                    val cid = c.getString(0)
                    val afterTid = if (c.isNull(1)) null else c.getString(1)
                    val keep = if (afterTid == null) survivingTurnIds.isNotEmpty() else afterTid in survivingTurnIds
                    if (!keep) compactionsToRemove.add(cid)
                }
            }
            for (cid in compactionsToRemove) {
                db.delete("session_compactions", "id = ? AND session_id = ?", arrayOf(cid, sessionId))
            }
            // Recompute context_reset_item_seq and compaction_summary from surviving checkpoints & APPROVED_CLEAR plans.
            var latestCompSeq: Long? = null
            var latestCompSummary: String? = null
            db.rawQuery(
                """
                SELECT after_turn_id, reset_after_seq, summary
                FROM session_compactions
                WHERE session_id = ? AND status = 'completed'
                ORDER BY created_at DESC, rowid DESC
                LIMIT 1
                """.trimIndent(),
                arrayOf(sessionId),
            ).use { c ->
                if (c.moveToFirst()) {
                    val afterTid = if (c.isNull(0)) null else c.getString(0)
                    val storedResetSeq = if (c.isNull(1)) null else c.getLong(1)
                    val summaryText = c.getString(2).takeIf { it.isNotBlank() }
                    latestCompSeq = storedResetSeq ?: afterTid?.let { tid ->
                        db.rawQuery(
                            "SELECT MAX(seq) FROM items WHERE session_id = ? AND turn_id = ?",
                            arrayOf(sessionId, tid),
                        ).use { mc -> if (mc.moveToFirst() && !mc.isNull(0)) mc.getLong(0) else null }
                    }
                    latestCompSummary = summaryText
                }
            }
            var latestPlanClearSeq: Long? = null
            db.rawQuery(
                "SELECT seq, payload_json FROM items WHERE session_id = ? AND payload_json LIKE '%\"type\":\"planProposal\"%' ORDER BY seq DESC, rowid DESC",
                arrayOf(sessionId),
            ).use { c ->
                while (c.moveToNext()) {
                    val payload = runCatching { storeJson.decodeFromString<StoredItemPayload>(c.getString(1)) }.getOrNull()
                    if (payload?.type == "planProposal" && payload.status == PlanProposalStatus.APPROVED_CLEAR.wireValue) {
                        latestPlanClearSeq = c.getLong(0)
                        break
                    }
                }
            }
            val effectiveResetSeq: Long?
            val effectiveCompSummary: String?
            when {
                latestCompSeq != null && (latestPlanClearSeq == null || latestCompSeq >= latestPlanClearSeq) -> {
                    effectiveResetSeq = latestCompSeq
                    effectiveCompSummary = latestCompSummary
                }
                latestPlanClearSeq != null -> {
                    effectiveResetSeq = latestPlanClearSeq
                    effectiveCompSummary = null
                }
                else -> {
                    effectiveResetSeq = null
                    effectiveCompSummary = null
                }
            }
            // Refresh last_turn_* metadata on the session row.
            var lastId: String? = null
            var lastStatus: String? = null
            var lastInterrupt: String? = null
            db.rawQuery(
                "SELECT id, status, interrupt_reason FROM turns WHERE session_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1",
                arrayOf(sessionId),
            ).use { c ->
                if (c.moveToFirst()) {
                    lastId = c.getString(0)
                    lastStatus = c.getString(1)
                    lastInterrupt = if (c.isNull(2)) null else c.getString(2)
                }
            }
            val scv = ContentValues().apply {
                if (lastId == null) putNull("last_turn_id") else put("last_turn_id", lastId)
                if (lastStatus == null) putNull("last_turn_status") else put("last_turn_status", lastStatus)
                if (lastInterrupt == null) putNull("last_turn_interrupt") else put("last_turn_interrupt", lastInterrupt)
                if (effectiveResetSeq == null) putNull("context_reset_item_seq") else put("context_reset_item_seq", effectiveResetSeq)
                if (effectiveCompSummary == null) putNull("compaction_summary") else put("compaction_summary", effectiveCompSummary)
            }
            db.update("sessions", scv, "id = ?", arrayOf(sessionId))
            db.setTransactionSuccessful()
            removedItemIds
        } finally {
            db.endTransaction()
        }
        }
    }

    fun forkSessionCopy(sourceSessionId: String, newSummary: SessionSummary): Map<String, String> {
        return synchronized(writeLock) {
        val db = helper.writableDatabase
        val itemIdMap = linkedMapOf<String, String>()
        db.beginTransaction()
        try {
            var permMode = PermissionMode.WORKSPACE_AUTO.wireValue
            var sourceSeq = 0L
            var resetSeq: Long? = null
            var compactSummary: String? = null
            var exists = false
            db.rawQuery(
                "SELECT permission_mode, seq, context_reset_item_seq, compaction_summary FROM sessions WHERE id = ?",
                arrayOf(sourceSessionId),
            ).use { c ->
                if (c.moveToFirst()) {
                    exists = true
                    permMode = c.getString(0)
                    sourceSeq = c.getLong(1)
                    resetSeq = if (c.isNull(2)) null else c.getLong(2)
                    compactSummary = if (c.isNull(3)) null else c.getString(3)
                }
            }
            if (!exists) {
                db.setTransactionSuccessful()
                return emptyMap()
            }
            val turnIdMap = linkedMapOf<String, String>()
            val turnsToCopy = mutableListOf<ContentValues>()
            var lastTurnId: String? = null
            var lastTurnStatus: String? = null
            var lastTurnInterrupt: String? = null
            db.rawQuery(
                "SELECT id, status, interrupt_reason, error, started_at, completed_at FROM turns WHERE session_id = ? ORDER BY started_at ASC, rowid ASC",
                arrayOf(sourceSessionId),
            ).use { c ->
                while (c.moveToNext()) {
                    val oldTid = c.getString(0)
                    val newTid = "trn_${UUID.randomUUID().toString().replace("-", "").take(16)}"
                    turnIdMap[oldTid] = newTid
                    lastTurnId = newTid
                    lastTurnStatus = c.getString(1)
                    lastTurnInterrupt = if (c.isNull(2)) null else c.getString(2)
                    turnsToCopy.add(
                        ContentValues().apply {
                            put("id", newTid)
                            put("session_id", newSummary.id)
                            put("status", c.getString(1))
                            if (c.isNull(2)) putNull("interrupt_reason") else put("interrupt_reason", c.getString(2))
                            if (c.isNull(3)) putNull("error") else put("error", c.getString(3))
                            put("started_at", c.getLong(4))
                            if (c.isNull(5)) putNull("completed_at") else put("completed_at", c.getLong(5))
                        },
                    )
                }
            }
            val scv = ContentValues().apply {
                put("id", newSummary.id)
                put("title", newSummary.title.take(100))
                put("model_id", newSummary.modelId)
                put("reasoning", newSummary.reasoning.wireValue)
                put("permission_mode", permMode)
                put("seq", sourceSeq)
                put("created_at", newSummary.createdAt)
                put("last_activity_at", newSummary.lastActivityAt)
                if (lastTurnId == null) putNull("last_turn_id") else put("last_turn_id", lastTurnId)
                if (lastTurnStatus == null) putNull("last_turn_status") else put("last_turn_status", lastTurnStatus)
                if (lastTurnInterrupt == null) putNull("last_turn_interrupt") else put("last_turn_interrupt", lastTurnInterrupt)
                if (resetSeq == null) putNull("context_reset_item_seq") else put("context_reset_item_seq", resetSeq)
                if (compactSummary == null) putNull("compaction_summary") else put("compaction_summary", compactSummary)
                put("pinned", 0)
                putNull("archived_at")
                put("tags_json", storeJson.encodeToString(newSummary.tags))
                val parentId = newSummary.parentSessionId ?: sourceSessionId
                put("parent_session_id", parentId)
            }
            db.insertOrThrow("sessions", null, scv)
            for (tcv in turnsToCopy) db.insertOrThrow("turns", null, tcv)
            val ftsByOldItem = mutableMapOf<String, String>()
            db.rawQuery("SELECT item_id, text FROM items_fts WHERE session_id = ?", arrayOf(sourceSessionId)).use { c ->
                while (c.moveToNext()) ftsByOldItem[c.getString(0)] = c.getString(1)
            }
            db.rawQuery(
                "SELECT id, turn_id, seq, started_at, completed_at, payload_json, sensitive_label, sensitive_enc FROM items WHERE session_id = ? ORDER BY seq ASC, started_at ASC",
                arrayOf(sourceSessionId),
            ).use { c ->
                while (c.moveToNext()) {
                    val oldIid = c.getString(0)
                    val newTid = turnIdMap[c.getString(1)] ?: continue
                    val newIid = "itm_${UUID.randomUUID().toString().replace("-", "").take(16)}"
                    itemIdMap[oldIid] = newIid
                    val icv = ContentValues().apply {
                        put("id", newIid)
                        put("session_id", newSummary.id)
                        put("turn_id", newTid)
                        put("seq", c.getLong(2))
                        put("started_at", c.getLong(3))
                        if (c.isNull(4)) putNull("completed_at") else put("completed_at", c.getLong(4))
                        put("payload_json", c.getString(5))
                        if (c.isNull(6)) putNull("sensitive_label") else put("sensitive_label", c.getString(6))
                        if (c.isNull(7)) putNull("sensitive_enc") else put("sensitive_enc", c.getString(7))
                    }
                    db.insertOrThrow("items", null, icv)
                    val ftsText = ftsByOldItem[oldIid]
                    if (!ftsText.isNullOrBlank()) {
                        db.insert(
                            "items_fts",
                            null,
                            ContentValues().apply {
                                put("item_id", newIid)
                                put("session_id", newSummary.id)
                                put("text", ftsText)
                            },
                        )
                    }
                }
            }
            // Copy compaction checkpoints with remapped `after_turn_id` and fresh checkpoint IDs.
            db.rawQuery(
                """
                SELECT after_turn_id, reset_after_seq, status, trigger_kind, summary, tokens_before, tokens_after, created_at, completed_at
                FROM session_compactions
                WHERE session_id = ?
                ORDER BY created_at ASC, rowid ASC
                """.trimIndent(),
                arrayOf(sourceSessionId),
            ).use { c ->
                while (c.moveToNext()) {
                    val oldAfter = if (c.isNull(0)) null else c.getString(0)
                    val mappedAfter = oldAfter?.let { turnIdMap[it] }
                    if (oldAfter != null && mappedAfter == null) continue
                    val ccv = ContentValues().apply {
                        put("id", "cmp_${UUID.randomUUID().toString().replace("-", "").take(16)}")
                        put("session_id", newSummary.id)
                        if (mappedAfter == null) putNull("after_turn_id") else put("after_turn_id", mappedAfter)
                        if (c.isNull(1)) putNull("reset_after_seq") else put("reset_after_seq", c.getLong(1))
                        put("status", c.getString(2))
                        put("trigger_kind", c.getString(3))
                        put("summary", c.getString(4))
                        if (c.isNull(5)) putNull("tokens_before") else put("tokens_before", c.getInt(5))
                        if (c.isNull(6)) putNull("tokens_after") else put("tokens_after", c.getInt(6))
                        put("created_at", c.getLong(7))
                        if (c.isNull(8)) putNull("completed_at") else put("completed_at", c.getLong(8))
                    }
                    db.insertOrThrow("session_compactions", null, ccv)
                }
            }
            // Preserve locked prompt snapshot and protect forked title from auto-title overwrite.
            for (prefix in listOf("session_prompt_snapshot:", "session_prompt_rev:", "session_prompt_body:")) {
                db.rawQuery("SELECT v FROM agent_kv WHERE k = ?", arrayOf("$prefix$sourceSessionId")).use { kc ->
                    if (kc.moveToFirst()) {
                        db.insertWithOnConflict(
                            "agent_kv",
                            null,
                            ContentValues().apply {
                                put("k", "$prefix${newSummary.id}")
                                put("v", kc.getString(0))
                            },
                            SQLiteDatabase.CONFLICT_REPLACE,
                        )
                    }
                }
            }
            if (newSummary.title.isNotBlank()) {
                db.insertWithOnConflict(
                    "agent_kv",
                    null,
                    ContentValues().apply {
                        put("k", "session_renamed:${newSummary.id}")
                        put("v", "1")
                    },
                    SQLiteDatabase.CONFLICT_REPLACE,
                )
            }
            db.setTransactionSuccessful()
            itemIdMap
        } finally {
            db.endTransaction()
        }
        }
    }

    fun getDraft(sessionKey: String): String {
        helper.readableDatabase.rawQuery("SELECT text FROM drafts WHERE session_key = ?", arrayOf(sessionKey)).use { c ->
            return if (c.moveToFirst()) c.getString(0) else ""
        }
    }

    fun setDraft(sessionKey: String, text: String) = synchronized(writeLock) {
        if (text.isEmpty()) {
            helper.writableDatabase.delete("drafts", "session_key = ?", arrayOf(sessionKey))
        } else {
            val cv = ContentValues().apply {
                put("session_key", sessionKey)
                put("text", text)
                put("updated_at", System.currentTimeMillis())
            }
            helper.writableDatabase.insertWithOnConflict("drafts", null, cv, SQLiteDatabase.CONFLICT_REPLACE)
        }
        Unit
    }

    fun getCompactionSummary(sessionId: String): String? {
        helper.readableDatabase.rawQuery("SELECT compaction_summary FROM sessions WHERE id = ?", arrayOf(sessionId)).use { c ->
            return if (c.moveToFirst() && !c.isNull(0)) c.getString(0) else null
        }
    }

    fun setCompactionSummary(sessionId: String, summary: String?) = synchronized(writeLock) {
        val cv = ContentValues().apply {
            if (summary.isNullOrBlank()) putNull("compaction_summary") else put("compaction_summary", summary)
        }
        helper.writableDatabase.update("sessions", cv, "id = ?", arrayOf(sessionId))
        Unit
    }

    fun sessionExists(sessionId: String): Boolean {
        helper.readableDatabase.rawQuery("SELECT 1 FROM sessions WHERE id = ? LIMIT 1", arrayOf(sessionId)).use { c ->
            return c.moveToFirst()
        }
    }

    fun getContextResetAfterSeq(sessionId: String): Long? {
        helper.readableDatabase.rawQuery("SELECT context_reset_item_seq FROM sessions WHERE id = ?", arrayOf(sessionId)).use { c ->
            return if (c.moveToFirst() && !c.isNull(0)) c.getLong(0) else null
        }
    }

    fun setContextResetAfterSeq(sessionId: String, seq: Long?) = synchronized(writeLock) {
        val cv = ContentValues().apply {
            if (seq == null) putNull("context_reset_item_seq") else put("context_reset_item_seq", seq)
        }
        helper.writableDatabase.update("sessions", cv, "id = ?", arrayOf(sessionId))
        Unit
    }

    fun getItemSeqMap(sessionId: String): Map<String, Long> {
        val out = linkedMapOf<String, Long>()
        helper.readableDatabase.rawQuery(
            "SELECT id, seq FROM items WHERE session_id = ? ORDER BY seq ASC, started_at ASC",
            arrayOf(sessionId),
        ).use { c ->
            while (c.moveToNext()) out[c.getString(0)] = c.getLong(1)
        }
        return out
    }

    fun getPermissionMode(sessionId: String): PermissionMode {
        helper.readableDatabase.rawQuery("SELECT permission_mode FROM sessions WHERE id = ?", arrayOf(sessionId)).use { c ->
            return if (c.moveToFirst()) PermissionMode.fromWire(c.getString(0)) else PermissionMode.WORKSPACE_AUTO
        }
    }

    fun setPermissionMode(sessionId: String, mode: PermissionMode) = synchronized(writeLock) {
        val cv = ContentValues().apply { put("permission_mode", mode.wireValue) }
        helper.writableDatabase.update("sessions", cv, "id = ?", arrayOf(sessionId))
        Unit
    }

}
