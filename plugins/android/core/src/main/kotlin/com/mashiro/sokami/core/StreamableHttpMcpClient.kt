package com.mashiro.sokami.core

import io.modelcontextprotocol.kotlin.sdk.client.Client
import io.modelcontextprotocol.kotlin.sdk.shared.AbstractTransport
import io.modelcontextprotocol.kotlin.sdk.shared.TransportSendOptions
import io.modelcontextprotocol.kotlin.sdk.types.CallToolRequest
import io.modelcontextprotocol.kotlin.sdk.types.CallToolRequestParams
import io.modelcontextprotocol.kotlin.sdk.types.Implementation
import io.modelcontextprotocol.kotlin.sdk.types.JSONRPCMessage
import io.modelcontextprotocol.kotlin.sdk.types.JSONRPCNotification
import io.modelcontextprotocol.kotlin.sdk.types.JSONRPCRequest
import io.modelcontextprotocol.kotlin.sdk.types.ListToolsRequest
import io.modelcontextprotocol.kotlin.sdk.types.McpJson
import io.modelcontextprotocol.kotlin.sdk.types.PaginatedRequestParams
import io.modelcontextprotocol.kotlin.sdk.types.TextContent
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.ConnectionPool
import okhttp3.CookieJar
import okhttp3.Dns
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.BufferedReader
import java.io.IOException
import java.io.InputStreamReader
import java.net.InetAddress
import java.net.Proxy
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit

/**
 * One SDK client per configured endpoint and credential set. Changes close the associated connection,
 * cancel any in-flight HTTP call, and prevent queued requests from using an invalidated session.
 */
