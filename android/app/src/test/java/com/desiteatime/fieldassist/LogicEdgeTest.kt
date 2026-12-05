package com.desiteatime.fieldassist

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.OffsetDateTime
import java.util.Base64
import java.util.concurrent.CountDownLatch
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

/** Edge cases against docs/android-contract.md. */
class LogicEdgeTest {
    private fun ms(iso: String) = OffsetDateTime.parse(iso).toInstant().toEpochMilli()
    private fun pt(t: Long) = Point(1.0, 2.0, 10.0, t)
    private val b64url = Regex("^[A-Za-z0-9_-]{43}$")

    // ---- Pairing: secret ----

    @Test fun secretKnownVectors() {
        assertEquals("AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8", Challenge.newSecret(ByteArray(32) { it.toByte() }))
        assertEquals("A".repeat(43), Challenge.newSecret(ByteArray(32)))
        // 0xFF bytes exercise the url-safe alphabet ('_' instead of '/')
        assertEquals("_".repeat(42) + "8", Challenge.newSecret(ByteArray(32) { -1 }))
    }

    @Test fun secretUsesUrlAlphabetNoPadding() {
        val s = Challenge.newSecret(ByteArray(32) { 0xFB.toByte() })
        assertTrue(s, s.matches(b64url))
        assertFalse(s.contains('+') || s.contains('/') || s.contains('='))
        assertTrue(Base64.getUrlDecoder().decode(s).contentEquals(ByteArray(32) { 0xFB.toByte() }))
    }

    @Test fun secretRandomBytesAlways43UrlSafe() {
        val rnd = java.util.Random(42)
        repeat(500) {
            val bytes = ByteArray(32).also { b -> rnd.nextBytes(b) }
            val s = Challenge.newSecret(bytes)
            assertTrue(s, s.matches(b64url))
        }
    }

    @Test fun secretLengthFollowsInputLength() {
        // Not validated by Logic: caller (Storage) must pass exactly 32 bytes.
        assertEquals("", Challenge.newSecret(ByteArray(0)))
        assertEquals(42, Challenge.newSecret(ByteArray(31)).length)
        assertEquals(44, Challenge.newSecret(ByteArray(33)).length)
    }

    // ---- Pairing: challenge ----

    @Test fun challengeKnownVectors() {
        assertEquals("47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU", Challenge.compute(""))
        assertEquals("DwBzhbb51LfusnSGBa_hqYSgo7-j8BTQnip4TOnlzRo", Challenge.compute("A".repeat(43)))
        assertEquals(
            "6oZqdX5MOLq_qBJ8vppAnT4fk6AP8UiP9zX8-Rev_9A",
            Challenge.compute(Challenge.newSecret(ByteArray(32) { it.toByte() })),
        )
    }

    @Test fun challengeHashesUtf8Bytes() {
        assertEquals("SplVfkAzw1Od4utlRyAXytX5VX96BiWgnxw_biumnEw", Challenge.compute("é"))
    }

    @Test fun challengeMatchesServerRegexForRandomSecrets() {
        val rnd = java.util.Random(7)
        repeat(500) {
            val c = Challenge.compute(Challenge.newSecret(ByteArray(32).also { b -> rnd.nextBytes(b) }))
            assertTrue(c, c.matches(b64url))
        }
    }

    @Test fun challengeIsDeterministicAndSecretSensitive() {
        val s = Challenge.newSecret(ByteArray(32) { 3 })
        assertEquals(Challenge.compute(s), Challenge.compute(s))
        assertFalse(Challenge.compute(s) == Challenge.compute(s + "A"))
        assertFalse(Challenge.compute(s) == s)
    }

    // ---- IST 21:00 cutoff ----

    @Test fun cutoffMillisecondBoundary() {
        assertFalse(IstCutoff.isPast(ms("2026-12-05T15:29:59.999Z")))
        assertTrue(IstCutoff.isPast(ms("2026-12-05T15:30:00.000Z")))
        assertTrue(IstCutoff.isPast(ms("2026-12-05T15:30:00.001Z")))
    }

    @Test fun cutoffMidnightIstResets() {
        assertTrue(IstCutoff.isPast(ms("2026-12-05T23:59:59.999+05:30")))
        assertTrue(IstCutoff.isPast(ms("2026-12-05T18:29:59.999Z")))
        assertFalse(IstCutoff.isPast(ms("2026-12-06T00:00:00+05:30")))
        assertFalse(IstCutoff.isPast(ms("2026-12-05T18:30:00Z")))
    }

