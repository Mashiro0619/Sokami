package com.mashiro.sokami.ui.theme

import android.content.Context
import android.view.Window
import androidx.compose.animation.animateColorAsState
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ColorScheme
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ExperimentalMaterial3ExpressiveApi
import androidx.compose.material3.LocalRippleThemeConfiguration
import androidx.compose.material3.MaterialExpressiveTheme
import androidx.compose.material3.RippleDefaults
import androidx.compose.material3.Shapes
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.dynamicDarkColorScheme
import androidx.compose.material3.dynamicLightColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.PlatformTextStyle
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.Font
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontVariation
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.LineHeightStyle
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.DialogWindowProvider
import androidx.core.view.WindowCompat
import com.mashiro.sokami.core.BackendKind
import com.mashiro.sokami.core.ColorPalettePreset
import com.mashiro.sokami.core.ThemeMode
import com.mashiro.sokami.ui.R

/**
 * Zero-flash startup theme cache read synchronously in `MainActivity.onCreate` BEFORE the first
 * Compose frame (inspired by Koyomi MIT). Eliminates light/dark flash on cold start.
 */
object SokamiStartupThemePrefs {
    private const val PREFS_NAME = "sokami_prefs"
    private const val KEY_THEME = "pref_theme"
    private const val KEY_PALETTE = "pref_palette"
    private const val KEY_AMOLED = "pref_amoled_dark"

    data class Snapshot(
        val mode: ThemeMode,
        val palette: ColorPalettePreset,
        val amoledDark: Boolean,
    )

    fun readSync(context: Context): Snapshot {
        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val mode = runCatching { ThemeMode.valueOf(prefs.getString(KEY_THEME, ThemeMode.SYSTEM.name)!!) }
            .getOrDefault(ThemeMode.SYSTEM)
        val palette = runCatching { ColorPalettePreset.valueOf(prefs.getString(KEY_PALETTE, ColorPalettePreset.DYNAMIC.name)!!) }
            .getOrDefault(ColorPalettePreset.DYNAMIC)
        val amoled = prefs.getBoolean(KEY_AMOLED, false)
        return Snapshot(mode, palette, amoled)
    }
}

/**
 * Semantic status, surface depth, and harmonized badge tokens.
 * Implements Android 16 Material 3 Expressive's inverted tonal elevation:
 * - Light mode: softly tinted `pageCanvas` (`surfaceContainer`) + crisp pure-white `cardSurface` (`surfaceContainerLowest`)
 * - Dark / AMOLED mode: deep `pageCanvas` (`surface`/`#000000`) + cleanly lifted `cardSurface` (`surfaceContainer`/`surfaceContainerHigh`)
 */
@Immutable
data class SokamiSemanticColors(
    val pageCanvas: Color,
    val cardSurface: Color,
    val cardSurfaceSubtle: Color,
    val composerSurface: Color,
    val inputSurface: Color,
    val success: Color,
    val successContainer: Color,
    val warning: Color,
    val warningBg: Color,
    val danger: Color,
    val dangerBg: Color,
    val codeBg: Color,
    val codeHeaderBg: Color,
    val diffAddedBg: Color,
    val diffAddedText: Color,
    val diffRemovedBg: Color,
    val diffRemovedText: Color,
    val border: Color,
    val subtleText: Color,
    val link: Color,
    // Harmonized expressive shape-badge tones (for Settings Hub, Bento prompts, Capabilities)
    val accentRose: Color,
    val accentRoseContainer: Color,
    val accentAmber: Color,
    val accentAmberContainer: Color,
    val accentEmerald: Color,
    val accentEmeraldContainer: Color,
    val accentSky: Color,
    val accentSkyContainer: Color,
    val isDark: Boolean,
)

/** Gently pulls a semantic hue toward the active primary color so accents feel native to the theme. */
fun harmonizeColor(semantic: Color, primary: Color, factor: Float = 0.12f): Color =
    lerp(semantic, primary, factor.coerceIn(0f, 0.25f))

