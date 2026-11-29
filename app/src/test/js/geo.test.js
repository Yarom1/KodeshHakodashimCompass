// Unit tests for app/src/main/assets/geo.js. Run with: node --test app/src/test/js/
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const G = require('../../main/assets/geo.js');

const TARGET = [31.7779, 35.2354]; // Even HaShtiya, as used by compass.js

function near(actual, expected, tol, msg) {
  assert.ok(Math.abs(actual - expected) <= tol, `${msg || ''} expected ${expected}±${tol}, got ${actual}`);
}

test('bearing: cardinal directions and symmetry', () => {
  near(G.bearing(0, 0, 10, 0), 0, 1e-9, 'north');
  near(G.bearing(0, 0, 0, 10), 90, 1e-9, 'east along the equator');
  near(G.bearing(10, 0, 0, 0), 180, 1e-9, 'south');
  near(G.bearing(0, 10, 0, 0), 270, 1e-9, 'west');
  for (let b = 0; b < 360; b += 7) {
    // A short step in direction b must have initial bearing b.
    const lat = 31.0, lng = 34.8, d = 0.001;
    const lat2 = lat + d * Math.cos(G.toRad(b));
    const lng2 = lng + d * Math.sin(G.toRad(b)) / Math.cos(G.toRad(lat));
    near(G.bearing(lat, lng, lat2, lng2), b, 0.01, `bearing ${b}`);
  }
});

test('bearing and distance to the Temple Mount from known places', () => {
  // Western Wall plaza: the Holy of Holies is ~160 m to the north-east.
  near(G.bearing(31.7767, 35.2345, ...TARGET), 33, 2);
  near(G.distanceKm(31.7767, 35.2345, ...TARGET) * 1000, 160, 10);
  // Tel Aviv: east-south-east, ~55 km.
  near(G.bearing(32.0853, 34.7818, ...TARGET), 128.5, 0.5);
  near(G.distanceKm(32.0853, 34.7818, ...TARGET), 54.8, 0.5);
  // New York: the great-circle direction is north-east (not east), ~9,170 km.
  near(G.bearing(40.7128, -74.006, ...TARGET), 54, 1.5);
  near(G.distanceKm(40.7128, -74.006, ...TARGET), 9170, 40);
  // Melbourne: north-west.
  const mel = G.bearing(-37.8136, 144.9631, ...TARGET);
  assert.ok(mel > 270 && mel < 300, `Melbourne bearing ${mel}`);
});

test('distance: one degree of latitude is ~111.2 km', () => {
  near(G.distanceKm(10, 20, 11, 20), 111.19, 0.05);
  near(G.distanceKm(31, 35, 31, 35), 0, 1e-12);
});

test('angle helpers wrap correctly', () => {
  assert.equal(G.norm360(-10), 350);
  assert.equal(G.norm360(725), 5);
  assert.equal(G.norm360(360), 0);
  assert.equal(G.diff180(350, 10), 20);
  assert.equal(G.diff180(10, 350), -20);
  assert.equal(G.diff180(0, 180), 180);
  assert.equal(G.diff180(0, -180), 180);
  assert.equal(G.diff180(720, 721), 1);
});

test('cardinal names', () => {
  assert.equal(G.cardinalName(0), 'צפון');
  assert.equal(G.cardinalName(359), 'צפון');
  assert.equal(G.cardinalName(44), 'צפון־מזרח');
  assert.equal(G.cardinalName(128.5), 'דרום־מזרח');
  assert.equal(G.cardinalName(-90), 'מערב');
});

test('distance and accuracy formatting', () => {
  assert.deepEqual(G.formatDistance(0.0456), { value: '46', unit: 'מ׳' });
  assert.deepEqual(G.formatDistance(0.1604), { value: '160', unit: 'מ׳' });
  assert.deepEqual(G.formatDistance(54.78), { value: '54.8', unit: 'ק״מ' });
  assert.deepEqual(G.formatDistance(9170.4), { value: '9,170', unit: 'ק״מ' });
  assert.deepEqual(G.formatDistance(NaN), { value: '—', unit: '' });
  assert.equal(G.formatAccuracy(8.4), '⁦±8⁩ מ׳');
  assert.equal(G.formatAccuracy(2500), '⁦±2.5⁩ ק״מ');
  assert.equal(G.formatAccuracy(-1), '');
});

test('on-target thresholds: recommended defaults and validation', () => {
  // The recommended values are the defaults, also for missing or corrupt stored settings.
  assert.deepEqual(G.THRESHOLDS.enter, 4);
  assert.deepEqual(G.THRESHOLDS.exit, 6.5);
  assert.deepEqual(G.sanitizeThresholds(undefined, undefined), { enter: 4, exit: 6.5 });
  assert.deepEqual(G.sanitizeThresholds('x', null), { enter: 4, exit: 6.5 });
  assert.deepEqual(G.sanitizeThresholds(NaN, Infinity), { enter: 4, exit: 6.5 });
  // Kept in range and on the 0.5° grid.
  assert.deepEqual(G.sanitizeThresholds(0, 0), { enter: 1, exit: 1.5 });
  assert.deepEqual(G.sanitizeThresholds(20, 30), { enter: 10, exit: 15 });
  assert.deepEqual(G.sanitizeThresholds(3.3, 7.26), { enter: 3.5, exit: 7.5 });
  // Exit always stays above entry, so the state cannot flicker.
  assert.deepEqual(G.sanitizeThresholds(5, 5), { enter: 5, exit: 5.5 });
  assert.deepEqual(G.sanitizeThresholds(8, 2), { enter: 8, exit: 8.5 });
  assert.deepEqual(G.sanitizeThresholds(2, 9), { enter: 2, exit: 9 });
  assert.equal(G.formatDeg(4), '⁦4°⁩');
  assert.equal(G.formatDeg(6.5), '⁦6.5°⁩');
});

test('1€ filter: still at rest, follows motion quickly', () => {
  const f = new G.OneEuro(0.9, 0.045, 2.0);
  let t = 0;
  // Jittery but steady input around 100°: output must be much calmer than the input.
  let maxDev = 0;
  for (let i = 0; i < 300; i++) {
    t += 0.02;
    f.sample(100 + (i % 2 ? 0.8 : -0.8), t);
    const v = f.step(0.02);
    if (i > 100) maxDev = Math.max(maxDev, Math.abs(v - 100));
  }
  assert.ok(maxDev < 0.25, `jitter after filtering ${maxDev}`);
  // A steady 90°/s turn: the lag must stay small.
  let v = 0;
  for (let i = 0; i < 100; i++) {
    t += 0.02;
    f.sample(100 + i * 1.8, t);
    v = f.step(0.02);
  }
  near(v, 100 + 99 * 1.8, 6, 'lag while turning');
  // snap() jumps straight to the latest sample.
  f.sample(400, t + 0.02);
  f.snap();
  assert.equal(f.value, 400);
});
