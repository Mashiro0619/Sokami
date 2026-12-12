package com.mashiro.sokami.core

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.nio.charset.StandardCharsets
import java.security.GeneralSecurityException
import java.security.KeyStore
import java.security.ProviderException
import java.security.SecureRandom
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/** Thrown when previously encrypted ciphertext can no longer be decrypted (e.g. Keystore key cleared). */
class KeyLostException(message: String, cause: Throwable? = null) : RuntimeException(message, cause)

/** Symmetric encryption store protecting API keys, remote tokens, and sensitive tool outputs on disk. */
interface SecretStore {
    /** Encrypts UTF-8 plaintext into `enc:v1:<iv_b64>:<ciphertext_b64>`. */
    fun encrypt(plaintext: String): String

    /** Decrypts an `enc:v1:...` blob, throwing [KeyLostException] when the key or auth tag fails. */
    fun decrypt(blob: String): String

    /** Returns true when `blob` carries the expected encrypted prefix. */
    fun isEncrypted(blob: String): Boolean = blob.startsWith(PREFIX)

    companion object {
        const val PREFIX = "enc:v1:"
        const val GCM_IV_BYTES = 12
        const val GCM_TAG_BITS = 128

        fun lastFourHint(secret: String): String? {
            val trimmed = secret.trim()
            return if (trimmed.length >= 8) trimmed.takeLast(4) else null
        }
    }
}

/**
 * Hardware-backed (when available) Android Keystore AES-256-GCM implementation.
 * Uses Keystore-generated random 12-byte nonces (never caller-supplied or reused IVs).
 */
class KeystoreSecretStore(
    private val keyAlias: String = DEFAULT_ALIAS,
) : SecretStore {
    private val keyLock = Any()
    @Volatile
    private var cachedKey: SecretKey? = null

    private fun getOrCreateKey(): SecretKey {
        cachedKey?.let { return it }
        return synchronized(keyLock) {
            cachedKey?.let { return it }
            val ks = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
            val existing = ks.getEntry(keyAlias, null) as? KeyStore.SecretKeyEntry
            val resolved = if (existing != null) {
                existing.secretKey
            } else {
                val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
                val spec = KeyGenParameterSpec.Builder(
                    keyAlias,
                    KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
                )
                    .setKeySize(256)
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                    .setRandomizedEncryptionRequired(true)
                    .build()
                gen.init(spec)
                gen.generateKey()
            }
            cachedKey = resolved
            resolved
        }
    }

    private fun getExistingKey(): SecretKey? {
        cachedKey?.let { return it }
        return synchronized(keyLock) {
            cachedKey?.let { return it }
            val ks = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
            val resolved = (ks.getEntry(keyAlias, null) as? KeyStore.SecretKeyEntry)?.secretKey
            if (resolved != null) cachedKey = resolved
            resolved
        }
    }

    private fun invalidateCachedKey() {
        synchronized(keyLock) {
            cachedKey = null
        }
    }

    override fun encrypt(plaintext: String): String {
        return try {
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKey())
            val iv = cipher.iv
            if (iv == null || iv.size != SecretStore.GCM_IV_BYTES) {
                throw KeyLostException("Unexpected GCM IV length: ${iv?.size ?: -1}")
            }
            val ct = cipher.doFinal(plaintext.toByteArray(StandardCharsets.UTF_8))
            "${SecretStore.PREFIX}${urlNoPadEncoder.encodeToString(iv)}:${urlNoPadEncoder.encodeToString(ct)}"
        } catch (e: KeyLostException) {
            throw e
        } catch (e: GeneralSecurityException) {
            invalidateCachedKey()
            throw KeyLostException("Keystore encryption failed", e)
        } catch (e: ProviderException) {
            invalidateCachedKey()
            throw KeyLostException("Keystore hardware provider error", e)
        } catch (e: IllegalArgumentException) {
            throw KeyLostException("Keystore encryption rejected input", e)
        } catch (e: IllegalStateException) {
            throw KeyLostException("Keystore cipher invalid state", e)
        }
    }

    override fun decrypt(blob: String): String {
        if (!blob.startsWith(SecretStore.PREFIX)) {
            throw KeyLostException("Unrecognized ciphertext envelope")
        }
        val body = blob.removePrefix(SecretStore.PREFIX)
        val sep = body.indexOf(':')
        if (sep <= 0 || sep >= body.lastIndex) {
            throw KeyLostException("Malformed ciphertext envelope")
        }
        return try {
            val key = getExistingKey() ?: throw KeyLostException("Keystore key '$keyAlias' is missing")
            val dec = Base64.getUrlDecoder()
            val iv = dec.decode(body.substring(0, sep))
            val ct = dec.decode(body.substring(sep + 1))
            if (iv.size != SecretStore.GCM_IV_BYTES || ct.size < 16) {
                throw KeyLostException("Corrupted AES-GCM payload")
            }
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(SecretStore.GCM_TAG_BITS, iv))
            String(cipher.doFinal(ct), StandardCharsets.UTF_8)
        } catch (e: KeyLostException) {
            throw e
        } catch (e: GeneralSecurityException) {
            if (e !is javax.crypto.AEADBadTagException) invalidateCachedKey()
            throw KeyLostException("Keystore decryption failed", e)
        } catch (e: ProviderException) {
            invalidateCachedKey()
            throw KeyLostException("Keystore hardware provider error", e)
        } catch (e: IllegalArgumentException) {
            throw KeyLostException("Invalid Base64 ciphertext", e)
        }
    }

    companion object {
        const val ANDROID_KEYSTORE = "AndroidKeyStore"
        const val DEFAULT_ALIAS = "com.mashiro.sokami.master.aes256gcm"
        private const val TRANSFORMATION = "AES/GCM/NoPadding"
    }
}

