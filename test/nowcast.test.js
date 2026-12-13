import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeEcho, estimateMotion, nowcast, projectArrival, NOWCAST } from '../src/lib/nowcast.js';
import { radarWindowTiles, radarTile, radarKmPerPixel, nowcastFramePair } from '../src/lib/radar.js';
import { headlineFlavor, radarArrival } from '../src/lib/headline.js';

// The rule: rain that is on radar and heading for the point is reported with
// the minutes until it arrives; rain that is not heading for it, or too faint
// to reach the ground, is not.

const W = 256;
// Round storms as [x, y, radius, peak dBZ], fading to 80% of the peak at the rim.
function field(storms, { snow = false } = {}) {
  const dbz = new Uint8Array(W * W);
  const snowMask = new Uint8Array(W * W);
  for (const [sx, sy, r, peak] of storms) {
    for (let y = Math.max(0, Math.floor(sy - r)); y < Math.min(W, sy + r); y++) {
      for (let x = Math.max(0, Math.floor(sx - r)); x < Math.min(W, sx + r); x++) {
        const d = Math.hypot(x - sx, y - sy);
        if (d >= r) continue;
        const v = Math.round(peak * (1 - (0.2 * d) / r));
        if (v > dbz[y * W + x]) dbz[y * W + x] = v;
        if (snow) snowMask[y * W + x] = 1;
      }
    }
  }
  return { dbz, snow: snowMask };
}
const moved = (storms, dx, dy) => storms.map(([x, y, r, p]) => [x + dx, y + dy, r, p]);
const SKY = [
  [60, 128, 25, 45],
  [100, 60, 15, 35],
  [180, 200, 20, 40]
];
const run = (prev, curr, extra) => nowcast({ prev, curr, size: W, gapMin: 20, kmPerPixel: 1, ...extra });

// ── Reading the tile ────────────────────────────────────────────────────────

test('decodeEcho reads dBZ and rain-or-snow from Universal Blue', () => {
  const px = Uint8ClampedArray.from(
    [
      [0, 0, 0, 0], // nothing
      [0xb6, 0xa9, 0x7e, 130], // 8 dBZ, translucent
      [0x88, 0xdd, 0xee, 255], // rain 15
      [0x00, 0xa3, 0xe0, 255], // rain 20
      [0xff, 0xaa, 0x00, 255], // rain 40
      [0xbf, 0xff, 0xff, 255], // snow 10
      [0x2f, 0x6f, 0xff, 255], // snow 40
      [0x12, 0x34, 0x56, 255] // not in the table
    ].flat()
  );
  const { dbz, snow } = decodeEcho(px);
  assert.deepEqual([...dbz], [0, 5, 15, 20, 40, 10, 40, 0]);
  assert.deepEqual([...snow], [0, 0, 0, 0, 0, 1, 1, 0]);
});

test('a translucent pixel is an echo too faint to count, whatever its colour', () => {
  const { dbz } = decodeEcho(Uint8ClampedArray.from([0xff, 0xaa, 0x00, 254]));
  assert.ok(dbz[0] > 0 && dbz[0] < NOWCAST.minDbz);
});

// ── Motion ──────────────────────────────────────────────────────────────────

test('estimateMotion recovers how far the echoes moved', () => {
  for (const [dx, dy] of [
    [10, 0],
    [-7, 5],
    [0, 0],
    [23, -17],
    [0, 30],
    [3.5, 1]
  ]) {
    const m = estimateMotion(field(SKY).dbz, field(moved(SKY, dx, dy)).dbz, W);
    assert.ok(m, `no motion for ${dx},${dy}`);
    assert.ok(Math.abs(m.dx - dx) < 0.6 && Math.abs(m.dy - dy) < 0.6, `${dx},${dy} came back ${m.dx},${m.dy}`);
  }
});

