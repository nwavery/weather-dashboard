import { test } from 'node:test';
import assert from 'node:assert/strict';
import { headlineFlavor } from '../src/lib/headline.js';

const TZ = 'America/Chicago';
const base = () => new Date(new Date().toLocaleString('en-US', { timeZone: TZ }));
const naive = (d) => {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
};
// 15-min series with precip (code + mm) only at slot `onsetMin` (multiple of 15).
function minutely(onsetMin, code = 61, mm = 2) {
  const b = base();
  const time = [];
  const precipitation = [];
  const weather_code = [];
  for (let m = 0; m <= 180; m += 15) {
    time.push(naive(new Date(b.getTime() + m * 60000)));
    const hit = m === onsetMin;
    precipitation.push(hit ? mm : 0);
    weather_code.push(hit ? code : 1);
  }
  return { time, precipitation, weather_code };
}
const benign = {
  weather_code: 1,
  precipitation: 0,
  wind_speed_10m: 5,
  wind_gusts_10m: 9,
  relative_humidity_2m: 55,
  apparent_temperature: 70,
  temperature_2m: 70,
  dew_point_2m: 48
};
const flavor = (opts) =>
  headlineFlavor({ current: { ...benign }, air: { us_aqi: 25 }, hourly: {}, timeZone: TZ, effCode: 1, ...opts });
const label = (mn, code, mm) => flavor({ minutely: minutely(mn, code, mm) })?.label;

test('incoming-precip wording escalates by lead time', () => {
  assert.equal(label(15), 'Rain imminent'); // <30 min
  assert.equal(label(60), 'Rain incoming'); // ~1 h
  assert.equal(label(120), 'Rain approaching'); // ~2 h
  assert.equal(label(165), 'Rain on the way'); // ~3 h
});

test('the kind drives the noun', () => {
  assert.equal(label(15, 71, 1), 'Snow imminent');
  assert.equal(label(120, 95, 8), 'Storm approaching');
});

test('phantom thunderstorm (code 95 at 0 mm) does not raise a storm', () => {
  const f = flavor({ minutely: minutely(60, 95, 0) });
  assert.notEqual(f?.label, 'Storm incoming');
  assert.equal(f?.label, 'Fresh'); // falls through to the comfort word
});

test('no upcoming precip falls through to the comfort word', () => {
  assert.equal(flavor({ minutely: minutely(99999) })?.label, 'Fresh');
});

test('not flagged when it is already precipitating (effCode is a precip code)', () => {
  const f = flavor({ minutely: minutely(15), effCode: 61 });
  assert.notEqual(f?.label, 'Rain imminent');
});

// ── Trace precip needs the odds behind it ─────────────────────────────────
// Whole-hour series spanning the look-ahead, each hour at `pct` % chance.
function hourly(pct) {
  const h0 = base();
  h0.setMinutes(0, 0, 0);
  const time = [];
  const precipitation_probability = [];
  for (let k = -1; k <= 5; k++) {
    time.push(naive(new Date(h0.getTime() + k * 3600000)));
    precipitation_probability.push(pct);
  }
  return { time, precipitation_probability };
}
const labelWith = (mn, code, mm, pct) => flavor({ minutely: minutely(mn, code, mm), hourly: hourly(pct) })?.label;

test('a trace of drizzle at negligible odds is not "Rain imminent" (Oct 3, Rohan)', () => {
  // The real case: one 15-min slot of 0.1 mm WMO 51 drizzle, 2% hourly chance.
  assert.equal(labelWith(15, 51, 0.1, 2), 'Fresh'); // falls through to the comfort word
});

test('a trace still counts when the odds back it up', () => {
  assert.equal(labelWith(15, 61, 0.1, 60), 'Rain imminent');
  assert.equal(labelWith(15, 61, 0.1, 30), 'Rain imminent'); // the floor itself counts
  assert.equal(labelWith(15, 61, 0.1, 29), 'Fresh'); // just under it does not
});

