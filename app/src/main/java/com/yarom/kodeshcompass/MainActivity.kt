package com.yarom.kodeshcompass

import android.Manifest
import android.annotation.SuppressLint
import android.content.ActivityNotFoundException
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ApplicationInfo
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.hardware.GeomagneticField
import android.location.Location
import android.location.LocationManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.provider.Settings
import android.view.Surface
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.WebSettingsCompat
import androidx.webkit.WebViewAssetLoader
import androidx.webkit.WebViewFeature
import org.json.JSONObject
import java.util.Locale
import kotlin.math.roundToInt

/**
 * Hosts the compass UI (HTML/CSS/JS in assets/) in a full-screen WebView and feeds it with
 * orientation, location and device state. All sensor math happens here in native code
 * (see [HeadingMath]); the page only smooths and draws.
 *
 * Appearance: the user picks dark, light or "system" in the page; the choice is stored here so the
 * window background and the system bar icons match from the very first frame, and "system" follows
 * the phone's dark mode live (uiMode is handled in onConfigurationChanged, without a restart).
 *
 * Native -> page calls (all on the global `KC` object defined by compass.js):
 *   KC.o(heading, tilt, screenRoll, quality)   ~50 times per second
 *   KC.sensor({...})  KC.loc({...})  KC.app({...})  KC.insets(t, r, b, l)  KC.visible(bool)  KC.back()
 * Page -> native calls go through the `Android` object ([Bridge]).
 */
class MainActivity : ComponentActivity(), OrientationTracker.Listener, LocationTracker.Listener {

    private lateinit var webView: WebView
    private lateinit var orientation: OrientationTracker
    private lateinit var location: LocationTracker
    private lateinit var haptics: Haptics

    private var pageReady = false
    private var lastOrientationPushNanos = 0L
    private var insets = FloatArray(4)
    private var permissionRequestStartedAt = 0L
    private var receiverRegistered = false
    private val prefs by lazy { getSharedPreferences("compass", MODE_PRIVATE) }

    private val versionName: String by lazy {
        try {
            @Suppress("DEPRECATION")
            packageManager.getPackageInfo(packageName, 0).versionName ?: ""
        } catch (e: Exception) {
            ""
        }
    }

    private val backCallback = object : OnBackPressedCallback(false) {
        override fun handleOnBackPressed() = js("KC.back()")
    }

    private val permissionRequest =
        registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { _ ->
            prefs.edit().putBoolean(PREF_ASKED_LOCATION, true).apply()
            if (location.hasAnyPermission()) {
                location.start()
            } else if (SystemClock.elapsedRealtime() - permissionRequestStartedAt < 400 && !canAskAgain()) {
                // The system answered instantly without showing a dialog: the permission is blocked
                // ("don't ask again"), so the only way forward is the app's settings screen.
                openAppSettings()
            }
            pushAppState()
        }

