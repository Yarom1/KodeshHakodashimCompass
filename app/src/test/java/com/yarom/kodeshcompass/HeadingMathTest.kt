package com.yarom.kodeshcompass

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Random
import kotlin.math.abs
import kotlin.math.asin
import kotlin.math.atan2
import kotlin.math.cos
import kotlin.math.max
import kotlin.math.sin
import kotlin.math.sqrt

/**
 * Exhaustive tests of the compass orientation math.
 *
 * Orientations are built from the reference pose "lying flat, screen up, top edge pointing north"
 * (device X = East, Y = North, Z = Up, i.e. R = identity) followed by rotations:
 *  - [yaw]      turning around (top edge pointing to compass heading psi),
 *  - [pitch]    raising the top edge (rotation about the device X axis),
 *  - [sideTilt] lowering the right edge (rotation about the device Y axis),
 *  - [rollRight] rotating the phone clockwise in its own plane, as seen by the user.
 */
class HeadingMathTest {

    // ---------------------------------------------------------------- small matrix toolkit

    private fun mul(a: DoubleArray, b: DoubleArray): DoubleArray {
        val c = DoubleArray(9)
        for (i in 0..2) for (j in 0..2) {
            var s = 0.0
            for (k in 0..2) s += a[i * 3 + k] * b[k * 3 + j]
            c[i * 3 + j] = s
        }
        return c
    }

    private fun rx(deg: Double): DoubleArray {
        val t = Math.toRadians(deg); val c = cos(t); val s = sin(t)
        return doubleArrayOf(1.0, 0.0, 0.0, 0.0, c, -s, 0.0, s, c)
    }

    private fun ry(deg: Double): DoubleArray {
        val t = Math.toRadians(deg); val c = cos(t); val s = sin(t)
        return doubleArrayOf(c, 0.0, s, 0.0, 1.0, 0.0, -s, 0.0, c)
    }

    private fun rz(deg: Double): DoubleArray {
        val t = Math.toRadians(deg); val c = cos(t); val s = sin(t)
        return doubleArrayOf(c, -s, 0.0, s, c, 0.0, 0.0, 0.0, 1.0)
    }

    private fun axisAngle(ax: Double, ay: Double, az: Double, deg: Double): DoubleArray {
        val n = sqrt(ax * ax + ay * ay + az * az)
        val x = ax / n; val y = ay / n; val z = az / n
        val t = Math.toRadians(deg); val c = cos(t); val s = sin(t); val k = 1 - c
        return doubleArrayOf(
            c + x * x * k, x * y * k - z * s, x * z * k + y * s,
            y * x * k + z * s, c + y * y * k, y * z * k - x * s,
            z * x * k - y * s, z * y * k + x * s, c + z * z * k,
        )
    }

    /** World rotation: the phone turns so its reference direction points to compass heading [psi]. */
    private fun yaw(psi: Double) = rz(-psi)
    private fun pitch(theta: Double) = rx(theta)
    private fun sideTilt(beta: Double) = ry(beta)
    private fun rollRight(alpha: Double) = rz(-alpha)

    private fun pose(vararg parts: DoubleArray): DoubleArray {
        var r = doubleArrayOf(1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0)
        for (p in parts) r = mul(r, p)
        return r
    }

    /** Matrix -> Android rotation-vector values [x, y, z, w] (Shepperd's method). */
    private fun toRotationVector(r: DoubleArray): FloatArray {
        val tr = r[0] + r[4] + r[8]
        val w: Double; val x: Double; val y: Double; val z: Double
        if (tr > 0) {
            val s = sqrt(tr + 1.0) * 2
            w = 0.25 * s; x = (r[7] - r[5]) / s; y = (r[2] - r[6]) / s; z = (r[3] - r[1]) / s
        } else if (r[0] > r[4] && r[0] > r[8]) {
            val s = sqrt(1.0 + r[0] - r[4] - r[8]) * 2
            w = (r[7] - r[5]) / s; x = 0.25 * s; y = (r[1] + r[3]) / s; z = (r[2] + r[6]) / s
        } else if (r[4] > r[8]) {
            val s = sqrt(1.0 + r[4] - r[0] - r[8]) * 2
            w = (r[2] - r[6]) / s; x = (r[1] + r[3]) / s; y = 0.25 * s; z = (r[5] + r[7]) / s
        } else {
            val s = sqrt(1.0 + r[8] - r[0] - r[4]) * 2
            w = (r[3] - r[1]) / s; x = (r[2] + r[6]) / s; y = (r[5] + r[7]) / s; z = 0.25 * s
        }
        return floatArrayOf(x.toFloat(), y.toFloat(), z.toFloat(), w.toFloat())
    }

