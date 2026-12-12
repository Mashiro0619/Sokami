package com.mashiro.sokami.localtools

import android.content.Context
import android.net.Uri
import androidx.documentfile.provider.DocumentFile
import com.mashiro.sokami.core.CapabilityId
import com.mashiro.sokami.core.FileOpBatch
import com.mashiro.sokami.core.FileOpRecord
import com.mashiro.sokami.core.RiskLevel
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.io.File
import java.nio.file.Files
import java.util.Locale
import java.util.UUID

data class MoveSpec(
    val source: String,
    val target: String,
)

data class UndoReport(
    val restoredCount: Int,
    val skipped: List<String>,
)

/**
 * Pure JVM-testable file organizer operating strictly inside a confined workspace root.
 * - Rejects `..`, absolute paths, NUL bytes, symlinks escaping root, and overwrite collisions.
 * - Records every batch move and trash action into an undoable [FileOpBatch] ledger (`source -> target`).
 * - Never hard-deletes user files: moves to `.sokami-trash/<timestamp>_<name>`.
 */
class WorkspaceFileEngine(
    val rootDir: File,
) {
    private val lock = Any()

    init {
        if (!rootDir.exists()) rootDir.mkdirs()
    }

    private val canonicalRoot: File get() = rootDir.canonicalFile

    fun resolveConfined(relativePath: String, allowRoot: Boolean = false, allowTrash: Boolean = false): File {
        val raw = relativePath.trim().replace('\\', '/')
        if (raw.contains('\u0000')) throw IllegalArgumentException("Path contains NUL byte")
        if (raw.startsWith('/') || raw.matches(Regex("""^[A-Za-z]:.*"""))) {
            throw IllegalArgumentException("Absolute paths are forbidden; pass a relative path inside workspace")
        }
        val cleaned = raw.trim('/')
        if (cleaned.isEmpty()) {
            if (allowRoot) return canonicalRoot
            throw IllegalArgumentException("Path cannot be empty")
        }
        val segments = cleaned.split('/')
        for (seg in segments) {
            if (seg.isEmpty() || seg == "." || seg == "..") {
                throw IllegalArgumentException("Invalid path segment '$seg'")
            }
        }
        if (!allowTrash && segments.first().equals(TRASH_DIR, ignoreCase = true)) {
            throw IllegalArgumentException("Direct access to '$TRASH_DIR' is reserved; use undoBatch to restore files")
        }
        // Reject any existing symlink along the path to prevent symlink traversal!
        var cursor = canonicalRoot
        for (seg in segments) {
            cursor = File(cursor, seg)
            if (Files.isSymbolicLink(cursor.toPath())) {
                throw IllegalArgumentException("Symbolic links are not permitted: $seg")
            }
        }
        val canonical = cursor.canonicalFile
        val rootPath = canonicalRoot.path
        val candPath = canonical.path
        if (candPath != rootPath && !candPath.startsWith(rootPath + File.separator)) {
            throw IllegalArgumentException("Path escapes workspace root")
        }
        return canonical
    }

    fun listFiles(relativeDir: String = "", maxDepth: Int = 2, maxEntries: Int = 200): List<String> {
        val dir = resolveConfined(relativeDir, allowRoot = true)
        if (!dir.exists() || !dir.isDirectory) {
            throw IllegalArgumentException("Directory does not exist: ${relativeDir.ifEmpty { "." }}")
        }
        val rootPath = canonicalRoot.path
        val result = mutableListOf<String>()
        fun walk(cur: File, depth: Int) {
            if (result.size >= maxEntries) return
            val children = cur.listFiles()?.sortedWith(compareBy<File>({ !it.isDirectory }, { it.name.lowercase() }))
                ?: return
            for (child in children) {
                if (result.size >= maxEntries) return
                if (child.name.equals(TRASH_DIR, ignoreCase = true) && cur.canonicalFile == canonicalRoot) continue
                if (child.name.startsWith(TMP_PREFIX)) continue
                if (Files.isSymbolicLink(child.toPath())) continue
                val rel = child.canonicalFile.path.removePrefix(rootPath).trimStart(File.separatorChar)
                    .replace(File.separatorChar, '/')
                if (child.isDirectory) {
                    result.add("[DIR]  $rel/")
                    if (depth < maxDepth) walk(child, depth + 1)
                } else {
                    result.add("[FILE] $rel (${formatBytes(child.length())})")
                }
            }
        }
        walk(dir, 1)
        return result
    }

    fun readTextFile(relativePath: String, maxBytes: Int = 128 * 1024): Pair<String, Boolean> {
        val file = resolveConfined(relativePath)
        if (!file.exists() || !file.isFile) throw IllegalArgumentException("File not found: $relativePath")
        // Read up to maxBytes + 1 directly to avoid TOCTOU mismatch against `file.length()` (P2-37).
        val (bytes, truncated) = file.inputStream().use { input ->
            val buf = ByteArray(maxBytes + 1)
            var offset = 0
            while (offset < buf.size) {
                val n = input.read(buf, offset, buf.size - offset)
                if (n <= 0) break
                offset += n
            }
            val isTrunc = offset > maxBytes
            val len = minOf(offset, maxBytes)
            buf.copyOf(len) to isTrunc
        }
        return String(bytes, Charsets.UTF_8) to truncated
    }

    fun writeTextFile(relativePath: String, content: String): Long = synchronized(lock) {
        val bytes = content.toByteArray(Charsets.UTF_8)
        require(bytes.size <= MAX_WRITE_BYTES) { "File exceeds 1 MiB write limit" }
        val file = resolveConfined(relativePath)
        file.parentFile?.mkdirs()
        val tmp = File(file.parentFile, "$TMP_PREFIX${UUID.randomUUID().toString().take(8)}")
        try {
            tmp.writeBytes(bytes)
            Files.move(tmp.toPath(), file.toPath(), java.nio.file.StandardCopyOption.REPLACE_EXISTING)
        } finally {
            if (tmp.exists()) tmp.delete()
        }
        bytes.size.toLong()
    }

    /** Plans category-based organization (`Images/`, `Documents/`, `Audio/`, `Video/`, `Archives/`, `Code/`, `Other/`). */
    fun planOrganizeByCategory(relativeDir: String = ""): List<MoveSpec> {
        val dir = resolveConfined(relativeDir, allowRoot = true)
        if (!dir.isDirectory) throw IllegalArgumentException("Directory does not exist: $relativeDir")
        val prefix = relativeDir.trim().replace('\\', '/').trim('/')
        val children = dir.listFiles()?.filter {
            it.isFile && !it.name.startsWith(TMP_PREFIX) && !Files.isSymbolicLink(it.toPath())
        }
            ?.sortedBy { it.name.lowercase() }
            ?: return emptyList()
        return children.map { file ->
            val category = classifyExtension(file.extension.lowercase(Locale.ROOT))
            val src = if (prefix.isEmpty()) file.name else "$prefix/${file.name}"
            val dst = if (prefix.isEmpty()) "$category/${file.name}" else "$prefix/$category/${file.name}"
            MoveSpec(src, dst)
        }
    }

    fun previewMoves(moves: List<MoveSpec>): String {
        if (moves.isEmpty()) return "No files matched for moving."
        val lines = mutableListOf("Preview (${moves.size} file(s)):")
        for (m in moves) {
            val src = runCatching { resolveConfined(m.source) }.getOrNull()
            val dst = runCatching { resolveConfined(m.target) }.getOrNull()
            val status = when {
                src == null || dst == null -> "INVALID PATH"
                !src.exists() -> "MISSING SOURCE"
                dst.exists() -> "COLLISION (target exists)"
                else -> "OK"
            }
            lines.add("  ${m.source} -> ${m.target} [$status]")
        }
        return lines.joinToString("\n")
    }

    fun executeMoves(
        sessionId: String?,
        summary: String,
        moves: List<MoveSpec>,
        allowTrashTarget: Boolean = false,
    ): FileOpBatch = synchronized(lock) {
        require(moves.isNotEmpty()) { "Move list is empty" }
        require(moves.size <= MAX_BATCH_MOVES) { "Batch exceeds $MAX_BATCH_MOVES files" }
        val resolved = moves.map { m ->
            val src = resolveConfined(m.source)
            val dst = resolveConfined(m.target, allowTrash = allowTrashTarget)
            if (!src.exists()) throw IllegalArgumentException("Source does not exist: ${m.source}")
            if (src == dst) throw IllegalArgumentException("Source and target are identical: ${m.source}")
            if (dst.exists()) throw IllegalArgumentException("Target already exists (refusing overwrite): ${m.target}")
            var p = dst.parentFile
            while (p != null && p != canonicalRoot) {
                if (p.exists() && !p.isDirectory) {
                    throw IllegalArgumentException("Parent path is an existing file: ${p.name}")
                }
                p = p.parentFile
            }
            Triple(m, src, dst)
        }
        if (resolved.groupingBy { it.second.path }.eachCount().any { it.value > 1 }) {
            throw IllegalArgumentException("Duplicate source path in move batch")
        }
        if (resolved.groupingBy { it.third.path }.eachCount().any { it.value > 1 }) {
            throw IllegalArgumentException("Duplicate target path in move batch")
        }

        val completed = mutableListOf<FileOpRecord>()
        val createdParents = mutableListOf<File>()
        try {
            for ((spec, src, dst) in resolved) {
                val newParents = generateSequence(dst.parentFile) { it.parentFile }
                    .takeWhile { !it.exists() }
                    .toList()
                    .asReversed()
                val created = newParents.filter { it.mkdir() }
                createdParents += created
                Files.move(src.toPath(), dst.toPath())
                completed.add(FileOpRecord(
                    sourcePath = spec.source,
                    targetPath = spec.target,
                    createdParents = created.map { it.relativeTo(canonicalRoot).invariantSeparatorsPath },
                ))
            }
        } catch (e: Exception) {
            val failures = mutableListOf<String>()
            for (rec in completed.asReversed()) {
                try {
                    val dst = resolveConfined(rec.targetPath, allowTrash = true)
                    val src = resolveConfined(rec.sourcePath)
                    src.parentFile?.mkdirs()
                    Files.move(dst.toPath(), src.toPath())
                } catch (rollback: Exception) {
                    failures += "${rec.targetPath} -> ${rec.sourcePath}: ${rollback.message}"
                }
            }
            pruneCreatedParents(createdParents)
            if (failures.isNotEmpty()) {
                throw IllegalStateException("Move failed; incomplete rollback: ${failures.joinToString()}", e)
            }
            throw e
        }

        FileOpBatch(
            id = "fob_${UUID.randomUUID().toString().replace("-", "").take(16)}",
            sessionId = sessionId,
            summary = summary.ifBlank { "Moved ${completed.size} file(s)" },
            records = completed,
            createdAt = System.currentTimeMillis(),
        )
    }

    /** Soft-deletes a file into `.sokami-trash/<timestamp>_<rand>_<name>` and returns an undoable batch record. */
    fun trashFile(sessionId: String?, relativePath: String): FileOpBatch = synchronized(lock) {
        val src = resolveConfined(relativePath)
        if (!src.exists()) throw IllegalArgumentException("File not found: $relativePath")
        val stamp = System.currentTimeMillis()
        val rand = UUID.randomUUID().toString().take(4)
        val targetRel = "$TRASH_DIR/${stamp}_${rand}_${src.name}"
        executeMoves(
            sessionId = sessionId,
            summary = "Moved '$relativePath' to trash",
            moves = listOf(MoveSpec(source = relativePath, target = targetRel)),
            allowTrashTarget = true,
        )
    }

    /** Moves every file in [batch] back from `targetPath` to `sourcePath` in reverse order. */
    fun undoBatch(batch: FileOpBatch, onRestored: (Int) -> Unit = {}): UndoReport = synchronized(lock) {
        var restored = 0
        val skipped = mutableListOf<String>()
        for (index in batch.records.indices.reversed()) {
            val rec = batch.records[index]
            if (rec.restored) continue
            if (rec.isSafUri) {
                skipped.add("${rec.targetPath} (SAF rollback requires SafStorageHelper)")
                continue
            }
            val src = runCatching { resolveConfined(rec.sourcePath) }.getOrNull()
            val dst = runCatching { resolveConfined(rec.targetPath, allowTrash = true) }.getOrNull()
            when {
                src == null || dst == null -> skipped.add("${rec.targetPath} (invalid path)")
                !dst.exists() -> skipped.add("${rec.targetPath} (missing)")
                src.exists() -> skipped.add("${rec.sourcePath} (already occupied)")
                else -> {
                    val moved = runCatching {
                        src.parentFile?.mkdirs()
                        Files.move(dst.toPath(), src.toPath())
                    }
                    if (moved.isSuccess) {
                        onRestored(index)
                        restored++
                    } else {
                        skipped.add("${rec.targetPath} (${moved.exceptionOrNull()?.message ?: "move error"})")
                    }
                }
            }
        }
        if (skipped.isEmpty()) {
            pruneCreatedParents(batch.records.flatMap { it.createdParents }.map { resolveConfined(it, allowTrash = true) })
        }
        UndoReport(restoredCount = restored, skipped = skipped)
    }

    private fun pruneCreatedParents(parents: List<File>) {
        for (parent in parents.asReversed()) {
            if (parent.name == TRASH_DIR && parent.parentFile == canonicalRoot) continue
            // File.delete never removes a populated directory. Keep user additions and replaced entries untouched.
            if (!Files.isSymbolicLink(parent.toPath()) && parent.isDirectory) parent.delete()
        }
    }

    companion object {
        const val TRASH_DIR = ".sokami-trash"
        private const val TMP_PREFIX = ".sokami_tmp_"
        private const val MAX_WRITE_BYTES = 1024 * 1024
        private const val MAX_BATCH_MOVES = 200

        fun classifyExtension(ext: String): String = when (ext) {
            "jpg", "jpeg", "png", "gif", "webp", "bmp", "heic", "svg", "ico" -> "Images"
            "pdf", "doc", "docx", "txt", "md", "rtf", "odt", "xls", "xlsx", "csv", "ppt", "pptx" -> "Documents"
            "mp3", "wav", "flac", "aac", "ogg", "m4a", "opus" -> "Audio"
            "mp4", "mkv", "mov", "avi", "webm", "m4v" -> "Video"
            "zip", "tar", "gz", "tgz", "7z", "rar", "bz2", "xz" -> "Archives"
            "kt", "java", "ts", "tsx", "js", "jsx", "py", "rs", "go", "c", "cpp", "h", "json", "yaml", "yml", "xml", "html", "css", "sh" -> "Code"
            "apk", "aab" -> "Packages"
            else -> "Other"
        }

        private fun formatBytes(bytes: Long): String = when {
            bytes < 1024L -> "${bytes} B"
            bytes < 1024L * 1024L -> "${bytes / 1024L} KB"
            else -> String.format(Locale.ROOT, "%.1f MB", bytes / (1024.0 * 1024.0))
        }
    }
}

