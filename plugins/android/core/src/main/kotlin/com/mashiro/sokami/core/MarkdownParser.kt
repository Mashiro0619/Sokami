package com.mashiro.sokami.core

/** Safe, bounded, linear-time pure-Kotlin Markdown AST parser (no HTML execution, strict link validation). */
sealed interface MdBlock {
    data class Heading(val level: Int, val inlines: List<MdInline>) : MdBlock
    data class Paragraph(val inlines: List<MdInline>) : MdBlock
    data class CodeBlock(val language: String, val code: String) : MdBlock
    data class BlockQuote(val blocks: List<MdBlock>) : MdBlock
    data class BulletList(val items: List<List<MdInline>>) : MdBlock
    data class OrderedList(val start: Int, val items: List<List<MdInline>>) : MdBlock
    data class Table(val headers: List<List<MdInline>>, val rows: List<List<List<MdInline>>>) : MdBlock
    data object HorizontalRule : MdBlock
}

sealed interface MdInline {
    data class Text(val value: String) : MdInline
    data class Code(val value: String) : MdInline
    data class Bold(val children: List<MdInline>) : MdInline
    data class Italic(val children: List<MdInline>) : MdInline
    data class Strike(val children: List<MdInline>) : MdInline
    data class Link(val label: List<MdInline>, val url: String) : MdInline
}

object MarkdownParser {
    private const val MAX_INPUT_CHARS = 65_536
    private const val MAX_INLINE_CHARS = 16_384
    private const val MAX_BLOCKS = 512
    private const val MAX_QUOTE_DEPTH = 4
    private const val MAX_INLINE_DEPTH = 4

    // Backtick fence info string cannot contain backticks (prevents misparsing single-line ```code```).
    private val backtickFenceRegex = Regex("""^ {0,3}(`{3,})\s*([^\s`]*)\s*$""")
    private val tildeFenceRegex = Regex("""^ {0,3}(~{3,})\s*([^\s]*).*$""")
    private val headingRegex = Regex("""^ {0,3}(#{1,6})\s+(.*)$""")
    private val hrRegex = Regex("""^ {0,3}(?:(\*\s*){3,}|(-\s*){3,}|(_\s*){3,})$""")
    private val bulletRegex = Regex("""^ {0,3}[-*+]\s+(.*)$""")
    private val orderedRegex = Regex("""^ {0,3}(\d{1,6})[.)]\s+(.*)$""")
    private val tableSepRegex = Regex("""^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$""")

    fun parse(markdown: String): List<MdBlock> {
        val bounded = if (markdown.length > MAX_INPUT_CHARS) markdown.substring(0, MAX_INPUT_CHARS) else markdown
        val normalized = bounded.replace("\r\n", "\n").replace('\r', '\n')
        return parseLines(normalized.split('\n'), depth = 0)
    }

    private fun matchFenceOpen(line: String): Pair<String, String>? {
        val bt = backtickFenceRegex.matchEntire(line)
        if (bt != null) return bt.groupValues[1] to bt.groupValues[2].trim()
        val td = tildeFenceRegex.matchEntire(line)
        if (td != null) return td.groupValues[1] to td.groupValues[2].trim()
        return null
    }

    private fun trimTrailingHeadingHashes(raw: String): String {
        var end = raw.length
        while (end > 0 && raw[end - 1].isWhitespace()) end--
        var hashEnd = end
        while (hashEnd > 0 && raw[hashEnd - 1] == '#') hashEnd--
        return if (hashEnd < end && (hashEnd == 0 || raw[hashEnd - 1].isWhitespace())) {
            raw.substring(0, hashEnd).trimEnd()
        } else {
            raw.substring(0, end)
        }
    }

