package com.mashiro.sokami.ui.chat

import android.app.Activity
import android.content.ClipDescription
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.util.Base64
import android.view.WindowManager
import android.widget.Toast
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.shrinkVertically
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.role
import androidx.compose.ui.text.input.KeyboardCapitalization
import kotlinx.coroutines.delay
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.content.MediaType
import androidx.compose.foundation.content.consume
import androidx.compose.foundation.content.contentReceiver
import androidx.compose.foundation.content.hasMediaType
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.input.TextFieldLineLimits
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.clearText
import androidx.compose.foundation.text.input.setTextAndPlaceCursorAtEnd
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.produceState
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlin.math.roundToInt
import com.mashiro.sokami.core.ChatAttachment
import com.mashiro.sokami.core.modelText
import com.mashiro.sokami.core.DraftQuote
import com.mashiro.sokami.core.PermissionMode
import com.mashiro.sokami.core.QueueMode
import com.mashiro.sokami.core.QueuedMessageItem
import com.mashiro.sokami.core.SessionContextUsage
import com.mashiro.sokami.core.SkillEntry
import com.mashiro.sokami.ui.navigation.WorkspaceMentions
import com.mashiro.sokami.ui.R
import com.mashiro.sokami.ui.kit.SokamiCircularWavyProgress
import com.mashiro.sokami.ui.kit.SokamiExpressiveDialog
import com.mashiro.sokami.ui.kit.SokamiExpressiveMenu
import com.mashiro.sokami.ui.kit.SokamiIconButton
import com.mashiro.sokami.ui.kit.SokamiIcons
import com.mashiro.sokami.ui.kit.SokamiMenuAction
import com.mashiro.sokami.ui.kit.SokamiMenuGroup
import com.mashiro.sokami.ui.kit.SokamiModalBottomSheet
import com.mashiro.sokami.ui.kit.SokamiPrimaryButton
import com.mashiro.sokami.ui.kit.SokamiSplitButton
import com.mashiro.sokami.ui.kit.sokamiPressScale
import com.mashiro.sokami.ui.theme.LocalReducedMotion
import com.mashiro.sokami.ui.theme.LocalSokamiColors
import com.mashiro.sokami.ui.theme.LocalSokamiHaptics
import com.mashiro.sokami.ui.theme.SokamiMonoFontFamily
import com.mashiro.sokami.ui.theme.SokamiMotion
import com.mashiro.sokami.ui.theme.tabularNums
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.FlowPreview
import kotlinx.coroutines.flow.debounce
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.ByteArrayOutputStream
import java.util.UUID

/** Built-in slash commands supported directly in Sokami Android's composer. */
enum class BuiltinSlashCommand(val command: String) {
    CONTEXT("context"),
    COMPACT("compact"),
    NEW("new"),
    MODEL("model"),
    MODE("mode"),
    FILES("files"),
    STATS("stats"),
    EXPORT("export"),
}

internal fun parseBuiltinSlashCommand(raw: String): Pair<BuiltinSlashCommand, String>? {
    val trimmed = raw.trim()
    if (!trimmed.startsWith("/") || trimmed.contains('\n')) return null
    val withoutSlash = trimmed.removePrefix("/")
    val token = withoutSlash.substringBefore(' ').lowercase()
    val arg = withoutSlash.substringAfter(' ', "").trim()
    val matched = BuiltinSlashCommand.entries.firstOrNull { it.command == token } ?: return null
    return matched to arg
}

internal fun extractActiveAtMentionQuery(text: String, cursor: Int = text.length): String? {
    val safeCursor = cursor.coerceIn(0, text.length)
    val prefix = text.substring(0, safeCursor)
    val atIdx = prefix.lastIndexOf('@')
    if (atIdx < 0) return null
    if (atIdx > 0 && !prefix[atIdx - 1].isWhitespace()) return null
    val tail = prefix.substring(atIdx + 1)
    if (tail.any { it.isWhitespace() }) return null
    return tail
}

internal fun formatAtMentionToken(relativePath: String): String =
    if (relativePath.any { it.isWhitespace() }) "@\"$relativePath\"" else "@$relativePath"

internal fun replaceActiveAtMention(text: String, cursor: Int, relativePath: String): Pair<String, Int> {
    val safeCursor = cursor.coerceIn(0, text.length)
    val prefix = text.substring(0, safeCursor)
    val atIdx = prefix.lastIndexOf('@')
    if (atIdx < 0 || (atIdx > 0 && !prefix[atIdx - 1].isWhitespace())) {
        val token = formatAtMentionToken(relativePath)
        val sep = if (text.isEmpty() || text.endsWith(" ")) "" else " "
        val next = "$text$sep$token "
        return next to next.length
    }
    var endIdx = safeCursor
    while (endIdx < text.length && !text[endIdx].isWhitespace()) endIdx++
    val token = "${formatAtMentionToken(relativePath)} "
    val next = text.substring(0, atIdx) + token + text.substring(endIdx).trimStart(' ')
    return next to (atIdx + token.length)
}

private val AT_MENTION_EXTRACTOR_REGEX = Regex("""(?:^|\s)@(?:"([^"\r\n]+)"|([^\s@]+))""")

fun extractAtMentionPaths(text: String): List<String> =
    AT_MENTION_EXTRACTOR_REGEX.findAll(text)
        .mapNotNull { m ->
            val quoted = m.groupValues[1].trim()
            val bare = m.groupValues[2].trim().trimEnd(',', '.', ';', ':', ')', ']', '!', '?')
            val raw = quoted.ifEmpty { bare }
            raw.takeIf { it.isNotEmpty() && !it.startsWith("/") && !it.contains("..") }
        }
        .distinct()
        .toList()

/**
 * Flagship Floating Pill Composer built on Compose's modern state-based `TextFieldState`:
 * - Zero deprecated `OutlinedTextField(value, onValueChange)`!
 * - `contentReceiver` accepts Gboard clipboard image pastes AND auto-folds >2KB pasted text into `.txt` chips
 * - Live `/` built-in slash command & skill autocomplete popup + `@` workspace file mention picker
 * - Interactive `QueueDock` with Steer-now promote & remove buttons
 * - Live `ContextRing` pill opening the 6-bucket Context Inspector
 * - Mid-turn `SokamiSplitButton` (`[Stop | Steer / Queue]`) with 500ms anti-misclick settle guard
 * - Voice STT trigger, camera/gallery/file attach picker, fullscreen editor modal, and `KeepScreenOn` while generating
 */
