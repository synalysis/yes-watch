// Yes Watch plugin: publishes sun, moon, tide, and altitude from the same
// phone-side cache that the watchface uses. PKJS writes yesWatchPluginState.

var STATE_KEY = 'yesWatchPluginState';

function readState() {
  try {
    var raw = localStorage.getItem(STATE_KEY);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch (e) {
    return null;
  }
}

function pad2(n) {
  return (n < 10 ? '0' : '') + n;
}

function minutesToHm(min) {
  if (typeof min !== 'number' || !isFinite(min)) return '';
  var m = ((Math.round(min) % 1440) + 1440) % 1440;
  return pad2(Math.floor(m / 60)) + ':' + pad2(m % 60);
}

function localMidnightUnix(tzOffsetMin) {
  var offset = (typeof tzOffsetMin === 'number' ? tzOffsetMin : 0) * 60;
  var localNow = Math.floor(Date.now() / 1000) + offset;
  var localMidnight = localNow - (localNow % 86400);
  return localMidnight - offset;
}

function minutesToTimestamp(min, tzOffsetMin) {
  if (typeof min !== 'number' || !isFinite(min)) return null;
  return localMidnightUnix(tzOffsetMin) + Math.round(min) * 60;
}

function textShape(text) {
  var t = String(text || '');
  return { shortText: { text: t.slice(0, 7) }, longText: { text: t } };
}

function timestampShape(min, tzOffsetMin) {
  var ts = minutesToTimestamp(min, tzOffsetMin);
  var hm = minutesToHm(min);
  if (ts === null || !hm) return null;
  return {
    timestamp: { value: ts },
    shortText: { text: hm },
    longText: { text: hm }
  };
}

function sunProperties(state) {
  var sun = state && state.sun ? state.sun : null;
  if (!sun || sun.state === 3) return null;
  var props = {
    name: textShape('Sun')
  };
  if (sun.state === 0) {
    var rise = timestampShape(sun.sunriseMin, state.tzOffsetMin);
    var set = timestampShape(sun.sunsetMin, state.tzOffsetMin);
    if (rise) props.sunrise = rise;
    if (set) props.sunset = set;
  } else if (sun.state === 1) {
    props.sunrise = textShape('Day');
  } else if (sun.state === 2) {
    props.sunset = textShape('Night');
  }
  return props;
}

function moonProperties(state) {
  var moon = state && state.moon ? state.moon : null;
  if (!moon || moon.state === 3) return null;
  var props = {
    name: textShape('Moon')
  };
  if (moon.state === 0) {
    var rise = timestampShape(moon.moonriseMin, state.tzOffsetMin);
    var set = timestampShape(moon.moonsetMin, state.tzOffsetMin);
    if (rise) props.moonrise = rise;
    if (set) props.moonset = set;
  } else if (moon.state === 1) {
    props.moonrise = textShape('Up');
  } else if (moon.state === 2) {
    props.moonset = textShape('Down');
  }
  if (typeof moon.phase === 'number' && isFinite(moon.phase)) {
    var phase = Math.max(0, Math.min(1, moon.phase));
    var ageDays = phase * 29.530588;
    var illum = Math.round((1 - Math.cos(phase * 2 * Math.PI)) * 50);
    props.phase = {
      numericValue: { value: phase, min: 0, max: 1 },
      shortText: { text: String(Math.round(phase * 100) / 100) }
    };
    props.age = {
      numericValue: { value: Math.round(ageDays * 10) / 10, unit: 'd', min: 0, max: 30 },
      shortText: { text: ageDays.toFixed(1) + 'd' },
      longText: { text: 'Moon age ' + ageDays.toFixed(1) + ' days' }
    };
    props.illumination = {
      numericValue: { value: illum, unit: '%', min: 0, max: 100 },
      shortText: { text: illum + '%' }
    };
  }
  return props;
}

function tideProperties(state) {
  var tide = state && state.tide ? state.tide : null;
  if (!tide || !tide.have) return null;
  var unit = tide.isFt ? 'ft' : 'm';
  var level = typeof tide.level === 'number' ? tide.level : 0;
  var nextLabel = tide.nextIsHigh ? 'High' : 'Low';
  return {
    name: textShape('Tide'),
    next: {
      shortText: { text: nextLabel },
      longText: { text: nextLabel + ' tide' }
    },
    level: {
      numericValue: { value: level, unit: unit },
      shortText: { text: (Math.round(level * 10) / 10) + unit }
    },
    next_is_high: {
      boolean: { value: !!tide.nextIsHigh },
      shortText: { text: tide.nextIsHigh ? 'High' : 'Low' }
    }
  };
}

function altitudeProperties(state) {
  var alt = state && state.alt ? state.alt : null;
  if (!alt || !alt.valid || typeof alt.m !== 'number') return null;
  var value = alt.m;
  var unit = 'm';
  if (alt.isFt) {
    value = Math.round(alt.m * 3.28084);
    unit = 'ft';
  }
  return {
    name: { shortText: { text: 'Alt' } },
    altitude: {
      numericValue: { value: value, unit: unit },
      shortText: { text: String(Math.round(value)) + unit }
    }
  };
}

Pebble.registerSourceHandler(function (request, respond) {
  var state = readState();
  if (!state) {
    respond.error('PLUGIN_UNAVAILABLE', 'Yes Watch has no location data yet.');
    return;
  }

  var props = null;
  if (request.category === 'astronomy' && request.item === 'sun') {
    props = sunProperties(state);
  } else if (request.category === 'astronomy' && request.item === 'moon') {
    props = moonProperties(state);
  } else if (request.category === 'tide' && request.item === 'station') {
    props = tideProperties(state);
  } else if (request.category === 'geo' && request.item === 'altitude') {
    props = altitudeProperties(state);
  } else {
    respond.error('INVALID_REQUEST');
    return;
  }

  if (!props) {
    respond.data({
      validUntilMs: Date.now() + 60 * 1000,
      instances: []
    });
    return;
  }

  respond.data({
    validUntilMs: Date.now() + 60 * 1000,
    instances: [{
      instanceId: 'current',
      properties: props
    }]
  });
});
