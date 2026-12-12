package com.mashiro.sokami.ui.navigation

import androidx.navigation3.runtime.NavKey
import com.mashiro.sokami.ui.settings.SettingsSection
import kotlinx.serialization.Serializable

/** Navigation 3 typed route graph for Sokami Android. Preserved in R8 (`proguard-rules.pro`). */
@Serializable
sealed interface SokamiRoute : NavKey {
    @Serializable data object Chat : SokamiRoute
    @Serializable data object Swarm : SokamiRoute
    @Serializable data object SettingsHome : SokamiRoute
    @Serializable data object SettingsRemote : SokamiRoute
    @Serializable data object SettingsModels : SokamiRoute
    @Serializable data object SettingsMemory : SokamiRoute
    @Serializable data object SettingsPrompts : SokamiRoute
    @Serializable data object SettingsAppearance : SokamiRoute
    @Serializable data object SettingsCapabilities : SokamiRoute
    @Serializable data object SettingsEcosystem : SokamiRoute
    @Serializable data object SettingsGeneral : SokamiRoute
    @Serializable data object QrScanner : SokamiRoute
}

internal fun SettingsSection.toRoute(): SokamiRoute = when (this) {
    SettingsSection.REMOTE -> SokamiRoute.SettingsRemote
    SettingsSection.MODELS -> SokamiRoute.SettingsModels
    SettingsSection.MEMORY -> SokamiRoute.SettingsMemory
    SettingsSection.PROMPTS -> SokamiRoute.SettingsPrompts
    SettingsSection.APPEARANCE -> SokamiRoute.SettingsAppearance
    SettingsSection.CAPABILITIES -> SokamiRoute.SettingsCapabilities
    SettingsSection.ECOSYSTEM -> SokamiRoute.SettingsEcosystem
    SettingsSection.GENERAL -> SokamiRoute.SettingsGeneral
}

internal fun NavKey.toSettingsSectionOrNull(): SettingsSection? = when (this) {
    SokamiRoute.SettingsRemote -> SettingsSection.REMOTE
    SokamiRoute.SettingsModels -> SettingsSection.MODELS
    SokamiRoute.SettingsMemory -> SettingsSection.MEMORY
    SokamiRoute.SettingsPrompts -> SettingsSection.PROMPTS
    SokamiRoute.SettingsAppearance -> SettingsSection.APPEARANCE
    SokamiRoute.SettingsCapabilities -> SettingsSection.CAPABILITIES
    SokamiRoute.SettingsEcosystem -> SettingsSection.ECOSYSTEM
    SokamiRoute.SettingsGeneral -> SettingsSection.GENERAL
    else -> null
}
