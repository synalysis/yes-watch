/* global Pebble */

/**
 * Minimal location companion:
 * - Gets phone GPS
 * - Sends lat/lon (E6), timezone offset minutes, unix timestamp
 * - Responds to watch requests
 */

// IMPORTANT: Pebble-tool generates numeric IDs starting at 10000+ for message keys.
// In pkjs, we should use the *string key names* so the tool can map them correctly.
const KEYS = {
  REQUEST_LOC: 'KEY_REQUEST_LOC',
  LAT_E6: 'KEY_LAT_E6',
  LON_E6: 'KEY_LON_E6',
  TZ_OFFSET_MIN: 'KEY_TZ_OFFSET_MIN',
  LOC_UNIX: 'KEY_LOC_UNIX',

  HOME_SUN_STATE: 'KEY_HOME_SUN_STATE',
  HOME_SUNRISE_MIN: 'KEY_HOME_SUNRISE_MIN',
  HOME_SUNSET_MIN: 'KEY_HOME_SUNSET_MIN',
  HOME_MOON_STATE: 'KEY_HOME_MOON_STATE',
  HOME_MOONRISE_MIN: 'KEY_HOME_MOONRISE_MIN',
  HOME_MOONSET_MIN: 'KEY_HOME_MOONSET_MIN',

  MOON_PHASE_E6: 'KEY_MOON_PHASE_E6',

  TIDE_HAVE: 'KEY_TIDE_HAVE',
  TIDE_LAST_UNIX: 'KEY_TIDE_LAST_UNIX',
  TIDE_NEXT_UNIX: 'KEY_TIDE_NEXT_UNIX',
  TIDE_NEXT_IS_HIGH: 'KEY_TIDE_NEXT_IS_HIGH',
  TIDE_LEVEL_X10: 'KEY_TIDE_LEVEL_X10',
  TIDE_LEVEL_IS_FT: 'KEY_TIDE_LEVEL_IS_FT',

  ALT_VALID: 'KEY_ALT_VALID',
  ALT_M: 'KEY_ALT_M',
  ALT_IS_FT: 'KEY_ALT_IS_FT',

  WEATHER_TEMP_C10: 'KEY_WEATHER_TEMP_C10',
  WEATHER_CODE: 'KEY_WEATHER_CODE',
  WEATHER_IS_DAY: 'KEY_WEATHER_IS_DAY',
  WEATHER_IS_F: 'KEY_WEATHER_IS_F',

  WEATHER_WIND_SPD_X10: 'KEY_WEATHER_WIND_SPD_X10',
  WEATHER_WIND_DIR_DEG: 'KEY_WEATHER_WIND_DIR_DEG',
  WEATHER_PRECIP_X10: 'KEY_WEATHER_PRECIP_X10',
  WEATHER_PRECIP_IS_PCT: 'KEY_WEATHER_PRECIP_IS_PCT',
  WEATHER_UV_X10: 'KEY_WEATHER_UV_X10',
  WEATHER_PRESSURE_HPA_X10: 'KEY_WEATHER_PRESSURE_HPA_X10',

  USE_INTERNET_FALLBACK: 'KEY_USE_INTERNET_FALLBACK',
  UI_UPDATE_INTERVAL_SEC: 'KEY_UI_UPDATE_INTERVAL_SEC',
  LANGUAGE: 'KEY_LANGUAGE',
  DISPLAY_MODE: 'KEY_DISPLAY_MODE',
  TWILIGHT_MODE: 'KEY_TWILIGHT_MODE',

  CORNER_TL: 'KEY_CORNER_TL',
  CORNER_TR: 'KEY_CORNER_TR',
  CORNER_BL: 'KEY_CORNER_BL',
  CORNER_BR: 'KEY_CORNER_BR',
  PLUGIN_SLOT: 'KEY_PLUGIN_SLOT',
  PLUGIN_TEXT: 'KEY_PLUGIN_TEXT'
};

const YES_UUID = '675b6d76-bf93-4f31-9eda-9e091ca711b5';
const PLUGIN_STATE_KEY = 'yesWatchPluginState';
const CORNER_CONFIG_KEY = 'cornerConfig';
const PLUGIN_SLOT_COUNT = 8;

const READING_IDS = {
  bt: 1,
  battery: 2,
  steps: 3,
  date: 4,
  wx_temp: 5,
  wx_wind: 6,
  wx_precip: 7,
  wx_uv: 8,
  wx_pressure: 9,
  tide: 10,
  alt: 11,
  sun: 12,
  moon: 13,
  moon_age: 14
};

const DEFAULT_CORNER_CONFIG = {
  tl: ['bt', 'battery', 'steps'],
  tr: ['date'],
  bl: ['wx_temp', 'wx_wind', 'wx_precip', 'wx_uv', 'wx_pressure'],
  br: ['tide', 'alt', 'sun', 'moon', 'moon_age'],
  extras: []
};

const KNOWN_READINGS = [
  { id: 'bt', label: 'Bluetooth' },
  { id: 'battery', label: 'Watch battery' },
  { id: 'steps', label: 'Steps' },
  { id: 'date', label: 'Date' },
  { id: 'wx_temp', label: 'Temperature' },
  { id: 'wx_wind', label: 'Wind' },
  { id: 'wx_precip', label: 'Precipitation' },
  { id: 'wx_uv', label: 'UV index' },
  { id: 'wx_pressure', label: 'Pressure' },
  { id: 'tide', label: 'Tide' },
  { id: 'alt', label: 'Altitude' },
  { id: 'sun', label: 'Sun countdown' },
  { id: 'moon', label: 'Moon countdown' },
  { id: 'moon_age', label: 'Moon age' },
  { id: 'phone_battery', label: 'Phone battery', plugin: { category: 'phone', item: 'phone_state', property: 'battery_level' } },
  { id: 'calendar', label: 'Next calendar event', plugin: { category: 'calendar', item: 'event', property: 'name' } },
  { id: 'music', label: 'Now playing', plugin: { category: 'music', item: 'track', property: 'title' } },
  { id: 'notification', label: 'Latest notification', plugin: { category: 'notifications', item: 'notification', property: 'body' } }
];

function log() {
  try {
    // eslint-disable-next-line no-console
    console.log.apply(console, arguments);
  } catch (e) {}
}

// --- AppMessage queue (avoid burst sending that can wedge pypkjs/QEMU) ---
const State = {
  lastSentAtMs: 0,
  lastLocRequestAtMs: 0,
  lastLoc: null,      // {latE6, lonE6, tzOffsetMin}
  lastLocSent: null,  // {latE6, lonE6, tzOffsetMin, ymd} persisted
  lastAstroYmd: 0,
  weatherPlugin: null,
  weatherPluginSub: null,
  extraPluginSubs: [],
  currentExtras: [],
  pluginTexts: ['', '', '', '', '', '', '', ''],
  pluginState: {},
  appNames: {},
  appListSub: null,

  tideStations: null, // [{id, lat, lng}] cached in-memory
  tideStationsFetchedAtMs: 0,
  lastTideSentAtMs: 0,
  lastTideSuccessAtMs: 0,
  lastTideAttemptAtMs: 0,
  lastTideLoc: null, // {latE6, lonE6}

  lastWeatherSentAtMs: 0,
  lastWeatherSuccessAtMs: 0,
  lastWeatherAttemptAtMs: 0,
  lastWeatherLoc: null, // {latE6, lonE6}

  isSending: false,
  msgQueue: [],

  locRequestInFlight: false,
  pendingLocForce: false,
  lastAstroSentKey: '',
  lastAstroSentAtMs: 0
};

const TIDE_NEAR_COAST_THRESHOLD_M = 50000; // 50 km
const TIDE_STATION_CACHE_MS = 7 * 24 * 60 * 60 * 1000; // refresh weekly
const TIDE_REFRESH_MS = 60 * 60 * 1000; // refresh predictions hourly
const TIDE_STATION_FETCH_TIMEOUT_MS = 60000; // large one-time download; cache afterwards
const TIDE_RETRY_MS = 2 * 60 * 1000; // retry quickly on failure

const WEATHER_REFRESH_MS = 30 * 60 * 1000; // weather doesn't need to be frequent
const WEATHER_RETRY_MS = 2 * 60 * 1000; // retry quickly on failure
const UPDATE_INTERVAL_CHOICES_SEC = [5, 10, 30, 60];
const LANGUAGE_IDS = { en: 0, de: 1, fr: 2, es: 3, pt: 4, it: 5 };
const LANGUAGE_LABELS = {
  en: 'English',
  de: 'Deutsch',
  fr: 'Français',
  es: 'Español',
  pt: 'Português',
  it: 'Italiano'
};

function loadTideStationsFromStorage() {
  try {
    const raw = localStorage.getItem('noaaTideStations');
    const at = parseInt(localStorage.getItem('noaaTideStationsAtMs') || '0', 10);
    if (!raw || !isFinite(at) || at <= 0) return null;
    const arr = JSON.parse(raw);
    if (!arr || !arr.length) return null;
    State.tideStations = arr;
    State.tideStationsFetchedAtMs = at;
    return arr;
  } catch (e) {
    return null;
  }
}

function saveTideStationsToStorage(stations) {
  try {
    localStorage.setItem('noaaTideStations', JSON.stringify(stations));
    localStorage.setItem('noaaTideStationsAtMs', String(Date.now()));
  } catch (e) {}
}

function safeParseUnixFromNoaaGmtTime(t) {
  // NOAA returns e.g. "2026-01-08 09:24" when time_zone=gmt
  const s = String(t || '');
  const m = /^(\d{4})-(\d{2})-(\d{2})\s+(\d{2}):(\d{2})/.exec(s);
  if (!m) return null;
  const iso = m[1] + '-' + m[2] + '-' + m[3] + 'T' + m[4] + ':' + m[5] + ':00Z';
  const ms = Date.parse(iso);
  if (!isFinite(ms)) return null;
  return Math.floor(ms / 1000);
}

function ymdUtcIntFromUnix(unixSec) {
  const d = new Date(unixSec * 1000);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + 1;
  const dd = d.getUTCDate();
  return y * 10000 + m * 100 + dd;
}

function ymdhmUtcFromUnix(unixSec) {
  const d = new Date(unixSec * 1000);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + 1;
  const dd = d.getUTCDate();
  const hh = d.getUTCHours();
  const mm = d.getUTCMinutes();
  return String(y) + pad2(m) + pad2(dd) + ' ' + pad2(hh) + ':' + pad2(mm);
}

function parseNoaaLevelMeters(v) {
  const f = parseFloat(String(v || '').replace(',', '.'));
  if (!isFinite(f)) return null;
  return f;
}

function fetchNoaaLevelX10ForStationGmt(stationId, nowUnix, useImperial) {
  // Fetch ~±1 hour around now, pick the latest prediction <= now.
  const now = typeof nowUnix === 'number' ? nowUnix : Math.floor(Date.now() / 1000);
  const begin = ymdhmUtcFromUnix(now - 3600);
  const end = ymdhmUtcFromUnix(now + 3600);
  const url =
    'https://api.tidesandcurrents.noaa.gov/api/prod/datagetter' +
    '?product=predictions' +
    '&application=pebble-yes-watch' +
    '&begin_date=' + encodeURIComponent(begin) +
    '&end_date=' + encodeURIComponent(end) +
    '&datum=MLLW' +
    '&station=' + encodeURIComponent(String(stationId)) +
    '&time_zone=gmt' +
    '&units=metric' +
    '&interval=6' +
    '&format=json';
  return httpGetJson(url).then((json) => {
    const preds = json && json.predictions ? json.predictions : null;
    if (!preds || !preds.length) throw new Error('noaa level missing');
    let best = null;
    let bestTs = -1;
    for (let i = 0; i < preds.length; i++) {
      const p = preds[i];
      const ts = safeParseUnixFromNoaaGmtTime(p && p.t);
      if (typeof ts !== 'number') continue;
      if (ts > now) continue;
      if (ts >= bestTs) {
        bestTs = ts;
        best = p;
      }
    }
    if (!best) best = preds[0];
    const meters = parseNoaaLevelMeters(best && best.v);
    if (meters === null) throw new Error('noaa level parse');
    if (useImperial) {
      const ft = meters * 3.28084;
      return Math.round(ft * 10); // ft * 10
    }
    return Math.round(meters * 10); // m * 10
  });
}

function fetchNoaaTideStations() {
  // NOTE: NOAA MDAPI doesn't support lat/lon filtering here, so we download once and pick nearest locally.
  const url = 'https://api.tidesandcurrents.noaa.gov/mdapi/prod/webapi/stations.json?type=tidepredictions';
  return httpGetJsonTimeout(url, TIDE_STATION_FETCH_TIMEOUT_MS).then((json) => {
    const arr = json && json.stations ? json.stations : null;
    if (!arr || !arr.length) throw new Error('noaa stations missing');
    const out = [];
    for (let i = 0; i < arr.length; i++) {
      const s = arr[i];
      const id = s && (s.id || s.stationId || s.station);
      const lat = s && (typeof s.lat === 'number' ? s.lat : null);
      const lng = s && (typeof s.lng === 'number' ? s.lng : (typeof s.lon === 'number' ? s.lon : null));
      if (!id || typeof lat !== 'number' || typeof lng !== 'number') continue;
      out.push({ id: String(id), lat: lat, lng: lng });
    }
    if (!out.length) throw new Error('noaa stations empty after filter');
    saveTideStationsToStorage(out);
    return out;
  });
}

function getNearestTideStation(latDeg, lonDeg) {
  const stations = State.tideStations;
  if (!stations || !stations.length) return null;
  let best = null;
  let bestD = 1e30;
  for (let i = 0; i < stations.length; i++) {
    const s = stations[i];
    const d = haversineMeters(latDeg, lonDeg, s.lat, s.lng);
    if (d < bestD) {
      bestD = d;
      best = s;
    }
  }
  if (!best) return null;
  return { id: best.id, distM: bestD };
}

function fetchNoaaHiLoForStationGmt(stationId, nowUnix) {
  // Fetch yesterday..tomorrow in GMT so parsing to unix is unambiguous.
  const now = typeof nowUnix === 'number' ? nowUnix : Math.floor(Date.now() / 1000);
  const day = 86400;
  const begin = ymdUtcIntFromUnix(now - day);
  const end = ymdUtcIntFromUnix(now + day);
  const url =
    'https://api.tidesandcurrents.noaa.gov/api/prod/datagetter' +
    '?product=predictions' +
    '&application=pebble-yes-watch' +
    '&begin_date=' + encodeURIComponent(String(begin)) +
    '&end_date=' + encodeURIComponent(String(end)) +
    '&datum=MLLW' +
    '&station=' + encodeURIComponent(String(stationId)) +
    '&time_zone=gmt' +
    '&units=metric' +
    '&interval=hilo' +
    '&format=json';
  return httpGetJson(url).then((json) => {
    const preds = json && json.predictions ? json.predictions : null;
    if (!preds || !preds.length) throw new Error('noaa predictions missing');
    const events = [];
    for (let i = 0; i < preds.length; i++) {
      const p = preds[i];
      const ts = safeParseUnixFromNoaaGmtTime(p && p.t);
      const type = p && (p.type || p.T || p.event || p.hl);
      const isHigh = String(type || '').toUpperCase().indexOf('H') >= 0;
      if (typeof ts !== 'number') continue;
      events.push({ ts, isHigh });
    }
    events.sort((a, b) => a.ts - b.ts);
    return events;
  });
}

