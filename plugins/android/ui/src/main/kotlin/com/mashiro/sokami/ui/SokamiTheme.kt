package com.mashiro.sokami.ui

import androidx.compose.runtime.Composable
import com.mashiro.sokami.core.BackendKind
import com.mashiro.sokami.core.ColorPalettePreset
import com.mashiro.sokami.core.ThemeMode

typealias SokamiSemanticColors = com.mashiro.sokami.ui.theme.SokamiSemanticColors

val LocalSokamiColors = com.mashiro.sokami.ui.theme.LocalSokamiColors

@Composable
fun SokamiTheme(
    mode: ThemeMode = ThemeMode.SYSTEM,
    palette: ColorPalettePreset = ColorPalettePreset.DYNAMIC,
    amoledDark: Boolean = false,
    activeBackend: BackendKind = BackendKind.LOCAL,
    onShellBlurChange: (Boolean) -> Unit = {},
    content: @Composable () -> Unit,
) {
    com.mashiro.sokami.ui.theme.SokamiTheme(
        mode = mode,
        palette = palette,
        amoledDark = amoledDark,
        activeBackend = activeBackend,
        onShellBlurChange = onShellBlurChange,
        content = content,
    )
}