    @Test fun cutoffUsesIstDayNotUtcDay() {
        // 20:00 UTC Dec 5 = 01:30 IST Dec 6: new IST day, before cutoff
        assertFalse(IstCutoff.isPast(ms("2026-12-05T20:00:00Z")))
        // 23:00 UTC = 04:30 IST next day
        assertFalse(IstCutoff.isPast(ms("2026-12-05T23:00:00Z")))
        // 16:00 UTC = 21:30 IST same day
        assertTrue(IstCutoff.isPast(ms("2026-12-05T16:00:00Z")))
        // Expressed in another zone (US Eastern, -05:00): 10:30 EST = 21:00 IST
        assertTrue(IstCutoff.isPast(ms("2026-12-05T10:30:00-05:00")))
        assertFalse(IstCutoff.isPast(ms("2026-12-05T10:29:59-05:00")))
    }

    @Test fun cutoffIsDstFree() {
        // Same UTC instant 15:30Z is 21:00 IST in every season (IST has no DST)
        for (d in listOf("2026-01-15", "2026-03-29", "2026-07-01", "2026-10-25", "2028-02-29")) {
            assertFalse(d, IstCutoff.isPast(ms("${d}T15:29:59Z")))
            assertTrue(d, IstCutoff.isPast(ms("${d}T15:30:00Z")))
        }
    }

    @Test fun cutoffEpochAndNegative() {
        assertFalse(IstCutoff.isPast(0L)) // 05:30 IST
        assertTrue(IstCutoff.isPast(ms("1969-12-31T21:30:00+05:30")))
        assertFalse(IstCutoff.isPast(ms("1969-12-31T10:00:00+05:30")))
    }

    // ---- PointQueue: spacing ----

    @Test fun equalTimestampsRejected() {
        val q = PointQueue()
        assertTrue(q.add(pt(1_000_000)))
        assertFalse(q.add(pt(1_000_000)))
        assertEquals(1, q.size())
    }

    @Test fun exactly25sKeptJustUnderRejected() {
        val q = PointQueue()
        assertTrue(q.add(pt(100_000)))
        assertFalse(q.add(pt(124_999)))
        assertTrue(q.add(pt(125_000)))
    }

    @Test fun spacingMeasuredFromLastKeptNotLastSeen() {
        val q = PointQueue()
        assertTrue(q.add(pt(0)))
        assertFalse(q.add(pt(20_000)))
        // 25 s after the kept point, only 5 s after the rejected one
        assertTrue(q.add(pt(25_000)))
        assertEquals(listOf(0L, 25_000L), q.takeBatch().map { it.recordedAtMs })
    }

    @Test fun outOfOrderOlderPointRejected() {
        val q = PointQueue()
        assertTrue(q.add(pt(100_000)))
        assertFalse(q.add(pt(50_000)))
        assertFalse(q.add(pt(0)))
        assertEquals(1, q.size())
    }

    @Test fun queueStaysChronological() {
        val q = PointQueue()
        listOf(0L, 30_000L, 10_000L, 60_000L, 59_000L, 90_000L).forEach { q.add(pt(it)) }
        val ts = q.takeBatch().map { it.recordedAtMs }
        assertEquals(ts.sorted(), ts)
        assertEquals(listOf(0L, 30_000L, 60_000L, 90_000L), ts)
    }

    @Test fun firstPointAtZeroOrNegativeTimeAccepted() {
        assertTrue(PointQueue().add(pt(0)))
        assertTrue(PointQueue().add(pt(-5_000)))
    }

    @Test fun drainingDoesNotResetSpacing() {
        val q = PointQueue()
        q.add(pt(0))
        q.takeBatch()
        assertEquals(0, q.size())
        assertFalse(q.add(pt(10_000)))
        assertTrue(q.add(pt(25_000)))
    }

    @Test fun pointFieldsPreserved() {
        val q = PointQueue()
        val p = Point(12.971599, 77.594566, 99.5, 1_700_000_000_123)
        q.add(p)
        assertEquals(p, q.takeBatch().single())
    }