private fun buildSemanticColors(isDark: Boolean, scheme: ColorScheme, amoled: Boolean): SokamiSemanticColors {
    val p = scheme.primary
    return if (isDark) {
        SokamiSemanticColors(
            pageCanvas = if (amoled) Color.Black else scheme.surface,
            cardSurface = if (amoled) Color(0xFF121217) else scheme.surfaceContainer,
            cardSurfaceSubtle = if (amoled) Color(0xFF1A1A22) else scheme.surfaceContainerHigh,
            composerSurface = if (amoled) Color(0xFF14141A) else scheme.surfaceContainerHigh,
            inputSurface = if (amoled) Color(0xFF1A1A22) else scheme.surfaceContainerHighest,
            success = harmonizeColor(Color(0xFF4ADE80), p, 0.08f),
            successContainer = harmonizeColor(Color(0xFF112C1C), p, 0.10f),
            warning = harmonizeColor(Color(0xFFFBBF24), p, 0.08f),
            warningBg = harmonizeColor(Color(0xFF2D210B), p, 0.10f),
            danger = harmonizeColor(Color(0xFFF87171), p, 0.06f),
            dangerBg = harmonizeColor(Color(0xFF321318), p, 0.08f),
            codeBg = if (amoled) Color(0xFF0A0A0E) else Color(0xFF0E1016),
            codeHeaderBg = if (amoled) Color(0xFF15151C) else Color(0xFF181B24),
            diffAddedBg = Color(0xFF11291B),
            diffAddedText = Color(0xFF6EE7B7),
            diffRemovedBg = Color(0xFF301318),
            diffRemovedText = Color(0xFFFCA5A5),
            border = Color.White.copy(alpha = if (amoled) 0.13f else 0.09f),
            subtleText = scheme.onSurfaceVariant,
            link = harmonizeColor(Color(0xFF7DD3FC), p, 0.14f),
            accentRose = harmonizeColor(Color(0xFFF9A8D4), p, 0.10f),
            accentRoseContainer = harmonizeColor(Color(0xFF3B1A2B), p, 0.12f),
            accentAmber = harmonizeColor(Color(0xFFFCD34D), p, 0.10f),
            accentAmberContainer = harmonizeColor(Color(0xFF34250A), p, 0.12f),
            accentEmerald = harmonizeColor(Color(0xFF6EE7B7), p, 0.10f),
            accentEmeraldContainer = harmonizeColor(Color(0xFF103024), p, 0.12f),
            accentSky = harmonizeColor(Color(0xFF7DD3FC), p, 0.10f),
            accentSkyContainer = harmonizeColor(Color(0xFF0E2C3E), p, 0.12f),
            isDark = true,
        )
    } else {
        SokamiSemanticColors(
            pageCanvas = scheme.surfaceContainer,
            cardSurface = scheme.surfaceContainerLowest,
            cardSurfaceSubtle = scheme.surfaceContainerLow,
            composerSurface = scheme.surfaceContainerLowest,
            inputSurface = scheme.surfaceContainerLow,
            success = harmonizeColor(Color(0xFF15803D), p, 0.08f),
            successContainer = harmonizeColor(Color(0xFFDCFCE7), p, 0.08f),
            warning = harmonizeColor(Color(0xFFB45309), p, 0.08f),
            warningBg = harmonizeColor(Color(0xFFFEF3C7), p, 0.08f),
            danger = harmonizeColor(Color(0xFFDC2626), p, 0.06f),
            dangerBg = harmonizeColor(Color(0xFFFEE2E2), p, 0.06f),
            codeBg = Color(0xFFF6F7FB),
            codeHeaderBg = Color(0xFFECEEF5),
            diffAddedBg = Color(0xFFDCFCE7),
            diffAddedText = Color(0xFF166534),
            diffRemovedBg = Color(0xFFFEE2E2),
            diffRemovedText = Color(0xFF991B1B),
            border = Color.Black.copy(alpha = 0.09f),
            subtleText = scheme.onSurfaceVariant,
            link = harmonizeColor(Color(0xFF1D4ED8), p, 0.14f),
            accentRose = harmonizeColor(Color(0xFFBE185D), p, 0.10f),
            accentRoseContainer = harmonizeColor(Color(0xFFFCE7F3), p, 0.10f),
            accentAmber = harmonizeColor(Color(0xFFB45309), p, 0.10f),
            accentAmberContainer = harmonizeColor(Color(0xFFFEF3C7), p, 0.10f),
            accentEmerald = harmonizeColor(Color(0xFF047857), p, 0.10f),
            accentEmeraldContainer = harmonizeColor(Color(0xFFD1FAE5), p, 0.10f),
            accentSky = harmonizeColor(Color(0xFF0369A1), p, 0.10f),
            accentSkyContainer = harmonizeColor(Color(0xFFE0F2FE), p, 0.10f),
            isDark = false,
        )
    }
}

val LocalSokamiColors = compositionLocalOf {
    buildSemanticColors(isDark = true, scheme = NeutralDarkScheme, amoled = false)
}

/**
 * Deterministic background blur setter provided by the app root shell.
 * ModalBottomSheet calls `setter(true)` immediately on composition and `setter(false)` on dispose
 * so there is never an animation-race stale blur.
 */
val LocalSokamiShellBlurSetter = staticCompositionLocalOf<(Boolean) -> Unit> { {} }

/** Current active backend kind exposed down the tree for morphing accents. */
val LocalActiveBackendKind = staticCompositionLocalOf { BackendKind.LOCAL }

// ---- Variable Fonts (SIL OFL 1.1: Google Sans Flex + JetBrains Mono Variable) ----

private fun googleSansFlex(weight: Int, opticalSize: Float = 16f): Font = Font(
    resId = R.font.google_sans_flex,
    weight = FontWeight(weight),
    variationSettings = FontVariation.Settings(
        FontVariation.weight(weight),
        FontVariation.opticalSizing(opticalSize.sp),
    ),
)

private fun jetBrainsMono(weight: Int): Font = Font(
    resId = R.font.jetbrains_mono,
    weight = FontWeight(weight),
    variationSettings = FontVariation.Settings(FontVariation.weight(weight)),
)

