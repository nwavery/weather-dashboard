import { feelsLike } from './feelsLike.js';

// Headline "flavor" for real cities: the WMO weather code only describes the
// sky, so conditions like wind, humidity extremes, smoke, or an imminent storm
// never reach the headline on their own. This resolver picks AT MOST ONE
// modifier by severity and (optionally) an ambient particle effect to go with
// it. Fictional cities never use this — they have their own taglines.
//
// Precedence (most attention-worthy first):
//   Smoky haze > Blowing dust > Icy > incoming precip (on the way→imminent) >
//   precip possible > Scorching/Frigid > the most notable thing right now >
//   comfort word
//
// "Most notable" weighs what the card's own data says is unusual about this
// moment: a big temperature swing in the next few hours, wind that makes it
// feel far colder than it is, heat that feels far hotter, air saturated
// enough to fog, a sky about to clear or cloud over, strong sun, or wind.
// Each scores how far past its threshold it is, and the strongest one speaks.
//
// The comfort word reads the season. In warm air dew point is what you feel
// (Bone-dry → Miserable). In cold air nearly every dew point lands in the
// bottom bands, so a dew-point word would say "dry" all winter; there the word
// comes from relative humidity instead (Bone-dry → Raw). And no comfort word
// calls the air dry while it is precipitating or likely about to.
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
const POSSIBLE_PROB = 40; // % chance in the look-ahead that earns a soft "Rain possible"
const HUMID_DEW_F = 50; // at or above this dew point the comfort word comes from dew point
const SNOW_MAX_F = 34; // precip at or under this is snow, as in radarToCode
const KIND_WINDOW_MIN = 60; // an event's kind is judged over this long from its onset

const THUNDER_CODES = new Set([95, 96, 99]);
const SNOW_CODES = new Set([71, 73, 75, 77, 85, 86]);
const RAIN_CODES = new Set([51, 53, 55, 56, 57, 61, 63, 65, 66, 67, 80, 81, 82]);
const FREEZING_CODES = new Set([56, 57, 66, 67]); // freezing drizzle and rain

// The comfort word: the lowest-precedence flavor, filling the headline when
// nothing more notable claims it. `detail` surfaces as a hover tooltip.
//
// Once the dew point is high enough to be what you feel (50°F and up), the
// dew-point scale names it, Ideal comfort → Miserable. Below that, dew point
// says "dry" on nearly every cool-season day, so relative humidity judges the
// air instead, worded for the temperature.
const DRY_LABELS = new Set(['Quite dry', 'Bone-dry']);
const DEW_SCALE = [
  { min: 76, label: 'Miserable', detail: 'dangerously saturated; high risk of heat exhaustion' },
  { min: 70, label: 'Oppressive', detail: 'thick, tropical, and exhausting' },
  { min: 65, label: 'Sticky', detail: 'uncomfortable and heavy; AC territory' },
  { min: 60, label: 'Muggy', detail: 'sticky and damp; sweat is slow to evaporate' },
  { min: 55, label: 'Noticeable humidity', detail: 'a hint of moisture, still very acceptable' },
  { min: HUMID_DEW_F, label: 'Ideal comfort', detail: 'the sweet spot — effortless and light' }
];

// Relative humidity (%) bands for drier air. At Wiley Post (near Rohan) last
// winter, under 30% held 13% of daytime hours and under 18% about 1%.
function humidityBand(rh, temp) {
  if (rh >= 85) return temp < 50 ? { label: 'Raw', detail: 'cold and damp; the chill cuts through layers' } : { label: 'Damp', detail: 'mild but damp' };
  if (rh >= 30) return temp < 60 ? { label: 'Crisp', detail: 'cool, clean air' } : { label: 'Fresh', detail: 'pleasant and fresh; great for being active' };
  if (rh >= 18) return { label: 'Quite dry', detail: 'dry air; skin and lips feel it' };
  return { label: 'Bone-dry', detail: 'harshly dry; static shocks, and fire weather if it is windy' };
}

