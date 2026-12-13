package com.mashiro.sokami.remote

import com.mashiro.sokami.core.AssistantBlock
import com.mashiro.sokami.core.AuthMode
import com.mashiro.sokami.core.CacheBreakDiagnostic
import com.mashiro.sokami.core.ClarificationOption
import com.mashiro.sokami.core.ClarificationQuestion
import com.mashiro.sokami.core.CompactionCheckpoint
import com.mashiro.sokami.core.ContextBucketBreakdown
import com.mashiro.sokami.core.ContextBuckets
import com.mashiro.sokami.core.ContextInspection
import com.mashiro.sokami.core.ContextMessagePreview
import com.mashiro.sokami.core.ConversationItem
import com.mashiro.sokami.core.ExecutorDiff
import com.mashiro.sokami.core.ExternalApprovalChoice
import com.mashiro.sokami.core.GuardianReviewSummary
import com.mashiro.sokami.core.InterruptReason
import com.mashiro.sokami.core.ItemDelta
import com.mashiro.sokami.core.LastTurnSummary
import com.mashiro.sokami.core.ModelConfig
import com.mashiro.sokami.core.ModelError
import com.mashiro.sokami.core.ModelProtocol
import com.mashiro.sokami.core.ModelProviderConfig
import com.mashiro.sokami.core.ModelUsage
import com.mashiro.sokami.core.PendingApproval
import com.mashiro.sokami.core.PendingClarification
import com.mashiro.sokami.core.PendingPlan
import com.mashiro.sokami.core.PlanProposalStatus
import com.mashiro.sokami.core.ProjectSummary
import com.mashiro.sokami.core.QueueMode
import com.mashiro.sokami.core.QueuedMessageItem
import com.mashiro.sokami.core.SecretRedactor
import com.mashiro.sokami.core.ReasoningLevel
import com.mashiro.sokami.core.RetryNotice
import com.mashiro.sokami.core.RiskLevel
import com.mashiro.sokami.core.SessionChangeDiff
import com.mashiro.sokami.core.SessionChangeFile
import com.mashiro.sokami.core.SessionDiffHunk
import com.mashiro.sokami.core.SessionContent
import com.mashiro.sokami.core.SessionHistoryCursor
import com.mashiro.sokami.core.SessionNewerCursor
import com.mashiro.sokami.core.SessionContextUsage
import com.mashiro.sokami.core.SessionMarker
import com.mashiro.sokami.core.SessionReducer
import com.mashiro.sokami.core.SessionStats
import com.mashiro.sokami.core.SessionSummary
import com.mashiro.sokami.core.SessionTodoState
import com.mashiro.sokami.core.SessionUsageTotals
import com.mashiro.sokami.core.SwarmMember
import com.mashiro.sokami.core.SwarmMessage
import com.mashiro.sokami.core.SwarmSnapshot
import com.mashiro.sokami.core.SwarmTask
import com.mashiro.sokami.core.SwarmTaskStatus
import com.mashiro.sokami.core.SwarmTeam
import com.mashiro.sokami.core.TodoItem
import com.mashiro.sokami.core.TodoStatus
import com.mashiro.sokami.core.ToolCallPhase
import com.mashiro.sokami.core.ToolCallStatus
import com.mashiro.sokami.core.Turn
import com.mashiro.sokami.core.TurnEntry
import com.mashiro.sokami.core.TurnStatus
import com.mashiro.sokami.core.UserAttachmentRef
import com.mashiro.sokami.core.UserMessageDelivery
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull

/** Decodes Sokami desktop/headless Host JSON-RPC 2.0 payloads into `:core` domain types. */
object RemoteProtocolCodec {
    const val PROTOCOL_VERSION = 1
    private val unknownSeq = java.util.concurrent.atomic.AtomicLong(0L)

    private fun JsonObject.str(key: String): String? = (this[key] as? JsonPrimitive)?.takeIf { it !is JsonNull }?.contentOrNull
    private fun JsonObject.lng(key: String): Long? = (this[key] as? JsonPrimitive)?.longOrNull
    private fun JsonObject.int(key: String): Int? = (this[key] as? JsonPrimitive)?.intOrNull
    private fun JsonObject.dbl(key: String): Double? = (this[key] as? JsonPrimitive)?.doubleOrNull
    private fun JsonObject.bool(key: String): Boolean? = (this[key] as? JsonPrimitive)?.booleanOrNull
    private fun JsonObject.obj(key: String): JsonObject? = this[key] as? JsonObject
    private fun JsonObject.arr(key: String): JsonArray? = this[key] as? JsonArray

    fun parseProject(obj: JsonObject): ProjectSummary? {
        val id = obj.str("id") ?: return null
        return ProjectSummary(
            id = id,
            name = obj.str("name") ?: id,
            path = obj.str("path").orEmpty(),
        )
    }

