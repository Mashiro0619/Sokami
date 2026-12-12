package com.mashiro.sokami.core

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import java.io.File
import java.security.MessageDigest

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
