package com.mashiro.sokami.ui.markdown

import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString

/**
 * Finds sorted, non-overlapping character ranges in [text] that match [query] (case-insensitive).
 * Matches the full trimmed phrase first; if the full phrase does not occur verbatim and [query]
 * contains multiple whitespace-separated terms (as with FTS multi-term queries), highlights every
 * matching term and merges overlapping or adjacent intervals.
 */
fun findSearchMatchRanges(text: String, query: String): List<IntRange> {
    val trimmed = query.trim()
    if (trimmed.isEmpty() || text.isEmpty()) return emptyList()

    val direct = collectNonOverlappingMatches(text, trimmed)
    if (direct.isNotEmpty()) return direct

    val terms = trimmed.split(WHITESPACE_REGEX).filter { it.isNotEmpty() }.distinct()
    if (terms.size <= 1) return emptyList()

    val raw = mutableListOf<IntRange>()
    for (term in terms) {
        raw.addAll(collectNonOverlappingMatches(text, term))
    }
    if (raw.isEmpty()) return emptyList()

    raw.sortWith(compareBy<IntRange> { it.first }.thenBy { it.last })
    val merged = ArrayList<IntRange>(raw.size)
    for (range in raw) {
        val last = merged.lastOrNull()
        if (last == null || range.first > last.last + 1) {
            merged.add(range)
        } else if (range.last > last.last) {
            merged[merged.lastIndex] = last.first..range.last
        }
    }
    return merged
}

private fun collectNonOverlappingMatches(text: String, needle: String): List<IntRange> {
    val ranges = mutableListOf<IntRange>()
    var cursor = 0
    val step = needle.length.coerceAtLeast(1)
    while (cursor <= text.length - needle.length) {
        val idx = text.indexOf(needle, startIndex = cursor, ignoreCase = true)
        if (idx < 0) break
        val endInclusive = (idx + needle.length - 1).coerceAtMost(text.lastIndex)
        ranges.add(idx..endInclusive)
        cursor = idx + step
    }
    return ranges
}

/** Applies [highlightStyle] over every match of [query] while preserving existing spans in [source]. */
fun applySearchHighlight(
    source: AnnotatedString,
    query: String?,
    highlightStyle: SpanStyle,
): AnnotatedString {
    if (query.isNullOrBlank() || source.isEmpty()) return source
    val ranges = findSearchMatchRanges(source.text, query)
    if (ranges.isEmpty()) return source
    return buildAnnotatedString {
        append(source)
        for (range in ranges) {
            addStyle(highlightStyle, range.first, range.last + 1)
        }
    }
}

/** Plain-text overload of [applySearchHighlight]. */
fun applySearchHighlight(
    text: String,
    query: String?,
    highlightStyle: SpanStyle,
): AnnotatedString {
    if (query.isNullOrBlank() || text.isEmpty()) return AnnotatedString(text)
    return applySearchHighlight(AnnotatedString(text), query, highlightStyle)
}

/**
 * Estimates the vertical pixel offset within a tall timeline item so that the character at
 * [matchStartChar] lands in the upper-middle viewport (~1/3 from top) instead of stranding
 * the user at line 1 of a multi-screen message.
 */
internal fun estimateSearchScrollOffsetPx(
    itemHeightPx: Int,
    viewportHeightPx: Int,
    matchStartChar: Int,
    totalChars: Int,
): Int {
    if (itemHeightPx <= viewportHeightPx || viewportHeightPx <= 0 || totalChars <= 0 || matchStartChar <= 0) {
        return 0
    }
    val clampedChar = matchStartChar.coerceIn(0, totalChars)
    val approxMatchY = (itemHeightPx.toLong() * clampedChar / totalChars).toInt()
    val maxOffset = (itemHeightPx - viewportHeightPx).coerceAtLeast(0)
    return (approxMatchY - viewportHeightPx / 3).coerceIn(0, maxOffset)
}

private val WHITESPACE_REGEX = Regex("""\s+""")
