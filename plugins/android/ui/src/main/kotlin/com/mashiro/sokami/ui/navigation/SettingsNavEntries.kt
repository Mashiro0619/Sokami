package com.mashiro.sokami.ui.navigation

import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.width
import androidx.compose.material3.adaptive.ExperimentalMaterial3AdaptiveApi
import androidx.compose.material3.adaptive.navigation3.ListDetailSceneStrategy
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.compose.dropUnlessResumed
import androidx.navigation3.runtime.EntryProviderScope
import androidx.navigation3.runtime.NavBackStack
import androidx.navigation3.runtime.NavKey
import androidx.navigation3.ui.NavDisplay
import com.mashiro.sokami.core.AppPreferences
import com.mashiro.sokami.core.SessionBackend
import com.mashiro.sokami.ui.settings.AppearanceSettingsPane
import com.mashiro.sokami.ui.settings.CapabilitiesSettingsPane
import com.mashiro.sokami.ui.settings.EcosystemSettingsPane
import com.mashiro.sokami.ui.settings.ExpressiveSettingsCallbacks
import com.mashiro.sokami.ui.settings.GeneralSettingsPane
import com.mashiro.sokami.ui.settings.MemorySettingsPane
import com.mashiro.sokami.ui.settings.ModelsSettingsPane
import com.mashiro.sokami.ui.settings.PromptsSettingsPane
import com.mashiro.sokami.ui.settings.RemoteSettingsPane
import com.mashiro.sokami.ui.settings.SettingsHomePane
import com.mashiro.sokami.ui.settings.SettingsSection
import com.mashiro.sokami.ui.theme.LocalSokamiColors
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map

/**
 * Registers all Settings & QR routes, subscribing each pane strictly to its own runtime flows
 * so opening Chat never observes Settings state and streaming Chat never recomposes Settings!
 */
