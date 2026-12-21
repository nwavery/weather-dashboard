// Danger days: which of the next five days carry an official hazard outlook
// for a point, days before an alert exists. Alerts (lib/alerts.js) start hours
// ahead at best; these are the forecasts NOAA's national centers issue first:
//
//   storm   Storm Prediction Center severe thunderstorm outlook, days 1-5
//   fire    Storm Prediction Center fire weather outlook, days 1-5
//   flood   Weather Prediction Center excessive rainfall outlook, days 1-5
//   winter  Weather Prediction Center winter storm severity index, days 1-3
//
// All four are map services on one keyless, CORS-open NOAA host, and one
// "identify" request per service answers for a point. They cover the lower 48,
// so other points never call out.
import {
  fetchWithTimeout,
  baseOf,
  cacheFor,
  checkDeadline,
  alreadyAborted,
  ttlMap,
  initFor,
  headerTimeout,
  withDeadline
} from './fetchTimeout.js';

const NOAA_BASE = 'https://mapservices.weather.noaa.gov';
const OUTLOOK_TTL_MS = 30 * 60 * 1000; // the centers reissue a few times a day
const shared = ttlMap(OUTLOOK_TTL_MS);

const HOUR = 3600e3;
const DAY = 24 * HOUR;

// ── Reading the services ────────────────────────────────────────────────────
// Every reader turns one service's results into risks:
//   { hazard, tier, label, detail, start, end }
// with start/end in epoch ms. `tier` is 1-3 and picks the color. Risks under
// tier 1 are left out on purpose. For storms that is SPC's Marginal (level 1
// of 5): over 2026, 14-19% of Marginal days on the southern Plains had a severe
// report within 25 miles, against 31-37% at Slight, and showing it would have
// doubled the number of marked days.

// Field names differ in case and wording from layer to layer.
function reader(result) {
  const attrs = {};
  for (const [k, v] of Object.entries(result?.attributes || {})) attrs[k.toLowerCase()] = v;
  return (...names) => {
    for (const n of names) if (attrs[n] != null && attrs[n] !== '' && attrs[n] !== 'Null') return String(attrs[n]);
    return null;
  };
}

// The services' three UTC formats: "202612221200", "2026-12-24 12:00:00" and
// "18Z 2026/12/21". NaN for anything else.
export function parseUtc(s) {
  const t = String(s ?? '');
  let m = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)$/.exec(t) || /^(\d{4})-(\d\d)-(\d\d)[ T](\d\d):(\d\d)/.exec(t);
  if (m) return Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5]);
  m = /^(\d\d)Z (\d{4})\/(\d\d)\/(\d\d)$/.exec(t);
  return m ? Date.UTC(+m[2], m[3] - 1, +m[4], +m[1]) : NaN;
}

const STORM_LEVELS = { SLGT: [2, 1], ENH: [3, 2], MDT: [4, 3], HIGH: [5, 3] }; // label -> [level of 5, tier]

function readStorm(results) {
  const days = new Map();
  for (const r of results) {
    const m = /^Day (\d) (Categorical|Probabilistic)(?: (Tornado|Hail|Wind))? Outlook$/.exec(r?.layerName || '');
    if (!m) continue;
    const n = +m[1];
    const get = reader(r);
    const day = days.get(n) || { odds: {} };
    days.set(n, day);
    if (m[2] === 'Categorical') {
      const level = STORM_LEVELS[get('label')];
      if (!level || level[0] <= (day.level?.[0] ?? 0)) continue;
      day.level = level;
      day.start = parseUtc(get('valid'));
      day.end = parseUtc(get('expire'));
    } else if (m[3]) {
      const pct = Math.round(parseFloat(get('label')) * 100); // NaN for the "significant" hatching
      if (pct > (day.odds[m[3]] ?? 0)) day.odds[m[3]] = pct;
    } else if (n >= 4) {
      const pct = Number(get('dn value', 'dn'));
      if (!(pct >= 15) || pct <= (day.any ?? 0)) continue;
      day.any = pct;
      day.start = parseUtc(get('valid'));
      day.end = parseUtc(get('expire'));
      // Day 5 and later carry no dates, only the issue date in the source
      // name: day5otlk_20261221_2130_prob is for the 12Z-12Z day four on.
      const src = /_(\d{8})_/.exec(get('gis source', 'idp_source') || '');
      if (Number.isNaN(day.start) && src) {
        day.start = parseUtc(`${src[1]}1200`) + (n - 1) * DAY;
        day.end = day.start + DAY;
      }
    }
  }
  const out = [];
  for (const { level, any, odds, start, end } of days.values()) {
    if (level) {
      const detail = Object.entries(odds)
        .sort((a, b) => b[1] - a[1])
        .map(([k, pct]) => `${k.toLowerCase()} ${pct}%`)
        .join(', ');
      out.push({ hazard: 'storm', tier: level[1], label: `Severe storm risk, level ${level[0]} of 5`, detail, start, end });
    } else if (any) {
      out.push({ hazard: 'storm', tier: any >= 30 ? 2 : 1, label: 'Severe storm risk', detail: `${any}% chance nearby`, start, end });
    }
  }
  return out;
}

