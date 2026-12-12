package com.mashiro.sokami.localagent

import com.mashiro.sokami.core.AuthMode
import com.mashiro.sokami.core.KeyLostException
import com.mashiro.sokami.core.MarkdownSkillLoader
import com.mashiro.sokami.core.McpImportResult
import com.mashiro.sokami.core.McpJsonImporter
import com.mashiro.sokami.core.McpServerConfig
import com.mashiro.sokami.core.ModelConfig
import com.mashiro.sokami.core.ModelProtocol
import com.mashiro.sokami.core.ModelProviderConfig
import com.mashiro.sokami.core.ReasoningLevel
import com.mashiro.sokami.core.SecretStore
import com.mashiro.sokami.core.SkillEntry
import com.mashiro.sokami.core.UrlSecurity
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

internal suspend fun LocalAndroidBackend.saveProviderImpl(
    id: String?,
    name: String,
    protocol: ModelProtocol,
    baseUrl: String,
    fullUrl: Boolean = false,
    authMode: AuthMode = AuthMode.DEFAULT,
    newApiKey: String? = null,
    clearApiKey: Boolean = false,
    customHeaders: Map<String, String>? = null,
): Result<ModelProviderConfig> = suspendRunCatching {
    withContext(Dispatchers.IO) {
        val cleanName = name.trim().take(100)
        require(cleanName.isNotEmpty()) { "Provider name is required" }
        val cleanUrl = baseUrl.trim()
        require(UrlSecurity.isValidEndpointUrl(cleanUrl, fullUrl)) {
            "Invalid endpoint URL (must be http/https without credentials or fragment)"
        }
        val pid = id ?: LocalAndroidBackend.newId("prv")
        val existing = store.listProviders().firstOrNull { it.id == pid }
        val encKey = newApiKey?.trim()?.takeIf { it.isNotEmpty() }?.let(secrets::encrypt)
        val hint = when {
            clearApiKey -> null
            !newApiKey.isNullOrBlank() -> SecretStore.lastFourHint(newApiKey)
            else -> existing?.apiKeyHint
        }
        val cfg = ModelProviderConfig(
            id = pid,
            name = cleanName,
            protocol = protocol,
            baseUrl = cleanUrl,
            fullUrl = fullUrl,
            authMode = authMode,
            apiKeySet = !clearApiKey && (encKey != null || existing?.apiKeySet == true),
            apiKeyHint = hint,
            customHeaders = customHeaders ?: existing?.customHeaders.orEmpty(),
        )
        store.saveProvider(cfg, encKey, clearApiKey)
        reloadMetadataSync()
        store.listProviders().first { it.id == pid }
    }
}

internal suspend fun LocalAndroidBackend.deleteProviderImpl(providerId: String) {
    withContext(Dispatchers.IO) {
        store.deleteProvider(providerId)
        reloadMetadataSync()
    }
}

internal suspend fun LocalAndroidBackend.saveModelImpl(
    id: String?,
    providerId: String,
    modelId: String,
    name: String,
    contextWindow: Int = 128_000,
    maxOutputTokens: Int = 8_192,
    reasoningLevels: List<ReasoningLevel> = emptyList(),
    protocolOverride: ModelProtocol? = null,
    baseUrlOverride: String? = null,
    fullUrlOverride: Boolean = false,
    authModeOverride: AuthMode? = null,
): Result<ModelConfig> = suspendRunCatching {
    withContext(Dispatchers.IO) {
        val cleanModelId = modelId.trim().take(200)
        require(cleanModelId.isNotEmpty()) { "Model ID is required" }
        val cleanName = name.trim().ifEmpty { cleanModelId }.take(200)
        val cleanBaseUrl = baseUrlOverride?.trim()?.takeIf { it.isNotEmpty() }
        if (cleanBaseUrl != null) {
            require(UrlSecurity.isValidEndpointUrl(cleanBaseUrl, fullUrlOverride)) {
                "Invalid model override URL (must be http/https without credentials or fragment)"
            }
        }
        val cfg = ModelConfig(
            id = id ?: LocalAndroidBackend.newId("mdl"),
            providerId = providerId,
            modelId = cleanModelId,
            name = cleanName,
            protocol = protocolOverride,
            baseUrl = cleanBaseUrl,
            fullUrl = cleanBaseUrl != null && fullUrlOverride,
            contextWindow = contextWindow.coerceIn(4_096, 2_000_000),
            maxOutputTokens = maxOutputTokens.coerceIn(256, 128_000),
            reasoningLevels = reasoningLevels.filter { it != ReasoningLevel.OFF }.distinct(),
            authMode = authModeOverride,
        )
        store.saveModel(cfg)
        reloadMetadataSync()
        cfg
    }
}

