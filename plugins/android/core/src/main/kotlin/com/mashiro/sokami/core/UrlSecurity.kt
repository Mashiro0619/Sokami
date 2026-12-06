package com.mashiro.sokami.core

import java.io.IOException
import java.net.Inet4Address
import java.net.Inet6Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.net.SocketAddress
import java.net.URI
import java.util.Locale
import javax.net.SocketFactory

/** Validation and SSRF protection aligned with desktop `@sokami/host-models` and `@sokami/host-remote`. */
object UrlSecurity {
    const val MAX_URL_LENGTH = 2048
    val BEARER_TOKEN_REGEX = Regex("""^skm_[A-Za-z0-9_-]{43}$""")
    private val CROCKFORD_PAIR_REGEX = Regex("""^[0-9A-HJKMNP-TV-Z]{8}$""")
    private val PAIR_SEP_REGEX = Regex("""[\s\u00A0-]+""")
    private val STRICT_IPV4_REGEX = Regex("""^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$""")
    private val NUMERIC_HOST_REGEX = Regex("""^(?:0[xX][0-9a-fA-F]+|\d+)(?:\.(?:0[xX][0-9a-fA-F]+|\d+)){0,3}$""")
    private val IPV6_CHARS_REGEX = Regex("""^[0-9a-fA-F:.]+$""")

    /** Normalizes a user-supplied Sokami Host URL into canonical `http(s)://host[:port]`. */
    fun normalizeServerOrigin(raw: String): String? {
        val trimmed = raw.trim()
        if (trimmed.isEmpty() || trimmed.length > MAX_URL_LENGTH) return null
        if (trimmed.contains('#') || trimmed.contains('?')) return null
        val uri = runCatching { URI(trimmed) }.getOrNull() ?: return null
        val scheme = uri.scheme?.lowercase(Locale.ROOT) ?: return null
        if (scheme != "http" && scheme != "https") return null
        if (!uri.rawUserInfo.isNullOrEmpty() || uri.rawAuthority?.contains('@') == true) return null
        val host = uri.host?.takeIf { it.isNotBlank() } ?: return null
        val port = uri.port
        if (port < -1 || port == 0 || port > 65535) return null
        val formattedHost = if (host.contains(':') && !host.startsWith('[')) "[$host]" else host.lowercase(Locale.ROOT)
        val defaultPort = if (scheme == "https") 443 else 80
        return if (port == -1 || port == defaultPort) {
            "$scheme://$formattedHost"
        } else {
            "$scheme://$formattedHost:$port"
        }
    }

    fun toWebSocketUrl(origin: String): String {
        val wsScheme = if (origin.startsWith("https://", ignoreCase = true)) "wss://" else "ws://"
        val rest = origin.substringAfter("://").trimEnd('/')
        return "$wsScheme$rest/ws"
    }

    /** Validates and strips whitespace/hyphens from an 8-character Crockford Base32 pairing code. */
    fun normalizePairingCode(raw: String): String? {
        val cleaned = PAIR_SEP_REGEX.replace(raw.uppercase(Locale.ROOT), "")
        return if (CROCKFORD_PAIR_REGEX.matches(cleaned)) cleaned else null
    }

    fun isValidBearerToken(token: String): Boolean = BEARER_TOKEN_REGEX.matches(token)

    /** Validates a model provider or model endpoint URL (no credentials, no fragment; query requires `fullUrl`). */
    fun isValidEndpointUrl(raw: String, fullUrl: Boolean): Boolean {
        val trimmed = raw.trim()
        if (trimmed.isEmpty() || trimmed.length > MAX_URL_LENGTH) return false
        if (trimmed.contains('#')) return false
        if (!fullUrl && trimmed.contains('?')) return false
        val uri = runCatching { URI(trimmed) }.getOrNull() ?: return false
        val scheme = uri.scheme?.lowercase(Locale.ROOT) ?: return false
        if (scheme != "http" && scheme != "https") return false
        if (!uri.rawUserInfo.isNullOrEmpty() || uri.rawAuthority?.contains('@') == true) return false
        return !uri.host.isNullOrBlank()
    }

