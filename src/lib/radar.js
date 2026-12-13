// Global "raining now" from live weather radar (RainViewer public API — keyless,
// CORS-enabled). Open-Meteo is a forecast model and misses/mistimes localized
// precip; for US points we trust NWS station observations, but elsewhere there's
// no ground truth. RainViewer's radar mosaic covers most of the populated world,
// so when there's an echo over a card's coordinates we can surface precip the
// model missed. Browser-only — it samples a radar tile pixel via canvas; any
// failure (tainted canvas, no echo, no DOM, network) resolves to null, leaving
// the model/observation untouched. Radar can't reliably tell rain from snow, so
// the caller decides type by temperature; and "no echo" can also mean "no radar
// coverage", so radar only ADDS precip, never suppresses it.
//
// Outside a browser: the tile maths (radarTile, echoPatchOrigin, radarTileUrl),
// summarizeEcho and radarReading are pure, so a server can fetch the frame
// with fetchRadarFrame, download the PNG, decode the 3x3 patch itself, and get
// the same reading the card gets. Only sampleTile needs a canvas.

import { decodeEcho, nowcast, NOWCAST } from './nowcast.js';
import { baseOf, cacheFor, checkDeadline, alreadyAborted, ttlMap, initFor, headerTimeout, withDeadline } from './fetchTimeout.js';

const MAPS_TTL_MS = 4 * 60 * 1000; // the frame list refreshes ~every 10 min
const RADAR_Z = 7; // ~1 km/pixel at 256-px tiles — matches radar's native resolution
const ALPHA_ON = 40; // pixel alpha above this counts as a radar echo
// RainViewer colour scheme 2, "Universal Blue". Pinned because the strong-echo
// test below decodes its exact colours. (Requests for scheme 4 were found to be
// served as Universal Blue anyway, Oct 2026.)
const COLOR_SCHEME = 2;
const TILE_PX = 256;
const RAINVIEWER_BASE = 'https://api.rainviewer.com';
const mapsCache = ttlMap(MAPS_TTL_MS);

// Universal Blue colours for 40 dBZ and up, rain and snow ramps, from
// RainViewer's published table (rainviewer.com/files/rainviewer_api_colors_table.csv).
// None of them appears anywhere below 40 dBZ, and all are fully opaque. Alpha
// alone can't measure this: it saturates at 255 from 15 dBZ. A colour not in
// this set never counts as strong, so a palette change fails toward "dry".
export const STRONG_DBZ = 40;
const STRONG_COLORS = new Set([
  0x0000ff, 0x0002ff, 0x0006ff, 0x0009ff, 0x000cff, 0x000fff, 0x0012ff, 0x0015ff, 0x0018ff, 0x001bff,
  0x001fff, 0x0022ff, 0x0025ff, 0x0028ff, 0x002bff, 0x002fff, 0x0032ff, 0x0035ff, 0x0038ff, 0x003bff,
  0x003fff, 0x00ff00, 0x0242ff, 0x0645ff, 0x0948ff, 0x0c4bff, 0x0f4fff, 0x1252ff, 0x1555ff, 0x1858ff,
  0x1b5bff, 0x1f5fff, 0x2262ff, 0x2565ff, 0x2868ff, 0x2b6bff, 0x2f6fff, 0x5d0000, 0x760000, 0x8f0000,
  0xa80000, 0xc10000, 0xcd0d00, 0xd91b00, 0xe62800, 0xf23600, 0xff4400, 0xff4eff, 0xff58ff, 0xff62ff,
  0xff6cff, 0xff77ff, 0xff8100, 0xff81ff, 0xff8b00, 0xff8bff, 0xff9500, 0xff95ff, 0xff9f00, 0xff9fff,
  0xffaa00, 0xffaaff, 0xffffff
]);

// Summarise a 3×3 RGBA patch as { precip, intensity, strong } (pure; testable).
export function summarizeEcho(data) {
  let filled = 0;
  let maxA = 0;
  let strong = false;
  for (let i = 0; i + 3 < data.length; i += 4) {
    const a = data[i + 3];
    if (a > ALPHA_ON) {
      filled++;
      if (a > maxA) maxA = a;
    }
    if (a === 255 && STRONG_COLORS.has((data[i] << 16) | (data[i + 1] << 8) | data[i + 2])) strong = true;
  }
  if (filled === 0) return { precip: false, strong: false };
  // Broad, solid echo over the point → moderate; a sliver → light.
  const intensity = filled >= 6 && maxA > 160 ? 'moderate' : 'light';
  return { precip: true, intensity, strong };
}

