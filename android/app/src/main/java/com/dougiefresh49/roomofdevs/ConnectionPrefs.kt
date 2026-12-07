package com.dougiefresh49.roomofdevs

import android.content.Context

object ConnectionPrefs {
    fun prefs(context: Context) = context.getSharedPreferences("room", Context.MODE_PRIVATE)
    fun load(context: Context): Connection? {
        val p = prefs(context)
        val base = p.getString("base", null) ?: return null
        val saved = p.getString("token", null)
        val connection = runCatching { Connection.parse(if (saved == null) base else "$base?t=$saved") }.getOrNull()
        // An older build saved the static token for every room URL; keep it only where it still counts (#191).
        if (saved != null && connection?.token == null) p.edit().remove("token").apply()
        return connection
    }
    /** Same multiplier steps as the mobile page's speed control (prefs.ts SPEED_STEPS). */
    val SPEED_STEPS = listOf(1.0, 1.25, 1.5, 1.75, 2.0)
    const val SPEED_KEY = "speed_mult"
    fun speed(context: Context): Double =
        prefs(context).getFloat(SPEED_KEY, 1f).toDouble().takeIf { it in SPEED_STEPS } ?: 1.0
    fun saveSpeed(context: Context, speed: Double) { prefs(context).edit().putFloat(SPEED_KEY, speed.toFloat()).apply() }
    fun save(context: Context, connection: Connection) {
        val edit = prefs(context).edit().putString("base", connection.base.toString())
        connection.token?.let { edit.putString("token", it) } ?: edit.remove("token")
        edit.apply()
    }
}

/**
 * The car's ExoPlayer speed. The setting is the speed heard (1x = the voice's natural pace), not a
 * multiplier on the daemon's default_speed. A live tail can't outrun synthesis, so it stays at or
 * under the clip's own daemon tempo (the mobile page's rule). Slower trims 15%.
 */
fun carPlaybackRate(setting: Double, clipRate: Double, live: Boolean, slower: Boolean): Float {
    val rate = if (live && clipRate > 0) minOf(setting, clipRate) else setting
    return (rate * if (slower) 0.85 else 1.0).toFloat()
}
