package com.mashiro.sokami.ui.settings

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.input.clearText
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.mashiro.sokami.core.ModelProviderConfig
import com.mashiro.sokami.ui.R
import com.mashiro.sokami.ui.kit.SokamiCircularWavyProgress
import com.mashiro.sokami.ui.kit.SokamiIcons
import com.mashiro.sokami.ui.kit.SokamiLoadingIndicator
import com.mashiro.sokami.ui.kit.SokamiModalBottomSheet
import com.mashiro.sokami.ui.kit.SokamiOutlinedButton
import com.mashiro.sokami.ui.kit.SokamiPrimaryButton
import com.mashiro.sokami.ui.kit.SokamiSearchPill
import com.mashiro.sokami.ui.kit.SokamiSegmentedRow
import com.mashiro.sokami.ui.kit.SokamiStatusPill
import com.mashiro.sokami.ui.kit.SokamiTonalButton
import com.mashiro.sokami.ui.theme.LocalSokamiColors
import com.mashiro.sokami.ui.theme.LocalSokamiHaptics
import com.mashiro.sokami.ui.theme.tabularNums
import kotlinx.coroutines.launch


/**
 * Searchable multi-select remote model picker sheet (Desktop `RemoteDialogView` parity).
 * Fetches `/models` (or Ollama `/api/tags`), lets the user search & tick only desired models,
 * and marks already-configured models cleanly without duplicating them.
 */