// The public maps index, read through `pick` and cached under `key`, or null
// on any failure, timeouts included.
async function fetchMaps(opts, key, pick) {
  checkDeadline(opts);
  if (alreadyAborted(opts)) return null;
  const base = baseOf(opts, RAINVIEWER_BASE);
  const cache = cacheFor(opts, { shared: mapsCache, name: 'radar', base, ttlMs: MAPS_TTL_MS });
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  // Its own abort rather than fetchWithTimeout's, because this one also
  // bounds reading the body: 8 s, or the caller's timeoutMs instead. A
  // caller's signal aborts it too.
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts?.timeoutMs ?? 8000);
  const outer = opts?.signal;
  const fromCaller = () => ctrl.abort(outer.reason);
  if (outer) {
    if (outer.aborted) fromCaller();
    else outer.addEventListener('abort', fromCaller, { once: true });
  }
  const aborted = new Promise((_, reject) => ctrl.signal.addEventListener('abort', () => reject(ctrl.signal.reason), { once: true }));
  aborted.catch(() => {});
  try {
    const { fetch: fetchImpl = fetch, ...init } = initFor(opts);
    // Raced, so a custom fetch or a body that ignores the signal still ends.
    const res = await Promise.race([fetchImpl(`${base}/public/weather-maps.json`, { ...init, signal: ctrl.signal }), aborted]);
    const meta = await Promise.race([res.json(), aborted]);
    return cache.set(key, pick(meta));
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener('abort', fromCaller);
  }
}

const framesOf = (meta) =>
  meta?.host ? (meta.radar?.past || []).map((f) => ({ host: meta.host, path: f.path, time: f.time })) : [];

// Latest radar frame { host, path, time } from the public maps index, cached,
// or null on any failure, timeouts included. Optional { baseUrl, headers,
// fetch, cache, signal, timeoutMs } (see fetchTimeout.js); baseUrl replaces
// https://api.rainviewer.com.
export function fetchRadarFrame(opts) {
  return fetchMaps(opts, 'frame', (meta) => framesOf(meta).at(-1) ?? null);
}

// Every past frame the index lists, oldest first (about two hours at 10 min
// steps), or null on any failure. Same options as fetchRadarFrame, and cached
// beside it.
export function fetchRadarFrames(opts) {
  return fetchMaps(opts, 'frames', framesOf);
}

// Web-Mercator (slippy-map) tile { z, x, y } holding a coordinate, and the
// pixel { px, py } inside that 256-px tile. Latitude is clamped to ±85 and
// the tile indices to the grid, so the antimeridian (lon 180 gives fx === n)
// and the poles don't ask for an out-of-range tile that 404s. The pixel is
// clamped to 0-255 as well: lon 180 used to give px 256, which only worked
// because sampleTile clamps its patch to the image.
export function radarTile(latitude, longitude, z = RADAR_Z) {
  const lat = Math.max(-85, Math.min(85, latitude));
  const n = 2 ** z;
  const fx = ((longitude + 180) / 360) * n;
  const latR = (lat * Math.PI) / 180;
  const fy = ((1 - Math.asinh(Math.tan(latR)) / Math.PI) / 2) * n;
  const x = Math.min(Math.max(Math.floor(fx), 0), n - 1);
  const y = Math.min(Math.max(Math.floor(fy), 0), n - 1);
  const clampPx = (v) => Math.min(Math.max(v, 0), TILE_PX - 1);
  return { z, x, y, px: clampPx(Math.floor((fx - x) * TILE_PX)), py: clampPx(Math.floor((fy - y) * TILE_PX)) };
}

// The tile PNG for a frame: Universal Blue, no smoothing, snow shown.
export function radarTileUrl(frame, { z, x, y }) {
  return `${frame.host}${frame.path}/${TILE_PX}/${z}/${x}/${y}/${COLOR_SCHEME}/0_1.png`;
}

// Top-left corner of the 3×3 patch to read around (px, py), kept inside an
// image of the given size. A small neighbourhood absorbs sub-pixel rounding at
// the coordinate.
export function echoPatchOrigin(px, py, width = TILE_PX, height = TILE_PX) {
  return {
    x0: Math.max(0, Math.min(width - 3, px - 1)),
    y0: Math.max(0, Math.min(height - 3, py - 1))
  };
}