val SokamiDisplayFontFamily: FontFamily = FontFamily(
    googleSansFlex(400, 30f),
    googleSansFlex(500, 30f),
    googleSansFlex(600, 30f),
    googleSansFlex(700, 30f),
    googleSansFlex(800, 30f),
)

val SokamiBodyFontFamily: FontFamily = FontFamily(
    googleSansFlex(400, 15f),
    googleSansFlex(500, 15f),
    googleSansFlex(600, 15f),
    googleSansFlex(700, 15f),
)

val SokamiMonoFontFamily: FontFamily = FontFamily(
    jetBrainsMono(400),
    jetBrainsMono(500),
    jetBrainsMono(600),
    jetBrainsMono(700),
)

/** Tabular numerals (`tnum`) helper for token counters, timers, latency ms, and diff lines. */
fun TextStyle.tabularNums(): TextStyle = copy(fontFeatureSettings = "tnum")

private val SokamiPlatformTextStyle = PlatformTextStyle(includeFontPadding = false)
private val SokamiLineHeightStyle = LineHeightStyle(
    alignment = LineHeightStyle.Alignment.Center,
    trim = LineHeightStyle.Trim.None,
)

private fun sokamiStyle(
    fontFamily: FontFamily,
    fontWeight: FontWeight,
    fontSize: TextUnit,
    lineHeight: TextUnit,
    letterSpacing: TextUnit = TextUnit.Unspecified,
): TextStyle = TextStyle(
    fontFamily = fontFamily,
    fontWeight = fontWeight,
    fontSize = fontSize,
    lineHeight = lineHeight,
    letterSpacing = letterSpacing,
    platformStyle = SokamiPlatformTextStyle,
    lineHeightStyle = SokamiLineHeightStyle,
)

/** Full 30-style Material 3 Expressive Typography (15 base + 15 emphasized) with optical CJK+Latin centering. */
@OptIn(ExperimentalMaterial3ExpressiveApi::class)
val SokamiExpressiveTypography = Typography(
    displayLarge = sokamiStyle(SokamiDisplayFontFamily, FontWeight.Normal, 57.sp, 64.sp, (-0.3).sp),
    displayMedium = sokamiStyle(SokamiDisplayFontFamily, FontWeight.Normal, 44.sp, 50.sp, (-0.25).sp),
    displaySmall = sokamiStyle(SokamiDisplayFontFamily, FontWeight.SemiBold, 34.sp, 42.sp, (-0.2).sp),
    headlineLarge = sokamiStyle(SokamiDisplayFontFamily, FontWeight.SemiBold, 30.sp, 38.sp, (-0.25).sp),
    headlineMedium = sokamiStyle(SokamiDisplayFontFamily, FontWeight.SemiBold, 25.sp, 32.sp, (-0.15).sp),
    headlineSmall = sokamiStyle(SokamiDisplayFontFamily, FontWeight.SemiBold, 21.sp, 28.sp, (-0.1).sp),
    titleLarge = sokamiStyle(SokamiDisplayFontFamily, FontWeight.SemiBold, 19.sp, 25.sp),
    titleMedium = sokamiStyle(SokamiBodyFontFamily, FontWeight.SemiBold, 16.sp, 22.sp, 0.05.sp),
    titleSmall = sokamiStyle(SokamiBodyFontFamily, FontWeight.Medium, 14.5.sp, 20.sp, 0.05.sp),
    bodyLarge = sokamiStyle(SokamiBodyFontFamily, FontWeight.Normal, 15.5.sp, 24.sp),
    bodyMedium = sokamiStyle(SokamiBodyFontFamily, FontWeight.Normal, 14.sp, 21.sp),
    bodySmall = sokamiStyle(SokamiBodyFontFamily, FontWeight.Normal, 12.5.sp, 18.sp),
    labelLarge = sokamiStyle(SokamiBodyFontFamily, FontWeight.SemiBold, 13.5.sp, 18.sp, 0.1.sp),
    labelMedium = sokamiStyle(SokamiBodyFontFamily, FontWeight.Medium, 12.sp, 16.sp, 0.15.sp),
    labelSmall = sokamiStyle(SokamiBodyFontFamily, FontWeight.Medium, 11.sp, 14.sp, 0.2.sp),
    // Emphasized editorial scale (M3E 1.6)
    displayLargeEmphasized = sokamiStyle(SokamiDisplayFontFamily, FontWeight.Bold, 57.sp, 64.sp, (-0.45).sp),
    displayMediumEmphasized = sokamiStyle(SokamiDisplayFontFamily, FontWeight.Bold, 44.sp, 50.sp, (-0.35).sp),
    displaySmallEmphasized = sokamiStyle(SokamiDisplayFontFamily, FontWeight.Bold, 34.sp, 42.sp, (-0.3).sp),
    headlineLargeEmphasized = sokamiStyle(SokamiDisplayFontFamily, FontWeight.Bold, 30.sp, 37.sp, (-0.35).sp),
    headlineMediumEmphasized = sokamiStyle(SokamiDisplayFontFamily, FontWeight.Bold, 25.sp, 32.sp, (-0.25).sp),
    headlineSmallEmphasized = sokamiStyle(SokamiDisplayFontFamily, FontWeight.Bold, 21.sp, 27.sp, (-0.15).sp),
    titleLargeEmphasized = sokamiStyle(SokamiDisplayFontFamily, FontWeight.Bold, 19.sp, 25.sp, (-0.1).sp),
    titleMediumEmphasized = sokamiStyle(SokamiBodyFontFamily, FontWeight.Bold, 16.sp, 22.sp),
    titleSmallEmphasized = sokamiStyle(SokamiBodyFontFamily, FontWeight.Bold, 14.5.sp, 20.sp),
    bodyLargeEmphasized = sokamiStyle(SokamiBodyFontFamily, FontWeight.Medium, 15.5.sp, 24.sp),
    bodyMediumEmphasized = sokamiStyle(SokamiBodyFontFamily, FontWeight.Medium, 14.sp, 21.sp),
    bodySmallEmphasized = sokamiStyle(SokamiBodyFontFamily, FontWeight.Medium, 12.5.sp, 18.sp),
    labelLargeEmphasized = sokamiStyle(SokamiBodyFontFamily, FontWeight.Bold, 13.5.sp, 18.sp),
    labelMediumEmphasized = sokamiStyle(SokamiBodyFontFamily, FontWeight.Bold, 12.sp, 16.sp),
    labelSmallEmphasized = sokamiStyle(SokamiBodyFontFamily, FontWeight.Bold, 11.sp, 14.sp),
)

