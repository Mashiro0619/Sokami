package com.mashiro.sokami.remote

import com.mashiro.sokami.core.ApprovalDecision
import com.mashiro.sokami.core.BackendKind
import com.mashiro.sokami.core.ChatAttachment
import com.mashiro.sokami.core.RemoteSendTarget
import com.mashiro.sokami.core.SessionDraft
import com.mashiro.sokami.core.FirstTurnSettings
import com.mashiro.sokami.core.SecretRedactor
import com.mashiro.sokami.core.StopOutcome
import com.mashiro.sokami.core.StopResult
import com.mashiro.sokami.core.ClarificationAnswer
import com.mashiro.sokami.core.ContextInspection
import com.mashiro.sokami.core.PermissionMode
import com.mashiro.sokami.core.PlanDecision
import com.mashiro.sokami.core.QueueMode
import com.mashiro.sokami.core.ReasoningLevel
import com.mashiro.sokami.core.SessionSummary
import com.mashiro.sokami.core.SessionAction
import com.mashiro.sokami.core.SwarmTaskStatus
import com.mashiro.sokami.core.TurnStatus
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.supervisorScope
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put

internal suspend fun RemoteDesktopBackend.sendMessageImpl(
    text: String,
    queueMode: QueueMode?,
    attachments: List<ChatAttachment>,
    expectedSessionId: String?,
): Result<Unit> {
    if (text.isBlank() && attachments.isEmpty()) return Result.success(Unit)
    val sid = expectedSessionId ?: _state.value.activeSessionId ?: return Result.failure(IllegalStateException("No active session"))
    val origin = client?.serverOrigin ?: return Result.failure(IllegalStateException("Not connected to Host"))
    val target = RemoteSendTarget(origin, sid, null)
    val draft = SessionDraft(text = text, attachments = attachments)
    return sendDraftImpl(target, draft, null, queueMode).map { sends.forget(target, draft) }
}

internal suspend fun RemoteDesktopBackend.sendDraftImpl(
    target: RemoteSendTarget,
    draft: SessionDraft,
    first: FirstTurnSettings?,
    queueMode: QueueMode?,
): Result<String> = runRpc {
    val sock = requireConnected()
    val selection = subSeq.get()
    val sessionId = target.sessionId
    fun delivery(): QueueMode? {
        val state = _state.value
        check(client === sock && target.origin == sock.serverOrigin && state.activeSessionId == sessionId && subSeq.get() == selection) {
            "Active session changed before send completed"
        }
        check(state.permissionMode != null) { "Session permission is unconfirmed" }
        if (first != null) {
            check(first.mode in state.allowedModes && state.permissionMode == first.mode) { "Draft permission is unavailable" }
            return null
        }
        val running = state.runningTurn != null || state.activeSession?.lastTurn?.status == TurnStatus.RUNNING
        val action = if (running) SessionAction.ENQUEUE else SessionAction.SEND
        check(action in state.activeSession?.actions.orEmpty()) { "Sending is unavailable for this session" }
        return if (running) queueMode ?: QueueMode.STEER else null
    }
    delivery()
    val accepted = sends.submit(
        target, draft, first,
        queue = ::delivery,
        stage = { sock.stageAttachments(sessionId ?: "new:${target.projectId.orEmpty()}", it) },
        rpc = { method, params ->
            if (method == "session/getSendReceipt") sock.request(method, params, timeoutMs = 3_000L)
            else sock.request(method, params)
        },
    )
    if (client === sock && subSeq.get() == selection && _state.value.activeSessionId == sessionId) {
        _state.update { it.copy(bannerError = null) }
        if (first != null) {
            val summary = accepted.summary?.let(sessionActions::summary)
            if (summary != null) {
                _state.update { cur ->
                    if (cur.sessions.any { it.id == summary.id }) cur else cur.copy(sessions = sortSessions(cur.sessions + summary))
                }
            }
            // The composer decides whether the user is still on the originating blank page.
        }
    }
    accepted.sessionId
}

internal suspend fun RemoteDesktopBackend.setSessionModelImpl(modelId: String, reasoning: ReasoningLevel): Result<Unit> = runRpc {
    val sock = requireConnected()
    val active = _state.value.activeSession ?: error("No active session")
    check(SessionAction.MODEL in active.actions) { "Model selection is unavailable for this session" }
    val sid = active.id
    sock.request(
        "session/setModel",
        buildJsonObject {
            put("sessionId", sid)
            put("modelId", modelId)
            if (active.modelId == modelId) active.protocol?.let { put("protocol", it.wireValue) }
            put("reasoning", reasoning.wireValue)
        },
    )
    launchContextUsageRefresh(sock, sid)
    Unit
}

