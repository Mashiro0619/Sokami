package com.mashiro.sokami.localagent

import android.content.ContentValues
import android.database.sqlite.SQLiteDatabase
import com.mashiro.sokami.core.CompactionCheckpoint
import com.mashiro.sokami.core.ConversationItem
import com.mashiro.sokami.core.InterruptReason
import com.mashiro.sokami.core.SecretStore
import com.mashiro.sokami.core.SessionContent
import com.mashiro.sokami.core.SessionReducer
import com.mashiro.sokami.core.Turn
import com.mashiro.sokami.core.TurnEntry
import com.mashiro.sokami.core.TurnStatus

/** Turn, item, FTS indexing, and atomic WAL snapshot loading for [SqliteLocalAgentStore]. */
internal class SqliteTurnItemStoreOps(
    private val helper: SqliteLocalAgentStore,
    private val writeLock: Any,
) {
    private data class RawLoadedItem(
        val id: String,
        val turnId: String,
        val startedAt: Long,
        val completedAt: Long?,
        val payloadJson: String,
        val sensitiveLabel: String?,
        val sensitiveEnc: String?,
    )

    fun readContextSlice(sessionId: String, fromSeq: Long): LocalAgentStore.ContextSlice {
        val turns = linkedMapOf<String, Turn>()
        val items = mutableMapOf<String, MutableList<ConversationItem>>()
        val seqs = linkedMapOf<String, Long>()
        var through = fromSeq - 1
        // The turn engine calls this between steps, after all tool results and steers are committed.
        // The per-session creation sequence stays fixed when an in-flight item is finalized.
        helper.readableDatabase.rawQuery(
            """
            SELECT i.seq, i.id, i.turn_id, i.started_at, i.completed_at, i.payload_json, i.sensitive_label,
                   i.sensitive_enc, t.started_at, t.status, t.retry_of
            FROM items i JOIN turns t ON t.id = i.turn_id AND t.session_id = i.session_id
            WHERE i.session_id = ? AND i.seq >= ?
            ORDER BY i.seq ASC, i.started_at ASC
            """.trimIndent(),
            arrayOf(sessionId, fromSeq.toString()),
        ).use { cursor ->
            while (cursor.moveToNext()) {
                val id = cursor.getString(1)
                val turnId = cursor.getString(2)
                through = cursor.getLong(0)
                seqs[id] = through
                if (turnId !in turns) {
                    turns[turnId] = Turn(
                        id = turnId, startedAt = cursor.getLong(8), status = TurnStatus.fromWire(cursor.getString(9)),
                        retryOf = cursor.getString(10),
                    )
                }
                val item = decodeItem(
                    id, cursor.getLong(3), if (cursor.isNull(4)) null else cursor.getLong(4),
                    cursor.getString(5), cursor.getString(6), cursor.getString(7), secrets = null,
                ).first
                items.getOrPut(turnId) { mutableListOf() }.add(item)
            }
        }
        return LocalAgentStore.ContextSlice(
            SessionContent(through, turns.values.map { TurnEntry(it, items.getValue(it.id)) }),
            seqs,
        )
    }

    fun loadSessionContent(sessionId: String, secrets: SecretStore): SessionContent {
        val db = helper.readableDatabase
        var seq = 0L
        val turns = mutableListOf<Turn>()
        val rawItems = mutableListOf<RawLoadedItem>()
        val compactions = mutableListOf<CompactionCheckpoint>()
        // Capture an atomic WAL snapshot without holding writeLock or running Keystore IPC inside SQLite.
        db.beginTransactionNonExclusive()
        try {
            db.rawQuery("SELECT seq FROM sessions WHERE id = ?", arrayOf(sessionId)).use { c ->
                if (c.moveToFirst()) seq = c.getLong(0)
            }
            db.rawQuery(
                "SELECT id, status, interrupt_reason, error, started_at, completed_at, retry_of FROM turns WHERE session_id = ? ORDER BY started_at ASC, rowid ASC",
                arrayOf(sessionId),
            ).use { c ->
                while (c.moveToNext()) {
                    turns.add(
                        Turn(
                            id = c.getString(0),
                            status = TurnStatus.fromWire(c.getString(1)),
                            interruptReason = if (c.isNull(2)) null else InterruptReason.fromWire(c.getString(2)),
                            error = if (c.isNull(3)) null else c.getString(3),
                            startedAt = c.getLong(4),
                            completedAt = if (c.isNull(5)) null else c.getLong(5),
                            retryOf = if (c.isNull(6)) null else c.getString(6),
                        ),
                    )
                }
            }
            db.rawQuery(
                "SELECT id, turn_id, started_at, completed_at, payload_json, sensitive_label, sensitive_enc FROM items WHERE session_id = ? ORDER BY seq ASC, started_at ASC",
                arrayOf(sessionId),
            ).use { c ->
                while (c.moveToNext()) {
                    rawItems.add(
                        RawLoadedItem(
                            id = c.getString(0),
                            turnId = c.getString(1),
                            startedAt = c.getLong(2),
                            completedAt = if (c.isNull(3)) null else c.getLong(3),
                            payloadJson = c.getString(4),
                            sensitiveLabel = if (c.isNull(5)) null else c.getString(5),
                            sensitiveEnc = if (c.isNull(6)) null else c.getString(6),
                        ),
                    )
                }
            }
            db.rawQuery(
                """
                SELECT id, after_turn_id, reset_after_seq, status, trigger_kind, summary, tokens_before, tokens_after, created_at, completed_at
                FROM session_compactions
                WHERE session_id = ?
                ORDER BY created_at ASC, rowid ASC
                """.trimIndent(),
                arrayOf(sessionId),
            ).use { c ->
                while (c.moveToNext()) {
                    compactions.add(
                        CompactionCheckpoint(
                            id = c.getString(0),
                            afterTurnId = if (c.isNull(1)) null else c.getString(1),
                            resetAfterSeq = if (c.isNull(2)) null else c.getLong(2),
                            status = c.getString(3),
                            trigger = c.getString(4),
                            summary = c.getString(5),
                            tokensBefore = if (c.isNull(6)) null else c.getInt(6),
                            tokensAfter = if (c.isNull(7)) null else c.getInt(7),
                            createdAt = c.getLong(8),
                            completedAt = if (c.isNull(9)) null else c.getLong(9),
                        ),
                    )
                }
            }
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }

        // Perform JSON decoding and Keystore readability probes strictly outside the SQLite transaction.
        val itemsByTurn = mutableMapOf<String, MutableList<ConversationItem>>()
        var anyUnreadable = false
        for (raw in rawItems) {
            val (item, unreadable) = decodeItem(
                id = raw.id,
                startedAt = raw.startedAt,
                completedAt = raw.completedAt,
                payloadJson = raw.payloadJson,
                sensitiveLabel = raw.sensitiveLabel,
                sensitiveEnc = raw.sensitiveEnc,
                secrets = secrets,
            )
            if (unreadable) anyUnreadable = true
            itemsByTurn.getOrPut(raw.turnId) { mutableListOf() }.add(item)
        }
        val entries = turns.map { t -> TurnEntry(t, itemsByTurn[t.id].orEmpty()) }
        return SessionContent(
            seq = seq,
            turns = entries,
            readOnlyUnreadable = anyUnreadable,
            todos = SessionReducer.deriveTodosFromTurns(entries),
            compactions = compactions,
        )
    }

    fun upsertTurn(sessionId: String, turn: Turn) {
        synchronized(writeLock) {
        val db = helper.writableDatabase
        db.beginTransaction()
        try {
            if (!sessionExistsInDb(db, sessionId)) {
                db.setTransactionSuccessful()
                return
            }
            val cv = ContentValues().apply {
                put("status", turn.status.wireValue)
                val ir = turn.interruptReason
                if (ir == null) putNull("interrupt_reason") else put("interrupt_reason", ir.wireValue)
                put("retry_of", turn.retryOf)
                if (turn.error == null) putNull("error") else put("error", turn.error)
                put("started_at", turn.startedAt)
                if (turn.completedAt == null) putNull("completed_at") else put("completed_at", turn.completedAt)
            }
            // NEVER use CONFLICT_REPLACE on `turns` — SQLite executes DELETE+INSERT which triggers ON DELETE CASCADE on `items`!
            val updated = db.update("turns", cv, "id = ? AND session_id = ?", arrayOf(turn.id, sessionId))
            if (updated == 0) {
                cv.put("id", turn.id)
                cv.put("session_id", sessionId)
                db.insertOrThrow("turns", null, cv)
            }
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
        }
    }

    internal fun sessionExistsInDb(db: SQLiteDatabase, sessionId: String): Boolean =
        db.rawQuery("SELECT 1 FROM sessions WHERE id = ? LIMIT 1", arrayOf(sessionId)).use { it.moveToFirst() }

    fun upsertItem(sessionId: String, turnId: String, item: ConversationItem, seq: Long) {
        synchronized(writeLock) {
        val db = helper.writableDatabase
        val (payload, ftsText) = encodeItemPayload(item)
        val completedAt = when (item) {
            is ConversationItem.UserMessage -> item.completedAt
            is ConversationItem.AssistantMessage -> item.completedAt
            is ConversationItem.ToolCall -> item.completedAt
            is ConversationItem.PlanProposal -> item.completedAt
            else -> null
        }
        val sensitive = (item as? ConversationItem.ToolCall)?.sensitive
        db.beginTransaction()
        try {
            if (!sessionExistsInDb(db, sessionId)) {
                db.setTransactionSuccessful()
                return
            }
            val cv = ContentValues().apply {
                put("started_at", item.startedAt)
                if (completedAt == null) putNull("completed_at") else put("completed_at", completedAt)
                put("payload_json", payload)
                if (sensitive == null) {
                    putNull("sensitive_label")
                    putNull("sensitive_enc")
                } else {
                    put("sensitive_label", sensitive.placeholderLabel)
                    put("sensitive_enc", sensitive.encryptedPayload)
                }
            }
            // Preserve original creation `seq` on UPDATE so completion never reorders timeline items on reload!
            val updated = db.update("items", cv, "id = ? AND turn_id = ?", arrayOf(item.id, turnId))
            if (updated == 0) {
                cv.put("id", item.id)
                cv.put("session_id", sessionId)
                cv.put("turn_id", turnId)
                cv.put("seq", seq)
                db.insertOrThrow("items", null, cv)
            }
            // Update FTS index with non-sensitive text ONLY.
            db.delete("items_fts", "item_id = ?", arrayOf(item.id))
            if (ftsText.isNotBlank()) {
                val fcv = ContentValues().apply {
                    put("item_id", item.id)
                    put("session_id", sessionId)
                    put("text", ftsText)
                }
                db.insert("items_fts", null, fcv)
            }
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
        }
    }

    fun upsertTurnWithSeq(sessionId: String, turn: Turn): Long {
        return synchronized(writeLock) {
        val db = helper.writableDatabase
        db.beginTransaction()
        try {
            if (!sessionExistsInDb(db, sessionId)) {
                db.setTransactionSuccessful()
                return 0L
            }
            val seq = nextSeqInTx(db, sessionId)
            val cv = ContentValues().apply {
                put("status", turn.status.wireValue)
                val ir = turn.interruptReason
                if (ir == null) putNull("interrupt_reason") else put("interrupt_reason", ir.wireValue)
                put("retry_of", turn.retryOf)
                if (turn.error == null) putNull("error") else put("error", turn.error)
                put("started_at", turn.startedAt)
                if (turn.completedAt == null) putNull("completed_at") else put("completed_at", turn.completedAt)
            }
            val updated = db.update("turns", cv, "id = ? AND session_id = ?", arrayOf(turn.id, sessionId))
            if (updated == 0) {
                cv.put("id", turn.id)
                cv.put("session_id", sessionId)
                db.insertOrThrow("turns", null, cv)
            }
            db.setTransactionSuccessful()
            seq
        } finally {
            db.endTransaction()
        }
        }
    }

    fun upsertItemWithSeq(sessionId: String, turnId: String, item: ConversationItem): Long {
        return synchronized(writeLock) {
        val db = helper.writableDatabase
        val (payload, ftsText) = encodeItemPayload(item)
        val completedAt = when (item) {
            is ConversationItem.UserMessage -> item.completedAt
            is ConversationItem.AssistantMessage -> item.completedAt
            is ConversationItem.ToolCall -> item.completedAt
            is ConversationItem.PlanProposal -> item.completedAt
            else -> null
        }
        val sensitive = (item as? ConversationItem.ToolCall)?.sensitive
        db.beginTransaction()
        try {
            if (!sessionExistsInDb(db, sessionId)) {
                db.setTransactionSuccessful()
                return 0L
            }
            val seq = nextSeqInTx(db, sessionId)
            val cv = ContentValues().apply {
                put("started_at", item.startedAt)
                if (completedAt == null) putNull("completed_at") else put("completed_at", completedAt)
                put("payload_json", payload)
                if (sensitive == null) {
                    putNull("sensitive_label")
                    putNull("sensitive_enc")
                } else {
                    put("sensitive_label", sensitive.placeholderLabel)
                    put("sensitive_enc", sensitive.encryptedPayload)
                }
            }
            val updated = db.update("items", cv, "id = ? AND turn_id = ?", arrayOf(item.id, turnId))
            if (updated == 0) {
                cv.put("id", item.id)
                cv.put("session_id", sessionId)
                cv.put("turn_id", turnId)
                cv.put("seq", seq)
                db.insertOrThrow("items", null, cv)
            }
            if (item is ConversationItem.UserMessage) {
                db.delete("pending_inputs", "session_id = ? AND id = ?", arrayOf(sessionId, item.id))
            }
            db.delete("items_fts", "item_id = ?", arrayOf(item.id))
            if (ftsText.isNotBlank()) {
                val fcv = ContentValues().apply {
                    put("item_id", item.id)
                    put("session_id", sessionId)
                    put("text", ftsText)
                }
                db.insert("items_fts", null, fcv)
            }
            db.setTransactionSuccessful()
            seq
        } finally {
            db.endTransaction()
        }
        }
    }

    private fun nextSeqInTx(db: SQLiteDatabase, sessionId: String): Long {
        var cur = 0L
        db.rawQuery("SELECT seq FROM sessions WHERE id = ?", arrayOf(sessionId)).use { c ->
            if (c.moveToFirst()) cur = c.getLong(0)
        }
        val next = cur + 1L
        val cv = ContentValues().apply { put("seq", next) }
        db.update("sessions", cv, "id = ?", arrayOf(sessionId))
        return next
    }

    fun nextSeq(sessionId: String): Long = synchronized(writeLock) {
        val db = helper.writableDatabase
        db.beginTransaction()
        try {
            val next = nextSeqInTx(db, sessionId)
            db.setTransactionSuccessful()
            next
        } finally {
            db.endTransaction()
        }
    }
}