@OptIn(ExperimentalMaterial3AdaptiveApi::class)
internal fun EntryProviderScope<NavKey>.registerSettingsAndQrEntries(
    backStack: NavBackStack<NavKey>,
    isTwoPane: Boolean,
    prefs: AppPreferences,
    activeBackend: SessionBackend,
    runtimeFlows: SokamiRuntimeFlows,
    initialRemoteUrl: String,
    defaultDeviceName: String,
    wirelessAdbScanning: Boolean,
    qrPrefillOrigin: String?,
    qrPrefillCode: String?,
    onSetQrPrefill: (origin: String?, code: String?) -> Unit,
    wiredSettingsCallbacks: ExpressiveSettingsCallbacks,
    navigateToSettings: (SettingsSection?) -> Unit,
    qrScannerContent: @Composable (onScanned: (origin: String, code: String) -> Unit, onClose: () -> Unit) -> Unit,
) {
    entry<SokamiRoute.SettingsHome>(
        metadata = ListDetailSceneStrategy.listPane(
            detailPlaceholder = {
                AppearanceSettingsPane(
                    prefs = prefs,
                    showBack = false,
                    onBack = {},
                    onUpdatePreferences = wiredSettingsCallbacks.onUpdatePreferences,
                )
            },
        ),
    ) {
        val activeSection = backStack.lastOrNull()?.toSettingsSectionOrNull()
            ?: if (isTwoPane) SettingsSection.APPEARANCE else null
        val semantic = LocalSokamiColors.current
        Row(modifier = Modifier.fillMaxSize()) {
            SettingsHomePane(
                selectedSection = activeSection,
                onSelectSection = { sec -> navigateToSettings(sec) },
                onBack = dropUnlessResumed {
                    while (backStack.size > 1 && backStack.lastOrNull() != SokamiRoute.Chat) {
                        backStack.removeLastOrNull()
                    }
                },
                modifier = Modifier.weight(1f),
            )
            if (isTwoPane) {
                Box(
                    modifier = Modifier
                        .fillMaxHeight()
                        .width(1.dp)
                        .background(semantic.border),
                )
            }
        }
    }

    entry<SokamiRoute.SettingsRemote>(metadata = ListDetailSceneStrategy.detailPane()) {
        val remoteSnapshot by runtimeFlows.remoteConnection.collectAsStateWithLifecycle()
        RemoteSettingsPane(
            initialRemoteUrl = initialRemoteUrl,
            prefilledQrOrigin = qrPrefillOrigin,
            prefilledQrCode = qrPrefillCode,
            onConsumedQrPrefill = { onSetQrPrefill(null, null) },
            defaultDeviceName = defaultDeviceName,
            snapshot = remoteSnapshot,
            showBack = !isTwoPane,
            onBack = dropUnlessResumed { backStack.removeLastOrNull() },
            callbacks = wiredSettingsCallbacks,
        )
    }

    entry<SokamiRoute.SettingsModels>(metadata = ListDetailSceneStrategy.detailPane()) {
        val localProviders by runtimeFlows.localProviders.collectAsStateWithLifecycle()
        ModelsSettingsPane(
            providers = localProviders,
            showBack = !isTwoPane,
            onBack = dropUnlessResumed { backStack.removeLastOrNull() },
            callbacks = wiredSettingsCallbacks,
            activeBackend = prefs.activeBackend,
        )
    }

    entry<SokamiRoute.SettingsMemory>(metadata = ListDetailSceneStrategy.detailPane()) {
        val memories by runtimeFlows.memories.collectAsStateWithLifecycle()
        MemorySettingsPane(
            memories = memories,
            showBack = !isTwoPane,
            onBack = dropUnlessResumed { backStack.removeLastOrNull() },
            callbacks = wiredSettingsCallbacks,
            activeBackend = prefs.activeBackend,
        )
    }

    entry<SokamiRoute.SettingsPrompts>(metadata = ListDetailSceneStrategy.detailPane()) {
        val promptSettings by runtimeFlows.promptSettings.collectAsStateWithLifecycle()
        PromptsSettingsPane(
            snapshot = promptSettings,
            showBack = !isTwoPane,
            onBack = dropUnlessResumed { backStack.removeLastOrNull() },
            callbacks = wiredSettingsCallbacks,
            activeBackend = prefs.activeBackend,
        )
    }

    entry<SokamiRoute.SettingsAppearance>(metadata = ListDetailSceneStrategy.detailPane()) {
        AppearanceSettingsPane(
            prefs = prefs,
            showBack = !isTwoPane,
            onBack = dropUnlessResumed { backStack.removeLastOrNull() },
            onUpdatePreferences = wiredSettingsCallbacks.onUpdatePreferences,
        )
    }

    entry<SokamiRoute.SettingsCapabilities>(metadata = ListDetailSceneStrategy.detailPane()) {
        val capabilities by runtimeFlows.capabilities.collectAsStateWithLifecycle()
        val virtualDisplayStatus by runtimeFlows.virtualDisplayStatus.collectAsStateWithLifecycle()
        val l2Bridge by runtimeFlows.l2Bridge.collectAsStateWithLifecycle()
        val wirelessAdbEndpoints by runtimeFlows.wirelessAdbEndpoints.collectAsStateWithLifecycle()
        CapabilitiesSettingsPane(
            capabilities = capabilities,
            virtualDisplayStatus = virtualDisplayStatus,
            l2Bridge = l2Bridge,
            wirelessAdbEndpoints = wirelessAdbEndpoints,
            wirelessAdbScanning = wirelessAdbScanning,
            showBack = !isTwoPane,
            onBack = dropUnlessResumed { backStack.removeLastOrNull() },
            callbacks = wiredSettingsCallbacks,
            activeBackend = prefs.activeBackend,
        )
    }

    entry<SokamiRoute.SettingsEcosystem>(metadata = ListDetailSceneStrategy.detailPane()) {
        val skills by runtimeFlows.skills.collectAsStateWithLifecycle()
        val mcpServers by runtimeFlows.mcpServers.collectAsStateWithLifecycle()
        EcosystemSettingsPane(
            skills = skills,
            mcpServers = mcpServers,
            showBack = !isTwoPane,
            onBack = dropUnlessResumed { backStack.removeLastOrNull() },
            callbacks = wiredSettingsCallbacks,
            activeBackend = prefs.activeBackend,
        )
    }

    entry<SokamiRoute.SettingsGeneral>(metadata = ListDetailSceneStrategy.detailPane()) {
        val alwaysAllowTools by runtimeFlows.alwaysAllowTools.collectAsStateWithLifecycle()
        val batchesFlow = remember(activeBackend) {
            activeBackend.state.map { it.fileBatches }.distinctUntilChanged()
        }
        val fileBatches by batchesFlow.collectAsStateWithLifecycle(initialValue = activeBackend.state.value.fileBatches)
        GeneralSettingsPane(
            prefs = prefs,
            alwaysAllowTools = remember(alwaysAllowTools) { alwaysAllowTools.toList() },
            fileBatches = fileBatches,
            showBack = !isTwoPane,
            onBack = dropUnlessResumed { backStack.removeLastOrNull() },
            callbacks = wiredSettingsCallbacks,
            activeBackend = prefs.activeBackend,
        )
    }

    entry<SokamiRoute.QrScanner>(
        metadata = NavDisplay.transitionSpec {
            (slideInVertically(tween(240)) { it / 4 } + fadeIn(tween(220))) togetherWith fadeOut(tween(140))
        } + NavDisplay.popTransitionSpec {
            fadeIn(tween(150)) togetherWith (slideOutVertically(tween(200)) { it / 4 } + fadeOut(tween(180)))
        } + NavDisplay.predictivePopTransitionSpec {
            fadeIn(tween(150)) togetherWith (slideOutVertically(tween(200)) { it / 4 } + fadeOut(tween(180)))
        },
    ) {
        qrScannerContent(
            { origin, code ->
                onSetQrPrefill(origin, code)
                backStack.removeLastOrNull()
                navigateToSettings(SettingsSection.REMOTE)
            },
            { backStack.removeLastOrNull() },
        )
    }
}
