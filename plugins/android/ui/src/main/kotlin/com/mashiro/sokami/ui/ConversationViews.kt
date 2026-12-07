package com.mashiro.sokami.ui

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.HelpOutline
import androidx.compose.material.icons.automirrored.outlined.Send
import androidx.compose.material.icons.automirrored.outlined.Undo
import androidx.compose.material.icons.outlined.Build
import androidx.compose.material.icons.outlined.CheckCircle
import androidx.compose.material.icons.outlined.Checklist
import androidx.compose.material.icons.outlined.Description
import androidx.compose.material.icons.outlined.ErrorOutline
import androidx.compose.material.icons.outlined.ExpandLess
import androidx.compose.material.icons.outlined.ExpandMore
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material.icons.outlined.Pending
import androidx.compose.material.icons.outlined.Psychology
import androidx.compose.material.icons.outlined.RadioButtonUnchecked
import androidx.compose.material.icons.outlined.Security
import androidx.compose.material.icons.outlined.Stop
import androidx.compose.material.icons.outlined.Visibility
import androidx.compose.material.icons.outlined.VisibilityOff
import androidx.compose.material.icons.outlined.WarningAmber
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.IconButtonDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.mashiro.sokami.core.ApprovalDecision
import com.mashiro.sokami.core.AssistantBlock
import com.mashiro.sokami.core.ClarificationAnswer
import com.mashiro.sokami.core.ConversationItem
import com.mashiro.sokami.core.FileOpBatch
import com.mashiro.sokami.core.InterruptReason
import com.mashiro.sokami.core.PendingApproval
import com.mashiro.sokami.core.PendingClarification
import com.mashiro.sokami.core.PendingPlan
import com.mashiro.sokami.core.PermissionMode
import com.mashiro.sokami.core.PlanDecision
import com.mashiro.sokami.core.QueueMode
import com.mashiro.sokami.core.RiskLevel
import com.mashiro.sokami.core.SensitiveMeta
import com.mashiro.sokami.core.SessionContent
import com.mashiro.sokami.core.SessionReducer
import com.mashiro.sokami.core.SessionTodoState
import com.mashiro.sokami.core.TodoItem
import com.mashiro.sokami.core.TodoStatus
import com.mashiro.sokami.core.ToolCallPhase
import com.mashiro.sokami.core.ToolCallStatus
import com.mashiro.sokami.core.Turn
import com.mashiro.sokami.core.TurnStatus
import com.mashiro.sokami.core.UserMessageDelivery
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.util.Locale