class StreamableHttpMcpClient(
    baseClient: OkHttpClient,
    private val appVersion: String,
    private val json: Json = Json { ignoreUnknownKeys = true },
    private val allowPrivateAddresses: Boolean = false,
    private val allowCleartextPublic: Boolean = false,
) {
    private val slots = ConcurrentHashMap<String, Slot>()
    private val jsonMedia = "application/json; charset=utf-8".toMediaType()
    private val isBlockedAddr: (InetAddress) -> Boolean = { addr ->
        if (allowPrivateAddresses) UrlSecurity.isLinkLocalOrMetadata(addr)
        else UrlSecurity.isBlockedForPublicFetch(addr)
    }
    private val guardedClient: OkHttpClient = baseClient.newBuilder()
        .proxy(Proxy.NO_PROXY)
        .cookieJar(CookieJar.NO_COOKIES)
        .retryOnConnectionFailure(false)
        .followRedirects(false)
        .followSslRedirects(false)
        .callTimeout(30, TimeUnit.SECONDS)
        .connectionPool(ConnectionPool(2, 30, TimeUnit.SECONDS))
        .socketFactory(UrlSecurity.createGuardedSocketFactory(isBlockedAddr))
        .dns(
            object : Dns {
                override fun lookup(hostname: String): List<InetAddress> {
                    if (!allowPrivateAddresses && UrlSecurity.isBlockedHostname(hostname)) {
                        throw IOException("Blocked SSRF MCP hostname: $hostname")
                    }
                    val addrs = InetAddress.getAllByName(hostname).toList()
                    if (addrs.any(isBlockedAddr)) {
                        throw IOException("Blocked SSRF MCP address for $hostname")
                    }
                    return addrs
                }
            },
        )
        .build()

    private val isBlockedCleartextAddr: (InetAddress) -> Boolean = { addr ->
        isBlockedAddr(addr) || !UrlSecurity.isPrivateOrLocalOrTailscale(addr)
    }
    private val cleartextPrivateClient: OkHttpClient = guardedClient.newBuilder()
        .socketFactory(UrlSecurity.createGuardedSocketFactory(isBlockedCleartextAddr))
        .dns(
            object : Dns {
                override fun lookup(hostname: String): List<InetAddress> {
                    if (!allowPrivateAddresses && UrlSecurity.isBlockedHostname(hostname)) {
                        throw IOException("Blocked SSRF MCP hostname: $hostname")
                    }
                    val addrs = InetAddress.getAllByName(hostname).toList()
                    if (addrs.any(isBlockedCleartextAddr)) {
                        throw IOException("Public cleartext HTTP MCP endpoints are blocked; use HTTPS")
                    }
                    return addrs
                }
            },
        )
        .build()

    private fun clientFor(parsed: okhttp3.HttpUrl): OkHttpClient =
        if (!allowCleartextPublic && parsed.scheme.equals("http", ignoreCase = true)) {
            cleartextPrivateClient
        } else {
            guardedClient
        }

    private class Slot {
        val requests = Mutex()
        @Volatile var current: HttpTransport? = null
    }

    fun invalidateSession(serverId: String) {
        slots.remove(serverId)?.current?.dispose()
    }

    private suspend fun <T> request(
        server: McpServerConfig,
        auth: String?,
        current: () -> Boolean,
        action: suspend (HttpTransport) -> T,
    ): Result<T> = withContext(Dispatchers.IO) {
        val slot = slots.computeIfAbsent(server.id) { Slot() }
        try {
            require(server.enabled) { "MCP server is disabled" }
            val value = slot.requests.withLock {
                suspend fun connect(): HttpTransport {
                    slot.current?.dispose()
                    val transport = HttpTransport(server, auth)
                    slot.current = transport
                    try {
                        check(slots[server.id] === slot) { "MCP configuration changed" }
                        transport.client.connect(transport)
                    } catch (failure: Throwable) {
                        slot.current = null
                        transport.dispose()
                        throw failure
                    }
                    return transport
                }
                check(slots[server.id] === slot && current()) { "MCP configuration changed" }
                val active = slot.current?.takeIf { it.matches(server, auth) } ?: connect()
                val result = try {
                    action(active)
                } catch (expired: SessionExpired) {
                    // HTTP 404 with an established session explicitly declares that session expired.
                    // Never repeat an operation on ambiguous failures (timeout, disconnect, HTTP 400).
                    action(connect())
                }
                check(slots[server.id] === slot && current()) { "MCP configuration changed" }
                result
            }
            Result.success(value)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Exception) {
            Result.failure(IOException(SecretRedactor.redact(error.message ?: "MCP error", expandAuthSecrets(auth, server.customHeaders))))
        }
    }

    suspend fun listTools(
        server: McpServerConfig,
        authHeader: String? = null,
        current: () -> Boolean = { true },
    ): Result<List<McpToolSpec>> =
        request(server, authHeader, current) { transport ->
            val tools = linkedMapOf<String, McpToolSpec>()
            val seen = hashSetOf<String>()
            var cursor: String? = null
            var bytes = 0L
            do {
                val page = transport.client.listTools(ListToolsRequest(cursor?.let { PaginatedRequestParams(cursor = it) }))
                bytes += transport.lastPageBytes
                require(bytes <= MAX_CATALOG_BYTES) { "MCP tool catalog exceeds the byte limit" }
                for (tool in page.tools) {
                    require(tool.name.isNotBlank() && tool.name !in tools) { "Empty or duplicate MCP tool name" }
                    // SDK ToolSchema models only a subset of JSON Schema. Preserve constraints such as additionalProperties.
                    val schema = transport.schemas.getValue(tool.name)
                    tools[tool.name] = McpToolSpec(server.id, server.name, tool.name, tool.description.orEmpty(), schema)
                }
                cursor = page.nextCursor
                require(cursor == null || (seen.add(cursor) && seen.size < MAX_CATALOG_PAGES)) { "Invalid MCP tool pagination" }
            } while (cursor != null)
            tools.values.toList()
        }

    suspend fun callTool(
        server: McpServerConfig,
        toolName: String,
        arguments: JsonObject,
        authHeader: String? = null,
        current: () -> Boolean = { true },
    ): Result<String> = request(server, authHeader, current) { transport ->
        val result = transport.client.callTool(CallToolRequest(CallToolRequestParams(toolName, arguments)))
        val content = result.content.joinToString("\n") { block ->
            if (block is TextContent) block.text else McpJson.encodeToString(block)
        }
        val output = content.ifBlank { result.structuredContent?.toString().orEmpty() }
        val text = SecretRedactor.redact(output, expandAuthSecrets(authHeader, server.customHeaders))
        check(result.isError != true) { text.ifBlank { "MCP tool returned error" } }
        text
    }

    private class SessionExpired : IOException("MCP session expired")

    private fun expandAuthSecrets(authHeader: String?, customHeaders: Map<String, String> = emptyMap()): List<String> = buildList {
        fun addSecret(raw: String?) {
            val v = raw?.trim()?.takeIf { it.isNotEmpty() } ?: return
            add(v)
            if (v.startsWith("Bearer ", ignoreCase = true)) {
                v.substring(7).trim().takeIf { it.length >= 6 }?.let(::add)
            }
        }
        addSecret(authHeader)
        for (hv in customHeaders.values) addSecret(hv)
    }

    private fun applyCustomHeaders(rb: Request.Builder, customHeaders: Map<String, String>) {
        for ((k, v) in customHeaders) {
            val ck = k.trim()
            val cv = v.trim()
            val nameSafe = ck.isNotEmpty() && ck.none { ch -> ch.code <= 0x20 || ch.code >= 0x7F || ch == ':' }
            val valSafe = cv.none { ch -> ch == '\r' || ch == '\n' || ch.code < 0x20 || ch.code >= 0x7F }
            require(nameSafe && valSafe && ck.lowercase() !in RESERVED_HEADERS) { "Invalid or reserved MCP header: $ck" }
            rb.header(ck, cv)
        }
    }

    private fun validateMcpUrl(url: String): okhttp3.HttpUrl {
        require(UrlSecurity.isValidEndpointUrl(url, fullUrl = true)) { "Invalid MCP endpoint URL" }
        val parsed = url.toHttpUrlOrNull() ?: throw IOException("Malformed MCP URL")
        if (!allowPrivateAddresses && UrlSecurity.isBlockedHostname(parsed.host)) {
            throw IOException("Blocked SSRF MCP hostname")
        }
        // OkHttp skips Dns.lookup() for IP literals; pre-validate directly before dialing.
        if (UrlSecurity.looksLikeIpLiteral(parsed.host)) {
            val addrs = runCatching { InetAddress.getAllByName(parsed.host) }.getOrNull()
                ?: throw IOException("Blocked SSRF unparseable MCP IP literal")
            if (addrs.isEmpty() || addrs.any(isBlockedAddr)) {
                throw IOException("Blocked SSRF MCP IP address")
            }
        }
        if (!allowCleartextPublic && parsed.scheme.equals("http", ignoreCase = true)) {
            if (!allowPrivateAddresses || UrlSecurity.isPublicCleartextEndpointResolving(url)) {
                throw IOException("Public cleartext HTTP MCP endpoints are blocked; use HTTPS")
            }
        }
        return parsed
    }

    /** The SDK owns negotiation, JSON-RPC correlation and typed results. Only HTTP uses our guarded OkHttp clients. */
    private inner class HttpTransport(server: McpServerConfig, private val auth: String?) : AbstractTransport() {
        val client = Client(Implementation(name = "sokami-android", version = appVersion))
        private val headers = server.customHeaders.toMap()
        private val url = server.url
        private var sessionId: String? = null
        private var version: String? = null
        @Volatile private var closed = false
        @Volatile private var activeCall: okhttp3.Call? = null
        var schemas: Map<String, JsonObject> = emptyMap()
            private set
        var lastPageBytes = 0
            private set

        fun matches(server: McpServerConfig, authorization: String?): Boolean =
            !closed && url == server.url && headers == server.customHeaders && auth == authorization

        override suspend fun start() = Unit

        fun dispose() {
            closed = true
            activeCall?.cancel()
            invokeOnCloseCallback()
        }

        override suspend fun close() = dispose()

        override suspend fun send(message: JSONRPCMessage, options: TransportSendOptions?) {
            check(!closed) { "MCP session closed" }
            val parsed = validateMcpUrl(url)
            val data = McpJson.encodeToJsonElement(message).jsonObject
            val id = data["id"] as? JsonPrimitive
            val rb = Request.Builder().url(parsed)
                .header("Accept", "application/json, text/event-stream")
                .post(data.toString().toRequestBody(jsonMedia))
            applyCustomHeaders(rb, headers)
            if (!auth.isNullOrBlank()) rb.header("Authorization", auth)
            sessionId?.let { rb.header("Mcp-Session-Id", it) }
            version?.let { rb.header("MCP-Protocol-Version", it) }
            val call = clientFor(parsed).newCall(rb.build())
            // Protocol cancellation notifications are sent in a NonCancellable context.
            if (message is JSONRPCNotification && message.method == "notifications/cancelled") {
                call.timeout().timeout(1, TimeUnit.SECONDS)
            }
            activeCall = call
            try {
                check(!closed) { "MCP session closed" }
                val response = call.consumeResponse { resp ->
                    if (resp.code == 404 && sessionId != null && id != null) throw SessionExpired()
                    if (!resp.isSuccessful) throw IOException("MCP HTTP ${resp.code}")
                    if (id == null) return@consumeResponse null
                    val body = resp.body ?: error("Missing MCP response")
                    val reply = if (resp.header("Content-Type").orEmpty().startsWith("text/event-stream", true)) {
                        readMatchingSseJson(body.byteStream(), id, MAX_RESPONSE_BYTES)
                    } else {
                        val raw = body.byteStream().readNBytes(MAX_RESPONSE_BYTES + 1)
                        require(raw.size <= MAX_RESPONSE_BYTES) { "MCP response exceeded the byte limit" }
                        json.parseToJsonElement(raw.toString(Charsets.UTF_8)).jsonObject
                    }
                    require(reply["jsonrpc"] == JsonPrimitive("2.0") && reply["id"] == id) { "Mismatched MCP response" }
                    require(("result" in reply) xor ("error" in reply)) { "Invalid MCP response" }
                    sessionId = resp.header("Mcp-Session-Id") ?: sessionId
                    reply
                } ?: return
                val result = response["result"] as? JsonObject
                if (message is JSONRPCRequest && result != null) {
                    when (message.method) {
                        "initialize" -> version = result.getValue("protocolVersion").jsonPrimitive.content
                        "tools/list" -> {
                            lastPageBytes = result.toString().toByteArray().size
                            schemas = result.getValue("tools").jsonArray.associate { item ->
                                val obj = item.jsonObject
                                obj.getValue("name").jsonPrimitive.content to obj.getValue("inputSchema").jsonObject
                            }
                        }
                    }
                }
                _onMessage(McpJson.decodeFromJsonElement<JSONRPCMessage>(response))
            } finally {
                activeCall = null
            }
        }
    }

    /** Streams SSE lines bounded by [maxChars] and returns immediately upon receiving JSON-RPC `id == expectedId`. */
    internal fun readMatchingSseJson(stream: java.io.InputStream?, expectedId: JsonPrimitive, maxChars: Int): JsonObject {
        if (stream == null) error("Empty SSE response from MCP server")
        val reader = BufferedReader(InputStreamReader(stream, Charsets.UTF_8))
        val lineBuf = StringBuilder()
        val dataBuf = StringBuilder()
        var totalChars = 0

        fun readLineBounded(): String? {
            lineBuf.setLength(0)
            while (true) {
                val c = reader.read()
                if (c == -1) return if (lineBuf.isEmpty()) null else lineBuf.toString()
                totalChars++
                if (totalChars > maxChars) {
                    throw IOException("MCP SSE response exceeded size limit ($maxChars chars)")
                }
                if (c == '\n'.code) {
                    if (lineBuf.isNotEmpty() && lineBuf[lineBuf.length - 1] == '\r') {
                        lineBuf.setLength(lineBuf.length - 1)
                    }
                    return lineBuf.toString()
                }
                lineBuf.append(c.toChar())
            }
        }

        fun flush(): JsonObject? {
            if (dataBuf.isEmpty()) return null
            val candidate = dataBuf.toString().trim()
            dataBuf.setLength(0)
            if (candidate.isEmpty() || candidate == "[DONE]") return null
            val parsed: JsonElement = runCatching { json.parseToJsonElement(candidate) }.getOrNull() ?: return null
            val obj = parsed as? JsonObject ?: return null
            val idEl = obj["id"] as? JsonPrimitive ?: return null // Ignore notifications without `id`!
            return if (idEl == expectedId) obj else null
        }

        while (true) {
            val line = readLineBounded() ?: break
            if (line.isEmpty()) {
                flush()?.let { return it }
            } else if (line.startsWith("data:")) {
                if (dataBuf.isNotEmpty()) dataBuf.append('\n')
                dataBuf.append(line.substring(5).trimStart())
            }
        }
        flush()?.let { return it }
        error("MCP SSE stream ended without matching JSON-RPC response id=$expectedId")
    }

    companion object {
        private const val MAX_RESPONSE_BYTES = 512 * 1024
        private const val MAX_CATALOG_BYTES = 4 * 1024 * 1024
        private const val MAX_CATALOG_PAGES = 128
        private val RESERVED_HEADERS = setOf(
            "authorization", "host", "accept", "content-type", "content-length",
            "transfer-encoding", "mcp-session-id", "mcp-protocol-version",
        )
    }
}
