package com.mashiro.sokami.remote

import com.mashiro.sokami.core.AssistantBlock
import com.mashiro.sokami.core.ConversationItem
import com.mashiro.sokami.core.PermissionMode
import com.mashiro.sokami.core.QueueMode
import com.mashiro.sokami.core.ReasoningLevel
import com.mashiro.sokami.core.SearchHit
import com.mashiro.sokami.core.SessionChangeDiff
import com.mashiro.sokami.core.SessionChangeFile
import com.mashiro.sokami.core.SessionSummary
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put

internal suspend fun RemoteDesktopBackend.selectSessionImpl(sessionId: String) {
    inNewSessionDraft = false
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
            withContext(cacheDispatcher) { offlineCache?.loadSessionContent(sessionId) }
        } else null
        if (subSeq.get() != selectSeq) return
        pendingSelectTarget = null
        _state.update { cur ->
            cur.copy(
                activeSessionId = sessionId,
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
            loadSessionDetail(sock, sessionId)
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
            permissionMode = PermissionMode.WORKSPACE_AUTO,
            swarm = null,
            queuedCount = 0,
            queuedMessages = emptyList(),
            contextUsage = null,
            sessionChanges = emptyList(),
            sessionLoadError = null,
            bannerError = null,
        )
    }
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
    val res = sock.request(
        "session/create",
        buildJsonObject {
            if (projectId == null) put("projectId", JsonNull) else put("projectId", projectId)
            put("modelId", modelId)
            put("reasoning", reasoning.wireValue)
        },
    )
    val summary = RemoteProtocolCodec.parseSessionSummary(res["session"]?.jsonObject ?: error("Missing session"))
        ?: error("Malformed session")
    // ALWAYS enforce the displayed/selected remote permission mode (clamped away from `full_access`)
    // BEFORE activating the session; roll back the empty session if setting permission mode fails.
    val desiredMode = (permissionMode ?: _state.value.permissionMode)
        .takeIf { it != PermissionMode.FULL_ACCESS }
        ?: PermissionMode.WORKSPACE_AUTO
    try {
        sock.request(
            "permission/setMode",
            buildJsonObject {
                put("sessionId", summary.id)
                put("mode", desiredMode.wireValue)
            },
        )
    } catch (e: Throwable) {
        withContext(NonCancellable) {
            runCatching { sock.request("session/delete", buildJsonObject { put("sessionId", summary.id) }) }
        }
        throw e
    }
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

internal suspend fun RemoteDesktopBackend.deleteSessionImpl(sessionId: String): Result<Unit> = runRpc {
    requireConnected().request("session/delete", buildJsonObject { put("sessionId", sessionId) })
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
    val updated = (res["session"] as? JsonObject)?.let(RemoteProtocolCodec::parseSessionSummary)
    if (updated != null) {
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
    val updated = (res["session"] as? JsonObject)?.let(RemoteProtocolCodec::parseSessionSummary)
    var nextActiveId: String? = null
    var clearedActive = false
    _state.update { cur ->
        val without = cur.sessions.filterNot { it.id == sessionId }
        val next = if (archived || updated == null) without else sortSessions(without + updated)
        clearedActive = archived && cur.activeSessionId == sessionId
        nextActiveId = next.firstOrNull()?.id
        cur.copy(sessions = next)
    }
    if (clearedActive) {
        val target = nextActiveId
        if (target != null) selectSession(target) else clearActiveSession()
    }
}

internal suspend fun RemoteDesktopBackend.searchSessionsImpl(query: String): List<SessionSummary> {
    val q = query.trim().lowercase()
    val list = _state.value.sessions
    if (q.isEmpty()) return list
    return list.filter { it.title.lowercase().contains(q) }
}

internal suspend fun RemoteDesktopBackend.searchMessagesImpl(query: String): List<SearchHit> {
    val q = query.trim()
    if (q.isEmpty()) return emptyList()
    val snap = _state.value
    val hits = mutableListOf<SearchHit>()
    val cache = offlineCache
    for (s in snap.sessions) {
        if (hits.size >= 40) break
        val content = if (s.id == snap.activeSessionId && snap.content != null) {
            snap.content
        } else {
            withContext(cacheDispatcher) { cache?.loadSessionContent(s.id) }
        }
        var matchedContent = false
        if (content != null) {
            for (entry in content.turns) {
                for (item in entry.items) {
                    if (hits.size >= 40) break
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
                ),
            )
        }
    }
    return hits.sortedByDescending { it.lastActivityAt }
}

internal suspend fun RemoteDesktopBackend.retryTurnImpl(turnId: String): Result<Unit> = runRpc {
    val sock = requireConnected()
    val sid = _state.value.activeSessionId ?: error("No active session")
    sock.request(
        "turn/retry",
        buildJsonObject {
            put("sessionId", sid)
            put("turnId", turnId)
        },
    )
    Unit
}

internal suspend fun RemoteDesktopBackend.editTurnImpl(turnId: String, newText: String): Result<Unit> = runRpc {
    val sock = requireConnected()
    val sid = _state.value.activeSessionId ?: error("No active session")
    sock.request(
        "turn/edit",
        buildJsonObject {
            put("sessionId", sid)
            put("turnId", turnId)
            put("input", buildJsonObject { put("text", newText.trim()) })
        },
    )
    Unit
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
    val res = sock.request(
        "turn/queuePromote",
        buildJsonObject {
            put("sessionId", sid)
            put("messageId", messageId)
            put("mode", mode.wireValue)
        },
    )
    val arr = res["messages"] as? JsonArray
    if (arr != null) {
        val parsed = RemoteProtocolCodec.parseQueuedMessages(arr)
        _state.update { cur ->
            if (cur.activeSessionId == sid) cur.copy(queuedCount = parsed.size, queuedMessages = parsed) else cur
        }
    }
}

internal suspend fun RemoteDesktopBackend.getDraftImpl(sessionId: String?): String {
    val sock = client ?: return ""
    if (!sock.snapshot.value.isConnected) return ""
    return try {
        val target = if (sessionId != null) {
            buildJsonObject {
                put("kind", "session")
                put("sessionId", sessionId)
            }
        } else {
            buildJsonObject {
                put("kind", "new")
                put("projectId", JsonNull)
            }
        }
        val res = sock.request("draft/get", buildJsonObject { put("target", target) })
        (res["text"] as? JsonPrimitive)?.contentOrNull.orEmpty()
    } catch (ce: CancellationException) {
        throw ce
    } catch (_: Exception) {
        ""
    }
}

internal suspend fun RemoteDesktopBackend.saveDraftImpl(sessionId: String?, text: String) {
    val sock = client ?: return
    if (!sock.snapshot.value.isConnected) return
    try {
        val target = if (sessionId != null) {
            buildJsonObject {
                put("kind", "session")
                put("sessionId", sessionId)
            }
        } else {
            buildJsonObject {
                put("kind", "new")
                put("projectId", JsonNull)
            }
        }
        sock.request(
            "draft/set",
            buildJsonObject {
                put("target", target)
                put("text", text)
            },
        )
    } catch (ce: CancellationException) {
        throw ce
    } catch (_: Exception) {
        Unit
    }
}

internal suspend fun RemoteDesktopBackend.loadRemoteImageDataUrlImpl(resourceId: String, maxDimension: Int): Result<String> = runRpc {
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

