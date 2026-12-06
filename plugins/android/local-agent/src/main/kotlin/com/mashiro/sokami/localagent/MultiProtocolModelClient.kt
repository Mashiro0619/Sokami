package com.mashiro.sokami.localagent

import com.mashiro.sokami.core.AssistantBlock
import com.mashiro.sokami.core.AuthMode
import com.mashiro.sokami.core.ModelConfig
import com.mashiro.sokami.core.ModelError
import com.mashiro.sokami.core.ModelProtocol
import com.mashiro.sokami.core.ModelProviderConfig
import com.mashiro.sokami.core.ModelUsage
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
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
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
import java.net.URLEncoder
import java.util.UUID
import java.util.concurrent.TimeUnit

data class ToolDeclaration(
    val name: String,
    val description: String,
    val parameters: JsonObject,
)

sealed interface LlmMessage {
    data class User(val text: String) : LlmMessage
    data class Assistant(val blocks: List<AssistantBlock>) : LlmMessage
    data class ToolResult(
        val callId: String,
        val toolName: String,
        val text: String,
        val isError: Boolean,
    ) : LlmMessage
}

data class LlmRequest(
    val provider: ModelProviderConfig,
    val model: ModelConfig,
    val apiKey: String?,
    val systemPrompt: String,
    val messages: List<LlmMessage>,
    val tools: List<ToolDeclaration> = emptyList(),
    val reasoning: ReasoningLevel = ReasoningLevel.OFF,
    val maxOutputTokens: Int = model.maxOutputTokens,
)

data class LlmOutput(
    val blocks: List<AssistantBlock>,
    val outcome: String, // completed | truncated | interrupted | failed
    val usage: ModelUsage? = null,
    val error: ModelError? = null,
)

sealed interface LlmStreamEvent {
    data class TextDelta(val index: Int, val text: String) : LlmStreamEvent
    data class ThinkingDelta(val index: Int, val text: String) : LlmStreamEvent
    data class ToolCallStart(val index: Int, val id: String, val name: String) : LlmStreamEvent
    data class ToolCallDelta(val index: Int, val delta: String) : LlmStreamEvent
    data class BlockEnd(val index: Int, val block: AssistantBlock) : LlmStreamEvent
    data class Retrying(val notice: RetryNotice) : LlmStreamEvent
    data class End(val output: LlmOutput) : LlmStreamEvent
}

data class SseEvent(val event: String?, val data: String)

/** Parses an RFC/WHATWG Server-Sent Events stream line by line with hard size bounds (P1-30). */
object SseParser {
    const val MAX_LINE_CHARS = 512 * 1024
    const val MAX_EVENT_CHARS = 2 * 1024 * 1024

