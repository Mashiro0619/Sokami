package com.mashiro.sokami.remote

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

/**
 * Monitors Android default network transitions (Wi-Fi <-> 5G / regain after Doze or tunnel drop)
 * via [ConnectivityManager.registerDefaultNetworkCallback] and immediately wakes up
 * [RemoteDesktopBackend.reconnectNow] without waiting for exponential backoff.
 */
class RemoteNetworkMonitor(
    private val context: Context,
    private val onNetworkRegained: () -> Unit,
) {
    private val registered = AtomicBoolean(false)
    private val lastWakeAtMs = AtomicLong(0L)
    @Volatile private var lastNetworkHandle: Long = -1L
    private var callback: ConnectivityManager.NetworkCallback? = null

    fun start() {
        if (!registered.compareAndSet(false, true)) return
        val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: run {
            registered.set(false)
            return
        }
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                val handle = network.networkHandle
                val prev = lastNetworkHandle
                lastNetworkHandle = handle
                // Skip initial registration callback on the very first network; trigger on network switch or regain.
                if (prev != -1L && prev != handle) {
                    triggerDebounced()
                }
            }

            override fun onCapabilitiesChanged(network: Network, networkCapabilities: NetworkCapabilities) {
                if (networkCapabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) &&
                    networkCapabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
                ) {
                    val handle = network.networkHandle
                    if (lastNetworkHandle != handle) {
                        lastNetworkHandle = handle
                        triggerDebounced()
                    }
                }
            }

            override fun onLost(network: Network) {
                if (lastNetworkHandle == network.networkHandle) {
                    lastNetworkHandle = 0L
                }
            }
        }
        callback = cb
        val ok = runCatching { cm.registerDefaultNetworkCallback(cb) }.isSuccess
        if (!ok) {
            callback = null
            registered.set(false)
        }
    }

    fun stop() {
        if (!registered.compareAndSet(true, false)) return
        val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return
        callback?.let {
            try {
                cm.unregisterNetworkCallback(it)
            } catch (_: Exception) {
                // Best-effort cleanup during teardown.
            }
        }
        callback = null
    }

    private fun triggerDebounced() {
        val now = System.currentTimeMillis()
        val prev = lastWakeAtMs.get()
        if (now - prev >= WAKE_DEBOUNCE_MS && lastWakeAtMs.compareAndSet(prev, now)) {
            onNetworkRegained()
        }
    }

    companion object {
        private const val WAKE_DEBOUNCE_MS = 1_500L
    }
}
