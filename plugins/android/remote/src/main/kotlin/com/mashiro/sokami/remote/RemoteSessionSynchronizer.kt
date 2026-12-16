package com.mashiro.sokami.remote

import com.mashiro.sokami.core.SecretRedactor
import com.mashiro.sokami.core.SessionReducer
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.supervisorScope
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put

internal fun RemoteDesktopBackend.invalidateAndClearCache() {
    cacheEpoch.incrementAndGet()
    scope.launch(cacheDispatcher) {
        cacheFlushJobs.values.forEach { it.cancel() }
        cacheFlushJobs.clear()
        pendingCacheEvents.clear()
        offlineCache?.clear()
    }
}

/** Caller runs on cacheDispatcher. Never advance a cursor without its committed content. */
internal fun RemoteDesktopBackend.flushPendingCacheOnDispatcher(sessionId: String, expectedEpoch: Long) {
    cacheFlushJobs.remove(sessionId)?.cancel()
    val events = pendingCacheEvents.remove(sessionId) ?: return
    val cache = offlineCache ?: return
    if (cacheEpoch.get() != expectedEpoch) return
    val row = RemoteOfflineCacheCodec.applyLiveNotifications(
        baseRaw = cache.loadSessionContentRaw(sessionId),
        updates = events,
        baseAlreadyRedacted = true,
    ) ?: return
    if (cacheEpoch.get() == expectedEpoch) {
        cacheAccess { cache.saveSessionContentRaw(sessionId, row.first, row.second, alreadyRedacted = true) }
    }
}

internal fun RemoteDesktopBackend.flushAllPendingCacheOnDispatcher(expectedEpoch: Long) {
    for (sessionId in pendingCacheEvents.keys.toList()) flushPendingCacheOnDispatcher(sessionId, expectedEpoch)
}

/** Buffer event references only. Bound the batch even under a sustained burst of tool completions. */
internal fun RemoteDesktopBackend.enqueueCacheEvent(
    sessionId: String, method: String, params: JsonObject, expectedEpoch: Long, immediate: Boolean,
) {
    if (cacheEpoch.get() != expectedEpoch) return
    val events = pendingCacheEvents.getOrPut(sessionId) { mutableListOf() }
    events.add(method to params)
    if (immediate || events.size >= RemoteDesktopBackend.MAX_BUFFERED_CONTENT_EVENTS) {
        flushPendingCacheOnDispatcher(sessionId, expectedEpoch)
        return
    }
    if (cacheFlushJobs[sessionId]?.isActive == true) return
    cacheFlushJobs[sessionId] = scope.launch(cacheDispatcher) {
        delay(RemoteDesktopBackend.CACHE_WRITE_DEBOUNCE_MS)
        flushPendingCacheOnDispatcher(sessionId, expectedEpoch)
    }
}

internal inline fun <T> RemoteDesktopBackend.cacheAccess(block: () -> T): T? =
    try {
        block()
    } catch (ce: CancellationException) {
        throw ce
    } catch (e: Exception) {
        _state.update { it.copy(bannerError = SecretRedactor.redact(e.message ?: e.javaClass.simpleName)) }
        null
    }

internal fun RemoteDesktopBackend.cacheSessionChange(sessionId: String, summary: JsonObject?) {
    synchronized(syncLock) { sessionListChanges?.put(sessionId, summary) }
    val cache = offlineCache ?: return
    val epoch = cacheEpoch.get()
    scope.launch(cacheDispatcher) {
        if (cacheEpoch.get() != epoch) return@launch
        if (summary == null || summary["archivedAt"]?.let { it !is JsonNull } == true) {
            cacheFlushJobs.remove(sessionId)?.cancel()
            pendingCacheEvents.remove(sessionId)
        }
        cacheAccess { cache.updateSession(sessionId, summary) }
    }
}

