package com.mashiro.sokami.localagent

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import com.mashiro.sokami.core.AssistantBlock
import com.mashiro.sokami.core.AuthMode
import com.mashiro.sokami.core.ConversationItem
import com.mashiro.sokami.core.FileOpBatch
import com.mashiro.sokami.core.FileOpRecord
import com.mashiro.sokami.core.InterruptReason
import com.mashiro.sokami.core.KeyLostException
import com.mashiro.sokami.core.LastTurnSummary
import com.mashiro.sokami.core.McpServerConfig
import com.mashiro.sokami.core.ModelConfig
import com.mashiro.sokami.core.ModelError
import com.mashiro.sokami.core.ModelProtocol
import com.mashiro.sokami.core.ModelProviderConfig
import com.mashiro.sokami.core.ModelUsage
import com.mashiro.sokami.core.PermissionMode
import com.mashiro.sokami.core.PlanProposalStatus
import com.mashiro.sokami.core.ReasoningLevel
import com.mashiro.sokami.core.SecretStore
import com.mashiro.sokami.core.SensitiveMeta
import com.mashiro.sokami.core.SessionContent
import com.mashiro.sokami.core.SessionReducer
import com.mashiro.sokami.core.SessionSummary
import com.mashiro.sokami.core.ToolCallStatus
import com.mashiro.sokami.core.Turn
import com.mashiro.sokami.core.TurnEntry
import com.mashiro.sokami.core.TurnStatus
import com.mashiro.sokami.core.UserMessageDelivery
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json

/** Persistence contract for `LocalAndroidBackend` (SQLite + FTS5 on Android; in-memory for JVM tests). */
interface LocalAgentStore {
    /** Marks any leftover `running` turns from a killed process as `interrupted` (`HOST_RESTARTED`). */
    fun recoverInterruptedTurns(nowMs: Long, message: String): Int

    fun listProviders(): List<ModelProviderConfig>
    fun saveProvider(config: ModelProviderConfig, encryptedApiKey: String?, clearKey: Boolean = false)
    fun getEncryptedApiKey(providerId: String): String?
    fun deleteProvider(providerId: String)

    fun saveModel(model: ModelConfig)
    fun deleteModel(modelId: String)

    fun listSessions(): List<SessionSummary>
    fun searchSessions(query: String): List<SessionSummary>
    fun createSession(summary: SessionSummary, permissionMode: PermissionMode)
    fun renameSession(sessionId: String, title: String)
    fun touchSession(sessionId: String, lastActivityAt: Long, lastTurn: LastTurnSummary?)
    fun markSessionReadOnly(sessionId: String, reason: String)
    fun deleteSession(sessionId: String)
    fun getPermissionMode(sessionId: String): PermissionMode
    fun setPermissionMode(sessionId: String, mode: PermissionMode)

    fun loadSessionContent(sessionId: String, secrets: SecretStore): SessionContent
    fun upsertTurn(sessionId: String, turn: Turn)
    fun upsertTurnWithSeq(sessionId: String, turn: Turn): Long
    fun upsertItem(sessionId: String, turnId: String, item: ConversationItem, seq: Long)
    fun upsertItemWithSeq(sessionId: String, turnId: String, item: ConversationItem): Long
    fun nextSeq(sessionId: String): Long

    fun sessionExists(sessionId: String): Boolean
    fun getContextResetAfterSeq(sessionId: String): Long?
    fun setContextResetAfterSeq(sessionId: String, seq: Long?)
    fun getItemSeqMap(sessionId: String): Map<String, Long>

    fun listFileBatches(limit: Int = 50): List<FileOpBatch>
    fun getFileBatch(batchId: String): FileOpBatch?
    fun saveFileBatch(batch: FileOpBatch)
    fun markFileBatchRolledBack(batchId: String, rolledBackAt: Long)

    fun listAlwaysAllowTools(): Set<String>
    fun addAlwaysAllowTool(toolName: String)
    fun removeAlwaysAllowTool(toolName: String)
    fun clearAlwaysAllowTools()

    fun listMcpServers(): List<McpServerConfig>
    fun saveMcpServer(server: McpServerConfig, encryptedAuthHeader: String?, clearAuth: Boolean = false)
    fun getEncryptedMcpAuth(serverId: String): String?
    fun deleteMcpServer(serverId: String)
}

@Serializable
private data class StoredBlock(
    val type: String,
    val text: String = "",
    val id: String = "",
    val name: String = "",
    val args: String = "{}",
    val argsErr: String? = null,
    val redacted: Boolean = false,
    val signature: String? = null,
    val redactedData: String? = null,
    val thoughtSig: String? = null,
)

@Serializable
private data class StoredFileRecord(
    val source: String,
    val target: String,
    val isSaf: Boolean = false,
)

@Serializable
private data class StoredItemPayload(
    val type: String,
    val stepId: String = "",
    val callId: String = "",
    val toolName: String = "",
    val args: String = "{}",
    val status: String = "",
    val text: String = "",
    val delivery: String = "normal",
    val modelName: String = "",
    val blocks: List<StoredBlock> = emptyList(),
    val outcome: String? = null,
    val errCode: String? = null,
    val errMsg: String? = null,
    val errRaw: String? = null,
    val inTok: Int? = null,
    val outTok: Int? = null,
    val cacheRead: Int? = null,
    val cacheWrite: Int? = null,
    val reasonTok: Int? = null,
    val isError: Boolean = false,
    val truncated: Boolean = false,
    val durationMs: Long? = null,
    val planId: String = "",
    val planTitle: String = "",
    val feedback: String? = null,
    val fileBatchId: String? = null,
)