test('a real amount still fires at low odds (the downpour exception survives)', () => {
  assert.equal(labelWith(15, 61, 0.6, 5), 'Rain imminent');
  assert.equal(labelWith(120, 95, 8, 5), 'Storm approaching');
});

test('snow is trusted by its code, odds or not', () => {
  assert.equal(labelWith(15, 71, 0, 5), 'Snow imminent');
});

test('a trace thunderstorm at low odds is not a storm warning', () => {
  assert.equal(labelWith(15, 95, 0.2, 10), 'Fresh');
});

test('unknown odds keep the heads-up rather than hide it', () => {
  assert.equal(label(15, 51, 0.1), 'Rain imminent'); // no hourly series at all
  const h = hourly(2);
  h.precipitation_probability = h.precipitation_probability.map(() => null);
  assert.equal(flavor({ minutely: minutely(15, 51, 0.1), hourly: h })?.label, 'Rain imminent');
});

test('a slot takes the odds of the hour that contains it, not the hour before', () => {
  // Open-Meteo labels intervals by their END: the 15-min slot "hh+1:15" covers
  // hh+1:00-hh+1:15, which belongs to the hourly entry "hh+2:00", not "hh+1:00".
  // (Odds stay under 70% so the separate probability-only fallback can't fire.)
  const h0 = base();
  h0.setMinutes(0, 0, 0);
  const at = (min) => naive(new Date(h0.getTime() + min * 60000));
  const slot = at(75); // hh+1:15 — never on the hour, 15-75 min from now
  const series = (govPct, prevPct) => {
    const minutelyS = { time: [], precipitation: [], weather_code: [] };
    for (let k = 0; k <= 16; k++) {
      const t = at(k * 15);
      minutelyS.time.push(t);
      minutelyS.precipitation.push(t === slot ? 0.1 : 0);
      minutelyS.weather_code.push(t === slot ? 61 : 1);
    }
    const hourlyS = { time: [], precipitation_probability: [] };
    for (let k = -1; k <= 5; k++) {
      const t = at(k * 60);
      hourlyS.time.push(t);
      hourlyS.precipitation_probability.push(t === at(120) ? govPct : t === at(60) ? prevPct : 0);
    }
    return { minutely: minutelyS, hourly: hourlyS };
  };
  // Its own hour says 2%, so the trace is no heads-up; the 60% hour next to it
  // earns only the soft one.
  assert.equal(flavor(series(2, 60))?.label, 'Rain possible');
  assert.match(flavor(series(60, 2))?.label, /^Rain (imminent|incoming)$/); // its own hour says 60%
});

test('higher-priority flavors outrank the heads-up', () => {
  assert.equal(flavor({ air: { us_aqi: 200 }, minutely: minutely(15) }).label, 'Smoky haze');
  assert.equal(
    flavor({ current: { ...benign, temperature_2m: 100, relative_humidity_2m: 65 }, minutely: minutely(99999) }).label,
    'Scorching'
  );
});

// ── Winter: the comfort word reads the season ─────────────────────────────
const winter = (cur, opts = {}) =>
  headlineFlavor({ current: { ...benign, ...cur }, air: { us_aqi: 25 }, hourly: {}, timeZone: TZ, effCode: cur.weather_code ?? 1, ...opts });

test('cold air takes its comfort word from humidity, not dew point', () => {
  // An ordinary winter morning has a dew point in the 20s: not "Bone-dry".
  assert.equal(winter({ temperature_2m: 28, relative_humidity_2m: 78, dew_point_2m: 22 }).label, 'Crisp');
  assert.equal(winter({ temperature_2m: 45, relative_humidity_2m: 30, dew_point_2m: 15 }).label, 'Crisp');
  assert.equal(winter({ temperature_2m: 45, relative_humidity_2m: 25, dew_point_2m: 11 }).label, 'Quite dry');
  assert.equal(winter({ temperature_2m: 40, relative_humidity_2m: 15, dew_point_2m: -5 }).label, 'Bone-dry');
  assert.match(winter({ temperature_2m: 28, relative_humidity_2m: 78, dew_point_2m: 22 }).detail, /^Humidity 78% at 28°/);
  // A fire-weather day is still bone-dry.
  assert.equal(winter({ temperature_2m: 58, relative_humidity_2m: 16, dew_point_2m: 12 }).label, 'Bone-dry');
});

