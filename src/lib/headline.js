import { feelsLike } from './feelsLike.js';

// Headline "flavor" for real cities: the WMO weather code only describes the
// sky, so conditions like wind, humidity extremes, smoke, or an imminent storm
// never reach the headline on their own. This resolver picks AT MOST ONE
// modifier by severity and (optionally) an ambient particle effect to go with
// it. Fictional cities never use this — they have their own taglines.
//
// Precedence (most attention-worthy first):
//   Smoky haze > Blowing dust > incoming precip (on the way→imminent) >
//   Scorching/Frigid > Windy > dew-point comfort (Bone-dry → Miserable)
//
// Incoming precip has two sources. The forecast model sees three hours ahead
// but runs behind the sky; the radar nowcast (lib/nowcast.js) sees only an
// hour, but sees what is really out there. Whichever says sooner speaks.

const WINDY_MPH = 20;
const GUSTY_MPH = 35;
const DUST_WIND_MPH = 30;
const DUST_MAX_RH = 25;
const SMOKE_AQI = 150;
const SCORCHING_F = 102;
const FRIGID_F = 10;
const BREWING_PROB = 70; // % chance that flags incoming precip…
const BREWING_MM = 0.5; // …or this much forecast precip in an upcoming slot — a real
//                          downpour can arrive on deceptively low stated odds, so the
//                          forecast amount and weather code count too, not just the %.
const TRACE_MIN_PROB = 30; // …but a mere trace (< BREWING_MM) of rain/drizzle/thunder needs
//                            at least these odds. The model sprinkles 0.1 mm drizzle blips
//                            at 1-2% chance; "Rain imminent" on one of those is a false alarm.
const LOOKAHEAD_MIN = 180; // look this far ahead (minutes) for incoming precip

const THUNDER_CODES = new Set([95, 96, 99]);
const SNOW_CODES = new Set([71, 73, 75, 77, 85, 86]);
const RAIN_CODES = new Set([51, 53, 55, 56, 57, 61, 63, 65, 66, 67, 80, 81, 82]);

// The full dew-point comfort scale (°F): how the air actually feels, from
// bone-dry to miserable. This is the lowest-precedence flavor — it fills the
// headline whenever nothing more urgent (wind, smoke, temperature extremes…)
// claims it, so real cards always carry a comfort word. `detail` surfaces as a
// hover tooltip on the headline.
const DEW_SCALE = [
  { min: 76, label: 'Miserable', detail: 'dangerously saturated; high risk of heat exhaustion' },
  { min: 70, label: 'Oppressive', detail: 'thick, tropical, and exhausting' },
  { min: 65, label: 'Sticky', detail: 'uncomfortable and heavy; AC territory' },
  { min: 60, label: 'Muggy', detail: 'sticky and damp; sweat is slow to evaporate' },
  { min: 55, label: 'Noticeable humidity', detail: 'a hint of moisture, still very acceptable' },
  { min: 50, label: 'Ideal comfort', detail: 'the sweet spot — effortless and light' },
  { min: 40, label: 'Quite dry', detail: 'pleasant and fresh; great for being active' },
  { min: 30, label: 'Severely dry', detail: 'very crisp; skin starts to feel dry' },
  { min: -Infinity, label: 'Bone-dry', detail: 'harshly dry; chapped lips and static shocks' }
];

function dewComfort(dew) {
  if (typeof dew !== 'number' || Number.isNaN(dew)) return null;
  const band = DEW_SCALE.find((b) => dew >= b.min);
  return { label: band.label, effect: null, detail: `Dew point ${Math.round(dew)}° — ${band.detail}` };
}

// Current wall-clock in a location's zone. Open-Meteo's time arrays are naive
// local-to-location strings, so we compare against this (same trick as elsewhere).
function zoneNow(timeZone) {
  try {
    return new Date(new Date().toLocaleString('en-US', { timeZone }));
  } catch {
    return new Date();
  }
}

// Max precipitation probability over the look-ahead. Probability is hourly-only,
// so this scans the hourly series as a backstop trigger / detail.
function upcomingProb(hourly, now) {
  if (!hourly?.time || !hourly?.precipitation_probability) return 0;
  let max = 0;
  for (let i = 0; i < hourly.time.length; i++) {
    const min = (new Date(hourly.time[i]) - now) / 60000;
    if (min <= -60 || min > LOOKAHEAD_MIN) continue;
    const p = hourly.precipitation_probability[i];
    if (typeof p === 'number' && p > max) max = p;
  }
  return max;
}

