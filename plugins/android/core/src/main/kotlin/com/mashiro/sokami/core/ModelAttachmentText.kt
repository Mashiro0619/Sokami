package com.mashiro.sokami.core

import java.util.Base64

const val MODEL_ATTACHMENT_TEXT_BYTES = 64 * 1024

/** Exactly the UTF-8 prefix the local model will receive. Null means metadata only. */
data class AttachmentText(val text: String, val bytes: Int, val truncated: Boolean)

fun ChatAttachment.modelText(): AttachmentText? {
    if (base64Data.isBlank() || !isTextAttachmentMime(mimeType, filename)) return null
    // Decode only the leading Base64 quartets needed to decide truncation, including a lookahead byte.
    val maxChars = ((MODEL_ATTACHMENT_TEXT_BYTES + 3) / 3) * 4
    val raw = try {
        Base64.getDecoder().decode(base64Data.take(maxChars))
    } catch (_: IllegalArgumentException) {
        return null
    }
    if (raw.isEmpty() || (0 until minOf(raw.size, 8192)).any { raw[it] == 0.toByte() }) return null
    val truncated = raw.size > MODEL_ATTACHMENT_TEXT_BYTES
    var end = minOf(raw.size, MODEL_ATTACHMENT_TEXT_BYTES)
    if (truncated) while (end > 0 && (raw[end].toInt() and 0xc0) == 0x80) end--
    return AttachmentText(String(raw, 0, end, Charsets.UTF_8), end, truncated)
}

fun isTextAttachmentMime(mimeType: String, filename: String): Boolean {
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
