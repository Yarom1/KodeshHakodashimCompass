package com.yarom.kodeshcompass

import android.content.Context
import android.os.Build
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager

/** Short, distinctive vibrations so the direction can be found without staring at the screen. */
class Haptics(context: Context) {

    private val vibrator: Vibrator? =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            (context.getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as? VibratorManager)?.defaultVibrator
        } else {
            @Suppress("DEPRECATION")
            context.getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator
        }

    fun play(kind: String) {
        val v = vibrator ?: return
        if (!v.hasVibrator()) return
        try {
            when (kind) {
                // "Found it": a soft tap followed by a firm one.
                "target" -> waveform(v, longArrayOf(0, 26, 70, 44), intArrayOf(0, 140, 0, 255))
                // UI feedback for buttons and toggles.
                else -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    v.vibrate(VibrationEffect.createPredefined(VibrationEffect.EFFECT_TICK))
                } else {
                    waveform(v, longArrayOf(0, 12), intArrayOf(0, 120))
                }
            }
        } catch (e: SecurityException) {
            // Vibration permission missing or restricted by the device policy – feedback is optional.
        }
    }

    private fun waveform(v: Vibrator, timings: LongArray, amplitudes: IntArray) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            v.vibrate(VibrationEffect.createWaveform(timings, amplitudes, -1))
        } else {
            @Suppress("DEPRECATION")
            v.vibrate(timings, -1)
        }
    }
}
