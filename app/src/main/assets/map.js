/*
 * Map view: a street map that turns with the compass (or stays north-up), the great-circle line to
 * the Holy of Holies, your position with a view beam, and the menorah where the line leaves the map.
 *
 * MapLibre GL JS is bundled in assets/map and loaded only the first time a map view is opened, so
 * the plain compass never touches the network. Street data comes from OpenFreeMap (OpenStreetMap,
 * no key); without internet a bundled Natural Earth base map is shown instead.
 */
(function () {
  'use strict';

  var G = window.KCGeo;
  var TILEJSON = 'https://tiles.openfreemap.org/planet';
  var GLYPHS = 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf';
  var FONT = ['Noto Sans Regular'];
  var FONT_BOLD = ['Noto Sans Bold'];
  var NAME = ['coalesce', ['get', 'name:he'], ['get', 'name']];

  var PALETTE = {
    dark: {
      land: '#0e1626', water: '#0b2240', residential: '#111b2e', park: '#10271f', wood: '#0f2a21',
      building: '#18243b', buildingLine: '#1f2d48', minor: '#25344f', minorCase: '#0a101c', mid: '#2d3e60',
      major: '#384c74', motorway: '#4a5f8c', majorCase: '#0a101c', path: '#2a3856', rail: '#334263',
      border: '#3a4c72', label: 'rgba(233,226,210,0.78)', halo: 'rgba(9,14,24,0.9)', place: 'rgba(244,239,228,0.9)',
      line: '#f7e3a8', lineGlow: 'rgba(247,227,168,0.42)', lineOk: '#7ef0b4', lineOkGlow: 'rgba(126,240,180,0.45)'
    },
    light: {
      land: '#efe7d8', water: '#b5cfdc', residential: '#e9e0cd', park: '#cfe1bd', wood: '#c4dab0',
      building: '#ddcfb3', buildingLine: '#cdbd9c', minor: '#fffaf0', minorCase: '#d6c7a9', mid: '#fff3d9',
      major: '#ffe9b8', motorway: '#f5cf83', majorCase: '#c2a876', path: '#c9b791', rail: '#b8a78a',
      border: '#a8916a', label: 'rgba(45,37,26,0.85)', halo: 'rgba(255,250,240,0.92)', place: 'rgba(31,26,19,0.9)',
      line: '#a8792a', lineGlow: 'rgba(168,121,42,0.32)', lineOk: '#0b7a47', lineOkGlow: 'rgba(11,122,71,0.3)'
    }
  };

  var EMPTY = { type: 'FeatureCollection', features: [] };

  var st = {
    loading: false,
    map: null,
    els: null,
    dark: true,
    offline: false,
    lineData: EMPTY,
    user: null,          // [lng, lat]
    target: null,        // [lng, lat]
    distanceKm: null,
    onTarget: false,
    tilesOk: 0,
    tileErr: 0,
    mountedAt: 0,
    zoom: 16.3,
    zoomTarget: null,
    last: null,
    onToggleNorth: null
  };

  // ---------------------------------------------------------------- loading MapLibre on demand
  function ensure(cb) {
    if (window.maplibregl) { cb(true); return; }
    if (st.loading) { st.pending.push(cb); return; }
    st.loading = true;
    st.pending = [cb];
    var css = document.createElement('link');
    css.rel = 'stylesheet';
    css.href = 'map/maplibre-gl.css';
    document.head.appendChild(css);
    var s = document.createElement('script');
    s.src = 'map/maplibre-gl.js';
    s.onload = function () {
      try { window.maplibregl.setRTLTextPlugin('map/rtl-text.js', true); } catch (e) { /* labels stay LTR */ }
      flush(true);
    };
    s.onerror = function () { flush(false); };
    document.head.appendChild(s);
    function flush(ok) {
      st.loading = false;
      var list = st.pending; st.pending = [];
      list.forEach(function (f) { f(ok); });
    }
  }

  // ---------------------------------------------------------------- style
  function w(stops) { // zoom -> width
    return ['interpolate', ['exponential', 1.6], ['zoom']].concat(stops);
  }

  function style() {
    var p = st.dark ? PALETTE.dark : PALETTE.light;
    var off = st.offline ? 'visible' : 'none';
    var cls = function (list) { return ['match', ['get', 'class'], list, true, false]; };
    var road = function (id, filter, color, width, extra) {
      var l = { id: id, type: 'line', source: 'omt', 'source-layer': 'transportation', filter: filter,
        layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': color, 'line-width': width } };
      if (extra) for (var k in extra) l.paint[k] = extra[k];
      return l;
    };
    var minorF = ['all', cls(['minor', 'service', 'track']), ['!=', ['get', 'brunnel'], 'tunnel']];
    var midF = ['all', cls(['secondary', 'tertiary']), ['!=', ['get', 'brunnel'], 'tunnel']];
    var majorF = ['all', cls(['primary', 'trunk']), ['!=', ['get', 'brunnel'], 'tunnel']];
    var motorF = ['all', cls(['motorway']), ['!=', ['get', 'brunnel'], 'tunnel']];
    var minorS = [13, 0.5, 14, 1.6, 16, 5, 18, 14];
    var midS = [10, 0.5, 13, 1.4, 14, 2.8, 16, 7, 18, 18];
    var majorS = [8, 0.6, 12, 1.6, 14, 3.6, 16, 9, 18, 22];
    var motorS = [6, 0.6, 10, 1.4, 14, 4.2, 16, 10, 18, 24];
    var minorW = w(minorS), midW = w(midS), majorW = w(majorS), motorW = w(motorS);
    // Casing = road width + an outline that grows in from zoom 13 to 15 (one zoom curve per expression).
    var casing = function (stops) {
      var out = [];
      for (var i = 0; i < stops.length; i += 2) {
        var z = stops[i], extra = z <= 13 ? 0 : z >= 15 ? 2.2 : (z - 13) * 1.1;
        out.push(z, stops[i + 1] + extra);
      }
      return w(out);
    };

    return {
      version: 8,
      glyphs: GLYPHS,
      sources: {
        omt: { type: 'vector', url: TILEJSON },
        world: { type: 'geojson', data: 'map/world.json', maxzoom: 8 },
        kcline: { type: 'geojson', data: st.lineData }
      },
      layers: [
        { id: 'bg', type: 'background', paint: { 'background-color': p.land } },
        // ---- offline base (Natural Earth), shown only when the street map cannot load
        { id: 'off-ocean', type: 'background', layout: { visibility: off }, paint: { 'background-color': p.water } },
        { id: 'off-land', type: 'fill', source: 'world', filter: ['==', ['get', 'k'], 'land'], layout: { visibility: off },
          paint: { 'fill-color': p.land } },
        { id: 'off-border', type: 'line', source: 'world', filter: ['==', ['get', 'k'], 'border'], layout: { visibility: off },
          paint: { 'line-color': p.border, 'line-width': 1, 'line-dasharray': [3, 2] } },
        // ---- street map (OpenMapTiles schema)
        { id: 'residential', type: 'fill', source: 'omt', 'source-layer': 'landuse', filter: cls(['residential', 'suburb', 'neighbourhood']),
          paint: { 'fill-color': p.residential } },
        { id: 'wood', type: 'fill', source: 'omt', 'source-layer': 'landcover', filter: cls(['wood', 'forest']),
          paint: { 'fill-color': p.wood, 'fill-opacity': 0.7 } },
        { id: 'grass', type: 'fill', source: 'omt', 'source-layer': 'landcover', filter: cls(['grass', 'farmland', 'scrub']),
          paint: { 'fill-color': p.park, 'fill-opacity': 0.55 } },
        { id: 'park', type: 'fill', source: 'omt', 'source-layer': 'park', paint: { 'fill-color': p.park, 'fill-opacity': 0.9 } },
        { id: 'water', type: 'fill', source: 'omt', 'source-layer': 'water', paint: { 'fill-color': p.water } },
        { id: 'waterway', type: 'line', source: 'omt', 'source-layer': 'waterway', minzoom: 10,
          paint: { 'line-color': p.water, 'line-width': w([10, 0.6, 16, 3]) } },
        { id: 'building', type: 'fill', source: 'omt', 'source-layer': 'building', minzoom: 14,
          paint: { 'fill-color': p.building, 'fill-outline-color': p.buildingLine,
            'fill-opacity': ['interpolate', ['linear'], ['zoom'], 14, 0, 15, 1] } },
        { id: 'path', type: 'line', source: 'omt', 'source-layer': 'transportation', minzoom: 14, filter: cls(['path']),
          paint: { 'line-color': p.path, 'line-width': w([14, 0.6, 16, 1.4, 18, 3]), 'line-dasharray': [2, 1.6] } },
        { id: 'rail', type: 'line', source: 'omt', 'source-layer': 'transportation', minzoom: 11, filter: cls(['rail', 'transit']),
          paint: { 'line-color': p.rail, 'line-width': w([11, 0.6, 16, 1.6]), 'line-dasharray': [3, 2] } },
        road('minor-case', minorF, p.minorCase, casing(minorS)),
        road('mid-case', midF, p.majorCase, casing(midS)),
        road('major-case', majorF, p.majorCase, casing(majorS)),
        road('motorway-case', motorF, p.majorCase, casing(motorS)),
        road('minor', minorF, p.minor, minorW),
        road('mid', midF, p.mid, midW),
        road('major', majorF, p.major, majorW),
        road('motorway', motorF, p.motorway, motorW),
        { id: 'border', type: 'line', source: 'omt', 'source-layer': 'boundary', filter: ['==', ['get', 'admin_level'], 2],
          paint: { 'line-color': p.border, 'line-width': w([3, 0.6, 10, 1.6]), 'line-dasharray': [3, 2] } },
        { id: 'road-label', type: 'symbol', source: 'omt', 'source-layer': 'transportation_name', minzoom: 14,
          layout: { 'symbol-placement': 'line', 'text-field': NAME, 'text-font': FONT, 'text-size': w([14, 10, 17, 13]),
            'text-max-angle': 30, 'text-padding': 2 },
          paint: { 'text-color': p.label, 'text-halo-color': p.halo, 'text-halo-width': 1.6 } },
        { id: 'place-label', type: 'symbol', source: 'omt', 'source-layer': 'place', maxzoom: 15,
          filter: cls(['city', 'town', 'village', 'suburb', 'neighbourhood', 'quarter']),
          layout: { 'text-field': NAME, 'text-font': FONT_BOLD, 'text-max-width': 8,
            'text-size': ['match', ['get', 'class'], ['city'], 15, ['town'], 13, 11.5] },
          paint: { 'text-color': p.place, 'text-halo-color': p.halo, 'text-halo-width': 1.8 } },
        // ---- the way to the Holy of Holies
        { id: 'kc-line-glow', type: 'line', source: 'kcline', layout: { 'line-cap': 'round', 'line-join': 'round' },
          paint: { 'line-color': st.onTarget ? p.lineOkGlow : p.lineGlow, 'line-width': 14, 'line-blur': 7 } },
        { id: 'kc-line', type: 'line', source: 'kcline', layout: { 'line-cap': 'round', 'line-join': 'round' },
          paint: { 'line-color': st.onTarget ? p.lineOk : p.line, 'line-width': 4.5 } }
      ]
    };
  }

  // ---------------------------------------------------------------- geometry
  /** Points along the great circle from a to b ([lng, lat]), for drawing the line on the map. */
  function greatCircle(a, b, n) {
    var r = Math.PI / 180;
    var la1 = a[1] * r, lo1 = a[0] * r, la2 = b[1] * r, lo2 = b[0] * r;
    var d = 2 * Math.asin(Math.sqrt(Math.pow(Math.sin((la2 - la1) / 2), 2) +
      Math.cos(la1) * Math.cos(la2) * Math.pow(Math.sin((lo2 - lo1) / 2), 2)));
    if (d < 1e-9) return [a, b];
    var out = [];
    for (var i = 0; i <= n; i++) {
      var f = i / n;
      var A = Math.sin((1 - f) * d) / Math.sin(d), B = Math.sin(f * d) / Math.sin(d);
      var x = A * Math.cos(la1) * Math.cos(lo1) + B * Math.cos(la2) * Math.cos(lo2);
      var y = A * Math.cos(la1) * Math.sin(lo1) + B * Math.cos(la2) * Math.sin(lo2);
      var z = A * Math.sin(la1) + B * Math.sin(la2);
      out.push([Math.atan2(y, x) / r, Math.atan2(z, Math.sqrt(x * x + y * y)) / r]);
    }
    return out;
  }

  /** A point `km` along the initial great-circle bearing from `from`. */
  function along(from, bearingDeg, km) {
    var r = Math.PI / 180, R = 6371.0088, dd = km / R, b = bearingDeg * r;
    var la1 = from[1] * r, lo1 = from[0] * r;
    var la2 = Math.asin(Math.sin(la1) * Math.cos(dd) + Math.cos(la1) * Math.sin(dd) * Math.cos(b));
    var lo2 = lo1 + Math.atan2(Math.sin(b) * Math.sin(dd) * Math.cos(la1), Math.cos(dd) - Math.sin(la1) * Math.sin(la2));
    return [lo2 / r, la2 / r];
  }

  // ---------------------------------------------------------------- lifecycle
  function mount(els, opts) {
    if (st.map) return true;
    st.els = els;
    st.dark = !!opts.dark;
    st.onToggleNorth = opts.onToggleNorth || null;
    st.mountedAt = Date.now();
    var center = st.user || st.target || [35.2354, 31.7779];
    try {
      st.map = new window.maplibregl.Map({
        container: els.canvas,
        style: style(),
        center: center,
        zoom: st.user ? st.zoom : 6.5,
        bearing: 0,
        pitch: 0,
        maxPitch: 70,
        attributionControl: false,
        dragPan: false,
        dragRotate: false,
        keyboard: false,
        doubleClickZoom: false,
        boxZoom: false,
        touchPitch: false,
        pitchWithRotate: false,
        fadeDuration: 150
      });
    } catch (e) {
      st.map = null;
      return false;
    }
    var map = st.map;
    // Data set before the style finished loading would be lost: re-apply it once the style is ready.
    map.on('load', function () {
      var src = map.getSource('kcline');
      if (src) src.setData(st.lineData);
    });
    map.touchZoomRotate.disableRotation();
    map.touchZoomRotate.enable({ around: 'center' });
    map.scrollZoom.enable({ around: 'center' });
    map.on('sourcedata', function (e) {
      if (e.sourceId === 'omt' && e.tile) { st.tilesOk = Date.now(); checkOnline(); }
    });
    map.on('error', function (e) {
      var src = e && e.sourceId;
      var msg = e && e.error && String(e.error.message || e.error);
      if (window.console) console.warn('map:', src || '', msg);
      if (src === 'omt' || /openfreemap|Failed to fetch|NetworkError|AJAXError/i.test(msg || '')) {
        st.tileErr = Date.now();
        checkOnline();
      }
    });
    els.north.addEventListener('click', function () { if (st.onToggleNorth) st.onToggleNorth(); });
    els.pill.addEventListener('click', function () { if (st.onToggleNorth) st.onToggleNorth(); });
    els.zoomIn.addEventListener('click', function () { zoomBy(1); });
    els.zoomOut.addEventListener('click', function () { zoomBy(-1); });
    window.addEventListener('online', checkOnline);
    window.addEventListener('offline', checkOnline);
    setInterval(checkOnline, 2000);
    return true;
  }

  function checkOnline() {
    if (!st.map) return;
    var now = Date.now();
    var offline = navigator.onLine === false ||
      (st.tileErr > st.tilesOk && now - st.tileErr < 15000) ||
      (!st.tilesOk && now - st.mountedAt > 6000);
    if (offline === st.offline) return;
    st.offline = offline;
    var vis = offline ? 'visible' : 'none';
    ['off-ocean', 'off-land', 'off-border'].forEach(function (id) {
      if (st.map.getLayer(id)) st.map.setLayoutProperty(id, 'visibility', vis);
    });
    st.els.offline.hidden = !offline;
    // The bundled base map only has coastlines and borders: show the region rather than a blank street.
    if (offline && st.map.getZoom() > 10) st.zoomTarget = 10;
  }

  function zoomBy(d) {
    if (!st.map) return;
    var z = (st.zoomTarget !== null ? st.zoomTarget : st.map.getZoom()) + d;
    st.zoomTarget = G.clamp(z, 3, 19);
  }

  function setTheme(dark) {
    st.dark = !!dark;
    if (st.map) st.map.setStyle(style(), { diff: true });
  }

  function setPositions(user, target, distanceKm) {
    // First fix: glide from the overview down to street level.
    if (!st.user && st.map) st.zoomTarget = st.zoom;
    st.user = user;
    st.target = target;
    st.distanceKm = distanceKm;
    st.lineData = { type: 'FeatureCollection', features: [
      { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: greatCircle(user, target, 96) } }] };
    if (st.map && st.map.getSource('kcline')) st.map.getSource('kcline').setData(st.lineData);
    if (st.els) {
      var d = G.formatDistance(distanceKm);
      st.els.badgeLabel.textContent = 'קודש הקודשים · ' + G.ltr(d.value) + ' ' + d.unit;
    }
  }

  function setOnTarget(on) {
    if (on === st.onTarget) return;
    st.onTarget = on;
    if (!st.map || !st.map.getLayer('kc-line')) return;
    var p = st.dark ? PALETTE.dark : PALETTE.light;
    st.map.setPaintProperty('kc-line', 'line-color', on ? p.lineOk : p.line);
    st.map.setPaintProperty('kc-line-glow', 'line-color', on ? p.lineOkGlow : p.lineGlow);
  }

  function resize() { if (st.map) st.map.resize(); }

  /**
   * Called every animation frame while a map view is visible.
   * f = { heading, bearing, northUp, pitch, combined }
   */
  function frame(f) {
    var map = st.map;
    if (!map) return;
    var els = st.els;
    var W = els.canvas.clientWidth, H = els.canvas.clientHeight;
    if (!W || !H) return;
    var rot = f.northUp ? 0 : G.norm360(f.heading);
    var padTop = f.combined || f.northUp ? 0 : Math.round(H * 0.36);
    var cam = {};
    var last = st.last || {};
    if (st.user) {
      if (!last.center || last.center[0] !== st.user[0] || last.center[1] !== st.user[1]) cam.center = st.user;
    }
    if (last.rot === undefined || Math.abs(G.diff180(last.rot, rot)) > 0.02) cam.bearing = rot;
    if (last.pitch === undefined || Math.abs(last.pitch - f.pitch) > 0.05) cam.pitch = f.pitch;
    if (last.padTop !== padTop) cam.padding = { top: padTop, bottom: 0, left: 0, right: 0 };
    if (st.zoomTarget !== null) {
      var z = map.getZoom();
      var nz = z + (st.zoomTarget - z) * 0.25;
      if (Math.abs(st.zoomTarget - nz) < 0.01) { nz = st.zoomTarget; st.zoomTarget = null; }
      cam.zoom = nz;
    }
    var moved = false;
    for (var k in cam) { moved = true; break; }
    if (moved) {
      map.jumpTo(cam);
      st.last = { center: st.user, rot: cam.bearing !== undefined ? rot : last.rot, pitch: cam.pitch !== undefined ? f.pitch : last.pitch, padTop: padTop };
    }

    // compass needle on the north button: its red tip shows where north is on the map
    els.needle.setAttribute('transform', 'rotate(' + (-map.getBearing()).toFixed(1) + ' 20 20)');

    if (f.combined || !st.user) {
      els.me.style.opacity = st.user && !f.combined ? '1' : '0';
      els.beam.style.opacity = '0';
      els.badge.style.opacity = '0';
      els.badgeLabel.style.opacity = '0';
      return;
    }
    // you: dot + view beam (up when the map turns with you, towards your heading when north is up)
    var u = map.project(st.user);
    els.me.style.opacity = '1';
    els.me.style.transform = 'translate(' + u.x.toFixed(1) + 'px,' + u.y.toFixed(1) + 'px)';
    els.beam.style.opacity = '1';
    els.beam.style.transform = 'translate(' + u.x.toFixed(1) + 'px,' + u.y.toFixed(1) + 'px) rotate(' +
      (f.northUp ? G.norm360(f.heading) : 0).toFixed(1) + 'deg)';

    // menorah: at the Temple Mount when it is on screen, otherwise where the line leaves the map
    var pad = 30, TOP_CLEAR = 82;
    var t = map.project(st.target);
    var inside = st.distanceKm < 3 && t.x > pad && t.x < W - pad && t.y > TOP_CLEAR && t.y < H - pad;
    var bx, by;
    if (inside) {
      bx = t.x; by = t.y;
    } else {
      var ahead = map.project(along(st.user, f.bearing, Math.min(st.distanceKm, 1.5)));
      var dx = ahead.x - u.x, dy = ahead.y - u.y, len = Math.sqrt(dx * dx + dy * dy) || 1;
      dx /= len; dy /= len;
      var tt = Infinity;
      if (dx > 1e-6) tt = Math.min(tt, (W - pad - u.x) / dx);
      if (dx < -1e-6) tt = Math.min(tt, (pad - u.x) / dx);
      if (dy > 1e-6) tt = Math.min(tt, (H - pad - u.y) / dy);
      if (dy < -1e-6) tt = Math.min(tt, (TOP_CLEAR - u.y) / dy); // stay below the map buttons
      if (!isFinite(tt) || tt < 0) tt = 0;
      bx = u.x + dx * tt; by = u.y + dy * tt;
    }
    els.badge.style.opacity = '1';
    els.badge.style.transform = 'translate(' + bx.toFixed(1) + 'px,' + by.toFixed(1) + 'px)';
    var lw = els.badgeLabel.offsetWidth;
    var lx = G.clamp(bx - lw / 2, 8, W - lw - 8);
    var ly = by > H - 80 ? by - 58 : by + 28;
    els.badgeLabel.style.opacity = '1';
    els.badgeLabel.style.transform = 'translate(' + lx.toFixed(1) + 'px,' + ly.toFixed(1) + 'px)';
  }

  window.KCMap = {
    ensure: ensure,
    mount: mount,
    setTheme: setTheme,
    setPositions: setPositions,
    setOnTarget: setOnTarget,
    resize: resize,
    frame: frame,
    isMounted: function () { return !!st.map; },
    /** For tests and diagnostics. */
    debug: function () {
      return st.map ? { bearing: st.map.getBearing(), pitch: st.map.getPitch(), zoom: st.map.getZoom(),
        center: st.map.getCenter().toArray(), offline: st.offline, tilesOk: !!st.tilesOk } : null;
    }
  };
})();
