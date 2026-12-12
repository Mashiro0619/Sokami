package com.mashiro.sokami.remote

import android.content.SharedPreferences
import com.mashiro.sokami.core.KeyLostException
import com.mashiro.sokami.core.SecretStore
import com.mashiro.sokami.core.UrlSecurity

data class SavedRemoteCredentials(
    val serverOrigin: String,
    val token: String,
    val deviceName: String?,
)

interface RemoteCredentialStore {
    fun load(): SavedRemoteCredentials?
    fun lastServerOrigin(): String?
    fun save(creds: SavedRemoteCredentials)
    fun clearTokenOnly()
}

/** Persists the remote Host bearer token strictly encrypted via Android Keystore [SecretStore]. */
class EncryptedPrefsRemoteCredentialStore(
    private val prefs: SharedPreferences,
    private val secrets: SecretStore,
) : RemoteCredentialStore {
    override fun lastServerOrigin(): String? = prefs.getString(KEY_ORIGIN, null)

    override fun load(): SavedRemoteCredentials? {
        val origin = prefs.getString(KEY_ORIGIN, null)?.let(UrlSecurity::normalizeServerOrigin) ?: return null
        val encToken = prefs.getString(KEY_TOKEN_ENC, null) ?: return null
        val token = try {
            secrets.decrypt(encToken)
        } catch (_: KeyLostException) {
            clearTokenOnly()
            return null
        }
        if (!UrlSecurity.isValidBearerToken(token)) {
            clearTokenOnly()
            return null
        }
        return SavedRemoteCredentials(
            serverOrigin = origin,
            token = token,
            deviceName = prefs.getString(KEY_DEVICE_NAME, null),
        )
    }

    override fun save(creds: SavedRemoteCredentials) {
        prefs.edit()
            .putString(KEY_ORIGIN, creds.serverOrigin)
            .putString(KEY_TOKEN_ENC, secrets.encrypt(creds.token))
            .putString(KEY_DEVICE_NAME, creds.deviceName)
            .apply()
    }

    override fun clearTokenOnly() {
        prefs.edit().remove(KEY_TOKEN_ENC).apply()
    }

    companion object {
        private const val KEY_ORIGIN = "remote_server_origin"
        private const val KEY_TOKEN_ENC = "remote_token_enc"
        private const val KEY_DEVICE_NAME = "remote_device_name"
    }
}