function computeTideWindow(events, nowUnix) {
  if (!events || events.length < 2) return null;
  const now = typeof nowUnix === 'number' ? nowUnix : Math.floor(Date.now() / 1000);
  let last = null;
  let next = null;
  for (let i = 0; i < events.length; i++) {
    const e = events[i];
    if (e.ts <= now) last = e;
    if (e.ts > now) { next = e; break; }
  }
  if (!last) last = events[0];
  if (!next) next = events[events.length - 1];
  if (!last || !next) return null;
  if (next.ts <= last.ts) return null;
  return { lastUnix: last.ts, nextUnix: next.ts, nextIsHigh: next.isHigh ? 1 : 0 };
}

function maybeSendTides(latE6, lonE6, force) {
  const nowMs = Date.now();
  const locChanged = !State.lastTideLoc ||
    (haversineMeters(State.lastTideLoc.latE6 / 1e6, State.lastTideLoc.lonE6 / 1e6, latE6 / 1e6, lonE6 / 1e6) > 2000);
  if (locChanged) {
    // New station likely; allow immediate attempt.
    State.lastTideSuccessAtMs = 0;
    force = true;
  }
  State.lastTideLoc = { latE6: latE6, lonE6: lonE6 };

  if (!force && nowMs - State.lastTideAttemptAtMs < 30 * 1000) return; // avoid bursts at startup
  const sinceSuccess = nowMs - (State.lastTideSuccessAtMs || 0);
  const sinceAttempt = nowMs - (State.lastTideAttemptAtMs || 0);
  if (!force) {
    if (State.lastTideSuccessAtMs && sinceSuccess < TIDE_REFRESH_MS) return;
    if (!State.lastTideSuccessAtMs && State.lastTideAttemptAtMs && sinceAttempt < TIDE_RETRY_MS) return;
  }

  const latDeg = latE6 / 1e6;
  const lonDeg = lonE6 / 1e6;

  State.lastTideAttemptAtMs = nowMs;

  const ensureStations = () => {
    if (State.tideStations && State.tideStations.length && (nowMs - State.tideStationsFetchedAtMs) < TIDE_STATION_CACHE_MS) {
      return Promise.resolve(State.tideStations);
    }
    return fetchNoaaTideStations().then((stations) => {
      State.tideStations = stations;
      State.tideStationsFetchedAtMs = Date.now();
      return stations;
    });
  };

  const nowUnix = Math.floor(nowMs / 1000);
  ensureStations().then(() => {
    const nearest = getNearestTideStation(latDeg, lonDeg);
    if (!nearest || nearest.distM > TIDE_NEAR_COAST_THRESHOLD_M) {
      const payload = {};
      payload[KEYS.TIDE_HAVE] = 0;
      sendQueued(payload);
      State.lastTideSentAtMs = Date.now();
      return;
    }
    log('[pkjs] tide nearest station', nearest.id, 'dist_km', Math.round(nearest.distM / 1000));
    const useImperial = useImperialUnits(latDeg, lonDeg);

    return Promise.all([
      fetchNoaaHiLoForStationGmt(nearest.id, nowUnix),
      fetchNoaaLevelX10ForStationGmt(nearest.id, nowUnix, useImperial)
    ]).then((arr) => {
      const events = arr[0];
      const levelX10 = arr[1];
      const win = computeTideWindow(events, nowUnix);
      const payload = {};
      if (!win) {
        payload[KEYS.TIDE_HAVE] = 0;
      } else {
        payload[KEYS.TIDE_HAVE] = 1;
        payload[KEYS.TIDE_LAST_UNIX] = win.lastUnix;
        payload[KEYS.TIDE_NEXT_UNIX] = win.nextUnix;
        payload[KEYS.TIDE_NEXT_IS_HIGH] = win.nextIsHigh;
        payload[KEYS.TIDE_LEVEL_X10] = levelX10 | 0;
        payload[KEYS.TIDE_LEVEL_IS_FT] = useImperial ? 1 : 0;
      }
      sendQueued(payload);
      State.lastTideSentAtMs = Date.now();
      if (win) State.lastTideSuccessAtMs = Date.now();
      State.pluginState.tide = win ? {
        have: true,
        last: win.lastUnix,
        next: win.nextUnix,
        nextIsHigh: !!win.nextIsHigh,
        level: (levelX10 | 0) / 10,
        isFt: !!useImperial
      } : { have: false };
      savePluginState();
    });
  }).catch((e) => {
    log('[pkjs] tide fetch failed', String(e && e.message ? e.message : e));
    const payload = {};
    payload[KEYS.TIDE_HAVE] = 0;
    sendQueued(payload);
    State.lastTideSentAtMs = Date.now();
  });
}

function conditionCodeToWmo(code) {
  switch (String(code || '')) {
    case 'sun': return 0;
    case 'partly_cloudy': return 2;
    case 'cloudy': return 3;
    case 'light_rain': return 61;
    case 'heavy_rain': return 65;
    case 'light_snow': return 71;
    case 'heavy_snow': return 75;
    case 'rain_and_snow': return 67;
    default: return 3;
  }
}

function numericProp(prop) {
  return prop && prop.numericValue && typeof prop.numericValue.value === 'number'
    ? prop.numericValue
    : null;
}

function shortTextProp(prop) {
  return prop && prop.shortText && prop.shortText.text ? String(prop.shortText.text) : '';
}

function sendWeatherPayload(payload) {
  sendQueued(payload);
  State.lastWeatherSuccessAtMs = Date.now();
  State.lastWeatherSentAtMs = Date.now();
  savePluginState();
}

function applyWeatherFromPlugin() {
  const env = State.weatherPlugin;
  const loc = env && env.instances && env.instances[0];
  if (!loc || !loc.properties) return false;
  const p = loc.properties;
  const temp = numericProp(p.temperature);
  if (!temp) return false;

  const unit = String(temp.unit || '');
  const isF = unit.indexOf('F') >= 0;
  let tempC = temp.value;
  if (isF) tempC = (temp.value - 32) * 5 / 9;

  const payload = {};
  payload[KEYS.WEATHER_TEMP_C10] = Math.round(tempC * 10);
  payload[KEYS.WEATHER_IS_F] = useImperialUnits(
    State.lastLoc ? State.lastLoc.latE6 / 1e6 : NaN,
    State.lastLoc ? State.lastLoc.lonE6 / 1e6 : NaN
  ) ? 1 : 0;
  const cond = shortTextProp(p.condition_code) || shortTextProp(p.condition);
  payload[KEYS.WEATHER_CODE] = conditionCodeToWmo(cond);
  payload[KEYS.WEATHER_IS_DAY] = 1;
  if (State.pluginState.sun && typeof State.pluginState.sun.sunriseMin === 'number') {
    const now = new Date();
    const nowMin = now.getHours() * 60 + now.getMinutes();
    const sr = State.pluginState.sun.sunriseMin;
    const ss = State.pluginState.sun.sunsetMin;
    payload[KEYS.WEATHER_IS_DAY] = (nowMin >= sr && nowMin < ss) ? 1 : 0;
  }

  const wind = numericProp(p.wind_speed);
  if (wind) {
    let spd = wind.value;
    const wu = String(wind.unit || '');
    const wantMph = payload[KEYS.WEATHER_IS_F] === 1;
    if (wu.indexOf('m/s') >= 0) spd = wantMph ? spd * 2.23694 : spd * 3.6;
    else if (wu.indexOf('knot') >= 0) spd = wantMph ? spd * 1.15078 : spd * 1.852;
    else if (wu.indexOf('mph') >= 0 && !wantMph) spd = spd * 1.60934;
    else if ((wu.indexOf('km') >= 0) && wantMph) spd = spd / 1.60934;
    payload[KEYS.WEATHER_WIND_SPD_X10] = Math.round(spd * 10);
  }
  const windDir = numericProp(p.wind_direction);
  if (windDir) payload[KEYS.WEATHER_WIND_DIR_DEG] = Math.max(0, Math.min(359, Math.round(windDir.value)));

  const precip = numericProp(p.precipitation);
  if (precip) {
    payload[KEYS.WEATHER_PRECIP_X10] = Math.round(precip.value * 10);
    payload[KEYS.WEATHER_PRECIP_IS_PCT] = 1;
  }
  const uv = numericProp(p.uv_index);
  if (uv) payload[KEYS.WEATHER_UV_X10] = Math.round(uv.value * 10);
  const pressure = numericProp(p.pressure);
  if (pressure) payload[KEYS.WEATHER_PRESSURE_HPA_X10] = Math.round(pressure.value * 10);

  sendWeatherPayload(payload);
  return true;
}

function subscribeWeatherPlugin() {
  if (typeof Pebble.subscribeToSource !== 'function') return;
  if (State.weatherPluginSub) {
    try { State.weatherPluginSub.unsubscribe(); } catch (e) {}
    State.weatherPluginSub = null;
  }
  try {
    State.weatherPluginSub = Pebble.subscribeToSource({
      category: 'weather',
      item: 'location',
      properties: [
        'temperature', 'condition', 'condition_code', 'wind_speed', 'wind_direction',
        'precipitation', 'uv_index', 'pressure'
      ],
      onData: function (envelope) {
        State.weatherPlugin = envelope;
        applyWeatherFromPlugin();
      },
      onError: function (err) {
        log('[pkjs] weather plugin', err && err.code, err && err.message);
      }
    });
  } catch (e) {
    log('[pkjs] weather plugin subscribe failed', String(e));
  }
}

function maybeSendWeatherOpenMeteo(latE6, lonE6, force) {
  const nowMs = Date.now();
  const locChanged = !State.lastWeatherLoc ||
    (haversineMeters(State.lastWeatherLoc.latE6 / 1e6, State.lastWeatherLoc.lonE6 / 1e6, latE6 / 1e6, lonE6 / 1e6) > 2000);
  State.lastWeatherLoc = { latE6: latE6, lonE6: lonE6 };
  const effectiveForce = !!force || locChanged;
  if (!effectiveForce && (nowMs - (State.lastWeatherAttemptAtMs || 0)) < 30 * 1000) return;

  const sinceSuccess = nowMs - (State.lastWeatherSuccessAtMs || 0);
  const sinceAttempt = nowMs - (State.lastWeatherAttemptAtMs || 0);
  if (!effectiveForce) {
    if (State.lastWeatherSuccessAtMs && sinceSuccess < WEATHER_REFRESH_MS) return;
    if (!State.lastWeatherSuccessAtMs && State.lastWeatherAttemptAtMs && sinceAttempt < WEATHER_RETRY_MS) return;
  }
  State.lastWeatherAttemptAtMs = nowMs;

  const latDeg = latE6 / 1e6;
  const lonDeg = lonE6 / 1e6;
  const useImperial = useImperialUnits(latDeg, lonDeg);
  const url =
    'https://api.open-meteo.com/v1/forecast' +
    '?latitude=' + encodeURIComponent(String(latDeg)) +
    '&longitude=' + encodeURIComponent(String(lonDeg)) +
    '&current=' + encodeURIComponent('temperature_2m,weather_code,is_day,wind_speed_10m,wind_direction_10m,precipitation,uv_index,pressure_msl') +
    '&temperature_unit=celsius' +
    '&wind_speed_unit=' + encodeURIComponent(useImperial ? 'mph' : 'kmh') +
    '&precipitation_unit=' + encodeURIComponent(useImperial ? 'inch' : 'mm') +
    '&timezone=UTC';

  httpGetJson(url).then((json) => {
    const cur = json && json.current ? json.current : null;
    const temp = cur && typeof cur.temperature_2m === 'number' ? cur.temperature_2m : null;
    const code = cur && typeof cur.weather_code === 'number' ? cur.weather_code : null;
    const isDay = cur && (cur.is_day === 1 || cur.is_day === true) ? 1 : 0;
    const windSpd = cur && typeof cur.wind_speed_10m === 'number' ? cur.wind_speed_10m : null;
    const windDir = cur && typeof cur.wind_direction_10m === 'number' ? cur.wind_direction_10m : null;
    const precip = cur && typeof cur.precipitation === 'number' ? cur.precipitation : null;
    const uv = cur && typeof cur.uv_index === 'number' ? cur.uv_index : null;
    const p = cur && typeof cur.pressure_msl === 'number' ? cur.pressure_msl : null;
    if (temp === null || code === null) throw new Error('open-meteo missing current');
    const isF = useImperial;

    const payload = {};
    payload[KEYS.WEATHER_TEMP_C10] = Math.round(temp * 10);
    payload[KEYS.WEATHER_CODE] = Math.max(0, Math.min(255, Math.round(code)));
    payload[KEYS.WEATHER_IS_DAY] = isDay;
    payload[KEYS.WEATHER_IS_F] = isF ? 1 : 0;
    payload[KEYS.WEATHER_PRECIP_IS_PCT] = 0;
    if (windSpd !== null && isFinite(windSpd)) payload[KEYS.WEATHER_WIND_SPD_X10] = Math.round(windSpd * 10);
    if (windDir !== null && isFinite(windDir)) payload[KEYS.WEATHER_WIND_DIR_DEG] = Math.max(0, Math.min(359, Math.round(windDir)));
    if (precip !== null && isFinite(precip)) payload[KEYS.WEATHER_PRECIP_X10] = Math.round(precip * 10);
    if (uv !== null && isFinite(uv)) payload[KEYS.WEATHER_UV_X10] = Math.round(uv * 10);
    if (p !== null && isFinite(p)) payload[KEYS.WEATHER_PRESSURE_HPA_X10] = Math.round(p * 10);
    sendWeatherPayload(payload);
  }).catch((e) => {
    log('[pkjs] weather fetch failed', String(e && e.message ? e.message : e));
  });
}

function maybeSendWeather(latE6, lonE6, force) {
  if (applyWeatherFromPlugin()) return;
  maybeSendWeatherOpenMeteo(latE6, lonE6, force);
}

function savePluginState() {
  try {
    localStorage.setItem(PLUGIN_STATE_KEY, JSON.stringify(State.pluginState || {}));
  } catch (e) {}
}

function cloneDefaultCornerConfig() {
  return {
    tl: DEFAULT_CORNER_CONFIG.tl.slice(),
    tr: DEFAULT_CORNER_CONFIG.tr.slice(),
    bl: DEFAULT_CORNER_CONFIG.bl.slice(),
    br: DEFAULT_CORNER_CONFIG.br.slice(),
    extras: []
  };
}

