package com.mashiro.sokami.ui.settings

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.mashiro.sokami.core.AuthMode
import com.mashiro.sokami.core.ModelProtocol
import com.mashiro.sokami.core.ModelProviderConfig
import com.mashiro.sokami.core.ProviderPreset
import com.mashiro.sokami.core.ProviderPresets
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

internal sealed interface ProviderPageTarget {
    data object List : ProviderPageTarget
    data class New(val preset: ProviderPreset? = null) : ProviderPageTarget
    data class Edit(val providerId: String) : ProviderPageTarget
}

internal data class HeaderDraft(
    val id: Int,
    val name: String,
    val value: String,
)

internal sealed interface ModelPingResult {
    data object Running : ModelPingResult
    data class Ok(val latencyMs: Long) : ModelPingResult
    data class Err(val message: String) : ModelPingResult
}

internal data class ProviderEditorDraft(
    val formKey: String,
    val name: String,
    val baseUrl: String,
    val protocol: ModelProtocol,
    val fullUrl: Boolean,
    val authMode: AuthMode,
    val apiKeyInput: String,
    val clearApiKey: Boolean,
    val customHeaders: List<HeaderDraft>,
    val nextHeaderId: Int,
    val advancedExpanded: Boolean,
)

internal data class ModelsSettingsUiState(
    val pageTarget: ProviderPageTarget = ProviderPageTarget.List,
    val draft: ProviderEditorDraft? = null,
    val saving: Boolean = false,
    val testing: Boolean = false,
    val diagnosing: Boolean = false,
    val importingPreset: Boolean = false,
    val statusMsg: String? = null,
    val errorMsg: String? = null,
    val diagStepsByProvider: Map<String, List<ProviderDiagStepUi>> = emptyMap(),
    val modelPings: Map<String, ModelPingResult> = emptyMap(),
)

/**
 * Navigation-3 route-scoped ViewModel for [ModelsSettingsPane].
 * Preserves unsaved provider drafts, dirty-state checks, connection tests, and diagnostic steps across
 * configuration changes (screen rotation / multi-window resize), with structured `try/finally` state resets.
 */
class ModelsSettingsViewModel : ViewModel() {
    private val _uiState = MutableStateFlow(ModelsSettingsUiState())
    internal val uiState: StateFlow<ModelsSettingsUiState> = _uiState.asStateFlow()

    internal fun openList() {
        _uiState.update {
            it.copy(
                pageTarget = ProviderPageTarget.List,
                draft = null,
                statusMsg = null,
                errorMsg = null,
            )
        }
    }

    internal fun openNew(preset: ProviderPreset?) {
        val formKey = "new_${preset?.id.orEmpty()}"
        _uiState.update {
            it.copy(
                pageTarget = ProviderPageTarget.New(preset),
                draft = buildInitialDraft(formKey, existing = null, preset = preset),
                statusMsg = null,
                errorMsg = null,
            )
        }
    }

    internal fun openEdit(provider: ModelProviderConfig) {
        _uiState.update {
            it.copy(
                pageTarget = ProviderPageTarget.Edit(provider.id),
                draft = buildInitialDraft(provider.id, existing = provider, preset = null),
                statusMsg = null,
                errorMsg = null,
            )
        }
    }

    internal fun ensureDraft(existing: ModelProviderConfig?, preset: ProviderPreset?): ProviderEditorDraft {
        val formKey = existing?.id ?: "new_${preset?.id.orEmpty()}"
        val current = _uiState.value.draft
        if (current != null && current.formKey == formKey) return current
        val fresh = buildInitialDraft(formKey, existing, preset)
        _uiState.update { it.copy(draft = fresh) }
        return fresh
    }

    internal fun updateDraft(transform: (ProviderEditorDraft) -> ProviderEditorDraft) {
        _uiState.update { cur ->
            val d = cur.draft ?: return@update cur
            cur.copy(draft = transform(d))
        }
    }

    internal fun applyPreset(preset: ProviderPreset) {
        updateDraft { d ->
            d.copy(
                name = preset.name,
                baseUrl = preset.baseUrl,
                protocol = preset.protocol,
                fullUrl = false,
                authMode = AuthMode.DEFAULT,
            )
        }
    }

    internal fun setStatusMessage(msg: String?) {
        _uiState.update { it.copy(statusMsg = msg, errorMsg = null) }
    }

