package com.prithvianilk.mrpc

import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import org.json.JSONObject
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

internal object WakeSession {
    @Volatile var onTokenChanged: (() -> Unit)? = null
    const val ACTION_WAKE = "com.prithvianilk.mrpc.WAKE"
    private const val KEY = "mrpc-wake-session"
    data class Pairing(val endpoint: String, val credential: String)

    private fun preferences(context: Context) = context.getSharedPreferences(KEY, Context.MODE_PRIVATE)

    private fun key(): SecretKey {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        return (store.getKey(KEY, null) as? SecretKey) ?: KeyGenerator
            .getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").run {
                init(KeyGenParameterSpec.Builder(KEY, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build())
                generateKey()
            }
    }

    fun save(context: Context, pairing: Pairing): Boolean = runCatching {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key())
        val data = JSONObject().put("endpoint", pairing.endpoint).put("credential", pairing.credential)
        val encrypted = cipher.doFinal(data.toString().toByteArray())
        preferences(context).edit().putString("pairing", Base64.encodeToString(cipher.iv + encrypted, Base64.NO_WRAP)).commit()
    }.getOrDefault(false)

    fun load(context: Context): Pairing? {
        val saved = preferences(context).getString("pairing", null) ?: return null
        return runCatching {
            val bytes = Base64.decode(saved, Base64.NO_WRAP)
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, bytes.copyOfRange(0, 12)))
            val data = JSONObject(String(cipher.doFinal(bytes, 12, bytes.size - 12)))
            Pairing(data.getString("endpoint"), data.getString("credential"))
        }.getOrNull()
    }

    fun clear(context: Context) {
        preferences(context).edit().remove("pairing").commit()
    }

    fun wake(context: Context) {
        if (!notificationsAllowed(context) || load(context) == null) return
        try {
            context.startForegroundService(Intent(context, ConnectionService::class.java).setAction(ACTION_WAKE))
        } catch (_: IllegalStateException) {
            // Android can deny background starts when a push is delivered at normal priority.
        }
    }

    fun notificationsAllowed(context: Context): Boolean {
        val manager = context.getSystemService(NotificationManager::class.java)
        return manager.areNotificationsEnabled() &&
            manager.getNotificationChannel("session")?.importance != NotificationManager.IMPORTANCE_NONE
    }
}
