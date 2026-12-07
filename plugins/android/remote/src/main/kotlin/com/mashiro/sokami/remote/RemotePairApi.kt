package com.mashiro.sokami.remote

import com.mashiro.sokami.core.SecretRedactor
import com.mashiro.sokami.core.UrlSecurity
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import okhttp3.CookieJar
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import java.util.concurrent.TimeUnit

data class PairSuccess(
    val serverOrigin: String,
    val deviceId: String,
    val deviceName: String,
    val token: String,
    val protocolVersion: Int,
    val hostVersion: String,
)

enum class PairErrorKind {
    INVALID_URL,
    INVALID_CODE,
    INVALID_DEVICE,
    RATE_LIMITED,
    ORIGIN,
    NETWORK,
}

sealed interface PairOutcome {
    data class Ok(val data: PairSuccess) : PairOutcome
    data class Err(
        val kind: PairErrorKind,
        val message: String,
        val retryAfterSeconds: Int? = null,
    ) : PairOutcome
}

enum class AuthCheckOutcome {
    OK,
    UNAUTHORIZED,
    FORBIDDEN_ORIGIN,
    RATE_LIMITED,
    SERVICE_UNAVAILABLE,
    NETWORK_ERROR,
}

data class AuthCheckResult(
    val outcome: AuthCheckOutcome,
    val retryAfterSeconds: Int? = null,
)

