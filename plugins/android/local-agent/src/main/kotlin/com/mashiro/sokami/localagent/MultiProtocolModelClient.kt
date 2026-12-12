package com.mashiro.sokami.localagent

import com.mashiro.sokami.core.AssistantBlock
import com.mashiro.sokami.core.ChatAttachment
import com.mashiro.sokami.core.ModelConfig
import com.mashiro.sokami.core.ModelError
import com.mashiro.sokami.core.ModelProtocol
import com.mashiro.sokami.core.ModelProviderConfig
import com.mashiro.sokami.core.ModelUsage
import com.mashiro.sokami.core.ProviderPresets
import com.mashiro.sokami.core.ReasoningLevel
import com.mashiro.sokami.core.RetryNotice
import com.mashiro.sokami.core.SecretRedactor
import com.mashiro.sokami.core.UrlSecurity
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.trySendBlocking
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.buffer
import kotlinx.coroutines.flow.channelFlow
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.put
import okhttp3.CookieJar
import okhttp3.Dns
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.BufferedReader
import java.io.IOException
import java.net.InetAddress
import java.net.Proxy
import java.net.SocketTimeoutException
import java.util.concurrent.TimeUnit


/**
 * Pure-Kotlin streaming SSE client supporting all 4 Sokami model protocols:
 * `openai-completions`, `openai-responses`, `anthropic-messages`, `google-generative-ai`.
 */
