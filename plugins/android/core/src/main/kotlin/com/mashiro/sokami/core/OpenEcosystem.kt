package com.mashiro.sokami.core

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import okhttp3.ConnectionPool
import okhttp3.CookieJar
import okhttp3.Dns
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.BufferedReader
import java.io.File
import java.io.IOException
import java.io.InputStreamReader
import java.net.InetAddress
import java.net.Proxy
import java.security.MessageDigest
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

/**
 * Loads standard Markdown Skills (`<skill-dir>/SKILL.md` with YAML frontmatter `name` & `description`),
 * directly compatible with Sokami desktop `.agents/skills`.
 */
object MarkdownSkillLoader {
    private const val MAX_SKILL_BYTES = 128 * 1024

    fun loadFromDirectory(rootDir: File): List<SkillEntry> {
        if (!rootDir.exists() || !rootDir.isDirectory) return emptyList()
        val entries = mutableListOf<SkillEntry>()
        val children = rootDir.listFiles()?.sortedBy { it.name.lowercase() } ?: return emptyList()
        for (child in children) {
            val skillFile = when {
                child.isDirectory -> File(child, "SKILL.md")
                child.isFile && child.extension.equals("md", ignoreCase = true) -> child
                else -> continue
            }
            if (!skillFile.isFile || skillFile.length() > MAX_SKILL_BYTES) continue
            val text = runCatching { skillFile.readText(Charsets.UTF_8) }.getOrNull() ?: continue
            val parsed = parseSkillMarkdown(
                id = if (child.isDirectory) child.name else child.nameWithoutExtension,
                raw = text,
                sourcePath = skillFile.absolutePath,
            )
            entries.add(parsed)
        }
        return entries
    }

    fun parseSkillMarkdown(id: String, raw: String, sourcePath: String = ""): SkillEntry {
        val normalized = raw.replace("\r\n", "\n")
        var name = id
        var description = ""
        var enabled = true
        var body = normalized.trim()
        if (normalized.startsWith("---\n")) {
            val end = normalized.indexOf("\n---", startIndex = 4)
            if (end != -1) {
                val frontmatter = normalized.substring(4, end)
                body = normalized.substring(end + 4).trim()
                for (line in frontmatter.lineSequence()) {
                    val colon = line.indexOf(':')
                    if (colon <= 0) continue
                    val key = line.substring(0, colon).trim().lowercase()
                    val value = line.substring(colon + 1).trim().trim('"', '\'')
                    when (key) {
                        "name" -> if (value.isNotEmpty()) name = value
                        "description" -> description = value
                        "enabled" -> enabled = !value.equals("false", ignoreCase = true)
                    }
                }
            }
        }
        return SkillEntry(
            id = id,
            name = name,
            description = description,
            body = body,
            sourcePath = sourcePath,
            enabled = enabled,
        )
    }

    private fun shortSha256Hex(seed: String, len: Int): String =
        MessageDigest.getInstance("SHA-256")
            .digest(seed.toByteArray(Charsets.UTF_8))
            .joinToString("") { "%02x".format(it) }
            .take(len)

    fun saveSkill(
        rootDir: File,
        id: String,
        name: String,
        description: String,
        body: String,
        enabled: Boolean = true,
    ): SkillEntry {
        val rawCleanName = name.replace("\r", "").replace("\n", " ").trim()
        val rawSlug = id.lowercase()
            .replace(Regex("""[^a-z0-9_-]"""), "-")
            .replace(Regex("""-+"""), "-")
            .trim('-')
            .take(64)
        val isExactAsciiId = rawSlug.isNotEmpty() && rawSlug == id
        val baseId = rawSlug.ifEmpty {
            val seed = "${rawCleanName}\u0000${id}"
            "skill-${shortSha256Hex(seed, 8)}"
        }
        val cleanName = rawCleanName.ifEmpty { baseId }
        val safeId = if (isExactAsciiId) {
            baseId
        } else {
            var candidate = baseId
            var suffix = 2
            while (true) {
                val existingFile = File(File(rootDir, candidate), "SKILL.md")
                if (!existingFile.isFile) break
                val existing = runCatching {
                    parseSkillMarkdown(candidate, existingFile.readText(Charsets.UTF_8), existingFile.absolutePath)
                }.getOrNull()
                if (existing != null && existing.name == cleanName) break
                val tag = "-$suffix"
                candidate = "${baseId.take(64 - tag.length).trimEnd('-')}$tag"
                suffix++
                if (suffix > 100) {
                    val h = shortSha256Hex("$cleanName\u0000$id\u0000${System.nanoTime()}", 6)
                    candidate = "${baseId.take(64 - 7).trimEnd('-')}-$h"
                    break
                }
            }
            candidate
        }
        val cleanDesc = description.replace("\r", "").replace("\n", " ").trim()
        val cleanBody = body.replace("\r\n", "\n").replace('\r', '\n').trim()
        val dir = File(rootDir, safeId).apply { mkdirs() }
        val file = File(dir, "SKILL.md")
        val content = buildString {
            append("---\n")
            append("name: ").append(cleanName).append('\n')
            append("description: ").append(cleanDesc).append('\n')
            if (!enabled) append("enabled: false\n")
            append("---\n\n")
            append(cleanBody).append('\n')
        }
        file.writeText(content, Charsets.UTF_8)
        return SkillEntry(
            id = safeId,
            name = cleanName,
            description = cleanDesc,
            body = cleanBody,
            sourcePath = file.absolutePath,
            enabled = enabled,
        )
    }