test('no cliff where the scales meet: the same air reads the same word', () => {
  assert.equal(winter({ temperature_2m: 49, relative_humidity_2m: 37, dew_point_2m: 24 }).label, 'Crisp');
  assert.equal(winter({ temperature_2m: 50, relative_humidity_2m: 37, dew_point_2m: 25 }).label, 'Crisp');
  // Mild winter afternoons are not "dry" either.
  assert.equal(winter({ temperature_2m: 55, relative_humidity_2m: 40, dew_point_2m: 31 }).label, 'Crisp');
  assert.equal(winter({ temperature_2m: 62, relative_humidity_2m: 30, dew_point_2m: 30 }).label, 'Fresh');
  // A dew point you can feel takes over from humidity.
  assert.equal(winter({ temperature_2m: 75, relative_humidity_2m: 60, dew_point_2m: 60 }).label, 'Muggy');
});

test('cold drizzle or snow is Raw, never dry (Dec 13, Rohan)', () => {
  assert.equal(winter({ temperature_2m: 38.3, relative_humidity_2m: 85, dew_point_2m: 34.1, weather_code: 51, precipitation: 0.1 }).label, 'Raw');
  assert.equal(winter({ temperature_2m: 30, relative_humidity_2m: 92, dew_point_2m: 28, weather_code: 73, precipitation: 0.4 }).label, 'Raw');
});

test('no dry word while it is precipitating, in any season', () => {
  assert.equal(winter({ temperature_2m: 70, relative_humidity_2m: 20, dew_point_2m: 27, weather_code: 61, precipitation: 1 }), null);
  assert.equal(winter({ temperature_2m: 40, relative_humidity_2m: 20, dew_point_2m: 2, weather_code: 71, precipitation: 0 }), null);
});

test('an hour that is already over does not count toward the odds', () => {
  // The entry ending this hour on the clock covers the hour before: a shower
  // that has passed. Only later entries count.
  const h = hourly(5);
  h.precipitation_probability[1] = 60; // ends at the top of this hour
  assert.equal(winter({}, { hourly: h }).label, 'Fresh');
  h.precipitation_probability[2] = 60; // ends at the top of the next hour: covers now
  assert.equal(winter({}, { hourly: h }).label, 'Rain possible');
});

test('40-69% odds earn a soft heads-up, snow at freezing (Dec 13, Rohan)', () => {
  assert.equal(winter({ temperature_2m: 33, relative_humidity_2m: 69, dew_point_2m: 24 }, { hourly: hourly(57) }).label, 'Snow possible');
  const f = winter({}, { hourly: hourly(45) });
  assert.equal(f.label, 'Rain possible');
  assert.equal(f.detail, '45% chance within 3 h');
  assert.equal(winter({}, { hourly: hourly(39) }).label, 'Fresh');
  assert.equal(winter({}, { hourly: hourly(70) }).label, 'Rain on the way');
});

test('the event is named after its first hour: rain changing to snow is snow', () => {
  const m = minutely(45, 61, 0.6);
  for (const k of [4, 5, 6, 7]) {
    m.weather_code[k] = 73;
    m.precipitation[k] = 0.8;
  }
  assert.equal(flavor({ minutely: m })?.label, 'Snow incoming');
  // One snow slot amid more rain stays rain.
  const r = minutely(45, 61, 1);
  r.weather_code[4] = 71;
  r.weather_code[5] = 61;
  r.precipitation[5] = 1;
  assert.equal(flavor({ minutely: r })?.label, 'Rain incoming');
});