const num = (v) => typeof v === 'number' && !Number.isNaN(v);

// °F (canonical) shown in the card's units.
const deg = (f, units) => `${Math.round(units === 'metric' ? ((f - 32) * 5) / 9 : f)}°`;
const degDiff = (f, units) => `${Math.round(units === 'metric' ? (f * 5) / 9 : f)}°`;

// The comfort word. `damp` is true while precip or fog is falling or
// forming: then no word calls the air dry.
function comfortWord({ temp, rh, dew, damp, units }) {
  let out = null;
  if (num(dew) && dew >= HUMID_DEW_F) {
    const band = DEW_SCALE.find((b) => dew >= b.min);
    out = { label: band.label, effect: null, detail: `Dew point ${deg(dew, units)} — ${band.detail}` };
  } else if (num(temp) && num(rh)) {
    const band = humidityBand(rh, temp);
    out = { label: band.label, effect: null, detail: `Humidity ${Math.round(rh)}% at ${deg(temp, units)} — ${band.detail}` };
  }
  if (out && damp && DRY_LABELS.has(out.label)) return null;
  return out;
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
    // An entry is labelled by its END, so one at or before now covers an hour
    // that is over: a shower that has passed no longer counts.
    if (min <= 0 || min > LOOKAHEAD_MIN) continue;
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
function upcomingPrecip(minutely, hourly, timeZone, tempF) {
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
  let snowSlots = 0;
  let rainSlots = 0;
  let thunder = false;
  let onset = null; // minutes to the first wet slot, unrounded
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
    if (wet && onset === null) {
      onset = min;
      leadMin = Math.max(0, Math.round(min));
    }
    // The kind comes from the first hour after onset, the hour the lead-time
    // wording speaks for.
    if (wet && min - onset < KIND_WINDOW_MIN) {
      if (isThunder) thunder = true;
      else if (isSnow) snowSlots++;
      else rainSlots++;
    }
  }
  const maxProb = upcomingProb(hourly, now);
  // Name the event after most of its first hour, not its first slot: rain
  // changing to snow within the hour is snow. Thunder in that hour is a storm.
  if (leadMin !== null) kind = thunder ? 'thunder' : snowSlots > rainSlots ? 'snow' : 'rain';
  if (kind === null) {
    // No amount or code landed in a slot: only the odds speak.
    const fallback = num(tempF) && tempF <= SNOW_MAX_F ? 'snow' : 'rain';
    if (maxProb >= BREWING_PROB) return { kind: fallback, leadMin: LOOKAHEAD_MIN, maxMm, maxProb };
    if (maxProb >= POSSIBLE_PROB) return { kind: fallback, leadMin: null, maxMm, maxProb, possible: true };
    return null; // dry, low odds → no heads-up
  }
  return { kind, leadMin, maxMm, maxProb };
}

const NOWCAST_MAX_AGE_MIN = 30; // a radar frame older than this no longer says where the rain is
const NOWCAST_OVERDUE_MIN = 15; // drop a nowcast this long after it said rain would be here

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

// ── The most notable thing right now ─────────────────────────────────────
const SWING_DROP_F = 15; // a fall this big within SWING_MIN is notable at any hour…
const SWING_RISE_F = 20; // …a rise must beat ordinary morning warming
const SWING_MIN = 180;
const CHILL_GAP_F = 10; // wind making it feel this much colder (air at or under 50°)
const HEAT_GAP_F = 8; // humidity making it feel this much hotter (air at or over 80°)
const FOG_SPREAD_F = 2; // air this close to its dew point…
const FOG_WIND_MPH = 5; // …in wind this light can fog
const OVERCAST = 85; // % cloud: "clearing" goes from at least this…
const OPEN_SKY = 25; // …to at most this within SWING_MIN, "clouding over" the reverse
const STRONG_UV = 8;

