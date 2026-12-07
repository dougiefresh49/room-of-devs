package com.dougiefresh49.roomofdevs

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

val wireJson = Json { ignoreUnknownKeys = true }

@Serializable
data class Agent(
    val sessionId: String,
    val name: String,
    val label: String = "",
    val state: String,
    val raisedAt: String? = null,
    val character: String? = null,
    val project: String? = null,
    val lastActivityAt: String? = null,
    val raisedCount: Int = 0,
    /** T3 Code thread title (SDK cards only). */
    val threadTitle: String? = null,
    /** The thread's last turn failed (additive AgentView.failed; older daemons omit it). */
    val failed: Boolean = false,
) {
    val title get() = threadTitle?.takeIf { it.isNotBlank() } ?: label.ifEmpty { name }
    val subtitle get() = project ?: character ?: ""
    val hasUpdate get() = state == "hand_raised"
    /** Error wins; "working" is the only live state; hand_raised, speaking and idle all read as done. */
    val status get() = when { failed -> Status.ERROR; state == "working" -> Status.WORKING; else -> Status.DONE }
}
/** The plain status word on a thread row; colors are applied by the service, never here. */
enum class Status(val label: String) { WORKING("Working"), DONE("Done"), ERROR("Error") }
/** Most recent activity first (ISO-8601 UTC strings sort chronologically). */
fun roomOrder(agents: List<Agent>): List<Agent> = agents.sortedWith(
    compareByDescending<Agent> { it.lastActivityAt ?: it.raisedAt ?: "" }
        .thenBy { it.title }.thenBy { it.sessionId },
)

@Serializable
data class NowPlaying(
    val sessionId: String,
    val startedAt: String,
    val text: String = "",
    val endedAt: String? = null,
    val output: String? = null,
    val replayFile: String? = null,
    val grantId: String? = null,
    val synthesisComplete: Boolean? = null,
    val kind: String? = null,
    val playbackRate: Double? = null,
    val title: String? = null,
)
@Serializable
data class Snapshot(val agents: List<Agent>, val nowPlaying: NowPlaying? = null, val epoch: Long? = null, val rev: Long? = null)
@Serializable
data class Replay(
    val file: String,
    val sessionId: String? = null,
    val textPreview: String? = null,
    val timestamp: String? = null,
    /** Short summary from the daemon's Gemini rewrite; absent on older and fallback clips. */
    val title: String? = null,
    /** The daemon's tempo for this clip (config default_speed, per character); the mobile page's base rate. */
    val playbackRate: Double? = null,
    /** Granted clip still synthesizing: stream it from /live-audio (the mobile page's live path). */
    @kotlinx.serialization.Transient val live: Boolean = false,
) {
    /** Track title on the car: the summary title, else the preview without [audio tags] (including one the 120-char cut left open), else [fallback]. */
    fun trackTitle(fallback: String): String = title?.takeIf { it.isNotBlank() }
        ?: textPreview?.replace(Regex("""\[[^\]]*(\]|$)"""), " ")?.replace(Regex("""\s+"""), " ")?.trim()?.takeIf { it.isNotEmpty() }
        ?: fallback
}

/** Same epoch/revision and pre-epoch reconnect rules as room-client/store.ts. */
class SnapshotGate {
    private var epoch: Long? = null
    private var rev = Long.MIN_VALUE
    private var reconnected = true
    fun connected() { reconnected = true }
    fun accept(snapshot: Snapshot): Boolean {
        if (snapshot.epoch != null) {
            if (epoch != snapshot.epoch) { epoch = snapshot.epoch; rev = Long.MIN_VALUE }
        } else if (reconnected) rev = Long.MIN_VALUE
        reconnected = false
        snapshot.rev?.let { if (it <= rev) return false; rev = it }
        return true
    }
}

/**
 * The room's base URL. A phone sends no credential: the daemon admits it by its Tailscale login
 * (#191). A `?t=` token is kept only for a loopback room URL (the emulator over `adb reverse`,
 * where the daemon still honors it) and dropped everywhere else, with any other query or fragment.
 * Never stringify the token in diagnostics, media metadata, or artwork URIs.
 */
class Connection(val base: HttpUrl, val token: String? = null) {
    fun url(vararg segments: String): HttpUrl = base.newBuilder().apply { segments.forEach { addPathSegment(it) } }.build()
    override fun toString() = "Room connection"
    companion object {
        private val LOOPBACK_HOSTS = setOf("127.0.0.1", "localhost", "::1")
        fun parse(text: String): Connection {
            val url = text.trim().toHttpUrlOrNull() ?: error("Paste a complete http or https room URL")
            require(url.username.isEmpty() && url.password.isEmpty()) { "URL user information is not supported" }
            val token = url.queryParameter("t")
                ?.takeIf { url.host in LOOPBACK_HOSTS && it.isNotBlank() && it.all { c -> c.isLetterOrDigit() || c in "_-" } }
            return Connection(url.newBuilder().encodedPath("/").query(null).fragment(null).build(), token)
        }
    }
}