test('the kind and the lead time speak for the same hour', () => {
  // Rain in 15-30 min, snow from 90 min on: what is imminent is rain.
  const m = minutely(15, 61, 1);
  m.weather_code[2] = 61;
  m.precipitation[2] = 1;
  for (const k of [6, 7, 8, 9]) {
    m.weather_code[k] = 73;
    m.precipitation[k] = 1;
  }
  assert.equal(flavor({ minutely: m })?.label, 'Rain imminent');
  // Light rain in 15 min, thunder nearly 3 h out: not a storm yet.
  const s = minutely(15, 61, 1);
  s.weather_code[11] = 95;
  s.precipitation[11] = 5;
  assert.equal(flavor({ minutely: s })?.label, 'Rain imminent');
});

// ── The most notable thing right now ──────────────────────────────────────
// Whole-hour series from an hour ago, with temperatures and cloud cover.
function hours(temps, clouds) {
  const h0 = base();
  h0.setMinutes(0, 0, 0);
  return {
    time: temps.map((_, k) => naive(new Date(h0.getTime() + (k - 1) * 3600000))),
    temperature_2m: temps,
    cloud_cover: clouds ?? temps.map(() => 50),
    precipitation_probability: temps.map(() => 0)
  };
}
const now = (cur, h, opts = {}) => winter(cur, { hourly: h, ...opts });

test('a big drop in the next few hours is "Turning colder", with when and how far', () => {
  const f = now({ temperature_2m: 62, relative_humidity_2m: 50, dew_point_2m: 43 }, hours([63, 62, 55, 48, 44, 42]));
  assert.equal(f.label, 'Turning colder');
  assert.match(f.detail, /^Down 18° to 44° by \d{1,2} (AM|PM)$/);
  // Ordinary evening cooling is not a swing.
  assert.equal(now({}, hours([72, 70, 66, 62, 59, 57])).label, 'Fresh');
  // A rise has to beat ordinary morning warming.
  assert.equal(now({ temperature_2m: 40, relative_humidity_2m: 60, dew_point_2m: 27 }, hours([38, 40, 48, 55, 58, 59])).label, 'Crisp');
  assert.equal(now({ temperature_2m: 40, relative_humidity_2m: 60, dew_point_2m: 27 }, hours([38, 40, 50, 58, 62, 63])).label, 'Warming fast');
});

test('cold wind is "Biting wind", and it outranks plain Windy', () => {
  const f = now({ temperature_2m: 30, relative_humidity_2m: 60, dew_point_2m: 18, wind_speed_10m: 22, wind_gusts_10m: 28 }, hours([30, 30, 30, 31, 31, 31]));
  assert.equal(f.label, 'Biting wind');
  assert.match(f.detail, /^Feels like \d+°, \d+° colder than the air$/);
  // Warm wind is just Windy, with its leaves.
  const w = now({ wind_speed_10m: 24, wind_gusts_10m: 30 }, hours([70, 70, 70, 70, 70, 70]));
  assert.deepEqual([w.label, w.effect], ['Windy', 'leaves']);
});