internal suspend fun LocalAndroidBackend.deleteModelImpl(modelId: String) {
    withContext(Dispatchers.IO) {
        store.deleteModel(modelId)
        reloadMetadataSync()
    }
}

internal suspend fun LocalAndroidBackend.loadProviderWithDecryptedKey(providerId: String): Result<Pair<ModelProviderConfig, String?>> =
    withContext(Dispatchers.IO) {
        val found = store.listProviders().firstOrNull { it.id == providerId }
            ?: return@withContext Result.failure(IllegalArgumentException("Provider not found"))
        val enc = store.getEncryptedApiKey(providerId)
        val decrypted = if (enc != null) {
            try {
                secrets.decrypt(enc)
            } catch (_: Exception) {
                return@withContext Result.failure(KeyLostException("Stored API key cannot be decrypted"))
            }
        } else null
        Result.success(found to decrypted)
    }

internal suspend fun LocalAndroidBackend.testProviderConnectionImpl(providerId: String): Result<Long> {
    val (provider, key) = loadProviderWithDecryptedKey(providerId).getOrElse { return Result.failure(it) }
    return modelClient.checkConnection(provider, key, provider.models.firstOrNull()?.modelId)
}

internal suspend fun LocalAndroidBackend.testModelConnectionImpl(providerId: String, modelId: String): Result<Long> {
    val (provider, key) = loadProviderWithDecryptedKey(providerId).getOrElse { return Result.failure(it) }
    val model = provider.models.firstOrNull { it.id == modelId || it.modelId == modelId }
    val effectiveProvider = if (model != null) {
        provider.copy(
            protocol = model.protocol ?: provider.protocol,
            baseUrl = model.baseUrl?.takeIf { it.isNotBlank() } ?: provider.baseUrl,
            fullUrl = if (!model.baseUrl.isNullOrBlank()) model.fullUrl else provider.fullUrl,
            authMode = model.authMode ?: provider.authMode,
        )
    } else {
        provider
    }
    return modelClient.checkConnection(effectiveProvider, key, model?.modelId ?: modelId)
}

internal suspend fun LocalAndroidBackend.fetchProviderModelsImpl(providerId: String): Result<List<DiscoveredModel>> {
    val (provider, key) = loadProviderWithDecryptedKey(providerId).getOrElse { return Result.failure(it) }
    return modelClient.fetchModels(provider, key)
}

internal suspend fun LocalAndroidBackend.fetchProviderModelsDraftImpl(
    protocol: ModelProtocol,
    baseUrl: String,
    fullUrl: Boolean,
    authMode: AuthMode,
    apiKey: String?,
    existingProviderId: String? = null,
): Result<List<DiscoveredModel>> {
    val resolvedKey = apiKey?.trim()?.takeIf { it.isNotEmpty() } ?: existingProviderId?.let { pid ->
        loadProviderWithDecryptedKey(pid).getOrNull()?.second
    }
    val draft = ModelProviderConfig(
        id = existingProviderId ?: "draft",
        name = "draft",
        protocol = protocol,
        baseUrl = baseUrl.trim(),
        fullUrl = fullUrl,
        authMode = authMode,
    )
    return modelClient.fetchModels(draft, resolvedKey)
}