    fun setSkillEnabled(rootDir: File, id: String, enabled: Boolean): SkillEntry? {
        val current = loadFromDirectory(rootDir).firstOrNull { it.id == id } ?: return null
        return saveSkill(rootDir, current.id, current.name, current.description, current.body, enabled = enabled)
    }

    fun deleteSkill(rootDir: File, id: String): Boolean {
        val safeId = id.replace(Regex("""[^a-zA-Z0-9_-]"""), "")
        if (safeId.isEmpty() || safeId != id) return false
        val dir = File(rootDir, safeId)
        return if (dir.isDirectory) dir.deleteRecursively() else File(rootDir, "$safeId.md").delete()
    }
}

/** Parsed entry from pasted MCP JSON configuration (`mcpServers` / `servers` / single object). */
data class ImportedMcpEntry(
    val name: String,
    val url: String,
    val authHeader: String? = null,
    val customHeaders: Map<String, String> = emptyMap(),
    val enabled: Boolean = true,
)

data class McpImportResult(
    val imported: List<ImportedMcpEntry>,
    val skippedStdio: List<String> = emptyList(),
    val skippedInvalid: List<String> = emptyList(),
)

/**
 * Parses standard Desktop / Claude / Cursor / Sokami `mcpServers` JSON snippets for one-paste import on Android.
 * Only remote Streamable HTTP/HTTPS servers (`url` or `serverUrl`) are imported; local stdio (`command`) entries
 * are reported in [McpImportResult.skippedStdio] so the UI can explain why they require Remote Desktop Host.
 */
object McpJsonImporter {
    private val json = Json { ignoreUnknownKeys = true; isLenient = true }

    fun parse(rawJson: String): Result<McpImportResult> = runCatching {
        val el = json.parseToJsonElement(rawJson.trim())
        val imported = mutableListOf<ImportedMcpEntry>()
        val skippedStdio = mutableListOf<String>()
        val skippedInvalid = mutableListOf<String>()

        fun parseSingle(defaultName: String, obj: JsonObject) {
            val name = (obj["name"] as? JsonPrimitive)?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }
                ?: defaultName.trim().ifEmpty { "MCP Server" }
            val url = (obj["url"] as? JsonPrimitive)?.contentOrNull?.trim()
                ?: (obj["serverUrl"] as? JsonPrimitive)?.contentOrNull?.trim()
                ?: (obj["httpUrl"] as? JsonPrimitive)?.contentOrNull?.trim()
            if (url.isNullOrBlank()) {
                val hasCommand = (obj["command"] as? JsonPrimitive)?.contentOrNull?.isNotBlank() == true
                if (hasCommand) skippedStdio.add(name) else skippedInvalid.add(name)
                return
            }
            if (!UrlSecurity.isValidEndpointUrl(url, fullUrl = true)) {
                skippedInvalid.add(name)
                return
            }
            var authHeader: String? = null
            val customHeaders = linkedMapOf<String, String>()
            (obj["headers"] as? JsonObject)?.forEach { (k, v) ->
                val hv = (v as? JsonPrimitive)?.contentOrNull?.trim() ?: return@forEach
                if (hv.isEmpty()) return@forEach
                if (k.equals("Authorization", ignoreCase = true)) {
                    authHeader = hv
                } else {
                    customHeaders[k.trim()] = hv
                }
            }
            if (authHeader == null) {
                val token = (obj["token"] as? JsonPrimitive)?.contentOrNull?.trim()
                    ?: (obj["apiKey"] as? JsonPrimitive)?.contentOrNull?.trim()
                if (!token.isNullOrEmpty()) {
                    authHeader = if (token.startsWith("Bearer ", ignoreCase = true)) token else "Bearer $token"
                }
            }
            val disabled = (obj["disabled"] as? JsonPrimitive)?.contentOrNull?.equals("true", ignoreCase = true) == true
            val enabledFlag = (obj["enabled"] as? JsonPrimitive)?.contentOrNull?.equals("false", ignoreCase = true) != true
            imported.add(
                ImportedMcpEntry(
                    name = name.take(64),
                    url = url,
                    authHeader = authHeader,
                    customHeaders = customHeaders,
                    enabled = !disabled && enabledFlag,
                ),
            )
        }