// Hourly entries from `fromMin` to `toMin` minutes of `now`, as { min, time, v }.
function hoursAhead(hourly, key, now, fromMin, toMin) {
  const out = [];
  const vs = hourly?.[key];
  if (!hourly?.time || !Array.isArray(vs)) return out;
  for (let i = 0; i < hourly.time.length; i++) {
    const min = (new Date(hourly.time[i]) - now) / 60000;
    if (min < fromMin || min > toMin || !num(vs[i])) continue;
    out.push({ min, time: hourly.time[i], v: vs[i] });
  }
  return out;
}

// "8 PM" / "20:00" from an Open-Meteo local time string.
function clock(time, units) {
  const h = Number(String(time).slice(11, 13));
  if (units === 'metric') return `${String(h).padStart(2, '0')}:00`;
  return `${h % 12 || 12} ${h < 12 ? 'AM' : 'PM'}`;
}

// Every candidate that clears its threshold, with a score (1 = just at it).
function notableCandidates({ current, hourly, timeZone, feels, units, benignSky }) {
  const out = [];
  const temp = current.temperature_2m;
  const wind = current.wind_speed_10m ?? 0;
  const gusts = current.wind_gusts_10m ?? 0;
  const now = zoneNow(timeZone);
  const speed = (v) => (units === 'metric' ? `${Math.round(v * 1.609344)} km/h` : `${Math.round(v)} mph`);
  if (num(temp)) {
    // Temperature swing: the biggest move from now over the next few hours.
    let lo = null;
    let hi = null;
    for (const e of hoursAhead(hourly, 'temperature_2m', now, 0, SWING_MIN)) {
      if (!lo || e.v < lo.v) lo = e;
      if (!hi || e.v > hi.v) hi = e;
    }
    if (lo && temp - lo.v >= SWING_DROP_F) {
      out.push({ score: (temp - lo.v) / SWING_DROP_F, label: 'Turning colder', detail: `Down ${degDiff(temp - lo.v, units)} to ${deg(lo.v, units)} by ${clock(lo.time, units)}` });
    }
    if (hi && hi.v - temp >= SWING_RISE_F) {
      out.push({ score: (hi.v - temp) / SWING_RISE_F, label: 'Warming fast', detail: `Up ${degDiff(hi.v - temp, units)} to ${deg(hi.v, units)} by ${clock(hi.time, units)}` });
    }
    // Wind chill and heat index, measured as the gap from the air itself.
    if (num(feels) && temp <= 50 && temp - feels >= CHILL_GAP_F) {
      out.push({ score: (temp - feels) / CHILL_GAP_F, label: 'Biting wind', detail: `Feels like ${deg(feels, units)}, ${degDiff(temp - feels, units)} colder than the air` });
    }
    if (num(feels) && temp >= 80 && feels - temp >= HEAT_GAP_F) {
      out.push({ score: (feels - temp) / HEAT_GAP_F, label: 'Steamy', detail: `Feels like ${deg(feels, units)}, ${degDiff(feels - temp, units)} hotter than the air` });
    }
    // Saturated, still air under a sky that isn't already fog or precip.
    const dew = current.dew_point_2m;
    if (benignSky && num(dew) && temp - dew <= FOG_SPREAD_F && wind <= FOG_WIND_MPH) {
      out.push({ score: 1, label: 'Fog possible', detail: `Air within ${degDiff(Math.max(0, temp - dew), units)} of its dew point, wind ${speed(wind)}` });
    }
  }
  // The sky about to change: overcast clearing, or open sky clouding over.
  const cc = current.cloud_cover;
  if (benignSky && num(cc)) {
    const ahead = hoursAhead(hourly, 'cloud_cover', now, 0, SWING_MIN);
    const open = ahead.find((e) => e.v <= OPEN_SKY);
    const shut = ahead.find((e) => e.v >= OVERCAST);
    if (cc >= OVERCAST && open) out.push({ score: 1, label: 'Clearing soon', detail: `Clouds ${Math.round(cc)}% now, ${Math.round(open.v)}% by ${clock(open.time, units)}` });
    if (cc <= OPEN_SKY && shut) out.push({ score: 1, label: 'Clouding over', detail: `Clouds ${Math.round(cc)}% now, ${Math.round(shut.v)}% by ${clock(shut.time, units)}` });
  }
  const uv = current.uv_index;
  if (num(uv) && uv >= STRONG_UV) {
    out.push({ score: uv / STRONG_UV, label: 'Strong sun', detail: `UV index ${Math.round(uv)}` });
  }
  // Wind last: on a tie, a more specific word wins.
  if (wind >= WINDY_MPH || gusts >= GUSTY_MPH) {
    out.push({ score: Math.max(wind / WINDY_MPH, gusts / GUSTY_MPH), label: 'Windy', effect: 'leaves', detail: `Wind ${speed(wind)}, gusts ${speed(gusts)}` });
  }
  return out;
}