/** Lists and reads files inside a user-authorized SAF DocumentTree (`content://...`). */
class SafTreeHelper(
    private val context: Context,
    private val getTreeUri: () -> Uri?,
) {
    fun listEntries(maxEntries: Int = 150): List<String> {
        val uri = getTreeUri() ?: error("No shared storage folder selected in Settings")
        val root = DocumentFile.fromTreeUri(context, uri)
            ?: error("Unable to open authorized folder")
        val out = mutableListOf<String>()
        for (child in root.listFiles().sortedBy { it.name?.lowercase().orEmpty() }) {
            if (out.size >= maxEntries) break
            val name = child.name ?: "(unnamed)"
            if (child.isDirectory) {
                out.add("[DIR]  $name/")
            } else {
                out.add("[FILE] $name (${child.length()} B)")
            }
        }
        return out
    }

    private fun requireSingleName(value: String, label: String): String {
        val trimmed = value.trim()
        require(
            trimmed.isNotEmpty() &&
                trimmed != "." &&
                trimmed != ".." &&
                !trimmed.contains('/') &&
                !trimmed.contains('\\') &&
                !trimmed.contains('\u0000'),
        ) { "Invalid $label" }
        return trimmed
    }

    fun readText(filename: String, maxBytes: Int = 128 * 1024): String {
        val uri = getTreeUri() ?: error("No shared storage folder selected in Settings")
        val clean = requireSingleName(filename, "filename")
        val root = DocumentFile.fromTreeUri(context, uri) ?: error("Unable to open authorized folder")
        val target = root.findFile(clean) ?: error("File not found in authorized folder: $clean")
        val bytes = context.contentResolver.openInputStream(target.uri)?.use { input ->
            val buf = ByteArray(maxBytes)
            var off = 0
            while (off < maxBytes) {
                val n = input.read(buf, off, maxBytes - off)
                if (n <= 0) break
                off += n
            }
            buf.copyOf(off)
        } ?: error("Cannot open stream for $clean")
        return String(bytes, Charsets.UTF_8)
    }

    private suspend fun copyCancellable(input: java.io.InputStream, output: java.io.OutputStream): Long {
        val buf = ByteArray(16 * 1024)
        var total = 0L
        while (true) {
            currentCoroutineContext().ensureActive()
            val n = input.read(buf)
            if (n <= 0) break
            output.write(buf, 0, n)
            total += n
        }
        output.flush()
        return total
    }

    suspend fun organizeCopyIntoSubfolder(sessionId: String?, filename: String, subfolder: String): FileOpBatch {
        val uri = getTreeUri() ?: error("No shared storage folder selected in Settings")
        val cleanFile = requireSingleName(filename, "filename")
        val cleanSub = requireSingleName(subfolder, "subfolder")
        val root = DocumentFile.fromTreeUri(context, uri) ?: error("Unable to open authorized folder")
        val src = root.findFile(cleanFile) ?: error("File not found: $cleanFile")
        require(src.isFile) { "Only regular files can be moved" }
        val existingSub = root.findFile(cleanSub)
        require(existingSub == null || existingSub.isDirectory) { "A file named '$cleanSub' already exists" }
        val dir = existingSub ?: root.createDirectory(cleanSub) ?: error("Could not create folder '$cleanSub'")
        val actualSub = dir.name ?: cleanSub
        if (dir.findFile(cleanFile) != null) error("Target already exists: $actualSub/$cleanFile")
        val mime = src.type ?: "application/octet-stream"
        val dst = dir.createFile(mime, cleanFile) ?: error("Could not create destination file")
        val actualDstName = dst.name ?: cleanFile
        val expectedLen = src.length()
        try {
            val count = context.contentResolver.openInputStream(src.uri)?.use { input ->
                context.contentResolver.openOutputStream(dst.uri)?.use { output ->
                    copyCancellable(input, output)
                }
            } ?: error("Stream unavailable")
            if (expectedLen > 0L && count != expectedLen) {
                error("Short copy ($count != $expectedLen bytes)")
            }
        } catch (t: Throwable) {
            runCatching { dst.delete() }
            throw t
        }
        if (!src.delete()) {
            runCatching { dst.delete() }
            error("Copied file but could not remove original '$cleanFile'; aborted to avoid duplicates")
        }
        return FileOpBatch(
            id = "fob_${UUID.randomUUID().toString().replace("-", "").take(16)}",
            sessionId = sessionId,
            summary = "Moved SAF file '$cleanFile' -> '$actualSub/$actualDstName'",
            records = listOf(FileOpRecord(
                sourcePath = cleanFile, targetPath = "$actualSub/$actualDstName", isSafUri = true,
                createdParents = if (existingSub == null) listOf(actualSub) else emptyList(),
            )),
            createdAt = System.currentTimeMillis(),
            safTreeUri = uri.toString(),
        )
    }

    suspend fun undoSafBatch(batch: FileOpBatch, onRestored: (Int) -> Unit = {}): UndoReport {
        val targetUri = batch.safTreeUri?.let { runCatching { Uri.parse(it) }.getOrNull() } ?: getTreeUri()
            ?: return UndoReport(0, listOf("Authorized SAF folder no longer accessible"))
        val currentUri = getTreeUri()
        if (batch.safTreeUri != null && currentUri != null && currentUri != targetUri) {
            return UndoReport(0, listOf("Authorized SAF folder changed since this batch was created"))
        }
        val root = DocumentFile.fromTreeUri(context, targetUri)
            ?: return UndoReport(0, listOf("Cannot open SAF root"))
        var restored = 0
        val skipped = mutableListOf<String>()
        for (index in batch.records.indices.reversed()) {
            val rec = batch.records[index]
            if (rec.restored) continue
            currentCoroutineContext().ensureActive()
            val parts = rec.targetPath.split('/')
            if (parts.size != 2) {
                skipped.add(rec.targetPath)
                continue
            }
            val sub = root.findFile(parts[0])
            val moved = sub?.findFile(parts[1])
            if (moved == null || root.findFile(rec.sourcePath) != null) {
                skipped.add(rec.targetPath)
                continue
            }
            val restoredDoc = root.createFile(moved.type ?: "application/octet-stream", rec.sourcePath)
            if (restoredDoc == null) {
                skipped.add(rec.targetPath)
                continue
            }
            val expectedLen = moved.length()
            val ok = try {
                val count = context.contentResolver.openInputStream(moved.uri)?.use { input ->
                    context.contentResolver.openOutputStream(restoredDoc.uri)?.use { output ->
                        copyCancellable(input, output)
                    }
                } ?: error("Stream unavailable")
                if (expectedLen > 0L && count != expectedLen) {
                    error("Short copy ($count != $expectedLen bytes)")
                }
                true
            } catch (ce: kotlinx.coroutines.CancellationException) {
                runCatching { restoredDoc.delete() }
                throw ce
            } catch (_: Exception) {
                false
            }
            if (ok && moved.delete()) {
                onRestored(index)
                restored++
                if (parts[0] in rec.createdParents && sub.isDirectory && sub.listFiles().isEmpty()) sub.delete()
            } else {
                // Always clean up `restoredDoc` if copy OR `moved.delete()` failed so retries aren't permanently blocked (P1-35).
                runCatching { restoredDoc.delete() }
                skipped.add(rec.targetPath)
            }
        }
        return UndoReport(restored, skipped)
    }
}

