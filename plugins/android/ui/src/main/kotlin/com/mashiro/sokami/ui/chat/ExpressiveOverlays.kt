package com.mashiro.sokami.ui.chat

import android.graphics.BitmapFactory
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
import androidx.compose.animation.animateContentSize
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.clearText
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ExperimentalMaterial3ExpressiveApi
import androidx.compose.material3.Icon
import androidx.compose.material3.ListItemDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.mashiro.sokami.core.ApprovalDecision
import com.mashiro.sokami.core.BackendKind
import com.mashiro.sokami.core.ClarificationAnswer
import com.mashiro.sokami.core.ModelConfig
import com.mashiro.sokami.core.ModelProviderConfig
import com.mashiro.sokami.core.PendingApproval
import com.mashiro.sokami.core.PendingClarification
import com.mashiro.sokami.core.PendingPlan
import com.mashiro.sokami.core.PlanDecision
import com.mashiro.sokami.core.PermissionMode
import com.mashiro.sokami.core.ReasoningLevel
import com.mashiro.sokami.core.RiskLevel
import com.mashiro.sokami.core.VirtualDisplayStatus
import com.mashiro.sokami.ui.R
import com.mashiro.sokami.ui.kit.SokamiConnectedButtonGroup
import com.mashiro.sokami.ui.kit.SokamiDangerButton
import com.mashiro.sokami.ui.kit.SokamiHighRiskConfirmStack
import com.mashiro.sokami.ui.kit.SokamiIcons
import com.mashiro.sokami.ui.kit.SokamiLinearWavyProgress
import com.mashiro.sokami.ui.kit.SokamiMenuAction
import com.mashiro.sokami.ui.kit.SokamiModalBottomSheet
import com.mashiro.sokami.ui.kit.SokamiOutlinedButton
import com.mashiro.sokami.ui.kit.SokamiPrimaryButton
import com.mashiro.sokami.ui.kit.SokamiSearchPill
import com.mashiro.sokami.ui.kit.SokamiSectionHeader
import com.mashiro.sokami.ui.kit.SokamiSegmentOption
import com.mashiro.sokami.ui.kit.SokamiSegmentedRow
import com.mashiro.sokami.ui.kit.SokamiShapeBadge
import com.mashiro.sokami.ui.kit.SokamiShapes
import com.mashiro.sokami.ui.kit.SokamiSplitButton
import com.mashiro.sokami.ui.kit.SokamiStatusPill
import com.mashiro.sokami.ui.kit.SokamiToggleChip
import com.mashiro.sokami.ui.kit.SokamiTonalButton
import com.mashiro.sokami.ui.kit.SokamiTonalTextField
import com.mashiro.sokami.ui.markdown.SokamiMarkdown
import com.mashiro.sokami.ui.theme.LocalReducedMotion
import com.mashiro.sokami.ui.theme.LocalSokamiColors
import com.mashiro.sokami.ui.theme.LocalSokamiHaptics
import com.mashiro.sokami.ui.theme.SokamiMonoFontFamily
import com.mashiro.sokami.ui.theme.SokamiMotion
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.coroutines.delay

internal fun reasoningRows(levels: List<ReasoningLevel>, columns: Int): List<List<ReasoningLevel>> {
    val rows = (levels.size + columns - 1) / columns
    return List(rows) { row ->
        val start = (levels.size * row + rows - 1) / rows
        val end = (levels.size * (row + 1) + rows - 1) / rows
        levels.subList(start, end)
    }
}

/**
 * Interactive Model & Reasoning Level bottom sheet:
 * - State-based search bar (`TextFieldState`)
 * - Provider-grouped `SokamiSegmentedRow` list with context-window badges
 * - Connected `SokamiConnectedButtonGroup` for reasoning effort levels
 */
