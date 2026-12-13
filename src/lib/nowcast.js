// A radar nowcast: when will the rain that is on radar now reach this point?
//
// The forecast model (Open-Meteo) is the card's only look ahead, and it runs
// behind the sky. A shower that formed after the last model run is on radar
// long before it is in the forecast. RainViewer used to publish its own
// nowcast frames; since 2026 its public API returns none, only the past two
// hours of real frames. This works the nowcast out from those: track how the
// echoes moved between two frames, assume they keep moving that way, and see
// whether anything arrives over the point in the next hour.
//
// This is plain extrapolation. It does not grow or decay a storm, so it is
// only trusted an hour out, and only for echoes solid enough to mean rain at
// the ground. Everything here is pure: grids in, a reading out, no DOM, no
// clock. fetchNowcast in radar.js feeds it from tiles.

// Universal Blue, the fully opaque part of the ramp, one colour per dBZ from
// the first dBZ listed (rainviewer.com/files/rainviewer_api_colors_table.csv).
// Below these the tile is translucent and the colour does not survive a canvas
// exactly, so a translucent pixel is "a weak echo" and nothing more. The top
// of each ramp repeats one colour; the first dBZ that uses it wins.
const RAIN_FROM = 15;
const RAIN_RAMP =
  '88ddee 6cd1eb 51c5e8 36bae5 1baee2 00a3e0 009ad5 0091ca 0088bf 007fb4 0077aa 0070a3 00699c 006295 005b8e 005588 005180 004e78 004a70 004768 ' +
  'ffee00 ffe000 ffd200 ffc500 ffb700 ffaa00 ff9f00 ff9500 ff8b00 ff8100 ff4400 f23600 e62800 d91b00 cd0d00 c10000 a80000 8f0000 760000 5d0000 ' +
  'ffaaff ff9fff ff95ff ff8bff ff81ff ff77ff ff6cff ff62ff ff58ff ff4eff ffffff 00ff00';
const SNOW_FROM = 10;
const SNOW_RAMP =
  'bfffff b8f8ff b2f2ff abebff a5e5ff 9fdfff 98d8ff 92d2ff 8bcbff 85c5ff 7fbfff 78b8ff 72b2ff 6babff 65a5ff 5f9fff 5b9bff 5898ff 5595ff 5292ff ' +
  '4f8fff 4b8bff 4888ff 4585ff 4282ff 3f7fff 3b7bff 3878ff 3575ff 3272ff 2f6fff 2b6bff 2868ff 2565ff 2262ff 1f5fff 1b5bff 1858ff 1555ff 1252ff ' +
  '0f4fff 0c4bff 0948ff 0645ff 0242ff 003fff 003bff 0038ff 0035ff 0032ff 002fff 002bff 0028ff 0025ff 0022ff 001fff 001bff 0018ff 0015ff 0012ff ' +
  '000fff 000cff 0009ff 0006ff 0002ff 0000ff';

const COLOR_DBZ = new Map(); // 0xRRGGBB -> dBZ, negative for the snow ramp
RAIN_RAMP.split(' ').forEach((hex, i) => COLOR_DBZ.set(parseInt(hex, 16), RAIN_FROM + i));
SNOW_RAMP.split(' ').forEach((hex, i) => COLOR_DBZ.set(parseInt(hex, 16), -(SNOW_FROM + i)));

const WEAK_DBZ = 5; // what a translucent pixel is counted as: an echo, too faint to act on

// The tuning. Backtested in Dec 2026 on 22 days of archived US radar (13 in
// December, 9 stormy ones in May) against 5-minute reports from 31 airport
// stations in and around Oklahoma, each time a station was dry. With these
// numbers 85% of its calls were followed by rain at the station within 90
// minutes, and 73% within 20 minutes of the time it gave. At 20 dBZ only 43-69%
// were: faint echo is often virga, or not rain at all. It called ahead of 37%
// of the times rain began, typically by 39 minutes; the rest was mostly rain
// too light to pass the threshold or rain that formed overhead.
export const NOWCAST = {
  minDbz: 30, // an arriving echo counts from here; fainter ones too often dry up before the ground
  minPixels: 13, // of the 25 pixels (about 5 km square) that will be over the point
  maxLeadMin: 60, // extrapolation is not trusted further out
  stepMin: 5,
  maxShift: 44, // pixels searched between the two frames; finds motion up to about 120 km/h at a 20 min gap
  minEcho: 40 // coarse cells of echo needed in each frame before motion is believed
};

