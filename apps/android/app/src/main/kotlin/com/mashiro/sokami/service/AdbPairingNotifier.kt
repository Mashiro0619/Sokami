package com.mashiro.sokami.service

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.RemoteInput
import androidx.core.content.ContextCompat
import com.mashiro.sokami.MainActivity
import com.mashiro.sokami.R
import com.mashiro.sokami.SokamiApplication
import com.mashiro.sokami.localtools.adb.AdbPairingException
import com.mashiro.sokami.localtools.adb.LocalAdbManager
import com.mashiro.sokami.ui.R as UiR
import kotlinx.coroutines.launch
import java.security.SecureRandom

/**
 * Interactive notification-reply Wireless ADB 6-digit pairing helper.
 * Lets the user stay inside Android Settings -> Wireless Debugging -> "Pair device with pairing code"
 * and reply with the 6-digit code directly from the shade without switching apps!
 */
object AdbPairingNotifier {
    const val CHANNEL_PAIRING = "sokami_adb_pairing"
    const val NOTIF_ID = 1091
    const val KEY_CODE_REPLY = "adb_pairing_code"
    const val ACTION_REPLY = "com.mashiro.sokami.action.ADB_PAIR_REPLY"
    const val ACTION_CANCEL = "com.mashiro.sokami.action.ADB_PAIR_CANCEL"
    const val EXTRA_NONCE = "nonce"

    internal val processNonce: String = ByteArray(16).also { SecureRandom().nextBytes(it) }
        .joinToString("") { "%02x".format(it) }

    fun ensureChannel(context: Context) {
        val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (nm.getNotificationChannel(CHANNEL_PAIRING) == null) {
            nm.createNotificationChannel(
                NotificationChannel(
                    CHANNEL_PAIRING,
                    context.getString(UiR.string.adb_notif_channel_name),
                    NotificationManager.IMPORTANCE_HIGH,
                ).apply {
                    description = context.getString(UiR.string.adb_notif_channel_desc)
                },
            )
        }
    }

    fun handleEvent(context: Context, event: LocalAdbManager.PairingEvent) {
        if (!hasNotificationPermission(context)) return
        ensureChannel(context)
        val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        when (event) {
            LocalAdbManager.PairingEvent.Waiting -> {
                nm.notify(
                    NOTIF_ID,
                    baseBuilder(context)
                        .setContentTitle(context.getString(UiR.string.adb_notif_waiting_title))
                        .setContentText(context.getString(UiR.string.adb_notif_waiting_body))
                        .setOngoing(true)
                        .addAction(cancelAction(context))
                        .build(),
                )
            }
            is LocalAdbManager.PairingEvent.FoundPort -> {
                nm.notify(
                    NOTIF_ID,
                    baseBuilder(context)
                        .setContentTitle(context.getString(UiR.string.adb_notif_found_title, event.port))
                        .setContentText(context.getString(UiR.string.adb_notif_found_body))
                        .setOngoing(true)
                        .addAction(replyAction(context))
                        .addAction(cancelAction(context))
                        .build(),
                )
            }
            LocalAdbManager.PairingEvent.Busy -> {
                nm.notify(
                    NOTIF_ID,
                    baseBuilder(context)
                        .setContentTitle(context.getString(UiR.string.adb_notif_pairing_title))
                        .setContentText(context.getString(UiR.string.adb_notif_pairing_body))
                        .setProgress(0, 0, true)
                        .setOngoing(true)
                        .build(),
                )
            }
            is LocalAdbManager.PairingEvent.Failed -> {
                val msg = when (event.kind) {
                    AdbPairingException.Kind.WrongCode -> context.getString(UiR.string.adb_err_wrong_code)
                    AdbPairingException.Kind.NoService -> context.getString(UiR.string.adb_err_no_service)
                    AdbPairingException.Kind.Timeout -> context.getString(UiR.string.adb_err_no_service)
                    AdbPairingException.Kind.Unsupported -> context.getString(UiR.string.adb_err_unsupported)
                    AdbPairingException.Kind.Other -> context.getString(UiR.string.adb_err_generic)
                }
                val b = baseBuilder(context)
                    .setContentTitle(context.getString(UiR.string.adb_notif_failed_title))
                    .setContentText(msg)
                    .setOngoing(event.port != null)
                if (event.port != null) {
                    b.addAction(replyAction(context))
                }
                b.addAction(cancelAction(context))
                nm.notify(NOTIF_ID, b.build())
            }
            is LocalAdbManager.PairingEvent.Done -> {
                val body = if (event.connected) {
                    context.getString(UiR.string.adb_notif_done_connected)
                } else {
                    context.getString(UiR.string.adb_notif_done_paired)
                }
                nm.notify(
                    NOTIF_ID,
                    baseBuilder(context)
                        .setContentTitle(context.getString(UiR.string.adb_notif_done_title))
                        .setContentText(body)
                        .setAutoCancel(true)
                        .setOngoing(false)
                        .build(),
                )
            }
            LocalAdbManager.PairingEvent.Cancelled -> {
                nm.cancel(NOTIF_ID)
            }
        }
    }