    /** Resolves effective `(protocol, baseUrl, fullUrl)` matching desktop `endpoint.ts`. */
    fun resolveEffectiveEndpoint(
        provider: ModelProviderConfig,
        model: ModelConfig,
    ): Triple<ModelProtocol, String, Boolean> {
        val protocol = model.protocol ?: provider.protocol
        if (model.baseUrl != null) {
            return Triple(protocol, model.baseUrl.trim(), model.fullUrl)
        }
        if (provider.fullUrl) {
            return Triple(protocol, provider.baseUrl.trim(), true)
        }
        if (protocol == provider.protocol) {
            return Triple(protocol, provider.baseUrl.trim(), false)
        }
        val root = provider.baseUrl.trim()
            .trimEnd('/')
            .replace(Regex("""/(?:v1beta|v1)$""", RegexOption.IGNORE_CASE), "")
        val normalized = when (protocol) {
            ModelProtocol.ANTHROPIC_MESSAGES -> root
            ModelProtocol.GOOGLE_GENERATIVE_AI -> "$root/v1beta"
            ModelProtocol.OPENAI_COMPLETIONS, ModelProtocol.OPENAI_RESPONSES -> "$root/v1"
        }
        return Triple(protocol, normalized, false)
    }

    /** Safe scheme filter for clickable Markdown links and `open_url` (rejects userinfo phishing URLs). */
    fun isSafeExternalUrl(raw: String, allowMailto: Boolean = true): Boolean {
        val trimmed = raw.trim()
        if (trimmed.isEmpty() || trimmed.length > MAX_URL_LENGTH) return false
        if (trimmed.any { it.code < 0x20 || it.code == 0x7F }) return false
        val uri = runCatching { URI(trimmed) }.getOrNull() ?: return false
        val scheme = uri.scheme?.lowercase(Locale.ROOT) ?: return false
        return when (scheme) {
            "https", "http" -> !uri.host.isNullOrBlank() && uri.rawUserInfo.isNullOrEmpty() && uri.rawAuthority?.contains('@') != true
            "mailto" -> allowMailto && !uri.schemeSpecificPart.isNullOrBlank()
            else -> false
        }
    }

    /**
     * Returns true when `origin` is plaintext `http://` targeting a non-loopback, non-LAN, non-Tailscale host.
     * Guaranteed synchronous without performing DNS lookups on the UI thread!
     */
    fun isPublicCleartextHttp(origin: String): Boolean {
        val norm = normalizeServerOrigin(origin) ?: return false
        if (!norm.startsWith("http://")) return false
        val uri = runCatching { URI(norm) }.getOrNull() ?: return false
        val host = uri.host?.trim('[', ']')?.lowercase(Locale.ROOT) ?: return false
        if (host == "localhost" || host.endsWith(".local") || host.endsWith(".ts.net")) return false
        val literal = parseStrictIpLiteralNoDns(host) ?: return true
        return !isPrivateOrLocalOrTailscale(literal)
    }

    /**
     * Returns true when `raw` is a plaintext `http://` URL (including paths/queries) targeting a public host
     * (non-loopback, non-LAN, non-Tailscale). Guaranteed synchronous with zero DNS lookups.
     */
    fun isPublicCleartextEndpoint(raw: String): Boolean {
        val trimmed = raw.trim()
        val uri = runCatching { URI(trimmed) }.getOrNull() ?: return false
        if (!uri.scheme.equals("http", ignoreCase = true)) return false
        val host = uri.host?.trim('[', ']')?.lowercase(Locale.ROOT) ?: return false
        if (host == "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".ts.net")) {
            return false
        }
        val literal = parseStrictIpLiteralNoDns(host) ?: return true
        return !isPrivateOrLocalOrTailscale(literal)
    }

    /**
     * IO-thread DNS-aware variant of [isPublicCleartextEndpoint]: if an `http://` URL uses a hostname
     * (e.g. a LAN Ollama host or `MockWebServer` canonical hostname on Windows), resolves it and allows
     * it only when every returned address is a private, loopback, or Tailscale non-metadata address.
     * Never call on the Android main thread.
     */
    fun isPublicCleartextEndpointResolving(raw: String): Boolean {
        if (!isPublicCleartextEndpoint(raw)) return false
        val uri = runCatching { URI(raw.trim()) }.getOrNull() ?: return true
        val host = uri.host?.trim('[', ']')?.lowercase(Locale.ROOT) ?: return true
        if (looksLikeIpLiteral(host)) return true
        val addrs = runCatching { InetAddress.getAllByName(host) }.getOrNull() ?: return true
        return addrs.isEmpty() || addrs.any { !isPrivateOrLocalOrTailscale(it) }
    }

