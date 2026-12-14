package com.mashiro.sokami.remote

import com.mashiro.sokami.core.AssistantBlock
import com.mashiro.sokami.core.AttachmentUnavailable
import com.mashiro.sokami.core.ConversationItem
import com.mashiro.sokami.core.MessageSearchResult
import com.mashiro.sokami.core.DeletionWorkspace
import com.mashiro.sokami.core.PermissionMode
import com.mashiro.sokami.core.QueueMode
import com.mashiro.sokami.core.ReasoningLevel
import com.mashiro.sokami.core.SearchHit
import com.mashiro.sokami.core.SessionChangeDiff
import com.mashiro.sokami.core.SessionChangeFile
import com.mashiro.sokami.core.SessionSummary
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put

internal suspend fun RemoteDesktopBackend.selectSessionImpl(sessionId: String) {
    inNewSessionDraft = false
    draftPermission = null
    val curSnap = _state.value
    val prev = curSnap.activeSessionId
    val sock = client
    val isConnected = sock != null && sock.snapshot.value.isConnected
    if (prev == sessionId &&
        pendingSelectTarget == null &&
        curSnap.content != null &&
        curSnap.sessionLoadError == null &&
        !(curSnap.isOfflineCache && isConnected)
    ) {
        if (isConnected && curSnap.permissionMode == null) {
            readSessionPermission(sock, sessionId, subSeq.get())
        }
        return
    }
    pendingSelectTarget = sessionId
    val selectSeq = subSeq.incrementAndGet()
    var unsubscribedPrev = false
    try {
        if (prev != null && prev != sessionId && isConnected) {
            // Serialize unsubscribe/subscribe per socket, re-check subSeq/activeSessionId inside lock,
            // and rethrow CancellationException cleanly without leaking pendingSelectTarget (P1-15).
            try {
                subRpcMutex.withLock {
                    if (client === sock &&
                        sock.snapshot.value.isConnected &&
                        subSeq.get() == selectSeq &&
                        _state.value.activeSessionId == prev
                    ) {
                        sock.request("session/unsubscribe", buildJsonObject { put("sessionId", prev) })
                        unsubscribedPrev = true
                    }
                }
            } catch (ce: CancellationException) {
                throw ce
            } catch (_: Exception) {
                // Best-effort unsubscribe
            }
            if (subSeq.get() != selectSeq) return
        }
        val cachedOffline = if (!isConnected) {
            withContext(cacheDispatcher) { cacheAccess { offlineCache?.loadSessionContent(sessionId) } }
        } else null
        if (subSeq.get() != selectSeq) return
        pendingSelectTarget = null
        _state.update { cur ->
            cur.copy(
                activeSessionId = sessionId,
                permissionMode = null,
                allowedModes = emptyList(),
                remotePlanMode = null,
                content = cachedOffline,
                isOfflineCache = !isConnected,
                swarm = null,
                queuedCount = 0,
                queuedMessages = emptyList(),
                contextUsage = null,
                sessionChanges = emptyList(),
                sessionLoadError = null,
            )
        }
        if (isConnected) {
            loadSessionDetail(sock, sessionId, forceFullSync = prev == sessionId && curSnap.sessionLoadError != null)
        }
    } catch (ce: CancellationException) {
        // If we already unsubscribed `prev` while `_state` still points at `prev`, invalidate `content`
        // so re-selecting `prev` will re-subscribe cleanly instead of short-circuiting on stale content.
        if (unsubscribedPrev && prev != null && _state.value.activeSessionId == prev) {
            _state.update { cur -> if (cur.activeSessionId == prev) cur.copy(content = null) else cur }
        }
        throw ce
    } finally {
        if (subSeq.get() == selectSeq && pendingSelectTarget == sessionId) {
            pendingSelectTarget = null
        }
    }
}


