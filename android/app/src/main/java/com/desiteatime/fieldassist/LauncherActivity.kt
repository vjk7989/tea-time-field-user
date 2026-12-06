package com.desiteatime.fieldassist

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings
import com.google.androidbrowserhelper.trusted.TwaLauncher

class LauncherActivity : Activity() {
    private var launcher: TwaLauncher? = null
    private var launched = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (BuildConfig.DEMO) { startServiceAndTwa(); return }
        val perms = buildList {
            add(Manifest.permission.ACCESS_FINE_LOCATION)
            if (Build.VERSION.SDK_INT >= 33) add(Manifest.permission.POST_NOTIFICATIONS)
        }.filter { checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED }
        if (perms.isEmpty()) afterPermissions() else requestPermissions(perms.toTypedArray(), REQ_PERMS)
    }

    @Deprecated("Deprecated in Java")
    override fun onRequestPermissionsResult(code: Int, permissions: Array<String>, results: IntArray) {
        if (code == REQ_PERMS) afterPermissions()
    }

    private fun afterPermissions() {
        val id = Identity(this)
        val pm = getSystemService(PowerManager::class.java)
        if (!id.batteryOffered && !pm.isIgnoringBatteryOptimizations(packageName)) {
            id.batteryOffered = true
            @Suppress("BatteryLife") // sideloaded app, never on Play
            startActivityForResult(
                Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName")),
                REQ_BATTERY,
            )
        } else {
            startServiceAndTwa()
        }
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        if (requestCode == REQ_BATTERY) startServiceAndTwa()
    }

    private fun startServiceAndTwa() {
        if (launched) return
        launched = true
        val url = if (BuildConfig.DEMO) {
            Launch.startUrl(BuildConfig.BASE_URL, true, null, "", "")
        } else {
            val id = Identity(this)
            // A foreground location service may only start with location permission (Android 14+).
            if (checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED) {
                runCatching { startForegroundService(Intent(this, TrackerService::class.java)) }
            }
            Launch.startUrl(BuildConfig.BASE_URL, false, id.token, id.deviceId, Challenge.compute(id.secret))
        }
        launcher = TwaLauncher(this).also { it.launch(Uri.parse(url)) }
    }

    override fun onRestart() {
        super.onRestart()
        if (launched) finish() // user came back from the TWA
    }

    override fun onDestroy() {
        launcher?.destroy()
        super.onDestroy()
    }

    private companion object {
        const val REQ_PERMS = 1
        const val REQ_BATTERY = 2
    }
}
