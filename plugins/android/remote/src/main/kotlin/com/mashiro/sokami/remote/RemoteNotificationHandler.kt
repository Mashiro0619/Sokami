package com.mashiro.sokami.remote

import com.mashiro.sokami.core.PermissionMode
import com.mashiro.sokami.core.DraftUpdate
import com.mashiro.sokami.core.SecretRedactor
import com.mashiro.sokami.core.TurnStatus
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.jsonPrimitive

internal fun RemoteDesktopBackend.recordPendingSeq(map: LinkedHashMap<String, Long>, id: String, seq: Long) {
    map.remove(id)
    map[id] = seq
    while (map.size > 256) {
        val firstKey = map.entries.firstOrNull()?.key ?: break
        map.remove(firstKey)
    }
}

internal fun <T> RemoteDesktopBackend.mergePendingLocked(
    current: List<T>,
    fetched: List<T>,
    snapStart: Long,
    idOf: (T) -> String,
    addedMap: Map<String, Long>,
    resolvedMap: Map<String, Long>,
): List<T> {
    val keptFromServer = fetched.filter { item ->
        (resolvedMap[idOf(item)] ?: 0L) <= snapStart
    }
    val seen = keptFromServer.mapTo(HashSet()) { idOf(it) }
    val liveAdditions = current.filter { item ->
        val id = idOf(item)
        if (id in seen) return@filter false
        val addedAt = addedMap[id] ?: 0L
        val resolvedAt = resolvedMap[id] ?: 0L
        addedAt > snapStart && resolvedAt <= addedAt
    }
    return keptFromServer + liveAdditions
}


/** The active transcript and the account-wide session list can announce the same exit in either order. */
private fun RemoteDesktopBackend.notifyTurnExit(sessionId: String, turnId: String, title: String, status: TurnStatus) {
    if (status == TurnStatus.RUNNING) return
    synchronized(syncLock) {
        if (!notifiedTurns.add(sessionId to turnId)) return
        if (notifiedTurns.size > 256) notifiedTurns.remove(notifiedTurns.first())
    }
    onTurnCompleted(sessionId, title, status)
}