    /** Returns true if `host` is a cloud metadata / link-local IP that should NEVER be dialed automatically. */
    fun isLinkLocalOrMetadata(address: InetAddress): Boolean {
        if (address.isLinkLocalAddress) return true
        val bytes = address.address
        if (address is Inet4Address && bytes.size == 4) {
            return isIpv4MetadataBytes(bytes, 0)
        }
        if (address is Inet6Address && bytes.size == 16) {
            val b0 = bytes[0].toInt() and 0xFF
            val b1 = bytes[1].toInt() and 0xFF
            val b2 = bytes[2].toInt() and 0xFF
            val b3 = bytes[3].toInt() and 0xFF
            if (b0 == 0xFE && (b1 and 0xC0) == 0x80) return true
            // AWS IPv6 IMDS endpoint fd00:ec2::254
            if (b0 == 0xFD && b1 == 0x00 && b2 == 0x0E && b3 == 0xC2 &&
                (4 until 14).all { bytes[it].toInt() == 0 } &&
                (bytes[14].toInt() and 0xFF) == 0x02 &&
                (bytes[15].toInt() and 0xFF) == 0x54
            ) {
                return true
            }
            val isMapped = (0 until 10).all { bytes[it].toInt() == 0 } &&
                bytes[10] == 0xFF.toByte() && bytes[11] == 0xFF.toByte()
            if (isMapped) {
                return isIpv4MetadataBytes(bytes, 12)
            }
        }
        return false
    }

    private fun isIpv4MetadataBytes(b: ByteArray, offset: Int): Boolean {
        val o0 = b[offset].toInt() and 0xFF
        val o1 = b[offset + 1].toInt() and 0xFF
        val o2 = b[offset + 2].toInt() and 0xFF
        val o3 = b[offset + 3].toInt() and 0xFF
        return (o0 == 169 && o1 == 254) || // AWS / GCP / Azure / link-local IMDS
            (o0 == 100 && o1 == 100 && o2 == 100 && o3 == 200) || // Alibaba Cloud metadata
            (o0 == 168 && o1 == 63 && o2 == 129 && o3 == 16) // Azure WireServer
    }

