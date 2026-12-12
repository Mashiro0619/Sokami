package com.mashiro.sokami.localagent

import com.mashiro.sokami.core.WorkspaceFileItem
import com.mashiro.sokami.core.WorkspaceFilePage
import com.mashiro.sokami.localtools.WorkspaceFileEngine
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.buffer
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.withContext
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.NoSuchFileException
import java.nio.file.attribute.BasicFileAttributes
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

    /** Emits one page at a time and stops walking when the picker is closed or its query changes. */
    fun workspaceFilePages(query: String): Flow<WorkspaceFilePage> = flow {
        val root = workspaceEngine.rootDir.canonicalFile.toPath()
        val pending = ArrayDeque<java.nio.file.Path>()
        pending.add(root)
        var page = ArrayList<WorkspaceFileItem>(MENTION_PAGE_SIZE)
        while (pending.isNotEmpty()) {
            currentCoroutineContext().ensureActive()
            val dir = pending.removeFirst()
            if (Files.isSymbolicLink(dir) || !dir.toRealPath().startsWith(root)) continue
            Files.newDirectoryStream(dir).use { entries ->
                for (file in entries) {
                    currentCoroutineContext().ensureActive()
                    val name = file.fileName.toString()
                    if (name == WorkspaceFileEngine.TRASH_DIR || name.startsWith(".sokami_tmp_")) continue
                    val attributes = try {
                        Files.readAttributes(file, BasicFileAttributes::class.java, LinkOption.NOFOLLOW_LINKS)
                    } catch (_: NoSuchFileException) {
                        continue
                    }
                    if (attributes.isDirectory) {
                        pending.add(file)
                        continue
                    }
                    if (!attributes.isRegularFile) continue
                    val relative = root.relativize(file).toString().replace('\\', '/')
                    if (!relative.contains(query, ignoreCase = true)) continue
                    if (page.size == MENTION_PAGE_SIZE) {
                        emit(WorkspaceFilePage(page, hasMore = true))
                        page = ArrayList(MENTION_PAGE_SIZE)
                    }
                    page.add(WorkspaceFileItem(relative, name, false, attributes.size(), attributes.lastModifiedTime().toMillis()))
                }
            }
        }
        emit(WorkspaceFilePage(page, hasMore = false))
    }.flowOn(Dispatchers.IO).buffer(0)

    suspend fun readWorkspaceFile(relativePath: String): Result<String> = runCatchingWithCancel {
        withContext(Dispatchers.IO) {
            val f = workspaceEngine.resolveConfined(relativePath, allowRoot = false)
            require(!Files.isSymbolicLink(f.toPath())) { "Symlinks are not allowed" }
            val rootPath = workspaceEngine.rootDir.canonicalFile.toPath()
            require(f.canonicalFile.toPath().startsWith(rootPath)) { "Path escapes workspace" }
            require(f.isFile) { "Not a file: $relativePath" }
            val limit = 256 * 1024
            val raw = f.inputStream().use { it.readNBytes(limit + 1) }
            require(!looksBinary(raw)) { "Binary file cannot be previewed as text" }
            val marker = if (raw.size > limit) "\n\n… (truncated at 256 KiB)" else ""
            var end = minOf(raw.size, limit - marker.toByteArray().size)
            if (raw.size > limit) while (end > 0 && (raw[end].toInt() and 0xc0) == 0x80) end--
            // Reject malformed UTF-8 instead of silently expanding replacement characters past the limit.
            Charsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(raw, 0, end)).toString() + marker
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

    companion object {
        private const val MENTION_PAGE_SIZE = 24
        private const val MAX_LIST_WORKSPACE_ENTRIES = 500
    }
}