val SokamiExpressiveShapes = Shapes(
    extraSmall = RoundedCornerShape(8.dp),
    small = RoundedCornerShape(12.dp),
    medium = RoundedCornerShape(18.dp),
    large = RoundedCornerShape(24.dp),
    extraLarge = RoundedCornerShape(28.dp),
    largeIncreased = RoundedCornerShape(28.dp),
    extraLargeIncreased = RoundedCornerShape(32.dp),
    extraExtraLarge = RoundedCornerShape(40.dp),
)

// ---- 5 Curated Expressive Color Palettes with Individual Hue-Tinted Surface Ladders ----

/** 1. NEUTRAL (Obsidian Editorial Zinc — true high-contrast monochrome + crisp sky tertiary) */
private val NeutralDarkScheme = darkColorScheme(
    primary = Color(0xFFF4F4F6),
    onPrimary = Color(0xFF141418),
    primaryContainer = Color(0xFF2B2B33),
    onPrimaryContainer = Color(0xFFF4F4F6),
    secondary = Color(0xFFC4C5CE),
    onSecondary = Color(0xFF22232A),
    secondaryContainer = Color(0xFF26272F),
    onSecondaryContainer = Color(0xFFE5E6EE),
    tertiary = Color(0xFF7DD3FC),
    onTertiary = Color(0xFF00344A),
    tertiaryContainer = Color(0xFF0E3D55),
    onTertiaryContainer = Color(0xFFC7ECFF),
    background = Color(0xFF0E0E11),
    onBackground = Color(0xFFF1F1F4),
    surface = Color(0xFF0E0E11),
    onSurface = Color(0xFFF1F1F4),
    surfaceVariant = Color(0xFF222228),
    onSurfaceVariant = Color(0xFFA2A3AE),
    surfaceContainerLowest = Color(0xFF09090B),
    surfaceContainerLow = Color(0xFF141418),
    surfaceContainer = Color(0xFF19191F),
    surfaceContainerHigh = Color(0xFF22222A),
    surfaceContainerHighest = Color(0xFF2C2C36),
    outline = Color(0xFF52535F),
    outlineVariant = Color(0xFF2F303A),
    inverseSurface = Color(0xFFF1F1F4),
    inverseOnSurface = Color(0xFF18181D),
    inversePrimary = Color(0xFF026AA2),
    error = Color(0xFFFFB4AB),
    onError = Color(0xFF690005),
    errorContainer = Color(0xFF93000A),
    onErrorContainer = Color(0xFFFFDAD6),
)

private val NeutralLightScheme = lightColorScheme(
    primary = Color(0xFF18181B),
    onPrimary = Color(0xFFFFFFFF),
    primaryContainer = Color(0xFFE4E4E9),
    onPrimaryContainer = Color(0xFF141418),
    secondary = Color(0xFF52525B),
    onSecondary = Color(0xFFFFFFFF),
    secondaryContainer = Color(0xFFEAEAF0),
    onSecondaryContainer = Color(0xFF18181B),
    tertiary = Color(0xFF026AA2),
    onTertiary = Color(0xFFFFFFFF),
    tertiaryContainer = Color(0xFFD6EFFF),
    onTertiaryContainer = Color(0xFF002135),
    background = Color(0xFFF7F7FA),
    onBackground = Color(0xFF141418),
    surface = Color(0xFFF7F7FA),
    onSurface = Color(0xFF141418),
    surfaceVariant = Color(0xFFE6E6EC),
    onSurfaceVariant = Color(0xFF52525C),
    surfaceContainerLowest = Color(0xFFFFFFFF),
    surfaceContainerLow = Color(0xFFF3F4F7),
    surfaceContainer = Color(0xFFECEEF2),
    surfaceContainerHigh = Color(0xFFE4E6EC),
    surfaceContainerHighest = Color(0xFFDBDDE5),
    outline = Color(0xFF71717A),
    outlineVariant = Color(0xFFD4D4DC),
    inverseSurface = Color(0xFF1E1E24),
    inverseOnSurface = Color(0xFFF4F4F7),
    inversePrimary = Color(0xFF7DD3FC),
    error = Color(0xFFBA1A1A),
    onError = Color(0xFFFFFFFF),
    errorContainer = Color(0xFFFFDAD6),
    onErrorContainer = Color(0xFF410002),
)

