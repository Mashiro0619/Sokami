package com.mashiro.sokami.core

/** Strips bearer tokens, API keys, PEM blocks, JSON-quoted credentials, and URL credentials from text. */
object SecretRedactor {
    private const val REDACTED = "[REDACTED]"

    private val pemRegex = Regex("""-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----""")
    private val skmRegex = Regex("""\bskm_[A-Za-z0-9_-]{16,}\b""")
    private val skRegex = Regex("""\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}\b""")
    private val geminiKeyRegex = Regex("""\bAIza[0-9A-Za-z_-]{35}\b""")
    private val bearerProtoRegex = Regex("""\bbearer\.[A-Za-z0-9._-]{12,}\b""", RegexOption.IGNORE_CASE)
    private val authHeaderRegex = Regex(
        """("?Authorization"?\s*:\s*"?(?:Bearer|Basic|Token|ApiKey)\s+)[^\s,;"']+""",
        RegexOption.IGNORE_CASE,
    )
    private val namedSecretRegex = Regex(
        """("?(?:x-api-key|x-goog-api-key|api[_-]?key|access[_-]?token|sec-websocket-protocol)"?\s*[:=]\s*["']?)[^\s,;"']+""",
        RegexOption.IGNORE_CASE,
    )
    private val urlUserInfoRegex = Regex("""((?:https?|wss?)://)[^/\s@:]+:[^/\s@]+@""", RegexOption.IGNORE_CASE)

    fun redact(text: String, extraSecrets: Collection<String> = emptyList()): String {
        if (text.isEmpty()) return text
        var out = text
        for (secret in extraSecrets) {
            val trimmed = secret.trim()
            if (trimmed.length >= 6) {
                out = out.replace(trimmed, REDACTED)
            }
        }
        out = pemRegex.replace(out, REDACTED)
        out = skmRegex.replace(out, REDACTED)
        out = skRegex.replace(out, REDACTED)
        out = geminiKeyRegex.replace(out, REDACTED)
        out = bearerProtoRegex.replace(out, "bearer.$REDACTED")
        out = authHeaderRegex.replace(out) { "${it.groupValues[1]}$REDACTED" }
        out = namedSecretRegex.replace(out) { "${it.groupValues[1]}$REDACTED" }
        out = urlUserInfoRegex.replace(out) { "${it.groupValues[1]}$REDACTED@" }
        return out
    }
}
