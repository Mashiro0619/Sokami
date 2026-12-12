package com.mashiro.sokami.ui.chat

import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.mashiro.sokami.core.CompactionCheckpoint
import com.mashiro.sokami.ui.R
import com.mashiro.sokami.ui.kit.SokamiOutlinedButton
import com.mashiro.sokami.ui.markdown.SokamiMarkdown
import com.mashiro.sokami.ui.theme.LocalSokamiColors
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** Keep ranges rather than a second copy of the summary. A single paragraph can span many screens. */
internal fun checkpointRanges(text: String): List<IntRange> {
    if (text.isBlank()) return emptyList()
    if (text.length <= 4096 && text.count { it == '\n' } <= 64) return listOf(text.indices)
    return buildList {
        var start = 0
        while (start < text.length) {
            var end = start
            var lines = 0
            while (end < text.length && end - start < 1024) {
                if (text[end++] == '\n' && (++lines == 48 || end - start >= 768)) break
            }
            if (end < text.length && (text[end - 1].isHighSurrogate() || (text[end - 1] == '\r' && text[end] == '\n'))) end--
            add(start until end)
            start = end
        }
    }
}

@Composable
internal fun CheckpointBody(checkpoint: CompactionCheckpoint, scale: Float, maxHeight: Dp) {
    val error = checkpoint.error.orEmpty()
    val summary = checkpoint.summary
    var sections by remember(checkpoint) { mutableStateOf<Pair<List<IntRange>, List<IntRange>>?>(null) }
    LaunchedEffect(checkpoint) {
        sections = withContext(Dispatchers.Default) { checkpointRanges(error) to checkpointRanges(summary) }
    }
    val (errors, paragraphs) = sections ?: return
    val list = rememberLazyListState()
    val scope = rememberCoroutineScope()
    val large = errors.size > 1 || paragraphs.size > 1
    if (large) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Text(
                text = stringResource(R.string.history_compaction_plain),
                modifier = Modifier.weight(1f),
                style = MaterialTheme.typography.labelMedium,
            )
            val atEnd = !list.canScrollForward && list.canScrollBackward
            SokamiOutlinedButton(onClick = {
                scope.launch { list.scrollToItem(if (atEnd) 0 else errors.size + paragraphs.size) }
            }) {
                Text(stringResource(if (atEnd) R.string.history_jump_start else R.string.history_jump_end))
            }
        }
    }
    LazyColumn(
        state = list,
        modifier = Modifier.fillMaxWidth().heightIn(max = maxHeight),
    ) {
        items(errors) { range ->
            Text(error.substring(range), style = MaterialTheme.typography.bodySmall, color = LocalSokamiColors.current.danger)
        }
        items(paragraphs) { range ->
            if (large || checkpoint.deferred) {
                Text(
                    text = summary.substring(range),
                    style = MaterialTheme.typography.bodyMedium.copy(fontSize = (15f * scale).sp, lineHeight = (24f * scale).sp),
                )
            } else {
                SokamiMarkdown(text = summary, scale = scale, modifier = Modifier.fillMaxWidth())
            }
        }
        item { Spacer(Modifier.height(1.dp)) }
    }
}