/** 2. SAGE (Botanical Eucalyptus — dew-sage surfaces + warm sandstone tertiary) */
private val SageDarkScheme = darkColorScheme(
    primary = Color(0xFF7CE0AC),
    onPrimary = Color(0xFF003821),
    primaryContainer = Color(0xFF0F4F34),
    onPrimaryContainer = Color(0xFFB4F8D3),
    secondary = Color(0xFFB1CBB9),
    onSecondary = Color(0xFF1D3426),
    secondaryContainer = Color(0xFF284232),
    onSecondaryContainer = Color(0xFFD2EBD9),
    tertiary = Color(0xFFF5B895),
    onTertiary = Color(0xFF4B2108),
    tertiaryContainer = Color(0xFF663419),
    onTertiaryContainer = Color(0xFFFFDCC8),
    background = Color(0xFF0D1310),
    onBackground = Color(0xFFE8F0EB),
    surface = Color(0xFF0D1310),
    onSurface = Color(0xFFE8F0EB),
    surfaceVariant = Color(0xFF1F2A23),
    onSurfaceVariant = Color(0xFF9FB2A5),
    surfaceContainerLowest = Color(0xFF080D0A),
    surfaceContainerLow = Color(0xFF131A16),
    surfaceContainer = Color(0xFF18211C),
    surfaceContainerHigh = Color(0xFF212B25),
    surfaceContainerHighest = Color(0xFF2B362F),
    outline = Color(0xFF4D5F53),
    outlineVariant = Color(0xFF2C3A31),
    inverseSurface = Color(0xFFE8F0EB),
    inverseOnSurface = Color(0xFF141D18),
    inversePrimary = Color(0xFF1B6B4A),
    error = Color(0xFFFFB4AB),
    onError = Color(0xFF690005),
    errorContainer = Color(0xFF93000A),
    onErrorContainer = Color(0xFFFFDAD6),
)

private val SageLightScheme = lightColorScheme(
    primary = Color(0xFF1B6B4A),
    onPrimary = Color(0xFFFFFFFF),
    primaryContainer = Color(0xFFC5F4DA),
    onPrimaryContainer = Color(0xFF002114),
    secondary = Color(0xFF466252),
    onSecondary = Color(0xFFFFFFFF),
    secondaryContainer = Color(0xFFD5EADB),
    onSecondaryContainer = Color(0xFF0A2014),
    tertiary = Color(0xFFA64B23),
    onTertiary = Color(0xFFFFFFFF),
    tertiaryContainer = Color(0xFFFFDCC8),
    onTertiaryContainer = Color(0xFF381202),
    background = Color(0xFFF6FAF7),
    onBackground = Color(0xFF141D18),
    surface = Color(0xFFF6FAF7),
    onSurface = Color(0xFF141D18),
    surfaceVariant = Color(0xFFE0EBE4),
    onSurfaceVariant = Color(0xFF435449),
    surfaceContainerLowest = Color(0xFFFFFFFF),
    surfaceContainerLow = Color(0xFFF0F6F2),
    surfaceContainer = Color(0xFFE8F0EB),
    surfaceContainerHigh = Color(0xFFE0EAE4),
    surfaceContainerHighest = Color(0xFFD7E2DC),
    outline = Color(0xFF6B7E72),
    outlineVariant = Color(0xFFC4D3C9),
    inverseSurface = Color(0xFF1D2822),
    inverseOnSurface = Color(0xFFEBF3EE),
    inversePrimary = Color(0xFF7CE0AC),
    error = Color(0xFFBA1A1A),
    onError = Color(0xFFFFFFFF),
    errorContainer = Color(0xFFFFDAD6),
    onErrorContainer = Color(0xFF410002),
)