function normalizeCornerList(list, fallback) {
  if (!Array.isArray(list) || !list.length) return fallback.slice();
  const out = [];
  for (let i = 0; i < list.length && out.length < 8; i++) {
    const id = String(list[i] || '');
    if (id && out.indexOf(id) < 0) out.push(id);
  }
  return out.length ? out : fallback.slice();
}

function extraStillAllowed(extra) {
  if (!extra || !extra.id) return false;
  if (KNOWN_READINGS.some(function (reading) { return reading.id === extra.id; })) return true;
  return !skipEnumeratedSource({ category: extra.category }, extra.item);
}

function pruneCornerConfig(config) {
  const extras = (config.extras || []).filter(extraStillAllowed).slice(0, PLUGIN_SLOT_COUNT);
  const allowed = {};
  KNOWN_READINGS.forEach(function (reading) { allowed[reading.id] = true; });
  extras.forEach(function (extra) { allowed[extra.id] = true; });
  function pruneList(list, fallback) {
    const kept = (list || []).filter(function (id) { return allowed[id]; });
    return kept.length ? kept : fallback.slice();
  }
  return {
    tl: pruneList(config.tl, DEFAULT_CORNER_CONFIG.tl),
    tr: pruneList(config.tr, DEFAULT_CORNER_CONFIG.tr),
    bl: pruneList(config.bl, DEFAULT_CORNER_CONFIG.bl),
    br: pruneList(config.br, DEFAULT_CORNER_CONFIG.br),
    extras: extras
  };
}

function readCornerConfigFromStorage() {
  try {
    const raw = localStorage.getItem(CORNER_CONFIG_KEY);
    if (!raw) return cloneDefaultCornerConfig();
    const obj = JSON.parse(raw);
    return pruneCornerConfig({
      tl: normalizeCornerList(obj.tl, DEFAULT_CORNER_CONFIG.tl),
      tr: normalizeCornerList(obj.tr, DEFAULT_CORNER_CONFIG.tr),
      bl: normalizeCornerList(obj.bl, DEFAULT_CORNER_CONFIG.bl),
      br: normalizeCornerList(obj.br, DEFAULT_CORNER_CONFIG.br),
      extras: Array.isArray(obj.extras) ? obj.extras.slice(0, PLUGIN_SLOT_COUNT) : []
    });
  } catch (e) {
    return cloneDefaultCornerConfig();
  }
}

function extraById(config, id) {
  const extras = config && config.extras ? config.extras : [];
  for (let i = 0; i < extras.length; i++) {
    if (extras[i] && extras[i].id === id) return extras[i];
  }
  return null;
}

function readingToWatchId(config, id, slotMap) {
  if (READING_IDS[id]) return READING_IDS[id];
  if (slotMap[id] !== undefined) return 20 + slotMap[id];
  return 0;
}

function cornerListToSpec(config, list, slotMap) {
  const ids = [];
  for (let i = 0; i < list.length; i++) {
    const watchId = readingToWatchId(config, list[i], slotMap);
    if (watchId) ids.push(String(watchId));
  }
  return ids.join(',');
}

function collectExtraReadings(config) {
  const extras = [];
  const seen = {};
  const corners = ['tl', 'tr', 'bl', 'br'];
  for (let c = 0; c < corners.length; c++) {
    const list = config[corners[c]] || [];
    for (let i = 0; i < list.length; i++) {
      const id = list[i];
      if (READING_IDS[id] || seen[id]) continue;
      seen[id] = true;
      const known = KNOWN_READINGS.filter(function (r) { return r.id === id && r.plugin; })[0];
      const extra = extraById(config, id);
      if (known) {
        extras.push({
          id: id,
          category: known.plugin.category,
          item: known.plugin.item,
          property: known.plugin.property,
          index: 0
        });
      } else if (extra) {
        extras.push(extra);
      }
    }
  }
  return extras.slice(0, PLUGIN_SLOT_COUNT);
}

function sendPluginSlot(slot, text) {
  const payload = {};
  payload[KEYS.PLUGIN_SLOT] = slot;
  payload[KEYS.PLUGIN_TEXT] = String(text || '').slice(0, 15);
  sendQueued(payload);
}

function sendCornerConfig() {
  const config = readCornerConfigFromStorage();
  const extras = collectExtraReadings(config);
  const slotMap = {};
  for (let i = 0; i < extras.length; i++) slotMap[extras[i].id] = i;

  const payload = {};
  payload[KEYS.CORNER_TL] = cornerListToSpec(config, config.tl, slotMap) || '1,2,3';
  payload[KEYS.CORNER_TR] = cornerListToSpec(config, config.tr, slotMap) || '4';
  payload[KEYS.CORNER_BL] = cornerListToSpec(config, config.bl, slotMap) || '5,6,7,8,9';
  payload[KEYS.CORNER_BR] = cornerListToSpec(config, config.br, slotMap) || '10,11,12,13,14';
  sendQueued(payload);

  for (let i = 0; i < PLUGIN_SLOT_COUNT; i++) {
    sendPluginSlot(i, i < extras.length ? (State.pluginTexts[i] || '') : '');
  }
  if (extras.some(function (extra) { return extra.item === 'app_setting'; })) {
    ensureAppListSubscription();
  }
  subscribeExtraPlugins(extras);
}

const KNOWN_APP_NAMES = {
  '36d8c6ed-4c83-4fa1-a9e2-8f12dc941f8c': 'Health',
  '79c76b48-6111-4e80-8deb-3119eebef33e': 'Timeline',
  '2220d805-cf9a-4e12-92b9-5ca778aff6bb': 'Quiet Time'
};

function propertyRawText(prop) {
  if (!prop) return '';
  if (prop.shortText && prop.shortText.text) return String(prop.shortText.text);
  if (prop.longText && prop.longText.text) return String(prop.longText.text);
  if (prop.numericValue && typeof prop.numericValue.value === 'number') {
    return String(prop.numericValue.value) + (prop.numericValue.unit || '');
  }
  if (prop.boolean && typeof prop.boolean.value === 'boolean') {
    return prop.boolean.value ? 'On' : 'Off';
  }
  return '';
}

function propertyShortText(prop) {
  return propertyRawText(prop).slice(0, 15);
}

function looksLikeUuid(text) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(text || ''));
}

function appNamesFromInstances(instances) {
  const names = {};
  (instances || []).forEach(function (inst) {
    const id = String(inst && inst.instanceId || '').toLowerCase();
    const name = inst && inst.properties ? propertyRawText(inst.properties.name) : '';
    if (id && name) names[id] = name;
  });
  return names;
}

function rememberAppNames(instances) {
  const names = appNamesFromInstances(instances);
  Object.keys(names).forEach(function (id) { State.appNames[id] = names[id]; });
}

function resolvedAppName(uuid, appNames) {
  const id = String(uuid || '').toLowerCase();
  if (!id) return '';
  return (appNames && appNames[id]) || State.appNames[id] || KNOWN_APP_NAMES[id] || '';
}

function appSettingDisplayText(prop, appNames) {
  if (!prop) return '';
  const short = prop.shortText && prop.shortText.text ? String(prop.shortText.text) : '';
  if (short && !looksLikeUuid(short)) return short;
  const raw = propertyRawText(prop);
  if (!raw) return '';
  if (looksLikeUuid(raw)) return resolvedAppName(raw, appNames);
  return raw;
}

function readingDisplayText(reading, inst, appNames) {
  const prop = inst && inst.properties ? inst.properties[reading.property] : null;
  if (reading.category === 'watch' && reading.item === 'app_setting' && reading.property === 'value') {
    return appSettingDisplayText(prop, appNames);
  }
  return propertyRawText(prop);
}

function findReadingInstance(reading, instances) {
  instances = instances || [];
  if (reading.instanceId) {
    for (let i = 0; i < instances.length; i++) {
      if (instances[i] && instances[i].instanceId === reading.instanceId) return instances[i];
    }
  }
  return instances[reading.index || 0] || instances[0] || null;
}

function prettyPluginToken(token) {
  return String(token || '').replace(/_/g, ' ');
}

function pluginDisplayName(plugin, source) {
  return (plugin && (plugin.name || plugin.displayName)) || (source && source.category) || 'Plugin';
}

function shapesAreDisplayable(shapes) {
  shapes = shapes || [];
  return shapes.indexOf('shortText') >= 0 ||
    shapes.indexOf('longText') >= 0 ||
    shapes.indexOf('numericValue') >= 0 ||
    shapes.indexOf('boolean') >= 0;
}

function pluginReadingId(pluginUuid, category, item, property, instanceId) {
  let id = 'plugin:' + pluginUuid + ':' + category + ':' + item + ':' + property;
  if (instanceId) id += ':' + instanceId;
  return id;
}

function skipEnumeratedSource(source, item) {
  if (!source) return true;
  const category = source.category;
  // Built-in sources that only repeat a curated reading, or that report a setting
  // rather than something worth showing in a corner.
  if (category === 'watch' || category === 'preferences' || category === 'weather') return true;
  if (category === 'notifications' && item === 'notification') return true;
  if (category === 'calendar' && item === 'event') return true;
  if (category === 'phone' && item === 'phone_state') return true;
  if (category === 'music' && item === 'track') return true;
  return false;
}

function listPluginSources() {
  const sources = [];
  if (typeof Pebble.enumeratePlugins !== 'function') return sources;
  try {
    const plugins = Pebble.enumeratePlugins() || [];
    for (let p = 0; p < plugins.length; p++) {
      const plugin = plugins[p] || {};
      if (plugin.uuid === YES_UUID) continue;
      const pluginSources = plugin.sources || [];
      for (let s = 0; s < pluginSources.length; s++) {
        const source = pluginSources[s] || {};
        const items = source.items || [];
        const properties = source.properties || {};
        for (let i = 0; i < items.length; i++) {
          if (skipEnumeratedSource(source, items[i])) continue;
          sources.push({
            plugin: plugin,
            source: source,
            item: items[i],
            properties: properties
          });
        }
      }
    }
  } catch (e) {
    log('[pkjs] enumeratePlugins failed', String(e));
  }
  return sources;
}

function catalogReadingsFromSource(entry) {
  const out = [];
  const plugin = entry.plugin || {};
  const source = entry.source || {};
  const properties = entry.properties || {};
  Object.keys(properties).forEach(function (property) {
    if (!shapesAreDisplayable(properties[property])) return;
    out.push({
      id: pluginReadingId(plugin.uuid, source.category, entry.item, property),
      label: pluginDisplayName(plugin, source) + ' · ' + prettyPluginToken(entry.item) + ' · ' + prettyPluginToken(property),
      category: source.category,
      item: entry.item,
      property: property,
      plugin: plugin.uuid,
      index: 0
    });
  });
  return out;
}

function instanceDisplayName(inst, index) {
  const named = inst && inst.properties ? propertyRawText(inst.properties.name) : '';
  if (named) return named;
  if (inst && inst.instanceId) return String(inst.instanceId);
  return '#' + (index + 1);
}

function readingsFromInstances(entry, instances) {
  if (!instances || !instances.length) return catalogReadingsFromSource(entry);

  const plugin = entry.plugin || {};
  const source = entry.source || {};
  const properties = entry.properties || {};
  const displayProps = Object.keys(properties).filter(function (property) {
    return shapesAreDisplayable(properties[property]);
  });
  const valueProps = displayProps.filter(function (property) { return property !== 'name'; });
  const props = valueProps.length ? valueProps : displayProps;
  const pluginName = pluginDisplayName(plugin, source);
  const multi = instances.length > 1;
  const out = [];
  for (let i = 0; i < instances.length; i++) {
    const inst = instances[i] || {};
    const name = instanceDisplayName(inst, i);
    const present = props.filter(function (property) {
      return !!propertyRawText(inst.properties && inst.properties[property]);
    });
    for (let p = 0; p < present.length; p++) {
      const property = present[p];
      const label = multi
        ? pluginName + ' · ' + name + (present.length > 1 ? ' · ' + prettyPluginToken(property) : '')
        : pluginName + ' · ' + prettyPluginToken(entry.item) + ' · ' + prettyPluginToken(property);
      out.push({
        id: pluginReadingId(plugin.uuid, source.category, entry.item, property, multi ? (inst.instanceId || String(i)) : ''),
        label: label,
        category: source.category,
        item: entry.item,
        property: property,
        plugin: plugin.uuid,
        instanceId: inst.instanceId || String(i),
        index: i
      });
    }
  }
  return out;
}

function filterDisplayableReadings(readings, instancesByKey, appNames) {
  const out = [];
  for (let i = 0; i < readings.length; i++) {
    const reading = readings[i];
    const key = reading.category + '/' + reading.item;
    const instances = instancesByKey[key];
    if (!instances) {
      out.push(reading);
      continue;
    }
    const inst = findReadingInstance(reading, instances);
    if (readingDisplayText(reading, inst, appNames)) out.push(reading);
  }
  return out;
}

function subscribeExtraPlugins(extras) {
  State.currentExtras = extras || [];
  if (typeof Pebble.subscribeToSource !== 'function') return;
  for (let i = 0; i < State.extraPluginSubs.length; i++) {
    try { State.extraPluginSubs[i].unsubscribe(); } catch (e) {}
  }
  State.extraPluginSubs = [];
  extras.forEach(function (extra, slot) {
    try {
      const sub = Pebble.subscribeToSource({
        category: extra.category,
        item: extra.item,
        plugin: extra.plugin,
        properties: extra.property ? [extra.property] : undefined,
        onData: function (envelope) {
          const instances = envelope && envelope.instances ? envelope.instances : [];
          let inst = null;
          if (extra.instanceId) {
            for (let i = 0; i < instances.length; i++) {
              if (instances[i] && instances[i].instanceId === extra.instanceId) {
                inst = instances[i];
                break;
              }
            }
          }
          if (!inst) inst = instances[extra.index || 0] || instances[0] || null;
          const text = readingDisplayText(extra, inst, State.appNames);
          State.pluginTexts[slot] = text;
          sendPluginSlot(slot, text);
        },
        onError: function (err) {
          log('[pkjs] extra plugin', extra.category, extra.item, err && err.code);
        }
      });
      State.extraPluginSubs.push(sub);
    } catch (e) {
      log('[pkjs] extra plugin subscribe failed', String(e));
    }
  });
}

function availablePluginReadings() {
  const sources = listPluginSources();
  const out = [];
  for (let i = 0; i < sources.length; i++) {
    const chunk = catalogReadingsFromSource(sources[i]);
    for (let j = 0; j < chunk.length; j++) out.push(chunk[j]);
  }
  return out;
}

