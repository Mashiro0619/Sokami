package com.mashiro.sokami.localagent

import com.mashiro.sokami.core.AssistantBlock
import com.mashiro.sokami.core.ConversationItem
import com.mashiro.sokami.core.GuardianAudit
import com.mashiro.sokami.core.GuardianAction
import com.mashiro.sokami.core.ToolCallPhase
import com.mashiro.sokami.core.KeyLostException
import com.mashiro.sokami.core.ModelError
import com.mashiro.sokami.core.ModelUsage
import com.mashiro.sokami.core.PlanProposalStatus
import com.mashiro.sokami.core.SecretStore
import com.mashiro.sokami.core.SensitiveMeta
import com.mashiro.sokami.core.ToolCallStatus
import com.mashiro.sokami.core.UserAttachmentRef
import com.mashiro.sokami.core.UserMessageDelivery
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import com.mashiro.sokami.core.SokamiJson
import kotlinx.serialization.json.Json

@Serializable
internal data class StoredBlock(
    val type: String,
    val text: String = "",
    val id: String = "",
    val name: String = "",
    val args: String = "{}",
    val argsErr: String? = null,
    val redacted: Boolean = false,
    val durationMs: Long? = null,
    val signature: String? = null,
    val redactedData: String? = null,
    val thoughtSig: String? = null,
    val replayFp: String? = null,
)

@Serializable
internal data class StoredFileRecord(
    val source: String,
    val target: String,
    val isSaf: Boolean = false,
    val createdParents: List<String> = emptyList(),
    val restored: Boolean = false,
)

@Serializable
internal data class StoredAttachmentRef(
    val id: String,
    val filename: String,
    val mimeType: String,
    val sizeBytes: Int = 0,
    val resourceId: String? = null,
    val isImage: Boolean = mimeType.startsWith("image/", ignoreCase = true),
)

@Serializable
internal data class StoredMcpTool(
    val name: String,
    val description: String = "",
    val inputSchemaJson: String = """{"type":"object"}""",
)

@Serializable
internal data class StoredItemPayload(
    val type: String,
    val stepId: String = "",
    val callId: String = "",
    val toolName: String = "",
    val args: String = "{}",
    val status: String = "",
    val text: String = "",
    val delivery: String = "normal",
    val attachmentCount: Int = 0,
    val attachmentRefs: List<StoredAttachmentRef> = emptyList(),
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
    val ttftMs: Long? = null,
    val tps: Double? = null,
    val isError: Boolean = false,
    val truncated: Boolean = false,
    val durationMs: Long? = null,
    val planId: String = "",
    val planTitle: String = "",
    val feedback: String? = null,
    val fileBatchId: String? = null,
    val guardianAudit: GuardianAudit? = null,
)

internal val storeJson = Json(SokamiJson) { encodeDefaults = true }
private const val MAX_STORED_PAYLOAD_CHARS = 768 * 1024

internal const val LOCAL_STORAGE_TRUNCATION_SUFFIX = "\n… [truncated for local storage]"

private fun clampStoredText(text: String, maxChars: Int = MAX_STORED_PAYLOAD_CHARS): Pair<String, Boolean> {
    if (text.length <= maxChars) return text to false
    var end = maxChars
    if (end > 0 && Character.isHighSurrogate(text[end - 1])) end -= 1
    return (text.substring(0, end) + LOCAL_STORAGE_TRUNCATION_SUFFIX) to true
}

internal fun buildSearchSnippet(source: String, query: String, maxLen: Int = 140): String {
    val clean = source.replace(Regex("""\s+"""), " ").trim()
    if (clean.length <= maxLen) return clean
    val idx = clean.indexOf(query, ignoreCase = true)
    if (idx < 0) return clean.take(maxLen - 1) + "…"
    val start = (idx - 36).coerceAtLeast(0)
    val end = (start + maxLen).coerceAtMost(clean.length)
    return buildString {
        if (start > 0) append('…')
        append(clean.substring(start, end))
        if (end < clean.length) append('…')
    }
}