/** 3. INDIGO (Electric Sapphire — cool crystalline slate surfaces + orchid tertiary) */
private val IndigoDarkScheme = darkColorScheme(
    primary = Color(0xFFA5B4FC),
    onPrimary = Color(0xFF12206B),
    primaryContainer = Color(0xFF283A8F),
    onPrimaryContainer = Color(0xFFE0E5FF),
    secondary = Color(0xFFBEC4DF),
    onSecondary = Color(0xFF252B44),
    secondaryContainer = Color(0xFF313954),
    onSecondaryContainer = Color(0xFFDDE1F9),
    tertiary = Color(0xFFE9B5FF),
    onTertiary = Color(0xFF47165E),
    tertiaryContainer = Color(0xFF602E78),
    onTertiaryContainer = Color(0xFFFAD8FF),
    background = Color(0xFF0D1018),
    onBackground = Color(0xFFEAEDF7),
    surface = Color(0xFF0D1018),
    onSurface = Color(0xFFEAEDF7),
    surfaceVariant = Color(0xFF1F2433),
    onSurfaceVariant = Color(0xFFA3AAC2),
    surfaceContainerLowest = Color(0xFF080A10),
    surfaceContainerLow = Color(0xFF131722),
    surfaceContainer = Color(0xFF181D2B),
    surfaceContainerHigh = Color(0xFF212738),
    surfaceContainerHighest = Color(0xFF2B3246),
    outline = Color(0xFF4F5770),
    outlineVariant = Color(0xFF2E354A),
    inverseSurface = Color(0xFFEAEDF7),
    inverseOnSurface = Color(0xFF161A29),
    inversePrimary = Color(0xFF3B5BDB),
    error = Color(0xFFFFB4AB),
    onError = Color(0xFF690005),
    errorContainer = Color(0xFF93000A),
    onErrorContainer = Color(0xFFFFDAD6),
)

private val IndigoLightScheme = lightColorScheme(
    primary = Color(0xFF3B5BDB),
    onPrimary = Color(0xFFFFFFFF),
    primaryContainer = Color(0xFFDEE4FF),
    onPrimaryContainer = Color(0xFF0B1C63),
    secondary = Color(0xFF525A78),
    onSecondary = Color(0xFFFFFFFF),
    secondaryContainer = Color(0xFFDFE3F7),
    onSecondaryContainer = Color(0xFF141B33),
    tertiary = Color(0xFF7D459B),
    onTertiary = Color(0xFFFFFFFF),
    tertiaryContainer = Color(0xFFF6D9FF),
    onTertiaryContainer = Color(0xFF2D0A40),
    background = Color(0xFFF7F8FD),
    onBackground = Color(0xFF141724),
    surface = Color(0xFFF7F8FD),
    onSurface = Color(0xFF141724),
    surfaceVariant = Color(0xFFE3E6F2),
    onSurfaceVariant = Color(0xFF474E66),
    surfaceContainerLowest = Color(0xFFFFFFFF),
    surfaceContainerLow = Color(0xFFF1F3FA),
    surfaceContainer = Color(0xFFE9ECF6),
    surfaceContainerHigh = Color(0xFFE1E5F2),
    surfaceContainerHighest = Color(0xFFD8DDEB),
    outline = Color(0xFF707791),
    outlineVariant = Color(0xFFC8CEE0),
    inverseSurface = Color(0xFF1E2336),
    inverseOnSurface = Color(0xFFEDF0FA),
    inversePrimary = Color(0xFFA5B4FC),
    error = Color(0xFFBA1A1A),
    onError = Color(0xFFFFFFFF),
    errorContainer = Color(0xFFFFDAD6),
    onErrorContainer = Color(0xFF410002),
)

/** 4. AMBER (Luminous Sunset Terracotta — warm linen surfaces + fresh olive tertiary) */
private val AmberDarkScheme = darkColorScheme(
    primary = Color(0xFFFFB74D),
    onPrimary = Color(0xFF452400),
    primaryContainer = Color(0xFF663800),
    onPrimaryContainer = Color(0xFFFFE0B2),
    secondary = Color(0xFFDDC2A4),
    onSecondary = Color(0xFF3B2B18),
    secondaryContainer = Color(0xFF4E3B25),
    onSecondaryContainer = Color(0xFFFBE0C2),
    tertiary = Color(0xFFB5D68E),
    onTertiary = Color(0xFF203704),
    tertiaryContainer = Color(0xFF364F19),
    onTertiaryContainer = Color(0xFFD2F2A8),
    background = Color(0xFF14100C),
    onBackground = Color(0xFFF5ECE3),
    surface = Color(0xFF14100C),
    onSurface = Color(0xFFF5ECE3),
    surfaceVariant = Color(0xFF2B231B),
    onSurfaceVariant = Color(0xFFBBA998),
    surfaceContainerLowest = Color(0xFF0D0A07),
    surfaceContainerLow = Color(0xFF1B1611),
    surfaceContainer = Color(0xFF221C16),
    surfaceContainerHigh = Color(0xFF2C251D),
    surfaceContainerHighest = Color(0xFF372F26),
    outline = Color(0xFF665748),
    outlineVariant = Color(0xFF3F352B),
    inverseSurface = Color(0xFFF5ECE3),
    inverseOnSurface = Color(0xFF211A14),
    inversePrimary = Color(0xFFC25E00),
    error = Color(0xFFFFB4AB),
    onError = Color(0xFF690005),
    errorContainer = Color(0xFF93000A),
    onErrorContainer = Color(0xFFFFDAD6),
)

