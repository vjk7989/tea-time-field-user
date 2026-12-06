package com.desiteatime.fieldassist

import org.json.JSONArray
import org.json.JSONObject
import java.security.MessageDigest
import java.time.Instant
import java.time.ZoneOffset
import java.util.Base64

/** Pure logic: no Android types, unit-tested in src/test. */

private val b64 = Base64.getUrlEncoder().withoutPadding()

object Challenge {
    /** secret = 32 random bytes, base64url without padding (43 chars). */
    fun newSecret(randomBytes: ByteArray): String = b64.encodeToString(randomBytes)

    /** challenge = base64url(sha256(secret)), 43 chars. The secret string's UTF-8 bytes are hashed. */
    fun compute(secret: String): String =
        b64.encodeToString(MessageDigest.getInstance("SHA-256").digest(secret.toByteArray(Charsets.UTF_8)))
}

object IstCutoff {
    private val IST = ZoneOffset.ofHoursMinutes(5, 30)
    private const val CUTOFF_HOUR = 21

    /** True from 21:00 IST until midnight IST. */
    fun isPast(nowMs: Long): Boolean =
        Instant.ofEpochMilli(nowMs).atOffset(IST).hour >= CUTOFF_HOUR
}

data class Point(val lat: Double, val lng: Double, val accuracy: Double, val recordedAtMs: Long)

/** In-memory queue: >= 25 s spacing, cap 500 (oldest dropped), batches of up to 50. */
class PointQueue(
    private val minSpacingMs: Long = 25_000,
    private val cap: Int = 500,
    private val batchSize: Int = 50,
) {
    private val items = ArrayDeque<Point>()
    private var lastKeptMs = Long.MIN_VALUE

    @Synchronized
    fun add(p: Point): Boolean {
        // Clock moved back by more than 5 min: reset the baseline so tracking does not go silent.
        if (lastKeptMs != Long.MIN_VALUE && lastKeptMs - p.recordedAtMs > 300_000) lastKeptMs = Long.MIN_VALUE
        if (lastKeptMs != Long.MIN_VALUE && p.recordedAtMs - lastKeptMs < minSpacingMs) return false
        lastKeptMs = p.recordedAtMs
        items.addLast(p)
        while (items.size > cap) items.removeFirst()
        return true
    }

    @Synchronized
    fun size(): Int = items.size

    /** Removes and returns up to batchSize oldest points. */
    @Synchronized
    fun takeBatch(): List<Point> {
        val n = minOf(batchSize, items.size)
        return List(n) { items.removeFirst() }
    }

    /** Puts a failed batch back at the front (oldest first), still honouring the cap. */
    @Synchronized
    fun requeue(batch: List<Point>) {
        batch.asReversed().forEach { items.addFirst(it) }
        while (items.size > cap) items.removeFirst()
    }
}

object Launch {
    fun startUrl(base: String, demo: Boolean, token: String?, deviceId: String, challenge: String): String {
        val b = base.trimEnd('/')
        return when {
            demo -> "$b/"
            token != null -> "$b/today"
            else -> Api.pairUrl(b, deviceId, challenge)
        }
    }
}

object Api {
    private val TOKEN_RE = Regex("[A-Za-z0-9_-]{43}")

    fun pairUrl(base: String, deviceId: String, challenge: String): String {
        fun enc(v: String) = java.net.URLEncoder.encode(v, "UTF-8")
        return "${base.trimEnd('/')}/app/pair?device=${enc(deviceId)}&challenge=${enc(challenge)}"
    }

    fun claimBody(deviceId: String, secret: String): String =
        JSONObject().put("device_id", deviceId).put("secret", secret).toString()

    fun pingsBody(points: List<Point>): String {
        val arr = JSONArray()
        points.forEach {
            arr.put(
                JSONObject().put("lat", it.lat).put("lng", it.lng).put("accuracy", it.accuracy)
                    .put("recorded_at", Instant.ofEpochMilli(it.recordedAtMs).toString())
            )
        }
        return JSONObject().put("points", arr).toString()
    }

    /** 200 with a token -> token; anything else (202 pending, 400, ...) -> null. */
    fun parseClaim(code: Int, body: String): String? {
        if (code != 200) return null
        val t = runCatching { JSONObject(body).opt("token") }.getOrNull()
        return (t as? String)?.takeIf { TOKEN_RE.matches(it) }
    }

    /** Returns track flag, or null when the body is unusable. */
    fun parseTrack(body: String): Boolean? =
        runCatching { JSONObject(body).opt("track") as? Boolean }.getOrNull()
}
