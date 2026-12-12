package com.mashiro.sokami.ui.kit

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.togetherWith
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsFocusedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicSecureTextField
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.input.TextFieldLineLimits
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.TextObfuscationMode
import androidx.compose.foundation.text.input.clearText
import androidx.compose.material3.BasicAlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonColors
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.ButtonGroup
import androidx.compose.material3.ButtonGroupDefaults
import androidx.compose.material3.CircularWavyProgressIndicator
import androidx.compose.material3.ContainedLoadingIndicator
import androidx.compose.material3.DropdownMenuGroup
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.DropdownMenuPopup
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ExperimentalMaterial3ExpressiveApi
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.FilledTonalIconButton
import androidx.compose.material3.FilledTonalIconToggleButton
import androidx.compose.material3.FilledTonalToggleButton
import androidx.compose.material3.FloatingActionButtonMenu
import androidx.compose.material3.FloatingActionButtonMenuItem
import androidx.compose.material3.FloatingToolbarDefaults
import androidx.compose.material3.HorizontalFloatingToolbar
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.IconButtonColors
import androidx.compose.material3.IconButtonDefaults
import androidx.compose.material3.Label
import androidx.compose.material3.LinearWavyProgressIndicator
import androidx.compose.material3.ListItemDefaults
import androidx.compose.material3.LoadingIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.MenuDefaults
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.PlainTooltip
import androidx.compose.material3.SegmentedListItem
import androidx.compose.material3.SelectableDropdownMenuItem
import androidx.compose.material3.SheetValue
import androidx.compose.material3.Slider
import androidx.compose.material3.SliderDefaults
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.SplitButtonDefaults
import androidx.compose.material3.SplitButtonLayout
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.ToggleButtonDefaults
import androidx.compose.material3.ToggleButtonShapes
import androidx.compose.material3.ToggleFloatingActionButton
import androidx.compose.material3.ToggleFloatingActionButtonDefaults.animateIcon
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.material3.pulltorefresh.PullToRefreshDefaults
import androidx.compose.material3.pulltorefresh.rememberPullToRefreshState
import androidx.compose.material3.rememberBottomSheetState
import androidx.compose.material3.rememberSliderState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusProperties
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.DialogProperties
import com.mashiro.sokami.ui.theme.LocalReducedMotion
import com.mashiro.sokami.ui.theme.LocalSokamiColors
import com.mashiro.sokami.ui.theme.LocalSokamiHaptics
import com.mashiro.sokami.ui.theme.LocalSokamiShellBlurSetter
import com.mashiro.sokami.ui.theme.SokamiMotion
import com.mashiro.sokami.ui.theme.SyncDialogSystemBars
import com.mashiro.sokami.ui.theme.tabularNums
import kotlin.math.abs

/**
 * Material 3 Expressive 1.6 component kit.
 * ALL `@OptIn(ExperimentalMaterial3ExpressiveApi::class)` usages are isolated here and in `ui/theme/`
 * so downstream screens remain clean and stable.
 */

// ---- 1. Expressive Morph-on-Press Buttons ----

@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@Composable
fun SokamiPrimaryButton(
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    colors: ButtonColors = ButtonDefaults.buttonColors(),
    contentPadding: PaddingValues = ButtonDefaults.ContentPadding,
    hapticOnClick: Boolean = true,
    content: @Composable RowScope.() -> Unit,
) {
    val haptics = LocalSokamiHaptics.current
    val interactionSource = remember { MutableInteractionSource() }
    Button(
        onClick = {
            if (hapticOnClick) haptics.confirm()
            onClick()
        },
        modifier = modifier.sokamiPressScale(interactionSource, enabled = enabled, reducedMotion = LocalReducedMotion.current),
        enabled = enabled,
        shapes = ButtonDefaults.shapes(),
        colors = colors,
        contentPadding = contentPadding,
        interactionSource = interactionSource,
        content = content,
    )
}