internal fun encodeItemPayload(item: ConversationItem): Pair<String, String> = when (item) {
    is ConversationItem.UserMessage -> {
        val (safeText, _) = clampStoredText(item.text)
        val refs = if (item.attachmentRefs.isNotEmpty()) {
            item.attachmentRefs.map {
                StoredAttachmentRef(it.id, it.filename, it.mimeType, it.sizeBytes, it.resourceId, it.isImage)
            }
        } else {
            item.attachments.map {
                StoredAttachmentRef(it.id, it.filename, it.mimeType, it.sizeBytes, null, it.isImage)
            }
        }
        val count = maxOf(item.attachmentCount, item.attachments.size, refs.size)
        storeJson.encodeToString(
            StoredItemPayload(
                type = "userMessage",
                text = safeText,
                delivery = item.delivery.wireValue,
                attachmentCount = count,
                attachmentRefs = refs,
            ),
        ) to safeText
    }
    is ConversationItem.AssistantMessage -> {
        var remainingBudget = MAX_STORED_PAYLOAD_CHARS
        val sb = item.blocks.map { b ->
            when (b) {
                is AssistantBlock.Text -> {
                    val (t, _) = clampStoredText(b.text, remainingBudget.coerceAtLeast(1024))
                    remainingBudget = (remainingBudget - t.length).coerceAtLeast(0)
                    StoredBlock("text", text = t)
                }
                is AssistantBlock.Thinking -> {
                    val (t, clamped) = clampStoredText(b.text, remainingBudget.coerceAtLeast(1024))
                    remainingBudget = (remainingBudget - t.length).coerceAtLeast(0)
                    // F-P1-71: Never retain an Anthropic thinking signature once text was truncated on persist.
                    StoredBlock(
                        type = "thinking",
                        text = t,
                        redacted = b.redacted,
                        durationMs = b.durationMs,
                        signature = if (clamped) null else b.signature,
                        redactedData = b.redactedData,
                        replayFp = if (clamped) null else b.replayFingerprint,
                    )
                }
                is AssistantBlock.ToolCallRef -> {
                    val (a, _) = clampStoredText(b.argumentsJson, 256 * 1024)
                    StoredBlock(
                        type = "toolCall",
                        id = b.id,
                        name = b.name,
                        args = a,
                        argsErr = b.argumentsError,
                        thoughtSig = b.thoughtSignature,
                    )
                }
            }
        }
        val fts = item.blocks.filterIsInstance<AssistantBlock.Text>().joinToString("\n") { it.text }.take(256 * 1024)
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
                ttftMs = item.ttftMs,
                tps = item.tokensPerSecond,
            ),
        ) to fts
    }
    is ConversationItem.ToolCall -> {
        // NEVER store plaintext sensitive output in payload_json OR FTS5!
        val rawPlainOut = if (item.sensitive != null) "" else item.outputText.orEmpty()
        val (plainOut, clampedOut) = clampStoredText(rawPlainOut)
        val (safeArgs, _) = clampStoredText(item.argumentsJson, 256 * 1024)
        storeJson.encodeToString(
            StoredItemPayload(
                type = "toolCall",
                stepId = item.stepId,
                callId = item.callId,
                toolName = item.toolName,
                args = safeArgs,
                status = item.status.wireValue,
                text = plainOut,
                isError = item.isError,
                truncated = item.truncated || clampedOut,
                durationMs = item.durationMs,
                fileBatchId = item.fileBatchId,
                guardianAudit = item.guardianAudit,
            ),
        ) to (if (item.sensitive != null) item.toolName else "${item.toolName}\n${plainOut.take(2048)}")
    }
    is ConversationItem.PlanProposal -> {
        val (safeMd, _) = clampStoredText(item.markdown)
        storeJson.encodeToString(
            StoredItemPayload(
                type = "planProposal",
                planId = item.planId,
                planTitle = item.title,
                text = safeMd,
                status = item.status.wireValue,
                feedback = item.feedback,
            ),
        ) to "${item.title}\n$safeMd"
    }
    else -> storeJson.encodeToString(StoredItemPayload(type = "unknown", text = item.toString())) to ""
}

internal fun decodeItem(
    id: String,
    startedAt: Long,
    completedAt: Long?,
    payloadJson: String,
    sensitiveLabel: String?,
    sensitiveEnc: String?,
    secrets: SecretStore?,
): Pair<ConversationItem, Boolean> {
    val p = try {
        storeJson.decodeFromString<StoredItemPayload>(payloadJson)
    } catch (_: Exception) {
        // Degrade corrupted row safely to UnknownItem so a single bad record never crashes cold start (P1-33).
        return ConversationItem.UnknownItem(id, "corrupt", payloadJson.take(512), startedAt) to false
    }
    return when (p.type) {
        "userMessage" -> {
            val refs = p.attachmentRefs.map {
                UserAttachmentRef(
                    id = it.id,
                    filename = it.filename,
                    mimeType = it.mimeType,
                    sizeBytes = it.sizeBytes,
                    resourceId = it.resourceId,
                    isImage = it.isImage,
                )
            }
            ConversationItem.UserMessage(
                id = id,
                startedAt = startedAt,
                completedAt = completedAt ?: startedAt,
                text = p.text,
                delivery = UserMessageDelivery.fromWire(p.delivery),
                attachmentCount = maxOf(p.attachmentCount, refs.size),
                attachmentRefs = refs,
            ) to false
        }
        "assistantMessage" -> {
            val blocks = p.blocks.map { b ->
                when (b.type) {
                    "thinking" -> {
                        val wasTruncated = b.text.endsWith(LOCAL_STORAGE_TRUNCATION_SUFFIX)
                        AssistantBlock.Thinking(
                            text = b.text,
                            redacted = b.redacted,
                            durationMs = b.durationMs,
                            signature = if (wasTruncated) null else b.signature,
                            redactedData = b.redactedData,
                            replayFingerprint = if (wasTruncated) null else b.replayFp,
                        )
                    }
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
                ttftMs = p.ttftMs,
                tokensPerSecond = p.tps,
            ) to false
        }
        "toolCall" -> {
            var unreadable = false
            val meta = if (sensitiveLabel != null && sensitiveEnc != null) {
                // Probe readability without caching plaintext in item state!
                try {
                    secrets?.decrypt(sensitiveEnc)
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
                guardianAudit = p.guardianAudit,
                phase = when {
                    completedAt != null -> null
                    p.guardianAudit?.action == GuardianAction.REVIEWING -> ToolCallPhase.GUARDIAN_REVIEWING
                    p.guardianAudit?.action == GuardianAction.MANUAL && p.guardianAudit.manualDecision == null -> ToolCallPhase.AWAITING_APPROVAL
                    else -> null
                },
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

