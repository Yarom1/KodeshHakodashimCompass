package com.yarom.kodeshcompass

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.os.Build
import android.os.Bundle
import android.os.Looper
import android.os.SystemClock
import androidx.core.content.ContextCompat
import androidx.core.location.LocationManagerCompat

/**
 * Location through the platform LocationManager (works with and without Google Play Services).
 * Starts with the freshest last-known fix so the target appears instantly, then keeps the best of
 * the GPS / network / fused updates while the app is in the foreground.
 */
class LocationTracker(
    private val context: Context,
    private val listener: Listener,
) : LocationListener {

    interface Listener {
        fun onLocation(location: Location)
        /** A provider was switched on or off. */
        fun onLocationProvidersChanged()
    }

    private val manager = context.getSystemService(Context.LOCATION_SERVICE) as LocationManager
    private var running = false
    var best: Location? = null
        private set

    fun hasPrecisePermission() = granted(Manifest.permission.ACCESS_FINE_LOCATION)

    fun hasAnyPermission() = hasPrecisePermission() || granted(Manifest.permission.ACCESS_COARSE_LOCATION)

    fun isLocationEnabled() = LocationManagerCompat.isLocationEnabled(manager)

    private fun granted(permission: String) =
        ContextCompat.checkSelfPermission(context, permission) == PackageManager.PERMISSION_GRANTED

    @SuppressLint("MissingPermission")
    fun start() {
        if (running || !hasAnyPermission()) return
        running = true
        val precise = hasPrecisePermission()

        for (provider in safe { manager.getProviders(true) }.orEmpty()) {
            safe { manager.getLastKnownLocation(provider) }?.let(::consider)
        }

        val all = safe { manager.allProviders }.orEmpty()
        val wanted = buildList {
            if (precise && LocationManager.GPS_PROVIDER in all) add(LocationManager.GPS_PROVIDER)
            if (LocationManager.NETWORK_PROVIDER in all) add(LocationManager.NETWORK_PROVIDER)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && LocationManager.FUSED_PROVIDER in all) {
                add(LocationManager.FUSED_PROVIDER)
            }
            if (isEmpty() && LocationManager.PASSIVE_PROVIDER in all) add(LocationManager.PASSIVE_PROVIDER)
        }
        for (provider in wanted) {
            safe { manager.requestLocationUpdates(provider, UPDATE_INTERVAL_MS, 0f, this, Looper.getMainLooper()) }
        }
    }

    fun stop() {
        if (!running) return
        running = false
        safe { manager.removeUpdates(this) }
    }

    /** Milliseconds since the fix was taken, using the monotonic clock. */
    fun ageMillis(location: Location): Long =
        ((SystemClock.elapsedRealtimeNanos() - location.elapsedRealtimeNanos) / 1_000_000L).coerceAtLeast(0L)

    override fun onLocationChanged(location: Location) = consider(location)

    override fun onProviderEnabled(provider: String) = listener.onLocationProvidersChanged()

    override fun onProviderDisabled(provider: String) = listener.onLocationProvidersChanged()

    // Must be implemented: Android 10 and older declare it abstract and call it (AbstractMethodError otherwise).
    @Deprecated("Deprecated in Java")
    override fun onStatusChanged(provider: String?, status: Int, extras: Bundle?) = Unit

    private fun consider(location: Location) {
        if (isBetter(location, best)) {
            best = location
            listener.onLocation(location)
        }
    }

    private fun isBetter(candidate: Location, current: Location?): Boolean {
        if (current == null) return true
        val timeDelta = (candidate.elapsedRealtimeNanos - current.elapsedRealtimeNanos) / 1_000_000L
        if (timeDelta > STALE_MS) return true
        if (timeDelta < -STALE_MS) return false
        val accuracyDelta = candidate.accuracyOrHuge() - current.accuracyOrHuge()
        if (accuracyDelta < 0) return true
        if (timeDelta > 0 && accuracyDelta <= 0) return true
        return timeDelta > 0 && accuracyDelta < 200 && candidate.provider == current.provider
    }

    private fun Location.accuracyOrHuge() = if (hasAccuracy()) accuracy else 100_000f

    private inline fun <T> safe(block: () -> T): T? = try {
        block()
    } catch (e: SecurityException) {
        null
    } catch (e: IllegalArgumentException) {
        null
    }

    private companion object {
        const val UPDATE_INTERVAL_MS = 2_500L
        const val STALE_MS = 60_000L
    }
}
