package com.liftosaur.www.twa.push

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

// Takes the place of Firebase for scripts/local-backend.ts, which has no Firebase credentials and sends this via adb.
class LocalPushReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val extras = intent.extras ?: return
        PushDispatcher.emitPush(extras.keySet().associateWith { extras.getString(it) ?: "" })
    }
}
