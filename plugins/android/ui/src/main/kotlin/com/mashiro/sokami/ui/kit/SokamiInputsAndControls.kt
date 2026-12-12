package com.mashiro.sokami.ui.kit

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsFocusedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicSecureTextField
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.InputTransformation
import androidx.compose.foundation.text.input.KeyboardActionHandler
import androidx.compose.foundation.text.input.TextFieldLineLimits
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.TextObfuscationMode
import androidx.compose.foundation.text.input.clearText
import androidx.compose.foundation.text.input.maxLengthTrim
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.Label
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.PlainTooltip
import androidx.compose.material3.Slider
import androidx.compose.material3.SliderDefaults
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.rememberSliderState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.mashiro.sokami.ui.R
import com.mashiro.sokami.ui.theme.LocalReducedMotion
import com.mashiro.sokami.ui.theme.LocalSokamiColors
import com.mashiro.sokami.ui.theme.LocalSokamiHaptics
import com.mashiro.sokami.ui.theme.SliderTickTracker
import com.mashiro.sokami.ui.theme.SokamiMonoFontFamily
import com.mashiro.sokami.ui.theme.SokamiMotion
import com.mashiro.sokami.ui.theme.tabularNums
import kotlin.math.abs

/** Authentic Android 16 Material 3 Expressive Switch with tactile check/close thumb icon. */
@Composable
fun SokamiSwitch(
    checked: Boolean,
    onCheckedChange: ((Boolean) -> Unit)?,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
) {
    val haptics = LocalSokamiHaptics.current
    Switch(
        checked = checked,
        onCheckedChange = onCheckedChange?.let { cb ->
            { next ->
                haptics.toggle(next)
                cb(next)
            }
        },
        enabled = enabled,
        modifier = modifier,
        thumbContent = {
            Icon(
                imageVector = if (checked) SokamiIcons.Check else SokamiIcons.Close,
                contentDescription = null,
                modifier = Modifier.size(SwitchDefaults.IconSize),
            )
        },
    )
}

