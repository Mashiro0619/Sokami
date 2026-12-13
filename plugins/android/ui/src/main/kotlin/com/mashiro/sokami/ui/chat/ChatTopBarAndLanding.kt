package com.mashiro.sokami.ui.chat

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.displayCutout
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ExperimentalMaterial3ExpressiveApi
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.dp
import com.mashiro.sokami.core.BackendKind
import com.mashiro.sokami.core.SessionAction
import com.mashiro.sokami.core.ConnectionPhase
import com.mashiro.sokami.core.ReasoningLevel
import com.mashiro.sokami.ui.R
import com.mashiro.sokami.ui.navigation.TopBarUiState
import com.mashiro.sokami.ui.navigation.ChatBodyUiState
import com.mashiro.sokami.ui.kit.SokamiBackendMorphBadge
import com.mashiro.sokami.ui.kit.SokamiCircularWavyProgress
import com.mashiro.sokami.ui.kit.SokamiConnectedButtonGroup
import com.mashiro.sokami.ui.kit.SokamiHeroMorphEmblem
import com.mashiro.sokami.ui.kit.SokamiIconButton
import com.mashiro.sokami.ui.kit.SokamiIcons
import com.mashiro.sokami.ui.kit.SokamiPrimaryButton
import com.mashiro.sokami.ui.kit.SokamiSegmentOption
import com.mashiro.sokami.ui.kit.SokamiShapeBadge
import com.mashiro.sokami.ui.kit.SokamiShapes
import com.mashiro.sokami.ui.kit.sokamiPressScale
import com.mashiro.sokami.ui.theme.LocalReducedMotion
import com.mashiro.sokami.ui.theme.LocalSokamiColors
import com.mashiro.sokami.ui.theme.LocalSokamiHaptics
import com.mashiro.sokami.ui.theme.tabularNums

internal fun ReasoningLevel.reasoningLabel(): Int = when (this) {
    ReasoningLevel.OFF -> R.string.reasoning_off
    ReasoningLevel.MINIMAL -> R.string.reasoning_minimal
    ReasoningLevel.LOW -> R.string.reasoning_low
    ReasoningLevel.MEDIUM -> R.string.reasoning_medium
    ReasoningLevel.HIGH -> R.string.reasoning_high
    ReasoningLevel.XHIGH -> R.string.reasoning_xhigh
    ReasoningLevel.MAX -> R.string.reasoning_max
}

/**
 * Flagship minimal MD3E 1.6 floating chat top bar:
 * - Clean borderless tactile Menu (left) & New Session compose (right) icon triggers
 * - Content-hugging centered Model & Backend Pill with morphing `Clover4Leaf` <-> `Gem` badge
 *   (single-line model selector on empty landing; compact title + model subtitle in active chats)
 * - Contextual Diff count pill & Swarm trigger
 */