// Decode RGBA pixels (row-major, 4 bytes each) into { dbz, snow }: `dbz` is a
// Uint8Array, 0 for no echo; `snow` marks pixels drawn on the snow ramp. An
// opaque colour that is not in the table reads as no echo, so a palette change
// turns the nowcast off instead of making it guess.
export function decodeEcho(rgba) {
  const n = rgba.length >> 2;
  const dbz = new Uint8Array(n);
  const snow = new Uint8Array(n);
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    const a = rgba[p + 3];
    if (a === 0) continue;
    if (a < 255) {
      dbz[i] = WEAK_DBZ;
      continue;
    }
    const v = COLOR_DBZ.get((rgba[p] << 16) | (rgba[p + 1] << 8) | rgba[p + 2]);
    if (v === undefined) continue;
    if (v < 0) {
      dbz[i] = -v;
      snow[i] = 1;
    } else {
      dbz[i] = v;
    }
  }
  return { dbz, snow };
}

// Shrink a square field by averaging f x f blocks. Echoes under 15 dBZ are
// left out: thin haze around a storm drifts and flickers and only blurs the
// match.
function coarsen(dbz, size, f) {
  const n = Math.floor(size / f);
  const out = new Float32Array(n * n);
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      let s = 0;
      for (let j = 0; j < f; j++) {
        for (let i = 0; i < f; i++) {
          const v = dbz[(f * y + j) * size + f * x + i];
          if (v >= 15) s += v;
        }
      }
      out[y * n + x] = s / (f * f);
    }
  }
  return out;
}

// Mean difference between `b` and `a` slid by (sx, sy), over b's rows and
// columns lo..hi. A hair of preference for the smaller shift breaks ties on a
// field that looks the same under several.
function shiftCost(a, b, n, lo, hi, sx, sy) {
  let sum = 0;
  for (let y = lo; y < hi; y++) {
    const rb = y * n;
    const ra = (y - sy) * n - sx;
    for (let x = lo; x < hi; x++) sum += Math.abs(b[rb + x] - a[ra + x]);
  }
  return sum * (1 + 1e-6 * Math.hypot(sx, sy));
}

// How far the echoes moved from `prev` to `curr`, both `size` x `size` dBZ
// fields of the same place: { dx, dy } in pixels (x east, y south), or null
// when there is too little echo to tell, or no shift explains the change
// better than chance.
//
// Block matching: slide the earlier frame over the later one and keep the
// shift with the smallest mean difference. It is scored on the middle of the
// later frame only, so every shift is judged on the same pixels and a big
// shift cannot win by sliding the storm off the edge. The search runs on a
// quarter-size copy first, then settles the answer on a half-size one, which
// costs about a fiftieth of searching the half-size copy outright.
export function estimateMotion(prev, curr, size, { maxShift = NOWCAST.maxShift, minEcho = NOWCAST.minEcho } = {}) {
  const q = size >> 2; // quarter-size grid
  const h = size >> 1; // half-size grid
  // The margin every shift stays inside, on each grid.
  const mq = Math.min(Math.ceil(maxShift / 4), (q >> 1) - 2);
  const mh = 2 * mq + 2;
  if (mq < 1 || h - 2 * mh < 4) return null;
  const a4 = coarsen(prev, size, 4);
  const b4 = coarsen(curr, size, 4);

  let echoA = 0;
  let echoB = 0;
  let energy = 0;
  for (let i = 0; i < a4.length; i++) if (a4[i] > 0) echoA++;
  for (let y = mq; y < q - mq; y++) {
    for (let x = mq; x < q - mq; x++) {
      if (b4[y * q + x] > 0) echoB++;
      energy += b4[y * q + x];
    }
  }
  if (echoA < minEcho || echoB < minEcho) return null;

  let best = Infinity;
  let bx = 0;
  let by = 0;
  for (let sy = -mq; sy <= mq; sy++) {
    for (let sx = -mq; sx <= mq; sx++) {
      const c = shiftCost(a4, b4, q, mq, q - mq, sx, sy);
      if (c < best) {
        best = c;
        bx = sx;
        by = sy;
      }
    }
  }
  // The match has to mean something: two unrelated fields still have a best
  // shift. Require it to explain a good part of what is there.
  if (!(energy > 0) || best > 0.6 * energy) return null;
  // Pinned to the edge of the search: the true shift is probably beyond it.
  if (Math.abs(bx) === mq || Math.abs(by) === mq) return null;

  // Settle it on the half-size grid, within a cell or so of the coarse answer.
  const a2 = coarsen(prev, size, 2);
  const b2 = coarsen(curr, size, 2);
  const R = 2;
  const span = 2 * R + 3; // one extra ring so the parabola always has neighbours
  const cost = new Float64Array(span * span);
  const cx = 2 * bx;
  const cy = 2 * by;
  let fbest = Infinity;
  let fx = 0;
  let fy = 0;
  for (let j = -R - 1; j <= R + 1; j++) {
    for (let i = -R - 1; i <= R + 1; i++) {
      const c = shiftCost(a2, b2, h, mh, h - mh, cx + i, cy + j);
      cost[(j + R + 1) * span + i + R + 1] = c;
      if (Math.abs(i) <= R && Math.abs(j) <= R && c < fbest) {
        fbest = c;
        fx = i;
        fy = j;
      }
    }
  }
  // Fit a parabola through the neighbours for a sub-cell answer.
  const at = (i, j) => cost[(j + R + 1) * span + i + R + 1];
  const refine = (l, c, r) => {
    const d = l - 2 * c + r;
    return d > 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (l - r)) / d)) : 0;
  };
  const sx = cx + fx + refine(at(fx - 1, fy), fbest, at(fx + 1, fy));
  const sy = cy + fy + refine(at(fx, fy - 1), fbest, at(fx, fy + 1));
  return { dx: 2 * sx, dy: 2 * sy };
}