@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@Composable
fun ModelAndBackendSheet(
    providers: List<ModelProviderConfig>,
    currentModelId: String,
    currentReasoning: ReasoningLevel,
    onSelectModel: (model: ModelConfig, reasoning: ReasoningLevel) -> Unit,
    onOpenModelSettings: () -> Unit,
    onDismiss: () -> Unit,
    backendKind: BackendKind = BackendKind.LOCAL,
    onSwitchBackend: ((BackendKind) -> Unit)? = null,
) {
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current
    val haptics = LocalSokamiHaptics.current
    val searchState = rememberTextFieldState()
    val query = searchState.text.toString().trim()
    val sheetListMaxHeight = (LocalConfiguration.current.screenHeightDp.dp * 0.45f).coerceIn(180.dp, 420.dp)

    val allModels = remember(providers) { providers.flatMap { p -> p.models.map { it to p.name } } }
    val hasAnyModels = allModels.isNotEmpty()
    val selectedModel = allModels.firstOrNull { it.first.id == currentModelId || it.first.modelId == currentModelId }?.first
        ?: allModels.firstOrNull()?.first
    val modelReasoningChoices = remember(selectedModel) {
        val raw = selectedModel?.reasoningLevels.orEmpty()
        if (raw.isEmpty()) emptyList()
        else if (ReasoningLevel.OFF in raw) raw
        else listOf(ReasoningLevel.OFF) + raw
    }
    var chosenReasoning by remember(currentReasoning, selectedModel, modelReasoningChoices) {
        mutableStateOf(
            if (modelReasoningChoices.isNotEmpty() && currentReasoning !in modelReasoningChoices) {
                ReasoningLevel.pickDefault(selectedModel!!.reasoningLevels)
            } else {
                currentReasoning
            },
        )
    }

    val filteredProviders = remember(providers, query) {
        if (query.isEmpty()) providers
        else providers.mapNotNull { p ->
            val matching = p.models.filter {
                it.name.contains(query, ignoreCase = true) ||
                    it.modelId.contains(query, ignoreCase = true) ||
                    p.name.contains(query, ignoreCase = true)
            }
            if (matching.isEmpty()) null else p.copy(models = matching)
        }
    }

    SokamiModalBottomSheet(onDismissRequest = onDismiss) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 20.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = stringResource(R.string.chat_model_picker_title),
                    style = MaterialTheme.typography.titleLarge,
                    modifier = Modifier.weight(1f),
                )
                if (hasAnyModels) {
                    TextButton(onClick = {
                        haptics.click()
                        onDismiss()
                        onOpenModelSettings()
                    }) {
                        Text(
                            stringResource(
                                if (backendKind == BackendKind.REMOTE) R.string.settings_tab_remote else R.string.models_manage,
                            ),
                        )
                    }
                }
            }

            if (onSwitchBackend != null) {
                SokamiConnectedButtonGroup(
                    options = listOf(
                        SokamiSegmentOption(BackendKind.LOCAL, stringResource(R.string.backend_local), SokamiIcons.Phone),
                        SokamiSegmentOption(BackendKind.REMOTE, stringResource(R.string.backend_remote), SokamiIcons.Desktop),
                    ),
                    selected = backendKind,
                    onSelect = onSwitchBackend,
                    onCardSurface = false,
                    modifier = Modifier.fillMaxWidth(),
                )
            }

            if (backendKind == BackendKind.REMOTE) {
                Text(
                    text = stringResource(R.string.chat_model_remote_managed_hint),
                    style = MaterialTheme.typography.bodySmall,
                    color = cs.onSurfaceVariant,
                )
            }

            if (hasAnyModels) {
                SokamiSearchPill(
                    state = searchState,
                    placeholder = stringResource(R.string.chat_model_search_hint),
                    containerColor = semantic.cardSurface,
                )
            }

            // Reasoning level selector shown strictly for models that declare reasoning support
            if (modelReasoningChoices.isNotEmpty()) {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(
                        text = stringResource(R.string.new_session_reasoning),
                        style = MaterialTheme.typography.labelLarge,
                        color = cs.primary,
                    )
                    BoxWithConstraints(Modifier.fillMaxWidth()) {
                        val columns = (maxWidth.value / (88f * LocalDensity.current.fontScale)).toInt().coerceIn(1, 5)
                        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            for (row in reasoningRows(modelReasoningChoices, columns)) {
                                SokamiConnectedButtonGroup(
                                    options = row.map { lvl -> SokamiSegmentOption(lvl, stringResource(lvl.reasoningLabel())) },
                                    selected = chosenReasoning,
                                    onSelect = { next ->
                                        chosenReasoning = next
                                        if (selectedModel != null) onSelectModel(selectedModel, next)
                                    },
                                    onCardSurface = false,
                                    modifier = Modifier.fillMaxWidth(),
                                )
                            }
                        }
                    }
                }
            }

            if (!hasAnyModels) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(vertical = 24.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    SokamiShapeBadge(
                        icon = SokamiIcons.Sparkle,
                        shape = SokamiShapes.CookieBadge,
                        containerColor = cs.primaryContainer,
                        contentColor = cs.onPrimaryContainer,
                        size = 48.dp,
                        iconSize = 22.dp,
                    )
                    Text(
                        text = stringResource(R.string.new_session_no_models),
                        style = MaterialTheme.typography.bodyMedium,
                        color = cs.onSurfaceVariant,
                    )
                    SokamiPrimaryButton(
                        onClick = {
                            onDismiss()
                            onOpenModelSettings()
                        },
                    ) {
                        Icon(
                            if (backendKind == BackendKind.REMOTE) SokamiIcons.Desktop else SokamiIcons.Add,
                            contentDescription = null,
                            modifier = Modifier.size(16.dp),
                        )
                        Spacer(Modifier.width(6.dp))
                        Text(
                            stringResource(
                                if (backendKind == BackendKind.REMOTE) R.string.settings_tab_remote else R.string.empty_local_open_models,
                            ),
                        )
                    }
                }
            } else if (filteredProviders.isEmpty()) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(vertical = 24.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    SokamiShapeBadge(
                        icon = SokamiIcons.Search,
                        shape = SokamiShapes.CookieBadge,
                        containerColor = cs.secondaryContainer,
                        contentColor = cs.onSecondaryContainer,
                        size = 44.dp,
                        iconSize = 20.dp,
                    )
                    Text(
                        text = stringResource(R.string.models_remote_no_match),
                        style = MaterialTheme.typography.bodyMedium,
                        color = cs.onSurfaceVariant,
                    )
                    SokamiTonalButton(
                        onClick = { searchState.clearText() },
                    ) {
                        Text(stringResource(R.string.models_clear_search))
                    }
                }
            } else {
                LazyColumn(
                    modifier = Modifier
                        .fillMaxWidth()
                        .weight(1f, fill = false)
                        .heightIn(max = sheetListMaxHeight),
                    verticalArrangement = Arrangement.spacedBy(ListItemDefaults.SegmentedGap),
                ) {
                    filteredProviders.forEachIndexed { pIdx, provider ->
                        item(key = "hdr_${provider.id}") {
                            SokamiSectionHeader(
                                title = provider.name,
                                color = cs.primary,
                                modifier = Modifier.padding(top = if (pIdx == 0) 2.dp else 12.dp, bottom = 4.dp),
                            )
                        }
                        itemsIndexed(provider.models, key = { _, m -> "${provider.id}_${m.id}" }) { idx, model ->
                            val isSelected = model.id == currentModelId || model.modelId == currentModelId
                            val meta = if (model.contextWindow > 0) {
                                "${model.modelId} · ${model.contextWindow / 1000}K ctx"
                            } else {
                                model.modelId
                            }
                            SokamiSegmentedRow(
                                index = idx,
                                count = provider.models.size,
                                headline = model.name.ifBlank { model.modelId },
                                supporting = meta,
                                selected = isSelected,
                                trailing = if (isSelected) {
                                    {
                                        Icon(
                                            SokamiIcons.Check,
                                            contentDescription = null,
                                            tint = cs.onPrimaryContainer,
                                            modifier = Modifier.size(18.dp),
                                        )
                                    }
                                } else {
                                    null
                                },
                                onClick = {
                                    val r = if (model.reasoningLevels.isEmpty()) {
                                        ReasoningLevel.OFF
                                    } else if (chosenReasoning !in model.reasoningLevels && chosenReasoning != ReasoningLevel.OFF) {
                                        ReasoningLevel.pickDefault(model.reasoningLevels)
                                    } else {
                                        chosenReasoning
                                    }
                                    onSelectModel(model, r)
                                    onDismiss()
                                },
                            )
                        }
                    }
                }
            }

            Spacer(Modifier.height(10.dp))
        }
    }
}

