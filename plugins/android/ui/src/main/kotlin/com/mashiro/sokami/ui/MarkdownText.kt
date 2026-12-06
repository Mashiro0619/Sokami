package com.mashiro.sokami.ui

import android.content.ClipData
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.DisableSelection
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalClipboard
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.toClipEntry
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.withLink
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.mashiro.sokami.core.MarkdownParser
import com.mashiro.sokami.core.MdBlock
import com.mashiro.sokami.core.MdInline
import com.mashiro.sokami.core.UrlSecurity
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

@Composable
fun MarkdownText(
    markdown: String,
    modifier: Modifier = Modifier,
    textColor: Color = MaterialTheme.colorScheme.onSurface,
) {
    val blocks = remember(markdown) { MarkdownParser.parse(markdown) }
    SelectionContainer(modifier = modifier) {
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            for (block in blocks) {
                RenderBlock(block, textColor)
            }
        }
    }
}

@Composable
private fun RenderBlock(block: MdBlock, textColor: Color) {
    val semantic = LocalSokamiColors.current
    val cs = MaterialTheme.colorScheme
    when (block) {
        is MdBlock.Heading -> {
            val style = when (block.level) {
                1 -> MaterialTheme.typography.titleLarge.copy(fontSize = 19.sp, fontWeight = FontWeight.Bold)
                2 -> MaterialTheme.typography.titleMedium.copy(fontSize = 17.sp, fontWeight = FontWeight.SemiBold)
                3 -> MaterialTheme.typography.titleMedium.copy(fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
                else -> MaterialTheme.typography.titleSmall.copy(fontWeight = FontWeight.SemiBold)
            }
            InlineText(block.inlines, style = style.copy(color = textColor))
        }
        is MdBlock.Paragraph -> {
            InlineText(block.inlines, style = MaterialTheme.typography.bodyMedium.copy(color = textColor))
        }
        is MdBlock.CodeBlock -> {
            CodeBlockCard(language = block.language, code = block.code)
        }
        is MdBlock.BlockQuote -> {
            val barColor = cs.outline
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .drawBehind {
                        drawLine(
                            color = barColor,
                            start = Offset(2.dp.toPx(), 0f),
                            end = Offset(2.dp.toPx(), size.height),
                            strokeWidth = 2.5.dp.toPx(),
                        )
                    }
                    .padding(start = 12.dp, top = 2.dp, bottom = 2.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                for (inner in block.blocks) {
                    RenderBlock(inner, semantic.subtleText)
                }
            }
        }
        is MdBlock.BulletList -> {
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                for (item in block.items) {
                    Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.Top) {
                        DisableSelection {
                            Text(
                                text = "•",
                                style = MaterialTheme.typography.bodyMedium,
                                color = semantic.subtleText,
                                modifier = Modifier.padding(end = 8.dp),
                            )
                        }
                        InlineText(
                            inlines = item,
                            style = MaterialTheme.typography.bodyMedium.copy(color = textColor),
                            modifier = Modifier.weight(1f),
                        )
                    }
                }
            }
        }
        is MdBlock.OrderedList -> {
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                block.items.forEachIndexed { idx, item ->
                    Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.Top) {
                        DisableSelection {
                            Text(
                                text = "${block.start + idx}.",
                                style = MaterialTheme.typography.bodyMedium,
                                color = semantic.subtleText,
                                modifier = Modifier.padding(end = 8.dp),
                            )
                        }
                        InlineText(
                            inlines = item,
                            style = MaterialTheme.typography.bodyMedium.copy(color = textColor),
                            modifier = Modifier.weight(1f),
                        )
                    }
                }
            }
        }
        is MdBlock.Table -> {
            val colCount = maxOf(block.headers.size, block.rows.maxOfOrNull { it.size } ?: 0, 1)
            val tableWidth = (colCount * 120 + (colCount - 1) * 12).dp
            Surface(
                shape = RoundedCornerShape(8.dp),
                border = BorderStroke(1.dp, semantic.border),
                color = semantic.codeBg,
            ) {
                Column(
                    modifier = Modifier
                        .horizontalScroll(rememberScrollState())
                        .padding(8.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                        for (h in block.headers) {
                            Box(modifier = Modifier.width(120.dp)) {
                                InlineText(
                                    h,
                                    style = MaterialTheme.typography.labelLarge.copy(
                                        color = textColor,
                                        fontWeight = FontWeight.SemiBold,
                                    ),
                                )
                            }
                        }
                    }
                    HorizontalDivider(modifier = Modifier.width(tableWidth), color = semantic.border)
                    for (row in block.rows) {
                        Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                            for (cell in row) {
                                Box(modifier = Modifier.width(120.dp)) {
                                    InlineText(cell, style = MaterialTheme.typography.bodySmall.copy(color = textColor))
                                }
                            }
                        }
                    }
                }
            }
        }
        MdBlock.HorizontalRule -> {
            Spacer(modifier = Modifier.height(2.dp))
            HorizontalDivider(color = semantic.border)
            Spacer(modifier = Modifier.height(2.dp))
        }
    }
}

