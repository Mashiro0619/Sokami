package com.mashiro.sokami.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.Send
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.Computer
import androidx.compose.material.icons.outlined.DeleteOutline
import androidx.compose.material.icons.outlined.Download
import androidx.compose.material.icons.outlined.ExpandMore
import androidx.compose.material.icons.outlined.Groups
import androidx.compose.material.icons.outlined.PhoneAndroid
import androidx.compose.material.icons.outlined.Search
import androidx.compose.material.icons.outlined.Settings
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalDrawerSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.SegmentedButton
import androidx.compose.material3.SegmentedButtonDefaults
import androidx.compose.material3.SingleChoiceSegmentedButtonRow
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import com.mashiro.sokami.core.BackendKind
import com.mashiro.sokami.core.BackendUiState
import com.mashiro.sokami.core.ConnectionPhase
import com.mashiro.sokami.core.ModelConfig
import com.mashiro.sokami.core.ProjectSummary
import com.mashiro.sokami.core.ReasoningLevel
import com.mashiro.sokami.core.SessionSummary
import com.mashiro.sokami.core.SwarmSnapshot
import com.mashiro.sokami.core.SwarmTaskStatus
import com.mashiro.sokami.core.TurnStatus
import kotlinx.coroutines.launch

@Composable
fun SessionDrawerContent(
    activeBackend: BackendKind,
    onSwitchBackend: (BackendKind) -> Unit,
    uiState: BackendUiState,
    filteredSessions: List<SessionSummary>,
    searchQuery: String,
    onSearchChange: (String) -> Unit,
    onNewSession: () -> Unit,
    onSelectSession: (String) -> Unit,
    onDeleteSession: (SessionSummary) -> Unit,
    onExportMarkdown: () -> Unit,
    onOpenSettings: () -> Unit,
) {
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current
    var deleteTarget by remember { mutableStateOf<SessionSummary?>(null) }

    ModalDrawerSheet(
        drawerContainerColor = cs.surface,
        modifier = Modifier.width(304.dp),
    ) {
        Column(modifier = Modifier.fillMaxHeight()) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp, vertical = 14.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(painterResource(R.drawable.ic_sokami_glyph), contentDescription = null, modifier = Modifier.size(width = 24.dp, height = 12.dp))
                Text(stringResource(R.string.app_name), style = MaterialTheme.typography.titleLarge)
            }

            // Dual-backend seamless switcher: Local (Phone) <-> Remote (Desktop Host)
            SingleChoiceSegmentedButtonRow(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 12.dp),
            ) {
                SegmentedButton(
                    selected = activeBackend == BackendKind.LOCAL,
                    onClick = { onSwitchBackend(BackendKind.LOCAL) },
                    shape = SegmentedButtonDefaults.itemShape(index = 0, count = 2),
                    icon = { Icon(Icons.Outlined.PhoneAndroid, contentDescription = null, modifier = Modifier.size(16.dp)) },
                ) {
                    Text(stringResource(R.string.backend_local), maxLines = 1)
                }
                SegmentedButton(
                    selected = activeBackend == BackendKind.REMOTE,
                    onClick = { onSwitchBackend(BackendKind.REMOTE) },
                    shape = SegmentedButtonDefaults.itemShape(index = 1, count = 2),
                    icon = { Icon(Icons.Outlined.Computer, contentDescription = null, modifier = Modifier.size(16.dp)) },
                ) {
                    Text(stringResource(R.string.backend_remote), maxLines = 1)
                }
            }

            if (activeBackend == BackendKind.REMOTE) {
                val conn = uiState.connection
                val dotColor = when (conn?.phase) {
                    ConnectionPhase.CONNECTED -> semantic.success
                    ConnectionPhase.CONNECTING, ConnectionPhase.RECONNECTING -> semantic.warning
                    else -> semantic.subtleText
                }
                val label = when (conn?.phase) {
                    ConnectionPhase.CONNECTED -> conn.serverOrigin ?: stringResource(R.string.conn_connected)
                    ConnectionPhase.CONNECTING -> stringResource(R.string.conn_connecting)
                    ConnectionPhase.RECONNECTING -> stringResource(R.string.conn_reconnecting, conn.retryInSeconds)
                    else -> stringResource(R.string.conn_disconnected)
                }
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Box(modifier = Modifier.size(7.dp).clip(CircleShape).background(dotColor))
                    Text(label, style = MaterialTheme.typography.bodySmall, color = semantic.subtleText, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            } else {
                Text(
                    text = stringResource(R.string.backend_local_desc),
                    style = MaterialTheme.typography.bodySmall,
                    color = semantic.subtleText,
                    modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
                )
            }

            Column(
                modifier = Modifier.padding(horizontal = 12.dp, vertical = 4.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                val canCreate = uiState.ready && uiState.allModels().isNotEmpty()
                Button(
                    onClick = onNewSession,
                    enabled = canCreate,
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(10.dp),
                ) {
                    Icon(Icons.Outlined.Add, contentDescription = null, modifier = Modifier.size(16.dp))
                    Spacer(Modifier.width(6.dp))
                    Text(stringResource(R.string.drawer_new_session))
                }
                OutlinedTextField(
                    value = searchQuery,
                    onValueChange = onSearchChange,
                    singleLine = true,
                    placeholder = { Text(stringResource(R.string.drawer_search_hint), style = MaterialTheme.typography.bodySmall) },
                    leadingIcon = { Icon(Icons.Outlined.Search, contentDescription = null, modifier = Modifier.size(16.dp)) },
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(10.dp),
                )
            }

            Spacer(Modifier.height(4.dp))
            HorizontalDivider(color = semantic.border)

            if (filteredSessions.isEmpty()) {
                Box(modifier = Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.Center) {
                    Text(stringResource(R.string.drawer_empty_sessions), style = MaterialTheme.typography.bodySmall, color = semantic.subtleText)
                }
            } else {
                LazyColumn(
                    modifier = Modifier.weight(1f).fillMaxWidth(),
                    contentPadding = PaddingValues(8.dp),
                    verticalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    items(filteredSessions, key = { it.id }) { session ->
                        val selected = session.id == uiState.activeSessionId
                        val running = session.lastTurn?.status == TurnStatus.RUNNING
                        val pending = uiState.pendingCountFor(session.id)
                        val title = session.title.ifBlank { stringResource(R.string.drawer_untitled) }
                        Surface(
                            shape = RoundedCornerShape(10.dp),
                            color = if (selected) cs.surfaceContainerHighest else cs.surface,
                            modifier = Modifier
                                .fillMaxWidth()
                                .clickable { onSelectSession(session.id) },
                        ) {
                            Row(
                                modifier = Modifier.padding(start = 10.dp, end = 4.dp, top = 8.dp, bottom = 8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                if (running) {
                                    CircularProgressIndicator(modifier = Modifier.size(13.dp), strokeWidth = 1.6.dp)
                                }
                                Text(
                                    text = title,
                                    style = MaterialTheme.typography.bodyMedium,
                                    fontWeight = if (selected) FontWeight.Medium else FontWeight.Normal,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.weight(1f),
                                )
                                if (pending > 0) {
                                    Surface(shape = CircleShape, color = semantic.warning) {
                                        Text(
                                            text = pending.toString(),
                                            style = MaterialTheme.typography.labelSmall,
                                            color = cs.onPrimary,
                                            modifier = Modifier.padding(horizontal = 6.dp, vertical = 1.dp),
                                        )
                                    }
                                }
                                IconButton(
                                    onClick = { deleteTarget = session },
                                    modifier = Modifier.size(36.dp),
                                ) {
                                    Icon(
                                        Icons.Outlined.DeleteOutline,
                                        contentDescription = stringResource(R.string.action_delete),
                                        tint = semantic.subtleText,
                                        modifier = Modifier.size(16.dp),
                                    )
                                }
                            }
                        }
                    }
                }
            }

            HorizontalDivider(color = semantic.border)
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 8.dp, vertical = 6.dp),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                TextButton(onClick = onOpenSettings) {
                    Icon(Icons.Outlined.Settings, contentDescription = null, modifier = Modifier.size(17.dp))
                    Spacer(Modifier.width(6.dp))
                    Text(stringResource(R.string.drawer_settings))
                }
                if (uiState.content != null) {
                    IconButton(onClick = onExportMarkdown) {
                        Icon(
                            Icons.Outlined.Download,
                            contentDescription = stringResource(R.string.drawer_export_md),
                            modifier = Modifier.size(18.dp),
                        )
                    }
                }
            }
        }
    }

    deleteTarget?.let { target ->
        val displayTitle = target.title.ifBlank { stringResource(R.string.drawer_untitled) }
        AlertDialog(
            onDismissRequest = { deleteTarget = null },
            title = { Text(stringResource(R.string.drawer_delete_title)) },
            text = { Text(stringResource(R.string.drawer_delete_body, displayTitle)) },
            confirmButton = {
                TextButton(
                    colors = ButtonDefaults.textButtonColors(contentColor = semantic.danger),
                    onClick = {
                        deleteTarget = null
                        onDeleteSession(target)
                    },
                ) { Text(stringResource(R.string.action_delete)) }
            },
            dismissButton = {
                TextButton(onClick = { deleteTarget = null }) {
                    Text(stringResource(R.string.action_cancel))
                }
            },
        )
    }
}

