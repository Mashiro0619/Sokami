package com.mashiro.sokami.ui.chat

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.mashiro.sokami.core.GuardianAction
import com.mashiro.sokami.core.GuardianAudit
import com.mashiro.sokami.ui.R
import kotlinx.coroutines.delay

@Composable
internal fun GuardianReviewCard(audit: GuardianAudit) {
    val colors = MaterialTheme.colorScheme
    val style = MaterialTheme.typography.bodySmall
    val action = when (audit.action) {
        GuardianAction.REVIEWING -> R.string.tool_phase_guardian
        GuardianAction.ALLOW -> R.string.approval_review_allowed
        GuardianAction.DENY -> R.string.approval_review_denied
        GuardianAction.CANCELLED -> R.string.guardian_interrupted
        GuardianAction.MANUAL -> when (audit.manualDecision) {
            "allow_once" -> R.string.guardian_manual_allow
            "deny" -> R.string.guardian_manual_deny
            else -> R.string.approval_review_manual
        }
    }
    val level = when (audit.riskLevel) {
        "critical" -> R.string.risk_critical
        "high" -> R.string.risk_high
        "medium" -> R.string.risk_medium
        "low" -> R.string.risk_low
        else -> R.string.guardian_unknown
    }
    val authorization = when (audit.userAuthorization) {
        "high" -> R.string.risk_high
        "medium" -> R.string.risk_medium
        "low" -> R.string.risk_low
        else -> R.string.guardian_unknown
    }
    var expanded by remember(audit.startedAt) { mutableStateOf(false) }
    var waited by remember(audit.startedAt) { mutableLongStateOf(0L) }
    LaunchedEffect(audit.startedAt, audit.action) {
        val started = audit.startedAt
        if (audit.action == GuardianAction.REVIEWING && started != null) {
            while (true) {
                waited = (System.currentTimeMillis() - started).coerceAtLeast(0L)
                delay(1_000L)
            }
        }
    }
    Surface(shape = RoundedCornerShape(12.dp), color = colors.surfaceContainerHighest, modifier = Modifier.fillMaxWidth()) {
        Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(
                stringResource(R.string.approval_review_result, stringResource(R.string.approval_guardian_label), stringResource(action)),
                style = MaterialTheme.typography.labelLarge, color = colors.primary,
            )
            val duration = if (audit.action == GuardianAction.REVIEWING) waited else audit.elapsedMs
            if (duration != null) {
                Text(stringResource(R.string.guardian_model_duration, audit.modelName.orEmpty(), duration), style = style)
            } else {
                audit.modelName?.let { Text(it, style = style) }
            }
            Text(stringResource(R.string.guardian_levels, stringResource(level), stringResource(authorization)), style = style)
            if (audit.inputTokens != null && audit.outputTokens != null) {
                Text(
                    stringResource(R.string.guardian_usage, requireNotNull(audit.inputTokens), requireNotNull(audit.outputTokens),
                        audit.cacheReadTokens ?: 0, audit.cacheWriteTokens ?: 0),
                    style = style,
                )
            } else if (audit.action != GuardianAction.REVIEWING && (audit.request.isNotEmpty() || audit.systemPrompt.isEmpty())) {
                Text(stringResource(R.string.guardian_usage_unavailable), style = style)
            }
            if (audit.rationale.isNotBlank()) Text(audit.rationale, style = style)
            audit.fallbackReason?.let { reason ->
                Text(stringResource(when (reason) {
                    "timeout" -> R.string.guardian_timeout
                    "budget" -> R.string.guardian_over_budget
                    "no_instruction" -> R.string.guardian_no_instruction
                    "authorization" -> R.string.guardian_weak_authorization
                    "critical" -> R.string.guardian_critical
                    "sensitive" -> R.string.guardian_sensitive
                    "mode_changed" -> R.string.guardian_mode_changed
                    "unavailable" -> R.string.guardian_unavailable
                    else -> R.string.guardian_invalid
                }), style = style)
            }
            if (audit.request.isNotEmpty()) {
                TextButton(onClick = { expanded = !expanded }) {
                    Text(stringResource(if (expanded) R.string.guardian_hide_request else R.string.guardian_show_request))
                }
                if (expanded) SelectionContainer { Text(audit.systemPrompt + "\n\n" + audit.request, style = style) }
            }
        }
    }
}
