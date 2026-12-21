import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';

// The 5-day row with an outlook on it: which tiles are marked, and the text.

let server;
let DailyForecast;
before(async () => {
  server = await createServer({
    root: fileURLToPath(new URL('..', import.meta.url)),
    configFile: false,
    logLevel: 'silent',
    appType: 'custom',
    server: { middlewareMode: true, hmr: false, watch: null },
    esbuild: { jsx: 'automatic' }
  });
  ({ DailyForecast } = await server.ssrLoadModule('/src/components/DailyForecast.jsx'));
});
after(() => server.close());

const daily = {
  time: ['2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24', '2026-12-25', '2026-12-26'],
  temperature_2m_max: [60, 61, 62, 63, 64, 65],
  temperature_2m_min: [40, 41, 42, 43, 44, 45],
  weather_code: [0, 95, 0, 0, 0, 0]
};
const risk = (day, hazard, tier) => {
  const start = Date.parse(`2026-12-${day}T12:00Z`);
  return { hazard, tier, label: `${hazard} label`, detail: 'odds', start, end: start + 24 * 3600e3 };
};
const render = (risks, now = '2026-12-21T20:00Z', extra = {}) =>
  renderToStaticMarkup(createElement(DailyForecast, { daily, timeZone: 'America/Chicago', nowMs: Date.parse(now), outlook: risks && { risks }, ...extra }));
const lines = (html) => html.split('<div class="risk-line ').slice(1).map((s) => s.replace(/^[^>]*>/, '').replace(/<[^>]+>/g, '').trim());

test('with no risk the row is what it was without an outlook', () => {
  assert.equal(render([]), render(null));
  assert.ok(!render([]).includes('risk'));
});

test('a risk marks its own tile and gets a line naming the day', () => {
  const html = render([risk(22, 'storm', 1)]);
  assert.deepEqual([...html.matchAll(/daily-item--risk (risk-\d)"><div class="daily-date">([^<]*)/g)].map((m) => [m[1], m[2]]), [['risk-1', '22 Tue']]);
  assert.deepEqual(lines(html), ['⛈️ Tuesday: storm label · odds']);
});

test('the two worst get lines, in date order, and the rest are counted', () => {
  const html = render([risk(21, 'fire', 1), risk(22, 'storm', 2), risk(22, 'flood', 1), risk(24, 'winter', 3)]);
  assert.deepEqual(lines(html), ['⛈️ Tuesday: storm label · odds', '❄️ Thursday: winter label · odds · +2 more']);
  assert.ok(html.includes('⛈️🌊'), 'a day with two hazards shows both');
});

test('today, and last evening’s risk after midnight, say so', () => {
  assert.deepEqual(lines(render([risk(21, 'fire', 2)])), ['🔥 Today: fire label · odds']);
  assert.deepEqual(lines(render([risk(20, 'storm', 1)], '2026-12-21T08:00Z')), ['⛈️ Until 6:00 AM: storm label · odds']);
  assert.deepEqual(lines(render([risk(20, 'storm', 1)], '2026-12-21T08:00Z', { units: 'metric' })), ['⛈️ Until 6:00: storm label · odds']);
});