// Days 1-2 are categories (5 Elevated, 8 Critical, 10 Extreme); from day 3 on
// it is the chance of critical conditions, 40% or 70%. The separate dry
// lightning layers are not read.
function readFire(results) {
  const out = [];
  for (const r of results) {
    const m = /^Day (\d) (Outlook|Winds and Low Humidity)$/.exec(r?.layerName || '');
    if (!m) continue;
    const get = reader(r);
    const dn = Number(get('dn', 'outlook', 'dn value'));
    const when = { start: parseUtc(get('valid', 'valid date time')), end: parseUtc(get('expire', 'expiration date')) };
    if (m[2] === 'Outlook') {
      if (dn >= 8) out.push({ hazard: 'fire', tier: dn >= 10 ? 3 : 2, label: `${dn >= 10 ? 'Extreme' : 'Critical'} fire weather`, detail: 'dry and windy', ...when });
    } else if (dn >= 40) {
      out.push({ hazard: 'fire', tier: dn >= 70 ? 2 : 1, label: 'Fire weather risk', detail: `${dn}% chance of critical conditions`, ...when });
    }
  }
  return out;
}

function readFlood(results) {
  const out = [];
  for (const r of results) {
    if (!/^Excessive Rainfall Day \d$/.test(r?.layerName || '')) continue;
    const get = reader(r);
    const m = /^(Slight|Moderate|High) \(At Least (\d+)%\)/.exec(get('excessive rain outlook', 'outlook') || '');
    if (!m) continue;
    out.push({
      hazard: 'flood',
      tier: { Slight: 1, Moderate: 2, High: 3 }[m[1]],
      label: 'Flash flood risk',
      detail: `at least ${m[2]}% chance nearby`,
      start: parseUtc(get('start time', 'start_time')),
      end: parseUtc(get('end time', 'end_time'))
    });
  }
  return out;
}

function readWinter(results) {
  const out = [];
  for (const r of results) {
    if (!/^Overall_Impact_Day_\d$/.test(r?.layerName || '')) continue;
    const get = reader(r);
    const impact = (get('impact') || '').toLowerCase();
    const tier = { minor: 1, moderate: 2, major: 3, extreme: 3 }[impact];
    if (!tier) continue;
    const start = parseUtc(get('start time', 'start_time'));
    // Day 1 comes without an end; every day is 24 hours.
    out.push({ hazard: 'winter', tier, label: 'Winter storm', detail: `${impact} impacts expected`, start, end: start + DAY });
  }
  return out;
}

const SERVICES = {
  storm: { path: 'outlooks/SPC_wx_outlks', read: readStorm },
  fire: { path: 'fire_weather/SPC_firewx', read: readFire },
  flood: { path: 'hazards/wpc_precip_hazards', read: readFlood },
  winter: { path: 'outlooks/wpc_wssi', read: readWinter }
};

// One service's identify results -> its risks. Undated ones are dropped: a
// risk that can't be put on a day can't be shown.
export function readOutlook(hazard, results) {
  return SERVICES[hazard].read(results || []).filter((r) => Number.isFinite(r.start) && Number.isFinite(r.end));
}

// ── Fetching ────────────────────────────────────────────────────────────────
const inCoverage = (lat, lon) => lat >= 24 && lat <= 50 && lon >= -125 && lon <= -66;
// About a kilometer, far finer than any outlook area.
const pointKey = (lat, lon) => `${lat.toFixed(2)},${lon.toFixed(2)}`;

