package com.desiteatime.fieldassist

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.IBinder
import android.os.Looper
import com.google.android.gms.location.FusedLocationProviderClient
import com.google.android.gms.location.LocationCallback
import com.google.android.gms.location.LocationRequest
import com.google.android.gms.location.LocationResult
import com.google.android.gms.location.LocationServices
import com.google.android.gms.location.Priority
import java.net.HttpURLConnection
import java.net.URL

class TrackerService : Service() {
    @Volatile private var running = false
    private var worker: Thread? = null
    private lateinit var identity: Identity
    private lateinit var fused: FusedLocationProviderClient
    private val queue = PointQueue()
    private var locating = false

    private val callback = object : LocationCallback() {
        override fun onLocationResult(result: LocationResult) {
            result.locations.forEach { l ->
                queue.add(Point(l.latitude, l.longitude, l.accuracy.toDouble(), l.time))
            }
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (running) return START_NOT_STICKY
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(
            NotificationChannel(CHANNEL, getString(R.string.channel_name), NotificationManager.IMPORTANCE_LOW)
        )
        val n = Notification.Builder(this, CHANNEL)
            .setSmallIcon(android.R.drawable.ic_menu_mylocation)
            .setContentTitle(getString(R.string.app_name))
            .setContentText(getString(R.string.notification_text))
            .setOngoing(true)
            .build()
        startForeground(1, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION)
        identity = Identity(this)
        fused = LocationServices.getFusedLocationProviderClient(this)
        running = true
        worker = Thread({ run() }, "tracker").also { it.start() }
        return START_NOT_STICKY
    }

    private fun run() {
        try {
            if (identity.token == null && !pair()) return
            track()
        } catch (_: InterruptedException) {
            // service destroyed
        } finally {
            stopLocation()
            running = false
            stopSelf()
        }
    }

    /** Pairing mode: poll claim every 3 s for up to 10 min. */
    private fun pair(): Boolean {
        val body = Api.claimBody(identity.deviceId, identity.secret)
        val deadline = System.currentTimeMillis() + 10 * 60_000
        while (running && System.currentTimeMillis() < deadline && !IstCutoff.isPast(System.currentTimeMillis())) {
            val r = runCatching { http("/api/tracker/claim", null, body) }.getOrNull()
            if (r != null) {
                Api.parseClaim(r.first, r.second)?.let { identity.token = it; return true }
            }
            Thread.sleep(3_000)
        }
        return false
    }

    /** Tracking mode: status and batch post every 60 s; location only while track=true. */
    private fun track() {
        var track = false
        while (running && !IstCutoff.isPast(System.currentTimeMillis())) {
            val token = identity.token ?: return
            val s = runCatching { http("/api/tracker/status", token, null) }.getOrNull()
            if (s != null) {
                if (s.first == 401) { identity.token = null; return }
                if (s.first == 200) Api.parseTrack(s.second)?.let { track = it }
            }
            if (track) startLocation() else stopLocation()
            if (track && flush(token)) { identity.token = null; return }
            Thread.sleep(60_000)
        }
    }

    /** Posts queued batches; returns true when the server answered 401. */
    private fun flush(token: String): Boolean {
        while (queue.size() > 0) {
            val batch = queue.takeBatch()
            val r = runCatching { http("/api/tracker/pings", token, Api.pingsBody(batch)) }.getOrNull()
            when {
                r == null -> { queue.requeue(batch); return false }
                r.first == 401 -> return true
                r.first == 200 -> if (Api.parseTrack(r.second) == false) stopLocation()
                r.first == 400 -> Unit // rejected batch is dropped
                else -> { queue.requeue(batch); return false }
            }
        }
        return false
    }

    private fun startLocation() {
        if (locating) return
        val req = LocationRequest.Builder(Priority.PRIORITY_HIGH_ACCURACY, 30_000)
            .setMinUpdateIntervalMillis(25_000).build()
        runCatching { fused.requestLocationUpdates(req, callback, Looper.getMainLooper()); locating = true }
    }

    private fun stopLocation() {
        if (!locating) return
        fused.removeLocationUpdates(callback)
        locating = false
    }

    /** Returns (status code, body). */
    private fun http(path: String, token: String?, body: String?): Pair<Int, String> {
        val c = URL(BuildConfig.BASE_URL.trimEnd('/') + path).openConnection() as HttpURLConnection
        try {
            c.connectTimeout = 15_000
            c.readTimeout = 15_000
            if (token != null) c.setRequestProperty("Authorization", "Bearer $token")
            if (body != null) {
                c.requestMethod = "POST"
                c.doOutput = true
                c.setRequestProperty("Content-Type", "application/json")
                c.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
            }
            val code = c.responseCode
            val stream = if (code in 200..399) c.inputStream else c.errorStream
            return code to (stream?.bufferedReader()?.use { it.readText() } ?: "")
        } finally {
            c.disconnect()
        }
    }

    override fun onDestroy() {
        running = false
        worker?.interrupt()
        super.onDestroy()
    }

    private companion object {
        const val CHANNEL = "tracking"
    }
}