function readPluginSourceOnce(entry, timeoutMs, done) {
  let finished = false;
  let sub = null;
  const finish = function (instances) {
    if (finished) return;
    finished = true;
    try { if (sub) sub.unsubscribe(); } catch (e) {}
    done(instances);
  };
  if (typeof Pebble.subscribeToSource !== 'function') {
    finish(null);
    return;
  }
  try {
    sub = Pebble.subscribeToSource({
      category: entry.source.category,
      item: entry.item,
      plugin: entry.plugin && entry.plugin.uuid,
      onData: function (envelope) {
        finish(envelope && envelope.instances ? envelope.instances : []);
      },
      onError: function () {
        finish(null);
      }
    });
  } catch (e) {
    finish(null);
    return;
  }
  setTimeout(function () { finish(null); }, timeoutMs);
}

function ensureAppListSubscription() {
  if (State.appListSub || typeof Pebble.subscribeToSource !== 'function') return;
  try {
    State.appListSub = Pebble.subscribeToSource({
      category: 'watch',
      item: 'app',
      onData: function (envelope) {
        rememberAppNames(envelope && envelope.instances ? envelope.instances : []);
        if (State.currentExtras && State.currentExtras.length) {
          subscribeExtraPlugins(State.currentExtras);
        }
      },
      onError: function (err) {
        log('[pkjs] watch app list', err && err.code);
      }
    });
  } catch (e) {
    log('[pkjs] watch app list subscribe failed', String(e));
  }
}

function collectAvailablePluginReadings(done) {
  const sources = listPluginSources();
  if (!sources.length || typeof Pebble.subscribeToSource !== 'function') {
    done(availablePluginReadings());
    return;
  }
  const results = [];
  const instancesByKey = {};
  let remaining = sources.length + 1;
  let finished = false;
  const finish = function () {
    if (finished) return;
    finished = true;
    const out = [];
    for (let i = 0; i < sources.length; i++) {
      const chunk = results[i] && results[i].length ? results[i] : catalogReadingsFromSource(sources[i]);
      for (let j = 0; j < chunk.length; j++) out.push(chunk[j]);
    }
    done(filterDisplayableReadings(out, instancesByKey, State.appNames));
  };
  sources.forEach(function (entry, idx) {
    readPluginSourceOnce(entry, 1800, function (instances) {
      if (instances) {
        instancesByKey[entry.source.category + '/' + entry.item] = instances;
        results[idx] = readingsFromInstances(entry, instances);
      } else {
        results[idx] = null;
      }
      remaining--;
      if (remaining <= 0) finish();
    });
  });
  readPluginSourceOnce({
    plugin: { uuid: '00000000-0000-0000-0001-000000000007' },
    source: { category: 'watch' },
    item: 'app'
  }, 1800, function (instances) {
    if (instances) rememberAppNames(instances);
    remaining--;
    if (remaining <= 0) finish();
  });
  setTimeout(finish, 2200);
}

// --- "Geo-fence" / update thresholding ---
// Trigger recomputation+send only when location/timezone changed enough.
// 25km often changes sunrise/sunset by ~1 minute or less; use a wider threshold so
// that recomputations are more likely to yield different minute values.
const DIST_THRESHOLD_M = 60000; // 60 km
const TZ_THRESHOLD_MIN = 30;    // 30 minutes
// If the move is unlikely to change rise/set by at least this many minutes, skip.
const EXPECTED_SHIFT_MIN = 2;
const LOC_REFRESH_MS = 5 * 60 * 1000; // poll GPS periodically so emulator location changes are picked up

function haversineMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const dLat = deg2rad(lat2 - lat1);
  const dLon = deg2rad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(deg2rad(lat1)) * Math.cos(deg2rad(lat2)) *
      Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

function getPreferredLanguageTag() {
  let lang = '';
  try {
    if (Pebble.getActiveWatchInfo) {
      const wi = Pebble.getActiveWatchInfo();
      if (wi && wi.language) lang = String(wi.language);
    }
  } catch (e) {}
  if (!lang) {
    try { lang = String(navigator.language || ''); } catch (e) {}
  }
  return String(lang || 'en').replace('_', '-').toLowerCase();
}

function normalizeLanguageCode(lang) {
  const code = String(lang || '').replace('_', '-').toLowerCase().split('-')[0];
  return Object.prototype.hasOwnProperty.call(LANGUAGE_IDS, code) ? code : 'en';
}

function detectedLanguageCode() {
  return normalizeLanguageCode(getPreferredLanguageTag());
}

function readLanguageFromStorage() {
  try {
    const stored = localStorage.getItem('language');
    if (stored) return normalizeLanguageCode(stored);
  } catch (e) {}
  return detectedLanguageCode();
}

function currentLanguageCode() {
  return readLanguageFromStorage();
}

function currentLanguageId() {
  return LANGUAGE_IDS[currentLanguageCode()] || 0;
}

function sendLanguage() {
  const payload = {};
  payload[KEYS.LANGUAGE] = currentLanguageId();
  sendQueued(payload);
}

function inferImperialFromLocale() {
  // Fallback only: infer imperial from locale region (US/LR/MM).
  const lang = getPreferredLanguageTag();
  let region = '';
  const parts = lang.split('-');
  if (parts.length >= 2) region = parts[1];
  return (region === 'us' || region === 'lr' || region === 'mm');
}

function isImperialForLocation(latDeg, lonDeg) {
  // Primary: derive units from current GPS location (US → imperial).
  if (!isFinite(latDeg) || !isFinite(lonDeg)) return inferImperialFromLocale();

  const inBox = (latMin, latMax, lonMin, lonMax) =>
    (latDeg >= latMin && latDeg <= latMax && lonDeg >= lonMin && lonDeg <= lonMax);

  // Contiguous US
  if (inBox(24.0, 50.0, -125.0, -66.0)) return true;
  // Alaska
  if (inBox(51.0, 72.5, -170.0, -129.0)) return true;
  // Hawaii
  if (inBox(18.5, 22.6, -161.0, -154.0)) return true;
  // Puerto Rico
  if (inBox(17.8, 18.7, -67.4, -65.1)) return true;
  // US Virgin Islands
  if (inBox(17.6, 18.6, -65.3, -64.3)) return true;
  // Guam
  if (inBox(13.1, 13.8, 144.5, 145.1)) return true;
  // Northern Mariana Islands
  if (inBox(14.0, 20.8, 144.8, 146.2)) return true;
  // American Samoa
  if (inBox(-14.6, -10.7, -171.2, -168.0)) return true;

  return false;
}

function normalizeUnitsMode(v) {
  return (v === 'metric' || v === 'imperial') ? v : null;
}

function defaultUnitsMode(latDeg, lonDeg) {
  if (isFinite(latDeg) && isFinite(lonDeg)) {
    return isImperialForLocation(latDeg, lonDeg) ? 'imperial' : 'metric';
  }
  if (State.lastLoc) {
    return isImperialForLocation(State.lastLoc.latE6 / 1e6, State.lastLoc.lonE6 / 1e6) ? 'imperial' : 'metric';
  }
  return inferImperialFromLocale() ? 'imperial' : 'metric';
}

function readUnitsModeFromStorage(latDeg, lonDeg) {
  try {
    const stored = normalizeUnitsMode(localStorage.getItem('unitsMode'));
    if (stored) return stored;
  } catch (e) {}
  return defaultUnitsMode(latDeg, lonDeg);
}

function useImperialUnits(latDeg, lonDeg) {
  return readUnitsModeFromStorage(latDeg, lonDeg) === 'imperial';
}

function normalizeUpdateIntervalSec(v) {
  const n = parseInt(v, 10);
  for (let i = 0; i < UPDATE_INTERVAL_CHOICES_SEC.length; i++) {
    if (n === UPDATE_INTERVAL_CHOICES_SEC[i]) return n;
  }
  return 5;
}

function readUpdateIntervalSecFromStorage() {
  try {
    const v = localStorage.getItem('uiUpdateIntervalSec');
    if (v === null || typeof v === 'undefined') return 5;
    return normalizeUpdateIntervalSec(v);
  } catch (e) {
    return 5;
  }
}

function sendUiUpdateInterval() {
  const payload = {};
  payload[KEYS.UI_UPDATE_INTERVAL_SEC] = readUpdateIntervalSecFromStorage();
  sendQueued(payload);
}

function normalizeDisplayMode(v) {
  const n = parseInt(v, 10);
  if (n === 1 || n === 2) return n;
  return 0;
}

function readDisplayModeFromStorage() {
  try {
    return normalizeDisplayMode(localStorage.getItem('displayMode'));
  } catch (e) {
    return 0;
  }
}

function sendDisplayMode() {
  const payload = {};
  payload[KEYS.DISPLAY_MODE] = readDisplayModeFromStorage();
  sendQueued(payload);
}


function normalizeTwilightMode(v) {
  const n = parseInt(v, 10);
  if (n === 1 || n === 2) return n;
  return 0;
}

function readTwilightModeFromStorage() {
  try {
    return normalizeTwilightMode(localStorage.getItem('twilightMode'));
  } catch (e) {
    return 0;
  }
}

function sendTwilightMode() {
  const payload = {};
  payload[KEYS.TWILIGHT_MODE] = readTwilightModeFromStorage();
  sendQueued(payload);
}

function sendAltitudeUnitForLocation(latE6, lonE6) {
  const payload = {};
  payload[KEYS.ALT_IS_FT] = useImperialUnits(latE6 / 1e6, lonE6 / 1e6) ? 1 : 0;
  sendQueued(payload);
}

function maybeSendAltitude(position, latDeg, lonDeg) {
  // Altitude is optional and often noisy. Send only when we have a sane value.
  const coords = position && position.coords ? position.coords : null;
  const alt = coords && typeof coords.altitude === 'number' ? coords.altitude : null;
  const acc = coords && typeof coords.altitudeAccuracy === 'number' ? coords.altitudeAccuracy : null;
  const valid = (alt !== null && isFinite(alt) && (acc === null || !isFinite(acc) || acc <= 250));

  const payload = {};
  payload[KEYS.ALT_VALID] = valid ? 1 : 0;
  payload[KEYS.ALT_IS_FT] = useImperialUnits(latDeg, lonDeg) ? 1 : 0;
  if (valid) payload[KEYS.ALT_M] = Math.round(alt);
  sendQueued(payload);
  State.pluginState.alt = {
    valid: valid,
    m: valid ? Math.round(alt) : 0,
    isFt: useImperialUnits(latDeg, lonDeg)
  };
  savePluginState();
}

function expectedShiftMinutes(lat1, lon1, lat2, lon2) {
  // Rough heuristic: longitude dominates local solar-time shift:
  // ~4 minutes per degree longitude. Latitude change affects rise/set too,
  // but less predictably; approximate ~1 minute per degree latitude.
  const dLon = Math.abs(lon2 - lon1);
  const dLat = Math.abs(lat2 - lat1);
  return dLon * 4.0 + dLat * 1.0;
}

function loadLastLocSent() {
  try {
    const raw = localStorage.getItem('lastLocSent');
    if (!raw) return null;
    const obj = JSON.parse(raw);
    if (!obj || typeof obj.latE6 !== 'number' || typeof obj.lonE6 !== 'number' || typeof obj.tzOffsetMin !== 'number') return null;
    return { latE6: obj.latE6 | 0, lonE6: obj.lonE6 | 0, tzOffsetMin: obj.tzOffsetMin | 0, ymd: obj.ymd | 0 };
  } catch (e) {
    return null;
  }
}

function saveLastLocSent(loc) {
  try { localStorage.setItem('lastLocSent', JSON.stringify(loc)); } catch (e) {}
}

function sendQueued(payload, onSuccess) {
  State.msgQueue.push({ payload, onSuccess });
  pumpQueue();
}

function pumpQueue() {
  if (State.isSending) return;
  const item = State.msgQueue.shift();
  if (!item) return;
  State.isSending = true;

  Pebble.sendAppMessage(
    item.payload,
    () => {
      State.isSending = false;
      try { if (typeof item.onSuccess === 'function') item.onSuccess(); } catch (e) {}
      setTimeout(pumpQueue, 0);
    },
    () => {
      // Drop on failure; don't spin.
      State.isSending = false;
      setTimeout(pumpQueue, 200);
    }
  );
}

// --- Astro helpers (computed on phone to keep watch responsive) ---
const SUN_STATE = { NORMAL: 0, ALWAYS_DAY: 1, ALWAYS_NIGHT: 2, INVALID: 3 };
const MOON_STATE = { NORMAL: 0, ALWAYS_UP: 1, ALWAYS_DOWN: 2, INVALID: 3 };

function deg2rad(deg) { return deg * Math.PI / 180; }
function rad2deg(rad) { return rad * 180 / Math.PI; }
function normDeg(deg) {
  let d = deg % 360;
  if (d < 0) d += 360;
  return d;
}
function normHours(h) {
  let x = h % 24;
  if (x < 0) x += 24;
  return x;
}

function dayOfYearUTC(year, month1, day) {
  const start = Date.UTC(year, 0, 1);
  const now = Date.UTC(year, month1 - 1, day);
  return Math.floor((now - start) / 86400000) + 1;
}

function ymdForOffsetMinutes(offsetMin) {
  // Treat "UTC+offset" as local time by shifting and then reading UTC fields.
  const d = new Date(Date.now() + offsetMin * 60000);
  return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate() };
}

function calcSolarEventLocalHours(N, latDeg, lonDeg, tzHours, isSunrise) {
  const lngHour = lonDeg / 15.0;
  const zenith = 90.833;

  const t = N + ((isSunrise ? 6 : 18) - lngHour) / 24.0;
  const M = (0.9856 * t) - 3.289;
  let L = M + (1.916 * Math.sin(deg2rad(M))) + (0.020 * Math.sin(deg2rad(2 * M))) + 282.634;
  L = normDeg(L);

  let RA = rad2deg(Math.atan(0.91764 * Math.tan(deg2rad(L))));
  RA = normDeg(RA);
  const Lq = Math.floor(L / 90) * 90;
  const RAq = Math.floor(RA / 90) * 90;
  RA = (RA + (Lq - RAq)) / 15.0;

  const sinDec = 0.39782 * Math.sin(deg2rad(L));
  const cosDec = Math.cos(Math.asin(sinDec));
  const cosH = (Math.cos(deg2rad(zenith)) - (sinDec * Math.sin(deg2rad(latDeg)))) /
               (cosDec * Math.cos(deg2rad(latDeg)));

  if (cosH > 1) return { polarNight: true };
  if (cosH < -1) return { polarDay: true };

  let H = isSunrise ? (360 - rad2deg(Math.acos(cosH))) : rad2deg(Math.acos(cosH));
  H = H / 15.0;
  const T = H + RA - (0.06571 * t) - 6.622;
  let UT = T - lngHour;
  UT = normHours(UT);
  const localT = normHours(UT + tzHours);
  return { hours: localT };
}

