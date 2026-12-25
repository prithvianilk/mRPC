package com.prithvianilk.mrpc

import android.content.Context
import com.google.firebase.messaging.FirebaseMessaging
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage

object PushTransport {
    val available = true
    fun token(context: Context, complete: (String?) -> Unit) {
        FirebaseMessaging.getInstance().token.addOnCompleteListener {
            complete(if (it.isSuccessful) it.result else null)
        }
    }
}

class MrpcMessagingService : FirebaseMessagingService() {
    override fun onMessageReceived(message: RemoteMessage) {
        if (message.data["type"] == "wake") WakeSession.wake(this)
    }

    override fun onNewToken(token: String) {
        WakeSession.onTokenChanged?.invoke()
    }
}
