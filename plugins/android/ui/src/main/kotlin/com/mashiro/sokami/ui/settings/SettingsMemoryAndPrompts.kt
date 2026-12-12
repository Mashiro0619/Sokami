package com.mashiro.sokami.ui.settings

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.snap
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.clearText
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.foundation.text.input.setTextAndPlaceCursorAtEnd
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.mashiro.sokami.core.BackendKind
import com.mashiro.sokami.core.MemoryDocument
import com.mashiro.sokami.core.MemoryType
import com.mashiro.sokami.core.PromptOverlayMode
import com.mashiro.sokami.core.PromptPreset
import com.mashiro.sokami.core.PromptSettingsSnapshot
import com.mashiro.sokami.core.PromptSlot
import com.mashiro.sokami.ui.R
import com.mashiro.sokami.ui.kit.SokamiCircularWavyProgress
import com.mashiro.sokami.ui.kit.SokamiConnectedButtonGroup
import com.mashiro.sokami.ui.kit.SokamiDangerButton
import com.mashiro.sokami.ui.kit.SokamiExpressiveDialog
import com.mashiro.sokami.ui.kit.SokamiExpressiveSlider
import com.mashiro.sokami.ui.kit.SokamiHeroMorphEmblem
import com.mashiro.sokami.ui.kit.SokamiIconButton
import com.mashiro.sokami.ui.kit.SokamiIcons
import com.mashiro.sokami.ui.kit.SokamiModalBottomSheet
import com.mashiro.sokami.ui.kit.SokamiOutlinedButton
import com.mashiro.sokami.ui.kit.SokamiPrimaryButton
import com.mashiro.sokami.ui.kit.SokamiSearchPill
import com.mashiro.sokami.ui.kit.SokamiSegmentOption
import com.mashiro.sokami.ui.kit.SokamiSegmentedColumn
import com.mashiro.sokami.ui.kit.SokamiSegmentedRow
import com.mashiro.sokami.ui.kit.SokamiSegmentedSwitchRow
import com.mashiro.sokami.ui.kit.SokamiShapes
import com.mashiro.sokami.ui.kit.SokamiStatusPill
import com.mashiro.sokami.ui.kit.SokamiSwitch
import com.mashiro.sokami.ui.kit.SokamiToggleChip
import com.mashiro.sokami.ui.kit.SokamiTonalButton
import com.mashiro.sokami.ui.kit.SokamiTonalIconButton
import com.mashiro.sokami.ui.kit.SokamiTonalTextField
import com.mashiro.sokami.ui.markdown.copyToClipboard
import com.mashiro.sokami.ui.theme.LocalReducedMotion
import com.mashiro.sokami.ui.theme.LocalSokamiColors
import com.mashiro.sokami.ui.theme.LocalSokamiHaptics
import com.mashiro.sokami.ui.theme.SokamiMonoFontFamily
import com.mashiro.sokami.ui.theme.SokamiMotion
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlin.math.roundToInt

@Composable
internal fun LocalOnlyScopeBanner() {
    val semantic = LocalSokamiColors.current
    val cs = MaterialTheme.colorScheme
    Surface(
        shape = RoundedCornerShape(18.dp),
        color = cs.secondaryContainer.copy(alpha = 0.55f),
        border = BorderStroke(1.dp, semantic.border),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Icon(SokamiIcons.Phone, contentDescription = null, tint = cs.primary, modifier = Modifier.size(17.dp))
            Text(
                text = stringResource(R.string.settings_local_only_banner),
                style = MaterialTheme.typography.bodySmall,
                color = cs.onSecondaryContainer,
            )
        }
    }
}

@Composable
private fun memoryTypeLabel(type: MemoryType): String = when (type) {
    MemoryType.USER -> stringResource(R.string.memory_type_user)
    MemoryType.FEEDBACK -> stringResource(R.string.memory_type_feedback)
    MemoryType.PROJECT -> stringResource(R.string.memory_type_project)
    MemoryType.REFERENCE -> stringResource(R.string.memory_type_reference)
}

private data class MemoryVisualStyle(
    val icon: ImageVector,
    val shape: Shape,
    val bg: Color,
    val fg: Color,
)

@Composable
private fun memoryVisualStyle(type: MemoryType): MemoryVisualStyle {
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current
    return when (type) {
        MemoryType.USER -> MemoryVisualStyle(SokamiIcons.Brain, SokamiShapes.CookieBadge, cs.primaryContainer, cs.onPrimaryContainer)
        MemoryType.FEEDBACK -> MemoryVisualStyle(SokamiIcons.Sparkle, SokamiShapes.SunnyBadge, semantic.accentAmberContainer, semantic.accentAmber)
        MemoryType.PROJECT -> MemoryVisualStyle(SokamiIcons.Folder, SokamiShapes.FileToolBadge, semantic.accentEmeraldContainer, semantic.accentEmerald)
        MemoryType.REFERENCE -> MemoryVisualStyle(SokamiIcons.Globe, SokamiShapes.WebToolBadge, semantic.accentSkyContainer, semantic.accentSky)
    }
}

