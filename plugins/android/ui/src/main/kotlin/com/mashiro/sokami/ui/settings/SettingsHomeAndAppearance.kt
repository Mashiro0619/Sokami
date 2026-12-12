package com.mashiro.sokami.ui.settings

import android.os.Build
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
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
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ExperimentalMaterial3ExpressiveApi
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.LargeFlexibleTopAppBar
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.material3.dynamicDarkColorScheme
import androidx.compose.material3.dynamicLightColorScheme
import androidx.compose.material3.rememberTopAppBarState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.mashiro.sokami.core.AppLocaleMode
import com.mashiro.sokami.core.AppPreferences
import com.mashiro.sokami.core.AuthMode
import com.mashiro.sokami.core.BackendKind
import com.mashiro.sokami.core.ChatAutomationConfig
import com.mashiro.sokami.core.ColorPalettePreset
import com.mashiro.sokami.core.FileOpBatch
import com.mashiro.sokami.core.MemoryType
import com.mashiro.sokami.core.ModelProtocol
import com.mashiro.sokami.core.ModelProviderConfig
import com.mashiro.sokami.core.PromptOverlayMode
import com.mashiro.sokami.core.PromptSlot
import com.mashiro.sokami.core.ReasoningLevel
import com.mashiro.sokami.core.ThemeMode
import com.mashiro.sokami.core.VirtualDisplayRoutingMode
import com.mashiro.sokami.ui.R
import com.mashiro.sokami.ui.kit.SokamiCircularWavyProgress
import com.mashiro.sokami.ui.kit.SokamiColorSwatchMorph
import com.mashiro.sokami.ui.kit.SokamiConnectedButtonGroup
import com.mashiro.sokami.ui.kit.SokamiExpressiveDialog
import com.mashiro.sokami.ui.kit.SokamiExpressiveSlider
import com.mashiro.sokami.ui.kit.SokamiExpressiveSnackbarHost
import com.mashiro.sokami.ui.kit.SokamiHeroMorphEmblem
import com.mashiro.sokami.ui.kit.SokamiIconButton
import com.mashiro.sokami.ui.kit.SokamiIcons
import com.mashiro.sokami.ui.kit.SokamiLoadingIndicator
import com.mashiro.sokami.ui.kit.SokamiModalBottomSheet
import com.mashiro.sokami.ui.kit.SokamiSearchPill
import com.mashiro.sokami.ui.kit.SokamiSectionHeader
import com.mashiro.sokami.ui.kit.SokamiSegmentOption
import com.mashiro.sokami.ui.kit.SokamiSegmentedColumn
import com.mashiro.sokami.ui.kit.SokamiSegmentedRow
import com.mashiro.sokami.ui.kit.SokamiSegmentedSwitchRow
import com.mashiro.sokami.ui.kit.SokamiShapes
import com.mashiro.sokami.ui.kit.SokamiStatusPill
import com.mashiro.sokami.ui.kit.SokamiTonalButton
import com.mashiro.sokami.ui.kit.SokamiTonalIconButton
import com.mashiro.sokami.ui.markdown.copyToClipboard
import com.mashiro.sokami.ui.theme.LocalReducedMotion
import com.mashiro.sokami.ui.theme.LocalSokamiColors
import com.mashiro.sokami.ui.theme.LocalSokamiHaptics
import com.mashiro.sokami.ui.theme.SokamiMonoFontFamily
import com.mashiro.sokami.ui.theme.SokamiMotion
import com.mashiro.sokami.ui.theme.previewSwatchTriplet
import com.mashiro.sokami.ui.theme.tabularNums
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlin.math.roundToInt

enum class SettingsSection {
    REMOTE,
    MODELS,
    MEMORY,
    PROMPTS,
    APPEARANCE,
    CAPABILITIES,
    ECOSYSTEM,
    GENERAL,
}

/** Diagnostic item rendered by the 3-point model provider diagnostic suite. */
data class ProviderDiagStepUi(
    val name: String,
    val ok: Boolean,
    val detail: String,
    val latencyMs: Long,
)

/** Remote model candidate surfaced by `/models` discovery for interactive multi-select picking. */
data class DiscoveredModelUi(
    val modelId: String,
    val displayName: String,
    val contextWindow: Int = 128_000,
    val maxOutputTokens: Int = 8_192,
    val reasoningLevels: List<ReasoningLevel> = emptyList(),
)

/** OEM keep-alive diagnostic row passed cleanly from `:app` into `:ui` without coupling `:ui` to `:local-tools`. */
data class KeepAliveRowUi(
    val id: String,
    val title: String,
    val statusLabel: String,
    val hint: String,
    val isExempt: Boolean,
    val onOpenSettings: () -> Unit,
)

/** Shizuku & Wireless ADB UI snapshot passed cleanly from `:app` into `:ui`. */
data class L2BridgeSnapshotUi(
    val shizukuStatus: ShizukuStatusKind = ShizukuStatusKind.NOT_INSTALLED,
    val shizukuDetail: String = "",
    val adbStateLabel: String = "",
    val adbPaired: Boolean = false,
    val adbConnected: Boolean = false,
    val adbPairingPort: Int? = null,
    val adbPairingBusy: Boolean = false,
    val adbPairingError: String? = null,
    val floatingOverlayGranted: Boolean = false,
    val floatingOverlayEnabled: Boolean = false,
    val oemRomLabel: String = "",
    val keepAliveRows: List<KeepAliveRowUi> = emptyList(),
)

enum class ShizukuStatusKind {
    NOT_INSTALLED,
    NOT_RUNNING,
    NEEDS_PERMISSION,
    READY,
}