// The tiles that make up a `size`-pixel square window centred on a coordinate,
// each with where its top-left corner goes in the window: [{ z, x, y, left,
// top }]. Up to four for a window no larger than a tile. Columns wrap at the
// antimeridian; rows off the top or bottom of the map are left out, so that
// part of the window stays empty.
export function radarWindowTiles(latitude, longitude, size = TILE_PX, z = RADAR_Z) {
  const t = radarTile(latitude, longitude, z);
  const n = 2 ** z;
  const gx0 = t.x * TILE_PX + t.px - (size >> 1);
  const gy0 = t.y * TILE_PX + t.py - (size >> 1);
  const tiles = [];
  for (let ty = Math.floor(gy0 / TILE_PX); ty * TILE_PX < gy0 + size; ty++) {
    if (ty < 0 || ty >= n) continue;
    for (let tx = Math.floor(gx0 / TILE_PX); tx * TILE_PX < gx0 + size; tx++) {
      tiles.push({ z, x: ((tx % n) + n) % n, y: ty, left: tx * TILE_PX - gx0, top: ty * TILE_PX - gy0 });
    }
  }
  return tiles;
}

// Ground distance one tile pixel covers at a latitude, in km.
export function radarKmPerPixel(latitude, z = RADAR_Z) {
  return (40075.017 * Math.cos((Math.max(-85, Math.min(85, latitude)) * Math.PI) / 180)) / (TILE_PX * 2 ** z);
}

// The `radar` value effectiveConditionCode reads: { precip, intensity, strong,
// observedAt } from a 3×3 RGBA patch (row-major, 36 bytes) and its frame.
export function radarReading(patch, frame) {
  return { ...summarizeEcho(patch), observedAt: new Date(frame.time * 1000).toISOString() };
}

// Read the 3×3 RGBA neighbourhood around (px,py) of a tile image, or null on
// any failure. Gives up after `ms` (8 s; null for none) or when `signal`
// aborts, and stops the image load either way.
function sampleTile(url, px, py, signal, ms = 8000) {
  return new Promise((resolve) => {
    if (typeof document === 'undefined' || typeof Image === 'undefined') return resolve(null);
    if (signal?.aborted) return resolve(null);
    const img = new Image();
    img.crossOrigin = 'anonymous';
    let settled = false;
    let timer = null;
    const done = (v) => {
      if (!settled) {
        settled = true;
        if (timer !== null) clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve(v);
      }
    };
    const onAbort = () => {
      done(null);
      img.src = '';
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    if (ms != null) timer = setTimeout(() => done(null), ms);
    img.onload = () => {
      clearTimeout(timer);
      try {
        const cv = document.createElement('canvas');
        cv.width = img.width;
        cv.height = img.height;
        const ctx = cv.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(img, 0, 0);
        const { x0, y0 } = echoPatchOrigin(px, py, img.width, img.height);
        done(ctx.getImageData(x0, y0, 3, 3).data);
      } catch {
        done(null); // tainted canvas, etc.
      }
    };
    img.onerror = () => {
      clearTimeout(timer);
      done(null);
    };
    img.src = url;
  });
}

// Radar echo over a location as { precip, intensity, strong, observedAt }, or
// null when radar is unavailable. precip:false means "no echo here" (which may
// also be "no coverage", so the caller must not treat it as 'dry'). `opts` go to
// fetchRadarFrame. Without a DOM this is always null; see the top of the file.
//
// `signal` and `timeoutMs` bound the whole call, the tile image included,
// which otherwise gets its own 8 s.
export async function fetchRadar(location, opts) {
  checkDeadline(opts);
  const { latitude, longitude } = location;
  if (typeof latitude !== 'number' || typeof longitude !== 'number') return null;
  if (typeof document === 'undefined') return null; // non-browser context
  if (alreadyAborted(opts)) return null;
  try {
    return await withDeadline(opts, async (signal) => {
      const frame = await fetchRadarFrame(signal ? { ...opts, signal } : opts);
      if (!frame) return null;
      const tile = radarTile(latitude, longitude);
      const data = await sampleTile(radarTileUrl(frame, tile), tile.px, tile.py, signal, headerTimeout(opts, 8000));
      if (!data) return null;
      return radarReading(data, frame);
    });
  } catch {
    return null; // timed out or aborted
  }
}

const NOWCAST_PX = 256; // window side: about 125 km each way at mid-latitudes
const NOWCAST_GAP_S = 20 * 60; // the two frames compared are this far apart

// One tile image, loaded for canvas use, or null on any failure. Gives up
// after `ms` (null for no timer) or when `signal` aborts, and stops the load.
function loadTile(url, signal, ms) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve(null);
    const img = new Image();
    img.crossOrigin = 'anonymous';
    let settled = false;
    let timer = null;
    const done = (v) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (v === null) img.src = '';
      resolve(v);
    };
    const onAbort = () => done(null);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (ms != null) timer = setTimeout(() => done(null), ms);
    img.onload = () => done(img);
    img.onerror = () => done(null);
    img.src = url;
  });
}