    // ---- PointQueue: cap ----

    @Test fun capExactly500NoDrop() {
        val q = PointQueue()
        repeat(500) { assertTrue(q.add(pt(it * 25_000L))) }
        assertEquals(500, q.size())
        assertEquals(0L, q.takeBatch().first().recordedAtMs)
    }

    @Test fun capDropsOldestManyOverflow() {
        val q = PointQueue()
        repeat(1200) { q.add(pt(it * 30_000L)) }
        assertEquals(500, q.size())
        val all = generateSequence { q.takeBatch().takeIf { it.isNotEmpty() } }.flatten().map { it.recordedAtMs }.toList()
        assertEquals((700 until 1200).map { it * 30_000L }, all)
    }

    @Test fun addReturnsTrueEvenWhenItEvictsOldest() {
        val q = PointQueue()
        repeat(500) { q.add(pt(it * 30_000L)) }
        assertTrue(q.add(pt(500 * 30_000L)))
        assertEquals(500, q.size())
    }

    @Test fun customCapAndBatch() {
        val q = PointQueue(minSpacingMs = 0, cap = 3, batchSize = 2)
        repeat(5) { q.add(pt(it.toLong())) }
        assertEquals(3, q.size())
        assertEquals(listOf(2L, 3L), q.takeBatch().map { it.recordedAtMs })
        assertEquals(listOf(4L), q.takeBatch().map { it.recordedAtMs })
    }

    // ---- PointQueue: batches ----

    @Test fun takeBatchOnEmptyIsEmpty() {
        val q = PointQueue()
        assertTrue(q.takeBatch().isEmpty())
        assertEquals(0, q.size())
    }

    @Test fun batchBoundaries49_50_51() {
        for ((n, expected) in listOf(1 to 1, 49 to 49, 50 to 50, 51 to 50)) {
            val q = PointQueue()
            repeat(n) { q.add(pt(it * 30_000L)) }
            val b = q.takeBatch()
            assertEquals("n=$n", expected, b.size)
            assertEquals("n=$n", n - expected, q.size())
        }
    }

    @Test fun fullQueueDrainsIn10OrderedBatches() {
        val q = PointQueue()
        repeat(500) { q.add(pt(it * 30_000L)) }
        val batches = generateSequence { q.takeBatch().takeIf { it.isNotEmpty() } }.toList()
        assertEquals(10, batches.size)
        assertTrue(batches.all { it.size == 50 })
        val all = batches.flatten().map { it.recordedAtMs }
        assertEquals((0 until 500).map { it * 30_000L }, all)
    }

    // ---- PointQueue: requeue ----

    @Test fun requeueEmptyIsNoOp() {
        val q = PointQueue()
        q.add(pt(0))
        q.requeue(emptyList())
        assertEquals(1, q.size())
    }

    @Test fun requeuePreservesOrderWithNewPointsAppended() {
        val q = PointQueue()
        repeat(120) { q.add(pt(it * 30_000L)) }
        val b = q.takeBatch()
        // new points arrive while the post is in flight
        repeat(5) { q.add(pt((120 + it) * 30_000L)) }
        q.requeue(b)
        assertEquals(125, q.size())
        val all = generateSequence { q.takeBatch().takeIf { it.isNotEmpty() } }.flatten().map { it.recordedAtMs }.toList()
        assertEquals((0 until 125).map { it * 30_000L }, all)
    }

    @Test fun requeueIntoEmptyQueueRestoresBatch() {
        val q = PointQueue()
        repeat(30) { q.add(pt(it * 30_000L)) }
        val b = q.takeBatch()
        assertEquals(0, q.size())
        q.requeue(b)
        assertEquals(b, q.takeBatch())
    }

    @Test fun requeueWhenFullNeverExceedsCapAndDropsOldest() {
        val q = PointQueue()
        repeat(500) { q.add(pt(it * 30_000L)) }
        val b = q.takeBatch() // 0..49
        repeat(50) { q.add(pt((500 + it) * 30_000L)) } // back to 500
        q.requeue(b)
        assertEquals(500, q.size())
        val all = generateSequence { q.takeBatch().takeIf { it.isNotEmpty() } }.flatten().map { it.recordedAtMs }.toList()
        assertEquals((50 until 550).map { it * 30_000L }, all)
    }