    /**
     * Strict SSRF check for public `web_fetch` calls: blocks loopback, RFC1918 private,
     * CGNAT/Tailscale (`100.64.0.0/10`), link-local / cloud metadata (`169.254.0.0/16`),
     * `0.0.0.0/8`, `192.88.99.0/24`, benchmark `198.18.0.0/15`, multicast, reserved,
     * IPv6 ULA (`fc00::/7`), link-local (`fe80::/10`), loopback (`::1`), discard (`100::/64`),
     * Teredo (`2001::/32`), NAT64 (`64:ff9b::/96` & `64:ff9b:1::/48`), 6to4 (`2002::/16`),
     * IPv4-mapped (`::ffff:x.x.x.x`), and IPv4-translated (`::ffff:0:x.x.x.x`).
     */
    fun isBlockedForPublicFetch(address: InetAddress): Boolean {
        if (address.isAnyLocalAddress ||
            address.isLoopbackAddress ||
            address.isLinkLocalAddress ||
            address.isSiteLocalAddress ||
            address.isMulticastAddress
        ) {
            return true
        }
        val bytes = address.address
        if (address is Inet4Address && bytes.size == 4) {
            return isBlockedIpv4Bytes(bytes)
        }
        if (address is Inet6Address && bytes.size == 16) {
            val isMapped = (0 until 10).all { bytes[it].toInt() == 0 } &&
                bytes[10] == 0xFF.toByte() && bytes[11] == 0xFF.toByte()
            val isTranslated = (0 until 8).all { bytes[it].toInt() == 0 } &&
                bytes[8] == 0xFF.toByte() && bytes[9] == 0xFF.toByte() &&
                bytes[10].toInt() == 0 && bytes[11].toInt() == 0
            val isCompat = (0 until 12).all { bytes[it].toInt() == 0 } &&
                !(bytes[12].toInt() == 0 && bytes[13].toInt() == 0 && bytes[14].toInt() == 0 && (bytes[15].toInt() and 0xFF) <= 1)
            if (isMapped || isTranslated || isCompat) {
                return isBlockedIpv4Bytes(bytes.copyOfRange(12, 16))
            }
            val b0 = bytes[0].toInt() and 0xFF
            val b1 = bytes[1].toInt() and 0xFF
            val b2 = bytes[2].toInt() and 0xFF
            val b3 = bytes[3].toInt() and 0xFF
            // NAT64 well-known prefix 64:ff9b::/96
            if (b0 == 0x00 && b1 == 0x64 && b2 == 0xFF && b3 == 0x9B && (4 until 12).all { bytes[it].toInt() == 0 }) {
                return isBlockedIpv4Bytes(bytes.copyOfRange(12, 16))
            }
            // NAT64 local-use 64:ff9b:1::/48
            if (b0 == 0x00 && b1 == 0x64 && b2 == 0xFF && b3 == 0x9B &&
                bytes[4].toInt() == 0 && bytes[5].toInt() == 1
            ) {
                return true
            }
            // Discard prefix 100::/64
            if (b0 == 0x01 && b1 == 0x00 && (2 until 8).all { bytes[it].toInt() == 0 }) return true
            // ULA fc00::/7 (includes Tailscale fd7a:115c:a1e0::/48)
            if ((b0 and 0xFE) == 0xFC) return true
            // Link-local fe80::/10
            if (b0 == 0xFE && (b1 and 0xC0) == 0x80) return true
            // Deprecated site-local fec0::/10
            if (b0 == 0xFE && (b1 and 0xC0) == 0xC0) return true
            // Teredo 2001:0000::/32
            if (b0 == 0x20 && b1 == 0x01 && b2 == 0x00 && b3 == 0x00) return true
            // Documentation 2001:db8::/32
            if (b0 == 0x20 && b1 == 0x01 && b2 == 0x0D && b3 == 0xB8) return true
            // 6to4 2002::/16 — block embedded private IPv4
            if (b0 == 0x20 && b1 == 0x02) {
                return isBlockedIpv4Bytes(bytes.copyOfRange(2, 6))
            }
            return false
        }
        return true
    }

    fun isBlockedHostname(host: String): Boolean {
        val lower = host.trim().trim('[', ']').trimEnd('.').lowercase(Locale.ROOT)
        if (lower.isEmpty()) return true
        return lower == "localhost" ||
            lower.endsWith(".localhost") ||
            lower.endsWith(".local") ||
            lower.endsWith(".internal") ||
            lower == "metadata.google.internal"
    }

    /** Returns true if `host` looks like any numeric IPv4 (incl. octal/hex/integer/short) or IPv6 literal. */
    fun looksLikeIpLiteral(host: String): Boolean {
        val clean = host.trim().trim('[', ']')
        if (clean.isEmpty()) return false
        return clean.contains(':') || NUMERIC_HOST_REGEX.matches(clean)
    }

    /** Parses a strict dotted-decimal IPv4 (`0..255` each) or IPv6 literal without invoking DNS. */
    fun parseStrictIpLiteralNoDns(host: String): InetAddress? {
        val raw = host.trim().trim('[', ']').substringBefore('%')
        val m = STRICT_IPV4_REGEX.matchEntire(raw)
        if (m != null) {
            val octets = ByteArray(4)
            for (i in 0 until 4) {
                val part = m.groupValues[i + 1]
                if (part.length > 1 && part.startsWith('0')) return null // reject ambiguous octal on UI thread
                val v = part.toIntOrNull() ?: return null
                if (v !in 0..255) return null
                octets[i] = v.toByte()
            }
            return runCatching { InetAddress.getByAddress(octets) }.getOrNull()
        }
        if (!raw.contains(':') || !IPV6_CHARS_REGEX.matches(raw)) return null
        val doubleColonCount = raw.split("::").size - 1
        if (doubleColonCount > 1) return null
        val groups = raw.split(':').filter { it.isNotEmpty() }
        if (groups.size > 8) return null
        return runCatching {
            val addr = InetAddress.getByName("[$raw]")
            if (addr is Inet6Address || addr is Inet4Address) addr else null
        }.getOrNull()
    }

