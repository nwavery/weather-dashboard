import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseUtc, readOutlook, fetchOutlook, mergeOutlook, dangerDays, worst } from '../src/lib/outlook.js';

// Real identify answers from 2026-12-21: storm at downtown Oklahoma City (a
// Slight Risk for the 22nd), fire near Denver (day 1) and in south Texas (day
// 3), flood on Long Island Sound (day 4), winter on Mt. Hood (days 1-3).
const REAL = JSON.parse(readFileSync(new URL('./fixtures/outlook.json', import.meta.url), 'utf8'));
const TZ = 'America/Chicago';
const at = (iso) => Date.parse(iso);
const DATES = ['2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24', '2026-12-25'];
const days = (risks, nowMs, dates = DATES, timeZone = TZ) => dangerDays({ risks }, { dates, timeZone, nowMs });
const layer = (layerName, attributes) => ({ layerName, attributes });

test('parseUtc reads the three formats and nothing else', () => {
  assert.equal(parseUtc('202612221200'), at('2026-12-22T12:00Z'));
  assert.equal(parseUtc('2026-12-24 12:00:00'), at('2026-12-24T12:00Z'));
  assert.equal(parseUtc('18Z 2026/12/21'), at('2026-12-21T18:00Z'));
  for (const s of [null, undefined, '', 'Null', 'Day 1']) assert.ok(Number.isNaN(parseUtc(s)), String(s));
});

test('a real Slight Risk gives its level, its odds and the right day', () => {
  const [r, ...rest] = readOutlook('storm', REAL.storm);
  assert.equal(rest.length, 0);
  assert.equal(r.label, 'Severe storm risk, level 2 of 5');
  assert.equal(r.detail, 'hail 15%, wind 15%, tornado 2%');
  assert.equal(r.tier, 1);
  const [d] = days([r], at('2026-12-21T23:00Z'));
  assert.equal(d.date, '2026-12-22');
  assert.equal(d.overnight, false);
});

test('real fire, flood and winter answers are read, each with its own field names', () => {
  const [f1] = readOutlook('fire', REAL.fire1);
  assert.deepEqual([f1.label, f1.tier, f1.end], ['Critical fire weather', 2, at('2026-12-22T12:00Z')]);
  const [f3] = readOutlook('fire', REAL.fire3);
  assert.deepEqual([f3.detail, f3.tier, f3.start], ['40% chance of critical conditions', 1, at('2026-12-23T12:00Z')]);
  const [fl] = readOutlook('flood', REAL.flood);
  assert.deepEqual([fl.detail, fl.tier, fl.start], ['at least 15% chance nearby', 1, at('2026-12-24T12:00Z')]);
  // Minor on days 1 and 3; day 2 is only a "winter weather area".
  const w = readOutlook('winter', REAL.winter);
  assert.deepEqual(w.map((r) => [r.detail, r.start]), [
    ['minor impacts expected', at('2026-12-21T18:00Z')],
    ['minor impacts expected', at('2026-12-23T18:00Z')]
  ]);
  assert.equal(w[0].end, at('2026-12-22T18:00Z')); // day 1 comes without an end
});

test('the lowest levels are left out', () => {
  const day = { valid: '202612221200', expire: '202612231200' };
  for (const label of ['TSTM', 'MRGL', 'Null', null]) {
    assert.deepEqual(readOutlook('storm', [layer('Day 2 Categorical Outlook', { ...day, label })]), [], String(label));
  }
  assert.deepEqual(readOutlook('fire', [layer('Day 1 Outlook', { Outlook: '5', 'Valid Date Time': day.valid, 'Expiration Date': day.expire })]), []);
  assert.deepEqual(readOutlook('flood', [layer('Excessive Rainfall Day 1', { 'Excessive Rain Outlook': 'Marginal (At Least 5%)', 'Start Time': '2026-12-22 12:00:00', 'End Time': '2026-12-23 12:00:00' })]), []);
});

test('storm levels climb, and overlapping areas give the highest', () => {
  const day = { valid: '202612221200', expire: '202612231200' };
  const cat = (...labels) => readOutlook('storm', labels.map((label) => layer('Day 2 Categorical Outlook', { ...day, label })));
  assert.deepEqual(['SLGT', 'ENH', 'MDT', 'HIGH'].map((l) => cat(l)[0].tier), [1, 2, 3, 3]);
  assert.equal(cat('ENH', 'MRGL', 'SLGT')[0].label, 'Severe storm risk, level 3 of 5');
  // "Significant" hatching has no percentage and adds nothing.
  const sig = [layer('Day 2 Categorical Outlook', { ...day, label: 'ENH' }), layer('Day 2 Probabilistic Hail Outlook', { label: 'SIGN' })];
  assert.equal(readOutlook('storm', sig)[0].detail, '');
});