/** Hydrates cached remote sessions and transcript so disconnected users keep read-only offline access. */
internal fun RemoteDesktopBackend.hydrateFromOfflineCacheImpl(expectedEpoch: Long = cacheEpoch.get()) {
    if (cacheEpoch.get() != expectedEpoch || manuallyDisconnected || credentialStore.load() == null) return
    val cache = offlineCache ?: return
    val cachedSessions = cacheAccess { cache.loadSessions() } ?: return
    if (cachedSessions.isEmpty()) return
    val preSnap = _state.value
    if (cacheEpoch.get() != expectedEpoch ||
        manuallyDisconnected ||
        preSnap.connection?.authFailure != null ||
        preSnap.ready ||
        preSnap.sessions.isNotEmpty()
    ) {
        return
    }
    fun selectVisible(id: String?) = if (inNewSessionDraft) null else (
        id?.takeIf { target -> cachedSessions.any { it.id == target && it.archivedAt == null } }
            ?: cachedSessions.firstOrNull { it.archivedAt == null }?.id
    )
    val candidateTargetId = selectVisible(preSnap.activeSessionId)
    val preloadedContent = candidateTargetId?.let(cache::loadSessionContent)
    _state.update { cur ->
        if (cacheEpoch.get() != expectedEpoch ||
            manuallyDisconnected ||
            cur.connection?.authFailure != null ||
            cur.ready ||
            cur.sessions.isNotEmpty()
        ) {
            return@update cur
        }
        val targetId = selectVisible(cur.activeSessionId)
        val matchedContent = if (targetId != null && targetId == candidateTargetId) preloadedContent else null
        cur.copy(
            sessions = cachedSessions,
            activeSessionId = targetId,
            permissionMode = null,
            allowedModes = emptyList(),
            remotePlanMode = null,
            content = matchedContent ?: cur.content,
            isOfflineCache = true,
        )
    }
}

