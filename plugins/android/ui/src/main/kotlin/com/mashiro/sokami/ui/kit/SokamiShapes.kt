package com.mashiro.sokami.ui.kit

import android.graphics.Matrix
import android.graphics.Path
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.size
import androidx.compose.material3.ExperimentalMaterial3ExpressiveApi
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialShapes
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.State
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Outline
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.asComposePath
import androidx.compose.ui.graphics.drawscope.clipPath
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.graphics.shapes.Morph
import androidx.graphics.shapes.RoundedPolygon
import androidx.graphics.shapes.toPath
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.mashiro.sokami.core.BackendKind
import com.mashiro.sokami.ui.theme.LocalReducedMotion
import com.mashiro.sokami.ui.theme.LocalSokamiColors
import com.mashiro.sokami.ui.theme.LocalSokamiHaptics
import com.mashiro.sokami.ui.theme.SokamiMotion
import kotlinx.coroutines.launch
import kotlin.math.abs

/**
 * Semantic Material 3 Expressive shape registry (`MaterialShapes` — official expressive polygons).
 * Cached as singletons so zero polygon geometry is rebuilt during scrolling or recomposition.
 */
@OptIn(ExperimentalMaterial3ExpressiveApi::class)
object SokamiShapes {
    // Polygons (for zero-allocation draw-phase Morphing)
    val PolyLocal: RoundedPolygon = MaterialShapes.Clover4Leaf
    val PolyRemote: RoundedPolygon = MaterialShapes.Gem
    val PolyIdle: RoundedPolygon = MaterialShapes.Cookie9Sided
    val PolyThinking: RoundedPolygon = MaterialShapes.Sunny
    val PolyGenerating: RoundedPolygon = MaterialShapes.Flower
    val PolyBurst: RoundedPolygon = MaterialShapes.SoftBurst
    val PolyFileTool: RoundedPolygon = MaterialShapes.Arch
    val PolyWebTool: RoundedPolygon = MaterialShapes.Slanted
    val PolyDeviceTool: RoundedPolygon = MaterialShapes.Ghostish
    val PolyDanger: RoundedPolygon = MaterialShapes.SoftBoom
    val PolySuccess: RoundedPolygon = MaterialShapes.Cookie7Sided
    val PolyCircle: RoundedPolygon = MaterialShapes.Circle
    val PolySwatch: RoundedPolygon = MaterialShapes.Cookie9Sided
    val PolyPentagon: RoundedPolygon = MaterialShapes.Pentagon
    val PolyPuffy: RoundedPolygon = MaterialShapes.Puffy

    val HeroCycle: List<RoundedPolygon> = listOf(
        MaterialShapes.Cookie9Sided,
        MaterialShapes.Flower,
        MaterialShapes.SoftBurst,
        MaterialShapes.Clover4Leaf,
        MaterialShapes.Gem,
        MaterialShapes.Sunny,
    )

    val SwarmPolygons: List<RoundedPolygon> = listOf(
        MaterialShapes.Clover4Leaf,
        MaterialShapes.Gem,
        MaterialShapes.Arch,
        MaterialShapes.Flower,
        MaterialShapes.Ghostish,
        MaterialShapes.Cookie6Sided,
        MaterialShapes.Pentagon,
        MaterialShapes.Puffy,
    )

    /** Non-composable, allocation-light Compose [Shape] backed by an official [RoundedPolygon]. */
    private class PolygonShape(private val polygon: RoundedPolygon) : Shape {
        override fun createOutline(size: Size, layoutDirection: LayoutDirection, density: Density): Outline {
            val androidPath = Path()
            polygon.toPath(androidPath)
            val matrix = Matrix().apply { setScale(size.width, size.height) }
            androidPath.transform(matrix)
            return Outline.Generic(androidPath.asComposePath())
        }
    }