    @Test fun requeuePartialOverflowKeepsNewestOfBatch() {
        val q = PointQueue()
        repeat(500) { q.add(pt(it * 30_000L)) }
        val b = q.takeBatch() // 0..49, queue 450
        repeat(20) { q.add(pt((500 + it) * 30_000L)) } // 470
        q.requeue(b) // 520 -> drop 20 oldest (0..19)
        assertEquals(500, q.size())
        assertEquals(20 * 30_000L, q.takeBatch().first().recordedAtMs)
    }

    @Test fun repeatedFailedFlushDoesNotDuplicate() {
        val q = PointQueue()
        repeat(75) { q.add(pt(it * 30_000L)) }
        repeat(10) { q.requeue(q.takeBatch()) }
        assertEquals(75, q.size())
        val all = generateSequence { q.takeBatch().takeIf { it.isNotEmpty() } }.flatten().map { it.recordedAtMs }.toList()
        assertEquals((0 until 75).map { it * 30_000L }, all)
    }

    // ---- PointQueue: concurrency (location callback thread vs. worker thread) ----

    @Test fun concurrentAddAndFlushKeepsInvariants() {
        val q = PointQueue()
        val clock = AtomicInteger(0)
        val error = AtomicReference<Throwable?>(null)
        val start = CountDownLatch(1)
        val producer = Thread {
            try {
                start.await()
                repeat(5_000) { q.add(pt(clock.getAndIncrement() * 30_000L)) }
            } catch (t: Throwable) { error.set(t) }
        }
        val consumer = Thread {
            try {
                start.await()
                repeat(2_000) {
                    val b = q.takeBatch()
                    assertTrue(b.size <= 50)
                    val ts = b.map { it.recordedAtMs }
                    assertEquals(ts.sorted(), ts)
                    if (it % 2 == 0) q.requeue(b)
                    assertTrue(q.size() <= 500)
                }
            } catch (t: Throwable) { error.set(t) }
        }
        producer.start(); consumer.start(); start.countDown()
        producer.join(10_000); consumer.join(10_000)
        error.get()?.let { throw it }
        assertTrue(q.size() <= 500)
    }

    // ---- Api: claim ----

    @Test fun claimBodyRoundTrips() {
        val secret = Challenge.newSecret(ByteArray(32) { -1 })
        val o = JSONObject(Api.claimBody("123e4567-e89b-42d3-a456-426614174000", secret))
        assertEquals("123e4567-e89b-42d3-a456-426614174000", o.getString("device_id"))
        assertEquals(secret, o.getString("secret"))
        assertEquals(setOf("device_id", "secret"), o.keySet())
    }

    @Test fun claimBodyEscapesQuotes() {
        val o = JSONObject(Api.claimBody("a\"b", "c\\d"))
        assertEquals("a\"b", o.getString("device_id"))
        assertEquals("c\\d", o.getString("secret"))
    }

    @Test fun claim200WithValidTokenAndExtraFields() {
        val tok = Challenge.newSecret(ByteArray(32) { 9 })
        assertEquals(tok, Api.parseClaim(200, """{"token":"$tok","extra":1,"pending":false}"""))
    }

    @Test fun claim202PendingIsNullEvenWithToken() {
        assertNull(Api.parseClaim(202, """{"pending":true}"""))
        assertNull(Api.parseClaim(202, """{"token":"abc"}"""))
    }

    @Test fun claimOtherCodesNull() {
        for (c in listOf(0, 201, 204, 400, 401, 403, 429, 500, 503)) {
            assertNull("code=$c", Api.parseClaim(c, """{"token":"abc"}"""))
        }
    }

    @Test fun claim200MissingOrEmptyTokenNull() {
        assertNull(Api.parseClaim(200, "{}"))
        assertNull(Api.parseClaim(200, """{"pending":true}"""))
        assertNull(Api.parseClaim(200, """{"token":""}"""))
        assertNull(Api.parseClaim(200, """{"token":null}"""))
        assertNull(Api.parseClaim(200, ""))
        assertNull(Api.parseClaim(200, "[]"))
        assertNull(Api.parseClaim(200, """["token"]"""))
        assertNull(Api.parseClaim(200, "{"))
    }

