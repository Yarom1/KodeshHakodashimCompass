/*
 * Compass page logic. The native side (MainActivity) does all sensor math and calls the global
 * `KC` object; this file smooths those values, draws the dial at display rate and manages the UI.
 */
(function () {
  'use strict';

  var G = window.KCGeo;

  // Even HaShtiya (the Foundation Stone), Temple Mount.
  var TARGET_LAT = 31.7779;
  var TARGET_LNG = 35.2354;

  var MAX_TILT_VIS = 55;    // how far the dial tilts back in 3-D when the phone is held up
  var Q_FREEZE = 0.12;      // heading quality below which the phone is held in a meaningless way
  var Q_RESUME = 0.2;
  var R_TARGET = 0.445;     // radii as a fraction of the compass size
  var R_CARDINAL = 0.218;

  // ------------------------------------------------------------------ DOM
  function $(id) { return document.getElementById(id); }
  var el = {
    root: document.documentElement,
    app: $('app'), stageWrap: $('stageWrap'), stage: $('stage'), gimbal: $('gimbal'), face: $('face'),
    faceSvg: $('faceSvg'), needle: $('needle'), target: $('target'), beam: $('beam'), glow: $('glow'),
    arc: $('arc'), arcLine: $('arcLine'), arcGlow: $('arcGlow'),
    flash: $('flash'), sky: $('sky'),
    guideMain: $('guideMain'), guideText: $('guideText'), guideIcon: $('guideIcon'), guideSub: $('guideSub'),
    gpsChip: $('gpsChip'), gpsText: $('gpsText'),
    stats: $('stats'), statDistance: $('statDistance'), statDistanceUnit: $('statDistanceUnit'),
    statBearing: $('statBearing'), statBearingName: $('statBearingName'),
    statHeading: $('statHeading'), statHeadingName: $('statHeadingName'),
    notice: $('notice'), noticeIcon: $('noticeIcon'), noticeTitle: $('noticeTitle'), noticeText: $('noticeText'),
    noticeBtn: $('noticeBtn'),
    banner: $('banner'), bannerIcon: $('bannerIcon'), bannerTitle: $('bannerTitle'), bannerText: $('bannerText'),
    bannerClose: $('bannerClose'), bannerAction: $('bannerAction'),
    hint: $('hint'), hintIcon: $('hintIcon'), hintText: $('hintText'),
    diag: $('diag'), announcer: $('announcer'),
    sheet: $('sheet'), sheetBackdrop: $('sheetBackdrop'), sheetClose: $('sheetClose'), menuBtn: $('menuBtn'),
    optHaptics: $('optHaptics'), optDiag: $('optDiag'), appVersion: $('appVersion'),
    enterMinus: $('enterMinus'), enterPlus: $('enterPlus'), enterValue: $('enterValue'), enterRec: $('enterRec'),
    exitMinus: $('exitMinus'), exitPlus: $('exitPlus'), exitValue: $('exitValue'), exitRec: $('exitRec'),
    enterRecValue: $('enterRecValue'), exitRecValue: $('exitRecValue'), thresholdReset: $('thresholdReset'),
    mapView: $('mapView'), mapCanvas: $('mapCanvas'), mapBeam: $('mapBeam'), mapMe: $('mapMe'), mapBadge: $('mapBadge'),
    mapBadgeLabel: $('mapBadgeLabel'), mapNorth: $('mapNorth'), mapNeedle: $('mapNeedle'), mapModePill: $('mapModePill'),
    mapModeIcon: $('mapModeIcon'), mapModeText: $('mapModeText'), mapZoomIn: $('mapZoomIn'), mapZoomOut: $('mapZoomOut'),
    mapOffline: $('mapOffline'), mapError: $('mapError')
  };
  var cardinals = [].slice.call(document.querySelectorAll('.cardinal')).map(function (node) {
    return { node: node, angle: parseFloat(node.getAttribute('data-angle')) };
  });

  function setIcon(svgEl, id) {
    var use = svgEl.querySelector('use');
    if (use && use.getAttribute('href') !== '#' + id) use.setAttribute('href', '#' + id);
  }
  function setText(node, text) {
    if (node.textContent !== text) node.textContent = text;
  }

  // ------------------------------------------------------------------ settings (per-device conveniences)
  // "On target" thresholds start at the recommended values (G.THRESHOLDS) until the user changes them.
  var settings = { haptics: true, diag: false, enterDeg: G.THRESHOLDS.enter, exitDeg: G.THRESHOLDS.exit,
    view: 'compass', mapNorthUp: false };
  try {
    var saved = JSON.parse(window.localStorage.getItem('kc.settings') || '{}');
    if (typeof saved.haptics === 'boolean') settings.haptics = saved.haptics;
    if (typeof saved.diag === 'boolean') settings.diag = saved.diag;
    if (saved.view === 'map' || saved.view === 'combined') settings.view = saved.view;
    if (typeof saved.mapNorthUp === 'boolean') settings.mapNorthUp = saved.mapNorthUp;
    var th = G.sanitizeThresholds(saved.enterDeg, saved.exitDeg);
    settings.enterDeg = th.enter;
    settings.exitDeg = th.exit;
  } catch (e) { /* storage unavailable: defaults */ }
  function saveSettings() {
    try { window.localStorage.setItem('kc.settings', JSON.stringify(settings)); } catch (e) { /* ignore */ }
  }

  // ------------------------------------------------------------------ native bridge
  var Native = window.Android || null;
  function callNative(method, arg) {
    try {
      if (Native && typeof Native[method] === 'function') {
        return arg === undefined ? Native[method]() : Native[method](arg);
      }
    } catch (e) { /* bridge unavailable */ }
    return null;
  }

  // ------------------------------------------------------------------ state
  var state = {
    app: { permission: Native ? 'unknown' : 'granted', precise: true, locationEnabled: true, sensor: 'rv', version: '' },
    sensor: { mode: 'rv', magAccuracy: -1, field: -1, headingAccuracy: -1, declination: 0, trueNorth: false },
    loc: null,
    target: null,       // { bearing, distanceKm }
    raw: null,          // last native sample { h, tilt, roll, q }
    hUnwrapped: 0,
    rollUnwrapped: 0,
    frozen: false,
    onTarget: false,
    arrived: false,
    lastHaptic: 0,
    visible: true,
    size: 320,
    banner: null,
    bannerSince: { calibrate: 0, interference: 0, approx: 0 },
    bannerDismissedAt: {},
    startedAt: Date.now(),
    shown: { h: null, tilt: 0, roll: 0, rel: null, vis: 0 },
    frames: 0,
    fps: 0
  };

  // Heading: smooth at rest, near-instant while turning. Tilt/roll: slightly calmer.
  var fHeading = new G.OneEuro(0.9, 0.045, 2.0);
  var fTilt = new G.OneEuro(1.4, 0.02, 2.0);
  var fRoll = new G.OneEuro(1.2, 0.03, 2.0);
  var bearingShown = null;

  // ------------------------------------------------------------------ native -> page
  function onOrientation(h, tilt, roll, q) {
    var t = performance.now() / 1000;
    var first = state.raw === null;
    if (first) {
      state.hUnwrapped = h;
      state.rollUnwrapped = roll;
    } else {
      state.hUnwrapped += G.diff180(state.raw.h, h);
      state.rollUnwrapped += G.diff180(state.raw.roll, roll);
    }
    state.raw = { h: h, tilt: tilt, roll: roll, q: q };

    // In a meaningless hold (see HeadingMath) the needle waits instead of spinning around.
    var resumed = false;
    if (state.frozen) {
      if (q >= Q_RESUME) { state.frozen = false; resumed = true; }
    } else if (q < Q_FREEZE && !first) {
      state.frozen = true;
    }
    if (!state.frozen) {
      fHeading.sample(state.hUnwrapped, t);
      fRoll.sample(state.rollUnwrapped, t);
      if (resumed) { fHeading.snap(); fRoll.snap(); }
    }
    fTilt.sample(tilt, t);
    if (first) {
      fHeading.snap(); fRoll.snap(); fTilt.snap();
      refreshGuide();
    }
  }

  var bannerTimer = 0;
  function onSensor(s) {
    state.sensor = s;
    evaluateBanner();
    clearTimeout(bannerTimer);
    bannerTimer = setTimeout(evaluateBanner, 1300); // re-check once a problem has lasted long enough
  }

  function onLocation(l) {
    state.loc = l;
    l.receivedAt = Date.now();
    var b = G.bearing(l.lat, l.lng, TARGET_LAT, TARGET_LNG);
    var d = G.distanceKm(l.lat, l.lng, TARGET_LAT, TARGET_LNG);
    state.target = { bearing: b, distanceKm: d };
    var acc = l.accuracy > 0 ? l.accuracy : 0;
    state.arrived = d * 1000 < Math.max(40, Math.min(acc, 150));
    if (bearingShown === null) bearingShown = b;
    el.app.classList.remove('no-location');
    el.app.classList.toggle('arrived', state.arrived);
    updateZone(true);
    if (window.KCMap && KCMap.isMounted()) KCMap.setPositions([l.lng, l.lat], [TARGET_LNG, TARGET_LAT], d);
    updateLocationTexts();
    updateChip();
    updateNotice();
    refreshGuide();
    evaluateBanner();
  }

  function onApp(a) {
    state.app = a;
    if (a.themeMode) {
      theme.mode = a.themeMode;
      theme.systemDark = !!a.systemDark;
      if (!!a.dark !== theme.dark || el.root.getAttribute('data-theme') === null) applyTheme(!!a.dark);
      else syncThemeControl();
    }
    if (a.fontScale > 0) el.root.style.setProperty('--tz', String(G.clamp(a.fontScale, 0.85, 1.6)));
    // No magnetometer: show a still, north-up dial so the target bearing can be used with a real compass.
    if (a.sensor === 'none' && !state.raw) onOrientation(0, 0, 0, 1);
    el.hint.hidden = a.sensor === 'none';
    if (a.version) setText(el.appVersion, 'גרסה ' + a.version);
    updateChip();
    updateNotice();
    refreshGuide();
  }

  function onInsets(top, right, bottom, left) {
    var s = el.root.style;
    s.setProperty('--inset-top', top + 'px');
    s.setProperty('--inset-right', right + 'px');
    s.setProperty('--inset-bottom', bottom + 'px');
    s.setProperty('--inset-left', left + 'px');
    layout();
  }

  function onVisible(v) {
    state.visible = !!v;
    if (state.visible) {
      // Coming back to the app: jump to the current direction instead of animating to it.
      fHeading.snap(); fRoll.snap(); fTilt.snap();
      startLoop();
    }
  }

  function onBack() {
    if (!el.sheet.hidden) closeSheet();
    else callNative('setBackEnabled', false);
  }

  // ------------------------------------------------------------------ dial face
  function polar(r, deg) {
    var a = G.toRad(deg);
    return [500 + r * Math.sin(a), 500 - r * Math.cos(a)];
  }
  function f1(v) { return Math.round(v * 10) / 10; }

  function buildFace() {
    var p = [];
    p.push('<defs>' +
      '<radialGradient id="gDisc" cx="50%" cy="40%" r="62%">' +
      '<stop offset="0%" class="g-disc-a"/><stop offset="68%" class="g-disc-b"/>' +
      '<stop offset="100%" class="g-disc-c"/></radialGradient>' +
      '<linearGradient id="gBezel" x1="0" y1="0" x2="1" y2="1">' +
      '<stop offset="0%" class="g-bezel-a"/><stop offset="45%" class="g-bezel-b"/>' +
      '<stop offset="100%" class="g-bezel-c"/></linearGradient>' +
      '</defs>');
    p.push('<circle class="f-disc" cx="500" cy="500" r="372"/>');
    p.push('<circle class="f-bezel" cx="500" cy="500" r="372"/>');
    p.push('<circle class="f-inner" cx="500" cy="500" r="262"/>');
    // Target zone (± entry threshold around the bearing); rotated into place by updateZone().
    var zr = settings.enterDeg;
    var z0 = polar(344, -zr), z1 = polar(344, zr);
    var e0a = polar(320, -zr), e0b = polar(368, -zr);
    var e1a = polar(320, zr), e1b = polar(368, zr);
    p.push('<g id="zone">' +
      '<path class="f-zone" d="M' + f1(z0[0]) + ' ' + f1(z0[1]) + 'A344 344 0 0 1 ' + f1(z1[0]) + ' ' + f1(z1[1]) + '"/>' +
      '<path class="f-zone-edge" d="M' + f1(e0a[0]) + ' ' + f1(e0a[1]) + 'L' + f1(e0b[0]) + ' ' + f1(e0b[1]) +
      'M' + f1(e1a[0]) + ' ' + f1(e1a[1]) + 'L' + f1(e1b[0]) + ' ' + f1(e1b[1]) + '"/></g>');
    for (var a = 0; a < 360; a += 5) {
      var cls = 'f-tick', inner = 342;
      if (a % 90 === 0) { cls += ' card' + (a === 0 ? ' north' : ''); inner = 314; }
      else if (a % 30 === 0) { cls += ' major'; inner = 326; }
      var o = polar(362, a), i = polar(inner, a);
      p.push('<line class="' + cls + '" x1="' + f1(o[0]) + '" y1="' + f1(o[1]) + '" x2="' + f1(i[0]) + '" y2="' + f1(i[1]) + '"/>');
    }
    for (a = 30; a < 360; a += 30) {
      if (a % 90 === 0) continue;
      p.push('<text class="f-num" x="500" y="' + (500 - 296 + 11) + '" transform="rotate(' + a + ' 500 500)">' + a + '</text>');
    }
    el.faceSvg.innerHTML = p.join('');
  }

  var zoneAngle = null;
  function updateZone(force) {
    if (!state.target) return;
    var b = state.target.bearing;
    if (!force && zoneAngle !== null && Math.abs(G.diff180(zoneAngle, b)) < 0.2) return;
    zoneAngle = b;
    var zone = document.getElementById('zone');
    if (zone) zone.setAttribute('transform', 'rotate(' + f1(b) + ' 500 500)');
  }

  // ------------------------------------------------------------------ sky (stars in the dark theme only)
  var starsUrl = null;
  function paintSky() {
    if (theme.dark) {
      if (!starsUrl) starsUrl = makeStars();
      el.sky.style.backgroundImage = starsUrl + ', var(--sky)';
    } else {
      el.sky.style.backgroundImage = 'var(--sky)';
    }
  }

  function makeStars() {
    var w = Math.max(320, window.innerWidth), h = Math.max(480, window.innerHeight);
    var seed = 7;
    function rnd() { seed = (seed * 16807) % 2147483647; return seed / 2147483647; }
    var dots = [];
    for (var i = 0; i < 110; i++) {
      var x = rnd() * w, y = rnd() * h, r = 0.35 + rnd() * rnd() * 1.25, o = 0.15 + rnd() * 0.6;
      dots.push('<circle cx="' + x.toFixed(1) + '" cy="' + y.toFixed(1) + '" r="' + r.toFixed(2) +
        '" fill="#fff" fill-opacity="' + o.toFixed(2) + '"/>');
    }
    var svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + w + '" height="' + h + '">' + dots.join('') + '</svg>';
    return 'url("data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg) + '")';
  }

  // ------------------------------------------------------------------ appearance (dark / light / system)
  // The native side owns the choice (it also colours the system bars and the window behind the page)
  // and reports the effective theme in KC.app; outside the app the choice lives in localStorage.
  var theme = {
    mode: 'system',
    systemDark: true,
    dark: el.root.getAttribute('data-theme') !== 'light'
  };

  function applyTheme(dark) {
    theme.dark = !!dark;
    el.root.setAttribute('data-theme', theme.dark ? 'dark' : 'light');
    paintSky();
    if (window.KCMap && KCMap.isMounted()) KCMap.setTheme(theme.dark);
    syncThemeControl();
  }

  function syncThemeControl() {
    for (var i = 0; i < themeInputs.length; i++) themeInputs[i].checked = themeInputs[i].value === theme.mode;
  }

  function chooseTheme(mode) {
    theme.mode = mode;
    applyTheme(mode === 'dark' || (mode === 'system' && theme.systemDark));
    if (Native) {
      callNative('setThemeMode', mode);
    } else {
      try { window.localStorage.setItem('kc.theme', mode); } catch (e) { /* ignore */ }
    }
  }

  var themeInputs = [].slice.call(document.querySelectorAll('input[name="theme"]'));

  function bindTheme() {
    if (!Native) {
      // Browser preview: follow the stored choice and the OS setting.
      try { theme.mode = window.localStorage.getItem('kc.theme') || 'system'; } catch (e) { theme.mode = 'system'; }
      var mq = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
      theme.systemDark = mq ? mq.matches : true;
      if (mq && mq.addEventListener) {
        mq.addEventListener('change', function (e) {
          theme.systemDark = e.matches;
          if (theme.mode === 'system') applyTheme(e.matches);
        });
      }
    }
    themeInputs.forEach(function (input) {
      input.addEventListener('change', function () {
        if (input.checked) { callNative('vibrate', 'tick'); chooseTheme(input.value); }
      });
    });
    syncThemeControl();
  }

  // ------------------------------------------------------------------ layout
  function layout() {
    var r = el.stageWrap.getBoundingClientRect();
    var size = Math.floor(Math.min(r.width, r.height));
    size = Math.max(150, Math.min(size, 560));
    if (size !== state.size || !el.root.style.getPropertyValue('--S')) {
      state.size = size;
      el.root.style.setProperty('--S', size + 'px');
    }
    if (settings.view !== 'compass' && window.KCMap && KCMap.isMounted()) KCMap.resize();
    var s = el.stage.getBoundingClientRect();
    var cy = (s.top + s.height / 2) / Math.max(1, window.innerHeight) * 100;
    el.root.style.setProperty('--glow-y', cy.toFixed(1) + '%');
  }

  // ------------------------------------------------------------------ render loop
  var rafId = 0, lastTs = 0, fpsAt = 0, fpsFrames = 0, lastHeadingText = null, lastGuideKey = '';

  function startLoop() {
    if (!rafId) { lastTs = 0; rafId = requestAnimationFrame(frame); }
  }

  function frame(ts) {
    rafId = 0;
    if (!state.visible) return;
    rafId = requestAnimationFrame(frame);
    var dt = lastTs ? (ts - lastTs) / 1000 : 1 / 60;
    lastTs = ts;
    fpsFrames++;
    if (ts - fpsAt > 1000) { state.fps = Math.round(fpsFrames * 1000 / (ts - fpsAt)); fpsFrames = 0; fpsAt = ts; }
    if (!state.raw) return;

    var h = fHeading.step(dt);
    var tilt = fTilt.step(dt);
    var roll = fRoll.step(dt);

    // Lying down -> flat dial seen from above. Raised -> the dial tilts back in 3-D like a level
    // compass seen through the phone, and turns to stay level with the horizon.
    var t2 = tilt > 90 ? 180 - tilt : tilt;
    var lift = G.smoothstep(18, 80, t2);
    var vis = lift * MAX_TILT_VIS;
    var drop = lift * state.size * 0.06;
    el.gimbal.style.transform = 'translateY(' + drop.toFixed(1) + 'px) rotateZ(' + roll.toFixed(2) + 'deg) rotateX(' + vis.toFixed(2) + 'deg)';
    el.face.style.transform = 'rotate(' + (-h).toFixed(2) + 'deg)';

    // Letters lean back up partially and the target badge fully, so both stay readable in 3-D.
    var rc = state.size * R_CARDINAL;
    var lean = ' rotateX(' + (-0.6 * vis).toFixed(2) + 'deg)';
    for (var i = 0; i < cardinals.length; i++) {
      var a = G.toRad(cardinals[i].angle - h);
      cardinals[i].node.style.transform = 'translate3d(' + (rc * Math.sin(a)).toFixed(1) + 'px,' + (-rc * Math.cos(a)).toFixed(1) + 'px,1px)' + lean;
    }

    var rel = null;
    if (state.target) {
      bearingShown += G.diff180(bearingShown, state.target.bearing) * Math.min(1, dt * 5);
      rel = G.diff180(h, bearingShown); // + = target is clockwise (to the right)
      el.needle.style.transform = 'translateZ(2px) rotate(' + rel.toFixed(2) + 'deg)';
      var ra = G.toRad(rel), rt = state.size * R_TARGET;
      var x = (rt * Math.sin(ra)).toFixed(1), y = (-rt * Math.cos(ra)).toFixed(1);
      el.target.style.transform = 'translate3d(' + x + 'px,' + y + 'px,2px) rotateX(' + (-vis).toFixed(2) + 'deg)';
      el.beam.style.transform = 'translate3d(' + x + 'px,' + y + 'px,0) rotateX(-90deg)';
      el.beam.style.opacity = (lift * 0.85).toFixed(3);
      updateTargetState(rel);
      updateArc(rel);
      var prox = 1 - Math.min(Math.abs(rel), 120) / 120;
      el.glow.style.opacity = (state.onTarget ? 0.95 : 0.16 + 0.55 * prox * prox * prox).toFixed(3);
    }

    if (settings.view !== 'compass' && window.KCMap && KCMap.isMounted()) {
      var northUp = settings.view === 'map' && settings.mapNorthUp;
      KCMap.frame({
        heading: h,
        bearing: state.target ? state.target.bearing : 0,
        northUp: northUp,
        pitch: northUp ? 0 : vis,
        combined: settings.view === 'combined'
      });
    }

    state.shown.h = G.norm360(h);
    state.shown.tilt = tilt;
    state.shown.roll = roll;
    state.shown.rel = rel;
    state.shown.vis = vis;

    var headingText = state.app.sensor === 'none' ? -1 : Math.round(G.norm360(h)) % 360;
    if (headingText !== lastHeadingText) {
      lastHeadingText = headingText;
      setText(el.statHeading, headingText < 0 ? '—' : headingText + '°');
      setText(el.statHeadingName, headingText < 0 ? '\u00a0' : G.cardinalName(headingText));
    }
    refreshGuide();
    updateHint(tilt);
    if (settings.diag && (state.frames++ % 6 === 0)) renderDiag();
  }

  // Guidance arc: from the fixed top marker (where you face) to the target, along the shorter
  // side of the ring. It shrinks as you turn towards the target and fades out on arrival.
  var R_ARC = 388;          // just outside the bezel, ending right under the menorah badge
  var arcSide = 0;          // +1: drawn clockwise (target on the right), -1: counter-clockwise
  var arcDrawn = '';
  function updateArc(rel) {
    var cw = G.norm360(rel); // clockwise distance from "ahead" to the target, 0..360
    // Switch halves only 10° past "directly behind", so a shaking hand cannot make it flicker.
    if (arcSide === 0) arcSide = cw <= 180 ? 1 : -1;
    else if (arcSide === 1 && cw > 190) arcSide = -1;
    else if (arcSide === -1 && cw < 170) arcSide = 1;
    var span = arcSide === 1 ? cw : 360 - cw;
    var hide = state.onTarget || span < 0.3;
    el.arc.classList.toggle('off', hide);
    if (hide) return;
    var end = polar(R_ARC, arcSide * span);
    var d = 'M500 ' + (500 - R_ARC) + 'A' + R_ARC + ' ' + R_ARC + ' 0 ' + (span > 180 ? 1 : 0) + ' ' +
      (arcSide === 1 ? 1 : 0) + ' ' + f1(end[0]) + ' ' + f1(end[1]);
    if (d === arcDrawn) return;
    arcDrawn = d;
    el.arcLine.setAttribute('d', d);
    el.arcGlow.setAttribute('d', d);
  }

  function updateTargetState(rel) {
    var abs = Math.abs(rel);
    var on = state.onTarget ? abs <= settings.exitDeg : abs <= settings.enterDeg;
    if (state.frozen || state.arrived || state.app.sensor === 'none') on = false;
    if (on === state.onTarget) return;
    state.onTarget = on;
    el.app.classList.toggle('on-target', on);
    if (window.KCMap) KCMap.setOnTarget(on);
    if (on) {
      el.flash.classList.remove('go');
      void el.flash.offsetWidth; // restart the animation
      el.flash.classList.add('go');
      var now = Date.now();
      if (settings.haptics && now - state.lastHaptic > 1500) {
        state.lastHaptic = now;
        callNative('vibrate', 'target');
      }
    }
  }

  // ------------------------------------------------------------------ texts
  function guideContent() {
    var a = state.app;
    if (a.sensor === 'none') {
      return {
        key: 'nosensor' + !!state.target, icon: 'i-sensor', main: 'אין מצפן במכשיר',
        sub: state.target ? 'הצפון מוצג למעלה, והמנורה מסמנת את כיוון היעד' : 'לא נמצא חיישן מגנטי, ולכן אי אפשר לקבוע כיוון'
      };
    }
    if (!state.raw) return { key: 'boot', icon: null, main: 'מפעיל את המצפן…', sub: '' };
    if (!state.target) {
      if (a.permission !== 'granted' && a.permission !== 'unknown') {
        return { key: 'noperm', icon: null, main: 'מצפן לקודש הקודשים', sub: 'כדי לכוון אתכם צריך את המיקום שלכם' };
      }
      if (!a.locationEnabled) {
        return { key: 'locoff', icon: null, main: 'מצפן לקודש הקודשים', sub: 'הפעילו את המיקום כדי לראות את הכיוון' };
      }
      var slow = Date.now() - state.startedAt > 20000;
      return {
        key: 'locating' + slow, icon: null, main: 'מאתר מיקום…',
        sub: slow ? 'לא מתקבל מיקום — נסו לעמוד ליד חלון או בחוץ' : 'החזיקו את הטלפון שטוח, או זקוף מולכם'
      };
    }
    if (state.arrived) return { key: 'arrived', icon: 'i-menorah', main: 'אתם במקום המקדש', sub: 'המרחק לקודש הקודשים קטן מדיוק המיקום' };
    if (state.frozen) return { key: 'frozen', icon: 'i-phone-up', main: 'החזיקו שטוח או זקוף', sub: 'בזווית הזאת אי אפשר לקבוע כיוון' };
    var rel = state.shown.rel;
    if (rel === null) return { key: 'wait', icon: null, main: '…', sub: '' };
    if (state.onTarget) return { key: 'on', icon: 'i-check', main: 'מכוון לקודש הקודשים', sub: 'זה הכיוון לתפילה' };
    var deg = Math.round(Math.abs(rel));
    var right = rel > 0;
    var how = settings.view !== 'map' ? 'סובבו עד שהמנורה תגיע לסימון העליון'
      : settings.mapNorthUp ? 'סובבו עד שהאלומה תכוון אל הקו הזהוב' : 'סובבו עד שהקו הזהוב יעמוד ישר למעלה';
    var sub = deg > 150 ? 'היעד מאחוריכם' : deg <= 15 ? 'עוד קצת…' : how;
    return { key: 'turn' + right + deg + sub, icon: right ? 'i-cw' : 'i-ccw', main: (right ? 'סובבו ימינה ' : 'סובבו שמאלה ') + G.ltr(deg + '°'), sub: sub };
  }

  // Screen readers: speak only meaningful changes (target reached, a new 30° sector, a new state),
  // never every degree.
  var lastSpokenKey = '', lastSpokenAt = 0, pendingSpeech = null, speechTimer = 0;
  function announce(g) {
    if (g.key === 'boot' || g.key === 'wait') return;
    var key = g.key.indexOf('turn') === 0 ? 'turn' + (g.icon === 'i-cw') + Math.round(Math.abs(state.shown.rel) / 30) : g.key;
    if (key === lastSpokenKey) { pendingSpeech = null; return; }
    pendingSpeech = { key: key, text: g.main.replace(/[\u2066\u2069]/g, '') + (g.sub ? '. ' + g.sub : '') };
    var wait = g.key === 'on' ? 0 : 2500 - (Date.now() - lastSpokenAt);
    clearTimeout(speechTimer);
    if (wait <= 0) speak(); else speechTimer = setTimeout(speak, wait);
  }
  function speak() {
    if (!pendingSpeech) return;
    lastSpokenKey = pendingSpeech.key;
    lastSpokenAt = Date.now();
    setText(el.announcer, pendingSpeech.text);
    pendingSpeech = null;
  }

  function refreshGuide() {
    var g = guideContent();
    if (g.key === lastGuideKey) return;
    lastGuideKey = g.key;
    announce(g);
    el.guideIcon.style.display = g.icon ? '' : 'none';
    if (g.icon) setIcon(el.guideIcon, g.icon);
    setText(el.guideText, g.main);
    setText(el.guideSub, g.sub || ' ');
    el.app.classList.toggle('low-quality', state.frozen);
    el.stage.setAttribute('aria-label', g.main);
  }

  function updateLocationTexts() {
    if (!state.target) return;
    var d = G.formatDistance(state.target.distanceKm);
    setText(el.statDistance, d.value);
    setText(el.statDistanceUnit, d.unit);
    var b = Math.round(state.target.bearing) % 360;
    setText(el.statBearing, b + '°');
    setText(el.statBearingName, G.cardinalName(b));
  }

  function updateChip() {
    var a = state.app, l = state.loc, cls = 'chip', text = '';
    if (a.permission !== 'granted' && a.permission !== 'unknown') {
      el.gpsChip.hidden = true;
      return;
    }
    el.gpsChip.hidden = false;
    if (!l) {
      cls += a.locationEnabled ? ' searching' : ' bad';
      text = a.locationEnabled ? 'מאתר…' : 'מיקום כבוי';
    } else if (!l.precise) {
      cls += ' fair';
      text = 'מיקום משוער';
    } else if (l.age > 10 * 60 * 1000) {
      cls += ' fair';
      text = 'מיקום אחרון';
    } else {
      cls += l.accuracy > 0 && l.accuracy <= 50 ? ' good' : ' fair';
      text = l.accuracy > 0 ? G.formatAccuracy(l.accuracy) : 'מיקום';
    }
    el.gpsChip.className = cls;
    setText(el.gpsText, text);
  }

  var NOTICES = {
    prompt: {
      icon: 'i-pin', title: 'גישה למיקום', btn: 'אישור גישה למיקום', action: 'requestLocation',
      text: 'כדי לחשב את הכיוון המדויק לקודש הקודשים צריך לדעת היכן אתם נמצאים. המיקום נשאר במכשיר בלבד.'
    },
    denied: {
      icon: 'i-pin', title: 'נדרשת גישה למיקום', btn: 'אישור גישה למיקום', action: 'requestLocation',
      text: 'בלי המיקום אי אפשר לחשב את הכיוון. המיקום אינו נשמר ואינו נשלח לשום מקום.'
    },
    blocked: {
      icon: 'i-pin-off', title: 'הגישה למיקום חסומה', btn: 'פתיחת ההגדרות', action: 'openAppSettings',
      text: 'אפשר לאשר אותה בהגדרות האפליקציה ← הרשאות ← מיקום.'
    },
    locoff: {
      icon: 'i-pin-off', title: 'המיקום כבוי', btn: 'הפעלת המיקום', action: 'openLocationSettings',
      text: 'הפעילו את שירותי המיקום (GPS) כדי למצוא את הכיוון.'
    }
  };
  var noticeAction = null;

  function updateNotice() {
    var a = state.app, kind = null;
    if (a.permission === 'prompt' || a.permission === 'denied' || a.permission === 'blocked') kind = a.permission;
    else if (a.permission === 'granted' && !a.locationEnabled && !state.loc) kind = 'locoff';
    var n = kind && NOTICES[kind];
    el.notice.hidden = !n;
    el.stats.hidden = !!n;
    if (n) {
      setIcon(el.noticeIcon, n.icon);
      setText(el.noticeTitle, n.title);
      setText(el.noticeText, n.text);
      el.noticeBtn.hidden = !n.btn;
      if (n.btn) setText(el.noticeBtn, n.btn);
      noticeAction = n.action || null;
    }
    layout();
  }

  var hintFlat = null;
  function updateHint(tilt) {
    var flat = tilt < 45;
    if (flat === hintFlat) return;
    hintFlat = flat;
    setIcon(el.hintIcon, flat ? 'i-phone-up' : 'i-phone-flat');
    setText(el.hintText, flat ? 'אפשר גם להרים את הטלפון מולכם' : 'אפשר גם להניח את הטלפון שטוח');
  }

  // ------------------------------------------------------------------ calibration / interference banner
  var BANNERS = {
    interference: { icon: 'i-magnet', title: 'הפרעה מגנטית', text: 'התרחקו ממתכות, מגנטים ומכשירים חשמליים' },
    calibrate: { icon: 'i-infinity', title: 'המצפן זקוק לכיול', text: 'הזיזו את הטלפון באוויר בתנועת ∞ כמה פעמים' },
    approx: {
      icon: 'i-pin', title: 'המיקום משוער', text: 'קרוב לירושלים כדאי לאשר מיקום מדויק',
      action: 'אישור', native: 'requestLocation', snooze: 10 * 60000
    }
  };

  function evaluateBanner() {
    var s = state.sensor, now = Date.now();
    var bad = {
      interference: state.app.sensor !== 'none' && s.field > 0 && (s.field < 18 || s.field > 75),
      calibrate: state.app.sensor !== 'none' && (s.magAccuracy === 0 || s.magAccuracy === 1 || s.headingAccuracy > 35),
      approx: !!(state.loc && !state.loc.precise && state.target && state.target.distanceKm < 40)
    };
    var show = null;
    ['interference', 'calibrate', 'approx'].forEach(function (k) {
      if (!bad[k]) { state.bannerSince[k] = 0; return; }
      if (!state.bannerSince[k]) state.bannerSince[k] = now;
      var lasted = k === 'approx' || now - state.bannerSince[k] > 1200;
      var dismissed = now - (state.bannerDismissedAt[k] || -1e12) < (BANNERS[k].snooze || 60000);
      if (!show && lasted && !dismissed) show = k;
    });
    if (show === state.banner) return;
    state.banner = show;
    el.banner.hidden = !show;
    if (show) {
      var b = BANNERS[show];
      setIcon(el.bannerIcon, b.icon);
      el.bannerIcon.setAttribute('class', 'banner-icon' + (show === 'calibrate' ? ' calibrate' : ''));
      setText(el.bannerTitle, b.title);
      setText(el.bannerText, b.text);
      el.bannerAction.hidden = !b.action;
      if (b.action) setText(el.bannerAction, b.action);
    }
  }

  // ------------------------------------------------------------------ diagnostics
  function renderDiag() {
    var s = state.sensor, r = state.raw, l = state.loc, t = state.target, sh = state.shown;
    var lines = [
      'heading ' + pad(sh.h, 6, 1) + '°  raw ' + (r ? r.h.toFixed(1) : '-') + '  ' + (s.trueNorth ? 'true (decl ' + s.declination.toFixed(1) + '°)' : 'MAGNETIC'),
      'tilt    ' + pad(sh.tilt, 6, 1) + '°  roll ' + sh.roll.toFixed(1) + '°  q ' + (r ? r.q.toFixed(2) : '-') + (state.frozen ? ' FROZEN' : ''),
      'target  ' + (t ? pad(t.bearing, 6, 1) + '°  rel ' + (sh.rel === null ? '-' : sh.rel.toFixed(1)) + '°  ' + t.distanceKm.toFixed(2) + ' km' : '-'),
      'sensor  ' + s.mode + '  magAcc ' + s.magAccuracy + '  field ' + s.field + 'µT  hAcc ' + s.headingAccuracy + '°',
      'gps     ' + (l ? l.lat.toFixed(5) + ',' + l.lng.toFixed(5) + ' ±' + l.accuracy + 'm ' + Math.round(l.age / 1000) + 's ' + l.provider + (l.precise ? '' : ' approx') : '-'),
      'fps     ' + state.fps + '   3d ' + sh.vis.toFixed(0) + '°   zone ±' + settings.enterDeg + '/' + settings.exitDeg + '°'
    ];
    el.diag.textContent = lines.join('\n');
  }
  function pad(v, w, d) { var s = (v === null || v === undefined) ? '-' : v.toFixed(d); while (s.length < w) s = ' ' + s; return s; }

  // ------------------------------------------------------------------ precision settings
  function setThresholds(enter, exit) {
    var t = G.sanitizeThresholds(enter, exit);
    var changed = t.enter !== settings.enterDeg || t.exit !== settings.exitDeg;
    settings.enterDeg = t.enter;
    settings.exitDeg = t.exit;
    if (changed) {
      saveSettings();
      buildFace();      // the highlighted zone on the ring follows the entry threshold
      updateZone(true);
    }
    renderThresholds();
  }

  function renderThresholds() {
    var T = G.THRESHOLDS;
    setText(el.enterValue, G.formatDeg(settings.enterDeg));
    setText(el.exitValue, G.formatDeg(settings.exitDeg));
    el.enterRec.classList.toggle('show', settings.enterDeg === T.enter);
    el.exitRec.classList.toggle('show', settings.exitDeg === T.exit);
    el.enterMinus.disabled = settings.enterDeg <= T.minEnter;
    el.enterPlus.disabled = settings.enterDeg >= T.maxEnter;
    el.exitMinus.disabled = settings.exitDeg <= settings.enterDeg + T.gap;
    el.exitPlus.disabled = settings.exitDeg >= T.maxExit;
    el.thresholdReset.hidden = settings.enterDeg === T.enter && settings.exitDeg === T.exit;
  }

  function bindThresholds() {
    var T = G.THRESHOLDS;
    setText(el.enterRecValue, G.formatDeg(T.enter));
    setText(el.exitRecValue, G.formatDeg(T.exit));
    function on(button, fn) {
      button.addEventListener('click', function () { callNative('vibrate', 'tick'); fn(); });
    }
    on(el.enterMinus, function () { setThresholds(settings.enterDeg - T.step, settings.exitDeg); });
    on(el.enterPlus, function () { setThresholds(settings.enterDeg + T.step, settings.exitDeg); });
    on(el.exitMinus, function () { setThresholds(settings.enterDeg, settings.exitDeg - T.step); });
    on(el.exitPlus, function () { setThresholds(settings.enterDeg, settings.exitDeg + T.step); });
    on(el.thresholdReset, function () { setThresholds(T.enter, T.exit); });
    renderThresholds();
  }

  // ------------------------------------------------------------------ views: compass / map / combined
  var viewInputs = [].slice.call(document.querySelectorAll('input[name="view"]'));
  var mapFailed = false;

  function setView(v, persist) {
    settings.view = v;
    if (persist) saveSettings();
    el.app.classList.remove('view-compass', 'view-map', 'view-combined');
    el.app.classList.add('view-' + v);
    viewInputs.forEach(function (i) { i.checked = i.value === v; });
    el.mapView.hidden = v === 'compass';
    if (v !== 'compass') openMap();
    updateMapMode();
    lastGuideKey = '';
    refreshGuide();
    layout();
  }

  function openMap() {
    if (mapFailed || !window.KCMap) return;
    if (KCMap.isMounted()) { KCMap.resize(); return; }
    KCMap.ensure(function (ok) {
      var mounted = ok && KCMap.mount({
        canvas: el.mapCanvas, beam: el.mapBeam, me: el.mapMe, badge: el.mapBadge, badgeLabel: el.mapBadgeLabel,
        north: el.mapNorth, needle: el.mapNeedle, pill: el.mapModePill, zoomIn: el.mapZoomIn, zoomOut: el.mapZoomOut,
        offline: el.mapOffline
      }, { dark: theme.dark, onToggleNorth: toggleNorthUp });
      if (!mounted) {
        mapFailed = true;
        el.mapError.hidden = false;
        return;
      }
      if (state.loc && state.target) {
        KCMap.setPositions([state.loc.lng, state.loc.lat], [TARGET_LNG, TARGET_LAT], state.target.distanceKm);
      }
      KCMap.setOnTarget(state.onTarget);
      KCMap.resize();
    });
  }

  function toggleNorthUp() {
    callNative('vibrate', 'tick');
    settings.mapNorthUp = !settings.mapNorthUp;
    saveSettings();
    updateMapMode();
    lastGuideKey = '';
    refreshGuide();
  }

  function updateMapMode() {
    el.mapModeIcon.setAttribute('href', settings.mapNorthUp ? '#i-compass' : '#i-cw');
    setText(el.mapModeText, settings.mapNorthUp ? 'צפון למעלה' : 'מסתובבת עם המצפן');
  }

  function bindViews() {
    viewInputs.forEach(function (input) {
      input.addEventListener('change', function () {
        if (input.checked) { callNative('vibrate', 'tick'); setView(input.value, true); }
      });
    });
    setView(settings.view, false);
  }

  // ------------------------------------------------------------------ sheet
  var sheetTimer = 0;
  function openSheet() {
    clearTimeout(sheetTimer);
    el.sheet.hidden = false;
    void el.sheet.offsetWidth;
    el.sheet.classList.add('open');
    callNative('setBackEnabled', true);
  }
  function closeSheet() {
    el.sheet.classList.remove('open');
    callNative('setBackEnabled', false);
    sheetTimer = setTimeout(function () { el.sheet.hidden = true; }, 380);
  }

  // ------------------------------------------------------------------ wiring
  function bindUi() {
    el.menuBtn.addEventListener('click', function () { callNative('vibrate', 'tick'); openSheet(); });
    el.sheetClose.addEventListener('click', closeSheet);
    el.sheetBackdrop.addEventListener('click', closeSheet);
    el.noticeBtn.addEventListener('click', function () { if (noticeAction) callNative(noticeAction); });
    el.bannerAction.addEventListener('click', function () {
      var b = state.banner && BANNERS[state.banner];
      if (b && b.native) callNative(b.native);
    });
    el.bannerClose.addEventListener('click', function () {
      if (state.banner) state.bannerDismissedAt[state.banner] = Date.now();
      state.banner = null;
      el.banner.hidden = true;
    });
    bindThresholds();
    bindTheme();
    bindViews();
    el.optHaptics.checked = settings.haptics;
    el.optDiag.checked = settings.diag;
    el.diag.hidden = !settings.diag;
    el.optHaptics.addEventListener('change', function () {
      settings.haptics = el.optHaptics.checked;
      saveSettings();
      if (settings.haptics) callNative('vibrate', 'target');
    });
    el.optDiag.addEventListener('change', function () {
      settings.diag = el.optDiag.checked;
      el.diag.hidden = !settings.diag;
      saveSettings();
    });
    window.addEventListener('resize', function () { layout(); });
    if (window.ResizeObserver) new ResizeObserver(function () { layout(); }).observe(el.stageWrap);
    document.addEventListener('visibilitychange', function () { onVisible(!document.hidden); });
    setInterval(function () { evaluateBanner(); refreshGuide(); updateChip(); }, 1000);
  }

  function boot() {
    buildFace();
    paintSky();
    bindUi();
    layout();
    var version = callNative('version');
    if (version) setText(el.appVersion, 'גרסה ' + version);
    var reveal = function () { el.app.classList.remove('booting'); layout(); };
    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(reveal);
      setTimeout(reveal, 700);
    } else {
      reveal();
    }
    startLoop();
    callNative('ready');
    if (!Native) startBrowserPreview();
  }

  // Opened outside the app (e.g. in a desktop browser): a gentle self-running preview.
  function startBrowserPreview() {
    if (!/[?&]preview\b/.test(location.search)) return;
    onApp({ permission: 'granted', precise: true, locationEnabled: true, sensor: 'rv', version: 'preview' });
    onSensor({ mode: 'rv', magAccuracy: 3, field: 45, headingAccuracy: 3, declination: 4.9, trueNorth: true });
    onLocation({ lat: 32.0853, lng: 34.7818, accuracy: 9, age: 1000, provider: 'gps', precise: true });
    var start = performance.now();
    setInterval(function () {
      var t = (performance.now() - start) / 1000;
      onOrientation(G.norm360(60 + 70 * Math.sin(t / 3)), 10 + 35 * (1 - Math.cos(t / 5)), 0, 1);
    }, 20);
  }

  window.KC = {
    o: onOrientation,
    sensor: onSensor,
    loc: onLocation,
    app: onApp,
    insets: onInsets,
    visible: onVisible,
    back: onBack,
    /** For tests and diagnostics. */
    debug: function () {
      return {
        view: settings.view, mapNorthUp: settings.mapNorthUp, map: window.KCMap ? KCMap.debug() : null,
        shown: state.shown, onTarget: state.onTarget, theme: { mode: theme.mode, dark: theme.dark, systemDark: theme.systemDark }, arc: { side: arcSide, path: arcDrawn, hidden: el.arc.classList.contains('off') }, frozen: state.frozen, arrived: state.arrived,
        target: state.target, banner: state.banner, size: state.size, guide: lastGuideKey,
        notice: el.notice.hidden ? null : el.noticeTitle.textContent
      };
    }
  };

  boot();
})();