    private fun compute(r: DoubleArray, rotation: Int = HeadingMath.ROTATION_0) =
        HeadingMath.compute(r, rotation)

    private fun diff(a: Double, b: Double) = abs(HeadingMath.angleDiff(a, b))

    /** What the user actually sees: the needle's on-screen angle (clockwise from the top of the screen). */
    private fun needleOnScreen(o: HeadingMath.Orientation, bearing: Double) =
        HeadingMath.normalizeDegrees(o.screenRoll + bearing - o.heading)

    private val upY = 7 // index of "world up" component along the device Y axis

    // ---------------------------------------------------------------- basic conventions

    @Test
    fun lyingFlat_headingIsWhereTheTopEdgePoints() {
        for (psi in 0 until 360) {
            val o = compute(pose(yaw(psi.toDouble())))
            assertEquals("psi=$psi", 0.0, diff(o.heading, psi.toDouble()), 1e-9)
            assertEquals(0.0, o.tilt, 1e-9)
            assertEquals(0.0, o.screenRoll, 1e-9)
            assertEquals(1.0, o.quality, 1e-9)
        }
    }

    @Test
    fun raisingThePhone_headingNeverChanges_fromFlatThroughUprightToOverhead() {
        // Pure pitch from "top edge dipping 49°" past vertical to almost face-down overhead.
        for (psi in 0 until 360 step 5) {
            var theta = -49.0
            while (theta <= 178.0) {
                val o = compute(pose(yaw(psi.toDouble()), pitch(theta)))
                assertEquals("psi=$psi theta=$theta", 0.0, diff(o.heading, psi.toDouble()), 1e-7)
                assertEquals("roll psi=$psi theta=$theta", 0.0, o.screenRoll, 1e-7)
                theta += 0.25
            }
        }
    }

    @Test
    fun heldUpright_anyRollIncludingLandscapeAndUpsideDown_headingIsCameraDirection() {
        for (psi in 0 until 360 step 3) {
            var alpha = -180.0
            while (alpha <= 180.0) {
                val o = compute(pose(yaw(psi.toDouble()), pitch(90.0), rollRight(alpha)))
                assertEquals("psi=$psi alpha=$alpha", 0.0, diff(o.heading, psi.toDouble()), 1e-7)
                // The dial counter-rotates so that it stays level with the real horizon.
                assertEquals("roll psi=$psi alpha=$alpha", 0.0, diff(o.screenRoll, -alpha), 1e-7)
                assertEquals(90.0, o.tilt, 1e-7)
                alpha += 1.0
            }
        }
    }

    /**
     * Held up (or overhead) and rotated in its own plane by any amount - portrait, landscape, upside
     * down. Seen in the user's level frame (screen angle + roll), the needle must point at the target.
     */
    @Test
    fun heldUpOrOverhead_anyRoll_needleMatchesTheRealDirection() {
        val limits = mapOf(
            60.0 to 5.5, 70.0 to 2.0, 75.0 to 1.1, 80.0 to 0.5, 90.0 to 1e-6,
            100.0 to 1e-6, 120.0 to 1e-6, 150.0 to 1e-6, 170.0 to 1e-6,
        )
        for ((theta, limit) in limits) for (psi in 0 until 360 step 20) for (bearing in listOf(0.0, 77.0, 200.0)) {
            var alpha = -180.0
            while (alpha <= 180.0) {
                val o = compute(pose(yaw(psi.toDouble()), pitch(theta), rollRight(alpha)))
                val levelNeedle = needleOnScreen(o, bearing) + alpha
                val err = diff(levelNeedle, bearing - psi)
                assertTrue("theta=$theta psi=$psi a=$alpha err=$err", err <= limit)
                alpha += 2.0
            }
        }
    }

    @Test
    fun lyingFlat_sidewaysWobble_isHarmless() {
        for (psi in 0 until 360 step 10) {
            for (beta in -30..30) {
                val o = compute(pose(yaw(psi.toDouble()), sideTilt(beta.toDouble())))
                val err = diff(o.heading, psi.toDouble())
                val limit = when {
                    abs(beta) <= 10 -> 0.01
                    abs(beta) <= 20 -> 0.35
                    else -> 2.5
                }
                assertTrue("psi=$psi beta=$beta err=$err", err <= limit)
            }
        }
    }

    @Test
    fun typicalHandHold_pitched25_sideTilt10_isWithinOneDegree() {
        for (psi in 0 until 360 step 10) {
            val o = compute(pose(yaw(psi.toDouble()), pitch(25.0), sideTilt(10.0)))
            assertTrue(diff(o.heading, psi.toDouble()) < 1.0)
        }
    }