    fun parseProvider(obj: JsonObject): ModelProviderConfig? {
        val id = obj.str("id") ?: return null
        val apiKey = obj.obj("apiKey")
        val models = obj.arr("models")?.mapNotNull { (it as? JsonObject)?.let(::parseModel) }.orEmpty()
        return ModelProviderConfig(
            id = id,
            name = obj.str("name") ?: id,
            protocol = ModelProtocol.fromWire(obj.str("protocol")),
            baseUrl = obj.str("baseUrl").orEmpty(),
            fullUrl = obj.bool("fullUrl") ?: false,
            authMode = AuthMode.fromWire(obj.str("authMode")),
            apiKeySet = apiKey?.bool("set") ?: false,
            apiKeyHint = apiKey?.str("hint"),
            apiKeyUnreadable = apiKey?.bool("unreadable") ?: false,
            models = models,
        )
    }

    fun parseModel(obj: JsonObject): ModelConfig? {
        val id = obj.str("id") ?: return null
        val providerId = obj.str("providerId").orEmpty()
        val modelId = obj.str("modelId") ?: id
        val reasoning = obj.arr("reasoningLevels")?.mapNotNull {
            (it as? JsonPrimitive)?.contentOrNull?.let(ReasoningLevel::fromWire)
        }.orEmpty()
        return ModelConfig(
            id = id,
            providerId = providerId,
            modelId = modelId,
            name = obj.str("name") ?: modelId,
            protocol = obj.str("protocol")?.let(ModelProtocol::fromWire),
            baseUrl = obj.str("baseUrl"),
            fullUrl = obj.bool("fullUrl") ?: false,
            contextWindow = obj.int("contextWindow") ?: 128_000,
            maxOutputTokens = obj.int("maxOutputTokens") ?: 8_192,
            reasoningLevels = reasoning,
            authMode = obj.str("authMode")?.let(AuthMode::fromWire),
        )
    }