/**
 * Expressive Tool Approval Card with Guardian rationale, semantic `SoftBoom` risk badge,
 * and vertical segmented high-risk confirm stack for HIGH / CRITICAL operations.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun ExpressiveApprovalCard(
    approval: PendingApproval,
    backend: BackendKind,
    responseFailed: Boolean,
    submitting: Boolean,
    onRespond: (decision: ApprovalDecision, choiceId: String?) -> Unit,
    modifier: Modifier = Modifier,
) {
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current
    val haptics = LocalSokamiHaptics.current
    val reducedMotion = LocalReducedMotion.current
    val isHighRisk = approval.riskLevel == RiskLevel.HIGH || approval.riskLevel == RiskLevel.CRITICAL
    val keyboard = LocalSoftwareKeyboardController.current
    LaunchedEffect(approval.id) { keyboard?.hide() }
    var armedChoice by remember(approval.id) { mutableStateOf<String?>(null) }
    LaunchedEffect(armedChoice) {
        if (armedChoice != null) {
            delay(6_000L)
            armedChoice = null
        }
    }
    fun confirmChoice(decision: ApprovalDecision, id: String?) {
        val key = id ?: decision.wireValue
        if (isHighRisk && armedChoice != key) {
            armedChoice = key
        } else {
            armedChoice = null
            onRespond(decision, id)
        }
    }
    val riskColor = when (approval.riskLevel) {
        RiskLevel.LOW -> semantic.success
        RiskLevel.MEDIUM -> semantic.warning
        RiskLevel.HIGH, RiskLevel.CRITICAL -> semantic.danger
    }
    val riskBg = when (approval.riskLevel) {
        RiskLevel.LOW -> semantic.successContainer
        RiskLevel.MEDIUM -> semantic.warningBg
        RiskLevel.HIGH, RiskLevel.CRITICAL -> semantic.dangerBg
    }
    val riskText = when (approval.riskLevel) {
        RiskLevel.LOW -> stringResource(R.string.risk_low)
        RiskLevel.MEDIUM -> stringResource(R.string.risk_medium)
        RiskLevel.HIGH -> stringResource(R.string.risk_high)
        RiskLevel.CRITICAL -> stringResource(R.string.risk_critical)
    }

    Surface(
        modifier = modifier
            .fillMaxWidth()
            .animateContentSize(animationSpec = SokamiMotion.satinSpatial(reducedMotion)),
        shape = RoundedCornerShape(24.dp),
        color = semantic.cardSurface,
        border = BorderStroke(1.5.dp, riskColor.copy(alpha = 0.55f)),
    ) {
        ApprovalCardLayout(details = {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Box(
                    modifier = Modifier
                        .size(36.dp)
                        .clip(if (isHighRisk) SokamiShapes.DangerBadge else SokamiShapes.toolShape(approval.toolName))
                        .background(riskBg),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        imageVector = if (isHighRisk) SokamiIcons.Warning else SokamiIcons.Shield,
                        contentDescription = null,
                        tint = riskColor,
                        modifier = Modifier.size(18.dp),
                    )
                }
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = stringResource(
                            R.string.approval_source,
                            stringResource(if (backend == BackendKind.REMOTE) R.string.backend_remote else R.string.backend_local),
                            approval.sessionId,
                        ),
                        style = MaterialTheme.typography.labelSmall,
                        color = cs.onSurfaceVariant,
                    )
                    Text(
                        text = approval.toolName,
                        style = MaterialTheme.typography.titleSmall,
                        fontWeight = FontWeight.Bold,
                    )
                    if (approval.summary.isNotBlank()) {
                        Text(
                            text = approval.summary,
                            style = MaterialTheme.typography.bodySmall,
                            color = cs.onSurfaceVariant,
                        )
                    }
                }
                SokamiStatusPill(
                    label = riskText,
                    accentColor = riskColor,
                    containerColor = riskBg,
                    showDot = isHighRisk,
                )
            }

            Column(
                modifier = Modifier.fillMaxWidth(),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                ApprovalDetails(approval)
                val command = approval.command
                if (!command.isNullOrBlank()) {
                    Surface(
                        shape = RoundedCornerShape(12.dp),
                        color = semantic.codeBg,
                        border = BorderStroke(if (semantic.isDark) 1.dp else 0.75.dp, semantic.border),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        SelectionContainer {
                            Text(
                                text = command,
                                style = MaterialTheme.typography.bodySmall.copy(fontFamily = SokamiMonoFontFamily),
                                color = cs.onSurface,
                                modifier = Modifier.padding(10.dp),
                            )
                        }
                    }
                }

                if (approval.paths.isNotEmpty()) {
                    Text(
                        text = approval.paths.joinToString("\n"),
                        style = MaterialTheme.typography.bodySmall.copy(fontFamily = SokamiMonoFontFamily),
                        color = cs.onSurfaceVariant,
                    )
                }

                approval.guardian?.let { g ->
                    if (g.audit != null) {
                        GuardianReviewCard(requireNotNull(g.audit))
                        return@let
                    }
                    Surface(
                        shape = RoundedCornerShape(12.dp),
                        color = cs.surfaceContainerHighest,
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Column(modifier = Modifier.padding(10.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            Text(
                                text = stringResource(
                                    R.string.approval_review_result,
                                    stringResource(R.string.approval_guardian_label),
                                    stringResource(
                                        when {
                                            g.fallbackToManual -> R.string.approval_review_manual
                                            g.outcome == "allow" -> R.string.approval_review_allowed
                                            else -> R.string.approval_review_denied
                                        },
                                    ),
                                ),
                                style = MaterialTheme.typography.labelSmall,
                                color = cs.primary,
                                fontWeight = FontWeight.SemiBold,
                            )
                            Text(text = g.rationale, style = MaterialTheme.typography.bodySmall, color = cs.onSurfaceVariant)
                        }
                    }
                }
            }
        }, actions = {
            if (responseFailed) {
                Text(stringResource(R.string.approval_retry), color = semantic.danger, style = MaterialTheme.typography.bodySmall)
            }
            if (submitting) {
                SokamiLinearWavyProgress(color = cs.primary)
            } else if (approval.isExternal) {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    if (approval.choices.isEmpty()) Text(stringResource(R.string.approval_on_desktop))
                    approval.choices.forEach { ch ->
                        if (ch.kind == "reject") {
                            SokamiDangerButton(
                                onClick = { onRespond(ApprovalDecision.DENY, ch.id) },
                                modifier = Modifier.fillMaxWidth(),
                            ) { Text(ch.label) }
                        } else {
                            SokamiTonalButton(
                                onClick = { confirmChoice(ApprovalDecision.ALLOW_ONCE, ch.id) },
                                modifier = Modifier.fillMaxWidth(),
                            ) { Text(if (armedChoice == ch.id) stringResource(R.string.approval_confirm_selection, ch.label) else ch.label) }
                        }
                    }
                }
            } else if (isHighRisk) {
                SokamiHighRiskConfirmStack(
                    confirmLabel = stringResource(R.string.approval_allow_once),
                    armedConfirmLabel = stringResource(R.string.approval_confirm_allow_once),
                    cancelLabel = stringResource(R.string.approval_deny),
                    requireDoubleTapArm = true,
                    onConfirm = { onRespond(ApprovalDecision.ALLOW_ONCE, null) },
                    onCancel = { onRespond(ApprovalDecision.DENY, null) },
                    secondaryActionLabel = if (approval.permits(ApprovalDecision.ALLOW_SESSION)) {
                        val label = stringResource(R.string.approval_allow_session)
                        if (armedChoice == ApprovalDecision.ALLOW_SESSION.wireValue) stringResource(R.string.approval_confirm_selection, label) else label
                    } else null,
                    onSecondaryAction = { confirmChoice(ApprovalDecision.ALLOW_SESSION, null) },
                )
            } else {
                val actionPadding = PaddingValues(horizontal = 16.dp, vertical = 10.dp)
                FlowRow(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    SokamiPrimaryButton(
                        onClick = { onRespond(ApprovalDecision.ALLOW_ONCE, null) },
                        contentPadding = actionPadding,
                    ) {
                        Text(stringResource(R.string.approval_allow_once))
                    }
                    if (approval.permits(ApprovalDecision.ALLOW_SESSION)) {
                        SokamiTonalButton(
                            onClick = { onRespond(ApprovalDecision.ALLOW_SESSION, null) },
                            contentPadding = actionPadding,
                        ) {
                            Text(stringResource(R.string.approval_allow_session))
                        }
                    }
                    if (approval.permits(ApprovalDecision.ALLOW_ALWAYS)) {
                        SokamiOutlinedButton(
                            onClick = { onRespond(ApprovalDecision.ALLOW_ALWAYS, null) },
                            contentPadding = actionPadding,
                        ) {
                            Text(stringResource(R.string.approval_allow_always))
                        }
                    }
                    SokamiOutlinedButton(
                        onClick = {
                            haptics.reject()
                            onRespond(ApprovalDecision.DENY, null)
                        },
                        hapticOnClick = false,
                        contentPadding = actionPadding,
                    ) {
                        Text(stringResource(R.string.approval_deny), color = cs.error)
                    }
                }
            }
        })
    }
}

/** Keep a visible scroll thumb even when the IME leaves room for only one decision. */
@Composable
private fun Modifier.approvalScroll(): Modifier {
    val scroll = rememberScrollState()
    val thumb = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.65f)
    return drawWithContent {
        drawContent()
        val range = scroll.maxValue
        if (range > 0 && size.height > 0) {
            val width = 3.dp.toPx()
            val length = (size.height * size.height / (size.height + range))
                .coerceAtLeast(20.dp.toPx()).coerceAtMost(size.height)
            val y = (size.height - length) * scroll.value / range
            drawRoundRect(thumb, Offset(size.width - width, y), Size(width, length), CornerRadius(width))
        }
    }.verticalScroll(scroll).padding(end = 6.dp)
}