internal suspend fun RemoteDesktopBackend.hydrateAfterConnect(sock: SokamiRemoteSocketClient) {
    val changes = mutableMapOf<String, JsonObject?>()
    val hSeq = synchronized(syncLock) {
        if (client !== sock) return
        sessionListChanges = changes
        hydrateSeq.incrementAndGet()
    }
    val pendSnapStart = pendingEventSeq.get()
    try {
        val (sesRes, prjRes, provRes, pendRes) = supervisorScope {
            val s = async { sock.request("session/list") }
            val p = async {
                try {
                    sock.request("project/list")
                } catch (ce: CancellationException) {
                    throw ce
                } catch (_: Exception) {
                    buildJsonObject {}
                }
            }
            val m = async { sock.request("modelProvider/list") }
            val a = async {
                try {
                    sock.request("approval/listPending")
                } catch (ce: CancellationException) {
                    throw ce
                } catch (_: Exception) {
                    buildJsonObject {}
                }
            }
            listOf(s.await(), p.await(), m.await(), a.await())
        }
        if (client !== sock || hydrateSeq.get() != hSeq) return

        val snapshot = requireNotNull(sesRes["sessions"] as? JsonArray).associateByTo(linkedMapOf()) {
            requireNotNull(((it as JsonObject)["id"] as? JsonPrimitive)?.contentOrNull)
        }
        val projects = (prjRes["projects"] as? JsonArray)
            ?.mapNotNull { (it as? JsonObject)?.let(RemoteProtocolCodec::parseProject) }
            .orEmpty()
        val providers = (provRes["providers"] as? JsonArray)
            ?.mapNotNull { (it as? JsonObject)?.let(RemoteProtocolCodec::parseProvider) }
            .orEmpty()
        val approvals = (pendRes["approvals"] as? JsonArray)
            ?.mapNotNull { (it as? JsonObject)?.let(RemoteProtocolCodec::parseApproval) }
            .orEmpty()
        val clarifications = (pendRes["clarifications"] as? JsonArray)
            ?.mapNotNull { (it as? JsonObject)?.let(RemoteProtocolCodec::parseClarification) }
            .orEmpty()
        val plans = (pendRes["plans"] as? JsonArray)
            ?.mapNotNull { (it as? JsonObject)?.let(RemoteProtocolCodec::parsePlan) }
            .orEmpty()

        var resolvedTargetId: String? = null
        synchronized(syncLock) {
            if (client !== sock || hydrateSeq.get() != hSeq) return
            // A concurrent archive or removal wins over the older list reply, even on first connect.
            for ((id, live) in changes) {
                if (live == null) snapshot.remove(id) else snapshot[id] = live
            }
            sessionListChanges = null
            sessionActions = RemoteSessionActions(sesRes["actions"] as? JsonObject)
            val sessions = sortSessions(snapshot.values.mapNotNull {
                sessionActions.summary(it as JsonObject)
            })
            _state.update { cur ->
                val prevId = cur.activeSessionId
                val targetId = when {
                    prevId != null && sessions.any { it.id == prevId && it.archivedAt == null } -> prevId
                    inNewSessionDraft -> null
                    else -> sessions.firstOrNull { it.archivedAt == null }?.id
                }
                resolvedTargetId = targetId
                val keepExisting = targetId != null && targetId == prevId
                cur.copy(
                    sessions = sessions,
                    projects = projects,
                    providers = providers,
                    approvals = mergePendingLocked(
                        cur.approvals, approvals, pendSnapStart, { it.id }, addedApprovalSeq, resolvedApprovalSeq,
                    ),
                    clarifications = mergePendingLocked(
                        cur.clarifications, clarifications, pendSnapStart, { it.id }, addedClarificationSeq, resolvedClarificationSeq,
                    ),
                    plans = mergePendingLocked(
                        cur.plans, plans, pendSnapStart, { it.id }, addedPlanSeq, resolvedPlanSeq,
                    ),
                    activeSessionId = targetId,
                    permissionMode = null,
                    allowedModes = emptyList(),
                    remotePlanMode = null,
                    bannerError = null,
                    isOfflineCache = false,
                    sessionLoadError = if (keepExisting) cur.sessionLoadError else null,
                    content = if (keepExisting) cur.content else null,
                    swarm = if (keepExisting) cur.swarm else null,
                    queuedCount = if (keepExisting) cur.queuedCount else 0,
                    queuedMessages = if (keepExisting) cur.queuedMessages else emptyList(),
                    contextUsage = if (keepExisting) cur.contextUsage else null,
                    sessionChanges = if (keepExisting) cur.sessionChanges else emptyList(),
                )
            }
            // Landing on the blank new-session page keeps it pinned across reconnects until a session is selected.
            if (resolvedTargetId == null && _state.value.activeSessionId == null && pendingSelectTarget == null) {
                inNewSessionDraft = true
            }
            if (offlineCache != null) {
                val epoch = cacheEpoch.get()
                scope.launch(cacheDispatcher) {
                    if (cacheEpoch.get() == epoch) {
                        cacheAccess { offlineCache.saveSessionsRaw(JsonArray(snapshot.values.toList()).toString()) }
                    }
                }
            }
        }
        notifyRemoteRunningCount()
        val targetId = resolvedTargetId
        if (targetId != null) {
            loadSessionDetail(sock, targetId)
        } else {
            readSessionPermission(sock, null, subSeq.get())
        }
    } catch (ce: CancellationException) {
        throw ce
    } catch (e: Exception) {
        if (client !== sock || hydrateSeq.get() != hSeq) return
        _state.update { it.copy(bannerError = SecretRedactor.redact(e.message ?: "Sync failed")) }
    } finally {
        synchronized(syncLock) {
            if (sessionListChanges === changes) sessionListChanges = null
        }
    }
}