test('estimateMotion declines to guess', () => {
  const empty = new Uint8Array(W * W);
  assert.equal(estimateMotion(empty, empty, W), null, 'no echo at all');
  const speck = field([[128, 128, 4, 40]]).dbz;
  assert.equal(estimateMotion(speck, speck, W), null, 'too little echo to track');
  // Different storms in different places: nothing slid from one to the other.
  const a = field([[70, 70, 22, 45]]).dbz;
  const b = field([[190, 180, 9, 30], [120, 200, 12, 50], [150, 90, 16, 35]]).dbz;
  assert.equal(estimateMotion(a, b, W), null, 'unrelated frames');
  // Faster than the search reaches: no answer beats a wrong one.
  assert.equal(estimateMotion(field(SKY).dbz, field(moved(SKY, 60, 0)).dbz, W), null, 'beyond the search');
});

test('thin echo under 15 dBZ does not steer the motion', () => {
  // A wide faint sheet sits still while the real storms move.
  const sheet = [[128, 128, 120, 14]];
  const prev = field([...sheet, ...SKY]).dbz;
  const curr = field([...sheet, ...moved(SKY, 12, 4)]).dbz;
  const m = estimateMotion(prev, curr, W);
  assert.ok(Math.abs(m.dx - 12) < 0.6 && Math.abs(m.dy - 4) < 0.6, `${m.dx},${m.dy}`);
});

// ── Arrival ─────────────────────────────────────────────────────────────────

test('a storm heading for the point arrives when its edge gets there', () => {
  // West of centre, moving east at 10 px per 20 min: 0.5 px (0.5 km) a minute.
  // Its edge is 25 px from the point, and five pixels of it must be over the
  // point's block, so about 27 px to travel.
  const storms = [[78, 128, 25, 45], [100, 40, 15, 35], [180, 215, 20, 40]];
  const r = run(field(moved(storms, -10, 0)), field(storms));
  assert.equal(r.arriving, true);
  assert.ok(r.leadMin >= 50 && r.leadMin <= 55, `lead ${r.leadMin}`);
  assert.equal(r.kind, 'rain');
  assert.equal(r.from, 'west');
  assert.ok(Math.abs(r.speedKmh - 30) < 2, `speed ${r.speedKmh}`);
  assert.ok(r.distanceKm > 24 && r.distanceKm < 29, `distance ${r.distanceKm}`);
  assert.ok(r.dbz >= NOWCAST.minDbz);
});

test('the lead shortens as the storm closes in', () => {
  const at = (x) => {
    const storms = [[x, 128, 25, 45], [100, 40, 15, 35], [180, 215, 20, 40]];
    return run(field(moved(storms, -10, 0)), field(storms)).leadMin;
  };
  const leads = [82, 90, 96].map(at);
  assert.ok(leads[0] > leads[1] && leads[1] > leads[2], leads.join(' > '));
  assert.ok(leads[2] <= 20, `nearly here: ${leads[2]}`);
});

test('a storm that will pass to one side is not announced', () => {
  // Same storm, but moving due north: it never crosses the point.
  const storms = [[70, 150, 25, 45], [200, 60, 15, 35], [190, 215, 20, 40]];
  const r = run(field(moved(storms, 0, 10)), field(storms));
  assert.equal(r.arriving, false);
  assert.equal(r.from, 'south');
});

test('a storm sitting still next to the point never arrives', () => {
  const storms = [[80, 128, 25, 45], [100, 40, 15, 35], [180, 215, 20, 40]];
  const r = run(field(storms), field(storms));
  assert.deepEqual(r, { arriving: false, speedKmh: r.speedKmh, from: null });
  assert.ok(r.speedKmh < 1);
});

test('rain beyond the hour is left to the forecast', () => {
  const storms = [[40, 128, 25, 45], [100, 40, 15, 35], [180, 215, 20, 40]]; // edge ~65 px out at 0.5 px/min
  assert.equal(run(field(moved(storms, -10, 0)), field(storms)).arriving, false);
});