internal suspend fun RemoteDesktopBackend.forkSessionImpl(sessionId: String): Result<SessionSummary> = runRpc {
    val sock = requireConnected()
    val turns = if (_state.value.activeSessionId == sessionId && _state.value.content != null) {
        _state.value.content?.turns.orEmpty()
    } else {
        val sub = subRpcMutex.withLock {
            sock.request("session/subscribe", buildJsonObject { put("sessionId", sessionId) })
        }
        try {
            RemoteProtocolCodec.parseSessionContent(sub).turns
        } finally {
            if (_state.value.activeSessionId != sessionId) {
                withContext(NonCancellable) {
                    try {
                        subRpcMutex.withLock {
                            if (client === sock && _state.value.activeSessionId != sessionId && sock.snapshot.value.isConnected) {
                                sock.request("session/unsubscribe", buildJsonObject { put("sessionId", sessionId) })
                            }
                        }
                    } catch (_: Exception) {
                        // Best-effort unsubscribe
                    }
                }
            }
        }
    }
    val lastEndedTurnId = turns.lastOrNull { it.turn.status != TurnStatus.RUNNING }?.turn?.id
        ?: error("Cannot fork a session without any completed turns")
    val res = sock.request(
        "session/fork",
        buildJsonObject {
            put("sessionId", sessionId)
            put("turnId", lastEndedTurnId)
            put("cut", "after")
        },
    )
    val summary = sessionActions.summary(res["session"]?.jsonObject ?: error("Missing forked session"))
        ?: error("Malformed forked session")
    _state.update { cur ->
        cur.copy(sessions = sortSessions(cur.sessions.filterNot { it.id == summary.id } + summary))
    }
    selectSession(summary.id)
    summary
}

internal suspend fun RemoteDesktopBackend.compactSessionImpl(sessionId: String, instructions: String?): Result<Unit> = runRpc {
    val res = requireConnected().request(
        "session/compact",
        buildJsonObject {
            put("sessionId", sessionId)
            val trimmed = instructions?.trim()?.take(4_000)
            if (!trimmed.isNullOrEmpty()) put("instructions", trimmed)
        },
        timeoutMs = 120_000L,
    )
    val compObj = res["compaction"] as? JsonObject
    val parsed = compObj?.let(RemoteProtocolCodec::parseCompactionCheckpoint)
    if (parsed != null) {
        _state.update { cur ->
            val existing = cur.content
            if (cur.activeSessionId != sessionId || existing == null) cur
            else cur.copy(
                content = existing.copy(
                    seq = maxOf(existing.seq, parsed.afterSeq ?: 0L),
                    compactions = existing.compactions.filterNot { it.id == parsed.id } + parsed,
                ),
            )
        }
        if (offlineCache != null) {
            val payload = buildJsonObject {
                put("sessionId", sessionId)
                put("compaction", compObj)
            }
            val epoch = cacheEpoch.get()
            scope.launch(cacheDispatcher) {
                if (cacheEpoch.get() != epoch) return@launch
                enqueueCacheEvent(sessionId, "session/compactionUpdated", payload, epoch, immediate = true)
            }
        }
    }
    Unit
}

internal suspend fun RemoteDesktopBackend.inspectContextImpl(sessionId: String): Result<ContextInspection> = runRpc {
    val res = requireConnected().request(
        "session/inspectContext",
        buildJsonObject { put("sessionId", sessionId) },
    )
    val parsed = RemoteProtocolCodec.parseContextInspection(res)
        ?: error("Malformed context inspection payload")
    _state.update { cur ->
        if (cur.activeSessionId == sessionId) cur.copy(contextUsage = parsed.usage) else cur
    }
    parsed
}

internal suspend fun RemoteDesktopBackend.refreshPromptImpl(sessionId: String): Result<Boolean> = runRpc {
    val res = requireConnected().request(
        "session/refreshPrompt",
        buildJsonObject { put("sessionId", sessionId) },
    )
    val updated = (res["updated"] as? JsonPrimitive)?.booleanOrNull ?: false
    if (updated) {
        _state.update { cur ->
            val cu = cur.contextUsage
            if (cur.activeSessionId == sessionId && cu != null) {
                cur.copy(contextUsage = cu.copy(promptOutdated = false))
            } else cur
        }
    }
    updated
}

