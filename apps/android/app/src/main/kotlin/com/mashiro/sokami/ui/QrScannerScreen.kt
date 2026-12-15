package com.mashiro.sokami.ui

import android.Manifest
import android.app.Activity
import android.content.pm.PackageManager
import android.graphics.BitmapFactory
import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.camera.compose.CameraXViewfinder
import androidx.camera.core.Camera
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import androidx.camera.core.Preview
import androidx.camera.core.SurfaceRequest
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.displayCutout
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.CompositingStrategy
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.core.view.WindowCompat
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.google.zxing.BarcodeFormat
import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.PlanarYUVLuminanceSource
import com.google.zxing.RGBLuminanceSource
import com.google.zxing.common.HybridBinarizer
import com.google.zxing.qrcode.QRCodeReader
import com.mashiro.sokami.core.PairingQrCodec
import com.mashiro.sokami.ui.R as UiR
import com.mashiro.sokami.ui.kit.SokamiIcons
import com.mashiro.sokami.ui.kit.SokamiOutlinedButton
import com.mashiro.sokami.ui.kit.SokamiPrimaryButton
import com.mashiro.sokami.ui.kit.SokamiToggleIconButton
import com.mashiro.sokami.ui.kit.sokamiPressScale
import com.mashiro.sokami.ui.theme.LocalReducedMotion
import com.mashiro.sokami.ui.theme.LocalSokamiHaptics
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Pure Jetpack Compose QR Pairing Scanner using `CameraXViewfinder` (camera-compose 1.7.0)
 * + ZXing `QRCodeReader` + gallery image fallback + torch toggle.
 * Decodes `sokami://pair?origin=...&code=...` via [PairingQrCodec].
 */