test('echo too faint to reach the ground is not announced, however directly it comes', () => {
  // Peak just under the threshold, straight at the point. Solid storms elsewhere give the motion.
  const faint = [78, 128, 25, NOWCAST.minDbz - 1];
  const rest = [[100, 40, 15, 35], [180, 215, 20, 40], [40, 220, 20, 45]];
  const r = run(field(moved([faint, ...rest], -10, 0)), field([faint, ...rest]));
  assert.equal(r.arriving, false);
  // The same echo a little stronger is announced.
  const solid = [78, 128, 25, 45];
  assert.equal(run(field(moved([solid, ...rest], -10, 0)), field([solid, ...rest])).arriving, true);
});

test('a few stray pixels on course are not a storm', () => {
  const rest = [[100, 40, 15, 35], [180, 215, 20, 40], [40, 220, 20, 45]];
  const curr = field(rest);
  const prev = field(moved(rest, -10, 0));
  for (const f of [prev, curr]) f.dbz[128 * W + 100 + (f === prev ? -10 : 0)] = 50; // one hot pixel, moving with them
  assert.equal(run(prev, curr).arriving, false);
});

test('solid echo already over the point is "overhead", not "arriving"', () => {
  const storms = [[120, 128, 25, 45], ...SKY];
  assert.deepEqual(run(field(moved(storms, -10, 0)), field(storms)), { overhead: true });
});

test('snow on radar arrives as snow', () => {
  const storms = [[78, 128, 25, 45], [100, 40, 15, 40], [180, 215, 20, 40]];
  const r = run(field(moved(storms, -10, 0), { snow: true }), field(storms, { snow: true }));
  assert.equal(r.arriving, true);
  assert.equal(r.kind, 'snow');
});

test('nowcast says nothing without two frames, a gap and a scale', () => {
  const f = field(SKY);
  assert.equal(nowcast({ prev: null, curr: f, size: W, gapMin: 20, kmPerPixel: 1 }), null);
  assert.equal(nowcast({ prev: f, curr: f, size: W, gapMin: 0, kmPerPixel: 1 }), null);
  assert.equal(nowcast({ prev: f, curr: f, size: W, gapMin: 20, kmPerPixel: NaN }), null);
  assert.equal(projectArrival({ curr: f, size: W, motion: null, gapMin: 20, kmPerPixel: 1 }), null);
  const empty = { dbz: new Uint8Array(W * W), snow: new Uint8Array(W * W) };
  assert.equal(run(empty, empty), null, 'clear radar: no motion to speak of');
});

// ── The window of tiles ─────────────────────────────────────────────────────

test('radarWindowTiles tiles a window centred on the point, with no gaps', () => {
  for (const [lat, lon] of [[35.6, -97.7], [51.5074, -0.1278], [0, 0], [-33.9, 151.2], [64.1, -21.9], [35, 179.99], [35, -179.99]]) {
    const tiles = radarWindowTiles(lat, lon);
    assert.ok(tiles.length >= 1 && tiles.length <= 4, `${tiles.length} tiles`);
    const covered = new Uint8Array(W * W);
    for (const t of tiles) {
      assert.ok(Number.isInteger(t.x) && t.x >= 0 && t.x < 128 && t.y >= 0 && t.y < 128, `tile ${t.x},${t.y}`);
      for (let y = Math.max(0, t.top); y < Math.min(W, t.top + 256); y++) {
        for (let x = Math.max(0, t.left); x < Math.min(W, t.left + 256); x++) covered[y * W + x]++;
      }
    }
    assert.ok(covered.every((c) => c === 1), `gap or overlap at ${lat},${lon}`);
    // The point itself lands on the window's centre pixel.
    const home = radarTile(lat, lon);
    const own = tiles.find((t) => t.x === home.x && t.y === home.y);
    assert.deepEqual([own.left + home.px, own.top + home.py], [128, 128]);
  }
});

test('radarWindowTiles wraps east-west and stops at the top of the map', () => {
  const east = radarWindowTiles(35, 179.99).map((t) => t.x);
  assert.ok(east.includes(127) && east.includes(0), `columns ${east}`);
  const top = radarWindowTiles(85, 10);
  assert.ok(top.every((t) => t.y >= 0));
  assert.ok(top.some((t) => t.top > 0), 'the window hangs off the top of the map');
});

