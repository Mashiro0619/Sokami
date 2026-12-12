package com.mashiro.sokami

import android.content.Context
import com.mashiro.sokami.service.AgentForegroundService
import com.mashiro.sokami.ui.R as UiR

/**
 * Serializes foreground-service running-turn lease updates across Local + Remote backends
 * with a monotonic sequence number so rapid bursts never leave stale counts in [AgentForegroundService].
 */
class ForegroundLeaseCoordinator(
    private val appContext: Context,
    private val localizedContextProvider: () -> Context,
) {
    @Volatile private var localRunningCount: Int = 0
    @Volatile private var remoteRunningCount: Int = 0
    private var leaseSeq: Long = 0L
    private val leaseLock = Any()

    fun updateLocalCount(count: Int) {
        synchronized(leaseLock) { localRunningCount = count }
        dispatchCombinedLease()
    }

    fun updateRemoteCount(count: Int) {
        synchronized(leaseLock) { remoteRunningCount = count }
        dispatchCombinedLease()
    }

    fun syncBothCounts(localCount: Int, remoteCount: Int) {
        synchronized(leaseLock) {
            localRunningCount = localCount
            remoteRunningCount = remoteCount
        }
        dispatchCombinedLease()
    }

    private fun dispatchCombinedLease() {
        val (seq, total, status) = synchronized(leaseLock) {
            val nextSeq = ++leaseSeq
            val sum = localRunningCount + remoteRunningCount
            val ctx = localizedContextProvider()
            val text = if (sum > 0) {
                ctx.getString(UiR.string.notif_running_turns_fmt, sum)
            } else {
                ctx.getString(UiR.string.notif_running_idle)
            }
            Triple(nextSeq, sum, text)
        }
        AgentForegroundService.updateLease(appContext, total, status, seq)
    }
}
