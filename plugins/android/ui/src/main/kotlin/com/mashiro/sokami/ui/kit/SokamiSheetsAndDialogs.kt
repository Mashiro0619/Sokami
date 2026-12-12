package com.mashiro.sokami.ui.kit

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.BasicAlertDialog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ExperimentalMaterial3ExpressiveApi
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.ModalBottomSheetProperties
import androidx.compose.material3.SheetValue
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.rememberBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.DialogProperties
import com.mashiro.sokami.ui.theme.LocalReducedMotion
import com.mashiro.sokami.ui.theme.LocalSokamiColors
import com.mashiro.sokami.ui.theme.LocalSokamiHaptics
import com.mashiro.sokami.ui.theme.LocalSokamiShellBlurSetter
import com.mashiro.sokami.ui.theme.SokamiMotion
import com.mashiro.sokami.ui.theme.SyncDialogSystemBars
import kotlinx.coroutines.delay

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SokamiModalBottomSheet(
    onDismissRequest: () -> Unit,
    modifier: Modifier = Modifier,
    skipPartiallyExpanded: Boolean = true,
    dismissible: Boolean = true,
    content: @Composable ColumnScope.() -> Unit,
) {
    val semantic = LocalSokamiColors.current
    val sheetState = rememberBottomSheetState(
        initialValue = SheetValue.Hidden,
        enabledValues = if (skipPartiallyExpanded) {
            setOf(SheetValue.Hidden, SheetValue.Expanded)
        } else {
            setOf(SheetValue.Hidden, SheetValue.PartiallyExpanded, SheetValue.Expanded)
        },
    )
    val setBlur = LocalSokamiShellBlurSetter.current
    DisposableEffect(Unit) {
        setBlur(true)
        onDispose { setBlur(false) }
    }
    val cs = MaterialTheme.colorScheme
    val sheetProperties = remember(semantic.isDark, dismissible) {
        ModalBottomSheetProperties(
            shouldDismissOnBackPress = dismissible,
            shouldDismissOnClickOutside = dismissible,
            isAppearanceLightStatusBars = !semantic.isDark,
            isAppearanceLightNavigationBars = !semantic.isDark,
        )
    }
    ModalBottomSheet(
        onDismissRequest = onDismissRequest,
        sheetState = sheetState,
        sheetGesturesEnabled = dismissible,
        modifier = modifier,
        shape = RoundedCornerShape(topStart = 28.dp, topEnd = 28.dp),
        containerColor = if (semantic.isDark) cs.surfaceContainerLow else semantic.pageCanvas,
        contentColor = cs.onSurface,
        properties = sheetProperties,
    ) {
        SyncDialogSystemBars()
        if (semantic.isDark) {
            HorizontalDivider(
                thickness = 0.5.dp,
                color = semantic.border.copy(alpha = 0.55f),
                modifier = Modifier.padding(horizontal = 28.dp),
            )
        }
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .imePadding(),
            content = content,
        )
    }
}

/**
 * Vertical segmented high-risk confirm stack for HIGH / CRITICAL approvals & destructive deletions:
 * separates safe Deny/Cancel cleanly from armed high-risk Confirm with spring morph and 6s auto-disarm.
 */
@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@Composable
fun SokamiHighRiskConfirmStack(
    confirmLabel: String,
    armedConfirmLabel: String,
    cancelLabel: String,
    requireDoubleTapArm: Boolean,
    onConfirm: () -> Unit,
    onCancel: () -> Unit,
    modifier: Modifier = Modifier,
    secondaryActionLabel: String? = null,
    onSecondaryAction: (() -> Unit)? = null,
) {
    val haptics = LocalSokamiHaptics.current
    val semantic = LocalSokamiColors.current
    val reducedMotion = LocalReducedMotion.current
    var armed by remember { mutableStateOf(false) }

    LaunchedEffect(armed) {
        if (armed) {
            delay(6_000L)
            armed = false
        }
    }

    Column(
        modifier = modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        SokamiOutlinedButton(
            onClick = {
                armed = false
                onCancel()
            },
            modifier = Modifier.fillMaxWidth(),
            contentPadding = PaddingValues(vertical = 12.dp),
        ) {
            Text(cancelLabel)
        }
        if (secondaryActionLabel != null && onSecondaryAction != null) {
            SokamiTonalButton(
                onClick = {
                    armed = false
                    onSecondaryAction()
                },
                modifier = Modifier.fillMaxWidth(),
                contentPadding = PaddingValues(vertical = 12.dp),
            ) {
                Text(secondaryActionLabel)
            }
        }
        AnimatedContent(
            targetState = requireDoubleTapArm && !armed,
            transitionSpec = {
                (fadeIn(SokamiMotion.quickFloat(reducedMotion)) + scaleIn(initialScale = 0.96f)) togetherWith
                    fadeOut(SokamiMotion.quickFloat(reducedMotion))
            },
            label = "highRiskConfirmMorph",
        ) { needsArm ->
            if (needsArm) {
                val armInteraction = remember { MutableInteractionSource() }
                Surface(
                    onClick = {
                        haptics.thresholdActivate()
                        armed = true
                    },
                    interactionSource = armInteraction,
                    shape = CircleShape,
                    color = semantic.dangerBg,
                    border = BorderStroke(1.dp, semantic.danger.copy(alpha = 0.5f)),
                    modifier = Modifier
                        .fillMaxWidth()
                        .sokamiPressScale(armInteraction, reducedMotion = reducedMotion),
                ) {
                    Box(
                        modifier = Modifier.padding(vertical = 13.dp, horizontal = 16.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            text = confirmLabel,
                            style = MaterialTheme.typography.labelLarge,
                            color = semantic.danger,
                        )
                    }
                }
            } else {
                SokamiDangerButton(
                    onClick = {
                        armed = false
                        onConfirm()
                    },
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text(if (requireDoubleTapArm) armedConfirmLabel else confirmLabel)
                }
            }
        }
    }
}

