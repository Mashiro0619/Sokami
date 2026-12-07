package com.mashiro.sokami.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.automirrored.outlined.Undo
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.DeleteOutline
import androidx.compose.material.icons.outlined.ExpandMore
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material.icons.outlined.WarningAmber
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.ScrollableTabRow
import androidx.compose.material3.SegmentedButton
import androidx.compose.material3.SegmentedButtonDefaults
import androidx.compose.material3.SingleChoiceSegmentedButtonRow
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Tab
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.mashiro.sokami.core.AppLocaleMode
import com.mashiro.sokami.core.AppPreferences
import com.mashiro.sokami.core.AuthFailureReason
import com.mashiro.sokami.core.AuthMode
import com.mashiro.sokami.core.CapabilityId
import com.mashiro.sokami.core.CapabilityInfo
import com.mashiro.sokami.core.CapabilityLevel
import com.mashiro.sokami.core.ConnectionPhase
import com.mashiro.sokami.core.FileOpBatch
import com.mashiro.sokami.core.McpServerConfig
import com.mashiro.sokami.core.ModelProtocol
import com.mashiro.sokami.core.ModelProviderConfig
import com.mashiro.sokami.core.ReasoningLevel
import com.mashiro.sokami.core.RemoteConnectionSnapshot
import com.mashiro.sokami.core.SkillEntry
import com.mashiro.sokami.core.ThemeMode
import com.mashiro.sokami.core.UrlSecurity
import kotlinx.coroutines.launch
import java.util.Locale

enum class SettingsTab {
    REMOTE,
    MODELS,
    CAPABILITIES,
    ECOSYSTEM,
    GENERAL,
}

data class SettingsCallbacks(
    val onCheckHealth: suspend (String) -> Result<Int>,
    val onPairRemote: suspend (origin: String, code: String, deviceName: String) -> Result<String>,
    val onConnectToken: suspend (origin: String, token: String, deviceName: String) -> Result<Unit>,
    val onReconnectRemote: () -> Unit,
    val onDisconnectRemote: (clearToken: Boolean) -> Unit,
    val onSaveProvider: (name: String, protocol: ModelProtocol, baseUrl: String, authMode: AuthMode, apiKey: String?) -> Result<Unit>,
    val onDeleteProvider: (String) -> Unit,
    val onTestProvider: suspend (String) -> Result<Long>,
    val onAddModel: (providerId: String, modelId: String, name: String, contextWindow: Int, reasoning: List<ReasoningLevel>) -> Result<Unit>,
    val onDeleteModel: (String) -> Unit,
    val onRefreshCapabilities: () -> Unit,
    val onPickSafFolder: () -> Unit,
    val onOpenAccessibilitySettings: () -> Unit,
    val onOpenNotificationSettings: () -> Unit,
    val onRequestPostNotifications: () -> Unit,
    val onSaveSkill: (name: String, description: String, body: String) -> Unit,
    val onDeleteSkill: (String) -> Unit,
    val onSaveMcp: (name: String, url: String, auth: String?) -> Result<Unit>,
    val onRefreshMcp: suspend (String) -> Result<Int>,
    val onDeleteMcp: (String) -> Unit,
    val onUpdatePreferences: (AppPreferences) -> Unit,
    val onUndoFileBatch: suspend (String) -> Result<String>,
    val onRevokeAlwaysAllowTool: (String) -> Unit = {},
    val onClearAlwaysAllowTools: () -> Unit = {},
)

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SettingsScreen(
    initialTab: SettingsTab,
    initialRemoteUrl: String,
    defaultDeviceName: String,
    remoteSnapshot: RemoteConnectionSnapshot,
    localProviders: List<ModelProviderConfig>,
    capabilities: List<CapabilityInfo>,
    skills: List<SkillEntry>,
    mcpServers: List<McpServerConfig>,
    fileBatches: List<FileOpBatch>,
    alwaysAllowTools: Set<String> = emptySet(),
    prefs: AppPreferences,
    callbacks: SettingsCallbacks,
    onClose: () -> Unit,
) {
    var tabIndex by rememberSaveable(initialTab) { mutableIntStateOf(initialTab.ordinal) }
    val tabs = SettingsTab.entries

    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text(stringResource(R.string.settings_title)) },
                navigationIcon = {
                    IconButton(onClick = onClose) {
                        Icon(Icons.AutoMirrored.Outlined.ArrowBack, contentDescription = stringResource(R.string.action_close))
                    }
                },
            )
        },
    ) { innerPadding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding)
                .consumeWindowInsets(innerPadding)
                .imePadding(),
        ) {
            ScrollableTabRow(selectedTabIndex = tabIndex, edgePadding = 4.dp) {
                tabs.forEachIndexed { idx, tab ->
                    Tab(
                        selected = tabIndex == idx,
                        onClick = {
                            tabIndex = idx
                            if (tab == SettingsTab.CAPABILITIES) callbacks.onRefreshCapabilities()
                        },
                        text = {
                            Text(
                                when (tab) {
                                    SettingsTab.REMOTE -> stringResource(R.string.settings_tab_remote)
                                    SettingsTab.MODELS -> stringResource(R.string.settings_tab_models)
                                    SettingsTab.CAPABILITIES -> stringResource(R.string.settings_tab_capabilities)
                                    SettingsTab.ECOSYSTEM -> stringResource(R.string.settings_tab_ecosystem)
                                    SettingsTab.GENERAL -> stringResource(R.string.settings_tab_general)
                                },
                            )
                        },
                    )
                }
            }
            when (tabs[tabIndex]) {
                SettingsTab.REMOTE -> RemoteSettingsTab(initialRemoteUrl, defaultDeviceName, remoteSnapshot, callbacks)
                SettingsTab.MODELS -> ModelsSettingsTab(localProviders, callbacks)
                SettingsTab.CAPABILITIES -> CapabilitiesSettingsTab(capabilities, callbacks)
                SettingsTab.ECOSYSTEM -> EcosystemSettingsTab(skills, mcpServers, callbacks)
                SettingsTab.GENERAL -> GeneralSettingsTab(prefs, fileBatches, alwaysAllowTools, callbacks)
            }
        }
    }
}