private val AmberLightScheme = lightColorScheme(
    primary = Color(0xFFC25E00),
    onPrimary = Color(0xFFFFFFFF),
    primaryContainer = Color(0xFFFFDFC0),
    onPrimaryContainer = Color(0xFF381700),
    secondary = Color(0xFF6F5740),
    onSecondary = Color(0xFFFFFFFF),
    secondaryContainer = Color(0xFFF7E0CB),
    onSecondaryContainer = Color(0xFF28180A),
    tertiary = Color(0xFF4B672A),
    onTertiary = Color(0xFFFFFFFF),
    tertiaryContainer = Color(0xFFD0F0A6),
    onTertiaryContainer = Color(0xFF112000),
    background = Color(0xFFFCF8F4),
    onBackground = Color(0xFF211A14),
    surface = Color(0xFFFCF8F4),
    onSurface = Color(0xFF211A14),
    surfaceVariant = Color(0xFFEEE4D9),
    onSurfaceVariant = Color(0xFF594C40),
    surfaceContainerLowest = Color(0xFFFFFFFF),
    surfaceContainerLow = Color(0xFFF8F2EB),
    surfaceContainer = Color(0xFFF2EAE0),
    surfaceContainerHigh = Color(0xFFEBE1D6),
    surfaceContainerHighest = Color(0xFFE3D8CB),
    outline = Color(0xFF837365),
    outlineVariant = Color(0xFFD8CABC),
    inverseSurface = Color(0xFF2B231B),
    inverseOnSurface = Color(0xFFF8F0E8),
    inversePrimary = Color(0xFFFFB74D),
    error = Color(0xFFBA1A1A),
    onError = Color(0xFFFFFFFF),
    errorContainer = Color(0xFFFFDAD6),
    onErrorContainer = Color(0xFF410002),
)

/** Representative swatch accent color shown in single-tone contexts. */
fun ColorPalettePreset.previewSwatchColor(isDark: Boolean): Color =
    previewSwatchTriplet(isDark).first

/** Three-tone Material You palette triplet `(primary, secondaryContainer, tertiary)` for Cookie swatches. */
fun ColorPalettePreset.previewSwatchTriplet(
    isDark: Boolean,
    dynamicScheme: ColorScheme? = null,
): Triple<Color, Color, Color> = when (this) {
    ColorPalettePreset.DYNAMIC -> if (dynamicScheme != null) {
        Triple(dynamicScheme.primary, dynamicScheme.secondaryContainer, dynamicScheme.tertiary)
    } else if (isDark) {
        Triple(Color(0xFF8AB4F8), Color(0xFF2A3B54), Color(0xFF81E6D9))
    } else {
        Triple(Color(0xFF2563EB), Color(0xFFDBEAFE), Color(0xFF0D9488))
    }
    ColorPalettePreset.NEUTRAL -> if (isDark) {
        Triple(Color(0xFFE4E4E9), Color(0xFF32323C), Color(0xFF7DD3FC))
    } else {
        Triple(Color(0xFF18181B), Color(0xFFE4E4EC), Color(0xFF0284C7))
    }
    ColorPalettePreset.SAGE -> if (isDark) {
        Triple(Color(0xFF7CE0AC), Color(0xFF1F4733), Color(0xFFF5B895))
    } else {
        Triple(Color(0xFF1B6B4A), Color(0xFFC5F4DA), Color(0xFFD97746))
    }
    ColorPalettePreset.INDIGO -> if (isDark) {
        Triple(Color(0xFFA5B4FC), Color(0xFF283A8F), Color(0xFFE9B5FF))
    } else {
        Triple(Color(0xFF3B5BDB), Color(0xFFDEE4FF), Color(0xFF9333EA))
    }
    ColorPalettePreset.AMBER -> if (isDark) {
        Triple(Color(0xFFFFB74D), Color(0xFF663800), Color(0xFFB5D68E))
    } else {
        Triple(Color(0xFFC25E00), Color(0xFFFFDFC0), Color(0xFF4B672A))
    }
}

private fun ColorScheme.withAmoledBlack(): ColorScheme = copy(
    background = Color.Black,
    surface = Color.Black,
    surfaceContainerLowest = Color.Black,
    surfaceContainerLow = Color(0xFF0B0B0E),
    surfaceContainer = Color(0xFF121217),
    surfaceContainerHigh = Color(0xFF1B1B23),
    surfaceContainerHighest = Color(0xFF252530),
)