internal suspend fun RemoteDesktopBackend.clearActiveSessionImpl() {
    inNewSessionDraft = true
    pendingSelectTarget = null
    subSeq.incrementAndGet()
    val prev = _state.value.activeSessionId
    val sock = client
    synchronized(syncLock) {
        if (bufferingSessionId == prev) {
            bufferingSessionId = null
            bufferedContentEvents.clear()
        }
    }
    _state.update { cur ->
        cur.copy(
            activeSessionId = null,
            content = null,
            permissionMode = null,
            allowedModes = emptyList(),
            remotePlanMode = null,
            swarm = null,
            queuedCount = 0,
            queuedMessages = emptyList(),
            contextUsage = null,
            sessionChanges = emptyList(),
            sessionLoadError = null,
            bannerError = null,
        )
    }
    if (sock?.snapshot?.value?.isConnected == true) readSessionPermission(sock, null, subSeq.get())
    if (prev != null && sock?.snapshot?.value?.isConnected == true) {
        withContext(NonCancellable) {
            try {
                subRpcMutex.withLock {
                    if (client === sock && sock.snapshot.value.isConnected && _state.value.activeSessionId != prev) {
                        sock.request("session/unsubscribe", buildJsonObject { put("sessionId", prev) })
                    }
                }
            } catch (_: Exception) {
                // Best-effort unsubscribe
            }
        }
    }
}

internal suspend fun RemoteDesktopBackend.createSessionImpl(
    projectId: String?,
    modelId: String,
    reasoning: ReasoningLevel,
    permissionMode: PermissionMode?,
): Result<SessionSummary> = runRpc {
    val createSubSeq = subSeq.get()
    val sock = requireConnected()
    val current = _state.value
    val desiredMode = checkNotNull(permissionMode ?: current.permissionMode) { "Draft permission is unconfirmed" }
    check(desiredMode in current.allowedModes) { "Draft permission is no longer available" }
    val res = sock.request(
        "session/create",
        buildJsonObject {
            if (projectId == null) put("projectId", JsonNull) else put("projectId", projectId)
            put("modelId", modelId)
            put("reasoning", reasoning.wireValue)
        },
    )
    val summary = sessionActions.summary(res["session"]?.jsonObject ?: error("Missing session"))
        ?: error("Malformed session")
    // Select only after confirmation. A missing acknowledgment does not prove the session is empty.
    val confirmed = sock.request(
        "permission/setMode",
        buildJsonObject {
            put("sessionId", summary.id)
            put("mode", desiredMode.wireValue)
        },
    )
    check(confirmed.permissionSnapshot()?.mode == desiredMode) { "Host did not confirm the requested permission mode" }
    // Only activate and subscribe if the user is still in the same draft state (`subSeq` unchanged and no active session) (P0-4).
    if (subSeq.get() == createSubSeq && _state.value.activeSessionId == null) {
        inNewSessionDraft = false
        _state.update { cur ->
            cur.copy(sessions = sortSessions(cur.sessions.filterNot { it.id == summary.id } + summary))
        }
        selectSession(summary.id)
    }
    summary
}

