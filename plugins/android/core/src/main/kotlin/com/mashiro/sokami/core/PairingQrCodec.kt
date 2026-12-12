package com.mashiro.sokami.core

import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import java.net.URLDecoder
import java.net.URLEncoder

/** Decoded result from a Sokami Desktop Remote pairing QR (`sokami://pair?origin=...&code=...`) or clipboard bundle. */
data class PairingQrPayload(
    val origin: String,
    val code: String,
)

/**
 * Strict, fail-closed codec for Sokami Desktop <-> Android QR pairing links and two-line clipboard bundles.
 * Rejects embedded URL credentials, query/fragment injection, non-http(s) schemes, and non-Crockford-Base32 codes.
 */
object PairingQrCodec {
    private val CROCKFORD_CODE_RE = Regex("^[0-9A-HJKMNP-TV-Z]{8}$")

    fun formatCode(raw: String): String {
        val clean = normalizeCode(raw)
        return if (clean.length == 8) "${clean.substring(0, 4)}-${clean.substring(4)}" else clean
    }

    fun normalizeCode(raw: String): String =
        raw.trim().uppercase().replace("-", "").replace(" ", "")

    fun isValidCode(raw: String): Boolean = CROCKFORD_CODE_RE.matches(normalizeCode(raw))

    fun normalizeOrigin(raw: String): String? {
        val trimmed = raw.trim().trimEnd('/')
        val url = trimmed.toHttpUrlOrNull() ?: return null
        if (url.scheme != "http" && url.scheme != "https") return null
        if (url.username.isNotEmpty() || url.password.isNotEmpty()) return null
        if (url.encodedQuery != null || url.fragment != null) return null
        if (url.encodedPath != "/" && url.encodedPath.isNotEmpty()) return null
        val isDefaultPort = (url.scheme == "http" && url.port == 80) || (url.scheme == "https" && url.port == 443)
        val hostPart = if (url.host.contains(':') && !url.host.startsWith('[')) "[${url.host}]" else url.host
        return if (isDefaultPort) "${url.scheme}://$hostPart" else "${url.scheme}://$hostPart:${url.port}"
    }

    fun encode(origin: String, code: String): String {
        val cleanOrigin = normalizeOrigin(origin) ?: throw IllegalArgumentException("Invalid pairing origin")
        val cleanCode = normalizeCode(code)
        require(CROCKFORD_CODE_RE.matches(cleanCode)) { "Invalid pairing code" }
        val encodedOrigin = URLEncoder.encode(cleanOrigin, Charsets.UTF_8.name())
        val encodedCode = URLEncoder.encode(formatCode(cleanCode), Charsets.UTF_8.name())
        return "sokami://pair?origin=$encodedOrigin&code=$encodedCode"
    }

    fun parse(raw: String): Result<PairingQrPayload> = runCatching {
        val text = raw.trim()
        require(text.isNotEmpty()) { "Empty QR payload" }
        if (text.startsWith("sokami://pair", ignoreCase = true)) {
            val qIdx = text.indexOf('?')
            require(qIdx > 0 && qIdx < text.lastIndex) { "Missing pairing query parameters" }
            val params = parseQuery(text.substring(qIdx + 1))
            val rawOrigin = params["origin"] ?: throw IllegalArgumentException("Missing origin parameter")
            val rawCode = params["code"] ?: throw IllegalArgumentException("Missing code parameter")
            val origin = normalizeOrigin(rawOrigin) ?: throw IllegalArgumentException("Invalid pairing origin URL")
            val code = normalizeCode(rawCode)
            require(CROCKFORD_CODE_RE.matches(code)) { "Invalid pairing code" }
            return@runCatching PairingQrPayload(origin = origin, code = formatCode(code))
        }
        // Fallback: Desktop "Copy address + code" clipboard bundle (two lines or whitespace-separated URL + code).
        parseClipboardBundle(text)
            ?: throw IllegalArgumentException("Unsupported pairing format")
    }

    /** Extracts `(origin, code)` from Desktop's multi-line clipboard bundle (e.g. `URL\nXXXX-XXXX`). */
    fun parseClipboardBundle(raw: String): PairingQrPayload? {
        val tokens = raw.trim().split(Regex("[\\r\\n\\s]+")).map { it.trim() }.filter { it.isNotEmpty() }
        var foundOrigin: String? = null
        var foundCode: String? = null
        for (token in tokens) {
            if (foundOrigin == null && (token.startsWith("http://", ignoreCase = true) || token.startsWith("https://", ignoreCase = true))) {
                foundOrigin = normalizeOrigin(token)
            } else if (foundCode == null && isValidCode(token)) {
                foundCode = formatCode(token)
            }
        }
        val origin = foundOrigin ?: return null
        val code = foundCode ?: return null
        return PairingQrPayload(origin = origin, code = code)
    }

    private fun parseQuery(query: String): Map<String, String> {
        val out = linkedMapOf<String, String>()
        for (pair in query.split('&')) {
            if (pair.isEmpty()) continue
            val eq = pair.indexOf('=')
            val key = if (eq >= 0) pair.substring(0, eq) else pair
            val value = if (eq >= 0) pair.substring(eq + 1) else ""
            val dk = URLDecoder.decode(key, Charsets.UTF_8.name())
            val dv = URLDecoder.decode(value, Charsets.UTF_8.name())
            if (dk.isNotEmpty()) out[dk] = dv
        }
        return out
    }
}