    fun readEvents(
        reader: BufferedReader,
        maxLineChars: Int = MAX_LINE_CHARS,
        maxEventChars: Int = MAX_EVENT_CHARS,
        onEvent: (SseEvent) -> Boolean,
    ) {
        var eventName: String? = null
        val dataLines = StringBuilder()
        val lineBuf = StringBuilder()
        fun readBoundedLine(): String? {
            lineBuf.setLength(0)
            while (true) {
                val ch = reader.read()
                if (ch == -1) return if (lineBuf.isEmpty()) null else lineBuf.toString()
                if (ch == '\n'.code) {
                    if (lineBuf.isNotEmpty() && lineBuf[lineBuf.length - 1] == '\r') {
                        lineBuf.setLength(lineBuf.length - 1)
                    }
                    return lineBuf.toString()
                }
                if (lineBuf.length >= maxLineChars) {
                    throw IOException("SSE line exceeded maximum allowed size ($maxLineChars chars)")
                }
                lineBuf.append(ch.toChar())
            }
        }
        fun dispatch(): Boolean {
            if (dataLines.isEmpty() && eventName == null) return true
            val ev = SseEvent(eventName, dataLines.toString())
            eventName = null
            dataLines.setLength(0)
            return if (ev.data.isEmpty()) true else onEvent(ev)
        }
        while (true) {
            val line = readBoundedLine() ?: break
            when {
                line.isEmpty() -> if (!dispatch()) return
                line.startsWith(':') -> Unit // comment/keep-alive
                line.startsWith("event:") -> eventName = line.substring(6).trim()
                line.startsWith("data:") -> {
                    val payload = line.substring(5).let { if (it.startsWith(' ')) it.substring(1) else it }
                    val extra = payload.length + if (dataLines.isNotEmpty()) 1 else 0
                    if (dataLines.length + extra > maxEventChars) {
                        throw IOException("SSE event exceeded maximum allowed size ($maxEventChars chars)")
                    }
                    if (dataLines.isNotEmpty()) dataLines.append('\n')
                    dataLines.append(payload)
                }
            }
        }
        dispatch()
    }
}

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

    private fun isSafeHeaderValue(value: String): Boolean =
        value.none { ch -> ch == '\r' || ch == '\n' || ch.code < 0x20 || ch.code >= 0x7F }

    private fun isSafeHeaderName(name: String): Boolean =
        name.isNotEmpty() && name.none { ch -> ch.code <= 0x20 || ch.code >= 0x7F || ch == ':' }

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
            val delayMs = maxOf(computed, err!!.retryAfterMs ?: 0L).coerceAtMost(60_000L)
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
            applyAuthHeaders(rb, provider.protocol, provider.authMode, apiKey, provider.customHeaders)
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
            Result.failure(RuntimeException(SecretRedactor.redact(e.message ?: "Probe failed", secrets)))
        }
    }

    private fun executeOnce(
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
        val httpReqBuilder = Request.Builder()
            .url(url)
            .header("Accept", "text/event-stream")
            .header("Content-Type", "application/json")
            .post(bodyObj.toString().toRequestBody(jsonMedia))
        applyAuthHeaders(httpReqBuilder, protocol, authMode, req.apiKey, req.provider.customHeaders)

        val call = clientFor(url).newCall(httpReqBuilder.build())
        return executeCall(call, protocol, secrets, emit)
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
            applyAuthHeaders(httpReqBuilder, protocol, authMode, req.apiKey, req.provider.customHeaders)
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
                    val err = if (raw.isEmpty()) "Interrupted before tool arguments completed" else validateJsonObjectError(raw)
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
        val trackingEmit: (LlmStreamEvent) -> Unit = { ev ->
            when (ev) {
                is LlmStreamEvent.TextDelta -> {
                    val acc = partialAcc.getOrPut(ev.index) { PartialAcc("text") }
                    acc.buf.append(ev.text)
                }
                is LlmStreamEvent.ThinkingDelta -> {
                    val acc = partialAcc.getOrPut(ev.index) { PartialAcc("thinking") }
                    acc.buf.append(ev.text)
                }
                is LlmStreamEvent.ToolCallStart -> {
                    partialAcc[ev.index] = PartialAcc("tool", callId = ev.id, callName = ev.name)
                }
                is LlmStreamEvent.ToolCallDelta -> {
                    partialAcc[ev.index]?.takeIf { it.kind == "tool" }?.buf?.append(ev.delta)
                }
                is LlmStreamEvent.BlockEnd -> {
                    partialAcc[ev.index] = PartialAcc("done", finalized = ev.block)
                }
                else -> Unit
            }
            emit(ev)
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
                    val code = classifyHttpStatus(resp.code, raw)
                    return LlmOutput(
                        blocks = emptyList(),
                        outcome = "failed",
                        error = ModelError(code = code, message = messageFor(code), rawMessage = "${resp.code}: $raw", retryAfterMs = retryAfter),
                    )
                }
                val body = resp.body ?: return LlmOutput(
                    blocks = emptyList(),
                    outcome = "failed",
                    error = ModelError("model.empty_response", "Provider returned no content"),
                )
                val reader = body.charStream().buffered()
                when (protocol) {
                    ModelProtocol.OPENAI_COMPLETIONS -> parseOpenAiCompletions(reader, secrets, trackingEmit)
                    ModelProtocol.OPENAI_RESPONSES -> parseOpenAiResponses(reader, secrets, trackingEmit)
                    ModelProtocol.ANTHROPIC_MESSAGES -> parseAnthropicMessages(reader, secrets, trackingEmit)
                    ModelProtocol.GOOGLE_GENERATIVE_AI -> parseGeminiSse(reader, secrets, trackingEmit)
                }
            }
        } catch (ce: CancellationException) {
            call.cancel()
            throw ce
        } catch (ste: SocketTimeoutException) {
            LlmOutput(
                blocks = snapshotPartialBlocks(),
                outcome = "failed",
                error = ModelError("model.timeout", "Provider did not respond in time", SecretRedactor.redact(ste.message.orEmpty(), secrets)),
            )
        } catch (ioe: IOException) {
            if (call.isCanceled()) {
                LlmOutput(blocks = snapshotPartialBlocks(), outcome = "interrupted")
            } else {
                LlmOutput(
                    blocks = snapshotPartialBlocks(),
                    outcome = "failed",
                    error = ModelError("model.network", "Network error while contacting provider", SecretRedactor.redact(ioe.message.orEmpty(), secrets)),
                )
            }
        }
    }

    internal fun buildEndpointUrl(
        protocol: ModelProtocol,
        baseUrl: String,
        fullUrl: Boolean,
        modelId: String,
    ): String {
        val trimmed = baseUrl.trim()
        if (fullUrl) return trimmed
        val root = trimmed.trimEnd('/')
        return when (protocol) {
            ModelProtocol.OPENAI_COMPLETIONS -> "$root/chat/completions"
            ModelProtocol.OPENAI_RESPONSES -> "$root/responses"
            ModelProtocol.ANTHROPIC_MESSAGES -> {
                if (root.endsWith("/v1", ignoreCase = true)) "$root/messages" else "$root/v1/messages"
            }
            ModelProtocol.GOOGLE_GENERATIVE_AI -> {
                val cleanModel = modelId.trim().removePrefix("models/")
                val encodedModel = URLEncoder.encode(cleanModel, "UTF-8").replace("+", "%20")
                val prefix = if (root.endsWith("/v1beta", ignoreCase = true) || root.endsWith("/v1", ignoreCase = true)) {
                    root
                } else {
                    "$root/v1beta"
                }
                "$prefix/models/$encodedModel:streamGenerateContent?alt=sse"
            }
        }
    }

    private fun applyAuthHeaders(
        rb: Request.Builder,
        protocol: ModelProtocol,
        authMode: AuthMode,
        apiKey: String?,
        customHeaders: Map<String, String>,
    ) {
        if (protocol == ModelProtocol.ANTHROPIC_MESSAGES) {
            rb.header("anthropic-version", "2023-06-01")
        }
        val key = apiKey?.trim().orEmpty()
        if (key.isNotEmpty()) {
            require(isSafeHeaderValue(key)) { "API key contains illegal control or non-ASCII characters" }
            when {
                authMode == AuthMode.BEARER -> rb.header("Authorization", "Bearer $key")
                protocol == ModelProtocol.ANTHROPIC_MESSAGES -> rb.header("x-api-key", key)
                protocol == ModelProtocol.GOOGLE_GENERATIVE_AI -> rb.header("x-goog-api-key", key)
                else -> rb.header("Authorization", "Bearer $key")
            }
        }
        for ((k, v) in customHeaders) {
            val ck = k.trim()
            val cv = v.trim()
            if (isSafeHeaderName(ck) && isSafeHeaderValue(cv)) {
                rb.header(ck, cv)
            }
        }
    }

    internal fun buildRequestBody(protocol: ModelProtocol, req: LlmRequest): JsonObject = when (protocol) {
        ModelProtocol.OPENAI_COMPLETIONS -> buildOpenAiCompletionsBody(req)
        ModelProtocol.OPENAI_RESPONSES -> buildOpenAiResponsesBody(req)
        ModelProtocol.ANTHROPIC_MESSAGES -> buildAnthropicBody(req)
        ModelProtocol.GOOGLE_GENERATIVE_AI -> buildGeminiBody(req)
    }

    private fun buildOpenAiCompletionsBody(req: LlmRequest): JsonObject = buildJsonObject {
        put("model", req.model.modelId)
        put("stream", true)
        put("stream_options", buildJsonObject { put("include_usage", true) })
        if (req.reasoning != ReasoningLevel.OFF) {
            put("max_completion_tokens", req.maxOutputTokens)
            put("reasoning_effort", mapOpenAiReasoning(req.reasoning))
        } else {
            put("max_tokens", req.maxOutputTokens)
        }
        put(
            "messages",
            buildJsonArray {
                if (req.systemPrompt.isNotBlank()) {
                    add(buildJsonObject { put("role", "system"); put("content", req.systemPrompt) })
                }
                for (msg in req.messages) {
                    when (msg) {
                        is LlmMessage.User -> add(
                            buildJsonObject { put("role", "user"); put("content", msg.text) },
                        )
                        is LlmMessage.Assistant -> {
                            val text = msg.blocks.filterIsInstance<AssistantBlock.Text>().joinToString("") { it.text }
                            val calls = msg.blocks.filterIsInstance<AssistantBlock.ToolCallRef>()
                            add(
                                buildJsonObject {
                                    put("role", "assistant")
                                    if (text.isNotEmpty() || calls.isEmpty()) put("content", text)
                                    if (calls.isNotEmpty()) {
                                        put(
                                            "tool_calls",
                                            buildJsonArray {
                                                for (c in calls) {
                                                    add(
                                                        buildJsonObject {
                                                            put("id", c.id)
                                                            put("type", "function")
                                                            put(
                                                                "function",
                                                                buildJsonObject {
                                                                    put("name", c.name)
                                                                    put("arguments", c.argumentsJson)
                                                                },
                                                            )
                                                        },
                                                    )
                                                }
                                            },
                                        )
                                    }
                                },
                            )
                        }
                        is LlmMessage.ToolResult -> add(
                            buildJsonObject {
                                put("role", "tool")
                                put("tool_call_id", msg.callId)
                                put("content", msg.text)
                            },
                        )
                    }
                }
            },
        )
        if (req.tools.isNotEmpty()) {
            put(
                "tools",
                buildJsonArray {
                    for (t in req.tools) {
                        add(
                            buildJsonObject {
                                put("type", "function")
                                put(
                                    "function",
                                    buildJsonObject {
                                        put("name", t.name)
                                        put("description", t.description)
                                        put("parameters", t.parameters)
                                    },
                                )
                            },
                        )
                    }
                },
            )
        }
    }

    private fun buildOpenAiResponsesBody(req: LlmRequest): JsonObject = buildJsonObject {
        put("model", req.model.modelId)
        put("stream", true)
        put("max_output_tokens", req.maxOutputTokens)
        if (req.systemPrompt.isNotBlank()) put("instructions", req.systemPrompt)
        if (req.reasoning != ReasoningLevel.OFF) {
            put("reasoning", buildJsonObject { put("effort", mapOpenAiReasoning(req.reasoning)); put("summary", "auto") })
        }
        put(
            "input",
            buildJsonArray {
                for (msg in req.messages) {
                    when (msg) {
                        is LlmMessage.User -> add(
                            buildJsonObject {
                                put("type", "message")
                                put("role", "user")
                                put("content", msg.text)
                            },
                        )
                        is LlmMessage.Assistant -> {
                            val text = msg.blocks.filterIsInstance<AssistantBlock.Text>().joinToString("") { it.text }
                            if (text.isNotEmpty()) {
                                add(
                                    buildJsonObject {
                                        put("type", "message")
                                        put("role", "assistant")
                                        put("content", text)
                                    },
                                )
                            }
                            for (c in msg.blocks.filterIsInstance<AssistantBlock.ToolCallRef>()) {
                                add(
                                    buildJsonObject {
                                        put("type", "function_call")
                                        put("call_id", c.id)
                                        put("name", c.name)
                                        put("arguments", c.argumentsJson)
                                    },
                                )
                            }
                        }
                        is LlmMessage.ToolResult -> add(
                            buildJsonObject {
                                put("type", "function_call_output")
                                put("call_id", msg.callId)
                                put("output", msg.text)
                            },
                        )
                    }
                }
            },
        )
        if (req.tools.isNotEmpty()) {
            put(
                "tools",
                buildJsonArray {
                    for (t in req.tools) {
                        add(
                            buildJsonObject {
                                put("type", "function")
                                put("name", t.name)
                                put("description", t.description)
                                put("parameters", t.parameters)
                            },
                        )
                    }
                },
            )
        }
    }

    private fun buildAnthropicBody(req: LlmRequest): JsonObject = buildJsonObject {
        put("model", req.model.modelId)
        put("stream", true)
        put("max_tokens", req.maxOutputTokens)
        if (req.systemPrompt.isNotBlank()) put("system", req.systemPrompt)
        if (req.reasoning != ReasoningLevel.OFF && req.maxOutputTokens > 1280) {
            val desired = when (req.reasoning) {
                ReasoningLevel.MINIMAL -> 1024
                ReasoningLevel.LOW -> 2048
                ReasoningLevel.MEDIUM -> 4096
                ReasoningLevel.HIGH -> 8192
                ReasoningLevel.XHIGH, ReasoningLevel.MAX -> 16384
                ReasoningLevel.OFF -> 0
            }
            // Reserve minimum answer output tokens above thinking budget so `HIGH`/`MAX` never leaves 1 token (P1-32).
            val reserve = (req.maxOutputTokens / 4).coerceIn(256, 2048)
            val maxBudget = req.maxOutputTokens - reserve
            if (maxBudget >= 1024) {
                val budget = desired.coerceIn(1024, maxBudget)
                put("thinking", buildJsonObject { put("type", "enabled"); put("budget_tokens", budget) })
            }
        }
        val mergedAnthropic = mutableListOf<Pair<String, MutableList<JsonObject>>>()
        fun appendAnthropicTurn(role: String, parts: List<JsonObject>) {
            if (parts.isEmpty()) return
            val last = mergedAnthropic.lastOrNull()
            if (last != null && last.first == role) {
                last.second.addAll(parts)
            } else {
                mergedAnthropic.add(role to parts.toMutableList())
            }
        }
        for (cur in req.messages) {
            when (cur) {
                is LlmMessage.Assistant -> {
                    val contentParts = mutableListOf<JsonObject>()
                    for (b in cur.blocks) {
                        when (b) {
                            is AssistantBlock.Thinking -> {
                                if (b.redacted && !b.redactedData.isNullOrEmpty()) {
                                    contentParts.add(buildJsonObject { put("type", "redacted_thinking"); put("data", b.redactedData) })
                                } else if (!b.signature.isNullOrEmpty()) {
                                    contentParts.add(buildJsonObject { put("type", "thinking"); put("thinking", b.text); put("signature", b.signature) })
                                }
                            }
                            is AssistantBlock.Text -> if (b.text.isNotEmpty()) {
                                contentParts.add(buildJsonObject { put("type", "text"); put("text", b.text) })
                            }
                            is AssistantBlock.ToolCallRef -> contentParts.add(
                                buildJsonObject {
                                    put("type", "tool_use")
                                    put("id", sanitizeToolCallId(b.id))
                                    put("name", b.name)
                                    put("input", parseJsonObjectOrEmpty(b.argumentsJson))
                                },
                            )
                        }
                    }
                    appendAnthropicTurn("assistant", contentParts)
                }
                is LlmMessage.User -> appendAnthropicTurn(
                    "user",
                    listOf(buildJsonObject { put("type", "text"); put("text", cur.text) }),
                )
                is LlmMessage.ToolResult -> appendAnthropicTurn(
                    "user",
                    listOf(
                        buildJsonObject {
                            put("type", "tool_result")
                            put("tool_use_id", sanitizeToolCallId(cur.callId))
                            put("content", cur.text)
                            if (cur.isError) put("is_error", true)
                        },
                    ),
                )
            }
        }
        put(
            "messages",
            buildJsonArray {
                for ((role, parts) in mergedAnthropic) {
                    add(
                        buildJsonObject {
                            put("role", role)
                            put("content", buildJsonArray { parts.forEach(::add) })
                        },
                    )
                }
            },
        )
        if (req.tools.isNotEmpty()) {
            put(
                "tools",
                buildJsonArray {
                    for (t in req.tools) {
                        add(
                            buildJsonObject {
                                put("name", t.name)
                                put("description", t.description)
                                put("input_schema", t.parameters)
                            },
                        )
                    }
                },
            )
        }
    }

    private fun buildGeminiBody(req: LlmRequest): JsonObject = buildJsonObject {
        if (req.systemPrompt.isNotBlank()) {
            put(
                "systemInstruction",
                buildJsonObject {
                    put("parts", buildJsonArray { add(buildJsonObject { put("text", req.systemPrompt) }) })
                },
            )
        }
        put(
            "generationConfig",
            buildJsonObject {
                put("maxOutputTokens", req.maxOutputTokens)
                if (req.reasoning != ReasoningLevel.OFF && req.maxOutputTokens > 512) {
                    val desired = when (req.reasoning) {
                        ReasoningLevel.MINIMAL -> 512
                        ReasoningLevel.LOW -> 2048
                        ReasoningLevel.MEDIUM -> 4096
                        ReasoningLevel.HIGH -> 8192
                        ReasoningLevel.XHIGH, ReasoningLevel.MAX -> 16384
                        ReasoningLevel.OFF -> 0
                    }
                    // Clamp Gemini `thinkingBudget` strictly below `maxOutputTokens` leaving output room (P1-32).
                    val reserve = (req.maxOutputTokens / 4).coerceIn(256, 2048)
                    val maxBudget = (req.maxOutputTokens - reserve).coerceAtLeast(256)
                    val budget = desired.coerceAtMost(maxBudget)
                    put("thinkingConfig", buildJsonObject { put("thinkingBudget", budget); put("includeThoughts", true) })
                }
            },
        )
        val mergedGemini = mutableListOf<Pair<String, MutableList<JsonObject>>>()
        fun appendGeminiTurn(role: String, parts: List<JsonObject>) {
            if (parts.isEmpty()) return
            val last = mergedGemini.lastOrNull()
            if (last != null && last.first == role) {
                last.second.addAll(parts)
            } else {
                mergedGemini.add(role to parts.toMutableList())
            }
        }
        for (cur in req.messages) {
            when (cur) {
                is LlmMessage.Assistant -> {
                    val parts = mutableListOf<JsonObject>()
                    for (b in cur.blocks) {
                        when (b) {
                            is AssistantBlock.Text -> if (b.text.isNotEmpty()) {
                                parts.add(buildJsonObject { put("text", b.text) })
                            }
                            is AssistantBlock.ToolCallRef -> parts.add(
                                buildJsonObject {
                                    put(
                                        "functionCall",
                                        buildJsonObject {
                                            put("name", b.name)
                                            put("args", parseJsonObjectOrEmpty(b.argumentsJson))
                                        },
                                    )
                                    if (!b.thoughtSignature.isNullOrEmpty()) {
                                        put("thoughtSignature", b.thoughtSignature)
                                    }
                                },
                            )
                            is AssistantBlock.Thinking -> Unit
                        }
                    }
                    appendGeminiTurn("model", parts)
                }
                is LlmMessage.User -> appendGeminiTurn("user", listOf(buildJsonObject { put("text", cur.text) }))
                is LlmMessage.ToolResult -> appendGeminiTurn(
                    "user",
                    listOf(
                        buildJsonObject {
                            put(
                                "functionResponse",
                                buildJsonObject {
                                    put("name", cur.toolName)
                                    put("response", buildJsonObject { put("output", cur.text); put("isError", cur.isError) })
                                },
                            )
                        },
                    ),
                )
            }
        }
        put(
            "contents",
            buildJsonArray {
                for ((role, parts) in mergedGemini) {
                    add(buildJsonObject { put("role", role); put("parts", buildJsonArray { parts.forEach(::add) }) })
                }
            },
        )
        if (req.tools.isNotEmpty()) {
            put(
                "tools",
                buildJsonArray {
                    add(
                        buildJsonObject {
                            put(
                                "functionDeclarations",
                                buildJsonArray {
                                    for (t in req.tools) {
                                        add(
                                            buildJsonObject {
                                                put("name", t.name)
                                                put("description", t.description)
                                                put("parameters", sanitizeGeminiSchema(t.parameters))
                                            },
                                        )
                                    }
                                },
                            )
                        },
                    )
                },
            )
        }
    }

    /** Parses `openai-completions` SSE stream (`chat.completion.chunk`). */
    fun parseOpenAiCompletions(
        reader: BufferedReader,
        secrets: List<String> = emptyList(),
        emit: (LlmStreamEvent) -> Unit,
    ): LlmOutput {
        var thinkingIdx: Int? = null
        var textIdx: Int? = null
        var nextIdx = 0
        var nextSyntheticSlot = 10_000
        val thinkingBuf = StringBuilder()
        val textBuf = StringBuilder()
        data class CallAcc(val blockIndex: Int, var id: String, var name: String, val args: StringBuilder = StringBuilder())
        val callsBySlot = linkedMapOf<Int, CallAcc>()
        var finishReason: String? = null
        var usage: ModelUsage? = null
        var streamError: ModelError? = null

        SseParser.readEvents(reader) { ev ->
            if (ev.data.trim() == "[DONE]") return@readEvents false
            val obj = runCatching { json.parseToJsonElement(ev.data) as? JsonObject }.getOrNull() ?: return@readEvents true
            (obj["error"] as? JsonObject)?.let { errObj ->
                val raw = (errObj["message"] as? JsonPrimitive)?.contentOrNull ?: errObj.toString()
                streamError = ModelError("model.server_error", "Provider stream error", SecretRedactor.redact(raw, secrets).take(300))
                return@readEvents false
            }
            (obj["usage"] as? JsonObject)?.let { u ->
                usage = ModelUsage(
                    inputTokens = (u["prompt_tokens"] as? JsonPrimitive)?.intOrNull ?: 0,
                    outputTokens = (u["completion_tokens"] as? JsonPrimitive)?.intOrNull ?: 0,
                    cacheReadTokens = ((u["prompt_tokens_details"] as? JsonObject)?.get("cached_tokens") as? JsonPrimitive)?.intOrNull ?: 0,
                    reasoningTokens = ((u["completion_tokens_details"] as? JsonObject)?.get("reasoning_tokens") as? JsonPrimitive)?.intOrNull,
                )
            }
            val choice = (obj["choices"] as? JsonArray)?.firstOrNull() as? JsonObject ?: return@readEvents true
            (choice["finish_reason"] as? JsonPrimitive)?.contentOrNull?.let { finishReason = it }
            val delta = choice["delta"] as? JsonObject ?: return@readEvents true

            val think = (delta["reasoning_content"] as? JsonPrimitive)?.contentOrNull
                ?: (delta["reasoning"] as? JsonPrimitive)?.contentOrNull
            if (!think.isNullOrEmpty()) {
                val idx = thinkingIdx ?: (nextIdx++).also { thinkingIdx = it }
                thinkingBuf.append(think)
                emit(LlmStreamEvent.ThinkingDelta(idx, think))
            }
            val content = (delta["content"] as? JsonPrimitive)?.contentOrNull
            if (!content.isNullOrEmpty()) {
                val idx = textIdx ?: (nextIdx++).also { textIdx = it }
                textBuf.append(content)
                emit(LlmStreamEvent.TextDelta(idx, content))
            }
            (delta["tool_calls"] as? JsonArray)?.forEach { tcEl ->
                val tc = tcEl as? JsonObject ?: return@forEach
                val fn = tc["function"] as? JsonObject
                val id = (tc["id"] as? JsonPrimitive)?.contentOrNull
                val name = (fn?.get("name") as? JsonPrimitive)?.contentOrNull
                val argDelta = (fn?.get("arguments") as? JsonPrimitive)?.contentOrNull
                val slot = (tc["index"] as? JsonPrimitive)?.intOrNull
                    ?: if (!id.isNullOrEmpty()) nextSyntheticSlot++ else (callsBySlot.keys.lastOrNull() ?: nextSyntheticSlot++)
                val acc = callsBySlot.getOrPut(slot) {
                    val idx = nextIdx++
                    val cid = id ?: "call_${UUID.randomUUID().toString().take(8)}"
                    val cname = name.orEmpty()
                    emit(LlmStreamEvent.ToolCallStart(idx, cid, cname))
                    CallAcc(idx, cid, cname)
                }
                if (!id.isNullOrEmpty()) acc.id = id
                if (!name.isNullOrEmpty()) acc.name = name
                if (!argDelta.isNullOrEmpty()) {
                    acc.args.append(argDelta)
                    emit(LlmStreamEvent.ToolCallDelta(acc.blockIndex, argDelta))
                }
            }
            true
        }

        val ordered = sortedMapOf<Int, AssistantBlock>()
        thinkingIdx?.let { ordered[it] = AssistantBlock.Thinking(thinkingBuf.toString()) }
        textIdx?.let { ordered[it] = AssistantBlock.Text(textBuf.toString()) }
        for (c in callsBySlot.values) {
            val rawArgs = c.args.toString().ifBlank { "{}" }
            val err = validateJsonObjectError(rawArgs)
            val block = AssistantBlock.ToolCallRef(
                id = c.id,
                name = c.name,
                argumentsJson = if (err == null) rawArgs else "{}",
                argumentsError = err,
            )
            ordered[c.blockIndex] = block
            emit(LlmStreamEvent.BlockEnd(c.blockIndex, block))
        }
        val blocks = ordered.values.toList()
        streamError?.let { return LlmOutput(blocks = blocks, outcome = "failed", usage = usage, error = it) }
        if (blocks.isEmpty() && finishReason == null) {
            return LlmOutput(blocks, "failed", usage, ModelError("model.empty_response", "Provider returned an empty stream"))
        }
        val outcome = when (finishReason) {
            "length" -> "truncated"
            "content_filter" -> return LlmOutput(blocks, "failed", usage, ModelError("model.refused", "Provider refused to generate content"))
            else -> "completed"
        }
        return LlmOutput(blocks = blocks, outcome = outcome, usage = usage)
    }

    /** Parses `openai-responses` SSE stream. */
    fun parseOpenAiResponses(
        reader: BufferedReader,
        secrets: List<String> = emptyList(),
        emit: (LlmStreamEvent) -> Unit,
    ): LlmOutput {
        var thinkingIdx: Int? = null
        var textIdx: Int? = null
        var nextIdx = 0
        val thinkingBuf = StringBuilder()
        val textBuf = StringBuilder()
        data class CallAcc(val blockIndex: Int, val callId: String, val name: String, val args: StringBuilder = StringBuilder())
        val callsByItemId = linkedMapOf<String, CallAcc>()
        var usage: ModelUsage? = null
        var outcome = "completed"
        var sawTerminal = false
        var streamError: ModelError? = null

        SseParser.readEvents(reader) { ev ->
            if (ev.data.trim() == "[DONE]") return@readEvents false
            val obj = runCatching { json.parseToJsonElement(ev.data) as? JsonObject }.getOrNull() ?: return@readEvents true
            val type = (obj["type"] as? JsonPrimitive)?.contentOrNull ?: ev.event.orEmpty()
            when (type) {
                "error", "response.failed" -> {
                    val errObj = (obj["error"] as? JsonObject) ?: ((obj["response"] as? JsonObject)?.get("error") as? JsonObject)
                    val msg = (errObj?.get("message") as? JsonPrimitive)?.contentOrNull ?: "Responses stream failed"
                    streamError = ModelError("model.server_error", "Provider stream error", SecretRedactor.redact(msg, secrets).take(300))
                    return@readEvents false
                }
                "response.cancelled" -> {
                    sawTerminal = true
                    outcome = "interrupted"
                    return@readEvents false
                }
                "response.reasoning_summary_text.delta", "response.reasoning.delta" -> {
                    val delta = (obj["delta"] as? JsonPrimitive)?.contentOrNull.orEmpty()
                    if (delta.isNotEmpty()) {
                        val idx = thinkingIdx ?: (nextIdx++).also { thinkingIdx = it }
                        thinkingBuf.append(delta)
                        emit(LlmStreamEvent.ThinkingDelta(idx, delta))
                    }
                }
                "response.output_text.delta" -> {
                    val delta = (obj["delta"] as? JsonPrimitive)?.contentOrNull.orEmpty()
                    if (delta.isNotEmpty()) {
                        val idx = textIdx ?: (nextIdx++).also { textIdx = it }
                        textBuf.append(delta)
                        emit(LlmStreamEvent.TextDelta(idx, delta))
                    }
                }
                "response.output_item.added" -> {
                    val item = obj["item"] as? JsonObject ?: return@readEvents true
                    if ((item["type"] as? JsonPrimitive)?.contentOrNull == "function_call") {
                        val itemId = (item["id"] as? JsonPrimitive)?.contentOrNull ?: UUID.randomUUID().toString()
                        val callId = (item["call_id"] as? JsonPrimitive)?.contentOrNull ?: itemId
                        val name = (item["name"] as? JsonPrimitive)?.contentOrNull.orEmpty()
                        val idx = nextIdx++
                        callsByItemId[itemId] = CallAcc(idx, callId, name)
                        emit(LlmStreamEvent.ToolCallStart(idx, callId, name))
                    }
                }
                "response.function_call_arguments.delta" -> {
                    val itemId = (obj["item_id"] as? JsonPrimitive)?.contentOrNull ?: return@readEvents true
                    val delta = (obj["delta"] as? JsonPrimitive)?.contentOrNull.orEmpty()
                    val acc = callsByItemId[itemId] ?: return@readEvents true
                    if (delta.isNotEmpty()) {
                        acc.args.append(delta)
                        emit(LlmStreamEvent.ToolCallDelta(acc.blockIndex, delta))
                    }
                }
                "response.function_call_arguments.done" -> {
                    val itemId = (obj["item_id"] as? JsonPrimitive)?.contentOrNull ?: return@readEvents true
                    val full = (obj["arguments"] as? JsonPrimitive)?.contentOrNull ?: return@readEvents true
                    val acc = callsByItemId[itemId] ?: return@readEvents true
                    if (full.isNotEmpty()) {
                        acc.args.setLength(0)
                        acc.args.append(full)
                    }
                }
                "response.output_item.done" -> {
                    val item = obj["item"] as? JsonObject ?: return@readEvents true
                    if ((item["type"] as? JsonPrimitive)?.contentOrNull == "function_call") {
                        val itemId = (item["id"] as? JsonPrimitive)?.contentOrNull ?: return@readEvents true
                        val acc = callsByItemId[itemId] ?: return@readEvents true
                        val finalArgs = (item["arguments"] as? JsonPrimitive)?.contentOrNull
                        if (!finalArgs.isNullOrEmpty() && acc.args.isEmpty()) acc.args.append(finalArgs)
                    }
                }
                "response.completed", "response.incomplete" -> {
                    sawTerminal = true
                    if (type == "response.incomplete") outcome = "truncated"
                    val resp = obj["response"] as? JsonObject
                    (resp?.get("usage") as? JsonObject)?.let { u ->
                        usage = ModelUsage(
                            inputTokens = (u["input_tokens"] as? JsonPrimitive)?.intOrNull ?: 0,
                            outputTokens = (u["output_tokens"] as? JsonPrimitive)?.intOrNull ?: 0,
                            cacheReadTokens = ((u["input_tokens_details"] as? JsonObject)?.get("cached_tokens") as? JsonPrimitive)?.intOrNull ?: 0,
                            reasoningTokens = ((u["output_tokens_details"] as? JsonObject)?.get("reasoning_tokens") as? JsonPrimitive)?.intOrNull,
                        )
                    }
                }
            }
            true
        }

        val ordered = sortedMapOf<Int, AssistantBlock>()
        thinkingIdx?.let { ordered[it] = AssistantBlock.Thinking(thinkingBuf.toString()) }
        textIdx?.let { ordered[it] = AssistantBlock.Text(textBuf.toString()) }
        for (c in callsByItemId.values) {
            val rawArgs = c.args.toString().ifBlank { "{}" }
            val err = validateJsonObjectError(rawArgs)
            val block = AssistantBlock.ToolCallRef(
                id = c.callId,
                name = c.name,
                argumentsJson = if (err == null) rawArgs else "{}",
                argumentsError = err,
            )
            ordered[c.blockIndex] = block
            emit(LlmStreamEvent.BlockEnd(c.blockIndex, block))
        }
        val outBlocks = ordered.values.toList()
        streamError?.let { return LlmOutput(outBlocks, "failed", usage, it) }
        if (outBlocks.isEmpty() && !sawTerminal) {
            return LlmOutput(outBlocks, "failed", usage, ModelError("model.empty_response", "Provider returned an empty stream"))
        }
        return LlmOutput(blocks = outBlocks, outcome = outcome, usage = usage)
    }

    /** Parses `anthropic-messages` SSE stream (including thinking `signature_delta` & `redacted_thinking`). */
    fun parseAnthropicMessages(
        reader: BufferedReader,
        secrets: List<String> = emptyList(),
        emit: (LlmStreamEvent) -> Unit,
    ): LlmOutput {
        data class BlockAcc(
            val kind: String,
            val buf: StringBuilder = StringBuilder(),
            val sigBuf: StringBuilder = StringBuilder(),
            var redactedData: String? = null,
            var id: String = "",
            var name: String = "",
        )
        val blocks = linkedMapOf<Int, BlockAcc>()
        val emittedBlockEnds = hashSetOf<Int>()
        fun toBlock(acc: BlockAcc): AssistantBlock = when (acc.kind) {
            "thinking" -> AssistantBlock.Thinking(
                text = acc.buf.toString(),
                signature = acc.sigBuf.toString().takeIf { it.isNotEmpty() },
            )
            "redacted_thinking" -> AssistantBlock.Thinking(
                text = "",
                redacted = true,
                redactedData = acc.redactedData,
            )
            "tool_use" -> {
                val raw = acc.buf.toString().ifBlank { "{}" }
                val err = validateJsonObjectError(raw)
                AssistantBlock.ToolCallRef(acc.id, acc.name, if (err == null) raw else "{}", err)
            }
            else -> AssistantBlock.Text(acc.buf.toString())
        }
        var inputTokens = 0
        var outputTokens = 0
        var cacheRead = 0
        var cacheWrite = 0
        var stopReason: String? = null
        var streamError: ModelError? = null

        SseParser.readEvents(reader) { ev ->
            val obj = runCatching { json.parseToJsonElement(ev.data) as? JsonObject }.getOrNull() ?: return@readEvents true
            val type = (obj["type"] as? JsonPrimitive)?.contentOrNull ?: ev.event.orEmpty()
            when (type) {
                "error" -> {
                    val errObj = obj["error"] as? JsonObject
                    val eType = (errObj?.get("type") as? JsonPrimitive)?.contentOrNull.orEmpty()
                    val msg = (errObj?.get("message") as? JsonPrimitive)?.contentOrNull ?: ev.data
                    val code = if (eType == "rate_limit_error") "model.rate_limited" else "model.server_error"
                    streamError = ModelError(code, messageFor(code), SecretRedactor.redact(msg, secrets).take(300))
                    return@readEvents false
                }
                "message_start" -> {
                    val u = (obj["message"] as? JsonObject)?.get("usage") as? JsonObject
                    if (u != null) {
                        inputTokens = (u["input_tokens"] as? JsonPrimitive)?.intOrNull ?: 0
                        cacheRead = (u["cache_read_input_tokens"] as? JsonPrimitive)?.intOrNull ?: 0
                        cacheWrite = (u["cache_creation_input_tokens"] as? JsonPrimitive)?.intOrNull ?: 0
                    }
                }
                "content_block_start" -> {
                    val idx = (obj["index"] as? JsonPrimitive)?.intOrNull ?: return@readEvents true
                    val cb = obj["content_block"] as? JsonObject ?: return@readEvents true
                    val kind = (cb["type"] as? JsonPrimitive)?.contentOrNull ?: "text"
                    val acc = BlockAcc(
                        kind = kind,
                        redactedData = (cb["data"] as? JsonPrimitive)?.contentOrNull,
                        id = (cb["id"] as? JsonPrimitive)?.contentOrNull.orEmpty(),
                        name = (cb["name"] as? JsonPrimitive)?.contentOrNull.orEmpty(),
                    )
                    blocks[idx] = acc
                    if (kind == "tool_use") {
                        emit(LlmStreamEvent.ToolCallStart(idx, acc.id, acc.name))
                    } else if (kind == "redacted_thinking" && !acc.redactedData.isNullOrEmpty()) {
                        emittedBlockEnds.add(idx)
                        emit(LlmStreamEvent.BlockEnd(idx, toBlock(acc)))
                    }
                }
                "content_block_delta" -> {
                    val idx = (obj["index"] as? JsonPrimitive)?.intOrNull ?: return@readEvents true
                    val delta = obj["delta"] as? JsonObject ?: return@readEvents true
                    val acc = blocks.getOrPut(idx) { BlockAcc("text") }
                    when ((delta["type"] as? JsonPrimitive)?.contentOrNull) {
                        "thinking_delta" -> {
                            val t = (delta["thinking"] as? JsonPrimitive)?.contentOrNull.orEmpty()
                            if (t.isNotEmpty()) {
                                acc.buf.append(t)
                                emit(LlmStreamEvent.ThinkingDelta(idx, t))
                            }
                        }
                        "signature_delta" -> {
                            val s = (delta["signature"] as? JsonPrimitive)?.contentOrNull.orEmpty()
                            if (s.isNotEmpty()) acc.sigBuf.append(s)
                        }
                        "text_delta" -> {
                            val t = (delta["text"] as? JsonPrimitive)?.contentOrNull.orEmpty()
                            if (t.isNotEmpty()) {
                                acc.buf.append(t)
                                emit(LlmStreamEvent.TextDelta(idx, t))
                            }
                        }
                        "input_json_delta" -> {
                            val t = (delta["partial_json"] as? JsonPrimitive)?.contentOrNull.orEmpty()
                            if (t.isNotEmpty()) {
                                acc.buf.append(t)
                                emit(LlmStreamEvent.ToolCallDelta(idx, t))
                            }
                        }
                    }
                }
                "content_block_stop" -> {
                    val idx = (obj["index"] as? JsonPrimitive)?.intOrNull ?: return@readEvents true
                    val acc = blocks[idx] ?: return@readEvents true
                    if (emittedBlockEnds.add(idx)) {
                        emit(LlmStreamEvent.BlockEnd(idx, toBlock(acc)))
                    }
                }
                "message_delta" -> {
                    ((obj["delta"] as? JsonObject)?.get("stop_reason") as? JsonPrimitive)?.contentOrNull?.let { stopReason = it }
                    ((obj["usage"] as? JsonObject)?.get("output_tokens") as? JsonPrimitive)?.intOrNull?.let { outputTokens = it }
                }
            }
            true
        }

        val finalBlocks = blocks.toSortedMap().map { (idx, acc) ->
            val b = toBlock(acc)
            if (b is AssistantBlock.ToolCallRef && emittedBlockEnds.add(idx)) {
                emit(LlmStreamEvent.BlockEnd(idx, b))
            }
            b
        }
        val usage = if (inputTokens > 0 || outputTokens > 0) {
            ModelUsage(inputTokens, outputTokens, cacheRead, cacheWrite)
        } else null
        streamError?.let { return LlmOutput(finalBlocks, "failed", usage, it) }
        if (stopReason == "refusal") {
            return LlmOutput(finalBlocks, "failed", usage, ModelError("model.refused", "Provider refused to generate content"))
        }
        if (finalBlocks.isEmpty() && stopReason == null) {
            return LlmOutput(finalBlocks, "failed", usage, ModelError("model.empty_response", "Provider returned an empty stream"))
        }
        return LlmOutput(
            blocks = finalBlocks,
            outcome = if (stopReason == "max_tokens") "truncated" else "completed",
            usage = usage,
        )
    }

    /** Parses `google-generative-ai` (`streamGenerateContent?alt=sse`) stream. */
    fun parseGeminiSse(
        reader: BufferedReader,
        secrets: List<String> = emptyList(),
        emit: (LlmStreamEvent) -> Unit,
    ): LlmOutput {
        var thinkingIdx: Int? = null
        var textIdx: Int? = null
        var nextIdx = 0
        val thinkingBuf = StringBuilder()
        val textBuf = StringBuilder()
        val toolCalls = mutableListOf<Pair<Int, AssistantBlock.ToolCallRef>>()
        var finishReason: String? = null
        var usage: ModelUsage? = null
        var streamError: ModelError? = null

        SseParser.readEvents(reader) { ev ->
            val obj = runCatching { json.parseToJsonElement(ev.data) as? JsonObject }.getOrNull() ?: return@readEvents true
            (obj["error"] as? JsonObject)?.let { errObj ->
                val raw = (errObj["message"] as? JsonPrimitive)?.contentOrNull ?: errObj.toString()
                streamError = ModelError("model.server_error", "Provider stream error", SecretRedactor.redact(raw, secrets).take(300))
                return@readEvents false
            }
            (obj["usageMetadata"] as? JsonObject)?.let { u ->
                usage = ModelUsage(
                    inputTokens = (u["promptTokenCount"] as? JsonPrimitive)?.intOrNull ?: 0,
                    outputTokens = (u["candidatesTokenCount"] as? JsonPrimitive)?.intOrNull ?: 0,
                    cacheReadTokens = (u["cachedContentTokenCount"] as? JsonPrimitive)?.intOrNull ?: 0,
                    reasoningTokens = (u["thoughtsTokenCount"] as? JsonPrimitive)?.intOrNull,
                )
            }
            val candidate = (obj["candidates"] as? JsonArray)?.firstOrNull() as? JsonObject ?: return@readEvents true
            (candidate["finishReason"] as? JsonPrimitive)?.contentOrNull?.let { finishReason = it }
            val parts = (candidate["content"] as? JsonObject)?.get("parts") as? JsonArray ?: return@readEvents true
            for (partEl in parts) {
                val p = partEl as? JsonObject ?: continue
                val text = (p["text"] as? JsonPrimitive)?.contentOrNull
                val isThought = (p["thought"] as? JsonPrimitive)?.booleanOrNull == true
                if (!text.isNullOrEmpty()) {
                    if (isThought) {
                        val idx = thinkingIdx ?: (nextIdx++).also { thinkingIdx = it }
                        thinkingBuf.append(text)
                        emit(LlmStreamEvent.ThinkingDelta(idx, text))
                    } else {
                        val idx = textIdx ?: (nextIdx++).also { textIdx = it }
                        textBuf.append(text)
                        emit(LlmStreamEvent.TextDelta(idx, text))
                    }
                }
                val fc = p["functionCall"] as? JsonObject
                if (fc != null) {
                    val name = (fc["name"] as? JsonPrimitive)?.contentOrNull.orEmpty()
                    val args = (fc["args"] as? JsonObject)?.toString() ?: "{}"
                    val thoughtSig = (p["thoughtSignature"] as? JsonPrimitive)?.contentOrNull
                    val id = "gcall_${UUID.randomUUID().toString().replace("-", "").take(10)}"
                    val idx = nextIdx++
                    val block = AssistantBlock.ToolCallRef(id, name, args, thoughtSignature = thoughtSig)
                    toolCalls.add(idx to block)
                    emit(LlmStreamEvent.ToolCallStart(idx, id, name))
                    emit(LlmStreamEvent.BlockEnd(idx, block))
                }
            }
            true
        }

        val ordered = sortedMapOf<Int, AssistantBlock>()
        thinkingIdx?.let { ordered[it] = AssistantBlock.Thinking(thinkingBuf.toString()) }
        textIdx?.let { ordered[it] = AssistantBlock.Text(textBuf.toString()) }
        for ((idx, block) in toolCalls) ordered[idx] = block
        val finalBlocks = ordered.values.toList()
        streamError?.let { return LlmOutput(finalBlocks, "failed", usage, it) }
        if (finalBlocks.isEmpty() && finishReason == null) {
            return LlmOutput(finalBlocks, "failed", usage, ModelError("model.empty_response", "Provider returned an empty stream"))
        }
        val outcome = when (finishReason) {
            "MAX_TOKENS" -> "truncated"
            "SAFETY", "RECITATION", "PROHIBITED_CONTENT", "BLOCKLIST" ->
                return LlmOutput(finalBlocks, "failed", usage, ModelError("model.refused", "Provider blocked response ($finishReason)"))
            "MALFORMED_FUNCTION_CALL" ->
                return LlmOutput(finalBlocks, "failed", usage, ModelError("model.unknown", "Model emitted malformed function call"))
            else -> "completed"
        }
        return LlmOutput(blocks = finalBlocks, outcome = outcome, usage = usage)
    }

    private fun parseJsonObjectOrEmpty(raw: String): JsonObject =
        runCatching { json.parseToJsonElement(raw) as? JsonObject }.getOrNull() ?: buildJsonObject {}

    private fun validateJsonObjectError(raw: String): String? {
        val el: JsonElement = try {
            json.parseToJsonElement(raw)
        } catch (e: Exception) {
            return e.message ?: "Invalid JSON arguments"
        }
        return if (el is JsonObject) null else "Tool arguments must be a JSON object"
    }

    private fun mapOpenAiReasoning(level: ReasoningLevel): String = when (level) {
        ReasoningLevel.MINIMAL -> "minimal"
        ReasoningLevel.LOW -> "low"
        ReasoningLevel.MEDIUM -> "medium"
        ReasoningLevel.HIGH -> "high"
        ReasoningLevel.XHIGH, ReasoningLevel.MAX -> "high"
        ReasoningLevel.OFF -> "none"
    }

    private fun classifyHttpStatus(status: Int, body: String): String {
        val lower = body.lowercase()
        return when (status) {
            401, 403 -> "model.unauthorized"
            404 -> "model.not_found"
            429 -> if ("quota" in lower || "billing" in lower) "model.quota_exceeded" else "model.rate_limited"
            400, 413, 422 -> if ("context" in lower || "token" in lower && "limit" in lower) "model.context_overflow" else "model.invalid_request"
            in 500..599 -> "model.server_error"
            else -> "model.unknown"
        }
    }

    private fun messageFor(code: String): String = when (code) {
        "model.unauthorized" -> "Provider rejected the credentials"
        "model.not_found" -> "Model or endpoint not found"
        "model.rate_limited" -> "Provider rate limit reached"
        "model.quota_exceeded" -> "Provider quota exhausted"
        "model.context_overflow" -> "Input exceeds the model context window"
        "model.invalid_request" -> "Provider rejected the request"
        "model.server_error" -> "Provider server error"
        else -> "Model request failed"
    }

    private fun sanitizeToolCallId(raw: String): String {
        val cleaned = raw.replace(INVALID_TOOL_ID_REGEX, "_").take(64)
        return cleaned.ifEmpty { "call_anon" }
    }

    /** Recursively removes JSON Schema keywords rejected by Gemini `functionDeclarations.parameters` (P2-35). */
    internal fun sanitizeGeminiSchema(element: JsonElement): JsonElement = when (element) {
        is JsonObject -> buildJsonObject {
            for ((k, v) in element) {
                if (k in GEMINI_UNSUPPORTED_SCHEMA_KEYS) continue
                put(k, sanitizeGeminiSchema(v))
            }
        }
        is JsonArray -> buildJsonArray {
            for (item in element) add(sanitizeGeminiSchema(item))
        }
        else -> element
    }

    companion object {
        private val INVALID_TOOL_ID_REGEX = Regex("""[^A-Za-z0-9_-]""")
        private val GEMINI_UNSUPPORTED_SCHEMA_KEYS = setOf(
            "\$schema",
            "\$id",
            "\$defs",
            "definitions",
            "additionalProperties",
            "patternProperties",
            "exclusiveMinimum",
            "exclusiveMaximum",
            "minProperties",
            "maxProperties",
        )
        private val RETRYABLE_CODES = setOf("model.rate_limited", "model.server_error", "model.network", "model.timeout")
    }
}