    private fun hasNotificationPermission(context: Context): Boolean =
        ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) ==
            PackageManager.PERMISSION_GRANTED

    private fun baseBuilder(context: Context): NotificationCompat.Builder {
        val openPi = PendingIntent.getActivity(
            context,
            NOTIF_ID,
            Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        return NotificationCompat.Builder(context, CHANNEL_PAIRING)
            .setSmallIcon(R.drawable.ic_notification)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setOnlyAlertOnce(true)
            .setContentIntent(openPi)
    }

    private fun replyAction(context: Context): NotificationCompat.Action {
        val remoteInput = RemoteInput.Builder(KEY_CODE_REPLY)
            .setLabel(context.getString(UiR.string.adb_notif_reply_hint))
            .build()
        val intent = Intent(context, AdbPairingReceiver::class.java).apply {
            setPackage(context.packageName)
            action = ACTION_REPLY
            putExtra(EXTRA_NONCE, processNonce)
        }
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) PendingIntent.FLAG_MUTABLE else 0
        val pi = PendingIntent.getBroadcast(context, NOTIF_ID + 1, intent, flags)
        return NotificationCompat.Action.Builder(0, context.getString(UiR.string.adb_notif_reply_action), pi)
            .addRemoteInput(remoteInput)
            .setAllowGeneratedReplies(false)
            .build()
    }

    private fun cancelAction(context: Context): NotificationCompat.Action {
        val intent = Intent(context, AdbPairingReceiver::class.java).apply {
            setPackage(context.packageName)
            action = ACTION_CANCEL
            putExtra(EXTRA_NONCE, processNonce)
        }
        val pi = PendingIntent.getBroadcast(
            context,
            NOTIF_ID + 2,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        return NotificationCompat.Action.Builder(0, context.getString(UiR.string.action_cancel), pi).build()
    }
}

class AdbPairingReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.getStringExtra(AdbPairingNotifier.EXTRA_NONCE) != AdbPairingNotifier.processNonce) return
        val app = context.applicationContext as? SokamiApplication ?: return
        val manager = app.container.localAdbManager
        when (intent.action) {
            AdbPairingNotifier.ACTION_CANCEL -> {
                manager.cancelPairing()
            }
            AdbPairingNotifier.ACTION_REPLY -> {
                val input = RemoteInput.getResultsFromIntent(intent)
                    ?.getCharSequence(AdbPairingNotifier.KEY_CODE_REPLY)
                    ?.toString()
                    ?.trim()
                    .orEmpty()
                if (input.isEmpty()) return
                val pending = goAsync()
                app.container.appScope.launch {
                    try {
                        manager.pair(input)
                    } finally {
                        pending.finish()
                    }
                }
            }
        }
    }
}