private val storeJson = Json { ignoreUnknownKeys = true; encodeDefaults = true }

private fun encodeItemPayload(item: ConversationItem): Pair<String, String> = when (item) {
    is ConversationItem.UserMessage -> storeJson.encodeToString(
        StoredItemPayload(type = "userMessage", text = item.text, delivery = item.delivery.wireValue),
    ) to item.text
    is ConversationItem.AssistantMessage -> {
        val sb = item.blocks.map { b ->
            when (b) {
                is AssistantBlock.Text -> StoredBlock("text", text = b.text)
                is AssistantBlock.Thinking -> StoredBlock(
                    type = "thinking",
                    text = b.text,
                    redacted = b.redacted,
                    signature = b.signature,
                    redactedData = b.redactedData,
                )
                is AssistantBlock.ToolCallRef -> StoredBlock(
                    type = "toolCall",
                    id = b.id,
                    name = b.name,
                    args = b.argumentsJson,
                    argsErr = b.argumentsError,
                    thoughtSig = b.thoughtSignature,
                )
            }
        }
        val fts = item.blocks.filterIsInstance<AssistantBlock.Text>().joinToString("\n") { it.text }
        storeJson.encodeToString(
            StoredItemPayload(
                type = "assistantMessage",
                stepId = item.stepId,
                modelName = item.modelName,
                blocks = sb,
                outcome = item.outcome,
                errCode = item.error?.code,
                errMsg = item.error?.message,
                errRaw = item.error?.rawMessage,
                inTok = item.usage?.inputTokens,
                outTok = item.usage?.outputTokens,
                cacheRead = item.usage?.cacheReadTokens,
                cacheWrite = item.usage?.cacheWriteTokens,
                reasonTok = item.usage?.reasoningTokens,
            ),
        ) to fts
    }
    is ConversationItem.ToolCall -> {
        // NEVER store plaintext sensitive output in payload_json OR FTS5!
        val plainOut = if (item.sensitive != null) "" else item.outputText.orEmpty()
        storeJson.encodeToString(
            StoredItemPayload(
                type = "toolCall",
                stepId = item.stepId,
                callId = item.callId,
                toolName = item.toolName,
                args = item.argumentsJson,
                status = item.status.wireValue,
                text = plainOut,
                isError = item.isError,
                truncated = item.truncated,
                durationMs = item.durationMs,
                fileBatchId = item.fileBatchId,
            ),
        ) to (if (item.sensitive != null) item.toolName else "${item.toolName}\n${plainOut.take(2048)}")
    }
    is ConversationItem.PlanProposal -> storeJson.encodeToString(
        StoredItemPayload(
            type = "planProposal",
            planId = item.planId,
            planTitle = item.title,
            text = item.markdown,
            status = item.status.wireValue,
            feedback = item.feedback,
        ),
    ) to "${item.title}\n${item.markdown}"
    else -> storeJson.encodeToString(StoredItemPayload(type = "unknown", text = item.toString())) to ""
}

private fun decodeItem(
    id: String,
    startedAt: Long,
    completedAt: Long?,
    payloadJson: String,
    sensitiveLabel: String?,
    sensitiveEnc: String?,
    secrets: SecretStore,
): Pair<ConversationItem, Boolean> {
    val p = try {
        storeJson.decodeFromString<StoredItemPayload>(payloadJson)
    } catch (_: Exception) {
        // Degrade corrupted row safely to UnknownItem so a single bad record never crashes cold start (P1-33).
        return ConversationItem.UnknownItem(id, "corrupt", payloadJson.take(512), startedAt) to false
    }
    return when (p.type) {
        "userMessage" -> ConversationItem.UserMessage(
            id = id,
            startedAt = startedAt,
            completedAt = completedAt ?: startedAt,
            text = p.text,
            delivery = UserMessageDelivery.fromWire(p.delivery),
        ) to false
        "assistantMessage" -> {
            val blocks = p.blocks.map { b ->
                when (b.type) {
                    "thinking" -> AssistantBlock.Thinking(
                        text = b.text,
                        redacted = b.redacted,
                        signature = b.signature,
                        redactedData = b.redactedData,
                    )
                    "toolCall" -> AssistantBlock.ToolCallRef(
                        id = b.id,
                        name = b.name,
                        argumentsJson = b.args,
                        argumentsError = b.argsErr,
                        thoughtSignature = b.thoughtSig,
                    )
                    else -> AssistantBlock.Text(b.text)
                }
            }
            val err = p.errCode?.let { ModelError(it, p.errMsg.orEmpty(), p.errRaw) }
            val usage = if (p.inTok != null || p.outTok != null) {
                ModelUsage(p.inTok ?: 0, p.outTok ?: 0, p.cacheRead ?: 0, p.cacheWrite ?: 0, p.reasonTok)
            } else null
            ConversationItem.AssistantMessage(
                id = id,
                stepId = p.stepId,
                startedAt = startedAt,
                completedAt = completedAt,
                modelName = p.modelName,
                blocks = blocks,
                outcome = p.outcome,
                error = err,
                usage = usage,
            ) to false
        }
        "toolCall" -> {
            var unreadable = false
            val meta = if (sensitiveLabel != null && sensitiveEnc != null) {
                // Probe readability without caching plaintext in item state!
                try {
                    secrets.decrypt(sensitiveEnc)
                } catch (_: KeyLostException) {
                    unreadable = true
                }
                SensitiveMeta(
                    placeholderLabel = sensitiveLabel,
                    encryptedPayload = sensitiveEnc,
                    unreadable = unreadable,
                )
            } else null
            ConversationItem.ToolCall(
                id = id,
                stepId = p.stepId,
                callId = p.callId,
                toolName = p.toolName,
                argumentsJson = p.args,
                status = ToolCallStatus.fromWire(p.status),
                startedAt = startedAt,
                completedAt = completedAt,
                outputText = if (meta != null) null else p.text.ifEmpty { null },
                isError = p.isError,
                truncated = p.truncated,
                durationMs = p.durationMs,
                sensitive = meta,
                fileBatchId = p.fileBatchId,
            ) to unreadable
        }
        "planProposal" -> ConversationItem.PlanProposal(
            id = id,
            planId = p.planId,
            title = p.planTitle,
            markdown = p.text,
            status = PlanProposalStatus.fromWire(p.status),
            feedback = p.feedback,
            startedAt = startedAt,
            completedAt = completedAt,
        ) to false
        else -> ConversationItem.UnknownItem(id, p.type, payloadJson, startedAt) to false
    }
}

