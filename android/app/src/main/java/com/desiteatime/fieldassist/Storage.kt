package com.desiteatime.fieldassist

import android.content.Context
import android.content.SharedPreferences
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import java.security.SecureRandom
import java.util.UUID
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

interface KeyValue {
    fun get(key: String): String?
    fun put(key: String, value: String)
    fun remove(key: String)
}

/** ADR-022: AES-256-GCM key in the Android Keystore; values stored as base64(iv || ciphertext). */
class KeystoreKeyValue(private val prefs: SharedPreferences) : KeyValue {
    private fun key(): SecretKey {
        val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (ks.getKey(ALIAS, null) as? SecretKey)?.let { return it }
        val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        gen.init(
            KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build()
        )
        return gen.generateKey()
    }

    override fun get(key: String): String? {
        val raw = prefs.getString(key, null) ?: return null
        return runCatching {
            val bytes = Base64.decode(raw, Base64.NO_WRAP)
            val c = Cipher.getInstance(TRANSFORM)
            c.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, bytes, 0, IV_LEN))
            String(c.doFinal(bytes, IV_LEN, bytes.size - IV_LEN), Charsets.UTF_8)
        }.getOrNull()
    }

    override fun put(key: String, value: String) {
        val c = Cipher.getInstance(TRANSFORM)
        c.init(Cipher.ENCRYPT_MODE, key())
        val out = c.iv + c.doFinal(value.toByteArray(Charsets.UTF_8))
        prefs.edit().putString(key, Base64.encodeToString(out, Base64.NO_WRAP)).apply()
    }

    override fun remove(key: String) {
        prefs.edit().remove(key).apply()
    }

    private companion object {
        const val ALIAS = "fieldassist_aes"
        const val TRANSFORM = "AES/GCM/NoPadding"
        const val IV_LEN = 12
    }
}

/** device_id plain in prefs; secret and token encrypted. */
class Identity(context: Context) {
    private val prefs = context.getSharedPreferences("fieldassist", Context.MODE_PRIVATE)
    private val secure: KeyValue = KeystoreKeyValue(prefs)

    val deviceId: String
        get() = prefs.getString(DEVICE_ID, null) ?: UUID.randomUUID().toString().also {
            prefs.edit().putString(DEVICE_ID, it).apply()
        }

    val secret: String
        get() = secure.get(SECRET) ?: Challenge.newSecret(ByteArray(32).also { SecureRandom().nextBytes(it) })
            .also { secure.put(SECRET, it) }

    var token: String?
        get() = secure.get(TOKEN)
        set(v) = if (v == null) secure.remove(TOKEN) else secure.put(TOKEN, v)

    var batteryOffered: Boolean
        get() = prefs.getBoolean(BATTERY_OFFERED, false)
        set(v) = prefs.edit().putBoolean(BATTERY_OFFERED, v).apply()

    private companion object {
        const val DEVICE_ID = "device_id"
        const val SECRET = "secret"
        const val TOKEN = "token"
        const val BATTERY_OFFERED = "battery_offered"
    }
}
