/**
 * SatContact — TLE Worker: тяжёлая математика SGP4 в фоне
 * Парсинг TLE и расчёт 24-часовых траекторий без блокировки UI
 */

importScripts('./lib/satellite.min.js');

let tleCache = null; // Map<noradId, { line1, line2, satrec }>

// Alpha-5: номера 100000+ пишутся в TLE буквой и четырьмя цифрами (A0057 = 100057), букв I и O нет
const ALPHA5_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';

/**
 * Номер NORAD из поля TLE строкой цифр ('A0057' → '100057'). Копия функции из tle.js.
 */
function parseCatalogNumber(field) {
  const f = (field || '').trim();
  if (/^[0-9]+$/.test(f)) return String(parseInt(f, 10));
  const m = /^([A-HJ-NP-Z])([0-9]{4})$/.exec(f.toUpperCase());
  if (m) return String((ALPHA5_LETTERS.indexOf(m[1]) + 10) * 10000 + parseInt(m[2], 10));
  return '';
}

/**
 * Парсинг TLE: текст → Map<NoradId, { line1, line2, satrec }>. Копия логики из tle.js:
 * номер цифрами или Alpha-5, строки-имена и пустые строки пропускаются.
 */
function parseTle(text) {
  const map = new Map();
  const lines = (text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

  let i = 0;
  while (i + 1 < lines.length) {
    const line1 = lines[i];
    const line2 = lines[i + 1];

    if (line1.substring(0, 2) !== '1 ' || line2.substring(0, 2) !== '2 ') {
      i += 1;
      continue;
    }
    i += 2;

    const noradId = parseCatalogNumber(line2.substring(2, 7));
    if (!noradId) continue;

    try {
      const satrec = satellite.twoline2satrec(line1, line2);
      map.set(noradId, { line1, line2, satrec });
    } catch (e) {
      console.warn('tle-worker: не удалось распарсить TLE для NORAD', noradId, e);
    }
  }

  return map;
}

/**
 * Расчёт позиции спутника (внутри воркера)
 */
function computeSatellite(tleData, observer, date) {
  if (!tleData || !observer) return null;

  const { satrec } = tleData;
  const positionAndVelocity = satellite.propagate(satrec, date);
  if (!positionAndVelocity) return null;

  const positionEci = positionAndVelocity.position;
  const gmst = satellite.gstime(date);

  const observerGd = {
    longitude: satellite.degreesToRadians(observer.longitude),
    latitude: satellite.degreesToRadians(observer.latitude),
    height: (observer.altitude != null ? observer.altitude : 0) / 1000
  };

  const positionEcf = satellite.eciToEcf(positionEci, gmst);
  const lookAngles = satellite.ecfToLookAngles(observerGd, positionEcf);
  const positionGd = satellite.eciToGeodetic(positionEci, gmst);

  return {
    azimuth: satellite.radiansToDegrees(lookAngles.azimuth),
    elevation: satellite.radiansToDegrees(lookAngles.elevation),
    distance: lookAngles.rangeSat,
    lat: satellite.degreesLat(positionGd.latitude),
    lon: satellite.degreesLong(positionGd.longitude),
    height: positionGd.height
  };
}

/**
 * Шаг суточной траектории в минутах: сотая доля периода, от 1 до 5 мин (у низких спутников —
 * 1 мин, у геостационаров — 5 мин). Копия функции из tle.js.
 */
function trajectoryStepMin(satrec) {
  const periodMin = (satrec && satrec.no > 0) ? (2 * Math.PI) / satrec.no : 1440;
  return Math.min(5, Math.max(1, Math.round(periodMin / 100)));
}

/**
 * Суточная траектория (24 ч, шаг — trajectoryStepMin).
 * Разбивает на сегменты при пересечении 180° меридиана (MultiLineString).
 */
function getTrajectory24h(noradId, baseDate) {
  if (!tleCache) return [];
  const tleData = tleCache.get(noradId);
  if (!tleData) return [];

  const date = baseDate || new Date();
  const observer = { latitude: 0, longitude: 0, altitude: 0 };
  const segments = [];
  let currentSegment = [];
  let lastLon = null;
  const stepMin = trajectoryStepMin(tleData.satrec);

  for (let t = 0; t < 24 * 60; t += stepMin) {
    const d = new Date(date.getTime() + t * 60 * 1000);
    const r = computeSatellite(tleData, observer, d);
    if (r) {
      if (lastLon !== null && Math.abs(r.lon - lastLon) > 180) {
        segments.push(currentSegment);
        currentSegment = [];
      }
      currentSegment.push([r.lon, r.lat]);
      lastLon = r.lon;
    }
  }
  if (currentSegment.length > 0) {
    segments.push(currentSegment);
  }

  return segments;
}

/**
 * AR-траектории в небесных координатах (az/el) для наблюдателя.
 * Сканирует +/- полупериод орбиты, возвращает точки выше elevationCutoff.
 */
function getArTrajectory(noradId, observer, pointsPerSat, elevationCutoff) {
  if (!tleCache) return [];
  const tleData = tleCache.get(noradId);
  if (!tleData) return [];

  const now = new Date();
  const no = tleData.satrec.no;
  const periodMin = (no > 0) ? (2 * Math.PI) / no : 90;
  const halfWindowSec = Math.round(periodMin / 2) * 60;
  const step = Math.max(1, Math.round((2 * halfWindowSec) / pointsPerSat));

  const points = [];
  for (let t = -halfWindowSec; t <= halfWindowSec; t += step) {
    const d = new Date(now.getTime() + t * 1000);
    const p = computeSatellite(tleData, observer, d);
    if (p && p.elevation >= elevationCutoff) {
      points.push({ az: p.azimuth, el: p.elevation });
    }
  }
  return points;
}

self.onmessage = function (e) {
  const { type, text, noradIds } = e.data;

  if (type === 'INIT_TLE') {
    tleCache = parseTle(text || '');
    self.postMessage({ type: 'TLE_INITIALIZED' });
    return;
  }

  if (type === 'CALCULATE_TRAJECTORIES') {
    const trajectories = [];
    const ids = noradIds || [];

    for (let i = 0; i < ids.length; i++) {
      trajectories.push(getTrajectory24h(ids[i]));
    }

    // requestId возвращается как пришёл: по нему tle.js находит, чей это ответ
    self.postMessage({ type: 'TRAJECTORIES_READY', trajectories, requestId: e.data.requestId });
    return;
  }

  if (type === 'CALCULATE_AR_TRAJECTORIES') {
    const ids = noradIds || [];
    const observer = e.data.observer || { latitude: 0, longitude: 0, altitude: 0 };
    const pointsPerSat = e.data.pointsPerSat || 120;
    const elevationCutoff = e.data.elevationCutoff != null ? e.data.elevationCutoff : 2;

    const trajectories = {};
    for (let i = 0; i < ids.length; i++) {
      trajectories[ids[i]] = getArTrajectory(ids[i], observer, pointsPerSat, elevationCutoff);
    }

    self.postMessage({ type: 'AR_TRAJECTORIES_READY', trajectories: trajectories, requestId: e.data.requestId });
  }
};