    @Test
    fun displayRotation_usesTheTopOfTheDisplayedContent() {
        val r = pose(yaw(40.0))
        assertEquals(40.0, compute(r, HeadingMath.ROTATION_0).heading, 1e-9)
        assertEquals(130.0, compute(r, HeadingMath.ROTATION_90).heading, 1e-9)
        assertEquals(220.0, compute(r, HeadingMath.ROTATION_180).heading, 1e-9)
        assertEquals(310.0, compute(r, HeadingMath.ROTATION_270).heading, 1e-9)
        // Held upright, the camera direction does not depend on how the content is rotated.
        val upright = pose(yaw(40.0), pitch(90.0))
        for (rot in 0..3) assertEquals(40.0, compute(upright, rot).heading, 1e-9)
    }

    // ---------------------------------------------------------------- sensor input paths

    @Test
    fun rotationVector_roundTripMatchesTheOrientation() {
        val rnd = Random(7)
        val out = DoubleArray(9)
        repeat(2000) {
            val r = pose(yaw(rnd.nextDouble() * 360), pitch(rnd.nextDouble() * 180 - 60), rollRight(rnd.nextDouble() * 360))
            val rv = toRotationVector(r)
            HeadingMath.rotationMatrixFromVector(rv, out)
            for (i in 0..8) assertEquals(r[i], out[i], 2e-6)
            // Android sometimes delivers only 3 components (w implied, always >= 0).
            val q = if (rv[3] < 0) FloatArray(4) { -rv[it] } else rv
            HeadingMath.rotationMatrixFromVector(floatArrayOf(q[0], q[1], q[2]), out)
            for (i in 0..8) assertEquals(r[i], out[i], 1e-3)
            // ...and some devices append a 5th value (heading accuracy) which must be ignored.
            HeadingMath.rotationMatrixFromVector(floatArrayOf(rv[0], rv[1], rv[2], rv[3], 0.3f), out)
            for (i in 0..8) assertEquals(r[i], out[i], 2e-6)
        }
    }

    @Test
    fun accelerometerPlusMagnetometer_reconstructsTheOrientation() {
        val rnd = Random(11)
        val out = DoubleArray(9)
        val bWorld = doubleArrayOf(0.0, 28.0, -38.0) // Israel: ~47 µT, inclination ~ -54°
        repeat(2000) {
            val r = pose(yaw(rnd.nextDouble() * 360), pitch(rnd.nextDouble() * 170 - 40), rollRight(rnd.nextDouble() * 360))
            // A sensor reading is the world vector expressed in device coordinates: d = Rᵀ·w.
            val g = FloatArray(3) { (r[6 + it] * 9.81).toFloat() }
            val m = FloatArray(3) { j -> (r[j] * bWorld[0] + r[3 + j] * bWorld[1] + r[6 + j] * bWorld[2]).toFloat() }
            assertTrue(HeadingMath.rotationMatrixFromAccelMag(g, m, out))
            for (i in 0..8) assertEquals(r[i], out[i], 1e-5)
        }
        assertFalse("free fall", HeadingMath.rotationMatrixFromAccelMag(floatArrayOf(0f, 0f, 0.1f), floatArrayOf(0f, 20f, -30f), out))
    }

    // ---------------------------------------------------------------- "never flips"

    /**
     * Realistic motions: start lying flat and raise the phone to upright and beyond, with the
     * imperfections of a real hand (side tilt, rotation in the screen plane), facing every direction.
     * Neither the heading nor the needle the user sees may ever jump.
     */
    @Test
    fun raisingThePhoneWithAnImperfectHand_isSmoothEverywhere() {
        var worstStep = 0.0
        for (psi in 0 until 360 step 15) for (beta in listOf(-15.0, -5.0, 0.0, 5.0, 15.0)) for (alpha in listOf(-20.0, -8.0, 0.0, 8.0, 20.0)) {
            var prev: HeadingMath.Orientation? = null
            var theta = -25.0
            while (theta <= 135.0) {
                val o = compute(pose(yaw(psi.toDouble()), pitch(theta), sideTilt(beta), rollRight(alpha)))
                assertTrue("quality psi=$psi b=$beta a=$alpha t=$theta q=${o.quality}", o.quality > 0.35)
                if (prev != null) {
                    val step = diff(prev.heading, o.heading)
                    val needleStep = diff(needleOnScreen(prev, 77.0), needleOnScreen(o, 77.0))
                    worstStep = max(worstStep, max(step, needleStep))
                    assertTrue("heading jump psi=$psi b=$beta a=$alpha t=$theta step=$step", step < 1.5)
                    assertTrue("needle jump psi=$psi b=$beta a=$alpha t=$theta step=$needleStep", needleStep < 1.5)
                }
                prev = o
                theta += 0.5
            }
        }
        println("raise sweep: worst step per 0.5° of motion = %.3f°".format(worstStep))
    }