@Composable
fun ChatExpressiveTopBar(
    backendKind: BackendKind,
    state: TopBarUiState,
    modelDisplayName: String,
    reasoning: ReasoningLevel,
    onOpenDrawer: () -> Unit,
    onOpenModelPicker: () -> Unit,
    onOpenWorkbench: (WorkbenchTab) -> Unit,
    onOpenSwarm: () -> Unit,
    onNewSession: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val haptics = LocalSokamiHaptics.current
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current
    val reducedMotion = LocalReducedMotion.current
    val compactActions = LocalConfiguration.current.screenWidthDp < 380
    val pillInteraction = remember { MutableInteractionSource() }
    val activeTitle = state.activeSessionTitle
    val hasActiveChat = state.hasActiveChat
    val modelLabel = buildString {
        append(modelDisplayName.ifBlank { stringResource(R.string.chat_model_picker_title) })
        if (modelDisplayName.isNotBlank() && reasoning != ReasoningLevel.OFF) {
            append(" · ")
            append(stringResource(reasoning.reasoningLabel()))
        }
    }
    val diffCount = state.diffCount
    val pendingBadge = state.pendingBadge
    val activeTodoCount = state.activeTodoCount
    val remoteDotColor = when (state.connectionPhase) {
        ConnectionPhase.CONNECTED -> semantic.success
        ConnectionPhase.CONNECTING, ConnectionPhase.RECONNECTING -> semantic.warning
        else -> cs.onSurfaceVariant
    }

    Layout(
        modifier = modifier
            .fillMaxWidth()
            .windowInsetsPadding(WindowInsets.displayCutout.only(WindowInsetsSides.Horizontal))
            .statusBarsPadding()
            .padding(horizontal = 6.dp, vertical = 4.dp),
        content = {
            // Slot 0: Left borderless tactile menu trigger + pending indicator
            Box {
                TopBarIconAction(
                    icon = SokamiIcons.Menu,
                    contentDescription = stringResource(R.string.action_menu),
                    compact = compactActions,
                    onClick = onOpenDrawer,
                )
                if (pendingBadge > 0) {
                    Surface(
                        shape = CircleShape,
                        color = cs.error,
                        border = BorderStroke(1.5.dp, semantic.pageCanvas),
                        modifier = Modifier
                            .align(Alignment.TopEnd)
                            .padding(top = 8.dp, end = 8.dp)
                            .size(9.dp),
                    ) {}
                }
            }

            // Slot 1: Visually centered Model & Backend Pill with remote status dot
            val pillDesc = "${stringResource(R.string.chat_model_picker_title)}: $modelLabel"
            val isRemotePulsing = backendKind == BackendKind.REMOTE &&
                (state.connectionPhase == ConnectionPhase.CONNECTING || state.connectionPhase == ConnectionPhase.RECONNECTING)
            val remoteDotAlpha = if (isRemotePulsing && !reducedMotion) {
                val pulse = rememberInfiniteTransition(label = "remoteDotPulse")
                val a by pulse.animateFloat(
                    initialValue = 0.35f,
                    targetValue = 1f,
                    animationSpec = infiniteRepeatable(tween(750), RepeatMode.Reverse),
                    label = "remoteDotAlpha",
                )
                a
            } else {
                1f
            }
            Surface(
                enabled = state.canPickModel,
                onClick = {
                    haptics.click()
                    onOpenModelPicker()
                },
                interactionSource = pillInteraction,
                shape = CircleShape,
                color = if (semantic.isDark) cs.surfaceContainerHigh else semantic.cardSurface,
                border = BorderStroke(if (semantic.isDark) 0.75.dp else 0.5.dp, semantic.border),
                modifier = Modifier
                    .widthIn(max = 264.dp)
                    .animateContentSize()
                    .sokamiPressScale(pillInteraction, enabled = state.canPickModel, pressedScale = 0.96f, reducedMotion = reducedMotion)
                    .semantics(mergeDescendants = true) { contentDescription = pillDesc },
            ) {
                Row(
                    modifier = Modifier
                        .heightIn(min = 40.dp)
                        .padding(
                            start = 6.dp,
                            end = 11.dp,
                            top = if (hasActiveChat) 5.dp else 6.dp,
                            bottom = if (hasActiveChat) 5.dp else 6.dp,
                        ),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(7.dp),
                ) {
                    Box {
                        SokamiBackendMorphBadge(
                            backend = backendKind,
                            size = 26.dp,
                            containerColor = cs.primaryContainer,
                        ) {
                            Icon(
                                imageVector = if (backendKind == BackendKind.LOCAL) SokamiIcons.Phone else SokamiIcons.Desktop,
                                contentDescription = null,
                                tint = cs.onPrimaryContainer,
                                modifier = Modifier.size(13.dp),
                            )
                        }
                        if (backendKind == BackendKind.REMOTE) {
                            Surface(
                                shape = CircleShape,
                                color = remoteDotColor,
                                border = BorderStroke(
                                    1.5.dp,
                                    if (semantic.isDark) cs.surfaceContainerHigh else semantic.cardSurface,
                                ),
                                modifier = Modifier
                                    .align(Alignment.BottomEnd)
                                    .offset(x = 1.dp, y = 1.dp)
                                    .size(9.dp)
                                    .graphicsLayer { alpha = remoteDotAlpha },
                            ) {}
                        }
                    }
                    if (hasActiveChat) {
                        Column(
                            modifier = Modifier.weight(1f, fill = false),
                            verticalArrangement = Arrangement.spacedBy(1.dp),
                        ) {
                            Text(
                                text = activeTitle ?: stringResource(R.string.drawer_untitled),
                                style = MaterialTheme.typography.labelLarge,
                                color = cs.onSurface,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            Text(
                                text = modelLabel,
                                style = MaterialTheme.typography.labelSmall,
                                color = cs.onSurfaceVariant,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    } else {
                        Text(
                            text = modelLabel,
                            style = MaterialTheme.typography.labelLarge,
                            fontWeight = FontWeight.Medium,
                            color = if (modelDisplayName.isNotBlank()) cs.onSurface else cs.onSurfaceVariant,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f, fill = false),
                        )
                    }
                    Icon(
                        imageVector = SokamiIcons.ChevronDown,
                        contentDescription = null,
                        tint = cs.onSurfaceVariant,
                        modifier = Modifier.size(14.dp),
                    )
                }
            }

            // Slot 2: Right actions (Diff/Workbench + Swarm + New Session)
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(if (compactActions) 0.dp else 2.dp),
            ) {
                if (diffCount > 0) {
                    val diffInteraction = remember { MutableInteractionSource() }
                    Surface(
                        onClick = {
                            haptics.click()
                            onOpenWorkbench(WorkbenchTab.DIFF)
                        },
                        interactionSource = diffInteraction,
                        shape = CircleShape,
                        color = cs.primaryContainer,
                        contentColor = cs.onPrimaryContainer,
                        modifier = Modifier
                            .heightIn(min = 38.dp)
                            .sokamiPressScale(diffInteraction, reducedMotion = reducedMotion),
                    ) {
                        Row(
                            modifier = Modifier.padding(horizontal = 10.dp, vertical = 7.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            Icon(SokamiIcons.Diff, contentDescription = stringResource(R.string.workbench_title), modifier = Modifier.size(14.dp))
                            Text(
                                text = diffCount.toString(),
                                style = MaterialTheme.typography.labelMedium.tabularNums(),
                            )
                        }
                    }
                } else if (hasActiveChat || activeTodoCount > 0 || backendKind == BackendKind.LOCAL) {
                    Box {
                        TopBarIconAction(
                            icon = if (!hasActiveChat && activeTodoCount == 0) SokamiIcons.Folder else SokamiIcons.Checklist,
                            contentDescription = stringResource(R.string.workbench_title),
                            tint = if (activeTodoCount > 0) cs.primary else cs.onSurface,
                            compact = compactActions,
                            onClick = {
                                val defaultTab = when {
                                    activeTodoCount > 0 -> WorkbenchTab.TODO
                                    hasActiveChat -> WorkbenchTab.STATS
                                    else -> WorkbenchTab.FILES
                                }
                                onOpenWorkbench(defaultTab)
                            },
                        )
                        if (activeTodoCount > 0) {
                            Surface(
                                shape = CircleShape,
                                color = cs.primary,
                                border = BorderStroke(1.5.dp, semantic.pageCanvas),
                                modifier = Modifier
                                    .align(Alignment.TopEnd)
                                    .padding(top = 8.dp, end = 8.dp)
                                    .size(9.dp),
                            ) {}
                        }
                    }
                }

                if (state.supportsSwarm) {
                    TopBarIconAction(
                        icon = SokamiIcons.Swarm,
                        contentDescription = stringResource(R.string.tab_swarm),
                        tint = if (state.hasSwarm) cs.primary else cs.onSurface,
                        compact = compactActions,
                        onClick = onOpenSwarm,
                    )
                }

                TopBarIconAction(
                    icon = SokamiIcons.SquarePen,
                    contentDescription = stringResource(R.string.drawer_new_session),
                    compact = compactActions,
                    onClick = onNewSession,
                )
            }
        },
    ) { measurables, constraints ->
        val loose = constraints.copy(minWidth = 0, minHeight = 0)
        val left = measurables[0].measure(loose)
        val right = measurables[2].measure(loose)
        val gap = 6.dp.roundToPx()
        val maxCenterWidth = (constraints.maxWidth - left.width - right.width - gap * 2).coerceAtLeast(0)
        val center = measurables[1].measure(
            Constraints(
                minWidth = 0,
                maxWidth = maxCenterWidth,
                minHeight = 0,
                maxHeight = loose.maxHeight,
            ),
        )
        val totalHeight = maxOf(left.height, center.height, right.height)
        val idealCenterX = (constraints.maxWidth - center.width) / 2
        val minCenterX = left.width + gap
        val maxCenterX = (constraints.maxWidth - right.width - gap - center.width).coerceAtLeast(minCenterX)
        val centerX = idealCenterX.coerceIn(minCenterX, maxCenterX)
        layout(constraints.maxWidth, totalHeight) {
            left.placeRelative(0, (totalHeight - left.height) / 2)
            center.placeRelative(centerX, (totalHeight - center.height) / 2)
            right.placeRelative(constraints.maxWidth - right.width, (totalHeight - right.height) / 2)
        }
    }
}

@Composable
private fun TopBarIconAction(
    icon: ImageVector,
    contentDescription: String,
    onClick: () -> Unit,
    tint: Color = MaterialTheme.colorScheme.onSurface,
    compact: Boolean = false,
) {
    SokamiIconButton(
        onClick = onClick,
        modifier = if (compact) Modifier.size(44.dp) else Modifier,
    ) {
        Icon(
            imageVector = icon,
            contentDescription = contentDescription,
            tint = tint,
            modifier = Modifier.size(21.dp),
        )
    }
}

private data class BentoPromptSpec(
    val icon: ImageVector,
    val prompt: String,
    val shape: Shape,
    val badgeBg: Color,
    val badgeFg: Color,
)

/**
 * Flagship MD3E 1.6 Direct-Chat Landing Canvas:
 * - Atmospheric radial ambient aurora tint shifting smoothly between Local (primary) & Remote (tertiary)
 * - Layered breathing Hero Morphing Emblem (`SokamiHeroMorphEmblem` + counter-rotating `SoftBurst` halo)
 * - Crisp editorial typography (`headlineMediumEmphasized`)
 * - High-contrast connected `[Local | Remote]` pill toggle
 * - Sculpted elevated onboarding card OR 2×2 Expressive Prompt Bento Grid
 */
@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@Composable
fun DirectChatEmptyLanding(
    backendKind: BackendKind,
    state: ChatBodyUiState,
    onSelectBackend: (BackendKind) -> Unit,
    onQuickPrompt: (String) -> Unit,
    onOpenModelSettings: () -> Unit,
    onOpenRemoteSettings: () -> Unit,
    onOpenQrScanner: () -> Unit,
    modifier: Modifier = Modifier,
    selectedRemoteProjectName: String? = null,
    onPickRemoteProject: (() -> Unit)? = null,
) {
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current
    val haptics = LocalSokamiHaptics.current
    val hasLocalModels = state.providers.any { it.models.isNotEmpty() }
    val selected = state.activeSession
    val project = selected?.projectId?.let { id -> state.projects.firstOrNull { it.id == id } }
    val connPhase = state.connection?.phase
    val remoteConnected = connPhase == ConnectionPhase.CONNECTED
    val remoteConnecting = connPhase == ConnectionPhase.CONNECTING || connPhase == ConnectionPhase.RECONNECTING

    val auroraPrimary = cs.primaryContainer.copy(alpha = if (semantic.isDark) 0.28f else 0.42f)
    val auroraSecondary = cs.tertiaryContainer.copy(alpha = if (semantic.isDark) 0.14f else 0.20f)

    val bentoPrompts = if (backendKind == BackendKind.REMOTE) {
        listOf(
            BentoPromptSpec(
                icon = SokamiIcons.Diff,
                prompt = stringResource(R.string.chat_quick_remote_status),
                shape = SokamiShapes.FileToolBadge,
                badgeBg = semantic.accentEmeraldContainer,
                badgeFg = semantic.accentEmerald,
            ),
            BentoPromptSpec(
                icon = SokamiIcons.Terminal,
                prompt = stringResource(R.string.chat_quick_remote_debug),
                shape = SokamiShapes.SunnyBadge,
                badgeBg = semantic.accentAmberContainer,
                badgeFg = semantic.accentAmber,
            ),
            BentoPromptSpec(
                icon = SokamiIcons.Brain,
                prompt = stringResource(R.string.chat_quick_explain),
                shape = SokamiShapes.FlowerBadge,
                badgeBg = semantic.accentRoseContainer,
                badgeFg = semantic.accentRose,
            ),
            BentoPromptSpec(
                icon = SokamiIcons.Code,
                prompt = stringResource(R.string.chat_quick_code),
                shape = SokamiShapes.WebToolBadge,
                badgeBg = semantic.accentSkyContainer,
                badgeFg = semantic.accentSky,
            ),
        )
    } else {
        listOf(
            BentoPromptSpec(
                icon = SokamiIcons.Folder,
                prompt = stringResource(R.string.chat_quick_organize),
                shape = SokamiShapes.FileToolBadge,
                badgeBg = semantic.accentEmeraldContainer,
                badgeFg = semantic.accentEmerald,
            ),
            BentoPromptSpec(
                icon = SokamiIcons.Sparkle,
                prompt = stringResource(R.string.chat_quick_summarize),
                shape = SokamiShapes.SunnyBadge,
                badgeBg = semantic.accentAmberContainer,
                badgeFg = semantic.accentAmber,
            ),
            BentoPromptSpec(
                icon = SokamiIcons.Brain,
                prompt = stringResource(R.string.chat_quick_explain),
                shape = SokamiShapes.FlowerBadge,
                badgeBg = semantic.accentRoseContainer,
                badgeFg = semantic.accentRose,
            ),
            BentoPromptSpec(
                icon = SokamiIcons.Code,
                prompt = stringResource(R.string.chat_quick_code),
                shape = SokamiShapes.WebToolBadge,
                badgeBg = semantic.accentSkyContainer,
                badgeFg = semantic.accentSky,
            ),
        )
    }

    BoxWithConstraints(
        modifier = modifier
            .fillMaxSize()
            .drawWithCache {
                // Soft upper-center atmospheric aurora glow (cached across frames)
                val radius = (size.width * 0.85f).coerceAtLeast(1f)
                val center = Offset(size.width * 0.5f, size.height * 0.24f)
                val brush = Brush.radialGradient(
                    colors = listOf(auroraPrimary, auroraSecondary, Color.Transparent),
                    center = center,
                    radius = radius,
                )
                onDrawBehind {
                    drawCircle(brush = brush, radius = radius, center = center)
                }
            },
    ) {
        val reducedMotion = LocalReducedMotion.current
        val compactHeight = maxHeight < 480.dp
        val landscapeCompact = maxHeight < 340.dp && maxWidth >= 500.dp
        val compactWidth = maxWidth < 380.dp
        val landingStateKey = when {
            backendKind == BackendKind.LOCAL && !hasLocalModels -> "local_empty"
            backendKind == BackendKind.REMOTE && remoteConnecting -> "remote_connecting"
            backendKind == BackendKind.REMOTE && !remoteConnected -> "remote_disconnected"
            state.historyFailed -> "history_failed"
            state.historyPending -> "history_pending"
            selected?.readOnlyReason != null -> "read_only"
            selected != null && SessionAction.SEND !in selected.actions -> "external"
            selected != null -> "session_ready"
            backendKind == BackendKind.LOCAL -> "local_ready"
            else -> "remote_ready"
        }

        val heroTitle = when {
            selected != null -> selected.title.ifBlank { stringResource(R.string.drawer_untitled) }
            backendKind == BackendKind.LOCAL -> stringResource(R.string.empty_local_title)
            remoteConnected -> stringResource(R.string.empty_remote_ready_title)
            remoteConnecting -> stringResource(R.string.empty_remote_connecting_title)
            else -> stringResource(R.string.empty_remote_disconnected_title)
        }
        val heroBody = when (landingStateKey) {
            "local_empty" -> stringResource(R.string.empty_local_no_model)
            "local_ready" -> stringResource(R.string.empty_local_ready)
            "remote_connecting" -> stringResource(R.string.empty_remote_connecting_body)
            "remote_disconnected" -> stringResource(R.string.empty_remote_disconnected_body)
            "history_failed" -> stringResource(R.string.history_read_failed)
            "history_pending" -> stringResource(R.string.history_loading)
            "read_only" -> stringResource(R.string.composer_readonly_banner)
            "external" -> stringResource(R.string.composer_external_readonly)
            "session_ready" -> listOfNotNull(
                project?.name?.ifBlank { project.path }, stringResource(R.string.empty_turn_hint),
            ).joinToString("\n")
            else -> stringResource(R.string.empty_remote_ready_body)
        }

        Column(
            modifier = Modifier
                .align(Alignment.Center)
                .widthIn(max = if (landscapeCompact) 680.dp else 560.dp)
                .fillMaxSize()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp, vertical = if (landscapeCompact) 4.dp else if (compactHeight) 8.dp else 16.dp)
                .animateContentSize(),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.Center,
        ) {
            if (!compactHeight) {
                Spacer(Modifier.height(8.dp))
            }

            if (landscapeCompact) {
                // Widescreen compact hero: inline emblem + title so [Local|Remote] and CTA fit 100% above the fold
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp, Alignment.CenterHorizontally),
                ) {
                    SokamiHeroMorphEmblem(
                        size = 44.dp,
                        containerColor = cs.primaryContainer,
                        haloColor = cs.primary.copy(alpha = if (semantic.isDark) 0.16f else 0.14f),
                        active = backendKind == BackendKind.REMOTE && remoteConnecting,
                        showHalo = true,
                    ) {
                        Icon(
                            painter = painterResource(R.drawable.ic_sokami_glyph),
                            contentDescription = stringResource(R.string.app_name),
                            tint = cs.onPrimaryContainer,
                            modifier = Modifier.size(22.dp),
                        )
                    }
                    Text(
                        text = heroTitle,
                        style = MaterialTheme.typography.titleLargeEmphasized,
                        color = cs.onSurface,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }

                Spacer(Modifier.height(4.dp))

                Text(
                    text = heroBody,
                    style = MaterialTheme.typography.bodySmall,
                    color = cs.onSurfaceVariant,
                    textAlign = TextAlign.Center,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier
                        .widthIn(max = 560.dp)
                        .padding(horizontal = 8.dp),
                )

                Spacer(Modifier.height(10.dp))

                if (landingStateKey == "local_empty" || landingStateKey == "remote_disconnected") {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp, Alignment.CenterHorizontally),
                    ) {
                        SokamiConnectedButtonGroup(
                            options = listOf(
                                SokamiSegmentOption(BackendKind.LOCAL, stringResource(R.string.backend_local), SokamiIcons.Phone),
                                SokamiSegmentOption(BackendKind.REMOTE, stringResource(R.string.backend_remote), SokamiIcons.Desktop),
                            ),
                            selected = backendKind,
                            onSelect = onSelectBackend,
                            modifier = Modifier
                                .widthIn(max = 240.dp)
                                .fillMaxWidth(),
                        )
                        if (landingStateKey == "local_empty") {
                            SokamiPrimaryButton(
                                onClick = onOpenModelSettings,
                                contentPadding = PaddingValues(horizontal = 20.dp, vertical = 10.dp),
                            ) {
                                Icon(SokamiIcons.Sparkle, contentDescription = null, modifier = Modifier.size(17.dp))
                                Spacer(Modifier.width(7.dp))
                                Text(stringResource(R.string.empty_local_open_models), maxLines = 1)
                            }
                        } else {
                            SokamiPrimaryButton(
                                onClick = onOpenQrScanner,
                                contentPadding = PaddingValues(horizontal = 18.dp, vertical = 10.dp),
                            ) {
                                Icon(SokamiIcons.QrCode, contentDescription = null, modifier = Modifier.size(17.dp))
                                Spacer(Modifier.width(7.dp))
                                Text(stringResource(R.string.remote_scan_qr), maxLines = 1)
                            }
                            TextButton(
                                onClick = {
                                    haptics.click()
                                    onOpenRemoteSettings()
                                },
                            ) {
                                Text(stringResource(R.string.empty_remote_pair_btn), maxLines = 1)
                            }
                        }
                    }
                    return@Column
                }
            } else {
                // Layered Hero Emblem with SoftBurst ambient halo (scales cleanly in compact heights!)
                SokamiHeroMorphEmblem(
                    size = if (compactHeight) 56.dp else 86.dp,
                    containerColor = cs.primaryContainer,
                    haloColor = cs.primary.copy(alpha = if (semantic.isDark) 0.16f else 0.14f),
                    active = backendKind == BackendKind.REMOTE && remoteConnecting,
                    showHalo = true,
                ) {
                    Icon(
                        painter = painterResource(R.drawable.ic_sokami_glyph),
                        contentDescription = stringResource(R.string.app_name),
                        tint = cs.onPrimaryContainer,
                        modifier = Modifier.size(if (compactHeight) 28.dp else 40.dp),
                    )
                }

                Spacer(Modifier.height(if (compactHeight) 10.dp else 18.dp))

                Text(
                    text = heroTitle,
                    style = if (compactHeight) MaterialTheme.typography.titleLargeEmphasized else MaterialTheme.typography.headlineMediumEmphasized,
                    color = cs.onSurface,
                    textAlign = TextAlign.Center,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )

                Spacer(Modifier.height(if (compactHeight) 4.dp else 8.dp))

                Text(
                    text = heroBody,
                    style = MaterialTheme.typography.bodyMedium,
                    color = cs.onSurfaceVariant,
                    textAlign = TextAlign.Center,
                    modifier = Modifier
                        .widthIn(max = if (compactHeight) 440.dp else 320.dp)
                        .padding(horizontal = 8.dp),
                )

                Spacer(Modifier.height(if (compactHeight) 12.dp else 22.dp))
            }

            // Sculpted Connected Local <-> Remote switcher (widthIn BEFORE fillMaxWidth so 280dp cap applies!)
            SokamiConnectedButtonGroup(
                options = listOf(
                    SokamiSegmentOption(BackendKind.LOCAL, stringResource(R.string.backend_local), SokamiIcons.Phone),
                    SokamiSegmentOption(BackendKind.REMOTE, stringResource(R.string.backend_remote), SokamiIcons.Desktop),
                ),
                selected = backendKind,
                onSelect = onSelectBackend,
                modifier = Modifier
                    .widthIn(max = 280.dp)
                    .fillMaxWidth(),
            )

            Spacer(Modifier.height(if (compactHeight) 12.dp else 20.dp))

            AnimatedContent(
                targetState = landingStateKey,
                transitionSpec = {
                    val ms = if (reducedMotion) 60 else 180
                    fadeIn(tween(ms)) togetherWith fadeOut(tween(ms / 2))
                },
                label = "landingActionSwap",
            ) { stateKey ->
                when (stateKey) {
                    "history_failed", "read_only", "external" -> Unit
                    "history_pending" -> SokamiCircularWavyProgress(size = 28.dp, color = cs.primary)
                    "local_empty" -> {
                        SokamiPrimaryButton(
                            onClick = onOpenModelSettings,
                            contentPadding = PaddingValues(horizontal = 24.dp, vertical = 12.dp),
                        ) {
                            Icon(SokamiIcons.Sparkle, contentDescription = null, modifier = Modifier.size(18.dp))
                            Spacer(Modifier.width(8.dp))
                            Text(stringResource(R.string.empty_local_open_models))
                        }
                    }
                    "remote_connecting" -> {
                        Column(
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            SokamiCircularWavyProgress(size = 28.dp, color = cs.primary)
                            TextButton(
                                onClick = {
                                    haptics.click()
                                    onOpenRemoteSettings()
                                },
                            ) {
                                Icon(SokamiIcons.Desktop, contentDescription = null, modifier = Modifier.size(15.dp))
                                Spacer(Modifier.width(6.dp))
                                Text(
                                    text = stringResource(R.string.settings_tab_remote),
                                    style = MaterialTheme.typography.labelLarge,
                                )
                            }
                        }
                    }
                    "remote_disconnected" -> {
                        Column(
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            SokamiPrimaryButton(
                                onClick = onOpenQrScanner,
                                contentPadding = PaddingValues(horizontal = 24.dp, vertical = 12.dp),
                            ) {
                                Icon(SokamiIcons.QrCode, contentDescription = null, modifier = Modifier.size(18.dp))
                                Spacer(Modifier.width(8.dp))
                                Text(stringResource(R.string.remote_scan_qr))
                            }
                            TextButton(
                                onClick = {
                                    haptics.click()
                                    onOpenRemoteSettings()
                                },
                            ) {
                                Icon(SokamiIcons.Key, contentDescription = null, modifier = Modifier.size(15.dp))
                                Spacer(Modifier.width(6.dp))
                                Text(
                                    text = stringResource(R.string.empty_remote_pair_btn),
                                    style = MaterialTheme.typography.labelLarge,
                                )
                            }
                        }
                    }
                    else -> {
                        Column(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalAlignment = Alignment.CenterHorizontally,
                        ) {
                            if (backendKind == BackendKind.REMOTE && remoteConnected && onPickRemoteProject != null) {
                                val projInteraction = remember { MutableInteractionSource() }
                                Surface(
                                    onClick = {
                                        haptics.click()
                                        onPickRemoteProject()
                                    },
                                    interactionSource = projInteraction,
                                    shape = CircleShape,
                                    color = cs.surfaceContainerHigh,
                                    border = BorderStroke(if (semantic.isDark) 1.dp else 0.5.dp, semantic.border),
                                    modifier = Modifier
                                        .heightIn(min = 42.dp)
                                        .sokamiPressScale(projInteraction, reducedMotion = reducedMotion),
                                ) {
                                    Row(
                                        modifier = Modifier.padding(horizontal = 14.dp, vertical = 9.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(7.dp),
                                    ) {
                                        Icon(
                                            imageVector = if (selectedRemoteProjectName != null) SokamiIcons.Folder else SokamiIcons.Chat,
                                            contentDescription = null,
                                            tint = cs.primary,
                                            modifier = Modifier.size(16.dp),
                                        )
                                        Text(
                                            text = selectedRemoteProjectName ?: stringResource(R.string.remote_project_none),
                                            style = MaterialTheme.typography.labelLarge,
                                            color = cs.onSurface,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                            modifier = Modifier.weight(1f, fill = false),
                                        )
                                        Icon(
                                            imageVector = SokamiIcons.ChevronDown,
                                            contentDescription = null,
                                            tint = cs.onSurfaceVariant,
                                            modifier = Modifier.size(15.dp),
                                        )
                                    }
                                }
                                Spacer(Modifier.height(14.dp))
                            }
                            // 2x2 Expressive Prompt Bento Grid
                            Column(
                                modifier = Modifier.fillMaxWidth(),
                                verticalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                bentoPrompts.chunked(2).forEach { rowItems ->
                                    Row(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .height(IntrinsicSize.Min),
                                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                                    ) {
                                        rowItems.forEach { spec ->
                                            val cardInteraction = remember { MutableInteractionSource() }
                                            Surface(
                                                onClick = {
                                                    haptics.click()
                                                    onQuickPrompt(spec.prompt)
                                                },
                                                interactionSource = cardInteraction,
                                                shape = RoundedCornerShape(22.dp),
                                                color = semantic.cardSurface,
                                                border = BorderStroke(if (semantic.isDark) 1.dp else 0.5.dp, semantic.border),
                                                modifier = Modifier
                                                    .weight(1f)
                                                    .fillMaxHeight()
                                                    .heightIn(min = 104.dp)
                                                    .sokamiPressScale(
                                                        cardInteraction,
                                                        pressedScale = 0.95f,
                                                        reducedMotion = reducedMotion,
                                                    ),
                                            ) {
                                                Column(
                                                    modifier = Modifier.padding(if (compactWidth) 12.dp else 14.dp),
                                                    verticalArrangement = Arrangement.spacedBy(10.dp),
                                                ) {
                                                    SokamiShapeBadge(
                                                        icon = spec.icon,
                                                        shape = spec.shape,
                                                        containerColor = spec.badgeBg,
                                                        contentColor = spec.badgeFg,
                                                        size = 36.dp,
                                                        iconSize = 17.dp,
                                                    )
                                                    Text(
                                                        text = spec.prompt,
                                                        style = MaterialTheme.typography.titleSmall,
                                                        fontWeight = FontWeight.Medium,
                                                        color = cs.onSurface,
                                                        maxLines = 3,
                                                        overflow = TextOverflow.Ellipsis,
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

            if (!compactHeight) {
                Spacer(Modifier.height(16.dp))
            }
        }
    }
}
