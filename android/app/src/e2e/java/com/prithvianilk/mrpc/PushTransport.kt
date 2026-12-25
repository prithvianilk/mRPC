package com.prithvianilk.mrpc

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

object PushTransport {
    val available = true
    fun token(context: Context, complete: (String?) -> Unit) = complete("mrpc-e2e-device")
}

class MockWakeReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action == "com.prithvianilk.mrpc.TEST_WAKE") WakeSession.wake(context)
    }
}
