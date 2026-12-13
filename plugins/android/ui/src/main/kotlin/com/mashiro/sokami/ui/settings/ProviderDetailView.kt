package com.mashiro.sokami.ui.settings

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.snap
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.clearText
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.foundation.text.input.setTextAndPlaceCursorAtEnd
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.mashiro.sokami.core.AuthMode
import com.mashiro.sokami.core.ModelConfig
import com.mashiro.sokami.core.ModelProtocol
import com.mashiro.sokami.core.ModelProviderConfig
import com.mashiro.sokami.core.ProviderPreset
import com.mashiro.sokami.core.ProviderPresets
import com.mashiro.sokami.ui.R
import com.mashiro.sokami.ui.chat.reasoningLabel
import com.mashiro.sokami.ui.kit.SokamiCircularWavyProgress
import com.mashiro.sokami.ui.kit.SokamiExpressiveDialog
import com.mashiro.sokami.ui.kit.SokamiIconButton
import com.mashiro.sokami.ui.kit.SokamiIcons
import com.mashiro.sokami.ui.kit.SokamiOutlinedButton
import com.mashiro.sokami.ui.kit.SokamiPrimaryButton
import com.mashiro.sokami.ui.kit.SokamiSectionHeader
import com.mashiro.sokami.ui.kit.SokamiSegmentedColumn
import com.mashiro.sokami.ui.kit.SokamiSegmentedRow
import com.mashiro.sokami.ui.kit.SokamiShapes
import com.mashiro.sokami.ui.kit.SokamiStatusPill
import com.mashiro.sokami.ui.kit.SokamiSwitch
import com.mashiro.sokami.ui.kit.SokamiTonalButton
import com.mashiro.sokami.ui.kit.SokamiTonalSecureTextField
import com.mashiro.sokami.ui.kit.SokamiTonalTextField
import com.mashiro.sokami.ui.theme.LocalReducedMotion
import com.mashiro.sokami.ui.theme.LocalSokamiColors
import com.mashiro.sokami.ui.theme.LocalSokamiHaptics
import com.mashiro.sokami.ui.theme.SokamiMonoFontFamily
import com.mashiro.sokami.ui.theme.SokamiMotion
import com.mashiro.sokami.ui.theme.tabularNums

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun ProviderDetailView(
    existing: ModelProviderConfig?,
    initialPreset: ProviderPreset?,
    uiState: ModelsSettingsUiState,
    viewModel: ModelsSettingsViewModel,
    onBack: () -> Unit,
    callbacks: ExpressiveSettingsCallbacks,
    modifier: Modifier = Modifier,
) {
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current
    val haptics = LocalSokamiHaptics.current
    val reducedMotion = LocalReducedMotion.current
    val context = LocalContext.current
    val listState = rememberLazyListState()
    val urlFocus = remember { FocusRequester() }
    val keyFocus = remember { FocusRequester() }

    val formKey = existing?.id ?: "new_${initialPreset?.id.orEmpty()}"
    val draft = remember(uiState.draft, formKey) {
        val d = uiState.draft
        if (d != null && d.formKey == formKey) d
        else ModelsSettingsViewModel.buildInitialDraft(formKey, existing, initialPreset)
    }
    LaunchedEffect(formKey) {
        viewModel.ensureDraft(existing, initialPreset)
    }

    val nameState = rememberTextFieldState(draft.name)
    val urlState = rememberTextFieldState(draft.baseUrl)
    val keyState = rememberTextFieldState(draft.apiKeyInput)

    // Keep ViewModel draft synchronized with TextFieldState so rotation & dirty checks stay accurate
    LaunchedEffect(nameState.text, urlState.text, keyState.text, formKey) {
        val n = nameState.text.toString()
        val u = urlState.text.toString()
        val k = keyState.text.toString()
        viewModel.updateDraft { cur ->
            if (cur.name == n && cur.baseUrl == u && cur.apiKeyInput == k) cur
            else cur.copy(name = n, baseUrl = u, apiKeyInput = k)
        }
    }

    var showRemotePicker by remember { mutableStateOf(false) }
    var editingModel by remember { mutableStateOf<ModelConfig?>(null) }
    var showAddModel by remember { mutableStateOf(false) }
    var showDeleteConfirm by remember { mutableStateOf(false) }
    var deletingModel by remember { mutableStateOf<ModelConfig?>(null) }
    var showRequiredError by remember(formKey) { mutableStateOf(false) }

    val currentName = nameState.text.toString().trim()
    val currentUrl = urlState.text.toString().trim()
    LaunchedEffect(currentName, currentUrl) {
        if (currentName.isNotEmpty() && currentUrl.isNotEmpty()) showRequiredError = false
    }
    val effectivePreviewUrl = remember(currentUrl, draft.protocol, draft.fullUrl) {
        if (currentUrl.isEmpty()) "" else ProviderPresets.normalizeBaseUrl(currentUrl, draft.protocol, draft.fullUrl)
    }
    val matchedPreset = remember(existing?.protocol, existing?.baseUrl) {
        if (existing == null) null
        else ProviderPresets.ALL.firstOrNull { p ->
            p.protocol == existing.protocol && hostOfUrl(p.baseUrl).equals(hostOfUrl(existing.baseUrl), ignoreCase = true)
        }
    }
    val diagSteps = existing?.id?.let { uiState.diagStepsByProvider[it] }
    LaunchedEffect(diagSteps?.size) {
        if (!diagSteps.isNullOrEmpty()) {
            listState.animateScrollToItem(0, scrollOffset = 320)
        }
    }
    val savedToast = stringResource(R.string.models_saved_toast)

    fun saveNow() {
        if (currentName.isEmpty() || currentUrl.isEmpty()) {
            haptics.reject()
            showRequiredError = true
            return
        }
        haptics.confirm()
        showRequiredError = false
        viewModel.saveProvider(
            existing = existing,
            callbacks = callbacks,
            savedToast = savedToast,
            onSaved = { saved ->
                keyState.clearText()
                urlState.setTextAndPlaceCursorAtEnd(saved.baseUrl)
            },
        )
    }

    SettingsExpressiveScaffold(
        title = existing?.name ?: stringResource(R.string.models_new_provider_title),
        showBack = true,
        onBack = onBack,
        modifier = modifier.imePadding(),
        actions = {
            SokamiPrimaryButton(
                enabled = !uiState.saving,
                hapticOnClick = false,
                onClick = { saveNow() },
                contentPadding = PaddingValues(horizontal = 16.dp, vertical = 9.dp),
            ) {
                if (uiState.saving) {
                    SokamiCircularWavyProgress(size = 15.dp, color = cs.onPrimary)
                    Spacer(Modifier.width(6.dp))
                }
                Text(stringResource(R.string.action_save), style = MaterialTheme.typography.labelLarge)
            }
        },
    ) { innerPadding ->
        LazyColumn(
            state = listState,
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding),
            contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = 6.dp, bottom = 36.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            if (existing == null) {
                item {
                    Column {
                        SokamiSectionHeader(title = stringResource(R.string.models_preset_label))
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .horizontalScroll(rememberScrollState()),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            ProviderPresets.ALL.forEach { preset ->
                                val active = currentName == preset.name && hostOfUrl(currentUrl) == hostOfUrl(preset.baseUrl)
                                SelectablePill(
                                    label = preset.name,
                                    selected = active,
                                    onClick = {
                                        haptics.segmentTick()
                                        nameState.setTextAndPlaceCursorAtEnd(preset.name)
                                        urlState.setTextAndPlaceCursorAtEnd(preset.baseUrl)
                                        viewModel.applyPreset(preset)
                                    },
                                )
                            }
                        }
                    }
                }
            }

            // Section 1: Connection Form Card
            item {
                Column {
                    SokamiSectionHeader(title = stringResource(R.string.models_section_connection))
                    Surface(
                        shape = RoundedCornerShape(24.dp),
                        color = semantic.cardSurface,
                        border = BorderStroke(if (semantic.isDark) 1.dp else 0.5.dp, semantic.border),
                        modifier = Modifier
                            .fillMaxWidth()
                            .animateContentSize(SokamiMotion.satinSpatial(reducedMotion)),
                    ) {
                        Column(
                            modifier = Modifier.padding(18.dp),
                            verticalArrangement = Arrangement.spacedBy(14.dp),
                        ) {
                            SokamiTonalTextField(
                                state = nameState,
                                label = stringResource(R.string.models_provider_name),
                                placeholder = stringResource(R.string.models_name_placeholder),
                                leadingIcon = SokamiIcons.Sparkle,
                                errorText = if (showRequiredError && currentName.isEmpty()) stringResource(R.string.models_err_required_name_url) else null,
                                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Next),
                                onKeyboardAction = {
                                    try {
                                        urlFocus.requestFocus()
                                    } catch (_: Throwable) {
                                    }
                                },
                            )

                            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                Text(
                                    text = stringResource(R.string.models_protocol_label),
                                    style = MaterialTheme.typography.labelMedium,
                                    color = cs.onSurfaceVariant,
                                    modifier = Modifier.padding(start = 4.dp),
                                )
                                FlowRow(
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                    verticalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    ModelProtocol.entries.forEach { proto ->
                                        SelectablePill(
                                            label = protocolLabel(proto),
                                            selected = draft.protocol == proto,
                                            onCardSurface = true,
                                            onClick = {
                                                haptics.segmentTick()
                                                viewModel.updateDraft { it.copy(protocol = proto) }
                                            },
                                        )
                                    }
                                }
                            }

                            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                SokamiTonalTextField(
                                    state = urlState,
                                    label = stringResource(R.string.models_base_url),
                                    placeholder = urlPlaceholderFor(draft.protocol),
                                    leadingIcon = SokamiIcons.Globe,
                                    monospace = true,
                                    errorText = if (showRequiredError && currentUrl.isEmpty()) stringResource(R.string.models_err_required_name_url) else null,
                                    focusRequester = urlFocus,
                                    keyboardOptions = KeyboardOptions(
                                        keyboardType = KeyboardType.Uri,
                                        imeAction = ImeAction.Next,
                                    ),
                                    onKeyboardAction = {
                                        try {
                                            keyFocus.requestFocus()
                                        } catch (_: Throwable) {
                                        }
                                    },
                                )
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(horizontal = 4.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                                ) {
                                    Column(modifier = Modifier.weight(1f)) {
                                        Text(
                                            text = stringResource(R.string.models_full_url_title),
                                            style = MaterialTheme.typography.bodyMedium,
                                            fontWeight = FontWeight.Medium,
                                        )
                                        Text(
                                            text = stringResource(R.string.models_full_url_desc),
                                            style = MaterialTheme.typography.bodySmall,
                                            color = cs.onSurfaceVariant,
                                        )
                                    }
                                    SokamiSwitch(
                                        checked = draft.fullUrl,
                                        onCheckedChange = { checked -> viewModel.updateDraft { it.copy(fullUrl = checked) } },
                                    )
                                }
                                if (effectivePreviewUrl.isNotEmpty()) {
                                    Text(
                                        text = stringResource(R.string.models_effective_url_fmt, effectivePreviewUrl),
                                        style = MaterialTheme.typography.labelSmall.copy(fontFamily = SokamiMonoFontFamily),
                                        color = cs.onSurfaceVariant,
                                        maxLines = 2,
                                        overflow = TextOverflow.Ellipsis,
                                        modifier = Modifier.padding(horizontal = 4.dp),
                                    )
                                }
                            }

                            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                if (existing != null && (existing.apiKeySet || existing.apiKeyUnreadable) && !draft.clearApiKey) {
                                    Row(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .padding(horizontal = 4.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                                    ) {
                                        if (existing.apiKeyUnreadable) {
                                            SokamiStatusPill(
                                                label = stringResource(R.string.models_api_key_unreadable),
                                                accentColor = semantic.danger,
                                                containerColor = semantic.dangerBg,
                                                leadingIcon = SokamiIcons.Warning,
                                                modifier = Modifier.weight(1f, fill = false),
                                            )
                                        } else {
                                            SokamiStatusPill(
                                                label = stringResource(R.string.models_api_key_set, existing.apiKeyHint.orEmpty()),
                                                accentColor = semantic.success,
                                                containerColor = semantic.successContainer,
                                                leadingIcon = SokamiIcons.Lock,
                                                modifier = Modifier.weight(1f, fill = false),
                                            )
                                        }
                                        Spacer(Modifier.weight(1f))
                                        TextButton(
                                            onClick = { viewModel.updateDraft { it.copy(clearApiKey = true) } },
                                            contentPadding = PaddingValues(horizontal = 8.dp, vertical = 2.dp),
                                        ) {
                                            Text(
                                                text = stringResource(R.string.models_api_key_clear),
                                                style = MaterialTheme.typography.labelSmall,
                                                color = cs.error,
                                                maxLines = 1,
                                            )
                                        }
                                    }
                                }
                                SokamiTonalSecureTextField(
                                    state = keyState,
                                    label = stringResource(R.string.models_api_key),
                                    placeholder = if (existing?.apiKeySet == true && !draft.clearApiKey) {
                                        stringResource(R.string.models_api_key_keep_hint)
                                    } else {
                                        "sk-..."
                                    },
                                    monospace = true,
                                    focusRequester = keyFocus,
                                    keyboardOptions = KeyboardOptions(
                                        keyboardType = KeyboardType.Password,
                                        imeAction = ImeAction.Done,
                                    ),
                                    onKeyboardAction = { saveNow() },
                                )
                            }

                            // Collapsible Advanced Options (AuthMode + Custom Headers)
                            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                                val advChevronDeg by animateFloatAsState(
                                    targetValue = if (draft.advancedExpanded) 90f else 0f,
                                    animationSpec = if (reducedMotion) snap() else SokamiMotion.snapSpatial(),
                                    label = "providerAdvChevron",
                                )
                                val advStateDesc = stringResource(
                                    if (draft.advancedExpanded) R.string.state_expanded else R.string.state_collapsed,
                                )
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .clickable {
                                            haptics.click()
                                            viewModel.updateDraft { it.copy(advancedExpanded = !it.advancedExpanded) }
                                        }
                                        .semantics { stateDescription = advStateDesc }
                                        .padding(vertical = 6.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    Icon(
                                        imageVector = SokamiIcons.ChevronRight,
                                        contentDescription = null,
                                        tint = cs.primary,
                                        modifier = Modifier
                                            .size(16.dp)
                                            .graphicsLayer { rotationZ = advChevronDeg },
                                    )
                                    Text(
                                        text = stringResource(R.string.models_advanced_options),
                                        style = MaterialTheme.typography.labelLarge,
                                        color = cs.primary,
                                    )
                                }

                                AnimatedVisibility(
                                    visible = draft.advancedExpanded,
                                    enter = if (reducedMotion) EnterTransition.None else expandVertically() + fadeIn(SokamiMotion.quickFloat()),
                                    exit = if (reducedMotion) ExitTransition.None else shrinkVertically() + fadeOut(SokamiMotion.quickFloat()),
                                ) {
                                    Column(verticalArrangement = Arrangement.spacedBy(14.dp)) {
                                        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                            Text(
                                                text = stringResource(R.string.models_auth_mode_label),
                                                style = MaterialTheme.typography.labelMedium,
                                                color = cs.onSurfaceVariant,
                                                modifier = Modifier.padding(start = 4.dp),
                                            )
                                            FlowRow(
                                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                                                verticalArrangement = Arrangement.spacedBy(8.dp),
                                            ) {
                                                AuthMode.entries.forEach { mode ->
                                                    SelectablePill(
                                                        label = authModeLabel(mode),
                                                        selected = draft.authMode == mode,
                                                        onCardSurface = true,
                                                        onClick = {
                                                            haptics.segmentTick()
                                                            viewModel.updateDraft { it.copy(authMode = mode) }
                                                        },
                                                    )
                                                }
                                            }
                                        }

                                        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                            Text(
                                                text = stringResource(R.string.models_headers_label),
                                                style = MaterialTheme.typography.labelMedium,
                                                color = cs.onSurfaceVariant,
                                                modifier = Modifier.padding(start = 4.dp),
                                            )
                                            draft.customHeaders.forEach { header ->
                                                key(header.id) {
                                                    val hNameState = rememberTextFieldState(header.name)
                                                    val hValState = rememberTextFieldState(header.value)
                                                    LaunchedEffect(hNameState.text, hValState.text) {
                                                        val hn = hNameState.text.toString()
                                                        val hv = hValState.text.toString()
                                                        viewModel.updateDraft { d ->
                                                            d.copy(
                                                                customHeaders = d.customHeaders.map {
                                                                    if (it.id == header.id) it.copy(name = hn, value = hv) else it
                                                                },
                                                            )
                                                        }
                                                    }
                                                    Row(
                                                        modifier = Modifier.fillMaxWidth(),
                                                        verticalAlignment = Alignment.CenterVertically,
                                                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                                                    ) {
                                                        SokamiTonalTextField(
                                                            state = hNameState,
                                                            placeholder = stringResource(R.string.models_header_name_hint),
                                                            minHeight = 44.dp,
                                                            monospace = true,
                                                            modifier = Modifier.weight(0.42f),
                                                        )
                                                        SokamiTonalTextField(
                                                            state = hValState,
                                                            placeholder = stringResource(R.string.models_header_value_hint),
                                                            minHeight = 44.dp,
                                                            monospace = true,
                                                            modifier = Modifier.weight(0.58f),
                                                        )
                                                        SokamiIconButton(
                                                            onClick = {
                                                                viewModel.updateDraft { d ->
                                                                    d.copy(customHeaders = d.customHeaders.filterNot { it.id == header.id })
                                                                }
                                                            },
                                                            modifier = Modifier.size(36.dp),
                                                        ) {
                                                            Icon(
                                                                SokamiIcons.Delete,
                                                                contentDescription = stringResource(R.string.action_delete),
                                                                tint = cs.error,
                                                                modifier = Modifier.size(18.dp),
                                                            )
                                                        }
                                                    }
                                                }
                                            }
                                            SokamiOutlinedButton(
                                                onClick = {
                                                    viewModel.updateDraft { d ->
                                                        d.copy(
                                                            customHeaders = d.customHeaders + HeaderDraft(d.nextHeaderId, "", ""),
                                                            nextHeaderId = d.nextHeaderId + 1,
                                                        )
                                                    }
                                                },
                                                contentPadding = PaddingValues(horizontal = 12.dp, vertical = 7.dp),
                                            ) {
                                                Icon(SokamiIcons.Add, contentDescription = null, modifier = Modifier.size(15.dp))
                                                Spacer(Modifier.width(5.dp))
                                                Text(stringResource(R.string.models_header_add), style = MaterialTheme.typography.labelMedium)
                                            }
                                        }
                                    }
                                }
                            }

                            uiState.statusMsg?.let { msg ->
                                Surface(
                                    shape = RoundedCornerShape(12.dp),
                                    color = semantic.successContainer,
                                    modifier = Modifier.fillMaxWidth(),
                                ) {
                                    Row(
                                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 9.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                                    ) {
                                        Icon(SokamiIcons.Check, contentDescription = null, tint = semantic.success, modifier = Modifier.size(15.dp))
                                        Text(msg, style = MaterialTheme.typography.labelMedium, color = semantic.success)
                                    }
                                }
                            }
                            uiState.errorMsg?.let { msg ->
                                Surface(
                                    shape = RoundedCornerShape(12.dp),
                                    color = semantic.dangerBg,
                                    modifier = Modifier.fillMaxWidth(),
                                ) {
                                    Row(
                                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 9.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                                    ) {
                                        Icon(SokamiIcons.Warning, contentDescription = null, tint = semantic.danger, modifier = Modifier.size(15.dp))
                                        Text(msg, style = MaterialTheme.typography.bodySmall, color = semantic.danger)
                                    }
                                }
                            }

                            if (existing != null) {
                                FlowRow(
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                    verticalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    SokamiOutlinedButton(
                                        enabled = !uiState.testing && !uiState.saving,
                                        onClick = {
                                            viewModel.testProvider(
                                                existing = existing,
                                                callbacks = callbacks,
                                                savedToast = savedToast,
                                                formatOk = { ms -> context.getString(R.string.models_test_ok, ms) },
                                            )
                                        },
                                        contentPadding = PaddingValues(horizontal = 14.dp, vertical = 9.dp),
                                    ) {
                                        if (uiState.testing) {
                                            SokamiCircularWavyProgress(size = 15.dp)
                                            Spacer(Modifier.width(6.dp))
                                        } else {
                                            Icon(SokamiIcons.FlashOn, contentDescription = null, modifier = Modifier.size(15.dp))
                                            Spacer(Modifier.width(5.dp))
                                        }
                                        Text(stringResource(R.string.models_test_conn), style = MaterialTheme.typography.labelMedium)
                                    }

                                    SokamiOutlinedButton(
                                        enabled = !uiState.diagnosing && !uiState.saving,
                                        onClick = {
                                            viewModel.diagnoseProvider(
                                                existing = existing,
                                                callbacks = callbacks,
                                                savedToast = savedToast,
                                            )
                                        },
                                        contentPadding = PaddingValues(horizontal = 14.dp, vertical = 9.dp),
                                    ) {
                                        if (uiState.diagnosing) {
                                            SokamiCircularWavyProgress(size = 15.dp)
                                            Spacer(Modifier.width(6.dp))
                                        } else {
                                            Icon(SokamiIcons.Shield, contentDescription = null, modifier = Modifier.size(15.dp))
                                            Spacer(Modifier.width(5.dp))
                                        }
                                        Text(stringResource(R.string.models_diagnose), style = MaterialTheme.typography.labelMedium)
                                    }
                                }

                                AnimatedVisibility(
                                    visible = !diagSteps.isNullOrEmpty(),
                                    enter = if (reducedMotion) EnterTransition.None else expandVertically() + fadeIn(SokamiMotion.quickFloat()),
                                    exit = if (reducedMotion) ExitTransition.None else shrinkVertically() + fadeOut(SokamiMotion.quickFloat()),
                                ) {
                                    diagSteps?.let { steps ->
                                        Surface(
                                            shape = RoundedCornerShape(14.dp),
                                            color = semantic.inputSurface,
                                            border = BorderStroke(0.5.dp, semantic.border),
                                            modifier = Modifier.fillMaxWidth(),
                                        ) {
                                            Column(
                                                modifier = Modifier.padding(12.dp),
                                                verticalArrangement = Arrangement.spacedBy(8.dp),
                                            ) {
                                                steps.forEach { st ->
                                                    Row(
                                                        modifier = Modifier.fillMaxWidth(),
                                                        verticalAlignment = Alignment.Top,
                                                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                                                    ) {
                                                        Icon(
                                                            imageVector = if (st.ok) SokamiIcons.Check else SokamiIcons.Warning,
                                                            contentDescription = null,
                                                            tint = if (st.ok) semantic.success else semantic.danger,
                                                            modifier = Modifier
                                                                .padding(top = 2.dp)
                                                                .size(14.dp),
                                                        )
                                                        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
                                                            Text(
                                                                text = st.name,
                                                                style = MaterialTheme.typography.labelMedium,
                                                                fontWeight = FontWeight.SemiBold,
                                                                color = if (st.ok) cs.onSurface else semantic.danger,
                                                            )
                                                            if (st.detail.isNotBlank()) {
                                                                Text(
                                                                    text = st.detail,
                                                                    style = MaterialTheme.typography.labelSmall,
                                                                    color = if (st.ok) cs.onSurfaceVariant else semantic.danger.copy(alpha = 0.88f),
                                                                )
                                                            }
                                                        }
                                                        if (st.latencyMs > 0L) {
                                                            Text(
                                                                text = "${st.latencyMs}ms",
                                                                style = MaterialTheme.typography.labelSmall.tabularNums(),
                                                                color = cs.onSurfaceVariant,
                                                            )
                                                        }
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }

            // Section 2: Models List
            if (existing == null) {
                item {
                    Surface(
                        shape = RoundedCornerShape(18.dp),
                        color = semantic.cardSurface,
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text(
                            text = stringResource(R.string.models_save_first_hint),
                            style = MaterialTheme.typography.bodySmall,
                            color = cs.onSurfaceVariant,
                            modifier = Modifier.padding(16.dp),
                        )
                    }
                }
            } else {
                item {
                    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        SokamiSectionHeader(
                            title = "${stringResource(R.string.models_section_models)} (${existing.models.size})",
                        )
                        if (existing.models.isNotEmpty()) {
                            FlowRow(
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                                verticalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                SokamiTonalButton(
                                    onClick = { showRemotePicker = true },
                                    contentPadding = PaddingValues(horizontal = 13.dp, vertical = 8.dp),
                                ) {
                                    Icon(SokamiIcons.Refresh, contentDescription = null, modifier = Modifier.size(15.dp))
                                    Spacer(Modifier.width(5.dp))
                                    Text(stringResource(R.string.models_fetch_list), style = MaterialTheme.typography.labelMedium)
                                }
                                SokamiOutlinedButton(
                                    onClick = { showAddModel = true },
                                    contentPadding = PaddingValues(horizontal = 13.dp, vertical = 8.dp),
                                ) {
                                    Icon(SokamiIcons.Add, contentDescription = null, modifier = Modifier.size(15.dp))
                                    Spacer(Modifier.width(4.dp))
                                    Text(stringResource(R.string.models_add_manual), style = MaterialTheme.typography.labelMedium)
                                }
                            }
                        }

                        if (existing.models.isEmpty()) {
                            Surface(
                                shape = RoundedCornerShape(22.dp),
                                color = semantic.cardSurface,
                                border = BorderStroke(if (semantic.isDark) 1.dp else 0.5.dp, semantic.border),
                                modifier = Modifier.fillMaxWidth(),
                            ) {
                                Column(
                                    modifier = Modifier.padding(20.dp),
                                    horizontalAlignment = Alignment.CenterHorizontally,
                                    verticalArrangement = Arrangement.spacedBy(12.dp),
                                ) {
                                    Text(
                                        text = stringResource(R.string.models_no_models_yet),
                                        style = MaterialTheme.typography.bodyMedium,
                                        color = cs.onSurfaceVariant,
                                    )
                                    FlowRow(
                                        horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
                                        verticalArrangement = Arrangement.spacedBy(8.dp),
                                    ) {
                                        SokamiTonalButton(onClick = { showRemotePicker = true }) {
                                            Icon(SokamiIcons.Refresh, contentDescription = null, modifier = Modifier.size(15.dp))
                                            Spacer(Modifier.width(5.dp))
                                            Text(stringResource(R.string.models_fetch_list))
                                        }
                                        SokamiOutlinedButton(onClick = { showAddModel = true }) {
                                            Icon(SokamiIcons.Add, contentDescription = null, modifier = Modifier.size(15.dp))
                                            Spacer(Modifier.width(5.dp))
                                            Text(stringResource(R.string.models_add_manual))
                                        }
                                        if (matchedPreset != null && matchedPreset.models.isNotEmpty()) {
                                            SokamiOutlinedButton(
                                                enabled = !uiState.importingPreset,
                                                onClick = {
                                                    viewModel.importPresetModels(
                                                        providerId = existing.id,
                                                        preset = matchedPreset,
                                                        callbacks = callbacks,
                                                        formatImported = { n -> context.getString(R.string.models_fetched_fmt, n) },
                                                    )
                                                },
                                            ) {
                                                Icon(SokamiIcons.Sparkle, contentDescription = null, modifier = Modifier.size(15.dp))
                                                Spacer(Modifier.width(5.dp))
                                                Text(stringResource(R.string.models_import_preset_fmt, matchedPreset.models.size))
                                            }
                                        }
                                    }
                                }
                            }
                        } else {
                            SokamiSegmentedColumn {
                                existing.models.forEachIndexed { idx, m ->
                                    val ping = uiState.modelPings[m.id]
                                    val protoBadge = m.protocol?.takeIf { it != existing.protocol }?.let { protocolLabel(it) }
                                    val reasonText = if (m.reasoningLevels.isEmpty()) {
                                        stringResource(R.string.models_reasoning_none)
                                    } else {
                                        m.reasoningLevels.joinToString(" / ") { context.getString(it.reasoningLabel()) }
                                    }
                                    val pingLine = when (ping) {
                                        is ModelPingResult.Ok -> "\n✓ ${context.getString(R.string.models_test_ok, ping.latencyMs)}"
                                        is ModelPingResult.Err -> "\n✕ ${ping.message}"
                                        else -> ""
                                    }
                                    val headline = if (protoBadge != null) "${m.name}  [$protoBadge]" else m.name
                                    SokamiSegmentedRow(
                                        index = idx,
                                        count = existing.models.size,
                                        headline = headline,
                                        supporting = "${m.modelId} · ${formatTokenCount(m.contextWindow)} / ${formatTokenCount(m.maxOutputTokens)} · $reasonText$pingLine",
                                        trailing = {
                                            Row(
                                                verticalAlignment = Alignment.CenterVertically,
                                                horizontalArrangement = Arrangement.spacedBy(2.dp),
                                            ) {
                                                SokamiIconButton(
                                                    enabled = ping !is ModelPingResult.Running,
                                                    onClick = { viewModel.pingModel(existing.id, m.id, callbacks) },
                                                    modifier = Modifier.size(36.dp),
                                                ) {
                                                    if (ping is ModelPingResult.Running) {
                                                        SokamiCircularWavyProgress(size = 16.dp)
                                                    } else {
                                                        Icon(
                                                            imageVector = SokamiIcons.FlashOn,
                                                            contentDescription = stringResource(R.string.models_test_conn),
                                                            tint = when (ping) {
                                                                is ModelPingResult.Ok -> semantic.success
                                                                is ModelPingResult.Err -> semantic.danger
                                                                else -> cs.onSurfaceVariant
                                                            },
                                                            modifier = Modifier.size(18.dp),
                                                        )
                                                    }
                                                }
                                                SokamiIconButton(
                                                    onClick = {
                                                        haptics.reject()
                                                        deletingModel = m
                                                    },
                                                    hapticClick = false,
                                                    modifier = Modifier.size(36.dp),
                                                ) {
                                                    Icon(
                                                        imageVector = SokamiIcons.Delete,
                                                        contentDescription = stringResource(R.string.action_delete),
                                                        tint = cs.error,
                                                        modifier = Modifier.size(18.dp),
                                                    )
                                                }
                                            }
                                        },
                                        onClick = { editingModel = m },
                                    )
                                }
                            }
                        }
                    }
                }

                // Section 3: Danger Zone
                item {
                    SokamiSegmentedColumn(
                        title = stringResource(R.string.models_section_danger),
                        titleColor = semantic.danger,
                    ) {
                        SokamiSegmentedRow(
                            index = 0,
                            count = 1,
                            headline = stringResource(R.string.models_delete_provider_btn),
                            headlineColor = semantic.danger,
                            supporting = existing.name,
                            leadingIcon = SokamiIcons.Delete,
                            leadingBadgeShape = SokamiShapes.DangerBadge,
                            leadingBadgeColor = semantic.dangerBg,
                            leadingTint = semantic.danger,
                            onClick = { showDeleteConfirm = true },
                        )
                    }
                }
            }
        }
    }

    if (showRemotePicker && existing != null) {
        RemoteModelsPickerSheet(
            provider = existing,
            callbacks = callbacks,
            onAdded = { count ->
                viewModel.setStatusMessage(context.getString(R.string.models_fetched_fmt, count))
                showRemotePicker = false
            },
            onOpenManual = {
                showRemotePicker = false
                showAddModel = true
            },
            onDismiss = { showRemotePicker = false },
        )
    }

    val modelSheetTarget = editingModel
    if ((showAddModel || modelSheetTarget != null) && existing != null) {
        ModelEditorSheet(
            provider = existing,
            existingModel = modelSheetTarget,
            callbacks = callbacks,
            onSaved = {
                showAddModel = false
                editingModel = null
            },
            onDismiss = {
                showAddModel = false
                editingModel = null
            },
        )
    }

    val targetDeleteModel = deletingModel
    if (targetDeleteModel != null) {
        SokamiExpressiveDialog(
            onDismissRequest = { deletingModel = null },
            title = stringResource(R.string.confirm_delete_title),
            body = stringResource(R.string.confirm_delete_body, targetDeleteModel.name),
            icon = SokamiIcons.Delete,
            destructive = true,
            confirmLabel = stringResource(R.string.action_delete),
            dismissLabel = stringResource(R.string.action_cancel),
            onConfirm = {
                val id = targetDeleteModel.id
                deletingModel = null
                viewModel.deleteModel(id, callbacks)
            },
        )
    }

    if (showDeleteConfirm && existing != null) {
        SokamiExpressiveDialog(
            onDismissRequest = { showDeleteConfirm = false },
            title = stringResource(R.string.models_delete_provider_title),
            body = stringResource(R.string.models_delete_provider_body, existing.name, existing.models.size),
            icon = SokamiIcons.Delete,
            destructive = true,
            confirmLabel = stringResource(R.string.action_delete),
            dismissLabel = stringResource(R.string.action_cancel),
            onConfirm = {
                showDeleteConfirm = false
                viewModel.deleteProvider(existing.id, callbacks)
            },
        )
    }
}