internal fun parseDeletionWorkspace(result: JsonObject): DeletionWorkspace? {
    val value = result.getValue("workspace")
    if (value is JsonNull) return null
    val workspace = value.jsonObject
    val version = requireNotNull((workspace["version"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull)
    require(version.isNotBlank())
    fun count(key: String) = requireNotNull((workspace[key] as? JsonPrimitive)?.takeUnless { it.isString }?.longOrNull)
        .also { require(it >= 0L) }
    return DeletionWorkspace(version, count("files"), count("directories"), count("bytes"))
}

internal suspend fun RemoteDesktopBackend.prepareDeleteSessionImpl(sessionId: String): Result<DeletionWorkspace?> = runRpc {
    parseDeletionWorkspace(requireConnected().request("session/prepareDelete", buildJsonObject { put("sessionId", sessionId) }))
}

internal suspend fun RemoteDesktopBackend.deleteSessionImpl(sessionId: String): Result<Unit> = runRpc {
    requireConnected().request("session/delete", buildJsonObject { put("sessionId", sessionId) })
    cacheSessionChange(sessionId, null)
    Unit
}

internal suspend fun RemoteDesktopBackend.renameSessionImpl(sessionId: String, title: String): Result<Unit> = runRpc {
    requireConnected().request(
        "session/rename",
        buildJsonObject {
            put("sessionId", sessionId)
            put("title", title.trim().take(100))
        },
    )
    Unit
}

internal suspend fun RemoteDesktopBackend.pinSessionImpl(sessionId: String, pinned: Boolean): Result<Unit> = runRpc {
    val res = requireConnected().request(
        "session/updateMeta",
        buildJsonObject {
            put("sessionId", sessionId)
            put("pinned", pinned)
        },
    )
    val updated = (res["session"] as? JsonObject)?.let(sessionActions::summary)
    if (updated != null) {
        cacheSessionChange(updated.id, res["session"] as JsonObject)
        _state.update { cur ->
            cur.copy(sessions = sortSessions(cur.sessions.filterNot { it.id == updated.id } + updated))
        }
    }
}

internal suspend fun RemoteDesktopBackend.archiveSessionImpl(sessionId: String, archived: Boolean): Result<Unit> = runRpc {
    val res = requireConnected().request(
        "session/updateMeta",
        buildJsonObject {
            put("sessionId", sessionId)
            put("archived", archived)
        },
    )
    val raw = requireNotNull(res["session"] as? JsonObject)
    val updated = requireNotNull(sessionActions.summary(raw))
    check(updated.id == sessionId && (updated.archivedAt != null) == archived) { "Host did not confirm archive state" }
    cacheSessionChange(sessionId, raw)
    var nextActiveId: String? = null
    var clearedActive = false
    _state.update { cur ->
        val without = cur.sessions.filterNot { it.id == sessionId }
        val next = sortSessions(without + updated)
        clearedActive = archived && cur.activeSessionId == sessionId
        nextActiveId = next.firstOrNull { it.archivedAt == null }?.id
        cur.copy(sessions = next)
    }
    if (clearedActive && _state.value.activeSessionId == sessionId && pendingSelectTarget == null) {
        val target = nextActiveId
        if (target != null) selectSession(target) else clearActiveSession()
    }
}

internal suspend fun RemoteDesktopBackend.searchSessionsImpl(query: String): List<SessionSummary> {
    val q = query.trim().lowercase()
    val list = _state.value.sessions.filter { it.archivedAt == null }
    if (q.isEmpty()) return list
    return list.filter { it.title.lowercase().contains(q) }
}

internal suspend fun RemoteDesktopBackend.searchMessagesImpl(query: String): MessageSearchResult {
    val q = query.trim()
    if (q.isEmpty()) return MessageSearchResult()
    val sock = client
    if (sock != null && sock.snapshot.value.isConnected) {
        val reply = sock.request("search/sessionMessages", buildJsonObject { put("query", q) })
        check(client === sock && sock.snapshot.value.isConnected)
        val byId = _state.value.sessions.associateBy { it.id }
        val hits = requireNotNull(reply["hits"] as? JsonArray).mapNotNull { raw ->
            val hit = raw.jsonObject
            val session = byId[(hit["sessionId"] as? JsonPrimitive)?.contentOrNull] ?: return@mapNotNull null
            if (session.archivedAt != null || session.isSubagent || session.parentSessionId != null) return@mapNotNull null
            SearchHit(
                sessionId = session.id,
                sessionTitle = session.title,
                turnId = (hit["turnId"] as? JsonPrimitive)?.contentOrNull,
                itemId = (hit["itemId"] as? JsonPrimitive)?.contentOrNull,
                snippet = requireNotNull((hit["snippet"] as? JsonPrimitive)?.contentOrNull),
                lastActivityAt = session.lastActivityAt,
                query = q,
            )
        }
        return MessageSearchResult(
            hits,
            indexing = requireNotNull((reply["indexing"] as? JsonPrimitive)?.booleanOrNull),
            hasMore = requireNotNull((reply["hasMore"] as? JsonPrimitive)?.booleanOrNull),
        )
    }
    return withContext(Dispatchers.IO) { searchCachedMessages(q) }
}

private suspend fun RemoteDesktopBackend.searchCachedMessages(q: String): MessageSearchResult {
    val epoch = cacheEpoch.get()
    val snap = _state.value
    val hits = mutableListOf<SearchHit>()
    val cache = offlineCache
    val cachedIds = cache?.cachedSessionIds().orEmpty()
    var searched = 0
    for (s in snap.sessions.sortedByDescending { it.lastActivityAt }) {
        currentCoroutineContext().ensureActive()
        check(cacheEpoch.get() == epoch)
        if (hits.size > 40) break
        if (s.archivedAt != null || s.isSubagent || s.parentSessionId != null) continue
        val content = if (s.id == snap.activeSessionId && snap.content != null) {
            snap.content
        } else if (s.id in cachedIds) cache?.loadSessionContent(s.id) else null
        var matchedContent = false
        if (content != null) {
            searched++
            turns@ for (entry in content.turns.asReversed()) {
                currentCoroutineContext().ensureActive()
                for (item in entry.items.asReversed()) {
                    if (hits.size > 40) break@turns
                    val body = when (item) {
                        is ConversationItem.UserMessage -> item.text
                        is ConversationItem.AssistantMessage ->
                            item.blocks.filterIsInstance<AssistantBlock.Text>().joinToString(" ") { it.text }
                        else -> ""
                    }
                    if (body.contains(q, ignoreCase = true)) {
                        matchedContent = true
                        val idx = body.indexOf(q, ignoreCase = true)
                        val start = (idx - 32).coerceAtLeast(0)
                        val end = (start + 120).coerceAtMost(body.length)
                        val snippet = (if (start > 0) "…" else "") +
                            body.substring(start, end).replace(Regex("""\s+"""), " ") +
                            (if (end < body.length) "…" else "")
                        hits.add(
                            SearchHit(
                                sessionId = s.id,
                                sessionTitle = s.title,
                                turnId = entry.turn.id,
                                itemId = item.id,
                                snippet = snippet,
                                lastActivityAt = s.lastActivityAt,
                                query = q,
                            ),
                        )
                    }
                }
            }
        }
        if (!matchedContent && s.title.contains(q, ignoreCase = true)) {
            hits.add(
                SearchHit(
                    sessionId = s.id,
                    sessionTitle = s.title,
                    snippet = s.title,
                    lastActivityAt = s.lastActivityAt,
                    query = q,
                ),
            )
        }
    }
    check(cacheEpoch.get() == epoch)
    return MessageSearchResult(hits.take(40), offlineBodyCount = searched, hasMore = hits.size > 40)
}

internal fun RemoteRpcException.replayFailure(itemId: String): Exception {
    if (errorDataCode != "resource.not_found" && errorDataCode != "resource.read_failed") return this
    val name = (errorDetails?.get("filename") as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
    return AttachmentUnavailable(listOfNotNull(name?.takeIf { it.isNotBlank() }), itemId, this)
}

// Retry already owns a snackbar, and editing owns an inline error. Neither should replace a connection banner.
internal suspend fun RemoteDesktopBackend.replayMessage(turnId: String, itemId: String?, newText: String? = null): Result<Unit> = runRpc(showBanner = false) {
    val sock = requireConnected()
    val sid = _state.value.activeSessionId ?: error("No active session")
    val initialSelection = subSeq.get()
    val result = try {
        sock.request(
            if (newText == null) "turn/retry" else "turn/edit",
            buildJsonObject {
                put("sessionId", sid)
                put("turnId", turnId)
                if (itemId != null) put("itemId", itemId)
                if (newText != null) put("input", buildJsonObject { put("text", newText.trim()) })
            },
        )
    } catch (failure: RemoteRpcException) {
        throw failure.replayFailure(itemId ?: turnId)
    }
    val destination = (result["sessionId"] as? JsonPrimitive)?.contentOrNull ?: error("Missing destination session")
    if (destination != sid && client === sock && initialSelection == subSeq.get() && _state.value.activeSessionId == sid) {
        selectSession(destination)
    }
}

/** A newer queue notification always wins over an in-flight hydration or resend response. */
internal fun RemoteDesktopBackend.publishQueue(
    sock: SokamiRemoteSocketClient,
    sid: String,
    messages: JsonArray,
    selection: Long? = null,
    request: Long? = null,
) {
    val parsed = RemoteProtocolCodec.parseQueuedMessages(messages)
    synchronized(syncLock) {
        if (client !== sock || _state.value.activeSessionId != sid) return
        if (selection != null && selection != subSeq.get()) return
        if (request != null && request != queueSeq.get()) return
        queueSeq.incrementAndGet()
        _state.update { cur ->
            if (cur.activeSessionId == sid) cur.copy(queuedCount = parsed.size, queuedMessages = parsed) else cur
        }
    }
}

internal suspend fun RemoteDesktopBackend.removeQueuedMessageImpl(messageId: String): Result<Unit> = runRpc {
    val sock = requireConnected()
    val sid = _state.value.activeSessionId ?: error("No active session")
    sock.request(
        "turn/queueRemove",
        buildJsonObject {
            put("sessionId", sid)
            put("messageId", messageId)
        },
    )
    Unit
}

internal suspend fun RemoteDesktopBackend.promoteQueuedMessageImpl(messageId: String, mode: QueueMode): Result<Unit> = runRpc {
    val sock = requireConnected()
    val sid = _state.value.activeSessionId ?: error("No active session")
    val selection = subSeq.get()
    val queueStart = queueSeq.get()
    val res = sock.request(
        "turn/queuePromote",
        buildJsonObject {
            put("sessionId", sid)
            put("messageId", messageId)
            put("mode", mode.wireValue)
        },
    )
    publishQueue(sock, sid, requireNotNull(res["messages"] as? JsonArray), selection, queueStart)
}

internal suspend fun RemoteDesktopBackend.loadRemoteImageDataUrlImpl(resourceId: String, maxDimension: Int): Result<String> = runRpc(showBanner = false) {
    val sock = requireConnected()
    val res = sock.request(
        "resource/readImageDataUrl",
        buildJsonObject {
            put("resourceId", resourceId)
            put("maxDimension", maxDimension.coerceIn(64, 1600))
        },
        timeoutMs = 30_000L,
    )
    (res["dataUrl"] as? JsonPrimitive)?.contentOrNull
        ?: error("Host returned empty image data URL")
}

internal suspend fun RemoteDesktopBackend.loadSessionChangesImpl(sessionId: String): Result<List<SessionChangeFile>> = runRpc {
    val sock = requireConnected()
    val res = sock.request("changes/listSession", buildJsonObject { put("sessionId", sessionId) })
    val files = RemoteProtocolCodec.parseSessionChanges(res)
    _state.update { cur ->
        if (cur.activeSessionId == sessionId) cur.copy(sessionChanges = files) else cur
    }
    files
}

internal suspend fun RemoteDesktopBackend.loadChangeDiffImpl(sessionId: String, turnId: String, path: String): Result<SessionChangeDiff> = runRpc {
    val sock = requireConnected()
    val res = sock.request(
        "changes/diff",
        buildJsonObject {
            put("sessionId", sessionId)
            put("turnId", turnId)
            put("path", path)
        },
    )
    RemoteProtocolCodec.parseFileDiff(turnId, res)
}