function calcSunriseSunsetMinutes(latDeg, lonDeg, tzOffsetMin) {
  const tzHours = tzOffsetMin / 60.0;
  const ymd = ymdForOffsetMinutes(tzOffsetMin);
  const N = dayOfYearUTC(ymd.y, ymd.m, ymd.d);

  const rise = calcSolarEventLocalHours(N, latDeg, lonDeg, tzHours, true);
  const set = calcSolarEventLocalHours(N, latDeg, lonDeg, tzHours, false);

  if (rise.polarDay || set.polarDay) {
    return { state: SUN_STATE.ALWAYS_DAY, sunriseMin: 0, sunsetMin: 0 };
  }
  if (rise.polarNight || set.polarNight) {
    return { state: SUN_STATE.ALWAYS_NIGHT, sunriseMin: 0, sunsetMin: 0 };
  }
  if (typeof rise.hours !== 'number' || typeof set.hours !== 'number') {
    return { state: SUN_STATE.INVALID, sunriseMin: 0, sunsetMin: 0 };
  }
  return {
    state: SUN_STATE.NORMAL,
    sunriseMin: (Math.round(rise.hours * 60) % 1440 + 1440) % 1440,
    sunsetMin: (Math.round(set.hours * 60) % 1440 + 1440) % 1440
  };
}

function julianDayFromUnix(unixSec) {
  return 2440587.5 + unixSec / 86400.0;
}

function gmstHoursFromUnix(unixSec) {
  const jd = julianDayFromUnix(unixSec);
  const D = jd - 2451545.0;
  return normHours(18.697374558 + 24.06570982441908 * D);
}

function sunEclipticLonDeg(unixSec) {
  // Approximate apparent ecliptic longitude of the Sun (good enough for Moon phase).
  // NOAA-style formula.
  const jd = julianDayFromUnix(unixSec);
  const n = jd - 2451545.0;
  const L = normDeg(280.460 + 0.9856474 * n);
  const g = normDeg(357.528 + 0.9856003 * n);
  const lambda = normDeg(L + 1.915 * Math.sin(deg2rad(g)) + 0.020 * Math.sin(deg2rad(2 * g)));
  return lambda;
}

// More accurate Moon position: Meeus-style periodic terms (lon/lat/dist).
// This dramatically improves moonrise/moonset timing vs the earlier low-precision model.
function moonRaDec(unixSec) {
  const jd = julianDayFromUnix(unixSec);
  const T = (jd - 2451545.0) / 36525.0;

  const Lp = normDeg(218.3164477 + 481267.88123421 * T - 0.0015786 * T * T + (T * T * T) / 538841.0 - (T * T * T * T) / 65194000.0);
  const D  = normDeg(297.8501921 + 445267.1114034  * T - 0.0018819 * T * T + (T * T * T) / 545868.0  - (T * T * T * T) / 113065000.0);
  const M  = normDeg(357.5291092 + 35999.0502909   * T - 0.0001536 * T * T + (T * T * T) / 24490000.0);
  const Mp = normDeg(134.9633964 + 477198.8675055  * T + 0.0087414 * T * T + (T * T * T) / 69699.0   - (T * T * T * T) / 14712000.0);
  const F  = normDeg(93.2720950  + 483202.0175233  * T - 0.0036539 * T * T - (T * T * T) / 3526000.0 + (T * T * T * T) / 863310000.0);

  // E factor for terms containing M (Sun mean anomaly)
  const E = 1.0 - 0.002516 * T - 0.0000074 * T * T;

  // Periodic terms (truncated but still strong improvement).
  // Format: [d, m, mp, f, lon(1e-6 deg), dist(1e-3 km)]
  // Coeffs derived from Meeus Table 45.A (largest terms).
  const TERMS_LR = [
    [ 0,  0,  1,  0,  6288774, -20905355],
    [ 2,  0, -1,  0,  1274027,  -3699111],
    [ 2,  0,  0,  0,   658314,  -2955968],
    [ 0,  0,  2,  0,   213618,   -569925],
    [ 0,  1,  0,  0,  -185116,     48888],
    [ 0,  0,  0,  2,  -114332,     -3149],
    [ 2,  0, -2,  0,    58793,    246158],
    [ 2, -1, -1,  0,    57066,   -152138],
    [ 2,  0,  1,  0,    53322,   -170733],
    [ 2, -1,  0,  0,    45758,   -204586],
    [ 0,  1, -1,  0,   -40923,   -129620],
    [ 1,  0,  0,  0,   -34720,    108743],
    [ 0,  1,  1,  0,   -30383,    104755],
    [ 2,  0,  0, -2,    15327,     10321],
    [ 0,  0,  1,  2,   -12528,         0],
    [ 0,  0,  1, -2,    10980,     79661],
    [ 4,  0, -1,  0,    10675,    -34782],
    [ 0,  0,  3,  0,    10034,    -23210],
    [ 4,  0, -2,  0,     8548,    -21636],
    [ 2,  1, -1,  0,    -7888,     24208],
    [ 2,  1,  0,  0,    -6766,     30824],
    [ 1,  0, -1,  0,    -5163,     -8379],
    [ 1,  1,  0,  0,     4987,    -16675],
    [ 2, -1,  1,  0,     4036,    -12831],
    [ 2,  0,  2,  0,     3994,    -10445],
    [ 4,  0,  0,  0,     3861,    -11650],
    [ 2,  0, -3,  0,     3665,     14403],
    [ 0,  1, -2,  0,    -2689,     -7003],
    [ 2,  0, -1,  2,    -2602,         0],
    [ 2, -1, -2,  0,     2390,     10056],
    [ 1,  0,  1,  0,    -2348,      6322],
    [ 2, -2,  0,  0,     2236,     -9884],
    [ 0,  1,  2,  0,    -2120,      5751],
    [ 0,  2,  0,  0,    -2069,         0],
    [ 2, -2, -1,  0,     2048,     -4950],
    [ 2,  0,  1, -2,    -1773,      4130],
    [ 2,  0,  0,  2,    -1595,         0],
    [ 4, -1, -1,  0,     1215,     -3958],
    [ 0,  0,  2,  2,    -1110,         0],
    [ 3,  0, -1,  0,     -892,      3258],
    [ 2,  1,  1,  0,     -810,      2616],
    [ 4, -1, -2,  0,      759,     -1897],
    [ 0,  2, -1,  0,     -713,     -2117],
    [ 2,  2, -1,  0,     -700,      2354],
    [ 2,  1, -2,  0,      691,         0],
    [ 2, -1,  0, -2,      596,         0],
    [ 4,  0,  1,  0,      549,     -1423],
    [ 0,  0,  4,  0,      537,     -1117]
  ];

  // Format: [d, m, mp, f, lat(1e-6 deg)]
  // Coeffs derived from Meeus Table 45.B (largest terms).
  const TERMS_B = [
    [ 0,  0,  0,  1,  5128122],
    [ 0,  0,  1,  1,   280602],
    [ 0,  0,  1, -1,   277693],
    [ 2,  0,  0, -1,   173237],
    [ 2,  0, -1,  1,    55413],
    [ 2,  0, -1, -1,    46271],
    [ 2,  0,  0,  1,    32573],
    [ 0,  0,  2,  1,    17198],
    [ 2,  0,  1, -1,     9266],
    [ 0,  0,  2, -1,     8822],
    [ 2, -1,  0, -1,     8216],
    [ 2,  0, -2, -1,     4324],
    [ 2,  0,  1,  1,     4200],
    [ 2,  1,  0, -1,    -3359],
    [ 2, -1, -1,  1,     2463],
    [ 2, -1,  0,  1,     2211],
    [ 2, -1, -1, -1,     2065],
    [ 0,  1, -1, -1,    -1870],
    [ 4,  0, -1, -1,     1828],
    [ 0,  1,  0,  1,    -1794],
    [ 0,  0,  0,  3,    -1749],
    [ 0,  1, -1,  1,    -1565],
    [ 1,  0,  0,  1,    -1491],
    [ 0,  1,  1,  1,    -1475],
    [ 0,  1,  1, -1,    -1410],
    [ 0,  1,  0, -1,    -1344],
    [ 1,  0,  0, -1,    -1335],
    [ 0,  0,  3,  1,     1107],
    [ 4,  0,  0, -1,     1021],
    [ 4,  0, -1,  1,      833],
    [ 0,  0,  1, -3,      777],
    [ 4,  0, -2,  1,      671],
    [ 2,  0,  0, -3,      607],
    [ 2,  0,  2, -1,      596],
    [ 2, -1,  1, -1,      491],
    [ 2,  0, -2,  1,     -451],
    [ 0,  0,  3, -1,      439],
    [ 2,  0,  2,  1,      422],
    [ 2,  0, -3, -1,      421],
    [ 2,  1, -1,  1,     -366],
    [ 2,  1,  0,  1,     -351],
    [ 4,  0,  0,  1,      331],
    [ 2, -1,  1,  1,      315],
    [ 2, -2,  0, -1,      302],
    [ 0,  0,  1,  3,     -283]
  ];

  let sumL = 0;
  let sumR = 0;
  for (let i = 0; i < TERMS_LR.length; i++) {
    const t = TERMS_LR[i];
    const d = t[0], m = t[1], mp = t[2], f = t[3];
    const arg = deg2rad(d * D + m * M + mp * Mp + f * F);
    const eFac = (Math.abs(m) === 1) ? E : ((Math.abs(m) === 2) ? (E * E) : 1.0);
    sumL += eFac * t[4] * Math.sin(arg);
    sumR += eFac * t[5] * Math.cos(arg);
  }

  let sumB = 0;
  for (let i = 0; i < TERMS_B.length; i++) {
    const t = TERMS_B[i];
    const d = t[0], m = t[1], mp = t[2], f = t[3];
    const arg = deg2rad(d * D + m * M + mp * Mp + f * F);
    const eFac = (Math.abs(m) === 1) ? E : ((Math.abs(m) === 2) ? (E * E) : 1.0);
    sumB += eFac * t[4] * Math.sin(arg);
  }

  const lon = normDeg(Lp + sumL / 1e6);
  const lat = sumB / 1e6;
  const distKm = 385000.56 + sumR / 1000.0;
  const rEarth = distKm / 6378.137; // Earth radii

  const eps = deg2rad(23.439291 - 0.0130042 * T); // mean obliquity (good enough here)
  const lonRad = deg2rad(lon);
  const latRad = deg2rad(lat);

  const x = Math.cos(lonRad) * Math.cos(latRad);
  const y = Math.sin(lonRad) * Math.cos(latRad);
  const z = Math.sin(latRad);

  const xeq = x;
  const yeq = y * Math.cos(eps) - z * Math.sin(eps);
  const zeq = y * Math.sin(eps) + z * Math.cos(eps);

  let ra = Math.atan2(yeq, xeq);
  if (ra < 0) ra += 2 * Math.PI;
  const dec = Math.atan2(zeq, Math.sqrt(xeq * xeq + yeq * yeq));
  return { ra: ra, dec: dec, r: rEarth, lonDeg: lon, latDeg: lat, distKm: distKm };
}

function moonPhase0to1(unixSec) {
  // 0=new, 0.5=full, 1=next new.
  // Use ecliptic longitude elongation (Moon - Sun).
  const m = moonRaDec(unixSec);
  const lonMoon = (typeof m.lonDeg === 'number') ? m.lonDeg : 0;
  const lonSun = sunEclipticLonDeg(unixSec);
  const elong = normDeg(lonMoon - lonSun); // 0..360
  return elong / 360.0;
}

function moonAltitudeRad(unixSec, latDeg, lonDeg) {
  // Topocentric altitude with parallax correction (major improvement for rise/set timing).
  // References: Meeus, Astronomical Algorithms (topocentric RA/Dec).
  const m = moonRaDec(unixSec);
  const ra = m.ra;
  const dec = m.dec;
  const r = m.r || 60.0; // Earth radii

  const lat = deg2rad(latDeg);
  const lst = deg2rad(gmstHoursFromUnix(unixSec) * 15.0 + lonDeg);
  let ha = lst - ra;
  while (ha < -Math.PI) ha += 2 * Math.PI;
  while (ha > Math.PI) ha -= 2 * Math.PI;

  // Geocentric to topocentric factors (ignore height)
  const u = Math.atan(0.99664719 * Math.tan(lat));
  const rhoSinPhi = 0.99664719 * Math.sin(u);
  const rhoCosPhi = Math.cos(u);

  const sinPi = 1.0 / r; // sin(horizontal parallax) ~= 1/r (r in Earth radii)
  const cosDec = Math.cos(dec);
  const sinDec = Math.sin(dec);
  const sinH = Math.sin(ha);
  const cosH = Math.cos(ha);

  const denom = cosDec - rhoCosPhi * sinPi * cosH;
  const dRa = Math.atan2(-rhoCosPhi * sinPi * sinH, denom);
  const raTopo = ra + dRa;
  const decTopo = Math.atan2((sinDec - rhoSinPhi * sinPi) * Math.cos(dRa), denom);

  let haTopo = lst - raTopo;
  while (haTopo < -Math.PI) haTopo += 2 * Math.PI;
  while (haTopo > Math.PI) haTopo -= 2 * Math.PI;

  // Altitude
  const alt = Math.asin(Math.sin(lat) * Math.sin(decTopo) + Math.cos(lat) * Math.cos(decTopo) * Math.cos(haTopo));
  return alt;
}

function calcMoonriseMoonsetMinutes(latDeg, lonDeg, tzOffsetMin) {
  const ymd = ymdForOffsetMinutes(tzOffsetMin);
  const baseUtcMidnight = Date.UTC(ymd.y, ymd.m - 1, ymd.d) / 1000 - tzOffsetMin * 60;
  // Rise/set is convention-based (refraction + apparent radius). Using a small negative
  // altitude threshold makes offline results align much closer to MET Norway.
  const horizon = deg2rad(-0.3);
  // Phone-side calculation can afford finer steps; coarse steps caused >1h errors.
  const stepMin = 5;

  let rise = null;
  let set = null;
  let aboveCount = 0;
  let prevAbove = null;

  for (let m = 0; m <= 1440; m += stepMin) {
    const mm = (m === 1440) ? 1439 : m;
    const t = baseUtcMidnight + mm * 60;
    const alt = moonAltitudeRad(t, latDeg, lonDeg);
    const above = alt > horizon;
    if (above) aboveCount++;
    if (prevAbove === null) {
      prevAbove = above;
      continue;
    }
    if (above !== prevAbove) {
      let lo = m - stepMin;
      let hi = m;
      // Binary search to ~< 1 minute resolution.
      for (let i = 0; i < 12; i++) {
        const mid = Math.floor((lo + hi) / 2);
        const tm = baseUtcMidnight + mid * 60;
        const am = moonAltitudeRad(tm, latDeg, lonDeg);
        const ab = am > horizon;
        if (ab === prevAbove) lo = mid; else hi = mid;
      }
      if (!prevAbove && above && rise === null) rise = hi;
      if (prevAbove && !above && set === null) set = hi;
    }
    prevAbove = above;
  }

  if (rise === null && set === null) {
    const samples = Math.floor(1440 / stepMin);
    if (aboveCount > samples / 2) {
      return { state: MOON_STATE.ALWAYS_UP, moonriseMin: 0, moonsetMin: 0 };
    }
    return { state: MOON_STATE.ALWAYS_DOWN, moonriseMin: 0, moonsetMin: 0 };
  }

  return {
    state: MOON_STATE.NORMAL,
    moonriseMin: ((rise || 0) % 1440 + 1440) % 1440,
    moonsetMin: ((set || 0) % 1440 + 1440) % 1440
  };
}