    internal fun computeIsDirty(existing: ModelProviderConfig?, preset: ProviderPreset?): Boolean {
        val d = _uiState.value.draft ?: return false
        val baseName = existing?.name ?: preset?.name.orEmpty()
        val baseUrl = existing?.baseUrl ?: preset?.baseUrl.orEmpty()
        val baseProto = existing?.protocol ?: preset?.protocol ?: ModelProtocol.OPENAI_COMPLETIONS
        val baseFullUrl = existing?.fullUrl ?: false
        val baseAuth = existing?.authMode ?: AuthMode.DEFAULT
        val baseHeaders = existing?.customHeaders.orEmpty()
        val curHeaders = buildMap {
            d.customHeaders.forEach { row ->
                val k = row.name.trim()
                if (k.isNotEmpty()) put(k, row.value.trim())
            }
        }
        return d.name.trim() != baseName.trim() ||
            d.baseUrl.trim() != baseUrl.trim() ||
            d.protocol != baseProto ||
            d.fullUrl != baseFullUrl ||
            d.authMode != baseAuth ||
            d.apiKeyInput.isNotBlank() ||
            d.clearApiKey ||
            curHeaders != baseHeaders
    }

    internal fun saveProvider(
        existing: ModelProviderConfig?,
        callbacks: ExpressiveSettingsCallbacks,
        savedToast: String,
        onSaved: (ModelProviderConfig) -> Unit = {},
    ) {
        val d = _uiState.value.draft ?: return
        val name = d.name.trim()
        val url = d.baseUrl.trim()
        if (_uiState.value.saving || name.isEmpty() || url.isEmpty()) return
        viewModelScope.launch {
            val saved = saveDraftSuspend(existing, d, callbacks, savedToast)
            if (saved != null) onSaved(saved)
        }
    }

    private suspend fun saveDraftSuspend(
        existing: ModelProviderConfig?,
        d: ProviderEditorDraft,
        callbacks: ExpressiveSettingsCallbacks,
        savedToast: String,
    ): ModelProviderConfig? {
        val name = d.name.trim()
        val url = d.baseUrl.trim()
        if (name.isEmpty() || url.isEmpty()) return null
        _uiState.update { it.copy(saving = true, errorMsg = null, statusMsg = null) }
        return try {
            val normalized = ProviderPresets.normalizeBaseUrl(url, d.protocol, d.fullUrl)
            val typedKey = d.apiKeyInput.trim().takeIf { it.isNotEmpty() }
            val headersMap = buildMap {
                d.customHeaders.forEach { row ->
                    val k = row.name.trim()
                    if (k.isNotEmpty()) put(k, row.value.trim())
                }
            }
            val result = callbacks.onSaveProvider(
                existing?.id,
                name,
                d.protocol,
                normalized,
                d.fullUrl,
                d.authMode,
                typedKey,
                d.clearApiKey && typedKey == null,
                headersMap,
            )
            result.fold(
                onSuccess = { saved ->
                    _uiState.update { cur ->
                        val updatedHeaders = saved.customHeaders.entries.mapIndexed { idx, (k, v) ->
                            HeaderDraft(id = idx + 1, name = k, value = v)
                        }
                        cur.copy(
                            pageTarget = ProviderPageTarget.Edit(saved.id),
                            draft = cur.draft?.copy(
                                formKey = saved.id,
                                name = saved.name,
                                baseUrl = saved.baseUrl,
                                protocol = saved.protocol,
                                fullUrl = saved.fullUrl,
                                authMode = saved.authMode,
                                apiKeyInput = "",
                                clearApiKey = false,
                                customHeaders = updatedHeaders,
                                nextHeaderId = updatedHeaders.size + 1,
                            ),
                            statusMsg = savedToast,
                            errorMsg = null,
                        )
                    }
                    saved
                },
                onFailure = { e ->
                    _uiState.update { it.copy(errorMsg = e.message ?: "Failed to save provider") }
                    null
                },
            )
        } catch (ce: CancellationException) {
            throw ce
        } finally {
            _uiState.update { it.copy(saving = false) }
        }
    }

    internal fun testProvider(
        existing: ModelProviderConfig,
        callbacks: ExpressiveSettingsCallbacks,
        savedToast: String,
        formatOk: (Long) -> String,
    ) {
        if (_uiState.value.testing || _uiState.value.saving) return
        viewModelScope.launch {
            var targetId = existing.id
            if (computeIsDirty(existing, null)) {
                val d = _uiState.value.draft ?: return@launch
                val saved = saveDraftSuspend(existing, d, callbacks, savedToast) ?: return@launch
                targetId = saved.id
            }
            _uiState.update { it.copy(testing = true, errorMsg = null, statusMsg = null) }
            try {
                callbacks.onTestProvider(targetId).fold(
                    onSuccess = { ms -> _uiState.update { it.copy(statusMsg = formatOk(ms)) } },
                    onFailure = { e -> _uiState.update { it.copy(errorMsg = e.message ?: "Connection failed") } },
                )
            } catch (ce: CancellationException) {
                throw ce
            } finally {
                _uiState.update { it.copy(testing = false) }
            }
        }
    }