/** HTTP endpoints of `@sokami/host-remote`: `/api/health`, `/api/auth-check`, `/api/pair`. */
class RemotePairApi(
    httpClient: OkHttpClient,
    private val json: Json = Json { ignoreUnknownKeys = true },
) {
    private val jsonMedia = "application/json; charset=utf-8".toMediaType()
    private val client: OkHttpClient = httpClient.newBuilder()
        .followRedirects(false)
        .followSslRedirects(false)
        .cookieJar(CookieJar.NO_COOKIES)
        .callTimeout(30, TimeUnit.SECONDS)
        .build()

    private suspend inline fun <T> executeCancellable(req: Request, block: (Response) -> T): T {
        val call = client.newCall(req)
        val cancelHandle = currentCoroutineContext()[Job]?.invokeOnCompletion { cause ->
            if (cause != null) call.cancel()
        }
        return try {
            call.execute().use(block)
        } finally {
            cancelHandle?.dispose()
        }
    }

    suspend fun checkHealth(rawOrigin: String): Result<Int> = withContext(Dispatchers.IO) {
        try {
            val origin = UrlSecurity.normalizeServerOrigin(rawOrigin)
                ?: throw IllegalArgumentException("Invalid Host URL")
            val req = Request.Builder()
                .url("$origin/api/health")
                .header("Cache-Control", "no-store")
                .get()
                .build()
            executeCancellable(req) { resp ->
                if (resp.code in 300..399) error("Unexpected redirect (HTTP ${resp.code})")
                if (!resp.isSuccessful) error("HTTP ${resp.code}")
                val body = json.parseToJsonElement(readBounded(resp.body?.byteStream())).jsonObject
                if ((body["ok"] as? JsonPrimitive)?.booleanOrNull != true) error("Host health not ok")
                Result.success((body["protocolVersion"] as? JsonPrimitive)?.intOrNull ?: RemoteProtocolCodec.PROTOCOL_VERSION)
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (e: Exception) {
            Result.failure(RuntimeException(SecretRedactor.redact(e.message ?: "Unreachable")))
        }
    }

    suspend fun checkAuth(serverOrigin: String, token: String): AuthCheckResult = withContext(Dispatchers.IO) {
        try {
            val req = Request.Builder()
                .url("$serverOrigin/api/auth-check")
                .header("Authorization", "Bearer $token")
                .header("Cache-Control", "no-store")
                .get()
                .build()
            executeCancellable(req) { resp ->
                when (resp.code) {
                    200 -> AuthCheckResult(AuthCheckOutcome.OK)
                    in 300..399 -> AuthCheckResult(AuthCheckOutcome.NETWORK_ERROR)
                    401 -> AuthCheckResult(AuthCheckOutcome.UNAUTHORIZED)
                    403 -> AuthCheckResult(AuthCheckOutcome.FORBIDDEN_ORIGIN)
                    429 -> {
                        val retry = resp.header("Retry-After")?.toIntOrNull()?.coerceIn(1, 300) ?: 10
                        AuthCheckResult(AuthCheckOutcome.RATE_LIMITED, retry)
                    }
                    503 -> AuthCheckResult(AuthCheckOutcome.SERVICE_UNAVAILABLE)
                    else -> AuthCheckResult(AuthCheckOutcome.NETWORK_ERROR)
                }
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (_: Exception) {
            AuthCheckResult(AuthCheckOutcome.NETWORK_ERROR)
        }
    }

    suspend fun pair(rawOrigin: String, rawCode: String, deviceName: String): PairOutcome =
        withContext(Dispatchers.IO) {
            val origin = UrlSecurity.normalizeServerOrigin(rawOrigin)
                ?: return@withContext PairOutcome.Err(PairErrorKind.INVALID_URL, "Invalid Host URL")
            val normalizedCode = UrlSecurity.normalizePairingCode(rawCode)
                ?: return@withContext PairOutcome.Err(PairErrorKind.INVALID_CODE, "Invalid pairing code format")
            val cleanName = deviceName.trim().ifEmpty { "Sokami Android" }.take(64)

            try {
                val formattedCode = "${normalizedCode.substring(0, 4)}-${normalizedCode.substring(4)}"
                val payload = buildJsonObject {
                    put("code", formattedCode)
                    put("deviceName", cleanName)
                }.toString()
                val req = Request.Builder()
                    .url("$origin/api/pair")
                    .header("Content-Type", "application/json")
                    .header("Cache-Control", "no-store")
                    .post(payload.toRequestBody(jsonMedia))
                    .build()
                executeCancellable(req) { resp ->
                    val raw = readBounded(resp.body?.byteStream())
                    when (resp.code) {
                        in 300..399 -> PairOutcome.Err(PairErrorKind.NETWORK, "Unexpected redirect (HTTP ${resp.code})")
                        429 -> {
                            val retry = resp.header("Retry-After")?.toIntOrNull()?.coerceIn(1, 600) ?: 60
                            PairOutcome.Err(PairErrorKind.RATE_LIMITED, "Rate limited", retry)
                        }
                        403 -> PairOutcome.Err(PairErrorKind.ORIGIN, "Origin not allowed")
                        400 -> {
                            val err = runCatching {
                                ((json.parseToJsonElement(raw) as? JsonObject)?.get("error") as? JsonPrimitive)?.contentOrNull
                            }.getOrNull()
                            if (err == "invalid_device_name") {
                                PairOutcome.Err(PairErrorKind.INVALID_DEVICE, "Invalid device name")
                            } else {
                                PairOutcome.Err(PairErrorKind.INVALID_CODE, "Invalid pairing code")
                            }
                        }
                        401 -> PairOutcome.Err(PairErrorKind.INVALID_CODE, "Invalid or expired pairing code")
                        !in 200..299 -> PairOutcome.Err(PairErrorKind.NETWORK, "HTTP ${resp.code}")
                        else -> {
                            val obj = json.parseToJsonElement(raw).jsonObject
                            val token = (obj["token"] as? JsonPrimitive)?.contentOrNull.orEmpty()
                            val deviceId = (obj["deviceId"] as? JsonPrimitive)?.contentOrNull.orEmpty()
                            if (!UrlSecurity.isValidBearerToken(token) || deviceId.isEmpty()) {
                                return@withContext PairOutcome.Err(PairErrorKind.NETWORK, "Malformed pair response")
                            }
                            PairOutcome.Ok(
                                PairSuccess(
                                    serverOrigin = origin,
                                    deviceId = deviceId,
                                    deviceName = (obj["deviceName"] as? JsonPrimitive)?.contentOrNull ?: cleanName,
                                    token = token,
                                    protocolVersion = (obj["protocolVersion"] as? JsonPrimitive)?.intOrNull
                                        ?: RemoteProtocolCodec.PROTOCOL_VERSION,
                                    hostVersion = (obj["hostVersion"] as? JsonPrimitive)?.contentOrNull ?: "0.1.0",
                                ),
                            )
                        }
                    }
                }
            } catch (ce: CancellationException) {
                throw ce
            } catch (e: Exception) {
                PairOutcome.Err(
                    PairErrorKind.NETWORK,
                    SecretRedactor.redact(e.message ?: e.javaClass.simpleName),
                )
            }
        }

    private fun readBounded(stream: java.io.InputStream?, limit: Int = 64 * 1024): String {
        if (stream == null) return ""
        val buf = ByteArray(limit)
        var off = 0
        while (off < limit) {
            val n = stream.read(buf, off, limit - off)
            if (n <= 0) break
            off += n
        }
        return String(buf, 0, off, Charsets.UTF_8)
    }
}
