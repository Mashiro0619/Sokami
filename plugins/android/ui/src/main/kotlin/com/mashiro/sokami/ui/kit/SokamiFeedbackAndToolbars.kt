package com.mashiro.sokami.ui.kit

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularWavyProgressIndicator
import androidx.compose.material3.ContainedLoadingIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ExperimentalMaterial3ExpressiveApi
import androidx.compose.material3.FloatingActionButtonMenu
import androidx.compose.material3.FloatingActionButtonMenuItem
import androidx.compose.material3.FloatingToolbarDefaults
import androidx.compose.material3.HorizontalFloatingToolbar
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearWavyProgressIndicator
import androidx.compose.material3.LoadingIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Surface
import androidx.compose.material3.SwipeToDismissBox
import androidx.compose.material3.SwipeToDismissBoxValue
import androidx.compose.material3.Text
import androidx.compose.material3.ToggleFloatingActionButton
import androidx.compose.material3.ToggleFloatingActionButtonDefaults.animateIcon
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.material3.pulltorefresh.PullToRefreshDefaults
import androidx.compose.material3.pulltorefresh.rememberPullToRefreshState
import androidx.compose.material3.rememberSwipeToDismissBoxState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.mashiro.sokami.ui.R
import com.mashiro.sokami.ui.theme.LocalSokamiHaptics
import kotlinx.coroutines.flow.distinctUntilChanged

data class SokamiFabMenuAction(
    val label: String,
    val icon: ImageVector,
    val onClick: () -> Unit,
)

@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@Composable
fun SokamiFabMenu(
    expanded: Boolean,
    onExpandedChange: (Boolean) -> Unit,
    actions: List<SokamiFabMenuAction>,
    modifier: Modifier = Modifier,
    closedIcon: ImageVector = SokamiIcons.Add,
    openIcon: ImageVector = SokamiIcons.Close,
) {
    val haptics = LocalSokamiHaptics.current
    val fabDesc = stringResource(if (expanded) R.string.action_close else R.string.action_quick_actions)
    val stateDesc = stringResource(if (expanded) R.string.state_expanded else R.string.state_collapsed)

    BackHandler(enabled = expanded) {
        haptics.click()
        onExpandedChange(false)
    }

    FloatingActionButtonMenu(
        expanded = expanded,
        modifier = modifier,
        button = {
            ToggleFloatingActionButton(
                checked = expanded,
                onCheckedChange = {
                    haptics.toggle(it)
                    onExpandedChange(it)
                },
                modifier = Modifier.semantics { stateDescription = stateDesc },
            ) {
                val icon by remember {
                    derivedStateOf { if (checkedProgress > 0.5f) openIcon else closedIcon }
                }
                Icon(
                    imageVector = icon,
                    contentDescription = fabDesc,
                    modifier = Modifier.animateIcon({ checkedProgress }),
                )
            }
        },
    ) {
        actions.forEach { act ->
            FloatingActionButtonMenuItem(
                onClick = {
                    haptics.click()
                    onExpandedChange(false)
                    act.onClick()
                },
                icon = { Icon(act.icon, contentDescription = null) },
                text = { Text(act.label) },
            )
        }
    }
}

@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@Composable
fun SokamiFloatingToolbar(
    expanded: Boolean,
    modifier: Modifier = Modifier,
    vibrant: Boolean = false,
    content: @Composable RowScope.() -> Unit,
) {
    HorizontalFloatingToolbar(
        expanded = expanded,
        modifier = modifier,
        colors = if (vibrant) {
            FloatingToolbarDefaults.vibrantFloatingToolbarColors()
        } else {
            FloatingToolbarDefaults.standardFloatingToolbarColors()
        },
        content = content,
    )
}

@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@Composable
fun SokamiLoadingIndicator(
    modifier: Modifier = Modifier,
    contained: Boolean = false,
    size: Dp = 36.dp,
) {
    if (contained) {
        ContainedLoadingIndicator(modifier = modifier.size(size))
    } else {
        LoadingIndicator(modifier = modifier.size(size))
    }
}

@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@Composable
fun SokamiLinearWavyProgress(
    modifier: Modifier = Modifier,
    progress: (() -> Float)? = null,
    color: Color = MaterialTheme.colorScheme.primary,
    trackColor: Color = MaterialTheme.colorScheme.surfaceContainerHighest,
) {
    if (progress != null) {
        LinearWavyProgressIndicator(
            progress = progress,
            modifier = modifier.fillMaxWidth(),
            color = color,
            trackColor = trackColor,
        )
    } else {
        LinearWavyProgressIndicator(
            modifier = modifier.fillMaxWidth(),
            color = color,
            trackColor = trackColor,
        )
    }
}

