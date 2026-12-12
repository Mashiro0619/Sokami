package com.mashiro.sokami.ui.settings

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.snap
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.clearText
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.foundation.text.input.setTextAndPlaceCursorAtEnd
import androidx.compose.material3.Icon
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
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
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.mashiro.sokami.core.AuthFailureReason
import com.mashiro.sokami.core.ConnectionPhase
import com.mashiro.sokami.core.RemoteConnectionSnapshot
import com.mashiro.sokami.core.UrlSecurity
import com.mashiro.sokami.ui.R
import com.mashiro.sokami.ui.kit.SokamiCircularWavyProgress
import com.mashiro.sokami.ui.kit.SokamiConnectedButtonGroup
import com.mashiro.sokami.ui.kit.SokamiExpressiveDialog
import com.mashiro.sokami.ui.kit.SokamiExpressiveSnackbarHost
import com.mashiro.sokami.ui.kit.SokamiIcons
import com.mashiro.sokami.ui.kit.SokamiOutlinedButton
import com.mashiro.sokami.ui.kit.SokamiPrimaryButton
import com.mashiro.sokami.ui.kit.SokamiSegmentOption
import com.mashiro.sokami.ui.kit.SokamiShapeBadge
import com.mashiro.sokami.ui.kit.SokamiShapes
import com.mashiro.sokami.ui.kit.SokamiStatusPill
import com.mashiro.sokami.ui.kit.SokamiTonalButton
import com.mashiro.sokami.ui.kit.SokamiTonalSecureTextField
import com.mashiro.sokami.ui.kit.SokamiTonalTextField
import com.mashiro.sokami.ui.markdown.copyToClipboard
import com.mashiro.sokami.ui.theme.LocalReducedMotion
import com.mashiro.sokami.ui.theme.LocalSokamiColors
import com.mashiro.sokami.ui.theme.LocalSokamiHaptics
import com.mashiro.sokami.ui.theme.SokamiMonoFontFamily
import com.mashiro.sokami.ui.theme.SokamiMotion
import com.mashiro.sokami.ui.theme.tabularNums
import kotlinx.coroutines.launch

private enum class RemoteAuthTab { PAIR_CODE, BEARER_TOKEN }