@Composable
fun ComposeQrScannerScreen(
    onScanned: (origin: String, code: String) -> Unit,
    onClose: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current
    val view = LocalView.current
    val lifecycleOwner = LocalLifecycleOwner.current
    val cs = MaterialTheme.colorScheme
    val haptics = LocalSokamiHaptics.current
    val scope = rememberCoroutineScope()

    // QR scanner canvas is always dark black -> force light status/nav bar icons even in Light theme and restore on exit!
    DisposableEffect(view) {
        val window = (context as? Activity)?.window
        val controller = window?.let { WindowCompat.getInsetsController(it, view) }
        val prevLightStatus = controller?.isAppearanceLightStatusBars
        val prevLightNav = controller?.isAppearanceLightNavigationBars
        controller?.isAppearanceLightStatusBars = false
        controller?.isAppearanceLightNavigationBars = false
        onDispose {
            if (prevLightStatus != null) controller.isAppearanceLightStatusBars = prevLightStatus
            if (prevLightNav != null) controller.isAppearanceLightNavigationBars = prevLightNav
        }
    }

    var hasCameraPermission by remember {
        mutableStateOf(
            ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED,
        )
    }
    var surfaceRequest by remember { mutableStateOf<SurfaceRequest?>(null) }
    var boundCamera by remember { mutableStateOf<Camera?>(null) }
    var torchEnabled by remember { mutableStateOf(false) }
    var errorMessage by remember { mutableStateOf<String?>(null) }
    val delivered = remember { AtomicBoolean(false) }

    val invalidQrText = stringResource(UiR.string.qr_scanner_invalid)
    val reducedMotion = LocalReducedMotion.current

    LaunchedEffect(errorMessage) {
        if (errorMessage != null) {
            delay(3_000L)
            errorMessage = null
        }
    }

    val handleDecodedPayload: (String) -> Unit = { raw ->
        val parsed = PairingQrCodec.parse(raw)
        if (parsed.isSuccess) {
            if (delivered.compareAndSet(false, true)) {
                val payload = parsed.getOrThrow()
                haptics.confirm()
                onScanned(payload.origin, payload.code)
            }
        } else {
            errorMessage = invalidQrText
        }
    }

    val permLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        hasCameraPermission = granted
    }

    val galleryPicker = rememberLauncherForActivityResult(ActivityResultContracts.GetContent()) { uri: Uri? ->
        if (uri == null) return@rememberLauncherForActivityResult
        scope.launch {
            val raw = withContext(Dispatchers.IO) { decodeQrFromImageUri(context, uri) }
            if (raw != null) {
                handleDecodedPayload(raw)
            } else {
                haptics.reject()
                errorMessage = invalidQrText
            }
        }
    }

    LaunchedEffect(Unit) {
        if (!hasCameraPermission) {
            permLauncher.launch(Manifest.permission.CAMERA)
        }
    }

    val analyzerExecutor = remember { Executors.newSingleThreadExecutor() }
    DisposableEffect(Unit) {
        onDispose { analyzerExecutor.shutdown() }
    }

    DisposableEffect(hasCameraPermission, lifecycleOwner) {
        if (!hasCameraPermission) {
            onDispose {}
        } else {
            val providerFuture = ProcessCameraProvider.getInstance(context)
            val mainExec = ContextCompat.getMainExecutor(context)
            var providerRef: ProcessCameraProvider? = null
            providerFuture.addListener(
                {
                    val provider = runCatching { providerFuture.get() }.getOrNull() ?: return@addListener
                    providerRef = provider
                    val preview = Preview.Builder().build().apply {
                        setSurfaceProvider { req -> surfaceRequest = req }
                    }
                    val reader = QRCodeReader()
                    val hints = mapOf(
                        DecodeHintType.POSSIBLE_FORMATS to listOf(BarcodeFormat.QR_CODE),
                        DecodeHintType.TRY_HARDER to true,
                        DecodeHintType.ALSO_INVERTED to true,
                    )
                    // Reuse a single luminance buffer across camera frames on analyzerExecutor (zero per-frame GC churn!)
                    var yuvBuffer = ByteArray(0)
                    val analysis = ImageAnalysis.Builder()
                        .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
                        .build()
                        .apply {
                            setAnalyzer(analyzerExecutor) { proxy ->
                                try {
                                    if (!delivered.get()) {
                                        val plane = proxy.planes.firstOrNull()
                                        if (plane != null) {
                                            val needed = plane.buffer.remaining()
                                            if (yuvBuffer.size < needed) {
                                                yuvBuffer = ByteArray(needed)
                                            }
                                            decodeQrFromProxy(proxy, plane, yuvBuffer, needed, reader, hints)?.let { text ->
                                                mainExec.execute { handleDecodedPayload(text) }
                                            }
                                        }
                                    }
                                } finally {
                                    proxy.close()
                                }
                            }
                        }
                    try {
                        provider.unbindAll()
                        boundCamera = provider.bindToLifecycle(
                            lifecycleOwner,
                            CameraSelector.DEFAULT_BACK_CAMERA,
                            preview,
                            analysis,
                        )
                    } catch (_: Throwable) {
                        // Camera binding can fail transiently on lifecycle transition.
                    }
                },
                mainExec,
            )
            onDispose {
                try {
                    providerRef?.unbindAll()
                } catch (_: Throwable) {
                    // Best-effort camera cleanup on dispose.
                }
                boundCamera = null
                surfaceRequest = null
            }
        }
    }

    Box(
        modifier = modifier
            .fillMaxSize()
            .background(Color.Black),
    ) {
        if (hasCameraPermission) {
            surfaceRequest?.let { req ->
                CameraXViewfinder(
                    surfaceRequest = req,
                    modifier = Modifier.fillMaxSize(),
                )
            }
            // Expressive rounded-rect cutout viewfinder overlay (guaranteed luminous contrast on dark camera feed)
            val viewfinderAccent = if (cs.primary.luminance() > 0.35f) cs.primary else Color.White
            Canvas(
                modifier = Modifier
                    .fillMaxSize()
                    .graphicsLayer(compositingStrategy = CompositingStrategy.Offscreen),
            ) {
                drawRect(Color.Black.copy(alpha = 0.58f))
                val maxSafeHeight = (size.height - 280.dp.toPx()).coerceAtLeast(140.dp.toPx())
                val boxSize = minOf(size.width * 0.66f, maxSafeHeight, 300.dp.toPx())
                val left = (size.width - boxSize) / 2f
                val top = (size.height - boxSize) / 2f
                val corner = CornerRadius(28.dp.toPx(), 28.dp.toPx())
                drawRoundRect(
                    color = Color.Transparent,
                    topLeft = Offset(left, top),
                    size = Size(boxSize, boxSize),
                    cornerRadius = corner,
                    blendMode = BlendMode.Clear,
                )
                drawRoundRect(
                    color = viewfinderAccent.copy(alpha = 0.92f),
                    topLeft = Offset(left, top),
                    size = Size(boxSize, boxSize),
                    cornerRadius = corner,
                    style = Stroke(width = 2.75.dp.toPx()),
                )
            }
        } else {
            Column(
                modifier = Modifier
                    .fillMaxSize()
                    .padding(32.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.Center,
            ) {
                Icon(SokamiIcons.Camera, contentDescription = null, tint = Color.White, modifier = Modifier.size(48.dp))
                Spacer(Modifier.height(16.dp))
                Text(
                    text = stringResource(UiR.string.qr_scanner_camera_denied),
                    style = MaterialTheme.typography.bodyLarge,
                    color = Color.White,
                    textAlign = TextAlign.Center,
                )
                Spacer(Modifier.height(20.dp))
                Surface(
                    onClick = {
                        haptics.click()
                        permLauncher.launch(Manifest.permission.CAMERA)
                    },
                    shape = CircleShape,
                    color = Color.White,
                    contentColor = Color(0xFF111114),
                ) {
                    Text(
                        text = stringResource(UiR.string.qr_scanner_grant_camera),
                        style = MaterialTheme.typography.labelLarge,
                        fontWeight = FontWeight.SemiBold,
                        modifier = Modifier.padding(horizontal = 24.dp, vertical = 13.dp),
                    )
                }
            }
        }

        // Top Bar Scrim + Controls (matching 48dp dark translucent circular Back & Torch buttons)
        Box(
            modifier = Modifier
                .align(Alignment.TopCenter)
                .fillMaxWidth()
                .background(
                    Brush.verticalGradient(
                        colors = listOf(Color.Black.copy(alpha = 0.72f), Color.Transparent),
                    ),
                ),
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .windowInsetsPadding(WindowInsets.displayCutout.only(WindowInsetsSides.Horizontal))
                    .statusBarsPadding()
                    .padding(horizontal = 16.dp, vertical = 12.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                val closeInteraction = remember { MutableInteractionSource() }
                Surface(
                    onClick = {
                        haptics.click()
                        onClose()
                    },
                    interactionSource = closeInteraction,
                    shape = CircleShape,
                    color = Color.Black.copy(alpha = 0.55f),
                    contentColor = Color.White,
                    border = BorderStroke(0.75.dp, Color.White.copy(alpha = 0.22f)),
                    modifier = Modifier
                        .size(48.dp)
                        .sokamiPressScale(closeInteraction, reducedMotion = reducedMotion),
                ) {
                    Box(contentAlignment = Alignment.Center) {
                        Icon(SokamiIcons.ArrowBack, contentDescription = stringResource(UiR.string.action_back), modifier = Modifier.size(20.dp))
                    }
                }
                Text(
                    text = stringResource(UiR.string.qr_scanner_title),
                    style = MaterialTheme.typography.titleMedium,
                    fontWeight = FontWeight.SemiBold,
                    color = Color.White,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    textAlign = TextAlign.Center,
                    modifier = Modifier.weight(1f),
                )
                val hasFlash = boundCamera?.cameraInfo?.hasFlashUnit() == true
                val torchInteraction = remember { MutableInteractionSource() }
                Surface(
                    onClick = {
                        if (hasFlash) {
                            val next = !torchEnabled
                            haptics.toggle(next)
                            torchEnabled = next
                            boundCamera?.cameraControl?.enableTorch(next)
                        }
                    },
                    enabled = hasFlash,
                    interactionSource = torchInteraction,
                    shape = CircleShape,
                    color = when {
                        torchEnabled -> Color.White
                        hasFlash -> Color.Black.copy(alpha = 0.55f)
                        else -> Color.Black.copy(alpha = 0.30f)
                    },
                    contentColor = when {
                        torchEnabled -> Color(0xFF111114)
                        hasFlash -> Color.White
                        else -> Color.White.copy(alpha = 0.38f)
                    },
                    border = BorderStroke(0.75.dp, Color.White.copy(alpha = if (hasFlash) 0.22f else 0.10f)),
                    modifier = Modifier
                        .size(48.dp)
                        .sokamiPressScale(torchInteraction, enabled = hasFlash, reducedMotion = reducedMotion),
                ) {
                    Box(contentAlignment = Alignment.Center) {
                        Icon(SokamiIcons.FlashOn, contentDescription = stringResource(UiR.string.qr_scanner_torch), modifier = Modifier.size(20.dp))
                    }
                }
            }
        }

        // Bottom Hint & Pick-From-Gallery Pill
        Column(
            modifier = Modifier
                .align(Alignment.BottomCenter)
                .fillMaxWidth()
                .windowInsetsPadding(WindowInsets.displayCutout.only(WindowInsetsSides.Horizontal))
                .navigationBarsPadding()
                .padding(horizontal = 24.dp, vertical = 24.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            AnimatedVisibility(
                visible = errorMessage != null,
                enter = fadeIn(),
                exit = fadeOut(),
            ) {
                errorMessage?.let { err ->
                    Surface(shape = RoundedCornerShape(14.dp), color = cs.errorContainer) {
                        Text(
                            text = err,
                            style = MaterialTheme.typography.labelLarge,
                            color = cs.onErrorContainer,
                            modifier = Modifier.padding(horizontal = 14.dp, vertical = 8.dp),
                        )
                    }
                }
            }
            Text(
                text = stringResource(UiR.string.qr_scanner_hint),
                style = MaterialTheme.typography.bodyMedium,
                color = Color.White.copy(alpha = 0.9f),
                textAlign = TextAlign.Center,
            )
            val galleryInteraction = remember { MutableInteractionSource() }
            Surface(
                onClick = {
                    haptics.click()
                    galleryPicker.launch("image/*")
                },
                interactionSource = galleryInteraction,
                shape = CircleShape,
                color = Color.Black.copy(alpha = 0.62f),
                contentColor = Color.White,
                border = BorderStroke(1.dp, Color.White.copy(alpha = 0.35f)),
                modifier = Modifier.sokamiPressScale(galleryInteraction, reducedMotion = reducedMotion),
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 20.dp, vertical = 12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Icon(SokamiIcons.Image, contentDescription = null, modifier = Modifier.size(18.dp))
                    Text(
                        text = stringResource(UiR.string.qr_scanner_from_gallery),
                        style = MaterialTheme.typography.labelLarge,
                    )
                }
            }
        }
    }
}

