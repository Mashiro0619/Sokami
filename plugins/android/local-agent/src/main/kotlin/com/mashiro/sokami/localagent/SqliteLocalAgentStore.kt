package com.mashiro.sokami.localagent

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import com.mashiro.sokami.core.AuthMode
import com.mashiro.sokami.core.CompactionCheckpoint
import com.mashiro.sokami.core.ConversationItem
import com.mashiro.sokami.core.FileOpBatch
import com.mashiro.sokami.core.FileOpRecord
import com.mashiro.sokami.core.InterruptReason
import com.mashiro.sokami.core.LastTurnSummary
import com.mashiro.sokami.core.McpServerConfig
import com.mashiro.sokami.core.McpToolSpec
import com.mashiro.sokami.core.MemoryDocument
import com.mashiro.sokami.core.MemoryType
import com.mashiro.sokami.core.ModelConfig
import com.mashiro.sokami.core.ModelProtocol
import com.mashiro.sokami.core.ModelProviderConfig
import com.mashiro.sokami.core.PermissionMode
import com.mashiro.sokami.core.PlanProposalStatus
import com.mashiro.sokami.core.ReasoningLevel
import com.mashiro.sokami.core.QueueMode
import com.mashiro.sokami.core.SearchHit
import com.mashiro.sokami.core.SecretStore
import com.mashiro.sokami.core.SessionContent
import com.mashiro.sokami.core.SessionSummary
import com.mashiro.sokami.core.ToolCallStatus
import com.mashiro.sokami.core.Turn
import com.mashiro.sokami.core.TurnStatus
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** Android native SQLite + WAL + FTS5 local persistence store (zero external binaries/Room codegen). */
class SqliteLocalAgentStore(
    context: Context,
    dbName: String = "sokami_local.db",
) : SQLiteOpenHelper(context, dbName, null, SCHEMA_VERSION), LocalAgentStore {
    // Serializes writes while allowing concurrent WAL readers without blocking on writes or Keystore IPC.
    private val writeLock = Any()
    private val sessionOps = SqliteSessionStoreOps(this, writeLock)
    private val turnItemOps = SqliteTurnItemStoreOps(this, writeLock)

    override fun onConfigure(db: SQLiteDatabase) {
        super.onConfigure(db)
        db.setForeignKeyConstraintsEnabled(true)
        db.enableWriteAheadLogging()
    }

    override fun onCreate(db: SQLiteDatabase) = LocalStoreSchema.onCreate(db)

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) =
        LocalStoreSchema.onUpgrade(db, oldVersion, newVersion)

    override fun enqueueInput(input: LocalAgentStore.PendingInput) = synchronized(writeLock) {
        val row = ContentValues().apply {
            put("id", input.id)
            put("session_id", input.sessionId)
            put("text", input.text)
            put("mode", input.mode.wireValue)
            put("retry_of", input.retryOf)
            put("attachments_json", storeJson.encodeToString(input.attachments))
        }
        writableDatabase.insertOrThrow("pending_inputs", null, row)
        Unit
    }

    override fun pendingInputs(): List<LocalAgentStore.PendingInput> = buildList {
        readableDatabase.rawQuery(
            "SELECT id, session_id, text, mode, attachments_json, retry_of FROM pending_inputs ORDER BY rowid",
            null,
        ).use { rows ->
            while (rows.moveToNext()) {
                add(LocalAgentStore.PendingInput(
                    rows.getString(0), rows.getString(1), rows.getString(2),
                    QueueMode.entries.first { it.wireValue == rows.getString(3) },
                    storeJson.decodeFromString(rows.getString(4)),
                    if (rows.isNull(5)) null else rows.getString(5),
                ))
            }
        }
    }

    override fun removeInput(sessionId: String, id: String) = synchronized(writeLock) {
        check(writableDatabase.delete("pending_inputs", "session_id = ? AND id = ?", arrayOf(sessionId, id)) == 1)
    }

    override fun moveInput(sessionId: String, id: String, mode: QueueMode) = synchronized(writeLock) {
        val row = ContentValues().apply { put("mode", mode.wireValue) }
        check(writableDatabase.update("pending_inputs", row, "session_id = ? AND id = ?", arrayOf(sessionId, id)) == 1)
    }

    override fun recoverInterruptedTurns(nowMs: Long, message: String): Int {
        return synchronized(writeLock) {
        val db = writableDatabase
        db.beginTransaction()
        try {
            val runningTurnIds = mutableListOf<String>()
            db.rawQuery("SELECT id FROM turns WHERE status = ?", arrayOf(TurnStatus.RUNNING.wireValue)).use { c ->
                while (c.moveToNext()) runningTurnIds.add(c.getString(0))
            }
            val scv = ContentValues().apply {
                put("last_turn_status", TurnStatus.INTERRUPTED.wireValue)
                put("last_turn_interrupt", InterruptReason.HOST_RESTARTED.wireValue)
            }
            // Always clear orphan `sessions.last_turn_status = 'running'` even if `turns` has no running rows (P2-33).
            db.update("sessions", scv, "last_turn_status = ?", arrayOf(TurnStatus.RUNNING.wireValue))
            if (runningTurnIds.isEmpty()) {
                db.setTransactionSuccessful()
                return 0
            }
            val cv = ContentValues().apply {
                put("status", TurnStatus.INTERRUPTED.wireValue)
                put("interrupt_reason", InterruptReason.HOST_RESTARTED.wireValue)
                put("error", message)
                put("completed_at", nowMs)
            }
            val count = db.update("turns", cv, "status = ?", arrayOf(TurnStatus.RUNNING.wireValue))
            // Also finalize unfinished ToolCall / PlanProposal / AssistantMessage items inside recovered turns!
            for (tid in runningTurnIds) {
                val updates = mutableListOf<Pair<String, String>>()
                db.rawQuery(
                    "SELECT id, payload_json FROM items WHERE turn_id = ? AND completed_at IS NULL",
                    arrayOf(tid),
                ).use { c ->
                    while (c.moveToNext()) {
                        val iid = c.getString(0)
                        val p = runCatching { storeJson.decodeFromString<StoredItemPayload>(c.getString(1)) }.getOrNull()
                            ?: continue
                        val patched = when (p.type) {
                            "toolCall" -> p.copy(
                                status = ToolCallStatus.INTERRUPTED.wireValue, isError = true, text = p.text.ifEmpty { message },
                                guardianAudit = p.guardianAudit?.onTurnInterrupted(),
                            )
                            "planProposal" -> p.copy(status = PlanProposalStatus.CANCELLED.wireValue)
                            "assistantMessage" -> p.copy(outcome = "interrupted")
                            else -> p
                        }
                        updates.add(iid to storeJson.encodeToString(patched))
                    }
                }
                for ((iid, newJson) in updates) {
                    val icv = ContentValues().apply {
                        put("completed_at", nowMs)
                        put("payload_json", newJson)
                    }
                    db.update("items", icv, "id = ?", arrayOf(iid))
                }
            }
            db.setTransactionSuccessful()
            count
        } finally {
            db.endTransaction()
        }
        }
    }

    override fun listProviders(): List<ModelProviderConfig> {
        val db = readableDatabase
        val modelsByProv = mutableMapOf<String, MutableList<ModelConfig>>()
        val out = mutableListOf<ModelProviderConfig>()
        db.beginTransactionNonExclusive()
        try {
            db.rawQuery("SELECT id, provider_id, model_id, name, protocol, base_url, full_url, context_window, max_output_tokens, reasoning_json, auth_mode FROM models ORDER BY rowid ASC", null).use { c ->
                while (c.moveToNext()) {
                    val pid = c.getString(1)
                    val levels = runCatching {
                        storeJson.decodeFromString<List<String>>(c.getString(9)).map(ReasoningLevel::fromWire)
                    }.getOrDefault(emptyList())
                    val m = ModelConfig(
                        id = c.getString(0),
                        providerId = pid,
                        modelId = c.getString(2),
                        name = c.getString(3),
                        protocol = if (c.isNull(4)) null else ModelProtocol.fromWire(c.getString(4)),
                        baseUrl = if (c.isNull(5)) null else c.getString(5),
                        fullUrl = c.getInt(6) != 0,
                        contextWindow = c.getInt(7),
                        maxOutputTokens = c.getInt(8),
                        reasoningLevels = levels,
                        authMode = if (c.isNull(10)) null else AuthMode.fromWire(c.getString(10)),
                    )
                    modelsByProv.getOrPut(pid) { mutableListOf() }.add(m)
                }
            }
            db.rawQuery("SELECT id, name, protocol, base_url, full_url, auth_mode, api_key_enc, api_key_hint, headers_json FROM providers ORDER BY created_at ASC", null).use { c ->
                while (c.moveToNext()) {
                    val id = c.getString(0)
                    val headers = runCatching {
                        storeJson.decodeFromString<Map<String, String>>(c.getString(8))
                    }.getOrDefault(emptyMap())
                    out.add(
                        ModelProviderConfig(
                            id = id,
                            name = c.getString(1),
                            protocol = ModelProtocol.fromWire(c.getString(2)),
                            baseUrl = c.getString(3),
                            fullUrl = c.getInt(4) != 0,
                            authMode = AuthMode.fromWire(c.getString(5)),
                            apiKeySet = !c.isNull(6) && c.getString(6).isNotEmpty(),
                            apiKeyHint = if (c.isNull(7)) null else c.getString(7),
                            customHeaders = headers,
                            models = modelsByProv[id].orEmpty(),
                        ),
                    )
                }
            }
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
        return out
    }

    override fun saveProvider(config: ModelProviderConfig, encryptedApiKey: String?, clearKey: Boolean) = synchronized(writeLock) {
        val db = writableDatabase
        db.beginTransaction()
        try {
            val existingKey = if (clearKey) {
                null
            } else {
                encryptedApiKey ?: db.rawQuery("SELECT api_key_enc FROM providers WHERE id = ?", arrayOf(config.id)).use { c ->
                    if (c.moveToFirst() && !c.isNull(0)) c.getString(0) else null
                }
            }
            val existingHint = if (clearKey) null else config.apiKeyHint
            val cv = ContentValues().apply {
                put("id", config.id)
                put("name", config.name)
                put("protocol", config.protocol.wireValue)
                put("base_url", config.baseUrl)
                put("full_url", if (config.fullUrl) 1 else 0)
                put("auth_mode", config.authMode.wireValue)
                if (existingKey == null) putNull("api_key_enc") else put("api_key_enc", existingKey)
                if (existingHint == null) putNull("api_key_hint") else put("api_key_hint", existingHint)
                put("headers_json", storeJson.encodeToString(config.customHeaders))
            }
            val updated = db.update("providers", cv, "id = ?", arrayOf(config.id))
            if (updated == 0) {
                cv.put("created_at", System.currentTimeMillis())
                db.insertOrThrow("providers", null, cv)
            }
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    override fun getEncryptedApiKey(providerId: String): String? {
        readableDatabase.rawQuery("SELECT api_key_enc FROM providers WHERE id = ?", arrayOf(providerId)).use { c ->
            return if (c.moveToFirst() && !c.isNull(0)) c.getString(0) else null
        }
    }

    override fun deleteProvider(providerId: String) = synchronized(writeLock) {
        writableDatabase.delete("providers", "id = ?", arrayOf(providerId))
        Unit
    }

    override fun saveModel(model: ModelConfig) = synchronized(writeLock) {
        val cv = ContentValues().apply {
            put("id", model.id)
            put("provider_id", model.providerId)
            put("model_id", model.modelId)
            put("name", model.name)
            val proto = model.protocol
            if (proto == null) putNull("protocol") else put("protocol", proto.wireValue)
            if (model.baseUrl == null) putNull("base_url") else put("base_url", model.baseUrl)
            put("full_url", if (model.fullUrl) 1 else 0)
            put("context_window", model.contextWindow)
            put("max_output_tokens", model.maxOutputTokens)
            put("reasoning_json", storeJson.encodeToString(model.reasoningLevels.map { it.wireValue }))
            val am = model.authMode
            if (am == null) putNull("auth_mode") else put("auth_mode", am.wireValue)
        }
        writableDatabase.insertWithOnConflict("models", null, cv, SQLiteDatabase.CONFLICT_REPLACE)
        Unit
    }

    override fun deleteModel(modelId: String) = synchronized(writeLock) {
        writableDatabase.delete("models", "id = ?", arrayOf(modelId))
        Unit
    }

    // Session / Turn / Item / FTS operations delegated to SqliteSessionStoreOps
    override fun listSessions(): List<SessionSummary> = sessionOps.listSessions()
    override fun searchSessions(query: String): List<SessionSummary> = sessionOps.searchSessions(query)
    override fun searchMessages(query: String, limit: Int): List<SearchHit> = sessionOps.searchMessages(query, limit)
    override fun createSession(summary: SessionSummary, permissionMode: PermissionMode) = sessionOps.createSession(summary, permissionMode)
    override fun renameSession(sessionId: String, title: String) = sessionOps.renameSession(sessionId, title)
    override fun renameSessionIfNotUserRenamed(sessionId: String, title: String): Boolean = sessionOps.renameSessionIfNotUserRenamed(sessionId, title)
    override fun updateSessionModel(sessionId: String, modelId: String, reasoning: ReasoningLevel) = sessionOps.updateSessionModel(sessionId, modelId, reasoning)
    override fun updateSessionMeta(sessionId: String, pinned: Boolean?, archivedAt: Long?, clearArchive: Boolean, tags: List<String>?) =
        sessionOps.updateSessionMeta(sessionId, pinned, archivedAt, clearArchive, tags)
    override fun touchSession(sessionId: String, lastActivityAt: Long, lastTurn: LastTurnSummary?) = sessionOps.touchSession(sessionId, lastActivityAt, lastTurn)
    override fun markSessionReadOnly(sessionId: String, reason: String) = sessionOps.markSessionReadOnly(sessionId, reason)
    override fun deleteSession(sessionId: String) = sessionOps.deleteSession(sessionId)
    override fun deleteTurnsFrom(sessionId: String, fromTurnId: String): List<String> = sessionOps.deleteTurnsFrom(sessionId, fromTurnId)
    override fun forkSessionCopy(sourceSessionId: String, newSummary: SessionSummary, history: LocalAgentStore.ForkHistory) =
        sessionOps.forkSessionCopy(sourceSessionId, newSummary, history)
    override fun getDraft(sessionKey: String): String = sessionOps.getDraft(sessionKey)
    override fun setDraft(sessionKey: String, text: String) = sessionOps.setDraft(sessionKey, text)
    override fun getContextBoundary(sessionId: String) = sessionOps.getContextBoundary(sessionId)
    override fun resetContextForPlan(sessionId: String, afterSeq: Long) = sessionOps.resetContextForPlan(sessionId, afterSeq)
    override fun sessionExists(sessionId: String): Boolean = sessionOps.sessionExists(sessionId)
    override fun getItemSeqMap(sessionId: String): Map<String, Long> = sessionOps.getItemSeqMap(sessionId)
    override fun getPermissionMode(sessionId: String): PermissionMode = sessionOps.getPermissionMode(sessionId)
    override fun setPermissionMode(sessionId: String, mode: PermissionMode) = sessionOps.setPermissionMode(sessionId, mode)
    override fun loadSessionContent(sessionId: String, secrets: SecretStore): SessionContent = turnItemOps.loadSessionContent(sessionId, secrets)
    override fun readContextSlice(sessionId: String, fromSeq: Long) = turnItemOps.readContextSlice(sessionId, fromSeq)
    override fun upsertTurn(sessionId: String, turn: Turn) = turnItemOps.upsertTurn(sessionId, turn)
    override fun upsertItem(sessionId: String, turnId: String, item: ConversationItem, seq: Long) = turnItemOps.upsertItem(sessionId, turnId, item, seq)
    override fun upsertTurnWithSeq(sessionId: String, turn: Turn): Long = turnItemOps.upsertTurnWithSeq(sessionId, turn)
    override fun upsertItemWithSeq(sessionId: String, turnId: String, item: ConversationItem): Long = turnItemOps.upsertItemWithSeq(sessionId, turnId, item)
    override fun nextSeq(sessionId: String): Long = turnItemOps.nextSeq(sessionId)

    override fun listFileBatches(limit: Int): List<FileOpBatch> {
        val out = mutableListOf<FileOpBatch>()
        readableDatabase.rawQuery(
            "SELECT id, session_id, summary, records_json, created_at, rolled_back_at, saf_tree_uri FROM file_op_batches ORDER BY created_at DESC LIMIT ?",
            arrayOf(limit.toString()),
        ).use { c ->
            while (c.moveToNext()) out.add(readBatchRow(c))
        }
        return out
    }

    override fun getFileBatch(batchId: String): FileOpBatch? {
        readableDatabase.rawQuery(
            "SELECT id, session_id, summary, records_json, created_at, rolled_back_at, saf_tree_uri FROM file_op_batches WHERE id = ? LIMIT 1",
            arrayOf(batchId),
        ).use { c ->
            return if (c.moveToFirst()) readBatchRow(c) else null
        }
    }

    private fun readBatchRow(c: android.database.Cursor): FileOpBatch {
        val recs = storeJson.decodeFromString<List<StoredFileRecord>>(c.getString(3)).map {
            FileOpRecord(it.source, it.target, it.isSaf, it.createdParents, it.restored)
        }
        return FileOpBatch(
            id = c.getString(0),
            sessionId = if (c.isNull(1)) null else c.getString(1),
            summary = c.getString(2),
            records = recs,
            createdAt = c.getLong(4),
            rolledBackAt = if (c.isNull(5)) null else c.getLong(5),
            safTreeUri = if (c.isNull(6)) null else c.getString(6),
        )
    }

    override fun saveFileBatch(batch: FileOpBatch) = synchronized(writeLock) {
        val recs = batch.records.map {
            StoredFileRecord(it.sourcePath, it.targetPath, it.isSafUri, it.createdParents, it.restored)
        }
        val cv = ContentValues().apply {
            put("id", batch.id)
            if (batch.sessionId == null) putNull("session_id") else put("session_id", batch.sessionId)
            put("summary", batch.summary)
            put("records_json", storeJson.encodeToString(recs))
            put("created_at", batch.createdAt)
            if (batch.rolledBackAt == null) putNull("rolled_back_at") else put("rolled_back_at", batch.rolledBackAt)
            if (batch.safTreeUri == null) putNull("saf_tree_uri") else put("saf_tree_uri", batch.safTreeUri)
        }
        val db = writableDatabase
        db.beginTransaction()
        try {
            val updated = db.update("file_op_batches", cv, "id = ?", arrayOf(batch.id))
            if (updated == 0) db.insertOrThrow("file_op_batches", null, cv)
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    override fun markFileBatchRolledBack(batchId: String, rolledBackAt: Long) = synchronized(writeLock) {
        val cv = ContentValues().apply { put("rolled_back_at", rolledBackAt) }
        writableDatabase.update("file_op_batches", cv, "id = ?", arrayOf(batchId))
        Unit
    }

    override fun listAlwaysAllowTools(): Set<String> {
        val out = mutableSetOf<String>()
        readableDatabase.rawQuery("SELECT tool_name FROM always_allow_tools", null).use { c ->
            while (c.moveToNext()) out.add(c.getString(0))
        }
        return out
    }

    override fun addAlwaysAllowTool(toolName: String) = synchronized(writeLock) {
        val cv = ContentValues().apply { put("tool_name", toolName) }
        writableDatabase.insertWithOnConflict("always_allow_tools", null, cv, SQLiteDatabase.CONFLICT_IGNORE)
        Unit
    }

    override fun removeAlwaysAllowTool(toolName: String) = synchronized(writeLock) {
        writableDatabase.delete("always_allow_tools", "tool_name = ?", arrayOf(toolName))
        Unit
    }

    override fun clearAlwaysAllowTools() = synchronized(writeLock) {
        writableDatabase.delete("always_allow_tools", null, null)
        Unit
    }

    override fun listMcpServers(): List<McpServerConfig> {
        val out = mutableListOf<McpServerConfig>()
        readableDatabase.rawQuery(
            "SELECT id, name, url, enabled, auth_hint, ask_before_call, headers_json, cached_tools_json FROM mcp_servers ORDER BY rowid ASC",
            null,
        ).use { c ->
            while (c.moveToNext()) {
                val id = c.getString(0)
                val name = c.getString(1)
                val headers = runCatching {
                    storeJson.decodeFromString<Map<String, String>>(c.getString(6))
                }.getOrDefault(emptyMap())
                val tools = decodeStoredMcpTools(id, name, c.getString(7))
                out.add(
                    McpServerConfig(
                        id = id,
                        name = name,
                        url = c.getString(2),
                        enabled = c.getInt(3) != 0,
                        authHeaderHint = if (c.isNull(4)) null else c.getString(4),
                        askBeforeCall = c.getInt(5) != 0,
                        customHeaders = headers,
                        discoveredTools = tools,
                    ),
                )
            }
        }
        return out
    }

    private fun decodeStoredMcpTools(serverId: String, serverName: String, rawJson: String?): List<McpToolSpec> {
        if (rawJson.isNullOrBlank()) return emptyList()
        return runCatching {
            storeJson.decodeFromString<List<StoredMcpTool>>(rawJson).map { st ->
                val schema = runCatching { storeJson.parseToJsonElement(st.inputSchemaJson) as? JsonObject }.getOrNull()
                    ?: buildJsonObject { put("type", "object") }
                McpToolSpec(serverId, serverName, st.name, st.description, schema)
            }
        }.getOrDefault(emptyList())
    }

    override fun saveMcpServer(server: McpServerConfig, encryptedAuthHeader: String?, clearAuth: Boolean) = synchronized(writeLock) {
        val db = writableDatabase
        db.beginTransaction()
        try {
            val key = if (clearAuth) {
                null
            } else {
                encryptedAuthHeader ?: db.rawQuery("SELECT auth_enc FROM mcp_servers WHERE id = ?", arrayOf(server.id)).use { c ->
                    if (c.moveToFirst() && !c.isNull(0)) c.getString(0) else null
                }
            }
            val storedTools = server.discoveredTools.map {
                StoredMcpTool(it.name, it.description, it.inputSchema.toString())
            }
            val cv = ContentValues().apply {
                put("id", server.id)
                put("name", server.name)
                put("url", server.url)
                put("enabled", if (server.enabled) 1 else 0)
                if (key == null) putNull("auth_enc") else put("auth_enc", key)
                if (clearAuth || server.authHeaderHint == null) putNull("auth_hint") else put("auth_hint", server.authHeaderHint)
                put("ask_before_call", if (server.askBeforeCall) 1 else 0)
                put("headers_json", storeJson.encodeToString(server.customHeaders))
                if (storedTools.isNotEmpty()) {
                    put("cached_tools_json", storeJson.encodeToString(storedTools))
                }
            }
            val updated = db.update("mcp_servers", cv, "id = ?", arrayOf(server.id))
            if (updated == 0) {
                if (!cv.containsKey("cached_tools_json")) {
                    cv.put("cached_tools_json", "[]")
                }
                db.insertOrThrow("mcp_servers", null, cv)
            }
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    override fun saveMcpCachedTools(serverId: String, tools: List<McpToolSpec>) = synchronized(writeLock) {
        val stored = tools.map { StoredMcpTool(it.name, it.description, it.inputSchema.toString()) }
        val cv = ContentValues().apply { put("cached_tools_json", storeJson.encodeToString(stored)) }
        writableDatabase.update("mcp_servers", cv, "id = ?", arrayOf(serverId))
        Unit
    }

    override fun listAllMcpCachedTools(): Map<String, List<McpToolSpec>> {
        val out = linkedMapOf<String, List<McpToolSpec>>()
        for (srv in listMcpServers()) {
            if (srv.discoveredTools.isNotEmpty()) out[srv.id] = srv.discoveredTools
        }
        return out
    }

    override fun getEncryptedMcpAuth(serverId: String): String? {
        readableDatabase.rawQuery("SELECT auth_enc FROM mcp_servers WHERE id = ?", arrayOf(serverId)).use { c ->
            return if (c.moveToFirst() && !c.isNull(0)) c.getString(0) else null
        }
    }

    override fun deleteMcpServer(serverId: String) = synchronized(writeLock) {
        writableDatabase.delete("mcp_servers", "id = ?", arrayOf(serverId))
        Unit
    }

    override fun listCompactions(sessionId: String): List<CompactionCheckpoint> {
        val out = mutableListOf<CompactionCheckpoint>()
        readableDatabase.rawQuery(
            """
            SELECT id, after_turn_id, reset_after_seq, status, trigger_kind, summary, tokens_before, tokens_after, created_at, completed_at
            FROM session_compactions
            WHERE session_id = ?
            ORDER BY created_at ASC, rowid ASC
            """.trimIndent(),
            arrayOf(sessionId),
        ).use { c ->
            while (c.moveToNext()) {
                out.add(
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
        return out
    }

    override fun saveCompaction(sessionId: String, checkpoint: CompactionCheckpoint) {
        synchronized(writeLock) {
            val db = writableDatabase
            db.beginTransaction()
            try {
                check(turnItemOps.sessionExistsInDb(db, sessionId))
                val cv = ContentValues().apply {
                    put("id", checkpoint.id)
                    put("session_id", sessionId)
                    if (checkpoint.afterTurnId == null) putNull("after_turn_id") else put("after_turn_id", checkpoint.afterTurnId)
                    if (checkpoint.resetAfterSeq == null) putNull("reset_after_seq") else put("reset_after_seq", checkpoint.resetAfterSeq)
                    put("status", checkpoint.status)
                    put("trigger_kind", checkpoint.trigger)
                    put("summary", checkpoint.summary)
                    if (checkpoint.tokensBefore == null) putNull("tokens_before") else put("tokens_before", checkpoint.tokensBefore)
                    if (checkpoint.tokensAfter == null) putNull("tokens_after") else put("tokens_after", checkpoint.tokensAfter)
                    put("created_at", checkpoint.createdAt)
                    if (checkpoint.completedAt == null) putNull("completed_at") else put("completed_at", checkpoint.completedAt)
                }
                db.insertOrThrow("session_compactions", null, cv)
                if (checkpoint.status == "completed") {
                    require(checkpoint.summary.isNotBlank())
                    val boundary = ContentValues().apply {
                        put("compaction_summary", checkpoint.summary)
                        put("context_reset_item_seq", requireNotNull(checkpoint.resetAfterSeq))
                    }
                    check(db.update("sessions", boundary, "id = ?", arrayOf(sessionId)) == 1)
                }
                db.setTransactionSuccessful()
            } finally {
                db.endTransaction()
            }
        }
    }

    override fun listMemories(): List<MemoryDocument> {
        val out = mutableListOf<MemoryDocument>()
        readableDatabase.rawQuery(
            "SELECT slug, name, description, type, body, pinned, created_at, updated_at FROM memories ORDER BY pinned DESC, updated_at DESC",
            null,
        ).use { c ->
            while (c.moveToNext()) {
                out.add(
                    MemoryDocument(
                        slug = c.getString(0),
                        name = c.getString(1),
                        description = c.getString(2),
                        type = MemoryType.fromWire(c.getString(3)),
                        body = c.getString(4),
                        pinned = c.getInt(5) != 0,
                        createdAt = c.getLong(6),
                        updatedAt = c.getLong(7),
                    ),
                )
            }
        }
        return out
    }

    override fun saveMemory(doc: MemoryDocument) = synchronized(writeLock) {
        val cv = ContentValues().apply {
            put("slug", doc.slug)
            put("name", doc.name)
            put("description", doc.description)
            put("type", doc.type.wireValue)
            put("body", doc.body)
            put("pinned", if (doc.pinned) 1 else 0)
            put("created_at", doc.createdAt)
            put("updated_at", doc.updatedAt)
        }
        writableDatabase.insertWithOnConflict("memories", null, cv, SQLiteDatabase.CONFLICT_REPLACE)
        Unit
    }

    override fun deleteMemory(slug: String): Boolean = synchronized(writeLock) {
        writableDatabase.delete("memories", "slug = ?", arrayOf(slug)) > 0
    }

    override fun getKv(key: String): String? {
        readableDatabase.rawQuery("SELECT v FROM agent_kv WHERE k = ?", arrayOf(key)).use { c ->
            return if (c.moveToFirst()) c.getString(0) else null
        }
    }

    override fun setKv(key: String, value: String?) = synchronized(writeLock) {
        if (value == null) {
            writableDatabase.delete("agent_kv", "k = ?", arrayOf(key))
        } else {
            val cv = ContentValues().apply {
                put("k", key)
                put("v", value)
            }
            writableDatabase.insertWithOnConflict("agent_kv", null, cv, SQLiteDatabase.CONFLICT_REPLACE)
        }
        Unit
    }

    companion object {
        const val SCHEMA_VERSION = LocalStoreSchema.SCHEMA_VERSION
        internal val SESSION_KV_PREFIXES = listOf(
            "session_prompt_snapshot:",
            "session_prompt_rev:",
            "session_prompt_body:",
            "session_renamed:",
            "session_autotitled:",
        )
    }
}
