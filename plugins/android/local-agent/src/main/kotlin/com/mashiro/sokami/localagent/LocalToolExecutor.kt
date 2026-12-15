package com.mashiro.sokami.localagent

import com.mashiro.sokami.core.ApprovalDecision
import com.mashiro.sokami.core.AssistantBlock
import com.mashiro.sokami.core.ClarificationAnswer
import com.mashiro.sokami.core.ClarificationOption
import com.mashiro.sokami.core.ClarificationQuestion
import com.mashiro.sokami.core.ConversationItem
import com.mashiro.sokami.core.GuardianAction
import com.mashiro.sokami.core.GuardianAudit
import com.mashiro.sokami.core.GuardianReviewSummary
import com.mashiro.sokami.core.ItemDelta
import com.mashiro.sokami.core.PendingApproval
import com.mashiro.sokami.core.PendingClarification
import com.mashiro.sokami.core.PendingPlan
import com.mashiro.sokami.core.PermissionMode
import com.mashiro.sokami.core.PlanDecision
import com.mashiro.sokami.core.PlanProposalStatus
import com.mashiro.sokami.core.RiskLevel
import com.mashiro.sokami.core.SecretRedactor
import com.mashiro.sokami.core.SensitiveMeta
import com.mashiro.sokami.core.SessionReducer
import com.mashiro.sokami.core.ToolCallPhase
import com.mashiro.sokami.core.ToolCallStatus
import com.mashiro.sokami.localtools.ToolExecutionContext
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.update
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import java.util.concurrent.ConcurrentHashMap