@Composable
private fun CodeBlockCard(language: String, code: String) {
    val semantic = LocalSokamiColors.current
    val cs = MaterialTheme.colorScheme
    val clipboard = LocalClipboard.current
    val scope = rememberCoroutineScope()
    var copied by remember { mutableStateOf(false) }

    LaunchedEffect(copied) {
        if (copied) {
            delay(1500L)
            copied = false
        }
    }

    Surface(
        modifier = Modifier.fillMaxWidth(),
        shape = RoundedCornerShape(10.dp),
        color = semantic.codeBg,
        border = BorderStroke(1.dp, semantic.border),
    ) {
        Column {
            DisableSelection {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(cs.surfaceContainerHigh)
                        .padding(horizontal = 12.dp, vertical = 2.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text(
                        text = language.ifBlank { "text" },
                        style = MaterialTheme.typography.labelSmall,
                        color = semantic.subtleText,
                    )
                    val ctx = androidx.compose.ui.platform.LocalContext.current
                    val copyErr = stringResource(R.string.err_copy_failed)
                    TextButton(
                        onClick = {
                            scope.launch {
                                val ok = runCatching {
                                    clipboard.setClipEntry(ClipData.newPlainText("code", code).toClipEntry())
                                }.isSuccess
                                if (ok) {
                                    copied = true
                                } else {
                                    android.widget.Toast.makeText(ctx, copyErr, android.widget.Toast.LENGTH_SHORT).show()
                                }
                            }
                        },
                    ) {
                        Icon(
                            imageVector = if (copied) Icons.Outlined.Check else Icons.Outlined.ContentCopy,
                            contentDescription = null,
                            modifier = Modifier.size(14.dp),
                            tint = if (copied) semantic.success else semantic.subtleText,
                        )
                        Spacer(Modifier.width(4.dp))
                        Text(
                            text = stringResource(if (copied) R.string.action_copied else R.string.action_copy),
                            style = MaterialTheme.typography.labelMedium,
                            color = if (copied) semantic.success else semantic.subtleText,
                        )
                    }
                }
            }
            HorizontalDivider(color = semantic.border)
            Text(
                text = code,
                style = TextStyle(
                    fontFamily = FontFamily.Monospace,
                    fontSize = 12.sp,
                    lineHeight = 18.sp,
                    color = cs.onSurface,
                ),
                modifier = Modifier
                    .fillMaxWidth()
                    .horizontalScroll(rememberScrollState())
                    .padding(12.dp),
            )
        }
    }
}

@Composable
private fun InlineText(
    inlines: List<MdInline>,
    style: TextStyle,
    modifier: Modifier = Modifier,
) {
    val uriHandler = LocalUriHandler.current
    val cs = MaterialTheme.colorScheme
    val codeBg = cs.surfaceContainerHighest
    val linkColor = cs.primary

    val annotated = remember(inlines, codeBg, linkColor, uriHandler) {
        buildAnnotatedString {
            appendInlines(inlines, codeBg, linkColor) { url ->
                if (UrlSecurity.isSafeExternalUrl(url, allowMailto = true)) {
                    runCatching { uriHandler.openUri(url) }
                }
            }
        }
    }
    Text(text = annotated, style = style, modifier = modifier)
}

private fun AnnotatedString.Builder.appendInlines(
    nodes: List<MdInline>,
    codeBg: Color,
    linkColor: Color,
    onOpenUrl: (String) -> Unit,
) {
    for (node in nodes) {
        when (node) {
            is MdInline.Text -> append(node.value)
            is MdInline.Code -> withStyle(
                SpanStyle(
                    fontFamily = FontFamily.Monospace,
                    fontSize = 12.5.sp,
                    background = codeBg,
                ),
            ) { append(node.value) }
            is MdInline.Bold -> withStyle(SpanStyle(fontWeight = FontWeight.SemiBold)) {
                appendInlines(node.children, codeBg, linkColor, onOpenUrl)
            }
            is MdInline.Italic -> withStyle(SpanStyle(fontStyle = FontStyle.Italic)) {
                appendInlines(node.children, codeBg, linkColor, onOpenUrl)
            }
            is MdInline.Strike -> withStyle(SpanStyle(textDecoration = TextDecoration.LineThrough)) {
                appendInlines(node.children, codeBg, linkColor, onOpenUrl)
            }
            is MdInline.Link -> {
                val url = node.url
                withLink(
                    LinkAnnotation.Url(
                        url = url,
                        styles = TextLinkStyles(
                            style = SpanStyle(
                                color = linkColor,
                                textDecoration = TextDecoration.Underline,
                                fontWeight = FontWeight.Medium,
                            ),
                        ),
                        linkInteractionListener = { onOpenUrl(url) },
                    ),
                ) {
                    appendInlines(node.label, codeBg, linkColor, onOpenUrl)
                }
            }
        }
    }
}