@Composable
fun NewSessionDialog(
    projects: List<ProjectSummary>,
    models: List<Pair<ModelConfig, String>>,
    onDismiss: () -> Unit,
    onCreate: (projectId: String?, modelId: String, reasoning: ReasoningLevel) -> Unit,
) {
    val first = models.firstOrNull()?.first
    var selectedProjectId by remember { mutableStateOf<String?>(null) }
    var selectedModelId by remember { mutableStateOf(first?.id.orEmpty()) }
    LaunchedEffect(models) {
        if (models.none { it.first.id == selectedModelId }) {
            selectedModelId = models.firstOrNull()?.first?.id.orEmpty()
        }
    }
    val selectedModel = models.firstOrNull { it.first.id == selectedModelId }?.first ?: first
    var selectedReasoning by remember(selectedModel?.id) {
        mutableStateOf(ReasoningLevel.pickDefault(selectedModel?.reasoningLevels.orEmpty()))
    }
    LaunchedEffect(selectedModel?.reasoningLevels) {
        val supported = selectedModel?.reasoningLevels.orEmpty()
        if (selectedReasoning != ReasoningLevel.OFF && selectedReasoning !in supported) {
            selectedReasoning = ReasoningLevel.pickDefault(supported)
        }
    }
    var projectMenu by remember { mutableStateOf(false) }
    var modelMenu by remember { mutableStateOf(false) }
    var reasoningMenu by remember { mutableStateOf(false) }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.new_session_title)) },
        text = {
            Column(
                modifier = Modifier.verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                if (projects.isNotEmpty()) {
                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text(stringResource(R.string.new_session_project), style = MaterialTheme.typography.labelLarge)
                        Box {
                            OutlinedButton(onClick = { projectMenu = true }, modifier = Modifier.fillMaxWidth()) {
                                val label = projects.firstOrNull { it.id == selectedProjectId }?.name
                                    ?: stringResource(R.string.new_session_no_project)
                                Text(label, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                                Icon(Icons.Outlined.ExpandMore, contentDescription = null, modifier = Modifier.size(16.dp))
                            }
                            DropdownMenu(expanded = projectMenu, onDismissRequest = { projectMenu = false }) {
                                DropdownMenuItem(
                                    text = { Text(stringResource(R.string.new_session_no_project)) },
                                    onClick = { selectedProjectId = null; projectMenu = false },
                                )
                                for (p in projects) {
                                    DropdownMenuItem(
                                        text = { Text(p.name) },
                                        onClick = { selectedProjectId = p.id; projectMenu = false },
                                    )
                                }
                            }
                        }
                    }
                }

                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text(stringResource(R.string.new_session_model), style = MaterialTheme.typography.labelLarge)
                    Box {
                        OutlinedButton(
                            onClick = { modelMenu = true },
                            enabled = models.isNotEmpty(),
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            val label = selectedModel?.let { m ->
                                val pname = models.firstOrNull { it.first.id == m.id }?.second.orEmpty()
                                "${m.name} ($pname)"
                            } ?: stringResource(R.string.new_session_no_models)
                            Text(label, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                            Icon(Icons.Outlined.ExpandMore, contentDescription = null, modifier = Modifier.size(16.dp))
                        }
                        DropdownMenu(expanded = modelMenu, onDismissRequest = { modelMenu = false }) {
                            for ((m, pname) in models) {
                                DropdownMenuItem(
                                    text = { Text("${m.name} · $pname") },
                                    onClick = {
                                        selectedModelId = m.id
                                        selectedReasoning = ReasoningLevel.pickDefault(m.reasoningLevels)
                                        modelMenu = false
                                    },
                                )
                            }
                        }
                    }
                }

                val levels = selectedModel?.reasoningLevels.orEmpty()
                if (levels.isNotEmpty()) {
                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text(stringResource(R.string.new_session_reasoning), style = MaterialTheme.typography.labelLarge)
                        Box {
                            OutlinedButton(onClick = { reasoningMenu = true }, modifier = Modifier.fillMaxWidth()) {
                                Text(selectedReasoning.wireValue, modifier = Modifier.weight(1f))
                                Icon(Icons.Outlined.ExpandMore, contentDescription = null, modifier = Modifier.size(16.dp))
                            }
                            DropdownMenu(expanded = reasoningMenu, onDismissRequest = { reasoningMenu = false }) {
                                DropdownMenuItem(
                                    text = { Text("off") },
                                    onClick = { selectedReasoning = ReasoningLevel.OFF; reasoningMenu = false },
                                )
                                for (lvl in levels) {
                                    DropdownMenuItem(
                                        text = { Text(lvl.wireValue) },
                                        onClick = { selectedReasoning = lvl; reasoningMenu = false },
                                    )
                                }
                            }
                        }
                    }
                }
            }
        },
        confirmButton = {
            Button(
                enabled = selectedModel != null,
                onClick = { selectedModel?.let { onCreate(selectedProjectId, it.id, selectedReasoning) } },
            ) { Text(stringResource(R.string.new_session_create)) }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text(stringResource(R.string.action_cancel)) }
        },
    )
}

