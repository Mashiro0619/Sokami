package com.mashiro.sokami.ui.markdown

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.util.LruCache
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.shrinkVertically
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.DisableSelection
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import com.mashiro.sokami.core.MessageText
import kotlinx.collections.immutable.persistentListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.mashiro.sokami.ui.R
import com.mashiro.sokami.ui.kit.SokamiIconButton
import com.mashiro.sokami.ui.kit.SokamiIcons
import com.mashiro.sokami.ui.theme.LocalReducedMotion
import com.mashiro.sokami.ui.theme.LocalSokamiColors
import com.mashiro.sokami.ui.theme.LocalSokamiHaptics
import com.mashiro.sokami.ui.theme.SokamiDisplayFontFamily
import com.mashiro.sokami.ui.theme.SokamiMonoFontFamily
import com.mashiro.sokami.ui.theme.SokamiMotion
import com.mashiro.sokami.ui.theme.tabularNums
import com.mikepenz.markdown.annotator.annotatorSettings
import com.mikepenz.markdown.annotator.buildMarkdownAnnotatedString
import com.mikepenz.markdown.coil3.Coil3ImageTransformerImpl
import com.mikepenz.markdown.compose.LocalMarkdownComponents
import com.mikepenz.markdown.compose.MarkdownElement
import com.mikepenz.markdown.compose.components.markdownComponents
import com.mikepenz.markdown.compose.elements.MarkdownBulletList
import com.mikepenz.markdown.compose.elements.MarkdownOrderedList
import com.mikepenz.markdown.compose.elements.MarkdownTableBasicText
import com.mikepenz.markdown.compose.elements.MarkdownText
import com.mikepenz.markdown.compose.elements.listDepth
import com.mikepenz.markdown.compose.extendedspans.ExtendedSpans
import com.mikepenz.markdown.compose.extendedspans.RoundedCornerSpanPainter
import com.mikepenz.markdown.m3.Markdown
import com.mikepenz.markdown.m3.elements.MarkdownCheckBox
import com.mikepenz.markdown.m3.markdownColor
import com.mikepenz.markdown.m3.markdownTypography
import com.mikepenz.markdown.model.markdownAnimations
import com.mikepenz.markdown.model.markdownAnnotator
import com.mikepenz.markdown.model.markdownAnnotatorConfig
import com.mikepenz.markdown.model.markdownExtendedSpans
import com.mikepenz.markdown.model.markdownPadding
import com.mikepenz.markdown.model.parseMarkdown
import dev.snipme.highlights.Highlights
import dev.snipme.highlights.model.BoldHighlight
import dev.snipme.highlights.model.ColorHighlight
import dev.snipme.highlights.model.SyntaxLanguage
import dev.snipme.highlights.model.SyntaxThemes
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.intellij.markdown.ast.ASTNode
import org.intellij.markdown.ast.findChildOfType
import org.intellij.markdown.ast.getTextInNode
import org.intellij.markdown.flavours.gfm.GFMElementTypes
import org.intellij.markdown.flavours.gfm.GFMFlavourDescriptor
import org.intellij.markdown.flavours.gfm.GFMTokenTypes
import org.intellij.markdown.MarkdownTokenTypes

/** Copies plain text to Android clipboard cleanly (Android 14+ shows system copy confirmation). */
fun copyToClipboard(context: Context, label: String, text: String): Boolean = runCatching {
    val cm = context.getSystemService(ClipboardManager::class.java) ?: return false
    cm.setPrimaryClip(ClipData.newPlainText(label, text))
    true
}.getOrDefault(false)

/**
 * CommonMark opening fence check: 3+ `` ` `` or `~`, where backtick info strings MUST NOT contain `` ` ``
 * (prevents single-line inline triple-backtick code spans like ```` ```foo``` ```` from opening a fence).
 */
private fun parseOpeningFence(trimmedLine: String): Pair<Char, Int>? {
    if (trimmedLine.length < 3) return null
    val ch = trimmedLine[0]
    if (ch != '`' && ch != '~') return null
    val len = trimmedLine.takeWhile { it == ch }.length
    if (len < 3) return null
    if (ch == '`' && trimmedLine.indexOf('`', startIndex = len) >= 0) return null
    return ch to len
}

private fun isClosingFence(trimmedLine: String, fenceChar: Char, fenceLen: Int): Boolean {
    if (trimmedLine.length < fenceLen || trimmedLine[0] != fenceChar) return false
    var i = 0
    while (i < trimmedLine.length && trimmedLine[i] == fenceChar) i++
    if (i < fenceLen) return false
    while (i < trimmedLine.length) {
        if (!trimmedLine[i].isWhitespace()) return false
        i++
    }
    return true
}

private val ORDERED_LIST_PREFIX = Regex("""^\d{1,9}[.)]\s+""")

private fun isListLine(trimmedLine: String): Boolean =
    trimmedLine.startsWith("- ") ||
        trimmedLine.startsWith("* ") ||
        trimmedLine.startsWith("+ ") ||
        ORDERED_LIST_PREFIX.containsMatchIn(trimmedLine)

/**
 * Returns true if the next non-blank line continues a loose list or multi-paragraph blockquote,
 * so blank lines inside those structures do NOT shatter them into disconnected Markdown chunks.
 */
private fun shouldKeepAcrossBlankLine(
    prevNonBlankLine: String,
    lines: List<String>,
    blankIdx: Int,
): Boolean {
    var nextIdx = blankIdx + 1
    while (nextIdx < lines.size && lines[nextIdx].trim().isEmpty()) nextIdx++
    if (nextIdx >= lines.size) return false
    val nextRaw = lines[nextIdx]
    val nextTrim = nextRaw.trimStart()
    val prevTrim = prevNonBlankLine.trimStart()
    if (prevTrim.startsWith(">") && nextTrim.startsWith(">")) return true
    val prevWasList = isListLine(prevTrim) || prevNonBlankLine.startsWith("  ") || prevNonBlankLine.startsWith("\t")
    if (prevWasList && (isListLine(nextTrim) || nextRaw.startsWith("  ") || nextRaw.startsWith("\t"))) return true
    return false
}

/**
 * Splits a streaming Markdown document into `(stablePrefix, activeTail)` at the last top-level
 * blank-line boundary that is NOT inside an unclosed fenced code block (```` ``` ```` / `~~~`)
 * or inside a loose list / multi-paragraph blockquote.
 */
fun splitStableMarkdownPrefix(markdown: String): Pair<String, String> {
    if (markdown.length < 320) return "" to markdown
    var inFence = false
    var fenceChar = '`'
    var fenceLen = 0
    var lastSplitIndex = -1
    var pos = 0
    var prevNonBlank = ""
    val lines = markdown.split('\n')
    for (i in lines.indices) {
        val line = lines[i]
        val trimmed = line.trimStart()
        if (!inFence) {
            val opened = parseOpeningFence(trimmed)
            if (opened != null) {
                fenceChar = opened.first
                fenceLen = opened.second
                inFence = true
                prevNonBlank = line
            } else if (trimmed.isEmpty()) {
                if (i > 0 && i < lines.lastIndex && !shouldKeepAcrossBlankLine(prevNonBlank, lines, i)) {
                    lastSplitIndex = pos + line.length + 1
                }
            } else {
                prevNonBlank = line
            }
        } else {
            if (isClosingFence(trimmed, fenceChar, fenceLen)) {
                inFence = false
            }
            if (trimmed.isNotEmpty()) prevNonBlank = line
        }
        pos += line.length + 1
    }
    if (lastSplitIndex <= 0 || lastSplitIndex >= markdown.length) return "" to markdown
    return markdown.substring(0, lastSplitIndex) to markdown.substring(lastSplitIndex)
}

/**
 * Splits a Markdown document into deterministic top-level blocks at blank-line boundaries
 * outside fenced code blocks (```` ``` ```` / `~~~`), preserving loose lists and multi-paragraph blockquotes.
 * Because the split is identical during and after streaming, completed blocks stay 100% immutable
 * (hitting `remember(blockText)` cache with zero re-parse and zero teardown jump when streaming ends).
 */
fun splitTopLevelMarkdownBlocks(markdown: String): List<String> = splitMarkdownBlocks(markdown, null)