/** Pure JVM AES-256-GCM store for unit tests (supports key-loss simulation via [rotateAndDropKey]). */
class InMemorySecretStore(
    initialKeyBytes: ByteArray = ByteArray(32).also { SecureRandom().nextBytes(it) },
) : SecretStore {
    private val rng = SecureRandom()
    private var key: SecretKey? = SecretKeySpec(initialKeyBytes.copyOf(32), "AES")

    fun rotateAndDropKey() {
        val next = ByteArray(32).also { rng.nextBytes(it) }
        key = SecretKeySpec(next, "AES")
    }

    fun dropKey() {
        key = null
    }

    override fun encrypt(plaintext: String): String {
        val k = key ?: throw KeyLostException("No active key")
        val iv = ByteArray(SecretStore.GCM_IV_BYTES).also { rng.nextBytes(it) }
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, k, GCMParameterSpec(SecretStore.GCM_TAG_BITS, iv))
        val ct = cipher.doFinal(plaintext.toByteArray(StandardCharsets.UTF_8))
        return "${SecretStore.PREFIX}${urlNoPadEncoder.encodeToString(iv)}:${urlNoPadEncoder.encodeToString(ct)}"
    }

    override fun decrypt(blob: String): String {
        if (!blob.startsWith(SecretStore.PREFIX)) throw KeyLostException("Unrecognized ciphertext envelope")
        val k = key ?: throw KeyLostException("Key dropped")
        val body = blob.removePrefix(SecretStore.PREFIX)
        val sep = body.indexOf(':')
        if (sep <= 0 || sep >= body.lastIndex) throw KeyLostException("Malformed ciphertext envelope")
        return try {
            val dec = Base64.getUrlDecoder()
            val iv = dec.decode(body.substring(0, sep))
            val ct = dec.decode(body.substring(sep + 1))
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, k, GCMParameterSpec(SecretStore.GCM_TAG_BITS, iv))
            String(cipher.doFinal(ct), StandardCharsets.UTF_8)
        } catch (e: Exception) {
            throw KeyLostException("Decryption failed", e)
        }
    }
}

private val urlNoPadEncoder: Base64.Encoder = Base64.getUrlEncoder().withoutPadding()