@Composable
fun MessageTimeline(
    content: SessionContent,
    fileBatches: List<FileOpBatch>,
    showSensitivePlaintext: Boolean,
    isRemote: Boolean,
    onDecryptSensitive: (SensitiveMeta) -> Result<String>,
    onUndoBatch: suspend (String) -> Result<String>,
    modifier: Modifier = Modifier,
) {
    val listState = rememberLazyListState()
    val timelineScope = rememberCoroutineScope()
    val context = LocalContext.current
    var initialScrolled by remember { mutableStateOf(false) }
    var autoFollow by remember { mutableStateOf(true) }
    var programmaticScroll by remember { mutableStateOf(false) }
    val undoBusyIds = remember { mutableStateMapOf<String, Boolean>() }
    val undoMessages = remember { mutableStateMapOf<String, String>() }
    val batchById = remember(fileBatches) { fileBatches.associateBy { it.id } }
    val flatRows = remember(content) {
        val supersededTurnIds = content.turns.mapNotNull { it.turn.retryOf }.toSet()
        buildList<Any> {
            for (entry in content.turns) {
                if (entry.turn.id in supersededTurnIds) continue
                for (item in entry.items) add(item)
                if (entry.turn.status == TurnStatus.INTERRUPTED ||
                    (entry.turn.status == TurnStatus.FAILED && !entry.turn.error.isNullOrBlank())
                ) {
                    add(entry.turn)
                }
            }
        }
    }

    LaunchedEffect(listState) {
        var wasUserScrolling = false
        androidx.compose.runtime.snapshotFlow { listState.isScrollInProgress }
            .collect { scrolling ->
                if (scrolling && !programmaticScroll) {
                    wasUserScrolling = true
                } else if (!scrolling && wasUserScrolling) {
                    wasUserScrolling = false
                    autoFollow = !listState.canScrollForward
                }
            }
    }

    LaunchedEffect(content) {
        if (flatRows.isNotEmpty()) {
            val anchorIndex = flatRows.size
            if (!initialScrolled || autoFollow) {
                initialScrolled = true
                programmaticScroll = true
                try {
                    listState.scrollToItem(anchorIndex)
                } finally {
                    programmaticScroll = false
                }
            }
        }
    }

    if (flatRows.isEmpty()) {
        Box(modifier = modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
            Text(
                text = stringResource(R.string.empty_turn_hint),
                style = MaterialTheme.typography.bodyMedium,
                color = LocalSokamiColors.current.subtleText,
            )
        }
        return
    }

    LazyColumn(
        state = listState,
        modifier = modifier.fillMaxSize(),
        contentPadding = PaddingValues(horizontal = 14.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        items(
            items = flatRows,
            key = { row ->
                when (row) {
                    is ConversationItem -> "item_${row.id}"
                    is Turn -> "turn_banner_${row.id}"
                    else -> row.hashCode()
                }
            },
        ) { row ->
            when (row) {
                is ConversationItem.UserMessage -> UserMessageCard(row)
                is ConversationItem.AssistantMessage -> AssistantMessageCard(row)
                is ConversationItem.ToolCall -> {
                    val batch = row.fileBatchId?.let(batchById::get)
                    ToolCallCard(
                        item = row,
                        batch = batch,
                        defaultPlaintext = showSensitivePlaintext,
                        onDecryptSensitive = onDecryptSensitive,
                        undoBusy = batch != null && undoBusyIds[batch.id] == true,
                        undoMsg = batch?.let { undoMessages[it.id] },
                        onTriggerUndoBatch = { batchId ->
                            if (undoBusyIds[batchId] == true) return@ToolCallCard
                            undoBusyIds[batchId] = true
                            timelineScope.launch {
                                try {
                                    val r = onUndoBatch(batchId)
                                    undoMessages[batchId] = r.getOrElse { it.message ?: context.getString(R.string.err_undo_failed) }
                                } finally {
                                    undoBusyIds.remove(batchId)
                                }
                            }
                        },
                    )
                }
                is ConversationItem.PlanProposal -> PlanProposalTimelineCard(row)
                is ConversationItem.ExecutorMessage -> ExecutorMessageCard(row)
                is ConversationItem.ExecutorActivity -> ExecutorActivityCard(row)
                is ConversationItem.UnknownItem -> UnknownItemCard(row)
                is Turn -> TurnNoticeBanner(row, isRemote = isRemote)
            }
        }
        item(key = "__bottom__") {
            Spacer(modifier = Modifier.height(1.dp))
        }
    }
}

@Composable
private fun UserMessageCard(item: ConversationItem.UserMessage) {
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current
    Column(
        modifier = Modifier.fillMaxWidth(),
        horizontalAlignment = Alignment.End,
    ) {
        Surface(
            shape = RoundedCornerShape(topStart = 18.dp, topEnd = 18.dp, bottomStart = 18.dp, bottomEnd = 6.dp),
            color = cs.surfaceContainerHighest,
            modifier = Modifier.widthIn(max = 320.dp),
        ) {
            Column(modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp)) {
                if (item.delivery != UserMessageDelivery.NORMAL) {
                    Text(
                        text = stringResource(
                            if (item.delivery == UserMessageDelivery.STEER) R.string.delivery_steer else R.string.delivery_queue,
                        ),
                        style = MaterialTheme.typography.labelMedium,
                        color = semantic.warning,
                        modifier = Modifier.padding(bottom = 3.dp),
                    )
                }
                Text(
                    text = item.text,
                    style = MaterialTheme.typography.bodyMedium,
                    color = cs.onSurface,
                )
                if (item.attachmentCount > 0) {
                    Spacer(Modifier.height(4.dp))
                    Surface(
                        shape = RoundedCornerShape(999.dp),
                        color = cs.surfaceContainerHigh,
                    ) {
                        Text(
                            text = stringResource(R.string.user_attachments_count, item.attachmentCount),
                            style = MaterialTheme.typography.labelSmall,
                            color = semantic.subtleText,
                            modifier = Modifier.padding(horizontal = 8.dp, vertical = 2.dp),
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun AssistantMessageCard(item: ConversationItem.AssistantMessage) {
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(vertical = 2.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        if (item.modelName.isNotBlank()) {
            Text(
                text = item.modelName,
                style = MaterialTheme.typography.labelMedium,
                color = semantic.subtleText,
            )
        }
        item.retrying?.let { r ->
            Surface(
                shape = RoundedCornerShape(8.dp),
                color = semantic.warningBg,
                border = BorderStroke(1.dp, semantic.warning.copy(alpha = 0.4f)),
            ) {
                Text(
                    text = stringResource(R.string.retrying_label, r.attempt, r.maxAttempts, r.errorCode),
                    style = MaterialTheme.typography.bodySmall,
                    color = semantic.warning,
                    modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
                )
            }
        }
        for (block in item.blocks) {
            when (block) {
                is AssistantBlock.Thinking -> {
                    if (block.text.isNotBlank()) {
                        ThinkingAccordion(block.text)
                    }
                }
                is AssistantBlock.Text -> {
                    if (block.text.isNotBlank()) {
                        MarkdownText(markdown = block.text, textColor = cs.onSurface)
                    }
                }
                is AssistantBlock.ToolCallRef -> Unit // Rendered by dedicated ToolCall card
            }
        }
        item.error?.let { err ->
            Surface(
                shape = RoundedCornerShape(10.dp),
                color = semantic.dangerBg,
                border = BorderStroke(1.dp, semantic.danger.copy(alpha = 0.5f)),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Row(
                    modifier = Modifier.padding(10.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.Top,
                ) {
                    Icon(Icons.Outlined.ErrorOutline, contentDescription = null, tint = semantic.danger, modifier = Modifier.size(16.dp))
                    Column {
                        Text(err.message, style = MaterialTheme.typography.bodySmall, color = semantic.danger, fontWeight = FontWeight.Medium)
                        if (!err.rawMessage.isNullOrBlank()) {
                            Text(err.rawMessage!!, style = MaterialTheme.typography.labelSmall, color = semantic.subtleText)
                        }
                    }
                }
            }
        }
        item.usage?.let { u ->
            if (u.inputTokens > 0 || u.outputTokens > 0) {
                val cached = if (u.cacheReadTokens > 0) " · cache ${u.cacheReadTokens}" else ""
                Text(
                    text = "in ${u.inputTokens} · out ${u.outputTokens}$cached",
                    style = MaterialTheme.typography.labelSmall,
                    color = semantic.subtleText,
                )
            }
        }
    }
}

@Composable
private fun ThinkingAccordion(text: String) {
    val semantic = LocalSokamiColors.current
    val cs = MaterialTheme.colorScheme
    var expanded by remember { mutableStateOf(false) }

    Surface(
        shape = RoundedCornerShape(12.dp),
        color = cs.surfaceContainer,
        border = BorderStroke(0.5.dp, semantic.border),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clickable { expanded = !expanded }
                    .padding(horizontal = 12.dp, vertical = 9.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    Icon(Icons.Outlined.Psychology, contentDescription = null, tint = semantic.subtleText, modifier = Modifier.size(15.dp))
                    Text(stringResource(R.string.thinking_label), style = MaterialTheme.typography.labelLarge, color = semantic.subtleText)
                }
                Icon(
                    imageVector = if (expanded) Icons.Outlined.ExpandLess else Icons.Outlined.ExpandMore,
                    contentDescription = null,
                    tint = semantic.subtleText,
                    modifier = Modifier.size(16.dp),
                )
            }
            AnimatedVisibility(visible = expanded) {
                Column {
                    HorizontalDivider(thickness = 0.5.dp, color = semantic.border)
                    Text(
                        text = text,
                        style = MaterialTheme.typography.bodySmall,
                        color = semantic.subtleText,
                        modifier = Modifier.padding(12.dp),
                    )
                }
            }
        }
    }
}

@Composable
private fun ToolCallCard(
    item: ConversationItem.ToolCall,
    batch: FileOpBatch?,
    defaultPlaintext: Boolean,
    onDecryptSensitive: (SensitiveMeta) -> Result<String>,
    undoBusy: Boolean,
    undoMsg: String?,
    onTriggerUndoBatch: (String) -> Unit,
) {
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current
    var expanded by remember(item.id) { mutableStateOf(false) }
    var revealed by remember(item.id, defaultPlaintext) { mutableStateOf(defaultPlaintext) }
    var decryptedText by remember(item.id) { mutableStateOf<String?>(null) }
    var decryptError by remember(item.id) { mutableStateOf(item.sensitive?.unreadable == true) }

    LaunchedEffect(expanded, revealed, item.sensitive) {
        val meta = item.sensitive
        if (!expanded || !revealed) {
            decryptedText = null
        } else if (meta != null && !meta.unreadable && decryptedText == null) {
            val res = withContext(Dispatchers.IO) { onDecryptSensitive(meta) }
            decryptedText = res.getOrNull()
            decryptError = res.isFailure
        }
    }

    if (item.toolName == "todo_write" && item.status == ToolCallStatus.COMPLETED && !item.isError) {
        val parsed = remember(item.argumentsJson) { SessionReducer.parseTodoArgs(item.argumentsJson) }
        if (parsed != null) {
            val (todos, explanation) = parsed
            val done = todos.count { it.status == TodoStatus.COMPLETED }
            Surface(
                shape = RoundedCornerShape(12.dp),
                color = cs.surfaceContainer,
                border = BorderStroke(0.5.dp, semantic.border),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Column {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .let { m -> if (todos.isNotEmpty()) m.clickable { expanded = !expanded } else m }
                            .padding(horizontal = 11.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Outlined.Checklist,
                            contentDescription = null,
                            tint = if (todos.isNotEmpty() && done == todos.size) semantic.success else semantic.subtleText,
                            modifier = Modifier.size(16.dp),
                        )
                        Text(
                            text = if (todos.isEmpty()) {
                                stringResource(R.string.todo_cleared)
                            } else {
                                stringResource(R.string.todo_updated_fmt, done, todos.size)
                            },
                            style = MaterialTheme.typography.labelMedium,
                            color = cs.onSurface,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f),
                        )
                        if (todos.isNotEmpty()) {
                            Icon(
                                imageVector = if (expanded) Icons.Outlined.ExpandLess else Icons.Outlined.ExpandMore,
                                contentDescription = null,
                                tint = semantic.subtleText,
                                modifier = Modifier.size(16.dp),
                            )
                        }
                    }
                    AnimatedVisibility(visible = expanded && todos.isNotEmpty()) {
                        Column {
                            HorizontalDivider(thickness = 0.5.dp, color = semantic.border)
                            TodoItemsColumn(todos = todos, explanation = explanation, running = false)
                        }
                    }
                }
            }
            return
        }
    }

    val statusColor = when (item.status) {
        ToolCallStatus.RUNNING -> semantic.warning
        ToolCallStatus.COMPLETED -> semantic.success
        ToolCallStatus.ERROR, ToolCallStatus.DENIED -> semantic.danger
        ToolCallStatus.INTERRUPTED -> semantic.subtleText
    }
    val statusText = when {
        item.phase == ToolCallPhase.AWAITING_APPROVAL -> stringResource(R.string.tool_phase_approval)
        item.phase == ToolCallPhase.GUARDIAN_REVIEWING -> stringResource(R.string.tool_phase_guardian)
        item.status == ToolCallStatus.RUNNING -> stringResource(R.string.tool_status_running)
        item.status == ToolCallStatus.COMPLETED -> stringResource(R.string.tool_status_completed)
        item.status == ToolCallStatus.ERROR -> stringResource(R.string.tool_status_error)
        item.status == ToolCallStatus.DENIED -> stringResource(R.string.tool_status_denied)
        else -> stringResource(R.string.tool_status_interrupted)
    }

    Surface(
        shape = RoundedCornerShape(10.dp),
        color = cs.surfaceContainer,
        border = BorderStroke(1.dp, semantic.border),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clickable { expanded = !expanded }
                    .padding(horizontal = 11.dp, vertical = 9.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    modifier = Modifier.weight(1f),
                ) {
                    if (item.status == ToolCallStatus.RUNNING) {
                        CircularProgressIndicator(
                            modifier = Modifier.size(13.dp),
                            strokeWidth = 1.8.dp,
                            color = statusColor,
                        )
                    } else {
                        Box(
                            modifier = Modifier
                                .size(8.dp)
                                .clip(CircleShape)
                                .background(statusColor),
                        )
                    }
                    Icon(
                        imageVector = if (item.sensitive != null) Icons.Outlined.Lock else Icons.Outlined.Build,
                        contentDescription = null,
                        tint = semantic.subtleText,
                        modifier = Modifier.size(14.dp),
                    )
                    Text(
                        text = item.toolName,
                        style = MaterialTheme.typography.labelLarge.copy(fontFamily = FontFamily.Monospace),
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(statusText, style = MaterialTheme.typography.labelMedium, color = statusColor)
                    item.durationMs?.let { d ->
                        Text("${d}ms", style = MaterialTheme.typography.labelSmall, color = semantic.subtleText)
                    }
                    Icon(
                        imageVector = if (expanded) Icons.Outlined.ExpandLess else Icons.Outlined.ExpandMore,
                        contentDescription = null,
                        tint = semantic.subtleText,
                        modifier = Modifier.size(16.dp),
                    )
                }
            }

            if (expanded) {
                HorizontalDivider(color = semantic.border)
                Column(
                    modifier = Modifier.padding(10.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    if (item.argumentsJson.isNotBlank() && item.argumentsJson != "{}") {
                        Text(stringResource(R.string.tool_args_label), style = MaterialTheme.typography.labelMedium, color = semantic.subtleText)
                        Text(
                            text = item.argumentsJson.take(1500),
                            style = MaterialTheme.typography.labelSmall.copy(color = cs.onSurface),
                            modifier = Modifier
                                .fillMaxWidth()
                                .heightIn(max = 120.dp)
                                .clip(RoundedCornerShape(6.dp))
                                .background(semantic.codeBg)
                                .verticalScroll(rememberScrollState())
                                .padding(8.dp),
                        )
                    }

                    val meta = item.sensitive
                    if (meta != null) {
                        Surface(
                            shape = RoundedCornerShape(8.dp),
                            color = if (decryptError || meta.unreadable) semantic.dangerBg else cs.surfaceContainerHigh,
                            border = BorderStroke(1.dp, if (decryptError || meta.unreadable) semantic.danger.copy(alpha = 0.4f) else semantic.border),
                            modifier = Modifier
                                .fillMaxWidth()
                                .clickable(enabled = !meta.unreadable && !decryptError) { revealed = !revealed },
                        ) {
                            Column(modifier = Modifier.padding(10.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                    modifier = Modifier.fillMaxWidth(),
                                ) {
                                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                        Icon(Icons.Outlined.Lock, contentDescription = null, modifier = Modifier.size(14.dp), tint = semantic.subtleText)
                                        Text(
                                            text = if (meta.unreadable || decryptError) {
                                                stringResource(R.string.sensitive_unreadable)
                                            } else {
                                                stringResource(R.string.sensitive_masked_title, meta.placeholderLabel)
                                            },
                                            style = MaterialTheme.typography.labelLarge,
                                            color = if (meta.unreadable || decryptError) semantic.danger else cs.onSurface,
                                        )
                                    }
                                    if (!meta.unreadable && !decryptError) {
                                        Icon(
                                            imageVector = if (revealed) Icons.Outlined.VisibilityOff else Icons.Outlined.Visibility,
                                            contentDescription = null,
                                            modifier = Modifier.size(15.dp),
                                            tint = semantic.subtleText,
                                        )
                                    }
                                }
                                if (!meta.unreadable && !decryptError) {
                                    Text(
                                        text = stringResource(if (revealed) R.string.sensitive_hide_hint else R.string.sensitive_masked_hint),
                                        style = MaterialTheme.typography.bodySmall,
                                        color = semantic.subtleText,
                                    )
                                    if (revealed && decryptedText != null) {
                                        HorizontalDivider(color = semantic.border, modifier = Modifier.padding(vertical = 4.dp))
                                        Text(
                                            text = decryptedText!!.take(4096),
                                            style = MaterialTheme.typography.labelSmall.copy(color = cs.onSurface),
                                        )
                                    }
                                }
                            }
                        }
                    } else {
                        val out = item.outputText ?: item.outputPreview
                        if (!out.isNullOrBlank()) {
                            Text(stringResource(R.string.tool_output_label), style = MaterialTheme.typography.labelMedium, color = semantic.subtleText)
                            Text(
                                text = out.take(4096),
                                style = MaterialTheme.typography.labelSmall.copy(
                                    color = if (item.isError) semantic.danger else cs.onSurface,
                                ),
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .heightIn(max = 180.dp)
                                    .clip(RoundedCornerShape(6.dp))
                                    .background(semantic.codeBg)
                                    .verticalScroll(rememberScrollState())
                                    .padding(8.dp),
                            )
                            if (item.truncated) {
                                Text(stringResource(R.string.tool_truncated), style = MaterialTheme.typography.labelMedium, color = semantic.warning)
                            }
                        }
                    }

                    if (batch != null) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            if (batch.rolledBackAt == null) {
                                OutlinedButton(
                                    enabled = !undoBusy,
                                    onClick = { onTriggerUndoBatch(batch.id) },
                                ) {
                                    Icon(Icons.AutoMirrored.Outlined.Undo, contentDescription = null, modifier = Modifier.size(15.dp))
                                    Spacer(Modifier.width(6.dp))
                                    Text(stringResource(R.string.file_batch_undo_all))
                                }
                            } else {
                                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                                    Icon(Icons.Outlined.CheckCircle, contentDescription = null, tint = semantic.success, modifier = Modifier.size(15.dp))
                                    Text(stringResource(R.string.file_batch_undone), style = MaterialTheme.typography.labelMedium, color = semantic.success)
                                }
                            }
                            undoMsg?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = semantic.subtleText) }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun PlanProposalTimelineCard(item: ConversationItem.PlanProposal) {
    val semantic = LocalSokamiColors.current
    val cs = MaterialTheme.colorScheme
    Surface(
        shape = RoundedCornerShape(12.dp),
        color = cs.surfaceContainer,
        border = BorderStroke(1.dp, semantic.border),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Icon(Icons.Outlined.Description, contentDescription = null, modifier = Modifier.size(16.dp), tint = cs.primary)
                Text(item.title, style = MaterialTheme.typography.titleSmall, modifier = Modifier.weight(1f))
                Text(item.status.wireValue, style = MaterialTheme.typography.labelSmall, color = semantic.subtleText)
            }
            HorizontalDivider(color = semantic.border)
            MarkdownText(markdown = item.markdown)
            if (!item.feedback.isNullOrBlank()) {
                Text(item.feedback!!, style = MaterialTheme.typography.bodySmall, color = semantic.warning)
            }
        }
    }
}

@Composable
private fun ExecutorMessageCard(item: ConversationItem.ExecutorMessage) {
    val semantic = LocalSokamiColors.current
    Column(modifier = Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Text(item.executorName, style = MaterialTheme.typography.labelMedium, color = semantic.subtleText)
        if (!item.thinking.isNullOrBlank()) ThinkingAccordion(item.thinking!!)
        if (item.text.isNotBlank()) MarkdownText(item.text)
        if (!item.error.isNullOrBlank()) {
            Text(item.error!!, style = MaterialTheme.typography.bodySmall, color = semantic.danger)
        }
    }
}

@Composable
private fun ExecutorActivityCard(item: ConversationItem.ExecutorActivity) {
    val semantic = LocalSokamiColors.current
    val cs = MaterialTheme.colorScheme
    var expanded by remember(item.id) { mutableStateOf(item.diffs.isNotEmpty()) }
    Surface(
        shape = RoundedCornerShape(10.dp),
        color = cs.surfaceContainer,
        border = BorderStroke(1.dp, semantic.border),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clickable { expanded = !expanded }
                    .padding(10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    text = "${item.executorName} · ${item.title}",
                    style = MaterialTheme.typography.labelLarge,
                    modifier = Modifier.weight(1f),
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(item.status, style = MaterialTheme.typography.labelSmall, color = semantic.subtleText)
            }
            if (expanded && (!item.output.isNullOrBlank() || item.diffs.isNotEmpty())) {
                HorizontalDivider(color = semantic.border)
                Column(modifier = Modifier.padding(10.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    item.output?.takeIf { it.isNotBlank() }?.let { out ->
                        Text(
                            text = out.take(4096),
                            style = MaterialTheme.typography.labelSmall,
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(6.dp))
                                .background(semantic.codeBg)
                                .padding(8.dp),
                        )
                    }
                    for (diff in item.diffs) {
                        Text(diff.path, style = MaterialTheme.typography.labelSmall, fontWeight = FontWeight.SemiBold)
                        val body = diff.patch ?: buildString {
                            diff.oldText?.let { append("- ").append(it.take(800)).append('\n') }
                            diff.newText?.let { append("+ ").append(it.take(800)) }
                        }
                        if (body.isNotBlank()) {
                            Text(
                                text = body.take(2048),
                                style = MaterialTheme.typography.labelSmall.copy(fontFamily = FontFamily.Monospace),
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clip(RoundedCornerShape(8.dp))
                                    .background(semantic.codeBg)
                                    .horizontalScroll(rememberScrollState())
                                    .padding(8.dp),
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun UnknownItemCard(item: ConversationItem.UnknownItem) {
    val semantic = LocalSokamiColors.current
    Surface(
        shape = RoundedCornerShape(10.dp),
        color = MaterialTheme.colorScheme.surfaceContainer,
        border = BorderStroke(1.dp, semantic.border),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(modifier = Modifier.padding(10.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(stringResource(R.string.unknown_item_title, item.rawType), style = MaterialTheme.typography.labelLarge)
            Text(stringResource(R.string.unknown_item_hint), style = MaterialTheme.typography.bodySmall, color = semantic.subtleText)
        }
    }
}

@Composable
private fun TurnNoticeBanner(turn: Turn, isRemote: Boolean) {
    val semantic = LocalSokamiColors.current
    val text = when {
        turn.status == TurnStatus.INTERRUPTED && turn.interruptReason == InterruptReason.HOST_RESTARTED ->
            stringResource(if (isRemote) R.string.turn_interrupted_remote_restarted else R.string.turn_interrupted_bg)
        turn.status == TurnStatus.INTERRUPTED && turn.interruptReason == InterruptReason.HOST_SHUTDOWN ->
            stringResource(R.string.turn_interrupted_host)
        turn.status == TurnStatus.INTERRUPTED -> stringResource(R.string.turn_interrupted_user)
        else -> turn.error.orEmpty()
    }
    if (text.isBlank()) return
    val isFail = turn.status == TurnStatus.FAILED
    Surface(
        shape = RoundedCornerShape(8.dp),
        color = if (isFail) semantic.dangerBg else semantic.warningBg,
        border = BorderStroke(1.dp, (if (isFail) semantic.danger else semantic.warning).copy(alpha = 0.4f)),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Text(
            text = text,
            style = MaterialTheme.typography.bodySmall,
            color = if (isFail) semantic.danger else semantic.warning,
            modifier = Modifier.padding(horizontal = 10.dp, vertical = 7.dp),
        )
    }
}

@Composable
fun ApprovalPromptBar(
    approvals: List<PendingApproval>,
    clarifications: List<PendingClarification>,
    plans: List<PendingPlan>,
    enabled: Boolean,
    isRemote: Boolean = false,
    onRespondApproval: suspend (String, ApprovalDecision, String?) -> Result<Unit>,
    onRespondClarification: suspend (String, List<ClarificationAnswer>, Boolean) -> Result<Unit>,
    onRespondPlan: suspend (String, PlanDecision, String?) -> Result<Unit>,
) {
    if (approvals.isEmpty() && clarifications.isEmpty() && plans.isEmpty()) return
    val semantic = LocalSokamiColors.current
    val cs = MaterialTheme.colorScheme
    val scope = rememberCoroutineScope()
    val busyIds = remember { mutableStateMapOf<String, Boolean>() }
    val criticalArmedKeys = remember { mutableStateMapOf<String, Boolean>() }

    LaunchedEffect(approvals, clarifications, plans) {
        val activeIds = buildSet {
            approvals.forEach { add(it.id) }
            clarifications.forEach { add(it.id) }
            plans.forEach { add(it.id) }
        }
        busyIds.keys.retainAll(activeIds)
        val activeApprovalIds = approvals.mapTo(HashSet()) { it.id }
        criticalArmedKeys.keys.retainAll { key -> key.substringBefore('|') in activeApprovalIds }
    }

    fun dispatchApproval(id: String, decision: ApprovalDecision, choiceId: String?) {
        if (busyIds[id] == true) return
        busyIds[id] = true
        criticalArmedKeys.keys.removeAll { it.startsWith("$id|") }
        scope.launch {
            try {
                onRespondApproval(id, decision, choiceId)
            } finally {
                busyIds.remove(id)
            }
        }
    }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(max = 240.dp)
            .verticalScroll(rememberScrollState())
            .background(cs.surface)
            .padding(horizontal = 12.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        for (a in approvals) {
            key("apr_${a.id}") {
                val busy = busyIds[a.id] == true
                val riskColor = when (a.riskLevel) {
                    RiskLevel.CRITICAL, RiskLevel.HIGH -> semantic.danger
                    RiskLevel.MEDIUM -> semantic.warning
                    RiskLevel.LOW -> semantic.success
                }
                Surface(
                    shape = RoundedCornerShape(12.dp),
                    color = cs.surfaceContainerHigh,
                    border = BorderStroke(1.dp, riskColor.copy(alpha = 0.6f)),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            Icon(Icons.Outlined.Security, contentDescription = null, tint = riskColor, modifier = Modifier.size(16.dp))
                            Text(
                                text = a.externalAgentName?.let { "$it · ${a.toolName}" } ?: a.toolName,
                                style = MaterialTheme.typography.titleSmall,
                                modifier = Modifier.weight(1f),
                            )
                            val riskLabel = when (a.riskLevel) {
                                RiskLevel.LOW -> stringResource(R.string.risk_low)
                                RiskLevel.MEDIUM -> stringResource(R.string.risk_medium)
                                RiskLevel.HIGH -> stringResource(R.string.risk_high)
                                RiskLevel.CRITICAL -> stringResource(R.string.risk_critical)
                            }
                            Text(riskLabel, style = MaterialTheme.typography.labelSmall, color = riskColor)
                        }
                        if (a.summary.isNotBlank()) Text(a.summary, style = MaterialTheme.typography.bodySmall)
                        a.reason?.takeIf { it.isNotBlank() }?.let { reason ->
                            Text(reason, style = MaterialTheme.typography.bodySmall, color = semantic.subtleText)
                        }
                        if (!a.command.isNullOrBlank()) {
                            Text(
                                a.command!!,
                                style = MaterialTheme.typography.labelSmall,
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clip(RoundedCornerShape(6.dp))
                                    .background(semantic.codeBg)
                                    .padding(6.dp),
                            )
                        }
                        if (!a.domain.isNullOrBlank()) {
                            Text("domain: ${a.domain}", style = MaterialTheme.typography.labelSmall, color = semantic.subtleText)
                        }
                        if (!a.mcpServer.isNullOrBlank()) {
                            Text("MCP: ${a.mcpServer}", style = MaterialTheme.typography.labelSmall, color = semantic.subtleText)
                        }
                        if (a.paths.isNotEmpty()) {
                            Text(a.paths.joinToString("\n"), style = MaterialTheme.typography.labelSmall, color = semantic.subtleText)
                        }
                        if (!a.dangerousReason.isNullOrBlank()) {
                            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                                Icon(Icons.Outlined.WarningAmber, contentDescription = null, tint = semantic.danger, modifier = Modifier.size(14.dp))
                                Text(a.dangerousReason!!, style = MaterialTheme.typography.bodySmall, color = semantic.danger)
                            }
                        }
                        a.guardian?.let { g ->
                            Text(
                                text = "${stringResource(R.string.approval_guardian_label)}: ${g.outcome} — ${g.rationale}",
                                style = MaterialTheme.typography.bodySmall,
                                color = semantic.subtleText,
                            )
                        }

                        val isCritical = a.riskLevel == RiskLevel.CRITICAL
                        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            if (a.choices.isNotEmpty()) {
                                val visibleChoices = if (isRemote) {
                                    a.choices.filterNot { it.kind == "allow_always" }
                                } else {
                                    a.choices
                                }
                                for (ch in visibleChoices) {
                                    val mapped = when (ch.kind) {
                                        "allow_always" -> ApprovalDecision.ALLOW_ALWAYS
                                        "reject" -> ApprovalDecision.DENY
                                        else -> ApprovalDecision.ALLOW_ONCE
                                    }
                                    if (isCritical && mapped == ApprovalDecision.DENY) {
                                        Button(
                                            enabled = enabled && !busy,
                                            colors = ButtonDefaults.buttonColors(
                                                containerColor = semantic.danger,
                                                contentColor = cs.onError,
                                            ),
                                            onClick = { dispatchApproval(a.id, mapped, ch.id) },
                                        ) { Text(ch.label) }
                                    } else if (isCritical) {
                                        val armKey = "${a.id}|${ch.id}"
                                        val armed = criticalArmedKeys[armKey] == true
                                        OutlinedButton(
                                            enabled = enabled && !busy,
                                            border = BorderStroke(1.dp, semantic.danger.copy(alpha = 0.7f)),
                                            colors = ButtonDefaults.outlinedButtonColors(contentColor = semantic.danger),
                                            onClick = {
                                                if (armed) {
                                                    dispatchApproval(a.id, mapped, ch.id)
                                                } else {
                                                    criticalArmedKeys[armKey] = true
                                                }
                                            },
                                        ) {
                                            Text(if (armed) stringResource(R.string.approval_confirm_allow_once) else ch.label)
                                        }
                                    } else {
                                        FilledTonalButton(
                                            enabled = enabled && !busy,
                                            onClick = { dispatchApproval(a.id, mapped, ch.id) },
                                        ) { Text(ch.label) }
                                    }
                                }
                            } else if (isCritical) {
                                val armKey = "${a.id}|once"
                                val armed = criticalArmedKeys[armKey] == true
                                Button(
                                    enabled = enabled && !busy,
                                    colors = ButtonDefaults.buttonColors(
                                        containerColor = semantic.danger,
                                        contentColor = cs.onError,
                                    ),
                                    onClick = { dispatchApproval(a.id, ApprovalDecision.DENY, null) },
                                ) { Text(stringResource(R.string.approval_deny)) }
                                OutlinedButton(
                                    enabled = enabled && !busy,
                                    border = BorderStroke(1.dp, semantic.danger.copy(alpha = 0.7f)),
                                    colors = ButtonDefaults.outlinedButtonColors(contentColor = semantic.danger),
                                    onClick = {
                                        if (armed) {
                                            dispatchApproval(a.id, ApprovalDecision.ALLOW_ONCE, null)
                                        } else {
                                            criticalArmedKeys[armKey] = true
                                        }
                                    },
                                ) {
                                    Text(
                                        stringResource(
                                            if (armed) R.string.approval_confirm_allow_once else R.string.approval_allow_once,
                                        ),
                                    )
                                }
                            } else {
                                Button(
                                    enabled = enabled && !busy,
                                    onClick = { dispatchApproval(a.id, ApprovalDecision.ALLOW_ONCE, null) },
                                ) { Text(stringResource(R.string.approval_allow_once)) }
                                FilledTonalButton(
                                    enabled = enabled && !busy,
                                    onClick = { dispatchApproval(a.id, ApprovalDecision.ALLOW_SESSION, null) },
                                ) { Text(stringResource(R.string.approval_allow_session)) }
                                if (!isRemote && a.canAlwaysAllow) {
                                    OutlinedButton(
                                        enabled = enabled && !busy,
                                        onClick = { dispatchApproval(a.id, ApprovalDecision.ALLOW_ALWAYS, null) },
                                    ) { Text(stringResource(R.string.approval_allow_always)) }
                                }
                                TextButton(
                                    enabled = enabled && !busy,
                                    colors = ButtonDefaults.textButtonColors(contentColor = semantic.danger),
                                    onClick = { dispatchApproval(a.id, ApprovalDecision.DENY, null) },
                                ) { Text(stringResource(R.string.approval_deny)) }
                            }
                        }
                    }
                }
            }
        }

        for (c in clarifications) {
            key("clr_${c.id}") {
                ClarificationCard(
                    clar = c,
                    enabled = enabled && busyIds[c.id] != true,
                    onSubmit = { answers, skipAll ->
                        if (busyIds[c.id] == true) return@ClarificationCard
                        busyIds[c.id] = true
                        scope.launch {
                            try {
                                onRespondClarification(c.id, answers, skipAll)
                            } finally {
                                busyIds.remove(c.id)
                            }
                        }
                    },
                )
            }
        }

        for (p in plans) {
            key("pln_${p.id}") {
                PlanReviewCard(
                    plan = p,
                    enabled = enabled && busyIds[p.id] != true,
                    onDecide = { decision, fb ->
                        if (busyIds[p.id] == true) return@PlanReviewCard
                        busyIds[p.id] = true
                        scope.launch {
                            try {
                                onRespondPlan(p.id, decision, fb)
                            } finally {
                                busyIds.remove(p.id)
                            }
                        }
                    },
                )
            }
        }
    }
}

@Composable
private fun ClarificationCard(
    clar: PendingClarification,
    enabled: Boolean,
    onSubmit: (List<ClarificationAnswer>, Boolean) -> Unit,
) {
    val semantic = LocalSokamiColors.current
    val cs = MaterialTheme.colorScheme
    val selected = remember(clar.id) { mutableStateMapOf<String, Set<String>>() }
    val custom = remember(clar.id) { mutableStateMapOf<String, String>() }
    var validationError by remember(clar.id) { mutableStateOf(false) }

    Surface(
        shape = RoundedCornerShape(12.dp),
        color = cs.surfaceContainerHigh,
        border = BorderStroke(1.dp, cs.outline),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Icon(Icons.AutoMirrored.Outlined.HelpOutline, contentDescription = null, modifier = Modifier.size(16.dp))
                Text(stringResource(R.string.clarification_title), style = MaterialTheme.typography.titleSmall)
            }
            for (q in clar.questions) {
                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text(
                        text = if (q.required) "${q.title} *" else q.title,
                        style = MaterialTheme.typography.bodyMedium,
                        fontWeight = FontWeight.Medium,
                    )
                    q.description?.takeIf { it.isNotBlank() }?.let {
                        Text(it, style = MaterialTheme.typography.bodySmall, color = semantic.subtleText)
                    }
                    val curSet = selected[q.id].orEmpty()
                    for (opt in q.options) {
                        val isPicked = opt.value in curSet
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            modifier = Modifier
                                .fillMaxWidth()
                                .clickable(enabled = enabled) {
                                    validationError = false
                                    selected[q.id] = if (q.multiple) {
                                        if (isPicked) curSet - opt.value else curSet + opt.value
                                    } else if (!q.required && isPicked) {
                                        emptySet()
                                    } else {
                                        setOf(opt.value)
                                    }
                                },
                        ) {
                            if (q.multiple) {
                                Checkbox(checked = isPicked, onCheckedChange = null)
                            } else {
                                RadioButton(selected = isPicked, onClick = null)
                            }
                            Column(modifier = Modifier.weight(1f).padding(vertical = 2.dp)) {
                                Text(opt.label, style = MaterialTheme.typography.bodySmall)
                                opt.description?.takeIf { it.isNotBlank() }?.let { desc ->
                                    Text(desc, style = MaterialTheme.typography.labelSmall, color = semantic.subtleText)
                                }
                            }
                        }
                    }
                    if (q.allowCustom || q.options.isEmpty()) {
                        OutlinedTextField(
                            value = custom[q.id].orEmpty(),
                            onValueChange = {
                                validationError = false
                                custom[q.id] = it
                            },
                            enabled = enabled,
                            placeholder = { Text(stringResource(R.string.clarification_custom_hint), style = MaterialTheme.typography.bodySmall) },
                            modifier = Modifier.fillMaxWidth(),
                            singleLine = true,
                        )
                    }
                }
            }
            if (validationError) {
                Text(stringResource(R.string.clarification_required_err), style = MaterialTheme.typography.bodySmall, color = semantic.danger)
            }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Button(
                    enabled = enabled,
                    onClick = {
                        val missing = clar.questions.any { q ->
                            q.required && selected[q.id].orEmpty().isEmpty() && custom[q.id].orEmpty().isBlank()
                        }
                        if (missing) {
                            validationError = true
                            return@Button
                        }
                        val answers = clar.questions.map { q ->
                            val sel = selected[q.id].orEmpty().toList()
                            val ct = custom[q.id]?.trim()?.takeIf { it.isNotEmpty() }
                            ClarificationAnswer(q.id, sel, ct, skipped = sel.isEmpty() && ct == null)
                        }
                        onSubmit(answers, false)
                    },
                ) { Text(stringResource(R.string.clarification_submit)) }
                TextButton(enabled = enabled, onClick = { onSubmit(emptyList(), true) }) {
                    Text(stringResource(R.string.clarification_skip_all))
                }
            }
        }
    }
}

@Composable
private fun PlanReviewCard(
    plan: PendingPlan,
    enabled: Boolean,
    onDecide: (PlanDecision, String?) -> Unit,
) {
    val semantic = LocalSokamiColors.current
    val cs = MaterialTheme.colorScheme
    var feedback by remember(plan.id) { mutableStateOf("") }
    var fbRequiredErr by remember(plan.id) { mutableStateOf(false) }

    Surface(
        shape = RoundedCornerShape(12.dp),
        color = cs.surfaceContainerHigh,
        border = BorderStroke(1.dp, cs.primary.copy(alpha = 0.5f)),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text("${stringResource(R.string.plan_title_prefix)}: ${plan.title}", style = MaterialTheme.typography.titleSmall)
            Box(modifier = Modifier.heightIn(max = 140.dp).verticalScroll(rememberScrollState())) {
                MarkdownText(plan.markdown)
            }
            OutlinedTextField(
                value = feedback,
                onValueChange = {
                    feedback = it
                    fbRequiredErr = false
                },
                enabled = enabled,
                placeholder = { Text(stringResource(R.string.plan_feedback_hint), style = MaterialTheme.typography.bodySmall) },
                modifier = Modifier.fillMaxWidth(),
                maxLines = 3,
            )
            if (fbRequiredErr) {
                Text(stringResource(R.string.plan_feedback_required), style = MaterialTheme.typography.bodySmall, color = semantic.danger)
            }
            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Button(enabled = enabled, onClick = { onDecide(PlanDecision.EXECUTE_KEEP_CONTEXT, null) }) {
                    Text(stringResource(R.string.plan_approve_keep))
                }
                FilledTonalButton(enabled = enabled, onClick = { onDecide(PlanDecision.EXECUTE_CLEAR_CONTEXT, null) }) {
                    Text(stringResource(R.string.plan_approve_clear))
                }
                OutlinedButton(
                    enabled = enabled,
                    onClick = {
                        if (feedback.isBlank()) {
                            fbRequiredErr = true
                        } else {
                            onDecide(PlanDecision.REVISE, feedback.trim())
                        }
                    },
                ) { Text(stringResource(R.string.plan_revise)) }
            }
        }
    }
}

