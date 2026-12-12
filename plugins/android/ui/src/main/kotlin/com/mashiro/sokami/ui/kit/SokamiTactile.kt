package com.mashiro.sokami.ui.kit

import androidx.compose.animation.core.Animatable
import androidx.compose.foundation.interaction.InteractionSource
import androidx.compose.foundation.interaction.PressInteraction
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.layout.Measurable
import androidx.compose.ui.layout.MeasureResult
import androidx.compose.ui.layout.MeasureScope
import androidx.compose.ui.node.LayoutModifierNode
import androidx.compose.ui.node.ModifierNodeElement
import androidx.compose.ui.platform.InspectorInfo
import androidx.compose.ui.unit.Constraints
import com.mashiro.sokami.ui.theme.SokamiMotion
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch

/**
 * Zero-recomposition `Modifier.Node` tactile press-scale spring (inspired by Koyomi MIT).
 * Observes a shared [InteractionSource] so it NEVER consumes pointer events and preserves
 * Material 3 Ripple / InsetFocusRing indication completely untouched, while animating scale
 * smoothly on the graphicsLayer with spring overshoot on release.
 */
fun Modifier.sokamiPressScale(
    interactionSource: InteractionSource,
    enabled: Boolean = true,
    pressedScale: Float = 0.96f,
    reducedMotion: Boolean = false,
): Modifier = this then SokamiPressScaleElement(
    interactionSource = interactionSource,
    enabled = enabled,
    pressedScale = pressedScale,
    reducedMotion = reducedMotion,
)

private data class SokamiPressScaleElement(
    val interactionSource: InteractionSource,
    val enabled: Boolean,
    val pressedScale: Float,
    val reducedMotion: Boolean,
) : ModifierNodeElement<SokamiPressScaleNode>() {
    override fun create(): SokamiPressScaleNode = SokamiPressScaleNode(
        interactionSource = interactionSource,
        enabled = enabled,
        pressedScale = pressedScale,
        reducedMotion = reducedMotion,
    )

    override fun update(node: SokamiPressScaleNode) {
        node.updateProps(interactionSource, enabled, pressedScale, reducedMotion)
    }

    override fun InspectorInfo.inspectableProperties() {
        name = "sokamiPressScale"
        properties["enabled"] = enabled
        properties["pressedScale"] = pressedScale
    }
}

private class SokamiPressScaleNode(
    private var interactionSource: InteractionSource,
    private var enabled: Boolean,
    private var pressedScale: Float,
    private var reducedMotion: Boolean,
) : Modifier.Node(), LayoutModifierNode {
    private val scale = Animatable(1f)
    private var collectJob: Job? = null
    private var animJob: Job? = null

    override fun onAttach() {
        startCollecting()
    }

    override fun onDetach() {
        collectJob?.cancel()
        collectJob = null
        animJob?.cancel()
        animJob = null
    }

    fun updateProps(
        newSource: InteractionSource,
        newEnabled: Boolean,
        newPressedScale: Float,
        newReducedMotion: Boolean,
    ) {
        val sourceChanged = newSource != interactionSource
        interactionSource = newSource
        enabled = newEnabled
        pressedScale = newPressedScale
        reducedMotion = newReducedMotion
        if (!enabled && scale.value != 1f) {
            animateTo(1f)
        }
        if (sourceChanged && isAttached) {
            startCollecting()
        }
    }

    private fun startCollecting() {
        collectJob?.cancel()
        collectJob = coroutineScope.launch {
            var pressCount = 0
            interactionSource.interactions.collect { interaction ->
                when (interaction) {
                    is PressInteraction.Press -> {
                        pressCount++
                        if (enabled && !reducedMotion) animateTo(pressedScale)
                    }
                    is PressInteraction.Release, is PressInteraction.Cancel -> {
                        pressCount = (pressCount - 1).coerceAtLeast(0)
                        if (pressCount == 0) animateTo(1f)
                    }
                }
            }
        }
    }

    private fun animateTo(target: Float) {
        animJob?.cancel()
        animJob = coroutineScope.launch {
            if (reducedMotion) {
                scale.snapTo(target)
            } else {
                scale.animateTo(target, animationSpec = SokamiMotion.pressSpring())
            }
        }
    }

    override fun MeasureScope.measure(measurable: Measurable, constraints: Constraints): MeasureResult {
        val placeable = measurable.measure(constraints)
        return layout(placeable.width, placeable.height) {
            placeable.placeWithLayer(0, 0) {
                val s = scale.value
                scaleX = s
                scaleY = s
                transformOrigin = TransformOrigin.Center
            }
        }
    }
}