internal suspend fun RemoteDesktopBackend.rewindToTurnImpl(turnId: String): Result<Int> = runRpc {
    val sock = requireConnected()
    val sid = _state.value.activeSessionId ?: error("No active session")
    val selection = subSeq.get()
    val res = sock.request(
        "session/rewind",
        buildJsonObject {
            put("sessionId", sid)
            put("throughTurnId", turnId)
        },
    )
    val removedCount = (res["removedTurnIds"] as? JsonArray)?.size ?: 0
    if (client === sock && _state.value.activeSessionId == sid && subSeq.get() == selection && !synchronized(syncLock) { resyncPending }) {
        loadSessionDetail(sock, sid, forceFullSync = true)
    }
    removedCount
}

internal suspend fun RemoteDesktopBackend.interruptTurnImpl(): Result<Unit> = runRpc {
    val sock = requireConnected()
    val snap = _state.value
    val sid = snap.activeSessionId ?: return@runRpc
    val turnId = snap.runningTurn?.id
        ?: snap.activeSession?.lastTurn?.takeIf { it.status == TurnStatus.RUNNING }?.id
        ?: return@runRpc
    check(SessionAction.STOP in snap.activeSession?.actions.orEmpty()) { "Stopping is unavailable for this session" }
    sock.request(
        "turn/interrupt",
        buildJsonObject {
            put("sessionId", sid)
            put("turnId", turnId)
        },
    )
    Unit
}


internal suspend fun RemoteDesktopBackend.interruptAllRunningAndAwaitImpl(timeoutMs: Long): List<StopResult> {
    val sock = client
    val snap = _state.value
    val targets = linkedMapOf<String, String>()
    val names = snap.sessions.associate { it.id to it.title }
    val activeSid = snap.activeSessionId
    if (activeSid != null) snap.runningTurn?.let { targets[activeSid] = it.id }
    for (session in snap.sessions) {
        val turn = session.lastTurn
        if (turn?.status == TurnStatus.RUNNING) targets.putIfAbsent(session.id, turn.id)
    }
    val permitted = snap.sessions.filter { SessionAction.STOP in it.actions }.mapTo(hashSetOf()) { it.id }
    return stopRemoteTargets(
        targets, names,
        connected = { sock != null && client === sock && sock.snapshot.value.isConnected },
        permitted = permitted::contains,
    ) { sid, tid ->
        checkNotNull(sock).request(
            "turn/interrupt",
            buildJsonObject {
                put("sessionId", sid)
                put("turnId", tid)
            },
            timeoutMs = timeoutMs,
        )
    }
}

internal suspend fun stopRemoteTargets(
    targets: Map<String, String>,
    names: Map<String, String>,
    connected: () -> Boolean,
    permitted: (String) -> Boolean = { true },
    interrupt: suspend (String, String) -> Unit,
): List<StopResult> = supervisorScope {
    targets.map { (sid, tid) ->
        async {
            fun result(status: StopOutcome, detail: String? = null) =
                StopResult(BackendKind.REMOTE, sid, names[sid].orEmpty(), status, detail)
            if (!connected()) return@async result(StopOutcome.OFFLINE)
            if (!permitted(sid)) return@async result(StopOutcome.REJECTED)
            try {
                interrupt(sid, tid)
                result(StopOutcome.STOPPED)
            } catch (_: TimeoutCancellationException) {
                result(StopOutcome.TIMED_OUT)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Exception) {
                when {
                    !connected() -> result(StopOutcome.OFFLINE)
                    error is RemoteRpcException && error.errorDataCode == "turn.not_running" -> result(StopOutcome.ALREADY_ENDED)
                    error is RemoteRpcException && error.code != null ->
                        result(StopOutcome.REJECTED, SecretRedactor.redact(error.message.orEmpty()).take(240))
                    else -> result(StopOutcome.UNCONFIRMED)
                }
            }
        }
    }.awaitAll()
}

internal data class PermissionSnapshot(
    val mode: PermissionMode,
    val allowed: List<PermissionMode>,
    val planMode: PermissionMode?,
)

internal fun JsonObject.permissionSnapshot(): PermissionSnapshot? {
    fun parse(value: Any?): PermissionMode? = PermissionMode.entries.firstOrNull {
        it.wireValue == (value as? JsonPrimitive)?.contentOrNull
    }
    val mode = parse(this["mode"]) ?: return null
    val allowed = (this["allowedModes"] as? JsonArray)?.map { parse(it) ?: return null } ?: return null
    if (allowed.isEmpty() || PermissionMode.FULL_ACCESS in allowed) return null
    val plan = if (this["planMode"] is JsonNull) null else parse(this["planMode"]) ?: return null
    if (plan != null && (plan == PermissionMode.PLAN || plan !in allowed)) return null
    return PermissionSnapshot(mode, allowed.distinct(), plan)
}