    fun parseSessionSummary(obj: JsonObject): SessionSummary? {
        val id = obj.str("id") ?: return null
        val lt = obj.obj("lastTurn")?.let { last ->
            last.str("id")?.let { tid ->
                LastTurnSummary(
                    id = tid,
                    status = TurnStatus.fromWire(last.str("status")),
                    interruptReason = InterruptReason.fromWire(last.str("interruptReason")),
                )
            }
        }
        val parentId = obj.str("parentSessionId")
        val kind = obj.str("kind")
        val tags = obj.arr("tags")?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull?.takeIf { s -> s.isNotBlank() } }.orEmpty()
        val worktree = obj.obj("worktree")?.str("branch") ?: obj.obj("worktree")?.str("name") ?: obj.str("worktree")
        val hasExternalExecutor = obj["executor"] != null && obj["executor"] !is JsonNull
        return SessionSummary(
            id = id,
            projectId = obj.str("projectId"),
            title = obj.str("title").orEmpty(),
            modelId = obj.str("modelId").orEmpty(),
            reasoning = ReasoningLevel.fromWire(obj.str("reasoning")),
            createdAt = obj.lng("createdAt") ?: 0L,
            lastActivityAt = obj.lng("lastActivityAt") ?: obj.lng("createdAt") ?: 0L,
            lastTurn = lt,
            parentSessionId = parentId,
            isSubagent = kind == "subagent" || parentId != null,
            agentRole = obj.str("agentRole"),
            archivedAt = obj.lng("archivedAt"),
            pinned = obj.bool("pinned") ?: false,
            tags = tags,
            worktree = worktree,
            hasExternalExecutor = hasExternalExecutor,
            actions = emptySet(),
            protocol = obj.str("protocol")?.let { wire -> ModelProtocol.entries.firstOrNull { it.wireValue == wire } },
        )
    }

    fun parseTurn(obj: JsonObject): Turn? {
        val id = obj.str("id") ?: return null
        return Turn(
            id = id,
            status = TurnStatus.fromWire(obj.str("status")),
            interruptReason = InterruptReason.fromWire(obj.str("interruptReason")),
            error = obj.str("error"),
            startedAt = obj.lng("startedAt") ?: 0L,
            completedAt = obj.lng("completedAt"),
            executorName = obj.obj("executor")?.str("name") ?: obj.obj("executor")?.str("kind"),
            retryOf = obj.str("retryOf"),
        )
    }

    fun parseSessionTodos(el: JsonElement?): SessionTodoState? {
        val obj = el as? JsonObject ?: return null
        val items = obj.arr("todos")?.mapNotNull { raw ->
            val row = raw as? JsonObject ?: return@mapNotNull null
            val content = row.str("content")?.trim()?.takeIf { it.isNotEmpty() } ?: return@mapNotNull null
            val status = TodoStatus.fromWire(row.str("status")) ?: return@mapNotNull null
            TodoItem(content = content, status = status)
        }.orEmpty()
        if (items.isEmpty()) return null
        return SessionTodoState(
            todos = items,
            explanation = obj.str("explanation")?.trim()?.takeIf { it.isNotEmpty() },
            updatedAt = obj.lng("updatedAt") ?: 0L,
            turnId = obj.str("turnId").orEmpty(),
            callId = obj.str("callId").orEmpty(),
        )
    }

    fun parseSessionContent(obj: JsonObject, isDelta: Boolean = false): SessionContent {
        val seq = obj.lng("seq") ?: 0L
        val turns = obj.arr("turns")?.mapNotNull { el ->
            val entry = el as? JsonObject ?: return@mapNotNull null
            val turn = entry.obj("turn")?.let(::parseTurn) ?: return@mapNotNull null
            val items = entry.arr("items")?.mapNotNull { (it as? JsonObject)?.let(::parseItem) }.orEmpty()
            TurnEntry(
                turn = turn,
                items = items,
                partialStart = entry.bool("partialStart") == true,
                partialEnd = entry.bool("partialEnd") == true,
            )
        }.orEmpty()
        val todos = when {
            "todos" in obj -> parseSessionTodos(obj["todos"])
            isDelta -> null
            else -> SessionReducer.deriveTodosFromTurns(turns)
        }
        val compactions = obj.arr("compactions")?.mapNotNull { (it as? JsonObject)?.let(::parseCompactionCheckpoint) }.orEmpty()
        val markers = obj.arr("markers")?.mapNotNull { (it as? JsonObject)?.let(::parseSessionMarker) }.orEmpty()
        val stats = obj.obj("stats")?.let(::parseSessionStats)
        return SessionContent(
            seq = seq,
            turns = turns,
            olderCursor = obj.obj("olderCursor")?.let {
                SessionHistoryCursor(
                    generation = requireNotNull(it.lng("generation")).also { value -> require(value >= 0L) },
                    beforeSeq = requireNotNull(it.lng("beforeSeq")).also { value -> require(value > 0L) },
                )
            },
            subscriptionCursor = obj.lng("subscriptionCursor"),
            newerCursor = obj.obj("newerCursor")?.let {
                SessionNewerCursor(
                    generation = requireNotNull(it.lng("generation")).also { value -> require(value >= 0L) },
                    afterSeq = requireNotNull(it.lng("afterSeq")).also { value -> require(value > 0L) },
                )
            },
            turnOffset = obj.lng("turnOffset")?.also { require(it in 0L..Int.MAX_VALUE.toLong()) }?.toInt() ?: 0,
            todos = todos,
            compactions = compactions,
            markers = markers,
            stats = stats,
        )
    }

    fun parseAssistantBlock(obj: JsonObject): AssistantBlock = when (obj.str("type")) {
        "thinking" -> AssistantBlock.Thinking(
            text = obj.str("text").orEmpty(),
            redacted = obj.bool("redacted") ?: false,
            durationMs = obj.lng("durationMs"),
        )
        "toolCall" -> AssistantBlock.ToolCallRef(
            id = obj.str("id").orEmpty(),
            name = obj.str("name").orEmpty(),
            argumentsJson = obj["arguments"]?.toString() ?: "{}",
            argumentsError = obj.str("argumentsError"),
        )
        else -> AssistantBlock.Text(text = obj.str("text").orEmpty())
    }

    fun parseItem(obj: JsonObject): ConversationItem {
        val type = obj.str("type") ?: "unknown"
        val id = obj.str("id") ?: "unknown_${unknownSeq.incrementAndGet()}"
        val startedAt = obj.lng("startedAt") ?: 0L
        val missing = obj.arr("missingResourceIds")?.mapNotNullTo(linkedSetOf()) { value ->
            (value as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.takeIf { it.isNotBlank() }
        }.orEmpty()
        obj.obj("deferred")?.let { ref ->
            val preview = obj.str("text") ?: obj.str("outputPreview") ?: obj.str("outputText") ?: obj.str("markdown")
                ?: obj.str("title") ?: obj.arr("blocks")?.firstNotNullOfOrNull { (it as? JsonObject)?.str("text") }
                ?: obj.arr("content")?.firstNotNullOfOrNull { (it as? JsonObject)?.str("text") }
            return ConversationItem.Deferred(
                id, startedAt, type, preview.orEmpty().take(1024), requireNotNull(ref.lng("version")),
                requireNotNull(ref.lng("bytes")).also { require(it > 0L) },
                missingResourceIds = missing,
            )
        }
        return when (type) {
            "userMessage", "user_message" -> {
                val rawAtts = obj.arr("attachments")
                val refs = rawAtts?.mapIndexedNotNull { idx, el ->
                    val ao = el as? JsonObject ?: return@mapIndexedNotNull null
                    val resId = ao.str("resourceId") ?: ao.str("id")
                    val mime = ao.str("mimeType") ?: "application/octet-stream"
                    val kindStr = ao.str("kind")
                    UserAttachmentRef(
                        id = resId ?: "${id}_att_$idx",
                        filename = ao.str("filename") ?: when {
                            resId in missing -> ""
                            kindStr == "image" -> "image.png"
                            else -> "attachment"
                        },
                        mimeType = mime,
                        sizeBytes = ao.int("sizeBytes") ?: 0,
                        resourceId = resId,
                        isImage = kindStr == "image" || mime.startsWith("image/", ignoreCase = true),
                    )
                }.orEmpty()
                ConversationItem.UserMessage(
                    id = id,
                    startedAt = startedAt,
                    completedAt = obj.lng("completedAt") ?: startedAt,
                    text = obj.str("text").orEmpty(),
                    delivery = UserMessageDelivery.fromWire(obj.str("delivery")),
                    attachmentCount = maxOf(rawAtts?.size ?: 0, refs.size),
                    attachmentRefs = refs,
                    missingResourceIds = missing,
                )
            }
            "assistantMessage" -> {
                val blocks = obj.arr("blocks")?.mapNotNull { (it as? JsonObject)?.let(::parseAssistantBlock) }.orEmpty()
                val err = obj.obj("error")?.let { e ->
                    ModelError(
                        code = e.str("code") ?: "model.unknown",
                        message = e.str("message") ?: "Model request failed",
                        rawMessage = e.str("rawMessage"),
                        retryAfterMs = e.lng("retryAfterMs"),
                    )
                }
                val usage = obj.obj("usage")?.let { u ->
                    ModelUsage(
                        inputTokens = u.int("inputTokens") ?: 0,
                        outputTokens = u.int("outputTokens") ?: 0,
                        cacheReadTokens = u.int("cacheReadTokens") ?: 0,
                        cacheWriteTokens = u.int("cacheWriteTokens") ?: 0,
                        reasoningTokens = u.int("reasoningTokens"),
                    )
                }
                val timing = obj.obj("timing")
                val ttftMs = timing?.lng("ttftMs")
                val decodeMs = timing?.lng("decodeMs")?.takeIf { it > 0L } ?: timing?.lng("durationMs")?.takeIf { it > 0L }
                val tps = if (usage != null && usage.outputTokens > 0 && decodeMs != null) {
                    val rate = usage.outputTokens.toDouble() / (decodeMs.toDouble() / 1000.0)
                    if (rate.isFinite() && rate > 0.0) kotlin.math.round(rate * 10.0) / 10.0 else null
                } else null
                val retrying = obj.obj("retrying")?.let { r ->
                    RetryNotice(
                        attempt = r.int("attempt") ?: 1,
                        maxAttempts = r.int("maxAttempts") ?: 1,
                        delayMs = r.lng("delayMs") ?: 0L,
                        retryAt = r.lng("retryAt") ?: 0L,
                        errorCode = r.str("errorCode") ?: "model.network",
                    )
                }
                val modelName = obj.obj("request")?.obj("model")?.str("name")
                    ?: obj.obj("request")?.obj("model")?.str("modelId")
                    ?: ""
                ConversationItem.AssistantMessage(
                    id = id,
                    stepId = obj.str("stepId").orEmpty(),
                    startedAt = startedAt,
                    completedAt = obj.lng("completedAt"),
                    modelName = modelName,
                    blocks = blocks,
                    retrying = retrying,
                    outcome = obj.str("outcome"),
                    error = err,
                    usage = usage,
                    ttftMs = ttftMs,
                    tokensPerSecond = tps,
                )
            }
            "toolCall" -> {
                val contentText = obj.arr("content")?.mapNotNull { part ->
                    val po = part as? JsonObject ?: return@mapNotNull null
                    when (po.str("type")) {
                        "text" -> po.str("text")
                        "image" -> "[image: ${po.str("mimeType") ?: "unknown"}]"
                        else -> po.toString()
                    }
                }?.joinToString("\n")?.takeIf { it.isNotEmpty() }
                ConversationItem.ToolCall(
                    id = id,
                    stepId = obj.str("stepId").orEmpty(),
                    callId = obj.str("callId").orEmpty(),
                    toolName = obj.str("toolName") ?: "tool",
                    argumentsJson = obj["arguments"]?.toString() ?: "{}",
                    status = ToolCallStatus.fromWire(obj.str("status")),
                    phase = ToolCallPhase.fromWire(obj.str("phase")),
                    guardianAudit = parseGuardianAudit(obj.obj("details")),
                    startedAt = startedAt,
                    completedAt = obj.lng("completedAt"),
                    outputPreview = obj.str("outputPreview"),
                    outputText = contentText,
                    isError = obj.bool("isError") ?: false,
                    truncated = obj.bool("truncated") ?: false,
                    durationMs = obj.lng("durationMs"),
                    missingResourceIds = missing,
                )
            }
            "planProposal" -> ConversationItem.PlanProposal(
                id = id,
                planId = obj.str("planId") ?: id,
                title = obj.str("title").orEmpty(),
                markdown = obj.str("markdown").orEmpty(),
                status = PlanProposalStatus.fromWire(obj.str("status")),
                feedback = obj.str("feedback"),
                startedAt = startedAt,
                completedAt = obj.lng("completedAt"),
                missingResourceIds = missing,
            )
            "executorMessage" -> ConversationItem.ExecutorMessage(
                id = id,
                executorName = obj.obj("executor")?.str("name") ?: obj.obj("executor")?.str("kind") ?: "Agent",
                startedAt = startedAt,
                completedAt = obj.lng("completedAt"),
                text = obj.str("text").orEmpty(),
                thinking = obj.str("thinking"),
                handoffSummary = obj.str("handoffSummary"),
                outcome = obj.str("outcome"),
                error = obj.str("error"),
            )
            "executorActivity" -> ConversationItem.ExecutorActivity(
                id = id,
                activityId = obj.str("activityId") ?: id,
                executorName = obj.obj("executor")?.str("name") ?: obj.obj("executor")?.str("kind") ?: "Agent",
                kind = obj.str("kind") ?: "activity",
                title = obj.str("title").orEmpty(),
                status = obj.str("status") ?: "running",
                detail = obj.str("detail"),
                output = obj.str("output"),
                diffs = parseDiffs(obj.arr("diffs")),
                startedAt = startedAt,
                completedAt = obj.lng("completedAt"),
                durationMs = obj.lng("durationMs"),
            )
            // Forward-compatible graceful fallback for any future desktop Host item type!
            else -> ConversationItem.UnknownItem(
                id = id,
                rawType = type,
                rawJson = obj.toString().take(2048),
                startedAt = startedAt,
            )
        }
    }

    private fun parseDiffs(arr: JsonArray?): List<ExecutorDiff> =
        arr?.mapNotNull { el ->
            val d = el as? JsonObject ?: return@mapNotNull null
            ExecutorDiff(
                path = d.str("path") ?: return@mapNotNull null,
                oldText = d.str("oldText"),
                newText = d.str("newText"),
                patch = d.str("patch"),
            )
        }.orEmpty()

    fun parseItemDelta(obj: JsonObject): ItemDelta? {
        return when (obj.str("type")) {
            "text.delta" -> ItemDelta.TextDelta(
                index = obj.int("index") ?: return null,
                text = obj.str("text").orEmpty(),
            )
            "thinking.delta" -> ItemDelta.ThinkingDelta(
                index = obj.int("index") ?: return null,
                text = obj.str("text").orEmpty(),
            )
            "toolcall.start" -> ItemDelta.ToolCallStart(
                index = obj.int("index") ?: return null,
                id = obj.str("id").orEmpty(),
                name = obj.str("name").orEmpty(),
            )
            "toolcall.delta" -> ItemDelta.ToolCallDelta(
                index = obj.int("index") ?: return null,
                delta = obj.str("delta").orEmpty(),
            )
            "block.end" -> ItemDelta.BlockEnd(
                index = obj.int("index") ?: return null,
                block = parseAssistantBlock(obj.obj("block") ?: return null),
            )
            "retrying" -> ItemDelta.Retrying(
                RetryNotice(
                    attempt = obj.int("attempt") ?: 1,
                    maxAttempts = obj.int("maxAttempts") ?: 1,
                    delayMs = obj.lng("delayMs") ?: 0L,
                    retryAt = obj.lng("retryAt") ?: 0L,
                    errorCode = obj.str("errorCode") ?: "model.network",
                ),
            )
            "tool.delta" -> ItemDelta.ToolOutputDelta(text = obj.str("text").orEmpty())
            "tool.phase" -> ItemDelta.ToolPhaseDelta(phase = ToolCallPhase.fromWire(obj.str("phase")))
            "executor.text" -> ItemDelta.ExecutorText(text = obj.str("text").orEmpty())
            "executor.thinking" -> ItemDelta.ExecutorThinking(text = obj.str("text").orEmpty())
            "executor.activity" -> ItemDelta.ExecutorActivityDelta(
                title = obj.str("title"),
                detail = obj.str("detail"),
                status = obj.str("status"),
                output = obj.str("output"),
                appendOutput = obj.str("appendOutput"),
                diffs = obj.arr("diffs")?.let(::parseDiffs),
            )
            else -> null
        }
    }

    fun parseApproval(obj: JsonObject): PendingApproval? {
        val id = obj.str("id") ?: return null
        val sessionId = obj.str("sessionId") ?: return null
        val guardian = obj.obj("guardian")?.let { g ->
            GuardianReviewSummary(
                riskLevel = RiskLevel.fromWire(g.str("riskLevel")),
                outcome = g.str("outcome") ?: "deny",
                rationale = g.str("rationale").orEmpty(),
                userAuthorization = g.str("userAuthorization"),
                fallbackToManual = g.bool("fallbackToManual") == true,
            )
        }
        val choices = obj.arr("choices")?.mapNotNull { el ->
            val c = el as? JsonObject ?: return@mapNotNull null
            val cid = c.str("id") ?: return@mapNotNull null
            val kind = c.str("kind")?.takeIf { it == "allow" || it == "reject" } ?: return@mapNotNull null
            ExternalApprovalChoice(
                id = cid,
                label = c.str("label") ?: cid,
                kind = kind,
            )
        }.orEmpty()
        val paths = obj.arr("paths")?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }.orEmpty()
        return PendingApproval(
            id = id,
            sessionId = sessionId,
            turnId = obj.str("turnId").orEmpty(),
            toolName = obj.str("toolName") ?: "tool",
            summary = obj.str("summary").orEmpty(),
            command = obj.str("command"),
            paths = paths,
            domain = obj.str("domain"),
            mcpServer = obj.str("mcpServer"),
            riskLevel = RiskLevel.fromWire(obj.str("riskLevel")),
            dangerousReason = obj.str("dangerousReason"),
            reason = obj.str("reason").orEmpty(),
            guardian = guardian,
            canAllowSession = obj.bool("canAllowSession") == true,
            canAlwaysAllow = false,
            externalAgentName = obj.str("externalAgentName"),
            choices = choices,
            isExternal = "choices" in obj || "externalAgentName" in obj,
            createdAt = obj.lng("createdAt") ?: 0L,
        )
    }

    fun parseClarification(obj: JsonObject): PendingClarification? {
        val id = obj.str("id") ?: return null
        val sessionId = obj.str("sessionId") ?: return null
        val questions = obj.arr("questions")?.mapNotNull { qEl ->
            val q = qEl as? JsonObject ?: return@mapNotNull null
            val qid = q.str("id") ?: return@mapNotNull null
            val opts = q.arr("options")?.mapNotNull { oEl ->
                val o = oEl as? JsonObject ?: return@mapNotNull null
                val v = o.str("value") ?: return@mapNotNull null
                ClarificationOption(
                    value = v,
                    label = o.str("label") ?: v,
                    description = o.str("description"),
                )
            }.orEmpty()
            ClarificationQuestion(
                id = qid,
                title = q.str("title") ?: qid,
                description = q.str("description"),
                multiple = q.bool("multiple") ?: false,
                required = q.bool("required") ?: false,
                allowCustom = q.bool("allowCustom") ?: true,
                options = opts,
            )
        }.orEmpty()
        return PendingClarification(
            id = id,
            sessionId = sessionId,
            turnId = obj.str("turnId").orEmpty(),
            questions = questions,
            createdAt = obj.lng("createdAt") ?: 0L,
        )
    }

    fun parsePlan(obj: JsonObject): PendingPlan? {
        val id = obj.str("id") ?: return null
        val sessionId = obj.str("sessionId") ?: return null
        return PendingPlan(
            id = id,
            sessionId = sessionId,
            turnId = obj.str("turnId").orEmpty(),
            title = obj.str("title").orEmpty(),
            markdown = obj.str("markdown").orEmpty(),
            createdAt = obj.lng("createdAt") ?: 0L,
        )
    }

    fun parseSwarmSnapshot(el: JsonElement?): SwarmSnapshot? {
        val obj = el as? JsonObject ?: return null
        val teamObj = obj.obj("team") ?: return null
        val team = SwarmTeam(
            id = teamObj.str("id") ?: return null,
            rootSessionId = teamObj.str("rootSessionId").orEmpty(),
            title = teamObj.str("title").orEmpty(),
            status = teamObj.str("status") ?: "active",
        )
        val members = obj.arr("members")?.mapNotNull { mEl ->
            val m = mEl as? JsonObject ?: return@mapNotNull null
            SwarmMember(
                name = m.str("name") ?: return@mapNotNull null,
                role = m.str("role") ?: "worker",
                sessionId = m.str("sessionId").orEmpty(),
                modelName = m.str("modelName").orEmpty(),
                state = m.str("state") ?: "waiting",
                pendingApprovalCount = m.int("pendingApprovalCount") ?: 0,
                brief = m.str("brief").orEmpty(),
            )
        }.orEmpty()
        val messages = obj.arr("messages")?.mapNotNull { msgEl ->
            val m = msgEl as? JsonObject ?: return@mapNotNull null
            SwarmMessage(
                id = m.str("id") ?: return@mapNotNull null,
                seq = m.lng("seq") ?: 0L,
                senderName = m.str("senderName").orEmpty(),
                senderKind = m.str("senderKind") ?: "agent",
                body = m.str("body").orEmpty(),
                mentions = m.arr("mentions")?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }.orEmpty(),
                createdAt = m.lng("createdAt") ?: 0L,
            )
        }.orEmpty()
        val tasks = obj.arr("tasks")?.mapNotNull { tEl ->
            val t = tEl as? JsonObject ?: return@mapNotNull null
            SwarmTask(
                id = t.str("id") ?: return@mapNotNull null,
                title = t.str("title").orEmpty(),
                description = t.str("description").orEmpty(),
                status = SwarmTaskStatus.fromWire(t.str("status")),
                assignee = t.str("assignee"),
                note = t.str("note"),
            )
        }.orEmpty()
        return SwarmSnapshot(team = team, members = members, messages = messages, tasks = tasks)
    }

    fun parseQueuedMessages(arr: JsonArray?): List<QueuedMessageItem> =
        arr?.mapNotNull { el ->
            val obj = el as? JsonObject ?: return@mapNotNull null
            val id = obj.str("id") ?: return@mapNotNull null
            val modeStr = obj.str("mode")
            val mode = if (modeStr == "queue") QueueMode.QUEUE else QueueMode.STEER
            QueuedMessageItem(
                id = id,
                text = obj.str("text").orEmpty(),
                mode = mode,
                attachmentCount = obj.arr("attachments")?.size ?: 0,
                paused = obj.bool("paused") == true,
                blockedReason = obj.str("blockedReason")?.let { SecretRedactor.redact(it) },
            )
        }.orEmpty()

    private fun parseBucket(obj: JsonObject?): ContextBucketBreakdown {
        if (obj == null) return ContextBucketBreakdown()
        return ContextBucketBreakdown(
            tokens = (obj.int("tokens") ?: 0).coerceAtLeast(0),
            chars = (obj.int("chars") ?: 0).coerceAtLeast(0),
            imageCount = (obj.int("imageCount") ?: 0).coerceAtLeast(0),
            ratio = (obj.dbl("ratio") ?: 0.0).toFloat().coerceIn(0f, 1f),
        )
    }

    fun parseContextUsage(obj: JsonObject?): SessionContextUsage? {
        if (obj == null) return null
        val total = obj.int("totalTokens") ?: obj.int("usedTokens") ?: return null
        val window = obj.int("contextWindow") ?: return null
        if (window <= 0) return null
        val bucketsObj = obj.obj("buckets")
        val buckets = bucketsObj?.let { b ->
            ContextBuckets(
                systemPrompt = parseBucket(b.obj("systemPrompt")),
                rulesAndEnv = parseBucket(b.obj("rulesAndEnv")),
                toolDefinitions = parseBucket(b.obj("toolDefinitions")),
                conversation = parseBucket(b.obj("conversation")),
                toolOutputs = parseBucket(b.obj("toolOutputs")),
                attachments = parseBucket(b.obj("attachments")),
            )
        }
        return SessionContextUsage(
            usedTokens = total.coerceAtLeast(0),
            contextWindow = window,
            inputTokens = obj.int("inputTokens") ?: 0,
            outputTokens = obj.int("outputTokens") ?: 0,
            cacheReadTokens = obj.int("cacheReadTokens") ?: 0,
            anchored = obj.bool("anchored") ?: false,
            promptOutdated = obj.bool("promptOutdated") ?: false,
            buckets = buckets,
        )
    }

    fun parseContextInspection(obj: JsonObject): ContextInspection? {
        val usage = parseContextUsage(obj.obj("usage")) ?: return null
        val rules = obj.arr("loadedRuleFiles")?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }.orEmpty()
        val msgs = obj.arr("messagesPreview")?.mapNotNull { el ->
            val m = el as? JsonObject ?: return@mapNotNull null
            ContextMessagePreview(
                role = m.str("role") ?: "user",
                preview = m.str("preview").orEmpty(),
                estimatedTokens = (m.int("estimatedTokens") ?: 0).coerceAtLeast(0),
            )
        }.orEmpty()
        val cb = obj.obj("lastCacheBreak")?.let { d ->
            CacheBreakDiagnostic(
                reason = d.str("reason") ?: "ttl_or_upstream_evicted",
                prevPromptTokens = d.int("prevPromptTokens") ?: 0,
                cacheReadTokens = d.int("cacheReadTokens") ?: 0,
                cacheWriteTokens = d.int("cacheWriteTokens") ?: 0,
                inputTokens = d.int("inputTokens") ?: 0,
                elapsedMs = d.lng("elapsedMs") ?: 0L,
                addedTools = d.arr("addedTools")?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }.orEmpty(),
                removedTools = d.arr("removedTools")?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }.orEmpty(),
                modifiedTools = d.arr("modifiedTools")?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }.orEmpty(),
                firstDiffIndex = d.int("firstDiffIndex"),
                changedParams = d.arr("changedParams")?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }.orEmpty(),
            )
        }
        return ContextInspection(
            usage = usage,
            lockedPromptRevision = obj.str("lockedPromptRevision"),
            currentPromptRevision = obj.str("currentPromptRevision"),
            loadedRuleFiles = rules,
            systemPromptPreview = obj.str("systemPromptPreview").orEmpty(),
            toolCount = obj.int("toolCount") ?: 0,
            messageCount = obj.int("messageCount") ?: msgs.size,
            messagesPreview = msgs,
            lastCacheBreak = cb,
        )
    }

    fun parseCompactionCheckpoint(obj: JsonObject): CompactionCheckpoint? {
        val id = obj.str("id") ?: return null
        return CompactionCheckpoint(
            id = id,
            deferred = obj.bool("deferred") == true,
            afterTurnId = obj.str("afterTurnId"),
            afterSeq = obj.lng("afterSeq"),
            status = obj.str("status") ?: "completed",
            trigger = obj.str("trigger") ?: "manual",
            summary = obj.str("summary").orEmpty(),
            tokensBefore = obj.int("tokensBefore"),
            tokensAfter = obj.int("tokensAfter"),
            error = obj.str("error"),
            createdAt = obj.lng("createdAt") ?: 0L,
            completedAt = obj.lng("completedAt"),
        )
    }

    fun parseSessionMarker(obj: JsonObject): SessionMarker? {
        val kind = obj.str("kind") ?: return null
        val label = when (kind) {
            "model" -> {
                val m = obj.str("modelName") ?: obj.str("modelId").orEmpty()
                val r = obj.str("reasoning")?.takeIf { it != "off" }
                if (r != null) "$m · $r" else m
            }
            "permissionMode" -> obj.str("mode").orEmpty()
            else -> obj.str("label").orEmpty()
        }
        val prev = when (kind) {
            "model" -> {
                val pm = obj.str("previousModelName") ?: obj.str("previousModelId").orEmpty()
                val pr = obj.str("previousReasoning")?.takeIf { it != "off" }
                if (pr != null && pm.isNotEmpty()) "$pm · $pr" else pm
            }
            "permissionMode" -> obj.str("previousMode").orEmpty()
            else -> obj.str("previousLabel").orEmpty()
        }
        return SessionMarker(
            kind = kind,
            seq = obj.lng("seq") ?: 0L,
            turnId = obj.str("turnId").orEmpty(),
            createdAt = obj.lng("createdAt") ?: 0L,
            label = label,
            previousLabel = prev,
        )
    }

    private fun parseUsageTotals(obj: JsonObject?): SessionUsageTotals {
        if (obj == null) return SessionUsageTotals()
        return SessionUsageTotals(
            inputTokens = (obj.lng("inputTokens") ?: 0L).coerceAtLeast(0L),
            outputTokens = (obj.lng("outputTokens") ?: 0L).coerceAtLeast(0L),
            cacheReadTokens = (obj.lng("cacheReadTokens") ?: 0L).coerceAtLeast(0L),
            cacheWriteTokens = (obj.lng("cacheWriteTokens") ?: 0L).coerceAtLeast(0L),
            reasoningTokens = (obj.lng("reasoningTokens") ?: 0L).coerceAtLeast(0L),
        )
    }

    fun parseSessionStats(obj: JsonObject): SessionStats = SessionStats(
        turns = (obj.int("turns") ?: 0).coerceAtLeast(0),
        steps = (obj.int("steps") ?: 0).coerceAtLeast(0),
        llmMs = (obj.lng("llmMs") ?: 0L).coerceAtLeast(0L),
        toolMs = (obj.lng("toolMs") ?: 0L).coerceAtLeast(0L),
        ttftMs = (obj.lng("ttftMs") ?: 0L).coerceAtLeast(0L),
        ttftSteps = (obj.int("ttftSteps") ?: 0).coerceAtLeast(0),
        decodeMs = (obj.lng("decodeMs") ?: 0L).coerceAtLeast(0L),
        decodeTokens = (obj.lng("decodeTokens") ?: 0L).coerceAtLeast(0L),
        legacyOutputMs = (obj.lng("legacyOutputMs") ?: 0L).coerceAtLeast(0L),
        legacyOutputTokens = (obj.lng("legacyOutputTokens") ?: 0L).coerceAtLeast(0L),
        usage = parseUsageTotals(obj.obj("usage")),
        auxiliaryUsage = parseUsageTotals(obj.obj("auxiliaryUsage")),
    )

    fun parseSessionChanges(obj: JsonObject): List<SessionChangeFile> {
        val turnsArr = obj.arr("turns") ?: return emptyList()
        val out = mutableListOf<SessionChangeFile>()
        for (turnEl in turnsArr) {
            val turnObj = turnEl as? JsonObject ?: continue
            val turnId = turnObj.str("turnId") ?: continue
            val filesArr = turnObj.arr("files") ?: continue
            for (fileEl in filesArr) {
                val f = fileEl as? JsonObject ?: continue
                val path = f.str("path") ?: continue
                out.add(
                    SessionChangeFile(
                        path = path,
                        display = f.str("display") ?: path,
                        kind = f.str("status") ?: "modified",
                        added = f.int("additions"),
                        removed = f.int("deletions"),
                        turnId = turnId,
                        reverted = f.str("state") == "reverted",
                        canUndo = turnObj.bool("canUndo") == true,
                        canRedo = turnObj.bool("canRedo") == true,
                        binary = f.bool("binary") == true,
                        stored = f.bool("stored") != false,
                        hasOverrideBackup = f.bool("hasOverrideBackup") == true,
                        unstoredReason = f.str("unstoredReason"),
                        source = f.str("source"),
                        origin = f.str("origin"),
                    ),
                )
            }
        }
        return out
    }

    fun parseFileDiff(turnId: String, obj: JsonObject): SessionChangeDiff {
        val path = requireNotNull(obj.str("path")) { "Missing diff path" }
        val kind = obj.str("kind")
        require(kind == "text" || kind == "binary" || kind == "unavailable") { "Invalid diff type" }
        val hunks = if (kind != "text") emptyList() else requireNotNull(obj.arr("hunks")).map { value ->
            val h = value as JsonObject
            SessionDiffHunk(
                oldStart = requireNotNull(h.int("oldStart")),
                oldLines = requireNotNull(h.int("oldLines")),
                newStart = requireNotNull(h.int("newStart")),
                newLines = requireNotNull(h.int("newLines")),
                lines = requireNotNull(h.arr("lines")).map { requireNotNull((it as JsonPrimitive).contentOrNull) },
            )
        }
        return SessionChangeDiff(
            path = path,
            display = obj.str("display") ?: path,
            turnId = turnId,
            kind = kind,
            coarse = obj.bool("coarse") == true,
            reason = obj.str("reason"),
            before = obj.bool("before") != false,
            after = obj.bool("after") != false,
            hunks = hunks,
        )
    }
}
