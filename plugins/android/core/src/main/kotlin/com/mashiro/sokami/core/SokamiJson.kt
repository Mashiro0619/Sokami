package com.mashiro.sokami.core

import kotlinx.serialization.json.Json

/**
 * Shared forward-compatible JSON configuration across all Sokami Android modules.
 * Ignores unknown fields from newer Host versions and coerces unexpected null/unknown enum inputs to defaults.
 */
val SokamiJson: Json = Json {
    ignoreUnknownKeys = true
    coerceInputValues = true
}