/**
 * Remote Host Settings Subpage (Android 16 MD3E):
 * - Elevated connection hero card with `Gem` shape badge & live `SokamiStatusPill`
 * - Prominent 1-tap `Scan Desktop QR` CTA
 * - Sculpted card holding borderless tonal fields (zero wireframe clutter!)
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun RemoteSettingsPane(
    initialRemoteUrl: String,
    prefilledQrOrigin: String?,
    prefilledQrCode: String?,
    onConsumedQrPrefill: () -> Unit,
    defaultDeviceName: String,
    snapshot: RemoteConnectionSnapshot,
    showBack: Boolean,
    onBack: () -> Unit,
    callbacks: ExpressiveSettingsCallbacks,
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current
    val haptics = LocalSokamiHaptics.current
    val reducedMotion = LocalReducedMotion.current
    val scope = rememberCoroutineScope()
    val snackbarHostState = remember { SnackbarHostState() }

    var authTab by remember { mutableStateOf(RemoteAuthTab.PAIR_CODE) }
    val urlState = rememberTextFieldState(initialRemoteUrl)
    val codeState = rememberTextFieldState()
    val tokenState = rememberTextFieldState()
    val deviceState = rememberTextFieldState(defaultDeviceName)
    val credentialFocus = remember { FocusRequester() }
    val deviceFocus = remember { FocusRequester() }

    var checkingHealth by remember { mutableStateOf(false) }
    var connecting by remember { mutableStateOf(false) }
    val busy = checkingHealth || connecting
    var statusMsg by remember { mutableStateOf<String?>(null) }
    var errorMsg by remember { mutableStateOf<String?>(null) }
    var codeErr by remember { mutableStateOf(false) }
    var tokenErr by remember { mutableStateOf(false) }
    var pendingCleartextAction by remember { mutableStateOf<(() -> Unit)?>(null) }
    var showDisconnectConfirm by remember { mutableStateOf(false) }
    var manualFormExpanded by remember { mutableStateOf(snapshot.phase != ConnectionPhase.CONNECTED) }

    LaunchedEffect(codeState.text) { if (codeState.text.isNotBlank()) codeErr = false }
    LaunchedEffect(tokenState.text) { if (tokenState.text.isNotBlank()) tokenErr = false }

    // Clear transient "pairing succeeded, connecting…" feedback & collapse manual form once CONNECTED.
    LaunchedEffect(snapshot.phase) {
        if (snapshot.phase == ConnectionPhase.CONNECTED) {
            statusMsg = null
            errorMsg = null
            manualFormExpanded = false
        }
    }

    LaunchedEffect(prefilledQrOrigin, prefilledQrCode) {
        if (!prefilledQrOrigin.isNullOrBlank() && !prefilledQrCode.isNullOrBlank()) {
            urlState.setTextAndPlaceCursorAtEnd(prefilledQrOrigin)
            codeState.setTextAndPlaceCursorAtEnd(prefilledQrCode)
            authTab = RemoteAuthTab.PAIR_CODE
            manualFormExpanded = true
            onConsumedQrPrefill()
            if (!UrlSecurity.isPublicCleartextHttp(prefilledQrOrigin)) {
                connecting = true
                errorMsg = null
                statusMsg = null
                try {
                    callbacks.onPairRemote(prefilledQrOrigin, prefilledQrCode, deviceState.text.toString().trim()).fold(
                        onSuccess = {
                            codeState.clearText()
                            statusMsg = it
                        },
                        onFailure = { errorMsg = it.message },
                    )
                } finally {
                    connecting = false
                }
            }
        }
    }

    val currentUrl = urlState.text.toString().trim()
    val isCleartextWarning = remember(currentUrl) { UrlSecurity.isPublicCleartextHttp(currentUrl) }
    val connectedLabel = stringResource(R.string.conn_connected)

    fun triggerConnect() {
        if (busy || currentUrl.isBlank()) return
        if (authTab == RemoteAuthTab.PAIR_CODE && codeState.text.toString().trim().isEmpty()) {
            haptics.reject()
            codeErr = true
            return
        }
        if (authTab == RemoteAuthTab.BEARER_TOKEN && tokenState.text.toString().trim().isEmpty()) {
            haptics.reject()
            tokenErr = true
            return
        }
        val runConnect: () -> Unit = {
            scope.launch {
                connecting = true; errorMsg = null; statusMsg = null
                try {
                    val dev = deviceState.text.toString().trim().ifEmpty { defaultDeviceName }
                    if (authTab == RemoteAuthTab.PAIR_CODE) {
                        callbacks.onPairRemote(currentUrl, codeState.text.toString().trim(), dev).fold(
                            onSuccess = {
                                haptics.confirm()
                                codeState.clearText()
                                statusMsg = it
                            },
                            onFailure = {
                                haptics.reject()
                                errorMsg = it.message
                            },
                        )
                    } else {
                        callbacks.onConnectToken(currentUrl, tokenState.text.toString().trim(), dev).fold(
                            onSuccess = {
                                haptics.confirm()
                                tokenState.clearText()
                                statusMsg = connectedLabel
                            },
                            onFailure = {
                                haptics.reject()
                                errorMsg = it.message
                            },
                        )
                    }
                } finally {
                    connecting = false
                }
            }
        }
        if (isCleartextWarning) pendingCleartextAction = runConnect else runConnect()
    }

    fun triggerHealthCheck(targetUrl: String, showInSnackbar: Boolean = false) {
        if (busy || targetUrl.isBlank()) return
        scope.launch {
            checkingHealth = true; errorMsg = null; statusMsg = null
            try {
                val res = callbacks.onCheckHealth(targetUrl)
                if (res.isSuccess) {
                    haptics.confirm()
                    val msg = context.getString(R.string.remote_health_ok, res.getOrThrow())
                    if (showInSnackbar) snackbarHostState.showSnackbar(msg) else statusMsg = msg
                } else {
                    haptics.reject()
                    val msg = res.exceptionOrNull()?.message ?: context.getString(R.string.err_generic_failed)
                    if (showInSnackbar) snackbarHostState.showSnackbar(msg) else errorMsg = msg
                }
            } finally {
                checkingHealth = false
            }
        }
    }

    SettingsExpressiveScaffold(
        title = stringResource(R.string.settings_tab_remote),
        showBack = showBack,
        onBack = onBack,
        snackbarHost = { SokamiExpressiveSnackbarHost(snackbarHostState) },
        modifier = modifier,
    ) { innerPadding ->
        LazyColumn(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding)
                .imePadding(),
            contentPadding = PaddingValues(horizontal = 16.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            // Connection Status Hero Card
            item {
                val (phaseFg, phaseBg) = when (snapshot.phase) {
                    ConnectionPhase.CONNECTED -> semantic.success to semantic.successContainer
                    ConnectionPhase.CONNECTING, ConnectionPhase.RECONNECTING -> semantic.warning to semantic.warningBg
                    ConnectionPhase.DISCONNECTED -> cs.onSurfaceVariant to semantic.inputSurface
                }
                val phaseLabel = when (snapshot.phase) {
                    ConnectionPhase.CONNECTED -> stringResource(R.string.conn_connected)
                    ConnectionPhase.CONNECTING -> stringResource(R.string.conn_connecting)
                    ConnectionPhase.RECONNECTING -> stringResource(R.string.conn_reconnecting, snapshot.retryInSeconds)
                    ConnectionPhase.DISCONNECTED -> stringResource(R.string.conn_disconnected)
                }
                Surface(
                    shape = RoundedCornerShape(24.dp),
                    color = semantic.cardSurface,
                    border = BorderStroke(if (semantic.isDark) 1.dp else 0.5.dp, semantic.border),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Column(modifier = Modifier.padding(18.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            SokamiShapeBadge(
                                icon = SokamiIcons.Desktop,
                                shape = SokamiShapes.RemoteBadge,
                                containerColor = phaseBg,
                                contentColor = phaseFg,
                                size = 44.dp,
                                iconSize = 20.dp,
                            )
                            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    Text(
                                        text = if (snapshot.phase == ConnectionPhase.DISCONNECTED && snapshot.serverOrigin.isNullOrBlank()) {
                                            stringResource(R.string.remote_hero_disconnected_title)
                                        } else {
                                            snapshot.serverOrigin ?: stringResource(R.string.settings_tab_remote)
                                        },
                                        style = MaterialTheme.typography.titleSmall,
                                        fontWeight = FontWeight.SemiBold,
                                        color = cs.onSurface,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                        modifier = Modifier.weight(1f),
                                    )
                                    SokamiStatusPill(
                                        label = phaseLabel,
                                        accentColor = phaseFg,
                                        containerColor = phaseBg,
                                        showDot = true,
                                    )
                                }
                                if (snapshot.phase == ConnectionPhase.DISCONNECTED && snapshot.serverOrigin.isNullOrBlank()) {
                                    Text(
                                        text = stringResource(R.string.remote_hero_disconnected_sub),
                                        style = MaterialTheme.typography.bodySmall,
                                        color = cs.onSurfaceVariant,
                                    )
                                } else {
                                    snapshot.hostVersion?.let { v ->
                                        Text(
                                            text = stringResource(R.string.conn_host_version, v),
                                            style = MaterialTheme.typography.labelSmall.tabularNums().copy(fontFamily = SokamiMonoFontFamily),
                                            color = cs.onSurfaceVariant,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                    }
                                }
                            }
                        }

                        snapshot.authFailure?.let { af ->
                            val msg = when (af) {
                                AuthFailureReason.REVOKED -> stringResource(R.string.conn_error_revoked)
                                AuthFailureReason.UNAUTHORIZED -> stringResource(R.string.conn_error_unauthorized)
                                AuthFailureReason.ORIGIN -> stringResource(R.string.conn_error_origin)
                                AuthFailureReason.VERSION_MISMATCH -> stringResource(R.string.conn_error_version_mismatch)
                            }
                            Surface(
                                shape = RoundedCornerShape(12.dp),
                                color = semantic.dangerBg,
                                modifier = Modifier.fillMaxWidth(),
                            ) {
                                Row(
                                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    Icon(SokamiIcons.Warning, contentDescription = null, tint = semantic.danger, modifier = Modifier.size(15.dp))
                                    Text(msg, style = MaterialTheme.typography.bodySmall, color = semantic.danger)
                                }
                            }
                        }

                        if (snapshot.phase != ConnectionPhase.DISCONNECTED || !snapshot.serverOrigin.isNullOrBlank()) {
                            FlowRow(
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                                verticalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                SokamiTonalButton(
                                    enabled = !busy,
                                    onClick = callbacks.onReconnectRemote,
                                    contentPadding = PaddingValues(horizontal = 14.dp, vertical = 10.dp),
                                ) {
                                    Icon(SokamiIcons.Refresh, contentDescription = null, modifier = Modifier.size(16.dp))
                                    Spacer(Modifier.width(6.dp))
                                    Text(stringResource(R.string.conn_reconnect_now), maxLines = 1)
                                }
                                snapshot.serverOrigin?.takeIf { it.isNotBlank() }?.let { origin ->
                                    SokamiOutlinedButton(
                                        enabled = !busy,
                                        onClick = { triggerHealthCheck(origin, showInSnackbar = true) },
                                        contentPadding = PaddingValues(horizontal = 14.dp, vertical = 10.dp),
                                    ) {
                                        if (checkingHealth) {
                                            SokamiCircularWavyProgress(size = 14.dp, color = LocalContentColor.current)
                                            Spacer(Modifier.width(6.dp))
                                        }
                                        Text(stringResource(R.string.remote_test_health), maxLines = 1)
                                    }
                                    SokamiOutlinedButton(
                                        enabled = !busy,
                                        hapticOnClick = false,
                                        onClick = {
                                            val ok = copyToClipboard(context, "sokami_remote_url", origin)
                                            if (ok) {
                                                haptics.confirm()
                                                scope.launch { snackbarHostState.showSnackbar(context.getString(R.string.remote_url_copied)) }
                                            } else {
                                                haptics.reject()
                                            }
                                        },
                                        contentPadding = PaddingValues(horizontal = 14.dp, vertical = 10.dp),
                                    ) {
                                        Icon(SokamiIcons.Copy, contentDescription = null, modifier = Modifier.size(15.dp))
                                        Spacer(Modifier.width(5.dp))
                                        Text(stringResource(R.string.action_copy), maxLines = 1)
                                    }
                                }
                                SokamiOutlinedButton(
                                    enabled = !busy,
                                    onClick = { showDisconnectConfirm = true },
                                    contentPadding = PaddingValues(horizontal = 14.dp, vertical = 10.dp),
                                ) {
                                    Text(stringResource(R.string.conn_forget_token), color = cs.error, maxLines = 1)
                                }
                            }
                        }
                    }
                }
            }

            // 1-Tap QR Scan Hero CTA
            item {
                SokamiPrimaryButton(
                    onClick = callbacks.onOpenQrScanner,
                    modifier = Modifier.fillMaxWidth(),
                    contentPadding = PaddingValues(vertical = 15.dp),
                ) {
                    Icon(SokamiIcons.QrCode, contentDescription = null, modifier = Modifier.size(18.dp))
                    Spacer(Modifier.width(8.dp))
                    Text(stringResource(R.string.remote_scan_qr))
                }
            }

            // Sculpted Pairing Form Card (collapsed behind expandable toggle when already CONNECTED)
            item {
                val isConnected = snapshot.phase == ConnectionPhase.CONNECTED
                Surface(
                    shape = RoundedCornerShape(24.dp),
                    color = semantic.cardSurface,
                    border = BorderStroke(if (semantic.isDark) 1.dp else 0.5.dp, semantic.border),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Column(
                        modifier = Modifier.padding(18.dp),
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        if (isConnected) {
                            val toggleChevronDeg by animateFloatAsState(
                                targetValue = if (manualFormExpanded) 180f else 0f,
                                animationSpec = if (reducedMotion) snap() else SokamiMotion.snapSpatial(),
                                label = "manualPairingChevron",
                            )
                            val toggleStateDesc = stringResource(
                                if (manualFormExpanded) R.string.state_expanded else R.string.state_collapsed,
                            )
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .heightIn(min = 48.dp)
                                    .clickable {
                                        haptics.click()
                                        manualFormExpanded = !manualFormExpanded
                                    }
                                    .semantics { stateDescription = toggleStateDesc },
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.SpaceBetween,
                            ) {
                                Text(
                                    text = stringResource(R.string.remote_manual_pairing_toggle),
                                    style = MaterialTheme.typography.titleSmall,
                                    color = cs.onSurface,
                                )
                                Icon(
                                    imageVector = SokamiIcons.ChevronDown,
                                    contentDescription = null,
                                    tint = cs.onSurfaceVariant,
                                    modifier = Modifier
                                        .size(18.dp)
                                        .graphicsLayer { rotationZ = toggleChevronDeg },
                                )
                            }
                        }

                        AnimatedVisibility(
                            visible = !isConnected || manualFormExpanded,
                            enter = if (reducedMotion) EnterTransition.None else expandVertically() + fadeIn(SokamiMotion.quickFloat()),
                            exit = if (reducedMotion) ExitTransition.None else shrinkVertically() + fadeOut(SokamiMotion.quickFloat()),
                        ) {
                            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                                SokamiConnectedButtonGroup(
                                    options = listOf(
                                        SokamiSegmentOption(RemoteAuthTab.PAIR_CODE, stringResource(R.string.remote_mode_pair)),
                                        SokamiSegmentOption(RemoteAuthTab.BEARER_TOKEN, stringResource(R.string.remote_mode_token)),
                                    ),
                                    selected = authTab,
                                    onSelect = {
                                        authTab = it
                                        codeErr = false
                                        tokenErr = false
                                    },
                                    onCardSurface = true,
                                    modifier = Modifier.fillMaxWidth(),
                                )

                                SokamiTonalTextField(
                                    state = urlState,
                                    label = stringResource(R.string.remote_url_label),
                                    placeholder = stringResource(R.string.remote_url_hint),
                                    leadingIcon = SokamiIcons.Globe,
                                    monospace = true,
                                    keyboardOptions = KeyboardOptions(
                                        keyboardType = KeyboardType.Uri,
                                        imeAction = ImeAction.Next,
                                    ),
                                    onKeyboardAction = {
                                        try {
                                            credentialFocus.requestFocus()
                                        } catch (_: Throwable) {
                                        }
                                    },
                                )

                                if (isCleartextWarning) {
                                    Surface(
                                        shape = RoundedCornerShape(14.dp),
                                        color = semantic.warningBg,
                                        modifier = Modifier.fillMaxWidth(),
                                    ) {
                                        Text(
                                            text = stringResource(R.string.remote_cleartext_warning),
                                            style = MaterialTheme.typography.bodySmall,
                                            color = semantic.warning,
                                            modifier = Modifier.padding(12.dp),
                                        )
                                    }
                                }

                                if (authTab == RemoteAuthTab.PAIR_CODE) {
                                    SokamiTonalTextField(
                                        state = codeState,
                                        label = stringResource(R.string.remote_code_label),
                                        placeholder = stringResource(R.string.remote_code_hint),
                                        leadingIcon = SokamiIcons.Key,
                                        monospace = true,
                                        errorText = if (codeErr) stringResource(R.string.remote_err_code_required) else null,
                                        focusRequester = credentialFocus,
                                        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Next),
                                        onKeyboardAction = {
                                            try {
                                                deviceFocus.requestFocus()
                                            } catch (_: Throwable) {
                                            }
                                        },
                                    )
                                } else {
                                    SokamiTonalSecureTextField(
                                        state = tokenState,
                                        label = stringResource(R.string.remote_token_label),
                                        placeholder = stringResource(R.string.remote_token_hint),
                                        monospace = true,
                                        errorText = if (tokenErr) stringResource(R.string.remote_err_token_required) else null,
                                        focusRequester = credentialFocus,
                                        keyboardOptions = KeyboardOptions(
                                            keyboardType = KeyboardType.Password,
                                            imeAction = ImeAction.Next,
                                        ),
                                        onKeyboardAction = {
                                            try {
                                                deviceFocus.requestFocus()
                                            } catch (_: Throwable) {
                                            }
                                        },
                                    )
                                }

                                SokamiTonalTextField(
                                    state = deviceState,
                                    label = stringResource(R.string.remote_device_label),
                                    leadingIcon = SokamiIcons.Phone,
                                    focusRequester = deviceFocus,
                                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
                                    onKeyboardAction = { triggerConnect() },
                                )

                                statusMsg?.let { msg ->
                                    Surface(
                                        shape = RoundedCornerShape(12.dp),
                                        color = semantic.successContainer,
                                        modifier = Modifier.fillMaxWidth(),
                                    ) {
                                        Row(
                                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 9.dp),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                                        ) {
                                            Icon(SokamiIcons.Check, contentDescription = null, tint = semantic.success, modifier = Modifier.size(15.dp))
                                            Text(msg, style = MaterialTheme.typography.labelMedium, color = semantic.success)
                                        }
                                    }
                                }
                                errorMsg?.let { msg ->
                                    Surface(
                                        shape = RoundedCornerShape(12.dp),
                                        color = semantic.dangerBg,
                                        modifier = Modifier.fillMaxWidth(),
                                    ) {
                                        Row(
                                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 9.dp),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                                        ) {
                                            Icon(SokamiIcons.Warning, contentDescription = null, tint = semantic.danger, modifier = Modifier.size(15.dp))
                                            Text(msg, style = MaterialTheme.typography.bodySmall, color = semantic.danger)
                                        }
                                    }
                                }

                                Row(horizontalArrangement = Arrangement.spacedBy(10.dp), modifier = Modifier.fillMaxWidth()) {
                                    SokamiOutlinedButton(
                                        enabled = !busy && currentUrl.isNotBlank(),
                                        onClick = { triggerHealthCheck(currentUrl) },
                                        modifier = Modifier.weight(1f),
                                        contentPadding = PaddingValues(horizontal = 12.dp, vertical = 13.dp),
                                    ) {
                                        if (checkingHealth) {
                                            SokamiCircularWavyProgress(size = 15.dp, color = LocalContentColor.current)
                                            Spacer(Modifier.width(6.dp))
                                        }
                                        Text(
                                            text = stringResource(R.string.remote_test_health),
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                    }

                                    SokamiPrimaryButton(
                                        enabled = !busy && currentUrl.isNotBlank(),
                                        hapticOnClick = false,
                                        onClick = { triggerConnect() },
                                        modifier = Modifier.weight(1f),
                                        contentPadding = PaddingValues(horizontal = 12.dp, vertical = 13.dp),
                                    ) {
                                        if (connecting) {
                                            SokamiCircularWavyProgress(size = 15.dp, color = cs.onPrimary)
                                            Spacer(Modifier.width(6.dp))
                                        }
                                        Text(
                                            text = stringResource(
                                                if (authTab == RemoteAuthTab.PAIR_CODE) R.string.remote_pair_btn else R.string.remote_connect_token_btn,
                                            ),
                                            maxLines = 1,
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

    if (showDisconnectConfirm) {
        SokamiExpressiveDialog(
            onDismissRequest = { showDisconnectConfirm = false },
            title = stringResource(R.string.remote_disconnect_title),
            body = stringResource(R.string.remote_disconnect_body),
            icon = SokamiIcons.Warning,
            destructive = true,
            confirmLabel = stringResource(R.string.conn_forget_token),
            dismissLabel = stringResource(R.string.action_cancel),
            onConfirm = {
                showDisconnectConfirm = false
                callbacks.onDisconnectRemote(true)
            },
        )
    }

    pendingCleartextAction?.let { proceed ->
        SokamiExpressiveDialog(
            onDismissRequest = { pendingCleartextAction = null },
            title = stringResource(R.string.remote_cleartext_confirm_title),
            body = stringResource(R.string.remote_cleartext_confirm_body, currentUrl),
            icon = SokamiIcons.Warning,
            destructive = true,
            confirmLabel = stringResource(R.string.remote_cleartext_confirm_btn),
            dismissLabel = stringResource(R.string.action_cancel),
            onConfirm = {
                pendingCleartextAction = null
                proceed()
            },
        )
    }
}