@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@Composable
fun SokamiTonalButton(
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    colors: ButtonColors = ButtonDefaults.filledTonalButtonColors(
        containerColor = MaterialTheme.colorScheme.primaryContainer,
        contentColor = MaterialTheme.colorScheme.onPrimaryContainer,
    ),
    contentPadding: PaddingValues = ButtonDefaults.ContentPadding,
    content: @Composable RowScope.() -> Unit,
) {
    val haptics = LocalSokamiHaptics.current
    val interactionSource = remember { MutableInteractionSource() }
    FilledTonalButton(
        onClick = {
            haptics.click()
            onClick()
        },
        modifier = modifier.sokamiPressScale(interactionSource, enabled = enabled, reducedMotion = LocalReducedMotion.current),
        enabled = enabled,
        shapes = ButtonDefaults.shapes(),
        colors = colors,
        contentPadding = contentPadding,
        interactionSource = interactionSource,
        content = content,
    )
}

@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@Composable
fun SokamiOutlinedButton(
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    contentPadding: PaddingValues = ButtonDefaults.ContentPadding,
    hapticOnClick: Boolean = true,
    content: @Composable RowScope.() -> Unit,
) {
    val haptics = LocalSokamiHaptics.current
    val semantic = LocalSokamiColors.current
    val interactionSource = remember { MutableInteractionSource() }
    OutlinedButton(
        onClick = {
            if (hapticOnClick) haptics.click()
            onClick()
        },
        modifier = modifier.sokamiPressScale(interactionSource, enabled = enabled, reducedMotion = LocalReducedMotion.current),
        enabled = enabled,
        shapes = ButtonDefaults.shapes(),
        border = BorderStroke(1.dp, semantic.border),
        contentPadding = contentPadding,
        interactionSource = interactionSource,
        content = content,
    )
}

@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@Composable
fun SokamiDangerButton(
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    contentPadding: PaddingValues = ButtonDefaults.ContentPadding,
    content: @Composable RowScope.() -> Unit,
) {
    val haptics = LocalSokamiHaptics.current
    val interactionSource = remember { MutableInteractionSource() }
    Button(
        onClick = {
            haptics.reject()
            onClick()
        },
        modifier = modifier.sokamiPressScale(interactionSource, enabled = enabled, reducedMotion = LocalReducedMotion.current),
        enabled = enabled,
        shapes = ButtonDefaults.shapes(),
        colors = ButtonDefaults.buttonColors(
            containerColor = MaterialTheme.colorScheme.error,
            contentColor = MaterialTheme.colorScheme.onError,
        ),
        contentPadding = contentPadding,
        interactionSource = interactionSource,
        content = content,
    )
}

/**
 * Compact Material 3 Expressive 1.6 morph-on-press tonal capsule pill for in-chat agent trace
 * summaries (thinking / tool execution). Uses official `FilledTonalButton` with
 * `ButtonDefaults.shapesFor(ButtonDefaults.ExtraSmallContainerHeight)` so tapping springs from a
 * sleek capsule into a sculpted rounded rectangle, then opens the full-width `ModalBottomSheet`
 * inspector — zero nested vertical lines and zero bulky cards in the chat stream.
 */