internal fun RemoteDesktopBackend.handleNotification(sock: SokamiRemoteSocketClient, method: String, params: JsonObject) {
    if (client !== sock) return
    when (method) {
        "draft/updated" -> {
            val sessionId = (params["sessionId"] as? JsonPrimitive)?.contentOrNull ?: return
            val revision = (params["revision"] as? JsonPrimitive)?.longOrNull ?: return
            _state.update { current ->
                if (current.activeSessionId == sessionId) current.copy(draftUpdate = DraftUpdate(sessionId, revision))
                else current
            }
        }
        "session/updated" -> {
            val summary = (params["session"] as? JsonObject)?.let(RemoteProtocolCodec::parseSessionSummary) ?: return
            val previous = _state.value.sessions.firstOrNull { it.id == summary.id }?.lastTurn
            val latest = summary.lastTurn
            if (latest != null && previous?.status == TurnStatus.RUNNING && previous.id == latest.id) {
                notifyTurnExit(summary.id, latest.id, summary.title, latest.status)
            }
            cacheSessionChange(summary.id, params["session"] as JsonObject)
            var archivedActive = false
            var nextActiveId: String? = null
            _state.update { cur ->
                val without = cur.sessions.filterNot { it.id == summary.id }
                val next = if (summary.archivedAt != null) {
                    without
                } else {
                    sortSessions(without + summary)
                }
                // Reset flags unconditionally on every CAS retry so stale state never leaks (P2-15).
                archivedActive = summary.archivedAt != null && cur.activeSessionId == summary.id
                nextActiveId = if (archivedActive) next.firstOrNull()?.id else null
                cur.copy(sessions = next)
            }
            if (archivedActive) {
                scope.launch {
                    val target = nextActiveId
                    if (target != null) selectSession(target) else clearActiveSession()
                }
            }
            notifyRemoteRunningCount()
        }
        "session/removed" -> {
            val sid = params["sessionId"]?.jsonPrimitive?.contentOrNull ?: return
            cacheSessionChange(sid, null)
            val removedApprovals = _state.value.approvals.filter { it.sessionId == sid }
            for (a in removedApprovals) onApprovalResolved?.invoke(a.id)
            var cleared = false
            var nextActiveId: String? = null
            _state.update { cur ->
                val remaining = cur.sessions.filterNot { it.id == sid }
                cleared = cur.activeSessionId == sid
                nextActiveId = if (cleared) remaining.firstOrNull { it.archivedAt == null }?.id else null
                cur.copy(
                    sessions = remaining,
                    approvals = cur.approvals.filterNot { it.sessionId == sid },
                    clarifications = cur.clarifications.filterNot { it.sessionId == sid },
                    plans = cur.plans.filterNot { it.sessionId == sid },
                    activeSessionId = if (cleared) null else cur.activeSessionId,
                    content = if (cleared) null else cur.content,
                    permissionMode = if (cleared) PermissionMode.WORKSPACE_AUTO else cur.permissionMode,
                    swarm = if (cleared) null else cur.swarm,
                    queuedCount = if (cleared) 0 else cur.queuedCount,
                    queuedMessages = if (cleared) emptyList() else cur.queuedMessages,
                    contextUsage = if (cleared) null else cur.contextUsage,
                    sessionChanges = if (cleared) emptyList() else cur.sessionChanges,
                    sessionLoadError = if (cleared) null else cur.sessionLoadError,
                )
            }
            if (cleared) {
                subSeq.incrementAndGet()
                val target = nextActiveId
                if (target != null) {
                    scope.launch { selectSession(target) }
                } else {
                    inNewSessionDraft = true
                }
            }
            notifyRemoteRunningCount()
        }
        "session/queueUpdated" -> {
            val sid = (params["sessionId"] as? JsonPrimitive)?.contentOrNull ?: return
            val arr = (params["messages"] as? JsonArray)
                ?: (params["items"] as? JsonArray)
                ?: (params["queue"] as? JsonArray)
            val parsed = RemoteProtocolCodec.parseQueuedMessages(arr)
            val count = arr?.size ?: (params["count"] as? JsonPrimitive)?.intOrNull ?: 0
            _state.update { cur ->
                if (sid == cur.activeSessionId) {
                    cur.copy(
                        queuedCount = count.coerceAtLeast(0),
                        queuedMessages = if (arr != null) parsed else cur.queuedMessages,
                    )
                } else cur
            }
        }
        "session/contextUsage" -> {
            val sid = (params["sessionId"] as? JsonPrimitive)?.contentOrNull ?: return
            val parsed = RemoteProtocolCodec.parseContextUsage(params["usage"] as? JsonObject) ?: return
            _state.update { cur ->
                if (sid == cur.activeSessionId) cur.copy(contextUsage = parsed) else cur
            }
        }
        "remote/updated" -> {
            // Host remote server configuration/device status changed; connection stays healthy unless revoked.
            Unit
        }
        "changes/updated", "changes/pruned" -> {
            val sid = (params["sessionId"] as? JsonPrimitive)?.contentOrNull ?: return
            if (sid == _state.value.activeSessionId) {
                refreshSessionChangesQuiet(sock, sid)
            }
        }
        "session/queueBlocked" -> {
            val sid = (params["sessionId"] as? JsonPrimitive)?.contentOrNull
            val reason = (params["reason"] as? JsonPrimitive)?.contentOrNull ?: "Message blocked by hook"
            val blockedText = (params["text"] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotBlank() }
            _state.update { cur ->
                if (sid == null || sid == cur.activeSessionId) {
                    cur.copy(
                        bannerError = SecretRedactor.redact(reason),
                        restoredDraftText = blockedText ?: cur.restoredDraftText,
                    )
                } else cur
            }
        }
        "project/updated" -> {
            val project = (params["project"] as? JsonObject)?.let(RemoteProtocolCodec::parseProject) ?: return
            _state.update { cur ->
                val next = cur.projects.filterNot { it.id == project.id } + project
                cur.copy(projects = next)
            }
        }
        "project/removed" -> {
            val pid = params["projectId"]?.jsonPrimitive?.contentOrNull ?: return
            _state.update { cur -> cur.copy(projects = cur.projects.filterNot { it.id == pid }) }
        }
        "modelProvider/updated" -> {
            val provider = (params["provider"] as? JsonObject)?.let(RemoteProtocolCodec::parseProvider) ?: return
            _state.update { cur ->
                cur.copy(providers = cur.providers.filterNot { it.id == provider.id } + provider)
            }
        }
        "modelProvider/removed" -> {
            val pid = params["providerId"]?.jsonPrimitive?.contentOrNull ?: return
            _state.update { cur -> cur.copy(providers = cur.providers.filterNot { it.id == pid }) }
        }
        "model/updated" -> {
            val model = (params["model"] as? JsonObject)?.let(RemoteProtocolCodec::parseModel) ?: return
            _state.update { cur ->
                cur.copy(
                    providers = cur.providers.map { p ->
                        if (p.id != model.providerId) p
                        else p.copy(models = p.models.filterNot { it.id == model.id } + model)
                    },
                )
            }
        }
        "model/removed" -> {
            val mid = (params["modelId"] as? JsonPrimitive)?.contentOrNull ?: return
            val pid = (params["providerId"] as? JsonPrimitive)?.contentOrNull
            _state.update { cur ->
                cur.copy(
                    providers = cur.providers.map { p ->
                        if (pid != null && p.id != pid) p
                        else p.copy(models = p.models.filterNot { it.id == mid })
                    },
                )
            }
        }
        "turn/started",
        "turn/completed",
        "item/started",
        "item/completed",
        "item/delta",
        "session/rewound",
        "session/compactionUpdated",
        "session/markersUpdated",
        "session/statsUpdated",
        -> {
            val sid = (params["sessionId"] as? JsonPrimitive)?.contentOrNull ?: return
            val nextModeFromMarker = if (method == "session/markersUpdated") {
                val markersArr = params["markers"] as? JsonArray
                val lastMarker = markersArr?.lastOrNull() as? JsonObject
                if ((lastMarker?.get("kind") as? JsonPrimitive)?.contentOrNull == "permissionMode") {
                    (lastMarker["mode"] as? JsonPrimitive)?.contentOrNull?.let(PermissionMode::fromWire)
                } else null
            } else null
            val rewoundRemovedIds = if (method == "session/rewound") {
                (params["removedTurnIds"] as? JsonArray)
                    ?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }
                    ?.toSet()
                    .orEmpty()
            } else emptySet()
            if (method == "turn/completed") {
                val turn = (params["turn"] as? JsonObject)?.let(RemoteProtocolCodec::parseTurn)
                val summary = _state.value.sessions.firstOrNull { it.id == sid }
                if (turn != null && summary != null) notifyTurnExit(sid, turn.id, summary.title, turn.status)
            }
            synchronized(syncLock) {
                if (bufferingSessionId == sid) {
                    if (bufferOverflow) return
                    if (bufferedContentEvents.size >= RemoteDesktopBackend.MAX_BUFFERED_CONTENT_EVENTS) {
                        // A sequence jump alone is legal. Only an actual local drop invalidates this snapshot.
                        bufferedContentEvents.clear()
                        bufferOverflow = true
                        return
                    }
                    bufferedContentEvents.add(method to params)
                    return
                }
                if (_state.value.activeSessionId == sid) {
                    if (resyncPending) return
                    when (progress.accept(method, params)) {
                        true -> Unit
                        false -> return
                        null -> {
                            resyncPending = true
                            val selection = subSeq.get()
                            scope.launch {
                                if (client === sock && _state.value.activeSessionId == sid && subSeq.get() == selection) {
                                    loadSessionDetail(sock, sid, forceFullSync = true)
                                }
                            }
                            if (method != "session/rewound") return
                        }
                    }
                }
                if (method == "item/delta") {
                    val turnId = params["turnId"]?.jsonPrimitive?.contentOrNull
                    val itemId = params["itemId"]?.jsonPrimitive?.contentOrNull
                    val delta = (params["delta"] as? JsonObject)?.let(RemoteProtocolCodec::parseItemDelta)
                    if (turnId != null && itemId != null && delta != null &&
                        deltaCoalescer.tryEnqueue(sid, turnId, itemId, delta)
                    ) {
                        if (deltaFlushJob?.isActive != true) {
                            deltaFlushJob = scope.launch {
                                delay(28L)
                                synchronized(syncLock) {
                                    deltaFlushJob = null
                                    if (client !== sock || deltaCoalescer.isEmpty()) return@synchronized
                                    val activeSid = _state.value.activeSessionId
                                    val batch = activeSid?.let(deltaCoalescer::takeBatch)
                                    _state.update { cur ->
                                        val content = cur.content
                                        if (cur.activeSessionId != activeSid || batch == null || content == null) cur
                                        else {
                                            val next = batch(content)
                                            cur.copy(content = next.copy(subscriptionCursor = progress.cursor))
                                        }
                                    }
                                    deltaCoalescer.clearAll()
                                }
                            }
                        }
                        return
                    }
                }
                val batch = deltaCoalescer.takeBatch(sid)
                _state.update { cur ->
                    val content = cur.content
                    if (cur.activeSessionId != sid || content == null) cur
                    else {
                        val drained = batch(content)
                        val nextContent = RemoteContentNotificationApplier.applyContentNotification(drained, method, params)
                        val nextChanges = if (rewoundRemovedIds.isNotEmpty()) {
                            cur.sessionChanges.filterNot { it.turnId in rewoundRemovedIds }
                        } else cur.sessionChanges
                        cur.copy(
                            content = nextContent.copy(subscriptionCursor = progress.cursor),
                            permissionMode = nextModeFromMarker ?: cur.permissionMode,
                            sessionChanges = nextChanges,
                        )
                    }
                }
            }
            if (method != "item/delta" && offlineCache != null) {
                val epoch = cacheEpoch.get()
                val immediateFlush = method == "turn/completed" || method == "session/rewound"
                scope.launch(cacheDispatcher) {
                    if (cacheEpoch.get() != epoch) return@launch
                    enqueueCacheEvent(sid, method, params, epoch, immediateFlush)
                }
            }
            if (method == "turn/started" || method == "turn/completed") {
                notifyRemoteRunningCount()
            }
            if (method == "turn/completed") {
                if (sid == _state.value.activeSessionId && "changes" in sock.snapshot.value.plugins) {
                    refreshSessionChangesQuiet(sock, sid)
                }
            }
        }
        "permission/modeChanged" -> {
            val sid = (params["sessionId"] as? JsonPrimitive)?.contentOrNull ?: return
            val mode = PermissionMode.fromWire((params["mode"] as? JsonPrimitive)?.contentOrNull)
            _state.update { cur ->
                if (sid == cur.activeSessionId) cur.copy(permissionMode = mode) else cur
            }
        }
        "approval/requested" -> {
            val approval = (params["approval"] as? JsonObject)?.let(RemoteProtocolCodec::parseApproval) ?: return
            synchronized(syncLock) {
                val evSeq = pendingEventSeq.incrementAndGet()
                recordPendingSeq(addedApprovalSeq, approval.id, evSeq)
                _state.update { cur ->
                    if (cur.approvals.any { it.id == approval.id }) cur
                    else cur.copy(approvals = cur.approvals + approval)
                }
            }
            val approvalCb = onApprovalAttention
            if (approvalCb != null) {
                approvalCb(approval)
            } else {
                onAttentionNeeded(
                    formatAttentionTitle("approval", approval.toolName),
                    approval.summary.ifBlank { approval.reason },
                    approval.sessionId,
                )
            }
        }
        "approval/resolved" -> {
            val id = params["approvalId"]?.jsonPrimitive?.contentOrNull ?: return
            synchronized(syncLock) {
                recordPendingSeq(resolvedApprovalSeq, id, pendingEventSeq.incrementAndGet())
                _state.update { cur -> cur.copy(approvals = cur.approvals.filterNot { it.id == id }) }
            }
            onApprovalResolved?.invoke(id)
        }
        "clarification/requested" -> {
            val clar = (params["clarification"] as? JsonObject)?.let(RemoteProtocolCodec::parseClarification) ?: return
            synchronized(syncLock) {
                recordPendingSeq(addedClarificationSeq, clar.id, pendingEventSeq.incrementAndGet())
                _state.update { cur ->
                    if (cur.clarifications.any { it.id == clar.id }) cur
                    else cur.copy(clarifications = cur.clarifications + clar)
                }
            }
            onAttentionNeeded(
                formatAttentionTitle("clarification", null),
                clar.questions.firstOrNull()?.title.orEmpty(),
                clar.sessionId,
            )
        }
        "clarification/resolved" -> {
            val id = params["clarificationId"]?.jsonPrimitive?.contentOrNull ?: return
            synchronized(syncLock) {
                recordPendingSeq(resolvedClarificationSeq, id, pendingEventSeq.incrementAndGet())
                _state.update { cur -> cur.copy(clarifications = cur.clarifications.filterNot { it.id == id }) }
            }
        }
        "plan/proposed" -> {
            val plan = (params["plan"] as? JsonObject)?.let(RemoteProtocolCodec::parsePlan) ?: return
            synchronized(syncLock) {
                recordPendingSeq(addedPlanSeq, plan.id, pendingEventSeq.incrementAndGet())
                _state.update { cur ->
                    if (cur.plans.any { it.id == plan.id }) cur
                    else cur.copy(plans = cur.plans + plan)
                }
            }
            onAttentionNeeded(formatAttentionTitle("plan", plan.title), plan.title, plan.sessionId)
        }
        "plan/resolved" -> {
            val id = params["planId"]?.jsonPrimitive?.contentOrNull ?: return
            synchronized(syncLock) {
                recordPendingSeq(resolvedPlanSeq, id, pendingEventSeq.incrementAndGet())
                _state.update { cur -> cur.copy(plans = cur.plans.filterNot { it.id == id }) }
            }
        }
        "swarm/updated" -> {
            val swarmId = (params["swarmId"] as? JsonPrimitive)?.contentOrNull
            val rootId = (params["rootSessionId"] as? JsonPrimitive)?.contentOrNull
            if (swarmId == null && rootId == null) return
            val cur = _state.value
            val activeId = cur.activeSessionId ?: return
            val team = cur.swarm?.team
            val matches = (
                rootId != null && (
                    rootId == activeId ||
                        team?.rootSessionId == rootId ||
                        RemoteDesktopBackend.lineageIncludes(cur.sessions, activeId, rootId)
                    )
                ) || (swarmId != null && team?.id == swarmId)
            if (!matches) return
            swarmDebounceJob?.cancel()
            swarmDebounceJob = scope.launch {
                delay(120L)
                if (client === sock && _state.value.activeSessionId == activeId) {
                    refreshSwarmInternal(sock, activeId)
                }
            }
        }
    }
}

