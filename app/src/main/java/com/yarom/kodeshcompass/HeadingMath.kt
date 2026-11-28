package com.yarom.kodeshcompass

import kotlin.math.abs
import kotlin.math.acos
import kotlin.math.atan2
import kotlin.math.max
import kotlin.math.sqrt

/**
 * Orientation math for the compass. Pure Kotlin with no Android dependencies, so all of it
 * is covered by JVM unit tests (see HeadingMathTest).
 *
 * Conventions (same as android.hardware.SensorManager):
 *  - World frame:  X = East, Y = North, Z = Up.
 *  - Device frame: X = right edge of the screen, Y = top edge, Z = out of the screen (toward the user).
 *  - Rotation matrix R (3x3, row-major) maps device vectors to world vectors (w = R·d):
 *    column j of R is device axis j expressed in world coordinates (E, N, U), and
 *    row 2 of R (R[6], R[7], R[8]) is the world "up" direction expressed in device coordinates.
 *
 * ## Why not plain azimuth?
 * The classic azimuth (SensorManager.getOrientation) is the direction of the phone's top edge.
 * It is perfect while the phone lies flat, but when the phone is raised upright the top edge points
 * at the sky and the azimuth becomes undefined (gimbal lock) and jumps by 180° as the phone passes
 * vertical. When the phone is held up, the meaningful direction is the one the camera (back of the
 * phone, -Z) faces, i.e. the direction the user is looking.
 *
 * [compute] blends the two conventions continuously, weighted by how flat the screen is, so the
 * heading never flips anywhere in the range people actually hold a phone (flat, tilted, upright,
 * rolled sideways, held overhead or even upside down). Topology (the hairy-ball theorem) guarantees
 * that any continuous heading is undefined somewhere; this formula puts those unavoidable points at
 * "lying exactly face down" and at "upside down with the top edge ~50° below the horizon", two
 * orientations in which nobody reads a compass. [Orientation.quality] reports how close the phone
 * is to them.
 */
object HeadingMath {

    /** Values of android.view.Surface.ROTATION_*. */
    const val ROTATION_0 = 0
    const val ROTATION_90 = 1
    const val ROTATION_180 = 2
    const val ROTATION_270 = 3

    class Orientation(
        /** Degrees clockwise from north, [0, 360). Magnetic north unless a declination was added. */
        @JvmField val heading: Double,
        /** Angle between the screen normal and "up": 0 = lying face up, 90 = upright, 180 = face down. */
        @JvmField val tilt: Double,
        /**
         * Clockwise angle (degrees, -180..180] from the top of the screen to the on-screen direction
         * that represents "straight ahead". 0 while lying flat; follows the horizon when held upright
         * (e.g. +90 when the phone is held sideways with its left edge up). Used to keep the 3-D dial
         * level with the real horizon.
         */
        @JvmField val screenRoll: Double,
        /** How well defined the heading is: 1 lying flat or upright, ~0.7 in between, 0 at a singular orientation. */
        @JvmField val quality: Double,
    )

    /** Exactly what SensorManager.getRotationMatrixFromVector computes (3x3 case), in double precision. */
    fun rotationMatrixFromVector(rotationVector: FloatArray, out: DoubleArray) {
        require(out.size == 9) { "out must have 9 elements" }
        val q1 = rotationVector[0].toDouble()
        val q2 = rotationVector[1].toDouble()
        val q3 = rotationVector[2].toDouble()
        val q0 = if (rotationVector.size >= 4) {
            rotationVector[3].toDouble()
        } else {
            val t = 1 - q1 * q1 - q2 * q2 - q3 * q3
            if (t > 0) sqrt(t) else 0.0
        }
        val sqQ1 = 2 * q1 * q1
        val sqQ2 = 2 * q2 * q2
        val sqQ3 = 2 * q3 * q3
        val q1q2 = 2 * q1 * q2
        val q3q0 = 2 * q3 * q0
        val q1q3 = 2 * q1 * q3
        val q2q0 = 2 * q2 * q0
        val q2q3 = 2 * q2 * q3
        val q1q0 = 2 * q1 * q0

        out[0] = 1 - sqQ2 - sqQ3
        out[1] = q1q2 - q3q0
        out[2] = q1q3 + q2q0

        out[3] = q1q2 + q3q0
        out[4] = 1 - sqQ1 - sqQ3
        out[5] = q2q3 - q1q0

        out[6] = q1q3 - q2q0
        out[7] = q2q3 + q1q0
        out[8] = 1 - sqQ1 - sqQ2
    }

