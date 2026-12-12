package com.mashiro.sokami

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.Settings
import com.mashiro.sokami.core.AppLocaleMode
import com.mashiro.sokami.core.BackendKind
import com.mashiro.sokami.localagent.DiscoveredModel
import com.mashiro.sokami.remote.PairErrorKind
import com.mashiro.sokami.remote.PairOutcome
import com.mashiro.sokami.ui.R as UiR
import com.mashiro.sokami.ui.settings.DiscoveredModelUi
import com.mashiro.sokami.ui.settings.ExpressiveSettingsCallbacks
import com.mashiro.sokami.ui.settings.ProviderDiagStepUi
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/** Assembles [ExpressiveSettingsCallbacks] binding `:ui` settings screens to [AppContainer] + host launchers. */
internal object SettingsActionDispatcher {
    fun build(
        appContext: Context,
        container: AppContainer,
        onOpenQrScanner: () -> Unit,
        onToggleScan: (Boolean) -> Unit,
        onPickSafFolder: () -> Unit,
        onRequestPostNotifications: () -> Unit,
        onLaunchSystemIntent: (Intent) -> Unit,
        onSyncPlatformLocale: (AppLocaleMode) -> Unit,
    ): ExpressiveSettingsCallbacks = ExpressiveSettingsCallbacks(
        onCheckHealth = { url -> container.remoteBackend.checkHealth(url) },
        onPairRemote = { origin, code, devName ->
            when (val outcome = container.remoteBackend.pairAndConnect(origin, code, devName)) {
                is PairOutcome.Ok -> {
                    container.updatePreferences(container.preferences.value.copy(activeBackend = BackendKind.REMOTE))
                    Result.success("${appContext.getString(UiR.string.remote_paired_connecting)} (${outcome.data.deviceName})")
                }
                is PairOutcome.Err -> {
                    val msg = when (outcome.kind) {
                        PairErrorKind.INVALID_URL -> appContext.getString(UiR.string.remote_err_invalid_url)
                        PairErrorKind.INVALID_CODE -> appContext.getString(UiR.string.remote_err_code_rejected)
                        PairErrorKind.INVALID_DEVICE -> appContext.getString(UiR.string.remote_err_invalid_device)
                        PairErrorKind.RATE_LIMITED -> appContext.getString(UiR.string.remote_err_rate_limited, outcome.retryAfterSeconds ?: 60)
                        PairErrorKind.ORIGIN -> appContext.getString(UiR.string.conn_error_origin)
                        PairErrorKind.NETWORK -> outcome.message.ifBlank { appContext.getString(UiR.string.err_unreachable) }
                    }
                    Result.failure(RuntimeException(msg))
                }
            }
        },
        onConnectToken = { origin, token, devName ->
            withContext(Dispatchers.IO) {
                container.remoteBackend.connectWithToken(origin, token, devName)
            }.also { r ->
                if (r.isSuccess) {
                    container.updatePreferences(container.preferences.value.copy(activeBackend = BackendKind.REMOTE))
                }
            }
        },
        onReconnectRemote = { container.remoteBackend.reconnectNow() },
        onDisconnectRemote = { clear -> container.remoteBackend.disconnect(clear) },
        onOpenQrScanner = onOpenQrScanner,
        onSaveProvider = { id, name, proto, url, fullUrl, auth, key, clearKey, headers ->
            withContext(Dispatchers.IO) {
                container.localBackend.saveProvider(
                    id = id,
                    name = name,
                    protocol = proto,
                    baseUrl = url,
                    fullUrl = fullUrl,
                    authMode = auth,
                    newApiKey = key,
                    clearApiKey = clearKey,
                    customHeaders = headers,
                )
            }
        },
        onDeleteProvider = { id ->
            withContext(Dispatchers.IO) { runCatching { container.localBackend.deleteProvider(id) } }
        },
        onTestProvider = { id -> container.localBackend.testProviderConnection(id) },
        onTestModel = { pid, mid -> container.localBackend.testModelConnection(pid, mid) },
        onFetchProviderModels = { id ->
            container.localBackend.fetchProviderModels(id).map { list ->
                list.map { m ->
                    DiscoveredModelUi(
                        modelId = m.modelId,
                        displayName = m.displayName,
                        contextWindow = m.contextWindow,
                        maxOutputTokens = m.maxOutputTokens,
                        reasoningLevels = m.reasoningLevels,
                    )
                }
            }
        },
        onAddDiscoveredModels = { pid, selected ->
            withContext(Dispatchers.IO) {
                container.localBackend.addModelsBulk(
                    pid,
                    selected.map { m ->
                        DiscoveredModel(
                            modelId = m.modelId,
                            displayName = m.displayName,
                            contextWindow = m.contextWindow,
                            maxOutputTokens = m.maxOutputTokens,
                            reasoningLevels = m.reasoningLevels,
                        )
                    },
                )
            }
        },
        onDiagnoseProvider = { id ->
            container.localBackend.runProviderDiagnostics(id).fold(
                onSuccess = { rpt ->
                    listOf(
                        ProviderDiagStepUi(appContext.getString(UiR.string.models_diag_connection), rpt.connection.passed, rpt.connection.detail, rpt.connection.latencyMs),
                        ProviderDiagStepUi(appContext.getString(UiR.string.models_diag_streaming), rpt.streaming.passed, rpt.streaming.detail, rpt.streaming.latencyMs),
                        ProviderDiagStepUi(appContext.getString(UiR.string.models_diag_tool_calling), rpt.toolCalling.passed, rpt.toolCalling.detail, rpt.toolCalling.latencyMs),
                    )
                },
                onFailure = { e ->
                    listOf(
                        ProviderDiagStepUi(
                            appContext.getString(UiR.string.models_diag_generic),
                            false,
                            e.message ?: appContext.getString(UiR.string.err_generic_failed),
                            0L,
                        ),
                    )
                },
            )
        },
        onSaveModel = { id, pid, mid, name, ctx, maxOut, reasoning, protoOv, baseUrlOv, fullUrlOv, authOv ->
            withContext(Dispatchers.IO) {
                container.localBackend.saveModel(
                    id = id,
                    providerId = pid,
                    modelId = mid,
                    name = name,
                    contextWindow = ctx,
                    maxOutputTokens = maxOut,
                    reasoningLevels = reasoning,
                    protocolOverride = protoOv,
                    baseUrlOverride = baseUrlOv,
                    fullUrlOverride = fullUrlOv,
                    authModeOverride = authOv,
                ).map { }
            }
        },
        onDeleteModel = { id ->
            withContext(Dispatchers.IO) { runCatching { container.localBackend.deleteModel(id) } }
        },
        onRefreshCapabilities = { container.refreshCapabilities() },
        onPickSafFolder = onPickSafFolder,
        onOpenAccessibilitySettings = { onLaunchSystemIntent(container.capabilityManager.accessibilitySettingsIntent()) },
        onOpenNotificationSettings = { onLaunchSystemIntent(container.capabilityManager.notificationListenerSettingsIntent()) },
        onRequestPostNotifications = onRequestPostNotifications,
        onRequestShizukuPermission = { container.requestShizukuPermission() },
        onConnectShizuku = { withContext(Dispatchers.IO) { container.connectShizukuSidecar() } },
        onStartAdbPairing = {
            container.localAdbManager.startPairing()
            onLaunchSystemIntent(Intent(Settings.ACTION_APPLICATION_DEVELOPMENT_SETTINGS))
        },
        onCancelAdbPairing = { container.localAdbManager.cancelPairing() },
        onSubmitAdbPairCode = { code, port -> container.localAdbManager.pair(code, port) },
        onConnectWirelessAdb = { withContext(Dispatchers.IO) { container.connectWirelessAdb() } },
        onDisconnectWirelessAdb = { container.localAdbManager.disconnect() },
        onToggleWirelessAdbScan = onToggleScan,
        onSetVirtualDisplayRouting = { mode -> container.virtualDisplayController.setRoutingMode(mode) },
        onReleaseVirtualDisplay = {
            container.virtualDisplayController.release()
            container.refreshCapabilities()
        },
        onToggleFloatingOverlay = { enable -> container.setFloatingOverlayEnabled(enable) },
        onOpenOverlayPermissionSettings = {
            onLaunchSystemIntent(Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:${appContext.packageName}")))
        },
        onSaveSkill = { name, desc, body -> runCatching { container.localBackend.saveSkill(name, name, desc, body) }.map { } },
        onToggleSkillEnabled = { id, enabled -> runCatching { container.localBackend.toggleSkill(id, enabled) } },
        onDeleteSkill = { id -> runCatching { container.localBackend.deleteSkill(id) } },
        onSaveMcp = { name, url, auth, askBeforeCall ->
            container.localBackend.saveMcpServer(null, name, url, auth, askBeforeCall = askBeforeCall).map { }
        },
        onImportMcpJson = { json -> container.localBackend.importMcpJson(json).map { it.imported.size } },
        onRefreshMcp = { id -> container.localBackend.refreshMcpTools(id) },
        onDeleteMcp = { id -> runCatching { container.localBackend.deleteMcpServer(id) } },
        onSaveMemory = { slug, name, desc, type, body, pinned ->
            container.localBackend.saveMemory(slug, name, desc, type, body, pinned).map { }
        },
        onDeleteMemory = { slug -> container.localBackend.deleteMemory(slug) },
        onToggleMemoryPinned = { slug, pinned -> container.localBackend.toggleMemoryPinned(slug, pinned) },
        onSavePromptTemplate = { slot, mode, content -> container.localBackend.savePromptTemplate(slot, mode, content) },
        onResetPromptTemplate = { slot -> container.localBackend.resetPromptTemplate(slot) },
        onSavePromptPreset = { name, mode, content -> container.localBackend.savePromptPreset(name, mode, content) },
        onDeletePromptPreset = { name -> container.localBackend.deletePromptPreset(name) },
        onSetActivePromptPreset = { name -> container.localBackend.setActivePromptPreset(name) },
        onUpdateChatAutomation = { cfg -> container.localBackend.updateChatAutomation(cfg) },
        onUpdatePreferences = { next ->
            val localeChanged = next.locale != container.preferences.value.locale
            container.updatePreferences(next)
            if (localeChanged) onSyncPlatformLocale(next.locale)
        },
        onUndoFileBatch = { batchId -> container.localBackend.undoFileBatch(batchId) },
        onRevokeAlwaysAllowTool = { toolName -> container.localBackend.revokeAlwaysAllowTool(toolName) },
        onClearAlwaysAllowTools = { container.localBackend.clearAlwaysAllowTools() },
    )
}
