package com.mashiro.sokami.ui.kit

import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.selection.toggleable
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
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.toggleableState
import androidx.compose.ui.state.ToggleableState
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDecoration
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

/** Canonical editorial section header enforcing unified horizontal inset and proximity rhythm. */
@Composable
fun SokamiSectionHeader(
    title: String,
    modifier: Modifier = Modifier,
    color: Color = MaterialTheme.colorScheme.primary,
    trailing: (@Composable () -> Unit)? = null,
) {
    Row(
        modifier = modifier
            .fillMaxWidth()
            .padding(start = 12.dp, end = 4.dp, top = 2.dp, bottom = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
    ) {
        Text(
            text = title,
            style = MaterialTheme.typography.labelLarge,
            color = color,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier
                .weight(1f, fill = false)
                .semantics { heading() },
        )
        if (trailing != null) {
            Spacer(Modifier.width(8.dp))
            trailing()
        }
    }
}

@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@Composable
fun SokamiSegmentedColumn(
    modifier: Modifier = Modifier,
    title: String? = null,
    titleColor: Color = MaterialTheme.colorScheme.primary,
    titleTrailing: (@Composable () -> Unit)? = null,
    content: @Composable ColumnScope.() -> Unit,
) {
    Column(modifier = modifier.fillMaxWidth()) {
        if (!title.isNullOrBlank()) {
            SokamiSectionHeader(
                title = title,
                color = titleColor,
                trailing = titleTrailing,
            )
        }
        Column(
            modifier = Modifier.fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(ListItemDefaults.SegmentedGap),
            content = content,
        )
    }
}

@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@Composable
fun SokamiSegmentedRow(
    index: Int,
    count: Int,
    headline: String,
    modifier: Modifier = Modifier,
    supporting: String? = null,
    supportingMaxLines: Int = Int.MAX_VALUE,
    headlineMaxLines: Int = 2,
    headlineDecoration: TextDecoration = TextDecoration.None,
    headlineColor: Color? = null,
    supportingColor: Color? = null,
    leadingIcon: ImageVector? = null,
    leadingTint: Color = MaterialTheme.colorScheme.primary,
    leadingBadgeShape: Shape? = null,
    leadingBadgeColor: Color? = null,
    trailing: (@Composable () -> Unit)? = null,
    selected: Boolean = false,
    enabled: Boolean = true,
    onClick: (() -> Unit)? = null,
    leadingContent: (@Composable () -> Unit)? = null,
    headlineContent: (@Composable () -> Unit)? = null,
) {
    val haptics = LocalSokamiHaptics.current
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current
    val shapes = ListItemDefaults.segmentedShapes(index = index, count = count)
    val colors = ListItemDefaults.segmentedColors(
        containerColor = if (selected) cs.primaryContainer else semantic.cardSurface,
    )

    val contentAlpha = if (enabled) 1f else 0.42f
    val leadingSlot: (@Composable () -> Unit)? = leadingContent ?: leadingIcon?.let { ic ->
        {
            if (leadingBadgeShape != null && leadingBadgeColor != null) {
                // Elevate selected badge so it never melts into the `primaryContainer` row fill!
                val effectiveBadgeBg = (if (selected) semantic.cardSurface else leadingBadgeColor).copy(
                    alpha = (if (selected) 1f else leadingBadgeColor.alpha) * contentAlpha,
                )
                val effectiveBadgeTint = (if (selected) cs.primary else leadingTint).copy(alpha = contentAlpha)
                SokamiShapeBadge(
                    icon = ic,
                    shape = leadingBadgeShape,
                    containerColor = effectiveBadgeBg,
                    contentColor = effectiveBadgeTint,
                    size = 40.dp,
                    iconSize = 19.dp,
                )
            } else {
                Icon(
                    imageVector = ic,
                    contentDescription = null,
                    tint = (if (selected) cs.onPrimaryContainer else leadingTint).copy(alpha = contentAlpha),
                    modifier = Modifier.size(21.dp),
                )
            }
        }
    }

    val supportingSlot: (@Composable () -> Unit)? = supporting?.let { s ->
        {
            val baseColor = supportingColor ?: if (selected) cs.onPrimaryContainer.copy(alpha = 0.82f) else cs.onSurfaceVariant
            Text(
                text = s,
                style = MaterialTheme.typography.bodySmall,
                color = baseColor.copy(alpha = baseColor.alpha * contentAlpha),
                maxLines = supportingMaxLines,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }

    val defaultHeadline: @Composable () -> Unit = {
        val baseColor = headlineColor ?: if (selected) cs.onPrimaryContainer else cs.onSurface
        Text(
            text = headline,
            style = MaterialTheme.typography.titleSmall.copy(textDecoration = headlineDecoration),
            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
            color = baseColor.copy(alpha = baseColor.alpha * contentAlpha),
            maxLines = headlineMaxLines,
            overflow = TextOverflow.Ellipsis,
        )
    }

    if (onClick != null) {
        SegmentedListItem(
            onClick = {
                haptics.click()
                onClick()
            },
            shapes = shapes,
            colors = colors,
            enabled = enabled,
            modifier = modifier.fillMaxWidth(),
            leadingContent = leadingSlot,
            supportingContent = supportingSlot,
            trailingContent = trailing,
            content = headlineContent ?: defaultHeadline,
        )
    } else {
        SegmentedListItem(
            shapes = shapes,
            colors = colors,
            enabled = enabled,
            modifier = modifier.fillMaxWidth(),
            leadingContent = leadingSlot,
            supportingContent = supportingSlot,
            trailingContent = trailing,
            content = headlineContent ?: defaultHeadline,
        )
    }
}

@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@Composable
fun SokamiSegmentedSwitchRow(
    index: Int,
    count: Int,
    headline: String,
    checked: Boolean,
    onCheckedChange: (Boolean) -> Unit,
    modifier: Modifier = Modifier,
    supporting: String? = null,
    leadingIcon: ImageVector? = null,
    leadingTint: Color = MaterialTheme.colorScheme.primary,
    leadingBadgeShape: Shape? = null,
    leadingBadgeColor: Color? = null,
    enabled: Boolean = true,
) {
    val haptics = LocalSokamiHaptics.current
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current
    val shapes = ListItemDefaults.segmentedShapes(index = index, count = count)
    val colors = ListItemDefaults.segmentedColors(containerColor = semantic.cardSurface)
    val contentAlpha = if (enabled) 1f else 0.45f
    val leadingSlot: (@Composable () -> Unit)? = leadingIcon?.let { ic ->
        {
            if (leadingBadgeShape != null && leadingBadgeColor != null) {
                SokamiShapeBadge(
                    icon = ic,
                    shape = leadingBadgeShape,
                    containerColor = leadingBadgeColor.copy(alpha = leadingBadgeColor.alpha * contentAlpha),
                    contentColor = leadingTint.copy(alpha = contentAlpha),
                    size = 40.dp,
                    iconSize = 19.dp,
                )
            } else {
                Icon(
                    imageVector = ic,
                    contentDescription = null,
                    tint = leadingTint.copy(alpha = contentAlpha),
                    modifier = Modifier.size(21.dp),
                )
            }
        }
    }
    val supportingSlot: (@Composable () -> Unit)? = supporting?.let { s ->
        {
            Text(
                text = s,
                style = MaterialTheme.typography.bodySmall,
                color = cs.onSurfaceVariant.copy(alpha = contentAlpha),
            )
        }
    }
    // Wire click inside SegmentedListItem so press ripple renders cleanly on top of the surface,
    // while keeping single Switch accessibility semantics!
    SegmentedListItem(
        onClick = {
            val next = !checked
            haptics.toggle(next)
            onCheckedChange(next)
        },
        shapes = shapes,
        colors = colors,
        enabled = enabled,
        modifier = modifier
            .fillMaxWidth()
            .semantics(mergeDescendants = true) {
                role = Role.Switch
                toggleableState = ToggleableState(checked)
            },
        leadingContent = leadingSlot,
        supportingContent = supportingSlot,
        trailingContent = {
            SokamiSwitch(
                checked = checked,
                onCheckedChange = null,
                enabled = enabled,
            )
        },
    ) {
        Text(
            text = headline,
            style = MaterialTheme.typography.titleSmall,
            fontWeight = FontWeight.Medium,
            color = cs.onSurface.copy(alpha = contentAlpha),
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

// ---- 6. Expressive FAB Menu & Horizontal Floating Toolbar ----