        when (el) {
            is JsonObject -> {
                val mapNode = (el["mcpServers"] as? JsonObject) ?: (el["servers"] as? JsonObject)
                if (mapNode != null) {
                    for ((key, value) in mapNode) {
                        val obj = value as? JsonObject ?: continue
                        parseSingle(key, obj)
                    }
                } else if (el.containsKey("url") || el.containsKey("serverUrl") || el.containsKey("httpUrl") || el.containsKey("command")) {
                    parseSingle("MCP Server", el)
                } else {
                    for ((key, value) in el) {
                        val obj = value as? JsonObject ?: continue
                        parseSingle(key, obj)
                    }
                }
            }
            is kotlinx.serialization.json.JsonArray -> {
                el.forEachIndexed { idx, item ->
                    val obj = item as? JsonObject ?: return@forEachIndexed
                    parseSingle("MCP ${idx + 1}", obj)
                }
            }
            else -> error("Expected JSON object or array")
        }
        McpImportResult(imported, skippedStdio, skippedInvalid)
    }
}

/**
 * Remote MCP (Streamable HTTP) JSON-RPC 2.0 client enabling Android `LocalAndroidBackend`
 * to share remote MCP tool servers with Sokami desktop without running local stdio binaries.
 * Caches `Mcp-Session-Id` per server endpoint and automatically re-initializes on expired sessions.
 */