    // Pre-built Compose Shapes for clip/background/Surface usage
    val LocalBadge: Shape by lazy { PolygonShape(PolyLocal) }
    val RemoteBadge: Shape by lazy { PolygonShape(PolyRemote) }
    val FileToolBadge: Shape by lazy { PolygonShape(PolyFileTool) }
    val WebToolBadge: Shape by lazy { PolygonShape(PolyWebTool) }
    val DeviceToolBadge: Shape by lazy { PolygonShape(PolyDeviceTool) }
    val DangerBadge: Shape by lazy { PolygonShape(PolyDanger) }
    val SuccessBadge: Shape by lazy { PolygonShape(PolySuccess) }
    val CookieBadge: Shape by lazy { PolygonShape(PolyIdle) }
    val SoftBurstBadge: Shape by lazy { PolygonShape(PolyBurst) }
    val FlowerBadge: Shape by lazy { PolygonShape(PolyGenerating) }
    val SunnyBadge: Shape by lazy { PolygonShape(PolyThinking) }
    val PentagonBadge: Shape by lazy { PolygonShape(PolyPentagon) }
    val PuffyBadge: Shape by lazy { PolygonShape(PolyPuffy) }

    private val SwarmShapes: List<Shape> by lazy { SwarmPolygons.map(::PolygonShape) }

    /** Maps a tool name to a semantic expressive `MaterialShapes` polygon silhouette. */
    fun toolShape(toolName: String): Shape {
        val n = toolName.lowercase()
        return when {
            n.contains("file") || n.contains("workspace") || n.contains("saf") || n.contains("trash") || n.contains("move") -> FileToolBadge
            n.contains("web") || n.contains("fetch") || n.contains("mcp") || n.contains("http") -> WebToolBadge
            n.contains("screen") || n.contains("display") || n.contains("app") || n.contains("notif") || n.contains("clip") -> DeviceToolBadge
            else -> CookieBadge
        }
    }

    /** Deterministic expressive avatar shape for a Swarm agent member name. */
    fun swarmAvatarShape(memberName: String): Shape {
        val idx = abs(memberName.hashCode()) % SwarmShapes.size
        return SwarmShapes[idx]
    }
}

/**
 * Iconic Material 3 Expressive shaped icon container (`40dp` default) used in Settings Hub,
 * Capabilities, Landing Bento Cards, and Drawer headers.
 */
@Composable
fun SokamiShapeBadge(
    icon: ImageVector,
    shape: Shape,
    containerColor: Color,
    contentColor: Color,
    modifier: Modifier = Modifier,
    size: Dp = 40.dp,
    iconSize: Dp = 19.dp,
) {
    Box(
        modifier = modifier
            .size(size)
            .clip(shape)
            .background(containerColor),
        contentAlignment = Alignment.Center,
    ) {
        Icon(
            imageVector = icon,
            contentDescription = null,
            tint = contentColor,
            modifier = Modifier.size(iconSize),
        )
    }
}

/**
 * Draw-phase zero-allocation `Morph` container (inspired by Koyomi MIT).
 * Reuses one Android [Path] + [Matrix] per instance, emitting minimal allocations during 60/120Hz morphing.
 */
@Composable
fun MorphingPolygonBox(
    start: RoundedPolygon,
    end: RoundedPolygon,
    progress: () -> Float,
    color: Color,
    modifier: Modifier = Modifier,
    rotationDegrees: () -> Float = { 0f },
    contentAlignment: Alignment = Alignment.Center,
    content: @Composable BoxScope.() -> Unit = {},
) {
    val morph = remember(start, end) { Morph(start, end) }
    val androidPath = remember { Path() }
    val composePath = remember(androidPath) { androidPath.asComposePath() }
    val matrix = remember { Matrix() }

    Box(
        modifier = modifier,
        contentAlignment = contentAlignment,
    ) {
        Box(
            modifier = Modifier
                .matchParentSize()
                .graphicsLayer {
                    rotationZ = rotationDegrees()
                }
                .drawBehind {
                    val p = progress().coerceIn(0f, 1f)
                    androidPath.rewind()
                    morph.toPath(p, androidPath)
                    matrix.reset()
                    matrix.setScale(size.width, size.height)
                    androidPath.transform(matrix)
                    drawPath(path = composePath, color = color)
                },
        )
        content()
    }
}

/**
 * Layered interactive Hero Morphing Emblem for empty states & live previews:
 * - Soft counter-rotating `SoftBurst` ambient halo behind the crisp foreground polygon
 * - Gently rotates at idle and playfully morphs with bouncy spring + tactile haptics on tap!
 */
