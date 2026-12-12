package com.mashiro.sokami.ui.theme

import android.content.Context
import android.os.VibrationAttributes
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import android.provider.Settings
import android.view.HapticFeedbackConstants
import android.view.View
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.remember
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import kotlin.math.roundToInt

/**
 * Android 14+ (minSdk 34) expressive tactile haptics engine.
 * Combines `View.performHapticFeedback(HapticFeedbackConstants.*)` with hardware
 * `VibrationEffect.Composition` primitives wrapped in `VibrationAttributes.USAGE_TOUCH`
 * and strictly honoring system Touch Feedback (`Settings.System.HAPTIC_FEEDBACK_ENABLED`).
 */
@Immutable
class SokamiHaptics(
    private val view: View?,
    private val vibrator: Vibrator?,
) {
    private val touchAttributes: VibrationAttributes =
        VibrationAttributes.createForUsage(VibrationAttributes.USAGE_TOUCH)

    private val supportsLowTick: Boolean = runCatching {
        vibrator?.areAllPrimitivesSupported(VibrationEffect.Composition.PRIMITIVE_LOW_TICK) == true
    }.getOrDefault(false)

    private val supportsRise: Boolean = runCatching {
        vibrator?.areAllPrimitivesSupported(VibrationEffect.Composition.PRIMITIVE_QUICK_RISE) == true
    }.getOrDefault(false)

    private val supportsThud: Boolean = runCatching {
        vibrator?.areAllPrimitivesSupported(VibrationEffect.Composition.PRIMITIVE_THUD) == true
    }.getOrDefault(false)

    @Suppress("DEPRECATION")
    private fun isSystemTouchHapticsEnabled(): Boolean {
        val ctx = view?.context ?: return false
        return runCatching {
            Settings.System.getInt(ctx.contentResolver, Settings.System.HAPTIC_FEEDBACK_ENABLED, 1) != 0
        }.getOrDefault(true)
    }

    private fun vibrateTouch(effect: VibrationEffect) {
        val v = vibrator ?: return
        if (!isSystemTouchHapticsEnabled()) return
        try {
            v.vibrate(effect, touchAttributes)
        } catch (_: Throwable) {
            // Ignore hardware vibrator rejection on restricted OEM builds.
        }
    }

    /** Subtle click for secondary pills, drawer rows, and icon buttons. */
    fun click() {
        view?.performHapticFeedback(HapticFeedbackConstants.CONTEXT_CLICK)
    }

    /** Expressive toggle on/off feedback for switches, chips, and connected toggle groups. */
    fun toggle(checked: Boolean) {
        val code = if (checked) HapticFeedbackConstants.TOGGLE_ON else HapticFeedbackConstants.TOGGLE_OFF
        view?.performHapticFeedback(code)
    }

    /** Crisp mechanical notch tick for segmented selectors and discrete step changes. */
    fun segmentTick() {
        if (supportsLowTick && vibrator != null) {
            vibrateTouch(
                VibrationEffect.startComposition()
                    .addPrimitive(VibrationEffect.Composition.PRIMITIVE_LOW_TICK, 0.55f)
                    .compose(),
            )
        } else {
            view?.performHapticFeedback(HapticFeedbackConstants.SEGMENT_TICK)
        }
    }

    /** Subtle rapid tick for continuous sliders so drags feel silky rather than buzzy. */
    fun frequentTick() {
        view?.performHapticFeedback(HapticFeedbackConstants.SEGMENT_FREQUENT_TICK)
    }

    /** Gesture threshold activation (swipe-to-pin, drag snap, pull-to-refresh). */
    fun thresholdActivate() {
        view?.performHapticFeedback(HapticFeedbackConstants.GESTURE_THRESHOLD_ACTIVATE)
    }

    /** Gesture threshold deactivation (pulling back below release threshold). */
    fun thresholdDeactivate() {
        view?.performHapticFeedback(HapticFeedbackConstants.GESTURE_THRESHOLD_DEACTIVATE)
    }

    /** Positive completion / send / approval confirmation with subtle rising resonance. */
    fun confirm() {
        if (supportsRise && vibrator != null) {
            vibrateTouch(
                VibrationEffect.startComposition()
                    .addPrimitive(VibrationEffect.Composition.PRIMITIVE_QUICK_RISE, 0.5f)
                    .compose(),
            )
        } else {
            view?.performHapticFeedback(HapticFeedbackConstants.CONFIRM)
        }
    }

    /** Negative / error / denial / emergency stop tactile thud. */
    fun reject() {
        if (supportsThud && vibrator != null) {
            vibrateTouch(
                VibrationEffect.startComposition()
                    .addPrimitive(VibrationEffect.Composition.PRIMITIVE_THUD, 0.7f)
                    .compose(),
            )
        } else {
            view?.performHapticFeedback(HapticFeedbackConstants.REJECT)
        }
    }

    /** Firm long-press detent for message action toolbar & hold-to-reveal. */
    fun longPress() {
        view?.performHapticFeedback(HapticFeedbackConstants.LONG_PRESS)
    }

    companion object {
        val NoOp = SokamiHaptics(view = null, vibrator = null)
    }
}

val LocalSokamiHaptics = staticCompositionLocalOf { SokamiHaptics.NoOp }

@Composable
fun rememberSokamiHaptics(): SokamiHaptics {
    val view = LocalView.current
    val context = LocalContext.current
    return remember(view, context) {
        val vibrator = runCatching {
            val vm = context.getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as? VibratorManager
            vm?.defaultVibrator?.takeIf { it.hasVibrator() }
        }.getOrNull()
        SokamiHaptics(view = view, vibrator = vibrator)
    }
}

/** Tracks discrete notches on a continuous slider so each step emits one crisp tick. */
class SliderTickTracker(private val steps: Int) {
    private var lastBucket: Int = Int.MIN_VALUE

    fun onValueChange(fraction: Float, haptics: SokamiHaptics) {
        val bucket = (fraction.coerceIn(0f, 1f) * steps).roundToInt()
        if (lastBucket != Int.MIN_VALUE && bucket != lastBucket) {
            if (steps > 10) haptics.frequentTick() else haptics.segmentTick()
        }
        lastBucket = bucket
    }
}
