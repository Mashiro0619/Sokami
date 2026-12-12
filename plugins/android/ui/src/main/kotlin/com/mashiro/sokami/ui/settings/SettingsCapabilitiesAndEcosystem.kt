package com.mashiro.sokami.ui.settings

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.snap
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.clearText
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.foundation.text.input.setTextAndPlaceCursorAtEnd
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Icon
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.mashiro.sokami.core.BackendKind
import com.mashiro.sokami.core.CapabilityId
import com.mashiro.sokami.core.CapabilityInfo
import com.mashiro.sokami.core.CapabilityLevel
import com.mashiro.sokami.core.McpServerConfig
import com.mashiro.sokami.core.SkillEntry
import com.mashiro.sokami.core.VirtualDisplayRoutingMode
import com.mashiro.sokami.core.VirtualDisplayStatus
import com.mashiro.sokami.ui.R
import com.mashiro.sokami.ui.kit.SokamiCircularWavyProgress
import com.mashiro.sokami.ui.kit.SokamiConnectedButtonGroup
import com.mashiro.sokami.ui.kit.SokamiExpressiveDialog
import com.mashiro.sokami.ui.kit.SokamiExpressiveSnackbarHost
import com.mashiro.sokami.ui.kit.SokamiFabMenu
import com.mashiro.sokami.ui.kit.SokamiFabMenuAction
import com.mashiro.sokami.ui.kit.SokamiIconButton
import com.mashiro.sokami.ui.kit.SokamiIcons
import com.mashiro.sokami.ui.kit.SokamiModalBottomSheet
import com.mashiro.sokami.ui.kit.SokamiOutlinedButton
import com.mashiro.sokami.ui.kit.SokamiPrimaryButton
import com.mashiro.sokami.ui.kit.SokamiSectionHeader
import com.mashiro.sokami.ui.kit.SokamiSegmentOption
import com.mashiro.sokami.ui.kit.SokamiSegmentedColumn
import com.mashiro.sokami.ui.kit.SokamiSegmentedRow
import com.mashiro.sokami.ui.kit.SokamiSegmentedSwitchRow
import com.mashiro.sokami.ui.kit.SokamiShapeBadge
import com.mashiro.sokami.ui.kit.SokamiShapes
import com.mashiro.sokami.ui.kit.SokamiStatusPill
import com.mashiro.sokami.ui.kit.SokamiSwitch
import com.mashiro.sokami.ui.kit.SokamiToggleChip
import com.mashiro.sokami.ui.kit.SokamiTonalButton
import com.mashiro.sokami.ui.kit.SokamiTonalIconButton
import com.mashiro.sokami.ui.kit.SokamiTonalSecureTextField
import com.mashiro.sokami.ui.kit.SokamiTonalTextField
import com.mashiro.sokami.ui.theme.LocalReducedMotion
import com.mashiro.sokami.ui.theme.LocalSokamiColors
import com.mashiro.sokami.ui.theme.LocalSokamiHaptics
import com.mashiro.sokami.ui.theme.SokamiMonoFontFamily
import com.mashiro.sokami.ui.theme.SokamiMotion
import kotlinx.coroutines.launch