@Composable
fun SokamiHeroMorphEmblem(
    modifier: Modifier = Modifier,
    size: Dp = 96.dp,
    containerColor: Color = MaterialTheme.colorScheme.primaryContainer,
    haloColor: Color = containerColor.copy(alpha = 0.32f),
    active: Boolean = false,
    showHalo: Boolean = true,
    interactive: Boolean = true,
    onTap: (() -> Unit)? = null,
    content: @Composable BoxScope.() -> Unit,
) {
    val reducedMotion = LocalReducedMotion.current
    val haptics = LocalSokamiHaptics.current
    val lifecycleOwner = LocalLifecycleOwner.current
    val scope = rememberCoroutineScope()
    val cycle = SokamiShapes.HeroCycle

    var isResumed by remember(lifecycleOwner) {
        mutableStateOf(lifecycleOwner.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED))
    }
    DisposableEffect(lifecycleOwner) {
        val observer = LifecycleEventObserver { _, _ ->
            isResumed = lifecycleOwner.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }

    var fromIdx by remember { mutableIntStateOf(0) }
    var toIdx by remember { mutableIntStateOf(1) }
    val morphAnim = remember { Animatable(0f) }
    val interactionSource = remember { MutableInteractionSource() }

    // Continuous ambient rotation (28s gentle idle, 7s active) read deferred in graphicsLayer
    // so zero per-frame recompositions happen, and paused automatically when not RESUMED.
    val ambientAngleState: State<Float>? = if (!reducedMotion && isResumed) {
        val infinite = rememberInfiniteTransition(label = "heroRotation")
        infinite.animateFloat(
            initialValue = 0f,
            targetValue = 360f,
            animationSpec = infiniteRepeatable(
                animation = tween(
                    durationMillis = if (active) 7_000 else 28_000,
                    easing = LinearEasing,
                ),
                repeatMode = RepeatMode.Restart,
            ),
            label = "heroAngle",
        )
    } else {
        null
    }

    LaunchedEffect(active, reducedMotion, isResumed) {
        if (active && !reducedMotion && isResumed) {
            while (true) {
                if (morphAnim.value > 0.01f) {
                    fromIdx = toIdx
                    toIdx = (toIdx + 1) % cycle.size
                }
                morphAnim.snapTo(0f)
                morphAnim.animateTo(1f, animationSpec = SokamiMotion.morphSpring())
            }
        }
    }

    Box(
        modifier = modifier
            .size(if (showHalo) size * 1.18f else size)
            .then(
                if (interactive || onTap != null) {
                    Modifier
                        .sokamiPressScale(interactionSource, pressedScale = 0.92f, reducedMotion = reducedMotion)
                        .clickable(
                            interactionSource = interactionSource,
                            indication = null,
                        ) {
                            haptics.click()
                            onTap?.invoke()
                            if (!reducedMotion) {
                                scope.launch {
                                    if (morphAnim.value > 0.01f) {
                                        fromIdx = toIdx
                                        toIdx = (toIdx + 1) % cycle.size
                                    }
                                    morphAnim.snapTo(0f)
                                    morphAnim.animateTo(1f, animationSpec = SokamiMotion.morphSpring())
                                }
                            }
                        }
                } else {
                    Modifier
                },
            ),
        contentAlignment = Alignment.Center,
    ) {
        if (showHalo) {
            MorphingPolygonBox(
                start = SokamiShapes.PolyBurst,
                end = SokamiShapes.PolyGenerating,
                progress = {
                    if (reducedMotion) {
                        0f
                    } else if (toIdx % 2 == 1) {
                        morphAnim.value
                    } else {
                        1f - morphAnim.value
                    }
                },
                rotationDegrees = { if (reducedMotion) 0f else -(ambientAngleState?.value ?: 0f) * 0.65f },
                color = haloColor,
                modifier = Modifier.size(size * 1.18f),
            )
        }
        MorphingPolygonBox(
            start = cycle[fromIdx],
            end = cycle[toIdx],
            progress = { if (reducedMotion) 0f else morphAnim.value },
            rotationDegrees = { if (reducedMotion) 0f else (ambientAngleState?.value ?: 0f) },
            color = containerColor,
            modifier = Modifier.size(size),
            content = content,
        )
    }
}

