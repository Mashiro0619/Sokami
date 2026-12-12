package com.mashiro.sokami

import android.content.Context
import com.mashiro.sokami.localtools.RomKeepAlive
import com.mashiro.sokami.localtools.ShizukuAccessState
import com.mashiro.sokami.localtools.ShizukuVirtualDisplayDriver
import com.mashiro.sokami.localtools.adb.LocalAdbState
import com.mashiro.sokami.ui.R as UiR
import com.mashiro.sokami.ui.settings.KeepAliveRowUi
import com.mashiro.sokami.ui.settings.L2BridgeSnapshotUi
import com.mashiro.sokami.ui.settings.ShizukuStatusKind

/** Pure mapper producing [L2BridgeSnapshotUi] for Capabilities settings without capturing an Activity reference. */
internal object L2BridgeSnapshotMapper {
    fun build(
        context: Context,
        rom: RomKeepAlive.Rom,
        shizukuState: ShizukuAccessState,
        adbState: LocalAdbState,
        adbPairingPort: Int?,
        adbPairingBusy: Boolean,
        adbPairingError: String?,
        floatingOverlayGranted: Boolean,
        floatingOverlayEnabled: Boolean,
        isZh: Boolean,
        launchKeepAliveSettings: (RomKeepAlive.Vendor, RomKeepAlive.Kind) -> Unit,
    ): L2BridgeSnapshotUi {
        val shizukuKind = when (shizukuState) {
            ShizukuAccessState.NotInstalled -> ShizukuStatusKind.NOT_INSTALLED
            ShizukuAccessState.InstalledNotRunning -> ShizukuStatusKind.NOT_RUNNING
            is ShizukuAccessState.RunningNoPermission -> ShizukuStatusKind.NEEDS_PERMISSION
            is ShizukuAccessState.Unsupported -> ShizukuStatusKind.NOT_RUNNING
            ShizukuAccessState.Ready -> ShizukuStatusKind.READY
        }
        val adbLabel = when (adbState) {
            LocalAdbState.NotPaired -> context.getString(UiR.string.cap_not_granted)
            LocalAdbState.Off -> context.getString(UiR.string.conn_disconnected)
            LocalAdbState.Connecting -> context.getString(UiR.string.conn_connecting)
            is LocalAdbState.Ready -> if (adbState.connected) "uid=${adbState.uid ?: 2000}" else context.getString(UiR.string.cap_granted)
            is LocalAdbState.Unreachable -> adbState.detail ?: context.getString(UiR.string.conn_disconnected)
        }
        val batteryExempt = RomKeepAlive.isBatteryOptimizedExempt(context)
        val keepAliveRows = buildList {
            val battRow = RomKeepAlive.Kind.Battery
            add(
                KeepAliveRowUi(
                    id = "battery",
                    title = context.getString(UiR.string.cap_keepalive_battery),
                    statusLabel = context.getString(if (batteryExempt) UiR.string.cap_keepalive_exempt else UiR.string.cap_keepalive_not_exempt),
                    hint = RomKeepAlive.hint(rom.vendor, battRow).text(isZh),
                    isExempt = batteryExempt,
                    onOpenSettings = { launchKeepAliveSettings(rom.vendor, battRow) },
                ),
            )
            if (rom.vendor != RomKeepAlive.Vendor.Google && rom.vendor != RomKeepAlive.Vendor.Other) {
                add(
                    KeepAliveRowUi(
                        id = "autostart",
                        title = context.getString(UiR.string.cap_keepalive_autostart),
                        statusLabel = context.getString(UiR.string.cap_keepalive_manual),
                        hint = RomKeepAlive.hint(rom.vendor, RomKeepAlive.Kind.AutoStart).text(isZh),
                        isExempt = false,
                        onOpenSettings = { launchKeepAliveSettings(rom.vendor, RomKeepAlive.Kind.AutoStart) },
                    ),
                )
                add(
                    KeepAliveRowUi(
                        id = "background",
                        title = context.getString(UiR.string.cap_keepalive_background),
                        statusLabel = context.getString(UiR.string.cap_keepalive_manual),
                        hint = RomKeepAlive.hint(rom.vendor, RomKeepAlive.Kind.Background).text(isZh),
                        isExempt = false,
                        onOpenSettings = { launchKeepAliveSettings(rom.vendor, RomKeepAlive.Kind.Background) },
                    ),
                )
            }
        }
        return L2BridgeSnapshotUi(
            shizukuStatus = shizukuKind,
            shizukuDetail = ShizukuVirtualDisplayDriver.lastProbeDetail.orEmpty(),
            adbStateLabel = adbLabel,
            adbPaired = adbState !is LocalAdbState.NotPaired,
            adbConnected = (adbState as? LocalAdbState.Ready)?.connected == true,
            adbPairingPort = adbPairingPort,
            adbPairingBusy = adbPairingBusy,
            adbPairingError = adbPairingError,
            floatingOverlayGranted = floatingOverlayGranted,
            floatingOverlayEnabled = floatingOverlayEnabled,
            oemRomLabel = rom.label(isZh),
            keepAliveRows = keepAliveRows,
        )
    }
}
