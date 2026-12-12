package com.mashiro.sokami.ui.kit

import androidx.compose.animation.animateColorAsState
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
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import com.mashiro.sokami.ui.R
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

data class SokamiSegmentOption<T>(
    val value: T,
    val label: String,
    val icon: ImageVector? = null,
)

/**
 * Authentic Material 3 Expressive 1.6 connected `ButtonGroup` using `animateWidth(interactionSource)`
 * so pressing any segment dynamically expands it and compresses adjacent neighbors with spring physics,
 * paired with harmonized primary accent checked colors and morphing connected shapes.
 */
@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@Composable
fun <T> SokamiConnectedButtonGroup(
    options: List<SokamiSegmentOption<T>>,
    selected: T,
    onSelect: (T) -> Unit,
    modifier: Modifier = Modifier,
    onCardSurface: Boolean = false,
    secondaryTone: Boolean = false,
) {
    val haptics = LocalSokamiHaptics.current
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current
    val reducedMotion = LocalReducedMotion.current
    val uncheckedBg = if (onCardSurface) {
        if (semantic.isDark) cs.surfaceContainerHighest else cs.surfaceContainerLow
    } else {
        if (semantic.isDark) cs.surfaceContainerHigh else semantic.cardSurface
    }
    val colors = ToggleButtonDefaults.colors(
        containerColor = uncheckedBg,
        contentColor = cs.onSurfaceVariant,
        checkedContainerColor = if (secondaryTone) cs.primaryContainer else cs.primary,
        checkedContentColor = if (secondaryTone) cs.onPrimaryContainer else cs.onPrimary,
    )
    val screenWidthDp = LocalConfiguration.current.screenWidthDp
    val fontScale = LocalDensity.current.fontScale
    val showIcons = !(options.size >= 3 && screenWidthDp < 390 && fontScale > 1.15f)
    val horizontalPad = when {
        options.size >= 5 -> 4.dp
        options.size >= 3 -> 6.dp
        else -> 10.dp
    }
    val iconGap = if (options.size >= 3) 4.dp else 6.dp
    val labelStyle = if (options.size >= 3) {
        MaterialTheme.typography.labelMedium
    } else {
        MaterialTheme.typography.labelLarge
    }

    ButtonGroup(
        overflowIndicator = {},
        modifier = modifier.selectableGroup(),
        expandedRatio = if (reducedMotion) 0f else ButtonGroupDefaults.ExpandedRatio,
        horizontalArrangement = Arrangement.spacedBy(ButtonGroupDefaults.ConnectedSpaceBetween),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        options.forEachIndexed { index, opt ->
            val isChecked = opt.value == selected
            customItem(
                buttonGroupContent = {
                    val interactionSource = remember { MutableInteractionSource() }
                    val shapes = when {
                        options.size <= 1 -> ButtonGroupDefaults.connectedMiddleButtonShapes()
                        index == 0 -> ButtonGroupDefaults.connectedLeadingButtonShapes()
                        index == options.lastIndex -> ButtonGroupDefaults.connectedTrailingButtonShapes()
                        else -> ButtonGroupDefaults.connectedMiddleButtonShapes()
                    }
                    FilledTonalToggleButton(
                        checked = isChecked,
                        onCheckedChange = {
                            if (!isChecked) {
                                haptics.segmentTick()
                                onSelect(opt.value)
                            }
                        },
                        modifier = Modifier
                            .weight(1f)
                            .animateWidth(interactionSource),
                        shapes = shapes,
                        colors = colors,
                        interactionSource = interactionSource,
                        contentPadding = PaddingValues(horizontal = horizontalPad, vertical = 10.dp),
                    ) {
                        if (opt.icon != null && showIcons) {
                            Icon(
                                imageVector = opt.icon,
                                contentDescription = null,
                                modifier = Modifier.size(15.dp),
                            )
                            Spacer(Modifier.width(iconGap))
                        }
                        Text(
                            text = opt.label,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            style = labelStyle,
                            fontWeight = if (isChecked) FontWeight.SemiBold else FontWeight.Medium,
                        )
                    }
                },
                menuContent = {},
            )
        }
    }
}

// ---- 3. Expressive SplitButton + Grouped MD3E DropdownMenuPopup ----