@Composable
internal fun RemoteModelsPickerSheet(
    provider: ModelProviderConfig,
    callbacks: ExpressiveSettingsCallbacks,
    onAdded: (Int) -> Unit,
    onOpenManual: () -> Unit,
    onDismiss: () -> Unit,
) {
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current
    val haptics = LocalSokamiHaptics.current
    val context = LocalContext.current
    val listMaxHeight = (LocalConfiguration.current.screenHeightDp.dp * 0.44f).coerceIn(160.dp, 400.dp)
    val scope = rememberCoroutineScope()

    var reloadToken by remember { mutableIntStateOf(0) }
    var loading by remember { mutableStateOf(true) }
    var loadError by remember { mutableStateOf<String?>(null) }
    var remoteModels by remember { mutableStateOf<List<DiscoveredModelUi>>(emptyList()) }
    var adding by remember { mutableStateOf(false) }

    val searchState = rememberTextFieldState()
    val query = searchState.text.toString().trim()
    val existingIds = remember(provider.models) { provider.models.map { it.modelId.lowercase() }.toSet() }
    val selectedIds = remember { mutableStateMapOf<String, Boolean>() }

    LaunchedEffect(provider.id, reloadToken) {
        loading = true
        loadError = null
        callbacks.onFetchProviderModels(provider.id).fold(
            onSuccess = { list ->
                remoteModels = list
                loading = false
            },
            onFailure = { e ->
                loadError = e.message ?: context.getString(R.string.models_err_fetch_failed)
                loading = false
            },
        )
    }

    val filtered = remember(remoteModels, query) {
        if (query.isEmpty()) remoteModels
        else remoteModels.filter { m ->
            m.modelId.contains(query, ignoreCase = true) || m.displayName.contains(query, ignoreCase = true)
        }
    }
    val chosenList = remember(remoteModels, selectedIds.toMap(), existingIds) {
        remoteModels.filter { m -> m.modelId.lowercase() !in existingIds && selectedIds[m.modelId] == true }
    }

    SokamiModalBottomSheet(onDismissRequest = { if (!adding) onDismiss() }) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 20.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text(
                text = stringResource(R.string.models_remote_title, provider.name),
                style = MaterialTheme.typography.titleLarge,
            )

            when {
                loading -> {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(vertical = 36.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        SokamiLoadingIndicator(size = 42.dp)
                        Text(
                            text = stringResource(R.string.models_remote_loading),
                            style = MaterialTheme.typography.bodyMedium,
                            color = cs.onSurfaceVariant,
                        )
                    }
                }
                loadError != null -> {
                    Surface(
                        shape = RoundedCornerShape(18.dp),
                        color = semantic.dangerBg,
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text(
                            text = loadError!!,
                            style = MaterialTheme.typography.bodySmall,
                            color = semantic.danger,
                            modifier = Modifier.padding(14.dp),
                        )
                    }
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
                    ) {
                        SokamiOutlinedButton(onClick = onOpenManual) {
                            Text(stringResource(R.string.models_add_manual))
                        }
                        SokamiPrimaryButton(onClick = { reloadToken++ }) {
                            Text(stringResource(R.string.action_retry))
                        }
                    }
                }
                remoteModels.isEmpty() -> {
                    Text(
                        text = stringResource(R.string.models_remote_empty),
                        style = MaterialTheme.typography.bodyMedium,
                        color = cs.onSurfaceVariant,
                        modifier = Modifier.padding(vertical = 20.dp),
                    )
                    Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                        SokamiPrimaryButton(onClick = onOpenManual) {
                            Text(stringResource(R.string.models_add_manual))
                        }
                    }
                }
                else -> {
                    SokamiSearchPill(
                        state = searchState,
                        placeholder = stringResource(R.string.models_remote_search),
                        containerColor = semantic.cardSurface,
                    )

                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            text = stringResource(R.string.models_remote_selected_fmt, chosenList.size),
                            style = MaterialTheme.typography.labelMedium.tabularNums(),
                            color = cs.primary,
                            modifier = Modifier.weight(1f),
                        )
                        TextButton(
                            enabled = !adding && filtered.any { it.modelId.lowercase() !in existingIds },
                            onClick = {
                                haptics.click()
                                filtered.forEach { m ->
                                    if (m.modelId.lowercase() !in existingIds) selectedIds[m.modelId] = true
                                }
                            },
                            contentPadding = PaddingValues(horizontal = 8.dp, vertical = 2.dp),
                        ) {
                            Text(stringResource(R.string.models_remote_select_all), style = MaterialTheme.typography.labelMedium)
                        }
                        TextButton(
                            enabled = !adding && chosenList.isNotEmpty(),
                            onClick = {
                                haptics.click()
                                selectedIds.clear()
                            },
                            contentPadding = PaddingValues(horizontal = 8.dp, vertical = 2.dp),
                        ) {
                            Text(stringResource(R.string.models_remote_clear), style = MaterialTheme.typography.labelMedium)
                        }
                    }

                    if (filtered.isEmpty()) {
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(vertical = 24.dp),
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            Text(
                                text = stringResource(R.string.models_remote_no_match),
                                style = MaterialTheme.typography.bodyMedium,
                                color = cs.onSurfaceVariant,
                            )
                            SokamiTonalButton(onClick = { searchState.clearText() }) {
                                Text(stringResource(R.string.models_clear_search))
                            }
                        }
                    } else {
                        LazyColumn(
                            modifier = Modifier
                                .fillMaxWidth()
                                .weight(1f, fill = false)
                                .heightIn(max = listMaxHeight),
                            verticalArrangement = Arrangement.spacedBy(2.dp),
                        ) {
                            itemsIndexed(filtered, key = { _, m -> m.modelId }) { idx, m ->
                                val alreadyAdded = m.modelId.lowercase() in existingIds
                                val isChecked = alreadyAdded || selectedIds[m.modelId] == true
                                SokamiSegmentedRow(
                                    index = idx,
                                    count = filtered.size,
                                    headline = m.displayName.ifBlank { m.modelId },
                                    supporting = "${m.modelId} · ${formatTokenCount(m.contextWindow)} / ${formatTokenCount(m.maxOutputTokens)}",
                                    selected = isChecked && !alreadyAdded,
                                    enabled = !alreadyAdded && !adding,
                                    trailing = {
                                        if (alreadyAdded) {
                                            SokamiStatusPill(
                                                label = stringResource(R.string.models_remote_added),
                                                accentColor = semantic.success,
                                                containerColor = semantic.successContainer,
                                                showDot = false,
                                            )
                                        } else if (isChecked) {
                                            Icon(
                                                imageVector = SokamiIcons.Check,
                                                contentDescription = null,
                                                tint = cs.onPrimaryContainer,
                                                modifier = Modifier.size(18.dp),
                                            )
                                        }
                                    },
                                    onClick = if (alreadyAdded) null else {
                                        {
                                            haptics.toggle(!isChecked)
                                            selectedIds[m.modelId] = !isChecked
                                        }
                                    },
                                )
                            }
                        }
                    }

                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
                    ) {
                        SokamiOutlinedButton(enabled = !adding, onClick = onDismiss) {
                            Text(stringResource(R.string.action_cancel))
                        }
                        SokamiPrimaryButton(
                            enabled = !adding && chosenList.isNotEmpty(),
                            onClick = {
                                scope.launch {
                                    adding = true
                                    callbacks.onAddDiscoveredModels(provider.id, chosenList).fold(
                                        onSuccess = { n -> onAdded(n) },
                                        onFailure = { e -> loadError = e.message },
                                    )
                                    adding = false
                                }
                            },
                        ) {
                            if (adding) {
                                SokamiCircularWavyProgress(size = 15.dp, color = cs.onPrimary)
                                Spacer(Modifier.width(6.dp))
                            }
                            Text(stringResource(R.string.models_remote_submit_fmt, chosenList.size))
                        }
                    }
                }
            }

            Spacer(Modifier.height(10.dp))
        }
    }
}

/**
 * Full-featured keyboard-safe Add / Edit Model sheet (Desktop `ModelDialogView` parity):
 * supports Model ID, Display Name, Protocol override, Context Window + Max Output Tokens,
 * multi-select Reasoning Levels, and collapsible Base URL / Full URL / AuthMode overrides.
 */