private fun decodeQrFromProxy(
    proxy: ImageProxy,
    plane: ImageProxy.PlaneProxy,
    reusableBuffer: ByteArray,
    length: Int,
    reader: QRCodeReader,
    hints: Map<DecodeHintType, Any>,
): String? {
    plane.buffer.get(reusableBuffer, 0, length)
    val source = PlanarYUVLuminanceSource(
        reusableBuffer,
        plane.rowStride,
        proxy.height,
        0,
        0,
        proxy.width,
        proxy.height,
        false,
    )
    return runCatching {
        reader.decode(BinaryBitmap(HybridBinarizer(source)), hints).text
    }.getOrNull().also { reader.reset() }
}

private fun decodeQrFromImageUri(context: android.content.Context, uri: Uri): String? = runCatching {
    val maxDim = 1280
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    val boundsStream = context.contentResolver.openInputStream(uri) ?: return null
    boundsStream.use { BitmapFactory.decodeStream(it, null, bounds) }
    if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
    var sampleSize = 1
    while (bounds.outWidth / (sampleSize * 2) >= maxDim || bounds.outHeight / (sampleSize * 2) >= maxDim) {
        sampleSize *= 2
    }
    val decodeOpts = BitmapFactory.Options().apply { inSampleSize = sampleSize }
    val bmp = context.contentResolver.openInputStream(uri)?.use {
        BitmapFactory.decodeStream(it, null, decodeOpts)
    } ?: return null
    try {
        val pixels = IntArray(bmp.width * bmp.height)
        bmp.getPixels(pixels, 0, bmp.width, 0, 0, bmp.width, bmp.height)
        val source = RGBLuminanceSource(bmp.width, bmp.height, pixels)
        val hints = mapOf(
            DecodeHintType.POSSIBLE_FORMATS to listOf(BarcodeFormat.QR_CODE),
            DecodeHintType.TRY_HARDER to true,
            DecodeHintType.ALSO_INVERTED to true,
        )
        QRCodeReader().decode(BinaryBitmap(HybridBinarizer(source)), hints).text
    } finally {
        bmp.recycle()
    }
}.getOrNull()