private fun splitMarkdownBlocks(markdown: String, starts: MutableList<Int>?): List<String> {
    if (markdown.isEmpty()) return emptyList()
    val blocks = ArrayList<String>()
    val cur = StringBuilder()
    var inFence = false
    var fenceChar = '`'
    var fenceLen = 0
    var prevNonBlank = ""
    var start = 0
    var offset = 0

    fun flushCurrent() {
        val text = cur.toString().trim('\n', '\r')
        if (text.isNotEmpty()) {
            blocks.add(text)
            starts?.add(start)
        }
        cur.setLength(0)
    }

    val lines = markdown.split('\n')
    for (i in lines.indices) {
        val line = lines[i]
        if (cur.isEmpty()) start = offset
        offset += line.length + 1
        val trimmed = line.trimStart()
        if (!inFence) {
            val opened = parseOpeningFence(trimmed)
            if (opened != null) {
                fenceChar = opened.first
                fenceLen = opened.second
                inFence = true
                if (cur.isNotEmpty()) cur.append('\n')
                cur.append(line)
                prevNonBlank = line
            } else if (trimmed.isEmpty()) {
                if (cur.isNotEmpty() && shouldKeepAcrossBlankLine(prevNonBlank, lines, i)) {
                    cur.append('\n')
                } else {
                    flushCurrent()
                }
            } else {
                if (cur.isNotEmpty()) cur.append('\n')
                cur.append(line)
                prevNonBlank = line
            }
        } else {
            if (cur.isNotEmpty()) cur.append('\n')
            cur.append(line)
            if (isClosingFence(trimmed, fenceChar, fenceLen)) {
                inFence = false
            }
            if (trimmed.isNotEmpty()) prevNonBlank = line
        }
    }
    flushCurrent()
    return blocks
}

/** Keep one prior block open: the next token can turn a partial list marker into a continuation. */
internal class MarkdownProjection {
    private var previous: MessageText? = null
    private var completed = persistentListOf<String>()
    private var offset = 0

    fun blocks(content: MessageText): List<String> {
        if (previous?.let(content::continues) != true) {
            completed = persistentListOf()
            offset = 0
        }
        val starts = mutableListOf<Int>()
        val tail = splitMarkdownBlocks(content.from(offset), starts)
        val result = completed.addingAll(tail)
        if (starts.size > 2) {
            val count = starts.size - 2
            completed = completed.addingAll(tail.subList(0, count))
            offset += starts[count]
        }
        previous = content
        return result
    }
}

/**
 * Browser auto-layout column width solver (pure: px in, px out).
 * Adapted from DSH-Android (Apache-2.0, `MarkdownTable.kt`), eliminating `multiplatform-markdown-renderer`'s
 * fixed 160dp / single-line truncated cell limitation.
 */
object TableColumns {
    fun widths(min: IntArray, max: IntArray, avail: Int, floor: Int, cap: Int, readable: Int): IntArray {
        val n = min.size
        if (n == 0) return IntArray(0)
        val want = IntArray(n) { maxOf(min[it].coerceAtMost(cap), max[it].coerceAtMost(cap)) }
        val low = IntArray(n) { maxOf(min[it], minOf(max[it], floor)).coerceAtMost(want[it]) }
        if (avail <= 0) return want
        val sumWant = want.sum()
        if (sumWant <= avail) return spread(want, avail - sumWant, want)
        val sumLow = low.sum()
        if (sumLow <= avail) return spread(low, avail - sumLow, IntArray(n) { want[it] - low[it] })
        return IntArray(n) { maxOf(low[it], minOf(want[it], readable)) }
    }

    private fun spread(base: IntArray, extra: Int, weights: IntArray): IntArray {
        val total = weights.sumOf { it.toLong() }
        if (extra <= 0 || total <= 0L) return base
        val out = IntArray(base.size) { base[it] + (extra.toLong() * weights[it] / total).toInt() }
        val last = weights.indexOfLast { it > 0 }
        if (last >= 0) {
            out[last] += base.sum() + extra - out.sum()
        }
        return out
    }
}

private fun parseGfmColumnAlignments(content: String, tableNode: ASTNode, cols: Int): List<TextAlign> {
    val sepNode = tableNode.children.firstOrNull { it.type == GFMTokenTypes.TABLE_SEPARATOR }
        ?: return List(cols) { TextAlign.Start }
    val raw = sepNode.getTextInNode(content).toString().trim().trim('|')
    val parts = raw.split('|')
    return List(cols) { idx ->
        val token = parts.getOrNull(idx)?.trim().orEmpty()
        val left = token.startsWith(':')
        val right = token.endsWith(':')
        when {
            left && right -> TextAlign.Center
            right -> TextAlign.End
            else -> TextAlign.Start
        }
    }
}

