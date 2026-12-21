import { formatTemperature, formatShortTime } from '../lib/format.js';
import { weatherInfo } from '../data/weatherCodes.js';
import { dangerDays, worst } from '../lib/outlook.js';

const DISPLAY_DAYS = 5;
const RISK_LINES = 2;
const RISK_EMOJI = { storm: '⛈️', fire: '🔥', flood: '🌊', winter: '❄️' };

// The date string is already local to this location, so render its weekday
// directly (local noon, no tz re-conversion) so it can't shift a day.
function dayLabel(ds, opts) {
  const dt = new Date(+ds.slice(0, 4), +ds.slice(5, 7) - 1, +ds.slice(8, 10), 12);
  return new Intl.DateTimeFormat('en-US', opts).format(dt);
}

// `outlook` is fetchOutlook's result (optional), read against `nowMs`. A day
// with an official hazard risk gets a colored tile, and the worst risks get a
// line of text under the row, since a wall display has no hover.
export function DailyForecast({ daily, timeZone, units = 'imperial', outlook = null, nowMs = Date.now() }) {
  if (!daily?.time) {
    return (
      <div className="daily-forecast">
        <span className="section-label">5-Day Forecast</span>
        <div className="daily-forecast-container">
          <div className="daily-item-placeholder">Loading daily forecast…</div>
        </div>
      </div>
    );
  }

  const dates = daily.time.slice(0, DISPLAY_DAYS);
  const risks = outlook ? dangerDays(outlook, { dates, timeZone, nowMs }) : [];
  const lines = worst(risks, RISK_LINES);

  const items = [];
  for (let i = 0; i < DISPLAY_DAYS && i < daily.time.length; i++) {
    const ds = daily.time[i]; // YYYY-MM-DD
    let label = '?? ??';
    if (typeof ds === 'string' && ds.length >= 10) {
      label = dayLabel(ds, { weekday: 'short', day: 'numeric' });
    }
    const info = weatherInfo(daily.weather_code?.[i]);
    const dayRisks = risks.filter((r) => r.date === ds);
    const tier = Math.max(0, ...dayRisks.map((r) => r.tier));
    items.push(
      <div className={tier ? `daily-item daily-item--risk risk-${tier}` : 'daily-item'} key={i}>
        <div className="daily-date">{label}</div>
        <div className="daily-icon">
          <img src={`https://openweathermap.org/img/wn/${info.icon}.png`} alt={info.description} title={info.description} />
        </div>
        <div className="daily-temp">
          <span className="daily-max">{formatTemperature(daily.temperature_2m_max?.[i], units)}</span>
          <span className="daily-sep">/</span>
          <span className="daily-min">{formatTemperature(daily.temperature_2m_min?.[i], units)}</span>
        </div>
        {tier ? (
          <div className="daily-risk" aria-hidden="true">
            {dayRisks.map((r) => RISK_EMOJI[r.hazard]).join('')}
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div className="daily-forecast">
      <span className="section-label">5-Day Forecast</span>
      <div className="daily-forecast-container">{items}</div>
      {lines.length ? (
        <div className="risk-lines">
          {lines.map((r) => (
            <div className={`risk-line risk-${r.tier}`} key={`${r.date}-${r.hazard}`}>
              <span aria-hidden="true">{RISK_EMOJI[r.hazard]}</span>{' '}
              <span className="risk-when">
                {r.overnight
                  ? `Until ${formatShortTime(new Date(r.end), timeZone, units)}`
                  : r.date === dates[0]
                    ? 'Today'
                    : dayLabel(r.date, { weekday: 'long' })}
              </span>
              {`: ${r.label}`}
              {r.detail ? <span className="risk-detail">{` · ${r.detail}`}</span> : null}
              {risks.length > lines.length && r === lines[lines.length - 1] ? (
                <span className="risk-detail">{` · +${risks.length - lines.length} more`}</span>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
