package com.prithvianilk.mrpc

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.net.ConnectivityManager
import android.net.Network
import android.os.Binder
import android.os.Handler
import android.os.Looper
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.Response
import org.json.JSONObject
import java.util.concurrent.TimeUnit

class ConnectionService : Service() {
    inner class LocalBinder : Binder() {
        fun service() = this@ConnectionService
    }

    override fun onBind(intent: Intent) = LocalBinder()
    private val main = Handler(Looper.getMainLooper())
    private val client = OkHttpClient.Builder().pingInterval(60, TimeUnit.SECONDS).build()
    private val phoneData by lazy { PhoneData(applicationContext) }
    @Volatile private var socket: WebSocket? = null
    private var credential: String? = null
    var endpoint: String? = null
        private set
    private var foreground = false
    private var watchingNetwork = false
    private var savedPairing = false
    private var canRegisterWake = false

    override fun onCreate() {
        super.onCreate()
        WakeSession.load(this)?.let {
            endpoint = it.endpoint
            credential = it.credential
            savedPairing = true
            status = "Ready to reconnect"
        }
        WakeSession.onTokenChanged = {
            main.post { socket?.let(::registerWake) }
        }
    }

    var status = "Disconnected"
        private set
    var onChange: (() -> Unit)? = null
    private var delayMs = 2000L
    private val connectivity by lazy { getSystemService(ConnectivityManager::class.java) }
    private val retry = Runnable {
        if (socket == null && credential != null && connectivity.activeNetwork != null) {
            endpoint?.let { connect(it) }
        }
    }
    private val network = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            main.removeCallbacks(retry)
            retry.run()
        }
    }

    fun pair(address: String, pairing: String) {
        if (endpoint != null || !WakeSession.notificationsAllowed(this)) return
        endpoint = address
        startService(Intent(this, ConnectionService::class.java))
        startConnection(address, pairing)
    }

    fun resumeFromApp() {
        val address = endpoint ?: return
        if (foreground || !savedPairing || !WakeSession.notificationsAllowed(this)) return
        startService(Intent(this, ConnectionService::class.java))
        startConnection(address)
    }

    private fun startConnection(address: String, pairing: String? = null) {
        foreground = true
        showConnectionState("Connecting")
        if (!watchingNetwork) {
            connectivity.registerDefaultNetworkCallback(network, main)
            watchingNetwork = true
        }
        if (socket == null) connect(address, pairing)
    }

    private fun showConnectionState(message: String) {
        status = message
        if (foreground) {
            val channel = NotificationChannel("session", "Paired connection", NotificationManager.IMPORTANCE_LOW)
            getSystemService(NotificationManager::class.java).createNotificationChannel(channel)
            val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP), PendingIntent.FLAG_IMMUTABLE)
            val stop = PendingIntent.getService(this, 0, Intent(this, ConnectionService::class.java)
                .setAction("disconnect"), PendingIntent.FLAG_IMMUTABLE)
            val notification = Notification.Builder(this, "session")
                .setSmallIcon(android.R.drawable.stat_notify_sync)
                .setContentTitle("mRPC · $message")
                .setContentText("Your paired computer can request phone data.")
                .setContentIntent(open).setOngoing(true).setOnlyAlertOnce(true)
                .addAction(Notification.Action.Builder(null, "Disconnect", stop).build()).build()
            startForeground(1, notification)
        }
        onChange?.invoke()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            "disconnect" -> disconnect()
            WakeSession.ACTION_WAKE -> {
                val address = endpoint
                if (address != null && savedPairing && WakeSession.notificationsAllowed(this)) {
                    if (!foreground || socket == null) startConnection(address)
                } else {
                    // A disconnect can race a queued foreground-service start.
                    foreground = true
                    showConnectionState("Disconnected")
                    stopConnection()
                }
            }
            else -> if (!foreground) stopSelf(startId)
        }
        // FCM and reopening the app can recover a killed process.
        return START_NOT_STICKY
    }

    fun disconnect(message: String = "Disconnected") {
        WakeSession.clear(this)
        val previous = socket
        socket = null
        previous?.send(JSONObject().put("type", "revoke").toString())
        previous?.close(1000, null)
        stopConnection()
        showConnectionState(message)
    }

    private fun stopConnection() {
        if (watchingNetwork) {
            connectivity.unregisterNetworkCallback(network)
            watchingNetwork = false
        }
        main.removeCallbacks(retry)
        endpoint = null
        credential = null
        savedPairing = false
        canRegisterWake = false
        if (foreground) {
            foreground = false
            stopForeground(STOP_FOREGROUND_REMOVE)
            stopSelf()
        }
    }

    override fun onDestroy() {
        WakeSession.onTokenChanged = null
        onChange = null
        val previous = socket
        socket = null
        previous?.cancel()
        stopConnection()
        super.onDestroy()
    }

    private fun connect(address: String, pairing: String? = null) {
        canRegisterWake = false
        val auth = if (pairing != null) JSONObject().put("type", "pair").put("code", pairing)
            else JSONObject().put("type", "resume").put("credential", credential)
        socket = client.newWebSocket(Request.Builder().url(address).build(), object : WebSocketListener() {
            private var active = false

            override fun onOpen(webSocket: WebSocket, response: Response) {
                main.post { if (socket === webSocket) webSocket.send(auth.toString()) }
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                if (socket !== webSocket) return
                val frame = try { JSONObject(text) } catch (_: Exception) { return }
                when (frame.optString("type")) {
                    "ready" -> {
                        active = true
                        main.post {
                            if (socket === webSocket) {
                                frame.optString("credential").takeIf { it.isNotEmpty() }?.let {
                                    credential = it
                                    savedPairing = WakeSession.save(this@ConnectionService, WakeSession.Pairing(address, it))
                                }
                                canRegisterWake = frame.optBoolean("wake") && savedPairing && PushTransport.available
                                showConnectionState("Active")
                                delayMs = 2000L
                                registerWake(webSocket)
                            }
                        }
                    }
                    "request" -> if (active) respond(webSocket, frame)
                }
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                webSocket.close(code, null)
                lost(webSocket, code == 1008)
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                lost(webSocket, false)
            }
        })
    }

    private fun registerWake(current: WebSocket) {
        if (!canRegisterWake) return
        PushTransport.token(this) { token ->
            main.post {
                if (token != null && socket === current && canRegisterWake) {
                    current.send(JSONObject().put("type", "wake.register").put("token", token).toString())
                }
            }
        }
    }

    private fun respond(webSocket: WebSocket, frame: JSONObject) {
        val response = JSONObject().put("type", "result").put("id", frame.optString("id"))
        try {
            val result = phoneData.invoke(frame.optString("operation"), frame.optJSONObject("params") ?: JSONObject())
            response.put("ok", true).put("value", result)
        } catch (error: OperationFailure) {
            response.put("ok", false).put("error", error.code)
        } catch (_: SecurityException) {
            response.put("ok", false).put("error", "permission_required")
        } catch (_: Exception) {
            response.put("ok", false).put("error", "remote_error")
        }
        if (socket === webSocket) webSocket.send(response.toString())
    }

    private fun lost(webSocket: WebSocket, rejected: Boolean) {
        main.post {
            if (socket !== webSocket) return@post
            socket = null
            if (rejected || credential == null) {
                disconnect(if (rejected) "Password rejected. Get a new password."
                    else "Connection failed. Check the host.")
                return@post
            }
            showConnectionState("Offline. Reconnecting")
            if (connectivity.activeNetwork != null) {
                main.postDelayed(retry, delayMs)
                delayMs = minOf(delayMs * 2, 300_000L)
            }
        }
    }
}