/**
 * Unified Material 3 Expressive 1.6 Dialog replacing all legacy flat M3 1.0 `AlertDialog` boxes:
 * - Frosted shell backdrop blur via `LocalSokamiShellBlurSetter` + `SyncDialogSystemBars()`
 * - Scrollable, IME-aware body so dialogs never clip action buttons in landscape or with keyboard open
 * - Optional top `MaterialShapes` sculpted icon badge (`SokamiShapeBadge`)
 */
@OptIn(ExperimentalMaterial3Api::class, ExperimentalMaterial3ExpressiveApi::class, ExperimentalLayoutApi::class)
@Composable
fun SokamiExpressiveDialog(
    onDismissRequest: () -> Unit,
    title: String,
    confirmLabel: String,
    onConfirm: () -> Unit,
    dismissLabel: String? = null,
    body: String? = null,
    icon: ImageVector? = null,
    iconShape: Shape? = null,
    destructive: Boolean = false,
    confirmEnabled: Boolean = true,
    modifier: Modifier = Modifier,
    content: (@Composable ColumnScope.() -> Unit)? = null,
) {
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current
    val setBlur = LocalSokamiShellBlurSetter.current
    DisposableEffect(Unit) {
        setBlur(true)
        onDispose { setBlur(false) }
    }

    BasicAlertDialog(
        onDismissRequest = onDismissRequest,
        properties = DialogProperties(usePlatformDefaultWidth = true),
    ) {
        SyncDialogSystemBars()
        Surface(
            modifier = modifier
                .fillMaxWidth()
                .imePadding(),
            shape = RoundedCornerShape(28.dp),
            color = if (semantic.isDark) cs.surfaceContainerHigh else semantic.cardSurface,
            contentColor = cs.onSurface,
            border = BorderStroke(if (semantic.isDark) 1.dp else 0.5.dp, semantic.border),
            tonalElevation = 6.dp,
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState())
                    .padding(horizontal = 24.dp, vertical = 22.dp),
                horizontalAlignment = if (icon != null) Alignment.CenterHorizontally else Alignment.Start,
                verticalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                if (icon != null) {
                    SokamiShapeBadge(
                        icon = icon,
                        shape = iconShape ?: if (destructive) SokamiShapes.DangerBadge else SokamiShapes.CookieBadge,
                        containerColor = if (destructive) semantic.dangerBg else cs.primaryContainer,
                        contentColor = if (destructive) semantic.danger else cs.onPrimaryContainer,
                        size = 48.dp,
                        iconSize = 22.dp,
                    )
                }

                Text(
                    text = title,
                    style = MaterialTheme.typography.titleLargeEmphasized,
                    color = cs.onSurface,
                    textAlign = if (icon != null) TextAlign.Center else TextAlign.Start,
                    modifier = Modifier.fillMaxWidth(),
                )

                if (!body.isNullOrBlank()) {
                    Text(
                        text = body,
                        style = MaterialTheme.typography.bodyMedium,
                        color = cs.onSurfaceVariant,
                        textAlign = if (icon != null) TextAlign.Center else TextAlign.Start,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }

                if (content != null) {
                    Column(
                        modifier = Modifier.fillMaxWidth(),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                        content = content,
                    )
                }

                Spacer(Modifier.height(2.dp))

                FlowRow(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(10.dp, Alignment.End),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    if (!dismissLabel.isNullOrBlank()) {
                        SokamiOutlinedButton(
                            onClick = onDismissRequest,
                            contentPadding = PaddingValues(horizontal = 16.dp, vertical = 10.dp),
                        ) {
                            Text(dismissLabel, maxLines = 2, overflow = TextOverflow.Ellipsis)
                        }
                    }
                    if (destructive) {
                        SokamiDangerButton(
                            onClick = onConfirm,
                            enabled = confirmEnabled,
                            contentPadding = PaddingValues(horizontal = 18.dp, vertical = 10.dp),
                        ) {
                            Text(confirmLabel, maxLines = 2, overflow = TextOverflow.Ellipsis)
                        }
                    } else {
                        SokamiPrimaryButton(
                            onClick = onConfirm,
                            enabled = confirmEnabled,
                            contentPadding = PaddingValues(horizontal = 18.dp, vertical = 10.dp),
                        ) {
                            Text(confirmLabel, maxLines = 2, overflow = TextOverflow.Ellipsis)
                        }
                    }
                }
            }
        }
    }
}