@Composable
private fun TodoItemsColumn(
    todos: List<TodoItem>,
    explanation: String?,
    running: Boolean,
) {
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 12.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        if (!explanation.isNullOrBlank()) {
            Text(
                text = explanation,
                style = MaterialTheme.typography.bodySmall,
                color = semantic.subtleText,
            )
        }
        todos.forEach { entry ->
            val activeRunning = entry.status == TodoStatus.IN_PROGRESS && running
            val activePaused = entry.status == TodoStatus.IN_PROGRESS && !running
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                modifier = Modifier.fillMaxWidth(),
            ) {
                when {
                    entry.status == TodoStatus.COMPLETED -> Icon(
                        imageVector = Icons.Outlined.CheckCircle,
                        contentDescription = null,
                        tint = semantic.success,
                        modifier = Modifier.size(15.dp),
                    )
                    activeRunning -> CircularProgressIndicator(
                        modifier = Modifier.size(14.dp),
                        strokeWidth = 2.dp,
                    )
                    activePaused -> Icon(
                        imageVector = Icons.Outlined.Pending,
                        contentDescription = null,
                        tint = semantic.warning,
                        modifier = Modifier.size(15.dp),
                    )
                    else -> Icon(
                        imageVector = Icons.Outlined.RadioButtonUnchecked,
                        contentDescription = null,
                        tint = semantic.subtleText,
                        modifier = Modifier.size(15.dp),
                    )
                }
                Text(
                    text = entry.content,
                    style = MaterialTheme.typography.bodySmall,
                    color = if (entry.status == TodoStatus.COMPLETED) semantic.subtleText else cs.onSurface,
                    textDecoration = if (entry.status == TodoStatus.COMPLETED) TextDecoration.LineThrough else TextDecoration.None,
                    modifier = Modifier.weight(1f),
                )
                if (activePaused) {
                    Text(
                        text = stringResource(R.string.todo_paused),
                        style = MaterialTheme.typography.labelSmall,
                        color = semantic.warning,
                    )
                }
            }
        }
    }
}

