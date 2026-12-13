package com.mashiro.sokami.remote

import com.mashiro.sokami.core.InterruptReason
import com.mashiro.sokami.core.LastTurnSummary
import com.mashiro.sokami.core.TurnStatus
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import okhttp3.OkHttpClient
import org.junit.Assert.assertEquals
import org.junit.Test

class RemoteTurnNotificationTest {
    @Test
    fun imageAndReplayFailuresRemainLocalAndKeepTheExistingBanner() = runTest {
        val credentials = object : RemoteCredentialStore {
            override fun lastServerOrigin() = "http://127.0.0.1"
            override fun load(): SavedRemoteCredentials? = null
            override fun save(creds: SavedRemoteCredentials) = Unit
            override fun clearTokenOnly() = Unit
        }
        val backend = RemoteDesktopBackend(
            OkHttpClient(), credentials, backgroundScope, "test-build",
            formatRpcError = { if (it == "turn.not_retryable") "Localized denial" else null },
        )
        backend._state.value = backend.state.value.copy(bannerError = "connection")
        assertEquals(true, backend.loadRemoteImageDataUrl("offline", 256).isFailure)
        assertEquals(true, backend.retryTurn("turn", "message").isFailure)
        assertEquals(true, backend.editTurn("turn", "message", "edited").isFailure)
        val denial = backend.runRpc<Unit>(showBanner = false) {
            throw RemoteRpcException(-32000, "cannot retry a turn that executed tool calls", "turn.not_retryable")
        }
        assertEquals("Localized denial", denial.exceptionOrNull()?.message)
        assertEquals("connection", backend.state.value.bannerError)
    }

    @Test
    fun accountSummaryAndBufferedTranscriptOnlyAnnounceEachTerminalTurnOnce() = runTest {
        val credentials = object : RemoteCredentialStore {
            override fun lastServerOrigin() = "http://127.0.0.1"
            override fun load(): SavedRemoteCredentials? = null
            override fun save(creds: SavedRemoteCredentials) = Unit
            override fun clearTokenOnly() = Unit
        }
        val http = OkHttpClient()
        val exits = mutableListOf<LastTurnSummary>()
        val backend = RemoteDesktopBackend(http, credentials, backgroundScope, "test-build",
            onTurnCompleted = { _, _, turn -> exits.add(turn) },
        )
        val socket = SokamiRemoteSocketClient(
            appVersion = "test-build", serverOrigin = credentials.lastServerOrigin(), token = "", deviceName = "test",
            httpClient = http, pairApi = RemotePairApi(http), scope = backgroundScope,
            onConnected = {}, onNotification = { _, _ -> },
        )
        backend.client = socket
        fun summary(id: String, status: String, reason: String? = null) {
            val json = """{"session":{"id":"s","title":"Report","lastTurn":{"id":"$id","status":"$status","interruptReason":${Json.encodeToString(reason)}}}}"""
            backend.handleNotification(socket, "session/updated", Json.parseToJsonElement(json).jsonObject)
        }
        fun exit(id: String, status: String, reason: String? = null) {
            val json = """{"sessionId":"s","seq":10,"turn":{"id":"$id","status":"$status","interruptReason":${Json.encodeToString(reason)}}}"""
            backend.handleNotification(socket, "turn/completed", Json.parseToJsonElement(json).jsonObject)
        }
        summary("past", "completed")
        summary("new1", "running")
        summary("new1", "failed")
        exit("new1", "failed")
        backend.bufferingSessionId = "s"
        summary("new2", "running")
        exit("new2", "interrupted", "schedule_timeout")
        summary("new2", "interrupted", "schedule_timeout")
        exit("new3", "completed")
        exit("new4", "future_status")
        exit("new5", "running")
        summary("new6", "running")
        summary("new6", "interrupted", "schedule_timeout")
        exit("new6", "interrupted", "schedule_timeout")
        assertEquals(listOf(
            LastTurnSummary("new1", TurnStatus.FAILED),
            LastTurnSummary("new2", TurnStatus.INTERRUPTED, InterruptReason.SCHEDULE_TIMEOUT),
            LastTurnSummary("new3", TurnStatus.COMPLETED),
            LastTurnSummary("new4", TurnStatus.UNKNOWN),
            LastTurnSummary("new6", TurnStatus.INTERRUPTED, InterruptReason.SCHEDULE_TIMEOUT),
        ), exits)
        socket.dispose()
    }
}