@Composable
private fun ApprovalCardLayout(details: @Composable () -> Unit, actions: @Composable () -> Unit) {
    BoxWithConstraints(Modifier.fillMaxWidth()) {
        // Two independent, very short viewports can cut off both the reason and the primary action.
        val compact = maxHeight < 360.dp
        val actionLimit = maxHeight * 0.52f
        val body = Modifier.padding(horizontal = 16.dp, vertical = 12.dp)
        Column(
            modifier = if (compact) body.approvalScroll() else body,
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Column(
                modifier = if (compact) Modifier else Modifier.weight(1f, fill = false).approvalScroll(),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                details()
            }
            Column(
                modifier = if (compact) Modifier.fillMaxWidth() else Modifier.fillMaxWidth().heightIn(max = actionLimit).approvalScroll(),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                actions()
            }
        }
    }
}

// Match PromptTextLimits in @sokami/contracts. Compose and RPC count UTF-16 code units.
private const val MAX_CLARIFICATION_TEXT = 4_000
private const val MAX_PLAN_FEEDBACK = 8_000

/** Expressive multi-question clarification card. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun ExpressiveClarificationCard(
    clarification: PendingClarification,
    onSubmit: (List<ClarificationAnswer>) -> Unit,
    modifier: Modifier = Modifier,
) {
    val cs = MaterialTheme.colorScheme
    val haptics = LocalSokamiHaptics.current
    val reducedMotion = LocalReducedMotion.current
    val selectedMap = remember(clarification.id) { mutableStateMapOf<String, Set<String>>() }
    val customFields = clarification.questions.filter { it.allowCustom || it.options.isEmpty() }.associate { q ->
        q.id to key(clarification.id, q.id) { rememberTextFieldState() }
    }
    var showRequiredError by remember(clarification.id) { mutableStateOf(false) }

    val semantic = LocalSokamiColors.current
    Surface(
        modifier = modifier.fillMaxWidth(),
        shape = RoundedCornerShape(24.dp),
        color = semantic.cardSurface,
        border = BorderStroke(1.dp, cs.primary.copy(alpha = 0.4f)),
    ) {
        Column(
            modifier = Modifier.padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text(
                text = stringResource(R.string.clarification_title),
                style = MaterialTheme.typography.titleMedium,
                color = cs.primary,
            )
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .weight(1f, fill = false)
                    .verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                clarification.questions.forEach { q ->
                    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text(
                            text = if (q.required) "${q.title} *" else q.title,
                            style = MaterialTheme.typography.titleSmall,
                        )
                        val qDesc = q.description
                        if (!qDesc.isNullOrBlank()) {
                            Text(qDesc, style = MaterialTheme.typography.bodySmall, color = cs.onSurfaceVariant)
                        }
                        FlowRow(
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            val cur = selectedMap[q.id].orEmpty()
                            q.options.forEach { opt ->
                                val isSel = opt.value in cur
                                SokamiToggleChip(
                                    checked = isSel,
                                    onCheckedChange = {
                                        showRequiredError = false
                                        selectedMap[q.id] = if (q.multiple) {
                                            if (isSel) cur - opt.value else cur + opt.value
                                        } else {
                                            if (isSel) emptySet() else setOf(opt.value)
                                        }
                                    },
                                    label = opt.label,
                                    onCardSurface = true,
                                    maxLines = 3,
                                )
                            }
                        }
                        customFields[q.id]?.let { customState ->
                            LaunchedEffect(customState.text) {
                                if (customState.text.isNotBlank()) showRequiredError = false
                            }
                            SokamiTonalTextField(
                                state = customState,
                                maxLength = MAX_CLARIFICATION_TEXT,
                                placeholder = stringResource(R.string.clarification_custom_hint),
                                keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences),
                            )
                        }
                    }
                }
            }
            AnimatedVisibility(
                visible = showRequiredError,
                enter = if (reducedMotion) EnterTransition.None else fadeIn(SokamiMotion.quickFloat()) + expandVertically(),
                exit = if (reducedMotion) ExitTransition.None else fadeOut(SokamiMotion.quickFloat()) + shrinkVertically(),
            ) {
                Text(
                    text = stringResource(R.string.clarification_required_err),
                    style = MaterialTheme.typography.bodySmall,
                    color = cs.error,
                    modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                )
            }
            FlowRow(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                SokamiOutlinedButton(onClick = {
                    onSubmit(
                        clarification.questions.map { q ->
                            ClarificationAnswer(questionId = q.id, selected = emptyList(), skipped = true)
                        },
                    )
                }) {
                    Text(stringResource(R.string.clarification_skip_all))
                }
                SokamiPrimaryButton(
                    hapticOnClick = false,
                    onClick = {
                        val missing = clarification.questions.any { q ->
                            q.required && selectedMap[q.id].orEmpty().isEmpty() && customFields[q.id]?.text.isNullOrBlank()
                        }
                        if (missing) {
                            haptics.reject()
                            showRequiredError = true
                        } else {
                            haptics.confirm()
                            showRequiredError = false
                            onSubmit(
                                clarification.questions.map { q ->
                                    ClarificationAnswer(
                                        questionId = q.id,
                                        selected = selectedMap[q.id].orEmpty().toList(),
                                        customText = customFields[q.id]?.text?.toString()?.trim()?.takeIf { it.isNotEmpty() },
                                        skipped = false,
                                    )
                                },
                            )
                        }
                    },
                ) {
                    Text(stringResource(R.string.clarification_submit))
                }
            }
        }
    }
}

/** Expressive Plan Review Card with `SokamiSplitButton` `[Approve & execute | Fresh context / Revise]`. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun ExpressivePlanReviewCard(
    plan: PendingPlan,
    executionMode: PermissionMode?,
    responseFailed: Boolean,
    submitting: Boolean,
    markdownScale: Float,
    onRespond: (decision: PlanDecision, feedback: String?) -> Unit,
    modifier: Modifier = Modifier,
) {
    val cs = MaterialTheme.colorScheme
    val haptics = LocalSokamiHaptics.current
    val reducedMotion = LocalReducedMotion.current
    val feedbackState = key(plan.id) { rememberTextFieldState() }
    val feedbackFocusRequester = remember { FocusRequester() }
    var showReviseBox by remember(plan.id) { mutableStateOf(false) }
    var feedbackErr by remember(plan.id) { mutableStateOf(false) }

    LaunchedEffect(feedbackState.text) {
        if (feedbackState.text.isNotBlank()) feedbackErr = false
    }
    LaunchedEffect(showReviseBox) {
        if (showReviseBox) {
            try {
                feedbackFocusRequester.requestFocus()
            } catch (_: Throwable) {
            }
        }
    }

    fun submitRevision() {
        val fb = feedbackState.text.toString().trim()
        if (fb.isEmpty()) {
            haptics.reject()
            feedbackErr = true
        } else {
            haptics.confirm()
            feedbackErr = false
            onRespond(PlanDecision.REVISE, fb)
        }
    }

    val semantic = LocalSokamiColors.current
    Surface(
        modifier = modifier.fillMaxWidth(),
        shape = RoundedCornerShape(24.dp),
        color = semantic.cardSurface,
        border = BorderStroke(1.dp, cs.primary.copy(alpha = 0.45f)),
    ) {
        Column(
            modifier = Modifier.padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Text(
                text = stringResource(R.string.plan_title, plan.title),
                style = MaterialTheme.typography.titleMedium,
                color = cs.primary,
            )
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .weight(1f, fill = false)
                    .verticalScroll(rememberScrollState()),
            ) {
                SokamiMarkdown(text = plan.markdown, compact = true, scale = markdownScale)
            }
            if (responseFailed) {
                Text(stringResource(R.string.approval_retry), color = semantic.danger, style = MaterialTheme.typography.bodySmall)
            }
            AnimatedVisibility(
                visible = showReviseBox,
                enter = if (reducedMotion) EnterTransition.None else fadeIn(SokamiMotion.quickFloat()) + expandVertically(),
                exit = if (reducedMotion) ExitTransition.None else fadeOut(SokamiMotion.quickFloat()) + shrinkVertically(),
            ) {
                SokamiTonalTextField(
                    state = feedbackState,
                    maxLength = MAX_PLAN_FEEDBACK,
                    placeholder = stringResource(R.string.plan_feedback_hint),
                    errorText = if (feedbackErr) stringResource(R.string.plan_feedback_required) else null,
                    focusRequester = feedbackFocusRequester,
                    keyboardOptions = KeyboardOptions(
                        capitalization = KeyboardCapitalization.Sentences,
                        imeAction = ImeAction.Send,
                    ),
                    onKeyboardAction = { submitRevision() },
                )
            }
            FlowRow(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
                verticalArrangement = Arrangement.spacedBy(8.dp),
                itemVerticalAlignment = Alignment.CenterVertically,
            ) {
                SokamiOutlinedButton(
                    hapticOnClick = false,
                    enabled = !submitting,
                    onClick = {
                        if (!showReviseBox) {
                            haptics.click()
                            showReviseBox = true
                        } else {
                            submitRevision()
                        }
                    },
                ) {
                    Text(stringResource(R.string.plan_revise))
                }
                if (executionMode == null) {
                    Text(stringResource(R.string.plan_execution_unavailable), style = MaterialTheme.typography.bodySmall)
                } else {
                    Text(stringResource(R.string.plan_execution_mode, permissionModeLabel(executionMode)), style = MaterialTheme.typography.bodySmall)
                    SokamiSplitButton(
                        primaryLabel = stringResource(R.string.plan_approve_keep),
                        enabled = !submitting,
                        primaryIcon = SokamiIcons.Check,
                        onPrimaryClick = { onRespond(PlanDecision.EXECUTE_KEEP_CONTEXT, null) },
                        menuActions = listOf(
                            SokamiMenuAction(
                                label = stringResource(R.string.plan_approve_keep),
                                icon = SokamiIcons.Check,
                                onClick = { onRespond(PlanDecision.EXECUTE_KEEP_CONTEXT, null) },
                            ),
                            SokamiMenuAction(
                                label = stringResource(R.string.plan_approve_clear),
                                icon = SokamiIcons.Compact,
                                onClick = { onRespond(PlanDecision.EXECUTE_CLEAR_CONTEXT, null) },
                            ),
                        ),
                    )
                }
            }
        }
    }
}

/**
 * Inline Human Takeover & Active L2 VirtualDisplay dock:
 * appears whenever an app on VirtualDisplay needs human login/CAPTCHA/2FA (`TakeoverBridge`)
 * OR while a background VirtualDisplay session is active.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun TakeoverAndVirtualDisplayDock(
    takeoverReason: String?,
    takeoverPackage: String?,
    vdStatus: VirtualDisplayStatus,
    previewFramePng: ByteArray?,
    onBringToMain: () -> Unit,
    onTakeoverDone: () -> Unit,
    onReleaseDisplay: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current
    val reducedMotion = LocalReducedMotion.current
    val isVisible = takeoverReason != null || vdStatus.active
    val previewBmp by produceState<ImageBitmap?>(initialValue = null, key1 = previewFramePng) {
        val bytes = previewFramePng
        if (bytes == null) {
            value = null
        } else {
            val decoded = withContext(Dispatchers.Default) {
                try {
                    BitmapFactory.decodeByteArray(bytes, 0, bytes.size)?.asImageBitmap()
                } catch (_: Throwable) {
                    null
                }
            }
            if (decoded != null) {
                value = decoded
            }
        }
    }

    AnimatedVisibility(
        visible = isVisible,
        enter = if (reducedMotion) EnterTransition.None else fadeIn(SokamiMotion.quickFloat()) + expandVertically(expandFrom = Alignment.Top),
        exit = if (reducedMotion) ExitTransition.None else fadeOut(SokamiMotion.quickFloat()) + shrinkVertically(shrinkTowards = Alignment.Top),
        modifier = modifier,
    ) {
        Surface(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 12.dp, vertical = 4.dp),
            shape = RoundedCornerShape(20.dp),
            color = if (takeoverReason != null) semantic.warningBg else cs.surfaceContainerHigh,
            border = BorderStroke(1.dp, if (takeoverReason != null) semantic.warning else cs.primary.copy(alpha = 0.4f)),
        ) {
            Column(
                modifier = Modifier.padding(14.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Box(
                        modifier = Modifier
                            .size(34.dp)
                            .clip(SokamiShapes.DeviceToolBadge)
                            .background(if (takeoverReason != null) semantic.warning.copy(alpha = 0.2f) else cs.primaryContainer),
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(
                            imageVector = SokamiIcons.ScreenShare,
                            contentDescription = null,
                            tint = if (takeoverReason != null) semantic.warning else cs.onPrimaryContainer,
                            modifier = Modifier.size(18.dp),
                        )
                    }
                    Column(modifier = Modifier.weight(1f)) {
                        Text(
                            text = if (takeoverReason != null) {
                                stringResource(R.string.chat_takeover_title)
                            } else {
                                stringResource(R.string.chat_vd_live_badge, vdStatus.displayId ?: 0)
                            },
                            style = MaterialTheme.typography.titleSmall,
                            fontWeight = FontWeight.SemiBold,
                        )
                        Text(
                            text = takeoverReason ?: (vdStatus.activePackage ?: vdStatus.detail.orEmpty()),
                            style = MaterialTheme.typography.bodySmall,
                            color = cs.onSurfaceVariant,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    val bmp = previewBmp
                    if (bmp != null) {
                        Image(
                            bitmap = bmp,
                            contentDescription = takeoverPackage,
                            contentScale = ContentScale.Crop,
                            modifier = Modifier
                                .size(44.dp, 72.dp)
                                .clip(RoundedCornerShape(10.dp)),
                        )
                    }
                }
                FlowRow(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    if (vdStatus.active) {
                        SokamiOutlinedButton(onClick = onBringToMain) {
                            Text(stringResource(R.string.chat_takeover_bring_main))
                        }
                    }
                    if (takeoverReason != null) {
                        SokamiPrimaryButton(onClick = onTakeoverDone) {
                            Text(stringResource(R.string.chat_takeover_done))
                        }
                    } else if (vdStatus.active) {
                        SokamiOutlinedButton(onClick = onReleaseDisplay) {
                            Text(stringResource(R.string.cap_vd_release))
                        }
                    }
                }
            }
        }
    }
}