internal suspend fun RemoteDesktopBackend.loadSessionDetail(
    sock: SokamiRemoteSocketClient,
    sessionId: String,
    forceFullSync: Boolean = false,
    retryOverflow: Boolean = true,
) {
    val seq = subSeq.incrementAndGet()
    val pendSnapStart = pendingEventSeq.get()
    var lostBuffer = false
    synchronized(syncLock) {
        activeSubSeq = seq
        bufferingSessionId = sessionId
        bufferOverflow = false
        resyncPending = false
        deltaFlushJob?.cancel()
        deltaFlushJob = null
        deltaCoalescer.clearAll()
        bufferedContentEvents.clear()
    }
    _state.update { it.copy(sessionLoadError = null) }
    val (baseContent, baseRaw, cachedDiskSeq) = withContext(cacheDispatcher) {
        val epoch = cacheEpoch.get()
        flushPendingCacheOnDispatcher(sessionId, epoch)
        val inMemory = _state.value.takeIf { it.activeSessionId == sessionId }?.content
        val raw = offlineCache?.loadSessionContentRaw(sessionId)
        val diskSeq = offlineCache?.getCachedSeq(sessionId)
        val fromCache = inMemory ?: cacheAccess { offlineCache?.loadSessionContent(sessionId) }
        Triple(fromCache, raw, diskSeq)
    }
    // Use the minimum of in-memory seq and persisted cache seq so `mergeSubscribePayload` never creates an
    // unrecoverable event gap (e.g. when memory is ahead of disk or disk was truncated to seq = 0).
    val cachedSeq: Long? = when {
        forceFullSync -> null
        baseContent == null || baseContent.seq <= 0L -> null
        offlineCache == null -> baseContent.seq
        baseRaw == null || cachedDiskSeq == null || cachedDiskSeq <= 0L -> null
        else -> minOf(baseContent.seq, cachedDiskSeq)
    }
    try {
        coroutineScope {
            val subDef = async {
                subRpcMutex.withLock {
                    if (cachedSeq != null) {
                        try {
                            val delta = sock.request(
                                "session/subscribe",
                                buildJsonObject {
                                    put("sessionId", sessionId)
                                    put("afterSeq", cachedSeq)
                                },
                            )
                            true to delta
                        } catch (e: RemoteRpcException) {
                            // A restored Host database can have a smaller last seq than our cached watermark.
                            if (e.errorDataCode != STALE_HISTORY && e.code != -32602) throw e
                            synchronized(syncLock) {
                                if (activeSubSeq == seq) {
                                    bufferedContentEvents.clear()
                                    bufferOverflow = false
                                }
                            }
                            val full = sock.request(
                                "session/subscribe",
                                buildJsonObject { put("sessionId", sessionId) },
                            )
                            false to full
                        }
                    } else {
                        val full = sock.request(
                            "session/subscribe",
                            buildJsonObject { put("sessionId", sessionId) },
                        )
                        false to full
                    }
                }
            }
            val modeDef = async { readSessionPermission(sock, sessionId, seq) }
            val pendDef = async { sock.request("approval/listPending") }
            val queueStart = queueSeq.get()
            val queueDef = async {
                try {
                    sock.request("turn/queueList", buildJsonObject { put("sessionId", sessionId) })
                } catch (ce: CancellationException) {
                    throw ce
                } catch (_: Exception) {
                    null
                }
            }

            val (usedAfterSeq, sub) = subDef.await()
            val fetchedContent = RemoteProtocolCodec.parseSessionContent(sub, isDelta = usedAfterSeq)
            val effectiveBase = if (usedAfterSeq) baseContent else null
            val mergedBase = if (effectiveBase != null) {
                SessionReducer.mergeDeltaContent(effectiveBase, fetchedContent, timelineUnchanged = sub["timelineUnchanged"] == JsonPrimitive(true))
            } else {
                fetchedContent
            }
            var staleSubscribe = false
            synchronized(syncLock) {
                if (client !== sock || subSeq.get() != seq || _state.value.activeSessionId != sessionId) {
                    if (activeSubSeq == seq) {
                        bufferingSessionId = null
                        bufferedContentEvents.clear()
                    }
                    staleSubscribe = true
                } else if (bufferOverflow || !replayableBuffer(mergedBase.subscriptionCursor)) {
                    staleSubscribe = true
                    lostBuffer = true
                    resyncPending = true
                } else {
                    val buffered = bufferedContentEvents.toList()
                    bufferedContentEvents.clear()
                    if (activeSubSeq == seq) bufferingSessionId = null
                    _state.update { cur ->
                        if (cur.activeSessionId != sessionId) return@update cur
                        val existing = cur.content
                        var merged = if (usedAfterSeq && existing != null && mergedBase.seq < existing.seq) {
                            existing
                        } else {
                            mergedBase
                        }
                        for ((evMethod, evParams) in buffered) {
                            merged = RemoteContentNotificationApplier.applyContentNotification(merged, evMethod, evParams)
                        }
                        cur.copy(content = merged.copy(subscriptionCursor = progress.cursor), isOfflineCache = false, sessionLoadError = null)
                    }
                    // Enqueue cache persistence while still holding syncLock so single-threaded cacheDispatcher
                    // writes this subscribe+buffered snapshot strictly before any subsequent live notification.
                    if (offlineCache != null) {
                        val subscribeBaseRaw = if (usedAfterSeq) baseRaw else null
                        val epoch = cacheEpoch.get()
                        scope.launch(cacheDispatcher) {
                            if (cacheEpoch.get() != epoch) return@launch
                            var (curSeq, curJson) = RemoteOfflineCacheCodec.mergeSubscribePayload(
                                baseRaw = subscribeBaseRaw,
                                delta = sub,
                            )
                            // Preserve `0L` when payload was truncated so online sync requests a full snapshot!
                            if (curSeq > 0L) curSeq = maxOf(curSeq, mergedBase.seq)
                            RemoteOfflineCacheCodec.applyLiveNotifications(
                                baseRaw = curJson,
                                updates = buffered,
                                baseAlreadyRedacted = true,
                            )?.let { applied ->
                                curSeq = applied.first
                                curJson = applied.second
                            }
                            if (cacheEpoch.get() == epoch && _state.value.sessions.any { it.id == sessionId && it.archivedAt == null }) {
                                cacheAccess { offlineCache.saveSessionContentRaw(sessionId, curSeq, curJson, alreadyRedacted = true) }
                            }
                        }
                    }
                }
            }
            if (staleSubscribe) {
                // Cancel sibling detail RPCs so `coroutineScope` exits immediately instead of blocking (P2-15).
                modeDef.cancel()
                pendDef.cancel()
                queueDef.cancel()
                // Release the stale Host subscription under `subRpcMutex` when another session became active while in-flight.
                if (client === sock && _state.value.activeSessionId != sessionId && sock.snapshot.value.isConnected) {
                    scope.launch {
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
                return@coroutineScope
            }

            modeDef.await()
            val queueRes = queueDef.await()
            val queueArr = queueRes?.get("messages") as? JsonArray
            if (queueArr != null) publishQueue(sock, sessionId, queueArr, seq, queueStart)

            val pendRes = pendDef.await()
            val approvals = (pendRes["approvals"] as? JsonArray)
                ?.mapNotNull { (it as? JsonObject)?.let(RemoteProtocolCodec::parseApproval) }
                .orEmpty()
            val clarifications = (pendRes["clarifications"] as? JsonArray)
                ?.mapNotNull { (it as? JsonObject)?.let(RemoteProtocolCodec::parseClarification) }
                .orEmpty()
            val plans = (pendRes["plans"] as? JsonArray)
                ?.mapNotNull { (it as? JsonObject)?.let(RemoteProtocolCodec::parsePlan) }
                .orEmpty()
            synchronized(syncLock) {
                if (client === sock && subSeq.get() == seq && _state.value.activeSessionId == sessionId) {
                    _state.update { cur ->
                        cur.copy(
                            approvals = mergePendingLocked(
                                cur.approvals, approvals, pendSnapStart, { it.id }, addedApprovalSeq, resolvedApprovalSeq,
                            ),
                            clarifications = mergePendingLocked(
                                cur.clarifications, clarifications, pendSnapStart, { it.id }, addedClarificationSeq, resolvedClarificationSeq,
                            ),
                            plans = mergePendingLocked(
                                cur.plans, plans, pendSnapStart, { it.id }, addedPlanSeq, resolvedPlanSeq,
                            ),
                        )
                    }
                }
            }
        }
        if (client === sock && subSeq.get() == seq && _state.value.activeSessionId == sessionId) {
            if (lostBuffer) {
                check(retryOverflow) { "Session updates could not be synchronized. Reload this session." }
                return loadSessionDetail(sock, sessionId, forceFullSync = true, retryOverflow = false)
            }
            refreshSwarmInternal(sock, sessionId)
            if (forceFullSync && "changes" in sock.snapshot.value.plugins) refreshSessionChangesQuiet(sock, sessionId)
            launchContextUsageRefresh(sock, sessionId)
        }
    } catch (ce: CancellationException) {
        throw ce
    } catch (e: Exception) {
        if (client !== sock || subSeq.get() != seq || _state.value.activeSessionId != sessionId) return
        synchronized(syncLock) {
            if (activeSubSeq == seq) resyncPending = true
        }
        _state.update { cur ->
            if (cur.activeSessionId == sessionId && subSeq.get() == seq) {
                cur.copy(sessionLoadError = SecretRedactor.redact(e.message ?: "Failed to load session"))
            } else cur
        }
    } finally {
        synchronized(syncLock) {
            if (activeSubSeq == seq) {
                bufferingSessionId = null
                bufferedContentEvents.clear()
            }
        }
    }
}

/** Called under syncLock. Remove notifications already represented by the snapshot, including text deltas. */
private fun RemoteDesktopBackend.replayableBuffer(snapshot: Long?): Boolean {
    val incoming = SubscriptionProgress(snapshot)
    val iterator = bufferedContentEvents.iterator()
    while (iterator.hasNext()) {
        val (method, params) = iterator.next()
        when (incoming.accept(method, params)) {
            true -> Unit
            false -> iterator.remove()
            null -> return false
        }
    }
    progress = incoming
    return true
}

internal fun RemoteDesktopBackend.launchContextUsageRefresh(sock: SokamiRemoteSocketClient, sessionId: String) {
    val reqSeq = contextUsageSeq.incrementAndGet()
    scope.launch {
        if (client !== sock || _state.value.activeSessionId != sessionId) return@launch
        val summary = _state.value.sessions.firstOrNull { it.id == sessionId }
        if (summary?.hasExternalExecutor == true) return@launch
        try {
            val res = sock.request("session/inspectContext", buildJsonObject { put("sessionId", sessionId) })
            val parsed = RemoteProtocolCodec.parseContextInspection(res) ?: return@launch
            if (client !== sock || contextUsageSeq.get() != reqSeq) return@launch
            _state.update { cur ->
                if (cur.activeSessionId == sessionId) cur.copy(contextUsage = parsed.usage) else cur
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (_: Exception) {
            // Best-effort background refresh.
        }
    }
}

internal fun RemoteDesktopBackend.refreshSessionChangesQuiet(sock: SokamiRemoteSocketClient, sessionId: String) {
    val reqSeq = sessionChangesSeq.incrementAndGet()
    scope.launch {
        if (client !== sock || _state.value.activeSessionId != sessionId) return@launch
        try {
            val res = sock.request("changes/listSession", buildJsonObject { put("sessionId", sessionId) })
            val files = RemoteProtocolCodec.parseSessionChanges(res)
            if (client !== sock || sessionChangesSeq.get() != reqSeq) return@launch
            _state.update { cur ->
                if (cur.activeSessionId == sessionId) cur.copy(sessionChanges = files) else cur
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (_: Exception) {
            // Best-effort background refresh.
        }
    }
}


internal suspend fun RemoteDesktopBackend.refreshSwarmInternal(sock: SokamiRemoteSocketClient, sessionId: String) {
    if ("swarm" !in sock.snapshot.value.plugins) {
        _state.update { it.copy(swarm = null) }
        return
    }
    val seq = swarmSeq.incrementAndGet()
    try {
        val res = sock.request("swarm/get", buildJsonObject { put("rootSessionId", sessionId) })
        if (client !== sock || swarmSeq.get() != seq || _state.value.activeSessionId != sessionId) return
        _state.update { it.copy(swarm = RemoteProtocolCodec.parseSwarmSnapshot(res["snapshot"])) }
    } catch (ce: CancellationException) {
        throw ce
    } catch (e: Exception) {
        if (client !== sock || swarmSeq.get() != seq || _state.value.activeSessionId != sessionId) return
        if (sock.snapshot.value.isConnected) {
            val msg = SecretRedactor.redact(e.message ?: "Failed to refresh Swarm")
            _state.update { cur -> cur.copy(bannerError = cur.bannerError ?: msg) }
        }
    }
}