// Hourly precipitation probability that governs a slot, or null when unknown.
// Open-Meteo labels every interval by its END: the 13:00 hourly entry covers
// 12:00-13:00, i.e. the 15-min slots labelled 12:15 through 13:00 (verified: the
// hourly amount is exactly the sum of those four slots). So a slot belongs to the
// first hourly entry at or after it — which, for an hourly series, is itself.
function slotProb(hourly, slotTime) {
  if (!hourly?.time || !hourly?.precipitation_probability) return null;
  const t = new Date(slotTime);
  for (let j = 0; j < hourly.time.length; j++) {
    if (new Date(hourly.time[j]) >= t) {
      const p = hourly.precipitation_probability[j];
      return typeof p === 'number' ? p : null;
    }
  }
  return null;
}

// Soonest upcoming precipitation the current (still-benign) sky doesn't show yet
// — from 15-minute data when available (so "<30 min" is real, not guessed from an
// hour bucket), falling back to hourly. Triggers on a rain/snow/thunder code or a
// meaningful forecast amount, not just probability (a real downpour can sit at a
// low stated chance) — though a mere trace of rain/drizzle/thunder must also have
// the odds behind it. Returns { kind, leadMin, maxMm, maxProb } or null when the
// next few hours look dry.
function upcomingPrecip(minutely, hourly, timeZone) {
  const now = zoneNow(timeZone);
  const useMin = Array.isArray(minutely?.time) && minutely.time.length > 0;
  const series = useMin ? minutely : hourly;
  if (!series?.time) return null;
  const slot = useMin ? 15 : 60; // minutes a slot represents
  const times = series.time;
  const mms = series.precipitation || [];
  const codes = series.weather_code || [];
  let kind = null;
  let leadMin = null;
  let maxMm = 0;
  for (let i = 0; i < times.length; i++) {
    const min = (new Date(times[i]) - now) / 60000;
    if (min <= -slot) continue; // slot already fully past
    if (min > LOOKAHEAD_MIN) break; // beyond the look-ahead
    const m = typeof mms[i] === 'number' ? mms[i] : 0;
    if (m > maxMm) maxMm = m;
    const c = codes[i];
    const isSnow = SNOW_CODES.has(c);
    const isThunder = THUNDER_CODES.has(c);
    const isRain = RAIN_CODES.has(c);
    // Mirror the current-conditions phantom guard: Open-Meteo over-reports rain &
    // thunder codes carrying 0 mm (a forecast "thunderstorm" with no precip), so a
    // rain/thunder code only counts when it's actually wet. Snow legitimately
    // reports ~0 mm liquid-equivalent, so trust its code.
    let wet = isSnow || m >= BREWING_MM || ((isRain || isThunder) && m > 0);
    // A trace of rain/drizzle/thunder is a forecast blip unless the odds back it
    // up. A real amount (>= BREWING_MM) still counts at any odds, snow is trusted
    // by its code, and unknown odds keep the heads-up rather than hide it.
    if (wet && !isSnow && m < BREWING_MM) {
      const p = slotProb(hourly, times[i]);
      if (p !== null && p < TRACE_MIN_PROB) wet = false;
    }
    if (kind === null && wet) {
      kind = isThunder ? 'thunder' : isSnow ? 'snow' : 'rain';
      leadMin = Math.max(0, Math.round(min));
    }
  }
  const maxProb = upcomingProb(hourly, now);
  if (kind === null) {
    if (maxProb < BREWING_PROB) return null; // dry, low odds → no heads-up
    kind = 'rain'; // high odds but no amount/code landed in a slot
    leadMin = LOOKAHEAD_MIN;
  }
  return { kind, leadMin, maxMm, maxProb };
}

const NOWCAST_MAX_AGE_MIN = 30; // a radar frame older than this no longer says where the rain is
const NOWCAST_OVERDUE_MIN = 15; // drop a nowcast this long after it said rain would be here
const SNOW_MAX_F = 34; // radar echo at or under this is snow, as in radarToCode

// The radar nowcast as it stands at `nowMs`: { kind, leadMin, distanceKm, from }
// or null when it has nothing arriving, is too old to act on, or its rain is
// overdue. A nowcast counts its lead from the radar frame, which is usually
// 5-15 minutes old by the time the card reads it, so the lead is shortened by
// the frame's age. Overdue means the rain should have been here a while ago
// and the sky is still benign: it missed, or dried up on the way.
export function radarArrival(nowcast, nowMs, tempF) {
  if (!nowcast?.arriving || typeof nowcast.leadMin !== 'number' || !nowcast.observedAt) return null;
  const ageMin = (nowMs - new Date(nowcast.observedAt).getTime()) / 60000;
  if (!(ageMin >= -5 && ageMin <= NOWCAST_MAX_AGE_MIN)) return null;
  const left = nowcast.leadMin - Math.max(0, ageMin);
  if (left < -NOWCAST_OVERDUE_MIN) return null;
  const snow = nowcast.kind === 'snow' || (typeof tempF === 'number' && tempF <= SNOW_MAX_F);
  return {
    kind: snow ? 'snow' : 'rain',
    leadMin: Math.max(0, Math.round(left)),
    distanceKm: nowcast.distanceKm,
    from: nowcast.from ?? null
  };
}

