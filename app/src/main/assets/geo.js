/*
 * Pure helpers for the compass page: geodesy, angle math, formatting and smoothing.
 * No DOM access, so the same file runs in the WebView and in Node tests.
 */
(function (root) {
  'use strict';

  var EARTH_RADIUS_KM = 6371.0088;

  function toRad(d) { return d * Math.PI / 180; }
  function toDeg(r) { return r * 180 / Math.PI; }

  /** Wraps an angle into [0, 360). */
  function norm360(d) {
    d = d % 360;
    return d < 0 ? d + 360 : d;
  }

  /** Signed shortest rotation from `from` to `to`, in (-180, 180]. */
  function diff180(from, to) {
    var d = (to - from) % 360;
    if (d <= -180) d += 360;
    if (d > 180) d -= 360;
    return d;
  }

  /** Initial great-circle bearing from point 1 to point 2, degrees clockwise from true north. */
  function bearing(lat1, lng1, lat2, lng2) {
    var p1 = toRad(lat1), p2 = toRad(lat2), dl = toRad(lng2 - lng1);
    var y = Math.sin(dl) * Math.cos(p2);
    var x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
    return norm360(toDeg(Math.atan2(y, x)));
  }

  /** Great-circle (haversine) distance in kilometres. */
  function distanceKm(lat1, lng1, lat2, lng2) {
    var p1 = toRad(lat1), p2 = toRad(lat2);
    var dp = toRad(lat2 - lat1), dl = toRad(lng2 - lng1);
    var a = Math.sin(dp / 2) * Math.sin(dp / 2) +
      Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) * Math.sin(dl / 2);
    return EARTH_RADIUS_KM * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  var CARDINALS = ['צפון', 'צפון־מזרח', 'מזרח', 'דרום־מזרח', 'דרום', 'דרום־מערב', 'מערב', 'צפון־מערב'];

  /** Hebrew name of the nearest of the 8 principal directions. */
  function cardinalName(deg) {
    return CARDINALS[Math.round(norm360(deg) / 45) % 8];
  }

  function groupThousands(n) {
    var s = String(Math.round(n));
    return s.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }

  /** Distance for display: { value: '54.2', unit: 'ק״מ' }. */
  function formatDistance(km) {
    if (!(km >= 0)) return { value: '—', unit: '' };
    if (km < 1) {
      var m = km * 1000;
      m = m >= 100 ? Math.round(m / 10) * 10 : Math.round(m);
      return { value: String(m), unit: 'מ׳' };
    }
    if (km < 100) return { value: km.toFixed(1), unit: 'ק״מ' };
    return { value: groupThousands(km), unit: 'ק״מ' };
  }

  /**
   * Wraps a left-to-right run (numbers with ±, °, decimal points) in Unicode isolates so that it
   * keeps its order inside Hebrew text: "20°" instead of "°20", "±8" instead of "8±".
   */
  function ltr(s) { return '\u2066' + s + '\u2069'; }

  /** Location accuracy for display, e.g. '±12 מ׳' or '±2.5 ק״מ'. */
  function formatAccuracy(meters) {
    if (!(meters >= 0)) return '';
    if (meters < 1000) return ltr('±' + Math.max(1, Math.round(meters))) + ' מ׳';
    return ltr('±' + (meters / 1000).toFixed(meters < 10000 ? 1 : 0)) + ' ק״מ';
  }

  function clamp(x, lo, hi) { return x < lo ? lo : x > hi ? hi : x; }

  /**
   * "On target" thresholds (degrees off the exact direction). The screen turns green when the
   * deviation drops below `enter` and stays green until it exceeds `exit`; the gap keeps a shaking
   * hand from flickering the state. The defaults are the recommended values.
   */
  var THRESHOLDS = { enter: 4, exit: 6.5, minEnter: 1, maxEnter: 10, maxExit: 15, step: 0.5, gap: 0.5 };

  /** Valid thresholds from any (possibly stored, possibly corrupt) pair: in range, on the 0.5° grid, exit > enter. */
  function sanitizeThresholds(enter, exit) {
    var T = THRESHOLDS;
    function ok(v) { return typeof v === 'number' && isFinite(v); }
    function snap(v) { return Math.round(v / T.step) * T.step; }
    var e = ok(enter) ? snap(clamp(enter, T.minEnter, T.maxEnter)) : T.enter;
    var x = ok(exit) ? snap(clamp(exit, T.minEnter + T.gap, T.maxExit)) : T.exit;
    if (x < e + T.gap) x = Math.min(T.maxExit, e + T.gap);
    return { enter: e, exit: x };
  }

  /** Degrees for display inside Hebrew text: '4°', '6.5°'. */
  function formatDeg(v) {
    return ltr(String(Math.round(v * 10) / 10) + '°');
  }

  function smoothstep(edge0, edge1, x) {
    var t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
    return t * t * (3 - 2 * t);
  }

  /**
   * Adaptive low-pass filter ("1€ filter", Casiez et al. 2012): heavy smoothing while the value is
   * steady (no jitter at rest) and almost no lag while it moves fast. Works on unwrapped angles.
   * The speed is estimated from the sensor samples (`sample`), the smoothing is applied per
   * rendered frame (`step`), so the result is smooth at any display refresh rate.
   */
  function OneEuro(minCutoff, beta, dCutoff) {
    this.minCutoff = minCutoff;
    this.beta = beta;
    this.dCutoff = dCutoff;
    this.reset();
  }
  OneEuro.alpha = function (dt, cutoff) {
    var tau = 1 / (2 * Math.PI * cutoff);
    return 1 / (1 + tau / dt);
  };
  OneEuro.prototype.reset = function () {
    this.raw = null;
    this.rawTime = 0;
    this.speed = 0;
    this.value = null;
  };
  /** Feed a raw sample taken at time `t` (seconds). */
  OneEuro.prototype.sample = function (x, t) {
    if (this.raw !== null) {
      var dt = t - this.rawTime;
      if (dt > 0.0005) {
        var v = (x - this.raw) / dt;
        var a = OneEuro.alpha(Math.min(dt, 0.25), this.dCutoff);
        this.speed += a * (v - this.speed);
      }
    }
    this.raw = x;
    this.rawTime = t;
    if (this.value === null) this.value = x;
  };
  /** Advance the filtered value by `dt` seconds towards the latest sample and return it. */
  OneEuro.prototype.step = function (dt) {
    if (this.raw === null) return null;
    var cutoff = this.minCutoff + this.beta * Math.abs(this.speed);
    var a = OneEuro.alpha(clamp(dt, 0.001, 0.1), cutoff);
    this.value += a * (this.raw - this.value);
    return this.value;
  };
  /** Jump straight to the latest sample (no animation). */
  OneEuro.prototype.snap = function () {
    if (this.raw !== null) this.value = this.raw;
  };

  var api = {
    toRad: toRad,
    toDeg: toDeg,
    norm360: norm360,
    diff180: diff180,
    bearing: bearing,
    distanceKm: distanceKm,
    cardinalName: cardinalName,
    formatDistance: formatDistance,
    formatAccuracy: formatAccuracy,
    groupThousands: groupThousands,
    ltr: ltr,
    THRESHOLDS: THRESHOLDS,
    sanitizeThresholds: sanitizeThresholds,
    formatDeg: formatDeg,
    clamp: clamp,
    smoothstep: smoothstep,
    OneEuro: OneEuro
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    root.KCGeo = api;
  }
})(this);
