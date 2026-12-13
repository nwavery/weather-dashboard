import { test } from 'node:test';
import assert from 'node:assert/strict';

// The rule: fetchNowcast reads two radar frames around a point through real
// tile URLs and a canvas, and reports rain that is heading for the point.
// It needs a page, so this stands in an Image and a canvas that paint a
// pretend sky: storms that drift east at 30 px an hour, drawn per tile from
// the frame time in the URL.

const RAIN_40 = [0xff, 0xaa, 0x00, 255];
const loc = { latitude: 35.6, longitude: -97.7 };
const { radarTile, fetchNowcast } = await import('../src/lib/radar.js');
const home = radarTile(loc.latitude, loc.longitude);
const HOME_X = home.x * 256 + home.px; // the point, in world pixels at z7
const HOME_Y = home.y * 256 + home.py;

let storms = []; // [dx, dy, radius] from the point, at T0
const T0 = 1797201600;
const stormAt = (time, gx, gy) =>
  storms.some(([dx, dy, r]) => Math.hypot(gx - (HOME_X + dx + ((time - T0) / 60) * 0.5), gy - (HOME_Y + dy)) < r);

const loaded = [];
let failTile = null; // (url) => true to make that tile fail
globalThis.Image = class {
  constructor() {
    this.width = 256;
    this.height = 256;
  }
  set src(v) {
    this._src = v;
    if (!v) return;
    loaded.push(v);
    setTimeout(() => (failTile?.(v) ? this.onerror?.() : this.onload?.()), 1);
  }
  get src() {
    return this._src;
  }
};
globalThis.document = {
  createElement: () => {
    const cv = { width: 0, height: 0 };
    const drawn = [];
    cv.getContext = () => ({
      drawImage: (img, left, top) => drawn.push({ img, left, top }),
      getImageData: (x0, y0, w, h) => {
        const data = new Uint8ClampedArray(w * h * 4);
        for (const { img, left, top } of drawn) {
          // https://tiles.test/f/<time>/256/7/<x>/<y>/2/0_1.png
          const [, time, tx, ty] = img.src.match(/\/f\/(\d+)\/256\/7\/(\d+)\/(\d+)\//).map(Number);
          for (let y = Math.max(0, top); y < Math.min(h, top + 256); y++) {
            for (let x = Math.max(0, left); x < Math.min(w, left + 256); x++) {
              if (stormAt(time, tx * 256 + x - left, ty * 256 + y - top)) data.set(RAIN_40, (y * w + x) * 4);
            }
          }
        }
        return { data };
      }
    });
    return cv;
  }
};

const frames = [-40, -30, -20, -10, 0].map((m) => ({ path: `/f/${T0 + m * 60}`, time: T0 + m * 60 }));
const mapsFetch = async () => new Response(JSON.stringify({ host: 'https://tiles.test', radar: { past: frames } }));
const call = (opts) => fetchNowcast(loc, { fetch: mapsFetch, ...opts });
const FAR = [[-60, -70, 16], [60, 70, 16], [-50, 75, 14]]; // storms that never cross the point

test('rain on course for the point is reported with its lead and where it is', async () => {
  storms = [[-40, 0, 22], ...FAR]; // edge 18 px west, closing at 0.5 px a minute
  loaded.length = 0;
  const r = await call();
  assert.equal(r.arriving, true);
  assert.ok(r.leadMin >= 35 && r.leadMin <= 45, `lead ${r.leadMin}`);
  assert.equal(r.kind, 'rain');
  assert.equal(r.from, 'west');
  assert.equal(r.dbz, 40);
  assert.ok(Math.abs(r.speedKmh - 30) < 3, `speed ${r.speedKmh}`);
  assert.equal(r.observedAt, new Date(T0 * 1000).toISOString());
  // Two frames, the latest and the one 20 minutes before it, four tiles each.
  const times = [...new Set(loaded.map((u) => Number(u.match(/\/f\/(\d+)\//)[1])))];
  assert.deepEqual(times, [T0, T0 - 1200]);
  assert.equal(loaded.length, 8);
  assert.ok(loaded.every((u) => /^https:\/\/tiles\.test\/f\/\d+\/256\/7\/\d+\/\d+\/2\/0_1\.png$/.test(u)));
});

test('rain passing to one side is not', async () => {
  storms = FAR;
  assert.equal((await call()).arriving, false);
});

test('a clear radar costs one frame of tiles, not two', async () => {
  storms = [];
  loaded.length = 0;
  assert.deepEqual(await call(), { arriving: false, observedAt: new Date(T0 * 1000).toISOString() });
  assert.equal(loaded.length, 4);
});

test('a tile that fails gives no nowcast, since a hole would read as clear sky', async () => {
  storms = [[-40, 0, 22], ...FAR];
  let n = 0;
  failTile = () => ++n === 3;
  assert.equal(await call(), null);
  n = 0;
  failTile = (url) => url.includes(`/f/${T0 - 1200}/`) && ++n === 1; // the earlier frame this time
  assert.equal(await call(), null);
  failTile = null;
});

test('no frame to compare against gives no nowcast', async () => {
  storms = [[-40, 0, 22], ...FAR];
  const one = async () => new Response(JSON.stringify({ host: 'https://tiles.test', radar: { past: frames.slice(-1) } }));
  assert.equal(await fetchNowcast(loc, { fetch: one }), null);
  const down = async () => new Response('nope', { status: 500 });
  assert.equal(await fetchNowcast(loc, { fetch: down }), null);
});

test('timeoutMs and signal bound the whole call, tiles included', async () => {
  storms = [];
  const realImage = globalThis.Image;
  const hung = [];
  globalThis.Image = class {
    set src(v) {
      this._src = v;
      if (v) hung.push(this);
    }
    get src() {
      return this._src;
    }
  };
  try {
    const t0 = Date.now();
    assert.equal(await call({ timeoutMs: 150 }), null);
    assert.ok(Date.now() - t0 < 1000, `took ${Date.now() - t0} ms`);
    assert.ok(hung.length > 0 && hung.every((img) => img.src === ''), 'a tile load was left running');
    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(), 50);
    assert.equal(await call({ signal: ctrl.signal }), null);
    const before = hung.length;
    assert.equal(await call({ signal: AbortSignal.abort() }), null);
    assert.equal(hung.length, before, 'an aborted call started a tile');
  } finally {
    globalThis.Image = realImage;
  }
  await assert.rejects(call({ timeoutMs: 0 }), TypeError);
});

test('a place with no coordinates gives no nowcast', async () => {
  assert.equal(await fetchNowcast({}, { fetch: mapsFetch }), null);
});