/** Crisp tonal status capsule (`已启用`, `未开启`, `已连接`, etc.). */
@Composable
fun SokamiStatusPill(
    label: String,
    accentColor: Color,
    containerColor: Color,
    modifier: Modifier = Modifier,
    showDot: Boolean = true,
    leadingIcon: ImageVector? = null,
) {
    Surface(
        modifier = modifier,
        shape = CircleShape,
        color = containerColor,
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 10.dp, vertical = 5.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(5.dp),
        ) {
            if (leadingIcon != null) {
                Icon(
                    imageVector = leadingIcon,
                    contentDescription = null,
                    tint = accentColor,
                    modifier = Modifier.size(12.dp),
                )
            } else if (showDot) {
                Box(
                    modifier = Modifier
                        .size(6.dp)
                        .clip(CircleShape)
                        .background(accentColor),
                )
            }
            Text(
                text = label,
                style = MaterialTheme.typography.labelSmall.tabularNums(),
                fontWeight = FontWeight.SemiBold,
                color = accentColor,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

/**
 * Sleek borderless pill search bar with `ImeAction.Search`, animated Clear affordance,
 * and optional deferred focus (`tapToFocus = true` inside drawers so opening never pops the IME).
 */
@Composable
fun SokamiSearchPill(
    state: TextFieldState,
    placeholder: String,
    modifier: Modifier = Modifier,
    containerColor: Color = LocalSokamiColors.current.inputSurface,
    tapToFocus: Boolean = false,
    resetFocusKey: Any = Unit,
    onSearchAction: (() -> Unit)? = null,
) {
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current
    val reducedMotion = LocalReducedMotion.current
    val keyboardController = LocalSoftwareKeyboardController.current
    val focusManager = LocalFocusManager.current
    val interactionSource = remember { MutableInteractionSource() }
    val focusRequester = remember { FocusRequester() }
    var focusArmed by remember(resetFocusKey, tapToFocus) { mutableStateOf(!tapToFocus) }
    val focused by interactionSource.collectIsFocusedAsState()
    val borderColor by animateColorAsState(
        targetValue = if (focused && focusArmed) cs.primary.copy(alpha = 0.7f) else semantic.border,
        animationSpec = SokamiMotion.quickEffects(reducedMotion),
        label = "searchBorder",
    )

    LaunchedEffect(focusArmed) {
        if (tapToFocus && focusArmed) {
            focusRequester.requestFocus()
        }
    }

    Surface(
        modifier = modifier
            .fillMaxWidth()
            .then(
                if (tapToFocus && !focusArmed) {
                    Modifier.clickable(
                        interactionSource = remember { MutableInteractionSource() },
                        indication = null,
                    ) { focusArmed = true }
                } else {
                    Modifier
                },
            ),
        shape = CircleShape,
        color = containerColor,
        border = BorderStroke(if (focused && focusArmed) 1.5.dp else 0.75.dp, borderColor),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = 46.dp)
                .padding(start = 14.dp, end = if (state.text.isNotEmpty()) 2.dp else 14.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Icon(
                imageVector = SokamiIcons.Search,
                contentDescription = null,
                tint = if (focused && focusArmed) cs.primary else cs.onSurfaceVariant,
                modifier = Modifier.size(18.dp),
            )
            Box(modifier = Modifier.weight(1f), contentAlignment = Alignment.CenterStart) {
                // A disabled text field still consumes taps in the middle of the search pill.
                if (!focusArmed || state.text.isEmpty()) {
                    Text(
                        text = state.text.toString().ifEmpty { placeholder },
                        style = MaterialTheme.typography.bodyMedium,
                        color = if (state.text.isEmpty()) cs.onSurfaceVariant.copy(alpha = 0.75f) else cs.onSurface,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                if (focusArmed) BasicTextField(
                    state = state,
                    interactionSource = interactionSource,
                    textStyle = MaterialTheme.typography.bodyMedium.copy(color = cs.onSurface),
                    cursorBrush = SolidColor(cs.primary),
                    lineLimits = TextFieldLineLimits.SingleLine,
                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
                    onKeyboardAction = KeyboardActionHandler {
                        onSearchAction?.invoke()
                        keyboardController?.hide()
                        focusManager.clearFocus()
                    },
                    modifier = Modifier
                        .fillMaxWidth()
                        .focusRequester(focusRequester),
                )
            }
            AnimatedVisibility(
                visible = state.text.isNotEmpty(),
                enter = fadeIn(SokamiMotion.quickFloat(reducedMotion)) + scaleIn(initialScale = 0.8f),
                exit = fadeOut(SokamiMotion.quickFloat(reducedMotion)) + scaleOut(targetScale = 0.8f),
            ) {
                SokamiIconButton(
                    onClick = { state.clearText() },
                    modifier = Modifier.size(44.dp),
                ) {
                    Icon(
                        imageVector = SokamiIcons.Close,
                        contentDescription = stringResource(R.string.action_clear),
                        tint = semantic.subtleText,
                        modifier = Modifier.size(16.dp),
                    )
                }
            }
        }
    }
}

/**
 * Clean filled tonal form field replacing boxy wireframe `OutlinedTextField` in Settings & Sheets.
 * Supports `keyboardOptions`, `onKeyboardAction`, `focusRequester`, inline `errorText` /
 * `supportingText`, bounded multiline expansion, and full-surface tap-to-focus on multiline fields.
 */
@Composable
fun SokamiTonalTextField(
    state: TextFieldState,
    label: String? = null,
    placeholder: String? = null,
    modifier: Modifier = Modifier,
    leadingIcon: ImageVector? = null,
    singleLine: Boolean = true,
    minHeight: Dp = 50.dp,
    maxLines: Int = if (singleLine) 1 else 8,
    containerColor: Color = LocalSokamiColors.current.inputSurface,
    monospace: Boolean = false,
    keyboardOptions: KeyboardOptions = KeyboardOptions.Default,
    onKeyboardAction: KeyboardActionHandler? = null,
    focusRequester: FocusRequester? = null,
    errorText: String? = null,
    supportingText: String? = null,
    maxLength: Int? = null,
    readOnly: Boolean = false,
) {
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current
    val reducedMotion = LocalReducedMotion.current
    val interactionSource = remember { MutableInteractionSource() }
    val internalFocusRequester = focusRequester ?: remember { FocusRequester() }
    val focused by interactionSource.collectIsFocusedAsState()
    val hasError = !errorText.isNullOrBlank()
    val borderColor by animateColorAsState(
        targetValue = when {
            hasError -> semantic.danger
            focused -> cs.primary
            else -> semantic.border
        },
        animationSpec = SokamiMotion.quickEffects(reducedMotion),
        label = "tonalFieldBorder",
    )
    val baseTextStyle = if (monospace) {
        MaterialTheme.typography.bodyMedium.copy(fontFamily = SokamiMonoFontFamily)
    } else {
        MaterialTheme.typography.bodyMedium
    }

    Column(modifier = modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        if (!label.isNullOrBlank()) {
            Text(
                text = label,
                style = MaterialTheme.typography.labelMedium,
                color = when {
                    hasError -> semantic.danger
                    focused -> cs.primary
                    else -> cs.onSurfaceVariant
                },
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.padding(start = 4.dp),
            )
        }
        Surface(
            shape = RoundedCornerShape(16.dp),
            color = containerColor,
            border = BorderStroke(if (focused || hasError) 1.5.dp else 0.75.dp, borderColor),
            modifier = Modifier
                .fillMaxWidth()
                .clickable(
                    interactionSource = remember { MutableInteractionSource() },
                    indication = null,
                ) {
                    try {
                        internalFocusRequester.requestFocus()
                    } catch (_: Throwable) {
                        // Focus requester not yet attached.
                    }
                },
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = minHeight)
                    .padding(horizontal = 14.dp, vertical = 12.dp),
                verticalAlignment = if (singleLine) Alignment.CenterVertically else Alignment.Top,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                if (leadingIcon != null) {
                    Icon(
                        imageVector = leadingIcon,
                        contentDescription = null,
                        tint = when {
                            hasError -> semantic.danger
                            focused -> cs.primary
                            else -> cs.onSurfaceVariant
                        },
                        modifier = Modifier.size(18.dp),
                    )
                }
                Box(
                    modifier = Modifier
                        .weight(1f)
                        .then(if (!singleLine) Modifier.heightIn(min = (minHeight - 24.dp).coerceAtLeast(60.dp)) else Modifier),
                ) {
                    if (state.text.isEmpty() && !placeholder.isNullOrBlank()) {
                        Text(
                            text = placeholder,
                            style = baseTextStyle,
                            color = cs.onSurfaceVariant.copy(alpha = 0.68f),
                            maxLines = if (singleLine) 1 else 3,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    BasicTextField(
                        state = state,
                        readOnly = readOnly,
                        inputTransformation = remember(maxLength) { maxLength?.let { InputTransformation.maxLengthTrim(it) } },
                        interactionSource = interactionSource,
                        textStyle = baseTextStyle.copy(color = cs.onSurface),
                        cursorBrush = SolidColor(cs.primary),
                        keyboardOptions = keyboardOptions,
                        onKeyboardAction = onKeyboardAction,
                        lineLimits = if (singleLine) {
                            TextFieldLineLimits.SingleLine
                        } else {
                            TextFieldLineLimits.MultiLine(minHeightInLines = 3, maxHeightInLines = maxLines.coerceAtLeast(3))
                        },
                        modifier = Modifier
                            .fillMaxWidth()
                            .focusRequester(internalFocusRequester),
                    )
                }
            }
        }
        val footerText = errorText?.takeIf { it.isNotBlank() } ?: supportingText?.takeIf { it.isNotBlank() }
        if (footerText != null || maxLength != null) {
            Row(Modifier.fillMaxWidth().padding(horizontal = 6.dp)) {
                if (footerText != null) {
                    Text(
                        text = footerText,
                        style = MaterialTheme.typography.labelSmall,
                        color = if (hasError) semantic.danger else cs.onSurfaceVariant,
                        modifier = Modifier.weight(1f),
                    )
                } else {
                    Spacer(Modifier.weight(1f))
                }
                if (maxLength != null) {
                    Text(
                        text = "${state.text.length}/$maxLength",
                        style = MaterialTheme.typography.labelSmall,
                        color = cs.onSurfaceVariant,
                    )
                }
            }
        }
    }
}

/** Secure password/API-key variant of [SokamiTonalTextField] with accessible reveal toggle. */
@Composable
fun SokamiTonalSecureTextField(
    state: TextFieldState,
    label: String? = null,
    placeholder: String? = null,
    modifier: Modifier = Modifier,
    leadingIcon: ImageVector? = SokamiIcons.Key,
    containerColor: Color = LocalSokamiColors.current.inputSurface,
    monospace: Boolean = true,
    keyboardOptions: KeyboardOptions = KeyboardOptions(
        keyboardType = KeyboardType.Password,
        autoCorrectEnabled = false,
        imeAction = ImeAction.Done,
    ),
    onKeyboardAction: KeyboardActionHandler? = null,
    focusRequester: FocusRequester? = null,
    errorText: String? = null,
) {
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current
    val reducedMotion = LocalReducedMotion.current
    val interactionSource = remember { MutableInteractionSource() }
    val internalFocusRequester = focusRequester ?: remember { FocusRequester() }
    val focused by interactionSource.collectIsFocusedAsState()
    var revealed by remember { mutableStateOf(false) }
    val hasError = !errorText.isNullOrBlank()
    val borderColor by animateColorAsState(
        targetValue = when {
            hasError -> semantic.danger
            focused -> cs.primary
            else -> semantic.border
        },
        animationSpec = SokamiMotion.quickEffects(reducedMotion),
        label = "tonalSecureBorder",
    )
    val baseTextStyle = if (monospace) {
        MaterialTheme.typography.bodyMedium.copy(fontFamily = SokamiMonoFontFamily)
    } else {
        MaterialTheme.typography.bodyMedium
    }
    val revealLabel = stringResource(if (revealed) R.string.action_hide_secret else R.string.action_show_secret)
    val stateDesc = stringResource(if (revealed) R.string.state_expanded else R.string.state_collapsed)

    Column(modifier = modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        if (!label.isNullOrBlank()) {
            Text(
                text = label,
                style = MaterialTheme.typography.labelMedium,
                color = when {
                    hasError -> semantic.danger
                    focused -> cs.primary
                    else -> cs.onSurfaceVariant
                },
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.padding(start = 4.dp),
            )
        }
        Surface(
            shape = RoundedCornerShape(16.dp),
            color = containerColor,
            border = BorderStroke(if (focused || hasError) 1.5.dp else 0.75.dp, borderColor),
            modifier = Modifier
                .fillMaxWidth()
                .clickable(
                    interactionSource = remember { MutableInteractionSource() },
                    indication = null,
                ) {
                    try {
                        internalFocusRequester.requestFocus()
                    } catch (_: Throwable) {
                        // Focus requester not yet attached.
                    }
                },
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 50.dp)
                    .padding(start = 14.dp, end = 4.dp, top = 4.dp, bottom = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                if (leadingIcon != null) {
                    Icon(
                        imageVector = leadingIcon,
                        contentDescription = null,
                        tint = when {
                            hasError -> semantic.danger
                            focused -> cs.primary
                            else -> cs.onSurfaceVariant
                        },
                        modifier = Modifier.size(18.dp),
                    )
                }
                Box(modifier = Modifier.weight(1f)) {
                    if (state.text.isEmpty() && !placeholder.isNullOrBlank()) {
                        Text(
                            text = placeholder,
                            style = baseTextStyle,
                            color = cs.onSurfaceVariant.copy(alpha = 0.68f),
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    BasicSecureTextField(
                        state = state,
                        interactionSource = interactionSource,
                        textStyle = baseTextStyle.copy(color = cs.onSurface),
                        cursorBrush = SolidColor(cs.primary),
                        keyboardOptions = keyboardOptions,
                        onKeyboardAction = onKeyboardAction,
                        textObfuscationMode = if (revealed) TextObfuscationMode.Visible else TextObfuscationMode.RevealLastTyped,
                        modifier = Modifier
                            .fillMaxWidth()
                            .focusRequester(internalFocusRequester),
                    )
                }
                SokamiIconButton(
                    onClick = { revealed = !revealed },
                    modifier = Modifier
                        .size(44.dp)
                        .semantics { stateDescription = stateDesc },
                ) {
                    Icon(
                        imageVector = if (revealed) SokamiIcons.EyeOff else SokamiIcons.Eye,
                        contentDescription = revealLabel,
                        tint = cs.onSurfaceVariant,
                        modifier = Modifier.size(18.dp),
                    )
                }
            }
        }
        if (hasError) {
            Text(
                text = errorText.orEmpty(),
                style = MaterialTheme.typography.labelSmall,
                color = semantic.danger,
                modifier = Modifier.padding(start = 6.dp),
            )
        }
    }
}

/**
 * Material 3 Expressive 1.6 state-based `Slider` with floating finger-following `Label` bubble,
 * built-in discrete step haptic ticks (`SliderTickTracker`), and drag-finish callback.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SokamiExpressiveSlider(
    value: Float,
    onValueChange: (Float) -> Unit,
    valueRange: ClosedFloatingPointRange<Float>,
    steps: Int = 0,
    valueLabel: (Float) -> String,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    enableHapticTicks: Boolean = true,
    onValueChangeFinished: (() -> Unit)? = null,
) {
    val cs = MaterialTheme.colorScheme
    val haptics = LocalSokamiHaptics.current
    val interactionSource = remember { MutableInteractionSource() }
    val tickCount = remember(steps) { if (steps > 0) steps + 1 else 20 }
    val tickTracker = remember(tickCount) { SliderTickTracker(steps = tickCount) }
    val sliderState = rememberSliderState(
        value = value,
        steps = steps,
        trackRange = valueRange,
    )
    var wasDragging by remember { mutableStateOf(false) }
    LaunchedEffect(sliderState.isDragging) {
        if (wasDragging && !sliderState.isDragging) {
            onValueChangeFinished?.invoke()
        }
        wasDragging = sliderState.isDragging
    }
    LaunchedEffect(value) {
        if (!sliderState.isDragging && abs(sliderState.value - value) > 0.0005f) {
            sliderState.value = value
        }
    }
    Slider(
        state = sliderState,
        onValueChange = { next ->
            sliderState.value = next
            if (enableHapticTicks) {
                val span = (valueRange.endInclusive - valueRange.start).coerceAtLeast(0.0001f)
                tickTracker.onValueChange((next - valueRange.start) / span, haptics)
            }
            onValueChange(next)
        },
        modifier = modifier,
        enabled = enabled,
        interactionSource = interactionSource,
        thumb = { state ->
            Label(
                label = {
                    PlainTooltip(
                        shape = CircleShape,
                        containerColor = cs.primary,
                        contentColor = cs.onPrimary,
                    ) {
                        Text(
                            text = valueLabel(state.value),
                            style = MaterialTheme.typography.labelMedium.tabularNums(),
                            fontWeight = FontWeight.Bold,
                        )
                    }
                },
                interactionSource = interactionSource,
            ) {
                SliderDefaults.Thumb(
                    interactionSource = interactionSource,
                    enabled = enabled,
                )
            }
        },
        track = { state ->
            SliderDefaults.Track(
                sliderState = state,
                enabled = enabled,
            )
        },
    )
}