// { point, risks, failed } for a location. `failed` lists the hazards whose
// service didn't answer; when none of them did, it rejects. Optional
// { baseUrl, headers, fetch, cache, signal, timeoutMs } as in fetchTimeout.js.
export async function fetchOutlook(location, opts) {
  checkDeadline(opts);
  if (alreadyAborted(opts)) throw opts.signal.reason;
  const { latitude, longitude } = location;
  if (typeof latitude !== 'number' || typeof longitude !== 'number') return { point: null, risks: [], failed: [] };
  const point = pointKey(latitude, longitude);
  if (!inCoverage(latitude, longitude)) return { point, risks: [], failed: [] };
  return withDeadline(opts, async (signal) => {
    const hazards = Object.keys(SERVICES);
    const got = await Promise.allSettled(hazards.map((h) => fetchHazard(h, latitude, longitude, opts, signal)));
    const failed = hazards.filter((_, i) => got[i].status === 'rejected');
    if (failed.length === hazards.length) throw got[0].reason;
    return { point, risks: got.flatMap((g) => (g.status === 'fulfilled' ? g.value : [])), failed };
  });
}

// Each service is cached on its own, so one that fails is retried on the next
// refresh without asking the others again.
async function fetchHazard(hazard, lat, lon, opts, signal) {
  const base = baseOf(opts, NOAA_BASE);
  const cache = cacheFor(opts, { shared, name: 'outlook', base, ttlMs: OUTLOOK_TTL_MS });
  const key = `${hazard}:${pointKey(lat, lon)}`;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  const res = await fetchWithTimeout(
    `${base}/vector/rest/services/${SERVICES[hazard].path}/MapServer/identify?f=json` +
      `&geometry=${lon.toFixed(2)},${lat.toFixed(2)}&geometryType=esriGeometryPoint&sr=4326&layers=all` +
      `&tolerance=0&returnGeometry=false&mapExtent=-180,-90,180,90&imageDisplay=400,400,96`,
    initFor(opts, undefined, signal),
    headerTimeout(opts)
  );
  if (!res.ok) throw new Error(`Outlook API ${res.status}`);
  const data = await res.json();
  // This server reports its errors in a 200.
  if (!Array.isArray(data?.results)) throw new Error(`Outlook API ${data?.error?.code ?? 'gave no results'}`);
  return cache.set(key, readOutlook(hazard, data.results));
}

// What to keep after a refresh. A hazard whose service just failed keeps the
// risks it had for the same place, so a blip doesn't clear a warning. `next`
// is null when the whole refresh failed. Old risks can't linger: each one
// carries its own end time, which dangerDays checks.
export function mergeOutlook(prev, next, location) {
  if (!next) {
    const here = typeof location?.latitude === 'number' && typeof location?.longitude === 'number';
    return prev && here && prev.point === pointKey(location.latitude, location.longitude) ? prev : null;
  }
  if (!next.failed.length || prev?.point !== next.point) return next;
  return { ...next, risks: [...next.risks, ...prev.risks.filter((r) => next.failed.includes(r.hazard))] };
}

// ── Putting risks on days ───────────────────────────────────────────────────
const localDate = (ms, timeZone) => new Date(ms).toLocaleDateString('en-CA', { timeZone });

// The risks to show on `dates` (the 5-day row's YYYY-MM-DD strings, today
// first), in date order and worst first within a day, one per hazard per day.
// Each gains `date`, and `overnight` when it is last evening's and still open.
//
// An outlook day runs 12Z to 12Z (winter: 18Z to 18Z), so on a US clock it
// starts one morning and ends the next. It belongs to the day it starts, the
// local date at 00Z inside it. Past midnight that date is yesterday, off the
// row, while the storms may still be going: until it ends it shows on today.
export function dangerDays(outlook, { dates, timeZone, nowMs }) {
  const best = new Map();
  const today = dates?.[0];
  for (const r of outlook?.risks || []) {
    if (!(r.end > nowMs)) continue;
    let date;
    try {
      date = localDate(Math.floor(r.end / DAY) * DAY, timeZone);
    } catch {
      return [];
    }
    const overnight = date < today;
    if (overnight) date = today;
    if (!dates.includes(date)) continue;
    const key = `${date}|${r.hazard}`;
    const had = best.get(key);
    if (!had || r.tier > had.tier || (r.tier === had.tier && had.overnight && !overnight)) {
      best.set(key, { ...r, date, overnight });
    }
  }
  return [...best.values()].sort((a, b) => a.date.localeCompare(b.date) || b.tier - a.tier);
}

// The ones that get a line of text: the worst `max`, back in date order.
export function worst(risks, max) {
  const keep = new Set([...risks].sort((a, b) => b.tier - a.tier).slice(0, max));
  return risks.filter((r) => keep.has(r));
}