@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@Composable
fun SokamiTracePill(
    title: String,
    onClick: (() -> Unit)?,
    modifier: Modifier = Modifier,
    meta: String? = null,
    running: Boolean = false,
    isError: Boolean = false,
    leadingIcon: ImageVector? = null,
) {
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current
    val haptics = LocalSokamiHaptics.current
    val reducedMotion = LocalReducedMotion.current
    val size = ButtonDefaults.ExtraSmallContainerHeight
    val targetContainer = when {
        isError -> semantic.dangerBg
        running -> cs.secondaryContainer
        semantic.isDark -> cs.surfaceContainerHigh
        else -> semantic.cardSurface
    }
    val containerColor by animateColorAsState(
        targetValue = targetContainer,
        animationSpec = SokamiMotion.quickEffects(reducedMotion),
        label = "tracePillBg",
    )
    val pillBorder = when {
        isError -> BorderStroke(0.5.dp, semantic.danger.copy(alpha = 0.25f))
        running -> null
        else -> BorderStroke(0.5.dp, semantic.border)
    }
    val targetContent = when {
        isError -> semantic.danger
        running -> cs.onSecondaryContainer
        else -> cs.onSurfaceVariant
    }
    val contentColor by animateColorAsState(
        targetValue = targetContent,
        animationSpec = SokamiMotion.quickEffects(reducedMotion),
        label = "tracePillFg",
    )
    val leadingState = when {
        running -> 1
        isError -> 2
        leadingIcon != null -> 3
        else -> 0
    }

    val pillContent: @Composable RowScope.() -> Unit = {
        if (leadingState != 0) {
            AnimatedContent(
                targetState = leadingState,
                transitionSpec = {
                    (fadeIn(SokamiMotion.quickFloat(reducedMotion)) + scaleIn(initialScale = 0.85f)) togetherWith
                        fadeOut(SokamiMotion.quickFloat(reducedMotion))
                },
                label = "tracePillLead",
            ) { state ->
                when (state) {
                    1 -> SokamiCircularWavyProgress(size = 14.dp, color = cs.primary)
                    2 -> Icon(
                        imageVector = SokamiIcons.Warning,
                        contentDescription = null,
                        tint = semantic.danger,
                        modifier = Modifier.size(14.dp),
                    )
                    else -> leadingIcon?.let { ic ->
                        Icon(
                            imageVector = ic,
                            contentDescription = null,
                            tint = cs.primary.copy(alpha = 0.88f),
                            modifier = Modifier.size(14.dp),
                        )
                    }
                }
            }
            Spacer(Modifier.width(if (running) 7.dp else 6.dp))
        }
        Text(
            text = title,
            style = MaterialTheme.typography.labelMedium,
            fontWeight = if (running) FontWeight.SemiBold else FontWeight.Medium,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f, fill = false),
        )
        if (!meta.isNullOrBlank()) {
            Spacer(Modifier.width(6.dp))
            Text(
                text = meta,
                style = MaterialTheme.typography.labelSmall.tabularNums(),
                color = if (isError) semantic.danger else contentColor.copy(alpha = 0.74f),
                maxLines = 1,
            )
        }
        if (onClick != null) {
            Spacer(Modifier.width(4.dp))
            Icon(
                imageVector = SokamiIcons.ChevronRight,
                contentDescription = null,
                tint = contentColor.copy(alpha = 0.74f),
                modifier = Modifier.size(14.dp),
            )
        }
    }

    if (onClick != null) {
        val interactionSource = remember { MutableInteractionSource() }
        FilledTonalButton(
            onClick = {
                haptics.click()
                onClick()
            },
            shapes = ButtonDefaults.shapesFor(size),
            modifier = modifier
                .heightIn(min = size)
                .sokamiPressScale(
                    interactionSource = interactionSource,
                    pressedScale = 0.96f,
                    reducedMotion = LocalReducedMotion.current,
                ),
            colors = ButtonDefaults.filledTonalButtonColors(
                containerColor = containerColor,
                contentColor = contentColor,
            ),
            border = pillBorder,
            contentPadding = PaddingValues(start = 12.dp, end = 9.dp, top = 6.dp, bottom = 6.dp),
            interactionSource = interactionSource,
            content = pillContent,
        )
    } else {
        Surface(
            modifier = modifier.heightIn(min = size),
            shape = CircleShape,
            color = containerColor,
            contentColor = contentColor,
            border = pillBorder,
        ) {
            Row(
                modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                content = pillContent,
            )
        }
    }
}

/**
 * MD3E 1.6 morphing standard IconButton (`IconButtonDefaults.shapes()` circle <-> rounded square on press)
 * paired with spring press scale and tactile feedback.
 */
@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@Composable
fun SokamiIconButton(
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    hapticClick: Boolean = true,
    colors: IconButtonColors = IconButtonDefaults.iconButtonColors(),
    content: @Composable () -> Unit,
) {
    val haptics = LocalSokamiHaptics.current
    val interactionSource = remember { MutableInteractionSource() }
    IconButton(
        onClick = {
            if (hapticClick) haptics.click()
            onClick()
        },
        shapes = IconButtonDefaults.shapes(),
        modifier = modifier.sokamiPressScale(
            interactionSource = interactionSource,
            pressedScale = 0.90f,
            enabled = enabled,
            reducedMotion = LocalReducedMotion.current,
        ),
        enabled = enabled,
        colors = colors,
        interactionSource = interactionSource,
        content = content,
    )
}

/**
 * MD3E 1.6 morphing filled-tonal IconButton (`IconButtonDefaults.shapes()` circle <-> rounded square on press),
 * ideal for editorial top-bar back buttons & primary icon actions.
 */