data class SokamiMenuAction(
    val label: String,
    val subtitle: String? = null,
    val icon: ImageVector? = null,
    val selected: Boolean = false,
    val enabled: Boolean = true,
    val destructive: Boolean = false,
    val onClick: () -> Unit,
)

data class SokamiMenuGroup(
    val actions: List<SokamiMenuAction>,
    val selectable: Boolean = false,
    val vibrant: Boolean = false,
)

/**
 * Authentic Material 3 Expressive 1.6 grouped floating menu (`DropdownMenuPopup` + `DropdownMenuGroup`
 * with `MenuDefaults.groupShape(index, count)`, `MenuDefaults.GroupSpacing`, and `SelectableDropdownMenuItem`
 * pill-morphing active highlight). Replaces legacy flat M3 1.0 `DropdownMenu` across the entire app!
 */
@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@Composable
fun SokamiExpressiveMenu(
    expanded: Boolean,
    onDismissRequest: () -> Unit,
    groups: List<SokamiMenuGroup>,
    modifier: Modifier = Modifier,
) {
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current
    val haptics = LocalSokamiHaptics.current
    val nonEmptyGroups = groups.filter { it.actions.isNotEmpty() }
    if (nonEmptyGroups.isEmpty()) return

    DropdownMenuPopup(
        expanded = expanded,
        onDismissRequest = onDismissRequest,
        modifier = modifier,
    ) {
        nonEmptyGroups.forEachIndexed { groupIdx, group ->
            if (groupIdx > 0) {
                Spacer(Modifier.height(MenuDefaults.GroupSpacing))
            }
            val groupContainer = when {
                group.vibrant -> MenuDefaults.groupVibrantContainerColor
                semantic.isDark -> cs.surfaceContainerHigh
                else -> semantic.cardSurface
            }
            DropdownMenuGroup(
                shapes = MenuDefaults.groupShape(index = groupIdx, count = nonEmptyGroups.size),
                containerColor = groupContainer,
            ) {
                group.actions.forEachIndexed { itemIdx, action ->
                    val itemShapes = MenuDefaults.itemShape(index = itemIdx, count = group.actions.size)
                    val labelBlock: @Composable () -> Unit = {
                        Text(
                            text = action.label,
                            fontWeight = if (action.selected) FontWeight.SemiBold else FontWeight.Medium,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    val supportingBlock: (@Composable () -> Unit)? = action.subtitle?.takeIf { it.isNotBlank() }?.let { sub ->
                        {
                            Text(
                                text = sub,
                                style = MaterialTheme.typography.bodySmall,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                    val iconBlock: (@Composable () -> Unit)? = action.icon?.let { ic ->
                        {
                            Icon(
                                imageVector = ic,
                                contentDescription = null,
                                modifier = Modifier.size(18.dp),
                            )
                        }
                    }
                    if (group.selectable) {
                        val selColors = if (action.destructive) {
                            MenuDefaults.selectableItemColors(
                                textColor = cs.error,
                                leadingIconColor = cs.error,
                                selectedContainerColor = semantic.dangerBg,
                                selectedTextColor = semantic.danger,
                                selectedLeadingIconColor = semantic.danger,
                            )
                        } else {
                            MenuDefaults.selectableItemColors(
                                selectedContainerColor = cs.primaryContainer,
                                selectedTextColor = cs.onPrimaryContainer,
                                selectedLeadingIconColor = cs.onPrimaryContainer,
                            )
                        }
                        SelectableDropdownMenuItem(
                            selected = action.selected,
                            onClick = {
                                onDismissRequest()
                                if (action.destructive) haptics.reject() else haptics.segmentTick()
                                action.onClick()
                            },
                            text = labelBlock,
                            shapes = itemShapes,
                            leadingIcon = iconBlock,
                            selectedLeadingIcon = iconBlock,
                            supportingText = supportingBlock,
                            trailingContent = if (action.selected) {
                                {
                                    Icon(
                                        imageVector = SokamiIcons.Check,
                                        contentDescription = null,
                                        tint = if (action.destructive) semantic.danger else cs.onPrimaryContainer,
                                        modifier = Modifier.size(17.dp),
                                    )
                                }
                            } else {
                                null
                            },
                            enabled = action.enabled,
                            colors = selColors,
                        )
                    } else {
                        val actionColors = if (action.destructive) {
                            MenuDefaults.itemColors(
                                textColor = cs.error,
                                leadingIconColor = cs.error,
                                trailingIconColor = cs.error,
                            )
                        } else {
                            MenuDefaults.itemColors()
                        }
                        DropdownMenuItem(
                            onClick = {
                                onDismissRequest()
                                if (action.destructive) haptics.reject() else haptics.click()
                                action.onClick()
                            },
                            text = labelBlock,
                            shape = itemShapes.shape,
                            leadingIcon = iconBlock,
                            supportingText = supportingBlock,
                            trailingContent = if (action.selected) {
                                {
                                    Icon(
                                        imageVector = SokamiIcons.Check,
                                        contentDescription = null,
                                        tint = cs.primary,
                                        modifier = Modifier.size(17.dp),
                                    )
                                }
                            } else {
                                null
                            },
                            enabled = action.enabled,
                            colors = actionColors,
                        )
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@Composable
fun SokamiSplitButton(
    primaryLabel: String,
    primaryIcon: ImageVector?,
    onPrimaryClick: () -> Unit,
    menuActions: List<SokamiMenuAction>,
    modifier: Modifier = Modifier,
    tonal: Boolean = false,
    danger: Boolean = false,
    enabled: Boolean = true,
) {
    val haptics = LocalSokamiHaptics.current
    val reducedMotion = LocalReducedMotion.current
    var expanded by remember { mutableStateOf(false) }
    val chevronRot by animateFloatAsState(
        targetValue = if (expanded) 180f else 0f,
        animationSpec = SokamiMotion.quickFloat(reducedMotion),
        label = "splitChevron",
    )
    val moreDesc = stringResource(R.string.action_more_options)
    val stateDesc = stringResource(if (expanded) R.string.state_expanded else R.string.state_collapsed)
    val buttonColors = when {
        danger -> ButtonDefaults.buttonColors(
            containerColor = MaterialTheme.colorScheme.error,
            contentColor = MaterialTheme.colorScheme.onError,
        )
        tonal -> ButtonDefaults.filledTonalButtonColors(
            containerColor = MaterialTheme.colorScheme.primaryContainer,
            contentColor = MaterialTheme.colorScheme.onPrimaryContainer,
        )
        else -> ButtonDefaults.buttonColors()
    }
    val normalActions = menuActions.filterNot { it.destructive }
    val destructiveActions = menuActions.filter { it.destructive }
    val splitGroups = buildList {
        if (normalActions.isNotEmpty()) add(SokamiMenuGroup(normalActions))
        if (destructiveActions.isNotEmpty()) add(SokamiMenuGroup(destructiveActions))
    }

    Box(modifier = modifier) {
        SplitButtonLayout(
            leadingButton = {
                SplitButtonDefaults.LeadingButton(
                    onClick = {
                        if (danger) haptics.reject() else haptics.confirm()
                        onPrimaryClick()
                    },
                    enabled = enabled,
                    colors = buttonColors,
                ) {
                    if (primaryIcon != null) {
                        Icon(primaryIcon, contentDescription = null, modifier = Modifier.size(18.dp))
                        Spacer(Modifier.width(6.dp))
                    }
                    Text(primaryLabel, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            },
            trailingButton = {
                SplitButtonDefaults.TrailingButton(
                    checked = expanded,
                    onCheckedChange = {
                        haptics.click()
                        expanded = it
                    },
                    enabled = enabled && menuActions.isNotEmpty(),
                    colors = buttonColors,
                    modifier = Modifier.semantics { stateDescription = stateDesc },
                ) {
                    Icon(
                        imageVector = SokamiIcons.ChevronDown,
                        contentDescription = moreDesc,
                        modifier = Modifier
                            .size(SplitButtonDefaults.TrailingIconSize)
                            .graphicsLayer { rotationZ = chevronRot },
                    )
                }
            },
        )
        SokamiExpressiveMenu(
            expanded = expanded,
            onDismissRequest = { expanded = false },
            groups = splitGroups,
        )
    }
}

// ---- 4. Expressive Switch, Status Pill & Tonal Borderless Inputs ----

