package com.desiteatime.fieldassist

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.OffsetDateTime

class LogicTest {
    private val TOK = "A".repeat(43)
    private fun ms(iso: String) = OffsetDateTime.parse(iso).toInstant().toEpochMilli()
    private fun pt(t: Long) = Point(1.0, 2.0, 10.0, t)

    @Test fun secretIs43Chars() {
        val s = Challenge.newSecret(ByteArray(32) { it.toByte() })
        assertEquals(43, s.length)
        assertTrue(s.matches(Regex("[A-Za-z0-9_-]{43}")))
    }

    @Test fun challengeKnownVector() {
        // sha256("abc") base64url, no padding
        assertEquals("ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0", Challenge.compute("abc"))
        assertEquals(43, Challenge.compute("x").length)
    }

    @Test fun cutoffAt2100Ist() {
        assertFalse(IstCutoff.isPast(ms("2026-12-05T20:59:59+05:30")))
        assertTrue(IstCutoff.isPast(ms("2026-12-05T21:00:00+05:30")))
        assertTrue(IstCutoff.isPast(ms("2026-12-05T15:30:00Z")))
        assertFalse(IstCutoff.isPast(ms("2026-12-05T09:00:00+05:30")))
    }

    @Test fun spacingEnforced() {
        val q = PointQueue()
        assertTrue(q.add(pt(0)))
        assertFalse(q.add(pt(24_999)))
        assertTrue(q.add(pt(25_000)))
        assertEquals(2, q.size())
    }

    @Test fun capDropsOldest() {
        val q = PointQueue()
        repeat(501) { q.add(pt(it * 30_000L)) }
        assertEquals(500, q.size())
        assertEquals(30_000L, q.takeBatch().first().recordedAtMs)
    }

    @Test fun batchesOf50AndRequeue() {
        val q = PointQueue()
        repeat(120) { q.add(pt(it * 30_000L)) }
        val b = q.takeBatch()
        assertEquals(50, b.size)
        assertEquals(70, q.size())
        q.requeue(b)
        assertEquals(120, q.size())
        assertEquals(0L, q.takeBatch().first().recordedAtMs)
    }

    @Test fun claimParsing() {
        assertEquals(TOK, Api.parseClaim(200, """{"token":"$TOK"}"""))
        assertNull(Api.parseClaim(202, """{"pending":true}"""))
        assertNull(Api.parseClaim(400, ""))
        assertNull(Api.parseClaim(200, "not json"))
    }

    @Test fun statusParsing() {
        assertEquals(true, Api.parseTrack("""{"track":true,"until":"x","name":"A"}"""))
        assertEquals(false, Api.parseTrack("""{"accepted":3,"track":false}"""))
        assertNull(Api.parseTrack("garbage"))
    }

    @Test fun bodies() {
        val b = Api.pingsBody(listOf(Point(12.5, 77.25, 8.0, 0)))
        assertTrue(b.contains("\"recorded_at\":\"1970-01-01T00:00:00Z\""))
        assertTrue(Api.claimBody("d", "s").contains("\"device_id\":\"d\""))
    }

    @Test fun pairUrlBuilds() {
        assertEquals(
            "http://localhost:3001/app/pair?device=d-1&challenge=abc_-",
            Api.pairUrl("http://localhost:3001/", "d-1", "abc_-"),
        )
    }

    @Test fun pairUrlEncodes() {
        assertEquals("https://x/app/pair?device=a%26b&challenge=c%3Dd", Api.pairUrl("https://x", "a&b", "c=d"))
    }

    @Test fun launchDemoIgnoresToken() {
        assertEquals("https://x/", Launch.startUrl("https://x/", true, TOK, "d", "c"))
    }

    @Test fun launchTokenGoesToday() {
        assertEquals("https://x/today", Launch.startUrl("https://x/", false, TOK, "d", "c"))
    }

    @Test fun launchPairsWithoutToken() {
        assertEquals(Api.pairUrl("https://x", "d", "c"), Launch.startUrl("https://x/", false, null, "d", "c"))
    }

    @Test fun clockBackwardsResetsSpacing() {
        val q = PointQueue()
        assertTrue(q.add(pt(1_000_000)))
        assertFalse(q.add(pt(990_000))) // only 10 s back: still spacing-rejected
        assertTrue(q.add(pt(600_000))) // > 5 min back: baseline reset
        assertFalse(q.add(pt(610_000)))
        assertTrue(q.add(pt(625_000)))
    }
}
