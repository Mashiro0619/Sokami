package com.mashiro.sokami.localtools

import com.mashiro.sokami.core.RiskLevel
import com.mashiro.sokami.core.UrlSecurity
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import okhttp3.ConnectionPool
import okhttp3.CookieJar
import okhttp3.Dns
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.IOException
import java.net.InetAddress
import java.net.Proxy
import java.util.Locale
import java.util.concurrent.TimeUnit

/**
 * SSRF-hardened public `web_fetch` tool:
 * - Only `https:` and `http:` without embedded credentials.
 * - Blocks `localhost`, `.local`, `.internal`, `metadata.google.internal`.
 * - Explicitly validates IP literals (incl. octal/hex/short IPv4 & IPv6) BEFORE OkHttp runs,
 *   AND wraps `SocketFactory` to reject blocked targets inside `Socket.connect()` (closing the
 *   OkHttp 4.12 gap where `RouteSelector` skips `Dns.lookup()` for IP literals!).
 * - Forces `Proxy.NO_PROXY` and a dedicated zero-idle `ConnectionPool` to prevent proxy/pool bypass.
 * - Disables automatic redirects and manually re-validates every redirect hop (max 5).
 * - Enforces `callTimeout(30s)`, coroutine cancellation, 256 KiB cap, and linear HTML stripping.
 */