// The RGBA pixels of a NOWCAST_PX window centred on a point in one frame, or
// null if any tile of it fails: a missing tile would read as clear sky.
async function radarWindow(frame, latitude, longitude, signal, ms) {
  const tiles = radarWindowTiles(latitude, longitude, NOWCAST_PX);
  const imgs = await Promise.all(tiles.map((t) => loadTile(radarTileUrl(frame, t), signal, ms)));
  if (imgs.some((img) => !img)) return null;
  try {
    const cv = document.createElement('canvas');
    cv.width = NOWCAST_PX;
    cv.height = NOWCAST_PX;
    const ctx = cv.getContext('2d', { willReadFrequently: true });
    tiles.forEach((t, i) => ctx.drawImage(imgs[i], t.left, t.top));
    return ctx.getImageData(0, 0, NOWCAST_PX, NOWCAST_PX).data;
  } catch {
    return null; // tainted canvas, etc.
  }
}

// The earlier frame to measure motion against: 20 minutes before the latest,
// or the nearest to that between 10 and 30 minutes back. Null if there is none.
export function nowcastFramePair(frames) {
  const curr = frames?.at?.(-1);
  if (!curr) return null;
  let prev = null;
  for (const f of frames) {
    const gap = curr.time - f.time;
    if (gap < 600 || gap > 1800) continue;
    if (!prev || Math.abs(gap - NOWCAST_GAP_S) < Math.abs(curr.time - prev.time - NOWCAST_GAP_S)) prev = f;
  }
  return prev ? { prev, curr } : null;
}

// Radar nowcast for a location: is rain on radar heading here, and when? See
// nowcast.js for the reading; this adds `observedAt`, the later frame's time,
// which `leadMin` counts from. Null when radar is unavailable or the motion
// can't be told. Browser-only like fetchRadar, with the same options.
//
// Most refreshes cost four tile images, and those are the browser's cached
// copies of what the last refresh loaded. The earlier frame is only fetched
// when the latest one has echo worth tracking.
export async function fetchNowcast(location, opts) {
  checkDeadline(opts);
  const { latitude, longitude } = location;
  if (typeof latitude !== 'number' || typeof longitude !== 'number') return null;
  if (typeof document === 'undefined' || typeof Image === 'undefined') return null;
  if (alreadyAborted(opts)) return null;
  try {
    return await withDeadline(opts, async (signal) => {
      const pair = nowcastFramePair(await fetchRadarFrames(signal ? { ...opts, signal } : opts));
      if (!pair) return null;
      const ms = headerTimeout(opts, 8000);
      const observedAt = new Date(pair.curr.time * 1000).toISOString();
      const currPx = await radarWindow(pair.curr, latitude, longitude, signal, ms);
      if (!currPx) return null;
      const curr = decodeEcho(currPx);
      if (!curr.dbz.some((v) => v >= NOWCAST.minDbz)) return { arriving: false, observedAt };
      const prevPx = await radarWindow(pair.prev, latitude, longitude, signal, ms);
      if (!prevPx) return null;
      const reading = nowcast({
        prev: decodeEcho(prevPx),
        curr,
        size: NOWCAST_PX,
        gapMin: (pair.curr.time - pair.prev.time) / 60,
        kmPerPixel: radarKmPerPixel(latitude)
      });
      return reading && { ...reading, observedAt };
    });
  } catch {
    return null; // timed out or aborted
  }
}

// WMO code for a radar echo, using temperature to tell rain from snow. Capped at
// light/moderate — a single coarse pixel shouldn't claim a violent downpour.
//
// `recentDry`: the station's last report, though too old for the full override,
// said dry within the last few hours. Then only a strong echo (40+ dBZ) may add
// rain. Backtested on 45 days of Oklahoma City stations and archived radar
// (Sep-Oct 2026): a weaker echo after a dry report was dry 90-92% of the time,
// and only around 40 dBZ did rain become likely. That rule cut false "rain"
// calls in this situation from 92% wrong to 94% right.
export function radarToCode(radar, tempF, { recentDry = false } = {}) {
  if (!radar?.precip) return null;
  if (recentDry && !radar.strong) return null;
  const snow = typeof tempF === 'number' && tempF <= 34;
  if (radar.intensity === 'moderate') return snow ? 73 : 63;
  return snow ? 71 : 61;
}