function pad2(n) { return (n < 10 ? '0' : '') + String(n); }

function tzOffsetToIso(offsetMin) {
  const sign = offsetMin < 0 ? '-' : '+';
  const a = Math.abs(offsetMin);
  const hh = Math.floor(a / 60);
  const mm = a % 60;
  return sign + pad2(hh) + ':' + pad2(mm);
}

function ymdToIso(ymd) {
  return String(ymd.y) + '-' + pad2(ymd.m) + '-' + pad2(ymd.d);
}

function timeStringToMinutesLocal(timeStr) {
  // Expect ISO-ish: YYYY-MM-DDTHH:MM... (may include seconds + offset)
  const m = /T(\d{2}):(\d{2})/.exec(String(timeStr || ''));
  if (!m) return null;
  const hh = parseInt(m[1], 10);
  const mm = parseInt(m[2], 10);
  if (!isFinite(hh) || !isFinite(mm)) return null;
  return (hh * 60 + mm) % 1440;
}

function httpGetJson(url, headers) {
  return new Promise((resolve, reject) => {
    try {
      const req = new XMLHttpRequest();
      req.open('GET', url, true);
      try {
        const h = headers || {};
        Object.keys(h).forEach((k) => {
          try { req.setRequestHeader(k, h[k]); } catch (e) {}
        });
      } catch (e) {}
      req.onload = function() {
        try {
          if (req.status < 200 || req.status >= 300) {
            reject(new Error('http ' + req.status));
            return;
          }
          const json = JSON.parse(req.responseText);
          resolve(json);
        } catch (e) {
          reject(e);
        }
      };
      req.onerror = function() { reject(new Error('network error')); };
      req.ontimeout = function() { reject(new Error('timeout')); };
      req.timeout = 15000;
      req.send(null);
    } catch (e) {
      reject(e);
    }
  });
}

function httpGetJsonTimeout(url, timeoutMs, headers) {
  return new Promise((resolve, reject) => {
    try {
      const req = new XMLHttpRequest();
      req.open('GET', url, true);
      try {
        const h = headers || {};
        Object.keys(h).forEach((k) => {
          try { req.setRequestHeader(k, h[k]); } catch (e) {}
        });
      } catch (e) {}
      req.onload = function() {
        try {
          if (req.status < 200 || req.status >= 300) {
            reject(new Error('http ' + req.status));
            return;
          }
          const json = JSON.parse(req.responseText);
          resolve(json);
        } catch (e) {
          reject(e);
        }
      };
      req.onerror = function() { reject(new Error('network error')); };
      req.ontimeout = function() { reject(new Error('timeout')); };
      req.timeout = Math.max(1000, (timeoutMs | 0));
      req.send(null);
    } catch (e) {
      reject(e);
    }
  });
}

function fetchMetNoProperties(kind, latDeg, lonDeg, tzOffsetMin) {
  const ymd = ymdForOffsetMinutes(tzOffsetMin);
  const url =
    'https://api.met.no/weatherapi/sunrise/3.0/' + kind +
    '?lat=' + encodeURIComponent(String(latDeg)) +
    '&lon=' + encodeURIComponent(String(lonDeg)) +
    '&date=' + encodeURIComponent(ymdToIso(ymd)) +
    '&offset=' + encodeURIComponent(tzOffsetToIso(tzOffsetMin));

  log('[pkjs] met.no url', url);
  return httpGetJson(url, {
    // MET Norway requests an identifying UA; some environments forbid setting it, so ignore failures.
    'User-Agent': 'pebble-yes-watch/1.0 (pebble pkjs)'
  }).then((json) => {
    if (!json || !json.properties) throw new Error('met.no bad json');
    return json.properties;
  });
}

function calcSunMoonMinutesInternet(latDeg, lonDeg, tzOffsetMin) {
  return Promise.all([
    fetchMetNoProperties('sun', latDeg, lonDeg, tzOffsetMin),
    fetchMetNoProperties('moon', latDeg, lonDeg, tzOffsetMin)
  ]).then((arr) => {
    const sunP = arr[0];
    const moonP = arr[1];

    const sunriseMin = sunP.sunrise && sunP.sunrise.time ? timeStringToMinutesLocal(sunP.sunrise.time) : null;
    const sunsetMin = sunP.sunset && sunP.sunset.time ? timeStringToMinutesLocal(sunP.sunset.time) : null;
    const moonriseMin = moonP.moonrise && moonP.moonrise.time ? timeStringToMinutesLocal(moonP.moonrise.time) : null;
    const moonsetMin = moonP.moonset && moonP.moonset.time ? timeStringToMinutesLocal(moonP.moonset.time) : null;

    if (sunriseMin === null || sunsetMin === null) throw new Error('met.no missing sun times');

    const sun = { state: SUN_STATE.NORMAL, sunriseMin: sunriseMin, sunsetMin: sunsetMin };
    let moon;
    if (moonriseMin === null && moonsetMin === null) {
      moon = calcMoonriseMoonsetMinutes(latDeg, lonDeg, tzOffsetMin);
    } else {
      moon = { state: MOON_STATE.NORMAL, moonriseMin: (moonriseMin || 0), moonsetMin: (moonsetMin || 0) };
    }
    log('[pkjs] met.no parsed',
      'SR', sunriseMin, 'SS', sunsetMin,
      'MR', moonriseMin, 'MS', moonsetMin);
    return { sun: sun, moon: moon };
  });
}

function ymdIntForOffsetMinutes(offsetMin) {
  const ymd = ymdForOffsetMinutes(offsetMin);
  return ymd.y * 10000 + ymd.m * 100 + ymd.d;
}

function shouldSendUpdate(latE6, lonE6, tzOffsetMin, force) {
  if (force) return true;
  const prev = State.lastLocSent || State.lastLoc;
  if (!prev) return true;
  const tzDelta = Math.abs((tzOffsetMin | 0) - (prev.tzOffsetMin | 0));
  if (tzDelta >= TZ_THRESHOLD_MIN) return true;
  const prevLat = prev.latE6 / 1e6;
  const prevLon = prev.lonE6 / 1e6;
  const curLat = latE6 / 1e6;
  const curLon = lonE6 / 1e6;
  const d = haversineMeters(prevLat, prevLon, curLat, curLon);
  if (d >= DIST_THRESHOLD_M) return true;
  const est = expectedShiftMinutes(prevLat, prevLon, curLat, curLon);
  return est >= EXPECTED_SHIFT_MIN;
}

function maybeSendAstroForDayRollover() {
  if (!State.lastLoc) return;
  const ymdInt = ymdIntForOffsetMinutes(State.lastLoc.tzOffsetMin);
  if (ymdInt !== State.lastAstroYmd) {
    State.lastAstroYmd = ymdInt;
    log('[pkjs] Daily rollover -> recompute astro');
    sendAstroForCurrentLocation(State.lastLoc.latE6, State.lastLoc.lonE6, State.lastLoc.tzOffsetMin);
  }
}

const LOCATION_CITY_CACHE_MAX_M = 5000;
const NOMINATIM_HEADERS = {
  'User-Agent': 'pebble-yes-watch/1.0 (pebble pkjs)'
};

function formatCoordsLabel(latE6, lonE6) {
  const lat = latE6 / 1e6;
  const lon = lonE6 / 1e6;
  if (!isFinite(lat) || !isFinite(lon)) return '';
  return lat.toFixed(4) + '°, ' + lon.toFixed(4) + '°';
}

function pickCityFromNominatim(json) {
  const address = json && json.address;
  if (!address) return null;
  const city = address.city || address.town || address.village || address.hamlet ||
    address.municipality || address.suburb || address.county || address.state_district || address.state;
  return city ? String(city) : null;
}

function readCachedCityForLocation(latE6, lonE6) {
  try {
    const city = localStorage.getItem('locationCityName');
    const cachedLatE6 = parseInt(localStorage.getItem('locationCityLatE6') || '', 10);
    const cachedLonE6 = parseInt(localStorage.getItem('locationCityLonE6') || '', 10);
    if (!city || !isFinite(cachedLatE6) || !isFinite(cachedLonE6)) return null;
    if (cachedLatE6 === latE6 && cachedLonE6 === lonE6) return city;
    const d = haversineMeters(cachedLatE6 / 1e6, cachedLonE6 / 1e6, latE6 / 1e6, lonE6 / 1e6);
    if (d < LOCATION_CITY_CACHE_MAX_M) return city;
  } catch (e) {}
  return null;
}

function saveCachedCity(latE6, lonE6, city) {
  if (!city) return;
  try {
    localStorage.setItem('locationCityName', city);
    localStorage.setItem('locationCityLatE6', String(latE6));
    localStorage.setItem('locationCityLonE6', String(lonE6));
  } catch (e) {}
}

function currentLocationRecord() {
  return State.lastLoc || State.lastLocSent || loadLastLocSent();
}

function maybeUpdateLocationLabel(latE6, lonE6) {
  if (!isFinite(latE6) || !isFinite(lonE6)) return;
  if (readCachedCityForLocation(latE6, lonE6)) return;

  const url =
    'https://nominatim.openstreetmap.org/reverse?format=json&addressdetails=1&zoom=10' +
    '&lat=' + encodeURIComponent(String(latE6 / 1e6)) +
    '&lon=' + encodeURIComponent(String(lonE6 / 1e6));

  httpGetJsonTimeout(url, 10000, NOMINATIM_HEADERS).then((json) => {
    const city = pickCityFromNominatim(json);
    if (city) saveCachedCity(latE6, lonE6, city);
  }).catch(() => {
    // Coordinates remain the fallback on the settings page.
  });
}

function getLocationDisplayForConfig() {
  const L = configStrings();
  const loc = currentLocationRecord();
  if (!loc || !isFinite(loc.latE6) || !isFinite(loc.lonE6)) {
    return L.locationUnknown;
  }
  const city = readCachedCityForLocation(loc.latE6, loc.lonE6);
  if (city) return L.closestCity + ': ' + city;
  return formatCoordsLabel(loc.latE6, loc.lonE6);
}

function escapeHtmlForConfig(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function readUseInternetFromStorage() {
  try {
    const v = localStorage.getItem('useInternet');
    if (v === null || typeof v === 'undefined') return true; // default: prefer Internet
    return v === '1';
  } catch (e) {
    return true; // default: prefer Internet
  }
}

function sendUseInternetFlag() {
  const useInternet = readUseInternetFromStorage();
  const payload = {};
  payload[KEYS.USE_INTERNET_FALLBACK] = useInternet ? 1 : 0;
  sendQueued(payload);
}

function sendAstroForCurrentLocation(latE6, lonE6, tzOffsetMin) {
  const latDeg = latE6 / 1e6;
  const lonDeg = lonE6 / 1e6;
  const useInternet = readUseInternetFromStorage();
  const ymdInt = ymdIntForOffsetMinutes(tzOffsetMin);
  const dedupeKey = latE6 + ',' + lonE6 + ',' + ymdInt;
  const nowMs = Date.now();
  if (State.lastAstroSentKey === dedupeKey &&
      (nowMs - (State.lastAstroSentAtMs || 0)) < 60000) {
    return;
  }

  const sendPayload = (sun, moon) => {
    State.lastAstroSentKey = dedupeKey;
    State.lastAstroSentAtMs = Date.now();
    const payload = {};
    payload[KEYS.HOME_SUN_STATE] = sun.state;
    payload[KEYS.HOME_SUNRISE_MIN] = sun.sunriseMin;
    payload[KEYS.HOME_SUNSET_MIN] = sun.sunsetMin;
    payload[KEYS.HOME_MOON_STATE] = moon.state;
    payload[KEYS.HOME_MOONRISE_MIN] = moon.moonriseMin;
    payload[KEYS.HOME_MOONSET_MIN] = moon.moonsetMin;
    // Moon phase "now" (UTC), scaled to 1e6: 0=new, 500000=full.
    const phase = moonPhase0to1(Math.floor(Date.now() / 1000));
    payload[KEYS.MOON_PHASE_E6] = Math.max(0, Math.min(1000000, Math.round(phase * 1e6)));
    payload[KEYS.USE_INTERNET_FALLBACK] = useInternet ? 1 : 0;
    sendQueued(payload);
    State.pluginState.latE6 = latE6;
    State.pluginState.lonE6 = lonE6;
    State.pluginState.tzOffsetMin = tzOffsetMin;
    State.pluginState.sun = {
      state: sun.state,
      sunriseMin: sun.sunriseMin,
      sunsetMin: sun.sunsetMin
    };
    State.pluginState.moon = {
      state: moon.state,
      moonriseMin: moon.moonriseMin,
      moonsetMin: moon.moonsetMin,
      phase: phase
    };
    savePluginState();
  };

  if (useInternet) {
    calcSunMoonMinutesInternet(latDeg, lonDeg, tzOffsetMin).then((res) => {
      sendPayload(res.sun, res.moon);
    }).catch(() => {
      log('[pkjs] met.no failed; falling back to local astro');
      sendPayload(
        calcSunriseSunsetMinutes(latDeg, lonDeg, tzOffsetMin),
        calcMoonriseMoonsetMinutes(latDeg, lonDeg, tzOffsetMin)
      );
    });
  } else {
    sendPayload(
      calcSunriseSunsetMinutes(latDeg, lonDeg, tzOffsetMin),
      calcMoonriseMoonsetMinutes(latDeg, lonDeg, tzOffsetMin)
    );
  }
}

function sendLocation(position, force) {
  const coords = position.coords;
  if (!coords || typeof coords.latitude !== 'number' || typeof coords.longitude !== 'number' ||
      !isFinite(coords.latitude) || !isFinite(coords.longitude)) {
    // Don't send bogus 0/NaN coords (breaks astro calculations).
    log('[pkjs] Invalid coords', coords);
    return;
  }

  const latE6 = Math.round(coords.latitude * 1e6);
  const lonE6 = Math.round(coords.longitude * 1e6);
  // JS Date.getTimezoneOffset(): minutes behind UTC (e.g. PST=480). Convert to "UTC offset minutes" (PST=-480).
  // NOTE: In the phone simulator, the OS timezone can differ from the simulated GPS coordinates.
  // When that happens, sunrise/sunset will be wildly wrong. Detect obvious mismatches and fall back
  // to a longitude-based rough timezone offset.
  let tzOffsetMin = -new Date().getTimezoneOffset();
  const tzGuessMin = Math.round(coords.longitude / 15) * 60; // rough; ignores political boundaries/DST
  // Near the prime meridian, lon/15 rounds to 0 and is useless — never override a real phone TZ
  // (e.g. Berrac, France at 0.55°E must stay on Europe/Paris, not UTC).
  const lonGuessReliable = Math.abs(tzGuessMin) >= 60;
  const mismatch =
    (tzOffsetMin === 0 && lonGuessReliable) ||
    (lonGuessReliable && Math.sign(tzOffsetMin) !== 0 && Math.sign(tzGuessMin) !== 0 &&
      Math.sign(tzOffsetMin) !== Math.sign(tzGuessMin) && Math.abs(tzOffsetMin - tzGuessMin) >= 120) ||
    (lonGuessReliable && Math.abs(tzOffsetMin - tzGuessMin) >= 360);
  if (mismatch) {
    log('[pkjs] TZ mismatch; using lon-based tz', { tzOffsetMin: tzOffsetMin, tzGuessMin: tzGuessMin, lat: coords.latitude, lon: coords.longitude });
    tzOffsetMin = tzGuessMin;
  }
  const locUnix = Math.floor(Date.now() / 1000);

  State.lastLoc = { latE6: latE6, lonE6: lonE6, tzOffsetMin: tzOffsetMin };
  maybeUpdateLocationLabel(latE6, lonE6);

  const doSend = shouldSendUpdate(latE6, lonE6, tzOffsetMin, !!force);
  if (!doSend) {
    log('[pkjs] Geo-fence: skip send');
    maybeSendAstroForDayRollover();
    return;
  }

  if (force) {
    maybeSendAltitude(position, coords.latitude, coords.longitude);
    maybeSendTides(latE6, lonE6, true);
    maybeSendWeather(latE6, lonE6, true);
  }

  const payload = {};
  payload[KEYS.LAT_E6] = latE6;
  payload[KEYS.LON_E6] = lonE6;
  payload[KEYS.TZ_OFFSET_MIN] = tzOffsetMin;
  payload[KEYS.LOC_UNIX] = locUnix;
  payload[KEYS.USE_INTERNET_FALLBACK] = readUseInternetFromStorage() ? 1 : 0;

  sendQueued(payload, () => {
    State.lastSentAtMs = Date.now();
    const ymdInt = ymdIntForOffsetMinutes(tzOffsetMin);
    State.lastLocSent = { latE6: latE6, lonE6: lonE6, tzOffsetMin: tzOffsetMin, ymd: ymdInt };
    saveLastLocSent(State.lastLocSent);
    State.lastAstroYmd = ymdInt;
    log('[pkjs] Geo-fence: sent update');
    // Defer astro send slightly to avoid back-to-back messages at startup.
    setTimeout(() => {
      sendAstroForCurrentLocation(latE6, lonE6, tzOffsetMin);
      maybeSendTides(latE6, lonE6, true);
      maybeSendWeather(latE6, lonE6, true);
    }, 200);
  });
}

function requestLocation(force) {
  if (!navigator.geolocation) {
    return;
  }

  if (State.locRequestInFlight) {
    if (force) State.pendingLocForce = true;
    return;
  }

  State.locRequestInFlight = true;
  State.lastLocRequestAtMs = Date.now();
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      State.locRequestInFlight = false;
      const pendingForce = State.pendingLocForce;
      State.pendingLocForce = false;
      sendLocation(pos, !!force || pendingForce);
    },
    () => {
      State.locRequestInFlight = false;
      State.pendingLocForce = false;
    },
    {
      enableHighAccuracy: false,
      timeout: 15000,
      // If this is a forced refresh (button press / explicit request), don't accept cached coords.
      maximumAge: force ? 0 : 10 * 60 * 1000
    }
  );
}

