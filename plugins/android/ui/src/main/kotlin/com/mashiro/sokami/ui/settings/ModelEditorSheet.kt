package com.mashiro.sokami.ui.settings

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.snap
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.foundation.text.input.setTextAndPlaceCursorAtEnd
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import com.mashiro.sokami.core.AuthMode
import com.mashiro.sokami.core.ModelConfig
import com.mashiro.sokami.core.ModelProtocol
import com.mashiro.sokami.core.ModelProviderConfig
import com.mashiro.sokami.core.ProviderPresets
import com.mashiro.sokami.core.ReasoningLevel
import com.mashiro.sokami.ui.R
import com.mashiro.sokami.ui.chat.reasoningLabel
import com.mashiro.sokami.ui.kit.SokamiCircularWavyProgress
import com.mashiro.sokami.ui.kit.SokamiIcons
import com.mashiro.sokami.ui.kit.SokamiModalBottomSheet
import com.mashiro.sokami.ui.kit.SokamiOutlinedButton
import com.mashiro.sokami.ui.kit.SokamiPrimaryButton
import com.mashiro.sokami.ui.kit.SokamiSwitch
import com.mashiro.sokami.ui.kit.SokamiTonalTextField
import com.mashiro.sokami.ui.theme.LocalReducedMotion
import com.mashiro.sokami.ui.theme.LocalSokamiColors
import com.mashiro.sokami.ui.theme.LocalSokamiHaptics
import com.mashiro.sokami.ui.theme.SokamiMotion
import kotlinx.coroutines.launch