fun buildFileTools(
    engine: WorkspaceFileEngine,
    safHelper: SafTreeHelper?,
): List<LocalTool> {
    val listTool = object : LocalTool {
        override val name = "list_files"
        override val description = "List files and folders inside the app private workspace (read-only)."
        override val isReadOnly = true
        override val parametersSchema = buildJsonObject {
            put("type", "object")
            put(
                "properties",
                buildJsonObject {
                    put("path", buildJsonObject { put("type", "string"); put("description", "Relative directory path (empty for root)") })
                    put("maxDepth", buildJsonObject { put("type", "integer"); put("description", "Max traversal depth (1-4)") })
                },
            )
        }

        override fun describeApproval(arguments: JsonObject) = ToolApprovalHint(
            summary = "List files in workspace/${arguments.optionalString("path").orEmpty()}",
            riskLevel = RiskLevel.LOW,
            reason = "Read-only directory listing",
            readOnly = true,
        )

        override suspend fun execute(arguments: JsonObject, ctx: ToolExecutionContext) = withContext(Dispatchers.IO) {
            val rel = arguments.optionalString("path").orEmpty()
            val depth = (arguments["maxDepth"]?.jsonPrimitive?.intOrNull ?: 2).coerceIn(1, 4)
            val entries = engine.listFiles(rel, depth)
            ToolExecutionResult(
                text = if (entries.isEmpty()) "(empty directory)" else entries.joinToString("\n"),
            )
        }
    }

    val readTool = object : LocalTool {
        override val name = "read_text_file"
        override val description = "Read a UTF-8 text file inside the app private workspace (up to 128 KiB)."
        override val isReadOnly = true
        override val parametersSchema = buildJsonObject {
            put("type", "object")
            put("properties", buildJsonObject { put("path", buildJsonObject { put("type", "string") }) })
            put("required", buildJsonArray { add(JsonPrimitive("path")) })
        }

        override fun describeApproval(arguments: JsonObject) = ToolApprovalHint(
            summary = "Read file ${arguments.optionalString("path").orEmpty()}",
            riskLevel = RiskLevel.LOW,
            reason = "Read-only file read",
            paths = listOfNotNull(arguments["path"]?.jsonPrimitive?.contentOrNull),
            readOnly = true,
        )

        override suspend fun execute(arguments: JsonObject, ctx: ToolExecutionContext) = withContext(Dispatchers.IO) {
            val rel = arguments.requireString("path")
            val (text, truncated) = engine.readTextFile(rel)
            ToolExecutionResult(text = text, truncated = truncated)
        }
    }

    val writeTool = object : LocalTool {
        override val name = "write_text_file"
        override val description = "Create or update a UTF-8 text file inside the app private workspace."
        override val parametersSchema = buildJsonObject {
            put("type", "object")
            put(
                "properties",
                buildJsonObject {
                    put("path", buildJsonObject { put("type", "string") })
                    put("content", buildJsonObject { put("type", "string") })
                },
            )
            put("required", buildJsonArray { add(JsonPrimitive("path")); add(JsonPrimitive("content")) })
        }

        override fun describeApproval(arguments: JsonObject): ToolApprovalHint {
            val rel = arguments.optionalString("path").orEmpty()
            return ToolApprovalHint(
                summary = "Write file $rel",
                riskLevel = RiskLevel.MEDIUM,
                reason = "Modifies a file inside the private workspace",
                paths = listOf(rel),
            )
        }

        override suspend fun execute(arguments: JsonObject, ctx: ToolExecutionContext) = withContext(Dispatchers.IO) {
            val rel = arguments.requireString("path")
            val content = arguments.requireString("content")
            val bytes = engine.writeTextFile(rel, content)
            ToolExecutionResult(text = "Wrote $bytes byte(s) to $rel")
        }
    }

    val previewOrganizeTool = object : LocalTool {
        override val name = "preview_organize_files"
        override val description = "Preview organizing files in a workspace directory by file type without moving anything."
        override val isReadOnly = true
        override val parametersSchema = buildJsonObject {
            put("type", "object")
            put(
                "properties",
                buildJsonObject {
                    put("path", buildJsonObject { put("type", "string") })
                    put(
                        "moves",
                        buildJsonObject {
                            put("type", "array")
                            put("description", "Optional explicit [{source, target}] move list to preview")
                        },
                    )
                },
            )
        }

        override fun describeApproval(arguments: JsonObject) = ToolApprovalHint(
            summary = "Preview file organization",
            riskLevel = RiskLevel.LOW,
            reason = "Read-only preview",
            readOnly = true,
        )

        override suspend fun execute(arguments: JsonObject, ctx: ToolExecutionContext) = withContext(Dispatchers.IO) {
            val explicit = parseMoves(arguments["moves"])
            val specs = explicit ?: engine.planOrganizeByCategory(arguments.optionalString("path").orEmpty())
            ToolExecutionResult(text = engine.previewMoves(specs))
        }
    }

    val organizeMoveTool = object : LocalTool {
        override val name = "organize_move_files"
        override val description = "Move or rename workspace files as one undoable batch (records 'source -> target' ledger)."
        override val parametersSchema = buildJsonObject {
            put("type", "object")
            put(
                "properties",
                buildJsonObject {
                    put("path", buildJsonObject { put("type", "string"); put("description", "Auto-group files in this directory when 'moves' is omitted") })
                    put("summary", buildJsonObject { put("type", "string") })
                    put(
                        "moves",
                        buildJsonObject {
                            put("type", "array")
                            put(
                                "items",
                                buildJsonObject {
                                    put("type", "object")
                                    put(
                                        "properties",
                                        buildJsonObject {
                                            put("source", buildJsonObject { put("type", "string") })
                                            put("target", buildJsonObject { put("type", "string") })
                                        },
                                    )
                                },
                            )
                        },
                    )
                },
            )
        }

        override fun describeApproval(arguments: JsonObject): ToolApprovalHint {
            val explicit = parseMoves(arguments["moves"])
            val count = explicit?.size
            val dir = arguments.optionalString("path").orEmpty().ifEmpty { "." }
            return ToolApprovalHint(
                summary = if (count != null) "Move $count file(s) in batch" else "Organize files in '$dir' by type",
                riskLevel = RiskLevel.MEDIUM,
                reason = "Moves files (fully undoable via 'Undo All')",
                paths = explicit?.take(6)?.map { "${it.source} -> ${it.target}" } ?: listOf(dir),
            )
        }

        override suspend fun execute(arguments: JsonObject, ctx: ToolExecutionContext) = withContext(Dispatchers.IO) {
            val explicit = parseMoves(arguments["moves"])
            val dir = arguments.optionalString("path").orEmpty()
            val specs = explicit ?: engine.planOrganizeByCategory(dir)
            if (specs.isEmpty()) {
                return@withContext ToolExecutionResult(text = "No files to move.")
            }
            val summary = arguments["summary"]?.jsonPrimitive?.contentOrNull.orEmpty()
            val batch = engine.executeMoves(ctx.sessionId, summary, specs)
            try {
                ctx.recordFileBatch(batch)
            } catch (e: Exception) {
                val rollback = engine.undoBatch(batch)
                if (rollback.skipped.isNotEmpty()) throw IllegalStateException("Move undo failed: ${rollback.skipped.joinToString()}", e)
                throw e
            }
            val manifest = batch.records.joinToString("\n") { "  ${it.sourcePath} -> ${it.targetPath}" }
            ToolExecutionResult(
                text = "Moved ${batch.records.size} file(s) (batch ${batch.id}, undoable):\n$manifest",
                fileBatch = batch,
            )
        }
    }

    val trashTool = object : LocalTool {
        override val name = "trash_file"
        override val description = "Move a workspace file into '.sokami-trash/' instead of hard-deleting it (undoable)."
        override val parametersSchema = buildJsonObject {
            put("type", "object")
            put("properties", buildJsonObject { put("path", buildJsonObject { put("type", "string") }) })
            put("required", buildJsonArray { add(JsonPrimitive("path")) })
        }

        override fun describeApproval(arguments: JsonObject): ToolApprovalHint {
            val rel = arguments.optionalString("path").orEmpty()
            return ToolApprovalHint(
                summary = "Move '$rel' to trash",
                riskLevel = RiskLevel.HIGH,
                reason = "Moves file into .sokami-trash (can be restored)",
                paths = listOf(rel),
            )
        }

        override suspend fun execute(arguments: JsonObject, ctx: ToolExecutionContext) = withContext(Dispatchers.IO) {
            val rel = arguments.requireString("path")
            val batch = engine.trashFile(ctx.sessionId, rel)
            try {
                ctx.recordFileBatch(batch)
            } catch (e: Exception) {
                val rollback = engine.undoBatch(batch)
                if (rollback.skipped.isNotEmpty()) throw IllegalStateException("Move undo failed: ${rollback.skipped.joinToString()}", e)
                throw e
            }
            ToolExecutionResult(
                text = "Moved '$rel' to trash (${batch.records.first().targetPath}). Undoable via batch ${batch.id}.",
                fileBatch = batch,
            )
        }
    }

    val out = mutableListOf(listTool, readTool, writeTool, previewOrganizeTool, organizeMoveTool, trashTool)

    if (safHelper != null) {
        out.add(
            object : LocalTool {
                override val name = "shared_list_files"
                override val description = "List files inside the user-authorized shared storage folder (SAF)."
                override val requiredCapability = CapabilityId.SAF_STORAGE
                override val isReadOnly = true
                override val parametersSchema = buildJsonObject { put("type", "object") }

                override fun describeApproval(arguments: JsonObject) = ToolApprovalHint(
                    summary = "List user-authorized shared storage folder",
                    riskLevel = RiskLevel.LOW,
                    reason = "Read-only listing of granted SAF tree",
                    readOnly = true,
                )

                override suspend fun execute(arguments: JsonObject, ctx: ToolExecutionContext) = withContext(Dispatchers.IO) {
                    val items = safHelper.listEntries()
                    ToolExecutionResult(text = if (items.isEmpty()) "(empty folder)" else items.joinToString("\n"))
                }
            },
        )
        out.add(
            object : LocalTool {
                override val name = "shared_move_to_subfolder"
                override val description = "Move a file in the authorized SAF folder into a subfolder (undoable)."
                override val requiredCapability = CapabilityId.SAF_STORAGE
                override val parametersSchema = buildJsonObject {
                    put("type", "object")
                    put(
                        "properties",
                        buildJsonObject {
                            put("filename", buildJsonObject { put("type", "string") })
                            put("subfolder", buildJsonObject { put("type", "string") })
                        },
                    )
                    put("required", buildJsonArray { add(JsonPrimitive("filename")); add(JsonPrimitive("subfolder")) })
                }

                override fun describeApproval(arguments: JsonObject): ToolApprovalHint {
                    val fn = arguments["filename"]?.jsonPrimitive?.contentOrNull.orEmpty()
                    val sub = arguments["subfolder"]?.jsonPrimitive?.contentOrNull.orEmpty()
                    return ToolApprovalHint(
                        summary = "Move shared file '$fn' -> '$sub/$fn'",
                        riskLevel = RiskLevel.HIGH,
                        reason = "Modifies user-authorized shared storage (undoable)",
                        paths = listOf("$fn -> $sub/$fn"),
                    )
                }

                override suspend fun execute(arguments: JsonObject, ctx: ToolExecutionContext) = withContext(Dispatchers.IO) {
                    val fn = arguments["filename"]?.jsonPrimitive?.contentOrNull ?: error("Missing 'filename'")
                    val sub = arguments["subfolder"]?.jsonPrimitive?.contentOrNull ?: error("Missing 'subfolder'")
                    val batch = safHelper.organizeCopyIntoSubfolder(ctx.sessionId, fn, sub)
                    try {
                        ctx.recordFileBatch(batch)
                    } catch (e: Exception) {
                        val rollback = withContext(NonCancellable) { safHelper.undoSafBatch(batch) }
                        if (rollback.skipped.isNotEmpty()) throw IllegalStateException("SAF undo failed: ${rollback.skipped.joinToString()}", e)
                        throw e
                    }
                    val actualTarget = batch.records.firstOrNull()?.targetPath ?: "$sub/$fn"
                    ToolExecutionResult(
                        text = "Moved '$fn' -> '$actualTarget' (batch ${batch.id}, undoable)",
                        fileBatch = batch,
                    )
                }
            },
        )
    }

    return out
}

private fun JsonObject.requireString(key: String): String =
    (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.content
        ?: throw IllegalArgumentException("'$key' must be a string")

private fun JsonObject.optionalString(key: String): String? = if (key in this) requireString(key) else null

private fun parseMoves(arr: JsonElement?): List<MoveSpec>? {
    if (arr == null) return null
    require(arr is JsonArray) { "'moves' must be an array" }
    return arr.mapIndexed { idx, el ->
        val obj = el as? JsonObject ?: throw IllegalArgumentException("moves[$idx] must be an object with 'source' and 'target'")
        val src = (obj["source"] as? JsonPrimitive)?.takeIf { it.isString }?.content?.takeIf { it.isNotBlank() }
            ?: throw IllegalArgumentException("moves[$idx].source must be a non-empty string")
        val dst = (obj["target"] as? JsonPrimitive)?.takeIf { it.isString }?.content?.takeIf { it.isNotBlank() }
            ?: throw IllegalArgumentException("moves[$idx].target must be a non-empty string")
        MoveSpec(src, dst)
    }
}
