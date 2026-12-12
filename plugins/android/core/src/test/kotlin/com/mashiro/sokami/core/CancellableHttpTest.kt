package com.mashiro.sokami.core

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.assertTrue
import org.junit.Assert.assertNotNull
import org.junit.Test
import java.util.concurrent.TimeUnit

class CancellableHttpTest {
    @Test
    fun cancellationClosesCallBeforeResponseHeaders() = runBlocking {
        MockWebServer().use { server ->
            server.enqueue(MockResponse().setHeadersDelay(4, TimeUnit.SECONDS))
            val call = OkHttpClient().newCall(Request.Builder().url(server.url("/")).build())
            val job = launch(start = CoroutineStart.UNDISPATCHED) {
                call.consumeResponse { error("A cancelled call must not consume a delayed response") }
            }
            assertNotNull(server.takeRequest(5, TimeUnit.SECONDS))
            withTimeout(1_000) { job.cancelAndJoin() }
            assertTrue(call.isCanceled())
        }
    }

    @Test
    fun cancellationClosesCallWhileResponseBodyIsBlocked() = runBlocking {
        MockWebServer().use { server ->
            server.enqueue(MockResponse().setBody("body").setBodyDelay(4, TimeUnit.SECONDS))
            val call = OkHttpClient().newCall(Request.Builder().url(server.url("/")).build())
            val reading = CompletableDeferred<Unit>()
            val closed = CompletableDeferred<Unit>()
            val job = launch {
                call.consumeResponse { response ->
                    reading.complete(Unit)
                    try {
                        response.body!!.string()
                    } finally {
                        closed.complete(Unit)
                    }
                }
            }
            withTimeout(5_000) { reading.await() }
            withTimeout(1_000) {
                job.cancelAndJoin()
                closed.await()
            }
            assertTrue(call.isCanceled())
        }
    }
}