@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun ModelEditorSheet(
    provider: ModelProviderConfig,
    existingModel: ModelConfig?,
    callbacks: ExpressiveSettingsCallbacks,
    onSaved: () -> Unit,
    onDismiss: () -> Unit,
) {
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current
    val haptics = LocalSokamiHaptics.current
    val reducedMotion = LocalReducedMotion.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val nameFocus = remember { FocusRequester() }
    val ctxFocus = remember { FocusRequester() }
    val maxOutFocus = remember { FocusRequester() }

    val isAdding = existingModel == null
    val modelIdState = rememberTextFieldState(existingModel?.modelId.orEmpty())
    val nameState = rememberTextFieldState(existingModel?.name.orEmpty())
    val ctxState = rememberTextFieldState((existingModel?.contextWindow ?: 128_000).toString())
    val maxOutState = rememberTextFieldState((existingModel?.maxOutputTokens ?: 8_192).toString())
    val urlOverrideState = rememberTextFieldState(existingModel?.baseUrl.orEmpty())

    var protocolOverride by remember(existingModel?.id) { mutableStateOf(existingModel?.protocol) }
    var fullUrlOverride by remember(existingModel?.id) { mutableStateOf(existingModel?.fullUrl ?: false) }
    var authOverride by remember(existingModel?.id) { mutableStateOf(existingModel?.authMode) }
    var selectedReasoning by remember(existingModel?.id) {
        mutableStateOf(existingModel?.reasoningLevels?.toSet().orEmpty())
    }
    var userEditedMetadata by remember(existingModel?.id) { mutableStateOf(!isAdding) }
    var advancedExpanded by remember(existingModel?.id) {
        mutableStateOf(!existingModel?.baseUrl.isNullOrBlank() || existingModel?.authMode != null)
    }
    var saving by remember { mutableStateOf(false) }
    var formErr by remember { mutableStateOf<String?>(null) }
    var ctxInvalid by remember(existingModel?.id) { mutableStateOf(false) }
    var maxOutInvalid by remember(existingModel?.id) { mutableStateOf(false) }

    LaunchedEffect(ctxState.text) { ctxInvalid = false }
    LaunchedEffect(maxOutState.text) { maxOutInvalid = false }

    var lastInferredCtx by remember(existingModel?.id) { mutableStateOf(ctxState.text.toString()) }
    var lastInferredMaxOut by remember(existingModel?.id) { mutableStateOf(maxOutState.text.toString()) }
    LaunchedEffect(ctxState.text, maxOutState.text) {
        if (isAdding && !userEditedMetadata) {
            if (ctxState.text.toString() != lastInferredCtx || maxOutState.text.toString() != lastInferredMaxOut) {
                userEditedMetadata = true
            }
        }
    }

    // Auto-infer sensible defaults while typing a new Model ID (until user edits manually)
    val typedModelId = modelIdState.text.toString().trim()
    LaunchedEffect(typedModelId) {
        if (isAdding && !userEditedMetadata && typedModelId.length >= 3) {
            val inferred = ProviderPresets.inferModelDefaults(typedModelId)
            val nextCtx = inferred.contextWindow.toString()
            val nextMaxOut = inferred.maxOutputTokens.toString()
            lastInferredCtx = nextCtx
            lastInferredMaxOut = nextMaxOut
            ctxState.setTextAndPlaceCursorAtEnd(nextCtx)
            maxOutState.setTextAndPlaceCursorAtEnd(nextMaxOut)
            selectedReasoning = inferred.reasoningLevels.toSet()
        }
    }

    val selectableReasoning = listOf(
        ReasoningLevel.MINIMAL,
        ReasoningLevel.LOW,
        ReasoningLevel.MEDIUM,
        ReasoningLevel.HIGH,
        ReasoningLevel.XHIGH,
        ReasoningLevel.MAX,
    )

    SokamiModalBottomSheet(onDismissRequest = { if (!saving) onDismiss() }) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text(
                text = stringResource(if (isAdding) R.string.models_add_model else R.string.models_edit_model),
                style = MaterialTheme.typography.titleLarge,
            )

            SokamiTonalTextField(
                state = modelIdState,
                label = stringResource(R.string.models_model_id),
                placeholder = "gpt-5.2 / claude-sonnet-4-6 / deepseek-chat",
                leadingIcon = SokamiIcons.Code,
                containerColor = semantic.cardSurface,
                monospace = true,
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Next),
                onKeyboardAction = {
                    try {
                        nameFocus.requestFocus()
                    } catch (_: Throwable) {
                    }
                },
            )

            SokamiTonalTextField(
                state = nameState,
                label = stringResource(R.string.models_model_name),
                placeholder = typedModelId.ifEmpty { stringResource(R.string.models_display_name_hint) },
                leadingIcon = SokamiIcons.Sparkle,
                containerColor = semantic.cardSurface,
                focusRequester = nameFocus,
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Next),
                onKeyboardAction = {
                    try {
                        ctxFocus.requestFocus()
                    } catch (_: Throwable) {
                    }
                },
            )

            // Protocol override selector
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(
                    text = stringResource(R.string.models_protocol_label),
                    style = MaterialTheme.typography.labelMedium,
                    color = cs.onSurfaceVariant,
                    modifier = Modifier.padding(start = 4.dp),
                )
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    SelectablePill(
                        label = "${stringResource(R.string.models_protocol_follow_provider)} (${protocolLabel(provider.protocol)})",
                        selected = protocolOverride == null,
                        onClick = {
                            haptics.segmentTick()
                            protocolOverride = null
                        },
                    )
                    ModelProtocol.entries.forEach { proto ->
                        SelectablePill(
                            label = protocolLabel(proto),
                            selected = protocolOverride == proto,
                            onClick = {
                                haptics.segmentTick()
                                protocolOverride = proto
                            },
                        )
                    }
                }
            }

            // Context window & Max output side-by-side
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
                verticalAlignment = Alignment.Top,
            ) {
                val ctxVal = ctxState.text.toString().trim().toIntOrNull()
                val outVal = maxOutState.text.toString().trim().toIntOrNull()
                SokamiTonalTextField(
                    state = ctxState,
                    label = buildString {
                        append(stringResource(R.string.models_context_window))
                        if (ctxVal != null && ctxVal > 0) append(" (${formatTokenCount(ctxVal)})")
                    },
                    containerColor = semantic.cardSurface,
                    monospace = true,
                    errorText = if (ctxInvalid) stringResource(R.string.models_err_invalid_number) else null,
                    focusRequester = ctxFocus,
                    keyboardOptions = KeyboardOptions(
                        keyboardType = KeyboardType.Number,
                        imeAction = ImeAction.Next,
                    ),
                    onKeyboardAction = {
                        try {
                            maxOutFocus.requestFocus()
                        } catch (_: Throwable) {
                        }
                    },
                    modifier = Modifier.weight(1f),
                )
                SokamiTonalTextField(
                    state = maxOutState,
                    label = buildString {
                        append(stringResource(R.string.models_max_output))
                        if (outVal != null && outVal > 0) append(" (${formatTokenCount(outVal)})")
                    },
                    containerColor = semantic.cardSurface,
                    monospace = true,
                    errorText = if (maxOutInvalid) stringResource(R.string.models_err_invalid_number) else null,
                    focusRequester = maxOutFocus,
                    keyboardOptions = KeyboardOptions(
                        keyboardType = KeyboardType.Number,
                        imeAction = ImeAction.Done,
                    ),
                    modifier = Modifier.weight(1f),
                )
            }

            // Reasoning effort levels multi-select
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(
                    text = stringResource(R.string.models_reasoning_levels),
                    style = MaterialTheme.typography.labelMedium,
                    color = cs.onSurfaceVariant,
                    modifier = Modifier.padding(start = 4.dp),
                )
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    selectableReasoning.forEach { lvl ->
                        val active = lvl in selectedReasoning
                        SelectablePill(
                            label = stringResource(lvl.reasoningLabel()),
                            selected = active,
                            onClick = {
                                haptics.toggle(!active)
                                userEditedMetadata = true
                                selectedReasoning = if (active) selectedReasoning - lvl else selectedReasoning + lvl
                            },
                        )
                    }
                }
            }

            // Collapsible Advanced Model Overrides (Base URL, Full URL, AuthMode)
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                val modelAdvChevronDeg by animateFloatAsState(
                    targetValue = if (advancedExpanded) 90f else 0f,
                    animationSpec = if (reducedMotion) snap() else SokamiMotion.snapSpatial(),
                    label = "modelAdvChevron",
                )
                val modelAdvDesc = stringResource(
                    if (advancedExpanded) R.string.state_expanded else R.string.state_collapsed,
                )
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clickable {
                            haptics.click()
                            advancedExpanded = !advancedExpanded
                        }
                        .semantics { stateDescription = modelAdvDesc }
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
                            .graphicsLayer { rotationZ = modelAdvChevronDeg },
                    )
                    Text(
                        text = stringResource(R.string.models_advanced_options),
                        style = MaterialTheme.typography.labelLarge,
                        color = cs.primary,
                    )
                }

                AnimatedVisibility(
                    visible = advancedExpanded,
                    enter = if (reducedMotion) EnterTransition.None else expandVertically() + fadeIn(SokamiMotion.quickFloat()),
                    exit = if (reducedMotion) ExitTransition.None else shrinkVertically() + fadeOut(SokamiMotion.quickFloat()),
                ) {
                    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        SokamiTonalTextField(
                            state = urlOverrideState,
                            label = stringResource(R.string.models_model_url_override),
                            placeholder = provider.baseUrl,
                            leadingIcon = SokamiIcons.Globe,
                            containerColor = semantic.cardSurface,
                            monospace = true,
                            keyboardOptions = KeyboardOptions(
                                keyboardType = KeyboardType.Uri,
                                imeAction = ImeAction.Done,
                            ),
                        )
                        if (urlOverrideState.text.isNotBlank()) {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 4.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.SpaceBetween,
                            ) {
                                Text(
                                    text = stringResource(R.string.models_full_url_title),
                                    style = MaterialTheme.typography.bodyMedium,
                                )
                                SokamiSwitch(checked = fullUrlOverride, onCheckedChange = { fullUrlOverride = it })
                            }
                        }
                        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            Text(
                                text = stringResource(R.string.models_auth_mode_label),
                                style = MaterialTheme.typography.labelMedium,
                                color = cs.onSurfaceVariant,
                                modifier = Modifier.padding(start = 4.dp),
                            )
                            FlowRow(
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                                verticalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                SelectablePill(
                                    label = stringResource(R.string.models_protocol_follow_provider),
                                    selected = authOverride == null,
                                    onClick = { authOverride = null },
                                )
                                AuthMode.entries.forEach { m ->
                                    SelectablePill(
                                        label = authModeLabel(m),
                                        selected = authOverride == m,
                                        onClick = { authOverride = m },
                                    )
                                }
                            }
                        }
                    }
                }
            }

            formErr?.let { err ->
                Text(err, style = MaterialTheme.typography.bodySmall, color = semantic.danger)
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
            ) {
                SokamiOutlinedButton(enabled = !saving, onClick = onDismiss) {
                    Text(stringResource(R.string.action_cancel))
                }
                SokamiPrimaryButton(
                    enabled = !saving && typedModelId.isNotEmpty(),
                    hapticOnClick = false,
                    onClick = {
                        val rawCtx = ctxState.text.toString().trim()
                        val rawOut = maxOutState.text.toString().trim()
                        val defaults = ProviderPresets.inferModelDefaults(typedModelId)
                        val parsedCtx = if (rawCtx.isEmpty()) defaults.contextWindow else rawCtx.toIntOrNull()?.takeIf { it > 0 }
                        val parsedOut = if (rawOut.isEmpty()) defaults.maxOutputTokens else rawOut.toIntOrNull()?.takeIf { it > 0 }
                        if (parsedCtx == null || parsedOut == null) {
                            haptics.reject()
                            ctxInvalid = parsedCtx == null
                            maxOutInvalid = parsedOut == null
                            return@SokamiPrimaryButton
                        }
                        haptics.confirm()
                        scope.launch {
                            saving = true
                            formErr = null
                            val cleanName = nameState.text.toString().trim().ifEmpty { typedModelId }
                            val orderedReasoning = selectableReasoning.filter { it in selectedReasoning }
                            val urlOv = urlOverrideState.text.toString().trim().takeIf { it.isNotEmpty() }
                            callbacks.onSaveModel(
                                existingModel?.id,
                                provider.id,
                                typedModelId,
                                cleanName,
                                parsedCtx,
                                parsedOut,
                                orderedReasoning,
                                protocolOverride,
                                urlOv,
                                urlOv != null && fullUrlOverride,
                                authOverride,
                            ).fold(
                                onSuccess = { onSaved() },
                                onFailure = { e -> formErr = e.message ?: context.getString(R.string.models_err_save_failed) },
                            )
                            saving = false
                        }
                    },
                ) {
                    if (saving) {
                        SokamiCircularWavyProgress(size = 15.dp, color = cs.onPrimary)
                        Spacer(Modifier.width(6.dp))
                    }
                    Text(stringResource(if (isAdding) R.string.action_add else R.string.action_save))
                }
            }

            Spacer(Modifier.height(10.dp))
        }
    }
}

/** Crisp MD3E selectable pill used for protocol, auth mode, preset, and reasoning toggles. */
