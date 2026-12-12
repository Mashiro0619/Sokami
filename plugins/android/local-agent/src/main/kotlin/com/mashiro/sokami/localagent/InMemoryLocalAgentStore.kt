package com.mashiro.sokami.localagent

import com.mashiro.sokami.core.CompactionCheckpoint
import com.mashiro.sokami.core.ConversationItem
import com.mashiro.sokami.core.FileOpBatch
import com.mashiro.sokami.core.InterruptReason
import com.mashiro.sokami.core.LastTurnSummary
import com.mashiro.sokami.core.McpServerConfig
import com.mashiro.sokami.core.McpToolSpec
import com.mashiro.sokami.core.MemoryDocument
import com.mashiro.sokami.core.ModelConfig
import com.mashiro.sokami.core.ModelProviderConfig
import com.mashiro.sokami.core.PermissionMode
import com.mashiro.sokami.core.QueueMode
import com.mashiro.sokami.core.PlanProposalStatus
import com.mashiro.sokami.core.ReasoningLevel
import com.mashiro.sokami.core.SearchHit
import com.mashiro.sokami.core.SecretStore
import com.mashiro.sokami.core.SessionContent
import com.mashiro.sokami.core.SessionReducer
import com.mashiro.sokami.core.SessionSummary
import com.mashiro.sokami.core.ToolCallStatus
import com.mashiro.sokami.core.Turn
import com.mashiro.sokami.core.TurnEntry
import com.mashiro.sokami.core.TurnStatus
import kotlinx.serialization.encodeToString
import java.util.UUID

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
    private val mcpCachedTools = mutableMapOf<String, List<McpToolSpec>>()
    private val contextResetSeqs = mutableMapOf<String, Long>()
    private val compactionSummaries = mutableMapOf<String, String>()
    private val pending = linkedMapOf<String, LocalAgentStore.PendingInput>()

    @Synchronized override fun enqueueInput(input: LocalAgentStore.PendingInput) {
        check(input.sessionId in sessions && input.id !in pending)
        pending[input.id] = input
    }

    @Synchronized override fun pendingInputs(): List<LocalAgentStore.PendingInput> = pending.values.toList()

    @Synchronized override fun removeInput(sessionId: String, id: String) {
        check(pending[id]?.sessionId == sessionId)
        pending.remove(id)
    }

    @Synchronized override fun moveInput(sessionId: String, id: String, mode: QueueMode) {
        val current = pending.getValue(id)
        check(current.sessionId == sessionId)
        pending[id] = current.copy(mode = mode)
    }
    private val drafts = mutableMapOf<String, String>()
    private val compactionsBySession = mutableMapOf<String, MutableList<CompactionCheckpoint>>()
    private val memories = linkedMapOf<String, MemoryDocument>()
    private val kv = mutableMapOf<String, String>()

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
    @Synchronized override fun listSessions(): List<SessionSummary> =
        sessions.values.sortedWith(compareByDescending<SessionSummary> { it.pinned }.thenByDescending { it.lastActivityAt })

    @Synchronized override fun searchSessions(query: String): List<SessionSummary> {
        val q = query.trim().lowercase()
        if (q.isEmpty()) return listSessions()
        val ftsMatch = rawItems.values.filter { it.ftsText.lowercase().contains(q) }.map { it.sessionId }.toSet()
        return listSessions().filter { it.title.lowercase().contains(q) || it.id in ftsMatch }
    }

    @Synchronized override fun searchMessages(query: String, limit: Int): List<SearchHit> {
        val q = query.trim()
        if (q.isEmpty()) return emptyList()
        val hits = mutableListOf<SearchHit>()
        for (row in rawItems.values) {
            if (hits.size >= limit) break
            if (row.ftsText.contains(q, ignoreCase = true)) {
                val s = sessions[row.sessionId] ?: continue
                hits.add(
                    SearchHit(
                        sessionId = row.sessionId,
                        sessionTitle = s.title,
                        turnId = row.turnId,
                        itemId = row.id,
                        snippet = buildSearchSnippet(row.ftsText, q),
                        lastActivityAt = s.lastActivityAt,
                    ),
                )
            }
        }
        for (s in sessions.values) {
            if (hits.size >= limit) break
            if (s.title.contains(q, ignoreCase = true) && hits.none { it.sessionId == s.id }) {
                hits.add(
                    SearchHit(
                        sessionId = s.id,
                        sessionTitle = s.title,
                        snippet = s.title,
                        lastActivityAt = s.lastActivityAt,
                    ),
                )
            }
        }
        return hits.sortedByDescending { it.lastActivityAt }
    }

    @Synchronized override fun createSession(summary: SessionSummary, permissionMode: PermissionMode) {
        sessions[summary.id] = summary
        modes[summary.id] = permissionMode
        seqs[summary.id] = 0L
    }

    @Synchronized override fun renameSession(sessionId: String, title: String) {
        sessions[sessionId]?.let { sessions[sessionId] = it.copy(title = title.take(100)) }
    }

    @Synchronized override fun renameSessionIfNotUserRenamed(sessionId: String, title: String): Boolean {
        if (kv.containsKey("session_renamed:$sessionId")) return false
        val existing = sessions[sessionId] ?: return false
        sessions[sessionId] = existing.copy(title = title.take(100))
        return true
    }

    @Synchronized override fun updateSessionModel(sessionId: String, modelId: String, reasoning: ReasoningLevel) {
        sessions[sessionId]?.let { sessions[sessionId] = it.copy(modelId = modelId, reasoning = reasoning) }
    }

    @Synchronized override fun updateSessionMeta(
        sessionId: String,
        pinned: Boolean?,
        archivedAt: Long?,
        clearArchive: Boolean,
        tags: List<String>?,
    ) {
        sessions[sessionId]?.let { s ->
            sessions[sessionId] = s.copy(
                pinned = pinned ?: s.pinned,
                archivedAt = if (clearArchive) null else (archivedAt ?: s.archivedAt),
                tags = tags ?: s.tags,
            )
        }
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
        modes.remove(sessionId)
        seqs.remove(sessionId)
        contextResetSeqs.remove(sessionId)
        compactionSummaries.remove(sessionId)
        pending.entries.removeIf { it.value.sessionId == sessionId }
        compactionsBySession.remove(sessionId)
        drafts.remove(sessionId)
        drafts.remove("local:$sessionId")
        kv.remove("session_prompt_snapshot:$sessionId")
        kv.remove("session_prompt_rev:$sessionId")
        kv.remove("session_prompt_body:$sessionId")
        kv.remove("session_renamed:$sessionId")
        kv.remove("session_autotitled:$sessionId")
        turns.entries.removeIf { it.value.first == sessionId }
        rawItems.entries.removeIf { it.value.sessionId == sessionId }
    }

    @Synchronized
    override fun deleteTurnsFrom(sessionId: String, fromTurnId: String): List<String> {
        val ordered = turns.values.filter { it.first == sessionId }.map { it.second }.sortedBy { it.startedAt }
        val idx = ordered.indexOfFirst { it.id == fromTurnId }
        if (idx < 0) return emptyList()
        val survivingTurnIds = ordered.take(idx).map { it.id }.toSet()
        val toDeleteIds = ordered.subList(idx, ordered.size).map { it.id }.toSet()
        val removedItems = rawItems.values.filter { it.turnId in toDeleteIds }.map { it.id }
        for (tid in toDeleteIds) turns.remove(tid)
        for (iid in removedItems) rawItems.remove(iid)
        // Prune compactions whose anchor turn was removed.
        compactionsBySession[sessionId]?.removeAll { c ->
            if (c.afterTurnId == null) survivingTurnIds.isEmpty() else c.afterTurnId !in survivingTurnIds
        }
        val latestComp = compactionsBySession[sessionId]
            ?.lastOrNull { it.status == "completed" }
        val latestCompSeq = latestComp?.let { cmp ->
            cmp.resetAfterSeq ?: cmp.afterTurnId?.let { tid ->
                rawItems.values.filter { it.sessionId == sessionId && it.turnId == tid }.maxOfOrNull { it.seq }
            }
        }
        val latestPlanClearSeq = rawItems.values
            .filter { it.sessionId == sessionId }
            .sortedByDescending { it.seq }
            .firstOrNull { row ->
                val p = runCatching { storeJson.decodeFromString<StoredItemPayload>(row.payloadJson) }.getOrNull()
                p?.type == "planProposal" && p.status == PlanProposalStatus.APPROVED_CLEAR.wireValue
            }?.seq
        when {
            latestCompSeq != null && (latestPlanClearSeq == null || latestCompSeq >= latestPlanClearSeq) -> {
                contextResetSeqs[sessionId] = latestCompSeq
                val s = latestComp.summary.takeIf { it.isNotBlank() }
                if (s == null) compactionSummaries.remove(sessionId) else compactionSummaries[sessionId] = s
            }
            latestPlanClearSeq != null -> {
                contextResetSeqs[sessionId] = latestPlanClearSeq
                compactionSummaries.remove(sessionId)
            }
            else -> {
                contextResetSeqs.remove(sessionId)
                compactionSummaries.remove(sessionId)
            }
        }
        val remainingLast = ordered.take(idx).lastOrNull()
        sessions[sessionId]?.let { s ->
            sessions[sessionId] = s.copy(
                lastTurn = remainingLast?.let { LastTurnSummary(it.id, it.status, it.interruptReason) },
            )
        }
        return removedItems
    }

    @Synchronized
    override fun forkSessionCopy(sourceSessionId: String, newSummary: SessionSummary, history: LocalAgentStore.ForkHistory) {
        check(sourceSessionId in sessions)
        val turnIdMap = linkedMapOf<String, String>()
        var lastTurn: LastTurnSummary? = null
        for (t in history.turns) {
            val newTid = "trn_${UUID.randomUUID().toString().replace("-", "").take(16)}"
            turnIdMap[t.id] = newTid
            val copied = t.copy(id = newTid, retryOf = t.retryOf?.let { turnIdMap[it] })
            turns[newTid] = newSummary.id to copied
            lastTurn = LastTurnSummary(newTid, copied.status, copied.interruptReason)
        }
        sessions[newSummary.id] = newSummary.copy(lastTurn = lastTurn)
        modes[newSummary.id] = modes[sourceSessionId] ?: PermissionMode.WORKSPACE_AUTO
        seqs[newSummary.id] = seqs[sourceSessionId] ?: 0L
        history.boundary.afterSeq?.let { contextResetSeqs[newSummary.id] = it }
        history.boundary.summary?.let { compactionSummaries[newSummary.id] = it }
        compactionsBySession[sourceSessionId]?.let { srcComps ->
            val copied = srcComps.mapNotNull { c ->
                if (c.id !in history.checkpointIds) return@mapNotNull null
                val mappedAfter = c.afterTurnId?.let { turnIdMap[it] }
                if (c.afterTurnId != null && mappedAfter == null) return@mapNotNull null
                c.copy(
                    id = "cmp_${UUID.randomUUID().toString().replace("-", "").take(16)}",
                    afterTurnId = mappedAfter,
                )
            }
            if (copied.isNotEmpty()) compactionsBySession[newSummary.id] = copied.toMutableList()
        }
        for (prefix in listOf("session_prompt_snapshot:", "session_prompt_rev:", "session_prompt_body:")) {
            kv["$prefix$sourceSessionId"]?.let { kv["$prefix${newSummary.id}"] = it }
        }
        if (newSummary.title.isNotBlank()) {
            kv["session_renamed:${newSummary.id}"] = "1"
        }
        val srcItems = rawItems.values.filter { it.sessionId == sourceSessionId }.sortedBy { it.seq }
        for (r in srcItems) {
            val newTid = turnIdMap[r.turnId] ?: continue
            val newIid = history.itemIds[r.id] ?: continue
            rawItems[newIid] = r.copy(id = newIid, sessionId = newSummary.id, turnId = newTid)
        }
    }

    @Synchronized override fun getDraft(sessionKey: String): String = drafts[sessionKey].orEmpty()

    @Synchronized override fun setDraft(sessionKey: String, text: String) {
        if (text.isEmpty()) drafts.remove(sessionKey) else drafts[sessionKey] = text
    }

    @Synchronized
    override fun sessionExists(sessionId: String): Boolean = sessionId in sessions

    @Synchronized
    override fun getContextBoundary(sessionId: String) =
        LocalAgentStore.ContextBoundary(contextResetSeqs[sessionId], compactionSummaries[sessionId])

    @Synchronized
    override fun resetContextForPlan(sessionId: String, afterSeq: Long) {
        check(sessionId in sessions)
        contextResetSeqs[sessionId] = afterSeq
        compactionSummaries.remove(sessionId)
    }

    @Synchronized
    override fun getItemSeqMap(sessionId: String): Map<String, Long> =
        rawItems.values.filter { it.sessionId == sessionId }.sortedBy { it.seq }.associate { it.id to it.seq }

    @Synchronized override fun getPermissionMode(sessionId: String): PermissionMode = modes[sessionId] ?: PermissionMode.WORKSPACE_AUTO

    @Synchronized override fun readContextSlice(sessionId: String, fromSeq: Long): LocalAgentStore.ContextSlice {
        val rows = rawItems.values.filter { it.sessionId == sessionId && it.seq >= fromSeq }.sortedBy { it.seq }
        val entries = rows.groupBy { it.turnId }.map { (turnId, items) ->
            TurnEntry(turns.getValue(turnId).second, items.map { r ->
                decodeItem(r.id, r.startedAt, r.completedAt, r.payloadJson, r.sensitiveLabel, r.sensitiveEnc, null).first
            })
        }
        return LocalAgentStore.ContextSlice(
            SessionContent(rows.lastOrNull()?.seq ?: (fromSeq - 1), entries),
            rows.associate { it.id to it.seq },
        )
    }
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
            compactions = listCompactions(sessionId),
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
        if (item is ConversationItem.UserMessage) pending.remove(item.id)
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
    @Synchronized override fun listMcpServers(): List<McpServerConfig> = mcpServers.values.map { srv ->
        srv.copy(discoveredTools = mcpCachedTools[srv.id] ?: srv.discoveredTools)
    }
    @Synchronized override fun saveMcpServer(server: McpServerConfig, encryptedAuthHeader: String?, clearAuth: Boolean) {
        mcpServers[server.id] = server
        if (server.discoveredTools.isNotEmpty()) mcpCachedTools[server.id] = server.discoveredTools
        if (clearAuth) mcpAuthEnc.remove(server.id) else if (encryptedAuthHeader != null) mcpAuthEnc[server.id] = encryptedAuthHeader
    }
    @Synchronized override fun saveMcpCachedTools(serverId: String, tools: List<McpToolSpec>) {
        mcpCachedTools[serverId] = tools
    }
    @Synchronized override fun listAllMcpCachedTools(): Map<String, List<McpToolSpec>> = mcpCachedTools.toMap()
    @Synchronized override fun getEncryptedMcpAuth(serverId: String): String? = mcpAuthEnc[serverId]
    @Synchronized override fun deleteMcpServer(serverId: String) {
        mcpServers.remove(serverId)
        mcpAuthEnc.remove(serverId)
        mcpCachedTools.remove(serverId)
    }

    @Synchronized override fun listCompactions(sessionId: String): List<CompactionCheckpoint> =
        compactionsBySession[sessionId]?.toList().orEmpty()

    @Synchronized override fun saveCompaction(sessionId: String, checkpoint: CompactionCheckpoint) {
        check(sessionId in sessions)
        if (checkpoint.status == "completed") {
            require(checkpoint.summary.isNotBlank())
            contextResetSeqs[sessionId] = requireNotNull(checkpoint.resetAfterSeq)
            compactionSummaries[sessionId] = checkpoint.summary
        }
        val list = compactionsBySession.getOrPut(sessionId) { mutableListOf() }
        list.removeAll { it.id == checkpoint.id }
        list.add(checkpoint)
    }

    @Synchronized override fun listMemories(): List<MemoryDocument> =
        memories.values.sortedWith(compareByDescending<MemoryDocument> { it.pinned }.thenByDescending { it.updatedAt })

    @Synchronized override fun saveMemory(doc: MemoryDocument) {
        memories[doc.slug] = doc
    }

    @Synchronized override fun deleteMemory(slug: String): Boolean = memories.remove(slug) != null

    @Synchronized override fun getKv(key: String): String? = kv[key]

    @Synchronized override fun setKv(key: String, value: String?) {
        if (value == null) kv.remove(key) else kv[key] = value
    }
}