@Composable
internal fun SokamiMarkdownTable(content: String, node: ASTNode, style: TextStyle) {
    val semantic = LocalSokamiColors.current
    val cs = MaterialTheme.colorScheme
    val rowNodes = remember(node) {
        node.children
            .filter { it.type == GFMElementTypes.HEADER || it.type == GFMElementTypes.ROW }
    }
    val cols = rowNodes.firstOrNull()?.children?.count { it.type == GFMTokenTypes.CELL } ?: 0
    if (cols == 0) return
    val virtual = rowNodes.size > 48 || rowNodes.size.toLong() * cols > 320
    val rows = remember(rowNodes, virtual) {
        if (virtual) emptyList() else rowNodes.map { r -> r.children.filter { it.type == GFMTokenTypes.CELL } }
    }
    val alignments = remember(content, node, cols) { parseGfmColumnAlignments(content, node, cols) }
    val baseCellStyle = style.tabularNums()
    val headerStyle = baseCellStyle.copy(fontWeight = FontWeight.SemiBold, color = cs.onSurface)
    val headerBg = if (semantic.isDark) cs.surfaceContainerHigh else semantic.codeHeaderBg
    val zebraBg = if (semantic.isDark) cs.surfaceContainerLow else semantic.cardSurfaceSubtle

    Surface(
        modifier = Modifier.fillMaxWidth(),
        shape = RoundedCornerShape(16.dp),
        color = semantic.cardSurface,
        border = BorderStroke(if (semantic.isDark) 1.dp else 0.75.dp, semantic.border),
    ) {
        BoxWithConstraints(Modifier.fillMaxWidth()) {
            val avail = if (constraints.hasBoundedWidth) constraints.maxWidth else 0
            val tableScrollState = rememberScrollState()
            val columnWidth = if (avail == 0) 156.dp else (maxWidth / cols).coerceAtLeast(96.dp)
            Box(Modifier.fillMaxWidth()) {
                Box(Modifier.horizontalScroll(tableScrollState)) {
                    if (virtual) {
                        LazyColumn(Modifier.heightIn(max = 460.dp)) {
                            items(count = rowNodes.size, key = { it }) { r ->
                                val cells = remember(rowNodes[r]) { rowNodes[r].children.filter { it.type == GFMTokenTypes.CELL } }
                                val background = when {
                                    r == 0 -> headerBg
                                    r % 2 == 0 -> zebraBg
                                    else -> Color.Transparent
                                }
                                Row(Modifier.background(background), verticalAlignment = Alignment.CenterVertically) {
                                    repeat(cols) { col ->
                                        val align = alignments[col]
                                        Box(
                                            modifier = Modifier.width(columnWidth).padding(horizontal = 12.dp, vertical = 9.dp),
                                            contentAlignment = when (align) {
                                                TextAlign.Center -> Alignment.Center
                                                TextAlign.End -> Alignment.CenterEnd
                                                else -> Alignment.CenterStart
                                            },
                                        ) {
                                            cells.getOrNull(col)?.let { cell ->
                                                MarkdownTableBasicText(
                                                    content = content,
                                                    cell = cell,
                                                    style = (if (r == 0) headerStyle else baseCellStyle).copy(textAlign = align),
                                                    maxLines = Int.MAX_VALUE,
                                                    overflow = TextOverflow.Clip,
                                                )
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    } else Layout(
                        content = {
                            // Full-row background bands so multi-line cells never leave stepped gaps
                            rows.indices.forEach { r ->
                                Box(
                                    Modifier.background(
                                        when {
                                            r == 0 -> headerBg
                                            r % 2 == 0 -> zebraBg
                                            else -> Color.Transparent
                                        },
                                    ),
                                )
                            }
                            rows.forEachIndexed { r, cells ->
                                repeat(cols) { col ->
                                    val align = alignments[col]
                                    val boxAlign = when (align) {
                                        TextAlign.Center -> Alignment.Center
                                        TextAlign.End -> Alignment.CenterEnd
                                        else -> Alignment.CenterStart
                                    }
                                    Box(
                                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 9.dp),
                                        contentAlignment = boxAlign,
                                    ) {
                                        cells.getOrNull(col)?.let { cellNode ->
                                            MarkdownTableBasicText(
                                                content = content,
                                                cell = cellNode,
                                                style = (if (r == 0) headerStyle else baseCellStyle).copy(textAlign = align),
                                                maxLines = Int.MAX_VALUE,
                                                overflow = TextOverflow.Clip,
                                            )
                                        }
                                    }
                                }
                            }
                            repeat((rows.size - 1).coerceAtLeast(0)) { idx ->
                                Box(
                                    Modifier.background(
                                        if (idx == 0) cs.outlineVariant.copy(alpha = 0.75f) else semantic.border,
                                    ),
                                )
                            }
                        },
                    ) { measurables, _ ->
                        val rowBgMeasurables = measurables.subList(0, rows.size)
                        val cellStart = rows.size
                        val cellEnd = cellStart + rows.size * cols
                        val cells = measurables.subList(cellStart, cellEnd)
                        val dividers = measurables.subList(cellEnd, measurables.size)
                        val min = IntArray(cols)
                        val max = IntArray(cols)
                        cells.forEachIndexed { i, m ->
                            val col = i % cols
                            min[col] = maxOf(min[col], m.minIntrinsicWidth(Constraints.Infinity))
                            max[col] = maxOf(max[col], m.maxIntrinsicWidth(Constraints.Infinity))
                        }
                        val widths = TableColumns.widths(
                            min = min,
                            max = max,
                            avail = avail,
                            floor = 72.dp.roundToPx(),
                            cap = 320.dp.roundToPx(),
                            readable = 200.dp.roundToPx(),
                        )
                        val width = widths.sum()
                        val placed = cells.mapIndexed { i, m -> m.measure(Constraints.fixedWidth(widths[i % cols])) }
                        val rowHeights = IntArray(rows.size) { r -> (0 until cols).maxOf { placed[r * cols + it].height } }
                        val placedRowBgs = rowBgMeasurables.mapIndexed { r, m ->
                            m.measure(Constraints.fixed(width, rowHeights[r]))
                        }
                        val headerLinePx = maxOf(1, 1.dp.roundToPx())
                        val bodyLinePx = maxOf(1, (0.5f).dp.roundToPx())
                        val lines = dividers.mapIndexed { idx, m ->
                            m.measure(Constraints.fixed(width, if (idx == 0) headerLinePx else bodyLinePx))
                        }
                        val totalDividerH = lines.sumOf { it.height }
                        layout(width, rowHeights.sum() + totalDividerH) {
                            var y = 0
                            rowHeights.forEachIndexed { r, h ->
                                placedRowBgs[r].place(0, y)
                                var x = 0
                                repeat(cols) { col ->
                                    placed[r * cols + col].place(x, y)
                                    x += widths[col]
                                }
                                y += h
                                lines.getOrNull(r)?.let {
                                    it.place(0, y)
                                    y += it.height
                                }
                            }
                        }
                    }
                }
                if (tableScrollState.canScrollBackward || tableScrollState.canScrollForward) {
                    val edgeTint = if (semantic.isDark) Color.Black.copy(alpha = 0.28f) else Color.Black.copy(alpha = 0.08f)
                    Box(modifier = Modifier.matchParentSize()) {
                        if (tableScrollState.canScrollBackward) {
                            Box(
                                modifier = Modifier
                                    .align(Alignment.CenterStart)
                                    .width(16.dp)
                                    .fillMaxHeight()
                                    .background(Brush.horizontalGradient(colors = listOf(edgeTint, Color.Transparent))),
                            )
                        }
                        if (tableScrollState.canScrollForward) {
                            Box(
                                modifier = Modifier
                                    .align(Alignment.CenterEnd)
                                    .width(18.dp)
                                    .fillMaxHeight()
                                    .background(Brush.horizontalGradient(colors = listOf(Color.Transparent, edgeTint))),
                            )
                        }
                    }
                }
            }
        }
    }
}

private val ATX_HEADING_REGEX = Regex("""^(#{1,6})\s+""")
private val HORIZONTAL_RULE_REGEX = Regex("""^([-*_])\s*\1\s*\1[\s\-*_]*$""")

internal fun markdownHeadingLevel(block: String): Int {
    val firstLine = block.lineSequence().firstOrNull()?.trimStart() ?: return 0
    val m = ATX_HEADING_REGEX.find(firstLine)
    if (m != null) return m.groupValues[1].length
    val secondLine = block.lineSequence().drop(1).firstOrNull()?.trim() ?: return 0
    if (secondLine.length >= 2 && secondLine.all { it == '=' }) return 1
    if (secondLine.length >= 2 && secondLine.all { it == '-' }) return 2
    return 0
}

private fun isMarkdownDividerBlock(block: String): Boolean {
    val trimmed = block.trim()
    return '\n' !in trimmed && HORIZONTAL_RULE_REGEX.matches(trimmed)
}

internal fun computeMarkdownBlockGap(prevBlock: String, currentBlock: String, compact: Boolean): Dp {
    val prevHeading = markdownHeadingLevel(prevBlock)
    val currHeading = markdownHeadingLevel(currentBlock)
    return when {
        // Heading binds tightly to the content immediately following it ("组内近")
        prevHeading > 0 && currHeading == 0 -> if (compact) 3.dp else 5.dp
        // Generous breathing space BEFORE new section headings ("组间远")
        currHeading in 1..2 -> if (compact) 12.dp else 18.dp
        currHeading == 3 -> if (compact) 10.dp else 14.dp
        currHeading >= 4 -> if (compact) 8.dp else 12.dp
        isMarkdownDividerBlock(prevBlock) || isMarkdownDividerBlock(currentBlock) -> if (compact) 8.dp else 12.dp
        else -> if (compact) 6.dp else 10.dp
    }
}

/**
 * Zero-flicker Material 3 Expressive Markdown renderer:
 * - Splits document into deterministic top-level blocks so completed paragraphs/code blocks never re-parse
 * - Computes Gestalt proximity spacing (generous top margin before headings, tight gap below headings)
 * - Renders rounded padded inline-code chips (`RoundedCornerSpanPainter`), tinted blockquotes, aligned lists,
 *   browser auto-layout GFM tables (`SokamiMarkdownTable`), syntax-highlighted code cards, and Coil3 images
 */
@Composable
fun SokamiMarkdown(
    text: String,
    modifier: Modifier = Modifier,
    streaming: Boolean = false,
    compact: Boolean = false,
    scale: Float = 1.0f,
    color: Color = MaterialTheme.colorScheme.onSurface,
    softBreaks: Boolean = false,
    highlightQuery: String? = null,
) {
    val blocks = remember(text) { splitTopLevelMarkdownBlocks(text) }
    MarkdownBlocks(blocks, modifier, streaming, compact, scale, color, softBreaks, highlightQuery)
}

@Composable
internal fun SokamiMarkdown(
    text: MessageText,
    modifier: Modifier,
    streaming: Boolean,
    scale: Float,
    highlightQuery: String? = null,
) {
    val projection = remember { MarkdownProjection() }
    val blocks = remember(text) { projection.blocks(text) }
    MarkdownBlocks(blocks, modifier, streaming, false, scale, MaterialTheme.colorScheme.onSurface, false, highlightQuery)
}

@Composable
private fun MarkdownBlocks(
    blocks: List<String>, modifier: Modifier, streaming: Boolean, compact: Boolean, scale: Float,
    color: Color, softBreaks: Boolean, highlightQuery: String?,
) {
    if (blocks.isEmpty()) return
    Column(modifier = modifier) {
        blocks.forEachIndexed { idx, block ->
            if (idx > 0) {
                Spacer(Modifier.height(computeMarkdownBlockGap(blocks[idx - 1], block, compact)))
            }
            val isTailStreaming = streaming && idx == blocks.lastIndex
            key(idx) {
                SokamiMarkdownChunk(
                    text = block,
                    streaming = isTailStreaming,
                    compact = compact,
                    scale = scale,
                    color = color,
                    softBreaks = softBreaks,
                    highlightQuery = highlightQuery,
                )
            }
        }
    }
}

private val SHARED_GFM_FLAVOUR = GFMFlavourDescriptor()

@Composable
private fun SokamiMarkdownBlockQuote(content: String, node: ASTNode) {
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current
    val components = LocalMarkdownComponents.current
    val barColor = cs.primary.copy(alpha = 0.72f)
    // Draw the 3dp accent bar in drawBehind (zero IntrinsicSize.Min!) so nested GFM tables
    // (which use BoxWithConstraints / SubcomposeLayout) never throw an intrinsic measurement crash!
    Surface(
        modifier = Modifier.fillMaxWidth(),
        shape = RoundedCornerShape(topStart = 4.dp, bottomStart = 4.dp, topEnd = 12.dp, bottomEnd = 12.dp),
        color = semantic.cardSurfaceSubtle,
        border = BorderStroke(0.5.dp, semantic.border),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .drawBehind {
                    drawRect(
                        color = barColor,
                        size = Size(width = 3.dp.toPx(), height = size.height),
                    )
                }
                .padding(start = 15.dp, end = 12.dp, top = 8.dp, bottom = 8.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            node.children.forEach { child ->
                if (child.type != MarkdownTokenTypes.BLOCK_QUOTE && child.type != MarkdownTokenTypes.EOL) {
                    MarkdownElement(child, components, content)
                }
            }
        }
    }
}

@Composable
private fun HighlightedMarkdownNode(
    content: String,
    node: ASTNode,
    style: TextStyle,
    highlightQuery: String,
    highlightStyle: SpanStyle,
    contentChildType: org.intellij.markdown.IElementType? = null,
) {
    val targetNode = contentChildType?.let { node.findChildOfType(it) } ?: node
    val settings = annotatorSettings()
    val annotated = remember(content, targetNode, style, settings, highlightQuery, highlightStyle) {
        val base = content.buildMarkdownAnnotatedString(targetNode, style, settings)
        applySearchHighlight(base, highlightQuery, highlightStyle)
    }
    MarkdownText(
        content = annotated,
        node = targetNode,
        style = style,
    )
}

@Composable
private fun SokamiMarkdownChunk(
    text: String,
    streaming: Boolean,
    compact: Boolean,
    scale: Float,
    color: Color,
    softBreaks: Boolean,
    highlightQuery: String? = null,
) {
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current
    val bodyLarge = MaterialTheme.typography.bodyLarge
    val clampedScale = scale.coerceIn(0.85f, 1.35f)
    val baseSize = (if (compact) 13.5f else 15f) * clampedScale
    val baseLine = (if (compact) 21f else 24f) * clampedScale
    val body = remember(bodyLarge, baseSize, baseLine, color) {
        bodyLarge.copy(
            fontSize = baseSize.sp,
            lineHeight = baseLine.sp,
            color = color,
        )
    }
    val codeStyle = remember(clampedScale, cs.onSurface) {
        TextStyle(
            fontFamily = SokamiMonoFontFamily,
            fontSize = (12.5f * clampedScale).sp,
            lineHeight = (19f * clampedScale).sp,
            color = cs.onSurface,
        )
    }
    val parsedState = remember(text) {
        parseMarkdown(content = text, lookupLinks = true, flavour = SHARED_GFM_FLAVOUR)
    }
    val inlineCodeBg = if (semantic.isDark) {
        cs.surfaceContainerHighest
    } else {
        cs.surfaceContainerHighest.copy(alpha = 0.90f)
    }
    val mdColors = markdownColor(
        text = color,
        codeBackground = semantic.codeBg,
        inlineCodeBackground = inlineCodeBg,
        dividerColor = semantic.border,
        tableBackground = cs.surfaceContainerLow,
    )
    val mdTypography = markdownTypography(
        h1 = remember(body, baseSize) {
            body.copy(
                fontFamily = SokamiDisplayFontFamily,
                fontSize = (baseSize * 1.44f).sp,
                lineHeight = (baseSize * 1.44f * 1.28f).sp,
                letterSpacing = (-0.25).sp,
                fontWeight = FontWeight.Bold,
            )
        },
        h2 = remember(body, baseSize) {
            body.copy(
                fontFamily = SokamiDisplayFontFamily,
                fontSize = (baseSize * 1.26f).sp,
                lineHeight = (baseSize * 1.26f * 1.30f).sp,
                letterSpacing = (-0.15).sp,
                fontWeight = FontWeight.Bold,
            )
        },
        h3 = remember(body, baseSize) {
            body.copy(
                fontFamily = SokamiDisplayFontFamily,
                fontSize = (baseSize * 1.13f).sp,
                lineHeight = (baseSize * 1.13f * 1.32f).sp,
                letterSpacing = (-0.05).sp,
                fontWeight = FontWeight.SemiBold,
            )
        },
        h4 = remember(body, baseSize) {
            body.copy(
                fontSize = (baseSize * 1.04f).sp,
                lineHeight = (baseSize * 1.04f * 1.40f).sp,
                fontWeight = FontWeight.SemiBold,
            )
        },
        h5 = remember(body, baseSize, cs.onSurfaceVariant) {
            body.copy(
                fontSize = (baseSize * 0.96f).sp,
                lineHeight = (baseSize * 0.96f * 1.42f).sp,
                fontWeight = FontWeight.SemiBold,
                color = cs.onSurfaceVariant,
            )
        },
        h6 = remember(body, baseSize, cs.onSurfaceVariant) {
            body.copy(
                fontSize = (baseSize * 0.90f).sp,
                lineHeight = (baseSize * 0.90f * 1.42f).sp,
                fontWeight = FontWeight.Medium,
                color = cs.onSurfaceVariant,
            )
        },
        text = body,
        code = codeStyle,
        inlineCode = remember(body, baseSize) {
            body.copy(
                fontFamily = SokamiMonoFontFamily,
                fontSize = (baseSize * 0.85f).sp,
                fontWeight = FontWeight.Medium,
            )
        },
        quote = remember(body, cs.onSurfaceVariant) {
            body.copy(color = cs.onSurfaceVariant)
        },
        paragraph = body,
        ordered = remember(body, cs.onSurfaceVariant) {
            body.tabularNums().copy(color = cs.onSurfaceVariant, fontWeight = FontWeight.Medium)
        },
        bullet = remember(body, cs.onSurfaceVariant) {
            body.copy(color = cs.onSurfaceVariant)
        },
        list = body,
        textLink = remember(semantic.link) {
            TextLinkStyles(
                style = SpanStyle(
                    color = semantic.link,
                    fontWeight = FontWeight.Medium,
                    textDecoration = TextDecoration.Underline,
                ),
                pressedStyle = SpanStyle(
                    color = semantic.link.copy(alpha = 0.78f),
                    background = semantic.link.copy(alpha = 0.14f),
                    fontWeight = FontWeight.Medium,
                    textDecoration = TextDecoration.Underline,
                ),
            )
        },
        table = remember(body, baseSize, baseLine) {
            body.tabularNums().copy(fontSize = (baseSize * 0.90f).sp, lineHeight = (baseLine * 0.88f).sp)
        },
    )
    val mdPadding = markdownPadding(
        block = if (compact) 3.dp else 5.dp,
        list = if (compact) 2.dp else 4.dp,
        listItemTop = if (compact) 2.dp else 3.dp,
        listItemBottom = if (compact) 2.dp else 3.dp,
        listIndent = 8.dp,
        codeBlock = PaddingValues(12.dp, 10.dp),
    )
    val mdExtendedSpans = markdownExtendedSpans {
        remember {
            ExtendedSpans(
                RoundedCornerSpanPainter(
                    cornerRadius = 5.sp,
                    padding = RoundedCornerSpanPainter.TextPaddingValues(horizontal = 3.sp, vertical = 1.sp),
                ),
            )
        }
    }
    val mdAnimations = markdownAnimations(animateTextSize = { this })
    val mdAnnotator = markdownAnnotator(markdownAnnotatorConfig(eolAsNewLine = softBreaks))
    val activeHighlight = highlightQuery?.trim()?.takeIf { it.isNotEmpty() }
    val searchHighlightStyle = remember(cs.tertiaryContainer, cs.onTertiaryContainer) {
        SpanStyle(
            background = cs.tertiaryContainer,
            color = cs.onTertiaryContainer,
            fontWeight = FontWeight.SemiBold,
        )
    }
    val mdComponents = remember(codeStyle, streaming, activeHighlight, searchHighlightStyle) {
        if (activeHighlight == null) {
            markdownComponents(
                checkbox = { MarkdownCheckBox(it.content, it.node, it.typography.text) },
                table = { SokamiMarkdownTable(it.content, it.node, it.typography.table) },
                blockQuote = { model -> SokamiMarkdownBlockQuote(model.content, model.node) },
                unorderedList = { model ->
                    MarkdownBulletList(
                        content = model.content,
                        node = model.node,
                        style = model.typography.bullet,
                        depth = model.listDepth,
                        markerModifier = { Modifier.widthIn(min = 16.dp).padding(end = 4.dp) },
                    )
                },
                orderedList = { model ->
                    MarkdownOrderedList(
                        content = model.content,
                        node = model.node,
                        style = model.typography.ordered,
                        depth = model.listDepth,
                        markerModifier = { Modifier.widthIn(min = 24.dp).padding(end = 4.dp) },
                    )
                },
                codeFence = { model ->
                    val lang = model.node.findChildOfType(MarkdownTokenTypes.FENCE_LANG)
                        ?.getTextInNode(model.content)?.toString()?.trim().orEmpty()
                    val raw = extractCodeFenceBody(model.content, model.node)
                    if (lang.equals("diff", ignoreCase = true) || lang.equals("patch", ignoreCase = true)) {
                        UnifiedDiffView(diff = raw)
                    } else {
                        SokamiCodeCard(code = raw, language = lang, codeStyle = codeStyle, streaming = streaming)
                    }
                },
                codeBlock = { model ->
                    val raw = model.node.getTextInNode(model.content).toString().trimEnd()
                    SokamiCodeCard(code = raw, language = "", codeStyle = codeStyle, streaming = streaming)
                },
            )
        } else {
            markdownComponents(
                text = { model ->
                    HighlightedMarkdownNode(model.content, model.node, model.typography.text, activeHighlight, searchHighlightStyle)
                },
                paragraph = { model ->
                    HighlightedMarkdownNode(model.content, model.node, model.typography.paragraph, activeHighlight, searchHighlightStyle)
                },
                heading1 = { model ->
                    HighlightedMarkdownNode(model.content, model.node, model.typography.h1, activeHighlight, searchHighlightStyle, MarkdownTokenTypes.ATX_CONTENT)
                },
                heading2 = { model ->
                    HighlightedMarkdownNode(model.content, model.node, model.typography.h2, activeHighlight, searchHighlightStyle, MarkdownTokenTypes.ATX_CONTENT)
                },
                heading3 = { model ->
                    HighlightedMarkdownNode(model.content, model.node, model.typography.h3, activeHighlight, searchHighlightStyle, MarkdownTokenTypes.ATX_CONTENT)
                },
                heading4 = { model ->
                    HighlightedMarkdownNode(model.content, model.node, model.typography.h4, activeHighlight, searchHighlightStyle, MarkdownTokenTypes.ATX_CONTENT)
                },
                heading5 = { model ->
                    HighlightedMarkdownNode(model.content, model.node, model.typography.h5, activeHighlight, searchHighlightStyle, MarkdownTokenTypes.ATX_CONTENT)
                },
                heading6 = { model ->
                    HighlightedMarkdownNode(model.content, model.node, model.typography.h6, activeHighlight, searchHighlightStyle, MarkdownTokenTypes.ATX_CONTENT)
                },
                setextHeading1 = { model ->
                    HighlightedMarkdownNode(model.content, model.node, model.typography.h1, activeHighlight, searchHighlightStyle, MarkdownTokenTypes.SETEXT_CONTENT)
                },
                setextHeading2 = { model ->
                    HighlightedMarkdownNode(model.content, model.node, model.typography.h2, activeHighlight, searchHighlightStyle, MarkdownTokenTypes.SETEXT_CONTENT)
                },
                checkbox = { MarkdownCheckBox(it.content, it.node, it.typography.text) },
                table = { SokamiMarkdownTable(it.content, it.node, it.typography.table) },
                blockQuote = { model -> SokamiMarkdownBlockQuote(model.content, model.node) },
                unorderedList = { model ->
                    MarkdownBulletList(
                        content = model.content,
                        node = model.node,
                        style = model.typography.bullet,
                        depth = model.listDepth,
                        markerModifier = { Modifier.widthIn(min = 16.dp).padding(end = 4.dp) },
                    )
                },
                orderedList = { model ->
                    MarkdownOrderedList(
                        content = model.content,
                        node = model.node,
                        style = model.typography.ordered,
                        depth = model.listDepth,
                        markerModifier = { Modifier.widthIn(min = 24.dp).padding(end = 4.dp) },
                    )
                },
                codeFence = { model ->
                    val lang = model.node.findChildOfType(MarkdownTokenTypes.FENCE_LANG)
                        ?.getTextInNode(model.content)?.toString()?.trim().orEmpty()
                    val raw = extractCodeFenceBody(model.content, model.node)
                    if (lang.equals("diff", ignoreCase = true) || lang.equals("patch", ignoreCase = true)) {
                        UnifiedDiffView(diff = raw)
                    } else {
                        SokamiCodeCard(
                            code = raw,
                            language = lang,
                            codeStyle = codeStyle,
                            streaming = streaming,
                            highlightQuery = activeHighlight,
                        )
                    }
                },
                codeBlock = { model ->
                    val raw = model.node.getTextInNode(model.content).toString().trimEnd()
                    SokamiCodeCard(
                        code = raw,
                        language = "",
                        codeStyle = codeStyle,
                        streaming = streaming,
                        highlightQuery = activeHighlight,
                    )
                },
            )
        }
    }

    Markdown(
        state = parsedState,
        colors = mdColors,
        typography = mdTypography,
        padding = mdPadding,
        extendedSpans = mdExtendedSpans,
        animations = mdAnimations,
        imageTransformer = Coil3ImageTransformerImpl,
        annotator = mdAnnotator,
        components = mdComponents,
    )
}

private fun extractCodeFenceBody(content: String, node: ASTNode): String {
    val lines = node.getTextInNode(content).toString().lines()
    if (lines.size <= 1) return lines.firstOrNull().orEmpty()
    val first = lines.first().trimStart()
    val startIdx = if (first.startsWith("```") || first.startsWith("~~~")) 1 else 0
    val last = lines.last().trim()
    val endIdx = if (lines.size > startIdx && (last.startsWith("```") || last.startsWith("~~~"))) {
        lines.lastIndex
    } else {
        lines.size
    }
    return lines.subList(startIdx, endIdx).joinToString("\n")
}

private fun mapSyntaxLanguage(lang: String): SyntaxLanguage {
    return when (lang.lowercase().trim()) {
        "kt", "kotlin" -> SyntaxLanguage.KOTLIN
        "java" -> SyntaxLanguage.JAVA
        "py", "python" -> SyntaxLanguage.PYTHON
        "js", "jsx", "mjs", "cjs", "javascript" -> SyntaxLanguage.JAVASCRIPT
        "ts", "tsx", "typescript" -> SyntaxLanguage.TYPESCRIPT
        "rs", "rust" -> SyntaxLanguage.RUST
        "go", "golang" -> SyntaxLanguage.GO
        "c", "h" -> SyntaxLanguage.C
        "cpp", "cc", "cxx", "hpp", "c++" -> SyntaxLanguage.CPP
        "cs", "csharp" -> SyntaxLanguage.CSHARP
        "swift" -> SyntaxLanguage.SWIFT
        "dart" -> SyntaxLanguage.DART
        "sh", "bash", "zsh", "shell" -> SyntaxLanguage.SHELL
        "rb", "ruby" -> SyntaxLanguage.RUBY
        "php" -> SyntaxLanguage.PHP
        "pl", "perl" -> SyntaxLanguage.PERL
        else -> SyntaxLanguage.DEFAULT
    }
}

private fun highlightCodeToAnnotatedString(code: String, language: String, isDark: Boolean): AnnotatedString {
    if (code.length > 16_000) return AnnotatedString(code)
    val theme = SyntaxThemes.atom(darkMode = isDark)
    val synLang = mapSyntaxLanguage(language)
    val highlights = runCatching {
        Highlights.Builder()
            .code(code)
            .theme(theme)
            .language(synLang)
            .build()
    }.getOrNull() ?: return AnnotatedString(code)

    return buildAnnotatedString {
        append(code)
        highlights.getHighlights().forEach { h ->
            val start = h.location.start.coerceIn(0, code.length)
            val end = h.location.end.coerceIn(start, code.length)
            if (end > start) {
                when (h) {
                    is ColorHighlight -> addStyle(SpanStyle(color = Color(h.rgb).copy(alpha = 1f)), start, end)
                    is BoldHighlight -> addStyle(SpanStyle(fontWeight = FontWeight.Bold), start, end)
                }
            }
        }
    }
}

private val highlightLruCache = LruCache<String, AnnotatedString>(64)

private fun highlightCacheKey(code: String, language: String, isDark: Boolean): String =
    "${if (isDark) 'd' else 'l'}:${language.lowercase().trim()}:${code.length}:${code.hashCode()}"

/**
 * Expressive syntax-highlighted code block card with language chip, line-number toggle,
 * soft-wrap toggle, collapsible long blocks, off-main-thread cached syntax highlighting
 * (250ms debounced while streaming), non-selectable line numbers, and 1-tap haptic copy.
 */
@Composable
fun SokamiCodeCard(
    code: String,
    language: String = "",
    modifier: Modifier = Modifier,
    codeStyle: TextStyle = TextStyle(
        fontFamily = SokamiMonoFontFamily,
        fontSize = 12.5.sp,
        lineHeight = 19.sp,
        color = MaterialTheme.colorScheme.onSurface,
    ),
    collapsibleThresholdLines: Int = 24,
    streaming: Boolean = false,
    highlightQuery: String? = null,
) {
    val context = LocalContext.current
    val semantic = LocalSokamiColors.current
    val cs = MaterialTheme.colorScheme
    val haptics = LocalSokamiHaptics.current

    val lines = remember(code) { code.lines() }
    val isLong = lines.size > collapsibleThresholdLines
    // Do NOT key `collapsed` on `code` so manually collapsing a growing code block never pops back open!
    var collapsed by remember { mutableStateOf(false) }
    LaunchedEffect(code, highlightQuery) {
        if (!highlightQuery.isNullOrBlank() && findSearchMatchRanges(code, highlightQuery).isNotEmpty()) {
            collapsed = false
        }
    }
    val showLineNumbers = lines.size >= 4
    var softWrap by remember { mutableStateOf(false) }
    var copied by remember { mutableStateOf(false) }

    LaunchedEffect(copied) {
        if (copied) {
            delay(2_000L)
            copied = false
        }
    }

    val cacheKey = remember(code, language, semantic.isDark) {
        highlightCacheKey(code, language, semantic.isDark)
    }
    val initialHighlighted = remember(cacheKey) {
        highlightLruCache.get(cacheKey)?.takeIf { it.text == code } ?: AnnotatedString(code)
    }
    val highlighted by produceState(initialValue = initialHighlighted, code, language, semantic.isDark, streaming) {
        val hit = highlightLruCache.get(cacheKey)?.takeIf { it.text == code }
        if (hit != null) {
            value = hit
            return@produceState
        }
        value = AnnotatedString(code)
        if (streaming) {
            delay(250L)
        }
        val computed = withContext(Dispatchers.Default) {
            highlightCodeToAnnotatedString(code, language, semantic.isDark)
        }
        highlightLruCache.put(cacheKey, computed)
        value = computed
    }

    Surface(
        modifier = modifier.fillMaxWidth(),
        shape = RoundedCornerShape(18.dp),
        color = semantic.codeBg,
        border = BorderStroke(if (semantic.isDark) 1.dp else 0.75.dp, semantic.border),
    ) {
        Column {
            val reducedMotion = LocalReducedMotion.current
            val chevronRot by animateFloatAsState(
                targetValue = if (collapsed) 0f else 180f,
                animationSpec = SokamiMotion.quickFloat(reducedMotion),
                label = "codeChevron",
            )
            // Sleek compact header bar (~44dp height); tapping header expands collapsed code blocks
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(semantic.codeHeaderBg)
                    .then(
                        if (isLong && collapsed) {
                            Modifier.clickable {
                                haptics.click()
                                collapsed = false
                            }
                        } else {
                            Modifier
                        },
                    )
                    .padding(start = 12.dp, end = 4.dp, top = 2.dp, bottom = 2.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Surface(
                    shape = RoundedCornerShape(7.dp),
                    color = cs.primaryContainer.copy(alpha = if (semantic.isDark) 0.55f else 0.78f),
                    modifier = Modifier.widthIn(max = 160.dp),
                ) {
                    Text(
                        text = language.ifBlank { "code" }.uppercase(),
                        style = MaterialTheme.typography.labelSmall.tabularNums(),
                        color = cs.onPrimaryContainer,
                        fontWeight = FontWeight.Bold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.padding(horizontal = 7.dp, vertical = 2.dp),
                    )
                }
                Text(
                    text = "· ${lines.size}L",
                    style = MaterialTheme.typography.labelSmall.tabularNums(),
                    color = cs.onSurfaceVariant,
                    maxLines = 1,
                )
                Spacer(Modifier.weight(1f))
                SokamiIconButton(
                    onClick = {
                        val next = !softWrap
                        haptics.toggle(next)
                        softWrap = next
                    },
                    hapticClick = false,
                    modifier = Modifier.size(40.dp),
                ) {
                    Icon(
                        imageVector = SokamiIcons.WrapText,
                        contentDescription = stringResource(R.string.chat_code_wrap_toggle),
                        tint = if (softWrap) cs.primary else cs.onSurfaceVariant,
                        modifier = Modifier.size(16.dp),
                    )
                }
                if (isLong) {
                    SokamiIconButton(
                        onClick = { collapsed = !collapsed },
                        modifier = Modifier.size(40.dp),
                    ) {
                        Icon(
                            imageVector = SokamiIcons.ChevronDown,
                            contentDescription = stringResource(R.string.chat_code_collapse_toggle),
                            tint = cs.onSurfaceVariant,
                            modifier = Modifier
                                .size(16.dp)
                                .graphicsLayer { rotationZ = chevronRot },
                        )
                    }
                }
                SokamiIconButton(
                    onClick = {
                        haptics.confirm()
                        if (copyToClipboard(context, "sokami_code", code)) {
                            copied = true
                        }
                    },
                    hapticClick = false,
                    modifier = Modifier.size(40.dp),
                ) {
                    AnimatedContent(
                        targetState = copied,
                        transitionSpec = {
                            (fadeIn(SokamiMotion.quickFloat(reducedMotion)) + scaleIn(initialScale = 0.8f)) togetherWith
                                fadeOut(SokamiMotion.quickFloat(reducedMotion))
                        },
                        label = "codeCopyIcon",
                    ) { isCopied ->
                        Icon(
                            imageVector = if (isCopied) SokamiIcons.Check else SokamiIcons.Copy,
                            contentDescription = stringResource(R.string.action_copy),
                            tint = if (isCopied) semantic.success else cs.onSurfaceVariant,
                            modifier = Modifier.size(16.dp),
                        )
                    }
                }
            }

            AnimatedVisibility(
                visible = !collapsed,
                enter = expandVertically() + fadeIn(),
                exit = shrinkVertically() + fadeOut(),
            ) {
                val codeScrollState = rememberScrollState()
                val bodyModifier = if (softWrap) {
                    Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 10.dp)
                } else {
                    Modifier
                        .fillMaxWidth()
                        .horizontalScroll(codeScrollState)
                        .padding(horizontal = 12.dp, vertical = 10.dp)
                }
                Box(modifier = Modifier.fillMaxWidth()) {
                    SelectionContainer {
                        Row(modifier = bodyModifier.height(IntrinsicSize.Min)) {
                            if (showLineNumbers && !softWrap) {
                                val gutter = remember(lines.size) {
                                    (1..lines.size).joinToString("\n")
                                }
                                DisableSelection {
                                    Text(
                                        text = gutter,
                                        style = codeStyle.tabularNums().copy(
                                            color = cs.onSurfaceVariant.copy(alpha = 0.48f),
                                            textAlign = TextAlign.End,
                                        ),
                                        modifier = Modifier.padding(end = 10.dp),
                                    )
                                    Box(
                                        modifier = Modifier
                                            .width(0.75.dp)
                                            .fillMaxHeight()
                                            .background(semantic.border),
                                    )
                                    Spacer(Modifier.width(10.dp))
                                }
                            }
                            val renderedCode = remember(highlighted, highlightQuery, cs.tertiaryContainer, cs.onTertiaryContainer) {
                                if (highlightQuery.isNullOrBlank()) {
                                    highlighted
                                } else {
                                    applySearchHighlight(
                                        source = highlighted,
                                        query = highlightQuery,
                                        highlightStyle = SpanStyle(
                                            background = cs.tertiaryContainer,
                                            color = cs.onTertiaryContainer,
                                            fontWeight = FontWeight.SemiBold,
                                        ),
                                    )
                                }
                            }
                            Text(
                                text = renderedCode,
                                style = codeStyle,
                                softWrap = softWrap,
                            )
                        }
                    }
                    if (!softWrap && codeScrollState.canScrollBackward) {
                        Box(modifier = Modifier.matchParentSize()) {
                            Box(
                                modifier = Modifier
                                    .align(Alignment.CenterStart)
                                    .width(20.dp)
                                    .fillMaxHeight()
                                    .background(
                                        Brush.horizontalGradient(
                                            colors = listOf(semantic.codeBg.copy(alpha = 0.90f), Color.Transparent),
                                        ),
                                    ),
                            )
                        }
                    }
                    if (!softWrap && codeScrollState.canScrollForward) {
                        Box(modifier = Modifier.matchParentSize()) {
                            Box(
                                modifier = Modifier
                                    .align(Alignment.CenterEnd)
                                    .width(24.dp)
                                    .fillMaxHeight()
                                    .background(
                                        Brush.horizontalGradient(
                                            colors = listOf(Color.Transparent, semantic.codeBg.copy(alpha = 0.90f)),
                                        ),
                                    ),
                            )
                        }
                    }
                }
            }
        }
    }
}

/**
 * Colorized Unified Diff viewer (`+` emerald / `-` crimson / `@@` hunk pill) with uniform full-width
 * row highlights, soft-wrap toggle, and 1-tap haptic copy.
 */
@Composable
fun UnifiedDiffView(
    diff: String,
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current
    val semantic = LocalSokamiColors.current
    val cs = MaterialTheme.colorScheme
    val haptics = LocalSokamiHaptics.current
    val lines = remember(diff) { diff.lines() }
    val kinds = remember(lines) { classifyDiffLines(lines) }
    var softWrap by remember { mutableStateOf(false) }
    var copied by remember { mutableStateOf(false) }
    LaunchedEffect(copied) {
        if (copied) {
            delay(2_000L)
            copied = false
        }
    }
    val mono = TextStyle(
        fontFamily = SokamiMonoFontFamily,
        fontSize = 12.sp,
        lineHeight = 18.sp,
    ).tabularNums()

    Surface(
        modifier = modifier.fillMaxWidth(),
        shape = RoundedCornerShape(16.dp),
        color = semantic.codeBg,
        border = BorderStroke(1.dp, semantic.border),
    ) {
        val reducedMotion = LocalReducedMotion.current
        val addedCount = remember(kinds) { kinds.count { it == DiffLineKind.ADDED } }
        val removedCount = remember(kinds) { kinds.count { it == DiffLineKind.REMOVED } }
        Column(modifier = Modifier.fillMaxWidth()) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(semantic.codeHeaderBg)
                    .padding(start = 12.dp, end = 4.dp, top = 2.dp, bottom = 2.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text(
                    text = "DIFF · ${lines.size}L",
                    style = MaterialTheme.typography.labelSmall.tabularNums(),
                    color = cs.onSurfaceVariant,
                    fontWeight = FontWeight.SemiBold,
                )
                if (addedCount > 0) {
                    Text(
                        text = "+$addedCount",
                        style = MaterialTheme.typography.labelSmall.tabularNums(),
                        color = semantic.diffAddedText,
                        fontWeight = FontWeight.Bold,
                    )
                }
                if (removedCount > 0) {
                    Text(
                        text = "-$removedCount",
                        style = MaterialTheme.typography.labelSmall.tabularNums(),
                        color = semantic.diffRemovedText,
                        fontWeight = FontWeight.Bold,
                    )
                }
                Spacer(Modifier.weight(1f))
                SokamiIconButton(
                    onClick = {
                        val next = !softWrap
                        haptics.toggle(next)
                        softWrap = next
                    },
                    hapticClick = false,
                    modifier = Modifier.size(40.dp),
                ) {
                    Icon(
                        imageVector = SokamiIcons.WrapText,
                        contentDescription = stringResource(R.string.chat_code_wrap_toggle),
                        tint = if (softWrap) cs.primary else cs.onSurfaceVariant,
                        modifier = Modifier.size(16.dp),
                    )
                }
                SokamiIconButton(
                    onClick = {
                        haptics.confirm()
                        if (copyToClipboard(context, "sokami_diff", diff)) {
                            copied = true
                        }
                    },
                    hapticClick = false,
                    modifier = Modifier.size(40.dp),
                ) {
                    AnimatedContent(
                        targetState = copied,
                        transitionSpec = {
                            (fadeIn(SokamiMotion.quickFloat(reducedMotion)) + scaleIn(initialScale = 0.8f)) togetherWith
                                fadeOut(SokamiMotion.quickFloat(reducedMotion))
                        },
                        label = "diffCopyIcon",
                    ) { isCopied ->
                        Icon(
                            imageVector = if (isCopied) SokamiIcons.Check else SokamiIcons.Copy,
                            contentDescription = stringResource(R.string.action_copy),
                            tint = if (isCopied) semantic.success else cs.onSurfaceVariant,
                            modifier = Modifier.size(16.dp),
                        )
                    }
                }
            }

            BoxWithConstraints(modifier = Modifier.fillMaxWidth()) {
                val minCardWidth = maxWidth
                val diffScrollState = rememberScrollState()
                Box(modifier = Modifier.fillMaxWidth()) {
                    SelectionContainer {
                        val colMod = if (softWrap) {
                            Modifier.fillMaxWidth()
                        } else {
                            Modifier.fillMaxWidth().horizontalScroll(diffScrollState).widthIn(min = minCardWidth)
                        }.padding(vertical = 6.dp)
                        val renderLine: @Composable (Int) -> Unit = { index ->
                            val raw = lines[index]
                            val (bg, fg) = when (kinds[index]) {
                                DiffLineKind.HEADER -> Color.Transparent to cs.onSurfaceVariant
                                DiffLineKind.HUNK -> cs.primaryContainer.copy(alpha = 0.45f) to cs.onPrimaryContainer
                                DiffLineKind.ADDED -> semantic.diffAddedBg to semantic.diffAddedText
                                DiffLineKind.REMOVED -> semantic.diffRemovedBg to semantic.diffRemovedText
                                DiffLineKind.CONTEXT -> Color.Transparent to cs.onSurface.copy(alpha = 0.86f)
                            }
                            Box(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .background(bg)
                                    .padding(horizontal = 12.dp, vertical = 1.5.dp),
                            ) {
                                Text(text = raw.ifEmpty { " " }, style = mono.copy(color = fg), softWrap = softWrap)
                            }
                        }
                        if (lines.size > 120) {
                            LazyColumn(modifier = colMod.heightIn(max = 460.dp)) {
                                items(lines.size, key = { it }) { renderLine(it) }
                            }
                        } else {
                            Column(modifier = colMod) { lines.indices.forEach { renderLine(it) } }
                        }
                    }
                    if (!softWrap && diffScrollState.canScrollBackward) {
                        Box(modifier = Modifier.matchParentSize()) {
                            Box(
                                modifier = Modifier
                                    .align(Alignment.CenterStart)
                                    .width(20.dp)
                                    .fillMaxHeight()
                                    .background(
                                        Brush.horizontalGradient(
                                            colors = listOf(semantic.codeBg.copy(alpha = 0.90f), Color.Transparent),
                                        ),
                                    ),
                            )
                        }
                    }
                    if (!softWrap && diffScrollState.canScrollForward) {
                        Box(modifier = Modifier.matchParentSize()) {
                            Box(
                                modifier = Modifier
                                    .align(Alignment.CenterEnd)
                                    .width(22.dp)
                                    .fillMaxHeight()
                                    .background(
                                        Brush.horizontalGradient(
                                            colors = listOf(Color.Transparent, semantic.codeBg.copy(alpha = 0.90f)),
                                        ),
                                    ),
                            )
                        }
                    }
                }
            }
        }
    }
}

/**
 * Collapsible structured JSON tree viewer for tool arguments and JSON outputs (unclipped inside scrollable parent).
 */
@Composable
fun JsonTreeView(
    element: JsonElement,
    modifier: Modifier = Modifier,
    initialExpandedDepth: Int = 2,
) {
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current
    val haptics = LocalSokamiHaptics.current
    val reducedMotion = LocalReducedMotion.current
    val context = LocalContext.current
    var copied by remember(element) { mutableStateOf(false) }
    LaunchedEffect(copied) {
        if (copied) {
            kotlinx.coroutines.delay(2_000L)
            copied = false
        }
    }
    val jsonScroll = rememberScrollState()
    Surface(
        modifier = modifier.fillMaxWidth(),
        shape = RoundedCornerShape(14.dp),
        color = semantic.codeBg,
        border = BorderStroke(1.dp, semantic.border),
    ) {
        Column(modifier = Modifier.fillMaxWidth()) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(semantic.codeHeaderBg)
                    .padding(start = 12.dp, end = 4.dp, top = 2.dp, bottom = 2.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = "JSON",
                    style = MaterialTheme.typography.labelSmall,
                    color = cs.onSurfaceVariant,
                    fontWeight = FontWeight.SemiBold,
                )
                Spacer(Modifier.weight(1f))
                SokamiIconButton(
                    onClick = {
                        haptics.confirm()
                        if (copyToClipboard(context, "sokami_json", element.toString())) {
                            copied = true
                        }
                    },
                    hapticClick = false,
                    modifier = Modifier.size(38.dp),
                ) {
                    AnimatedContent(
                        targetState = copied,
                        transitionSpec = {
                            (fadeIn(SokamiMotion.quickFloat(reducedMotion)) + scaleIn(initialScale = 0.8f)) togetherWith
                                fadeOut(SokamiMotion.quickFloat(reducedMotion))
                        },
                        label = "jsonCopyIcon",
                    ) { isCopied ->
                        Icon(
                            imageVector = if (isCopied) SokamiIcons.Check else SokamiIcons.Copy,
                            contentDescription = stringResource(R.string.action_copy),
                            tint = if (isCopied) semantic.success else cs.onSurfaceVariant,
                            modifier = Modifier.size(15.dp),
                        )
                    }
                }
            }
            Box(modifier = Modifier.fillMaxWidth()) {
                SelectionContainer {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .horizontalScroll(jsonScroll)
                            .padding(10.dp),
                    ) {
                        JsonNodeRow(
                            key = null,
                            element = element,
                            depth = 0,
                            initialExpandedDepth = initialExpandedDepth,
                        )
                    }
                }
                if (jsonScroll.canScrollBackward) {
                    Box(modifier = Modifier.matchParentSize()) {
                        Box(
                            modifier = Modifier
                                .align(Alignment.CenterStart)
                                .width(18.dp)
                                .fillMaxHeight()
                                .background(
                                    Brush.horizontalGradient(
                                        colors = listOf(semantic.codeBg.copy(alpha = 0.90f), Color.Transparent),
                                    ),
                                ),
                        )
                    }
                }
                if (jsonScroll.canScrollForward) {
                    Box(modifier = Modifier.matchParentSize()) {
                        Box(
                            modifier = Modifier
                                .align(Alignment.CenterEnd)
                                .width(18.dp)
                                .fillMaxHeight()
                                .background(
                                    Brush.horizontalGradient(
                                        colors = listOf(Color.Transparent, semantic.codeBg.copy(alpha = 0.90f)),
                                    ),
                                ),
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun JsonNodeRow(
    key: String?,
    element: JsonElement,
    depth: Int,
    initialExpandedDepth: Int,
) {
    val cs = MaterialTheme.colorScheme
    val semantic = LocalSokamiColors.current
    val haptics = LocalSokamiHaptics.current
    val reducedMotion = LocalReducedMotion.current
    val mono = TextStyle(
        fontFamily = SokamiMonoFontFamily,
        fontSize = 12.sp,
        lineHeight = 18.sp,
    ).tabularNums()
    // Constant per-level indent (each nested Column already sits inside its parent's padding!)
    val indent = if (depth == 0) 0.dp else 14.dp

    when (element) {
        is JsonObject -> {
            var expanded by remember(depth) { mutableStateOf(depth < initialExpandedDepth) }
            val rot by animateFloatAsState(
                targetValue = if (expanded) 90f else 0f,
                animationSpec = SokamiMotion.quickFloat(reducedMotion),
                label = "jsonObjRot",
            )
            val stateDesc = stringResource(if (expanded) R.string.state_expanded else R.string.state_collapsed)
            Column(modifier = Modifier.padding(start = indent)) {
                Row(
                    modifier = Modifier
                        .heightIn(min = 34.dp)
                        .clickable {
                            haptics.click()
                            expanded = !expanded
                        }
                        .semantics { stateDescription = stateDesc }
                        .padding(vertical = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Icon(
                        imageVector = SokamiIcons.ChevronRight,
                        contentDescription = null,
                        tint = cs.onSurfaceVariant,
                        modifier = Modifier
                            .size(14.dp)
                            .graphicsLayer { rotationZ = rot },
                    )
                    Spacer(Modifier.width(4.dp))
                    if (key != null) {
                        Text("\"$key\": ", style = mono.copy(color = cs.primary, fontWeight = FontWeight.Medium))
                    }
                    Text(
                        text = if (expanded) "{" else "{ ${element.size} keys }",
                        style = mono.copy(color = cs.onSurfaceVariant),
                    )
                }
                if (expanded) {
                    element.entries.forEach { (k, v) ->
                        JsonNodeRow(key = k, element = v, depth = depth + 1, initialExpandedDepth = initialExpandedDepth)
                    }
                    Text("}", style = mono.copy(color = cs.onSurfaceVariant), modifier = Modifier.padding(start = 18.dp, top = 1.dp, bottom = 1.dp))
                }
            }
        }
        is JsonArray -> {
            var expanded by remember(depth) { mutableStateOf(depth < initialExpandedDepth) }
            val rot by animateFloatAsState(
                targetValue = if (expanded) 90f else 0f,
                animationSpec = SokamiMotion.quickFloat(reducedMotion),
                label = "jsonArrRot",
            )
            val stateDesc = stringResource(if (expanded) R.string.state_expanded else R.string.state_collapsed)
            Column(modifier = Modifier.padding(start = indent)) {
                Row(
                    modifier = Modifier
                        .heightIn(min = 34.dp)
                        .clickable {
                            haptics.click()
                            expanded = !expanded
                        }
                        .semantics { stateDescription = stateDesc }
                        .padding(vertical = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Icon(
                        imageVector = SokamiIcons.ChevronRight,
                        contentDescription = null,
                        tint = cs.onSurfaceVariant,
                        modifier = Modifier
                            .size(14.dp)
                            .graphicsLayer { rotationZ = rot },
                    )
                    Spacer(Modifier.width(4.dp))
                    if (key != null) {
                        Text("\"$key\": ", style = mono.copy(color = cs.primary, fontWeight = FontWeight.Medium))
                    }
                    Text(
                        text = if (expanded) "[" else "[ ${element.size} items ]",
                        style = mono.copy(color = cs.onSurfaceVariant),
                    )
                }
                if (expanded) {
                    element.forEachIndexed { idx, item ->
                        JsonNodeRow(key = "[$idx]", element = item, depth = depth + 1, initialExpandedDepth = initialExpandedDepth)
                    }
                    Text("]", style = mono.copy(color = cs.onSurfaceVariant), modifier = Modifier.padding(start = 18.dp, top = 1.dp, bottom = 1.dp))
                }
            }
        }
        is JsonNull -> {
            Row(modifier = Modifier.padding(start = indent + 18.dp, top = 1.dp, bottom = 1.dp)) {
                if (key != null) Text("\"$key\": ", style = mono.copy(color = cs.primary))
                Text("null", style = mono.copy(color = cs.onSurfaceVariant, fontStyle = FontStyle.Italic))
            }
        }
        is JsonPrimitive -> {
            val valueColor = when {
                element.isString -> semantic.success
                element.content == "true" || element.content == "false" -> semantic.warning
                else -> cs.tertiary
            }
            Row(modifier = Modifier.padding(start = indent + 18.dp, top = 1.dp, bottom = 1.dp)) {
                if (key != null) Text("\"$key\": ", style = mono.copy(color = cs.primary))
                Text(
                    text = if (element.isString) "\"${element.content}\"" else element.content,
                    style = mono.copy(color = valueColor),
                )
            }
        }
    }
}