@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@Composable
fun SokamiCircularWavyProgress(
    modifier: Modifier = Modifier,
    progress: (() -> Float)? = null,
    size: Dp = 28.dp,
    color: Color = MaterialTheme.colorScheme.primary,
    trackColor: Color = MaterialTheme.colorScheme.surfaceContainerHighest,
) {
    if (progress != null) {
        CircularWavyProgressIndicator(
            progress = progress,
            modifier = modifier.size(size),
            color = color,
            trackColor = trackColor,
        )
    } else {
        CircularWavyProgressIndicator(
            modifier = modifier.size(size),
            color = color,
            trackColor = trackColor,
        )
    }
}

@OptIn(ExperimentalMaterial3Api::class, ExperimentalMaterial3ExpressiveApi::class)
@Composable
fun SokamiPullToRefreshBox(
    isRefreshing: Boolean,
    onRefresh: () -> Unit,
    modifier: Modifier = Modifier,
    content: @Composable BoxScope.() -> Unit,
) {
    val state = rememberPullToRefreshState()
    val haptics = LocalSokamiHaptics.current
    var wasOverThreshold by remember { mutableStateOf(false) }

    LaunchedEffect(state, isRefreshing) {
        snapshotFlow { !isRefreshing && state.distanceFraction >= 1f }
            .distinctUntilChanged()
            .collect { over ->
                if (over && !wasOverThreshold) {
                    haptics.thresholdActivate()
                } else if (!over && wasOverThreshold && state.distanceFraction > 0.05f) {
                    haptics.thresholdDeactivate()
                }
                wasOverThreshold = over
            }
    }

    PullToRefreshBox(
        isRefreshing = isRefreshing,
        onRefresh = {
            haptics.confirm()
            onRefresh()
        },
        state = state,
        modifier = modifier,
        indicator = {
            PullToRefreshDefaults.LoadingIndicator(
                state = state,
                isRefreshing = isRefreshing,
                modifier = Modifier.align(Alignment.TopCenter),
            )
        },
        content = content,
    )
}

/**
 * Material 3 Expressive 1.6 floating capsule `SnackbarHost` with swipe-to-dismiss and
 * harmonized palette `inverseSurface` / `inversePrimary` contrast.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SokamiExpressiveSnackbarHost(
    hostState: SnackbarHostState,
    modifier: Modifier = Modifier,
) {
    val cs = MaterialTheme.colorScheme
    val haptics = LocalSokamiHaptics.current
    SnackbarHost(
        hostState = hostState,
        modifier = modifier,
    ) { data ->
        val dismissState = rememberSwipeToDismissBoxState()
        SwipeToDismissBox(
            state = dismissState,
            onDismiss = { value ->
                if (value != SwipeToDismissBoxValue.Settled) {
                    haptics.click()
                    data.dismiss()
                }
            },
            backgroundContent = {},
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp, vertical = 10.dp),
        ) {
            Surface(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(24.dp),
                color = cs.inverseSurface,
                contentColor = cs.inverseOnSurface,
                shadowElevation = 4.dp,
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(start = 18.dp, end = 8.dp, top = 8.dp, bottom = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Text(
                        text = data.visuals.message,
                        style = MaterialTheme.typography.bodyMedium,
                        color = cs.inverseOnSurface,
                        modifier = Modifier.weight(1f),
                    )
                    data.visuals.actionLabel?.let { actionLabel ->
                        Surface(
                            onClick = {
                                haptics.confirm()
                                data.performAction()
                            },
                            shape = CircleShape,
                            color = cs.inversePrimary.copy(alpha = 0.22f),
                            contentColor = cs.inversePrimary,
                        ) {
                            Text(
                                text = actionLabel,
                                style = MaterialTheme.typography.labelLarge,
                                fontWeight = FontWeight.SemiBold,
                                modifier = Modifier.padding(horizontal = 14.dp, vertical = 7.dp),
                            )
                        }
                    }
                    if (data.visuals.withDismissAction) {
                        SokamiIconButton(
                            onClick = { data.dismiss() },
                            modifier = Modifier.size(44.dp),
                        ) {
                            Icon(
                                imageVector = SokamiIcons.Close,
                                contentDescription = stringResource(R.string.action_close),
                                tint = cs.inverseOnSurface,
                                modifier = Modifier.size(16.dp),
                            )
                        }
                    }
                }
            }
        }
    }
}