// The strongest candidate, or null. Earlier candidates win ties.
export function mostNotable(opts) {
  let best = null;
  for (const c of notableCandidates(opts)) if (!best || c.score > best.score) best = c;
  return best ? { label: best.label, effect: best.effect ?? null, detail: best.detail } : null;
}

// Returns { label, effect } or null. `effect` is a WorldEffects kind (or null);
// the card only renders it when the base animation isn't a precipitation scene.
// `nowcast` is fetchNowcast's result (optional), read against `nowMs` (epoch
// ms, default the system clock); `units` picks miles or km for its tooltip.
export function headlineFlavor({ current, air, hourly, minutely, timeZone, effCode, nowcast, nowMs = Date.now(), units }) {
  if (!current) return null;
  const wind = current.wind_speed_10m ?? 0;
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
  // Freezing rain or drizzle glazes whatever it lands on. Its own codes mean
  // the model or station already sees it freezing, often with the air at
  // 33-34°F; any other rain at or below 32°F does too.
  const t = current.temperature_2m;
  if (typeof code === 'number' && (FREEZING_CODES.has(code) || (RAIN_CODES.has(code) && num(t) && t <= 32))) {
    return { label: 'Icy', effect: null, detail: num(t) ? `At ${deg(t, units)} it freezes on contact` : 'Freezes on contact' };
  }
  // Heads-up for incoming precip while the sky still looks benign (codes 0-3) and
  // it isn't already falling. Wording escalates as it closes in (on the way →
  // imminent), with the precise lead time + amount in the tooltip.
  if (typeof code === 'number' && code <= 3 && precip === 0) {
    const up = upcomingPrecip(minutely, hourly, timeZone, current.temperature_2m);
    // Radar speaks when it says sooner than the model, or the model says
    // nothing. If the model already expects a storm, keep calling it one.
    const near = radarArrival(nowcast, nowMs, current.temperature_2m);
    if (near && (!up || up.possible || near.leadMin < up.leadMin)) {
      const kind = up?.kind === 'thunder' ? 'thunder' : near.kind;
      return { label: leadLabel(kind, near.leadMin), effect: null, detail: radarDetail(near, units) };
    }
    if (up?.possible) {
      const noun = up.kind === 'snow' ? 'Snow' : 'Rain';
      return { label: `${noun} possible`, effect: null, detail: `${up.maxProb}% chance within ${Math.round(LOOKAHEAD_MIN / 60)} h` };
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
  const benignSky = typeof code === 'number' && code <= 3 && precip === 0;
  const notable = mostNotable({ current, hourly, timeZone, feels, units, benignSky });
  if (notable) return notable;
  // Nothing notable — fall through to the comfort word. Precip falling (or
  // fog) rules out a "dry" word.
  const damp = precip > 0 || (typeof code === 'number' && code >= 45);
  return comfortWord({ temp: current.temperature_2m, rh, dew, damp, units });
}
