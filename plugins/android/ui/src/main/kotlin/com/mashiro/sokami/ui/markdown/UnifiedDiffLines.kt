package com.mashiro.sokami.ui.markdown

internal enum class DiffLineKind { HEADER, HUNK, ADDED, REMOVED, CONTEXT }

private val hunkHeader = Regex("^@@ -[0-9]+(?:,([0-9]+))? \\+[0-9]+(?:,([0-9]+))? @@.*$")

/** File headers are paired and can only occur outside a hunk. Code such as `++counter` still counts. */
internal fun classifyDiffLines(lines: List<String>): List<DiffLineKind> {
    var oldRemaining = 0
    var newRemaining = 0
    var secondHeader = -1
    return lines.mapIndexed { index, line ->
        val hunk = if (line.startsWith("@@ ")) hunkHeader.matchEntire(line) else null
        when {
            hunk != null -> {
                oldRemaining = hunk.groupValues[1].toIntOrNull() ?: 1
                newRemaining = hunk.groupValues[2].toIntOrNull() ?: 1
                DiffLineKind.HUNK
            }
            index == secondHeader -> DiffLineKind.HEADER
            oldRemaining == 0 && newRemaining == 0 && line.startsWith("--- ") &&
                lines.getOrNull(index + 1)?.startsWith("+++ ") == true -> {
                secondHeader = index + 1
                DiffLineKind.HEADER
            }
            line.startsWith("+") -> {
                if (newRemaining > 0) newRemaining--
                DiffLineKind.ADDED
            }
            line.startsWith("-") -> {
                if (oldRemaining > 0) oldRemaining--
                DiffLineKind.REMOVED
            }
            else -> {
                if (line.startsWith(" ")) {
                    if (oldRemaining > 0) oldRemaining--
                    if (newRemaining > 0) newRemaining--
                }
                if (line.startsWith("diff --git ")) {
                    oldRemaining = 0
                    newRemaining = 0
                }
                DiffLineKind.CONTEXT
            }
        }
    }
}