@OptIn(ExperimentalFoundationApi::class, FlowPreview::class)
@Composable
fun FloatingPillComposer(
    textState: TextFieldState,
    attachments: List<ChatAttachment>,
    quotes: List<DraftQuote> = emptyList(),
    onRemoveQuote: (String) -> Unit = {},
    isRunning: Boolean,
    readOnly: Boolean,
    readOnlyMessage: String?,
    permissionMode: PermissionMode?,
    allowedModes: List<PermissionMode>,
    onRetryPermission: () -> Unit,
    contextUsage: SessionContextUsage?,
    queuedMessages: List<QueuedMessageItem>,
    skills: List<SkillEntry>,
    workspaceFiles: WorkspaceMentions = WorkspaceMentions(),
    isLocalBackend: Boolean = true,
    draftSessionKey: String = "",
    isVoiceListening: Boolean,
    onSend: (text: String, queueMode: QueueMode?) -> Unit,
    onSlashCommand: (BuiltinSlashCommand, String) -> Unit = { _, _ -> },
    onRequestWorkspaceFiles: (String?, Boolean) -> Unit = { _, _ -> },
    onStop: () -> Unit,
    onAttachImageFromGallery: () -> Unit,
    onAttachPhotoFromCamera: () -> Unit,
    onAttachDocument: () -> Unit,
    onAddPastedAttachment: (ChatAttachment) -> Unit,
    onRemoveAttachment: (String) -> Unit,
    onChangePermissionMode: (PermissionMode) -> Unit,
    onOpenContextInspector: () -> Unit,
    onPromoteQueued: suspend (String) -> Result<Unit>,
    onRemoveQueued: suspend (String) -> Result<Unit>,
    onToggleVoiceInput: () -> Unit,
    onDraftChanged: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current
    val haptics = LocalSokamiHaptics.current
    val scope = rememberCoroutineScope()
    val currentOnAddPastedAttachment by rememberUpdatedState(onAddPastedAttachment)

    var showAttachMenu by remember { mutableStateOf(false) }
    var showModeMenu by remember(draftSessionKey, permissionMode, allowedModes) { mutableStateOf(false) }
    var confirmFullAccess by remember { mutableStateOf(false) }
    var previewQuoteId by remember(draftSessionKey) { mutableStateOf<String?>(null) }
    var showFullscreenEditor by remember { mutableStateOf(false) }
    var lastSendClickAt by remember { mutableLongStateOf(0L) }

    // Keep screen awake cleanly while generating
    DisposableEffect(isRunning) {
        val window = (context as? Activity)?.window
        if (isRunning) {
            window?.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        }
        onDispose {
            window?.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        }
    }

    // Debounced draft persistence keyed on draftSessionKey so switching sessions cancels any
    // in-flight debounce for the previous session and never saves session B's text under session A's ID.
    val currentOnDraftChanged by rememberUpdatedState(onDraftChanged)
    LaunchedEffect(textState, draftSessionKey) {
        snapshotFlow { textState.text.toString() }
            .distinctUntilChanged()
            .drop(1)
            .debounce(450L)
            .collect { currentOnDraftChanged(it) }
    }

    val currentText = textState.text.toString()
    val cursorPos = textState.selection.start.coerceIn(0, currentText.length)
    val hasSendable = currentText.isNotBlank() || attachments.isNotEmpty() || quotes.isNotEmpty()
    val canSend = !readOnly && hasSendable && permissionMode != null
    val slashQuery = if (!readOnly && currentText.startsWith("/") && !currentText.contains('\n') && !currentText.contains(' ') && currentText.length <= 32) {
        currentText.removePrefix("/").trim()
    } else {
        null
    }
    val matchedCommands = remember(slashQuery, isLocalBackend) {
        if (slashQuery == null) emptyList()
        else BuiltinSlashCommand.entries.filter { cmd ->
            (isLocalBackend || cmd != BuiltinSlashCommand.FILES) &&
                (slashQuery.isEmpty() || cmd.command.contains(slashQuery, ignoreCase = true))
        }
    }
    val matchedSkills = remember(slashQuery, skills) {
        if (slashQuery == null) emptyList()
        else skills.filter {
            it.enabled && (
                it.name.contains(slashQuery, ignoreCase = true) ||
                    it.description.contains(slashQuery, ignoreCase = true)
                )
        }.take(5)
    }
    val atMentionQuery = remember(currentText, cursorPos, readOnly, isLocalBackend) {
        if (readOnly || !isLocalBackend) null else extractActiveAtMentionQuery(currentText, cursorPos)
    }
    DisposableEffect(atMentionQuery, draftSessionKey) {
        if (atMentionQuery != null) onRequestWorkspaceFiles(atMentionQuery, false)
        onDispose { if (atMentionQuery != null) onRequestWorkspaceFiles(null, false) }
    }
    val matches = workspaceFiles.takeIf { it.query == atMentionQuery }
        ?: WorkspaceMentions(query = atMentionQuery, loading = true)

    fun dispatchSendOrCommand(payload: String, queueMode: QueueMode?) {
        val slash = parseBuiltinSlashCommand(payload)
        if (slash != null && attachments.isEmpty() && quotes.isEmpty()) {
            onSlashCommand(slash.first, slash.second)
            return
        }
        onSend(payload, queueMode)
    }

    // ContentReceiver: offloads clipboard image reading/downsampling to Dispatchers.IO + folds >2KB pasted text into .txt chips
    val pasteModifier = Modifier.contentReceiver { transferable ->
        if (transferable.hasMediaType(MediaType.Image)) {
            transferable.consume { item ->
                val uri = item.uri ?: return@consume false
                scope.launch {
                    val att = withContext(Dispatchers.IO) {
                        runCatching {
                            val mime = context.contentResolver.getType(uri) ?: "image/png"
                            val limit = 2 * 1024 * 1024
                            val rawBytes = context.contentResolver.openInputStream(uri)?.use {
                                it.readNBytes(limit + 1)
                            } ?: return@runCatching null
                            if (rawBytes.isEmpty()) return@runCatching null
                            val (finalBytes, finalMime, ext) = if (rawBytes.size > 1_500_000) {
                                val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
                                context.contentResolver.openInputStream(uri)?.use {
                                    BitmapFactory.decodeStream(it, null, bounds)
                                }
                                if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return@runCatching null
                                var sample = 1
                                val maxSide = maxOf(bounds.outWidth, bounds.outHeight)
                                while (maxSide / (sample * 2) >= 1600) sample *= 2
                                val bmp = context.contentResolver.openInputStream(uri)?.use {
                                    BitmapFactory.decodeStream(it, null, BitmapFactory.Options().apply { inSampleSize = sample })
                                } ?: return@runCatching null
                                try {
                                    val baos = ByteArrayOutputStream()
                                    if (!bmp.compress(Bitmap.CompressFormat.JPEG, 86, baos)) return@runCatching null
                                    Triple(baos.toByteArray(), "image/jpeg", "jpg")
                                } finally {
                                    bmp.recycle()
                                }
                            } else {
                                Triple(rawBytes, mime, mime.substringAfter('/', "png"))
                            }
                            if (finalBytes.isEmpty() || finalBytes.size > limit) return@runCatching null
                            ChatAttachment(
                                id = "clip_${UUID.randomUUID().toString().take(8)}",
                                filename = "pasted.$ext",
                                mimeType = finalMime,
                                base64Data = Base64.encodeToString(finalBytes, Base64.NO_WRAP),
                                sizeBytes = finalBytes.size,
                                isImage = true,
                            )
                        }.getOrNull()
                    }
                    if (att != null) {
                        haptics.confirm()
                        currentOnAddPastedAttachment(att)
                    } else {
                        haptics.reject()
                        Toast.makeText(context, context.getString(R.string.chat_paste_image_failed), Toast.LENGTH_SHORT).show()
                    }
                }
                true
            }
        } else if (transferable.clipEntry.clipData.description.hasMimeType(ClipDescription.MIMETYPE_TEXT_PLAIN)) {
            transferable.consume { item ->
                val pasted = item.text?.toString().orEmpty()
                if (pasted.length > 2_048) {
                    val limit = 2 * 1024 * 1024
                    val bytes = pasted.takeIf { it.length <= limit }?.toByteArray(Charsets.UTF_8)
                    if (bytes == null || bytes.size > limit) {
                        haptics.reject()
                        Toast.makeText(context, R.string.chat_paste_text_large, Toast.LENGTH_SHORT).show()
                        return@consume true
                    }
                    haptics.confirm()
                    currentOnAddPastedAttachment(
                        ChatAttachment(
                            id = "txt_${UUID.randomUUID().toString().take(8)}",
                            filename = "pasted-${pasted.length}chars.txt",
                            mimeType = "text/plain",
                            base64Data = Base64.encodeToString(bytes, Base64.NO_WRAP),
                            sizeBytes = bytes.size,
                            isImage = false,
                        ),
                    )
                    Toast.makeText(context, context.getString(R.string.composer_pasted_as_file_toast), Toast.LENGTH_SHORT).show()
                    true
                } else {
                    false
                }
            }
        } else {
            transferable
        }
    }

    val reducedMotion = LocalReducedMotion.current
    val screenHeightDp = LocalConfiguration.current.screenHeightDp.dp
    val popupMaxHeight = (screenHeightDp * 0.28f).coerceIn(112.dp, 240.dp)
    var previewAttachmentImage by remember { mutableStateOf<ImageBitmap?>(null) }
    var stopSettled by remember { mutableStateOf(true) }
    LaunchedEffect(lastSendClickAt) {
        if (lastSendClickAt > 0L) {
            stopSettled = false
            delay(500L)
            stopSettled = true
        }
    }

    Column(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 12.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        // Read-only warning banner
        AnimatedVisibility(
            visible = readOnly && !readOnlyMessage.isNullOrBlank(),
            enter = expandVertically() + fadeIn(),
            exit = shrinkVertically() + fadeOut(),
        ) {
            readOnlyMessage?.let { msg ->
                Surface(
                    shape = RoundedCornerShape(16.dp),
                    color = semantic.warningBg,
                    border = BorderStroke(1.dp, semantic.warning.copy(alpha = 0.4f)),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Row(
                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Icon(SokamiIcons.Lock, contentDescription = null, tint = semantic.warning, modifier = Modifier.size(16.dp))
                        Text(
                            text = msg,
                            style = MaterialTheme.typography.bodySmall,
                            color = semantic.warning,
                        )
                    }
                }
            }
        }

        // Interactive QueueDock (Steer / Queued items while generating)
        AnimatedVisibility(
            visible = queuedMessages.isNotEmpty(),
            enter = expandVertically() + fadeIn(),
            exit = shrinkVertically() + fadeOut(),
        ) {
            Surface(
                shape = RoundedCornerShape(18.dp),
                color = cs.surfaceContainerHigh,
                border = BorderStroke(1.dp, semantic.border),
                modifier = Modifier
                    .fillMaxWidth()
                    .animateContentSize(SokamiMotion.satinSpatial(reducedMotion)),
            ) {
                Column(
                    modifier = Modifier
                        .heightIn(max = 148.dp)
                        .verticalScroll(rememberScrollState())
                        .padding(horizontal = 12.dp, vertical = 8.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Text(
                        text = stringResource(R.string.composer_queued_badge, queuedMessages.size),
                        style = MaterialTheme.typography.labelSmall,
                        color = cs.primary,
                        fontWeight = FontWeight.SemiBold,
                    )
                    queuedMessages.forEach { q ->
                        androidx.compose.runtime.key(q.id) {
                            var busy by remember { mutableStateOf(false) }
                            var failed by remember { mutableStateOf(false) }
                            fun submit(action: suspend (String) -> Result<Unit>) {
                                if (busy || readOnly) return
                                busy = true
                                failed = false
                                scope.launch {
                                    try {
                                        failed = action(q.id).isFailure
                                    } finally {
                                        busy = false
                                    }
                                }
                            }
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .heightIn(min = 40.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Surface(
                                    shape = RoundedCornerShape(8.dp),
                                    color = if (q.mode == QueueMode.STEER) cs.primaryContainer else cs.surfaceContainerHighest,
                                ) {
                                    Text(
                                        text = stringResource(when {
                                            q.paused -> R.string.chat_queue_paused
                                            q.mode == QueueMode.STEER -> R.string.delivery_steer
                                            else -> R.string.delivery_queue
                                        }),
                                        style = MaterialTheme.typography.labelSmall,
                                        color = if (q.mode == QueueMode.STEER) cs.onPrimaryContainer else cs.onSurfaceVariant,
                                        modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp),
                                    )
                                }
                                Text(
                                    text = if (q.attachmentCount > 0) {
                                        stringResource(R.string.chat_queue_attachments, q.attachmentCount, q.text)
                                    } else q.text,
                                    style = MaterialTheme.typography.bodySmall,
                                    color = cs.onSurface,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.weight(1f),
                                )
                                if (q.mode == QueueMode.QUEUE || q.paused) {
                                    TextButton(
                                        enabled = !busy && !readOnly,
                                        onClick = {
                                            haptics.click()
                                            submit(onPromoteQueued)
                                        },
                                        contentPadding = PaddingValues(horizontal = 8.dp, vertical = 0.dp),
                                        modifier = Modifier.heightIn(min = 38.dp),
                                    ) {
                                        Text(
                                            stringResource(if (q.paused) R.string.chat_queue_resume else R.string.chat_queue_promote),
                                            style = MaterialTheme.typography.labelSmall,
                                        )
                                    }
                                }
                                SokamiIconButton(
                                    enabled = !busy && !readOnly,
                                    onClick = { submit(onRemoveQueued) },
                                    modifier = Modifier.size(40.dp),
                                ) {
                                    Icon(
                                        SokamiIcons.Close,
                                        contentDescription = stringResource(R.string.chat_queue_remove),
                                        tint = cs.onSurfaceVariant,
                                        modifier = Modifier.size(15.dp),
                                    )
                                }
                            }
                            if (failed) {
                                Text(stringResource(R.string.err_generic_failed), color = cs.error, style = MaterialTheme.typography.bodySmall)
                            }
                            if (q.paused && !q.blockedReason.isNullOrBlank()) {
                                Text(q.blockedReason.orEmpty(), color = cs.onSurfaceVariant, style = MaterialTheme.typography.bodySmall)
                            }
                        }
                    }
                }
            }
        }

        // Slash command + skill autocomplete popup
        AnimatedVisibility(
            visible = matchedCommands.isNotEmpty() || matchedSkills.isNotEmpty(),
            enter = expandVertically() + fadeIn(),
            exit = shrinkVertically() + fadeOut(),
        ) {
            Surface(
                shape = RoundedCornerShape(20.dp),
                color = cs.surfaceContainerHigh,
                border = BorderStroke(1.dp, semantic.border),
                tonalElevation = 4.dp,
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = popupMaxHeight),
            ) {
                Column(
                    modifier = Modifier
                        .verticalScroll(rememberScrollState())
                        .padding(vertical = 6.dp),
                ) {
                    if (matchedCommands.isNotEmpty()) {
                        Text(
                            text = stringResource(R.string.chat_slash_commands_header),
                            style = MaterialTheme.typography.labelSmall,
                            color = cs.primary,
                            modifier = Modifier.padding(horizontal = 14.dp, vertical = 4.dp),
                        )
                        matchedCommands.forEach { cmd ->
                            val cmdDesc = slashCommandDescription(cmd)
                            val cmdIcon = slashCommandIcon(cmd)
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .heightIn(min = 48.dp)
                                    .clickable(role = Role.Button) {
                                        haptics.click()
                                        textState.clearText()
                                        onSlashCommand(cmd, "")
                                    }
                                    .padding(horizontal = 14.dp, vertical = 8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                Icon(cmdIcon, contentDescription = null, tint = cs.primary, modifier = Modifier.size(16.dp))
                                Column(modifier = Modifier.weight(1f)) {
                                    Text(
                                        text = "/${cmd.command}",
                                        style = MaterialTheme.typography.labelLarge.copy(fontFamily = SokamiMonoFontFamily),
                                        fontWeight = FontWeight.SemiBold,
                                        color = cs.onSurface,
                                    )
                                    Text(
                                        cmdDesc,
                                        style = MaterialTheme.typography.bodySmall,
                                        color = cs.onSurfaceVariant,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                            }
                        }
                    }
                    if (matchedSkills.isNotEmpty()) {
                        Text(
                            text = stringResource(R.string.chat_slash_skills_header),
                            style = MaterialTheme.typography.labelSmall,
                            color = cs.primary,
                            modifier = Modifier.padding(horizontal = 14.dp, vertical = 4.dp),
                        )
                        matchedSkills.forEach { sk ->
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .heightIn(min = 48.dp)
                                    .clickable(role = Role.Button) {
                                        haptics.click()
                                        textState.setTextAndPlaceCursorAtEnd("/${sk.name} ")
                                    }
                                    .padding(horizontal = 14.dp, vertical = 8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                Icon(SokamiIcons.Sparkle, contentDescription = null, tint = semantic.accentAmber, modifier = Modifier.size(16.dp))
                                Column(modifier = Modifier.weight(1f)) {
                                    Text(
                                        text = "/${sk.name}",
                                        style = MaterialTheme.typography.labelLarge.copy(fontFamily = SokamiMonoFontFamily),
                                        fontWeight = FontWeight.SemiBold,
                                        color = cs.onSurface,
                                    )
                                    if (sk.description.isNotBlank()) {
                                        Text(
                                            sk.description,
                                            style = MaterialTheme.typography.bodySmall,
                                            color = cs.onSurfaceVariant,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        // @ Workspace file mention autocomplete popup (with empty-match feedback)
        AnimatedVisibility(
            visible = atMentionQuery != null && isLocalBackend,
            enter = expandVertically() + fadeIn(),
            exit = shrinkVertically() + fadeOut(),
        ) {
            Surface(
                shape = RoundedCornerShape(20.dp),
                color = cs.surfaceContainerHigh,
                border = BorderStroke(1.dp, semantic.border),
                tonalElevation = 4.dp,
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = popupMaxHeight),
            ) {
                LazyColumn(contentPadding = PaddingValues(vertical = 6.dp)) {
                    item(key = "header") {
                        Text(
                            text = stringResource(R.string.chat_at_files_header),
                            style = MaterialTheme.typography.labelSmall,
                            color = cs.primary,
                            modifier = Modifier.padding(horizontal = 14.dp, vertical = 4.dp),
                        )
                    }
                    items(matches.files, key = { "file:${it.relativePath}" }) { file ->
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .heightIn(min = 48.dp)
                                .clickable(role = Role.Button) {
                                    haptics.click()
                                    val cur = textState.text.toString()
                                    val selStart = textState.selection.start.coerceIn(0, cur.length)
                                    val (next, nextCursor) = replaceActiveAtMention(cur, selStart, file.relativePath)
                                    textState.edit {
                                        replace(0, length, next)
                                        selection = TextRange(nextCursor.coerceIn(0, length))
                                    }
                                }
                                .padding(horizontal = 14.dp, vertical = 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            Icon(SokamiIcons.Code, contentDescription = null, tint = cs.primary, modifier = Modifier.size(16.dp))
                            Column(modifier = Modifier.weight(1f)) {
                                Text(
                                    text = file.name,
                                    style = MaterialTheme.typography.labelLarge,
                                    color = cs.onSurface,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                if (file.relativePath != file.name) {
                                    Text(
                                        text = file.relativePath,
                                        style = MaterialTheme.typography.bodySmall,
                                        color = cs.onSurfaceVariant,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                            }
                        }
                    }
                    item(key = "footer") {
                        when {
                            matches.failed -> TextButton(onClick = { onRequestWorkspaceFiles(atMentionQuery, false) }) {
                                Text(stringResource(R.string.at_mention_retry))
                            }
                            matches.loading -> Box(Modifier.padding(horizontal = 14.dp, vertical = 8.dp)) {
                                SokamiCircularWavyProgress(size = 18.dp)
                            }
                            matches.hasMore -> TextButton(onClick = { onRequestWorkspaceFiles(atMentionQuery, true) }) {
                                Text(stringResource(R.string.at_mention_more))
                            }
                            matches.files.isEmpty() -> Text(
                                text = stringResource(R.string.at_mention_empty),
                                style = MaterialTheme.typography.bodySmall,
                                color = cs.onSurfaceVariant,
                                modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
                            )
                        }
                    }
                }
            }
        }

        // Main Sculpted Floating Pill Container (animated listening border + smooth reduced-motion-safe sizing)
        val composerBorderColor by animateColorAsState(
            targetValue = if (isVoiceListening) cs.primary else semantic.border,
            animationSpec = SokamiMotion.quickEffects(reducedMotion),
            label = "composerBorderColor",
        )
        Surface(
            shape = RoundedCornerShape(28.dp),
            color = semantic.composerSurface,
            border = BorderStroke(
                width = if (isVoiceListening) 1.5.dp else if (semantic.isDark) 1.dp else 0.75.dp,
                color = composerBorderColor,
            ),
            modifier = Modifier
                .fillMaxWidth()
                .animateContentSize(animationSpec = SokamiMotion.satinSpatial(reducedMotion)),
        ) {
            Column(modifier = Modifier.padding(start = 16.dp, end = 10.dp, top = 11.dp, bottom = 9.dp)) {
                // Attachment preview strip
                AnimatedVisibility(
                    visible = attachments.isNotEmpty() || quotes.isNotEmpty(),
                    enter = expandVertically() + fadeIn(),
                    exit = shrinkVertically() + fadeOut(),
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .horizontalScroll(rememberScrollState())
                            .padding(bottom = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        quotes.forEach { quote ->
                            androidx.compose.runtime.key(quote.id) {
                                TextButton(
                                    onClick = { previewQuoteId = quote.id },
                                    modifier = Modifier.widthIn(max = 208.dp),
                                ) {
                                    Icon(SokamiIcons.Code, contentDescription = null, modifier = Modifier.size(16.dp))
                                    Text(quote.label, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                }
                            }
                        }
                        attachments.forEach { att ->
                            androidx.compose.runtime.key(att.id) {
                                AttachmentChipItem(
                                    attachment = att,
                                    showModelRange = isLocalBackend,
                                    onPreviewImage = { bmp -> previewAttachmentImage = bmp },
                                    onRemove = {
                                        haptics.click()
                                        onRemoveAttachment(att.id)
                                    },
                                )
                            }
                        }
                    }
                }

                // Live voice listening badge even after partial transcript text arrives
                AnimatedVisibility(
                    visible = isVoiceListening && currentText.isNotEmpty(),
                    enter = expandVertically() + fadeIn(),
                    exit = shrinkVertically() + fadeOut(),
                ) {
                    val voiceDotAlpha = if (!reducedMotion) {
                        val pulse = rememberInfiniteTransition(label = "voiceChipPulse")
                        val a by pulse.animateFloat(
                            initialValue = 0.35f,
                            targetValue = 1f,
                            animationSpec = infiniteRepeatable(tween(650), RepeatMode.Reverse),
                            label = "voiceChipAlpha",
                        )
                        a
                    } else {
                        1f
                    }
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        modifier = Modifier.padding(bottom = 4.dp),
                    ) {
                        Box(
                            modifier = Modifier
                                .size(7.dp)
                                .clip(CircleShape)
                                .background(cs.primary)
                                .graphicsLayer { alpha = voiceDotAlpha },
                        )
                        Text(
                            text = stringResource(R.string.composer_voice_listening_short),
                            style = MaterialTheme.typography.labelSmall,
                            color = cs.primary,
                            fontWeight = FontWeight.SemiBold,
                        )
                    }
                }

                // Input row (state-based BasicTextField + animated expand button)
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.Top,
                ) {
                    Box(
                        modifier = Modifier
                            .weight(1f)
                            .heightIn(min = 36.dp)
                            .padding(vertical = 4.dp),
                        contentAlignment = Alignment.CenterStart,
                    ) {
                        if (currentText.isEmpty()) {
                            Text(
                                text = when {
                                    isVoiceListening -> stringResource(R.string.chat_voice_listening)
                                    isRunning -> stringResource(R.string.composer_placeholder_running)
                                    else -> stringResource(R.string.composer_placeholder)
                                },
                                style = MaterialTheme.typography.bodyLarge,
                                color = if (isVoiceListening) cs.primary else cs.onSurfaceVariant.copy(alpha = 0.72f),
                            )
                        }
                        BasicTextField(
                            state = textState,
                            enabled = !readOnly,
                            textStyle = MaterialTheme.typography.bodyLarge.copy(color = cs.onSurface),
                            cursorBrush = SolidColor(cs.primary),
                            keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences),
                            lineLimits = TextFieldLineLimits.MultiLine(minHeightInLines = 1, maxHeightInLines = 6),
                            modifier = Modifier
                                .fillMaxWidth()
                                .then(pasteModifier),
                        )
                    }
                    AnimatedVisibility(
                        visible = currentText.count { it == '\n' } >= 2 || currentText.length > 120,
                        enter = fadeIn(SokamiMotion.quickFloat(reducedMotion)) + scaleIn(initialScale = 0.85f),
                        exit = fadeOut(SokamiMotion.quickFloat(reducedMotion)),
                    ) {
                        SokamiIconButton(
                            onClick = { showFullscreenEditor = true },
                        ) {
                            Icon(
                                SokamiIcons.Expand,
                                contentDescription = stringResource(R.string.chat_fullscreen_editor),
                                tint = cs.onSurfaceVariant,
                                modifier = Modifier.size(18.dp),
                            )
                        }
                    }
                }

                Spacer(Modifier.height(2.dp))

                // Action toolbar inside pill (narrow-safe flex layout so 360dp screens never clip Mic/Send)
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Row(
                        modifier = Modifier.weight(1f),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        // Attach menu button (optically flush with input text left edge)
                        Box(modifier = Modifier.offset(x = (-6).dp)) {
                            SokamiIconButton(
                                onClick = { showAttachMenu = true },
                                enabled = !readOnly,
                                modifier = Modifier.size(42.dp),
                            ) {
                                Icon(
                                    SokamiIcons.Attach,
                                    contentDescription = stringResource(R.string.composer_attach_image),
                                    tint = cs.onSurfaceVariant,
                                    modifier = Modifier.size(20.dp),
                                )
                            }
                            val galleryLabel = stringResource(R.string.chat_attach_gallery)
                            val cameraLabel = stringResource(R.string.chat_attach_camera)
                            val fileLabel = stringResource(R.string.chat_attach_file)
                            SokamiExpressiveMenu(
                                expanded = showAttachMenu,
                                onDismissRequest = { showAttachMenu = false },
                                groups = listOf(
                                    SokamiMenuGroup(
                                        actions = listOf(
                                            SokamiMenuAction(label = galleryLabel, icon = SokamiIcons.Image, onClick = onAttachImageFromGallery),
                                            SokamiMenuAction(label = cameraLabel, icon = SokamiIcons.Camera, onClick = onAttachPhotoFromCamera),
                                            SokamiMenuAction(label = fileLabel, icon = SokamiIcons.Folder, onClick = onAttachDocument),
                                        ),
                                    ),
                                ),
                            )
                        }

                        // Permission mode pill (flex-weighted so narrow screens ellipsize cleanly instead of overflowing)
                        Box(modifier = Modifier.weight(1f, fill = false)) {
                            val modeLabel = if (permissionMode == null) stringResource(R.string.chat_permission_retry)
                                else permissionModeLabel(permissionMode)
                            val isFull = permissionMode == PermissionMode.FULL_ACCESS
                            val modeIcon = when (permissionMode) {
                                null -> SokamiIcons.Warning
                                PermissionMode.PLAN -> SokamiIcons.Compass
                                PermissionMode.ASK -> SokamiIcons.Hand
                                PermissionMode.WORKSPACE_AUTO -> SokamiIcons.FolderCheck
                                PermissionMode.AUTO_REVIEW -> SokamiIcons.Sparkle
                                PermissionMode.FULL_ACCESS -> SokamiIcons.FlashOn
                            }
                            val modeInteraction = remember { MutableInteractionSource() }
                            val modeA11y = "${stringResource(R.string.chat_permission_mode)}: $modeLabel"
                            Surface(
                                onClick = {
                                    haptics.click()
                                    if (permissionMode == null) onRetryPermission() else showModeMenu = true
                                },
                                enabled = !readOnly,
                                interactionSource = modeInteraction,
                                shape = CircleShape,
                                color = if (isFull) semantic.dangerBg else cs.primaryContainer.copy(alpha = if (semantic.isDark) 0.45f else 0.55f),
                                modifier = Modifier
                                    .heightIn(min = 38.dp)
                                    .sokamiPressScale(modeInteraction, enabled = !readOnly, reducedMotion = reducedMotion)
                                    .semantics(mergeDescendants = true) { contentDescription = modeA11y },
                            ) {
                                Row(
                                    modifier = Modifier.padding(horizontal = 10.dp, vertical = 7.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                                ) {
                                    Icon(
                                        imageVector = modeIcon,
                                        contentDescription = null,
                                        tint = if (isFull) semantic.danger else cs.primary,
                                        modifier = Modifier.size(14.dp),
                                    )
                                    Text(
                                        text = modeLabel,
                                        style = MaterialTheme.typography.labelMedium,
                                        fontWeight = FontWeight.Medium,
                                        color = if (isFull) semantic.danger else cs.onSurface,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                            }
                            val standardModes = listOf(
                                PermissionMode.PLAN to SokamiIcons.Compass,
                                PermissionMode.ASK to SokamiIcons.Hand,
                                PermissionMode.WORKSPACE_AUTO to SokamiIcons.FolderCheck,
                                PermissionMode.AUTO_REVIEW to SokamiIcons.Sparkle,
                            )
                            SokamiExpressiveMenu(
                                expanded = showModeMenu,
                                onDismissRequest = { showModeMenu = false },
                                groups = listOfNotNull(
                                    SokamiMenuGroup(
                                        selectable = true,
                                        actions = standardModes.filter { it.first in allowedModes }.map { (m, ic) ->
                                            SokamiMenuAction(
                                                label = permissionModeLabel(m),
                                                icon = ic,
                                                selected = m == permissionMode,
                                                onClick = { onChangePermissionMode(m) },
                                            )
                                        },
                                    ),
                                    if (PermissionMode.FULL_ACCESS in allowedModes) SokamiMenuGroup(
                                        selectable = true,
                                        actions = listOf(
                                            SokamiMenuAction(
                                                label = permissionModeLabel(PermissionMode.FULL_ACCESS),
                                                icon = SokamiIcons.FlashOn,
                                                selected = permissionMode == PermissionMode.FULL_ACCESS,
                                                destructive = true,
                                                onClick = {
                                                    if (permissionMode != PermissionMode.FULL_ACCESS) {
                                                        confirmFullAccess = true
                                                    }
                                                },
                                            ),
                                        ),
                                    ) else null,
                                ),
                            )
                        }

                        // Live ContextRing pill -> opens full MD3E Context Inspector (never blind-compacts!)
                        AnimatedVisibility(
                            visible = contextUsage != null && contextUsage.contextWindow > 0 && contextUsage.usedTokens > 0,
                            enter = fadeIn(SokamiMotion.quickFloat(reducedMotion)) + scaleIn(initialScale = 0.85f),
                            exit = fadeOut(SokamiMotion.quickFloat(reducedMotion)),
                        ) {
                            contextUsage?.let { usage ->
                                val pct = (usage.ratio * 100f).roundToInt().coerceAtLeast(0)
                                val ringColor = when {
                                    pct >= 90 -> semantic.danger
                                    pct >= 75 -> semantic.warning
                                    else -> cs.primary
                                }
                                val contextUsageDesc = stringResource(R.string.chat_context_usage_fmt, pct)
                                val ringInteraction = remember { MutableInteractionSource() }
                                Surface(
                                    onClick = {
                                        haptics.click()
                                        onOpenContextInspector()
                                    },
                                    interactionSource = ringInteraction,
                                    shape = CircleShape,
                                    color = cs.surfaceContainerHighest,
                                    modifier = Modifier
                                        .heightIn(min = 38.dp)
                                        .sokamiPressScale(ringInteraction, reducedMotion = reducedMotion)
                                        .semantics(mergeDescendants = true) {
                                            contentDescription = contextUsageDesc
                                        },
                                ) {
                                    Row(
                                        modifier = Modifier.padding(horizontal = 9.dp, vertical = 7.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(5.dp),
                                    ) {
                                        SokamiContextRingIcon(
                                            ratio = usage.ratio,
                                            color = ringColor,
                                            trackColor = cs.onSurfaceVariant.copy(alpha = 0.24f),
                                            size = 14.dp,
                                            strokeWidth = 2.1.dp,
                                        )
                                        Text(
                                            text = "$pct%",
                                            style = MaterialTheme.typography.labelSmall.tabularNums(),
                                            fontWeight = FontWeight.Medium,
                                            color = ringColor,
                                        )
                                        if (usage.promptOutdated) {
                                            Box(
                                                modifier = Modifier
                                                    .size(6.dp)
                                                    .clip(CircleShape)
                                                    .background(cs.primary),
                                            )
                                        }
                                    }
                                }
                            }
                        }
                    }

                    // Voice input icon button (animated visibility + breathing tonal highlight when listening)
                    AnimatedVisibility(
                        visible = !(isRunning && canSend),
                        enter = fadeIn(SokamiMotion.quickFloat(reducedMotion)) + scaleIn(initialScale = 0.85f),
                        exit = fadeOut(SokamiMotion.quickFloat(reducedMotion)),
                    ) {
                        val micBg by animateColorAsState(
                            targetValue = if (isVoiceListening) cs.primaryContainer else Color.Transparent,
                            animationSpec = SokamiMotion.quickEffects(reducedMotion),
                            label = "micBg",
                        )
                        SokamiIconButton(
                            onClick = {
                                haptics.toggle(!isVoiceListening)
                                onToggleVoiceInput()
                            },
                            enabled = !readOnly,
                            hapticClick = false,
                            modifier = Modifier
                                .size(42.dp)
                                .clip(CircleShape)
                                .background(micBg),
                        ) {
                            Icon(
                                imageVector = SokamiIcons.Mic,
                                contentDescription = stringResource(
                                    if (isVoiceListening) R.string.composer_voice_stop else R.string.chat_voice_input,
                                ),
                                tint = if (isVoiceListening) cs.onPrimaryContainer else cs.onSurfaceVariant,
                                modifier = Modifier.size(19.dp),
                            )
                        }
                    }

                    // Animated primary action morph: Send <-> Stop <-> SplitButton(Steer/Queue/Stop)
                    val actionMode = when {
                        isRunning && canSend -> 2
                        isRunning && !readOnly -> 1
                        else -> 0
                    }
                    AnimatedContent(
                        targetState = actionMode,
                        transitionSpec = {
                            (fadeIn(SokamiMotion.quickFloat(reducedMotion)) + scaleIn(initialScale = 0.88f)) togetherWith
                                fadeOut(SokamiMotion.quickFloat(reducedMotion))
                        },
                        label = "composerActionMorph",
                    ) { mode ->
                        when (mode) {
                            2 -> {
                                val steerText = stringResource(R.string.composer_steer)
                                val queueText = stringResource(R.string.composer_queue)
                                val stopText = stringResource(R.string.composer_stop)
                                val menuActions = listOf(
                                    SokamiMenuAction(
                                        label = steerText,
                                        icon = SokamiIcons.Send,
                                        onClick = {
                                            val payload = textState.text.toString().trim()
                                            if (!readOnly && (payload.isNotEmpty() || attachments.isNotEmpty() || quotes.isNotEmpty())) {
                                                lastSendClickAt = System.currentTimeMillis()
                                                textState.clearText()
                                                dispatchSendOrCommand(payload, QueueMode.STEER)
                                            }
                                        },
                                    ),
                                    SokamiMenuAction(
                                        label = queueText,
                                        icon = SokamiIcons.Checklist,
                                        onClick = {
                                            val payload = textState.text.toString().trim()
                                            if (!readOnly && (payload.isNotEmpty() || attachments.isNotEmpty() || quotes.isNotEmpty())) {
                                                lastSendClickAt = System.currentTimeMillis()
                                                textState.clearText()
                                                dispatchSendOrCommand(payload, QueueMode.QUEUE)
                                            }
                                        },
                                    ),
                                    SokamiMenuAction(
                                        label = stopText,
                                        icon = SokamiIcons.Stop,
                                        destructive = true,
                                        onClick = onStop,
                                    ),
                                )
                                SokamiSplitButton(
                                    primaryLabel = steerText,
                                    primaryIcon = SokamiIcons.Send,
                                    onPrimaryClick = {
                                        lastSendClickAt = System.currentTimeMillis()
                                        val payload = textState.text.toString().trim()
                                        textState.clearText()
                                        dispatchSendOrCommand(payload, QueueMode.STEER)
                                    },
                                    menuActions = menuActions,
                                )
                            }
                            1 -> {
                                val stopText = stringResource(R.string.composer_stop)
                                val stopInteraction = remember { MutableInteractionSource() }
                                Surface(
                                    onClick = {
                                        if (stopSettled) {
                                            haptics.reject()
                                            onStop()
                                        }
                                    },
                                    enabled = stopSettled,
                                    interactionSource = stopInteraction,
                                    shape = CircleShape,
                                    color = if (stopSettled) semantic.danger else semantic.danger.copy(alpha = 0.55f),
                                    contentColor = Color.White,
                                    modifier = Modifier
                                        .size(42.dp)
                                        .sokamiPressScale(stopInteraction, enabled = stopSettled, reducedMotion = reducedMotion),
                                ) {
                                    Box(contentAlignment = Alignment.Center) {
                                        Icon(
                                            imageVector = SokamiIcons.Stop,
                                            contentDescription = stopText,
                                            modifier = Modifier.size(18.dp),
                                        )
                                    }
                                }
                            }
                            else -> {
                                val sendInteraction = remember { MutableInteractionSource() }
                                val sendEnabled = canSend
                                val sendBg by animateColorAsState(
                                    targetValue = if (sendEnabled) cs.primary else semantic.inputSurface,
                                    animationSpec = SokamiMotion.quickEffects(reducedMotion),
                                    label = "sendBtnBg",
                                )
                                Surface(
                                    onClick = {
                                        if (sendEnabled) {
                                            lastSendClickAt = System.currentTimeMillis()
                                            haptics.confirm()
                                            val payload = textState.text.toString().trim()
                                            textState.clearText()
                                            dispatchSendOrCommand(payload, null)
                                        }
                                    },
                                    enabled = sendEnabled,
                                    interactionSource = sendInteraction,
                                    shape = CircleShape,
                                    color = sendBg,
                                    contentColor = if (sendEnabled) cs.onPrimary else cs.onSurfaceVariant.copy(alpha = 0.45f),
                                    modifier = Modifier
                                        .size(42.dp)
                                        .sokamiPressScale(sendInteraction, enabled = sendEnabled, reducedMotion = reducedMotion),
                                ) {
                                    Box(contentAlignment = Alignment.Center) {
                                        Icon(
                                            imageVector = SokamiIcons.Send,
                                            contentDescription = stringResource(R.string.composer_send),
                                            modifier = Modifier.size(18.dp),
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    previewAttachmentImage?.let { bmp ->
        ImageLightboxDialog(bitmap = bmp, onDismiss = { previewAttachmentImage = null })
    }

    // Fullscreen Expanded Composer Modal
    if (showFullscreenEditor) {
        val maxEditorHeight = (screenHeightDp * 0.52f).coerceIn(180.dp, 460.dp)
        SokamiModalBottomSheet(onDismissRequest = { showFullscreenEditor = false }) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 20.dp, vertical = 12.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = stringResource(R.string.chat_fullscreen_editor),
                        style = MaterialTheme.typography.titleMedium,
                        modifier = Modifier.weight(1f),
                    )
                    SokamiPrimaryButton(
                        enabled = canSend,
                        onClick = {
                            showFullscreenEditor = false
                            lastSendClickAt = System.currentTimeMillis()
                            val payload = textState.text.toString().trim()
                            textState.clearText()
                            dispatchSendOrCommand(payload, if (isRunning) QueueMode.STEER else null)
                        },
                    ) {
                        Text(stringResource(if (isRunning) R.string.composer_steer else R.string.composer_send))
                    }
                }
                Surface(
                    shape = RoundedCornerShape(18.dp),
                    color = semantic.cardSurface,
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 160.dp, max = maxEditorHeight),
                ) {
                    BasicTextField(
                        state = textState,
                        enabled = !readOnly,
                        textStyle = MaterialTheme.typography.bodyLarge.copy(color = cs.onSurface),
                        cursorBrush = SolidColor(cs.primary),
                        keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences),
                        modifier = Modifier
                            .fillMaxWidth()
                            .verticalScroll(rememberScrollState())
                            .then(if (!readOnly) pasteModifier else Modifier)
                            .padding(14.dp),
                    )
                }
                Spacer(Modifier.height(12.dp))
            }
        }
    }

    // Full Access confirmation dialog
    quotes.firstOrNull { it.id == previewQuoteId }?.let { quote ->
        SokamiExpressiveDialog(
            onDismissRequest = { previewQuoteId = null },
            title = quote.label,
            confirmLabel = stringResource(R.string.composer_remove_quote),
            dismissLabel = stringResource(R.string.action_close),
            destructive = true,
            confirmEnabled = !readOnly,
            onConfirm = {
                previewQuoteId = null
                onRemoveQuote(quote.id)
            },
        ) {
            Text(
                text = quote.markdown,
                modifier = Modifier.heightIn(max = 280.dp).verticalScroll(rememberScrollState()),
            )
        }
    }

    if (confirmFullAccess) {
        SokamiExpressiveDialog(
            onDismissRequest = { confirmFullAccess = false },
            title = stringResource(R.string.mode_full_access_confirm_title),
            body = stringResource(R.string.mode_full_access_confirm_body),
            icon = SokamiIcons.FlashOn,
            destructive = true,
            confirmLabel = stringResource(R.string.mode_full_access_confirm_btn),
            dismissLabel = stringResource(R.string.action_cancel),
            onConfirm = {
                confirmFullAccess = false
                onChangePermissionMode(PermissionMode.FULL_ACCESS)
            },
        )
    }
}

@Composable
private fun AttachmentChipItem(
    attachment: ChatAttachment,
    showModelRange: Boolean,
    onPreviewImage: (ImageBitmap) -> Unit,
    onRemove: () -> Unit,
) {
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current
    val haptics = LocalSokamiHaptics.current
    val bmp by rememberBase64Thumbnail(
        id = attachment.id,
        base64Data = if (attachment.isImage) attachment.base64Data else "",
        maxDimPx = 160,
    )
    if (attachment.isImage && attachment.base64Data.isNotEmpty()) {
        val image = bmp
        Box(modifier = Modifier.size(62.dp)) {
            if (image != null) {
                Image(
                    bitmap = image,
                    contentDescription = attachment.filename,
                    contentScale = ContentScale.Crop,
                    modifier = Modifier
                        .align(Alignment.BottomStart)
                        .size(56.dp)
                        .clip(RoundedCornerShape(14.dp))
                        .border(0.5.dp, semantic.border, RoundedCornerShape(14.dp))
                        .clickable {
                            haptics.click()
                            onPreviewImage(image)
                        },
                )
            } else {
                Surface(
                    shape = RoundedCornerShape(14.dp),
                    color = cs.surfaceContainerHighest,
                    border = BorderStroke(0.5.dp, semantic.border),
                    modifier = Modifier
                        .align(Alignment.BottomStart)
                        .size(56.dp),
                ) {
                    Box(contentAlignment = Alignment.Center) {
                        SokamiCircularWavyProgress(size = 18.dp)
                    }
                }
            }
            // Accessible 36dp+ hit box surrounding crisp 20dp visual close badge
            Box(
                modifier = Modifier
                    .align(Alignment.TopEnd)
                    .size(36.dp)
                    .clickable(role = Role.Button, onClick = onRemove),
                contentAlignment = Alignment.TopEnd,
            ) {
                Surface(
                    shape = CircleShape,
                    color = cs.inverseSurface.copy(alpha = 0.90f),
                    contentColor = cs.inverseOnSurface,
                    modifier = Modifier.size(20.dp),
                ) {
                    Box(contentAlignment = Alignment.Center) {
                        Icon(
                            SokamiIcons.Close,
                            contentDescription = stringResource(R.string.composer_remove_attachment),
                            modifier = Modifier.size(12.dp),
                        )
                    }
                }
            }
        }
    } else {
        Surface(
            shape = RoundedCornerShape(14.dp),
            color = cs.surfaceContainerHighest,
            border = BorderStroke(0.75.dp, semantic.border),
            modifier = Modifier
                .heightIn(min = 42.dp)
                .widthIn(max = 192.dp),
        ) {
            Row(
                modifier = Modifier.padding(start = 10.dp, end = 2.dp, top = 2.dp, bottom = 2.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Icon(SokamiIcons.Folder, contentDescription = null, tint = cs.primary, modifier = Modifier.size(15.dp))
                Column(Modifier.weight(1f, fill = false)) {
                    Text(
                        text = attachment.filename,
                        style = MaterialTheme.typography.labelMedium,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    if (showModelRange) {
                        val readBytes by produceState<Int?>(null, attachment) {
                            value = withContext(Dispatchers.Default) { attachment.modelText()?.bytes ?: 0 }
                        }
                        val count = readBytes
                        Text(
                            text = when {
                                count == null -> stringResource(R.string.attachment_range_loading)
                                count == 0 -> stringResource(R.string.attachment_metadata_only)
                                count == attachment.sizeBytes -> stringResource(R.string.attachment_text_full, count)
                                else -> stringResource(R.string.attachment_text_prefix, count, attachment.sizeBytes)
                            },
                            style = MaterialTheme.typography.labelSmall,
                            color = cs.onSurfaceVariant,
                        )
                    }
                }
                Box(
                    modifier = Modifier
                        .size(38.dp)
                        .clickable(role = Role.Button, onClick = onRemove),
                    contentAlignment = Alignment.Center,
                ) {
                    Surface(
                        shape = CircleShape,
                        color = cs.onSurface.copy(alpha = 0.08f),
                        contentColor = cs.onSurfaceVariant,
                        modifier = Modifier.size(22.dp),
                    ) {
                        Box(contentAlignment = Alignment.Center) {
                            Icon(
                                SokamiIcons.Close,
                                contentDescription = stringResource(R.string.composer_remove_attachment),
                                modifier = Modifier.size(13.dp),
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
fun permissionModeLabel(mode: PermissionMode): String = when (mode) {
    PermissionMode.PLAN -> stringResource(R.string.mode_plan)
    PermissionMode.ASK -> stringResource(R.string.mode_ask)
    PermissionMode.WORKSPACE_AUTO -> stringResource(R.string.mode_workspace_auto)
    PermissionMode.AUTO_REVIEW -> stringResource(R.string.mode_auto_review)
    PermissionMode.FULL_ACCESS -> stringResource(R.string.mode_full_access)
}

@Composable
private fun slashCommandDescription(cmd: BuiltinSlashCommand): String = when (cmd) {
    BuiltinSlashCommand.CONTEXT -> stringResource(R.string.slash_cmd_context)
    BuiltinSlashCommand.COMPACT -> stringResource(R.string.slash_cmd_compact)
    BuiltinSlashCommand.NEW -> stringResource(R.string.slash_cmd_new)
    BuiltinSlashCommand.MODEL -> stringResource(R.string.slash_cmd_model)
    BuiltinSlashCommand.MODE -> stringResource(R.string.slash_cmd_mode)
    BuiltinSlashCommand.FILES -> stringResource(R.string.slash_cmd_files)
    BuiltinSlashCommand.STATS -> stringResource(R.string.slash_cmd_stats)
    BuiltinSlashCommand.EXPORT -> stringResource(R.string.slash_cmd_export)
}

private fun slashCommandIcon(cmd: BuiltinSlashCommand) = when (cmd) {
    BuiltinSlashCommand.CONTEXT -> SokamiIcons.Eye
    BuiltinSlashCommand.COMPACT -> SokamiIcons.Compact
    BuiltinSlashCommand.NEW -> SokamiIcons.SquarePen
    BuiltinSlashCommand.MODEL -> SokamiIcons.Sparkle
    BuiltinSlashCommand.MODE -> SokamiIcons.Shield
    BuiltinSlashCommand.FILES -> SokamiIcons.Folder
    BuiltinSlashCommand.STATS -> SokamiIcons.Checklist
    BuiltinSlashCommand.EXPORT -> SokamiIcons.Share
}