internal suspend fun RemoteDesktopBackend.readSessionPermission(sock: SokamiRemoteSocketClient, sid: String?, selection: Long) {
    val request = synchronized(syncLock) {
        if (client !== sock || subSeq.get() != selection || _state.value.activeSessionId != sid) return
        permissionSeq.incrementAndGet()
    }
    val snapshot = try {
        sock.request("permission/getMode", buildJsonObject { if (sid != null) put("sessionId", sid) }).permissionSnapshot()
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (_: Exception) {
        // Keep the conversation readable. An unconfirmed mode disables submission and exposes retry.
        null
    }
    publishPermission(sock, sid, snapshot, selection, request)
}

/** Notifications are shared between origins. Re-read the choices for this connection. */
internal fun RemoteDesktopBackend.refreshPermission(sock: SokamiRemoteSocketClient, sid: String?) {
    val selection = synchronized(syncLock) {
        if (client !== sock || _state.value.activeSessionId != sid) return
        permissionSeq.incrementAndGet()
        _state.update { cur ->
            if (cur.activeSessionId == sid) cur.copy(permissionMode = null, allowedModes = emptyList(), remotePlanMode = null) else cur
        }
        subSeq.get()
    }
    scope.launch { readSessionPermission(sock, sid, selection) }
}

private fun RemoteDesktopBackend.publishPermission(
    sock: SokamiRemoteSocketClient,
    sid: String?,
    snapshot: PermissionSnapshot?,
    selection: Long,
    request: Long,
) {
    synchronized(syncLock) {
        if (client !== sock || !sock.snapshot.value.isConnected || _state.value.activeSessionId != sid) return
        if (selection != subSeq.get() || request != permissionSeq.get()) return
        val mode = if (sid == null && snapshot != null) {
            (draftPermission ?: snapshot.mode).takeIf { it in snapshot.allowed }
        } else snapshot?.mode
        _state.update { cur ->
            if (cur.activeSessionId != sid) cur else cur.copy(
                permissionMode = mode,
                allowedModes = snapshot?.allowed.orEmpty(),
                remotePlanMode = snapshot?.planMode,
            )
        }
    }
}

internal suspend fun RemoteDesktopBackend.setPermissionModeImpl(mode: PermissionMode): Result<Unit> = runRpc {
    val sock = requireConnected()
    val state = _state.value
    val sid = state.activeSessionId
    require(mode in state.allowedModes) { "Permission mode is unavailable" }
    if (sid == null) {
        synchronized(syncLock) {
            check(client === sock && _state.value.activeSessionId == null && mode in _state.value.allowedModes)
            draftPermission = mode
            _state.update { if (it.activeSessionId == null) it.copy(permissionMode = mode) else it }
        }
        return@runRpc
    }
    val selection = subSeq.get()
    val request = permissionSeq.incrementAndGet()
    val res = sock.request(
        "permission/setMode",
        buildJsonObject {
            put("sessionId", sid)
            put("mode", mode.wireValue)
        },
    )
    val effective = res.permissionSnapshot()
    publishPermission(sock, sid, effective, selection, request)
    check(effective?.mode == mode) { "Host did not confirm the permission mode" }
}

internal suspend fun RemoteDesktopBackend.respondApprovalImpl(
    approvalId: String,
    decision: ApprovalDecision,
    choiceId: String?,
): Result<Unit> = runRpc {
    val approval = state.value.approvals.firstOrNull { it.id == approvalId } ?: error("Approval is no longer pending")
    require(approval.permits(decision, choiceId)) { "This approval action is unavailable" }
    requireConnected().request(
        "approval/respond",
        buildJsonObject {
            put("approvalId", approvalId)
            put("decision", decision.wireValue)
            if (choiceId != null) put("choiceId", choiceId)
        },
    )
    synchronized(syncLock) {
        recordPendingSeq(resolvedApprovalSeq, approvalId, pendingEventSeq.incrementAndGet())
        _state.update { cur -> cur.copy(approvals = cur.approvals.filterNot { it.id == approvalId }) }
    }
    onApprovalResolved?.invoke(approvalId)
    Unit
}

internal suspend fun RemoteDesktopBackend.respondClarificationImpl(
    clarificationId: String,
    answers: List<ClarificationAnswer>,
    skippedAll: Boolean,
): Result<Unit> = runRpc {
    requireConnected().request(
        "clarification/respond",
        buildJsonObject {
            put("clarificationId", clarificationId)
            put(
                "answers",
                buildJsonArray {
                    for (a in answers) {
                        add(
                            buildJsonObject {
                                put("questionId", a.questionId)
                                put("selected", buildJsonArray { a.selected.forEach { add(JsonPrimitive(it)) } })
                                if (!a.customText.isNullOrBlank()) put("customText", a.customText)
                                if (a.skipped) put("skipped", true)
                            },
                        )
                    }
                },
            )
            if (skippedAll) put("skippedAll", true)
        },
    )
    synchronized(syncLock) {
        recordPendingSeq(resolvedClarificationSeq, clarificationId, pendingEventSeq.incrementAndGet())
        _state.update { cur -> cur.copy(clarifications = cur.clarifications.filterNot { it.id == clarificationId }) }
    }
    Unit
}

internal suspend fun RemoteDesktopBackend.respondPlanImpl(
    planId: String,
    decision: PlanDecision,
    feedback: String?,
    nextMode: PermissionMode?,
): Result<Unit> = runRpc {
    val current = _state.value
    require(current.activePlans.any { it.id == planId }) { "Plan is no longer pending" }
    if (decision != PlanDecision.REVISE) {
        require(nextMode != null && nextMode == current.remotePlanMode) { "Plan execution mode is unavailable" }
    }
    requireConnected().request(
        "plan/respond",
        buildJsonObject {
            put("planId", planId)
            if (decision != PlanDecision.REVISE && nextMode != null) put("nextMode", nextMode.wireValue)
            put("decision", decision.wireValue)
            if (!feedback.isNullOrBlank()) put("feedback", feedback.trim())
        },
    )
    synchronized(syncLock) {
        recordPendingSeq(resolvedPlanSeq, planId, pendingEventSeq.incrementAndGet())
        _state.update { cur -> cur.copy(plans = cur.plans.filterNot { it.id == planId }) }
    }
    Unit
}

internal suspend fun RemoteDesktopBackend.refreshSwarmImpl() {
    val sock = client ?: return
    val sid = _state.value.activeSessionId ?: return
    if (sock.snapshot.value.isConnected) refreshSwarmInternal(sock, sid)
}

internal suspend fun RemoteDesktopBackend.createSwarmImpl(title: String?): Result<Unit> = runRpc {
    val sock = requireConnected()
    val sid = _state.value.activeSessionId ?: error("No active session")
    val seq = swarmSeq.incrementAndGet()
    val res = sock.request(
        "swarm/create",
        buildJsonObject {
            put("rootSessionId", sid)
            if (!title.isNullOrBlank()) put("title", title.trim())
        },
    )
    if (client === sock && swarmSeq.get() == seq) {
        _state.update { cur ->
            if (cur.activeSessionId == sid) cur.copy(swarm = RemoteProtocolCodec.parseSwarmSnapshot(res["snapshot"]))
            else cur
        }
    }
}

internal suspend fun RemoteDesktopBackend.postSwarmMessageImpl(body: String): Result<Unit> = runRpc {
    val sock = requireConnected()
    val swarmId = _state.value.swarm?.team?.id ?: error("No active Swarm")
    val trimmed = body.trim()
    if (trimmed.isEmpty()) return@runRpc
    sock.request(
        "swarm/postMessage",
        buildJsonObject {
            put("swarmId", swarmId)
            put("body", trimmed)
        },
    )
    refreshSwarm()
}

internal suspend fun RemoteDesktopBackend.createSwarmTaskImpl(title: String, description: String, assignee: String?): Result<Unit> =
    runRpc {
        val sock = requireConnected()
        val swarmId = _state.value.swarm?.team?.id ?: error("No active Swarm")
        sock.request(
            "swarm/createTask",
            buildJsonObject {
                put("swarmId", swarmId)
                put("title", title.trim())
                if (description.isNotBlank()) put("description", description.trim())
                if (!assignee.isNullOrBlank()) put("assignee", assignee.trim())
            },
        )
        refreshSwarm()
    }

internal suspend fun RemoteDesktopBackend.updateSwarmTaskImpl(taskId: String, status: SwarmTaskStatus, note: String?): Result<Unit> =
    runRpc {
        val sock = requireConnected()
        val swarmId = _state.value.swarm?.team?.id ?: error("No active Swarm")
        sock.request(
            "swarm/updateTask",
            buildJsonObject {
                put("swarmId", swarmId)
                put("taskId", taskId)
                put("status", status.wireValue)
                if (note != null) put("note", note)
            },
        )
        refreshSwarm()
    }