// Echo solid enough to count, in the 5x5 block around (cx, cy).
function sampleBlock(echo, size, cx, cy, minDbz) {
  let count = 0;
  let snow = 0;
  let max = 0;
  for (let y = cy - 2; y <= cy + 2; y++) {
    if (y < 0 || y >= size) continue;
    for (let x = cx - 2; x <= cx + 2; x++) {
      if (x < 0 || x >= size) continue;
      const v = echo.dbz[y * size + x];
      if (v >= minDbz) {
        count++;
        if (echo.snow[y * size + x]) snow++;
        if (v > max) max = v;
      }
    }
  }
  return { count, snow, max };
}

const COMPASS = ['north', 'northeast', 'east', 'southeast', 'south', 'southwest', 'west', 'northwest'];

// The nowcast for the centre of two radar windows of the same place.
//
//   prev, curr  { dbz, snow } from decodeEcho, `size` x `size`, centre = the point
//   gapMin      minutes between the two frames
//   kmPerPixel  ground size of a pixel here
//
// Returns null when nothing can be said (too little echo, no clear motion), or
//   { overhead: true }                       solid echo is already over the point
//   { arriving: false, speedKmh, from }      echoes are moving, none on course within the hour
//   { arriving: true, leadMin, kind, dbz, distanceKm, speedKmh, from }
// `leadMin` counts from the later frame's time, not from now. `from` is the
// compass direction the echoes come from. `kind` is 'snow' when most of the
// arriving echo is drawn as snow, else 'rain'.
export function nowcast({ prev, curr, size, gapMin, kmPerPixel, tuning = NOWCAST }) {
  if (!prev || !curr || !(gapMin > 0) || !(kmPerPixel > 0)) return null;
  const c = size >> 1;
  if (sampleBlock(curr, size, c, c, tuning.minDbz).count >= tuning.minPixels) return { overhead: true };
  const motion = estimateMotion(prev.dbz, curr.dbz, size, tuning);
  return projectArrival({ curr, size, motion, gapMin, kmPerPixel, tuning });
}

// The second half of nowcast(), for a caller that already has the motion:
// carry `curr` along `motion` ({ dx, dy } pixels per `gapMin`) and report what
// reaches the centre. Does not check for echo already overhead.
export function projectArrival({ curr, size, motion, gapMin, kmPerPixel, tuning = NOWCAST }) {
  if (!motion) return null;
  const { minDbz, minPixels, maxLeadMin, stepMin } = tuning;
  const c = size >> 1;
  const vx = motion.dx / gapMin; // pixels per minute
  const vy = motion.dy / gapMin;
  const speedKmh = Math.hypot(vx, vy) * kmPerPixel * 60;
  // Where it comes from: opposite the motion. Screen y runs south.
  const from = speedKmh < 3 ? null : COMPASS[Math.round(((Math.atan2(-vx, vy) * 180) / Math.PI + 360) / 45) % 8];

  for (let lead = stepMin; lead <= maxLeadMin; lead += stepMin) {
    // What will be over the point in `lead` minutes is upstream by that much now.
    const x = Math.round(c - vx * lead);
    const y = Math.round(c - vy * lead);
    if (x < 2 || y < 2 || x >= size - 2 || y >= size - 2) break;
    const s = sampleBlock(curr, size, x, y, minDbz);
    if (s.count >= minPixels) {
      return {
        arriving: true,
        leadMin: lead,
        kind: s.snow * 2 > s.count ? 'snow' : 'rain',
        dbz: s.max,
        distanceKm: Math.hypot(x - c, y - c) * kmPerPixel,
        speedKmh,
        from
      };
    }
  }
  return { arriving: false, speedKmh, from };
}
