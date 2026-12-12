package com.mashiro.sokami.remote

import com.mashiro.sokami.core.TurnStatus
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import okhttp3.OkHttpClient
import org.junit.Assert.assertEquals
import org.junit.Test

class RemoteTurnNotificationTest {
    @Test
    fun accountSummaryAndBufferedTranscriptOnlyAnnounceEachTerminalTurnOnce() = runTest {
        val credentials = object : RemoteCredentialStore {
            override fun lastServerOrigin() = "http://127.0.0.1"
            override fun load(): SavedRemoteCredentials? = null
            override fun save(creds: SavedRemoteCredentials) = Unit
            override fun clearTokenOnly() = Unit
        }
        val http = OkHttpClient()
        val statuses = mutableListOf<TurnStatus>()
        val backend = RemoteDesktopBackend(http, credentials, backgroundScope, "test-build",
            onTurnCompleted = { _, _, status -> statuses.add(status) },
        )
        val socket = SokamiRemoteSocketClient(
            appVersion = "test-build", serverOrigin = credentials.lastServerOrigin(), token = "", deviceName = "test",
            httpClient = http, pairApi = RemotePairApi(http), scope = backgroundScope,
            onConnected = {}, onNotification = { _, _ -> },
        )
        backend.client = socket
        fun summary(id: String, status: String) {
            val json = """{"session":{"id":"s","title":"Report","lastTurn":{"id":"$id","status":"$status"}}}"""
            backend.handleNotification(socket, "session/updated", Json.parseToJsonElement(json).jsonObject)
        }
        fun exit(id: String, status: String) {
            val json = """{"sessionId":"s","seq":10,"turn":{"id":"$id","status":"$status"}}"""
            backend.handleNotification(socket, "turn/completed", Json.parseToJsonElement(json).jsonObject)
        }
        summary("past", "completed")
        summary("new1", "running")
        summary("new1", "failed")
        exit("new1", "failed")
        backend.bufferingSessionId = "s"
        summary("new2", "running")
        exit("new2", "interrupted")
        summary("new2", "interrupted")
        exit("new3", "completed")
        exit("new4", "future_status")
        exit("new5", "running")
        assertEquals(listOf(TurnStatus.FAILED, TurnStatus.INTERRUPTED, TurnStatus.COMPLETED, TurnStatus.UNKNOWN), statuses)
        socket.dispose()
    }
}
