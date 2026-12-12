package com.mashiro.sokami.ui.settings

import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import com.mashiro.sokami.core.AuthMode
import com.mashiro.sokami.core.BackendKind
import com.mashiro.sokami.core.ModelProtocol
import com.mashiro.sokami.core.ModelProviderConfig
import com.mashiro.sokami.core.ProviderPreset
import com.mashiro.sokami.core.ProviderPresets
import com.mashiro.sokami.ui.R
import com.mashiro.sokami.ui.kit.SokamiExpressiveDialog
import com.mashiro.sokami.ui.kit.SokamiIcons
import com.mashiro.sokami.ui.kit.SokamiPrimaryButton
import com.mashiro.sokami.ui.kit.SokamiSegmentedColumn
import com.mashiro.sokami.ui.kit.SokamiSegmentedRow
import com.mashiro.sokami.ui.kit.SokamiShapeBadge
import com.mashiro.sokami.ui.kit.SokamiShapes
import com.mashiro.sokami.ui.kit.SokamiToggleChip
import com.mashiro.sokami.ui.kit.SokamiTonalButton
import com.mashiro.sokami.ui.theme.LocalReducedMotion
import com.mashiro.sokami.ui.theme.LocalSokamiColors
import com.mashiro.sokami.ui.theme.LocalSokamiHaptics
import com.mashiro.sokami.ui.theme.SokamiMotion
import java.net.URI
import java.util.Locale

@Composable
internal fun protocolLabel(protocol: ModelProtocol): String = when (protocol) {
    ModelProtocol.OPENAI_COMPLETIONS -> stringResource(R.string.models_protocol_openai_completions)
    ModelProtocol.OPENAI_RESPONSES -> stringResource(R.string.models_protocol_openai_responses)
    ModelProtocol.ANTHROPIC_MESSAGES -> stringResource(R.string.models_protocol_anthropic)
    ModelProtocol.GOOGLE_GENERATIVE_AI -> stringResource(R.string.models_protocol_gemini)
}

@Composable
internal fun authModeLabel(mode: AuthMode): String = when (mode) {
    AuthMode.DEFAULT -> stringResource(R.string.models_auth_default)
    AuthMode.BEARER -> stringResource(R.string.models_auth_bearer)
}

internal fun urlPlaceholderFor(protocol: ModelProtocol): String = when (protocol) {
    ModelProtocol.OPENAI_COMPLETIONS, ModelProtocol.OPENAI_RESPONSES -> "https://api.openai.com/v1"
    ModelProtocol.ANTHROPIC_MESSAGES -> "https://api.anthropic.com"
    ModelProtocol.GOOGLE_GENERATIVE_AI -> "https://generativelanguage.googleapis.com/v1beta"
}

internal fun hostOfUrl(raw: String): String = runCatching {
    val u = URI(raw.trim())
    u.host?.takeIf { it.isNotBlank() } ?: raw.trim()
}.getOrDefault(raw.trim())

internal fun formatTokenCount(tokens: Int): String = when {
    tokens >= 1_000_000 -> String.format(Locale.US, "%.1fM", tokens / 1_000_000.0).removeSuffix(".0M") + if (tokens % 1_000_000 == 0) "M" else ""
    tokens >= 1_000 -> "${tokens / 1_000}K"
    else -> tokens.toString()
}

/**
 * Full-featured, mobile-first Model Providers & Models management pane matching Desktop parity.
 * Backed by Navigation-3 route-scoped [ModelsSettingsViewModel] so unsaved drafts and diagnostics survive rotation.
 */