internal suspend fun LocalAndroidBackend.addModelsBulkImpl(providerId: String, models: List<DiscoveredModel>): Result<Int> = suspendRunCatching {
    withContext(Dispatchers.IO) {
        val existingIds = store.listProviders()
            .firstOrNull { it.id == providerId }
            ?.models
            ?.map { it.modelId }
            ?.toSet()
            ?: emptySet()
        var added = 0
        for (m in models) {
            if (m.modelId in existingIds) continue
            store.saveModel(
                ModelConfig(
                    id = LocalAndroidBackend.newId("mdl"),
                    providerId = providerId,
                    modelId = m.modelId.trim().take(200),
                    name = m.displayName.trim().ifEmpty { m.modelId }.take(200),
                    contextWindow = m.contextWindow.coerceIn(4_096, 2_000_000),
                    maxOutputTokens = m.maxOutputTokens.coerceIn(256, 128_000),
                    reasoningLevels = m.reasoningLevels.filter { it != ReasoningLevel.OFF }.distinct(),
                ),
            )
            added++
        }
        if (added > 0) reloadMetadataSync()
        added
    }
}

internal suspend fun LocalAndroidBackend.runProviderDiagnosticsImpl(
    providerId: String,
    modelId: String? = null,
): Result<ProviderDiagnosticReport> {
    val (provider, key) = loadProviderWithDecryptedKey(providerId).getOrElse { return Result.failure(it) }
    return suspendRunCatching { modelClient.runDiagnosticSuite(provider, key, modelId) }
}

internal suspend fun LocalAndroidBackend.saveSkillImpl(id: String, name: String, description: String, body: String, enabled: Boolean = true): SkillEntry =
    withContext(Dispatchers.IO) {
        val saved = MarkdownSkillLoader.saveSkill(skillsDir, id, name, description, body, enabled = enabled)
        _skills.value = MarkdownSkillLoader.loadFromDirectory(skillsDir)
        refreshActiveContextUsage()
        saved
    }

internal suspend fun LocalAndroidBackend.toggleSkillImpl(id: String, enabled: Boolean) {
    withContext(Dispatchers.IO) {
        MarkdownSkillLoader.setSkillEnabled(skillsDir, id, enabled)
        _skills.value = MarkdownSkillLoader.loadFromDirectory(skillsDir)
        refreshActiveContextUsage()
    }
}

internal suspend fun LocalAndroidBackend.deleteSkillImpl(id: String) {
    withContext(Dispatchers.IO) {
        MarkdownSkillLoader.deleteSkill(skillsDir, id)
        _skills.value = MarkdownSkillLoader.loadFromDirectory(skillsDir)
        refreshActiveContextUsage()
    }
}

internal suspend fun LocalAndroidBackend.saveMcpServerImpl(
    id: String?,
    name: String,
    url: String,
    authHeader: String? = null,
    enabled: Boolean? = null,
    askBeforeCall: Boolean? = null,
    customHeaders: Map<String, String>? = null,
    clearAuth: Boolean = false,
): Result<McpServerConfig> = suspendRunCatching {
    withContext(Dispatchers.IO) {
        saveMcpServerSync(id, name, url, authHeader, enabled, askBeforeCall, customHeaders, clearAuth)
    }
}

internal fun LocalAndroidBackend.saveMcpServerSync(
    id: String?,
    name: String,
    url: String,
    authHeader: String? = null,
    enabled: Boolean? = null,
    askBeforeCall: Boolean? = null,
    customHeaders: Map<String, String>? = null,
    clearAuth: Boolean = false,
): McpServerConfig = synchronized(mcpCatalog) {
    val cleanName = name.trim().take(64)
    require(cleanName.isNotEmpty()) { "Server name is required" }
    val cleanUrl = url.trim()
    require(UrlSecurity.isValidEndpointUrl(cleanUrl, fullUrl = true)) { "Invalid MCP URL" }
    val sid = id ?: LocalAndroidBackend.newId("mcp")
    val existing = store.listMcpServers().firstOrNull { it.id == sid }
    val trimmedAuth = authHeader?.trim()?.takeIf { it.isNotEmpty() }
    val enc = trimmedAuth?.let(secrets::encrypt)
    val endpointChanged = existing != null && existing.url != cleanUrl
    val dropAuth = clearAuth || endpointChanged && trimmedAuth == null
    val headers = customHeaders ?: existing?.takeUnless { endpointChanged }?.customHeaders.orEmpty()
    val invalidateTools = endpointChanged || dropAuth || trimmedAuth != null || headers != existing?.customHeaders
    val hint = when {
        dropAuth -> null
        trimmedAuth != null -> SecretStore.lastFourHint(trimmedAuth)
        else -> existing?.authHeaderHint
    }
    val cfg = McpServerConfig(
        id = sid,
        name = cleanName,
        url = cleanUrl,
        enabled = enabled ?: existing?.enabled ?: true,
        authHeaderHint = hint,
        askBeforeCall = askBeforeCall ?: existing?.takeUnless { endpointChanged }?.askBeforeCall ?: true,
        customHeaders = headers,
        discoveredTools = if (invalidateTools) emptyList() else existing.discoveredTools,
    )
    store.saveMcpServer(cfg, enc, dropAuth)
    reloadMcpServers(sid)
    refreshActiveContextUsage()
    cfg
}

