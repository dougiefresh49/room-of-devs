package com.dougiefresh49.roomofdevs

import org.junit.Assert.*
import org.junit.Test

class ProtocolTest {
    @Test fun parsesRealProtocolFixtureAndDefaultsMissingProject() {
        val fixture = requireNotNull(javaClass.classLoader?.getResource("panel-snapshot.json")).readText()
        val snapshot = wireJson.decodeFromString<Snapshot>(fixture)
        assertTrue(snapshot.agents.isNotEmpty())
        assertTrue(snapshot.agents.any { it.project == "podlink-mui-ref" })
        assertTrue(snapshot.agents.any { it.project == null })
        assertEquals("ack", snapshot.nowPlaying?.kind)
    }
    @Test fun trackTitlePrefersSummaryThenTagStrippedPreviewThenThread() {
        val r = Replay("a.mp3", textPreview = "[sighs] Fixed   the\nbug. [relieved] Done.")
        assertEquals("Short title", r.copy(title = "Short title").trackTitle("Thread"))
        assertEquals("Fixed the bug. Done.", r.copy(title = " ").trackTitle("Thread"))
        assertEquals("Thread", r.copy(textPreview = "[sighs] [laughs]").trackTitle("Thread"))
        assertEquals("Thread", Replay("a.mp3").trackTitle("Thread"))
        assertEquals("Shipped it.", r.copy(textPreview = "[pleased] Shipped it. [thoughtf").trackTitle("Thread"))
        assertEquals("Summary", wireJson.decodeFromString<Replay>("""{"file":"a.mp3","title":"Summary"}""").title)
        assertEquals("Summary", wireJson.decodeFromString<NowPlaying>("""{"sessionId":"s","startedAt":"t","title":"Summary"}""").title)
    }
    @Test fun roomUrlKeepsOnlyTheOrigin() {
        assertEquals("http://100.100.1.2:4785/", Connection.parse("  http://100.100.1.2:4785/  ").base.toString())
        // An old setup URL with its token still parses; off loopback the token is dropped, never kept.
        val c = Connection.parse("  http://example.test:7777/app/?t=abc_123#room  ")
        assertEquals("http://example.test:7777/", c.base.toString())
        assertNull(c.token)
        assertNull(Connection.parse("http://100.100.1.2:4785/?t=abc_123").token)
        // Loopback (the emulator over adb reverse) keeps it, since the daemon honors it there.
        val local = Connection.parse("http://127.0.0.1:4785/?t=abc_123")
        assertEquals("abc_123", local.token)
        assertFalse(local.url("replay-audio", "clip.mp3").toString().contains("abc_123"))
        assertNull(Connection.parse("http://127.0.0.1:4785/?t=a%0Ab").token)
        assertFalse(c.url("replay-audio", "clip.mp3").toString().contains("abc_123"))
        assertFalse(c.toString().contains("abc_123"))
        assertEquals("https://example.test/", Connection.parse("https://example.test/?t=a").base.toString())
        assertEquals("http://example.test/", Connection.parse("http://example.test/?x=1&t=a%0Ab").base.toString())
    }
    @Test fun rejectsUnsafeSchemesAndUserInfo() {
        listOf("example.test/", "file:///tmp/key?t=abc", "https://user:pass@example.test/").forEach {
            assertTrue(it, runCatching { Connection.parse(it) }.isFailure)
        }
    }
    @Test fun ordersByMostRecentActivityAndMapsStatus() {
        val idle = agent("idle").copy(lastActivityAt = "2026-09-25T09:00:00Z")
        val working = agent("working").copy(lastActivityAt = "2026-09-26T05:18:00Z")
        val newer = agent("hand_raised", "2026-09-25T12:00:00Z")
        val older = agent("hand_raised", "2026-09-25T11:00:00Z").copy(lastActivityAt = "2026-09-25T11:30:00Z")
        val unknown = agent("idle", "x").copy(raisedAt = null)
        val result = roomOrder(listOf(idle, newer, unknown, working, older))
        assertEquals(listOf(working, newer, older, idle, unknown), result)
        assertTrue(newer.hasUpdate)
        assertEquals(Status.DONE, newer.status)
        assertEquals(Status.WORKING, working.status)
        assertEquals(Status.DONE, idle.status)
        assertEquals(Status.WORKING, working.copy(raisedCount = 1).status)
        assertFalse(working.copy(raisedCount = 1).hasUpdate)
        assertEquals("Thread label", idle.copy(label = "Thread label").title)
        assertEquals("Wave 3", idle.copy(label = "comic-reader-5e", threadTitle = "Wave 3").title)
        assertEquals("Raphael", idle.copy(character = "Raphael").subtitle)
        assertEquals("repo", idle.copy(project = "repo", character = "Raphael").subtitle)
    }
    @Test fun rejectsStaleAndDuplicateRevisionsAcrossReconnectButAcceptsNewEpoch() {
        val gate = SnapshotGate()
        fun s(epoch: Long?, rev: Long?) = Snapshot(emptyList(), epoch = epoch, rev = rev)
        assertTrue(gate.accept(s(10, 9)))
        assertFalse(gate.accept(s(10, 9)))
        gate.connected()
        assertFalse(gate.accept(s(10, 8)))
        assertTrue(gate.accept(s(11, 1)))
        assertTrue(gate.accept(s(11, 2)))
        gate.connected()
        assertTrue(gate.accept(s(null, 1)))
        assertFalse(gate.accept(s(null, 1)))
        gate.connected()
        assertTrue(gate.accept(s(null, 1)))
    }
    private fun agent(state: String, at: String? = null) = Agent(state + at, "name", state = state, raisedAt = at)
}