class SafeWebFetchTool(
    baseClient: OkHttpClient = OkHttpClient(),
    private val dnsResolver: (String) -> List<InetAddress> = { host -> InetAddress.getAllByName(host).toList() },
    private val maxBytes: Int = 256 * 1024,
    private val maxRedirects: Int = 5,
) : LocalTool {
    override val name = "web_fetch"
    override val description = "Fetch a public HTTP(S) web page or API response (SSRF-protected, max 256 KiB)."
    override val isReadOnly = true
    override val parametersSchema: JsonObject = buildJsonObject {
        put("type", "object")
        put(
            "properties",
            buildJsonObject {
                put("url", buildJsonObject { put("type", "string"); put("description", "Public http(s) URL") })
            },
        )
        put("required", buildJsonArray { add(JsonPrimitive("url")) })
    }

    private val guardedClient: OkHttpClient = baseClient.newBuilder()
        .proxy(Proxy.NO_PROXY)
        .cookieJar(CookieJar.NO_COOKIES)
        .connectionPool(ConnectionPool(0, 1, TimeUnit.SECONDS))
        .followRedirects(false)
        .followSslRedirects(false)
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(20, TimeUnit.SECONDS)
        .callTimeout(30, TimeUnit.SECONDS)
        .socketFactory(UrlSecurity.createGuardedSocketFactory(UrlSecurity::isBlockedForPublicFetch))
        .dns(
            object : Dns {
                override fun lookup(hostname: String): List<InetAddress> {
                    if (UrlSecurity.isBlockedHostname(hostname)) {
                        throw IOException("Blocked SSRF target hostname: $hostname")
                    }
                    val resolved = dnsResolver(hostname)
                    if (resolved.isEmpty()) throw IOException("DNS returned no addresses for $hostname")
                    for (addr in resolved) {
                        if (UrlSecurity.isBlockedForPublicFetch(addr)) {
                            throw IOException("Blocked SSRF target address for $hostname")
                        }
                    }
                    return resolved
                }
            },
        )
        .build()

    override fun describeApproval(arguments: JsonObject): ToolApprovalHint {
        val rawUrl = (arguments["url"] as? JsonPrimitive)?.contentOrNull.orEmpty()
        val host = rawUrl.substringBefore('#').toHttpUrlOrNull()?.host
        return ToolApprovalHint(
            summary = "Fetch $rawUrl",
            riskLevel = RiskLevel.MEDIUM,
            reason = "Outbound HTTP(S) request (requires approval to prevent data exfiltration)",
            domain = host,
            readOnly = true,
            requiresExplicitApproval = true,
        )
    }

    override suspend fun execute(arguments: JsonObject, ctx: ToolExecutionContext): ToolExecutionResult =
        withContext(Dispatchers.IO) {
            val startUrl = (arguments["url"] as? JsonPrimitive)?.contentOrNull?.trim().orEmpty()
            var current = validateAndParse(startUrl)
            var sawHttps = current.isHttps
            var hops = 0
            while (true) {
                val req = Request.Builder()
                    .url(current)
                    .header("User-Agent", "Sokami-Android/0.1.0")
                    .header("Accept", "text/plain, text/markdown, text/html, application/json;q=0.9")
                    .get()
                    .build()
                val call = guardedClient.newCall(req)
                val cancelHandle = currentCoroutineContext()[Job]?.invokeOnCompletion { if (it != null) call.cancel() }
                try {
                    call.execute().use { resp ->
                        if (resp.code in 300..399) {
                            val loc = resp.header("Location")
                                ?: return@withContext ToolExecutionResult("Redirect ${resp.code} without Location header", isError = true)
                            if (hops >= maxRedirects) {
                                return@withContext ToolExecutionResult("Too many redirects (>$maxRedirects)", isError = true)
                            }
                            val next = current.resolve(loc)
                                ?: return@withContext ToolExecutionResult("Invalid redirect URL: $loc", isError = true)
                            if (sawHttps && !next.isHttps) {
                                return@withContext ToolExecutionResult("Blocked insecure HTTPS -> HTTP redirect downgrade", isError = true)
                            }
                            current = validateAndParse(next.toString())
                            if (current.isHttps) sawHttps = true
                            hops++
                            return@use
                        }
                        val bodyStream = resp.body?.byteStream()
                            ?: return@withContext ToolExecutionResult("HTTP ${resp.code} (empty body)", isError = !resp.isSuccessful)
                        val buf = ByteArray(maxBytes + 1)
                        var off = 0
                        while (off < buf.size) {
                            val n = bodyStream.read(buf, off, buf.size - off)
                            if (n <= 0) break
                            off += n
                        }
                        val truncated = off > maxBytes
                        val len = minOf(off, maxBytes)
                        val rawText = String(buf, 0, len, Charsets.UTF_8)
                        val ctype = resp.header("Content-Type").orEmpty()
                        val cleaned = if (ctype.contains("text/html", ignoreCase = true)) {
                            htmlToReadableText(rawText)
                        } else {
                            rawText
                        }
                        val header = "URL: $current\nHTTP: ${resp.code}\nContent-Type: ${ctype.ifBlank { "unknown" }}\n\n"
                        return@withContext ToolExecutionResult(
                            text = header + cleaned.take(32_768),
                            isError = !resp.isSuccessful,
                            truncated = truncated || cleaned.length > 32_768,
                        )
                    }
                } finally {
                    cancelHandle?.dispose()
                }
            }
            @Suppress("UNREACHABLE_CODE")
            ToolExecutionResult("Unexpected fetch exit", isError = true)
        }

    fun validateAndParse(rawUrl: String): HttpUrl {
        val withoutFragment = rawUrl.trim().substringBefore('#')
        if (!UrlSecurity.isValidEndpointUrl(withoutFragment, fullUrl = true)) {
            throw IOException("Blocked SSRF / invalid URL (only http/https without credentials)")
        }
        val parsed = withoutFragment.toHttpUrlOrNull() ?: throw IOException("Blocked SSRF / malformed URL")
        if (parsed.username.isNotEmpty() || parsed.password.isNotEmpty()) {
            throw IOException("Blocked SSRF / embedded URL credentials are forbidden")
        }
        val host = parsed.host
        if (UrlSecurity.isBlockedHostname(host)) {
            throw IOException("Blocked SSRF target hostname: $host")
        }
        // OkHttp skips Dns.lookup() for IP literals (including canonicalized octal/hex/short IPv4 and IPv6)!
        if (UrlSecurity.looksLikeIpLiteral(host)) {
            val addrs = runCatching { InetAddress.getAllByName(host) }.getOrNull()
                ?: throw IOException("Blocked SSRF unparseable IP literal: $host")
            if (addrs.isEmpty() || addrs.any(UrlSecurity::isBlockedForPublicFetch)) {
                throw IOException("Blocked SSRF target IP address: $host")
            }
        }
        return parsed
    }

    companion object {
        private val blockBreakRegex = Regex("""</?(?:p|div|br|li|h[1-6]|tr)[^>]*>""", RegexOption.IGNORE_CASE)
        private val tagRegex = Regex("""<[^>]{0,1024}>""")
        private val wsRegex = Regex("""[ \t]{2,}""")
        private val nlRegex = Regex("""\n{3,}""")

        /** Linear-time removal of `<script>`, `<style>`, and `<noscript>` blocks (no regex backtracking). */
        private fun stripRawBlocks(html: String): String {
            val lower = html.lowercase(Locale.ROOT)
            val out = StringBuilder(html.length)
            var i = 0
            val tags = arrayOf("script", "style", "noscript")
            while (i < html.length) {
                val lt = lower.indexOf('<', i)
                if (lt == -1) {
                    out.append(html, i, html.length)
                    break
                }
                out.append(html, i, lt)
                var matchedTag: String? = null
                for (t in tags) {
                    if (lower.startsWith("<$t", lt)) {
                        val after = lt + 1 + t.length
                        if (after >= lower.length || lower[after].isWhitespace() || lower[after] == '>' || lower[after] == '/') {
                            matchedTag = t
                            break
                        }
                    }
                }
                if (matchedTag == null) {
                    out.append('<')
                    i = lt + 1
                } else {
                    val closeToken = "</$matchedTag"
                    val closeIdx = lower.indexOf(closeToken, lt + 1 + matchedTag.length)
                    if (closeIdx == -1) {
                        break // unclosed <script>/<style> drops remainder in O(N)
                    }
                    val closeEnd = lower.indexOf('>', closeIdx + closeToken.length)
                    out.append('\n')
                    i = if (closeEnd == -1) html.length else closeEnd + 1
                }
            }
            return out.toString()
        }

        fun htmlToReadableText(html: String): String {
            val noScripts = stripRawBlocks(html)
            val withBreaks = blockBreakRegex.replace(noScripts, "\n")
            val stripped = tagRegex.replace(withBreaks, " ")
            val decoded = stripped
                .replace("&amp;", "&")
                .replace("&lt;", "<")
                .replace("&gt;", ">")
                .replace("&quot;", "\"")
                .replace("&#39;", "'")
                .replace("&nbsp;", " ")
            return nlRegex.replace(wsRegex.replace(decoded, " "), "\n\n").trim()
        }
    }
}