    private fun parseLines(lines: List<String>, depth: Int): List<MdBlock> {
        val out = mutableListOf<MdBlock>()
        var i = 0
        while (i < lines.size && out.size < MAX_BLOCKS) {
            val line = lines[i]
            if (line.isBlank()) {
                i++
                continue
            }

            // Fenced code block (3+ backticks or tildes; supports nested ``` inside ````).
            val fence = matchFenceOpen(line)
            if (fence != null) {
                val (marker, lang) = fence
                val fenceChar = marker[0]
                val fenceLen = marker.length
                val buf = mutableListOf<String>()
                i++
                while (i < lines.size) {
                    val cur = lines[i].trimEnd()
                    val stripped = cur.trimStart()
                    if (stripped.length >= fenceLen && stripped.all { it == fenceChar } &&
                        cur.length - stripped.length <= 3
                    ) {
                        i++
                        break
                    }
                    buf.add(lines[i])
                    i++
                }
                out.add(MdBlock.CodeBlock(language = lang, code = buf.joinToString("\n")))
                continue
            }

            // ATX Heading
            val headingMatch = headingRegex.matchEntire(line)
            if (headingMatch != null) {
                val level = headingMatch.groupValues[1].length
                val text = trimTrailingHeadingHashes(headingMatch.groupValues[2])
                out.add(MdBlock.Heading(level, parseInline(text, 0, inLink = false)))
                i++
                continue
            }

            // Horizontal rule
            if (hrRegex.matches(line.trimEnd())) {
                out.add(MdBlock.HorizontalRule)
                i++
                continue
            }

            // Blockquote
            if (line.trimStart().startsWith('>')) {
                val quoteLines = mutableListOf<String>()
                while (i < lines.size && lines[i].trimStart().startsWith('>')) {
                    val after = lines[i].trimStart().substring(1)
                    quoteLines.add(if (after.startsWith(' ')) after.substring(1) else after)
                    i++
                }
                val inner = if (depth < MAX_QUOTE_DEPTH) {
                    parseLines(quoteLines, depth + 1)
                } else {
                    listOf(MdBlock.Paragraph(listOf(MdInline.Text(quoteLines.joinToString("\n")))))
                }
                out.add(MdBlock.BlockQuote(inner))
                continue
            }

            // GFM Table
            if (isTableStart(lines, i)) {
                val headers = splitTableRow(line).map { parseInline(it, 0, inLink = false) }
                i += 2
                val rows = mutableListOf<List<List<MdInline>>>()
                while (i < lines.size && lines[i].contains('|') && lines[i].isNotBlank() && rows.size < 200) {
                    rows.add(splitTableRow(lines[i]).map { parseInline(it, 0, inLink = false) })
                    i++
                }
                out.add(MdBlock.Table(headers, rows))
                continue
            }

            // Bullet list
            if (bulletRegex.matches(line)) {
                val items = mutableListOf<List<MdInline>>()
                while (i < lines.size) {
                    val m = bulletRegex.matchEntire(lines[i]) ?: break
                    items.add(parseInline(m.groupValues[1].trim(), 0, inLink = false))
                    i++
                }
                out.add(MdBlock.BulletList(items))
                continue
            }

            // Ordered list — groupValues[1] is the ordinal number, groupValues[2] is the item text!
            val firstOrd = orderedRegex.matchEntire(line)
            if (firstOrd != null) {
                val start = firstOrd.groupValues[1].toIntOrNull() ?: 1
                val items = mutableListOf<List<MdInline>>()
                while (i < lines.size) {
                    val m = orderedRegex.matchEntire(lines[i]) ?: break
                    items.add(parseInline(m.groupValues[2].trim(), 0, inLink = false))
                    i++
                }
                out.add(MdBlock.OrderedList(start, items))
                continue
            }

            // Paragraph (accumulate until blank line or next block opener)
            val para = mutableListOf<String>()
            while (i < lines.size && lines[i].isNotBlank()) {
                val cur = lines[i]
                if (para.isNotEmpty() && (
                        matchFenceOpen(cur) != null ||
                            headingRegex.matches(cur) ||
                            hrRegex.matches(cur.trimEnd()) ||
                            cur.trimStart().startsWith('>') ||
                            bulletRegex.matches(cur) ||
                            orderedRegex.matches(cur) ||
                            isTableStart(lines, i)
                        )
                ) {
                    break
                }
                para.add(cur)
                i++
            }
            out.add(MdBlock.Paragraph(parseInline(para.joinToString("\n"), 0, inLink = false)))
        }
        return out
    }

    private fun isTableStart(lines: List<String>, index: Int): Boolean =
        index + 1 < lines.size && lines[index].contains('|') && tableSepRegex.matches(lines[index + 1])

    /** Splits a GFM table row respecting inline backtick spans and escaped `\|`. */
    private fun splitTableRow(line: String): List<String> {
        var trimmed = line.trim()
        if (trimmed.startsWith('|')) trimmed = trimmed.substring(1)
        if (trimmed.endsWith('|') && !trimmed.endsWith("\\|")) {
            trimmed = trimmed.substring(0, trimmed.length - 1)
        }
        val cells = mutableListOf<String>()
        val buf = StringBuilder()
        var i = 0
        while (i < trimmed.length) {
            val ch = trimmed[i]
            if (ch == '\\' && i + 1 < trimmed.length && trimmed[i + 1] == '|') {
                buf.append('|')
                i += 2
                continue
            }
            if (ch == '`') {
                var ticks = 0
                while (i + ticks < trimmed.length && trimmed[i + ticks] == '`') ticks++
                val close = findExactTickClose(trimmed, i + ticks, ticks)
                if (close != -1) {
                    buf.append(trimmed, i, close + ticks)
                    i = close + ticks
                    continue
                }
                buf.append(trimmed, i, i + ticks)
                i += ticks
                continue
            }
            if (ch == '|') {
                cells.add(buf.toString().trim())
                buf.setLength(0)
                i++
                continue
            }
            buf.append(ch)
            i++
        }
        cells.add(buf.toString().trim())
        return cells
    }