    @Test
    fun rollingWhileUpright_fromPortraitToLandscapeToUpsideDown_needleStaysPut() {
        val bearing = 123.0
        for (psi in 0 until 360 step 10) for (theta in listOf(60.0, 75.0, 90.0, 105.0, 120.0)) {
            var prev: HeadingMath.Orientation? = null
            var alpha = -180.0
            while (alpha <= 180.0) {
                val o = compute(pose(yaw(psi.toDouble()), pitch(theta), rollRight(alpha)))
                if (prev != null) {
                    val headingStep = diff(prev.heading, o.heading)
                    // The needle rotates with the dial's horizon compensation, so compare it in the
                    // user's (level) frame: needle + rollRight should stay constant.
                    val levelNeedle = needleOnScreen(o, bearing) + alpha
                    val prevLevelNeedle = needleOnScreen(prev, bearing) + alpha - 1.0
                    assertTrue("heading jump psi=$psi t=$theta a=$alpha", headingStep < 2.0)
                    assertTrue("needle jump psi=$psi t=$theta a=$alpha", diff(levelNeedle, prevLevelNeedle) < 2.5)
                }
                prev = o
                alpha += 1.0
            }
        }
    }

    /**
     * Random orientations anywhere in the usable range (top edge not pointing more than ~17° below
     * the horizon, and not within 20° of lying face down), each nudged by a tiny random rotation:
     * the output must move by a comparable small amount. This is the formal "no flip anywhere" check.
     */
    @Test
    fun smallMotionsAnywhereInTheUsableRange_produceSmallChanges() {
        val rnd = Random(2024)
        var worstRatio = 0.0
        var minQuality = Double.MAX_VALUE
        var checked = 0
        val nudge = 0.25
        while (checked < 200_000) {
            // Uniformly random orientation (random unit quaternion -> matrix).
            val u1 = rnd.nextDouble(); val u2 = rnd.nextDouble(); val u3 = rnd.nextDouble()
            val qx = sqrt(1 - u1) * sin(2 * Math.PI * u2); val qy = sqrt(1 - u1) * cos(2 * Math.PI * u2)
            val qz = sqrt(u1) * sin(2 * Math.PI * u3); val qw = sqrt(u1) * cos(2 * Math.PI * u3)
            val r = DoubleArray(9)
            HeadingMath.rotationMatrixFromVector(floatArrayOf(qx.toFloat(), qy.toFloat(), qz.toFloat(), qw.toFloat()), r)
            if (r[upY] < -0.3 || r[8] < -0.94) continue
            val o1 = compute(r)
            val r2 = mul(axisAngle(rnd.nextGaussian(), rnd.nextGaussian(), rnd.nextGaussian(), nudge), r)
            val o2 = compute(r2)
            minQuality = minOf(minQuality, o1.quality)
            val ratio = max(diff(o1.heading, o2.heading), diff(needleOnScreen(o1, 0.0), needleOnScreen(o2, 0.0))) / nudge
            worstRatio = max(worstRatio, ratio)
            checked++
        }
        println("random nudges: worst output/input ratio = %.2f, min quality = %.3f".format(worstRatio, minQuality))
        assertTrue("min quality $minQuality", minQuality > 0.3)
        assertTrue("worst ratio $worstRatio", worstRatio < 6.5)
    }

    @Test
    fun qualityReportsTheSingularOrientations() {
        // Upside down and tilted back ~40° from vertical: "forward" is undefined there...
        var worst = Double.MAX_VALUE
        var t = 30.0
        while (t <= 70.0) {
            worst = minOf(worst, compute(pose(yaw(0.0), pitch(90.0), rollRight(180.0), pitch(t))).quality)
            t += 0.1
        }
        assertTrue("min quality $worst", worst < 0.02)
        // ...and lying exactly face down.
        assertEquals(0.0, compute(pose(yaw(0.0), pitch(180.0))).quality, 1e-6)
        // Even across the upside-down singularity the picture on screen does not flip: heading and
        // screen roll both turn by 180° there, which cancels out in the needle.
        val before = compute(pose(yaw(10.0), pitch(90.0), rollRight(180.0), pitch(35.0)))
        val after = compute(pose(yaw(10.0), pitch(90.0), rollRight(180.0), pitch(45.0)))
        assertEquals(0.0, diff(needleOnScreen(before, 50.0), needleOnScreen(after, 50.0)), 1e-6)
    }