// "On radar 12 mi to the west, about 25 min out".
function radarDetail(arrival, units) {
  const metric = units === 'metric';
  const d = typeof arrival.distanceKm === 'number' ? Math.max(1, Math.round(metric ? arrival.distanceKm : arrival.distanceKm / 1.609344)) : null;
  const where = d === null ? '' : ` ${d} ${metric ? 'km' : 'mi'}${arrival.from ? ` to the ${arrival.from}` : ' away'}`;
  const m = arrival.leadMin;
  const when = m < 5 ? 'minutes out' : `about ${Math.round(m / 5) * 5} min out`;
  return `On radar${where}, ${when}`;
}

// Tiered heads-up wording by lead time — an escalating gradient as it closes in:
// on the way (~3 h) → approaching (~2 h) → incoming (~1 h) → imminent (<30 min).
function leadLabel(kind, leadMin) {
  const noun = kind === 'thunder' ? 'Storm' : kind === 'snow' ? 'Snow' : 'Rain';
  if (leadMin < 30) return `${noun} imminent`;
  if (leadMin < 90) return `${noun} incoming`;
  if (leadMin < 150) return `${noun} approaching`;
  return kind === 'thunder' ? 'Storm brewing' : `${noun} on the way`;
}

// Returns { label, effect } or null. `effect` is a WorldEffects kind (or null);
// the card only renders it when the base animation isn't a precipitation scene.
// `nowcast` is fetchNowcast's result (optional), read against `nowMs` (epoch
// ms, default the system clock); `units` picks miles or km for its tooltip.
export function headlineFlavor({ current, air, hourly, minutely, timeZone, effCode, nowcast, nowMs = Date.now(), units }) {
  if (!current) return null;
  const wind = current.wind_speed_10m ?? 0;
  const gusts = current.wind_gusts_10m ?? 0;
  const rh = current.relative_humidity_2m;
  const feels = feelsLike(current.temperature_2m, rh, wind);
  const dew = current.dew_point_2m;
  const precip = current.precipitation ?? 0;
  // Prefer the card's effective code (phantom-storm-suppressed, and overridden by
  // a live NWS observation) so we don't flag "Rain incoming" while the sky is
  // already showing observed rain.
  const code = typeof effCode === 'number' ? effCode : current.weather_code;
  const aqi = air?.us_aqi;

  if (typeof aqi === 'number' && aqi >= SMOKE_AQI) {
    return { label: 'Smoky haze', effect: 'smoke' };
  }
  if (wind >= DUST_WIND_MPH && typeof rh === 'number' && rh <= DUST_MAX_RH && precip === 0) {
    return { label: 'Blowing dust', effect: 'sand' };
  }
  // Heads-up for incoming precip while the sky still looks benign (codes 0-3) and
  // it isn't already falling. Wording escalates as it closes in (on the way →
  // imminent), with the precise lead time + amount in the tooltip.
  if (typeof code === 'number' && code <= 3 && precip === 0) {
    const up = upcomingPrecip(minutely, hourly, timeZone);
    // Radar speaks when it says sooner than the model, or the model says
    // nothing. If the model already expects a storm, keep calling it one.
    const near = radarArrival(nowcast, nowMs, current.temperature_2m);
    if (near && (!up || near.leadMin < up.leadMin)) {
      const kind = up?.kind === 'thunder' ? 'thunder' : near.kind;
      return { label: leadLabel(kind, near.leadMin), effect: null, detail: radarDetail(near, units) };
    }
    if (up) {
      const m = up.leadMin;
      const when = m < 60 ? `in ~${Math.max(5, Math.round(m / 5) * 5)} min` : `in ~${Math.round(m / 60)} h`;
      const detail =
        up.maxMm >= BREWING_MM
          ? `≈${Math.round(up.maxMm)} mm forecast ${when}`
          : `${up.maxProb}% chance within ${Math.round(LOOKAHEAD_MIN / 60)} h`;
      return { label: leadLabel(up.kind, m), effect: null, detail };
    }
  }
  if (typeof feels === 'number' && feels >= SCORCHING_F) {
    return { label: 'Scorching', effect: null };
  }
  if (typeof feels === 'number' && feels <= FRIGID_F) {
    return { label: 'Frigid', effect: null };
  }
  if (wind >= WINDY_MPH || gusts >= GUSTY_MPH) {
    return { label: 'Windy', effect: 'leaves' };
  }
  // Nothing urgent — fall through to the dew-point comfort word.
  return dewComfort(dew);
}