    internal fun diagnoseProvider(
        existing: ModelProviderConfig,
        callbacks: ExpressiveSettingsCallbacks,
        savedToast: String,
    ) {
        if (_uiState.value.diagnosing || _uiState.value.saving) return
        viewModelScope.launch {
            var targetId = existing.id
            if (computeIsDirty(existing, null)) {
                val d = _uiState.value.draft ?: return@launch
                val saved = saveDraftSuspend(existing, d, callbacks, savedToast) ?: return@launch
                targetId = saved.id
            }
            _uiState.update { it.copy(diagnosing = true, errorMsg = null) }
            try {
                val steps = callbacks.onDiagnoseProvider(targetId)
                _uiState.update { cur ->
                    cur.copy(diagStepsByProvider = cur.diagStepsByProvider + (targetId to steps))
                }
            } catch (ce: CancellationException) {
                throw ce
            } catch (e: Exception) {
                _uiState.update { it.copy(errorMsg = e.message ?: "Diagnostic failed") }
            } finally {
                _uiState.update { it.copy(diagnosing = false) }
            }
        }
    }

    internal fun importPresetModels(
        providerId: String,
        preset: ProviderPreset,
        callbacks: ExpressiveSettingsCallbacks,
        formatImported: (Int) -> String,
    ) {
        if (_uiState.value.importingPreset) return
        viewModelScope.launch {
            _uiState.update { it.copy(importingPreset = true, errorMsg = null) }
            try {
                val batch = preset.models.map { pm ->
                    DiscoveredModelUi(
                        modelId = pm.modelId,
                        displayName = pm.name,
                        contextWindow = pm.contextWindow,
                        maxOutputTokens = pm.maxOutputTokens,
                        reasoningLevels = pm.reasoningLevels,
                    )
                }
                callbacks.onAddDiscoveredModels(providerId, batch).fold(
                    onSuccess = { n -> _uiState.update { it.copy(statusMsg = formatImported(n)) } },
                    onFailure = { e -> _uiState.update { it.copy(errorMsg = e.message ?: "Import failed") } },
                )
            } catch (ce: CancellationException) {
                throw ce
            } finally {
                _uiState.update { it.copy(importingPreset = false) }
            }
        }
    }

    internal fun pingModel(
        providerId: String,
        modelId: String,
        callbacks: ExpressiveSettingsCallbacks,
    ) {
        if (_uiState.value.modelPings[modelId] is ModelPingResult.Running) return
        viewModelScope.launch {
            _uiState.update { cur -> cur.copy(modelPings = cur.modelPings + (modelId to ModelPingResult.Running)) }
            try {
                val res = callbacks.onTestModel(providerId, modelId).fold(
                    onSuccess = { ms -> ModelPingResult.Ok(ms) },
                    onFailure = { e -> ModelPingResult.Err(e.message ?: "Failed") },
                )
                _uiState.update { cur -> cur.copy(modelPings = cur.modelPings + (modelId to res)) }
            } catch (ce: CancellationException) {
                _uiState.update { cur -> cur.copy(modelPings = cur.modelPings - modelId) }
                throw ce
            }
        }
    }

    internal fun deleteModel(modelId: String, callbacks: ExpressiveSettingsCallbacks) {
        viewModelScope.launch {
            callbacks.onDeleteModel(modelId)
            _uiState.update { cur -> cur.copy(modelPings = cur.modelPings - modelId) }
        }
    }

    internal fun deleteProvider(providerId: String, callbacks: ExpressiveSettingsCallbacks) {
        viewModelScope.launch {
            callbacks.onDeleteProvider(providerId)
            openList()
        }
    }

    companion object {
        internal fun buildInitialDraft(
            formKey: String,
            existing: ModelProviderConfig?,
            preset: ProviderPreset?,
        ): ProviderEditorDraft {
            val headers = existing?.customHeaders?.entries?.mapIndexed { idx, (k, v) ->
                HeaderDraft(id = idx + 1, name = k, value = v)
            }.orEmpty()
            return ProviderEditorDraft(
                formKey = formKey,
                name = existing?.name ?: preset?.name.orEmpty(),
                baseUrl = existing?.baseUrl ?: preset?.baseUrl.orEmpty(),
                protocol = existing?.protocol ?: preset?.protocol ?: ModelProtocol.OPENAI_COMPLETIONS,
                fullUrl = existing?.fullUrl ?: false,
                authMode = existing?.authMode ?: AuthMode.DEFAULT,
                apiKeyInput = "",
                clearApiKey = false,
                customHeaders = headers,
                nextHeaderId = headers.size + 1,
                advancedExpanded = (existing?.authMode != null && existing.authMode != AuthMode.DEFAULT) ||
                    existing?.customHeaders?.isNotEmpty() == true,
            )
        }
    }
}