internal suspend fun LocalAndroidBackend.executeSingleToolCall(
    sessionId: String,
    turnId: String,
    stepId: String,
    call: AssistantBlock.ToolCallRef,
    mode: PermissionMode,
    guardian: LocalGuardian,
) {
    val started = System.currentTimeMillis()
    val itemId = LocalAndroidBackend.newId("itm")
    var initial = ConversationItem.ToolCall(
        id = itemId,
        stepId = stepId,
        callId = call.id,
        toolName = call.name,
        argumentsJson = call.argumentsJson,
        status = ToolCallStatus.RUNNING,
        startedAt = started,
    )
    val seqStart = store.upsertItemWithSeq(sessionId, turnId, initial)
    updateActiveContent(sessionId) { SessionReducer.applyItemUpsert(it, seqStart, turnId, initial) }

    fun recordReview(review: GuardianAudit) {
        val phase = if (review.action == GuardianAction.REVIEWING) ToolCallPhase.GUARDIAN_REVIEWING else null
        val item = initial.copy(guardianAudit = review, phase = phase)
        val seq = store.upsertItemWithSeq(sessionId, turnId, item)
        check(seq > 0) { "Cannot persist the review for a removed session" }
        initial = item
        updateActiveContent(sessionId) { SessionReducer.applyItemUpsert(it, seq, turnId, item) }
    }

    suspend fun authorize(approval: PendingApproval, requiresExplicitApproval: Boolean): Boolean {
        if (mode != PermissionMode.AUTO_REVIEW || requiresExplicitApproval) {
            return requestApproval(sessionId, turnId, itemId, approval, requiresExplicitApproval)
        }
        val audit = guardian.review(approval, call.argumentsJson, ::recordReview)
        currentCoroutineContext().ensureActive()
        // Changed permissions or a concurrently deleted session invalidate the review.
        if (!store.sessionExists(sessionId)) return false
        if (store.getPermissionMode(sessionId) != mode) {
            recordReview(audit.copy(action = GuardianAction.CANCELLED, fallbackReason = "mode_changed"))
            return false
        }
        recordReview(audit)
        if (audit.action != GuardianAction.MANUAL) return audit.action == GuardianAction.ALLOW
        val fallback = approval.copy(
            riskLevel = RiskLevel.fromWire(audit.riskLevel),
            guardian = GuardianReviewSummary(
                riskLevel = RiskLevel.fromWire(audit.riskLevel),
                outcome = audit.outcome ?: "deny",
                rationale = audit.rationale,
                userAuthorization = audit.userAuthorization,
                fallbackToManual = true,
                audit = audit,
            ),
        )
        val allowed = requestApproval(sessionId, turnId, itemId, fallback, requiresExplicitApproval = true)
        val decision = audit.copy(manualDecision = if (allowed) "allow_once" else "deny")
        if (store.getPermissionMode(sessionId) != mode) {
            recordReview(decision.copy(action = GuardianAction.CANCELLED, fallbackReason = "mode_changed"))
            return false
        }
        recordReview(decision)
        currentCoroutineContext().ensureActive()
        return allowed
    }

    try {
        if (call.argumentsError != null) {
            completeToolItem(sessionId, turnId, initial, "Invalid JSON arguments: ${call.argumentsError}", isError = true, status = ToolCallStatus.ERROR)
            return
        }
        val argsObj = json.parseToJsonElement(call.argumentsJson) as? JsonObject
            ?: error("Tool arguments must be a JSON object")

        // Interactive meta-tool: ask_user
        if (call.name == "ask_user") {
            val out = handleAskUser(sessionId, turnId, argsObj)
            completeToolItem(sessionId, turnId, initial, out, isError = false, status = ToolCallStatus.COMPLETED)
            return
        }

        // Interactive meta-tool: propose_plan
        if (call.name == "propose_plan") {
            val out = handleProposePlan(sessionId, turnId, argsObj)
            completeToolItem(sessionId, turnId, initial, out, isError = false, status = ToolCallStatus.COMPLETED)
            return
        }

        // Stateless event-sourced meta-tool: todo_write (auto-allowed in all 5 permission modes)
        if (call.name == "todo_write") {
            val (out, ok) = handleTodoWrite(argsObj)
            completeToolItem(
                sessionId,
                turnId,
                initial,
                out,
                isError = !ok,
                status = if (ok) ToolCallStatus.COMPLETED else ToolCallStatus.ERROR,
            )
            return
        }

        // Transparent Memory tools (`memory_list`, `memory_save`, `memory_delete`)
        if (call.name == "memory_list" || call.name == "memory_save" || call.name == "memory_delete") {
            val isMutating = call.name != "memory_list"
            if (isMutating && mode == PermissionMode.PLAN) {
                completeToolItem(sessionId, turnId, initial, "Blocked in Plan mode.", isError = true, status = ToolCallStatus.DENIED)
                return
            }
            if (isMutating) {
                val rawSlug = (argsObj["slug"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.trim()
                val rawName = (argsObj["name"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.trim().orEmpty()
                val candidateSlug = when {
                    !rawSlug.isNullOrEmpty() -> slugify(rawSlug)
                    rawName.isNotEmpty() -> slugify(rawName)
                    else -> ""
                }
                val existingMem = store.listMemories().firstOrNull { it.slug == candidateSlug }
                val wantsPin = (argsObj["pinned"] as? JsonPrimitive)?.booleanOrNull == true
                val isPinnedTarget = wantsPin || existingMem?.pinned == true
                val isDelete = call.name == "memory_delete"
                val riskLevel = when {
                    isPinnedTarget -> RiskLevel.HIGH
                    isDelete -> RiskLevel.MEDIUM
                    else -> RiskLevel.LOW
                }
                val requiresExplicit = isPinnedTarget
                val isWorkspaceLocal = !isDelete && !isPinnedTarget
                if (needsApproval(sessionId, call.name, readOnly = false, requiresExplicitApproval = requiresExplicit, isWorkspaceLocal = isWorkspaceLocal, riskLevel = riskLevel, mode = mode)) {
                    val summaryText = if (isDelete) {
                        "Delete transparent memory '$candidateSlug'"
                    } else {
                        "Save transparent memory '${rawName.ifEmpty { candidateSlug }}'${if (isPinnedTarget) " (pinned)" else ""}"
                    }
                    val allowed = authorize(
                        approval = PendingApproval(
                            id = LocalAndroidBackend.newId("apr"),
                            sessionId = sessionId,
                            turnId = turnId,
                            toolName = call.name,
                            summary = summaryText,
                            riskLevel = riskLevel,
                            reason = "Modifies persistent transparent memory injected into future prompts",
                            canAlwaysAllow = false,
                            createdAt = System.currentTimeMillis(),
                        ),
                        requiresExplicitApproval = requiresExplicit,
                    )
                    if (!allowed) {
                        completeToolItem(sessionId, turnId, initial, "Memory change not approved.", isError = true, status = ToolCallStatus.DENIED)
                        return
                    }
                }
            }
            val (out, ok) = handleMemoryTool(call.name, argsObj)
            if (ok && isMutating) {
                refreshActiveContextUsage()
            }
            completeToolItem(
                sessionId,
                turnId,
                initial,
                out,
                isError = !ok,
                status = if (ok) ToolCallStatus.COMPLETED else ToolCallStatus.ERROR,
            )
            return
        }

        // Only names actually advertised by this backend can reach the corresponding endpoint.
        if (call.name.startsWith("mcp__")) {
            val binding = mcpCatalog.tools[call.name]
            if (binding == null || mcpClient == null) {
                completeToolItem(sessionId, turnId, initial, "MCP tool unavailable. Refresh the server's tools.", isError = true, status = ToolCallStatus.ERROR)
                return
            }
            val server = binding.endpoint.server
            val serverId = server.id
            val remoteTool = binding.tool.name
            if (mode == PermissionMode.PLAN) {
                completeToolItem(sessionId, turnId, initial, "Blocked in Plan mode.", isError = true, status = ToolCallStatus.DENIED)
                return
            }
            // In AUTO_REVIEW (Guardian) or ASK mode, remote MCP calls must still route through approval/Guardian even when askBeforeCall is false (F-P2-27).
            val mcpNeedsApproval = if (!server.askBeforeCall && (mode == PermissionMode.WORKSPACE_AUTO || mode == PermissionMode.FULL_ACCESS)) {
                false
            } else {
                needsApproval(sessionId, call.name, readOnly = false, requiresExplicitApproval = false, isWorkspaceLocal = false, riskLevel = RiskLevel.MEDIUM, mode = mode)
            }
            if (mcpNeedsApproval) {
                val allowed = authorize(
                    PendingApproval(
                        id = LocalAndroidBackend.newId("apr"),
                        sessionId = sessionId,
                        turnId = turnId,
                        toolName = call.name,
                        summary = "Call remote MCP tool '$remoteTool' on ${server.name}",
                        mcpServer = "${server.name} · ${server.url.substringBefore('?').substringAfter("://").substringBefore('/')}",
                        riskLevel = RiskLevel.MEDIUM,
                        reason = "Remote MCP Streamable HTTP call",
                        // Non-readOnly remote MCP tools never qualify for permanent `allow_always` (P1-26).
                        canAlwaysAllow = false,
                        createdAt = System.currentTimeMillis(),
                    ),
                    requiresExplicitApproval = false,
                )
                if (!allowed) {
                    completeToolItem(sessionId, turnId, initial, "MCP request not approved.", isError = true, status = ToolCallStatus.DENIED)
                    return
                }
            }
            if (mcpCatalog.tools[call.name] !== binding) {
                sessionAllowedTools[sessionId]?.remove(call.name)
                completeToolItem(sessionId, turnId, initial, "MCP configuration changed during approval.", isError = true, status = ToolCallStatus.DENIED)
                return
            }
            val encAuth = store.getEncryptedMcpAuth(serverId)
            val auth = if (encAuth != null) {
                try {
                    secrets.decrypt(encAuth)
                } catch (_: Exception) {
                    completeToolItem(
                        sessionId,
                        turnId,
                        initial,
                        "Stored MCP Authorization header cannot be decrypted (Keystore key lost). Re-save server credentials.",
                        isError = true,
                        status = ToolCallStatus.ERROR,
                    )
                    return
                }
            } else null
            val res = mcpClient.callTool(server, remoteTool, argsObj, auth) { mcpCatalog.tools[call.name] === binding }
            completeToolItem(
                sessionId,
                turnId,
                initial,
                res.getOrElse { SecretRedactor.redact(it.message ?: "MCP call failed") },
                isError = res.isFailure,
                status = if (res.isSuccess) ToolCallStatus.COMPLETED else ToolCallStatus.ERROR,
            )
            return
        }

        val tool = toolRegistry.find(call.name)
        if (tool == null) {
            completeToolItem(sessionId, turnId, initial, "Unknown tool '${call.name}'.", isError = true, status = ToolCallStatus.ERROR)
            return
        }

        val hint = try {
            tool.describeApproval(argsObj)
        } catch (e: Exception) {
            completeToolItem(
                sessionId,
                turnId,
                initial,
                "Invalid tool arguments: ${SecretRedactor.redact(e.message ?: "malformed input")}",
                isError = true,
                status = ToolCallStatus.ERROR,
            )
            return
        }
        if (mode == PermissionMode.PLAN && !hint.readOnly) {
            completeToolItem(
                sessionId,
                turnId,
                initial,
                "Tool '${call.name}' is blocked in Plan mode. Switch modes or call propose_plan.",
                isError = true,
                status = ToolCallStatus.DENIED,
            )
            return
        }
        val isWorkspaceLocal = call.name in LocalAndroidBackend.WORKSPACE_AUTO_TOOLS
        if (needsApproval(sessionId, call.name, hint.readOnly, hint.requiresExplicitApproval, isWorkspaceLocal, hint.riskLevel, mode)) {
            val allowed = authorize(
                PendingApproval(
                    id = LocalAndroidBackend.newId("apr"),
                    sessionId = sessionId,
                    turnId = turnId,
                    toolName = call.name,
                    summary = hint.summary,
                    paths = hint.paths,
                    domain = hint.domain,
                    mcpServer = hint.mcpServer,
                    riskLevel = hint.riskLevel,
                    dangerousReason = hint.dangerousReason,
                    reason = hint.reason,
                    // Never permit permanent `allow_always` for explicit-approval, externally-impacting, or HIGH/CRITICAL tools.
                    canAlwaysAllow = call.name !in LocalAndroidBackend.NEVER_ALWAYS_ALLOW_TOOLS &&
                        !hint.requiresExplicitApproval &&
                        (hint.riskLevel == RiskLevel.LOW || hint.riskLevel == RiskLevel.MEDIUM),
                    createdAt = System.currentTimeMillis(),
                ),
                requiresExplicitApproval = hint.requiresExplicitApproval,
            )
            if (!allowed) {
                completeToolItem(sessionId, turnId, initial, "Tool execution not approved.", isError = true, status = ToolCallStatus.DENIED)
                return
            }
        }

        val ctx = ToolExecutionContext(
            sessionId = sessionId,
            turnId = turnId,
            recordFileBatch = { batch ->
                store.saveFileBatch(batch)
                val freshBatches = store.listFileBatches()
                _state.update { it.copy(fileBatches = freshBatches) }
            },
        )
        val execRes = toolRegistry.executeGuarded(call.name, argsObj, ctx)
        if (!execRes.isError && execRes.images.isNotEmpty()) {
            // Keep visual frames strictly in the bounded per-session memory cache (never persist raw base64 to SQLite).
            toolFrameCache.put(
                sessionId = sessionId,
                itemId = itemId,
                images = execRes.images.map { img ->
                    ToolResultImage(
                        mimeType = img.mimeType,
                        base64Data = img.base64Data,
                        originalWidth = img.originalWidth,
                        originalHeight = img.originalHeight,
                        scaledWidth = img.scaledWidth,
                        scaledHeight = img.scaledHeight,
                    )
                },
            )
        }
        val sensitiveMeta = execRes.sensitivePlaceholderLabel?.let { label ->
            // Encrypt sensitive output via Android Keystore BEFORE persisting to SQLite!
            val cipher = secrets.encrypt(execRes.text)
            SensitiveMeta(placeholderLabel = label, encryptedPayload = cipher, unreadable = false)
        }
        completeToolItem(
            sessionId = sessionId,
            turnId = turnId,
            initial = initial,
            outputText = if (sensitiveMeta != null) null else execRes.text,
            isError = execRes.isError,
            truncated = execRes.truncated,
            status = if (execRes.isError) ToolCallStatus.ERROR else ToolCallStatus.COMPLETED,
            sensitive = sensitiveMeta,
            fileBatchId = execRes.fileBatch?.id,
        )
    } catch (ce: CancellationException) {
        if (store.sessionExists(sessionId)) {
            initial.guardianAudit?.let { review -> initial = initial.copy(guardianAudit = review.onTurnInterrupted()) }
            completeToolItem(
                sessionId,
                turnId,
                initial,
                "Tool execution interrupted by user.",
                isError = true,
                status = ToolCallStatus.INTERRUPTED,
            )
        }
        throw ce
    } catch (e: Exception) {
        if (store.sessionExists(sessionId)) {
            completeToolItem(
                sessionId,
                turnId,
                initial,
                SecretRedactor.redact(e.message ?: "Tool execution failed"),
                isError = true,
                status = ToolCallStatus.ERROR,
            )
        }
    }
}

internal fun LocalAndroidBackend.needsApproval(
    sessionId: String,
    toolName: String,
    readOnly: Boolean,
    requiresExplicitApproval: Boolean,
    isWorkspaceLocal: Boolean,
    riskLevel: RiskLevel,
    mode: PermissionMode,
): Boolean {
    // Explicit-approval tools (e.g. screen_screenshot) and CRITICAL risk MUST NEVER be bypassed even in FULL_ACCESS (F-P1-77).
    if (requiresExplicitApproval) return true
    if (riskLevel == RiskLevel.CRITICAL) return true
    if (mode == PermissionMode.FULL_ACCESS) return false
    if (readOnly) return false
    // `always_allow_tools` / session grants MUST NEVER bypass PLAN/ASK or HIGH risk (P1-26)!
    if (mode == PermissionMode.PLAN || mode == PermissionMode.ASK) return true
    if (riskLevel == RiskLevel.HIGH) return true
    if (toolName !in LocalAndroidBackend.NEVER_ALWAYS_ALLOW_TOOLS && toolName in store.listAlwaysAllowTools()) return false
    if (sessionAllowedTools[sessionId]?.contains(toolName) == true) return false
    return when (mode) {
        PermissionMode.WORKSPACE_AUTO, PermissionMode.AUTO_REVIEW -> !isWorkspaceLocal
        PermissionMode.PLAN, PermissionMode.ASK -> true
        PermissionMode.FULL_ACCESS -> false
    }
}

internal suspend fun LocalAndroidBackend.requestApproval(
    sessionId: String,
    turnId: String,
    itemId: String,
    approval: PendingApproval,
    requiresExplicitApproval: Boolean = false,
): Boolean {
    updateActiveContent(sessionId) {
        SessionReducer.applyItemDelta(it, turnId, itemId, ItemDelta.ToolPhaseDelta(ToolCallPhase.AWAITING_APPROVAL))
    }
    val mode = store.getPermissionMode(sessionId)
    val reusable = !requiresExplicitApproval && approval.canQuickApprove &&
        (mode == PermissionMode.WORKSPACE_AUTO || mode == PermissionMode.AUTO_REVIEW)
    val offered = approval.copy(canAllowSession = reusable, canAlwaysAllow = reusable && approval.canAlwaysAllow)
    val deferred = CompletableDeferred<ApprovalDecision>()
    approvalWaiters[approval.id] = sessionId to deferred
    _state.update { cur -> cur.copy(approvals = cur.approvals + offered) }
    val approvalCb = onApprovalAttention
    if (approvalCb != null) {
        approvalCb(offered)
    } else {
        onAttentionNeeded(formatAttentionTitle("approval", approval.toolName), approval.summary, sessionId)
    }
    val decision = try {
        deferred.await()
    } finally {
        approvalWaiters.remove(approval.id)
        _state.update { cur -> cur.copy(approvals = cur.approvals.filterNot { it.id == approval.id }) }
        onApprovalResolved?.invoke(approval.id)
        updateActiveContent(sessionId) {
            SessionReducer.applyItemDelta(it, turnId, itemId, ItemDelta.ToolPhaseDelta(null))
        }
    }
    when (decision) {
        ApprovalDecision.ALLOW_SESSION -> {
            if (offered.canAllowSession) {
                sessionAllowedTools.getOrPut(sessionId) { ConcurrentHashMap.newKeySet() }.add(approval.toolName)
            }
        }
        ApprovalDecision.ALLOW_ALWAYS -> {
            if (offered.canAlwaysAllow) {
                store.addAlwaysAllowTool(approval.toolName)
                _alwaysAllowTools.value = store.listAlwaysAllowTools()
            }
        }
        ApprovalDecision.ALLOW_ONCE, ApprovalDecision.DENY -> Unit
    }
    return decision != ApprovalDecision.DENY
}

internal suspend fun LocalAndroidBackend.handleAskUser(sessionId: String, turnId: String, args: JsonObject): String {
    val rawQs = args["questions"] as? JsonArray
    val questions = rawQs?.mapIndexedNotNull { idx, el ->
        val q = el as? JsonObject ?: return@mapIndexedNotNull null
        val opts = (q["options"] as? JsonArray)?.mapNotNull { oEl ->
            val o = oEl as? JsonObject ?: return@mapNotNull null
            val v = o["value"]?.jsonPrimitive?.contentOrNull ?: o["label"]?.jsonPrimitive?.contentOrNull ?: return@mapNotNull null
            ClarificationOption(v, o["label"]?.jsonPrimitive?.contentOrNull ?: v, o["description"]?.jsonPrimitive?.contentOrNull)
        }.orEmpty()
        ClarificationQuestion(
            id = q["id"]?.jsonPrimitive?.contentOrNull ?: "q$idx",
            title = q["title"]?.jsonPrimitive?.contentOrNull ?: q["question"]?.jsonPrimitive?.contentOrNull ?: "Question",
            description = q["description"]?.jsonPrimitive?.contentOrNull,
            multiple = q["multiple"]?.jsonPrimitive?.booleanOrNull ?: false,
            required = q["required"]?.jsonPrimitive?.booleanOrNull ?: true,
            allowCustom = q["allowCustom"]?.jsonPrimitive?.booleanOrNull ?: true,
            options = opts,
        )
    }.orEmpty().ifEmpty {
        listOf(
            ClarificationQuestion(
                id = "q0",
                title = args["question"]?.jsonPrimitive?.contentOrNull ?: "Please clarify",
                required = true,
                allowCustom = true,
            ),
        )
    }
    val cid = LocalAndroidBackend.newId("clr")
    val clar = PendingClarification(cid, sessionId, turnId, questions, System.currentTimeMillis())
    val deferred = CompletableDeferred<Pair<List<ClarificationAnswer>, Boolean>>()
    clarificationWaiters[cid] = sessionId to deferred
    _state.update { cur -> cur.copy(clarifications = cur.clarifications + clar) }
    onAttentionNeeded(formatAttentionTitle("clarification", null), questions.first().title, sessionId)
    val (answers, skippedAll) = try {
        deferred.await()
    } finally {
        clarificationWaiters.remove(cid)
        _state.update { cur -> cur.copy(clarifications = cur.clarifications.filterNot { it.id == cid }) }
    }
    if (skippedAll) return "User skipped all questions."
    return answers.joinToString("\n") { a ->
        val picked = a.selected.joinToString(", ")
        val custom = a.customText?.takeIf { it.isNotBlank() }?.let { " (custom: $it)" }.orEmpty()
        "${a.questionId}: ${if (a.skipped) "skipped" else picked + custom}"
    }
}

internal suspend fun LocalAndroidBackend.handleProposePlan(sessionId: String, turnId: String, args: JsonObject): String {
    val title = args["title"]?.jsonPrimitive?.contentOrNull?.ifBlank { "Plan" } ?: "Plan"
    val markdown = args["markdown"]?.jsonPrimitive?.contentOrNull.orEmpty()
    val pid = LocalAndroidBackend.newId("pln")
    val planItemId = LocalAndroidBackend.newId("itm")
    val now = System.currentTimeMillis()
    var planItem = ConversationItem.PlanProposal(planItemId, pid, title, markdown, PlanProposalStatus.PENDING, null, now)
    val s1 = store.upsertItemWithSeq(sessionId, turnId, planItem)
    updateActiveContent(sessionId) { SessionReducer.applyItemUpsert(it, s1, turnId, planItem) }

    val deferred = CompletableDeferred<Pair<PlanDecision, String?>>()
    planWaiters[pid] = sessionId to deferred
    _state.update { cur -> cur.copy(plans = cur.plans + PendingPlan(pid, sessionId, turnId, title, markdown, now)) }
    onAttentionNeeded(formatAttentionTitle("plan", title), title, sessionId)
    val (decision, feedback) = try {
        deferred.await()
    } catch (ce: CancellationException) {
        if (store.sessionExists(sessionId)) {
            val cancelled = planItem.copy(status = PlanProposalStatus.CANCELLED, completedAt = System.currentTimeMillis())
            val sc = store.upsertItemWithSeq(sessionId, turnId, cancelled)
            updateActiveContent(sessionId) { SessionReducer.applyItemUpsert(it, sc, turnId, cancelled) }
        }
        throw ce
    } finally {
        planWaiters.remove(pid)
        _state.update { cur -> cur.copy(plans = cur.plans.filterNot { it.id == pid }) }
    }
    val status = when (decision) {
        PlanDecision.EXECUTE_KEEP_CONTEXT -> PlanProposalStatus.APPROVED_KEEP
        PlanDecision.EXECUTE_CLEAR_CONTEXT -> PlanProposalStatus.APPROVED_CLEAR
        PlanDecision.REVISE -> PlanProposalStatus.REVISED
    }
    planItem = planItem.copy(status = status, feedback = feedback, completedAt = System.currentTimeMillis())
    val s2 = store.upsertItemWithSeq(sessionId, turnId, planItem)
    updateActiveContent(sessionId) { SessionReducer.applyItemUpsert(it, s2, turnId, planItem) }
    var switchedToAuto = false
    if (decision != PlanDecision.REVISE && store.getPermissionMode(sessionId) == PermissionMode.PLAN) {
        store.setPermissionMode(sessionId, PermissionMode.WORKSPACE_AUTO)
        switchedToAuto = true
        _state.update { cur ->
            if (cur.activeSessionId == sessionId) cur.copy(permissionMode = PermissionMode.WORKSPACE_AUTO) else cur
        }
    }
    if (decision == PlanDecision.EXECUTE_CLEAR_CONTEXT) {
        // Item-level creation seq anchor so step 2 immediately drops pre-approval exploration
        // while subsequent turns preserve the approved plan and all execution results (P1-25)!
        // Also clear any prior compaction summary so stale compacted history is never carried into fresh context.
        store.resetContextForPlan(sessionId, s1)
    }
    return when (decision) {
        PlanDecision.EXECUTE_KEEP_CONTEXT -> if (switchedToAuto) {
            "Plan approved. Proceed with execution (mode switched to workspace_auto)."
        } else {
            "Plan approved. Proceed with execution."
        }
        PlanDecision.EXECUTE_CLEAR_CONTEXT -> "Plan approved (fresh context). Proceed with execution."
        PlanDecision.REVISE -> "Plan revision requested: ${feedback.orEmpty()}"
    }
}

internal fun LocalAndroidBackend.completeToolItem(
    sessionId: String,
    turnId: String,
    initial: ConversationItem.ToolCall,
    outputText: String?,
    isError: Boolean,
    truncated: Boolean = false,
    status: ToolCallStatus,
    sensitive: SensitiveMeta? = null,
    fileBatchId: String? = null,
) {
    val now = System.currentTimeMillis()
    val completed = initial.copy(
        status = status,
        phase = null,
        completedAt = now,
        outputPreview = null,
        outputText = outputText,
        isError = isError,
        truncated = truncated,
        durationMs = (now - initial.startedAt).coerceAtLeast(0L),
        sensitive = sensitive,
        fileBatchId = fileBatchId,
    )
    val seq = store.upsertItemWithSeq(sessionId, turnId, completed)
    updateActiveContent(sessionId) { SessionReducer.applyItemUpsert(it, seq, turnId, completed) }
}

