package com.prithvianilk.mrpc

import android.Manifest
import android.app.NotificationManager
import android.content.ComponentName
import android.content.Context
import android.content.pm.PackageManager
import android.os.BatteryManager
import android.provider.ContactsContract.CommonDataKinds.Phone
import android.provider.Telephony
import android.service.notification.NotificationListenerService
import org.json.JSONArray
import org.json.JSONObject

class PhoneNotifications : NotificationListenerService() {
    override fun onListenerConnected() { current = this }
    override fun onListenerDisconnected() { if (current === this) current = null }
    override fun onDestroy() {
        if (current === this) current = null
        super.onDestroy()
    }

    companion object {
        @Volatile var current: PhoneNotifications? = null
            private set
    }
}

class OperationFailure(val code: String) : RuntimeException(code)

class PhoneData(private val context: Context) {
    private val searches = mapOf(
        "contacts.search" to ::contacts,
        "notifications.search" to ::notifications
    )

    fun invoke(operation: String, params: JSONObject): Any {
        if (operation == "device.status") {
            val battery = context.getSystemService(BatteryManager::class.java)
            return JSONObject().put("batteryPercent", battery.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY))
                .put("charging", battery.isCharging)
        }
        if (operation == "messages.search") return messages(params)
        val search = searches[operation] ?: throw OperationFailure("unsupported")
        val query = params.optString("query").trim()
        val limit = params.optInt("limit", 0)
        if (query.isEmpty() || query.length > 200 || limit !in 1..50) throw OperationFailure("invalid_request")
        return search(query, limit)
    }

    private fun contacts(query: String, limit: Int): JSONArray {
        requirePermission(Manifest.permission.READ_CONTACTS)
        val fields = arrayOf(Phone.DISPLAY_NAME, Phone.NUMBER)
        val results = JSONArray()
        val match = like(query)
        val selection = "${Phone.DISPLAY_NAME} LIKE ? ESCAPE '!' OR ${Phone.NUMBER} LIKE ? ESCAPE '!'"
        val cursor = context.contentResolver.query(Phone.CONTENT_URI, fields, selection, arrayOf(match, match),
            "${Phone.DISPLAY_NAME} ASC") ?: throw OperationFailure("unsupported")
        cursor.use {
            while (results.length() < limit && it.moveToNext()) {
                results.put(JSONObject().put("name", it.getString(0).orEmpty().take(512))
                    .put("number", it.getString(1).orEmpty().take(128)))
            }
        }
        return results
    }

    private fun messages(params: JSONObject): JSONArray {
        val filters = listOf("title" to Telephony.Sms.ADDRESS, "desc" to Telephony.Sms.BODY)
            .mapNotNull { (key, column) ->
                val value = params.opt(key) ?: return@mapNotNull null
                if (value !is String || value.length > 200) throw OperationFailure("invalid_request")
                val term = value.trim()
                if (term.isEmpty()) null else column to like(term)
            }
        if (filters.isEmpty()) throw OperationFailure("invalid_request")
        if (!context.packageManager.hasSystemFeature(PackageManager.FEATURE_TELEPHONY)) {
            throw OperationFailure("unsupported")
        }
        requirePermission(Manifest.permission.READ_SMS)
        val results = JSONArray()
        val fields = arrayOf(Telephony.Sms.ADDRESS, Telephony.Sms.BODY, Telephony.Sms.DATE)
        val selection = filters.joinToString(" AND ") { (column, _) -> "$column LIKE ? ESCAPE '!'" }
        val args = filters.map { (_, value) -> value }.toTypedArray()
        val cursor = context.contentResolver.query(Telephony.Sms.CONTENT_URI, fields,
            selection, args,
            Telephony.Sms.DEFAULT_SORT_ORDER) ?: throw OperationFailure("unsupported")
        cursor.use {
            while (results.length() < 20 && it.moveToNext()) {
                results.put(JSONObject().put("address", it.getString(0).orEmpty())
                    .put("body", it.getString(1).orEmpty()).put("timestamp", it.getLong(2)))
            }
        }
        return results
    }

    private fun notifications(query: String, limit: Int): JSONArray {
        val manager = context.getSystemService(NotificationManager::class.java)
        val component = ComponentName(context, PhoneNotifications::class.java)
        if (!manager.isNotificationListenerAccessGranted(component)) throw OperationFailure("permission_required")
        val listener = PhoneNotifications.current ?: throw OperationFailure("permission_required")
        val results = JSONArray()
        for (entry in listener.activeNotifications.sortedByDescending { it.postTime }) {
            if (entry.packageName == context.packageName) continue
            val title = entry.notification.extras.getCharSequence("android.title")?.toString().orEmpty()
            val text = entry.notification.extras.getCharSequence("android.text")?.toString().orEmpty()
            if (listOf(entry.packageName, title, text).none { it.contains(query, ignoreCase = true) }) continue
            results.put(JSONObject().put("app", entry.packageName).put("title", title.take(512))
                .put("text", text.take(1024)).put("timestamp", entry.postTime))
            if (results.length() >= limit) break
        }
        return results
    }

    private fun requirePermission(permission: String) {
        if (context.checkSelfPermission(permission) != PackageManager.PERMISSION_GRANTED) {
            throw OperationFailure("permission_required")
        }
    }

    private fun like(query: String) = "%" + query.replace("!", "!!").replace("%", "!%").replace("_", "!_") + "%"
}
