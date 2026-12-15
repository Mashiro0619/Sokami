package com.mashiro.sokami.service

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import com.mashiro.sokami.MainActivity
import com.mashiro.sokami.R
import com.mashiro.sokami.SokamiApplication
import com.mashiro.sokami.core.BackendKind
import com.mashiro.sokami.core.PendingApproval
import com.mashiro.sokami.core.ApprovalDecision
import com.mashiro.sokami.core.SecretRedactor
import com.mashiro.sokami.ui.R as UiR
import kotlinx.coroutines.CoroutineExceptionHandler
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import java.util.concurrent.atomic.AtomicInteger

/**
 * Keeps on-device Kotlin Agent coroutines alive across screen-off / background transitions
 * via an Android `specialUse` ForegroundService with a Stop action, auto-releasing after
 * 5 minutes of idle time. Hardened against Android 14+/15 FGS timing and background-start races.
 */
class AgentForegroundService : Service() {
    private val handler = Handler(Looper.getMainLooper())
    private val serviceExceptionHandler = CoroutineExceptionHandler { _, throwable ->
        Log.e("SokamiFgs", SecretRedactor.redact(throwable.message ?: throwable.javaClass.simpleName))
    }
    private val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate + serviceExceptionHandler)
    @Volatile private var lastStartId: Int = 0
    @Volatile private var promotedForeground: Boolean = false

    private val stopIdleRunnable = Runnable {
        val shouldStop = synchronized(leaseLock) { currentActiveCount <= 0 && !overlayKeepAlive }
        if (!shouldStop) return@Runnable
        val stopped = stopSelfResult(lastStartId)
        if (stopped) {
            stopForeground(STOP_FOREGROUND_REMOVE)
            promotedForeground = false
            synchronized(leaseLock) {
                if (liveInstance === this@AgentForegroundService) {
                    serviceStarted = false
                    liveInstance = null
                }
            }
        } else if (synchronized(leaseLock) { currentActiveCount <= 0 && !overlayKeepAlive }) {
            // A newer startId raced in while idle; re-arm idle release so the FGS never leaks.
            scheduleIdleRelease()
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        liveInstance = this
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        lastStartId = startId
        ensureChannels(this)
        val fromFgs = intent?.getBooleanExtra(EXTRA_FROM_FGS, false) == true

        when (intent?.action) {
            ACTION_STOP_ALL -> {
                handler.removeCallbacksAndMessages(null)
                // Always stay promoted briefly until remote `turn/interrupt` packets finish (or 2.5s timeout)
                // so Android 14-16 does not freeze the process mid-socket-write or leak FGS on stopSelfResult == false (P1-36).
                if (fromFgs || !promotedForeground) {
                    promoteForeground(getString(UiR.string.stop_pending), showStop = false)
                }
                val appContainer = (application as? SokamiApplication)?.container
                serviceScope.launch {
                    try {
                        appContainer?.stopAllRunningAndAwait(2_500L)
                    } finally {
                        val (canStop, keepForOverlay) = synchronized(leaseLock) {
                            (currentActiveCount <= 0 && !overlayKeepAlive) to (currentActiveCount <= 0 && overlayKeepAlive)
                        }
                        if (canStop) {
                            val stopped = stopSelfResult(startId)
                            if (stopped) {
                                stopForeground(STOP_FOREGROUND_REMOVE)
                                promotedForeground = false
                                synchronized(leaseLock) {
                                    if (liveInstance === this@AgentForegroundService) {
                                        serviceStarted = false
                                        liveInstance = null
                                    }
                                }
                            } else {
                                scheduleIdleRelease()
                            }
                        } else if (keepForOverlay) {
                            promoteForeground(getString(UiR.string.notif_run_idle), showStop = false)
                        } else if (promotedForeground) {
                            promoteForeground(synchronized(leaseLock) { latestStatus }, showStop = true)
                        }
                    }
                }
                return START_NOT_STICKY
            }
            ACTION_IDLE -> {
                if (fromFgs && !promotedForeground) {
                    promoteForeground(getString(UiR.string.notif_run_idle), showStop = false)
                }
                scheduleIdleRelease()
                return START_NOT_STICKY
            }
            else -> {
                handler.removeCallbacks(stopIdleRunnable)
                val (latest, alreadyIdle, keepForOverlay) = synchronized(leaseLock) {
                    liveInstance = this
                    serviceStarted = true
                    Triple(latestStatus, currentActiveCount <= 0, overlayKeepAlive)
                }
                val status = if (alreadyIdle) getString(UiR.string.notif_run_idle) else latest.ifBlank {
                    intent?.getStringExtra(EXTRA_STATUS) ?: getString(UiR.string.notif_run_title)
                }
                promoteForeground(status, showStop = !alreadyIdle)
                // If the turn already finished before onStartCommand ran and overlay isn't pinning FGS, schedule idle release.
                if (alreadyIdle && !keepForOverlay) {
                    scheduleIdleRelease()
                }
                return START_NOT_STICKY
            }
        }
    }

    private fun promoteForeground(body: String, showStop: Boolean) {
        val notif = buildRunningNotification(body, showStop)
        startForeground(NOTIF_ID_RUN, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        promotedForeground = true
    }

    internal fun updateRunningStatus() {
        handler.post {
            val body = synchronized(leaseLock) {
                if (liveInstance !== this || currentActiveCount <= 0) return@post
                latestStatus
            }
            handler.removeCallbacks(stopIdleRunnable)
            if (promotedForeground) {
                val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
                nm.notify(NOTIF_ID_RUN, buildRunningNotification(body, showStop = true))
            }
        }
    }

    internal fun refreshOverlayKeepAlive() {
        handler.post {
            val (stillNeeded, isActive, body) = synchronized(leaseLock) {
                if (liveInstance !== this) return@post
                Triple(overlayKeepAlive, currentActiveCount > 0, latestStatus)
            }
            if (stillNeeded) {
                handler.removeCallbacks(stopIdleRunnable)
                if (promotedForeground) {
                    val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
                    val text = if (isActive) body else getString(UiR.string.notif_run_idle)
                    nm.notify(NOTIF_ID_RUN, buildRunningNotification(text, showStop = isActive))
                }
            } else if (!isActive) {
                scheduleIdleRelease()
            }
        }
    }

    internal fun scheduleIdleRelease() {
        handler.post {
            val (isIdle, keepForOverlay) = synchronized(leaseLock) {
                (currentActiveCount <= 0) to overlayKeepAlive
            }
            if (!isIdle) return@post
            if (promotedForeground) {
                val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
                nm.notify(NOTIF_ID_RUN, buildRunningNotification(getString(UiR.string.notif_run_idle), showStop = false))
            }
            handler.removeCallbacks(stopIdleRunnable)
            if (!keepForOverlay) {
                handler.postDelayed(stopIdleRunnable, IDLE_RELEASE_MS)
            }
        }
    }

    override fun onDestroy() {
        serviceScope.cancel()
        handler.removeCallbacksAndMessages(null)
        synchronized(leaseLock) {
            if (liveInstance === this) {
                liveInstance = null
                serviceStarted = false
            }
            promotedForeground = false
        }
        super.onDestroy()
    }

    private fun buildRunningNotification(body: String, showStop: Boolean): Notification {
        val openIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val openPi = PendingIntent.getActivity(
            this,
            0,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val safeBody = SecretRedactor.redact(body)
        val builder = NotificationCompat.Builder(this, CHANNEL_RUN)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(getString(if (showStop) UiR.string.notif_run_title else UiR.string.app_name))
            .setContentText(safeBody)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setOngoing(showStop)
            .setOnlyAlertOnce(true)
            .setContentIntent(openPi)
        // Android 16 (API 36 / Baklava) Live Updates: promoted ongoing chip + ProgressStyle!
        if (showStop && Build.VERSION.SDK_INT >= Build.VERSION_CODES.BAKLAVA) {
            val active = synchronized(leaseLock) { currentActiveCount.coerceAtLeast(1) }
            builder
                .setRequestPromotedOngoing(true)
                .setShortCriticalText("Sokami · $active")
                .setStyle(
                    NotificationCompat.ProgressStyle()
                        .setProgressIndeterminate(true)
                        .setStyledByProgress(true),
                )
        }
        if (showStop) {
            val stopIntent = Intent(this, AgentForegroundService::class.java).setAction(ACTION_STOP_ALL)
            val stopPi = PendingIntent.getService(
                this,
                1,
                stopIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            builder.addAction(0, getString(UiR.string.composer_stop), stopPi)
        }
        return builder.build()
    }

    companion object {
        const val CHANNEL_RUN = "sokami_agent_run"
        const val CHANNEL_ALERT = "sokami_agent_alerts"
        private const val NOTIF_ID_RUN = 1001
        private const val ACTION_ACTIVE = "com.mashiro.sokami.action.FGS_ACTIVE"
        private const val ACTION_OVERLAY_KEEPALIVE = "com.mashiro.sokami.action.FGS_OVERLAY_KEEPALIVE"
        private const val ACTION_IDLE = "com.mashiro.sokami.action.FGS_IDLE"
        private const val ACTION_STOP_ALL = "com.mashiro.sokami.action.FGS_STOP_ALL"
        private const val EXTRA_STATUS = "status"
        private const val EXTRA_FROM_FGS = "from_fgs"
        const val EXTRA_NAV_BACKEND = "nav_backend"
        const val EXTRA_NAV_SESSION_ID = "nav_session_id"
        private const val IDLE_RELEASE_MS = 5L * 60L * 1000L

        private val leaseLock = Any()
        @Volatile private var currentActiveCount = 0
        @Volatile private var overlayKeepAlive = false
        @Volatile private var latestStatus: String = ""
        @Volatile private var lastAppliedSeq: Long = -1L
        @Volatile private var serviceStarted = false
        @Volatile private var liveInstance: AgentForegroundService? = null

        private val nextAlertId = AtomicInteger(2000)
        private val alertMapLock = Any()
        private val alertIdBySession = LinkedHashMap<String, Int>(64, 0.75f, true)
        private val approvalNotifIds = LinkedHashMap<String, Int>(64, 0.75f, true)
        private const val MAX_TRACKED_ALERT_IDS = 128

        private fun allocNotifId(key: String): Int = synchronized(alertMapLock) {
            alertIdBySession[key]?.let { return it }
            val allocated = nextAlertId.getAndIncrement()
            alertIdBySession[key] = allocated
            while (alertIdBySession.size > MAX_TRACKED_ALERT_IDS) {
                val oldest = alertIdBySession.entries.firstOrNull()?.key ?: break
                alertIdBySession.remove(oldest)
            }
            allocated
        }

        fun cancelApprovalNotification(context: Context, backend: BackendKind, approvalId: String) {
            val notifId = synchronized(alertMapLock) {
                approvalNotifIds.remove("${backend.name}:$approvalId")
            } ?: return
            val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
            nm?.cancel(notifId)
        }

        fun ensureChannels(context: Context) {
            val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            if (nm.getNotificationChannel(CHANNEL_RUN) == null) {
                nm.createNotificationChannel(
                    NotificationChannel(
                        CHANNEL_RUN,
                        context.getString(UiR.string.notif_channel_run_name),
                        NotificationManager.IMPORTANCE_LOW,
                    ).apply {
                        description = context.getString(UiR.string.notif_channel_run_desc)
                    },
                )
            }
            if (nm.getNotificationChannel(CHANNEL_ALERT) == null) {
                nm.createNotificationChannel(
                    NotificationChannel(
                        CHANNEL_ALERT,
                        context.getString(UiR.string.notif_channel_alert_name),
                        NotificationManager.IMPORTANCE_HIGH,
                    ).apply {
                        description = context.getString(UiR.string.notif_channel_alert_desc)
                    },
                )
            }
        }

        /**
         * Coordinates the optional floating control capsule with the existing `specialUse`
         * [AgentForegroundService] so Android 14+ never launches a separate unpromoted background
         * service (`BackgroundServiceStartNotAllowedException`).
         */
        fun syncOverlayKeepAlive(context: Context, enabled: Boolean) {
            var shouldStartFgs = false
            var instToRefresh: AgentForegroundService? = null
            var instToIdle: AgentForegroundService? = null
            synchronized(leaseLock) {
                overlayKeepAlive = enabled
                val inst = liveInstance
                if (enabled) {
                    if (inst != null && serviceStarted) {
                        instToRefresh = inst
                    } else if (!serviceStarted) {
                        serviceStarted = true
                        shouldStartFgs = true
                    }
                } else if (currentActiveCount <= 0) {
                    instToIdle = inst
                }
            }
            if (shouldStartFgs) {
                val intent = Intent(context.applicationContext, AgentForegroundService::class.java).apply {
                    action = ACTION_OVERLAY_KEEPALIVE
                    putExtra(EXTRA_STATUS, context.getString(UiR.string.notif_run_idle))
                    putExtra(EXTRA_FROM_FGS, true)
                }
                val ok = runCatching { ContextCompat.startForegroundService(context.applicationContext, intent) }.isSuccess
                if (!ok) {
                    synchronized(leaseLock) {
                        if (liveInstance == null) serviceStarted = false
                    }
                }
            } else {
                instToRefresh?.refreshOverlayKeepAlive()
                instToIdle?.scheduleIdleRelease()
            }
        }

        fun updateLease(context: Context, activeCount: Int, status: String, seq: Long = Long.MAX_VALUE) {
            var shouldStartFgs = false
            var instToUpdate: AgentForegroundService? = null
            var instToIdle: AgentForegroundService? = null
            synchronized(leaseLock) {
                if (seq != Long.MAX_VALUE && seq < lastAppliedSeq) return
                if (seq != Long.MAX_VALUE) lastAppliedSeq = seq
                currentActiveCount = activeCount
                latestStatus = status
                val inst = liveInstance
                if (activeCount > 0) {
                    if (inst != null && serviceStarted) {
                        instToUpdate = inst
                    } else if (!serviceStarted) {
                        serviceStarted = true
                        shouldStartFgs = true
                    }
                } else {
                    // Use in-process callback instead of `startService()` (avoids BackgroundServiceStartNotAllowedException!).
                    // If `onStartCommand` has not executed yet, it checks `currentActiveCount <= 0` upon arrival.
                    instToIdle = inst
                }
            }
            // Run cross-process Binder IPC strictly outside `leaseLock`.
            if (shouldStartFgs) {
                val intent = Intent(context, AgentForegroundService::class.java).apply {
                    action = ACTION_ACTIVE
                    putExtra(EXTRA_STATUS, status)
                    putExtra(EXTRA_FROM_FGS, true)
                }
                val ok = runCatching { ContextCompat.startForegroundService(context, intent) }.isSuccess
                if (!ok) {
                    synchronized(leaseLock) {
                        if (liveInstance == null) serviceStarted = false
                    }
                }
            } else {
                instToUpdate?.updateRunningStatus()
                instToIdle?.scheduleIdleRelease()
            }
        }

        fun postAttentionNotification(
            context: Context,
            backend: BackendKind,
            sessionId: String,
            title: String,
            body: String,
        ) {
            if (ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) !=
                PackageManager.PERMISSION_GRANTED
            ) {
                return
            }
            ensureChannels(context)
            val notifId = allocNotifId("${backend.name}:$sessionId")
            val intent = Intent(context, MainActivity::class.java).apply {
                setPackage(context.packageName)
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
                putExtra(EXTRA_NAV_BACKEND, backend.name)
                putExtra(EXTRA_NAV_SESSION_ID, sessionId)
            }
            val pi = PendingIntent.getActivity(
                context,
                notifId,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            val safeTitle = SecretRedactor.redact(title).take(120)
            val safeBody = SecretRedactor.redact(body).take(200)
            val notif = NotificationCompat.Builder(context, CHANNEL_ALERT)
                .setSmallIcon(R.drawable.ic_notification)
                .setContentTitle(safeTitle)
                .setContentText(safeBody)
                .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setAutoCancel(true)
                .setContentIntent(pi)
                .build()
            val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            nm.notify(notifId, notif)
        }

        /**
         * Posts a high-priority notification with one-tap `Approve` / `Deny` actions for a pending
         * tool approval (safe for both Local and Remote backends via [ApprovalActionReceiver]).
         */
        fun postApprovalNotification(
            context: Context,
            backend: BackendKind,
            approval: PendingApproval,
            title: String,
            body: String,
        ) {
            if (ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) !=
                PackageManager.PERMISSION_GRANTED
            ) {
                return
            }
            ensureChannels(context)
            val notifId = allocNotifId("${backend.name}:${approval.sessionId}:${approval.id}")
            synchronized(alertMapLock) {
                approvalNotifIds["${backend.name}:${approval.id}"] = notifId
                while (approvalNotifIds.size > MAX_TRACKED_ALERT_IDS) {
                    val oldest = approvalNotifIds.entries.firstOrNull()?.key ?: break
                    approvalNotifIds.remove(oldest)
                }
            }
            val openIntent = Intent(context, MainActivity::class.java).apply {
                setPackage(context.packageName)
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
                putExtra(EXTRA_NAV_BACKEND, backend.name)
                putExtra(EXTRA_NAV_SESSION_ID, approval.sessionId)
            }
            val openPi = PendingIntent.getActivity(
                context,
                notifId,
                openIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )

            fun buildActionPi(action: String, reqOffset: Int): PendingIntent {
                val i = Intent(context, ApprovalActionReceiver::class.java).apply {
                    setPackage(context.packageName)
                    this.action = action
                    putExtra(ApprovalActionReceiver.EXTRA_BACKEND, backend.name)
                    putExtra(ApprovalActionReceiver.EXTRA_APPROVAL_ID, approval.id)
                    putExtra(ApprovalActionReceiver.EXTRA_SESSION_ID, approval.sessionId)
                    putExtra(ApprovalActionReceiver.EXTRA_NOTIF_ID, notifId)
                    putExtra(ApprovalActionReceiver.EXTRA_NONCE, ApprovalActionReceiver.processNonce)
                }
                return PendingIntent.getBroadcast(
                    context,
                    notifId * 4 + reqOffset,
                    i,
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
                )
            }

            val safeTitle = SecretRedactor.redact(title).take(120)
            val approvalCommand = approval.command?.trim().orEmpty()
            val approvalReason = approval.dangerousReason?.trim().orEmpty()
            val richBody = buildString {
                append(body.trim())
                if (approvalCommand.isNotEmpty()) {
                    if (isNotEmpty()) append('\n')
                    append("$ ").append(approvalCommand.take(200))
                }
                if (approval.paths.isNotEmpty()) {
                    if (isNotEmpty()) append('\n')
                    append(approval.paths.take(3).joinToString(", "))
                }
                if (approvalReason.isNotEmpty()) {
                    if (isNotEmpty()) append('\n')
                    append("! ").append(approvalReason.take(160))
                }
            }
            val safeBody = SecretRedactor.redact(richBody).take(480)
            val shortBody = safeBody.lineSequence().firstOrNull().orEmpty().take(180)
            val allowQuickApprove = approval.canQuickApprove
            val builder = NotificationCompat.Builder(context, CHANNEL_ALERT)
                .setSmallIcon(R.drawable.ic_notification)
                .setContentTitle(safeTitle)
                .setContentText(shortBody)
                .setStyle(NotificationCompat.BigTextStyle().bigText(safeBody))
                .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setAutoCancel(true)
                .setContentIntent(openPi)
                // Restrict one-tap Approve strictly to LOW/MEDIUM risk; HIGH/CRITICAL require in-app review.
                .apply {
                    if (allowQuickApprove) {
                        addAction(
                            0,
                            context.getString(UiR.string.notif_action_approve),
                            buildActionPi(ApprovalActionReceiver.ACTION_APPROVE_ONCE, 1),
                        )
                    }
                    if (approval.permits(ApprovalDecision.DENY)) {
                        addAction(
                            0,
                            context.getString(UiR.string.notif_action_deny),
                            buildActionPi(ApprovalActionReceiver.ACTION_DENY, 2),
                        )
                    }
                }
            val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            nm.notify(notifId, builder.build())
        }
    }
}
