package com.mashiro.sokami.localagent

import com.mashiro.sokami.core.CompactionCheckpoint
import com.mashiro.sokami.core.ChatAttachment
import com.mashiro.sokami.core.QueueMode
import com.mashiro.sokami.core.ConversationItem
import com.mashiro.sokami.core.FileOpBatch
import com.mashiro.sokami.core.LastTurnSummary
import com.mashiro.sokami.core.McpServerConfig
import com.mashiro.sokami.core.McpToolSpec
import com.mashiro.sokami.core.MemoryDocument
import com.mashiro.sokami.core.ModelConfig
import com.mashiro.sokami.core.ModelProviderConfig
import com.mashiro.sokami.core.PermissionMode
import com.mashiro.sokami.core.ReasoningLevel
import com.mashiro.sokami.core.SearchHit
import com.mashiro.sokami.core.SecretStore
import com.mashiro.sokami.core.SessionContent
import com.mashiro.sokami.core.SessionSummary
import com.mashiro.sokami.core.Turn

/** Persistence contract for `LocalAndroidBackend` (SQLite + FTS5 on Android; in-memory for JVM tests). */
interface LocalAgentStore {
    data class PendingInput(
        val id: String,
        val sessionId: String,
        val text: String,
        val mode: QueueMode,
        val attachments: List<ChatAttachment>,
        val retryOf: String? = null,
    )

    data class ForkHistory(
        val turns: List<Turn>,
        val itemIds: Map<String, String>,
        val checkpointIds: Set<String>,
        val boundary: ContextBoundary,
    )

    /** Persist before accepting a send. Writing a UserMessage consumes the matching input in the same transaction. */
    fun enqueueInput(input: PendingInput)
    fun pendingInputs(): List<PendingInput>
    fun removeInput(sessionId: String, id: String)
    fun moveInput(sessionId: String, id: String, mode: QueueMode)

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
    fun searchMessages(query: String, limit: Int = 50): List<SearchHit>
    fun createSession(summary: SessionSummary, permissionMode: PermissionMode)
    fun renameSession(sessionId: String, title: String)
    /** Atomically renames a session only when it still exists and has never been manually renamed. */
    fun renameSessionIfNotUserRenamed(sessionId: String, title: String): Boolean
    fun updateSessionModel(sessionId: String, modelId: String, reasoning: ReasoningLevel)
    fun updateSessionMeta(
        sessionId: String,
        pinned: Boolean? = null,
        archivedAt: Long? = null,
        clearArchive: Boolean = false,
        tags: List<String>? = null,
    )
    fun touchSession(sessionId: String, lastActivityAt: Long, lastTurn: LastTurnSummary?)
    fun markSessionReadOnly(sessionId: String, reason: String)
    fun deleteSession(sessionId: String)
    fun deleteTurnsFrom(sessionId: String, fromTurnId: String): List<String>
    fun forkSessionCopy(sourceSessionId: String, newSummary: SessionSummary, history: ForkHistory)
    fun getPermissionMode(sessionId: String): PermissionMode
    fun setPermissionMode(sessionId: String, mode: PermissionMode)
    fun getDraft(sessionKey: String): String
    fun setDraft(sessionKey: String, text: String)

    fun loadSessionContent(sessionId: String, secrets: SecretStore): SessionContent
    fun upsertTurn(sessionId: String, turn: Turn)
    fun upsertTurnWithSeq(sessionId: String, turn: Turn): Long
    fun upsertItem(sessionId: String, turnId: String, item: ConversationItem, seq: Long)
    fun upsertItemWithSeq(sessionId: String, turnId: String, item: ConversationItem): Long
    fun nextSeq(sessionId: String): Long

    fun sessionExists(sessionId: String): Boolean
    data class ContextBoundary(val afterSeq: Long? = null, val summary: String? = null)
    data class ContextSlice(val content: SessionContent, val itemSeqs: Map<String, Long>)

    /** Read only rows created after the last fully evaluated step. No keystore probes or blob reads. */
    fun readContextSlice(sessionId: String, fromSeq: Long): ContextSlice
    fun getContextBoundary(sessionId: String): ContextBoundary
    fun resetContextForPlan(sessionId: String, afterSeq: Long)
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
    fun saveMcpCachedTools(serverId: String, tools: List<McpToolSpec>)
    fun listAllMcpCachedTools(): Map<String, List<McpToolSpec>>
    fun getEncryptedMcpAuth(serverId: String): String?
    fun deleteMcpServer(serverId: String)

    // Schema v5: Compaction checkpoints, Transparent Memories & Prompt/Automation KV
    fun listCompactions(sessionId: String): List<CompactionCheckpoint>
    /** A completed checkpoint and its new active boundary become visible together. */
    fun saveCompaction(sessionId: String, checkpoint: CompactionCheckpoint)
    fun listMemories(): List<MemoryDocument>
    fun saveMemory(doc: MemoryDocument)
    fun deleteMemory(slug: String): Boolean
    fun getKv(key: String): String?
    fun setKv(key: String, value: String?)
}