/**
 * Transparent Memory Management Pane (Desktop `@sokami/desktop-memory` parity):
 * - Search + category filter pills (`SokamiToggleChip`)
 * - Inspectable, editable, pinnable `SegmentedListItem` memory library
 * - Full-width editor `ModalBottomSheet` + destructive confirmation `SokamiExpressiveDialog`
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun MemorySettingsPane(
    memories: List<MemoryDocument>,
    showBack: Boolean,
    onBack: () -> Unit,
    callbacks: ExpressiveSettingsCallbacks,
    modifier: Modifier = Modifier,
    activeBackend: BackendKind = BackendKind.LOCAL,
) {
    val context = LocalContext.current
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current
    val scope = rememberCoroutineScope()
    val searchState = rememberTextFieldState()
    val query = searchState.text.toString().trim()

    var filterType by remember { mutableStateOf<MemoryType?>(null) }
    var editingDoc by remember { mutableStateOf<MemoryDocument?>(null) }
    var creatingNew by remember { mutableStateOf(false) }
    var pendingDelete by remember { mutableStateOf<MemoryDocument?>(null) }
    var actionError by remember { mutableStateOf<String?>(null) }

    val filtered = remember(memories, query, filterType) {
        memories.filter { m ->
            (filterType == null || m.type == filterType) &&
                (query.isEmpty() ||
                    m.name.contains(query, ignoreCase = true) ||
                    m.description.contains(query, ignoreCase = true) ||
                    m.body.contains(query, ignoreCase = true))
        }
    }

    SettingsExpressiveScaffold(
        title = stringResource(R.string.settings_tab_memory),
        subtitle = if (memories.isNotEmpty()) stringResource(R.string.memory_count_fmt, memories.size) else null,
        showBack = showBack,
        onBack = onBack,
        actions = {
            SokamiTonalIconButton(
                onClick = { creatingNew = true },
                containerColor = cs.primaryContainer,
                contentColor = cs.onPrimaryContainer,
            ) {
                Icon(
                    imageVector = SokamiIcons.Add,
                    contentDescription = stringResource(R.string.memory_add_btn),
                    modifier = Modifier.size(19.dp),
                )
            }
        },
        modifier = modifier,
    ) { innerPadding ->
        LazyColumn(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding)
                .imePadding(),
            contentPadding = PaddingValues(horizontal = 16.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            if (activeBackend == BackendKind.REMOTE) {
                item(key = "memory_local_banner") {
                    LocalOnlyScopeBanner()
                    Spacer(Modifier.height(12.dp))
                }
            }
            if (actionError != null) {
                item(key = "memory_action_error") {
                    Surface(
                        shape = RoundedCornerShape(16.dp),
                        color = semantic.dangerBg,
                        border = BorderStroke(1.dp, semantic.danger.copy(alpha = 0.4f)),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text(
                            text = actionError!!,
                            style = MaterialTheme.typography.bodySmall,
                            color = semantic.danger,
                            modifier = Modifier.padding(12.dp),
                        )
                    }
                    Spacer(Modifier.height(12.dp))
                }
            }
            if (memories.isNotEmpty()) {
                item(key = "memory_search") {
                    SokamiSearchPill(
                        state = searchState,
                        placeholder = stringResource(R.string.memory_search_hint),
                        containerColor = semantic.cardSurface,
                    )
                    Spacer(Modifier.height(12.dp))
                }
                item(key = "memory_filters") {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        SokamiToggleChip(
                            checked = filterType == null,
                            onCheckedChange = { filterType = null },
                            label = stringResource(R.string.memory_filter_all),
                        )
                        MemoryType.entries.forEach { t ->
                            SokamiToggleChip(
                                checked = filterType == t,
                                onCheckedChange = { filterType = if (filterType == t) null else t },
                                label = memoryTypeLabel(t),
                            )
                        }
                    }
                    Spacer(Modifier.height(12.dp))
                }
            }

            if (memories.isEmpty()) {
                item(key = "memory_empty_library") {
                    Surface(
                        shape = RoundedCornerShape(26.dp),
                        color = semantic.cardSurface,
                        border = BorderStroke(if (semantic.isDark) 1.dp else 0.5.dp, semantic.border),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 22.dp, vertical = 28.dp),
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            SokamiHeroMorphEmblem(size = 72.dp, showHalo = true) {
                                Icon(
                                    imageVector = SokamiIcons.Brain,
                                    contentDescription = null,
                                    tint = cs.onPrimaryContainer,
                                    modifier = Modifier.size(32.dp),
                                )
                            }
                            Text(
                                text = stringResource(R.string.memory_empty_title),
                                style = MaterialTheme.typography.titleMedium,
                                fontWeight = FontWeight.SemiBold,
                                textAlign = TextAlign.Center,
                            )
                            Text(
                                text = stringResource(R.string.memory_empty_body),
                                style = MaterialTheme.typography.bodySmall,
                                color = cs.onSurfaceVariant,
                                textAlign = TextAlign.Center,
                                modifier = Modifier.widthIn(max = 280.dp),
                            )
                            SokamiPrimaryButton(onClick = { creatingNew = true }) {
                                Icon(SokamiIcons.Add, contentDescription = null, modifier = Modifier.size(16.dp))
                                Spacer(Modifier.width(6.dp))
                                Text(stringResource(R.string.memory_add_btn))
                            }
                        }
                    }
                }
            } else if (filtered.isEmpty()) {
                item(key = "memory_empty_filter") {
                    Surface(
                        shape = RoundedCornerShape(24.dp),
                        color = semantic.cardSurface,
                        border = BorderStroke(if (semantic.isDark) 1.dp else 0.5.dp, semantic.border),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 22.dp, vertical = 24.dp),
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            Text(
                                text = stringResource(R.string.memory_filter_empty_title),
                                style = MaterialTheme.typography.titleMedium,
                                fontWeight = FontWeight.SemiBold,
                                textAlign = TextAlign.Center,
                            )
                            Text(
                                text = stringResource(R.string.memory_filter_empty_body),
                                style = MaterialTheme.typography.bodySmall,
                                color = cs.onSurfaceVariant,
                                textAlign = TextAlign.Center,
                                modifier = Modifier.widthIn(max = 280.dp),
                            )
                            SokamiTonalButton(
                                onClick = {
                                    searchState.clearText()
                                    filterType = null
                                },
                            ) {
                                Text(stringResource(R.string.memory_clear_filter))
                            }
                        }
                    }
                }
            } else {
                itemsIndexed(filtered, key = { _, doc -> doc.slug }) { idx, doc ->
                    val vis = memoryVisualStyle(doc.type)
                    val preview = doc.description.ifBlank { doc.body.replace('\n', ' ').trim() }
                    SokamiSegmentedRow(
                        index = idx,
                        count = filtered.size,
                        headline = doc.name,
                        supporting = "${memoryTypeLabel(doc.type)} · $preview",
                        supportingMaxLines = 2,
                        leadingIcon = vis.icon,
                        leadingBadgeShape = vis.shape,
                        leadingBadgeColor = vis.bg,
                        leadingTint = vis.fg,
                        modifier = Modifier.animateItem(),
                        trailing = {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(2.dp),
                            ) {
                                SokamiIconButton(
                                    onClick = {
                                        scope.launch {
                                            actionError = null
                                            callbacks.onToggleMemoryPinned(doc.slug, !doc.pinned).onFailure {
                                                actionError = it.message ?: context.getString(R.string.err_generic_failed)
                                            }
                                        }
                                    },
                                    modifier = Modifier.size(44.dp),
                                ) {
                                    Icon(
                                        imageVector = SokamiIcons.Pin,
                                        contentDescription = stringResource(if (doc.pinned) R.string.memory_unpin_action else R.string.memory_pin_action),
                                        tint = if (doc.pinned) cs.primary else cs.onSurfaceVariant.copy(alpha = 0.55f),
                                        modifier = Modifier.size(17.dp),
                                    )
                                }
                                Icon(
                                    imageVector = SokamiIcons.ChevronRight,
                                    contentDescription = null,
                                    tint = cs.onSurfaceVariant,
                                    modifier = Modifier.size(16.dp),
                                )
                            }
                        },
                        onClick = { editingDoc = doc },
                    )
                }
            }

            item(key = "memory_bottom_spacer") { Spacer(Modifier.height(16.dp)) }
        }
    }

    if (creatingNew || editingDoc != null) {
        val target = editingDoc
        val titleState = rememberTextFieldState(target?.name.orEmpty())
        val descState = rememberTextFieldState(target?.description.orEmpty())
        val bodyState = rememberTextFieldState(target?.body.orEmpty())
        var chosenType by remember(target) { mutableStateOf(target?.type ?: MemoryType.USER) }
        var pinned by remember(target) { mutableStateOf(target?.pinned ?: false) }
        var saving by remember(target) { mutableStateOf(false) }
        var sheetError by remember(target) { mutableStateOf<String?>(null) }

        SokamiModalBottomSheet(
            onDismissRequest = {
                if (!saving) {
                    creatingNew = false
                    editingDoc = null
                }
            },
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState())
                    .padding(horizontal = 20.dp, vertical = 10.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Text(
                    text = stringResource(if (target == null) R.string.memory_add_btn else R.string.memory_edit_title),
                    style = MaterialTheme.typography.titleLarge,
                    fontWeight = FontWeight.SemiBold,
                )
                if (sheetError != null) {
                    Text(sheetError!!, style = MaterialTheme.typography.bodySmall, color = semantic.danger)
                }
                SokamiTonalTextField(
                    state = titleState,
                    label = stringResource(R.string.memory_field_title),
                    containerColor = semantic.cardSurface,
                    keyboardOptions = KeyboardOptions(
                        capitalization = KeyboardCapitalization.Sentences,
                        imeAction = ImeAction.Next,
                    ),
                )
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    MemoryType.entries.forEach { t ->
                        SokamiToggleChip(
                            checked = chosenType == t,
                            onCheckedChange = { if (it) chosenType = t },
                            label = memoryTypeLabel(t),
                        )
                    }
                }
                SokamiTonalTextField(
                    state = descState,
                    label = stringResource(R.string.memory_field_desc),
                    containerColor = semantic.cardSurface,
                    keyboardOptions = KeyboardOptions(
                        capitalization = KeyboardCapitalization.Sentences,
                        imeAction = ImeAction.Next,
                    ),
                )
                SokamiTonalTextField(
                    state = bodyState,
                    label = stringResource(R.string.memory_field_body),
                    singleLine = false,
                    minHeight = 128.dp,
                    containerColor = semantic.cardSurface,
                    keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences),
                )
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text(stringResource(R.string.memory_field_pinned), style = MaterialTheme.typography.bodyMedium)
                    SokamiSwitch(checked = pinned, onCheckedChange = { pinned = it })
                }
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    if (target != null) {
                        SokamiDangerButton(
                            enabled = !saving,
                            onClick = {
                                editingDoc = null
                                pendingDelete = target
                            },
                        ) {
                            Text(stringResource(R.string.action_delete))
                        }
                        Spacer(Modifier.weight(1f))
                    }
                    SokamiOutlinedButton(
                        enabled = !saving,
                        onClick = {
                            creatingNew = false
                            editingDoc = null
                        },
                    ) {
                        Text(stringResource(R.string.action_cancel))
                    }
                    SokamiPrimaryButton(
                        enabled = !saving && titleState.text.isNotBlank() && bodyState.text.isNotBlank(),
                        onClick = {
                            saving = true
                            sheetError = null
                            scope.launch {
                                callbacks.onSaveMemory(
                                    target?.slug,
                                    titleState.text.toString().trim(),
                                    descState.text.toString().trim(),
                                    chosenType,
                                    bodyState.text.toString().trim(),
                                    pinned,
                                ).fold(
                                    onSuccess = {
                                        creatingNew = false
                                        editingDoc = null
                                    },
                                    onFailure = {
                                        sheetError = it.message ?: context.getString(R.string.err_generic_failed)
                                    },
                                )
                                saving = false
                            }
                        },
                    ) {
                        if (saving) {
                            SokamiCircularWavyProgress(size = 15.dp, color = cs.onPrimary)
                            Spacer(Modifier.width(6.dp))
                        }
                        Text(stringResource(R.string.action_save))
                    }
                }
                Spacer(Modifier.height(10.dp))
            }
        }
    }

    pendingDelete?.let { doc ->
        SokamiExpressiveDialog(
            onDismissRequest = { pendingDelete = null },
            title = stringResource(R.string.memory_delete_title),
            body = stringResource(R.string.memory_delete_body, doc.name),
            icon = SokamiIcons.Delete,
            destructive = true,
            confirmLabel = stringResource(R.string.action_delete),
            dismissLabel = stringResource(R.string.action_cancel),
            onConfirm = {
                scope.launch {
                    actionError = null
                    callbacks.onDeleteMemory(doc.slug).onFailure {
                        actionError = it.message ?: context.getString(R.string.err_generic_failed)
                    }
                }
                pendingDelete = null
            },
        )
    }
}

/**
 * Prompts, Presets & Chat Automation Settings Pane (Desktop `prompts-settings.tsx` + `chat-aux-settings.tsx` parity):
 * - Auto-Title & Auto-Compaction toggles + MD3E 1.6 floating-label threshold slider (50%–95%)
 * - System / Compaction / Title prompt editor with Append/Replace mode & default reference viewer
 * - Named Prompt Presets (`SokamiToggleChip` quick activation + create/edit/delete sheets)
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun PromptsSettingsPane(
    snapshot: PromptSettingsSnapshot,
    showBack: Boolean,
    onBack: () -> Unit,
    callbacks: ExpressiveSettingsCallbacks,
    modifier: Modifier = Modifier,
    activeBackend: BackendKind = BackendKind.LOCAL,
) {
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current
    val haptics = LocalSokamiHaptics.current
    val reducedMotion = LocalReducedMotion.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()

    var activeSlot by remember { mutableStateOf(PromptSlot.SYSTEM) }
    val slotConfig = snapshot.templates[activeSlot]
    var overlayMode by remember(activeSlot, slotConfig) {
        mutableStateOf(slotConfig?.mode ?: PromptOverlayMode.APPEND)
    }
    var seededDefaultForReplace by remember(activeSlot, slotConfig?.updatedAt) { mutableStateOf(false) }
    val editorState = rememberTextFieldState(slotConfig?.content.orEmpty())
    LaunchedEffect(activeSlot, slotConfig?.updatedAt) {
        editorState.setTextAndPlaceCursorAtEnd(slotConfig?.content.orEmpty())
        overlayMode = slotConfig?.mode ?: PromptOverlayMode.APPEND
        seededDefaultForReplace = false
    }

    var savedBanner by remember { mutableStateOf(false) }
    var paneError by remember { mutableStateOf<String?>(null) }
    var savingTemplate by remember { mutableStateOf(false) }
    var showDefaultRef by remember { mutableStateOf(false) }
    var defaultRefCopied by remember(activeSlot) { mutableStateOf(false) }
    var showNewPresetSheet by remember { mutableStateOf(false) }
    var editingPreset by remember { mutableStateOf<PromptPreset?>(null) }
    var presetToDelete by remember { mutableStateOf<PromptPreset?>(null) }
    var thresholdDraft by remember(snapshot.automation.autoCompactionThreshold) {
        mutableFloatStateOf(snapshot.automation.autoCompactionThreshold)
    }

    LaunchedEffect(defaultRefCopied) {
        if (defaultRefCopied) {
            delay(2_000)
            defaultRefCopied = false
        }
    }

    // Clear stale saved banner whenever user edits template text
    LaunchedEffect(editorState) {
        snapshotFlow { editorState.text.toString() }.collect {
            if (savedBanner) savedBanner = false
        }
    }

    // Debounce threshold slider persistence so dragging never storms SQLite
    LaunchedEffect(thresholdDraft) {
        if (thresholdDraft != snapshot.automation.autoCompactionThreshold) {
            delay(250L)
            callbacks.onUpdateChatAutomation(snapshot.automation.copy(autoCompactionThreshold = thresholdDraft))
                .onFailure { paneError = it.message ?: context.getString(R.string.err_generic_failed) }
        }
    }

    SettingsExpressiveScaffold(
        title = stringResource(R.string.settings_tab_prompts),
        showBack = showBack,
        onBack = onBack,
        modifier = modifier,
    ) { innerPadding ->
        LazyColumn(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding)
                .imePadding(),
            contentPadding = PaddingValues(horizontal = 16.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(18.dp),
        ) {
            if (activeBackend == BackendKind.REMOTE) {
                item { LocalOnlyScopeBanner() }
            }
            if (paneError != null) {
                item {
                    Surface(
                        shape = RoundedCornerShape(16.dp),
                        color = semantic.dangerBg,
                        border = BorderStroke(1.dp, semantic.danger.copy(alpha = 0.4f)),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text(
                            text = paneError!!,
                            style = MaterialTheme.typography.bodySmall,
                            color = semantic.danger,
                            modifier = Modifier.padding(12.dp),
                        )
                    }
                }
            }

            // 1. Chat Automation (Auto-Title + Auto-Compaction + tightly bound Threshold Slider)
            item {
                val cardBorder = BorderStroke(if (semantic.isDark) 1.dp else 0.5.dp, semantic.border)
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    SokamiSegmentedColumn(title = stringResource(R.string.prompts_automation_section)) {
                        SokamiSegmentedSwitchRow(
                            index = 0,
                            count = 2,
                            headline = stringResource(R.string.prompts_auto_title),
                            supporting = stringResource(R.string.prompts_auto_title_hint),
                            leadingIcon = SokamiIcons.Sparkle,
                            leadingBadgeShape = SokamiShapes.SunnyBadge,
                            leadingBadgeColor = semantic.accentAmberContainer,
                            leadingTint = semantic.accentAmber,
                            checked = snapshot.automation.autoTitleEnabled,
                            onCheckedChange = { enabled ->
                                scope.launch {
                                    paneError = null
                                    callbacks.onUpdateChatAutomation(snapshot.automation.copy(autoTitleEnabled = enabled))
                                        .onFailure { paneError = it.message ?: context.getString(R.string.err_generic_failed) }
                                }
                            },
                        )
                        SokamiSegmentedSwitchRow(
                            index = 1,
                            count = 2,
                            headline = stringResource(R.string.prompts_auto_compact),
                            supporting = stringResource(R.string.prompts_auto_compact_hint),
                            leadingIcon = SokamiIcons.Compact,
                            leadingBadgeShape = SokamiShapes.CookieBadge,
                            leadingBadgeColor = cs.primaryContainer,
                            leadingTint = cs.onPrimaryContainer,
                            checked = snapshot.automation.autoCompactionEnabled,
                            onCheckedChange = { enabled ->
                                scope.launch {
                                    paneError = null
                                    callbacks.onUpdateChatAutomation(snapshot.automation.copy(autoCompactionEnabled = enabled))
                                        .onFailure { paneError = it.message ?: context.getString(R.string.err_generic_failed) }
                                }
                            },
                        )
                    }
                    AnimatedVisibility(
                        visible = snapshot.automation.autoCompactionEnabled,
                        enter = if (reducedMotion) EnterTransition.None else expandVertically() + fadeIn(SokamiMotion.quickFloat()),
                        exit = if (reducedMotion) ExitTransition.None else shrinkVertically() + fadeOut(SokamiMotion.quickFloat()),
                    ) {
                        Surface(
                            shape = RoundedCornerShape(22.dp),
                            color = semantic.cardSurface,
                            border = cardBorder,
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Column(
                                modifier = Modifier.padding(16.dp),
                                verticalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                ) {
                                    Text(
                                        text = stringResource(R.string.prompts_auto_compact_threshold),
                                        style = MaterialTheme.typography.titleSmall,
                                        fontWeight = FontWeight.Medium,
                                    )
                                    SokamiStatusPill(
                                        label = "${(thresholdDraft * 100f).roundToInt()}%",
                                        accentColor = cs.onPrimaryContainer,
                                        containerColor = cs.primaryContainer,
                                        showDot = false,
                                    )
                                }
                                SokamiExpressiveSlider(
                                    value = thresholdDraft,
                                    onValueChange = { next ->
                                        val snapped = ((next * 20f).roundToInt() / 20f).coerceIn(0.50f, 0.95f)
                                        if (snapped != thresholdDraft) {
                                            thresholdDraft = snapped
                                        }
                                    },
                                    valueRange = 0.50f..0.95f,
                                    steps = 8,
                                    valueLabel = { v -> "${(v * 100f).roundToInt()}%" },
                                )
                            }
                        }
                    }
                }
            }

            // 2. Named Presets
            item {
                Surface(
                    shape = RoundedCornerShape(22.dp),
                    color = semantic.cardSurface,
                    border = BorderStroke(if (semantic.isDark) 1.dp else 0.5.dp, semantic.border),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Column(
                        modifier = Modifier.padding(16.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Text(
                                text = stringResource(R.string.prompts_presets_section),
                                style = MaterialTheme.typography.titleSmall,
                                fontWeight = FontWeight.SemiBold,
                            )
                            SokamiTonalButton(
                                onClick = { showNewPresetSheet = true },
                                contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                            ) {
                                Icon(SokamiIcons.Add, contentDescription = null, modifier = Modifier.size(15.dp))
                                Spacer(Modifier.width(4.dp))
                                Text(stringResource(R.string.prompts_preset_add), style = MaterialTheme.typography.labelMedium)
                            }
                        }
                        FlowRow(
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            SokamiToggleChip(
                                checked = snapshot.activePreset == null,
                                onCheckedChange = {
                                    scope.launch {
                                        paneError = null
                                        callbacks.onSetActivePromptPreset(null)
                                            .onFailure { paneError = it.message ?: context.getString(R.string.err_generic_failed) }
                                    }
                                },
                                label = stringResource(R.string.prompts_preset_none),
                                onCardSurface = true,
                            )
                            snapshot.presets.forEach { preset ->
                                val isActive = snapshot.activePreset == preset.name
                                val presetBg by animateColorAsState(
                                    targetValue = if (isActive) cs.primaryContainer else semantic.inputSurface,
                                    animationSpec = if (reducedMotion) snap() else SokamiMotion.quickEffects(),
                                    label = "presetBg_${preset.name}",
                                )
                                Surface(
                                    shape = CircleShape,
                                    color = presetBg,
                                    border = BorderStroke(
                                        0.75.dp,
                                        if (isActive) cs.primary.copy(alpha = 0.45f) else semantic.border,
                                    ),
                                ) {
                                    Row(
                                        modifier = Modifier.padding(start = 12.dp, end = 4.dp, top = 2.dp, bottom = 2.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                                    ) {
                                        Row(
                                            modifier = Modifier
                                                .clickable {
                                                    haptics.toggle(!isActive)
                                                    scope.launch {
                                                        paneError = null
                                                        callbacks.onSetActivePromptPreset(if (isActive) null else preset.name)
                                                            .onFailure { paneError = it.message ?: context.getString(R.string.err_generic_failed) }
                                                    }
                                                }
                                                .padding(vertical = 8.dp, horizontal = 2.dp),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(5.dp),
                                        ) {
                                            if (isActive) {
                                                Icon(
                                                    SokamiIcons.Check,
                                                    contentDescription = null,
                                                    tint = cs.onPrimaryContainer,
                                                    modifier = Modifier.size(14.dp),
                                                )
                                            }
                                            Text(
                                                text = preset.name,
                                                style = MaterialTheme.typography.labelLarge,
                                                fontWeight = if (isActive) FontWeight.SemiBold else FontWeight.Medium,
                                                color = if (isActive) cs.onPrimaryContainer else cs.onSurface,
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis,
                                            )
                                        }
                                        SokamiIconButton(
                                            onClick = { editingPreset = preset },
                                            modifier = Modifier.size(36.dp),
                                        ) {
                                            Icon(
                                                SokamiIcons.Edit,
                                                contentDescription = stringResource(R.string.prompts_preset_edit_title),
                                                tint = if (isActive) cs.onPrimaryContainer else cs.onSurfaceVariant,
                                                modifier = Modifier.size(15.dp),
                                            )
                                        }
                                        SokamiIconButton(
                                            onClick = {
                                                haptics.reject()
                                                presetToDelete = preset
                                            },
                                            hapticClick = false,
                                            modifier = Modifier.size(36.dp),
                                        ) {
                                            Icon(
                                                SokamiIcons.Close,
                                                contentDescription = stringResource(R.string.action_delete),
                                                tint = if (isActive) cs.onPrimaryContainer else cs.onSurfaceVariant,
                                                modifier = Modifier.size(15.dp),
                                            )
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }

            // 3. Custom Prompt Template Editor (System / Compaction / Title)
            item {
                Surface(
                    shape = RoundedCornerShape(22.dp),
                    color = semantic.cardSurface,
                    border = BorderStroke(if (semantic.isDark) 1.dp else 0.5.dp, semantic.border),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Column(
                        modifier = Modifier.padding(16.dp),
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Text(
                            text = stringResource(R.string.prompts_template_section),
                            style = MaterialTheme.typography.titleSmall,
                            fontWeight = FontWeight.SemiBold,
                        )
                        SokamiConnectedButtonGroup(
                            options = listOf(
                                SokamiSegmentOption(PromptSlot.SYSTEM, stringResource(R.string.prompts_slot_system)),
                                SokamiSegmentOption(PromptSlot.COMPACTION, stringResource(R.string.prompts_slot_compaction)),
                                SokamiSegmentOption(PromptSlot.TITLE, stringResource(R.string.prompts_slot_title)),
                            ),
                            selected = activeSlot,
                            onSelect = {
                                activeSlot = it
                                savedBanner = false
                                paneError = null
                            },
                            onCardSurface = true,
                            modifier = Modifier.fillMaxWidth(),
                        )
                        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            Text(
                                text = stringResource(R.string.prompts_mode_label),
                                style = MaterialTheme.typography.labelMedium,
                                color = cs.onSurfaceVariant,
                                modifier = Modifier.padding(start = 4.dp),
                            )
                            SokamiConnectedButtonGroup(
                                options = listOf(
                                    SokamiSegmentOption(PromptOverlayMode.APPEND, stringResource(R.string.prompts_mode_append)),
                                    SokamiSegmentOption(PromptOverlayMode.REPLACE, stringResource(R.string.prompts_mode_replace)),
                                ),
                                selected = overlayMode,
                                onSelect = { nextMode ->
                                    val defaultText = snapshot.defaults[activeSlot].orEmpty()
                                    if (nextMode == PromptOverlayMode.REPLACE && editorState.text.isBlank() && defaultText.isNotBlank()) {
                                        editorState.setTextAndPlaceCursorAtEnd(defaultText)
                                        seededDefaultForReplace = true
                                    } else if (nextMode == PromptOverlayMode.APPEND && seededDefaultForReplace && editorState.text.toString() == defaultText) {
                                        editorState.setTextAndPlaceCursorAtEnd("")
                                        seededDefaultForReplace = false
                                    }
                                    overlayMode = nextMode
                                    savedBanner = false
                                    paneError = null
                                },
                                onCardSurface = true,
                                secondaryTone = true,
                                modifier = Modifier.fillMaxWidth(),
                            )
                        }
                        SokamiTonalTextField(
                            state = editorState,
                            placeholder = stringResource(R.string.prompts_content_hint),
                            singleLine = false,
                            minHeight = 140.dp,
                            containerColor = semantic.inputSurface,
                        )
                        if (savedBanner) {
                            Text(
                                text = stringResource(R.string.prompts_saved_hint),
                                style = MaterialTheme.typography.bodySmall,
                                color = semantic.success,
                            )
                        }
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
                        ) {
                            SokamiOutlinedButton(
                                enabled = !savingTemplate,
                                onClick = {
                                    savingTemplate = true
                                    paneError = null
                                    scope.launch {
                                        callbacks.onResetPromptTemplate(activeSlot).fold(
                                            onSuccess = {
                                                editorState.setTextAndPlaceCursorAtEnd("")
                                                overlayMode = PromptOverlayMode.APPEND
                                                seededDefaultForReplace = false
                                                savedBanner = true
                                            },
                                            onFailure = {
                                                paneError = it.message ?: context.getString(R.string.err_generic_failed)
                                            },
                                        )
                                        savingTemplate = false
                                    }
                                },
                            ) {
                                Text(stringResource(R.string.prompts_reset_btn))
                            }
                            SokamiPrimaryButton(
                                enabled = !savingTemplate && (overlayMode != PromptOverlayMode.REPLACE || editorState.text.isNotBlank()),
                                onClick = {
                                    savingTemplate = true
                                    paneError = null
                                    scope.launch {
                                        callbacks.onSavePromptTemplate(activeSlot, overlayMode, editorState.text.toString()).fold(
                                            onSuccess = {
                                                haptics.confirm()
                                                seededDefaultForReplace = false
                                                savedBanner = true
                                            },
                                            onFailure = {
                                                haptics.reject()
                                                paneError = it.message ?: context.getString(R.string.err_generic_failed)
                                            },
                                        )
                                        savingTemplate = false
                                    }
                                },
                            ) {
                                if (savingTemplate) {
                                    SokamiCircularWavyProgress(size = 15.dp, color = cs.onPrimary)
                                    Spacer(Modifier.width(6.dp))
                                }
                                Text(stringResource(R.string.prompts_save_btn))
                            }
                        }

                        // Collapsible built-in default reference
                        val defaultText = snapshot.defaults[activeSlot].orEmpty()
                        if (defaultText.isNotBlank()) {
                            val defaultChevronDeg by animateFloatAsState(
                                targetValue = if (showDefaultRef) 180f else 0f,
                                animationSpec = if (reducedMotion) snap() else SokamiMotion.snapSpatial(),
                                label = "defaultRefChevron",
                            )
                            val defaultRefDesc = stringResource(
                                if (showDefaultRef) R.string.state_expanded else R.string.state_collapsed,
                            )
                            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .clickable {
                                            haptics.click()
                                            showDefaultRef = !showDefaultRef
                                        }
                                        .semantics { stateDescription = defaultRefDesc }
                                        .padding(vertical = 4.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Text(
                                        text = stringResource(R.string.prompts_default_ref),
                                        style = MaterialTheme.typography.labelMedium,
                                        color = cs.onSurfaceVariant,
                                        modifier = Modifier.weight(1f),
                                    )
                                    SokamiIconButton(
                                        onClick = {
                                            val ok = copyToClipboard(context, "sokami_default_prompt", defaultText)
                                            if (ok) {
                                                haptics.confirm()
                                                defaultRefCopied = true
                                            } else {
                                                haptics.reject()
                                            }
                                        },
                                        hapticClick = false,
                                        modifier = Modifier.size(40.dp),
                                    ) {
                                        AnimatedContent(
                                            targetState = defaultRefCopied,
                                            transitionSpec = {
                                                if (reducedMotion) {
                                                    EnterTransition.None togetherWith ExitTransition.None
                                                } else {
                                                    (fadeIn(SokamiMotion.quickFloat()) + scaleIn(initialScale = 0.8f)) togetherWith
                                                        (fadeOut(SokamiMotion.quickFloat()) + scaleOut(targetScale = 0.8f))
                                                }
                                            },
                                            label = "defaultPromptCopy",
                                        ) { isCopied ->
                                            Icon(
                                                imageVector = if (isCopied) SokamiIcons.Check else SokamiIcons.Copy,
                                                contentDescription = stringResource(if (isCopied) R.string.action_copied else R.string.action_copy),
                                                tint = if (isCopied) semantic.success else cs.onSurfaceVariant,
                                                modifier = Modifier.size(16.dp),
                                            )
                                        }
                                    }
                                    Icon(
                                        imageVector = SokamiIcons.ChevronDown,
                                        contentDescription = null,
                                        tint = cs.onSurfaceVariant,
                                        modifier = Modifier
                                            .size(16.dp)
                                            .graphicsLayer { rotationZ = defaultChevronDeg },
                                    )
                                }
                                AnimatedVisibility(
                                    visible = showDefaultRef,
                                    enter = if (reducedMotion) EnterTransition.None else expandVertically() + fadeIn(SokamiMotion.quickFloat()),
                                    exit = if (reducedMotion) ExitTransition.None else shrinkVertically() + fadeOut(SokamiMotion.quickFloat()),
                                ) {
                                    Surface(
                                        shape = RoundedCornerShape(14.dp),
                                        color = semantic.codeBg,
                                        border = BorderStroke(if (semantic.isDark) 1.dp else 0.75.dp, semantic.border),
                                        modifier = Modifier.fillMaxWidth(),
                                    ) {
                                        SelectionContainer {
                                            Text(
                                                text = defaultText,
                                                style = MaterialTheme.typography.bodySmall.copy(
                                                    fontFamily = SokamiMonoFontFamily,
                                                    lineHeight = 18.sp,
                                                ),
                                                color = cs.onSurfaceVariant,
                                                modifier = Modifier.padding(12.dp),
                                            )
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }

            item { Spacer(Modifier.height(16.dp)) }
        }
    }

    if (showNewPresetSheet || editingPreset != null) {
        val targetPreset = editingPreset
        val nameState = rememberTextFieldState(targetPreset?.name.orEmpty())
        val bodyState = rememberTextFieldState(targetPreset?.content.orEmpty())
        var presetMode by remember(targetPreset) { mutableStateOf(targetPreset?.mode ?: PromptOverlayMode.APPEND) }
        var savingPreset by remember(targetPreset) { mutableStateOf(false) }
        var presetError by remember(targetPreset) { mutableStateOf<String?>(null) }

        SokamiModalBottomSheet(
            onDismissRequest = {
                if (!savingPreset) {
                    showNewPresetSheet = false
                    editingPreset = null
                }
            },
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState())
                    .padding(horizontal = 20.dp, vertical = 10.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Text(
                    text = stringResource(if (targetPreset == null) R.string.prompts_preset_add else R.string.prompts_preset_edit_title),
                    style = MaterialTheme.typography.titleLarge,
                    fontWeight = FontWeight.SemiBold,
                )
                if (presetError != null) {
                    Text(presetError!!, style = MaterialTheme.typography.bodySmall, color = semantic.danger)
                }
                SokamiTonalTextField(
                    state = nameState,
                    label = stringResource(R.string.prompts_presets_section),
                    placeholder = stringResource(R.string.prompts_preset_name_hint),
                    containerColor = semantic.cardSurface,
                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Next),
                )
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(
                        text = stringResource(R.string.prompts_mode_label),
                        style = MaterialTheme.typography.labelMedium,
                        color = cs.onSurfaceVariant,
                        modifier = Modifier.padding(start = 4.dp),
                    )
                    SokamiConnectedButtonGroup(
                        options = listOf(
                            SokamiSegmentOption(PromptOverlayMode.APPEND, stringResource(R.string.prompts_mode_append)),
                            SokamiSegmentOption(PromptOverlayMode.REPLACE, stringResource(R.string.prompts_mode_replace)),
                        ),
                        selected = presetMode,
                        onSelect = { presetMode = it },
                        secondaryTone = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
                SokamiTonalTextField(
                    state = bodyState,
                    label = stringResource(R.string.prompts_template_section),
                    placeholder = stringResource(R.string.prompts_content_hint),
                    singleLine = false,
                    minHeight = 120.dp,
                    containerColor = semantic.cardSurface,
                )
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
                ) {
                    SokamiOutlinedButton(
                        enabled = !savingPreset,
                        onClick = {
                            showNewPresetSheet = false
                            editingPreset = null
                        },
                    ) {
                        Text(stringResource(R.string.action_cancel))
                    }
                    SokamiPrimaryButton(
                        enabled = !savingPreset && nameState.text.isNotBlank() && bodyState.text.isNotBlank(),
                        onClick = {
                            savingPreset = true
                            presetError = null
                            scope.launch {
                                val nm = nameState.text.toString().trim().take(48)
                                val saveRes = callbacks.onSavePromptPreset(nm, presetMode, bodyState.text.toString().trim())
                                if (saveRes.isSuccess) {
                                    if (targetPreset != null && targetPreset.name != nm) {
                                        callbacks.onDeletePromptPreset(targetPreset.name).onFailure { }
                                    }
                                    if (targetPreset == null || snapshot.activePreset == targetPreset.name) {
                                        callbacks.onSetActivePromptPreset(nm).onFailure { }
                                    }
                                    showNewPresetSheet = false
                                    editingPreset = null
                                } else {
                                    presetError = saveRes.exceptionOrNull()?.message ?: context.getString(R.string.err_generic_failed)
                                }
                                savingPreset = false
                            }
                        },
                    ) {
                        if (savingPreset) {
                            SokamiCircularWavyProgress(size = 15.dp, color = cs.onPrimary)
                            Spacer(Modifier.width(6.dp))
                        }
                        Text(stringResource(R.string.action_save))
                    }
                }
                Spacer(Modifier.height(10.dp))
            }
        }
    }

    presetToDelete?.let { p ->
        SokamiExpressiveDialog(
            onDismissRequest = { presetToDelete = null },
            title = stringResource(R.string.prompts_preset_delete_title),
            body = stringResource(R.string.prompts_preset_delete_body, p.name),
            icon = SokamiIcons.Delete,
            destructive = true,
            confirmLabel = stringResource(R.string.action_delete),
            dismissLabel = stringResource(R.string.action_cancel),
            onConfirm = {
                scope.launch {
                    paneError = null
                    callbacks.onDeletePromptPreset(p.name).onFailure {
                        paneError = it.message ?: context.getString(R.string.err_generic_failed)
                    }
                }
                presetToDelete = null
            },
        )
    }
}