/** Unified callbacks wiring all 8 Settings subpages back to `AppContainer`. */
data class ExpressiveSettingsCallbacks(
    // Remote
    val onCheckHealth: suspend (url: String) -> Result<Int>,
    val onPairRemote: suspend (origin: String, code: String, deviceName: String) -> Result<String>,
    val onConnectToken: suspend (origin: String, token: String, deviceName: String) -> Result<Unit>,
    val onReconnectRemote: () -> Unit,
    val onDisconnectRemote: (clearToken: Boolean) -> Unit,
    val onOpenQrScanner: () -> Unit,
    // Models
    val onSaveProvider: suspend (
        id: String?,
        name: String,
        protocol: ModelProtocol,
        baseUrl: String,
        fullUrl: Boolean,
        authMode: AuthMode,
        apiKey: String?,
        clearApiKey: Boolean,
        customHeaders: Map<String, String>,
    ) -> Result<ModelProviderConfig>,
    val onDeleteProvider: suspend (id: String) -> Result<Unit>,
    val onTestProvider: suspend (id: String) -> Result<Long>,
    val onTestModel: suspend (providerId: String, modelId: String) -> Result<Long>,
    val onFetchProviderModels: suspend (id: String) -> Result<List<DiscoveredModelUi>>,
    val onAddDiscoveredModels: suspend (providerId: String, models: List<DiscoveredModelUi>) -> Result<Int>,
    val onDiagnoseProvider: suspend (id: String) -> List<ProviderDiagStepUi>,
    val onSaveModel: suspend (
        id: String?,
        providerId: String,
        modelId: String,
        name: String,
        contextWindow: Int,
        maxOutputTokens: Int,
        reasoning: List<ReasoningLevel>,
        protocolOverride: ModelProtocol?,
        baseUrlOverride: String?,
        fullUrlOverride: Boolean,
        authModeOverride: AuthMode?,
    ) -> Result<Unit>,
    val onDeleteModel: suspend (id: String) -> Result<Unit>,
    // Capabilities & L2
    val onRefreshCapabilities: () -> Unit,
    val onPickSafFolder: () -> Unit,
    val onOpenAccessibilitySettings: () -> Unit,
    val onOpenNotificationSettings: () -> Unit,
    val onRequestPostNotifications: () -> Unit,
    val onRequestShizukuPermission: () -> Unit,
    val onConnectShizuku: suspend () -> Result<String>,
    val onStartAdbPairing: () -> Unit,
    val onCancelAdbPairing: () -> Unit,
    val onSubmitAdbPairCode: suspend (code: String, port: Int?) -> Boolean,
    val onConnectWirelessAdb: suspend () -> Result<String>,
    val onDisconnectWirelessAdb: () -> Unit,
    val onToggleWirelessAdbScan: (Boolean) -> Unit,
    val onSetVirtualDisplayRouting: (VirtualDisplayRoutingMode) -> Unit,
    val onReleaseVirtualDisplay: () -> Unit,
    val onToggleFloatingOverlay: (Boolean) -> Unit,
    val onOpenOverlayPermissionSettings: () -> Unit,
    // Ecosystem
    val onSaveSkill: suspend (name: String, description: String, body: String) -> Result<Unit>,
    val onToggleSkillEnabled: suspend (id: String, enabled: Boolean) -> Result<Unit>,
    val onDeleteSkill: suspend (id: String) -> Result<Unit>,
    val onSaveMcp: suspend (name: String, url: String, authHeader: String?, askBeforeCall: Boolean) -> Result<Unit>,
    val onImportMcpJson: suspend (json: String) -> Result<Int>,
    val onRefreshMcp: suspend (id: String) -> Result<Int>,
    val onDeleteMcp: suspend (id: String) -> Result<Unit>,
    // Memory & Prompts/Automation
    val onSaveMemory: suspend (slug: String?, name: String, description: String, type: MemoryType, body: String, pinned: Boolean) -> Result<Unit> = { _, _, _, _, _, _ -> Result.success(Unit) },
    val onDeleteMemory: suspend (slug: String) -> Result<Boolean> = { Result.success(false) },
    val onToggleMemoryPinned: suspend (slug: String, pinned: Boolean) -> Result<Unit> = { _, _ -> Result.success(Unit) },
    val onSavePromptTemplate: suspend (slot: PromptSlot, mode: PromptOverlayMode, content: String) -> Result<Unit> = { _, _, _ -> Result.success(Unit) },
    val onResetPromptTemplate: suspend (slot: PromptSlot) -> Result<Unit> = { Result.success(Unit) },
    val onSavePromptPreset: suspend (name: String, mode: PromptOverlayMode, content: String) -> Result<Unit> = { _, _, _ -> Result.success(Unit) },
    val onDeletePromptPreset: suspend (name: String) -> Result<Unit> = { Result.success(Unit) },
    val onSetActivePromptPreset: suspend (name: String?) -> Result<Unit> = { Result.success(Unit) },
    val onUpdateChatAutomation: suspend (config: ChatAutomationConfig) -> Result<Unit> = { Result.success(Unit) },
    // Appearance & General
    val onUpdatePreferences: (AppPreferences) -> Unit,
    val onUndoFileBatch: suspend (batchId: String) -> Result<String>,
    val onRevokeAlwaysAllowTool: suspend (toolName: String) -> Unit,
    val onClearAlwaysAllowTools: suspend () -> Unit,
)

/**
 * Editorial Android 16 Material 3 Expressive 1.6 Settings Scaffold powered by `LargeFlexibleTopAppBar`:
 * - Large expressive title that smoothly collapses into a compact top bar on scroll (`exitUntilCollapsedScrollBehavior`)
 * - Morphing `SokamiTonalIconButton` back trigger (circle <-> rounded square on press)
 */