@Composable
private fun RemoteSettingsTab(
    initialUrl: String,
    defaultDeviceName: String,
    snapshot: RemoteConnectionSnapshot,
    callbacks: SettingsCallbacks,
) {
    val semantic = LocalSokamiColors.current
    val cs = MaterialTheme.colorScheme
    val scope = rememberCoroutineScope()
    var mode by remember { mutableIntStateOf(0) } // 0 = pair code, 1 = bearer token
    var hostUrl by remember { mutableStateOf(snapshot.serverOrigin ?: initialUrl) }
    var code by remember { mutableStateOf("") }
    var token by remember { mutableStateOf("") }
    var deviceName by remember { mutableStateOf(snapshot.deviceName ?: defaultDeviceName) }
    var busy by remember { mutableStateOf(false) }
    var statusMsg by remember { mutableStateOf<String?>(null) }
    var statusIsPairing by remember { mutableStateOf(false) }
    var errorMsg by remember { mutableStateOf<String?>(null) }
    var pendingCleartextSubmit by remember { mutableStateOf(false) }

    LaunchedEffect(snapshot.phase, statusIsPairing) {
        if (statusIsPairing && snapshot.phase != ConnectionPhase.CONNECTING) {
            statusMsg = null
            statusIsPairing = false
        }
    }

    val authErrText = when (snapshot.authFailure) {
        AuthFailureReason.REVOKED -> stringResource(R.string.conn_error_revoked)
        AuthFailureReason.UNAUTHORIZED -> stringResource(R.string.conn_error_unauthorized)
        AuthFailureReason.ORIGIN -> stringResource(R.string.conn_error_origin)
        AuthFailureReason.VERSION_MISMATCH -> stringResource(R.string.conn_error_version_mismatch)
        null -> null
    }
    val showCleartextWarn = remember(hostUrl) { UrlSecurity.isPublicCleartextHttp(hostUrl) }
    val ctx = LocalContext.current

    fun executeSubmit() {
        if (busy) return
        busy = true
        errorMsg = null
        statusMsg = null
        statusIsPairing = false
        scope.launch {
            try {
                if (mode == 0) {
                    val res = callbacks.onPairRemote(hostUrl, code, deviceName)
                    res.onSuccess { msg -> statusMsg = msg; statusIsPairing = true; code = "" }
                        .onFailure { errorMsg = it.message ?: ctx.getString(R.string.err_pair_failed) }
                } else {
                    val res = callbacks.onConnectToken(hostUrl, token, deviceName)
                    res.onSuccess { token = "" }
                        .onFailure { errorMsg = it.message ?: ctx.getString(R.string.err_invalid_token) }
                }
            } finally {
                busy = false
            }
        }
    }

    if (pendingCleartextSubmit) {
        AlertDialog(
            onDismissRequest = { pendingCleartextSubmit = false },
            title = { Text(stringResource(R.string.remote_cleartext_confirm_title)) },
            text = { Text(stringResource(R.string.remote_cleartext_confirm_body, hostUrl.trim())) },
            confirmButton = {
                Button(
                    colors = ButtonDefaults.buttonColors(
                        containerColor = semantic.danger,
                        contentColor = MaterialTheme.colorScheme.onError,
                    ),
                    onClick = {
                        pendingCleartextSubmit = false
                        executeSubmit()
                    },
                ) { Text(stringResource(R.string.remote_cleartext_confirm_btn)) }
            },
            dismissButton = {
                TextButton(onClick = { pendingCleartextSubmit = false }) {
                    Text(stringResource(R.string.action_cancel))
                }
            },
        )
    }

    LazyColumn(
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        item {
            Surface(
                shape = RoundedCornerShape(12.dp),
                color = cs.surfaceContainer,
                border = BorderStroke(1.dp, semantic.border),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    val phaseText = when (snapshot.phase) {
                        ConnectionPhase.CONNECTED -> stringResource(R.string.conn_connected)
                        ConnectionPhase.CONNECTING -> stringResource(R.string.conn_connecting)
                        ConnectionPhase.RECONNECTING -> stringResource(R.string.conn_reconnecting, snapshot.retryInSeconds)
                        ConnectionPhase.DISCONNECTED -> stringResource(R.string.conn_disconnected)
                    }
                    Text(phaseText, style = MaterialTheme.typography.titleMedium)
                    snapshot.hostVersion?.let {
                        Text(stringResource(R.string.conn_host_version, it), style = MaterialTheme.typography.bodySmall, color = semantic.subtleText)
                    }
                    if (snapshot.phase != ConnectionPhase.DISCONNECTED) {
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            OutlinedButton(onClick = callbacks.onReconnectRemote) {
                                Text(stringResource(R.string.conn_reconnect_now))
                            }
                            TextButton(
                                colors = ButtonDefaults.textButtonColors(contentColor = semantic.danger),
                                onClick = {
                                    statusMsg = null
                                    statusIsPairing = false
                                    errorMsg = null
                                    callbacks.onDisconnectRemote(true)
                                },
                            ) { Text(stringResource(R.string.conn_forget_token)) }
                        }
                    }
                }
            }
        }

        if (authErrText != null) {
            item {
                ErrorCard(authErrText)
            }
        }

        item {
            SingleChoiceSegmentedButtonRow(modifier = Modifier.fillMaxWidth()) {
                SegmentedButton(
                    selected = mode == 0,
                    onClick = { mode = 0; errorMsg = null; statusMsg = null; statusIsPairing = false },
                    shape = SegmentedButtonDefaults.itemShape(0, 2),
                ) { Text(stringResource(R.string.remote_mode_pair)) }
                SegmentedButton(
                    selected = mode == 1,
                    onClick = { mode = 1; errorMsg = null; statusMsg = null; statusIsPairing = false },
                    shape = SegmentedButtonDefaults.itemShape(1, 2),
                ) { Text(stringResource(R.string.remote_mode_token)) }
            }
        }

        item {
            OutlinedTextField(
                value = hostUrl,
                onValueChange = { hostUrl = it; errorMsg = null; statusMsg = null; statusIsPairing = false },
                label = { Text(stringResource(R.string.remote_url_label)) },
                placeholder = { Text(stringResource(R.string.remote_url_hint)) },
                singleLine = true,
                modifier = Modifier.fillMaxWidth(),
            )
        }

        if (showCleartextWarn) {
            item {
                Surface(
                    shape = RoundedCornerShape(10.dp),
                    color = semantic.warningBg,
                    border = BorderStroke(1.dp, semantic.warning.copy(alpha = 0.5f)),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Row(modifier = Modifier.padding(10.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Icon(Icons.Outlined.WarningAmber, contentDescription = null, tint = semantic.warning, modifier = Modifier.size(16.dp))
                        Text(stringResource(R.string.remote_cleartext_warning), style = MaterialTheme.typography.bodySmall, color = semantic.warning)
                    }
                }
            }
        }

        if (mode == 0) {
            item {
                OutlinedTextField(
                    value = code,
                    onValueChange = { code = it.uppercase(Locale.ROOT); errorMsg = null },
                    label = { Text(stringResource(R.string.remote_code_label)) },
                    placeholder = { Text(stringResource(R.string.remote_code_hint)) },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
            }
            item {
                OutlinedTextField(
                    value = deviceName,
                    onValueChange = { deviceName = it },
                    label = { Text(stringResource(R.string.remote_device_label)) },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        } else {
            item {
                OutlinedTextField(
                    value = token,
                    onValueChange = { token = it; errorMsg = null },
                    label = { Text(stringResource(R.string.remote_token_label)) },
                    placeholder = { Text(stringResource(R.string.remote_token_hint)) },
                    singleLine = true,
                    visualTransformation = PasswordVisualTransformation(),
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        }

        errorMsg?.let { err -> item { ErrorCard(err) } }
        statusMsg?.let { ok ->
            item {
                Text(ok, style = MaterialTheme.typography.bodySmall, color = semantic.success)
            }
        }

        item {
            val invalidUrlStr = stringResource(R.string.remote_err_invalid_url)
            val invalidCodeStr = stringResource(R.string.remote_err_invalid_code)
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedButton(
                    enabled = !busy && hostUrl.isNotBlank(),
                    shape = RoundedCornerShape(10.dp),
                    onClick = {
                        if (busy) return@OutlinedButton
                        busy = true; errorMsg = null; statusMsg = null; statusIsPairing = false
                        scope.launch {
                            try {
                                val res = callbacks.onCheckHealth(hostUrl)
                                res.onSuccess { ver -> statusMsg = ctx.getString(R.string.remote_health_ok, ver) }
                                    .onFailure { errorMsg = it.message ?: ctx.getString(R.string.err_unreachable) }
                            } finally {
                                busy = false
                            }
                        }
                    },
                ) { Text(stringResource(R.string.remote_test_health)) }

                Button(
                    enabled = !busy,
                    shape = RoundedCornerShape(10.dp),
                    modifier = Modifier.weight(1f),
                    onClick = {
                        if (busy) return@Button
                        errorMsg = null; statusMsg = null; statusIsPairing = false
                        if (UrlSecurity.normalizeServerOrigin(hostUrl) == null) {
                            errorMsg = invalidUrlStr; return@Button
                        }
                        if (mode == 0 && UrlSecurity.normalizePairingCode(code) == null) {
                            errorMsg = invalidCodeStr; return@Button
                        }
                        if (showCleartextWarn) {
                            pendingCleartextSubmit = true
                        } else {
                            executeSubmit()
                        }
                    },
                ) {
                    Text(stringResource(if (mode == 0) R.string.remote_pair_btn else R.string.remote_connect_token_btn))
                }
            }
        }
    }
}

@Composable
private fun ModelsSettingsTab(
    providers: List<ModelProviderConfig>,
    callbacks: SettingsCallbacks,
) {
    val semantic = LocalSokamiColors.current
    val cs = MaterialTheme.colorScheme
    val scope = rememberCoroutineScope()
    var addProviderOpen by remember { mutableStateOf(false) }
    var addModelForProvider by remember { mutableStateOf<ModelProviderConfig?>(null) }
    var pendingDeleteProvider by remember { mutableStateOf<ModelProviderConfig?>(null) }
    var pendingDeleteModel by remember { mutableStateOf<Pair<String, String>?>(null) }
    var testFeedback by remember { mutableStateOf<Map<String, String>>(emptyMap()) }
    val testingIds = remember { mutableStateMapOf<String, Boolean>() }

    LazyColumn(
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        item {
            Surface(
                shape = RoundedCornerShape(10.dp),
                color = cs.surfaceContainer,
                border = BorderStroke(1.dp, semantic.border),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Row(modifier = Modifier.padding(10.dp), horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                    Icon(Icons.Outlined.Lock, contentDescription = null, modifier = Modifier.size(15.dp), tint = semantic.subtleText)
                    Text(stringResource(R.string.models_keystore_note), style = MaterialTheme.typography.bodySmall, color = semantic.subtleText)
                }
            }
        }
        item {
            Button(onClick = { addProviderOpen = true }, shape = RoundedCornerShape(10.dp), modifier = Modifier.fillMaxWidth()) {
                Icon(Icons.Outlined.Add, contentDescription = null, modifier = Modifier.size(16.dp))
                Spacer(Modifier.width(6.dp))
                Text(stringResource(R.string.models_add_provider))
            }
        }
        if (providers.isEmpty()) {
            item {
                Text(stringResource(R.string.models_empty), style = MaterialTheme.typography.bodySmall, color = semantic.subtleText)
            }
        }
        items(providers.size, key = { providers[it].id }) { idx ->
            val p = providers[idx]
            Surface(
                shape = RoundedCornerShape(12.dp),
                color = cs.surfaceContainer,
                border = BorderStroke(1.dp, semantic.border),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween, modifier = Modifier.fillMaxWidth()) {
                        Column(modifier = Modifier.weight(1f)) {
                            Text(p.name, style = MaterialTheme.typography.titleMedium)
                            Text("${p.protocol.wireValue} · ${p.baseUrl}", style = MaterialTheme.typography.labelSmall, color = semantic.subtleText, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            Text(
                                text = when {
                                    p.apiKeyUnreadable -> stringResource(R.string.models_api_key_unreadable)
                                    p.apiKeySet -> stringResource(R.string.models_api_key_set, p.apiKeyHint ?: "••••")
                                    else -> stringResource(R.string.models_api_key_unset)
                                },
                                style = MaterialTheme.typography.bodySmall,
                                color = when {
                                    p.apiKeyUnreadable -> semantic.danger
                                    p.apiKeySet -> semantic.success
                                    else -> semantic.subtleText
                                },
                            )
                        }
                        IconButton(onClick = { pendingDeleteProvider = p }) {
                            Icon(Icons.Outlined.DeleteOutline, contentDescription = stringResource(R.string.action_delete), tint = semantic.danger)
                        }
                    }
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                        val ctx = LocalContext.current
                        val isTesting = testingIds[p.id] == true
                        OutlinedButton(
                            enabled = !isTesting,
                            shape = RoundedCornerShape(10.dp),
                            onClick = {
                                if (testingIds[p.id] == true) return@OutlinedButton
                                testingIds[p.id] = true
                                scope.launch {
                                    try {
                                        val r = callbacks.onTestProvider(p.id)
                                        testFeedback = testFeedback + (p.id to r.fold(
                                            onSuccess = { ms -> ctx.getString(R.string.models_test_ok, ms) },
                                            onFailure = { it.message ?: ctx.getString(R.string.err_generic_failed) },
                                        ))
                                    } finally {
                                        testingIds.remove(p.id)
                                    }
                                }
                            },
                        ) { Text(stringResource(R.string.models_test_conn)) }
                        OutlinedButton(shape = RoundedCornerShape(10.dp), onClick = { addModelForProvider = p }) {
                            Text(stringResource(R.string.models_add_model))
                        }
                    }
                    testFeedback[p.id]?.let { msg ->
                        Text(msg, style = MaterialTheme.typography.labelSmall, color = semantic.subtleText)
                    }
                    if (p.models.isNotEmpty()) {
                        HorizontalDivider(color = semantic.border)
                        for (m in p.models) {
                            Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
                                Column(modifier = Modifier.weight(1f)) {
                                    Text(m.name, style = MaterialTheme.typography.bodyMedium)
                                    Text("${m.modelId} · ${m.contextWindow / 1000}k ctx", style = MaterialTheme.typography.labelSmall, color = semantic.subtleText)
                                }
                                IconButton(onClick = { pendingDeleteModel = m.id to m.name }) {
                                    Icon(Icons.Outlined.DeleteOutline, contentDescription = stringResource(R.string.action_delete), modifier = Modifier.size(18.dp))
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    if (addProviderOpen) {
        AddProviderDialog(
            onDismiss = { addProviderOpen = false },
            onSave = { name, proto, url, auth, key ->
                val res = callbacks.onSaveProvider(name, proto, url, auth, key)
                if (res.isSuccess) addProviderOpen = false
                res
            },
        )
    }

    addModelForProvider?.let { target ->
        AddModelDialog(
            providerName = target.name,
            onDismiss = { addModelForProvider = null },
            onSave = { modelId, name, ctx, reasoning ->
                val res = callbacks.onAddModel(target.id, modelId, name, ctx, reasoning)
                if (res.isSuccess) addModelForProvider = null
                res
            },
        )
    }

    pendingDeleteProvider?.let { target ->
        ConfirmDeleteDialog(
            label = target.name,
            onDismiss = { pendingDeleteProvider = null },
            onConfirm = {
                callbacks.onDeleteProvider(target.id)
                pendingDeleteProvider = null
            },
        )
    }

    pendingDeleteModel?.let { (modelId, label) ->
        ConfirmDeleteDialog(
            label = label,
            onDismiss = { pendingDeleteModel = null },
            onConfirm = {
                callbacks.onDeleteModel(modelId)
                pendingDeleteModel = null
            },
        )
    }
}

@Composable
private fun AddProviderDialog(
    onDismiss: () -> Unit,
    onSave: (String, ModelProtocol, String, AuthMode, String?) -> Result<Unit>,
) {
    var name by remember { mutableStateOf("") }
    var protocol by remember { mutableStateOf(ModelProtocol.OPENAI_COMPLETIONS) }
    var baseUrl by remember { mutableStateOf("https://api.openai.com/v1") }
    var authMode by remember { mutableStateOf(AuthMode.DEFAULT) }
    var apiKey by remember { mutableStateOf("") }
    var protoMenu by remember { mutableStateOf(false) }
    var err by remember { mutableStateOf<String?>(null) }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.models_add_provider)) },
        text = {
            Column(
                modifier = Modifier.verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                OutlinedTextField(value = name, onValueChange = { name = it }, label = { Text(stringResource(R.string.models_provider_name)) }, singleLine = true)
                Box {
                    OutlinedButton(onClick = { protoMenu = true }, modifier = Modifier.fillMaxWidth()) {
                        Text(protocol.wireValue, fontFamily = FontFamily.Monospace, modifier = Modifier.weight(1f))
                        Icon(Icons.Outlined.ExpandMore, contentDescription = null, modifier = Modifier.size(16.dp))
                    }
                    DropdownMenu(expanded = protoMenu, onDismissRequest = { protoMenu = false }) {
                        for (pr in ModelProtocol.entries) {
                            DropdownMenuItem(
                                text = { Text(pr.wireValue) },
                                onClick = {
                                    protocol = pr
                                    baseUrl = when (pr) {
                                        ModelProtocol.OPENAI_COMPLETIONS, ModelProtocol.OPENAI_RESPONSES -> "https://api.openai.com/v1"
                                        ModelProtocol.ANTHROPIC_MESSAGES -> "https://api.anthropic.com"
                                        ModelProtocol.GOOGLE_GENERATIVE_AI -> "https://generativelanguage.googleapis.com/v1beta"
                                    }
                                    protoMenu = false
                                },
                            )
                        }
                    }
                }
                OutlinedTextField(value = baseUrl, onValueChange = { baseUrl = it }, label = { Text(stringResource(R.string.models_base_url)) }, singleLine = true)
                OutlinedTextField(
                    value = apiKey,
                    onValueChange = { apiKey = it },
                    label = { Text(stringResource(R.string.models_api_key)) },
                    singleLine = true,
                    visualTransformation = PasswordVisualTransformation(),
                )
                SingleChoiceSegmentedButtonRow(modifier = Modifier.fillMaxWidth()) {
                    SegmentedButton(selected = authMode == AuthMode.DEFAULT, onClick = { authMode = AuthMode.DEFAULT }, shape = SegmentedButtonDefaults.itemShape(0, 2)) {
                        Text("default")
                    }
                    SegmentedButton(selected = authMode == AuthMode.BEARER, onClick = { authMode = AuthMode.BEARER }, shape = SegmentedButtonDefaults.itemShape(1, 2)) {
                        Text("bearer")
                    }
                }
                err?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = LocalSokamiColors.current.danger) }
            }
        },
        confirmButton = {
            Button(onClick = {
                onSave(name, protocol, baseUrl, authMode, apiKey.takeIf { it.isNotBlank() })
                    .onFailure { err = it.message }
            }) { Text(stringResource(R.string.action_save)) }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text(stringResource(R.string.action_cancel)) } },
    )
}

@Composable
private fun AddModelDialog(
    providerName: String,
    onDismiss: () -> Unit,
    onSave: (String, String, Int, List<ReasoningLevel>) -> Result<Unit>,
) {
    var modelId by remember { mutableStateOf("") }
    var name by remember { mutableStateOf("") }
    var ctxText by remember { mutableStateOf("128000") }
    var enableReasoning by remember { mutableStateOf(false) }
    var err by remember { mutableStateOf<String?>(null) }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("${stringResource(R.string.models_add_model)} · $providerName") },
        text = {
            Column(
                modifier = Modifier.verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                OutlinedTextField(value = modelId, onValueChange = { modelId = it }, label = { Text(stringResource(R.string.models_model_id)) }, singleLine = true)
                OutlinedTextField(value = name, onValueChange = { name = it }, label = { Text(stringResource(R.string.models_model_name)) }, singleLine = true)
                OutlinedTextField(value = ctxText, onValueChange = { ctxText = it.filter(Char::isDigit) }, label = { Text(stringResource(R.string.models_context_window)) }, singleLine = true)
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween, modifier = Modifier.fillMaxWidth()) {
                    Text(stringResource(R.string.new_session_reasoning), style = MaterialTheme.typography.bodyMedium)
                    Switch(checked = enableReasoning, onCheckedChange = { enableReasoning = it })
                }
                err?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = LocalSokamiColors.current.danger) }
            }
        },
        confirmButton = {
            Button(onClick = {
                val levels = if (enableReasoning) listOf(ReasoningLevel.LOW, ReasoningLevel.MEDIUM, ReasoningLevel.HIGH) else emptyList()
                onSave(modelId, name, ctxText.toIntOrNull() ?: 128_000, levels)
                    .onFailure { err = it.message }
            }) { Text(stringResource(R.string.action_add)) }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text(stringResource(R.string.action_cancel)) } },
    )
}