/**
 * Signature Local (`Clover4Leaf`) <-> Remote (`Gem`) morphing badge.
 * Smoothly morphs geometry and color whenever the user switches backend!
 */
@Composable
fun SokamiBackendMorphBadge(
    backend: BackendKind,
    modifier: Modifier = Modifier,
    size: Dp = 32.dp,
    containerColor: Color = MaterialTheme.colorScheme.primaryContainer,
    content: @Composable BoxScope.() -> Unit,
) {
    val reducedMotion = LocalReducedMotion.current
    val progress by animateFloatAsState(
        targetValue = if (backend == BackendKind.REMOTE) 1f else 0f,
        animationSpec = if (reducedMotion) tween(0) else SokamiMotion.morphSpring(),
        label = "backendShapeMorph",
    )
    MorphingPolygonBox(
        start = SokamiShapes.PolyLocal,
        end = SokamiShapes.PolyRemote,
        progress = { progress },
        color = containerColor,
        modifier = modifier.size(size),
        content = content,
    )
}

/**
 * Authentic Android 16 Material You 3-Tone palette swatch:
 * draws top-half `primary`, bottom-left `secondaryContainer`, bottom-right `tertiary` clipped inside
 * a spring-morphing `Circle` <-> rotating `Cookie9Sided` polygon!
 */
@Composable
fun SokamiColorSwatchMorph(
    primaryColor: Color,
    secondaryColor: Color,
    tertiaryColor: Color,
    selected: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    size: Dp = 52.dp,
    contentDescription: String? = null,
    content: @Composable BoxScope.() -> Unit = {},
) {
    val reducedMotion = LocalReducedMotion.current
    val haptics = LocalSokamiHaptics.current
    val ringColor = LocalSokamiColors.current.border
    val interactionSource = remember { MutableInteractionSource() }
    val morph = remember { Morph(SokamiShapes.PolyCircle, SokamiShapes.PolySwatch) }
    val androidPath = remember { Path() }
    val composePath = remember(androidPath) { androidPath.asComposePath() }
    val matrix = remember { Matrix() }

    val morphProgress by animateFloatAsState(
        targetValue = if (selected) 1f else 0f,
        animationSpec = if (reducedMotion) tween(0) else SokamiMotion.snapSpatial(),
        label = "swatchMorph",
    )
    val rotation by animateFloatAsState(
        targetValue = if (selected) 20f else 0f,
        animationSpec = if (reducedMotion) tween(0) else SokamiMotion.satinSpatial(),
        label = "swatchRot",
    )

    Box(
        modifier = modifier
            .size(size)
            .sokamiPressScale(interactionSource, pressedScale = 0.90f, reducedMotion = reducedMotion)
            .then(
                if (contentDescription != null) {
                    Modifier.semantics { this.contentDescription = contentDescription }
                } else {
                    Modifier
                },
            )
            .selectable(
                selected = selected,
                interactionSource = interactionSource,
                indication = null,
                role = Role.RadioButton,
            ) {
                haptics.toggle(true)
                onClick()
            },
        contentAlignment = Alignment.Center,
    ) {
        Box(
            modifier = Modifier
                .matchParentSize()
                .graphicsLayer {
                    rotationZ = if (reducedMotion) 0f else rotation
                }
                .drawBehind {
                    val p = morphProgress.coerceIn(0f, 1f)
                    androidPath.rewind()
                    morph.toPath(p, androidPath)
                    matrix.reset()
                    matrix.setScale(this.size.width, this.size.height)
                    androidPath.transform(matrix)
                    clipPath(composePath) {
                        val halfW = this.size.width / 2f
                        val halfH = this.size.height / 2f
                        drawRect(color = primaryColor, topLeft = Offset.Zero, size = Size(this.size.width, halfH + 1f))
                        drawRect(color = secondaryColor, topLeft = Offset(0f, halfH), size = Size(halfW + 1f, halfH + 1f))
                        drawRect(color = tertiaryColor, topLeft = Offset(halfW, halfH), size = Size(halfW + 1f, halfH + 1f))
                    }
                    drawPath(
                        path = composePath,
                        color = ringColor,
                        style = androidx.compose.ui.graphics.drawscope.Stroke(width = 0.75.dp.toPx()),
                    )
                },
        )
        content()
    }
}