@OptIn(ExperimentalMaterial3Api::class, ExperimentalMaterial3ExpressiveApi::class)
@Composable
internal fun SettingsExpressiveScaffold(
    title: String,
    showBack: Boolean,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
    subtitle: String? = null,
    actions: @Composable RowScope.() -> Unit = {},
    snackbarHost: @Composable () -> Unit = {},
    floatingActionButton: @Composable () -> Unit = {},
    content: @Composable (PaddingValues) -> Unit,
) {
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current
    val compactTopBar = LocalConfiguration.current.screenHeightDp < 500
    val scrollBehavior = if (compactTopBar) {
        TopAppBarDefaults.pinnedScrollBehavior(rememberTopAppBarState())
    } else {
        TopAppBarDefaults.exitUntilCollapsedScrollBehavior(rememberTopAppBarState())
    }
    val topBarColors = TopAppBarDefaults.topAppBarColors(
        containerColor = semantic.pageCanvas,
        scrolledContainerColor = if (semantic.isDark) cs.surfaceContainerHigh else cs.surfaceContainerLow,
        navigationIconContentColor = cs.onSurface,
        titleContentColor = cs.onSurface,
        actionIconContentColor = cs.onSurface,
        subtitleContentColor = cs.onSurfaceVariant,
    )

    Scaffold(
        modifier = modifier
            .fillMaxSize()
            .nestedScroll(scrollBehavior.nestedScrollConnection),
        containerColor = semantic.pageCanvas,
        snackbarHost = snackbarHost,
        topBar = {
            if (compactTopBar) {
                TopAppBar(
                    title = {
                        Column {
                            Text(
                                text = title,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            subtitle?.takeIf { it.isNotBlank() }?.let { sub ->
                                Text(
                                    text = sub,
                                    style = MaterialTheme.typography.labelSmall,
                                    color = cs.onSurfaceVariant,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }
                    },
                    navigationIcon = {
                        if (showBack) {
                            SokamiTonalIconButton(
                                onClick = onBack,
                                containerColor = semantic.cardSurface,
                                contentColor = cs.onSurface,
                                modifier = Modifier.padding(start = 8.dp),
                            ) {
                                Icon(
                                    imageVector = SokamiIcons.ArrowBack,
                                    contentDescription = stringResource(R.string.action_back),
                                    modifier = Modifier.size(19.dp),
                                )
                            }
                        }
                    },
                    actions = {
                        Row(
                            modifier = Modifier.padding(end = 10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                            content = actions,
                        )
                    },
                    colors = topBarColors,
                    scrollBehavior = scrollBehavior,
                )
            } else {
                LargeFlexibleTopAppBar(
                    title = {
                        Text(
                            text = title,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    },
                    subtitle = subtitle?.takeIf { it.isNotBlank() }?.let { sub ->
                        {
                            Text(
                                text = sub,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    },
                    navigationIcon = {
                        if (showBack) {
                            SokamiTonalIconButton(
                                onClick = onBack,
                                containerColor = semantic.cardSurface,
                                contentColor = cs.onSurface,
                                modifier = Modifier.padding(start = 8.dp),
                            ) {
                                Icon(
                                    imageVector = SokamiIcons.ArrowBack,
                                    contentDescription = stringResource(R.string.action_back),
                                    modifier = Modifier.size(19.dp),
                                )
                            }
                        }
                    },
                    actions = {
                        Row(
                            modifier = Modifier.padding(end = 10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                            content = actions,
                        )
                    },
                    colors = topBarColors,
                    scrollBehavior = scrollBehavior,
                )
            }
        },
        floatingActionButton = floatingActionButton,
        content = content,
    )
}

private data class SettingsHubEntry(
    val section: SettingsSection,
    val titleRes: Int,
    val subtitleRes: Int,
    val icon: ImageVector,
    val shape: Shape,
    val badgeBg: Color,
    val badgeFg: Color,
)

/**
 * Adaptive-ready Android 16 Pixel Expressive Settings Hub:
 * - Soft tinted `pageCanvas` + pure-white/elevated `cardSurface` segmented groups
 * - 3 logical clusters with distinct harmonized `MaterialShapes` colored icon badges
 */
@Composable
fun SettingsHomePane(
    selectedSection: SettingsSection?,
    onSelectSection: (SettingsSection) -> Unit,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current

    val groupConnection = R.string.settings_group_connection to listOf(
        SettingsHubEntry(
            SettingsSection.REMOTE,
            R.string.settings_tab_remote,
            R.string.settings_subtitle_remote,
            SokamiIcons.Desktop,
            SokamiShapes.RemoteBadge,
            semantic.accentSkyContainer,
            semantic.accentSky,
        ),
        SettingsHubEntry(
            SettingsSection.MODELS,
            R.string.settings_tab_models,
            R.string.settings_subtitle_models,
            SokamiIcons.Sparkle,
            SokamiShapes.CookieBadge,
            cs.primaryContainer,
            cs.onPrimaryContainer,
        ),
    )

    val groupLocalAgent = R.string.settings_group_local_agent to listOf(
        SettingsHubEntry(
            SettingsSection.MEMORY,
            R.string.settings_tab_memory,
            R.string.settings_subtitle_memory,
            SokamiIcons.Brain,
            SokamiShapes.SunnyBadge,
            cs.tertiaryContainer,
            cs.onTertiaryContainer,
        ),
        SettingsHubEntry(
            SettingsSection.PROMPTS,
            R.string.settings_tab_prompts,
            R.string.settings_subtitle_prompts,
            SokamiIcons.WrapText,
            SokamiShapes.WebToolBadge,
            semantic.accentSkyContainer,
            semantic.accentSky,
        ),
        SettingsHubEntry(
            SettingsSection.CAPABILITIES,
            R.string.settings_tab_capabilities,
            R.string.settings_subtitle_capabilities,
            SokamiIcons.Shield,
            SokamiShapes.PentagonBadge,
            semantic.accentEmeraldContainer,
            semantic.accentEmerald,
        ),
        SettingsHubEntry(
            SettingsSection.ECOSYSTEM,
            R.string.settings_tab_ecosystem,
            R.string.settings_subtitle_ecosystem,
            SokamiIcons.Extension,
            SokamiShapes.FileToolBadge,
            semantic.accentAmberContainer,
            semantic.accentAmber,
        ),
    )

    val groupPreferences = R.string.settings_group_preferences to listOf(
        SettingsHubEntry(
            SettingsSection.APPEARANCE,
            R.string.settings_tab_appearance,
            R.string.settings_subtitle_appearance,
            SokamiIcons.Palette,
            SokamiShapes.FlowerBadge,
            semantic.accentRoseContainer,
            semantic.accentRose,
        ),
        SettingsHubEntry(
            SettingsSection.GENERAL,
            R.string.settings_tab_general,
            R.string.settings_subtitle_general,
            SokamiIcons.Tune,
            SokamiShapes.LocalBadge,
            cs.secondaryContainer,
            cs.onSecondaryContainer,
        ),
    )

    SettingsExpressiveScaffold(
        title = stringResource(R.string.settings_title),
        showBack = true,
        onBack = onBack,
        modifier = modifier,
    ) { innerPadding ->
        LazyColumn(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding),
            contentPadding = PaddingValues(horizontal = 16.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(18.dp),
        ) {
            listOf(groupConnection, groupLocalAgent, groupPreferences).forEach { (groupTitleRes, group) ->
                item(key = groupTitleRes) {
                    SokamiSegmentedColumn(title = stringResource(groupTitleRes)) {
                        group.forEachIndexed { idx, item ->
                            val isSelected = selectedSection == item.section
                            SokamiSegmentedRow(
                                index = idx,
                                count = group.size,
                                headline = stringResource(item.titleRes),
                                supporting = stringResource(item.subtitleRes),
                                supportingMaxLines = 2,
                                leadingIcon = item.icon,
                                leadingBadgeShape = item.shape,
                                leadingBadgeColor = item.badgeBg,
                                leadingTint = item.badgeFg,
                                selected = isSelected,
                                trailing = {
                                    Icon(
                                        SokamiIcons.ChevronRight,
                                        contentDescription = null,
                                        tint = if (isSelected) cs.onPrimaryContainer else cs.onSurfaceVariant,
                                        modifier = Modifier.size(18.dp),
                                    )
                                },
                                onClick = { onSelectSection(item.section) },
                            )
                        }
                    }
                }
            }

            item {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(top = 8.dp, bottom = 16.dp),
                    horizontalArrangement = Arrangement.Center,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Surface(
                        shape = CircleShape,
                        color = semantic.cardSurface,
                        border = BorderStroke(0.5.dp, semantic.border),
                    ) {
                        Row(
                            modifier = Modifier.padding(horizontal = 14.dp, vertical = 7.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Icon(
                                painter = painterResource(R.drawable.ic_sokami_glyph),
                                contentDescription = null,
                                tint = cs.primary,
                                modifier = Modifier.size(16.dp),
                            )
                            val appVersion = rememberAppVersionName()
                            Text(
                                text = "Sokami Android · v$appVersion",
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

/**
 * Appearance & Typography Subpage:
 * - REAL Live Interactive Mini-Chat Preview updating instantaneously with Theme, Palette, AMOLED & Scale!
 * - High-contrast connected Theme Mode toggle (`System | Dark | Light`)
 * - 5 authentic Android 16 3-tone Material You `Cookie9Sided` morphing palette swatches
 * - AMOLED `#000000` pure black toggle with M3E check/close thumb icon
 * - Markdown reading scale slider with live percentage pill & mechanical tick haptics
 */
@Composable
fun AppearanceSettingsPane(
    prefs: AppPreferences,
    showBack: Boolean,
    onBack: () -> Unit,
    onUpdatePreferences: (AppPreferences) -> Unit,
    modifier: Modifier = Modifier,
) {
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current
    val reducedMotion = LocalReducedMotion.current
    val context = LocalContext.current
    var scaleDraft by remember(prefs.markdownScale) { mutableFloatStateOf(prefs.markdownScale) }
    val cardBorder = BorderStroke(if (semantic.isDark) 1.dp else 0.5.dp, semantic.border)
    val dynamicPreviewScheme = remember(context, semantic.isDark) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            if (semantic.isDark) dynamicDarkColorScheme(context) else dynamicLightColorScheme(context)
        } else {
            null
        }
    }

    SettingsExpressiveScaffold(
        title = stringResource(R.string.settings_tab_appearance),
        showBack = showBack,
        onBack = onBack,
        modifier = modifier,
    ) { innerPadding ->
        LazyColumn(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding),
            contentPadding = PaddingValues(horizontal = 16.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(18.dp),
        ) {
            // Live Interactive Mini-Chat Preview Card
            item {
                val scaledBodySp = (13.5f * scaleDraft).sp
                val scaledLineSp = (19.5f * scaleDraft).sp
                Surface(
                    shape = RoundedCornerShape(26.dp),
                    color = semantic.cardSurface,
                    border = BorderStroke(if (semantic.isDark) 1.dp else 0.5.dp, semantic.border),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Column(
                        modifier = Modifier.padding(18.dp),
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            SokamiHeroMorphEmblem(
                                size = 40.dp,
                                containerColor = cs.primaryContainer,
                                active = true,
                                showHalo = false,
                            ) {
                                Icon(
                                    painter = painterResource(R.drawable.ic_sokami_glyph),
                                    contentDescription = null,
                                    tint = cs.onPrimaryContainer,
                                    modifier = Modifier.size(18.dp),
                                )
                            }
                            Column(modifier = Modifier.weight(1f)) {
                                Text(
                                    text = stringResource(R.string.appearance_preview_title),
                                    style = MaterialTheme.typography.titleSmall,
                                    fontWeight = FontWeight.SemiBold,
                                    color = cs.onSurface,
                                )
                                Text(
                                    text = "Google Sans Flex · ${(scaleDraft * 100f).roundToInt()}%",
                                    style = MaterialTheme.typography.labelSmall.tabularNums(),
                                    color = cs.primary,
                                )
                            }
                        }

                        // Mini User Bubble
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(start = 36.dp),
                            horizontalArrangement = Arrangement.End,
                        ) {
                            Surface(
                                shape = RoundedCornerShape(topStart = 18.dp, topEnd = 18.dp, bottomStart = 18.dp, bottomEnd = 5.dp),
                                color = cs.primaryContainer,
                                contentColor = cs.onPrimaryContainer,
                                modifier = Modifier.widthIn(max = 360.dp),
                            ) {
                                Text(
                                    text = stringResource(R.string.chat_quick_code),
                                    style = MaterialTheme.typography.bodyMedium.copy(fontSize = scaledBodySp, lineHeight = scaledLineSp),
                                    modifier = Modifier.padding(horizontal = 13.dp, vertical = 8.dp),
                                )
                            }
                        }

                        // Mini Assistant Reply + Inline Code Chip
                        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            Text(
                                text = stringResource(R.string.appearance_preview_body),
                                style = MaterialTheme.typography.bodyMedium.copy(fontSize = scaledBodySp, lineHeight = scaledLineSp),
                                color = cs.onSurface,
                            )
                            Surface(
                                shape = RoundedCornerShape(10.dp),
                                color = semantic.codeBg,
                                border = BorderStroke(0.5.dp, semantic.border),
                            ) {
                                Text(
                                    text = "sokami.config.ts",
                                    style = MaterialTheme.typography.labelSmall.copy(
                                        fontFamily = SokamiMonoFontFamily,
                                        fontSize = (11.5f * scaleDraft).sp,
                                    ),
                                    color = cs.primary,
                                    modifier = Modifier.padding(horizontal = 10.dp, vertical = 5.dp),
                                )
                            }
                        }
                    }
                }
            }

            // Theme mode
            item {
                Column {
                    SokamiSectionHeader(title = stringResource(R.string.appearance_theme_mode))
                    SokamiConnectedButtonGroup(
                        options = listOf(
                            SokamiSegmentOption(ThemeMode.SYSTEM, stringResource(R.string.gen_lang_system), SokamiIcons.Tune),
                            SokamiSegmentOption(ThemeMode.DARK, stringResource(R.string.gen_theme_dark), SokamiIcons.Moon),
                            SokamiSegmentOption(ThemeMode.LIGHT, stringResource(R.string.gen_theme_light), SokamiIcons.Sun),
                        ),
                        selected = prefs.theme,
                        onSelect = { onUpdatePreferences(prefs.copy(theme = it)) },
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            }

            // 5 Authentic 3-Tone Material You Cookie9Sided Palette Swatches
            item {
                Column {
                    SokamiSectionHeader(title = stringResource(R.string.appearance_palette))
                    Surface(
                        shape = RoundedCornerShape(24.dp),
                        color = semantic.cardSurface,
                        border = cardBorder,
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 10.dp, vertical = 16.dp),
                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            val palettes = listOf(
                                ColorPalettePreset.DYNAMIC to R.string.appearance_palette_dynamic,
                                ColorPalettePreset.NEUTRAL to R.string.appearance_palette_neutral,
                                ColorPalettePreset.SAGE to R.string.appearance_palette_sage,
                                ColorPalettePreset.INDIGO to R.string.appearance_palette_indigo,
                                ColorPalettePreset.AMBER to R.string.appearance_palette_amber,
                            )
                            palettes.forEach { (preset, labelRes) ->
                                val selected = prefs.palette == preset
                                val (c1, c2, c3) = preset.previewSwatchTriplet(semantic.isDark, dynamicPreviewScheme)
                                Column(
                                    modifier = Modifier.weight(1f),
                                    horizontalAlignment = Alignment.CenterHorizontally,
                                    verticalArrangement = Arrangement.spacedBy(7.dp),
                                ) {
                                    SokamiColorSwatchMorph(
                                        primaryColor = c1,
                                        secondaryColor = c2,
                                        tertiaryColor = c3,
                                        selected = selected,
                                        onClick = { onUpdatePreferences(prefs.copy(palette = preset)) },
                                        size = 50.dp,
                                        contentDescription = stringResource(labelRes),
                                    ) {
                                        androidx.compose.animation.AnimatedVisibility(
                                            visible = selected,
                                            enter = if (reducedMotion) {
                                                EnterTransition.None
                                            } else {
                                                scaleIn(SokamiMotion.snapSpatial(), initialScale = 0.6f) + fadeIn(SokamiMotion.quickFloat())
                                            },
                                            exit = if (reducedMotion) {
                                                ExitTransition.None
                                            } else {
                                                scaleOut(SokamiMotion.snapSpatial(), targetScale = 0.6f) + fadeOut(SokamiMotion.quickFloat())
                                            },
                                        ) {
                                            Surface(
                                                shape = CircleShape,
                                                color = semantic.cardSurface,
                                                shadowElevation = 2.dp,
                                                modifier = Modifier.size(24.dp),
                                            ) {
                                                Box(contentAlignment = Alignment.Center) {
                                                    Icon(
                                                        SokamiIcons.Check,
                                                        contentDescription = null,
                                                        tint = c1,
                                                        modifier = Modifier.size(14.dp),
                                                    )
                                                }
                                            }
                                        }
                                    }
                                    Text(
                                        text = stringResource(labelRes),
                                        style = MaterialTheme.typography.labelSmall,
                                        fontWeight = if (selected) FontWeight.Bold else FontWeight.Medium,
                                        color = if (selected) cs.primary else cs.onSurfaceVariant,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                        textAlign = TextAlign.Center,
                                    )
                                }
                            }
                        }
                    }
                }
            }

            // AMOLED Black Toggle (only active in dark mode)
            item {
                val amoledDesc = if (semantic.isDark) {
                    stringResource(R.string.appearance_amoled_desc)
                } else {
                    "${stringResource(R.string.appearance_amoled_desc)} · ${stringResource(R.string.appearance_amoled_dark_only)}"
                }
                SokamiSegmentedColumn {
                    SokamiSegmentedSwitchRow(
                        index = 0,
                        count = 1,
                        headline = stringResource(R.string.appearance_amoled_title),
                        supporting = amoledDesc,
                        leadingIcon = SokamiIcons.Moon,
                        leadingBadgeShape = SokamiShapes.CookieBadge,
                        leadingBadgeColor = cs.secondaryContainer,
                        leadingTint = cs.onSecondaryContainer,
                        checked = prefs.amoledDark,
                        enabled = semantic.isDark,
                        onCheckedChange = { onUpdatePreferences(prefs.copy(amoledDark = it)) },
                    )
                }
            }

            // Markdown Reading Scale Slider (local draft during drag, persisted on release)
            item {
                Surface(
                    shape = RoundedCornerShape(24.dp),
                    color = semantic.cardSurface,
                    border = cardBorder,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Column(
                        modifier = Modifier.padding(18.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(
                                text = stringResource(R.string.appearance_markdown_scale),
                                style = MaterialTheme.typography.titleSmall,
                                fontWeight = FontWeight.Medium,
                            )
                            Surface(
                                shape = CircleShape,
                                color = cs.primaryContainer,
                            ) {
                                Text(
                                    text = "${(scaleDraft * 100f).roundToInt()}%",
                                    style = MaterialTheme.typography.labelMedium.tabularNums(),
                                    fontWeight = FontWeight.Bold,
                                    color = cs.onPrimaryContainer,
                                    modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp),
                                )
                            }
                        }
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            Text("Aa", style = MaterialTheme.typography.labelSmall, color = cs.onSurfaceVariant)
                            SokamiExpressiveSlider(
                                value = scaleDraft,
                                onValueChange = { v ->
                                    val snapped = ((v * 20f).roundToInt() / 20f).coerceIn(0.85f, 1.35f)
                                    scaleDraft = snapped
                                },
                                onValueChangeFinished = {
                                    if (scaleDraft != prefs.markdownScale) {
                                        onUpdatePreferences(prefs.copy(markdownScale = scaleDraft))
                                    }
                                },
                                valueRange = 0.85f..1.35f,
                                steps = 9,
                                valueLabel = { v -> "${(v * 100f).roundToInt()}%" },
                                modifier = Modifier.weight(1f),
                            )
                            Text("Aa", style = MaterialTheme.typography.titleMedium, color = cs.onSurface)
                        }
                    }
                }
            }
        }
    }
}

/** General Settings Subpage: Language, Privacy, Always-Allow tools, Undoable File Batches & About. */
@Composable
fun GeneralSettingsPane(
    prefs: AppPreferences,
    alwaysAllowTools: List<String>,
    fileBatches: List<FileOpBatch>,
    showBack: Boolean,
    onBack: () -> Unit,
    callbacks: ExpressiveSettingsCallbacks,
    modifier: Modifier = Modifier,
    activeBackend: BackendKind = BackendKind.LOCAL,
) {
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current
    val haptics = LocalSokamiHaptics.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val snackbarHostState = remember { SnackbarHostState() }
    var showClearAllowlistConfirm by remember { mutableStateOf(false) }
    var undoingBatchId by remember { mutableStateOf<String?>(null) }
    var showLicensesSheet by remember { mutableStateOf(false) }

    SettingsExpressiveScaffold(
        title = stringResource(R.string.settings_tab_general),
        showBack = showBack,
        onBack = onBack,
        snackbarHost = { SokamiExpressiveSnackbarHost(snackbarHostState) },
        modifier = modifier,
    ) { innerPadding ->
        LazyColumn(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding),
            contentPadding = PaddingValues(horizontal = 16.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            item {
                Column {
                    SokamiSectionHeader(title = stringResource(R.string.gen_language))
                    SokamiConnectedButtonGroup(
                        options = listOf(
                            SokamiSegmentOption(AppLocaleMode.SYSTEM, stringResource(R.string.gen_lang_system)),
                            SokamiSegmentOption(AppLocaleMode.ZH_CN, stringResource(R.string.gen_lang_zh)),
                            SokamiSegmentOption(AppLocaleMode.EN_US, stringResource(R.string.gen_lang_en)),
                        ),
                        selected = prefs.locale,
                        onSelect = { callbacks.onUpdatePreferences(prefs.copy(locale = it)) },
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            }

            item {
                SokamiSegmentedColumn(title = stringResource(R.string.settings_general_section_privacy)) {
                    SokamiSegmentedSwitchRow(
                        index = 0,
                        count = 1,
                        headline = stringResource(R.string.gen_sensitive_plain_title),
                        supporting = stringResource(R.string.gen_sensitive_plain_desc),
                        leadingIcon = SokamiIcons.Eye,
                        leadingBadgeShape = SokamiShapes.PentagonBadge,
                        leadingBadgeColor = cs.primaryContainer,
                        leadingTint = cs.onPrimaryContainer,
                        checked = prefs.showSensitivePlaintext,
                        onCheckedChange = { callbacks.onUpdatePreferences(prefs.copy(showSensitivePlaintext = it)) },
                    )
                }
            }

            // Always-Allowed Tools (Local Agent scope)
            if (activeBackend == BackendKind.REMOTE) {
                item { LocalOnlyScopeBanner() }
            }
            item {
                SokamiSegmentedColumn(
                    title = stringResource(R.string.gen_always_allow_title),
                    titleTrailing = if (alwaysAllowTools.isNotEmpty()) {
                        {
                            TextButton(
                                onClick = {
                                    haptics.reject()
                                    showClearAllowlistConfirm = true
                                },
                                contentPadding = PaddingValues(horizontal = 8.dp, vertical = 2.dp),
                            ) {
                                Text(
                                    text = stringResource(R.string.gen_always_allow_clear),
                                    style = MaterialTheme.typography.labelMedium,
                                    color = cs.error,
                                )
                            }
                        }
                    } else {
                        null
                    },
                ) {
                    if (alwaysAllowTools.isEmpty()) {
                        SokamiSegmentedRow(
                            index = 0,
                            count = 1,
                            headline = stringResource(R.string.gen_always_allow_empty),
                            headlineColor = cs.onSurfaceVariant,
                            leadingIcon = SokamiIcons.Shield,
                            leadingTint = cs.onSurfaceVariant,
                        )
                    } else {
                        alwaysAllowTools.forEachIndexed { idx, toolName ->
                            SokamiSegmentedRow(
                                index = idx,
                                count = alwaysAllowTools.size,
                                headline = toolName,
                                leadingIcon = SokamiIcons.Shield,
                                leadingBadgeShape = SokamiShapes.PentagonBadge,
                                leadingBadgeColor = semantic.accentEmeraldContainer,
                                leadingTint = semantic.accentEmerald,
                                trailing = {
                                    TextButton(
                                        onClick = { scope.launch { callbacks.onRevokeAlwaysAllowTool(toolName) } },
                                        contentPadding = PaddingValues(horizontal = 8.dp, vertical = 2.dp),
                                    ) {
                                        Text(stringResource(R.string.gen_always_allow_revoke), color = cs.error)
                                    }
                                },
                            )
                        }
                    }
                }
            }

            // Undoable File Batches
            item {
                SokamiSegmentedColumn(title = stringResource(R.string.gen_batches_title)) {
                    if (fileBatches.isEmpty()) {
                        SokamiSegmentedRow(
                            index = 0,
                            count = 1,
                            headline = stringResource(R.string.gen_batches_empty),
                            headlineColor = cs.onSurfaceVariant,
                            leadingIcon = SokamiIcons.Folder,
                            leadingTint = cs.onSurfaceVariant,
                        )
                    } else {
                        fileBatches.forEachIndexed { idx, batch ->
                            SokamiSegmentedRow(
                                index = idx,
                                count = fileBatches.size,
                                headline = batch.summary,
                                supporting = stringResource(R.string.file_batch_items_count, batch.records.size),
                                leadingIcon = SokamiIcons.Folder,
                                leadingBadgeShape = SokamiShapes.FileToolBadge,
                                leadingBadgeColor = semantic.accentAmberContainer,
                                leadingTint = semantic.accentAmber,
                                trailing = {
                                    if (batch.rolledBackAt != null) {
                                        SokamiStatusPill(
                                            label = stringResource(R.string.file_batch_undone),
                                            accentColor = semantic.success,
                                            containerColor = semantic.successContainer,
                                            leadingIcon = SokamiIcons.Check,
                                            showDot = false,
                                        )
                                    } else {
                                        val isUndoing = undoingBatchId == batch.id
                                        SokamiTonalButton(
                                            enabled = undoingBatchId == null,
                                            onClick = {
                                                undoingBatchId = batch.id
                                                scope.launch {
                                                    try {
                                                        val undoRes = callbacks.onUndoFileBatch(batch.id)
                                                        if (undoRes.isSuccess) {
                                                            haptics.confirm()
                                                            val msg = undoRes.getOrNull().orEmpty().ifBlank { context.getString(R.string.file_batch_undone) }
                                                            snackbarHostState.showSnackbar(msg)
                                                        } else {
                                                            haptics.reject()
                                                            val err = undoRes.exceptionOrNull()?.message ?: context.getString(R.string.err_generic_failed)
                                                            snackbarHostState.showSnackbar(err)
                                                        }
                                                    } finally {
                                                        undoingBatchId = null
                                                    }
                                                }
                                            },
                                            contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                                        ) {
                                            if (isUndoing) {
                                                SokamiCircularWavyProgress(size = 14.dp, color = LocalContentColor.current)
                                                Spacer(Modifier.width(6.dp))
                                            }
                                            Text(stringResource(R.string.file_batch_undo_all), style = MaterialTheme.typography.labelMedium)
                                        }
                                    }
                                },
                            )
                        }
                    }
                }
            }

            item {
                val appVersion = rememberAppVersionName()

                SokamiSegmentedColumn(title = stringResource(R.string.settings_general_section_about)) {
                    SokamiSegmentedRow(
                        index = 0,
                        count = 1,
                        headline = stringResource(R.string.gen_open_source_licenses),
                        supporting = stringResource(R.string.gen_open_source_licenses_desc),
                        leadingIcon = SokamiIcons.Code,
                        leadingBadgeShape = SokamiShapes.PentagonBadge,
                        leadingBadgeColor = cs.secondaryContainer,
                        leadingTint = cs.onSecondaryContainer,
                        trailing = {
                            Icon(
                                imageVector = SokamiIcons.ChevronRight,
                                contentDescription = null,
                                tint = cs.onSurfaceVariant,
                                modifier = Modifier.size(18.dp),
                            )
                        },
                        onClick = { showLicensesSheet = true },
                    )
                }

                Spacer(Modifier.height(12.dp))

                Surface(
                    shape = RoundedCornerShape(22.dp),
                    color = semantic.cardSurface,
                    border = BorderStroke(if (semantic.isDark) 1.dp else 0.5.dp, semantic.border),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Row(
                        modifier = Modifier.padding(16.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Icon(
                            painter = painterResource(R.drawable.ic_sokami_glyph),
                            contentDescription = null,
                            tint = cs.primary,
                            modifier = Modifier.size(24.dp),
                        )
                        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            Text(
                                text = "Sokami Android · v$appVersion",
                                style = MaterialTheme.typography.titleSmall.tabularNums(),
                                fontWeight = FontWeight.SemiBold,
                                color = cs.onSurface,
                            )
                            val aboutFull = stringResource(R.string.gen_about, appVersion)
                            Text(
                                text = aboutFull.substringAfter(" · ", aboutFull),
                                style = MaterialTheme.typography.bodySmall,
                                color = cs.onSurfaceVariant,
                            )
                        }
                    }
                }
            }
        }
    }

    if (showClearAllowlistConfirm) {
        SokamiExpressiveDialog(
            onDismissRequest = { showClearAllowlistConfirm = false },
            title = stringResource(R.string.general_clear_allowlist_title),
            body = stringResource(R.string.general_clear_allowlist_body),
            icon = SokamiIcons.Shield,
            destructive = true,
            confirmLabel = stringResource(R.string.gen_always_allow_clear),
            dismissLabel = stringResource(R.string.action_cancel),
            onConfirm = {
                showClearAllowlistConfirm = false
                scope.launch { callbacks.onClearAlwaysAllowTools() }
            },
        )
    }

    if (showLicensesSheet) {
        OpenSourceLicensesSheet(onDismiss = { showLicensesSheet = false })
    }
}

private sealed interface NoticeBlock {
    data class Heading(val text: String, val major: Boolean) : NoticeBlock
    data class Paragraph(val text: String) : NoticeBlock
}

private fun parseNoticeBlocks(raw: String): List<NoticeBlock> {
    val lines = raw.replace("\r\n", "\n").lines()
    val blocks = mutableListOf<NoticeBlock>()
    val buf = StringBuilder()
    var i = 0

    fun flushParagraph() {
        val text = buf.toString().trim()
        if (text.isNotEmpty()) {
            blocks.add(NoticeBlock.Paragraph(text))
        }
        buf.clear()
    }

    fun isRuleLine(s: String, ch: Char): Boolean {
        val t = s.trim()
        return t.length >= 4 && t.all { it == ch }
    }

    while (i < lines.size) {
        val line = lines[i]
        when {
            isRuleLine(line, '=') -> {
                flushParagraph()
                // Look ahead for heading line(s) between === rules
                if (i + 1 < lines.size && lines[i + 1].isNotBlank() && !isRuleLine(lines[i + 1], '=')) {
                    blocks.add(NoticeBlock.Heading(lines[i + 1].trim(), major = true))
                    i += 2
                    if (i < lines.size && isRuleLine(lines[i], '=')) i++
                } else {
                    i++
                }
            }
            isRuleLine(line, '-') -> {
                flushParagraph()
                if (i + 1 < lines.size && lines[i + 1].isNotBlank() && !isRuleLine(lines[i + 1], '-')) {
                    blocks.add(NoticeBlock.Heading(lines[i + 1].trim(), major = false))
                    i += 2
                    if (i < lines.size && isRuleLine(lines[i], '-')) i++
                } else {
                    i++
                }
            }
            line.isBlank() -> {
                flushParagraph()
                i++
            }
            else -> {
                if (buf.isNotEmpty()) buf.append('\n')
                buf.append(line.trimEnd())
                i++
            }
        }
    }
    flushParagraph()
    return blocks
}

@Composable
private fun OpenSourceLicensesSheet(onDismiss: () -> Unit) {
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current
    val haptics = LocalSokamiHaptics.current
    val reducedMotion = LocalReducedMotion.current
    val context = LocalContext.current
    val searchState = rememberTextFieldState()
    val query = searchState.text.toString().trim()
    val listMaxHeight = (LocalConfiguration.current.screenHeightDp.dp * 0.60f).coerceIn(220.dp, 520.dp)

    var rawNotices by remember { mutableStateOf<String?>(null) }
    var copied by remember { mutableStateOf(false) }

    LaunchedEffect(context) {
        rawNotices = withContext(Dispatchers.IO) {
            try {
                context.assets.open("THIRD_PARTY_NOTICES.txt").bufferedReader().use { it.readText() }
            } catch (_: Throwable) {
                "MIT License · https://github.com/Mashiro0619/Sokami"
            }
        }
    }
    LaunchedEffect(copied) {
        if (copied) {
            delay(2_000)
            copied = false
        }
    }

    val allBlocks = remember(rawNotices) { rawNotices?.let(::parseNoticeBlocks).orEmpty() }
    val filteredBlocks = remember(allBlocks, query) {
        if (query.isEmpty()) allBlocks
        else allBlocks.filter { block ->
            when (block) {
                is NoticeBlock.Heading -> block.text.contains(query, ignoreCase = true)
                is NoticeBlock.Paragraph -> block.text.contains(query, ignoreCase = true)
            }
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
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(
                    text = stringResource(R.string.gen_open_source_licenses),
                    style = MaterialTheme.typography.titleLarge,
                    fontWeight = FontWeight.SemiBold,
                    modifier = Modifier.weight(1f),
                )
                if (rawNotices != null) {
                    SokamiIconButton(
                        onClick = {
                            val ok = copyToClipboard(context, "sokami_licenses", rawNotices!!)
                            if (ok) {
                                haptics.confirm()
                                copied = true
                            } else {
                                haptics.reject()
                            }
                        },
                        hapticClick = false,
                        modifier = Modifier.size(44.dp),
                    ) {
                        AnimatedContent(
                            targetState = copied,
                            transitionSpec = {
                                if (reducedMotion) {
                                    EnterTransition.None togetherWith ExitTransition.None
                                } else {
                                    (fadeIn(SokamiMotion.quickFloat()) + scaleIn(initialScale = 0.8f)) togetherWith
                                        (fadeOut(SokamiMotion.quickFloat()) + scaleOut(targetScale = 0.8f))
                                }
                            },
                            label = "licensesCopyIcon",
                        ) { isCopied ->
                            Icon(
                                imageVector = if (isCopied) SokamiIcons.Check else SokamiIcons.Copy,
                                contentDescription = stringResource(if (isCopied) R.string.action_copied else R.string.action_copy),
                                tint = if (isCopied) semantic.success else cs.onSurfaceVariant,
                                modifier = Modifier.size(18.dp),
                            )
                        }
                    }
                }
            }

            if (rawNotices != null) {
                SokamiSearchPill(
                    state = searchState,
                    placeholder = stringResource(R.string.general_licenses_search_hint),
                    containerColor = semantic.cardSurface,
                )
            }

            when {
                rawNotices == null -> Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(200.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    SokamiLoadingIndicator(contained = true, size = 42.dp)
                }
                filteredBlocks.isEmpty() -> Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(vertical = 28.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        text = stringResource(R.string.models_remote_no_match),
                        style = MaterialTheme.typography.bodyMedium,
                        color = cs.onSurfaceVariant,
                    )
                }
                else -> Surface(
                    shape = RoundedCornerShape(18.dp),
                    color = semantic.codeBg,
                    border = BorderStroke(if (semantic.isDark) 1.dp else 0.75.dp, semantic.border),
                    modifier = Modifier
                        .fillMaxWidth()
                        .weight(1f, fill = false)
                        .heightIn(max = listMaxHeight),
                ) {
                    SelectionContainer {
                        LazyColumn(
                            contentPadding = PaddingValues(horizontal = 14.dp, vertical = 14.dp),
                            verticalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            items(filteredBlocks) { block ->
                                when (block) {
                                    is NoticeBlock.Heading -> Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                        if (block.major) {
                                            HorizontalDivider(color = semantic.border)
                                        }
                                        Text(
                                            text = block.text,
                                            style = if (block.major) {
                                                MaterialTheme.typography.titleSmall
                                            } else {
                                                MaterialTheme.typography.labelLarge
                                            },
                                            fontWeight = FontWeight.SemiBold,
                                            color = if (block.major) cs.primary else cs.onSurface,
                                        )
                                    }
                                    is NoticeBlock.Paragraph -> Text(
                                        text = block.text,
                                        style = MaterialTheme.typography.bodySmall.copy(
                                            fontFamily = SokamiMonoFontFamily,
                                            lineHeight = 18.sp,
                                        ),
                                        color = cs.onSurfaceVariant,
                                    )
                                }
                            }
                        }
                    }
                }
            }

            Spacer(Modifier.height(6.dp))
        }
    }
}

@Composable
private fun rememberAppVersionName(): String {
    val context = LocalContext.current
    return remember(context) {
        runCatching {
            @Suppress("DEPRECATION")
            context.packageManager.getPackageInfo(context.packageName, 0).versionName
        }.getOrNull()?.takeIf { it.isNotBlank() } ?: "0.1.0"
    }
}