@Composable
private fun CapabilitiesSettingsTab(
    capabilities: List<CapabilityInfo>,
    callbacks: SettingsCallbacks,
) {
    val semantic = LocalSokamiColors.current
    val cs = MaterialTheme.colorScheme
    val grouped = capabilities.groupBy { it.level }

    LazyColumn(
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(16.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        item {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween, modifier = Modifier.fillMaxWidth()) {
                Text(stringResource(R.string.cap_intro), style = MaterialTheme.typography.bodySmall, color = semantic.subtleText, modifier = Modifier.weight(1f))
                IconButton(onClick = callbacks.onRefreshCapabilities) {
                    Icon(Icons.Outlined.Refresh, contentDescription = stringResource(R.string.action_refresh))
                }
            }
        }
        for (level in CapabilityLevel.entries) {
            val list = grouped[level].orEmpty()
            if (list.isEmpty()) continue
            item {
                Text(
                    text = when (level) {
                        CapabilityLevel.L0_BUILTIN -> stringResource(R.string.cap_level_0)
                        CapabilityLevel.L1_SYSTEM_PERMISSION -> stringResource(R.string.cap_level_1)
                        CapabilityLevel.L2_ENHANCED -> stringResource(R.string.cap_level_2)
                    },
                    style = MaterialTheme.typography.labelLarge,
                    color = semantic.subtleText,
                    modifier = Modifier.padding(top = 6.dp),
                )
            }
            items(list.size, key = { "cap_${list[it].id.name}" }) { i ->
                val cap = list[i]
                val (titleRes, descRes) = when (cap.id) {
                    CapabilityId.LOCAL_WORKSPACE -> R.string.cap_workspace_title to R.string.cap_workspace_desc
                    CapabilityId.WEB_FETCH -> R.string.cap_webfetch_title to R.string.cap_webfetch_desc
                    CapabilityId.DEVICE_INFO -> R.string.cap_deviceinfo_title to R.string.cap_deviceinfo_desc
                    CapabilityId.SAF_STORAGE -> R.string.cap_saf_title to R.string.cap_saf_desc
                    CapabilityId.ACCESSIBILITY -> R.string.cap_a11y_title to R.string.cap_a11y_desc
                    CapabilityId.NOTIFICATIONS -> R.string.cap_notif_title to R.string.cap_notif_desc
                    CapabilityId.CLIPBOARD -> R.string.cap_clip_title to R.string.cap_clip_desc
                    CapabilityId.POST_NOTIFICATIONS -> R.string.cap_post_notif_title to R.string.cap_post_notif_desc
                    CapabilityId.SHIZUKU_ADB -> R.string.cap_shizuku_title to R.string.cap_shizuku_desc
                }
                Surface(
                    shape = RoundedCornerShape(12.dp),
                    color = cs.surfaceContainer,
                    border = BorderStroke(1.dp, semantic.border),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween, modifier = Modifier.fillMaxWidth()) {
                            Text(stringResource(titleRes), style = MaterialTheme.typography.titleSmall, modifier = Modifier.weight(1f))
                            Text(
                                text = stringResource(if (cap.granted) R.string.cap_granted else R.string.cap_not_granted),
                                style = MaterialTheme.typography.labelMedium,
                                color = if (cap.granted) semantic.success else semantic.subtleText,
                            )
                        }
                        Text(stringResource(descRes), style = MaterialTheme.typography.bodySmall, color = semantic.subtleText)
                        cap.detail?.let { Text(it, style = MaterialTheme.typography.labelSmall, color = semantic.subtleText) }
                        when (cap.id) {
                            CapabilityId.SAF_STORAGE -> OutlinedButton(onClick = callbacks.onPickSafFolder) {
                                Text(stringResource(R.string.cap_saf_pick))
                            }
                            CapabilityId.ACCESSIBILITY -> OutlinedButton(onClick = callbacks.onOpenAccessibilitySettings) {
                                Text(stringResource(R.string.action_open_settings))
                            }
                            CapabilityId.NOTIFICATIONS -> OutlinedButton(onClick = callbacks.onOpenNotificationSettings) {
                                Text(stringResource(R.string.action_open_settings))
                            }
                            CapabilityId.POST_NOTIFICATIONS -> if (!cap.granted) {
                                OutlinedButton(onClick = callbacks.onRequestPostNotifications) {
                                    Text(stringResource(R.string.cap_post_notif_req))
                                }
                            }
                            else -> Unit
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun EcosystemSettingsTab(
    skills: List<SkillEntry>,
    mcpServers: List<McpServerConfig>,
    callbacks: SettingsCallbacks,
) {
    val semantic = LocalSokamiColors.current
    val cs = MaterialTheme.colorScheme
    val scope = rememberCoroutineScope()
    var addSkillOpen by remember { mutableStateOf(false) }
    var addMcpOpen by remember { mutableStateOf(false) }
    var pendingDeleteSkill by remember { mutableStateOf<SkillEntry?>(null) }
    var pendingDeleteMcp by remember { mutableStateOf<McpServerConfig?>(null) }
    var mcpMsg by remember { mutableStateOf<Map<String, String>>(emptyMap()) }
    val refreshingIds = remember { mutableStateMapOf<String, Boolean>() }

    LazyColumn(
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        item {
            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                Text(stringResource(R.string.eco_skills_title), style = MaterialTheme.typography.titleMedium)
                OutlinedButton(onClick = { addSkillOpen = true }) { Text(stringResource(R.string.eco_skills_add)) }
            }
        }
        if (skills.isEmpty()) {
            item { Text(stringResource(R.string.eco_skills_empty), style = MaterialTheme.typography.bodySmall, color = semantic.subtleText) }
        }
        items(skills.size, key = { "sk_${skills[it].id}" }) { i ->
            val sk = skills[i]
            Surface(shape = RoundedCornerShape(10.dp), color = cs.surfaceContainer, border = BorderStroke(1.dp, semantic.border), modifier = Modifier.fillMaxWidth()) {
                Row(modifier = Modifier.padding(12.dp), verticalAlignment = Alignment.CenterVertically) {
                    Column(modifier = Modifier.weight(1f)) {
                        Text(sk.name, style = MaterialTheme.typography.titleSmall)
                        if (sk.description.isNotBlank()) Text(sk.description, style = MaterialTheme.typography.bodySmall, color = semantic.subtleText)
                    }
                    IconButton(onClick = { pendingDeleteSkill = sk }) {
                        Icon(Icons.Outlined.DeleteOutline, contentDescription = stringResource(R.string.action_delete))
                    }
                }
            }
        }

        item { HorizontalDivider(color = semantic.border) }

        item {
            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                Text(stringResource(R.string.eco_mcp_title), style = MaterialTheme.typography.titleMedium)
                OutlinedButton(onClick = { addMcpOpen = true }) { Text(stringResource(R.string.eco_mcp_add)) }
            }
        }
        if (mcpServers.isEmpty()) {
            item { Text(stringResource(R.string.eco_mcp_empty), style = MaterialTheme.typography.bodySmall, color = semantic.subtleText) }
        }
        items(mcpServers.size, key = { "mcp_${mcpServers[it].id}" }) { i ->
            val srv = mcpServers[i]
            val ctx = LocalContext.current
            Surface(shape = RoundedCornerShape(10.dp), color = cs.surfaceContainer, border = BorderStroke(1.dp, semantic.border), modifier = Modifier.fillMaxWidth()) {
                Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Column(modifier = Modifier.weight(1f)) {
                            Text(srv.name, style = MaterialTheme.typography.titleSmall)
                            Text(srv.url, style = MaterialTheme.typography.labelSmall, color = semantic.subtleText, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        }
                        val isRefreshing = refreshingIds[srv.id] == true
                        IconButton(
                            enabled = !isRefreshing,
                            onClick = {
                                if (refreshingIds[srv.id] == true) return@IconButton
                                refreshingIds[srv.id] = true
                                scope.launch {
                                    try {
                                        val r = callbacks.onRefreshMcp(srv.id)
                                        mcpMsg = mcpMsg + (srv.id to r.fold(
                                            onSuccess = { n -> ctx.getString(R.string.eco_mcp_synced, n) },
                                            onFailure = { it.message ?: ctx.getString(R.string.err_generic_failed) },
                                        ))
                                    } finally {
                                        refreshingIds.remove(srv.id)
                                    }
                                }
                            },
                        ) { Icon(Icons.Outlined.Refresh, contentDescription = stringResource(R.string.action_refresh)) }
                        IconButton(onClick = { pendingDeleteMcp = srv }) {
                            Icon(Icons.Outlined.DeleteOutline, contentDescription = stringResource(R.string.action_delete))
                        }
                    }
                    mcpMsg[srv.id]?.let { Text(it, style = MaterialTheme.typography.labelSmall, color = semantic.subtleText) }
                }
            }
        }
    }

    if (addSkillOpen) {
        var sName by remember { mutableStateOf("") }
        var sDesc by remember { mutableStateOf("") }
        var sBody by remember { mutableStateOf("") }
        AlertDialog(
            onDismissRequest = { addSkillOpen = false },
            title = { Text(stringResource(R.string.eco_skills_add)) },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedTextField(value = sName, onValueChange = { sName = it }, label = { Text(stringResource(R.string.eco_skill_name)) }, singleLine = true)
                    OutlinedTextField(value = sDesc, onValueChange = { sDesc = it }, label = { Text(stringResource(R.string.eco_skill_desc)) }, singleLine = true)
                    OutlinedTextField(value = sBody, onValueChange = { sBody = it }, label = { Text(stringResource(R.string.eco_skill_body)) }, minLines = 3, maxLines = 6)
                }
            },
            confirmButton = {
                Button(enabled = sName.isNotBlank() && sBody.isNotBlank(), onClick = {
                    callbacks.onSaveSkill(sName, sDesc, sBody)
                    addSkillOpen = false
                }) { Text(stringResource(R.string.action_save)) }
            },
            dismissButton = { TextButton(onClick = { addSkillOpen = false }) { Text(stringResource(R.string.action_cancel)) } },
        )
    }

    if (addMcpOpen) {
        var mName by remember { mutableStateOf("") }
        var mUrl by remember { mutableStateOf("") }
        var mAuth by remember { mutableStateOf("") }
        var err by remember { mutableStateOf<String?>(null) }
        AlertDialog(
            onDismissRequest = { addMcpOpen = false },
            title = { Text(stringResource(R.string.eco_mcp_add)) },
            text = {
                Column(
                    modifier = Modifier.verticalScroll(rememberScrollState()),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    OutlinedTextField(value = mName, onValueChange = { mName = it }, label = { Text(stringResource(R.string.eco_mcp_name)) }, singleLine = true)
                    OutlinedTextField(value = mUrl, onValueChange = { mUrl = it }, label = { Text(stringResource(R.string.eco_mcp_url)) }, singleLine = true)
                    OutlinedTextField(value = mAuth, onValueChange = { mAuth = it }, label = { Text(stringResource(R.string.eco_mcp_auth)) }, singleLine = true, visualTransformation = PasswordVisualTransformation())
                    err?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = semantic.danger) }
                }
            },
            confirmButton = {
                Button(onClick = {
                    callbacks.onSaveMcp(mName, mUrl, mAuth.takeIf { it.isNotBlank() })
                        .onSuccess { addMcpOpen = false }
                        .onFailure { err = it.message }
                }) { Text(stringResource(R.string.action_save)) }
            },
            dismissButton = { TextButton(onClick = { addMcpOpen = false }) { Text(stringResource(R.string.action_cancel)) } },
        )
    }

    pendingDeleteSkill?.let { target ->
        ConfirmDeleteDialog(
            label = target.name,
            onDismiss = { pendingDeleteSkill = null },
            onConfirm = {
                callbacks.onDeleteSkill(target.id)
                pendingDeleteSkill = null
            },
        )
    }

    pendingDeleteMcp?.let { target ->
        ConfirmDeleteDialog(
            label = target.name,
            onDismiss = { pendingDeleteMcp = null },
            onConfirm = {
                callbacks.onDeleteMcp(target.id)
                pendingDeleteMcp = null
            },
        )
    }
}