    fun parseInline(input: String, depth: Int = 0, inLink: Boolean = false): List<MdInline> {
        if (input.isEmpty()) return emptyList()
        if (depth >= MAX_INLINE_DEPTH || input.length > MAX_INLINE_CHARS) {
            return listOf(MdInline.Text(input))
        }

        val out = mutableListOf<MdInline>()
        val textBuf = StringBuilder()
        fun flushText() {
            if (textBuf.isNotEmpty()) {
                out.add(MdInline.Text(textBuf.toString()))
                textBuf.setLength(0)
            }
        }

        // Memoize unmatched delimiters so adversarial strings stay strictly O(N)!
        val failedTickLengths = mutableSetOf<Int>()
        var noMoreCloseBracket = false
        var noMoreCloseParen = false
        var noMoreDoubleStar = false
        var noMoreDoubleUnder = false
        var noMoreStrike = false
        var noMoreSingleStar = false
        var noMoreSingleUnder = false
        val scanBudget = intArrayOf((input.length * 8).coerceIn(4_096, 65_536))

        var i = 0
        val n = input.length
        while (i < n) {
            val ch = input[i]

            // Backslash escape for ASCII punctuation
            if (ch == '\\' && i + 1 < n && input[i + 1] in """\*_`[]()~#+-|.!>""") {
                textBuf.append(input[i + 1])
                i += 2
                continue
            }

            // Multi-backtick inline code span
            if (ch == '`') {
                var ticks = 0
                while (i + ticks < n && input[i + ticks] == '`') ticks++
                val close = if (ticks in failedTickLengths) -1 else findExactTickClose(input, i + ticks, ticks)
                if (close != -1) {
                    flushText()
                    var raw = input.substring(i + ticks, close)
                    if (raw.length >= 2 && raw.startsWith(' ') && raw.endsWith(' ') && raw.any { it != ' ' }) {
                        raw = raw.substring(1, raw.length - 1)
                    }
                    out.add(MdInline.Code(raw))
                    i = close + ticks
                    continue
                }
                failedTickLengths.add(ticks)
                textBuf.append(input, i, i + ticks)
                i += ticks
                continue
            }

            // Image ![alt](url) -> render safe plain label `[alt]` (no remote image tracking/loading)
            if (ch == '!' && !noMoreCloseBracket && scanBudget[0] > 0 && i + 1 < n && input[i + 1] == '[') {
                val closeBracket = findMatchingBracket(input, i + 1, scanBudget)
                if (closeBracket == -1) {
                    noMoreCloseBracket = true
                } else if (!noMoreCloseParen && closeBracket + 1 < n && input[closeBracket + 1] == '(') {
                    val closeParen = findClosingParen(input, closeBracket + 1, scanBudget)
                    if (closeParen == -1) {
                        noMoreCloseParen = true
                    } else {
                        val alt = input.substring(i + 2, closeBracket).trim().ifEmpty { "image" }
                        textBuf.append('[').append(alt).append(']')
                        i = closeParen + 1
                        continue
                    }
                }
            }

            // Link [label](url ["title"]) — forbid nested links to prevent link spoofing!
            if (ch == '[' && !inLink && !noMoreCloseBracket && scanBudget[0] > 0) {
                val closeBracket = findMatchingBracket(input, i, scanBudget)
                if (closeBracket == -1) {
                    noMoreCloseBracket = true
                } else if (!noMoreCloseParen && closeBracket + 1 < n && input[closeBracket + 1] == '(') {
                    val closeParen = findClosingParen(input, closeBracket + 1, scanBudget)
                    if (closeParen == -1) {
                        noMoreCloseParen = true
                    } else {
                        val labelRaw = input.substring(i + 1, closeBracket)
                        val urlRaw = extractLinkDestination(input.substring(closeBracket + 2, closeParen))
                        flushText()
                        val labelNodes = parseInline(labelRaw, depth + 1, inLink = true)
                        if (UrlSecurity.isSafeExternalUrl(urlRaw, allowMailto = true)) {
                            out.add(MdInline.Link(labelNodes, urlRaw))
                        } else {
                            out.addAll(labelNodes)
                        }
                        i = closeParen + 1
                        continue
                    }
                }
            }

            // Strikethrough ~~text~~
            if (ch == '~' && !noMoreStrike && i + 1 < n && input[i + 1] == '~') {
                val close = findDoubleMarkerClose(input, i + 2, '~')
                if (close > i + 2) {
                    flushText()
                    out.add(MdInline.Strike(parseInline(input.substring(i + 2, close), depth + 1, inLink)))
                    i = close + 2
                    continue
                }
                if (close == -1) noMoreStrike = true
            }

            // Bold **text** or __text__
            if ((ch == '*' || ch == '_') && i + 1 < n && input[i + 1] == ch) {
                val blocked = if (ch == '*') noMoreDoubleStar else noMoreDoubleUnder
                if (!blocked) {
                    val close = findDoubleMarkerClose(input, i + 2, ch)
                    if (close > i + 2) {
                        flushText()
                        out.add(MdInline.Bold(parseInline(input.substring(i + 2, close), depth + 1, inLink)))
                        i = close + 2
                        continue
                    }
                    if (close == -1) {
                        if (ch == '*') noMoreDoubleStar = true else noMoreDoubleUnder = true
                    }
                }
            }

            // Italic *text* or _text_ (avoid splitting snake_case words)
            if (ch == '*' || (ch == '_' && (i == 0 || !input[i - 1].isLetterOrDigit()))) {
                val blocked = if (ch == '*') noMoreSingleStar else noMoreSingleUnder
                if (!blocked) {
                    val close = findItalicClose(input, i + 1, ch)
                    if (close > i + 1) {
                        flushText()
                        out.add(MdInline.Italic(parseInline(input.substring(i + 1, close), depth + 1, inLink)))
                        i = close + 1
                        continue
                    }
                    if (close == -1 && i + 1 < n && !input[i + 1].isWhitespace()) {
                        if (ch == '*') noMoreSingleStar = true else noMoreSingleUnder = true
                    }
                }
            }

            textBuf.append(ch)
            i++
        }
        flushText()
        return out
    }

