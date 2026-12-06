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
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import com.mashiro.sokami.MainActivity
import com.mashiro.sokami.R
import com.mashiro.sokami.SokamiApplication
import com.mashiro.sokami.core.BackendKind
import com.mashiro.sokami.core.SecretRedactor
import com.mashiro.sokami.ui.R as UiR
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger

/**
 * Keeps on-device Kotlin Agent coroutines alive across screen-off / background transitions
 * via an Android `specialUse` ForegroundService with a Stop action, auto-releasing after
 * 5 minutes of idle time. Hardened against Android 14+/15 FGS timing and background-start races.
 */
class AgentForegroundService : Service() {
    private val handler = Handler(Looper.getMainLooper())
    @Volatile private var lastStartId: Int = 0
    @Volatile private var promotedForeground: Boolean = false

    private val stopIdleRunnable = Runnable {
        synchronized(leaseLock) {
            if (currentActiveCount > 0) return@Runnable
            if (stopSelfResult(lastStartId)) {
                serviceStarted = false
                liveInstance = null
                stopForeground(STOP_FOREGROUND_REMOVE)
                promotedForeground = false
            }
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
                if (fromFgs && !promotedForeground) {
                    promoteForeground(getString(UiR.string.notif_run_idle), showStop = false)
                }
                (application as? SokamiApplication)?.container?.localBackend?.interruptAllRunning()
                handler.removeCallbacksAndMessages(null)
                synchronized(leaseLock) {
                    currentActiveCount = 0
                    if (liveInstance === this) {
                        serviceStarted = false
                        liveInstance = null
                    }
                }
                stopForeground(STOP_FOREGROUND_REMOVE)
                promotedForeground = false
                stopSelfResult(startId)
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
                val status = intent?.getStringExtra(EXTRA_STATUS) ?: getString(UiR.string.notif_run_title)
                promoteForeground(status, showStop = true)
                // If the turn already finished before onStartCommand ran, immediately schedule idle release!
                val alreadyIdle = synchronized(leaseLock) { currentActiveCount <= 0 }
                if (alreadyIdle) {
                    scheduleIdleRelease()
                }
                return START_NOT_STICKY
            }
        }
    }

    private fun promoteForeground(body: String, showStop: Boolean) {
        val notif = buildRunningNotification(body, showStop)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            startForeground(NOTIF_ID_RUN, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        } else {
            startForeground(NOTIF_ID_RUN, notif)
        }
        promotedForeground = true
    }

    internal fun updateRunningStatus(body: String) {
        handler.post {
            handler.removeCallbacks(stopIdleRunnable)
            if (promotedForeground) {
                val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
                nm.notify(NOTIF_ID_RUN, buildRunningNotification(body, showStop = true))
            }
        }
    }

    internal fun scheduleIdleRelease() {
        handler.post {
            val isIdle = synchronized(leaseLock) { currentActiveCount <= 0 }
            if (!isIdle) return@post
            if (promotedForeground) {
                val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
                nm.notify(NOTIF_ID_RUN, buildRunningNotification(getString(UiR.string.notif_run_idle), showStop = false))
            }
            handler.removeCallbacks(stopIdleRunnable)
            handler.postDelayed(stopIdleRunnable, IDLE_RELEASE_MS)
        }
    }

    override fun onDestroy() {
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
            .setContentTitle(getString(UiR.string.notif_run_title))
            .setContentText(safeBody)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setOngoing(showStop)
            .setOnlyAlertOnce(true)
            .setContentIntent(openPi)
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
        private const val ACTION_IDLE = "com.mashiro.sokami.action.FGS_IDLE"
        private const val ACTION_STOP_ALL = "com.mashiro.sokami.action.FGS_STOP_ALL"
        private const val EXTRA_STATUS = "status"
        private const val EXTRA_FROM_FGS = "from_fgs"
        const val EXTRA_NAV_BACKEND = "nav_backend"
        const val EXTRA_NAV_SESSION_ID = "nav_session_id"
        private const val IDLE_RELEASE_MS = 5L * 60L * 1000L

        private val leaseLock = Any()
        @Volatile private var currentActiveCount = 0
        @Volatile private var serviceStarted = false
        @Volatile private var liveInstance: AgentForegroundService? = null

        private val nextAlertId = AtomicInteger(2000)
        private val alertIdBySession = ConcurrentHashMap<String, Int>()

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

        fun updateLease(context: Context, activeCount: Int, status: String) {
            synchronized(leaseLock) {
                currentActiveCount = activeCount
                val inst = liveInstance
                if (activeCount > 0) {
                    if (inst != null && serviceStarted) {
                        inst.updateRunningStatus(status)
                    } else if (!serviceStarted) {
                        val intent = Intent(context, AgentForegroundService::class.java).apply {
                            action = ACTION_ACTIVE
                            putExtra(EXTRA_STATUS, status)
                            putExtra(EXTRA_FROM_FGS, true)
                        }
                        val ok = runCatching { ContextCompat.startForegroundService(context, intent) }.isSuccess
                        if (ok) serviceStarted = true
                    }
                } else {
                    // Use in-process callback instead of `startService()` (avoids BackgroundServiceStartNotAllowedException!).
                    // If `onStartCommand` has not executed yet, it checks `currentActiveCount <= 0` upon arrival.
                    inst?.scheduleIdleRelease()
                }
            }
        }

        fun postAttentionNotification(
            context: Context,
            backend: BackendKind,
            sessionId: String,
            title: String,
            body: String,
        ) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
                ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) !=
                PackageManager.PERMISSION_GRANTED
            ) {
                return
            }
            ensureChannels(context)
            val notifId = alertIdBySession.computeIfAbsent("${backend.name}:$sessionId") {
                nextAlertId.getAndIncrement()
            }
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
    }
}