@Composable
fun ModelsSettingsPane(
    providers: List<ModelProviderConfig>,
    showBack: Boolean,
    onBack: () -> Unit,
    callbacks: ExpressiveSettingsCallbacks,
    modifier: Modifier = Modifier,
    modelsViewModel: ModelsSettingsViewModel = viewModel(),
    activeBackend: BackendKind = BackendKind.LOCAL,
) {
    val uiState by modelsViewModel.uiState.collectAsStateWithLifecycle()
    val pageTarget = uiState.pageTarget
    var showDiscardDialog by remember { mutableStateOf(false) }

    // If the currently edited provider was deleted externally, step cleanly back to the list
    val editedProvider = (pageTarget as? ProviderPageTarget.Edit)?.let { tgt ->
        providers.firstOrNull { it.id == tgt.providerId }
    }
    LaunchedEffect(pageTarget, editedProvider) {
        if (pageTarget is ProviderPageTarget.Edit && editedProvider == null) {
            modelsViewModel.openList()
        }
    }

    fun requestLeaveDetail() {
        val existing = (pageTarget as? ProviderPageTarget.Edit)?.let { editedProvider }
        val preset = (pageTarget as? ProviderPageTarget.New)?.preset
        if (modelsViewModel.computeIsDirty(existing, preset)) {
            showDiscardDialog = true
        } else {
            modelsViewModel.openList()
        }
    }

    BackHandler(enabled = pageTarget !is ProviderPageTarget.List) {
        requestLeaveDetail()
    }

    val reducedMotion = LocalReducedMotion.current
    AnimatedContent(
        targetState = pageTarget,
        transitionSpec = {
            if (reducedMotion) {
                EnterTransition.None togetherWith ExitTransition.None
            } else {
                val forward = initialState is ProviderPageTarget.List && targetState !is ProviderPageTarget.List
                if (forward) {
                    (slideInHorizontally(SokamiMotion.satinSpatial()) { it / 5 } + fadeIn(SokamiMotion.quickFloat())) togetherWith
                        (slideOutHorizontally(SokamiMotion.satinSpatial()) { -it / 8 } + fadeOut(SokamiMotion.quickFloat()))
                } else {
                    (slideInHorizontally(SokamiMotion.satinSpatial()) { -it / 5 } + fadeIn(SokamiMotion.quickFloat())) togetherWith
                        (slideOutHorizontally(SokamiMotion.satinSpatial()) { it / 6 } + fadeOut(SokamiMotion.quickFloat()))
                }
            }
        },
        label = "modelsPageTransition",
    ) { target ->
        when (target) {
            ProviderPageTarget.List -> {
                ProviderListView(
                    providers = providers,
                    showBack = showBack,
                    onBack = onBack,
                    onAddProvider = { preset -> modelsViewModel.openNew(preset) },
                    onOpenProvider = { pid ->
                        providers.firstOrNull { it.id == pid }?.let { modelsViewModel.openEdit(it) }
                    },
                    activeBackend = activeBackend,
                    modifier = modifier,
                )
            }
            is ProviderPageTarget.New -> {
                ProviderDetailView(
                    existing = null,
                    initialPreset = target.preset,
                    uiState = uiState,
                    viewModel = modelsViewModel,
                    onBack = ::requestLeaveDetail,
                    callbacks = callbacks,
                    modifier = modifier,
                )
            }
            is ProviderPageTarget.Edit -> {
                val current = providers.firstOrNull { it.id == target.providerId }
                if (current != null) {
                    ProviderDetailView(
                        existing = current,
                        initialPreset = null,
                        uiState = uiState,
                        viewModel = modelsViewModel,
                        onBack = ::requestLeaveDetail,
                        callbacks = callbacks,
                        modifier = modifier,
                    )
                }
            }
        }
    }

    if (showDiscardDialog) {
        SokamiExpressiveDialog(
            onDismissRequest = { showDiscardDialog = false },
            title = stringResource(R.string.models_unsaved_title),
            body = stringResource(R.string.models_unsaved_body),
            icon = SokamiIcons.Warning,
            destructive = true,
            confirmLabel = stringResource(R.string.models_discard_changes),
            dismissLabel = stringResource(R.string.action_cancel),
            onConfirm = {
                showDiscardDialog = false
                modelsViewModel.openList()
            },
        )
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ProviderListView(
    providers: List<ModelProviderConfig>,
    showBack: Boolean,
    onBack: () -> Unit,
    onAddProvider: (ProviderPreset?) -> Unit,
    onOpenProvider: (String) -> Unit,
    activeBackend: BackendKind = BackendKind.LOCAL,
    modifier: Modifier = Modifier,
) {
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current
    val haptics = LocalSokamiHaptics.current

    SettingsExpressiveScaffold(
        title = stringResource(R.string.settings_tab_models),
        showBack = showBack,
        onBack = onBack,
        modifier = modifier,
        actions = {
            if (providers.isNotEmpty()) {
                SokamiTonalButton(
                    onClick = { onAddProvider(null) },
                    contentPadding = PaddingValues(horizontal = 14.dp, vertical = 9.dp),
                ) {
                    Icon(SokamiIcons.Add, contentDescription = null, modifier = Modifier.size(16.dp))
                    Spacer(Modifier.width(5.dp))
                    Text(stringResource(R.string.models_add_provider), style = MaterialTheme.typography.labelMedium)
                }
            }
        },
    ) { innerPadding ->
        LazyColumn(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding),
            contentPadding = PaddingValues(horizontal = 16.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            if (activeBackend == BackendKind.REMOTE) {
                item { LocalOnlyScopeBanner() }
            }
            item {
                Surface(
                    shape = RoundedCornerShape(18.dp),
                    color = semantic.cardSurface,
                    border = BorderStroke(if (semantic.isDark) 1.dp else 0.5.dp, semantic.border),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Row(
                        modifier = Modifier.padding(14.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        SokamiShapeBadge(
                            icon = SokamiIcons.Lock,
                            shape = SokamiShapes.PentagonBadge,
                            containerColor = semantic.accentEmeraldContainer,
                            contentColor = semantic.accentEmerald,
                            size = 36.dp,
                            iconSize = 17.dp,
                        )
                        Text(
                            text = stringResource(R.string.models_keystore_note),
                            style = MaterialTheme.typography.bodySmall,
                            color = cs.onSurfaceVariant,
                        )
                    }
                }
            }

            if (providers.isEmpty()) {
                item {
                    Surface(
                        shape = RoundedCornerShape(26.dp),
                        color = semantic.cardSurface,
                        border = BorderStroke(if (semantic.isDark) 1.dp else 0.5.dp, semantic.border),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Column(
                            modifier = Modifier.padding(22.dp),
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(14.dp),
                        ) {
                            SokamiShapeBadge(
                                icon = SokamiIcons.Sparkle,
                                shape = SokamiShapes.CookieBadge,
                                containerColor = cs.primaryContainer,
                                contentColor = cs.onPrimaryContainer,
                                size = 56.dp,
                                iconSize = 26.dp,
                            )
                            Text(
                                text = stringResource(R.string.models_empty),
                                style = MaterialTheme.typography.titleMedium,
                                color = cs.onSurface,
                                textAlign = TextAlign.Center,
                            )
                            Text(
                                text = stringResource(R.string.models_preset_label),
                                style = MaterialTheme.typography.labelMedium,
                                color = cs.primary,
                            )
                            FlowRow(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
                                verticalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                ProviderPresets.ALL.forEach { preset ->
                                    SelectablePill(
                                        label = preset.name,
                                        selected = false,
                                        onCardSurface = true,
                                        onClick = {
                                            haptics.click()
                                            onAddProvider(preset)
                                        },
                                    )
                                }
                            }
                            SokamiPrimaryButton(
                                onClick = { onAddProvider(null) },
                                modifier = Modifier.fillMaxWidth(),
                                contentPadding = PaddingValues(vertical = 14.dp),
                            ) {
                                Icon(SokamiIcons.Add, contentDescription = null, modifier = Modifier.size(18.dp))
                                Spacer(Modifier.width(6.dp))
                                Text(stringResource(R.string.models_add_provider))
                            }
                        }
                    }
                }
            } else {
                item {
                    SokamiSegmentedColumn(title = stringResource(R.string.models_section_providers)) {
                        providers.forEachIndexed { idx, p ->
                            val protoText = protocolLabel(p.protocol)
                            val host = hostOfUrl(p.baseUrl)
                            val countText = if (p.models.isEmpty()) {
                                stringResource(R.string.models_no_models_yet)
                            } else {
                                stringResource(R.string.models_count_fmt, p.models.size)
                            }
                            val keyText = when {
                                p.apiKeyUnreadable -> stringResource(R.string.models_api_key_unreadable)
                                p.apiKeySet -> stringResource(R.string.models_api_key_set, p.apiKeyHint.orEmpty())
                                else -> stringResource(R.string.models_api_key_unset)
                            }
                            SokamiSegmentedRow(
                                index = idx,
                                count = providers.size,
                                headline = p.name,
                                supporting = "$protoText · $host\n$countText · $keyText",
                                leadingIcon = if (p.apiKeyUnreadable) SokamiIcons.Warning else SokamiIcons.Sparkle,
                                leadingBadgeShape = SokamiShapes.CookieBadge,
                                leadingBadgeColor = if (p.apiKeyUnreadable) semantic.dangerBg else cs.primaryContainer,
                                leadingTint = if (p.apiKeyUnreadable) semantic.danger else cs.onPrimaryContainer,
                                trailing = {
                                    Icon(
                                        imageVector = SokamiIcons.ChevronRight,
                                        contentDescription = null,
                                        tint = cs.onSurfaceVariant,
                                        modifier = Modifier.size(18.dp),
                                    )
                                },
                                onClick = { onOpenProvider(p.id) },
                            )
                        }
                    }
                }
            }
        }
    }
}

/** Unified MD3E selectable pill delegating to [SokamiToggleChip] for protocol, auth mode, preset, and reasoning toggles. */
@Composable
internal fun SelectablePill(
    label: String,
    selected: Boolean,
    onClick: () -> Unit,
    onCardSurface: Boolean = false,
) {
    SokamiToggleChip(
        checked = selected,
        onCheckedChange = { onClick() },
        label = label,
        onCardSurface = onCardSurface,
        compact = true,
    )
}