@OptIn(ExperimentalMaterial3ExpressiveApi::class, ExperimentalMaterial3Api::class)
@Composable
fun SokamiTheme(
    mode: ThemeMode = ThemeMode.SYSTEM,
    palette: ColorPalettePreset = ColorPalettePreset.DYNAMIC,
    amoledDark: Boolean = false,
    activeBackend: BackendKind = BackendKind.LOCAL,
    onShellBlurChange: (Boolean) -> Unit = {},
    content: @Composable () -> Unit,
) {
    val context = LocalContext.current
    val isDark = when (mode) {
        ThemeMode.SYSTEM -> isSystemInDarkTheme()
        ThemeMode.DARK -> true
        ThemeMode.LIGHT -> false
    }
    val reducedMotion = rememberSystemReducedMotion()
    val haptics = rememberSokamiHaptics()

    val baseScheme = remember(palette, isDark, amoledDark, context) {
        when (palette) {
            ColorPalettePreset.DYNAMIC -> if (isDark) dynamicDarkColorScheme(context) else dynamicLightColorScheme(context)
            ColorPalettePreset.NEUTRAL -> if (isDark) NeutralDarkScheme else NeutralLightScheme
            ColorPalettePreset.SAGE -> if (isDark) SageDarkScheme else SageLightScheme
            ColorPalettePreset.INDIGO -> if (isDark) IndigoDarkScheme else IndigoLightScheme
            ColorPalettePreset.AMBER -> if (isDark) AmberDarkScheme else AmberLightScheme
        }.let { if (isDark && amoledDark) it.withAmoledBlack() else it }
    }

    // Signature Local <-> Remote Identity Color Morph:
    // Symmetrically swaps primary <-> tertiary (450ms) so Remote mode NEVER collides primary == tertiary!
    val isRemote = activeBackend == BackendKind.REMOTE
    val targetPrimary = if (isRemote) baseScheme.tertiary else baseScheme.primary
    val targetOnPrimary = if (isRemote) baseScheme.onTertiary else baseScheme.onPrimary
    val targetPrimaryContainer = if (isRemote) baseScheme.tertiaryContainer else baseScheme.primaryContainer
    val targetOnPrimaryContainer = if (isRemote) baseScheme.onTertiaryContainer else baseScheme.onPrimaryContainer
    val targetTertiary = if (isRemote) baseScheme.primary else baseScheme.tertiary
    val targetOnTertiary = if (isRemote) baseScheme.onPrimary else baseScheme.onTertiary
    val targetTertiaryContainer = if (isRemote) baseScheme.primaryContainer else baseScheme.tertiaryContainer
    val targetOnTertiaryContainer = if (isRemote) baseScheme.onPrimaryContainer else baseScheme.onTertiaryContainer

    val animSpec = SokamiMotion.colorIdentityMorph(reducedMotion)
    val animatedPrimary by animateColorAsState(targetPrimary, animSpec, label = "backendPrimary")
    val animatedOnPrimary by animateColorAsState(targetOnPrimary, animSpec, label = "backendOnPrimary")
    val animatedPrimaryContainer by animateColorAsState(targetPrimaryContainer, animSpec, label = "backendPrimaryContainer")
    val animatedOnPrimaryContainer by animateColorAsState(targetOnPrimaryContainer, animSpec, label = "backendOnPrimaryContainer")
    val animatedTertiary by animateColorAsState(targetTertiary, animSpec, label = "backendTertiary")
    val animatedOnTertiary by animateColorAsState(targetOnTertiary, animSpec, label = "backendOnTertiary")
    val animatedTertiaryContainer by animateColorAsState(targetTertiaryContainer, animSpec, label = "backendTertiaryContainer")
    val animatedOnTertiaryContainer by animateColorAsState(targetOnTertiaryContainer, animSpec, label = "backendOnTertiaryContainer")

    val effectiveScheme = baseScheme.copy(
        primary = animatedPrimary,
        onPrimary = animatedOnPrimary,
        primaryContainer = animatedPrimaryContainer,
        onPrimaryContainer = animatedOnPrimaryContainer,
        tertiary = animatedTertiary,
        onTertiary = animatedOnTertiary,
        tertiaryContainer = animatedTertiaryContainer,
        onTertiaryContainer = animatedOnTertiaryContainer,
    )
    // Derive semantic tokens from effectiveScheme so tinted borders, links, and subtle surfaces
    // smoothly morph over 450ms in lockstep with primary <-> tertiary during Local <-> Remote switches.
    val semantic = remember(isDark, effectiveScheme, amoledDark) {
        buildSemanticColors(
            isDark = isDark,
            scheme = effectiveScheme,
            amoled = amoledDark,
        )
    }

    CompositionLocalProvider(
        LocalSokamiColors provides semantic,
        LocalReducedMotion provides reducedMotion,
        LocalSokamiHaptics provides haptics,
        LocalActiveBackendKind provides activeBackend,
        LocalSokamiShellBlurSetter provides onShellBlurChange,
        LocalRippleThemeConfiguration provides RippleDefaults.InsetFocusRingThemeConfiguration,
    ) {
        MaterialExpressiveTheme(
            colorScheme = effectiveScheme,
            motionScheme = sokamiMotionScheme(reducedMotion),
            shapes = SokamiExpressiveShapes,
            typography = SokamiExpressiveTypography,
            content = content,
        )
    }
}

/** Ensures edge-to-edge dialogs & bottom sheets synchronize status/navigation bar icon contrast (Koyomi MIT). */
@Composable
fun SyncDialogSystemBars(isDark: Boolean = LocalSokamiColors.current.isDark) {
    val view = LocalView.current
    SideEffect {
        val window: Window = (view.parent as? DialogWindowProvider)?.window ?: return@SideEffect
        val controller = WindowCompat.getInsetsController(window, view)
        controller.isAppearanceLightStatusBars = !isDark
        controller.isAppearanceLightNavigationBars = !isDark
    }
}