test('radarKmPerPixel is about a kilometre at mid-latitudes', () => {
  assert.ok(Math.abs(radarKmPerPixel(0) - 1.223) < 0.001);
  assert.ok(Math.abs(radarKmPerPixel(35.5) - 0.996) < 0.005);
});

test('nowcastFramePair compares the latest frame with one 20 minutes back', () => {
  const f = (time) => ({ host: 'h', path: `/${time}`, time });
  const tenMin = [0, 600, 1200, 1800, 2400].map(f);
  assert.deepEqual(nowcastFramePair(tenMin), { prev: f(1200), curr: f(2400) });
  // A frame missing: the nearest to 20 minutes within 10-30, the earlier on a tie.
  assert.deepEqual(nowcastFramePair([0, 600, 1800, 2400].map(f)), { prev: f(600), curr: f(2400) });
  assert.deepEqual(nowcastFramePair([0, 1500, 1800, 2400].map(f)), { prev: f(1500), curr: f(2400) });
  assert.deepEqual(nowcastFramePair([0, 600, 2400].map(f)), { prev: f(600), curr: f(2400) });
  assert.equal(nowcastFramePair([0, 2400].map(f)), null, 'only one 40 minutes back');
  assert.equal(nowcastFramePair([f(0)]), null);
  assert.equal(nowcastFramePair([]), null);
  assert.equal(nowcastFramePair(null), null);
});

// ── What the card says ──────────────────────────────────────────────────────

const NOW = Date.parse('2026-12-13T21:10:00Z');
const frameAt = (minAgo) => new Date(NOW - minAgo * 60000).toISOString();
const arriving = (over) => ({ arriving: true, leadMin: 30, kind: 'rain', dbz: 35, distanceKm: 20, speedKmh: 40, from: 'west', observedAt: frameAt(10), ...over });

test('radarArrival counts the lead from now, not from the radar frame', () => {
  assert.deepEqual(radarArrival(arriving(), NOW, 60), { kind: 'rain', leadMin: 20, distanceKm: 20, from: 'west' });
  assert.equal(radarArrival(arriving({ observedAt: frameAt(0) }), NOW, 60).leadMin, 30);
  assert.equal(radarArrival(arriving({ leadMin: 5 }), NOW, 60).leadMin, 0, 'due five minutes ago: any moment');
});

test('radarArrival drops a nowcast that is stale, overdue or has nothing coming', () => {
  assert.equal(radarArrival(arriving({ observedAt: frameAt(31) }), NOW, 60), null, 'frame over 30 min old');
  assert.equal(radarArrival(arriving({ leadMin: 5, observedAt: frameAt(21) }), NOW, 60), null, 'due 16 minutes ago');
  assert.ok(radarArrival(arriving({ leadMin: 5, observedAt: frameAt(20) }), NOW, 60), 'due 15 minutes ago still stands');
  assert.equal(radarArrival({ arriving: false, observedAt: frameAt(5) }, NOW, 60), null);
  assert.equal(radarArrival({ overhead: true, observedAt: frameAt(5) }, NOW, 60), null);
  assert.equal(radarArrival(arriving({ observedAt: undefined }), NOW, 60), null);
  assert.equal(radarArrival(arriving({ observedAt: 'not a date' }), NOW, 60), null);
  assert.equal(radarArrival(null, NOW, 60), null);
});

test('radarArrival calls it snow from the radar or from the cold', () => {
  assert.equal(radarArrival(arriving({ kind: 'snow' }), NOW, 40).kind, 'snow');
  assert.equal(radarArrival(arriving(), NOW, 34).kind, 'snow');
  assert.equal(radarArrival(arriving(), NOW, 35).kind, 'rain');
  assert.equal(radarArrival(arriving(), NOW, undefined).kind, 'rain');
});