    @Test fun claim200NonStringTokenRejected() {
        // Contract: token is a base64url string. A non-string must not be stored as a token.
        assertNull(Api.parseClaim(200, """{"token":123}"""))
        assertNull(Api.parseClaim(200, """{"token":true}"""))
        assertNull(Api.parseClaim(200, """{"token":{"a":1}}"""))
    }

    // ---- Api: status / pings parsing ----

    @Test fun trackWithMissingOrNullFieldNull() {
        assertNull(Api.parseTrack("{}"))
        assertNull(Api.parseTrack("""{"until":"2026-12-05T21:00:00+05:30","name":"A"}"""))
        assertNull(Api.parseTrack("""{"track":null}"""))
        assertNull(Api.parseTrack(""))
        assertNull(Api.parseTrack("[]"))
        assertNull(Api.parseTrack("""[{"track":true}]"""))
    }

    @Test fun trackWithNonBooleanTypesNull() {
        assertNull(Api.parseTrack("""{"track":1}"""))
        assertNull(Api.parseTrack("""{"track":0}"""))
        assertNull(Api.parseTrack("""{"track":"yes"}"""))
        assertNull(Api.parseTrack("""{"track":{}}"""))
    }

    @Test fun trackStringBooleanRejected() {
        // Contract types track as bool; a string "true" is a wrong type.
        assertNull(Api.parseTrack("""{"track":"true"}"""))
        assertNull(Api.parseTrack("""{"track":"false"}"""))
    }

    @Test fun trackIgnoresExtraAndMissingOptionalFields() {
        assertEquals(true, Api.parseTrack("""{"track":true}"""))
        assertEquals(false, Api.parseTrack("""{"track":false,"until":null,"name":123,"x":[1,2]}"""))
        assertEquals(true, Api.parseTrack("""{"accepted":0,"track":true}"""))
    }

    // ---- Api: pings body ----

    @Test fun pingsBodyShapeAndValues() {
        val pts = listOf(
            Point(12.971599, 77.594566, 4.5, ms("2026-12-05T10:00:00.123+05:30")),
            Point(-33.5, -70.25, 100.0, ms("2026-12-05T10:00:30+05:30")),
        )
        val o = JSONObject(Api.pingsBody(pts))
        assertEquals(setOf("points"), o.keySet())
        val arr = o.getJSONArray("points")
        assertEquals(2, arr.length())
        val p0 = arr.getJSONObject(0)
        assertEquals(setOf("lat", "lng", "accuracy", "recorded_at"), p0.keySet())
        assertEquals(12.971599, p0.getDouble("lat"), 0.0)
        assertEquals(77.594566, p0.getDouble("lng"), 0.0)
        assertEquals(4.5, p0.getDouble("accuracy"), 0.0)
        assertEquals("2026-12-05T04:30:00.123Z", p0.getString("recorded_at"))
        assertEquals("2026-12-05T04:30:30Z", arr.getJSONObject(1).getString("recorded_at"))
        assertEquals(-33.5, arr.getJSONObject(1).getDouble("lat"), 0.0)
    }

    @Test fun pingsBodyRecordedAtParsesAsIsoInstant() {
        val t = 1_764_900_000_007L
        val s = JSONObject(Api.pingsBody(listOf(pt(t)))).getJSONArray("points").getJSONObject(0).getString("recorded_at")
        assertEquals(t, java.time.Instant.parse(s).toEpochMilli())
    }

    @Test fun pingsBodyOfFullBatchHas50Points() {
        val q = PointQueue()
        repeat(80) { q.add(pt(it * 30_000L)) }
        val arr = JSONObject(Api.pingsBody(q.takeBatch())).getJSONArray("points")
        assertEquals(50, arr.length())
        assertTrue(Api.pingsBody(q.takeBatch()).toByteArray().size < 64 * 1024)
    }

    @Test fun pingsBodyEmptyList() {
        // Server rejects 0 points (1..50); TrackerService.flush only posts when size() > 0.
        assertEquals(0, JSONObject(Api.pingsBody(emptyList())).getJSONArray("points").length())
    }

    @Test fun pingsBodyMaxBatchUnder64Kb() {
        val pts = List(50) { Point(-89.123456789012, -179.123456789012, 99.99999999, Long.MAX_VALUE / 1000 - it) }
        assertTrue(Api.pingsBody(pts).toByteArray().size < 64 * 1024)
    }
}
