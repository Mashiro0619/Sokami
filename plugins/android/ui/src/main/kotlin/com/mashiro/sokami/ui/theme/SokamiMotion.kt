package com.mashiro.sokami.ui.theme

import android.provider.Settings
import androidx.compose.animation.core.AnimationSpec
import androidx.compose.animation.core.FiniteAnimationSpec
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.snap
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.material3.ExperimentalMaterial3ExpressiveApi
import androidx.compose.material3.MotionScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner

/**
 * Sokami's Material 3 Expressive motion language (Android 14+ / M3E 1.6).
 * Pair spatial springs (bounce + responsive stiffness) for movement/size/shape with
 * critically damped effects springs for color/alpha, and degrade cleanly when
 * system animator scale is 0 (Reduce Motion).
 */
object SokamiMotion {
    /** Expressive spatial spring for container/card bounds & morphs. */
    fun <T> satinSpatial(reducedMotion: Boolean = false): FiniteAnimationSpec<T> =
        if (reducedMotion) snap() else spring(
            dampingRatio = 0.78f,
            stiffness = 420f,
        )

    /** Snappy tactile press spring for buttons & interactive pills. */
    fun <T> pressSpring(reducedMotion: Boolean = false): FiniteAnimationSpec<T> =
        if (reducedMotion) snap() else spring(
            dampingRatio = 0.65f,
            stiffness = 700f,
        )

    /** Ultra-crisp snap for segmented selection & morphing badges. */
    fun <T> snapSpatial(reducedMotion: Boolean = false): FiniteAnimationSpec<T> =
        if (reducedMotion) snap() else spring(
            dampingRatio = 0.72f,
            stiffness = 560f,
        )

    /** Gentle morph spring for hero emblems & status polygon transitions. */
    fun <T> morphSpring(reducedMotion: Boolean = false): FiniteAnimationSpec<T> =
        if (reducedMotion) snap() else spring(
            dampingRatio = Spring.DampingRatioLowBouncy,
            stiffness = 260f,
        )

    /** Smooth Local <-> Remote color identity crossfade (450ms). */
    fun colorIdentityMorph(reducedMotion: Boolean = false): AnimationSpec<Color> =
        if (reducedMotion) snap() else tween(durationMillis = 450)

    /** Fast focus-ring / interactive tint transition (150ms). */
    fun quickEffects(reducedMotion: Boolean = false): FiniteAnimationSpec<Color> =
        if (reducedMotion) snap() else tween(durationMillis = 150)

    /** Fast float transition for rotating chevrons & progress bars (180ms). */
    fun quickFloat(reducedMotion: Boolean = false): FiniteAnimationSpec<Float> =
        if (reducedMotion) snap() else tween(durationMillis = 180)
}

/** True when the user disabled system animations (Animator duration scale == 0). */
val LocalReducedMotion = staticCompositionLocalOf { false }

@Composable
fun rememberSystemReducedMotion(): Boolean {
    val context = LocalContext.current
    val lifecycleOwner = LocalLifecycleOwner.current
    fun readScaleZero(): Boolean = runCatching {
        Settings.Global.getFloat(context.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f) == 0f
    }.getOrDefault(false)

    var reduced by remember(context) { mutableStateOf(readScaleZero()) }
    DisposableEffect(lifecycleOwner, context) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) {
                reduced = readScaleZero()
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }
    return reduced
}

/** MotionScheme that respects Reduce Motion by snapping spatial and fading quickly on effects. */
@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@Immutable
internal object ReducedMotionScheme : MotionScheme {
    override fun <T> defaultSpatialSpec(): FiniteAnimationSpec<T> = snap()
    override fun <T> fastSpatialSpec(): FiniteAnimationSpec<T> = snap()
    override fun <T> slowSpatialSpec(): FiniteAnimationSpec<T> = snap()
    override fun <T> defaultEffectsSpec(): FiniteAnimationSpec<T> = tween(durationMillis = 80)
    override fun <T> fastEffectsSpec(): FiniteAnimationSpec<T> = tween(durationMillis = 50)
    override fun <T> slowEffectsSpec(): FiniteAnimationSpec<T> = tween(durationMillis = 120)
}

@OptIn(ExperimentalMaterial3ExpressiveApi::class)
internal fun sokamiMotionScheme(reducedMotion: Boolean): MotionScheme =
    if (reducedMotion) ReducedMotionScheme else MotionScheme.expressive()
