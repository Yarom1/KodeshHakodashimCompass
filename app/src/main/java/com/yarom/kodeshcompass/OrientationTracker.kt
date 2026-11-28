package com.yarom.kodeshcompass

import android.content.Context
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.os.SystemClock
import kotlin.math.sqrt

/**
 * Reads the best available orientation sensor and turns it into [HeadingMath.Orientation] samples.
 *
 * Sensor preference:
 *  1. TYPE_ROTATION_VECTOR – accelerometer + gyroscope + magnetometer fused by the OS (smooth, stable).
 *  2. TYPE_GEOMAGNETIC_ROTATION_VECTOR – accelerometer + magnetometer fused by the OS (no gyroscope).
 *  3. Raw accelerometer + magnetometer, low-pass filtered here.
 *
 * The magnetometer is always registered as well: its accuracy status tells whether the compass needs
 * calibration, and its field strength reveals magnetic interference (metal, magnets, electronics).
 */
class OrientationTracker(
    context: Context,
    private val displayRotation: () -> Int,
    private val listener: Listener,
) : SensorEventListener {

    interface Listener {
        /** [heading] is relative to true north when a declination is known, otherwise magnetic north. */
        fun onOrientation(heading: Double, orientation: HeadingMath.Orientation)
        fun onSensorStatus(status: Status)
    }

    enum class Mode(val id: String) {
        ROTATION_VECTOR("rv"),
        GEOMAGNETIC_ROTATION_VECTOR("georv"),
        ACCEL_MAG("accmag"),
        NONE("none"),
    }

    class Status(
        val mode: Mode,
        /** SensorManager.SENSOR_STATUS_* of the magnetometer (0 unreliable .. 3 high), -1 if unknown. */
        val magnetometerAccuracy: Int,
        /** Magnetic field strength in µT (Earth: ~25–65), -1 if unknown. */
        val fieldStrength: Double,
        /** Heading accuracy estimated by the OS in degrees, -1 if not provided. */
        val headingAccuracy: Double,
        val declination: Double,
        val trueNorth: Boolean,
    )

    private val sensorManager = context.getSystemService(Context.SENSOR_SERVICE) as SensorManager
    private val rotationVector: Sensor? = sensorManager.getDefaultSensor(Sensor.TYPE_ROTATION_VECTOR)
    private val geomagneticRotationVector: Sensor? =
        sensorManager.getDefaultSensor(Sensor.TYPE_GEOMAGNETIC_ROTATION_VECTOR)
    private val accelerometer: Sensor? = sensorManager.getDefaultSensor(Sensor.TYPE_ACCELEROMETER)
    private val magnetometer: Sensor? = sensorManager.getDefaultSensor(Sensor.TYPE_MAGNETIC_FIELD)

    /** Without a magnetometer there is no north reference at all, so no compass is possible. */
    val mode: Mode = when {
        magnetometer == null -> Mode.NONE
        rotationVector != null -> Mode.ROTATION_VECTOR
        geomagneticRotationVector != null -> Mode.GEOMAGNETIC_ROTATION_VECTOR
        accelerometer != null -> Mode.ACCEL_MAG
        else -> Mode.NONE
    }

    private val matrix = DoubleArray(9)
    private val gravity = LowPass()
    private val geomagnetic = LowPass()

    private var running = false
    private var magAccuracy = -1
    private var fieldStrength = -1.0
    private var headingAccuracy = -1.0

    @Volatile private var declination = 0.0
    @Volatile private var trueNorth = false

    private var lastStatusMillis = 0L
    private var lastSentStatus: Status? = null

    fun start() {
        if (running || mode == Mode.NONE) return
        running = true
        gravity.reset()
        geomagnetic.reset()
        when (mode) {
            Mode.ROTATION_VECTOR -> register(rotationVector, SensorManager.SENSOR_DELAY_GAME)
            Mode.GEOMAGNETIC_ROTATION_VECTOR -> register(geomagneticRotationVector, SensorManager.SENSOR_DELAY_GAME)
            Mode.ACCEL_MAG -> register(accelerometer, SensorManager.SENSOR_DELAY_GAME)
            Mode.NONE -> Unit
        }
        register(magnetometer, if (mode == Mode.ACCEL_MAG) SensorManager.SENSOR_DELAY_GAME else SensorManager.SENSOR_DELAY_UI)
        publishStatus(force = true)
    }

    fun stop() {
        if (!running) return
        running = false
        sensorManager.unregisterListener(this)
    }

    /** Magnetic declination at the user's location (degrees, east positive), from GeomagneticField. */
    fun setDeclination(degrees: Double) {
        declination = degrees
        trueNorth = true
        publishStatus(force = true)
    }

    fun currentStatus() = Status(mode, magAccuracy, fieldStrength, headingAccuracy, declination, trueNorth)

    private fun register(sensor: Sensor?, rate: Int) {
        if (sensor != null) sensorManager.registerListener(this, sensor, rate)
    }

    override fun onSensorChanged(event: SensorEvent) {
        when (event.sensor.type) {
            Sensor.TYPE_ROTATION_VECTOR, Sensor.TYPE_GEOMAGNETIC_ROTATION_VECTOR -> {
                HeadingMath.rotationMatrixFromVector(event.values, matrix)
                if (event.values.size > 4 && event.values[4] >= 0f) {
                    headingAccuracy = Math.toDegrees(event.values[4].toDouble())
                }
                emit()
            }
            Sensor.TYPE_ACCELEROMETER -> {
                gravity.update(event.values, event.timestamp)
                if (mode == Mode.ACCEL_MAG && geomagnetic.ready &&
                    HeadingMath.rotationMatrixFromAccelMag(gravity.value, geomagnetic.value, matrix)
                ) {
                    emit()
                }
            }
            Sensor.TYPE_MAGNETIC_FIELD -> {
                if (mode == Mode.ACCEL_MAG) geomagnetic.update(event.values, event.timestamp)
                val x = event.values[0].toDouble()
                val y = event.values[1].toDouble()
                val z = event.values[2].toDouble()
                val strength = sqrt(x * x + y * y + z * z)
                fieldStrength = if (fieldStrength < 0) strength else fieldStrength + 0.2 * (strength - fieldStrength)
                magAccuracy = event.accuracy
                publishStatus(force = false)
            }
        }
    }

    override fun onAccuracyChanged(sensor: Sensor, accuracy: Int) {
        if (sensor.type == Sensor.TYPE_MAGNETIC_FIELD) {
            magAccuracy = accuracy
            publishStatus(force = true)
        }
    }

    private fun emit() {
        val o = HeadingMath.compute(matrix, displayRotation())
        val heading = if (trueNorth) HeadingMath.normalizeDegrees(o.heading + declination) else o.heading
        listener.onOrientation(heading, o)
    }

    /** Exponential low-pass for raw vectors, ~80 ms time constant, independent of the delivery rate. */
    private class LowPass {
        val value = FloatArray(3)
        var ready = false
            private set
        private var lastNanos = 0L

        fun reset() {
            ready = false
        }

        fun update(input: FloatArray, timestampNanos: Long) {
            if (!ready) {
                System.arraycopy(input, 0, value, 0, 3)
                lastNanos = timestampNanos
                ready = true
                return
            }
            val dt = (timestampNanos - lastNanos).coerceIn(1_000_000L, 200_000_000L) / 1e9
            lastNanos = timestampNanos
            val alpha = (dt / (0.08 + dt)).toFloat()
            for (i in 0..2) value[i] += alpha * (input[i] - value[i])
        }
    }

    private fun publishStatus(force: Boolean) {
        val now = SystemClock.elapsedRealtime()
        val status = currentStatus()
        val last = lastSentStatus
        val changed = last == null ||
            last.magnetometerAccuracy != status.magnetometerAccuracy ||
            last.trueNorth != status.trueNorth ||
            kotlin.math.abs(last.fieldStrength - status.fieldStrength) > 1.5 ||
            kotlin.math.abs(last.headingAccuracy - status.headingAccuracy) > 1.5 ||
            kotlin.math.abs(last.declination - status.declination) > 0.05
        if (!force && (!changed || now - lastStatusMillis < 250)) return
        lastStatusMillis = now
        lastSentStatus = status
        listener.onSensorStatus(status)
    }
}