function maybeRefreshLocation() {
  // Refresh periodically so emulator/location changes are picked up.
  const now = Date.now();
  if (now - (State.lastLocRequestAtMs || 0) > LOC_REFRESH_MS) requestLocation(false);
}

const CONFIG_I18N = {
  en: {
    title: 'YES Watchface Settings',
    useInternet: 'Use Internet (MET Norway) for rise/set',
    useInternetHint: 'If enabled, the phone will fetch sun/moon rise/set from the Internet when possible, and fall back to local calculations if needed.',
    units: 'Units',
    metric: 'Metric (Celsius, km/h)',
    imperial: 'Imperial (Fahrenheit, mph)',
    unitsHint: 'Defaults to the current location heuristic until you save a choice.',
    updateCycle: 'Corner update cycle',
    updateHint: 'Higher values reduce corner redraws and slow complication rotation.',
    language: 'Language',
    languageHint: 'Defaults to your phone or watch language until you save a choice.',
    location: 'Location',
    closestCity: 'Closest city',
    locationUnknown: 'Location not available yet',
    seconds: 'seconds',
    save: 'Save',
    displayMode: 'Display mode',
    displayNormal: 'Normal',
    displayMinimalism: 'Minimalism',
    displayStrict: 'Strict Minimalism',
    displayModeHint: 'Minimalism removes the hour scale and expands the dial. Strict Minimalism also hides corner data and the digital time.',
    twilightMode: 'Display Golden/Blue Hour',
    twilightNone: 'None',
    twilightLined: 'Lined',
    twilightFull: 'Full',
    twilightModeHint: 'Dashed spokes or filled wedges around sunrise and sunset for blue and golden hour.',
    corners: 'Corner readings',
    cornersHint: 'Pick one or more readings per corner. They cycle at the corner update frequency.',
    cornerTL: 'Top left',
    cornerTR: 'Top right',
    cornerBL: 'Bottom left',
    cornerBR: 'Bottom right',
    addPlugin: 'Add plugin reading',
    add: 'Add'
  },
  de: {
    title: 'YES Watchface Einstellungen',
    useInternet: 'Internet (MET Norway) für Auf-/Untergang nutzen',
    useInternetHint: 'Wenn aktiv, holt das Telefon Sonnen-/Mondzeiten aus dem Internet und nutzt sonst lokale Berechnung.',
    units: 'Einheiten',
    metric: 'Metrisch (Celsius, km/h)',
    imperial: 'Imperial (Fahrenheit, mph)',
    unitsHint: 'Standard wird aus der aktuellen Position abgeleitet, bis du speicherst.',
    updateCycle: 'Aktualisierung der Ecken',
    updateHint: 'Höhere Werte reduzieren Neuzeichnen und verlangsamen die Rotation.',
    language: 'Sprache',
    languageHint: 'Standard ist die erkannte Telefon- oder Uhrensprache, bis du speicherst.',
    location: 'Standort',
    closestCity: 'Nächste Stadt',
    locationUnknown: 'Standort noch nicht verfügbar',
    seconds: 'Sekunden',
    save: 'Speichern',
    displayMode: 'Anzeigemodus',
    displayNormal: 'Normal',
    displayMinimalism: 'Minimalismus',
    displayStrict: 'Strenger Minimalismus',
    displayModeHint: 'Minimalismus entfernt die Stundenskala und vergrößert den Kreis. Strenger Minimalismus blendet zusätzlich Ecken und digitale Uhrzeit aus.',
    twilightMode: 'Goldene/Blaue Stunde',
    twilightNone: 'Aus',
    twilightLined: 'Linien',
    twilightFull: 'Voll',
    twilightModeHint: 'Gestrichelte Speichen oder ausgefüllte Keile um Auf- und Untergang für blaue und goldene Stunde.'
  },
  fr: {
    title: 'Paramètres YES Watchface',
    useInternet: 'Utiliser Internet (MET Norway) pour lever/coucher',
    useInternetHint: 'Si activé, le téléphone récupère les heures soleil/lune en ligne et utilise le calcul local en secours.',
    units: 'Unités',
    metric: 'Metrique (Celsius, km/h)',
    imperial: 'Imperial (Fahrenheit, mph)',
    unitsHint: 'Par défaut selon la position actuelle jusqu\'à enregistrement.',
    updateCycle: 'Cycle des coins',
    updateHint: 'Des valeurs plus élevées réduisent les redraws et ralentissent la rotation.',
    language: 'Langue',
    languageHint: 'Par défaut selon la langue du téléphone ou de la montre jusqu\'à enregistrement.',
    location: 'Emplacement',
    closestCity: 'Ville la plus proche',
    locationUnknown: 'Emplacement pas encore disponible',
    seconds: 'secondes',
    save: 'Enregistrer',
    displayMode: 'Mode d\'affichage',
    displayNormal: 'Normal',
    displayMinimalism: 'Minimalisme',
    displayStrict: 'Minimalisme strict',
    displayModeHint: 'Le minimalisme retire l\'échelle horaire et agrandit le cadran. Le minimalisme strict masque aussi les coins et l\'heure numérique.',
    twilightMode: 'Heure dorée/bleue',
    twilightNone: 'Aucun',
    twilightLined: 'Lignes',
    twilightFull: 'Plein',
    twilightModeHint: 'Rayons pointillés ou secteurs pleins autour du lever et du coucher pour l\'heure bleue et dorée.'
  },
  es: {
    title: 'Ajustes de YES Watchface',
    useInternet: 'Usar Internet (MET Norway) para salida/puesta',
    useInternetHint: 'Si está activo, el teléfono obtiene horas de sol/luna por Internet y usa cálculos locales si hace falta.',
    units: 'Unidades',
    metric: 'Métrico (Celsius, km/h)',
    imperial: 'Imperial (Fahrenheit, mph)',
    unitsHint: 'Por defecto según la ubicación actual hasta guardar.',
    updateCycle: 'Ciclo de esquinas',
    updateHint: 'Valores más altos reducen redibujos y ralentizan la rotación.',
    language: 'Idioma',
    languageHint: 'Por defecto según el idioma del teléfono o reloj hasta guardar.',
    location: 'Ubicación',
    closestCity: 'Ciudad más cercana',
    locationUnknown: 'Ubicación aún no disponible',
    seconds: 'segundos',
    save: 'Guardar',
    displayMode: 'Modo de visualización',
    displayNormal: 'Normal',
    displayMinimalism: 'Minimalismo',
    displayStrict: 'Minimalismo estricto',
    displayModeHint: 'El minimalismo quita la escala horaria y amplía el círculo. El minimalismo estricto también oculta las esquinas y la hora digital.',
    twilightMode: 'Hora dorada/azul',
    twilightNone: 'Ninguno',
    twilightLined: 'Líneas',
    twilightFull: 'Lleno',
    twilightModeHint: 'Radios discontinuos o sectores rellenos alrededor del amanecer y el atardecer.'
  },
  pt: {
    title: 'Definições YES Watchface',
    useInternet: 'Usar Internet (MET Norway) para nascer/por',
    useInternetHint: 'Se ativo, o telefone busca horários do sol/lua online e usa cálculo local se necessário.',
    units: 'Unidades',
    metric: 'Métrico (Celsius, km/h)',
    imperial: 'Imperial (Fahrenheit, mph)',
    unitsHint: 'Padrão pela localização atual até guardar.',
    updateCycle: 'Ciclo dos cantos',
    updateHint: 'Valores maiores reduzem redesenhos e tornam a rotação mais lenta.',
    language: 'Idioma',
    languageHint: 'Padrão pelo idioma do telefone ou relógio até guardar.',
    location: 'Localização',
    closestCity: 'Cidade mais próxima',
    locationUnknown: 'Localização ainda indisponível',
    seconds: 'segundos',
    save: 'Guardar',
    displayMode: 'Modo de apresentação',
    displayNormal: 'Normal',
    displayMinimalism: 'Minimalismo',
    displayStrict: 'Minimalismo estrito',
    displayModeHint: 'O minimalismo remove a escala horária e amplia o círculo. O minimalismo estrito também oculta os cantos e a hora digital.',
    twilightMode: 'Hora dourada/azul',
    twilightNone: 'Nenhum',
    twilightLined: 'Linhas',
    twilightFull: 'Cheio',
    twilightModeHint: 'Raios tracejados ou setores preenchidos ao nascer e pôr do sol.'
  },
  it: {
    title: 'Impostazioni YES Watchface',
    useInternet: 'Usa Internet (MET Norway) per alba/tramonto',
    useInternetHint: 'Se attivo, il telefono scarica orari sole/luna online e usa il calcolo locale se serve.',
    units: 'Unità',
    metric: 'Metrico (Celsius, km/h)',
    imperial: 'Imperiale (Fahrenheit, mph)',
    unitsHint: 'Predefinito dalla posizione attuale finché non salvi.',
    updateCycle: 'Ciclo angoli',
    updateHint: 'Valori più alti riducono i redraw e rallentano la rotazione.',
    language: 'Lingua',
    languageHint: 'Predefinito dalla lingua di telefono o orologio finché non salvi.',
    location: 'Posizione',
    closestCity: 'Città più vicina',
    locationUnknown: 'Posizione non ancora disponibile',
    seconds: 'secondi',
    save: 'Salva',
    displayMode: 'Modalità di visualizzazione',
    displayNormal: 'Normale',
    displayMinimalism: 'Minimalismo',
    displayStrict: 'Minimalismo rigoroso',
    displayModeHint: 'Il minimalismo rimuove la scala oraria e allarga il quadrante. Il minimalismo rigoroso nasconde anche gli angoli e l\'ora digitale.',
    twilightMode: 'Ora dorata/blu',
    twilightNone: 'Nessuno',
    twilightLined: 'Linee',
    twilightFull: 'Pieno',
    twilightModeHint: 'Raggi tratteggiati o settori pieni intorno a alba e tramonto.'
  }
};

function configStrings() {
  const lang = CONFIG_I18N[currentLanguageCode()] || {};
  const merged = {};
  Object.keys(CONFIG_I18N.en).forEach(function (key) { merged[key] = CONFIG_I18N.en[key]; });
  Object.keys(lang).forEach(function (key) { merged[key] = lang[key]; });
  return merged;
}

function getUiModelFromStorage() {
  // Read stored values in pkjs context (localStorage is available here).
  const useInternet = readUseInternetFromStorage();
  const unitsMode = readUnitsModeFromStorage();
  const uiUpdateIntervalSec = readUpdateIntervalSecFromStorage();
  const language = readLanguageFromStorage();
  const displayMode = readDisplayModeFromStorage();
  const twilightMode = readTwilightModeFromStorage();
  const locationDisplay = getLocationDisplayForConfig();
  const cornerConfig = readCornerConfigFromStorage();
  const availablePluginReadingsList = availablePluginReadings();

  return {
    useInternet, unitsMode, uiUpdateIntervalSec, language, displayMode, twilightMode, locationDisplay,
    cornerConfig, availablePluginReadings: availablePluginReadingsList
  };
}