const TZ = 'America/Chicago';
const benign = { weather_code: 1, precipitation: 0, wind_speed_10m: 5, wind_gusts_10m: 9, relative_humidity_2m: 55, temperature_2m: 70, dew_point_2m: 48 };
const naive = (d) => {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
};
// A 15-minute forecast, dry but for 2 mm of rain `onsetMin` from the real now.
function forecast(onsetMin) {
  const b = new Date(new Date().toLocaleString('en-US', { timeZone: TZ }));
  const m = { time: [], precipitation: [], weather_code: [] };
  for (let t = 0; t <= 180; t += 15) {
    m.time.push(naive(new Date(b.getTime() + t * 60000)));
    m.precipitation.push(t === onsetMin ? 2 : 0);
    m.weather_code.push(t === onsetMin ? 61 : 1);
  }
  return m;
}
const flavor = (opts) => headlineFlavor({ current: { ...benign }, air: { us_aqi: 25 }, hourly: {}, timeZone: TZ, effCode: 1, nowMs: NOW, ...opts });

test('radar raises the heads-up when the forecast is still dry', () => {
  assert.equal(flavor({}).label, 'Quite dry');
  assert.deepEqual(flavor({ nowcast: arriving() }), {
    label: 'Rain imminent',
    effect: null,
    detail: 'On radar 12 mi to the west, about 20 min out'
  });
  assert.equal(flavor({ nowcast: arriving({ leadMin: 55 }) }).label, 'Rain incoming');
});

test('radar brings the heads-up forward when it says sooner than the forecast', () => {
  const late = forecast(120);
  assert.equal(flavor({ minutely: late }).label, 'Rain approaching');
  const f = flavor({ minutely: late, nowcast: arriving() });
  assert.equal(f.label, 'Rain imminent');
  assert.match(f.detail, /^On radar/);
});

test('the forecast keeps the heads-up when it says sooner than radar', () => {
  const f = flavor({ minutely: forecast(15), nowcast: arriving({ leadMin: 60, observedAt: frameAt(0) }) });
  assert.equal(f.label, 'Rain imminent');
  assert.match(f.detail, /forecast/);
});

test('a nowcast with nothing arriving leaves the headline as it was', () => {
  for (const nc of [null, undefined, { arriving: false, observedAt: frameAt(5) }, { overhead: true, observedAt: frameAt(5) }, arriving({ observedAt: frameAt(45) })]) {
    assert.equal(flavor({ nowcast: nc }).label, 'Quite dry');
    assert.equal(flavor({ minutely: forecast(120), nowcast: nc }).label, 'Rain approaching');
  }
});

test('radar does not announce rain that is already showing', () => {
  const f = headlineFlavor({ current: { ...benign, weather_code: 61, precipitation: 1 }, air: null, hourly: {}, timeZone: TZ, effCode: 61, nowMs: NOW, nowcast: arriving() });
  assert.equal(f, null); // and no "dry" word while it rains
});

test('the radar heads-up takes the snow and storm words, and the card\'s units', () => {
  assert.equal(flavor({ nowcast: arriving({ kind: 'snow' }) }).label, 'Snow imminent');
  assert.equal(flavor({ current: { ...benign, temperature_2m: 30, dew_point_2m: 20 }, nowcast: arriving() }).label, 'Snow imminent');
  // The forecast expects a thunderstorm later; radar shows it nearly here.
  const storm = forecast(120);
  storm.weather_code[8] = 95;
  assert.equal(flavor({ minutely: storm, nowcast: arriving() }).label, 'Storm imminent');
  assert.equal(flavor({ nowcast: arriving(), units: 'metric' }).detail, 'On radar 20 km to the west, about 20 min out');
  assert.equal(flavor({ nowcast: arriving({ from: null, leadMin: 12 }) }).detail, 'On radar 12 mi away, minutes out');
});

test('smoke and dust still outrank a radar heads-up', () => {
  assert.equal(flavor({ air: { us_aqi: 180 }, nowcast: arriving() }).label, 'Smoky haze');
});