    /** Extracts destination URL from `[label](<url> "title")` or `[label](url "title")`. */
    private fun extractLinkDestination(raw: String): String {
        val trimmed = raw.trim()
        if (trimmed.startsWith('<')) {
            val end = trimmed.indexOf('>')
            if (end > 1) return trimmed.substring(1, end).trim()
        }
        val ws = trimmed.indexOfFirst { it.isWhitespace() }
        return if (ws > 0) trimmed.substring(0, ws) else trimmed
    }

    private fun skipCodeSpan(s: String, start: Int): Int {
        var ticks = 0
        while (start + ticks < s.length && s[start + ticks] == '`') ticks++
        val close = findExactTickClose(s, start + ticks, ticks)
        return if (close != -1) close + ticks else start + ticks
    }

    private fun findExactTickClose(s: String, start: Int, count: Int): Int {
        var idx = start
        while (idx < s.length) {
            if (s[idx] == '`') {
                var run = 0
                while (idx + run < s.length && s[idx + run] == '`') run++
                if (run == count) return idx
                idx += run
            } else {
                idx++
            }
        }
        return -1
    }

    private fun findMatchingBracket(s: String, open: Int, budget: IntArray): Int {
        var depth = 0
        var i = open
        while (i < s.length) {
            if (--budget[0] <= 0) return -1
            when (s[i]) {
                '\\' -> i += 2
                '`' -> {
                    val next = skipCodeSpan(s, i)
                    budget[0] -= (next - i)
                    i = next
                }
                '[' -> {
                    depth++
                    i++
                }
                ']' -> {
                    depth--
                    if (depth == 0) return i
                    i++
                }
                else -> i++
            }
        }
        return -1
    }

    private fun findClosingParen(s: String, open: Int, budget: IntArray): Int {
        var depth = 0
        var i = open
        while (i < s.length) {
            if (--budget[0] <= 0) return -1
            when (s[i]) {
                '\\' -> i += 2
                '(' -> {
                    depth++
                    i++
                }
                ')' -> {
                    depth--
                    if (depth == 0) return i
                    i++
                }
                '\n' -> return -1
                else -> i++
            }
        }
        return -1
    }

    private fun findDoubleMarkerClose(s: String, start: Int, marker: Char): Int {
        var i = start
        while (i + 1 < s.length) {
            when (s[i]) {
                '\\' -> i += 2
                '`' -> i = skipCodeSpan(s, i)
                marker -> {
                    if (s[i + 1] == marker) return i
                    i++
                }
                else -> i++
            }
        }
        return -1
    }

    private fun findItalicClose(s: String, start: Int, marker: Char): Int {
        if (start >= s.length || s[start].isWhitespace()) return -1
        var i = start
        while (i < s.length) {
            if (s[i] == '\\') {
                i += 2
                continue
            }
            if (s[i] == '`') {
                i = skipCodeSpan(s, i)
                continue
            }
            if (s[i] == marker && !s[i - 1].isWhitespace()) {
                val doubled = i + 1 < s.length && s[i + 1] == marker
                val midWord = marker == '_' && i + 1 < s.length && s[i + 1].isLetterOrDigit()
                if (!doubled && !midWord) return i
            }
            i++
        }
        return -1
    }
}
