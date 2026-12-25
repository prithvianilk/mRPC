package com.prithvianilk.mrpc

import android.content.Context

object PushTransport {
    val available = false
    fun token(context: Context, complete: (String?) -> Unit) = complete(null)
}
