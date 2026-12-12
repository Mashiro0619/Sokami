package com.mashiro.sokami

import android.content.Context
import android.content.SharedPreferences
import android.net.Uri
import com.mashiro.sokami.core.AppLocaleMode
import com.mashiro.sokami.core.AppPreferences
import com.mashiro.sokami.core.BackendKind
import com.mashiro.sokami.core.ColorPalettePreset
import com.mashiro.sokami.core.ThemeMode
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/** Persists user appearance, locale, backend selection, SAF tree URI, and floating overlay preferences. */
class AppPreferencesRepository(
    val prefs: SharedPreferences,
) {
    private val _preferences = MutableStateFlow(loadPreferences())
    val preferences: StateFlow<AppPreferences> = _preferences.asStateFlow()

    fun updatePreferences(next: AppPreferences) {
        _preferences.value = next
        prefs.edit()
            .putString(KEY_THEME, next.theme.name)
            .putString(KEY_PALETTE, next.palette.name)
            .putBoolean(KEY_AMOLED_DARK, next.amoledDark)
            .putFloat(KEY_MARKDOWN_SCALE, next.markdownScale)
            .putString(KEY_LOCALE, next.locale.tag)
            .putBoolean(KEY_SENSITIVE_PLAIN, next.showSensitivePlaintext)
            .putString(KEY_BACKEND, next.activeBackend.name)
            .apply()
    }

    fun getSafTreeUri(): Uri? = prefs.getString(KEY_SAF_URI, null)?.let { runCatching { Uri.parse(it) }.getOrNull() }

    fun saveSafTreeUri(uri: Uri) {
        prefs.edit().putString(KEY_SAF_URI, uri.toString()).apply()
    }

    fun isFloatingOverlayPreferred(): Boolean = prefs.getBoolean(KEY_FLOATING_OVERLAY, false)

    fun setFloatingOverlayPreferred(enabled: Boolean) {
        prefs.edit().putBoolean(KEY_FLOATING_OVERLAY, enabled).apply()
    }

    private fun loadPreferences(): AppPreferences {
        val theme = runCatching { ThemeMode.valueOf(prefs.getString(KEY_THEME, ThemeMode.SYSTEM.name)!!) }
            .getOrDefault(ThemeMode.SYSTEM)
        val palette = runCatching { ColorPalettePreset.valueOf(prefs.getString(KEY_PALETTE, ColorPalettePreset.DYNAMIC.name)!!) }
            .getOrDefault(ColorPalettePreset.DYNAMIC)
        val amoled = prefs.getBoolean(KEY_AMOLED_DARK, false)
        val mdScale = prefs.getFloat(KEY_MARKDOWN_SCALE, 1.0f).coerceIn(0.85f, 1.35f)
        val locale = AppLocaleMode.fromTag(prefs.getString(KEY_LOCALE, AppLocaleMode.SYSTEM.tag))
        val plain = prefs.getBoolean(KEY_SENSITIVE_PLAIN, false)
        val backend = runCatching { BackendKind.valueOf(prefs.getString(KEY_BACKEND, BackendKind.LOCAL.name)!!) }
            .getOrDefault(BackendKind.LOCAL)
        return AppPreferences(
            theme = theme,
            palette = palette,
            amoledDark = amoled,
            markdownScale = mdScale,
            locale = locale,
            showSensitivePlaintext = plain,
            activeBackend = backend,
        )
    }

    companion object {
        const val PREFS_NAME = "sokami_prefs"
        const val KEY_LOCALE = "pref_locale"
        private const val KEY_THEME = "pref_theme"
        private const val KEY_PALETTE = "pref_palette"
        private const val KEY_AMOLED_DARK = "pref_amoled_dark"
        private const val KEY_MARKDOWN_SCALE = "pref_markdown_scale"
        private const val KEY_SENSITIVE_PLAIN = "pref_sensitive_plain"
        private const val KEY_BACKEND = "pref_backend"
        private const val KEY_SAF_URI = "saf_tree_uri"
        private const val KEY_FLOATING_OVERLAY = "pref_floating_overlay"

        fun fromContext(context: Context): AppPreferencesRepository =
            AppPreferencesRepository(context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE))
    }
}
