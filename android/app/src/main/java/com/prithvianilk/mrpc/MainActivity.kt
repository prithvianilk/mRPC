package com.prithvianilk.mrpc

import android.Manifest
import android.animation.ValueAnimator
import android.app.Activity
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.os.Bundle
import android.text.InputType
import android.view.Gravity
import android.view.View
import android.view.animation.DecelerateInterpolator
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.Response
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import org.json.JSONObject
import java.util.concurrent.TimeUnit

class MainActivity : Activity() {
    private val client = OkHttpClient.Builder().pingInterval(20, TimeUnit.SECONDS).build()
    private lateinit var phoneData: PhoneData
    private lateinit var status: TextView
    private lateinit var server: EditText
    private lateinit var code: EditText
    private lateinit var action: Button
    private lateinit var backdrop: CinematicBackdrop
    @Volatile private var socket: WebSocket? = null
    private var credential: String? = null
    private var endpoint: String? = null
    private var reconnect = false
    private var requestedPermissions = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        phoneData = PhoneData(applicationContext)
        val page = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            isFocusableInTouchMode = true
            setPadding(dp(24), dp(24), dp(24), dp(88))
        }
        val heading = TextView(this).apply {
            text = "mRPC"
            textSize = 48f
            letterSpacing = -2.46f / 48f
            typeface = resources.getFont(R.font.instrument_serif)
            gravity = Gravity.CENTER
            setTextColor(Color.rgb(15, 23, 42))
            setPadding(0, 0, 0, dp(20))
        }
        page.addView(heading, LinearLayout.LayoutParams(-1, -2))
        val form = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(20), dp(14), dp(20), dp(14))
            background = GradientDrawable().apply {
                setColor(0xeefcfaf6.toInt())
                cornerRadius = dp(24).toFloat()
            }
        }
        server = EditText(this).apply {
            id = R.id.relay_url
            hint = "Host"
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
            setSingleLine()
            typeface = resources.getFont(R.font.inter)
            imeOptions = EditorInfo.IME_ACTION_NEXT
        }
        code = EditText(this).apply {
            id = R.id.pairing_code
            hint = "Password"
            setSingleLine()
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
            typeface = resources.getFont(R.font.inter)
            isSaveEnabled = false
            imeOptions = EditorInfo.IME_ACTION_GO
            setOnEditorActionListener { _, actionId, _ ->
                if (actionId == EditorInfo.IME_ACTION_GO && !reconnect) {
                    startPairing()
                    true
                } else false
            }
        }
        val fields = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            addView(server)
            addView(code)
        }
        form.addView(fields)
        action = Button(this).apply {
            setAllCaps(false)
            setTextColor(Color.WHITE)
            setBackgroundResource(R.drawable.connection_button)
            minHeight = dp(48)
            typeface = resources.getFont(R.font.inter)
            fontVariationSettings = "'wght' 500"
            setOnClickListener { if (reconnect) disconnect() else startPairing() }
        }
        status = TextView(this).apply {
            id = R.id.connection_status
            textSize = 14f
            gravity = Gravity.CENTER
            typeface = resources.getFont(R.font.inter)
            setTextColor(Color.rgb(61, 77, 102))
            accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
        }
        val controls = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            addView(action, LinearLayout.LayoutParams(-1, -2).apply {
                topMargin = dp(16)
                bottomMargin = dp(10)
            })
            addView(status, LinearLayout.LayoutParams(-1, -2))
        }
        form.addView(controls)
        val formWidth = minOf(resources.configuration.screenWidthDp - 48, 400)
        page.addView(form, LinearLayout.LayoutParams(dp(formWidth.coerceAtLeast(1)), -2))
        backdrop = CinematicBackdrop(this)
        setContentView(FrameLayout(this).apply {
            setBackgroundColor(Color.rgb(0, 43, 66))
            addView(backdrop, FrameLayout.LayoutParams(-1, -1))
            addView(ScrollView(this@MainActivity).apply { isFillViewport = true; addView(page) },
                FrameLayout.LayoutParams(-1, -1))
        })
        page.requestFocus()
        showConnectionState("Disconnected")
        if (ValueAnimator.areAnimatorsEnabled()) {
            fadeRise(heading, 0)
            fadeRise(fields, 200)
            fadeRise(controls, 400)
        }
    }

    private fun dp(value: Int) = (value * resources.displayMetrics.density + 0.5f).toInt()

    private fun fadeRise(view: View, delay: Long) {
        view.alpha = 0f
        view.translationY = dp(24).toFloat()
        view.animate().alpha(1f).translationY(0f).setStartDelay(delay)
            .setDuration(800).setInterpolator(DecelerateInterpolator()).start()
    }

    override fun onResume() {
        super.onResume()
        backdrop.setPlaying(ValueAnimator.areAnimatorsEnabled())
    }

    override fun onPause() {
        backdrop.setPlaying(false)
        super.onPause()
    }

    private fun startPairing() {
        val address = relayAddress(server.text.toString().trim())
        val pairing = code.text.toString().trim()
        if (address == null || pairing.isEmpty()) {
            showConnectionState("Enter a valid host and password.")
            return
        }
        getSystemService(InputMethodManager::class.java).hideSoftInputFromWindow(code.windowToken, 0)
        code.text.clear()
        credential = null
        endpoint = address
        reconnect = true
        showConnectionState("Connecting")
        connect(address, pairing)
    }

    private fun disconnect() {
        reconnect = false
        credential = null
        val previous = socket
        socket = null
        previous?.close(1000, "Disconnected")
        showConnectionState("Disconnected")
    }

    private fun showConnectionState(message: String) {
        server.isEnabled = !reconnect
        code.isEnabled = !reconnect
        action.id = if (reconnect) R.id.disconnect else R.id.connect
        action.text = if (reconnect) "Disconnect" else "Connect"
        status.text = message
    }

    private fun connect(address: String, pairing: String? = null) {
        val auth = if (pairing != null) JSONObject().put("type", "pair").put("code", pairing)
            else JSONObject().put("type", "resume").put("credential", credential)
        socket = client.newWebSocket(Request.Builder().url(address).build(), object : WebSocketListener() {
            private var active = false

            override fun onOpen(webSocket: WebSocket, response: Response) {
                runOnUiThread { if (socket === webSocket) webSocket.send(auth.toString()) }
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                if (socket !== webSocket) return
                val frame = try { JSONObject(text) } catch (_: Exception) { return }
                when (frame.optString("type")) {
                    "ready" -> {
                        active = true
                        runOnUiThread {
                            if (socket === webSocket) {
                                frame.optString("credential").takeIf { it.isNotEmpty() }?.let { credential = it }
                                showConnectionState("Active")
                                requestMissingPermissions()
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

    private fun lost(webSocket: WebSocket, rejected: Boolean) = runOnUiThread {
        if (socket !== webSocket) return@runOnUiThread
        socket = null
        if (rejected) credential = null
        val address = endpoint
        if (reconnect && credential != null && address != null) {
            showConnectionState("Offline. Reconnecting")
            status.postDelayed({
                if (reconnect && socket == null && endpoint == address && credential != null) connect(address)
            }, 2000)
        } else {
            reconnect = false
            showConnectionState(if (rejected) "Password rejected. Get a new password."
                else "Connection failed. Check the host.")
        }
    }

    private fun relayAddress(host: String): String? {
        val address = when {
            host.startsWith("wss://", ignoreCase = true) -> "https://" + host.substring(6)
            host.startsWith("ws://", ignoreCase = true) -> "http://" + host.substring(5)
            "://" in host -> host
            else -> "https://$host"
        }.toHttpUrlOrNull() ?: return null
        if (address.username.isNotEmpty() || address.password.isNotEmpty() || address.fragment != null) return null
        val debugLoopback = host.startsWith("ws://", ignoreCase = true) && address.host == "127.0.0.1"
            && (applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0
        if (!address.isHttps && !debugLoopback) return null
        return if (address.encodedPath == "/") address.newBuilder().encodedPath("/phone").build().toString()
            else address.toString()
    }

    private fun requestMissingPermissions() {
        if (requestedPermissions) return
        requestedPermissions = true
        val missing = listOf(Manifest.permission.READ_CONTACTS, Manifest.permission.READ_SMS)
            .filter { checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED }
        if (missing.isNotEmpty()) requestPermissions(missing.toTypedArray(), 1)
    }

    override fun onDestroy() {
        reconnect = false
        val previous = socket
        socket = null
        previous?.cancel()
        super.onDestroy()
    }
}