@Composable
private fun ConfirmDeleteDialog(
    label: String,
    onDismiss: () -> Unit,
    onConfirm: () -> Unit,
) {
    val semantic = LocalSokamiColors.current
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.confirm_delete_title)) },
        text = { Text(stringResource(R.string.confirm_delete_body, label)) },
        confirmButton = {
            TextButton(
                colors = ButtonDefaults.textButtonColors(contentColor = semantic.danger),
                onClick = onConfirm,
            ) { Text(stringResource(R.string.action_delete)) }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text(stringResource(R.string.action_cancel)) }
        },
    )
}

@Composable
private fun GeneralSettingsTab(
    prefs: AppPreferences,
    fileBatches: List<FileOpBatch>,
    alwaysAllowTools: Set<String>,
    callbacks: SettingsCallbacks,
) {
    val semantic = LocalSokamiColors.current
    val cs = MaterialTheme.colorScheme
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()
    var feedback by remember { mutableStateOf<String?>(null) }
    val undoBusyIds = remember { mutableStateMapOf<String, Boolean>() }

    LazyColumn(
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(16.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        item {
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(stringResource(R.string.gen_language), style = MaterialTheme.typography.titleSmall)
                SingleChoiceSegmentedButtonRow(modifier = Modifier.fillMaxWidth()) {
                    val modes = listOf(
                        AppLocaleMode.SYSTEM to R.string.gen_lang_system,
                        AppLocaleMode.ZH_CN to R.string.gen_lang_zh,
                        AppLocaleMode.EN_US to R.string.gen_lang_en,
                    )
                    modes.forEachIndexed { idx, (mode, labelRes) ->
                        SegmentedButton(
                            selected = prefs.locale == mode,
                            onClick = { callbacks.onUpdatePreferences(prefs.copy(locale = mode)) },
                            shape = SegmentedButtonDefaults.itemShape(idx, modes.size),
                        ) { Text(stringResource(labelRes), maxLines = 1) }
                    }
                }
            }
        }

        item {
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(stringResource(R.string.gen_theme), style = MaterialTheme.typography.titleSmall)
                SingleChoiceSegmentedButtonRow(modifier = Modifier.fillMaxWidth()) {
                    SegmentedButton(
                        selected = prefs.theme == ThemeMode.DARK,
                        onClick = { callbacks.onUpdatePreferences(prefs.copy(theme = ThemeMode.DARK)) },
                        shape = SegmentedButtonDefaults.itemShape(0, 2),
                    ) { Text(stringResource(R.string.gen_theme_dark)) }
                    SegmentedButton(
                        selected = prefs.theme == ThemeMode.LIGHT,
                        onClick = { callbacks.onUpdatePreferences(prefs.copy(theme = ThemeMode.LIGHT)) },
                        shape = SegmentedButtonDefaults.itemShape(1, 2),
                    ) { Text(stringResource(R.string.gen_theme_light)) }
                }
            }
        }

        item {
            Surface(shape = RoundedCornerShape(12.dp), color = cs.surfaceContainer, border = BorderStroke(1.dp, semantic.border), modifier = Modifier.fillMaxWidth()) {
                Row(modifier = Modifier.padding(12.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween) {
                    Column(modifier = Modifier.weight(1f).padding(end = 10.dp)) {
                        Text(stringResource(R.string.gen_sensitive_plain_title), style = MaterialTheme.typography.titleSmall)
                        Text(stringResource(R.string.gen_sensitive_plain_desc), style = MaterialTheme.typography.bodySmall, color = semantic.subtleText)
                    }
                    Switch(
                        checked = prefs.showSensitivePlaintext,
                        onCheckedChange = { callbacks.onUpdatePreferences(prefs.copy(showSensitivePlaintext = it)) },
                    )
                }
            }
        }

        item { HorizontalDivider(color = semantic.border) }

        item {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(stringResource(R.string.gen_always_allow_title), style = MaterialTheme.typography.titleSmall)
                if (alwaysAllowTools.isNotEmpty()) {
                    TextButton(
                        colors = ButtonDefaults.textButtonColors(contentColor = semantic.danger),
                        onClick = callbacks.onClearAlwaysAllowTools,
                    ) { Text(stringResource(R.string.gen_always_allow_clear)) }
                }
            }
        }
        val sortedAllowed = alwaysAllowTools.sorted()
        if (sortedAllowed.isEmpty()) {
            item { Text(stringResource(R.string.gen_always_allow_empty), style = MaterialTheme.typography.bodySmall, color = semantic.subtleText) }
        } else {
            items(sortedAllowed.size, key = { "aa_${sortedAllowed[it]}" }) { i ->
                val toolName = sortedAllowed[i]
                Surface(shape = RoundedCornerShape(10.dp), color = cs.surfaceContainer, border = BorderStroke(1.dp, semantic.border), modifier = Modifier.fillMaxWidth()) {
                    Row(
                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Text(toolName, style = MaterialTheme.typography.bodySmall, fontFamily = FontFamily.Monospace, modifier = Modifier.weight(1f))
                        TextButton(
                            colors = ButtonDefaults.textButtonColors(contentColor = semantic.danger),
                            onClick = { callbacks.onRevokeAlwaysAllowTool(toolName) },
                        ) { Text(stringResource(R.string.gen_always_allow_revoke)) }
                    }
                }
            }
        }

        item { HorizontalDivider(color = semantic.border) }

        item {
            Text(stringResource(R.string.gen_batches_title), style = MaterialTheme.typography.titleSmall)
            feedback?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = semantic.subtleText) }
        }
        if (fileBatches.isEmpty()) {
            item { Text(stringResource(R.string.gen_batches_empty), style = MaterialTheme.typography.bodySmall, color = semantic.subtleText) }
        }
        items(fileBatches.size, key = { "fb_${fileBatches[it].id}" }) { i ->
            val b = fileBatches[i]
            Surface(shape = RoundedCornerShape(10.dp), color = cs.surfaceContainer, border = BorderStroke(1.dp, semantic.border), modifier = Modifier.fillMaxWidth()) {
                Row(modifier = Modifier.padding(10.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween) {
                    Column(modifier = Modifier.weight(1f)) {
                        Text(b.summary, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.Medium)
                        Text(stringResource(R.string.file_batch_items_count, b.records.size), style = MaterialTheme.typography.labelSmall, color = semantic.subtleText)
                    }
                    if (b.rolledBackAt == null) {
                        val isUndoing = undoBusyIds[b.id] == true
                        OutlinedButton(
                            enabled = !isUndoing,
                            shape = RoundedCornerShape(10.dp),
                            onClick = {
                                if (undoBusyIds[b.id] == true) return@OutlinedButton
                                undoBusyIds[b.id] = true
                                scope.launch {
                                    try {
                                        feedback = callbacks.onUndoFileBatch(b.id).getOrElse { it.message ?: ctx.getString(R.string.err_undo_failed) }
                                    } finally {
                                        undoBusyIds.remove(b.id)
                                    }
                                }
                            },
                        ) {
                            Icon(Icons.AutoMirrored.Outlined.Undo, contentDescription = null, modifier = Modifier.size(14.dp))
                            Spacer(Modifier.width(4.dp))
                            Text(stringResource(R.string.file_batch_undo_all))
                        }
                    } else {
                        Text(stringResource(R.string.file_batch_undone), style = MaterialTheme.typography.labelMedium, color = semantic.success)
                    }
                }
            }
        }

        item {
            Spacer(Modifier.height(8.dp))
            Text(stringResource(R.string.gen_about), style = MaterialTheme.typography.bodySmall, color = semantic.subtleText)
        }
    }
}

@Composable
private fun ErrorCard(message: String) {
    val semantic = LocalSokamiColors.current
    Surface(
        shape = RoundedCornerShape(10.dp),
        color = semantic.dangerBg,
        border = BorderStroke(1.dp, semantic.danger.copy(alpha = 0.5f)),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Text(
            text = message,
            style = MaterialTheme.typography.bodySmall,
            color = semantic.danger,
            modifier = Modifier.padding(10.dp),
        )
    }
}