class MultiProtocolModelClient(
    baseClient: OkHttpClient = OkHttpClient(),
    private val json: Json = Json { ignoreUnknownKeys = true },
    private val maxRetries: Int = 2,
    private val baseRetryDelayMs: Long = 1_500L,
    private val allowCleartextPublic: Boolean = false,
) {
    private val jsonMedia = "application/json; charset=utf-8".toMediaType()
    private val requestBuilder = ProtocolRequestBuilder(json)
    private val sseParsers = ProtocolSseParsers(json)
    private val streamClient = baseClient.newBuilder()
        .cookieJar(CookieJar.NO_COOKIES)
        .followRedirects(false)
        .followSslRedirects(false)
        .connectTimeout(20, TimeUnit.SECONDS)
        .readTimeout(120, TimeUnit.SECONDS)
        .writeTimeout(30, TimeUnit.SECONDS)
        .build()

    // Defense-in-depth against DNS rebinding on plaintext `http://` LAN/loopback provider URLs.
    private val cleartextPrivateClient = streamClient.newBuilder()
        .proxy(Proxy.NO_PROXY)
        .socketFactory(UrlSecurity.createGuardedSocketFactory { addr -> !UrlSecurity.isPrivateOrLocalOrTailscale(addr) })
        .dns(
            object : Dns {
                override fun lookup(hostname: String): List<InetAddress> {
                    val addrs = InetAddress.getAllByName(hostname).toList()
                    if (addrs.isEmpty() || addrs.any { !UrlSecurity.isPrivateOrLocalOrTailscale(it) }) {
                        throw IOException("Public cleartext HTTP provider URLs are blocked; use HTTPS")
                    }
                    return addrs
                }
            },
        )
        .build()

    private fun clientFor(url: String): OkHttpClient =
        if (!allowCleartextPublic && url.startsWith("http://", ignoreCase = true)) {
            cleartextPrivateClient
        } else {
            streamClient
        }

    private fun readBounded(stream: java.io.InputStream?, limit: Int = 4096): String {
        if (stream == null) return ""
        val buf = ByteArray(limit)
        var off = 0
        while (off < limit) {
            val n = stream.read(buf, off, limit - off)
            if (n <= 0) break
            off += n
        }
        return String(buf, 0, off, Charsets.UTF_8)
    }

    private fun expandSecrets(apiKey: String?, customHeaders: Map<String, String>): List<String> = buildList {
        fun addValue(raw: String?) {
            val v = raw?.trim()?.takeIf { it.isNotEmpty() } ?: return
            add(v)
            if (v.startsWith("Bearer ", ignoreCase = true)) {
                v.substring(7).trim().takeIf { it.length >= 6 }?.let(::add)
            }
        }
        addValue(apiKey)
        for (hv in customHeaders.values) addValue(hv)
    }

    fun stream(request: LlmRequest): Flow<LlmStreamEvent> = channelFlow {
        val secrets = expandSecrets(request.apiKey, request.provider.customHeaders)
        val (protocol, baseUrl, fullUrl) = UrlSecurity.resolveEffectiveEndpoint(request.provider, request.model)
        if (!UrlSecurity.isValidEndpointUrl(baseUrl, fullUrl)) {
            send(
                LlmStreamEvent.End(
                    LlmOutput(
                        blocks = emptyList(),
                        outcome = "failed",
                        error = ModelError("model.invalid_request", "Invalid endpoint URL"),
                    ),
                ),
            )
            return@channelFlow
        }
        val blockedCleartext = !allowCleartextPublic && withContext(Dispatchers.IO) {
            UrlSecurity.isPublicCleartextEndpointResolving(baseUrl)
        }
        if (blockedCleartext) {
            send(
                LlmStreamEvent.End(
                    LlmOutput(
                        blocks = emptyList(),
                        outcome = "failed",
                        error = ModelError("model.invalid_request", "Public cleartext HTTP provider URLs are blocked; use HTTPS"),
                    ),
                ),
            )
            return@channelFlow
        }

        var attempt = 0
        while (true) {
            currentCoroutineContext().ensureActive()
            var emittedContent = false
            val attemptOut = executeOnceSuspend(protocol, baseUrl, fullUrl, request, secrets) { ev ->
                if (ev is LlmStreamEvent.TextDelta || ev is LlmStreamEvent.ThinkingDelta ||
                    ev is LlmStreamEvent.ToolCallStart || ev is LlmStreamEvent.BlockEnd
                ) {
                    emittedContent = true
                }
                if (!trySend(ev).isSuccess) {
                    trySendBlocking(ev)
                }
            }
            val err = attemptOut.error
            val retryable = err != null &&
                attemptOut.outcome == "failed" &&
                !emittedContent &&
                attemptOut.blocks.isEmpty() &&
                err.code in RETRYABLE_CODES &&
                attempt < maxRetries
            if (!retryable) {
                send(LlmStreamEvent.End(attemptOut))
                return@channelFlow
            }
            attempt += 1
            val computed = (baseRetryDelayMs shl (attempt - 1)).coerceAtMost(30_000L)
            val delayMs = maxOf(computed, err.retryAfterMs ?: 0L).coerceAtMost(60_000L)
            send(
                LlmStreamEvent.Retrying(
                    RetryNotice(
                        attempt = attempt,
                        maxAttempts = maxRetries,
                        delayMs = delayMs,
                        retryAt = System.currentTimeMillis() + delayMs,
                        errorCode = err.code,
                    ),
                ),
            )
            delay(delayMs)
        }
    }.buffer(256)

    suspend fun checkConnection(
        provider: ModelProviderConfig,
        apiKey: String?,
        sampleModelId: String? = null,
    ): Result<Long> = withContext(Dispatchers.IO) {
        val secrets = expandSecrets(apiKey, provider.customHeaders)
        try {
            val started = System.currentTimeMillis()
            val base = provider.baseUrl.trim().trimEnd('/')
            require(UrlSecurity.isValidEndpointUrl(base, provider.fullUrl)) { "Invalid baseUrl" }
            if (!allowCleartextPublic && UrlSecurity.isPublicCleartextEndpointResolving(base)) {
                error("Public cleartext HTTP provider URLs are blocked; use HTTPS")
            }
            val probeUrl = when {
                provider.fullUrl -> base
                provider.protocol == ModelProtocol.GOOGLE_GENERATIVE_AI -> {
                    val pfx = if (base.endsWith("/v1beta", true) || base.endsWith("/v1", true)) base else "$base/v1beta"
                    "$pfx/models"
                }
                provider.protocol == ModelProtocol.ANTHROPIC_MESSAGES -> {
                    if (base.endsWith("/v1", true)) "$base/models" else "$base/v1/models"
                }
                else -> "$base/models"
            }
            val rb = Request.Builder().url(probeUrl).get()
            requestBuilder.applyAuthHeaders(rb, provider.protocol, provider.authMode, apiKey, provider.customHeaders)
            val call = clientFor(probeUrl).newCall(rb.build())
            val cancelHandle = currentCoroutineContext()[Job]?.invokeOnCompletion { if (it != null) call.cancel() }
            try {
                call.execute().use { resp ->
                    if (resp.isSuccessful) {
                        return@withContext Result.success(System.currentTimeMillis() - started)
                    }
                    if (resp.code in 300..399) {
                        error("Redirects are blocked for credential safety (HTTP ${resp.code})")
                    }
                    if (resp.code == 401 || resp.code == 403) {
                        error("HTTP ${resp.code}: unauthorized")
                    }
                    if ((resp.code == 404 || resp.code == 405) && !sampleModelId.isNullOrBlank()) {
                        val m = ModelConfig(
                            id = "probe",
                            providerId = provider.id,
                            modelId = sampleModelId,
                            name = sampleModelId,
                            maxOutputTokens = 8,
                        )
                        val out = executeOnceSuspend(
                            protocol = provider.protocol,
                            baseUrl = provider.baseUrl,
                            fullUrl = provider.fullUrl,
                            req = LlmRequest(
                                provider = provider,
                                model = m,
                                apiKey = apiKey,
                                systemPrompt = "",
                                messages = listOf(LlmMessage.User("ping")),
                                maxOutputTokens = 8,
                            ),
                            secrets = secrets,
                            emit = {},
                        )
                        if (out.outcome == "completed" || out.outcome == "truncated") {
                            return@withContext Result.success(System.currentTimeMillis() - started)
                        }
                        error(out.error?.rawMessage ?: out.error?.message ?: "Probe failed")
                    }
                    val raw = SecretRedactor.redact(readBounded(resp.body?.byteStream()), secrets).take(200)
                    error("HTTP ${resp.code}: $raw")
                }
            } finally {
                cancelHandle?.dispose()
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (e: Exception) {
            currentCoroutineContext().ensureActive()
            Result.failure(RuntimeException(SecretRedactor.redact(e.message ?: "Probe failed", secrets)))
        }
    }

    /**
     * Fetches available chat/reasoning models from the provider's model listing endpoint across all 4 protocols,
     * with automatic Ollama `/api/tags` fallback for local servers.
     */
    suspend fun fetchModels(
        provider: ModelProviderConfig,
        apiKey: String?,
    ): Result<List<DiscoveredModel>> = withContext(Dispatchers.IO) {
        val secrets = expandSecrets(apiKey, provider.customHeaders)
        try {
            val base = provider.baseUrl.trim().trimEnd('/')
            require(UrlSecurity.isValidEndpointUrl(base, provider.fullUrl)) { "Invalid baseUrl" }
            if (!allowCleartextPublic && UrlSecurity.isPublicCleartextEndpointResolving(base)) {
                error("Public cleartext HTTP provider URLs are blocked; use HTTPS")
            }
            val listUrl = when {
                provider.fullUrl -> {
                    val idx = base.indexOf("/chat/completions", ignoreCase = true)
                        .takeIf { it > 0 }
                        ?: base.indexOf("/responses", ignoreCase = true).takeIf { it > 0 }
                        ?: base.indexOf("/messages", ignoreCase = true).takeIf { it > 0 }
                    if (idx != null) base.substring(0, idx) + "/models" else "$base/models"
                }
                provider.protocol == ModelProtocol.GOOGLE_GENERATIVE_AI -> {
                    val pfx = if (base.endsWith("/v1beta", true) || base.endsWith("/v1", true)) base else "$base/v1beta"
                    "$pfx/models?pageSize=200"
                }
                provider.protocol == ModelProtocol.ANTHROPIC_MESSAGES -> {
                    if (base.endsWith("/v1", true)) "$base/models?limit=100" else "$base/v1/models?limit=100"
                }
                else -> "$base/models"
            }
            val parsed = executeModelListRequest(listUrl, provider, apiKey, secrets)
            if (parsed.isSuccess) {
                return@withContext parsed
            }
            currentCoroutineContext().ensureActive()
            // Ollama / local fallback: `GET <origin>/api/tags` when `/v1/models` is unavailable.
            val ollamaOrigin = base.removeSuffix("/v1").removeSuffix("/v1beta")
            val tagsUrl = "$ollamaOrigin/api/tags"
            if (tagsUrl != listUrl && UrlSecurity.isValidEndpointUrl(tagsUrl, true)) {
                val ollamaRes = executeModelListRequest(tagsUrl, provider, apiKey, secrets)
                if (ollamaRes.isSuccess) return@withContext ollamaRes
            }
            parsed
        } catch (ce: CancellationException) {
            throw ce
        } catch (e: Exception) {
            currentCoroutineContext().ensureActive()
            Result.failure(RuntimeException(SecretRedactor.redact(e.message ?: "Failed to fetch models", secrets)))
        }
    }

    private suspend fun executeModelListRequest(
        url: String,
        provider: ModelProviderConfig,
        apiKey: String?,
        secrets: List<String>,
    ): Result<List<DiscoveredModel>> {
        val rb = Request.Builder().url(url).get()
        requestBuilder.applyAuthHeaders(rb, provider.protocol, provider.authMode, apiKey, provider.customHeaders)
        val call = clientFor(url).newCall(rb.build())
        val cancelHandle = currentCoroutineContext()[Job]?.invokeOnCompletion { if (it != null) call.cancel() }
        return try {
            call.execute().use { resp ->
                if (resp.code in 300..399) {
                    return Result.failure(RuntimeException("Redirects are blocked for credential safety (HTTP ${resp.code})"))
                }
                if (!resp.isSuccessful) {
                    val raw = SecretRedactor.redact(readBounded(resp.body?.byteStream(), 2048), secrets).take(200)
                    return Result.failure(RuntimeException("HTTP ${resp.code}: $raw"))
                }
                val rawBody = readBounded(resp.body?.byteStream(), 512 * 1024)
                val root = json.parseToJsonElement(rawBody) as? JsonObject
                    ?: return Result.failure(RuntimeException("Unexpected model list JSON"))
                Result.success(parseDiscoveredModels(root, provider.protocol))
            }
        } finally {
            cancelHandle?.dispose()
        }
    }

    internal fun parseDiscoveredModels(root: JsonObject, protocol: ModelProtocol): List<DiscoveredModel> {
        val rawEntries = mutableListOf<DiscoveredModel>()
        val dataArr = root["data"] as? JsonArray
        val modelsArr = root["models"] as? JsonArray
        val array = dataArr ?: modelsArr ?: return emptyList()

        for (el in array) {
            val obj = el as? JsonObject ?: continue
            // Gemini returns `models/gemini-...` + `supportedGenerationMethods`
            if (protocol == ModelProtocol.GOOGLE_GENERATIVE_AI && modelsArr != null) {
                val methods = (obj["supportedGenerationMethods"] as? JsonArray)
                    ?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }
                    .orEmpty()
                if (methods.isNotEmpty() && methods.none { it.equals("generateContent", true) || it.equals("streamGenerateContent", true) }) {
                    continue
                }
            }
            val rawId = (obj["id"] as? JsonPrimitive)?.contentOrNull?.trim()
                ?: (obj["name"] as? JsonPrimitive)?.contentOrNull?.trim()
                ?: (obj["model"] as? JsonPrimitive)?.contentOrNull?.trim()
                ?: continue
            val cleanId = rawId.removePrefix("models/")
            if (cleanId.isBlank()) continue
            val defaults = ProviderPresets.inferModelDefaults(cleanId)
            val displayName = (obj["displayName"] as? JsonPrimitive)?.contentOrNull?.trim()
                ?: (obj["display_name"] as? JsonPrimitive)?.contentOrNull?.trim()
                ?: cleanId
            val ctxWindow = (obj["context_length"] as? JsonPrimitive)?.intOrNull
                ?: (obj["inputTokenLimit"] as? JsonPrimitive)?.intOrNull
                ?: (obj["context_window"] as? JsonPrimitive)?.intOrNull
                ?: defaults.contextWindow
            val maxOut = (obj["outputTokenLimit"] as? JsonPrimitive)?.intOrNull
                ?: (obj["max_output_tokens"] as? JsonPrimitive)?.intOrNull
                ?: defaults.maxOutputTokens
            rawEntries.add(
                DiscoveredModel(
                    modelId = cleanId,
                    displayName = displayName,
                    contextWindow = ctxWindow.coerceIn(4_096, 2_000_000),
                    maxOutputTokens = maxOut.coerceIn(256, 128_000),
                    reasoningLevels = defaults.reasoningLevels,
                ),
            )
        }

        val dedup = rawEntries.distinctBy { it.modelId }
        val filtered = dedup.filterNot { m ->
            val low = m.modelId.lowercase()
            low.contains("embedding") ||
                low.startsWith("text-embedding") ||
                low.startsWith("whisper") ||
                low.startsWith("tts-") ||
                low.startsWith("dall-e") ||
                low.startsWith("omni-moderation") ||
                low.startsWith("text-moderation") ||
                low.startsWith("babbage-") ||
                low.startsWith("davinci-")
        }
        return (if (filtered.isNotEmpty()) filtered else dedup).sortedBy { it.modelId.lowercase() }
    }

    /**
     * Runs a 3-point diagnostic suite against a provider & model:
     * 1. Endpoint reachability & auth (`connection`)
     * 2. Real SSE streaming (`streaming`, reporting TTFT)
     * 3. Structured function/tool calling (`toolCalling`)
     */
    suspend fun runDiagnosticSuite(
        provider: ModelProviderConfig,
        apiKey: String?,
        modelId: String?,
    ): ProviderDiagnosticReport = withContext(Dispatchers.IO) {
        val secrets = expandSecrets(apiKey, provider.customHeaders)
        val connStart = System.currentTimeMillis()
        val connRes = checkConnection(provider, apiKey, modelId)
        currentCoroutineContext().ensureActive()
        val connCheck = connRes.fold(
            onSuccess = { ms -> DiagnosticCheck(passed = true, latencyMs = ms, detail = "OK (${ms}ms)") },
            onFailure = { err ->
                DiagnosticCheck(
                    passed = false,
                    latencyMs = System.currentTimeMillis() - connStart,
                    detail = SecretRedactor.redact(err.message ?: "Connection failed", secrets),
                )
            },
        )
        val targetModelId = modelId?.trim()?.takeIf { it.isNotEmpty() }
            ?: provider.models.firstOrNull()?.modelId
        if (targetModelId == null) {
            return@withContext ProviderDiagnosticReport(
                connection = connCheck,
                streaming = DiagnosticCheck(false, 0L, "No model configured to test streaming"),
                toolCalling = DiagnosticCheck(false, 0L, "No model configured to test tool calling"),
            )
        }
        val probeModel = provider.models.firstOrNull { it.modelId == targetModelId } ?: ModelConfig(
            id = "diag",
            providerId = provider.id,
            modelId = targetModelId,
            name = targetModelId,
            maxOutputTokens = 64,
        )
        val (effProtocol, effBaseUrl, effFullUrl) = UrlSecurity.resolveEffectiveEndpoint(provider, probeModel)

        // 2. Streaming SSE probe
        val streamStart = System.currentTimeMillis()
        var sawDelta = false
        val streamOut = executeOnceSuspend(
            protocol = effProtocol,
            baseUrl = effBaseUrl,
            fullUrl = effFullUrl,
            req = LlmRequest(
                provider = provider,
                model = probeModel.copy(maxOutputTokens = 32),
                apiKey = apiKey,
                systemPrompt = "Reply briefly.",
                messages = listOf(LlmMessage.User("Reply with only the word OK.")),
                maxOutputTokens = 32,
            ),
            secrets = secrets,
            emit = { ev ->
                if (ev is LlmStreamEvent.TextDelta || ev is LlmStreamEvent.ThinkingDelta) {
                    sawDelta = true
                }
            },
        )
        val streamMs = System.currentTimeMillis() - streamStart
        currentCoroutineContext().ensureActive()
        val streamOk = (streamOut.outcome == "completed" || streamOut.outcome == "truncated") &&
            (sawDelta || streamOut.blocks.isNotEmpty())
        val streamCheck = if (streamOk) {
            val ttftPart = streamOut.ttftMs?.let { "TTFT ${it}ms" } ?: "${streamMs}ms"
            DiagnosticCheck(true, streamMs, "SSE OK ($ttftPart)")
        } else {
            DiagnosticCheck(
                false,
                streamMs,
                streamOut.error?.rawMessage ?: streamOut.error?.message ?: "No streamed output",
            )
        }

        // 3. Tool calling probe
        val toolStart = System.currentTimeMillis()
        val pingTool = ToolDeclaration(
            name = "sokami_ping",
            description = "Diagnostic ping tool. Always call this when asked to ping.",
            parameters = buildJsonObject {
                put("type", "object")
                put(
                    "properties",
                    buildJsonObject {
                        put("message", buildJsonObject { put("type", "string") })
                    },
                )
                put("required", buildJsonArray { add(JsonPrimitive("message")) })
            },
        )
        val toolOut = executeOnceSuspend(
            protocol = effProtocol,
            baseUrl = effBaseUrl,
            fullUrl = effFullUrl,
            req = LlmRequest(
                provider = provider,
                model = probeModel.copy(maxOutputTokens = 128),
                apiKey = apiKey,
                systemPrompt = "When asked to run a diagnostic ping, you MUST invoke the sokami_ping tool.",
                messages = listOf(LlmMessage.User("Run sokami_ping with message \"ok\".")),
                tools = listOf(pingTool),
                maxOutputTokens = 128,
            ),
            secrets = secrets,
            emit = {},
        )
        val toolMs = System.currentTimeMillis() - toolStart
        currentCoroutineContext().ensureActive()
        val calledTool = toolOut.blocks.any { it is AssistantBlock.ToolCallRef }
        val toolCheck = when {
            calledTool -> DiagnosticCheck(true, toolMs, "Tool call OK (${toolMs}ms)")
            toolOut.outcome == "failed" -> DiagnosticCheck(
                false,
                toolMs,
                toolOut.error?.rawMessage ?: toolOut.error?.message ?: "Tool calling rejected",
            )
            else -> DiagnosticCheck(false, toolMs, "Model answered with text instead of calling tool")
        }

        ProviderDiagnosticReport(
            connection = connCheck,
            streaming = streamCheck,
            toolCalling = toolCheck,
        )
    }

    private suspend fun executeOnceSuspend(
        protocol: ModelProtocol,
        baseUrl: String,
        fullUrl: Boolean,
        req: LlmRequest,
        secrets: List<String>,
        emit: (LlmStreamEvent) -> Unit,
    ): LlmOutput {
        val url = buildEndpointUrl(protocol, baseUrl, fullUrl, req.model.modelId)
        val bodyObj = buildRequestBody(protocol, req)
        val authMode = req.model.authMode ?: req.provider.authMode
        val httpReq = try {
            val httpReqBuilder = Request.Builder()
                .url(url)
                .header("Accept", "text/event-stream")
                .header("Content-Type", "application/json")
                .post(bodyObj.toString().toRequestBody(jsonMedia))
            requestBuilder.applyAuthHeaders(httpReqBuilder, protocol, authMode, req.apiKey, req.provider.customHeaders)
            httpReqBuilder.build()
        } catch (e: IllegalArgumentException) {
            return LlmOutput(
                blocks = emptyList(),
                outcome = "failed",
                error = ModelError("model.invalid_request", "Invalid request header or URL", SecretRedactor.redact(e.message.orEmpty(), secrets)),
            )
        }
        val call = clientFor(url).newCall(httpReq)
        val handle = currentCoroutineContext()[Job]?.invokeOnCompletion { if (it != null) call.cancel() }
        return try {
            withContext(Dispatchers.IO) { executeCall(call, protocol, secrets, emit) }
        } finally {
            handle?.dispose()
        }
    }

    private fun executeCall(
        call: okhttp3.Call,
        protocol: ModelProtocol,
        secrets: List<String>,
        emit: (LlmStreamEvent) -> Unit,
    ): LlmOutput {
        // StringBuilder-backed accumulator avoids O(N^2) string copying on long streams (P1-30).
        class PartialAcc(
            val kind: String,
            val buf: StringBuilder = StringBuilder(),
            var callId: String = "",
            var callName: String = "",
            var finalized: AssistantBlock? = null,
        )
        val partialAcc = sortedMapOf<Int, PartialAcc>()
        fun snapshotPartialBlocks(): List<AssistantBlock> = partialAcc.values.mapNotNull { acc ->
            acc.finalized ?: when (acc.kind) {
                "text" -> acc.buf.toString().takeIf { it.isNotEmpty() }?.let(AssistantBlock::Text)
                "thinking" -> acc.buf.toString().takeIf { it.isNotEmpty() }?.let { AssistantBlock.Thinking(it) }
                "tool" -> {
                    val raw = acc.buf.toString().trim()
                    val err = if (raw.isEmpty()) "Interrupted before tool arguments completed" else sseParsers.validateJsonObjectError(raw)
                    AssistantBlock.ToolCallRef(
                        id = acc.callId,
                        name = acc.callName,
                        argumentsJson = if (err == null) raw else "{}",
                        argumentsError = err,
                    )
                }
                else -> null
            }
        }
        val requestStartedMs = System.currentTimeMillis()
        var firstContentAtMs: Long? = null
        var emittedTextChars = 0
        val trackingEmit: (LlmStreamEvent) -> Unit = { ev ->
            when (ev) {
                is LlmStreamEvent.TextDelta -> {
                    if (firstContentAtMs == null && ev.text.isNotEmpty()) firstContentAtMs = System.currentTimeMillis()
                    emittedTextChars += ev.text.length
                    val acc = partialAcc.getOrPut(ev.index) { PartialAcc("text") }
                    acc.buf.append(ev.text)
                }
                is LlmStreamEvent.ThinkingDelta -> {
                    if (firstContentAtMs == null && ev.text.isNotEmpty()) firstContentAtMs = System.currentTimeMillis()
                    emittedTextChars += ev.text.length
                    val acc = partialAcc.getOrPut(ev.index) { PartialAcc("thinking") }
                    acc.buf.append(ev.text)
                }
                is LlmStreamEvent.ToolCallStart -> {
                    if (firstContentAtMs == null) firstContentAtMs = System.currentTimeMillis()
                    partialAcc[ev.index] = PartialAcc("tool", callId = ev.id, callName = ev.name)
                }
                is LlmStreamEvent.ToolCallDelta -> {
                    emittedTextChars += ev.delta.length
                    partialAcc[ev.index]?.takeIf { it.kind == "tool" }?.buf?.append(ev.delta)
                }
                is LlmStreamEvent.BlockEnd -> {
                    partialAcc[ev.index] = PartialAcc("done", finalized = ev.block)
                }
                else -> Unit
            }
            emit(ev)
        }
        fun withTelemetry(raw: LlmOutput): LlmOutput {
            val nowMs = System.currentTimeMillis()
            val ttft = firstContentAtMs?.let { (it - requestStartedMs).coerceAtLeast(0L) }
            val genWindowMs = (nowMs - (firstContentAtMs ?: requestStartedMs)).coerceAtLeast(1L)
            val outTokens = raw.usage?.outputTokens?.takeIf { it > 0 }?.toDouble()
                ?: if (emittedTextChars >= 12) emittedTextChars / 4.0 else null
            val tps = outTokens?.let { tok ->
                val rate = tok / (genWindowMs / 1000.0)
                if (rate.isFinite() && rate > 0.0) kotlin.math.round(rate * 10.0) / 10.0 else null
            }
            return raw.copy(ttftMs = ttft, tokensPerSecond = tps)
        }
        return try {
            call.execute().use { resp ->
                if (resp.code in 300..399) {
                    return LlmOutput(
                        blocks = emptyList(),
                        outcome = "failed",
                        error = ModelError("model.invalid_request", "Provider redirects are blocked for credential safety (HTTP ${resp.code})"),
                    )
                }
                if (!resp.isSuccessful) {
                    // Redact BEFORE truncating so secrets straddling byte 400 cannot leak a prefix!
                    val raw = SecretRedactor.redact(readBounded(resp.body?.byteStream(), 4096), secrets).take(400)
                    val retryAfter = resp.header("Retry-After")?.trim()?.toLongOrNull()?.coerceIn(0L, 3600L)?.times(1000L)
                    val code = sseParsers.classifyHttpStatus(resp.code, raw)
                    return LlmOutput(
                        blocks = emptyList(),
                        outcome = "failed",
                        error = ModelError(code = code, message = sseParsers.messageFor(code), rawMessage = "${resp.code}: $raw", retryAfterMs = retryAfter),
                    )
                }
                val body = resp.body ?: return LlmOutput(
                    blocks = emptyList(),
                    outcome = "failed",
                    error = ModelError("model.empty_response", "Provider returned no content"),
                )
                val reader = body.charStream().buffered()
                val parsed = when (protocol) {
                    ModelProtocol.OPENAI_COMPLETIONS -> parseOpenAiCompletions(reader, secrets, trackingEmit)
                    ModelProtocol.OPENAI_RESPONSES -> parseOpenAiResponses(reader, secrets, trackingEmit)
                    ModelProtocol.ANTHROPIC_MESSAGES -> parseAnthropicMessages(reader, secrets, trackingEmit)
                    ModelProtocol.GOOGLE_GENERATIVE_AI -> parseGeminiSse(reader, secrets, trackingEmit)
                }
                withTelemetry(parsed)
            }
        } catch (ce: CancellationException) {
            call.cancel()
            throw ce
        } catch (ste: SocketTimeoutException) {
            withTelemetry(
                LlmOutput(
                    blocks = snapshotPartialBlocks(),
                    outcome = "failed",
                    error = ModelError("model.timeout", "Provider did not respond in time", SecretRedactor.redact(ste.message.orEmpty(), secrets)),
                ),
            )
        } catch (ioe: IOException) {
            if (call.isCanceled()) {
                withTelemetry(LlmOutput(blocks = snapshotPartialBlocks(), outcome = "interrupted"))
            } else {
                withTelemetry(
                    LlmOutput(
                        blocks = snapshotPartialBlocks(),
                        outcome = "failed",
                        error = ModelError("model.network", "Network error while contacting provider", SecretRedactor.redact(ioe.message.orEmpty(), secrets)),
                    ),
                )
            }
        }
    }

    internal fun buildEndpointUrl(
        protocol: ModelProtocol,
        baseUrl: String,
        fullUrl: Boolean,
        modelId: String,
    ): String = requestBuilder.buildEndpointUrl(protocol, baseUrl, fullUrl, modelId)

    internal fun buildRequestBody(protocol: ModelProtocol, req: LlmRequest): JsonObject =
        requestBuilder.buildRequestBody(protocol, req)

    fun parseOpenAiCompletions(
        reader: BufferedReader,
        secrets: List<String> = emptyList(),
        emit: (LlmStreamEvent) -> Unit,
    ): LlmOutput = sseParsers.parseOpenAiCompletions(reader, secrets, emit)

    fun parseOpenAiResponses(
        reader: BufferedReader,
        secrets: List<String> = emptyList(),
        emit: (LlmStreamEvent) -> Unit,
    ): LlmOutput = sseParsers.parseOpenAiResponses(reader, secrets, emit)

    fun parseAnthropicMessages(
        reader: BufferedReader,
        secrets: List<String> = emptyList(),
        emit: (LlmStreamEvent) -> Unit,
    ): LlmOutput = sseParsers.parseAnthropicMessages(reader, secrets, emit)

    fun parseGeminiSse(
        reader: BufferedReader,
        secrets: List<String> = emptyList(),
        emit: (LlmStreamEvent) -> Unit,
    ): LlmOutput = sseParsers.parseGeminiSse(reader, secrets, emit)

    internal fun formatNonImageAttachment(att: ChatAttachment): String =
        requestBuilder.formatNonImageAttachment(att)

    internal fun sanitizeGeminiSchema(element: JsonElement): JsonElement =
        requestBuilder.sanitizeGeminiSchema(element)

    companion object {
        internal fun isTextAttachmentMime(mimeType: String, filename: String): Boolean {
            val m = mimeType.trim().lowercase(java.util.Locale.US).substringBefore(';')
            if (m.startsWith("text/")) return true
            if (m in TEXT_ATTACHMENT_MIMES || m.endsWith("+json") || m.endsWith("+xml")) return true
            if (m == "application/octet-stream" || m.isEmpty()) {
                val ext = filename.substringAfterLast('.', "").lowercase(java.util.Locale.US)
                if (ext in TEXT_ATTACHMENT_EXTS) return true
            }
            return false
        }

        private val TEXT_ATTACHMENT_MIMES = setOf(
            "application/json",
            "application/xml",
            "application/javascript",
            "application/typescript",
            "application/x-javascript",
            "application/x-yaml",
            "application/yaml",
            "application/toml",
            "application/sql",
            "application/x-sh",
            "application/x-python-code",
        )
        private val TEXT_ATTACHMENT_EXTS = setOf(
            "txt", "md", "markdown", "json", "yaml", "yml", "toml", "xml", "csv", "tsv", "log",
            "kt", "kts", "java", "ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "rs", "go", "c", "h", "cpp", "hpp",
            "css", "scss", "html", "htm", "sql", "sh", "bash", "zsh", "ps1", "gradle", "properties", "ini", "cfg", "env",
        )
        private val RETRYABLE_CODES = setOf("model.rate_limited", "model.server_error", "model.network", "model.timeout")
    }
}
