package com.mashiro.sokami.ui.chat

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.mashiro.sokami.core.BackendKind
import com.mashiro.sokami.core.StopOutcome
import com.mashiro.sokami.core.StopResult
import com.mashiro.sokami.ui.R
import com.mashiro.sokami.ui.kit.SokamiModalBottomSheet

fun StopOutcome.labelResource(): Int = when (this) {
    StopOutcome.STOPPED -> R.string.stop_done
    StopOutcome.ALREADY_ENDED -> R.string.stop_already_ended
    StopOutcome.OFFLINE -> R.string.stop_offline
    StopOutcome.TIMED_OUT -> R.string.stop_timed_out
    StopOutcome.REJECTED -> R.string.stop_rejected
    StopOutcome.UNCONFIRMED -> R.string.stop_unconfirmed
}

@Composable
fun StopResultsSheet(results: List<StopResult>, dismiss: () -> Unit) {
    SokamiModalBottomSheet(onDismissRequest = dismiss) {
        Text(
            stringResource(R.string.stop_results),
            style = MaterialTheme.typography.titleLarge,
            modifier = Modifier.padding(horizontal = 20.dp),
        )
        LazyColumn(
            modifier = Modifier.fillMaxWidth().heightIn(max = 420.dp),
            contentPadding = PaddingValues(horizontal = 20.dp, vertical = 16.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            items(results, key = { "${it.backend}:${it.sessionId}" }) { result ->
                Column {
                    val source = stringResource(if (result.backend == BackendKind.LOCAL) R.string.backend_local else R.string.backend_remote)
                    Text(
                        stringResource(R.string.notif_turn_session, source, result.title.ifBlank { result.sessionId }),
                        style = MaterialTheme.typography.titleSmall,
                    )
                    Text(
                        stringResource(result.outcome.labelResource()),
                        color = if (result.confirmed) MaterialTheme.colorScheme.onSurfaceVariant else MaterialTheme.colorScheme.error,
                    )
                    if (!result.detail.isNullOrBlank()) Text(result.detail.orEmpty(), style = MaterialTheme.typography.bodySmall)
                }
            }
        }
        TextButton(onClick = dismiss, modifier = Modifier.fillMaxWidth()) { Text(stringResource(R.string.action_close)) }
    }
}