    // ---------------------------------------------------------------- the old implementation

    /**
     * The previous MainActivity: azimuth of the top edge while flat, and for "upright" a remap with
     * (AXIS_X, AXIS_MINUS_Z), blended between 50° and 65° of pitch. The remap actually makes the
     * new Y axis the screen normal (+Z, pointing at the user's face), so once the phone was raised
     * the needle pointed 180° away from the target. These tests pin that down with a verbatim port
     * of the AOSP framework code.
     */
    @Test
    fun oldImplementation_flippedTheNeedleBy180WhenThePhoneWasRaised() {
        for (psi in 0 until 360 step 30) {
            val flat = oldHeading(pose(yaw(psi.toDouble()), pitch(20.0)))
            val raised = oldHeading(pose(yaw(psi.toDouble()), pitch(80.0)))
            assertEquals(0.0, diff(flat, psi.toDouble()), 1e-4)
            assertEquals("old upright heading points behind the user", 180.0, diff(raised, psi.toDouble()), 1e-3)
            // The new formula agrees with the old one when flat and is correct when raised.
            assertEquals(0.0, diff(compute(pose(yaw(psi.toDouble()), pitch(20.0))).heading, psi.toDouble()), 1e-6)
            assertEquals(0.0, diff(compute(pose(yaw(psi.toDouble()), pitch(80.0))).heading, psi.toDouble()), 1e-6)
        }
    }

    @Test
    fun aospRemap_withAxisXAndAxisZ_isTheCameraDirection_asDocumented() {
        // Android docs: remapCoordinateSystem(inR, AXIS_X, AXIS_Z, outR) for an AR app looking through the camera.
        for (psi in 0 until 360 step 30) {
            val r = pose(yaw(psi.toDouble()), pitch(80.0))
            val camera = aospAzimuthDeg(aospRemap(r, AXIS_X, AXIS_Z))
            val screen = aospAzimuthDeg(aospRemap(r, AXIS_X, AXIS_MINUS_Z))
            assertEquals(0.0, diff(camera, psi.toDouble()), 1e-4)
            assertEquals(180.0, diff(screen, psi.toDouble()), 1e-4)
        }
    }

    private fun oldHeading(r: DoubleArray): Double {
        val pitchDeg = Math.toDegrees(asin(-r[7]))
        val flatHeading = HeadingMath.normalizeDegrees(aospAzimuthDeg(r))
        val verticalHeading = HeadingMath.normalizeDegrees(aospAzimuthDeg(aospRemap(r, AXIS_X, AXIS_MINUS_Z)))
        val absPitch = abs(pitchDeg)
        return when {
            absPitch <= 50 -> flatHeading
            absPitch >= 65 -> verticalHeading
            else -> HeadingMath.normalizeDegrees(flatHeading + HeadingMath.angleDiff(flatHeading, verticalHeading) * (absPitch - 50) / 15)
        }
    }

    private fun aospAzimuthDeg(r: DoubleArray) = Math.toDegrees(atan2(r[1], r[4]))

    private val AXIS_X = 1
    private val AXIS_Z = 3
    private val AXIS_MINUS_Z = AXIS_Z or 0x80

    /** Verbatim port of SensorManager.remapCoordinateSystemImpl (3x3 case). */
    private fun aospRemap(inR: DoubleArray, xAxis: Int, yAxis: Int): DoubleArray {
        val outR = DoubleArray(9)
        var zAxis = xAxis xor yAxis
        val x = (xAxis and 0x3) - 1
        val y = (yAxis and 0x3) - 1
        val z = (zAxis and 0x3) - 1
        val axisY = (z + 1) % 3
        val axisZ = (z + 2) % 3
        if (((x xor axisY) or (y xor axisZ)) != 0) zAxis = zAxis xor 0x80
        val sx = xAxis >= 0x80
        val sy = yAxis >= 0x80
        val sz = zAxis >= 0x80
        for (j in 0..2) {
            val offset = j * 3
            for (i in 0..2) {
                if (x == i) outR[offset + i] = if (sx) -inR[offset + 0] else inR[offset + 0]
                if (y == i) outR[offset + i] = if (sy) -inR[offset + 1] else inR[offset + 1]
                if (z == i) outR[offset + i] = if (sz) -inR[offset + 2] else inR[offset + 2]
            }
        }
        return outR
    }
}