/** Compact collapsible live task checklist bar mounted directly above [ComposerBar]. */
@Composable
fun TodoDockStrip(
    todoState: SessionTodoState?,
    isRunning: Boolean,
    sessionKey: String,
    modifier: Modifier = Modifier,
) {
    if (todoState == null || todoState.todos.isEmpty()) return
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current
    val total = todoState.todos.size
    val done = todoState.todos.count { it.status == TodoStatus.COMPLETED }
    val active = todoState.todos.count { it.status == TodoStatus.IN_PROGRESS }
    val allDone = done == total
    val focus = todoState.todos.firstOrNull { it.status == TodoStatus.IN_PROGRESS }?.content
        ?: todoState.todos.firstOrNull { it.status == TodoStatus.PENDING }?.content
        ?: todoState.todos.lastOrNull()?.content
    val extra = (active - 1).coerceAtLeast(0)
    var manualOpen by remember(sessionKey) { mutableStateOf<Boolean?>(null) }
    val expanded = manualOpen ?: (isRunning && !allDone)

    Surface(
        shape = RoundedCornerShape(12.dp),
        color = cs.surfaceContainerLow,
        border = BorderStroke(1.dp, semantic.border),
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 12.dp, vertical = 4.dp),
    ) {
        Column {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clickable { manualOpen = !expanded }
                    .padding(horizontal = 12.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                when {
                    isRunning && active > 0 -> CircularProgressIndicator(
                        modifier = Modifier.size(14.dp),
                        strokeWidth = 2.dp,
                    )
                    allDone -> Icon(
                        imageVector = Icons.Outlined.CheckCircle,
                        contentDescription = null,
                        tint = semantic.success,
                        modifier = Modifier.size(16.dp),
                    )
                    else -> Icon(
                        imageVector = Icons.Outlined.Checklist,
                        contentDescription = null,
                        tint = semantic.subtleText,
                        modifier = Modifier.size(16.dp),
                    )
                }
                Text(
                    text = stringResource(R.string.todo_title),
                    style = MaterialTheme.typography.labelMedium,
                    fontWeight = FontWeight.Medium,
                    color = cs.onSurface,
                )
                Text(
                    text = "$done/$total",
                    style = MaterialTheme.typography.labelSmall,
                    fontFamily = FontFamily.Monospace,
                    color = semantic.subtleText,
                )
                if (!expanded && !focus.isNullOrBlank()) {
                    Text(
                        text = "· $focus",
                        style = MaterialTheme.typography.bodySmall,
                        color = semantic.subtleText,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f),
                    )
                } else {
                    Spacer(Modifier.weight(1f))
                }
                if (!expanded && extra > 0) {
                    Text(
                        text = "+$extra",
                        style = MaterialTheme.typography.labelSmall,
                        fontFamily = FontFamily.Monospace,
                        color = cs.onSurface,
                    )
                }
                Icon(
                    imageVector = if (expanded) Icons.Outlined.ExpandLess else Icons.Outlined.ExpandMore,
                    contentDescription = null,
                    tint = semantic.subtleText,
                    modifier = Modifier.size(16.dp),
                )
            }
            if (expanded) {
                HorizontalDivider(color = semantic.border)
                Box(modifier = Modifier.heightIn(max = 176.dp).verticalScroll(rememberScrollState())) {
                    TodoItemsColumn(
                        todos = todoState.todos,
                        explanation = todoState.explanation,
                        running = isRunning,
                    )
                }
            }
        }
    }
}

