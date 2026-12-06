package com.mashiro.sokami.service

import android.app.Notification
import android.service.notification.NotificationListenerService
import com.mashiro.sokami.localtools.ActiveNotificationRecord
import com.mashiro.sokami.localtools.NotificationBridge
import com.mashiro.sokami.localtools.NotificationDriver

/**
 * Optional Level 1 Android NotificationListenerService returning live active notifications.
 * Plaintext notifications are never written here; `LocalAndroidBackend` encrypts tool output
 * via Android Keystore AES-256-GCM before persisting to SQLite.
 */
class SokamiNotificationListenerService : NotificationListenerService(), NotificationDriver {
    override fun onListenerConnected() {
        super.onListenerConnected()
        NotificationBridge.driver = this
    }

    override fun onListenerDisconnected() {
        if (NotificationBridge.driver === this) NotificationBridge.driver = null
        super.onListenerDisconnected()
    }

    override fun onDestroy() {
        if (NotificationBridge.driver === this) NotificationBridge.driver = null
        super.onDestroy()
    }

    override fun listActiveNotifications(limit: Int): List<ActiveNotificationRecord> {
        val list = runCatching { activeNotifications }.getOrNull() ?: return emptyList()
        return list
            .filter { it.packageName != packageName }
            .sortedByDescending { it.postTime }
            .take(limit)
            .mapNotNull { sbn ->
                runCatching {
                    val extras = sbn.notification?.extras
                    val title = extras?.getCharSequence(Notification.EXTRA_TITLE)?.toString().orEmpty().take(160)
                    val text = (
                        extras?.getCharSequence(Notification.EXTRA_BIG_TEXT)
                            ?: extras?.getCharSequence(Notification.EXTRA_TEXT)
                        )?.toString().orEmpty().take(400)
                    ActiveNotificationRecord(
                        packageName = sbn.packageName,
                        title = title,
                        text = text,
                        postedAt = sbn.postTime,
                    )
                }.getOrNull()
            }
    }
}