    /**
     * Same as SensorManager.getRotationMatrix(R, null, gravity, geomagnetic): builds the rotation
     * matrix from an accelerometer reading (pointing up when at rest) and a magnetometer reading.
     * Returns false in free fall or when the two vectors are (nearly) parallel.
     */
    fun rotationMatrixFromAccelMag(gravity: FloatArray, geomagnetic: FloatArray, out: DoubleArray): Boolean {
        require(out.size == 9) { "out must have 9 elements" }
        var ax = gravity[0].toDouble()
        var ay = gravity[1].toDouble()
        var az = gravity[2].toDouble()
        val normSqA = ax * ax + ay * ay + az * az
        val g = 9.81
        if (normSqA < 0.01 * g * g) return false // free fall
        val ex = geomagnetic[0].toDouble()
        val ey = geomagnetic[1].toDouble()
        val ez = geomagnetic[2].toDouble()
        var hx = ey * az - ez * ay
        var hy = ez * ax - ex * az
        var hz = ex * ay - ey * ax
        val normH = sqrt(hx * hx + hy * hy + hz * hz)
        if (normH < 0.1) return false
        hx /= normH; hy /= normH; hz /= normH
        val invA = 1.0 / sqrt(normSqA)
        ax *= invA; ay *= invA; az *= invA
        val mx = ay * hz - az * hy
        val my = az * hx - ax * hz
        val mz = ax * hy - ay * hx
        out[0] = hx; out[1] = hy; out[2] = hz
        out[3] = mx; out[4] = my; out[5] = mz
        out[6] = ax; out[7] = ay; out[8] = az
        return true
    }

    /**
     * Computes heading, tilt and screen roll from a device rotation matrix.
     *
     * @param r rotation matrix (device -> world, row-major 3x3) from the rotation-vector sensor or
     *          from [rotationMatrixFromAccelMag].
     * @param displayRotation current Surface.ROTATION_* of the display, so that "top of the screen"
     *          means the top of what the user sees (the app is portrait-locked, but tablets whose
     *          natural orientation is landscape report ROTATION_90/270 in portrait).
     */
    fun compute(r: DoubleArray, displayRotation: Int): Orientation {
        // Device axes in world coordinates (columns of R).
        val dxE = r[0]; val dxN = r[3]; val dxU = r[6]
        val dyE = r[1]; val dyN = r[4]; val dyU = r[7]

        // Screen axes: X = right of the displayed content, Y = top of the displayed content.
        // Equivalent to SensorManager.remapCoordinateSystem with the standard per-rotation axes.
        val xE: Double; val xN: Double; val xU: Double
        val yE: Double; val yN: Double; val yU: Double
        when (displayRotation and 3) {
            ROTATION_90 -> { // device turned 90° counter-clockwise: content-up = device +X
                xE = -dyE; xN = -dyN; xU = -dyU
                yE = dxE; yN = dxN; yU = dxU
            }
            ROTATION_180 -> {
                xE = -dxE; xN = -dxN; xU = -dxU
                yE = -dyE; yN = -dyN; yU = -dyU
            }
            ROTATION_270 -> { // device turned 90° clockwise: content-up = device -X
                xE = dyE; xN = dyN; xU = dyU
                yE = -dxE; yN = -dxN; yU = -dxU
            }
            else -> {
                xE = dxE; xN = dxN; xU = dxU
                yE = dyE; yN = dyN; yU = dyU
            }
        }
        val zE = r[2]; val zN = r[5]; val zU = r[8]

        // How "lying down" vs. "held up" the phone is. The lying-down convention only exists while
        // the screen faces up; whenever the screen faces down the user must be looking up at it
        // through the camera axis (phone held overhead), so only the held-up convention applies.
        val zU2 = zU * zU
        val wFlat = if (zU > 0) zU2 else 0.0
        val wUp = (1 - zU2) * (1 - zU2)

        // Lying down: the direction the top edge points. Held up: the direction the back of the
        // phone (camera, -Z) faces, which is where the user is looking.
        val fE = wFlat * yE - wUp * zE
        val fN = wFlat * yN - wUp * zN
        val weight = wFlat + wUp
        val quality = if (weight > 1e-12) sqrt(fE * fE + fN * fN) / weight else 0.0
        val heading = if (quality > 0) normalizeDegrees(Math.toDegrees(atan2(fE, fN))) else 0.0

        // The on-screen direction of "straight ahead", built with the same weights: the top of the
        // screen for the lying-down convention, and the projection of world-up onto the screen for
        // the held-up one (the far side of a level dial seen through the phone). Using the same
        // weights keeps the needle on screen consistent with the heading during every transition.
        val yHorizontal = sqrt(max(0.0, 1 - yU * yU))
        val vX = wUp * xU
        val vY = wFlat * yHorizontal + wUp * yU
        val screenRoll = if (abs(vX) < 1e-12 && abs(vY) < 1e-12) 0.0 else Math.toDegrees(atan2(vX, vY))

        val tilt = Math.toDegrees(acos(zU.coerceIn(-1.0, 1.0)))
        return Orientation(heading, tilt, screenRoll, quality)
    }

    /** Wraps any angle into [0, 360). */
    fun normalizeDegrees(deg: Double): Double {
        val d = deg % 360.0
        return if (d < 0) d + 360.0 else if (d >= 360.0) d - 360.0 else d
    }

    /** Signed smallest difference to - from, in (-180, 180]. */
    fun angleDiff(from: Double, to: Double): Double {
        var d = (to - from) % 360.0
        if (d <= -180.0) d += 360.0
        if (d > 180.0) d -= 360.0
        return d
    }
}