test('rain or drizzle at freezing is Icy, ahead of any comfort word', () => {
  // Freezing rain and drizzle codes are Icy even with the air at 33-34°F.
  for (const [code, t] of [[66, 33], [67, 34], [56, 33], [57, 36]]) {
    assert.equal(now({ temperature_2m: t, relative_humidity_2m: 95, dew_point_2m: t - 1, weather_code: code, precipitation: 0.3 }, hours([t, t, t, t, t, t])).label, 'Icy');
  }
  // Plain rain at 33°F is not.
  assert.notEqual(now({ temperature_2m: 33, relative_humidity_2m: 95, dew_point_2m: 32, weather_code: 61, precipitation: 0.3 }, hours([33, 33, 33, 33, 33, 33])).label, 'Icy');
  assert.equal(now({ temperature_2m: 31, relative_humidity_2m: 95, dew_point_2m: 30, weather_code: 56, precipitation: 0.1 }, hours([31, 31, 31, 31, 31, 31])).label, 'Icy');
  assert.equal(now({ temperature_2m: 32, relative_humidity_2m: 95, dew_point_2m: 31, weather_code: 61, precipitation: 0.5 }, hours([32, 32, 32, 32, 32, 32])).label, 'Icy');
  // Snow at freezing is just snow.
  assert.notEqual(now({ temperature_2m: 30, relative_humidity_2m: 92, dew_point_2m: 28, weather_code: 73, precipitation: 0.4 }, hours([30, 30, 30, 30, 30, 30])).label, 'Icy');
});

test('saturated, calm air under a clear sky is "Fog possible"', () => {
  const cur = { temperature_2m: 34, relative_humidity_2m: 96, dew_point_2m: 33, wind_speed_10m: 2, wind_gusts_10m: 4, weather_code: 0 };
  assert.equal(now(cur, hours([35, 34, 33, 33, 32, 32])).label, 'Fog possible');
  assert.notEqual(now({ ...cur, wind_speed_10m: 12, wind_gusts_10m: 18 }, hours([35, 34, 33, 33, 32, 32])).label, 'Fog possible');
});

test('a sky about to change says so', () => {
  const flat = [40, 40, 41, 41, 41, 40];
  const cold = { temperature_2m: 40, relative_humidity_2m: 60, dew_point_2m: 27 };
  assert.equal(now({ ...cold, cloud_cover: 100 }, hours(flat, [100, 100, 70, 15, 10, 5])).label, 'Clearing soon');
  assert.equal(now({ ...cold, cloud_cover: 5 }, hours(flat, [5, 5, 30, 90, 95, 100])).label, 'Clouding over');
  assert.equal(now({ ...cold, cloud_cover: 100 }, hours(flat, [100, 100, 95, 90, 90, 90])).label, 'Crisp');
});

test('strong sun speaks when nothing stronger does', () => {
  assert.equal(now({ uv_index: 9 }, hours([70, 70, 70, 70, 70, 70])).label, 'Strong sun');
  assert.equal(now({ uv_index: 6 }, hours([70, 70, 70, 70, 70, 70])).label, 'Fresh');
});

test('the strongest signal wins, and precip signals beat all of them', () => {
  // A 24° drop (1.6x its threshold) beats UV 9 (1.1x).
  assert.equal(now({ uv_index: 9 }, hours([71, 70, 60, 52, 46, 44])).label, 'Turning colder');
  // But a 45% chance of rain beats the drop.
  const h = hours([71, 70, 60, 52, 46, 44]);
  h.precipitation_probability = h.time.map(() => 45);
  assert.equal(now({ uv_index: 9 }, h).label, 'Rain possible');
});

test('details follow the card\'s units', () => {
  const f = now({ temperature_2m: 62, relative_humidity_2m: 50, dew_point_2m: 43 }, hours([63, 62, 55, 48, 44, 42]), { units: 'metric' });
  assert.match(f.detail, /^Down 10° to 7° by \d{2}:00$/);
  assert.match(winter({}, { units: 'metric' }).detail, /^Humidity 55% at 21°/);
  assert.match(winter({ temperature_2m: 75, dew_point_2m: 60 }, { units: 'metric' }).detail, /^Dew point 16°/);
  const fog = now({ temperature_2m: 34, relative_humidity_2m: 96, dew_point_2m: 33, wind_speed_10m: 2, wind_gusts_10m: 4, weather_code: 0 }, hours([35, 34, 33, 33, 32, 32]), { units: 'metric' });
  assert.match(fog.detail, /wind 3 km\/h$/);
});
