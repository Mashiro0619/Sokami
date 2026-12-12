package com.mashiro.sokami.localagent

import com.mashiro.sokami.core.WorkspaceFileItem
import com.mashiro.sokami.localtools.WorkspaceFileEngine
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.ByteArrayOutputStream
import java.nio.file.Files
import java.util.Locale

/** Confined read-only local workspace file listing and preview reader. */
internal class LocalWorkspaceReader(
    private val workspaceEngine: WorkspaceFileEngine,
) {
    private inline fun <T> runCatchingWithCancel(block: () -> T): Result<T> = try {
        Result.success(block())
    } catch (ce: CancellationException) {
        throw ce
    } catch (t: Throwable) {
        Result.failure(t)
    }

    suspend fun listWorkspaceFiles(relativePath: String): Result<List<WorkspaceFileItem>> = runCatchingWithCancel {
        withContext(Dispatchers.IO) {
            val dir = workspaceEngine.resolveConfined(relativePath, allowRoot = true)
            if (!dir.exists() || !dir.isDirectory || Files.isSymbolicLink(dir.toPath())) return@withContext emptyList()
            val rootPath = workspaceEngine.rootDir.canonicalFile.toPath()
            dir.listFiles()
                ?.asSequence()
                ?.filter { f ->
                    f.name != WorkspaceFileEngine.TRASH_DIR &&
                        !f.name.startsWith(".sokami_tmp_") &&
                        !Files.isSymbolicLink(f.toPath())
                }
                ?.mapNotNull { f ->
                    val canonPath = runCatching { f.canonicalFile.toPath() }.getOrNull() ?: return@mapNotNull null
                    if (!canonPath.startsWith(rootPath)) return@mapNotNull null
                    val rel = runCatching { rootPath.relativize(canonPath).toString().replace('\\', '/') }
                        .getOrNull() ?: return@mapNotNull null
                    WorkspaceFileItem(
                        relativePath = rel,
                        name = f.name,
                        isDirectory = f.isDirectory,
                        sizeBytes = if (f.isFile) f.length() else 0L,
                        lastModifiedAt = f.lastModified(),
                    )
                }
                ?.sortedWith(compareByDescending<WorkspaceFileItem> { it.isDirectory }.thenBy { it.name.lowercase(Locale.US) })
                ?.take(MAX_LIST_WORKSPACE_ENTRIES)
                ?.toList()
                .orEmpty()
        }
    }

    suspend fun readWorkspaceFile(relativePath: String): Result<String> = runCatchingWithCancel {
        withContext(Dispatchers.IO) {
            val f = workspaceEngine.resolveConfined(relativePath, allowRoot = false)
            require(!Files.isSymbolicLink(f.toPath())) { "Symlinks are not allowed" }
            val rootPath = workspaceEngine.rootDir.canonicalFile.toPath()
            require(f.canonicalFile.toPath().startsWith(rootPath)) { "Path escapes workspace" }
            require(f.isFile) { "Not a file: $relativePath" }
            val maxBytes = 256 * 1024
            val baos = ByteArrayOutputStream()
            var truncated = false
            f.inputStream().use { ins ->
                val chunk = ByteArray(8192)
                var total = 0
                while (true) {
                    val remaining = (maxBytes + 1) - total
                    if (remaining <= 0) break
                    val n = ins.read(chunk, 0, minOf(chunk.size, remaining))
                    if (n <= 0) break
                    val toWrite = minOf(n, maxBytes - total)
                    if (toWrite > 0) baos.write(chunk, 0, toWrite)
                    total += n
                    if (total > maxBytes) {
                        truncated = true
                        break
                    }
                }
            }
            val raw = baos.toByteArray()
            if (looksBinary(raw)) {
                throw IllegalArgumentException("Binary file cannot be previewed as text")
            }
            val validLen = if (truncated) trimIncompleteUtf8Tail(raw) else raw.size
            val text = String(raw, 0, validLen, Charsets.UTF_8)
            if (truncated) "$text\n\n… (truncated at 256 KiB)" else text
        }
    }

    suspend fun readWorkspaceFileBytes(relativePath: String, maxBytes: Int): Result<ByteArray> = runCatchingWithCancel {
        withContext(Dispatchers.IO) {
            val f = workspaceEngine.resolveConfined(relativePath, allowRoot = false)
            require(!Files.isSymbolicLink(f.toPath())) { "Symlinks are not allowed" }
            val rootPath = workspaceEngine.rootDir.canonicalFile.toPath()
            require(f.canonicalFile.toPath().startsWith(rootPath)) { "Path escapes workspace" }
            require(f.isFile) { "Not a file: $relativePath" }
            val limit = maxBytes.coerceIn(1024, 8 * 1024 * 1024)
            val baos = ByteArrayOutputStream()
            f.inputStream().use { ins ->
                val chunk = ByteArray(8192)
                var total = 0
                while (true) {
                    val n = ins.read(chunk)
                    if (n <= 0) break
                    total += n
                    if (total > limit) error("File exceeds ${limit / 1024} KiB limit")
                    baos.write(chunk, 0, n)
                }
            }
            baos.toByteArray()
        }
    }

    private fun looksBinary(bytes: ByteArray): Boolean {
        val sample = minOf(bytes.size, 8_192)
        if (sample == 0) return false
        var control = 0
        for (i in 0 until sample) {
            val b = bytes[i].toInt() and 0xFF
            if (b == 0) return true
            if (b < 0x20 && b != 0x09 && b != 0x0A && b != 0x0D && b != 0x0C) control++
        }
        return control * 10 > sample * 3
    }

    private fun trimIncompleteUtf8Tail(bytes: ByteArray): Int {
        var end = bytes.size
        if (end == 0) return 0
        // Walk back up to 3 bytes to find the start of the last UTF-8 codepoint.
        var i = end - 1
        var cont = 0
        while (i >= 0 && cont < 3 && (bytes[i].toInt() and 0xC0) == 0x80) {
            i--
            cont++
        }
        if (i < 0) return end
        val lead = bytes[i].toInt() and 0xFF
        val expectedLen = when {
            lead < 0x80 -> 1
            (lead and 0xE0) == 0xC0 -> 2
            (lead and 0xF0) == 0xE0 -> 3
            (lead and 0xF8) == 0xF0 -> 4
            else -> 1
        }
        val actualLen = end - i
        if (actualLen < expectedLen) end = i
        return end
    }


    companion object {
        private const val MAX_LIST_WORKSPACE_ENTRIES = 500
    }
}