test('day 5 storm risks, which carry no dates, are dated from the issue date', () => {
  // SPC issued this day 5 area on 2026-05-15, valid 12Z on the 19th.
  const [r] = readOutlook('storm', [layer('Day 5 Probabilistic Outlook', { 'dn value': '15', 'GIS Source': 'day5otlk_20260515_2130_prob' })]);
  assert.equal(r.start, at('2026-05-19T12:00Z'));
  assert.equal(r.end, at('2026-05-20T12:00Z'));
  assert.equal(r.detail, '15% chance nearby');
  // Day 4 has dates and they win. No date at all: dropped, not guessed.
  const [d4] = readOutlook('storm', [layer('Day 4 Probabilistic Outlook', { 'dn value': '30', valid: '202605181200', expire: '202605191200', 'GIS Source': 'x' })]);
  assert.deepEqual([d4.start, d4.tier], [at('2026-05-18T12:00Z'), 2]);
  assert.deepEqual(readOutlook('storm', [layer('Day 5 Probabilistic Outlook', { 'dn value': '15', 'GIS Source': 'x' })]), []);
  assert.deepEqual(readOutlook('storm', [layer('Day 5 Probabilistic Outlook', { 'dn value': '0', 'GIS Source': 'day5otlk_20260515_2130_prob' })]), []);
});

const storm = (start, extra) => ({ hazard: 'storm', tier: 1, label: 's', detail: '', start: at(start), end: at(start) + 24 * 3600e3, ...extra });

test('an outlook day lands on the same local date from coast to coast, summer and winter', () => {
  for (const tz of ['America/New_York', TZ, 'America/Denver', 'America/Los_Angeles']) {
    assert.equal(days([storm('2026-12-22T12:00Z')], at('2026-12-21T20:00Z'), DATES, tz)[0].date, '2026-12-22', tz);
    assert.equal(days([storm('2026-12-22T18:00Z')], at('2026-12-21T20:00Z'), DATES, tz)[0].date, '2026-12-22', `${tz} winter`);
    assert.equal(days([storm('2026-07-04T12:00Z')], at('2026-07-04T13:00Z'), ['2026-07-04'], tz)[0].date, '2026-07-04', `${tz} July`);
  }
});

test('past midnight an open risk stays, on today, until the minute it ends', () => {
  const r = storm('2026-12-21T12:00Z');
  const next = DATES.slice(1);
  const [d] = days([r], at('2026-12-22T08:00Z'), next); // 2 AM on the 22nd
  assert.deepEqual([d.date, d.overnight], ['2026-12-22', true]);
  assert.equal(days([r], r.end - 1, next).length, 1);
  assert.equal(days([r], r.end, next).length, 0);
  // Today's own risk of the same kind takes the tile over at the same tier.
  const both = days([r, storm('2026-12-22T12:00Z')], at('2026-12-22T08:00Z'), next);
  assert.deepEqual(both.map((x) => x.overnight), [false]);
});

test('days off the row are dropped, and each day lists its worst first', () => {
  assert.deepEqual(days([storm('2026-12-26T12:00Z')], at('2026-12-21T20:00Z')), []);
  const out = days(
    [storm('2026-12-23T12:00Z'), storm('2026-12-22T12:00Z'), storm('2026-12-22T12:00Z', { hazard: 'flood', tier: 3 }), storm('2026-12-22T12:00Z', { tier: 2 })],
    at('2026-12-21T20:00Z')
  );
  assert.deepEqual(out.map((r) => `${r.date.slice(8)} ${r.hazard} ${r.tier}`), ['22 flood 3', '22 storm 2', '23 storm 1']);
  assert.deepEqual(worst([...out].reverse(), 2).map((r) => r.tier), [2, 3]);
});

test('no outlook, or a bad time zone, marks nothing', () => {
  assert.deepEqual(dangerDays(null, { dates: DATES, timeZone: TZ, nowMs: 0 }), []);
  assert.deepEqual(days([storm('2026-12-22T12:00Z')], 0, DATES, 'Not/AZone'), []);
});