@Composable
fun ComposerBar(
    text: String,
    onTextChange: (String) -> Unit,
    isRunning: Boolean,
    isConnected: Boolean,
    isReadOnly: Boolean,
    isRemote: Boolean = false,
    isSending: Boolean = false,
    isStopping: Boolean = false,
    queuedCount: Int = 0,
    permissionMode: PermissionMode,
    onChangeMode: (PermissionMode) -> Unit,
    onSend: (QueueMode?) -> Unit,
    onStop: () -> Unit,
) {
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current
    var modeMenuOpen by remember { mutableStateOf(false) }
    var confirmFullAccessOpen by remember { mutableStateOf(false) }

    if (confirmFullAccessOpen) {
        AlertDialog(
            onDismissRequest = { confirmFullAccessOpen = false },
            title = { Text(stringResource(R.string.mode_full_access_confirm_title)) },
            text = { Text(stringResource(R.string.mode_full_access_confirm_body)) },
            confirmButton = {
                Button(
                    colors = ButtonDefaults.buttonColors(
                        containerColor = semantic.danger,
                        contentColor = cs.onError,
                    ),
                    onClick = {
                        confirmFullAccessOpen = false
                        onChangeMode(PermissionMode.FULL_ACCESS)
                    },
                ) { Text(stringResource(R.string.mode_full_access_confirm_btn)) }
            },
            dismissButton = {
                TextButton(onClick = { confirmFullAccessOpen = false }) {
                    Text(stringResource(R.string.action_cancel))
                }
            },
        )
    }

    Surface(
        color = cs.surface,
        tonalElevation = 1.dp,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column {
            HorizontalDivider(color = semantic.border)
            if (isReadOnly) {
                Text(
                    text = stringResource(R.string.composer_readonly_banner),
                    style = MaterialTheme.typography.bodySmall,
                    color = semantic.danger,
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(semantic.dangerBg)
                        .padding(horizontal = 14.dp, vertical = 8.dp),
                )
            }
            Column(
                modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                OutlinedTextField(
                    value = text,
                    onValueChange = onTextChange,
                    enabled = isConnected && !isReadOnly,
                    placeholder = {
                        Text(
                            stringResource(if (isRunning) R.string.composer_placeholder_running else R.string.composer_placeholder),
                            style = MaterialTheme.typography.bodyMedium,
                            color = semantic.subtleText,
                        )
                    },
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(14.dp),
                    minLines = 1,
                    maxLines = 5,
                )
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Box {
                        Surface(
                            shape = RoundedCornerShape(8.dp),
                            color = cs.surfaceContainerHigh,
                            border = BorderStroke(1.dp, semantic.border),
                            modifier = Modifier.clickable(enabled = isConnected && !isReadOnly) { modeMenuOpen = true },
                        ) {
                            Row(
                                modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(4.dp),
                            ) {
                                Text(permissionModeLabel(permissionMode), style = MaterialTheme.typography.labelMedium)
                                Icon(Icons.Outlined.ExpandMore, contentDescription = null, modifier = Modifier.size(14.dp))
                            }
                        }
                        DropdownMenu(expanded = modeMenuOpen, onDismissRequest = { modeMenuOpen = false }) {
                            for (m in PermissionMode.entries) {
                                if (isRemote && m == PermissionMode.FULL_ACCESS && permissionMode != PermissionMode.FULL_ACCESS) {
                                    continue
                                }
                                val itemEnabled = !(isRemote && m == PermissionMode.FULL_ACCESS)
                                DropdownMenuItem(
                                    enabled = itemEnabled,
                                    text = { Text(permissionModeLabel(m)) },
                                    onClick = {
                                        modeMenuOpen = false
                                        if (m == PermissionMode.FULL_ACCESS && !isRemote && permissionMode != PermissionMode.FULL_ACCESS) {
                                            confirmFullAccessOpen = true
                                        } else if (m != permissionMode) {
                                            onChangeMode(m)
                                        }
                                    },
                                )
                            }
                        }
                    }

                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                        if (queuedCount > 0) {
                            Surface(
                                shape = RoundedCornerShape(6.dp),
                                color = cs.surfaceContainerHigh,
                                border = BorderStroke(1.dp, semantic.border),
                            ) {
                                Text(
                                    text = stringResource(R.string.composer_queued_badge, queuedCount),
                                    style = MaterialTheme.typography.labelSmall,
                                    color = semantic.subtleText,
                                    modifier = Modifier.padding(horizontal = 6.dp, vertical = 3.dp),
                                )
                            }
                        }
                        val canSend = isConnected && !isReadOnly && !isSending && text.isNotBlank()
                        if (isRunning) {
                            OutlinedButton(
                                enabled = canSend,
                                onClick = { if (!isSending) onSend(QueueMode.STEER) },
                                contentPadding = PaddingValues(horizontal = 10.dp, vertical = 4.dp),
                            ) { Text(stringResource(R.string.composer_steer), style = MaterialTheme.typography.labelMedium) }
                            OutlinedButton(
                                enabled = canSend,
                                onClick = { if (!isSending) onSend(QueueMode.QUEUE) },
                                contentPadding = PaddingValues(horizontal = 10.dp, vertical = 4.dp),
                            ) { Text(stringResource(R.string.composer_queue), style = MaterialTheme.typography.labelMedium) }
                            IconButton(
                                enabled = isConnected && !isStopping,
                                onClick = { if (!isStopping) onStop() },
                                colors = IconButtonDefaults.iconButtonColors(
                                    containerColor = semantic.danger,
                                    contentColor = cs.onError,
                                    disabledContainerColor = cs.surfaceContainerHighest,
                                    disabledContentColor = semantic.subtleText,
                                ),
                                modifier = Modifier.size(40.dp),
                            ) {
                                Icon(Icons.Outlined.Stop, contentDescription = stringResource(R.string.composer_stop), modifier = Modifier.size(18.dp))
                            }
                        } else {
                            IconButton(
                                enabled = canSend,
                                onClick = { if (!isSending) onSend(null) },
                                colors = IconButtonDefaults.iconButtonColors(
                                    containerColor = cs.primary,
                                    contentColor = cs.onPrimary,
                                    disabledContainerColor = cs.surfaceContainerHighest,
                                    disabledContentColor = semantic.subtleText,
                                ),
                                modifier = Modifier.size(36.dp),
                            ) {
                                Icon(
                                    Icons.AutoMirrored.Outlined.Send,
                                    contentDescription = stringResource(R.string.composer_send),
                                    modifier = Modifier.size(18.dp),
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
fun permissionModeLabel(mode: PermissionMode): String = when (mode) {
    PermissionMode.PLAN -> stringResource(R.string.mode_plan)
    PermissionMode.ASK -> stringResource(R.string.mode_ask)
    PermissionMode.WORKSPACE_AUTO -> stringResource(R.string.mode_workspace_auto)
    PermissionMode.AUTO_REVIEW -> stringResource(R.string.mode_auto_review)
    PermissionMode.FULL_ACCESS -> stringResource(R.string.mode_full_access)
}