private val mentionRegex = Regex("""(^|[^\w.@/])(@[a-z0-9][a-z0-9_-]{0,23})(?![\w./-])""", RegexOption.IGNORE_CASE)

@Composable
fun SwarmBoardView(
    snapshot: SwarmSnapshot?,
    isSubagent: Boolean,
    connected: Boolean,
    onCreateSwarm: suspend () -> Result<Unit>,
    onPostMessage: suspend (String) -> Result<Unit>,
    onCreateTask: suspend (String) -> Result<Unit>,
    onUpdateTaskStatus: suspend (String, SwarmTaskStatus) -> Result<Unit>,
    modifier: Modifier = Modifier,
) {
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current
    val scope = rememberCoroutineScope()
    var creating by remember { mutableStateOf(false) }
    var draft by remember { mutableStateOf("") }
    var posting by remember { mutableStateOf(false) }
    var creatingTask by remember { mutableStateOf(false) }
    var newTaskTitle by remember { mutableStateOf("") }
    var taskDialogOpen by remember { mutableStateOf(false) }
    val busyTasks = remember { mutableStateMapOf<String, Boolean>() }

    if (snapshot == null) {
        Box(modifier = modifier.fillMaxSize().padding(24.dp), contentAlignment = Alignment.Center) {
            Column(
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Icon(Icons.Outlined.Groups, contentDescription = null, modifier = Modifier.size(36.dp), tint = semantic.subtleText)
                Text(stringResource(R.string.swarm_empty_title), style = MaterialTheme.typography.titleMedium)
                Text(
                    text = stringResource(if (isSubagent) R.string.swarm_empty_subagent else R.string.swarm_empty_body),
                    style = MaterialTheme.typography.bodySmall,
                    color = semantic.subtleText,
                    textAlign = TextAlign.Center,
                )
                if (!isSubagent) {
                    Button(
                        enabled = connected && !creating,
                        onClick = {
                            if (creating) return@Button
                            creating = true
                            scope.launch {
                                try {
                                    onCreateSwarm()
                                } finally {
                                    creating = false
                                }
                            }
                        },
                    ) { Text(stringResource(R.string.swarm_create_btn)) }
                }
            }
        }
        return
    }

    val isClosed = snapshot.team.status.equals("closed", ignoreCase = true)
    val canMutate = connected && !isClosed

    Column(modifier = modifier.fillMaxSize()) {
        if (isClosed) {
            Surface(color = semantic.warningBg, modifier = Modifier.fillMaxWidth()) {
                Text(
                    text = stringResource(R.string.swarm_closed_notice),
                    style = MaterialTheme.typography.bodySmall,
                    color = semantic.warning,
                    modifier = Modifier.padding(horizontal = 14.dp, vertical = 6.dp),
                )
            }
        }
        LazyColumn(
            modifier = Modifier.weight(1f).fillMaxWidth(),
            contentPadding = PaddingValues(14.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            item {
                Text(
                    stringResource(R.string.swarm_members_section, snapshot.members.size),
                    style = MaterialTheme.typography.labelLarge,
                    color = semantic.subtleText,
                )
                Spacer(Modifier.height(6.dp))
                Row(
                    modifier = Modifier.horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    for (m in snapshot.members) {
                        val color = when (m.state) {
                            "working" -> semantic.success
                            "waiting" -> semantic.warning
                            "killed" -> semantic.danger
                            else -> semantic.subtleText
                        }
                        Surface(
                            shape = RoundedCornerShape(999.dp),
                            color = cs.surfaceContainerHigh,
                            border = BorderStroke(0.5.dp, semantic.border),
                            modifier = Modifier
                                .alpha(if (m.state == "killed") 0.55f else 1f)
                                .clickable(enabled = canMutate && !posting) {
                                    val mention = "@${m.name} "
                                    if (!draft.endsWith(mention)) draft += mention
                                },
                        ) {
                            Row(
                                modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Box(Modifier.size(7.dp).clip(CircleShape).background(color))
                                Text("@${m.name}", style = MaterialTheme.typography.labelMedium)
                                Text(m.state, style = MaterialTheme.typography.labelSmall, color = semantic.subtleText)
                            }
                        }
                    }
                }
            }

            item {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        stringResource(R.string.swarm_tasks_section, snapshot.tasks.size),
                        style = MaterialTheme.typography.labelLarge,
                        color = semantic.subtleText,
                    )
                    TextButton(enabled = canMutate, onClick = { taskDialogOpen = true }) {
                        Icon(Icons.Outlined.Add, contentDescription = null, modifier = Modifier.size(15.dp))
                        Spacer(Modifier.width(4.dp))
                        Text(stringResource(R.string.swarm_add_task))
                    }
                }
            }

            items(snapshot.tasks, key = { "task_${it.id}" }) { task ->
                var menuOpen by remember { mutableStateOf(false) }
                val taskBusy = busyTasks[task.id] == true
                Surface(
                    shape = RoundedCornerShape(10.dp),
                    color = cs.surfaceContainer,
                    border = BorderStroke(1.dp, semantic.border),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Row(
                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Column(modifier = Modifier.weight(1f)) {
                            Text(task.title, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.Medium)
                            task.assignee?.let { Text("@$it", style = MaterialTheme.typography.labelSmall, color = semantic.subtleText) }
                        }
                        Box {
                            OutlinedButton(
                                enabled = canMutate && !taskBusy,
                                onClick = { menuOpen = true },
                                contentPadding = PaddingValues(horizontal = 8.dp, vertical = 2.dp),
                            ) { Text(task.status.wireValue, style = MaterialTheme.typography.labelSmall) }
                            DropdownMenu(expanded = menuOpen, onDismissRequest = { menuOpen = false }) {
                                for (st in SwarmTaskStatus.entries) {
                                    DropdownMenuItem(
                                        text = { Text(st.wireValue) },
                                        onClick = {
                                            menuOpen = false
                                            if (busyTasks[task.id] == true) return@DropdownMenuItem
                                            busyTasks[task.id] = true
                                            scope.launch {
                                                try {
                                                    onUpdateTaskStatus(task.id, st)
                                                } finally {
                                                    busyTasks.remove(task.id)
                                                }
                                            }
                                        },
                                    )
                                }
                            }
                        }
                    }
                }
            }

            item {
                Text(
                    stringResource(R.string.swarm_messages_section, snapshot.messages.size),
                    style = MaterialTheme.typography.labelLarge,
                    color = semantic.subtleText,
                )
            }

            items(snapshot.messages, key = { "msg_${it.id}" }) { msg ->
                Surface(
                    shape = RoundedCornerShape(10.dp),
                    color = cs.surfaceContainer,
                    border = BorderStroke(1.dp, semantic.border),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Column(modifier = Modifier.padding(10.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text(
                            text = "${msg.senderName} · #${msg.seq}",
                            style = MaterialTheme.typography.labelMedium,
                            color = semantic.subtleText,
                        )
                        val highlighted = remember(msg.body, cs.primary, cs.surfaceContainerHighest) {
                            buildAnnotatedString {
                                var cursor = 0
                                for (m in mentionRegex.findAll(msg.body)) {
                                    val g2 = m.groups[2] ?: continue
                                    append(msg.body.substring(cursor, g2.range.first))
                                    withStyle(
                                        SpanStyle(
                                            fontWeight = FontWeight.SemiBold,
                                            color = cs.primary,
                                            background = cs.surfaceContainerHighest,
                                        ),
                                    ) { append(g2.value) }
                                    cursor = g2.range.last + 1
                                }
                                if (cursor < msg.body.length) append(msg.body.substring(cursor))
                            }
                        }
                        Text(highlighted, style = MaterialTheme.typography.bodyMedium)
                    }
                }
            }
        }

        HorizontalDivider(color = semantic.border)
        Row(
            modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            OutlinedTextField(
                value = draft,
                onValueChange = { draft = it },
                enabled = canMutate && !posting,
                placeholder = { Text(stringResource(R.string.swarm_composer_hint), style = MaterialTheme.typography.bodySmall) },
                modifier = Modifier.weight(1f),
                singleLine = true,
                shape = RoundedCornerShape(12.dp),
            )
            IconButton(
                enabled = canMutate && !posting && draft.isNotBlank(),
                onClick = {
                    if (posting) return@IconButton
                    val toSend = draft.trim()
                    posting = true
                    scope.launch {
                        try {
                            val res = onPostMessage(toSend)
                            if (res.isSuccess) draft = ""
                        } finally {
                            posting = false
                        }
                    }
                },
            ) { Icon(Icons.AutoMirrored.Outlined.Send, contentDescription = stringResource(R.string.composer_send)) }
        }
    }

    if (taskDialogOpen) {
        AlertDialog(
            onDismissRequest = { taskDialogOpen = false },
            title = { Text(stringResource(R.string.swarm_add_task)) },
            text = {
                OutlinedTextField(
                    value = newTaskTitle,
                    onValueChange = { newTaskTitle = it },
                    placeholder = { Text(stringResource(R.string.swarm_task_title_hint)) },
                    singleLine = true,
                )
            },
            confirmButton = {
                Button(
                    enabled = canMutate && !creatingTask && newTaskTitle.isNotBlank(),
                    onClick = {
                        if (creatingTask) return@Button
                        val title = newTaskTitle.trim()
                        creatingTask = true
                        scope.launch {
                            try {
                                val res = onCreateTask(title)
                                if (res.isSuccess) {
                                    newTaskTitle = ""
                                    taskDialogOpen = false
                                }
                            } finally {
                                creatingTask = false
                            }
                        }
                    },
                ) { Text(stringResource(R.string.action_add)) }
            },
            dismissButton = {
                TextButton(onClick = { taskDialogOpen = false }) { Text(stringResource(R.string.action_cancel)) }
            },
        )
    }
}
