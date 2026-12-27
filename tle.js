/**
 * SatContact — TLE парсер и математика (satellite.js)
 * Загрузка data/tle.txt, парсинг в Map<NoradId, TleData>, расчёт азимута/элевации/дистанции
 */

(function () {
  'use strict';

  const TLE_URL = 'data/tle.txt';
  const LIGHT_KM_S = 299792.458;
  let tleCache = null; // Map<noradId, { line1, line2, satrec }>
  let worker = null;
  let requestSeq = 0;
  const pendingRequests = new Map(); // номер запроса → { resolve, empty, fallback }

  /**
   * Worker сломался: дальше расчёт идёт в основном потоке, а запросы, которые ждали ответа,
   * завершаются тем же расчётом — ни один не остаётся висеть.
   */
  function failWorker(err) {
    if (!worker) return;
    console.error('TLE Worker error, falling back to sync mode:', err);
    const broken = worker;
    worker = null;
    try { broken.terminate(); } catch (e) { /* уже остановлен */ }
    const waiting = Array.from(pendingRequests.values());
    pendingRequests.clear();
    waiting.forEach((p) => {
      let result = p.empty;
      try { result = p.fallback(); } catch (e) { result = p.empty; }
      p.resolve(result);
    });
  }

  /** Ответ Worker находит свой запрос по номеру requestId */
  function onWorkerMessage(e) {
    const data = e && e.data;
    if (!data || data.requestId == null) return;
    const p = pendingRequests.get(data.requestId);
    if (!p) return;
    pendingRequests.delete(data.requestId);
    p.resolve(data.trajectories || p.empty);
  }

  /**
   * Запрос к Worker с номером. empty — ответ, если Worker ничего не прислал; fallback — тот же
   * расчёт в основном потоке на случай сбоя Worker.
   */
  function askWorker(message, empty, fallback) {
    return new Promise((resolve) => {
      const id = ++requestSeq;
      pendingRequests.set(id, { resolve, empty, fallback });
      message.requestId = id;
      try {
        worker.postMessage(message);
      } catch (e) {
        failWorker(e);
      }
    });
  }

  try {
    const base = window.SatContactResolveUrl ? window.SatContactResolveUrl('') : './';
    worker = new Worker(base + 'tle-worker.js');
    worker.onerror = failWorker;
    worker.onmessageerror = failWorker;
    worker.onmessage = onWorkerMessage;
  } catch (e) {
    worker = null;
    console.warn('tle.js: Worker недоступен, орбиты будут считаться в основном потоке', e);
  }

  // Alpha-5: номера 100000+ пишутся в TLE буквой и четырьмя цифрами (A0057 = 100057), букв I и O нет
  const ALPHA5_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';

  /**
   * Номер NORAD из поля TLE (5 знаков) строкой цифр: '34810' → '34810', 'A0057' → '100057'.
   * Пустая строка — поле не номер. Копия — в tle-worker.js.
   */
  function parseCatalogNumber(field) {
    const f = (field || '').trim();
    if (/^[0-9]+$/.test(f)) return String(parseInt(f, 10));
    const m = /^([A-HJ-NP-Z])([0-9]{4})$/.exec(f.toUpperCase());
    if (m) return String((ALPHA5_LETTERS.indexOf(m[1]) + 10) * 10000 + parseInt(m[2], 10));
    return '';
  }

  /**
   * Эпоха набора из первой строки TLE (знаки 19–32: год и день года с долей) в мс UTC
   */
  function parseEpochMs(line1) {
    const yy = parseInt(line1.substring(18, 20), 10);
    const doy = parseFloat(line1.substring(20, 32));
    if (isNaN(yy) || isNaN(doy)) return null;
    const year = yy < 57 ? 2000 + yy : 1900 + yy;
    return Date.UTC(year, 0, 1) + (doy - 1) * 86400000;
  }

  /**
   * Парсинг TLE: текст → Map<NoradId, { line1, line2, satrec, epochMs }>
   * NORAD ID из второй строки TLE, символы 3–7 (индексы 2–6), цифрами или Alpha-5.
   * Строки-имена и пустые строки пропускаются. Копия — в tle-worker.js.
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
        const satrec = window.satellite.twoline2satrec(line1, line2);
        map.set(noradId, { line1, line2, satrec, epochMs: parseEpochMs(line1) });
      } catch (e) {
        console.warn('tle.js: не удалось распарсить TLE для NORAD', noradId, e);
      }
    }

    return map;
  }

  /**
   * Загрузка TLE из data/tle.txt
   * @returns {Promise<Map<string, {line1, line2, satrec}>>}
   */
  async function loadTle() {
    if (tleCache) return tleCache;

    const url = window.SatContactResolveUrl(TLE_URL);
    const res = await fetch(url);
    if (!res.ok) throw new Error(`TLE: HTTP ${res.status}`);
    const text = await res.text();
    tleCache = parseTle(text);
    if (worker) worker.postMessage({ type: 'INIT_TLE', text });
    return tleCache;
  }

  /**
   * Расчёт позиции и углов для спутника
   * @param {object} tleData - { satrec }
   * @param {object} observer - { latitude, longitude, altitude? } в градусах и метрах
   * @param {Date} date
   * @returns {{ azimuth, elevation, distance, lat, lon } | null}
   */
  function computeSatellite(tleData, observer, date) {
    if (!tleData || !observer || !window.satellite) return null;

    const { satrec } = tleData;
    const positionAndVelocity = window.satellite.propagate(satrec, date);
    if (!positionAndVelocity) return null;

    const positionEci = positionAndVelocity.position;
    const gmst = window.satellite.gstime(date);

    const observerGd = {
      longitude: window.satellite.degreesToRadians(observer.longitude),
      latitude: window.satellite.degreesToRadians(observer.latitude),
      height: (observer.altitude != null ? observer.altitude : 0) / 1000 // км
    };

    const positionEcf = window.satellite.eciToEcf(positionEci, gmst);
    const lookAngles = window.satellite.ecfToLookAngles(observerGd, positionEcf);
    const positionGd = window.satellite.eciToGeodetic(positionEci, gmst);

    return {
      azimuth: window.satellite.radiansToDegrees(lookAngles.azimuth),
      elevation: window.satellite.radiansToDegrees(lookAngles.elevation),
      distance: lookAngles.rangeSat,
      lat: window.satellite.degreesLat(positionGd.latitude),
      lon: window.satellite.degreesLong(positionGd.longitude),
      height: positionGd.height // км, для footprint
    };
  }

  /**
   * Подспутниковая точка: { lat, lon, height } (градусы, км) или null, если расчёт не дал
   * положения (например, спутник сошёл с орбиты). Наблюдатель не нужен.
   */
  function computeSubpoint(tleData, date) {
    if (!tleData || !window.satellite) return null;
    let pv;
    try {
      pv = window.satellite.propagate(tleData.satrec, date);
    } catch (e) {
      return null;
    }
    const p = pv && pv.position;
    if (!p || !isFinite(p.x) || !isFinite(p.y) || !isFinite(p.z)) return null;
    const gd = window.satellite.eciToGeodetic(p, window.satellite.gstime(date));
    const lon = window.satellite.degreesLong(gd.longitude);
    const lat = window.satellite.degreesLat(gd.latitude);
    if (!isFinite(lon) || !isFinite(lat)) return null;
    return { lat: lat, lon: lon, height: gd.height };
  }

  /**
   * Долгота спутника сейчас по TLE, в градусах (восток +, запад −), или null
   */
  function getLongitude(noradId, date) {
    if (!tleCache) return null;
    const sub = computeSubpoint(tleCache.get(String(noradId)), date || new Date());
    return sub ? sub.lon : null;
  }

  /**
   * Подпись долготы: 11.74 → «11.7°», −100.52 → «-100.5°»; нет значения → ''
   */
  function formatLongitude(lon) {
    if (lon == null || !isFinite(lon)) return '';
    let text = lon.toFixed(1);
    if (text === '-0.0') text = '0.0';
    return text + '°';
  }

  /**
   * Спутник на геостационарной или близкой орбите: около одного оборота в сутки.
   * satrec.no — рад/мин; 1 оборот в сутки = 2π / 1440.
   */
  function isGeoLike(noradId) {
    const tleData = tleCache && tleCache.get(String(noradId));
    if (!tleData) return false;
    const revPerDay = tleData.satrec.no * 1440 / (2 * Math.PI);
    return revPerDay > 0.9 && revPerDay < 1.1;
  }

  /**
   * Доплер: как спутник движется относительно места прямо сейчас.
   * factor — множитель: на приёме сейчас частота × factor, передавать сейчас — частота ÷ factor
   * (спутник приближается — слушать выше, передавать ниже).
   * @param {string} noradId
   * @param {object} observer - { latitude, longitude, altitude? } в градусах и метрах
   * @param {Date} [date]
   * @returns {{ elevation: number, rangeRate: number, factor: number } | null} высота над горизонтом (градусы),
   *   скорость изменения расстояния (км/с, сближение — меньше нуля), множитель; null — набора нет или расчёт не дал положения
   */
  function getDoppler(noradId, observer, date) {
    const sat = window.satellite;
    const tleData = tleCache && tleCache.get(String(noradId));
    if (!tleData || !observer || !sat) return null;
    const when = date || new Date();
    let pv;
    try {
      pv = sat.propagate(tleData.satrec, when);
    } catch (e) {
      return null;
    }
    if (!pv || !pv.position || !pv.velocity) return null;
    const gmst = sat.gstime(when);
    const place = {
      longitude: sat.degreesToRadians(observer.longitude),
      latitude: sat.degreesToRadians(observer.latitude),
      height: (observer.altitude != null ? observer.altitude : 0) / 1000 // км
    };
    const positionEcf = sat.eciToEcf(pv.position, gmst);
    // скорость — в осях Земли, но относительно звёзд: вращение Земли dopplerFactor учитывает сама
    const factor = sat.dopplerFactor(sat.geodeticToEcf(place), positionEcf, sat.eciToEcf(pv.velocity, gmst));
    const elevation = sat.radiansToDegrees(sat.ecfToLookAngles(place, positionEcf).elevation);
    if (!isFinite(factor) || !isFinite(elevation)) return null;
    return { elevation: elevation, rangeRate: (1 - factor) * LIGHT_KM_S, factor: factor };
  }

  /**
   * Место спутника на витке — для вытянутых орбит, где от него зависит частота. Виток считается от перигея до
   * перигея, апогей — в его середине.
   * @returns {{ fromPerigee: number, toPerigee: number, toApogee: number, apogeeLon: number } | null} минуты от
   *   прошлого перигея и до следующего; минуты до апогея этого витка (апогей пройден — меньше нуля); долгота
   *   подспутниковой точки в этом апогее. null — набора нет или расчёт не дал положения
   */
  function getOrbitPlace(noradId, date) {
    const sat = window.satellite;
    const tleData = tleCache && tleCache.get(String(noradId));
    if (!tleData || !sat) return null;
    const when = date || new Date();
    let pv;
    try {
      pv = sat.propagate(tleData.satrec, when);
    } catch (e) {
      return null;
    }
    if (!pv || !pv.position || !pv.velocity) return null;
    const p = pv.position;
    const v = pv.velocity;
    const mu = sat.constants.mu;
    const r = Math.sqrt(p.x * p.x + p.y * p.y + p.z * p.z);
    const axis = 1 / (2 / r - (v.x * v.x + v.y * v.y + v.z * v.z) / mu); // большая полуось, км
    // e·cos E и e·sin E: из них — эксцентрическая аномалия E и средняя M (доля витка от перигея)
    const eCosE = 1 - r / axis;
    const eSinE = (p.x * v.x + p.y * v.y + p.z * v.z) / Math.sqrt(mu * axis);
    let mean = Math.atan2(eSinE, eCosE) - eSinE;
    if (mean < 0) mean += 2 * Math.PI;
    const perMin = Math.sqrt(mu / (axis * axis * axis)) * 60; // рад/мин
    const toApogee = (Math.PI - mean) / perMin;
    const apogee = computeSubpoint(tleData, new Date(when.getTime() + toApogee * 60000));
    if (!isFinite(toApogee) || !apogee) return null;
    return {
      fromPerigee: mean / perMin,
      toPerigee: (2 * Math.PI - mean) / perMin,
      toApogee: toApogee,
      apogeeLon: apogee.lon
    };
  }

  /**
   * Возраст набора TLE в сутках (от эпохи набора) или null, если набора нет
   */
  function getTleAgeDays(noradId, nowMs) {
    const tleData = tleCache && tleCache.get(String(noradId));
    if (!tleData || tleData.epochMs == null) return null;
    return ((nowMs != null ? nowMs : Date.now()) - tleData.epochMs) / 86400000;
  }

  /**
   * Подпись возраста набора: «TLE 5 ч», «TLE 3 сут»; набора нет → «TLE нет»
   */
  function formatTleAge(ageDays) {
    if (ageDays == null || !isFinite(ageDays)) return 'TLE нет';
    const days = Math.max(0, ageDays);
    if (days < 2) return 'TLE ' + Math.floor(days * 24) + ' ч';
    return 'TLE ' + Math.floor(days) + ' сут';
  }

  /**
   * Шаг суточной траектории в минутах: сотая доля периода, от 1 до 5 мин. У низких спутников
   * (виток ~1,5 ч) — 1 мин, иначе на приближенной карте значок сходит со своей линии;
   * у геостационаров — 5 мин. Копия — в tle-worker.js.
   */
  function trajectoryStepMin(satrec) {
    const periodMin = (satrec && satrec.no > 0) ? (2 * Math.PI) / satrec.no : 1440;
    return Math.min(5, Math.max(1, Math.round(periodMin / 100)));
  }

  /**
   * Расчёт траектории 24ч в основном потоке (fallback при отсутствии Worker).
   * Разбивает на сегменты при пересечении 180° меридиана (MultiLineString).
   */
  function getTrajectory24hSync(noradId, baseDate) {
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
    if (currentSegment.length > 0) segments.push(currentSegment);
    return segments;
  }

  /**
   * Запрос траекторий в воркере (асинхронно) или fallback в основном потоке
   * @param {string[]} noradIds
   * @returns {Promise<Array<Array<[number,number]>>>} trajectories[i] соответствует noradIds[i]
   */
  function requestTrajectories(noradIds) {
    const ids = noradIds || [];
    const sync = () => ids.map((id) => getTrajectory24hSync(id));
    if (worker) {
      return askWorker({ type: 'CALCULATE_TRAJECTORIES', noradIds: ids }, [], sync);
    }
    return Promise.resolve(sync());
  }

  /**
   * Sync fallback: AR-траектория в az/el для одного спутника (main thread).
   */
  function getArTrajectorySync(noradId, observer, pointsPerSat, elevationCutoff) {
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

  /**
   * Запрос AR-траекторий (az/el) в Worker или sync fallback.
   * @param {string[]} noradIds
   * @param {{ latitude, longitude, altitude }} observer
   * @param {number} [pointsPerSat=120]
   * @returns {Promise<Object<string, Array<{az,el}>>>}
   */
  function requestArTrajectories(noradIds, observer, pointsPerSat) {
    const ids = noradIds || [];
    const pts = pointsPerSat || 120;
    const obs = observer || { latitude: 0, longitude: 0, altitude: 0 };
    const sync = () => {
      const result = {};
      for (let i = 0; i < ids.length; i++) {
        result[ids[i]] = getArTrajectorySync(ids[i], obs, pts, 2);
      }
      return result;
    };
    if (worker) {
      return askWorker({
        type: 'CALCULATE_AR_TRAJECTORIES',
        noradIds: ids,
        observer: obs,
        pointsPerSat: pts,
        elevationCutoff: 2
      }, {}, sync);
    }
    return Promise.resolve(sync());
  }

  /**
   * Форматирование азимута: 145.2° ЮВ. Сторона света — ближайшая из восьми:
   * 0° — С, 45° — СВ, 90° — В, 180° — Ю, 270° — З.
   */
  function formatAzimuth(deg) {
    if (deg == null || isNaN(deg)) return '—';
    const dirs = ['С', 'СВ', 'В', 'ЮВ', 'Ю', 'ЮЗ', 'З', 'СЗ'];
    const norm = ((deg % 360) + 360) % 360;
    const idx = Math.round(norm / 45) % 8;
    return `${deg.toFixed(1)}° ${dirs[idx]}`;
  }

  /**
   * Форматирование элевации: градусы или "За горизонтом"
   */
  function formatElevation(deg) {
    if (deg == null || isNaN(deg)) return '—';
    if (deg < 0) return 'За горизонтом';
    return `${deg.toFixed(1)}°`;
  }

  window.SatContactTle = {
    loadTle,
    parseTle,
    computeSatellite,
    requestTrajectories,
    requestArTrajectories,
    formatAzimuth,
    formatElevation,
    computeSubpoint,
    getLongitude,
    formatLongitude,
    isGeoLike,
    getDoppler,
    getOrbitPlace,
    getTleAgeDays,
    formatTleAge,
    parseCatalogNumber,
    getCache: () => tleCache
  };
})();