    private val providersReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) = onLocationProvidersChanged()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        applySystemBars()
        super.onCreate(savedInstanceState)
        window.setBackgroundDrawable(ColorDrawable(themeBackground()))
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)

        haptics = Haptics(this)
        orientation = OrientationTracker(this, ::displayRotation, this)
        location = LocationTracker(this, this)

        webView = createWebView()
        setContentView(webView)
        onBackPressedDispatcher.addCallback(this, backCallback)
        webView.loadUrl(START_URL)
    }

    override fun onResume() {
        super.onResume()
        webView.onResume()
        orientation.start()
        if (location.hasAnyPermission()) location.start()
        if (!receiverRegistered) {
            ContextCompat.registerReceiver(
                this, providersReceiver, IntentFilter(LocationManager.PROVIDERS_CHANGED_ACTION),
                ContextCompat.RECEIVER_NOT_EXPORTED,
            )
            receiverRegistered = true
        }
        pushAppState()
        js("KC.visible(true)")
    }

    override fun onPause() {
        js("KC.visible(false)")
        orientation.stop()
        location.stop()
        if (receiverRegistered) {
            unregisterReceiver(providersReceiver)
            receiverRegistered = false
        }
        webView.onPause()
        super.onPause()
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        // The phone switched between dark and light mode: follow it when the choice is "system".
        applyTheme()
        pushAppState()
    }

    override fun onDestroy() {
        pageReady = false
        (webView.parent as? ViewGroup)?.removeView(webView)
        webView.destroy()
        super.onDestroy()
    }

    // ------------------------------------------------------------------ WebView

    @SuppressLint("SetJavaScriptEnabled")
    private fun createWebView(): WebView {
        if (applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE != 0) {
            WebView.setWebContentsDebuggingEnabled(true)
        }
        // Serve assets from a real https origin: fonts, localStorage and module rules all behave
        // exactly as in a browser, and nothing is ever fetched from the network.
        val assetLoader = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()

        return WebView(this).apply {
            setBackgroundColor(themeBackground())
            overScrollMode = View.OVER_SCROLL_NEVER
            isVerticalScrollBarEnabled = false
            isHorizontalScrollBarEnabled = false
            isLongClickable = false
            setOnLongClickListener { true }
            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                allowFileAccess = false
                allowContentAccess = false
                setGeolocationEnabled(false)
                setSupportZoom(false)
                builtInZoomControls = false
                displayZoomControls = false
                // The page applies the system font size itself (KC.app fontScale -> CSS --tz), so the
                // layout scales text without overflowing; WebView's own text zoom would double it.
                textZoom = 100
            }
            // The page draws both themes itself; never let WebView darken it on its own.
            if (WebViewFeature.isFeatureSupported(WebViewFeature.ALGORITHMIC_DARKENING)) {
                WebSettingsCompat.setAlgorithmicDarkeningAllowed(settings, false)
            }
            webViewClient = object : WebViewClient() {
                override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
                    assetLoader.shouldInterceptRequest(request.url)

                // The app is a single local page; never navigate anywhere else.
                override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = true

                override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                    // The renderer crashed or was killed to free memory: rebuild instead of crashing.
                    pageReady = false
                    recreate()
                    return true
                }
            }
            addJavascriptInterface(Bridge(), "Android")
            ViewCompat.setOnApplyWindowInsetsListener(this) { _, windowInsets ->
                val bars = windowInsets.getInsets(
                    WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout(),
                )
                val d = resources.displayMetrics.density
                insets = floatArrayOf(bars.top / d, bars.right / d, bars.bottom / d, bars.left / d)
                pushInsets()
                WindowInsetsCompat.CONSUMED
            }
        }
    }

    private fun js(script: String) {
        if (pageReady && !isFinishing) webView.evaluateJavascript("window.KC&&$script", null)
    }

    /** Calls from the page. They arrive on a background thread, so hop to the main thread. */
    private inner class Bridge {
        @JavascriptInterface
        fun ready() = runOnUiThread {
            pageReady = true
            pushInsets()
            pushAppState()
            onSensorStatus(orientation.currentStatus())
            location.best?.let(::pushLocation)
        }

        @JavascriptInterface
        fun requestLocation() = runOnUiThread { requestLocationAccess() }

        @JavascriptInterface
        fun openAppSettings() = runOnUiThread { this@MainActivity.openAppSettings() }

        @JavascriptInterface
        fun openLocationSettings() = runOnUiThread {
            openSettings(Intent(Settings.ACTION_LOCATION_SOURCE_SETTINGS))
        }

        @JavascriptInterface
        fun vibrate(kind: String) = runOnUiThread { haptics.play(kind) }

        @JavascriptInterface
        fun setBackEnabled(enabled: Boolean) = runOnUiThread { backCallback.isEnabled = enabled }

        @JavascriptInterface
        fun version(): String = versionName

        /** Read synchronously by the page before its first paint. */
        @JavascriptInterface
        fun isDarkTheme(): Boolean = isDark()

        @JavascriptInterface
        fun setThemeMode(mode: String) = runOnUiThread {
            if (mode in THEME_MODES && mode != themeMode) {
                prefs.edit().putString(PREF_THEME, mode).apply()
                applyTheme()
            }
            pushAppState()
        }
    }

    // ------------------------------------------------------------------ appearance

    private val themeMode: String
        get() = prefs.getString(PREF_THEME, THEME_SYSTEM)?.takeIf { it in THEME_MODES } ?: THEME_SYSTEM

    private fun systemIsDark() =
        (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES

    private fun isDark() = when (themeMode) {
        THEME_DARK -> true
        THEME_LIGHT -> false
        else -> systemIsDark()
    }

    private fun themeBackground() = if (isDark()) BACKGROUND_DARK else BACKGROUND_LIGHT

    /** Transparent system bars with light icons on the dark theme and dark icons on the light one. */
    private fun applySystemBars() {
        if (isDark()) {
            enableEdgeToEdge(
                statusBarStyle = SystemBarStyle.dark(Color.TRANSPARENT),
                navigationBarStyle = SystemBarStyle.dark(Color.TRANSPARENT),
            )
        } else {
            enableEdgeToEdge(
                statusBarStyle = SystemBarStyle.light(Color.TRANSPARENT, Color.TRANSPARENT),
                // Android 7 cannot draw dark navigation icons: keep its white icons on a dim scrim.
                navigationBarStyle = SystemBarStyle.light(Color.TRANSPARENT, NAV_SCRIM_LEGACY),
            )
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) window.isNavigationBarContrastEnforced = false
    }

    private fun applyTheme() {
        applySystemBars()
        val background = themeBackground()
        window.setBackgroundDrawable(ColorDrawable(background))
        if (::webView.isInitialized) webView.setBackgroundColor(background)
    }

    // ------------------------------------------------------------------ permissions & settings

    private fun canAskAgain() =
        shouldShowRequestPermissionRationale(Manifest.permission.ACCESS_FINE_LOCATION) ||
            shouldShowRequestPermissionRationale(Manifest.permission.ACCESS_COARSE_LOCATION)

    private fun permissionState(): String = when {
        location.hasAnyPermission() -> "granted"
        !prefs.getBoolean(PREF_ASKED_LOCATION, false) -> "prompt"
        canAskAgain() -> "denied"
        else -> "blocked"
    }

    private fun requestLocationAccess() {
        if (location.hasPrecisePermission()) return
        permissionRequestStartedAt = SystemClock.elapsedRealtime()
        // Asking for both lets Android 12+ users choose "approximate"; asking again while only
        // approximate is granted shows the system's "use precise location" upgrade dialog.
        permissionRequest.launch(
            arrayOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION),
        )
    }

    private fun openAppSettings() {
        openSettings(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", packageName, null)))
    }

    private fun openSettings(intent: Intent) {
        try {
            startActivity(intent)
        } catch (e: ActivityNotFoundException) {
            try {
                startActivity(Intent(Settings.ACTION_SETTINGS))
            } catch (ignored: ActivityNotFoundException) {
            }
        }
    }

    // ------------------------------------------------------------------ sensor & location callbacks

    override fun onOrientation(heading: Double, orientation: HeadingMath.Orientation) {
        val now = SystemClock.elapsedRealtimeNanos()
        if (now - lastOrientationPushNanos < MIN_PUSH_INTERVAL_NANOS) return
        lastOrientationPushNanos = now
        js(
            String.format(
                Locale.ROOT, "KC.o(%.2f,%.2f,%.2f,%.3f)",
                heading, orientation.tilt, orientation.screenRoll, orientation.quality,
            ),
        )
    }

    override fun onSensorStatus(status: OrientationTracker.Status) {
        val json = JSONObject()
            .put("mode", status.mode.id)
            .put("magAccuracy", status.magnetometerAccuracy)
            .put("field", round1(status.fieldStrength))
            .put("headingAccuracy", round1(status.headingAccuracy))
            .put("declination", round1(status.declination))
            .put("trueNorth", status.trueNorth)
        js("KC.sensor($json)")
    }

    override fun onLocation(location: Location) {
        val altitude = if (location.hasAltitude()) location.altitude.toFloat() else 0f
        val declination = GeomagneticField(
            location.latitude.toFloat(), location.longitude.toFloat(), altitude, System.currentTimeMillis(),
        ).declination
        orientation.setDeclination(declination.toDouble())
        pushLocation(location)
    }

    override fun onLocationProvidersChanged() {
        if (location.hasAnyPermission()) {
            location.stop()
            location.start()
        }
        pushAppState()
    }

    private fun pushLocation(l: Location) {
        val json = JSONObject()
            .put("lat", l.latitude)
            .put("lng", l.longitude)
            .put("accuracy", if (l.hasAccuracy()) round1(l.accuracy.toDouble()) else -1.0)
            .put("age", location.ageMillis(l))
            .put("provider", l.provider ?: "")
            .put("precise", location.hasPrecisePermission())
        js("KC.loc($json)")
    }

    private fun pushAppState() {
        if (!::location.isInitialized) return
        val json = JSONObject()
            .put("permission", permissionState())
            .put("precise", location.hasPrecisePermission())
            .put("locationEnabled", location.isLocationEnabled())
            .put("sensor", orientation.mode.id)
            .put("version", versionName)
            .put("fontScale", resources.configuration.fontScale.toDouble())
            .put("themeMode", themeMode)
            .put("systemDark", systemIsDark())
            .put("dark", isDark())
        js("KC.app($json)")
    }

    private fun pushInsets() {
        js(String.format(Locale.ROOT, "KC.insets(%.1f,%.1f,%.1f,%.1f)", insets[0], insets[1], insets[2], insets[3]))
    }

    private fun displayRotation(): Int {
        val rotation = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            display?.rotation
        } else {
            @Suppress("DEPRECATION")
            windowManager.defaultDisplay.rotation
        }
        return rotation ?: Surface.ROTATION_0
    }

    private fun round1(v: Double) = (v * 10).roundToInt() / 10.0

    private companion object {
        const val START_URL = "https://appassets.androidplatform.net/assets/index.html"
        const val PREF_ASKED_LOCATION = "askedLocation"
        const val MIN_PUSH_INTERVAL_NANOS = 15_000_000L
        const val PREF_THEME = "themeMode"
        const val THEME_DARK = "dark"
        const val THEME_LIGHT = "light"
        const val THEME_SYSTEM = "system"
        val THEME_MODES = setOf(THEME_DARK, THEME_LIGHT, THEME_SYSTEM)
        val BACKGROUND_DARK = Color.rgb(5, 7, 13)
        val BACKGROUND_LIGHT = Color.rgb(239, 231, 216)
        val NAV_SCRIM_LEGACY = Color.argb(0x80, 0x1b, 0x1b, 0x1b)
    }
}
