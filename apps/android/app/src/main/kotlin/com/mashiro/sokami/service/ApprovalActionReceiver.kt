package com.mashiro.sokami.service

import android.Manifest
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import com.mashiro.sokami.MainActivity
import com.mashiro.sokami.R
import com.mashiro.sokami.SokamiApplication
import com.mashiro.sokami.core.ApprovalDecision
import com.mashiro.sokami.core.BackendKind
import com.mashiro.sokami.ui.R as UiR
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeout
import java.security.SecureRandom

/**
 * Handles Android notification quick actions (`Approve` / `Deny`) for pending Sokami approvals.
 * Protected by `android:exported="false"` AND a per-process cryptographic nonce verified on every broadcast.
 * On stale nonce (post-restart), RPC failure, or timeout (>8s), updates the notification with an activity
 * `contentIntent` (compliant with Android 12+ notification trampoline & Android 14+ BAL restrictions) and
 * clears stale quick-action buttons instead of calling `startActivity()` from a BroadcastReceiver.
 */
class ApprovalActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent?) {
        if (intent == null) return
        val action = intent.action ?: return
        if (action != ACTION_APPROVE_ONCE && action != ACTION_DENY) return

        val backendName = intent.getStringExtra(EXTRA_BACKEND) ?: return
        val approvalId = intent.getStringExtra(EXTRA_APPROVAL_ID) ?: return
        val sessionId = intent.getStringExtra(EXTRA_SESSION_ID)
        val notifId = intent.getIntExtra(EXTRA_NOTIF_ID, -1)
        val kind = runCatching { BackendKind.valueOf(backendName) }.getOrNull() ?: return

        val nonce = intent.getStringExtra(EXTRA_NONCE)
        if (nonce == null || nonce != processNonce) {
            // Local approval waiters do not survive process restarts; cancel stale notifications cleanly instead of re-alerting (P1-37).
            if (kind == BackendKind.LOCAL) {
                cancelNotification(context, notifId)
            } else {
                postInAppReviewFallbackNotification(context, kind, sessionId, approvalId, notifId)
            }
            return
        }

        val decision = if (action == ACTION_APPROVE_ONCE) ApprovalDecision.ALLOW_ONCE else ApprovalDecision.DENY
        val app = context.applicationContext as? SokamiApplication ?: return
        val pendingResult = goAsync()
        app.container.appScope.launch(Dispatchers.IO) {
            try {
                val target = if (kind == BackendKind.LOCAL) app.container.localBackend else app.container.remoteBackend
                val result = runCatching {
                    withTimeout(RPC_TIMEOUT_MS) {
                        target.respondApproval(approvalId, decision)
                    }
                }.getOrElse { Result.failure(it) }

                if (result.isSuccess) {
                    cancelNotification(context, notifId)
                } else if (kind == BackendKind.LOCAL) {
                    // Local waiter was already resolved, interrupted, or deleted: dismiss the stale notification.
                    cancelNotification(context, notifId)
                } else {
                    val stillPending = app.container.remoteBackend.state.value.approvals.any { it.id == approvalId }
                    if (stillPending) {
                        postInAppReviewFallbackNotification(context, kind, sessionId, approvalId, notifId)
                    } else {
                        cancelNotification(context, notifId)
                    }
                }
            } finally {
                pendingResult.finish()
            }
        }
    }

    private fun cancelNotification(context: Context, notifId: Int) {
        if (notifId > 0) {
            val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
            nm?.cancel(notifId)
        }
    }

    private fun postInAppReviewFallbackNotification(
        context: Context,
        backend: BackendKind,
        sessionId: String?,
        approvalId: String,
        notifId: Int,
    ) {
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            return
        }
        AgentForegroundService.ensureChannels(context)
        val openIntent = Intent(context, MainActivity::class.java).apply {
            setPackage(context.packageName)
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            putExtra(AgentForegroundService.EXTRA_NAV_BACKEND, backend.name)
            if (!sessionId.isNullOrBlank()) {
                putExtra(AgentForegroundService.EXTRA_NAV_SESSION_ID, sessionId)
            }
        }
        val targetNotifId = if (notifId > 0) notifId else 50_000 + (approvalId.hashCode() and 0x7FFF)
        val pi = PendingIntent.getActivity(
            context,
            targetNotifId,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val notif = NotificationCompat.Builder(context, AgentForegroundService.CHANNEL_ALERT)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(context.getString(UiR.string.app_name))
            .setContentText(context.getString(UiR.string.notif_approval_review_in_app))
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setPriority(NotificationCompat.PRIORITY_DEFAULT)
            .setOnlyAlertOnce(true)
            .setAutoCancel(true)
            .setContentIntent(pi)
            .build()
        val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
        nm?.notify(targetNotifId, notif)
    }

    companion object {
        const val ACTION_APPROVE_ONCE = "com.mashiro.sokami.action.APPROVAL_ALLOW_ONCE"
        const val ACTION_DENY = "com.mashiro.sokami.action.APPROVAL_DENY"
        const val EXTRA_BACKEND = "extra_backend"
        const val EXTRA_APPROVAL_ID = "extra_approval_id"
        const val EXTRA_SESSION_ID = "extra_session_id"
        const val EXTRA_NOTIF_ID = "extra_notif_id"
        const val EXTRA_NONCE = "extra_nonce"
        private const val RPC_TIMEOUT_MS = 8_000L

        internal val processNonce: String by lazy {
            val bytes = ByteArray(16)
            SecureRandom().nextBytes(bytes)
            bytes.joinToString("") { "%02x".format(it) }
        }
    }
}