@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@Composable
fun SokamiTonalIconButton(
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    hapticClick: Boolean = true,
    containerColor: Color = MaterialTheme.colorScheme.secondaryContainer,
    contentColor: Color = MaterialTheme.colorScheme.onSecondaryContainer,
    content: @Composable () -> Unit,
) {
    val haptics = LocalSokamiHaptics.current
    val interactionSource = remember { MutableInteractionSource() }
    FilledTonalIconButton(
        onClick = {
            if (hapticClick) haptics.click()
            onClick()
        },
        shapes = IconButtonDefaults.shapes(),
        modifier = modifier.sokamiPressScale(
            interactionSource = interactionSource,
            pressedScale = 0.90f,
            enabled = enabled,
            reducedMotion = LocalReducedMotion.current,
        ),
        enabled = enabled,
        colors = IconButtonDefaults.filledTonalIconButtonColors(
            containerColor = containerColor,
            contentColor = contentColor,
        ),
        interactionSource = interactionSource,
        content = content,
    )
}

@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@Composable
fun SokamiToggleIconButton(
    checked: Boolean,
    onCheckedChange: (Boolean) -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    content: @Composable () -> Unit,
) {
    val haptics = LocalSokamiHaptics.current
    val interactionSource = remember { MutableInteractionSource() }
    FilledTonalIconToggleButton(
        checked = checked,
        onCheckedChange = {
            haptics.toggle(it)
            onCheckedChange(it)
        },
        modifier = modifier.sokamiPressScale(interactionSource, enabled = enabled, reducedMotion = LocalReducedMotion.current),
        enabled = enabled,
        shapes = IconButtonDefaults.toggleableShapes(),
        interactionSource = interactionSource,
        content = content,
    )
}

/**
 * MD3E 1.6 morphing selectable toggle pill (`FilledTonalToggleButton` with pill <-> sculpted
 * rounded-rectangle checked morph + check icon), replacing legacy M3 1.0 `FilterChip`.
 */
@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@Composable
fun SokamiToggleChip(
    checked: Boolean,
    onCheckedChange: (Boolean) -> Unit,
    label: String,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    leadingIcon: ImageVector? = null,
    onCardSurface: Boolean = false,
    maxLines: Int = 1,
    compact: Boolean = false,
) {
    val haptics = LocalSokamiHaptics.current
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current
    val interactionSource = remember { MutableInteractionSource() }
    val shapes = ToggleButtonShapes(
        shape = CircleShape,
        pressedShape = RoundedCornerShape(10.dp),
        checkedShape = RoundedCornerShape(14.dp),
    )
    val uncheckedBg = if (onCardSurface) {
        if (semantic.isDark) cs.surfaceContainerHighest else semantic.inputSurface
    } else {
        if (semantic.isDark) cs.surfaceContainerHigh else semantic.cardSurface
    }
    val colors = ToggleButtonDefaults.colors(
        containerColor = uncheckedBg,
        contentColor = cs.onSurfaceVariant,
        checkedContainerColor = cs.primaryContainer,
        checkedContentColor = cs.onPrimaryContainer,
    )
    FilledTonalToggleButton(
        checked = checked,
        onCheckedChange = { next ->
            haptics.toggle(next)
            onCheckedChange(next)
        },
        modifier = modifier.sokamiPressScale(
            interactionSource = interactionSource,
            pressedScale = 0.95f,
            enabled = enabled,
            reducedMotion = LocalReducedMotion.current,
        ),
        enabled = enabled,
        shapes = shapes,
        colors = colors,
        border = if (checked) null else BorderStroke(0.75.dp, semantic.border),
        interactionSource = interactionSource,
        contentPadding = if (compact) {
            PaddingValues(horizontal = 12.dp, vertical = 6.dp)
        } else {
            PaddingValues(horizontal = 14.dp, vertical = 8.dp)
        },
    ) {
        val ic = if (checked) SokamiIcons.Check else leadingIcon
        if (ic != null) {
            Icon(
                imageVector = ic,
                contentDescription = null,
                modifier = Modifier.size(if (compact) 14.dp else 16.dp),
            )
            Spacer(Modifier.width(if (compact) 5.dp else 6.dp))
        }
        Text(
            text = label,
            style = if (compact) MaterialTheme.typography.labelMedium else MaterialTheme.typography.labelLarge,
            fontWeight = if (checked) FontWeight.SemiBold else FontWeight.Medium,
            maxLines = maxLines,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

// ---- 2. Connected Expressive ButtonGroup (Official MD3E 1.6 Neighbor Width Compression) ----