internal suspend fun LocalAndroidBackend.toggleMcpServerImpl(serverId: String, enabled: Boolean) {
    withContext(Dispatchers.IO) {
        synchronized(mcpCatalog) {
            val existing = store.listMcpServers().firstOrNull { it.id == serverId } ?: return@withContext
            store.saveMcpServer(existing.copy(enabled = enabled), encryptedAuthHeader = null)
            reloadMcpServers(serverId)
        }
        refreshActiveContextUsage()
    }
}

internal suspend fun LocalAndroidBackend.importMcpJsonImpl(rawJson: String): Result<McpImportResult> = suspendRunCatching {
    withContext(Dispatchers.IO) {
        val parsed = McpJsonImporter.parse(rawJson).getOrThrow()
        for (entry in parsed.imported) {
            val match = store.listMcpServers().firstOrNull { it.url == entry.url }
            saveMcpServerSync(
                id = match?.id,
                name = entry.name,
                url = entry.url,
                authHeader = entry.authHeader,
                enabled = entry.enabled,
                customHeaders = entry.customHeaders,
            )
        }
        parsed
    }
}

internal suspend fun LocalAndroidBackend.deleteMcpServerImpl(serverId: String) {
    withContext(Dispatchers.IO) {
        synchronized(mcpCatalog) {
            store.deleteMcpServer(serverId)
            reloadMcpServers(serverId)
        }
        refreshActiveContextUsage()
    }
}

internal suspend fun LocalAndroidBackend.refreshMcpToolsImpl(serverId: String): Result<Int> {
    val client = mcpClient ?: return Result.failure(IllegalStateException("MCP client unavailable"))
    val loaded = withContext(Dispatchers.IO) {
        synchronized(mcpCatalog) {
            val endpoint = mcpCatalog.endpoint(serverId) ?: return@withContext null
            endpoint to store.getEncryptedMcpAuth(serverId)
        }
    } ?: return Result.failure(IllegalArgumentException("Server not found"))
    val (endpoint, encAuth) = loaded
    val server = endpoint.server
    if (!server.enabled) return Result.failure(IllegalStateException("MCP server is disabled"))
    val auth = if (encAuth != null) {
        withContext(Dispatchers.IO) {
            try {
                Result.success(secrets.decrypt(encAuth))
            } catch (e: KeyLostException) {
                Result.failure(e)
            } catch (_: Exception) {
                Result.failure(KeyLostException("Stored MCP auth header cannot be decrypted"))
            }
        }.getOrElse { return Result.failure(it) }
    } else null
    return suspendRunCatching {
        val tools = client.listTools(server, auth) { mcpCatalog.endpoint(serverId) === endpoint }.getOrThrow()
        withContext(Dispatchers.IO) {
            synchronized(mcpCatalog) {
                check(mcpCatalog.endpoint(serverId) === endpoint) { "MCP configuration changed during discovery" }
                store.saveMcpCachedTools(serverId, tools)
                reloadMcpServers()
            }
            refreshActiveContextUsage()
        }
        tools.size
    }
}

// ---- SessionBackend ----