class StreamableHttpMcpClient(
    baseClient: OkHttpClient,
    private val json: Json = Json { ignoreUnknownKeys = true },
    private val allowPrivateAddresses: Boolean = false,
    private val allowCleartextPublic: Boolean = false,
) {
    private val nextId = AtomicInteger(1)
    private val sessionCache = ConcurrentHashMap<String, String>()
    private val jsonMedia = "application/json; charset=utf-8".toMediaType()
    private val isBlockedAddr: (InetAddress) -> Boolean = { addr ->
        if (allowPrivateAddresses) UrlSecurity.isLinkLocalOrMetadata(addr)
        else UrlSecurity.isBlockedForPublicFetch(addr)
    }
    private val guardedClient: OkHttpClient = baseClient.newBuilder()
        .proxy(Proxy.NO_PROXY)
        .cookieJar(CookieJar.NO_COOKIES)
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

    private fun sessionCacheKey(server: McpServerConfig): String = "${server.id}|${server.url.trim()}"

    fun invalidateSession(serverId: String) {
        val prefix = "$serverId|"
        sessionCache.keys.removeIf { it.startsWith(prefix) }
    }

    private suspend fun ensureInitializedSession(
        server: McpServerConfig,
        authHeader: String?,
        forceFresh: Boolean = false,
    ): String? {
        val key = sessionCacheKey(server)
        if (!forceFresh) {
            sessionCache[key]?.let { return it }
        } else {
            sessionCache.remove(key)
        }
        val initResult = rpcCall(
            url = server.url,
            method = "initialize",
            params = buildJsonObject {
                put("protocolVersion", "2025-03-26")
                put("capabilities", buildJsonObject {})
                put(
                    "clientInfo",
                    buildJsonObject {
                        put("name", "sokami-android")
                        put("version", "0.2.0")
                    },
                )
            },
            authHeader = authHeader,
            customHeaders = server.customHeaders,
            sessionHeader = null,
        )
        sendInitializedNotification(server.url, authHeader, server.customHeaders, initResult.sessionId)
        val sid = initResult.sessionId
        if (!sid.isNullOrBlank()) {
            sessionCache[key] = sid
        }
        return sid
    }

    private class McpHttpStatusException(val statusCode: Int, message: String) : RuntimeException(message)

    suspend fun listTools(server: McpServerConfig, authHeader: String? = null): Result<List<McpToolSpec>> =
        withContext(Dispatchers.IO) {
            try {
                val sid = ensureInitializedSession(server, authHeader, forceFresh = true)
                val listResult = rpcCall(
                    url = server.url,
                    method = "tools/list",
                    params = buildJsonObject {},
                    authHeader = authHeader,
                    customHeaders = server.customHeaders,
                    sessionHeader = sid,
                )
                listResult.sessionId?.takeIf { it.isNotBlank() }?.let { sessionCache[sessionCacheKey(server)] = it }
                val toolsArr = listResult.result["tools"]?.jsonArray ?: return@withContext Result.success(emptyList())
                val tools = toolsArr.mapNotNull { el ->
                    val obj = el as? JsonObject ?: return@mapNotNull null
                    val name = (obj["name"] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotBlank() } ?: return@mapNotNull null
                    val desc = (obj["description"] as? JsonPrimitive)?.contentOrNull.orEmpty()
                    val schema = obj["inputSchema"] as? JsonObject ?: buildJsonObject { put("type", "object") }
                    McpToolSpec(
                        serverId = server.id,
                        serverName = server.name,
                        name = name,
                        description = desc,
                        inputSchema = schema,
                    )
                }
                Result.success(tools)
            } catch (ce: CancellationException) {
                throw ce
            } catch (e: Exception) {
                val secrets = expandAuthSecrets(authHeader, server.customHeaders)
                Result.failure(RuntimeException(SecretRedactor.redact(e.message ?: "MCP error", secrets)))
            }
        }

    suspend fun callTool(
        server: McpServerConfig,
        toolName: String,
        arguments: JsonObject,
        authHeader: String? = null,
    ): Result<String> = withContext(Dispatchers.IO) {
        try {
            val cachedSid = sessionCache[sessionCacheKey(server)]
            val sid = cachedSid ?: ensureInitializedSession(server, authHeader, forceFresh = false)
            val callRes = try {
                rpcCall(
                    url = server.url,
                    method = "tools/call",
                    params = buildJsonObject {
                        put("name", toolName)
                        put("arguments", arguments)
                    },
                    authHeader = authHeader,
                    customHeaders = server.customHeaders,
                    sessionHeader = sid,
                )
            } catch (e: McpHttpStatusException) {
                // Re-initialize once if a cached session expired on the server (HTTP 400/404 per MCP Streamable HTTP).
                if (cachedSid != null && (e.statusCode == 400 || e.statusCode == 404)) {
                    val freshSid = ensureInitializedSession(server, authHeader, forceFresh = true)
                    rpcCall(
                        url = server.url,
                        method = "tools/call",
                        params = buildJsonObject {
                            put("name", toolName)
                            put("arguments", arguments)
                        },
                        authHeader = authHeader,
                        customHeaders = server.customHeaders,
                        sessionHeader = freshSid,
                    )
                } else {
                    throw e
                }
            }
            callRes.sessionId?.takeIf { it.isNotBlank() }?.let { sessionCache[sessionCacheKey(server)] = it }
            val secrets = expandAuthSecrets(authHeader, server.customHeaders)
            val contentArr = callRes.result["content"]?.jsonArray
            val text = contentArr?.mapNotNull { part ->
                val p = part as? JsonObject ?: return@mapNotNull part.toString()
                if ((p["type"] as? JsonPrimitive)?.contentOrNull == "text") {
                    (p["text"] as? JsonPrimitive)?.contentOrNull
                } else {
                    p.toString()
                }
            }?.joinToString("\n") ?: callRes.result.toString()
            val safeText = SecretRedactor.redact(text, secrets)
            if ((callRes.result["isError"] as? JsonPrimitive)?.contentOrNull == "true") {
                return@withContext Result.failure(RuntimeException(safeText.ifBlank { "MCP tool returned error" }))
            }
            Result.success(safeText)
        } catch (ce: CancellationException) {
            throw ce
        } catch (e: Exception) {
            Result.failure(RuntimeException(SecretRedactor.redact(e.message ?: "MCP call failed", expandAuthSecrets(authHeader, server.customHeaders))))
        }
    }

    private data class RpcResponse(val result: JsonObject, val sessionId: String?)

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
            if (nameSafe && valSafe && !ck.equals("Authorization", ignoreCase = true)) {
                rb.header(ck, cv)
            }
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

    /** Sends MCP `notifications/initialized` per Streamable HTTP 2025-03-26 spec (best-effort; ignores 202/204/405). */
    private suspend fun sendInitializedNotification(
        url: String,
        authHeader: String?,
        customHeaders: Map<String, String>,
        sessionHeader: String?,
    ) {
        val parsed = runCatching { validateMcpUrl(url) }.getOrNull() ?: return
        val payload = buildJsonObject {
            put("jsonrpc", "2.0")
            put("method", "notifications/initialized")
        }.toString()
        val rb = Request.Builder()
            .url(parsed)
            .header("Accept", "application/json, text/event-stream")
            .header("Content-Type", "application/json")
            .post(payload.toRequestBody(jsonMedia))
        if (!authHeader.isNullOrBlank()) rb.header("Authorization", authHeader)
        applyCustomHeaders(rb, customHeaders)
        if (!sessionHeader.isNullOrBlank()) rb.header("Mcp-Session-Id", sessionHeader)
        val call = clientFor(parsed).newCall(rb.build())
        val cancelHandle = currentCoroutineContext()[Job]?.invokeOnCompletion { if (it != null) call.cancel() }
        try {
            runCatching { call.execute().use { /* 202/204 expected */ } }
        } finally {
            cancelHandle?.dispose()
        }
    }

    private suspend fun rpcCall(
        url: String,
        method: String,
        params: JsonObject,
        authHeader: String?,
        customHeaders: Map<String, String>,
        sessionHeader: String?,
    ): RpcResponse {
        val parsed = validateMcpUrl(url)
        val secrets = expandAuthSecrets(authHeader, customHeaders)
        val id = nextId.getAndIncrement()
        val payload = buildJsonObject {
            put("jsonrpc", "2.0")
            put("id", id)
            put("method", method)
            put("params", params)
        }.toString()

        val reqBuilder = Request.Builder()
            .url(parsed)
            .header("Accept", "application/json, text/event-stream")
            .header("Content-Type", "application/json")
            .post(payload.toRequestBody(jsonMedia))
        if (!authHeader.isNullOrBlank()) {
            reqBuilder.header("Authorization", authHeader)
        }
        applyCustomHeaders(reqBuilder, customHeaders)
        if (!sessionHeader.isNullOrBlank()) {
            reqBuilder.header("Mcp-Session-Id", sessionHeader)
        }
        val call = clientFor(parsed).newCall(reqBuilder.build())
        val cancelHandle = currentCoroutineContext()[Job]?.invokeOnCompletion { if (it != null) call.cancel() }
        try {
            call.execute().use { resp ->
                if (resp.code in 300..399) {
                    error("MCP redirects are blocked for credential safety (HTTP ${resp.code})")
                }
                if (!resp.isSuccessful) {
                    val rawErr = readBoundedUtf8(resp.body?.byteStream(), 4096)
                    throw McpHttpStatusException(
                        resp.code,
                        "MCP HTTP ${resp.code}: ${SecretRedactor.redact(rawErr, secrets).take(240)}",
                    )
                }
                val newSessionId = resp.header("Mcp-Session-Id") ?: sessionHeader
                val ctype = resp.header("Content-Type").orEmpty()
                val bodyJson = if (ctype.contains("text/event-stream", ignoreCase = true)) {
                    readMatchingSseJson(resp.body?.byteStream(), id, MAX_RESPONSE_BYTES)
                } else {
                    val raw = readBoundedUtf8(resp.body?.byteStream(), MAX_RESPONSE_BYTES)
                    json.parseToJsonElement(raw).jsonObject
                }
                bodyJson["error"]?.let { errEl ->
                    val msg = (errEl as? JsonObject)?.get("message")?.let { (it as? JsonPrimitive)?.contentOrNull } ?: errEl.toString()
                    error("MCP error: ${SecretRedactor.redact(msg, secrets)}")
                }
                val result = bodyJson["result"] as? JsonObject ?: buildJsonObject {}
                return RpcResponse(result = result, sessionId = newSessionId)
            }
        } finally {
            cancelHandle?.dispose()
        }
    }

    /** Streams SSE lines bounded by [maxChars] and returns immediately upon receiving JSON-RPC `id == expectedId`. */
    internal fun readMatchingSseJson(stream: java.io.InputStream?, expectedId: Int, maxChars: Int): JsonObject {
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
            val idVal = idEl.contentOrNull?.toIntOrNull()
            return if (idVal == expectedId) obj else null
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

    private fun readBoundedUtf8(stream: java.io.InputStream?, limit: Int): String {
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

    companion object {
        private const val MAX_RESPONSE_BYTES = 512 * 1024
    }
}