/**
 * Capabilities, L2 Shizuku/Wireless ADB, Floating Control Capsule & OEM Keep-Alive Doctor Subpage.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun CapabilitiesSettingsPane(
    capabilities: List<CapabilityInfo>,
    virtualDisplayStatus: VirtualDisplayStatus,
    l2Bridge: L2BridgeSnapshotUi,
    wirelessAdbEndpoints: List<String>,
    wirelessAdbScanning: Boolean,
    showBack: Boolean,
    onBack: () -> Unit,
    callbacks: ExpressiveSettingsCallbacks,
    modifier: Modifier = Modifier,
    activeBackend: BackendKind = BackendKind.LOCAL,
) {
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current
    val haptics = LocalSokamiHaptics.current
    val reducedMotion = LocalReducedMotion.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val snackbarHostState = remember { SnackbarHostState() }

    var refreshTurns by remember { mutableIntStateOf(0) }
    val refreshRotation by animateFloatAsState(
        targetValue = refreshTurns * 360f,
        animationSpec = if (reducedMotion) snap() else SokamiMotion.satinSpatial(),
        label = "capRefreshSpin",
    )
    var shizukuConnecting by remember { mutableStateOf(false) }
    var shizukuFeedback by remember { mutableStateOf<String?>(null) }
    var shizukuIsError by remember { mutableStateOf(false) }
    var adbConnecting by remember { mutableStateOf(false) }
    var adbFeedback by remember { mutableStateOf<String?>(null) }
    var adbIsError by remember { mutableStateOf(false) }
    val manualPairCode = rememberTextFieldState()
    val manualPairPort = rememberTextFieldState()
    val portFocus = remember { FocusRequester() }

    val l0 = remember(capabilities) { capabilities.filter { it.level == CapabilityLevel.L0_BUILTIN } }
    val l1 = remember(capabilities) { capabilities.filter { it.level == CapabilityLevel.L1_SYSTEM_PERMISSION } }

    SettingsExpressiveScaffold(
        title = stringResource(R.string.settings_tab_capabilities),
        showBack = showBack,
        onBack = onBack,
        snackbarHost = { SokamiExpressiveSnackbarHost(snackbarHostState) },
        modifier = modifier,
        actions = {
            SokamiTonalIconButton(
                onClick = {
                    refreshTurns++
                    callbacks.onRefreshCapabilities()
                    scope.launch {
                        snackbarHostState.showSnackbar(context.getString(R.string.cap_refreshed_toast))
                    }
                },
                containerColor = semantic.cardSurface,
                contentColor = cs.onSurface,
            ) {
                Icon(
                    imageVector = SokamiIcons.Refresh,
                    contentDescription = stringResource(R.string.action_refresh),
                    modifier = Modifier
                        .size(18.dp)
                        .graphicsLayer { rotationZ = refreshRotation },
                )
            }
        },
    ) { innerPadding ->
        LazyColumn(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding)
                .imePadding(),
            contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = 8.dp, bottom = 32.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            if (activeBackend == BackendKind.REMOTE) {
                item { LocalOnlyScopeBanner() }
            }
            item {
                Text(
                    stringResource(R.string.cap_intro),
                    style = MaterialTheme.typography.bodySmall,
                    color = cs.onSurfaceVariant,
                    modifier = Modifier.padding(horizontal = 4.dp),
                )
            }

            // L0 Built-in
            item {
                SokamiSegmentedColumn(title = stringResource(R.string.cap_level_0)) {
                    l0.forEachIndexed { idx, cap ->
                        CapabilitySegmentedItem(idx, l0.size, cap, callbacks)
                    }
                }
            }

            // L1 Optional System Permissions
            item {
                SokamiSegmentedColumn(title = stringResource(R.string.cap_level_1)) {
                    l1.forEachIndexed { idx, cap ->
                        CapabilitySegmentedItem(idx, l1.size, cap, callbacks)
                    }
                }
            }

            // L2 Bridges: Shizuku + Pure-Kotlin Wireless ADB grouped tightly under one L2 section
            item {
                val shizukuStatusText = when (l2Bridge.shizukuStatus) {
                    ShizukuStatusKind.NOT_INSTALLED -> stringResource(R.string.cap_shizuku_not_installed)
                    ShizukuStatusKind.NOT_RUNNING -> stringResource(R.string.cap_shizuku_not_running)
                    ShizukuStatusKind.NEEDS_PERMISSION -> stringResource(R.string.cap_shizuku_needs_perm)
                    ShizukuStatusKind.READY -> stringResource(R.string.cap_shizuku_ready)
                }
                val (shizukuFg, shizukuBg) = when (l2Bridge.shizukuStatus) {
                    ShizukuStatusKind.READY -> semantic.success to semantic.successContainer
                    ShizukuStatusKind.NEEDS_PERMISSION -> semantic.warning to semantic.warningBg
                    else -> cs.onSurfaceVariant to semantic.inputSurface
                }
                val (adbFg, adbBg) = if (l2Bridge.adbConnected) {
                    semantic.success to semantic.successContainer
                } else {
                    cs.onSurfaceVariant to semantic.inputSurface
                }
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    SokamiSectionHeader(title = stringResource(R.string.cap_level_2))
                    Surface(
                        shape = RoundedCornerShape(24.dp),
                        color = semantic.cardSurface,
                        border = BorderStroke(if (semantic.isDark) 1.dp else 0.5.dp, semantic.border),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                                modifier = Modifier.fillMaxWidth(),
                            ) {
                                SokamiShapeBadge(
                                    icon = SokamiIcons.Terminal,
                                    shape = SokamiShapes.PentagonBadge,
                                    containerColor = shizukuBg,
                                    contentColor = shizukuFg,
                                    size = 38.dp,
                                    iconSize = 18.dp,
                                )
                                Text(
                                    stringResource(R.string.cap_shizuku_title),
                                    style = MaterialTheme.typography.titleSmall,
                                    fontWeight = FontWeight.SemiBold,
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.weight(1f),
                                )
                                SokamiStatusPill(
                                    label = shizukuStatusText,
                                    accentColor = shizukuFg,
                                    containerColor = shizukuBg,
                                )
                            }
                            val shizukuLocalizedDetail = when (l2Bridge.shizukuStatus) {
                                ShizukuStatusKind.NOT_INSTALLED -> stringResource(R.string.cap_shizuku_detail_not_installed)
                                ShizukuStatusKind.NOT_RUNNING -> stringResource(R.string.cap_shizuku_detail_not_running)
                                ShizukuStatusKind.NEEDS_PERMISSION -> stringResource(R.string.cap_shizuku_detail_needs_perm)
                                ShizukuStatusKind.READY -> stringResource(R.string.cap_shizuku_detail_ready)
                            }
                            Text(
                                text = shizukuLocalizedDetail,
                                style = MaterialTheme.typography.bodySmall,
                                color = cs.onSurfaceVariant,
                            )
                            shizukuFeedback?.let { msg ->
                                Surface(
                                    shape = RoundedCornerShape(12.dp),
                                    color = if (shizukuIsError) semantic.dangerBg else semantic.successContainer,
                                    modifier = Modifier.fillMaxWidth(),
                                ) {
                                    Text(
                                        text = msg,
                                        style = MaterialTheme.typography.bodySmall,
                                        color = if (shizukuIsError) semantic.danger else semantic.success,
                                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                                    )
                                }
                            }
                            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                if (l2Bridge.shizukuStatus == ShizukuStatusKind.NEEDS_PERMISSION) {
                                    SokamiPrimaryButton(onClick = callbacks.onRequestShizukuPermission) {
                                        Text(stringResource(R.string.cap_shizuku_authorize))
                                    }
                                }
                                SokamiTonalButton(
                                    enabled = !shizukuConnecting,
                                    onClick = {
                                        shizukuConnecting = true
                                        scope.launch {
                                            try {
                                                callbacks.onConnectShizuku().fold(
                                                    onSuccess = {
                                                        haptics.confirm()
                                                        shizukuIsError = false
                                                        shizukuFeedback = it
                                                    },
                                                    onFailure = {
                                                        haptics.reject()
                                                        shizukuIsError = true
                                                        shizukuFeedback = it.message ?: context.getString(R.string.err_generic_failed)
                                                    },
                                                )
                                            } finally {
                                                shizukuConnecting = false
                                            }
                                        }
                                    },
                                ) {
                                    if (shizukuConnecting) {
                                        SokamiCircularWavyProgress(size = 15.dp, color = LocalContentColor.current)
                                        Spacer(Modifier.width(6.dp))
                                    }
                                    Text(stringResource(R.string.cap_shizuku_connect))
                                }
                            }
                        }
                    }

                    // Pure-Kotlin Wireless ADB (Shizuku-Free)
                    Surface(
                        shape = RoundedCornerShape(24.dp),
                        color = semantic.cardSurface,
                        border = BorderStroke(if (semantic.isDark) 1.dp else 0.5.dp, semantic.border),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                                modifier = Modifier.fillMaxWidth(),
                            ) {
                                SokamiShapeBadge(
                                    icon = SokamiIcons.Wifi,
                                    shape = SokamiShapes.WebToolBadge,
                                    containerColor = adbBg,
                                    contentColor = adbFg,
                                    size = 38.dp,
                                    iconSize = 18.dp,
                                )
                                Text(
                                    stringResource(R.string.cap_adb_pair_title),
                                    style = MaterialTheme.typography.titleSmall,
                                    fontWeight = FontWeight.SemiBold,
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.weight(1f),
                                )
                                SokamiStatusPill(
                                    label = l2Bridge.adbStateLabel,
                                    accentColor = adbFg,
                                    containerColor = adbBg,
                                )
                            }
                            Text(
                                text = stringResource(R.string.cap_adb_desc),
                                style = MaterialTheme.typography.bodySmall,
                                color = cs.onSurfaceVariant,
                            )
                            l2Bridge.adbPairingError?.let { err ->
                                Surface(
                                    shape = RoundedCornerShape(12.dp),
                                    color = semantic.dangerBg,
                                    modifier = Modifier.fillMaxWidth(),
                                ) {
                                    Text(
                                        text = err,
                                        style = MaterialTheme.typography.bodySmall,
                                        color = semantic.danger,
                                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                                    )
                                }
                            }
                            adbFeedback?.let { msg ->
                                Surface(
                                    shape = RoundedCornerShape(12.dp),
                                    color = if (adbIsError) semantic.dangerBg else semantic.successContainer,
                                    modifier = Modifier.fillMaxWidth(),
                                ) {
                                    Text(
                                        text = msg,
                                        style = MaterialTheme.typography.bodySmall,
                                        color = if (adbIsError) semantic.danger else semantic.success,
                                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                                    )
                                }
                            }

                            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                if (l2Bridge.adbPairingPort != null || l2Bridge.adbPairingBusy) {
                                    SokamiOutlinedButton(onClick = callbacks.onCancelAdbPairing) {
                                        Text(stringResource(R.string.cap_adb_cancel_pair))
                                    }
                                } else {
                                    SokamiPrimaryButton(onClick = callbacks.onStartAdbPairing) {
                                        Text(stringResource(R.string.cap_adb_start_pair))
                                    }
                                }
                                if (l2Bridge.adbPaired && !l2Bridge.adbConnected) {
                                    SokamiTonalButton(
                                        enabled = !adbConnecting,
                                        onClick = {
                                            adbConnecting = true
                                            scope.launch {
                                                try {
                                                    callbacks.onConnectWirelessAdb().fold(
                                                        onSuccess = {
                                                            haptics.confirm()
                                                            adbIsError = false
                                                            adbFeedback = it
                                                        },
                                                        onFailure = {
                                                            haptics.reject()
                                                            adbIsError = true
                                                            adbFeedback = it.message ?: context.getString(R.string.err_generic_failed)
                                                        },
                                                    )
                                                } finally {
                                                    adbConnecting = false
                                                }
                                            }
                                        },
                                    ) {
                                        if (adbConnecting) {
                                            SokamiCircularWavyProgress(size = 15.dp, color = LocalContentColor.current)
                                            Spacer(Modifier.width(6.dp))
                                        }
                                        Text(stringResource(R.string.cap_adb_connect_now))
                                    }
                                }
                                if (l2Bridge.adbConnected) {
                                    SokamiOutlinedButton(onClick = callbacks.onDisconnectWirelessAdb) {
                                        Text(stringResource(R.string.cap_adb_disconnect))
                                    }
                                }
                                SokamiOutlinedButton(onClick = { callbacks.onToggleWirelessAdbScan(!wirelessAdbScanning) }) {
                                    Text(stringResource(if (wirelessAdbScanning) R.string.cap_adb_scan_stop else R.string.cap_adb_scan_start))
                                }
                            }

                            fun submitPairCode() {
                                if (manualPairCode.text.isBlank() || l2Bridge.adbPairingBusy) return
                                scope.launch {
                                    val ok = callbacks.onSubmitAdbPairCode(
                                        manualPairCode.text.toString(),
                                        manualPairPort.text.toString().toIntOrNull(),
                                    )
                                    if (ok) {
                                        haptics.confirm()
                                        manualPairCode.clearText()
                                    } else {
                                        haptics.reject()
                                    }
                                }
                            }

                            AnimatedVisibility(
                                visible = l2Bridge.adbPairingPort != null || wirelessAdbScanning,
                                enter = if (reducedMotion) EnterTransition.None else expandVertically() + fadeIn(SokamiMotion.quickFloat()),
                                exit = if (reducedMotion) ExitTransition.None else shrinkVertically() + fadeOut(SokamiMotion.quickFloat()),
                            ) {
                                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                    Row(
                                        modifier = Modifier.fillMaxWidth(),
                                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                                        verticalAlignment = Alignment.Top,
                                    ) {
                                        SokamiTonalTextField(
                                            state = manualPairCode,
                                            label = stringResource(R.string.adb_notif_reply_hint),
                                            placeholder = "123456",
                                            monospace = true,
                                            keyboardOptions = KeyboardOptions(
                                                keyboardType = KeyboardType.Number,
                                                imeAction = ImeAction.Next,
                                            ),
                                            onKeyboardAction = {
                                                try {
                                                    portFocus.requestFocus()
                                                } catch (_: Throwable) {
                                                }
                                            },
                                            modifier = Modifier.weight(1.25f),
                                        )
                                        SokamiTonalTextField(
                                            state = manualPairPort,
                                            label = stringResource(R.string.cap_adb_port_hint),
                                            placeholder = (l2Bridge.adbPairingPort ?: 0).takeIf { it > 0 }?.toString() ?: "37000",
                                            monospace = true,
                                            focusRequester = portFocus,
                                            keyboardOptions = KeyboardOptions(
                                                keyboardType = KeyboardType.Number,
                                                imeAction = ImeAction.Done,
                                            ),
                                            onKeyboardAction = { submitPairCode() },
                                            modifier = Modifier.weight(0.75f),
                                        )
                                    }
                                    Row(
                                        modifier = Modifier.fillMaxWidth(),
                                        horizontalArrangement = Arrangement.End,
                                    ) {
                                        SokamiTonalButton(
                                            enabled = manualPairCode.text.isNotBlank() && !l2Bridge.adbPairingBusy,
                                            onClick = { submitPairCode() },
                                        ) {
                                            if (l2Bridge.adbPairingBusy) {
                                                SokamiCircularWavyProgress(size = 15.dp, color = LocalContentColor.current)
                                                Spacer(Modifier.width(6.dp))
                                            }
                                            Text(stringResource(R.string.cap_adb_pair_btn))
                                        }
                                    }
                                }
                            }

                            if (wirelessAdbEndpoints.isNotEmpty()) {
                                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                    wirelessAdbEndpoints.forEach { ep ->
                                        Text(ep, style = MaterialTheme.typography.labelSmall.copy(fontFamily = SokamiMonoFontFamily), color = cs.onSurfaceVariant)
                                    }
                                }
                            }
                        }
                    }
                }
            }

            // VirtualDisplay Routing
            item {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    SokamiSectionHeader(title = stringResource(R.string.cap_vd_routing_label))
                    SokamiConnectedButtonGroup(
                        options = listOf(
                            SokamiSegmentOption(VirtualDisplayRoutingMode.AUTO, stringResource(R.string.cap_vd_routing_auto)),
                            SokamiSegmentOption(VirtualDisplayRoutingMode.VIRTUAL_ONLY, stringResource(R.string.cap_vd_routing_virtual)),
                            SokamiSegmentOption(VirtualDisplayRoutingMode.FOREGROUND_ONLY, stringResource(R.string.cap_vd_routing_foreground)),
                        ),
                        selected = virtualDisplayStatus.routingMode,
                        onSelect = callbacks.onSetVirtualDisplayRouting,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    if (virtualDisplayStatus.active) {
                        SokamiOutlinedButton(onClick = callbacks.onReleaseVirtualDisplay) {
                            Text(stringResource(R.string.cap_vd_release))
                        }
                    }
                }
            }

            // Floating Control Capsule
            item {
                SokamiSegmentedColumn(title = stringResource(R.string.cap_section_overlay)) {
                    SokamiSegmentedSwitchRow(
                        index = 0,
                        count = 1,
                        headline = stringResource(R.string.cap_overlay_title),
                        supporting = stringResource(R.string.cap_overlay_desc),
                        leadingIcon = SokamiIcons.ScreenShare,
                        leadingBadgeShape = SokamiShapes.DeviceToolBadge,
                        leadingBadgeColor = semantic.accentSkyContainer,
                        leadingTint = semantic.accentSky,
                        checked = l2Bridge.floatingOverlayEnabled,
                        onCheckedChange = { enable ->
                            if (enable && !l2Bridge.floatingOverlayGranted) {
                                callbacks.onOpenOverlayPermissionSettings()
                            } else {
                                callbacks.onToggleFloatingOverlay(enable)
                            }
                        },
                    )
                }
            }

            // OEM ROM Keep-Alive Doctor
            if (l2Bridge.keepAliveRows.isNotEmpty()) {
                item {
                    SokamiSegmentedColumn(title = "${stringResource(R.string.cap_keepalive_title)} · ${l2Bridge.oemRomLabel}") {
                        l2Bridge.keepAliveRows.forEachIndexed { idx, row ->
                            val accent = if (row.isExempt) semantic.success else semantic.warning
                            val bg = if (row.isExempt) semantic.successContainer else semantic.warningBg
                            SokamiSegmentedRow(
                                index = idx,
                                count = l2Bridge.keepAliveRows.size,
                                headline = row.title,
                                supporting = row.hint,
                                leadingIcon = SokamiIcons.Battery,
                                leadingBadgeShape = SokamiShapes.CookieBadge,
                                leadingBadgeColor = bg,
                                leadingTint = accent,
                                headlineContent = {
                                    Row(
                                        modifier = Modifier.fillMaxWidth(),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                                    ) {
                                        Text(
                                            text = row.title,
                                            style = MaterialTheme.typography.titleSmall,
                                            fontWeight = FontWeight.Medium,
                                            color = cs.onSurface,
                                            maxLines = 2,
                                            overflow = TextOverflow.Ellipsis,
                                            modifier = Modifier.weight(1f),
                                        )
                                        SokamiStatusPill(
                                            label = row.statusLabel,
                                            accentColor = accent,
                                            containerColor = bg,
                                        )
                                    }
                                },
                                trailing = {
                                    Icon(
                                        imageVector = SokamiIcons.ChevronRight,
                                        contentDescription = null,
                                        tint = cs.onSurfaceVariant,
                                        modifier = Modifier.size(18.dp),
                                    )
                                },
                                onClick = row.onOpenSettings,
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun CapabilitySegmentedItem(
    index: Int,
    count: Int,
    cap: CapabilityInfo,
    callbacks: ExpressiveSettingsCallbacks,
) {
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current
    val (titleRes, descRes, icon) = when (cap.id) {
        CapabilityId.LOCAL_WORKSPACE -> Triple(R.string.cap_workspace_title, R.string.cap_workspace_desc, SokamiIcons.Folder)
        CapabilityId.WEB_FETCH -> Triple(R.string.cap_webfetch_title, R.string.cap_webfetch_desc, SokamiIcons.Globe)
        CapabilityId.DEVICE_INFO -> Triple(R.string.cap_deviceinfo_title, R.string.cap_deviceinfo_desc, SokamiIcons.Phone)
        CapabilityId.SAF_STORAGE -> Triple(R.string.cap_saf_title, R.string.cap_saf_desc, SokamiIcons.Folder)
        CapabilityId.ACCESSIBILITY -> Triple(R.string.cap_a11y_title, R.string.cap_a11y_desc, SokamiIcons.Shield)
        CapabilityId.NOTIFICATIONS -> Triple(R.string.cap_notif_title, R.string.cap_notif_desc, SokamiIcons.Bell)
        CapabilityId.CLIPBOARD -> Triple(R.string.cap_clip_title, R.string.cap_clip_desc, SokamiIcons.Copy)
        CapabilityId.POST_NOTIFICATIONS -> Triple(R.string.cap_post_notif_title, R.string.cap_post_notif_desc, SokamiIcons.Bell)
        CapabilityId.SHIZUKU_ADB -> Triple(R.string.cap_shizuku_title, R.string.cap_shizuku_desc, SokamiIcons.Terminal)
        CapabilityId.VIRTUAL_DISPLAY -> Triple(R.string.cap_virtual_display_title, R.string.cap_virtual_display_desc, SokamiIcons.ScreenShare)
    }
    val shape = when (cap.id) {
        CapabilityId.LOCAL_WORKSPACE, CapabilityId.SAF_STORAGE -> SokamiShapes.FileToolBadge
        CapabilityId.WEB_FETCH -> SokamiShapes.WebToolBadge
        CapabilityId.ACCESSIBILITY, CapabilityId.SHIZUKU_ADB -> SokamiShapes.PentagonBadge
        CapabilityId.NOTIFICATIONS, CapabilityId.POST_NOTIFICATIONS -> SokamiShapes.SunnyBadge
        else -> SokamiShapes.LocalBadge
    }
    val onClick: (() -> Unit)? = when (cap.id) {
        CapabilityId.SAF_STORAGE -> callbacks.onPickSafFolder
        CapabilityId.ACCESSIBILITY -> callbacks.onOpenAccessibilitySettings
        CapabilityId.NOTIFICATIONS -> callbacks.onOpenNotificationSettings
        CapabilityId.POST_NOTIFICATIONS -> callbacks.onRequestPostNotifications
        else -> null
    }
    val statusText = stringResource(if (cap.granted) R.string.cap_granted else R.string.cap_not_granted)
    val accent = if (cap.granted) semantic.success else cs.onSurfaceVariant
    val container = if (cap.granted) semantic.successContainer else semantic.inputSurface

    val titleText = stringResource(titleRes)
    SokamiSegmentedRow(
        index = index,
        count = count,
        headline = titleText,
        supporting = cap.detail?.takeIf { it.isNotBlank() }?.let { "$it · ${stringResource(descRes)}" } ?: stringResource(descRes),
        leadingIcon = icon,
        leadingBadgeShape = shape,
        leadingBadgeColor = container,
        leadingTint = accent,
        headlineContent = {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(
                    text = titleText,
                    style = MaterialTheme.typography.titleSmall,
                    fontWeight = FontWeight.Medium,
                    color = cs.onSurface,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                SokamiStatusPill(
                    label = statusText,
                    accentColor = accent,
                    containerColor = container,
                    leadingIcon = if (cap.granted) SokamiIcons.Check else null,
                    showDot = !cap.granted,
                )
            }
        },
        trailing = if (onClick != null) {
            {
                Icon(
                    imageVector = SokamiIcons.ChevronRight,
                    contentDescription = null,
                    tint = cs.onSurfaceVariant,
                    modifier = Modifier.size(18.dp),
                )
            }
        } else {
            null
        },
        onClick = onClick,
    )
}

/**
 * Ecosystem Subpage (SKILL.md + Streamable HTTP MCP) with expressive onboarding cards,
 * `SokamiFabMenu`, and MCP JSON paste importer.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun EcosystemSettingsPane(
    skills: List<SkillEntry>,
    mcpServers: List<McpServerConfig>,
    showBack: Boolean,
    onBack: () -> Unit,
    callbacks: ExpressiveSettingsCallbacks,
    modifier: Modifier = Modifier,
    activeBackend: BackendKind = BackendKind.LOCAL,
) {
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current
    val haptics = LocalSokamiHaptics.current
    val reducedMotion = LocalReducedMotion.current
    val scope = rememberCoroutineScope()

    var fabExpanded by remember { mutableStateOf(false) }
    var showAddSkill by remember { mutableStateOf(false) }
    var editingSkill by remember { mutableStateOf<SkillEntry?>(null) }
    var deletingSkill by remember { mutableStateOf<SkillEntry?>(null) }
    var showAddMcp by remember { mutableStateOf(false) }
    var editingMcp by remember { mutableStateOf<McpServerConfig?>(null) }
    var deletingMcp by remember { mutableStateOf<McpServerConfig?>(null) }
    var refreshingMcpId by remember { mutableStateOf<String?>(null) }
    var showImportJson by remember { mutableStateOf(false) }
    var statusMsg by remember { mutableStateOf<String?>(null) }
    var statusIsError by remember { mutableStateOf(false) }
    val showQuickFab = skills.isNotEmpty() || mcpServers.isNotEmpty()

    SettingsExpressiveScaffold(
        title = stringResource(R.string.settings_tab_ecosystem),
        showBack = showBack,
        onBack = onBack,
        modifier = modifier,
        floatingActionButton = {
            if (showQuickFab) {
                SokamiFabMenu(
                    expanded = fabExpanded,
                    onExpandedChange = { fabExpanded = it },
                    actions = listOf(
                        SokamiFabMenuAction(stringResource(R.string.eco_mcp_add), SokamiIcons.Plug) { editingMcp = null; showAddMcp = true },
                        SokamiFabMenuAction(stringResource(R.string.eco_mcp_import_json), SokamiIcons.Code) { showImportJson = true },
                        SokamiFabMenuAction(stringResource(R.string.eco_skills_add), SokamiIcons.Sparkle) { editingSkill = null; showAddSkill = true },
                    ),
                )
            }
        },
    ) { padding ->
        Box(modifier = Modifier.fillMaxSize()) {
            LazyColumn(
                modifier = Modifier.fillMaxSize().padding(padding).imePadding(),
                contentPadding = PaddingValues(
                    start = 16.dp,
                    end = 16.dp,
                    top = 8.dp,
                    bottom = if (showQuickFab) 92.dp else 28.dp,
                ),
                verticalArrangement = Arrangement.spacedBy(16.dp),
            ) {
                if (activeBackend == BackendKind.REMOTE) {
                    item { LocalOnlyScopeBanner() }
                }
                item(key = "eco_status_banner") {
                    AnimatedVisibility(
                        visible = statusMsg != null,
                        enter = if (reducedMotion) EnterTransition.None else expandVertically() + fadeIn(SokamiMotion.quickFloat()),
                        exit = if (reducedMotion) ExitTransition.None else shrinkVertically() + fadeOut(SokamiMotion.quickFloat()),
                    ) {
                        statusMsg?.let { msg ->
                            Surface(
                                shape = RoundedCornerShape(16.dp),
                                color = if (statusIsError) semantic.dangerBg else semantic.successContainer,
                                border = BorderStroke(
                                    0.75.dp,
                                    (if (statusIsError) semantic.danger else semantic.success).copy(alpha = 0.35f),
                                ),
                                modifier = Modifier.fillMaxWidth(),
                            ) {
                                Row(
                                    modifier = Modifier.padding(start = 14.dp, end = 6.dp, top = 8.dp, bottom = 8.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    Icon(
                                        imageVector = if (statusIsError) SokamiIcons.Warning else SokamiIcons.Check,
                                        contentDescription = null,
                                        tint = if (statusIsError) semantic.danger else semantic.success,
                                        modifier = Modifier.size(16.dp),
                                    )
                                    Text(
                                        text = msg,
                                        style = MaterialTheme.typography.labelLarge,
                                        color = if (statusIsError) semantic.danger else semantic.success,
                                        modifier = Modifier.weight(1f),
                                    )
                                    SokamiIconButton(
                                        onClick = { statusMsg = null },
                                        modifier = Modifier.size(36.dp),
                                    ) {
                                        Icon(
                                            imageVector = SokamiIcons.Close,
                                            contentDescription = stringResource(R.string.action_close),
                                            tint = if (statusIsError) semantic.danger else semantic.success,
                                            modifier = Modifier.size(16.dp),
                                        )
                                    }
                                }
                            }
                        }
                    }
                }

            // Skills Section
            item {
                Column {
                    SokamiSectionHeader(title = stringResource(R.string.eco_skills_title))
                    if (skills.isEmpty()) {
                        Surface(
                            shape = RoundedCornerShape(24.dp),
                            color = semantic.cardSurface,
                            border = BorderStroke(if (semantic.isDark) 1.dp else 0.5.dp, semantic.border),
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Column(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(20.dp),
                                horizontalAlignment = Alignment.CenterHorizontally,
                                verticalArrangement = Arrangement.spacedBy(12.dp),
                            ) {
                                SokamiShapeBadge(
                                    icon = SokamiIcons.Sparkle,
                                    shape = SokamiShapes.CookieBadge,
                                    containerColor = semantic.accentAmberContainer,
                                    contentColor = semantic.accentAmber,
                                    size = 48.dp,
                                    iconSize = 22.dp,
                                )
                                Text(
                                    stringResource(R.string.eco_skills_empty),
                                    style = MaterialTheme.typography.bodyMedium,
                                    color = cs.onSurfaceVariant,
                                    textAlign = TextAlign.Center,
                                    modifier = Modifier.widthIn(max = 280.dp),
                                )
                                SokamiTonalButton(onClick = { editingSkill = null; showAddSkill = true }) {
                                    Icon(SokamiIcons.Add, contentDescription = null, modifier = Modifier.size(16.dp))
                                    Spacer(Modifier.width(6.dp))
                                    Text(stringResource(R.string.eco_skills_add))
                                }
                            }
                        }
                    } else {
                        SokamiSegmentedColumn {
                            skills.forEachIndexed { idx, sk ->
                                SokamiSegmentedRow(
                                    index = idx,
                                    count = skills.size,
                                    headline = sk.name,
                                    supporting = sk.description.ifBlank { sk.sourcePath },
                                    leadingIcon = SokamiIcons.Sparkle,
                                    leadingBadgeShape = SokamiShapes.CookieBadge,
                                    leadingBadgeColor = semantic.accentAmberContainer,
                                    leadingTint = semantic.accentAmber,
                                    trailing = {
                                        Row(
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                                        ) {
                                            SokamiSwitch(
                                                checked = sk.enabled,
                                                onCheckedChange = { en ->
                                                    scope.launch {
                                                        callbacks.onToggleSkillEnabled(sk.id, en).onFailure { err ->
                                                            statusIsError = true
                                                            statusMsg = err.message
                                                        }
                                                    }
                                                },
                                            )
                                            SokamiIconButton(
                                                onClick = {
                                                    haptics.reject()
                                                    deletingSkill = sk
                                                },
                                                hapticClick = false,
                                                modifier = Modifier.size(36.dp),
                                            ) {
                                                Icon(SokamiIcons.Delete, contentDescription = stringResource(R.string.action_delete), tint = cs.error, modifier = Modifier.size(18.dp))
                                            }
                                        }
                                    },
                                    onClick = {
                                        editingSkill = sk
                                        showAddSkill = true
                                    },
                                )
                            }
                        }
                    }
                }
            }

            // MCP Servers Section
            item {
                Column {
                    SokamiSectionHeader(title = stringResource(R.string.eco_mcp_title))
                    if (mcpServers.isEmpty()) {
                        Surface(
                            shape = RoundedCornerShape(24.dp),
                            color = semantic.cardSurface,
                            border = BorderStroke(if (semantic.isDark) 1.dp else 0.5.dp, semantic.border),
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Column(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(20.dp),
                                horizontalAlignment = Alignment.CenterHorizontally,
                                verticalArrangement = Arrangement.spacedBy(12.dp),
                            ) {
                                SokamiShapeBadge(
                                    icon = SokamiIcons.Plug,
                                    shape = SokamiShapes.WebToolBadge,
                                    containerColor = semantic.accentSkyContainer,
                                    contentColor = semantic.accentSky,
                                    size = 48.dp,
                                    iconSize = 22.dp,
                                )
                                Text(
                                    stringResource(R.string.eco_mcp_empty),
                                    style = MaterialTheme.typography.bodyMedium,
                                    color = cs.onSurfaceVariant,
                                    textAlign = TextAlign.Center,
                                    modifier = Modifier.widthIn(max = 280.dp),
                                )
                                FlowRow(
                                    horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
                                    verticalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    SokamiTonalButton(
                                        onClick = { editingMcp = null; showAddMcp = true },
                                        contentPadding = PaddingValues(horizontal = 14.dp, vertical = 10.dp),
                                    ) {
                                        Icon(SokamiIcons.Add, contentDescription = null, modifier = Modifier.size(16.dp))
                                        Spacer(Modifier.width(5.dp))
                                        Text(stringResource(R.string.eco_mcp_add), maxLines = 1)
                                    }
                                    SokamiOutlinedButton(
                                        onClick = { showImportJson = true },
                                        contentPadding = PaddingValues(horizontal = 14.dp, vertical = 10.dp),
                                    ) {
                                        Icon(SokamiIcons.Code, contentDescription = null, modifier = Modifier.size(16.dp))
                                        Spacer(Modifier.width(5.dp))
                                        Text(stringResource(R.string.eco_mcp_import_json), maxLines = 1)
                                    }
                                }
                            }
                        }
                    } else {
                        val context = LocalContext.current
                        SokamiSegmentedColumn {
                            mcpServers.forEachIndexed { idx, srv ->
                                SokamiSegmentedRow(
                                    index = idx,
                                    count = mcpServers.size,
                                    headline = srv.name,
                                    supporting = "${srv.url} · ${stringResource(R.string.eco_mcp_synced, srv.discoveredTools.size)}",
                                    leadingIcon = SokamiIcons.Plug,
                                    leadingBadgeShape = SokamiShapes.WebToolBadge,
                                    leadingBadgeColor = semantic.accentSkyContainer,
                                    leadingTint = semantic.accentSky,
                                    trailing = {
                                        Row(
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(2.dp),
                                        ) {
                                            val isRefreshing = refreshingMcpId == srv.id
                                            SokamiIconButton(
                                                enabled = !isRefreshing,
                                                onClick = {
                                                    refreshingMcpId = srv.id
                                                    scope.launch {
                                                        try {
                                                            callbacks.onRefreshMcp(srv.id).fold(
                                                                onSuccess = { n ->
                                                                    haptics.confirm()
                                                                    statusIsError = false
                                                                    statusMsg = context.getString(R.string.eco_mcp_synced, n)
                                                                },
                                                                onFailure = {
                                                                    haptics.reject()
                                                                    statusIsError = true
                                                                    statusMsg = it.message ?: context.getString(R.string.err_generic_failed)
                                                                },
                                                            )
                                                        } finally {
                                                            refreshingMcpId = null
                                                        }
                                                    }
                                                },
                                                modifier = Modifier.size(38.dp),
                                            ) {
                                                if (isRefreshing) {
                                                    SokamiCircularWavyProgress(size = 16.dp, color = cs.primary)
                                                } else {
                                                    Icon(SokamiIcons.Refresh, contentDescription = stringResource(R.string.action_refresh), modifier = Modifier.size(18.dp))
                                                }
                                            }
                                            SokamiIconButton(
                                                onClick = {
                                                    haptics.reject()
                                                    deletingMcp = srv
                                                },
                                                hapticClick = false,
                                                modifier = Modifier.size(38.dp),
                                            ) {
                                                Icon(SokamiIcons.Delete, contentDescription = stringResource(R.string.action_delete), tint = cs.error, modifier = Modifier.size(18.dp))
                                            }
                                        }
                                    },
                                    onClick = {
                                        editingMcp = srv
                                        showAddMcp = true
                                    },
                                )
                            }
                        }
                    }
                }
            }
            }
            AnimatedVisibility(
                visible = fabExpanded && showQuickFab,
                enter = if (reducedMotion) EnterTransition.None else fadeIn(SokamiMotion.quickFloat()),
                exit = if (reducedMotion) ExitTransition.None else fadeOut(SokamiMotion.quickFloat()),
            ) {
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .background(cs.scrim.copy(alpha = 0.32f))
                        .clickable(
                            interactionSource = remember { MutableInteractionSource() },
                            indication = null,
                        ) { fabExpanded = false },
                )
            }
        }
    }

    if (showAddSkill) {
        val context = LocalContext.current
        val existingSkill = editingSkill
        val nameState = rememberTextFieldState(existingSkill?.name.orEmpty())
        val descState = rememberTextFieldState(existingSkill?.description.orEmpty())
        val bodyState = rememberTextFieldState(existingSkill?.body.orEmpty())
        val rawMdState = rememberTextFieldState()
        var importMdMode by remember { mutableStateOf(false) }
        var savingSkill by remember { mutableStateOf(false) }
        var skillError by remember { mutableStateOf<String?>(null) }
        val tplFiles = stringResource(R.string.eco_skill_tpl_files)
        val tplBrief = stringResource(R.string.eco_skill_tpl_brief)
        val tplReview = stringResource(R.string.eco_skill_tpl_review)
        SokamiModalBottomSheet(onDismissRequest = { if (!savingSkill) { showAddSkill = false; editingSkill = null } }) {
            Column(
                Modifier
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState())
                    .padding(horizontal = 20.dp, vertical = 10.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween) {
                    Text(
                        stringResource(if (existingSkill != null) R.string.eco_skill_edit_title else R.string.eco_skills_add),
                        style = MaterialTheme.typography.titleLarge,
                    )
                    if (existingSkill == null) {
                        SokamiToggleChip(
                            checked = importMdMode,
                            onCheckedChange = {
                                importMdMode = it
                                skillError = null
                            },
                            label = stringResource(R.string.eco_skill_import_md),
                        )
                    }
                }
                if (skillError != null) {
                    Text(skillError!!, style = MaterialTheme.typography.bodySmall, color = semantic.danger)
                }
                AnimatedContent(
                    targetState = importMdMode && existingSkill == null,
                    transitionSpec = {
                        if (reducedMotion) {
                            EnterTransition.None togetherWith ExitTransition.None
                        } else {
                            fadeIn(SokamiMotion.quickFloat()) togetherWith fadeOut(SokamiMotion.quickFloat())
                        }
                    },
                    label = "skillImportToggle",
                ) { isImportMd ->
                    if (isImportMd) {
                        Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                            SokamiTonalTextField(
                                state = rawMdState,
                                placeholder = stringResource(R.string.eco_skill_import_md_hint),
                                singleLine = false,
                                minHeight = 168.dp,
                                containerColor = semantic.cardSurface,
                            )
                            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End)) {
                                SokamiOutlinedButton(enabled = !savingSkill, onClick = { showAddSkill = false; editingSkill = null }) { Text(stringResource(R.string.action_cancel)) }
                                SokamiPrimaryButton(
                                    enabled = !savingSkill && rawMdState.text.isNotBlank(),
                                    onClick = {
                                        val parsed = parseSkillMarkdown(rawMdState.text.toString())
                                        savingSkill = true
                                        skillError = null
                                        scope.launch {
                                            try {
                                                callbacks.onSaveSkill(parsed.first, parsed.second, parsed.third).fold(
                                                    onSuccess = { showAddSkill = false; editingSkill = null },
                                                    onFailure = { skillError = it.message ?: context.getString(R.string.err_generic_failed) },
                                                )
                                            } finally {
                                                savingSkill = false
                                            }
                                        }
                                    },
                                ) {
                                    if (savingSkill) {
                                        SokamiCircularWavyProgress(size = 15.dp, color = cs.onPrimary)
                                        Spacer(Modifier.width(6.dp))
                                    }
                                    Text(stringResource(R.string.action_save))
                                }
                            }
                        }
                    } else {
                        Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                            if (existingSkill == null) {
                                Text(
                                    stringResource(R.string.eco_skill_templates_label),
                                    style = MaterialTheme.typography.labelMedium,
                                    color = cs.onSurfaceVariant,
                                )
                                FlowRow(
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                    verticalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    SokamiToggleChip(
                                        checked = nameState.text.toString() == "file-organizer",
                                        onCheckedChange = { checked ->
                                            if (checked) {
                                                nameState.setTextAndPlaceCursorAtEnd("file-organizer")
                                                descState.setTextAndPlaceCursorAtEnd(tplFiles)
                                                bodyState.setTextAndPlaceCursorAtEnd(
                                                    "Inspect the workspace with list_files before modifying anything. Group loose files by topic/date, summarize the proposed plan first, and preserve originals with undo-safe edits.",
                                                )
                                            }
                                        },
                                        label = tplFiles,
                                    )
                                    SokamiToggleChip(
                                        checked = nameState.text.toString() == "daily-briefing",
                                        onCheckedChange = { checked ->
                                            if (checked) {
                                                nameState.setTextAndPlaceCursorAtEnd("daily-briefing")
                                                descState.setTextAndPlaceCursorAtEnd(tplBrief)
                                                bodyState.setTextAndPlaceCursorAtEnd(
                                                    "Read device status and available notifications/calendar context, then output a concise bulleted briefing grouped by Urgent, Today, and Follow-ups with concrete next actions.",
                                                )
                                            }
                                        },
                                        label = tplBrief,
                                    )
                                    SokamiToggleChip(
                                        checked = nameState.text.toString() == "code-reviewer",
                                        onCheckedChange = { checked ->
                                            if (checked) {
                                                nameState.setTextAndPlaceCursorAtEnd("code-reviewer")
                                                descState.setTextAndPlaceCursorAtEnd(tplReview)
                                                bodyState.setTextAndPlaceCursorAtEnd(
                                                    "Review the referenced code or diff for correctness, edge cases, race conditions, and security issues. Lead with severity-ranked findings and exact minimal fixes.",
                                                )
                                            }
                                        },
                                        label = tplReview,
                                    )
                                }
                            }
                            SokamiTonalTextField(state = nameState, label = stringResource(R.string.eco_skill_name), leadingIcon = SokamiIcons.Sparkle, containerColor = semantic.cardSurface)
                            SokamiTonalTextField(state = descState, label = stringResource(R.string.eco_skill_desc), containerColor = semantic.cardSurface)
                            SokamiTonalTextField(
                                state = bodyState,
                                label = stringResource(R.string.eco_skill_body),
                                singleLine = false,
                                minHeight = 120.dp,
                                containerColor = semantic.cardSurface,
                            )
                            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End)) {
                                SokamiOutlinedButton(enabled = !savingSkill, onClick = { showAddSkill = false; editingSkill = null }) { Text(stringResource(R.string.action_cancel)) }
                                SokamiPrimaryButton(
                                    enabled = !savingSkill && nameState.text.isNotBlank() && bodyState.text.isNotBlank(),
                                    onClick = {
                                        savingSkill = true
                                        skillError = null
                                        scope.launch {
                                            try {
                                                val nextName = nameState.text.toString().trim()
                                                callbacks.onSaveSkill(nextName, descState.text.toString().trim(), bodyState.text.toString().trim()).fold(
                                                    onSuccess = {
                                                        if (existingSkill != null && !existingSkill.name.equals(nextName, ignoreCase = true)) {
                                                            callbacks.onDeleteSkill(existingSkill.id).onFailure { }
                                                        }
                                                        showAddSkill = false
                                                        editingSkill = null
                                                    },
                                                    onFailure = { skillError = it.message ?: context.getString(R.string.err_generic_failed) },
                                                )
                                            } finally {
                                                savingSkill = false
                                            }
                                        }
                                    },
                                ) {
                                    if (savingSkill) {
                                        SokamiCircularWavyProgress(size = 15.dp, color = cs.onPrimary)
                                        Spacer(Modifier.width(6.dp))
                                    }
                                    Text(stringResource(R.string.action_save))
                                }
                            }
                        }
                    }
                }
                Spacer(Modifier.height(10.dp))
            }
        }
    }

    if (showAddMcp) {
        val context = LocalContext.current
        val existingMcp = editingMcp
        val nameState = rememberTextFieldState(existingMcp?.name.orEmpty())
        val urlState = rememberTextFieldState(existingMcp?.url.orEmpty())
        val authState = rememberTextFieldState()
        var askBeforeCall by remember(existingMcp?.id) { mutableStateOf(existingMcp?.askBeforeCall ?: true) }
        var savingMcp by remember { mutableStateOf(false) }
        var mcpError by remember { mutableStateOf<String?>(null) }
        SokamiModalBottomSheet(onDismissRequest = { if (!savingMcp) { showAddMcp = false; editingMcp = null } }) {
            Column(
                Modifier
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState())
                    .padding(horizontal = 20.dp, vertical = 10.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Text(
                    stringResource(if (existingMcp != null) R.string.eco_mcp_edit_title else R.string.eco_mcp_add),
                    style = MaterialTheme.typography.titleLarge,
                )
                if (mcpError != null) {
                    Text(mcpError!!, style = MaterialTheme.typography.bodySmall, color = semantic.danger)
                }
                SokamiTonalTextField(
                    state = nameState,
                    label = stringResource(R.string.eco_mcp_name),
                    leadingIcon = SokamiIcons.Plug,
                    containerColor = semantic.cardSurface,
                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Next),
                )
                SokamiTonalTextField(
                    state = urlState,
                    label = stringResource(R.string.eco_mcp_url),
                    leadingIcon = SokamiIcons.Globe,
                    containerColor = semantic.cardSurface,
                    monospace = true,
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, imeAction = ImeAction.Next),
                )
                SokamiTonalSecureTextField(
                    state = authState,
                    label = stringResource(R.string.eco_mcp_auth),
                    placeholder = if (existingMcp != null) stringResource(R.string.eco_mcp_header_saved_hint) else null,
                    containerColor = semantic.cardSurface,
                    monospace = true,
                )
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween) {
                    Text(stringResource(R.string.eco_mcp_ask_before_call), style = MaterialTheme.typography.bodyMedium)
                    SokamiSwitch(checked = askBeforeCall, onCheckedChange = { askBeforeCall = it })
                }
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End)) {
                    SokamiOutlinedButton(enabled = !savingMcp, onClick = { showAddMcp = false; editingMcp = null }) { Text(stringResource(R.string.action_cancel)) }
                    SokamiPrimaryButton(
                        enabled = !savingMcp && nameState.text.isNotBlank() && urlState.text.isNotBlank(),
                        onClick = {
                            savingMcp = true
                            mcpError = null
                            scope.launch {
                                try {
                                    callbacks.onSaveMcp(
                                        nameState.text.toString().trim(),
                                        urlState.text.toString().trim(),
                                        authState.text.toString().trim().takeIf { it.isNotEmpty() },
                                        askBeforeCall,
                                    ).fold(
                                        onSuccess = {
                                            if (existingMcp != null && existingMcp.name != nameState.text.toString().trim()) {
                                                callbacks.onDeleteMcp(existingMcp.id).onFailure { }
                                            }
                                            showAddMcp = false
                                            editingMcp = null
                                        },
                                        onFailure = { mcpError = it.message ?: context.getString(R.string.err_generic_failed) },
                                    )
                                } finally {
                                    savingMcp = false
                                }
                            }
                        },
                    ) {
                        if (savingMcp) {
                            SokamiCircularWavyProgress(size = 15.dp, color = cs.onPrimary)
                            Spacer(Modifier.width(6.dp))
                        }
                        Text(stringResource(R.string.action_save))
                    }
                }
                Spacer(Modifier.height(10.dp))
            }
        }
    }

    deletingSkill?.let { target ->
        SokamiExpressiveDialog(
            onDismissRequest = { deletingSkill = null },
            title = stringResource(R.string.confirm_delete_title),
            body = stringResource(R.string.confirm_delete_body, target.name),
            icon = SokamiIcons.Delete,
            destructive = true,
            confirmLabel = stringResource(R.string.action_delete),
            dismissLabel = stringResource(R.string.action_cancel),
            onConfirm = {
                deletingSkill = null
                scope.launch {
                    callbacks.onDeleteSkill(target.id).onFailure { err ->
                        statusIsError = true
                        statusMsg = err.message
                    }
                }
            },
        )
    }

    deletingMcp?.let { target ->
        SokamiExpressiveDialog(
            onDismissRequest = { deletingMcp = null },
            title = stringResource(R.string.confirm_delete_title),
            body = stringResource(R.string.confirm_delete_body, target.name),
            icon = SokamiIcons.Delete,
            destructive = true,
            confirmLabel = stringResource(R.string.action_delete),
            dismissLabel = stringResource(R.string.action_cancel),
            onConfirm = {
                deletingMcp = null
                scope.launch {
                    callbacks.onDeleteMcp(target.id).onFailure { err ->
                        statusIsError = true
                        statusMsg = err.message
                    }
                }
            },
        )
    }

    if (showImportJson) {
        val context = LocalContext.current
        val jsonState = rememberTextFieldState()
        var importing by remember { mutableStateOf(false) }
        var importError by remember { mutableStateOf<String?>(null) }
        SokamiModalBottomSheet(onDismissRequest = { if (!importing) showImportJson = false }) {
            Column(
                Modifier
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState())
                    .padding(horizontal = 20.dp, vertical = 10.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Text(stringResource(R.string.eco_mcp_import_json), style = MaterialTheme.typography.titleLarge)
                if (importError != null) {
                    Text(importError!!, style = MaterialTheme.typography.bodySmall, color = semantic.danger)
                }
                SokamiTonalTextField(
                    state = jsonState,
                    placeholder = stringResource(R.string.eco_mcp_import_hint),
                    singleLine = false,
                    minHeight = 160.dp,
                    containerColor = semantic.cardSurface,
                    monospace = true,
                )
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End)) {
                    SokamiOutlinedButton(enabled = !importing, onClick = { showImportJson = false }) { Text(stringResource(R.string.action_cancel)) }
                    SokamiPrimaryButton(
                        enabled = !importing && jsonState.text.isNotBlank(),
                        onClick = {
                            importing = true
                            importError = null
                            scope.launch {
                                try {
                                    callbacks.onImportMcpJson(jsonState.text.toString()).fold(
                                        onSuccess = { n ->
                                            haptics.confirm()
                                            statusIsError = false
                                            statusMsg = context.getString(R.string.eco_mcp_imported_fmt, n)
                                            showImportJson = false
                                        },
                                        onFailure = {
                                            haptics.reject()
                                            importError = it.message ?: context.getString(R.string.err_generic_failed)
                                        },
                                    )
                                } finally {
                                    importing = false
                                }
                            }
                        },
                    ) {
                        if (importing) {
                            SokamiCircularWavyProgress(size = 15.dp, color = cs.onPrimary)
                            Spacer(Modifier.width(6.dp))
                        }
                        Text(stringResource(R.string.action_add))
                    }
                }
                Spacer(Modifier.height(10.dp))
            }
        }
    }
}

private fun parseSkillMarkdown(raw: String): Triple<String, String, String> {
    val trimmed = raw.trim()
    var name = ""
    var desc = ""
    var body = trimmed
    if (trimmed.startsWith("---")) {
        val endIdx = trimmed.indexOf("\n---", startIndex = 3)
        if (endIdx > 3) {
            val header = trimmed.substring(3, endIdx)
            header.lines().forEach { line ->
                val colon = line.indexOf(':')
                if (colon > 0) {
                    val key = line.substring(0, colon).trim().lowercase()
                    val value = line.substring(colon + 1).trim().trim('"', '\'')
                    if (key == "name") name = value
                    if (key == "description") desc = value
                }
            }
            body = trimmed.substring(endIdx + 4).trim()
        }
    }
    if (name.isBlank()) {
        val heading = body.lines().firstOrNull { it.trimStart().startsWith("#") }?.trimStart('#', ' ')?.trim().orEmpty()
        name = heading.ifBlank { "custom-skill" }
            .lowercase()
            .replace(Regex("[^a-z0-9\\u4e00-\\u9fa5_-]+"), "-")
            .trim('-')
            .ifBlank { "custom-skill" }
    }
    return Triple(name, desc, body.ifBlank { trimmed })
}