/** Android native SQLite + WAL + FTS5 local persistence store (zero external binaries/Room codegen). */
class SqliteLocalAgentStore(
    context: Context,
    dbName: String = "sokami_local.db",
) : SQLiteOpenHelper(context, dbName, null, SCHEMA_VERSION), LocalAgentStore {

    override fun onConfigure(db: SQLiteDatabase) {
        super.onConfigure(db)
        db.setForeignKeyConstraintsEnabled(true)
        db.enableWriteAheadLogging()
    }

    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL(
            """
            CREATE TABLE providers (
                id TEXT PRIMARY KEY NOT NULL,
                name TEXT NOT NULL,
                protocol TEXT NOT NULL,
                base_url TEXT NOT NULL,
                full_url INTEGER NOT NULL DEFAULT 0,
                auth_mode TEXT NOT NULL DEFAULT 'default',
                api_key_enc TEXT,
                api_key_hint TEXT,
                headers_json TEXT NOT NULL DEFAULT '{}',
                created_at INTEGER NOT NULL
            )
            """.trimIndent(),
        )
        db.execSQL(
            """
            CREATE TABLE models (
                id TEXT PRIMARY KEY NOT NULL,
                provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
                model_id TEXT NOT NULL,
                name TEXT NOT NULL,
                protocol TEXT,
                base_url TEXT,
                full_url INTEGER NOT NULL DEFAULT 0,
                context_window INTEGER NOT NULL DEFAULT 128000,
                max_output_tokens INTEGER NOT NULL DEFAULT 8192,
                reasoning_json TEXT NOT NULL DEFAULT '[]',
                auth_mode TEXT
            )
            """.trimIndent(),
        )
        db.execSQL(
            """
            CREATE TABLE sessions (
                id TEXT PRIMARY KEY NOT NULL,
                title TEXT NOT NULL DEFAULT '',
                model_id TEXT NOT NULL,
                reasoning TEXT NOT NULL DEFAULT 'off',
                permission_mode TEXT NOT NULL DEFAULT 'workspace_auto',
                seq INTEGER NOT NULL DEFAULT 0,
                created_at INTEGER NOT NULL,
                last_activity_at INTEGER NOT NULL,
                last_turn_id TEXT,
                last_turn_status TEXT,
                last_turn_interrupt TEXT,
                read_only_reason TEXT,
                context_reset_turn_id TEXT,
                context_reset_item_seq INTEGER
            )
            """.trimIndent(),
        )
        db.execSQL("CREATE INDEX idx_models_provider ON models(provider_id)")
        db.execSQL(
            """
            CREATE TABLE turns (
                id TEXT PRIMARY KEY NOT NULL,
                session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
                status TEXT NOT NULL,
                interrupt_reason TEXT,
                error TEXT,
                started_at INTEGER NOT NULL,
                completed_at INTEGER
            )
            """.trimIndent(),
        )
        db.execSQL("CREATE INDEX idx_turns_session ON turns(session_id, started_at)")
        db.execSQL(
            """
            CREATE TABLE items (
                id TEXT PRIMARY KEY NOT NULL,
                session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
                turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
                seq INTEGER NOT NULL,
                started_at INTEGER NOT NULL,
                completed_at INTEGER,
                payload_json TEXT NOT NULL,
                sensitive_label TEXT,
                sensitive_enc TEXT
            )
            """.trimIndent(),
        )
        db.execSQL("CREATE INDEX idx_items_turn ON items(turn_id, seq, started_at)")
        db.execSQL("CREATE INDEX idx_items_session ON items(session_id, seq, started_at)")
        // FTS5 full-text search index — stores ONLY non-sensitive content!
        runCatching {
            db.execSQL("CREATE VIRTUAL TABLE items_fts USING fts5(item_id UNINDEXED, session_id UNINDEXED, text)")
        }.onFailure {
            // Fallback for rare stripped Android builds lacking FTS5: FTS4 is universally built into Android SQLite.
            db.execSQL("CREATE VIRTUAL TABLE items_fts USING fts4(item_id, session_id, text)")
        }
        db.execSQL(
            """
            CREATE TABLE file_op_batches (
                id TEXT PRIMARY KEY NOT NULL,
                session_id TEXT,
                summary TEXT NOT NULL,
                records_json TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                rolled_back_at INTEGER,
                saf_tree_uri TEXT
            )
            """.trimIndent(),
        )
        db.execSQL("CREATE TABLE always_allow_tools (tool_name TEXT PRIMARY KEY NOT NULL)")
        db.execSQL(
            """
            CREATE TABLE mcp_servers (
                id TEXT PRIMARY KEY NOT NULL,
                name TEXT NOT NULL,
                url TEXT NOT NULL,
                enabled INTEGER NOT NULL DEFAULT 1,
                auth_enc TEXT,
                auth_hint TEXT
            )
            """.trimIndent(),
        )
    }

    private fun hasColumn(db: SQLiteDatabase, table: String, column: String): Boolean {
        db.rawQuery("PRAGMA table_info($table)", null).use { c ->
            val nameIdx = c.getColumnIndex("name")
            while (c.moveToNext()) {
                if (nameIdx >= 0 && c.getString(nameIdx) == column) return true
            }
        }
        return false
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
        // Idempotent PRAGMA table_info checks without swallowing real SQL/IO errors (P2-33).
        if (oldVersion < 2) {
            if (!hasColumn(db, "sessions", "context_reset_turn_id")) {
                db.execSQL("ALTER TABLE sessions ADD COLUMN context_reset_turn_id TEXT")
            }
            if (!hasColumn(db, "file_op_batches", "saf_tree_uri")) {
                db.execSQL("ALTER TABLE file_op_batches ADD COLUMN saf_tree_uri TEXT")
            }
        }
        if (oldVersion < 3) {
            if (!hasColumn(db, "sessions", "context_reset_item_seq")) {
                db.execSQL("ALTER TABLE sessions ADD COLUMN context_reset_item_seq INTEGER")
            }
            db.execSQL("CREATE INDEX IF NOT EXISTS idx_models_provider ON models(provider_id)")
            db.execSQL("CREATE INDEX IF NOT EXISTS idx_items_session ON items(session_id, seq, started_at)")
        }
    }

    @Synchronized
    override fun recoverInterruptedTurns(nowMs: Long, message: String): Int {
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
                            "toolCall" -> p.copy(status = ToolCallStatus.INTERRUPTED.wireValue, isError = true, text = p.text.ifEmpty { message })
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
            return count
        } finally {
            db.endTransaction()
        }
    }

    @Synchronized
    override fun listProviders(): List<ModelProviderConfig> {
        val db = readableDatabase
        val modelsByProv = mutableMapOf<String, MutableList<ModelConfig>>()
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
        val out = mutableListOf<ModelProviderConfig>()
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
        return out
    }

    @Synchronized
    override fun saveProvider(config: ModelProviderConfig, encryptedApiKey: String?, clearKey: Boolean) {
        val db = writableDatabase
        val existingKey = if (clearKey) null else (encryptedApiKey ?: getEncryptedApiKey(config.id))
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
    }

    @Synchronized
    override fun getEncryptedApiKey(providerId: String): String? {
        readableDatabase.rawQuery("SELECT api_key_enc FROM providers WHERE id = ?", arrayOf(providerId)).use { c ->
            return if (c.moveToFirst() && !c.isNull(0)) c.getString(0) else null
        }
    }

    @Synchronized
    override fun deleteProvider(providerId: String) {
        writableDatabase.delete("providers", "id = ?", arrayOf(providerId))
    }

    @Synchronized
    override fun saveModel(model: ModelConfig) {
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
    }

    @Synchronized
    override fun deleteModel(modelId: String) {
        writableDatabase.delete("models", "id = ?", arrayOf(modelId))
    }

    @Synchronized
    override fun listSessions(): List<SessionSummary> {
        val out = mutableListOf<SessionSummary>()
        readableDatabase.rawQuery(
            "SELECT id, title, model_id, reasoning, created_at, last_activity_at, last_turn_id, last_turn_status, last_turn_interrupt, read_only_reason FROM sessions ORDER BY last_activity_at DESC",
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
                    ),
                )
            }
        }
        return out
    }

    @Synchronized
    override fun searchSessions(query: String): List<SessionSummary> {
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
                readableDatabase.rawQuery(
                    "SELECT DISTINCT session_id FROM items_fts WHERE text MATCH ? LIMIT 50",
                    arrayOf("\"$token\""),
                ).use { c ->
                    while (c.moveToNext()) matchedIds.add(c.getString(0))
                }
            }
            val escaped = token.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
            runCatching {
                readableDatabase.rawQuery(
                    "SELECT DISTINCT session_id FROM items_fts WHERE text LIKE ? ESCAPE '\\' LIMIT 50",
                    arrayOf("%$escaped%"),
                ).use { c ->
                    while (c.moveToNext()) matchedIds.add(c.getString(0))
                }
            }
        }
        return all.filter { it.id in matchedIds }
    }

    @Synchronized
    override fun createSession(summary: SessionSummary, permissionMode: PermissionMode) {
        val cv = ContentValues().apply {
            put("id", summary.id)
            put("title", summary.title)
            put("model_id", summary.modelId)
            put("reasoning", summary.reasoning.wireValue)
            put("permission_mode", permissionMode.wireValue)
            put("seq", 0L)
            put("created_at", summary.createdAt)
            put("last_activity_at", summary.lastActivityAt)
        }
        writableDatabase.insertOrThrow("sessions", null, cv)
    }

    @Synchronized
    override fun renameSession(sessionId: String, title: String) {
        val cv = ContentValues().apply { put("title", title.take(100)) }
        writableDatabase.update("sessions", cv, "id = ?", arrayOf(sessionId))
    }

    @Synchronized
    override fun touchSession(sessionId: String, lastActivityAt: Long, lastTurn: LastTurnSummary?) {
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
        writableDatabase.update("sessions", cv, "id = ?", arrayOf(sessionId))
    }

    @Synchronized
    override fun markSessionReadOnly(sessionId: String, reason: String) {
        val cv = ContentValues().apply { put("read_only_reason", reason) }
        writableDatabase.update("sessions", cv, "id = ?", arrayOf(sessionId))
    }

    @Synchronized
    override fun deleteSession(sessionId: String) {
        val db = writableDatabase
        db.beginTransaction()
        try {
            db.delete("items_fts", "session_id = ?", arrayOf(sessionId))
            db.delete("sessions", "id = ?", arrayOf(sessionId))
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    @Synchronized
    override fun sessionExists(sessionId: String): Boolean {
        readableDatabase.rawQuery("SELECT 1 FROM sessions WHERE id = ? LIMIT 1", arrayOf(sessionId)).use { c ->
            return c.moveToFirst()
        }
    }

    @Synchronized
    override fun getContextResetAfterSeq(sessionId: String): Long? {
        readableDatabase.rawQuery("SELECT context_reset_item_seq FROM sessions WHERE id = ?", arrayOf(sessionId)).use { c ->
            return if (c.moveToFirst() && !c.isNull(0)) c.getLong(0) else null
        }
    }

    @Synchronized
    override fun setContextResetAfterSeq(sessionId: String, seq: Long?) {
        val cv = ContentValues().apply {
            if (seq == null) putNull("context_reset_item_seq") else put("context_reset_item_seq", seq)
        }
        writableDatabase.update("sessions", cv, "id = ?", arrayOf(sessionId))
    }

    @Synchronized
    override fun getItemSeqMap(sessionId: String): Map<String, Long> {
        val out = linkedMapOf<String, Long>()
        readableDatabase.rawQuery(
            "SELECT id, seq FROM items WHERE session_id = ? ORDER BY seq ASC, started_at ASC",
            arrayOf(sessionId),
        ).use { c ->
            while (c.moveToNext()) out[c.getString(0)] = c.getLong(1)
        }
        return out
    }

    @Synchronized
    override fun getPermissionMode(sessionId: String): PermissionMode {
        readableDatabase.rawQuery("SELECT permission_mode FROM sessions WHERE id = ?", arrayOf(sessionId)).use { c ->
            return if (c.moveToFirst()) PermissionMode.fromWire(c.getString(0)) else PermissionMode.WORKSPACE_AUTO
        }
    }

    @Synchronized
    override fun setPermissionMode(sessionId: String, mode: PermissionMode) {
        val cv = ContentValues().apply { put("permission_mode", mode.wireValue) }
        writableDatabase.update("sessions", cv, "id = ?", arrayOf(sessionId))
    }

    @Synchronized
    override fun loadSessionContent(sessionId: String, secrets: SecretStore): SessionContent {
        val db = readableDatabase
        var seq = 0L
        db.rawQuery("SELECT seq FROM sessions WHERE id = ?", arrayOf(sessionId)).use { c ->
            if (c.moveToFirst()) seq = c.getLong(0)
        }
        val turns = mutableListOf<Turn>()
        db.rawQuery(
            "SELECT id, status, interrupt_reason, error, started_at, completed_at FROM turns WHERE session_id = ? ORDER BY started_at ASC, rowid ASC",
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
                    ),
                )
            }
        }
        val itemsByTurn = mutableMapOf<String, MutableList<ConversationItem>>()
        var anyUnreadable = false
        db.rawQuery(
            "SELECT id, turn_id, started_at, completed_at, payload_json, sensitive_label, sensitive_enc FROM items WHERE session_id = ? ORDER BY seq ASC, started_at ASC",
            arrayOf(sessionId),
        ).use { c ->
            while (c.moveToNext()) {
                val (item, unreadable) = decodeItem(
                    id = c.getString(0),
                    startedAt = c.getLong(2),
                    completedAt = if (c.isNull(3)) null else c.getLong(3),
                    payloadJson = c.getString(4),
                    sensitiveLabel = if (c.isNull(5)) null else c.getString(5),
                    sensitiveEnc = if (c.isNull(6)) null else c.getString(6),
                    secrets = secrets,
                )
                if (unreadable) anyUnreadable = true
                itemsByTurn.getOrPut(c.getString(1)) { mutableListOf() }.add(item)
            }
        }
        val entries = turns.map { t -> TurnEntry(t, itemsByTurn[t.id].orEmpty()) }
        return SessionContent(
            seq = seq,
            turns = entries,
            readOnlyUnreadable = anyUnreadable,
            todos = SessionReducer.deriveTodosFromTurns(entries),
        )
    }

    @Synchronized
    override fun upsertTurn(sessionId: String, turn: Turn) {
        val db = writableDatabase
        db.beginTransaction()
        try {
            if (!sessionExists(sessionId)) {
                db.setTransactionSuccessful()
                return
            }
            val cv = ContentValues().apply {
                put("status", turn.status.wireValue)
                val ir = turn.interruptReason
                if (ir == null) putNull("interrupt_reason") else put("interrupt_reason", ir.wireValue)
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

    @Synchronized
    override fun upsertItem(sessionId: String, turnId: String, item: ConversationItem, seq: Long) {
        val db = writableDatabase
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
            if (!sessionExists(sessionId)) {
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

    @Synchronized
    override fun upsertTurnWithSeq(sessionId: String, turn: Turn): Long {
        val db = writableDatabase
        db.beginTransaction()
        try {
            if (!sessionExists(sessionId)) {
                db.setTransactionSuccessful()
                return 0L
            }
            val seq = nextSeqInTx(db, sessionId)
            val cv = ContentValues().apply {
                put("status", turn.status.wireValue)
                val ir = turn.interruptReason
                if (ir == null) putNull("interrupt_reason") else put("interrupt_reason", ir.wireValue)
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
            return seq
        } finally {
            db.endTransaction()
        }
    }

    @Synchronized
    override fun upsertItemWithSeq(sessionId: String, turnId: String, item: ConversationItem): Long {
        val db = writableDatabase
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
            if (!sessionExists(sessionId)) {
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
            return seq
        } finally {
            db.endTransaction()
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

    @Synchronized
    override fun nextSeq(sessionId: String): Long = nextSeqInTx(writableDatabase, sessionId)

    @Synchronized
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

    @Synchronized
    override fun getFileBatch(batchId: String): FileOpBatch? {
        readableDatabase.rawQuery(
            "SELECT id, session_id, summary, records_json, created_at, rolled_back_at, saf_tree_uri FROM file_op_batches WHERE id = ? LIMIT 1",
            arrayOf(batchId),
        ).use { c ->
            return if (c.moveToFirst()) readBatchRow(c) else null
        }
    }

    private fun readBatchRow(c: android.database.Cursor): FileOpBatch {
        val recs = runCatching {
            storeJson.decodeFromString<List<StoredFileRecord>>(c.getString(3)).map {
                FileOpRecord(it.source, it.target, it.isSaf)
            }
        }.getOrDefault(emptyList())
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

    @Synchronized
    override fun saveFileBatch(batch: FileOpBatch) {
        val recs = batch.records.map { StoredFileRecord(it.sourcePath, it.targetPath, it.isSafUri) }
        val cv = ContentValues().apply {
            put("id", batch.id)
            if (batch.sessionId == null) putNull("session_id") else put("session_id", batch.sessionId)
            put("summary", batch.summary)
            put("records_json", storeJson.encodeToString(recs))
            put("created_at", batch.createdAt)
            if (batch.rolledBackAt == null) putNull("rolled_back_at") else put("rolled_back_at", batch.rolledBackAt)
            if (batch.safTreeUri == null) putNull("saf_tree_uri") else put("saf_tree_uri", batch.safTreeUri)
        }
        val updated = writableDatabase.update("file_op_batches", cv, "id = ?", arrayOf(batch.id))
        if (updated == 0) writableDatabase.insertOrThrow("file_op_batches", null, cv)
    }

    @Synchronized
    override fun markFileBatchRolledBack(batchId: String, rolledBackAt: Long) {
        val cv = ContentValues().apply { put("rolled_back_at", rolledBackAt) }
        writableDatabase.update("file_op_batches", cv, "id = ?", arrayOf(batchId))
    }

    @Synchronized
    override fun listAlwaysAllowTools(): Set<String> {
        val out = mutableSetOf<String>()
        readableDatabase.rawQuery("SELECT tool_name FROM always_allow_tools", null).use { c ->
            while (c.moveToNext()) out.add(c.getString(0))
        }
        return out
    }

    @Synchronized
    override fun addAlwaysAllowTool(toolName: String) {
        val cv = ContentValues().apply { put("tool_name", toolName) }
        writableDatabase.insertWithOnConflict("always_allow_tools", null, cv, SQLiteDatabase.CONFLICT_IGNORE)
    }

    @Synchronized
    override fun removeAlwaysAllowTool(toolName: String) {
        writableDatabase.delete("always_allow_tools", "tool_name = ?", arrayOf(toolName))
    }

    @Synchronized
    override fun clearAlwaysAllowTools() {
        writableDatabase.delete("always_allow_tools", null, null)
    }

    @Synchronized
    override fun listMcpServers(): List<McpServerConfig> {
        val out = mutableListOf<McpServerConfig>()
        readableDatabase.rawQuery("SELECT id, name, url, enabled, auth_hint FROM mcp_servers ORDER BY rowid ASC", null).use { c ->
            while (c.moveToNext()) {
                out.add(
                    McpServerConfig(
                        id = c.getString(0),
                        name = c.getString(1),
                        url = c.getString(2),
                        enabled = c.getInt(3) != 0,
                        authHeaderHint = if (c.isNull(4)) null else c.getString(4),
                    ),
                )
            }
        }
        return out
    }

    @Synchronized
    override fun saveMcpServer(server: McpServerConfig, encryptedAuthHeader: String?, clearAuth: Boolean) {
        val key = if (clearAuth) null else (encryptedAuthHeader ?: getEncryptedMcpAuth(server.id))
        val cv = ContentValues().apply {
            put("id", server.id)
            put("name", server.name)
            put("url", server.url)
            put("enabled", if (server.enabled) 1 else 0)
            if (key == null) putNull("auth_enc") else put("auth_enc", key)
            if (clearAuth || server.authHeaderHint == null) putNull("auth_hint") else put("auth_hint", server.authHeaderHint)
        }
        writableDatabase.insertWithOnConflict("mcp_servers", null, cv, SQLiteDatabase.CONFLICT_REPLACE)
    }

    @Synchronized
    override fun getEncryptedMcpAuth(serverId: String): String? {
        readableDatabase.rawQuery("SELECT auth_enc FROM mcp_servers WHERE id = ?", arrayOf(serverId)).use { c ->
            return if (c.moveToFirst() && !c.isNull(0)) c.getString(0) else null
        }
    }

    @Synchronized
    override fun deleteMcpServer(serverId: String) {
        writableDatabase.delete("mcp_servers", "id = ?", arrayOf(serverId))
    }

    companion object {
        const val SCHEMA_VERSION = 3
    }
}

/** In-memory [LocalAgentStore] for fast pure-JVM unit tests (verifies encryption & crash recovery). */
class InMemoryLocalAgentStore : LocalAgentStore {
    private val providers = linkedMapOf<String, ModelProviderConfig>()
    private val apiKeysEnc = mutableMapOf<String, String>()
    private val models = linkedMapOf<String, ModelConfig>()
    private val sessions = linkedMapOf<String, SessionSummary>()
    private val modes = mutableMapOf<String, PermissionMode>()
    private val seqs = mutableMapOf<String, Long>()
    private val turns = linkedMapOf<String, Pair<String, Turn>>()
    private val rawItems = linkedMapOf<String, RawRow>()
    private val batches = linkedMapOf<String, FileOpBatch>()
    private val alwaysAllow = mutableSetOf<String>()
    private val mcpServers = linkedMapOf<String, McpServerConfig>()
    private val mcpAuthEnc = mutableMapOf<String, String>()
    private val contextResetSeqs = mutableMapOf<String, Long>()

    data class RawRow(
        val id: String,
        val sessionId: String,
        val turnId: String,
        val seq: Long,
        val startedAt: Long,
        val completedAt: Long?,
        val payloadJson: String,
        val ftsText: String,
        val sensitiveLabel: String?,
        val sensitiveEnc: String?,
    )

    /** Test helper returning all raw serialized payload & FTS strings to prove zero plaintext leaks. */
    fun dumpAllRawStoredStrings(): List<String> =
        rawItems.values.flatMap { listOf(it.payloadJson, it.ftsText, it.sensitiveEnc.orEmpty()) } +
            apiKeysEnc.values + mcpAuthEnc.values

    @Synchronized
    override fun recoverInterruptedTurns(nowMs: Long, message: String): Int {
        var count = 0
        for ((id, pair) in turns.entries.toList()) {
            val (sid, t) = pair
            if (t.status == TurnStatus.RUNNING) {
                turns[id] = sid to t.copy(
                    status = TurnStatus.INTERRUPTED,
                    interruptReason = InterruptReason.HOST_RESTARTED,
                    error = message,
                    completedAt = nowMs,
                )
                sessions[sid]?.let { s ->
                    sessions[sid] = s.copy(
                        lastTurn = LastTurnSummary(id, TurnStatus.INTERRUPTED, InterruptReason.HOST_RESTARTED),
                    )
                }
                for ((iid, row) in rawItems.entries.toList()) {
                    if (row.turnId == id && row.completedAt == null) {
                        val p = runCatching { storeJson.decodeFromString<StoredItemPayload>(row.payloadJson) }.getOrNull()
                            ?: continue
                        val patched = when (p.type) {
                            "toolCall" -> p.copy(status = ToolCallStatus.INTERRUPTED.wireValue, isError = true, text = p.text.ifEmpty { message })
                            "planProposal" -> p.copy(status = PlanProposalStatus.CANCELLED.wireValue)
                            "assistantMessage" -> p.copy(outcome = "interrupted")
                            else -> p
                        }
                        rawItems[iid] = row.copy(completedAt = nowMs, payloadJson = storeJson.encodeToString(patched))
                    }
                }
                count++
            }
        }
        // Also clear any orphan session summary stuck at `running` without a matching running turn (P2-33).
        for ((sid, s) in sessions.entries.toList()) {
            val lt = s.lastTurn
            if (lt != null && lt.status == TurnStatus.RUNNING) {
                sessions[sid] = s.copy(
                    lastTurn = lt.copy(status = TurnStatus.INTERRUPTED, interruptReason = InterruptReason.HOST_RESTARTED),
                )
            }
        }
        return count
    }

    @Synchronized
    override fun listProviders(): List<ModelProviderConfig> = providers.values.map { p ->
        p.copy(
            apiKeySet = p.id in apiKeysEnc,
            models = models.values.filter { it.providerId == p.id },
        )
    }

    @Synchronized
    override fun saveProvider(config: ModelProviderConfig, encryptedApiKey: String?, clearKey: Boolean) {
        providers[config.id] = config
        if (clearKey) apiKeysEnc.remove(config.id) else if (encryptedApiKey != null) apiKeysEnc[config.id] = encryptedApiKey
    }

    @Synchronized override fun getEncryptedApiKey(providerId: String): String? = apiKeysEnc[providerId]
    @Synchronized override fun deleteProvider(providerId: String) {
        providers.remove(providerId)
        apiKeysEnc.remove(providerId)
        models.entries.removeIf { it.value.providerId == providerId }
    }

    @Synchronized override fun saveModel(model: ModelConfig) { models[model.id] = model }
    @Synchronized override fun deleteModel(modelId: String) { models.remove(modelId) }
    @Synchronized override fun listSessions(): List<SessionSummary> = sessions.values.sortedByDescending { it.lastActivityAt }
    @Synchronized override fun searchSessions(query: String): List<SessionSummary> {
        val q = query.trim().lowercase()
        if (q.isEmpty()) return listSessions()
        val ftsMatch = rawItems.values.filter { it.ftsText.lowercase().contains(q) }.map { it.sessionId }.toSet()
        return listSessions().filter { it.title.lowercase().contains(q) || it.id in ftsMatch }
    }

    @Synchronized override fun createSession(summary: SessionSummary, permissionMode: PermissionMode) {
        sessions[summary.id] = summary
        modes[summary.id] = permissionMode
        seqs[summary.id] = 0L
    }

    @Synchronized override fun renameSession(sessionId: String, title: String) {
        sessions[sessionId]?.let { sessions[sessionId] = it.copy(title = title.take(100)) }
    }

    @Synchronized override fun touchSession(sessionId: String, lastActivityAt: Long, lastTurn: LastTurnSummary?) {
        sessions[sessionId]?.let { sessions[sessionId] = it.copy(lastActivityAt = lastActivityAt, lastTurn = lastTurn ?: it.lastTurn) }
    }

    @Synchronized override fun markSessionReadOnly(sessionId: String, reason: String) {
        sessions[sessionId]?.let { sessions[sessionId] = it.copy(readOnlyReason = reason) }
    }

    @Synchronized
    override fun deleteSession(sessionId: String) {
        sessions.remove(sessionId)
        contextResetSeqs.remove(sessionId)
        turns.entries.removeIf { it.value.first == sessionId }
        rawItems.entries.removeIf { it.value.sessionId == sessionId }
    }

    @Synchronized
    override fun sessionExists(sessionId: String): Boolean = sessionId in sessions

    @Synchronized
    override fun getContextResetAfterSeq(sessionId: String): Long? = contextResetSeqs[sessionId]

    @Synchronized
    override fun setContextResetAfterSeq(sessionId: String, seq: Long?) {
        if (seq == null) contextResetSeqs.remove(sessionId) else contextResetSeqs[sessionId] = seq
    }

    @Synchronized
    override fun getItemSeqMap(sessionId: String): Map<String, Long> =
        rawItems.values.filter { it.sessionId == sessionId }.sortedBy { it.seq }.associate { it.id to it.seq }

    @Synchronized override fun getPermissionMode(sessionId: String): PermissionMode = modes[sessionId] ?: PermissionMode.WORKSPACE_AUTO
    @Synchronized override fun setPermissionMode(sessionId: String, mode: PermissionMode) { modes[sessionId] = mode }

    @Synchronized override fun loadSessionContent(sessionId: String, secrets: SecretStore): SessionContent {
        val sTurns = turns.values.filter { it.first == sessionId }.map { it.second }.sortedBy { it.startedAt }
        var unreadable = false
        val entries = sTurns.map { t ->
            val items = rawItems.values.filter { it.turnId == t.id }.sortedBy { it.seq }.map { r ->
                val (item, lost) = decodeItem(r.id, r.startedAt, r.completedAt, r.payloadJson, r.sensitiveLabel, r.sensitiveEnc, secrets)
                if (lost) unreadable = true
                item
            }
            TurnEntry(t, items)
        }
        return SessionContent(
            seq = seqs[sessionId] ?: 0L,
            turns = entries,
            readOnlyUnreadable = unreadable,
            todos = SessionReducer.deriveTodosFromTurns(entries),
        )
    }

    @Synchronized
    override fun upsertTurn(sessionId: String, turn: Turn) {
        if (sessionId !in sessions) return
        turns[turn.id] = sessionId to turn
    }

    @Synchronized
    override fun upsertTurnWithSeq(sessionId: String, turn: Turn): Long {
        if (sessionId !in sessions) return 0L
        val seq = nextSeq(sessionId)
        turns[turn.id] = sessionId to turn
        return seq
    }

    @Synchronized
    override fun upsertItem(sessionId: String, turnId: String, item: ConversationItem, seq: Long) {
        if (sessionId !in sessions) return
        val (payload, fts) = encodeItemPayload(item)
        val meta = (item as? ConversationItem.ToolCall)?.sensitive
        val completed = when (item) {
            is ConversationItem.UserMessage -> item.completedAt
            is ConversationItem.AssistantMessage -> item.completedAt
            is ConversationItem.ToolCall -> item.completedAt
            is ConversationItem.PlanProposal -> item.completedAt
            else -> null
        }
        val keepSeq = rawItems[item.id]?.seq ?: seq
        rawItems[item.id] = RawRow(item.id, sessionId, turnId, keepSeq, item.startedAt, completed, payload, fts, meta?.placeholderLabel, meta?.encryptedPayload)
    }

    @Synchronized
    override fun upsertItemWithSeq(sessionId: String, turnId: String, item: ConversationItem): Long {
        if (sessionId !in sessions) return 0L
        val seq = nextSeq(sessionId)
        upsertItem(sessionId, turnId, item, seq)
        return seq
    }

    @Synchronized override fun nextSeq(sessionId: String): Long {
        val n = (seqs[sessionId] ?: 0L) + 1L
        seqs[sessionId] = n
        return n
    }

    @Synchronized override fun listFileBatches(limit: Int): List<FileOpBatch> = batches.values.sortedByDescending { it.createdAt }.take(limit)
    @Synchronized override fun getFileBatch(batchId: String): FileOpBatch? = batches[batchId]
    @Synchronized override fun saveFileBatch(batch: FileOpBatch) { batches[batch.id] = batch }
    @Synchronized override fun markFileBatchRolledBack(batchId: String, rolledBackAt: Long) {
        batches[batchId]?.let { batches[batchId] = it.copy(rolledBackAt = rolledBackAt) }
    }

    @Synchronized override fun listAlwaysAllowTools(): Set<String> = alwaysAllow.toSet()
    @Synchronized override fun addAlwaysAllowTool(toolName: String) { alwaysAllow.add(toolName) }
    @Synchronized override fun removeAlwaysAllowTool(toolName: String) { alwaysAllow.remove(toolName) }
    @Synchronized override fun clearAlwaysAllowTools() { alwaysAllow.clear() }
    @Synchronized override fun listMcpServers(): List<McpServerConfig> = mcpServers.values.toList()
    @Synchronized override fun saveMcpServer(server: McpServerConfig, encryptedAuthHeader: String?, clearAuth: Boolean) {
        mcpServers[server.id] = server
        if (clearAuth) mcpAuthEnc.remove(server.id) else if (encryptedAuthHeader != null) mcpAuthEnc[server.id] = encryptedAuthHeader
    }
    @Synchronized override fun getEncryptedMcpAuth(serverId: String): String? = mcpAuthEnc[serverId]
    @Synchronized override fun deleteMcpServer(serverId: String) { mcpServers.remove(serverId); mcpAuthEnc.remove(serverId) }
}
