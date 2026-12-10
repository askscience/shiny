/**
 * Top HUD bar.
 * - Clock + local weather: CORE chrome — always on, plugin-free.
 */

import { getCurrentPosition } from './gps.js';
import { setIcon } from '../ui/index.js';
import { tempText, weatherIconStem, weatherLabel } from './weatherShared.js';
import { formatLocationDate, formatLocationTime } from './clockShared.js';
import { getLocale, t } from './i18n.js';

const clockEl = document.querySelector('.hud-clock');
const clockTimeEl = document.getElementById('hud-clock-time');
const clockDateEl = document.getElementById('hud-clock-date');
const meteoEl = document.getElementById('hud-meteo');
const meteoIconEl = document.getElementById('hud-meteo-icon');
const meteoTempEl = document.getElementById('hud-meteo-temp');
const meteoLabelEl = document.getElementById('hud-meteo-label');

let clockTimer = null;
let lastWeatherKey = '';
let lastWeatherAt = 0;
const WEATHER_TTL_MS = 10 * 60 * 1000;

/**
 * The latest fix + forecast, `null` until the first one lands. The chip, the
 * clock's zone, the clock popover and the weather menu all read it, and every
 * new copy rides out on `weather:update`.
 */
let weatherState = null;
/** IANA zone of the located place — the clock follows it, not the OS. */
let locationTimeZone = null;
/** Why there is nothing to show yet ('location' | 'offline'); null when fine. */
let weatherError = null;

/** The chip/menu text for a failure code (the code itself is locale-free). */
function weatherErrorText(code) {
  return code === 'location' ? t('weather.locationUnavailable') : t('weather.offline');
}

/** Time and date of the located place (the OS zone until one is known). */
function formatClock() {
  const now = new Date();
  const locale = getLocale();
  // Written only when the text changes: setting textContent replaces the
  // node even with the same string, which repainted the blurred bar and woke
  // every observer of the dock (the Touch Bar mirror) once a second.
  setText(clockTimeEl, formatLocationTime(now, locationTimeZone, locale));
  setText(clockDateEl, formatLocationDate(now, locationTimeZone, locale));
}

function setText(el, text) {
  if (el && el.textContent !== text) el.textContent = text;
}

/** Open-Meteo's parallel `daily` arrays as one row per day. */
function forecastDays(daily) {
  if (!Array.isArray(daily?.time)) return [];
  return daily.time.map((date, i) => ({
    date,
    code: daily.weather_code?.[i] ?? 0,
    min: daily.temperature_2m_min?.[i],
    max: daily.temperature_2m_max?.[i],
  }));
}

/** Nothing to show yet — record and say which half of the chain failed. */
function markWeatherUnavailable(reason) {
  weatherError = reason;
  window.dispatchEvent(new CustomEvent('weather:update', { detail: weatherState }));
  if (weatherState) return;
  if (meteoTempEl) meteoTempEl.textContent = '—';
  if (meteoLabelEl) meteoLabelEl.textContent = weatherErrorText(reason);
  meteoEl?.classList.add('unavailable');
}

async function refreshLocalWeather(lat, lon) {
  if (!meteoEl || lat == null || lon == null) return;
  const key = `${lat.toFixed(2)},${lon.toFixed(2)}`;
  const now = Date.now();
  if (key === lastWeatherKey && now - lastWeatherAt < WEATHER_TTL_MS) return;

  meteoEl.classList.add('loading');
  try {
    const url = new URL('https://api.open-meteo.com/v1/forecast');
    url.searchParams.set('latitude', String(lat));
    url.searchParams.set('longitude', String(lon));
    url.searchParams.set('current', 'temperature_2m,weather_code');
    // The menu's five days, and the place's own zone — the clock reads its
    // time from here rather than from the OS.
    url.searchParams.set('daily', 'weather_code,temperature_2m_max,temperature_2m_min');
    url.searchParams.set('forecast_days', '5');
    url.searchParams.set('timezone', 'auto');

    const res = await fetch(url);
    if (!res.ok) throw new Error('forecast failed');
    const data = await res.json();
    const cur = data.current;
    if (!cur) throw new Error('no current');

    const code = cur.weather_code ?? 0;
    weatherState = {
      lat,
      lon,
      timezone: data.timezone || null,
      timezoneAbbreviation: data.timezone_abbreviation || null,
      current: { code, temp: cur.temperature_2m },
      daily: forecastDays(data.daily),
      at: now,
    };
    locationTimeZone = weatherState.timezone;
    weatherError = null;
    if (clockEl && locationTimeZone) {
      clockEl.title = t('hud.timeInZone', { zone: locationTimeZone });
    }

    if (meteoIconEl) {
      void setIcon(meteoIconEl, `insights/${weatherIconStem(code)}`);
    }
    if (meteoTempEl) meteoTempEl.textContent = tempText(weatherState.current.temp);
    if (meteoLabelEl) meteoLabelEl.textContent = weatherLabel(code);
    meteoEl.title = locationTimeZone
      ? t('hud.weatherZone', { zone: locationTimeZone })
      : t('hud.weather');
    meteoEl.classList.remove('unavailable');
    lastWeatherKey = key;
    lastWeatherAt = now;
    formatClock();
    window.dispatchEvent(new CustomEvent('weather:update', { detail: weatherState }));
  } catch {
    // A later refresh keeps the last good reading; only the first failure has
    // nothing to show, and it must say so instead of leaving an empty chip.
    markWeatherUnavailable('offline');
  } finally {
    meteoEl.classList.remove('loading');
  }
}

function onPositionUpdate() {
  const pos = getCurrentPosition();
  if (pos?.lat != null && pos?.lon != null) {
    void refreshLocalWeather(pos.lat, pos.lon);
  }
}

/** One geolocation fix straight from the browser — no map/plugin needed. */
function refreshWeatherAtCurrentPosition() {
  if (!navigator.geolocation) {
    markWeatherUnavailable('location');
    return;
  }
  navigator.geolocation.getCurrentPosition(
    (pos) => void refreshLocalWeather(pos.coords.latitude, pos.coords.longitude),
    // A denied permission (the shell's policy) or a missing position source
    // lands here: the chip has to name that instead of sitting silent at "—°".
    () => markWeatherUnavailable('location'),
    { maximumAge: WEATHER_TTL_MS, timeout: 12000 },
  );
}

/** The latest fix + forecast, for the weather menu and the clock popover. */
export function getWeatherState() {
  return weatherState;
}

/** Why the chip/menu have nothing to show, or `null` once a fix landed. */
export function getWeatherError() {
  return weatherError;
}

/** Ask for a fresh fix now — the weather menu's first open. */
export function refreshWeatherNow() {
  refreshWeatherAtCurrentPosition();
}

let clockInited = false;

/** Core chrome: clock + weather. Works with zero plugins installed. */
export function initHudClock() {
  if (clockInited) return;
  clockInited = true;

  if (clockEl) clockEl.title = t('hud.timeCalendar');
  formatClock();
  clockTimer = setInterval(formatClock, 1000);

  refreshWeatherAtCurrentPosition();
  // Traveler's GPS tracker refines the fix via gps:update; without it the
  // periodic browser fix keeps the weather fresh on its own.
  window.addEventListener('gps:update', onPositionUpdate);
  setInterval(refreshWeatherAtCurrentPosition, WEATHER_TTL_MS);
}
