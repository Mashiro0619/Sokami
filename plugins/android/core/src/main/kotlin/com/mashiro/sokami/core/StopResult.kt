package com.mashiro.sokami.core

enum class StopOutcome { STOPPED, ALREADY_ENDED, OFFLINE, TIMED_OUT, REJECTED, UNCONFIRMED }

/** Result for a task that was present when Stop all was pressed. A timeout does not imply exit. */
data class StopResult(
    val backend: BackendKind,
    val sessionId: String,
    val title: String,
    val outcome: StopOutcome,
    val detail: String? = null,
) {
    val confirmed get() = outcome == StopOutcome.STOPPED || outcome == StopOutcome.ALREADY_ENDED
}