// ── fetchOutlook ────────────────────────────────────────────────────────────
const hazardOf = (url) => ({ SPC_wx_outlks: 'storm', SPC_firewx: 'fire1', wpc_precip_hazards: 'flood', wpc_wssi: 'winter' })[new URL(url).pathname.split('/')[5]];
let lat = 30;
const point = () => ({ latitude: (lat += 0.1), longitude: -97.5, timeZone: TZ });
const server = (log = [], fail = () => false) => async (url) => {
  const h = hazardOf(url);
  log.push(h);
  if (fail(h)) return new Response(JSON.stringify({ error: { code: 500, message: 'busy' } })); // a 200, as ArcGIS does
  return new Response(JSON.stringify({ results: REAL[h] }));
};

test('one request per service, at a rounded point', async () => {
  const urls = [];
  const got = await fetchOutlook({ latitude: 35.46756, longitude: -97.51643 }, { fetch: (u) => (urls.push(u), server()(u)) });
  assert.equal(urls.length, 4);
  for (const u of urls) assert.equal(new URL(u).searchParams.get('geometry'), '-97.52,35.47');
  assert.deepEqual(got.risks.map((r) => r.hazard), ['storm', 'fire', 'flood', 'winter', 'winter']);
  assert.deepEqual(got.failed, []);
});

test('outside the lower 48 nothing is asked', async () => {
  const log = [];
  for (const [latitude, longitude] of [[51.5, -0.1], [61.2, -149.9], [21.3, -157.9], [-33.9, 151.2]]) {
    assert.deepEqual((await fetchOutlook({ latitude, longitude }, { fetch: server(log) })).risks, []);
  }
  assert.deepEqual((await fetchOutlook({}, { fetch: server(log) })).risks, []);
  assert.deepEqual(log, []);
});

test('a service that fails is named and retried; the rest stay cached', async () => {
  const loc = point();
  const log = [];
  let down = true;
  const opts = { fetch: server(log, (h) => down && h === 'storm'), cache: new Map() };
  const first = await fetchOutlook(loc, opts);
  assert.deepEqual(first.failed, ['storm']);
  assert.equal(first.risks.some((r) => r.hazard === 'storm'), false);
  down = false;
  log.length = 0;
  const second = await fetchOutlook(loc, opts);
  assert.deepEqual(log, ['storm']);
  assert.deepEqual(second.failed, []);
  await assert.rejects(fetchOutlook(point(), { fetch: server([], () => true) }), /Outlook API 500/);
});

test('bad options throw, an aborted signal calls nothing, and a deadline ends a stall', async () => {
  const log = [];
  const cache = new Map();
  const loc = point();
  await fetchOutlook(loc, { fetch: server(log), cache });
  log.length = 0;
  await assert.rejects(fetchOutlook(loc, { fetch: server(log), cache, timeoutMs: 0 }), TypeError);
  await assert.rejects(fetchOutlook(loc, { fetch: server(log), cache, signal: AbortSignal.abort() }), { name: 'AbortError' });
  await assert.rejects(fetchOutlook(point(), { fetch: server(log), signal: AbortSignal.abort() }), { name: 'AbortError' });
  assert.deepEqual(log, []);
  await assert.rejects(fetchOutlook(point(), { fetch: () => new Promise(() => {}), timeoutMs: 50 }), { name: 'TimeoutError' });
});

test('a blip keeps a warning for the same place, and only there', () => {
  const here = { latitude: 35.47, longitude: -97.52 };
  const s = storm('2026-12-22T12:00Z');
  const f = storm('2026-12-22T12:00Z', { hazard: 'fire' });
  const prev = { point: '35.47,-97.52', risks: [s, f], failed: [] };
  assert.equal(mergeOutlook(prev, null, here), prev);
  assert.equal(mergeOutlook(prev, null, { latitude: 40, longitude: -100 }), null);
  assert.equal(mergeOutlook(null, null, here), null);
  // Only the hazard that failed is carried over; the others' news stands.
  assert.deepEqual(mergeOutlook(prev, { point: prev.point, risks: [], failed: ['storm'] }, here).risks, [s]);
  assert.deepEqual(mergeOutlook(prev, { point: '40.00,-100.00', risks: [], failed: ['storm'] }, here).risks, []);
  assert.deepEqual(mergeOutlook(prev, { point: prev.point, risks: [], failed: [] }, here).risks, []);
});