function configLanguageOptionsHtml() {
  return Object.keys(LANGUAGE_IDS).map((code) => {
    const label = LANGUAGE_LABELS[code] || code;
    return `<option value="${code}">${label}</option>`;
  }).join('\n      ');
}

function cornerCheckboxHtml(corner, selected, extras, pluginReadings) {
  const selectedMap = {};
  (selected || []).forEach(function (id) { selectedMap[id] = true; });
  const rows = [];
  KNOWN_READINGS.forEach(function (reading) {
    const checked = selectedMap[reading.id] ? ' checked' : '';
    rows.push(
      '<label class="check"><input type="checkbox" data-corner="' + corner + '" value="' +
      escapeHtmlForConfig(reading.id) + '"' + checked + '> ' + escapeHtmlForConfig(reading.label) + '</label>'
    );
  });
  (extras || []).forEach(function (extra) {
    if (!extra || !extra.id || !extraStillAllowed(extra)) return;
    const stillListed = (pluginReadings || []).some(function (reading) { return reading && reading.id === extra.id; });
    if (!stillListed && !KNOWN_READINGS.some(function (reading) { return reading.id === extra.id; })) return;
    const checked = selectedMap[extra.id] ? ' checked' : '';
    rows.push(
      '<label class="check"><input type="checkbox" data-corner="' + corner + '" value="' +
      escapeHtmlForConfig(extra.id) + '"' + checked + '> ' + escapeHtmlForConfig(extra.label || extra.id) + '</label>'
    );
  });
  (pluginReadings || []).forEach(function (reading) {
    if (!reading || !reading.id || selectedMap[reading.id] === undefined && false) return;
    const already = (extras || []).some(function (extra) { return extra && extra.id === reading.id; });
    if (already) return;
    const checked = selectedMap[reading.id] ? ' checked' : '';
    rows.push(
      '<label class="check"><input type="checkbox" data-corner="' + corner + '" value="' +
      escapeHtmlForConfig(reading.id) + '"' + checked + '> ' + escapeHtmlForConfig(reading.label || reading.id) + '</label>'
    );
  });
  return rows.join('\n');
}

function configHtml(useInternet, unitsMode, uiUpdateIntervalSec, language, displayMode, twilightMode, locationDisplay, cornerConfig, pluginReadings) {
  // Inline config page.
  // IMPORTANT: localStorage is disabled for `data:` URLs in many browsers, so do NOT access it here.
  // We inject initial values from pkjs instead and return the user's changes via return_to/pebblejs://close.
  const L = configStrings();
  const languageCode = normalizeLanguageCode(language);
  const locationText = escapeHtmlForConfig(locationDisplay || L.locationUnknown);
  const corners = cornerConfig || cloneDefaultCornerConfig();
  const extras = corners.extras || [];
  const plugins = pluginReadings || [];
  return `
<!doctype html>
<html>
<head>
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>YES Watchface</title>
  <style>
    body { font-family: -apple-system, system-ui, sans-serif; margin: 16px; }
    .row { margin: 12px 0; }
    label { display: block; font-weight: 600; margin-bottom: 6px; }
    input, select { width: 100%; padding: 10px; font-size: 16px; box-sizing: border-box; }
    input[type="checkbox"] { width: auto; padding: 0; }
    button { width: 100%; padding: 12px; font-size: 16px; margin-top: 10px; }
    .hint { font-size: 12px; color: #555; }
    .location-value { font-size: 15px; line-height: 1.35; }
    .check { display: block; font-weight: 400; margin: 4px 0; }
    .corner-box { border: 1px solid #ddd; border-radius: 8px; padding: 8px 10px; margin-top: 8px; }
  </style>
</head>
<body>
  <h2>${L.title}</h2>
  <div class="row">
    <label>${L.location}</label>
    <div class="location-value">${locationText}</div>
  </div>
  <div class="row">
    <label><input type="checkbox" id="useInternet"> ${L.useInternet}</label>
    <div class="hint">${L.useInternetHint}</div>
  </div>
  <div class="row">
    <label>${L.units}</label>
    <select id="unitsMode">
      <option value="metric">${L.metric}</option>
      <option value="imperial">${L.imperial}</option>
    </select>
    <div class="hint">${L.unitsHint}</div>
  </div>
  <div class="row">
    <label>${L.updateCycle}</label>
    <select id="uiUpdateIntervalSec">
      <option value="5">5 ${L.seconds}</option>
      <option value="10">10 ${L.seconds}</option>
      <option value="30">30 ${L.seconds}</option>
      <option value="60">60 ${L.seconds}</option>
    </select>
    <div class="hint">${L.updateHint}</div>
  </div>
  <div class="row">
    <label>${L.language}</label>
    <select id="language">
      ${configLanguageOptionsHtml()}
    </select>
    <div class="hint">${L.languageHint}</div>
  </div>
  <div class="row">
    <label>${L.displayMode}</label>
    <select id="displayMode">
      <option value="0">${L.displayNormal}</option>
      <option value="1">${L.displayMinimalism}</option>
      <option value="2">${L.displayStrict}</option>
    </select>
    <div class="hint">${L.displayModeHint}</div>
    <label>${L.twilightMode}</label>
    <select id="twilightMode">
      <option value="0">${L.twilightNone}</option>
      <option value="1">${L.twilightLined}</option>
      <option value="2">${L.twilightFull}</option>
    </select>
    <div class="hint">${L.twilightModeHint}</div>
  </div>
  <div class="row">
    <label>${L.corners}</label>
    <div class="hint">${L.cornersHint}</div>
    <div class="corner-box"><strong>${L.cornerTL}</strong>${cornerCheckboxHtml('tl', corners.tl, extras, plugins)}</div>
    <div class="corner-box"><strong>${L.cornerTR}</strong>${cornerCheckboxHtml('tr', corners.tr, extras, plugins)}</div>
    <div class="corner-box"><strong>${L.cornerBL}</strong>${cornerCheckboxHtml('bl', corners.bl, extras, plugins)}</div>
    <div class="corner-box"><strong>${L.cornerBR}</strong>${cornerCheckboxHtml('br', corners.br, extras, plugins)}</div>
  </div>
  <button id="save">${L.save}</button>

  <script>
    const INITIAL_USE_INTERNET = ${JSON.stringify(!!useInternet)};
    const INITIAL_UNITS_MODE = ${JSON.stringify(normalizeUnitsMode(unitsMode) || 'metric')};
    const INITIAL_UI_UPDATE_INTERVAL_SEC = ${JSON.stringify(normalizeUpdateIntervalSec(uiUpdateIntervalSec))};
    const INITIAL_LANGUAGE = ${JSON.stringify(languageCode)};
    const INITIAL_DISPLAY_MODE = ${JSON.stringify(normalizeDisplayMode(displayMode))};
    const INITIAL_TWILIGHT_MODE = ${JSON.stringify(normalizeTwilightMode(twilightMode))};
    const INITIAL_CORNERS = ${JSON.stringify(corners)};
    const PLUGIN_READINGS = ${JSON.stringify(plugins)};

    function closeWith(payload) {
      const encoded = encodeURIComponent(JSON.stringify(payload));
      // pebble-tool emulator support: it injects ?return_to=http://localhost:PORT/close?
      // If present, navigate there so pebble-tool can deliver the payload back to pkjs.
      try {
        const params = new URLSearchParams(location.search || '');
        const rt = params.get('return_to');
        if (rt) {
          location.href = rt + encoded;
          return;
        }
      } catch (e) {}
      // Real phone app webview path:
      location.href = 'pebblejs://close#' + encoded;
    }

    function load() {
      try {
        document.getElementById('useInternet').checked = !!INITIAL_USE_INTERNET;
        document.getElementById('unitsMode').value = INITIAL_UNITS_MODE;
        document.getElementById('uiUpdateIntervalSec').value = String(INITIAL_UI_UPDATE_INTERVAL_SEC);
        document.getElementById('language').value = INITIAL_LANGUAGE;
        document.getElementById('displayMode').value = String(INITIAL_DISPLAY_MODE);
        document.getElementById('twilightMode').value = String(INITIAL_TWILIGHT_MODE);
      } catch (e) {}
    }

    function save() {
      const useInternet = document.getElementById('useInternet').checked;
      const unitsMode = document.getElementById('unitsMode').value === 'imperial' ? 'imperial' : 'metric';
      const uiUpdateIntervalSec = parseInt(document.getElementById('uiUpdateIntervalSec').value, 10);
      const language = document.getElementById('language').value;
      const displayMode = parseInt(document.getElementById('displayMode').value, 10);
      const twilightMode = parseInt(document.getElementById('twilightMode').value, 10);
      function selected(corner) {
        return Array.prototype.map.call(
          document.querySelectorAll('input[data-corner="' + corner + '"]:checked'),
          function (el) { return el.value; }
        );
      }
      const extras = [];
      const seen = {};
      ['tl', 'tr', 'bl', 'br'].forEach(function (corner) {
        selected(corner).forEach(function (id) {
          if (seen[id]) return;
          seen[id] = true;
          const plugin = PLUGIN_READINGS.filter(function (r) { return r.id === id; })[0];
          if (plugin) extras.push(plugin);
          const prev = (INITIAL_CORNERS.extras || []).filter(function (r) { return r.id === id; })[0];
          if (prev && extras.indexOf(prev) < 0) extras.push(prev);
        });
      });
      closeWith({
        useInternet: !!useInternet,
        unitsMode: unitsMode,
        uiUpdateIntervalSec: uiUpdateIntervalSec,
        language: language,
        displayMode: displayMode,
        twilightMode: twilightMode,
        cornerConfig: {
          tl: selected('tl'),
          tr: selected('tr'),
          bl: selected('bl'),
          br: selected('br'),
          extras: extras
        }
      });
    }

    document.getElementById('save').addEventListener('click', save);
    load();
  </script>
</body>
</html>`;
}

Pebble.addEventListener('ready', () => {
  State.lastLocSent = loadLastLocSent();
  loadTideStationsFromStorage();
  if (State.lastLocSent) {
    State.lastLoc = {
      latE6: State.lastLocSent.latE6,
      lonE6: State.lastLocSent.lonE6,
      tzOffsetMin: State.lastLocSent.tzOffsetMin
    };
    if (typeof State.lastLocSent.ymd === 'number') {
      State.lastAstroYmd = State.lastLocSent.ymd | 0;
    }
  }
  // The watch requests location after load; avoid a duplicate forced GPS fetch here.
  sendLanguage();
  sendUseInternetFlag();
  sendUiUpdateInterval();
  sendDisplayMode();
  sendTwilightMode();
  sendCornerConfig();
  subscribeWeatherPlugin();
  setInterval(maybeRefreshLocation, 10 * 60 * 1000);

  // Lightweight local-day check; uses cached location (no GPS) for midnight astro push.
  setInterval(maybeSendAstroForDayRollover, 60 * 1000);

  // Re-send astro data periodically (handles date rollovers even if GPS doesn't change)
  setInterval(() => {
    requestLocation(false);
    maybeSendAstroForDayRollover();
    if (State.lastLoc) {
      maybeSendTides(State.lastLoc.latE6, State.lastLoc.lonE6, false);
      maybeSendWeather(State.lastLoc.latE6, State.lastLoc.lonE6, false);
    }
  }, 60 * 60 * 1000);
});

Pebble.addEventListener('appmessage', (e) => {
  const dict = e && e.payload ? e.payload : {};
  if (dict[KEYS.REQUEST_LOC]) {
    requestLocation(true);
  }
});

Pebble.addEventListener('showConfiguration', () => {
  const loc = currentLocationRecord();
  if (loc) maybeUpdateLocationLabel(loc.latE6, loc.lonE6);
  requestLocation(false);
  sendLanguage();
  collectAvailablePluginReadings(function (pluginReadings) {
    const ui = getUiModelFromStorage();
    const url = 'data:text/html;charset=utf-8,' + encodeURIComponent(
      configHtml(
        ui.useInternet, ui.unitsMode, ui.uiUpdateIntervalSec, ui.language, ui.displayMode, ui.twilightMode,
        ui.locationDisplay, ui.cornerConfig, pluginReadings
      )
    );
    Pebble.openURL(url);
  });
});

Pebble.addEventListener('webviewclosed', (e) => {
  if (!e || !e.response) return;
  try {
    const payload = JSON.parse(decodeURIComponent(e.response));
    if (payload && typeof payload.useInternet === 'boolean') {
      localStorage.setItem('useInternet', payload.useInternet ? '1' : '0');
      sendUseInternetFlag();
      if (State.lastLoc) sendAstroForCurrentLocation(State.lastLoc.latE6, State.lastLoc.lonE6, State.lastLoc.tzOffsetMin);
    }
    if (payload && normalizeUnitsMode(payload.unitsMode)) {
      const prevUnitsMode = readUnitsModeFromStorage();
      localStorage.setItem('unitsMode', payload.unitsMode);
      if (State.lastLoc && prevUnitsMode !== payload.unitsMode) {
        sendAltitudeUnitForLocation(State.lastLoc.latE6, State.lastLoc.lonE6);
        maybeSendTides(State.lastLoc.latE6, State.lastLoc.lonE6, true);
        maybeSendWeather(State.lastLoc.latE6, State.lastLoc.lonE6, true);
      }
    }
    if (payload && typeof payload.uiUpdateIntervalSec !== 'undefined') {
      localStorage.setItem('uiUpdateIntervalSec', String(normalizeUpdateIntervalSec(payload.uiUpdateIntervalSec)));
      sendUiUpdateInterval();
    }
    if (payload && normalizeLanguageCode(payload.language)) {
      const prevLanguage = readLanguageFromStorage();
      const nextLanguage = normalizeLanguageCode(payload.language);
      localStorage.setItem('language', nextLanguage);
      if (prevLanguage !== nextLanguage) {
        sendLanguage();
      }
    }
    if (payload && typeof payload.displayMode !== 'undefined') {
      const prevMode = readDisplayModeFromStorage();
      const nextMode = normalizeDisplayMode(payload.displayMode);
      localStorage.setItem('displayMode', String(nextMode));
      if (prevMode !== nextMode) {
        sendDisplayMode();
  sendTwilightMode();
      }
    }
    if (payload && typeof payload.twilightMode !== 'undefined') {
      const prevTw = readTwilightModeFromStorage();
      const nextTw = normalizeTwilightMode(payload.twilightMode);
      localStorage.setItem('twilightMode', String(nextTw));
      if (prevTw !== nextTw) {
        sendTwilightMode();
      }
    }
    if (payload && payload.cornerConfig) {
      localStorage.setItem(CORNER_CONFIG_KEY, JSON.stringify(payload.cornerConfig));
      sendCornerConfig();
    }
  } catch (err) {
    // ignore invalid responses
  }
});