    /**
     * Defense-in-depth [SocketFactory] rejecting blocked target IP addresses right inside `Socket.connect()`.
     * Closes the OkHttp 4.12 gap where `RouteSelector` skips `Dns.lookup()` for all IP literals!
     */
    fun createGuardedSocketFactory(isBlocked: (InetAddress) -> Boolean): SocketFactory {
        val delegate = SocketFactory.getDefault()
        fun check(addr: InetAddress?) {
            if (addr == null || isBlocked(addr)) {
                throw IOException("Blocked SSRF target address")
            }
        }
        return object : SocketFactory() {
            override fun createSocket(): Socket = object : Socket() {
                override fun connect(endpoint: SocketAddress?) {
                    val isa = endpoint as? InetSocketAddress
                    check(isa?.address)
                    super.connect(endpoint)
                }

                override fun connect(endpoint: SocketAddress?, timeout: Int) {
                    val isa = endpoint as? InetSocketAddress
                    check(isa?.address)
                    super.connect(endpoint, timeout)
                }
            }

            override fun createSocket(host: String?, port: Int): Socket {
                val resolved = InetAddress.getByName(host)
                check(resolved)
                return delegate.createSocket(resolved, port)
            }

            override fun createSocket(host: String?, port: Int, localHost: InetAddress?, localPort: Int): Socket {
                val resolved = InetAddress.getByName(host)
                check(resolved)
                return delegate.createSocket(resolved, port, localHost, localPort)
            }

            override fun createSocket(host: InetAddress?, port: Int): Socket {
                check(host)
                return delegate.createSocket(host, port)
            }

            override fun createSocket(address: InetAddress?, port: Int, localAddress: InetAddress?, localPort: Int): Socket {
                check(address)
                return delegate.createSocket(address, port, localAddress, localPort)
            }
        }
    }

    private fun isBlockedIpv4Bytes(b: ByteArray): Boolean {
        val o0 = b[0].toInt() and 0xFF
        val o1 = b[1].toInt() and 0xFF
        val o2 = b[2].toInt() and 0xFF
        return when {
            o0 == 0 -> true // 0.0.0.0/8
            o0 == 10 -> true // 10.0.0.0/8
            o0 == 100 && o1 in 64..127 -> true // 100.64.0.0/10 (CGNAT / Tailscale)
            o0 == 127 -> true // 127.0.0.0/8 loopback
            o0 == 168 && o1 == 63 && o2 == 129 && (b[3].toInt() and 0xFF) == 16 -> true // Azure WireServer
            o0 == 169 && o1 == 254 -> true // 169.254.0.0/16 link-local / cloud metadata
            o0 == 172 && o1 in 16..31 -> true // 172.16.0.0/12
            o0 == 192 && o1 == 0 && o2 == 0 -> true // 192.0.0.0/24 IETF
            o0 == 192 && o1 == 0 && o2 == 2 -> true // TEST-NET-1
            o0 == 192 && o1 == 88 && o2 == 99 -> true // 192.88.99.0/24 6to4 relay
            o0 == 192 && o1 == 168 -> true // 192.168.0.0/16
            o0 == 198 && (o1 == 18 || o1 == 19) -> true // 198.18.0.0/15 benchmark
            o0 == 198 && o1 == 51 && o2 == 100 -> true // TEST-NET-2
            o0 == 203 && o1 == 0 && o2 == 113 -> true // TEST-NET-3
            o0 >= 224 -> true // multicast + reserved + broadcast
            else -> false
        }
    }

    fun isPrivateOrLocalOrTailscale(address: InetAddress): Boolean =
        isBlockedForPublicFetch(address) &&
            !address.isMulticastAddress &&
            !address.isAnyLocalAddress &&
            !isLinkLocalOrMetadata(address)
}
