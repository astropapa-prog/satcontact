/**
 * SatContact — Модуль 3: AR-трекер (Оркестратор)
 * Камера, сенсоры: компасный режим (DeviceOrientation + WMM),
 * координаты из SatContactGps, калибровка по Солнцу и Луне, аудио-прицел.
 */
(function () {
  'use strict';

  /* ====== Константы ====== */
  const DEG = Math.PI / 180;
  const RAD = 180 / Math.PI;
  const SLOW_LOOP_MS = 1000;
  const AUDIO_MIN_HZ = 20;
  const AUDIO_MAX_HZ = 900;
  const AUDIO_MAX_OFFSET_DEG = 90;
  // Угол обзора камеры по длинной стороне кадра, пока настоящий неизвестен: середина между камерами
  // с фокусом 24 и 28 мм в пересчёте (71,6° и 63,4°). Фокус в пикселях считает ar-render.js (computeFocalPx).
  const DEFAULT_FOV_LONG_DEG = 67.5;
  const CELESTIAL_ELEVATION_THRESHOLD = 1;
  const CELESTIAL_AVAILABILITY_INTERVAL_MS = 10000;
  const ABSOLUTE_FEED_WAIT_MS = 3000;   // сколько ждать углов от ленты с компасом, прежде чем взять обычную
  const SENSOR_SILENCE_MS = 8000;       // столько без единого события — и человеку говорится, что датчики молчат
  const ORBITS_RETRY_MS = 5000;         // как часто повторять загрузку орбит, пока их нет

  /* ====== DOM ====== */
  let elVideo, elCanvas, elCanvasGL, elBack, elShowAll;
  let elSoundToggle;
  let elTelemetryRow, elTelAz, elTelEl, elTelDist;
  let elFallback, elFallbackBack, elCrosshair, elCalibCrosshair;
  let elCalibPanel;
  let calibTargetButtons = [];      // кнопки целей калибровки в панели (разметка: data-calib-target)
  let elCalibFixBtn, elCalibNoTargets;
  let elCalibSensorStatus, elCalibFeedNote;
  let elRecalibBtn;
  let elArGpsIndicator, elArGpsCoords, elArGpsAge, elArGpsNetBtn;

  /* ====== Состояние ====== */
  let active = false;
  let arSession = 0;                // номер входа в AR: запоздавший ответ прошлого входа новый не трогает
  let orbitsState = 'idle';         // орбиты (TLE) этого входа: 'idle' | 'loading' | 'ready' | 'failed' | 'retrying'
  let orbitsRetryAt = 0;
  let wakeLock = null;              // действующий запрет гасить экран (WakeLockSentinel)
  let wakeLockPending = false;
  let state = 'overview';           // 'overview' | 'focus'
  let focusedNoradId = null;
  let currentNoradIds = [];
  let currentNoradIdToName = {};
  let initialNoradIds = [];
  let initialNoradIdToName = {};
  let showAllActive = false;
  let cameraStream = null;

  /* ====== Сенсоры ====== */
  // feed — какая лента ориентации даёт углы: 'absolute' (с компасом), 'relative' (обычная) или null (углов ещё нет)
  let sensorState = { alpha: 0, beta: 0, gamma: 0, feed: null, timestamp: 0 };
  let sensorReady = false;
  let sensorAccess = 'pending';     // 'pending' — ждём углов; 'denied' — браузер отказал; 'silent' — событий нет
  let relativeAngles = null;        // последние углы обычной ленты, пока углы берутся не из неё
  let relativeAllowedAt = 0;        // с какого момента обычную ленту можно взять вместо ленты с компасом
  let feedTimerId = null;
  let silenceTimerId = null;
  let orientationMatrix = new Float64Array(9); // 3x3 rotation matrix
  const headingMatrix = new Float64Array(9);   // матрица без поправки — только для курса при калибровке
  let calibrationDelta = 0;         // azimuth correction in degrees
  let magneticDeclination = 0;

  /* ====== Калибровочная машина состояний ====== */
  let calibState = 'calibrating';  // 'calibrating' | 'rendering'
  let selectedCalibTarget = null;  // ключ CALIB_TARGETS: 'sun' | 'moon'
  let celestialAvailTimerId = null;

  /* ====== Аудио ====== */
  let audioCtx = null;
  let oscillator = null;
  let gainNode = null;
  let soundEnabled = false;

  /* ====== Циклы ====== */
  let slowLoopId = null;
  let rafId = null;
  let renderingStarted = false;

  /* ====== Данные ====== */
  let visibleSatellites = [];       // [{ noradId, azimuth, elevation, distance, height }]
  let allTrajectories = {};         // noradId → [{ az, el }] from Worker
  let prevPositions = {};           // noradId → { az, el, time }
  let currentPositions = {};        // noradId → { az, el, time }
  let tickPositions = {};           // noradId → { azimuth, elevation, distance } последнего такта, и под горизонтом
  let trajectoryTimerId = null;     // ~1.3s Worker request timer
  const TRAJECTORY_INTERVAL_MS = 1300;

  let arNetBtnFeedbackTimerId = null;

  /* ==========================================================================
     WMM-2025 (упрощённая модель, сферические гармоники до степени 5)
     Коэффициенты IGRF-13/WMM-2025 (g,h) в нТ; достаточно для ~0.5° точности
     ========================================================================== */
  const WMM_COEFFS = [
    //  n, m,     gnm,     hnm
    [1, 0, -29352.0,      0.0],
    [1, 1,  -1453.0,   4653.0],
    [2, 0,  -2500.0,      0.0],
    [2, 1,   2997.0,  -2992.0],
    [2, 2,   1592.0,   -560.0],
    [3, 0,   1382.0,      0.0],
    [3, 1,  -2381.0,    -82.0],
    [3, 2,   1236.0,    241.0],
    [3, 3,    525.0,   -543.0],
    [4, 0,    903.0,      0.0],
    [4, 1,    809.0,    282.0],
    [4, 2,     86.0,   -158.0],
    [4, 3,   -310.0,    199.0],
    [4, 4,     48.0,   -350.0],
    [5, 0,   -235.0,      0.0],
    [5, 1,    363.0,     47.0],
    [5, 2,    187.0,    208.0],
    [5, 3,   -141.0,   -121.0],
    [5, 4,    -78.0,    -37.0],
    [5, 5,     53.0,     46.0]
  ];

  function getMagneticDeclination(latDeg, lonDeg, altKm) {
    const R = 6371.2;
    const r = R + (altKm || 0);
    const ratio = R / r;
    const theta = (90 - latDeg) * DEG;
    const phi = lonDeg * DEG;
    const ct = Math.cos(theta);
    const st = Math.sin(theta);

    let Br = 0, Bt = 0, Bp = 0;

    for (let i = 0; i < WMM_COEFFS.length; i++) {
      const [n, m, gnm, hnm] = WMM_COEFFS[i];
      const rn = Math.pow(ratio, n + 2);
      const Pnm = assocLegendre(n, m, ct, st);
      const dPnm = dAssocLegendre(n, m, ct, st);
      const cosmph = Math.cos(m * phi);
      const sinmph = Math.sin(m * phi);
      const gcos_hsin = gnm * cosmph + hnm * sinmph;
      const gsin_hcos = -gnm * sinmph + hnm * cosmph;

      Br += (n + 1) * rn * gcos_hsin * Pnm;
      Bt += -rn * gcos_hsin * dPnm;
      if (st > 1e-10) {
        Bp += -rn * m * gsin_hcos * Pnm / st;
      }
    }

    const Bx = -Bt;
    const By = Bp;
    return Math.atan2(By, Bx) * RAD;
  }

  function assocLegendre(n, m, ct, st) {
    // Schmidt quasi-normalized associated Legendre polynomials
    var Smm = 1;
    for (var i = 1; i <= m; i++) Smm *= st * (i === 1 ? 1 : Math.sqrt((2 * i - 1) / (2 * i)));
    if (n === m) return Smm;
    var prev = Smm;
    var curr = ct * Math.sqrt(2 * m + 1) * Smm;
    if (n === m + 1) return curr;
    for (var l = m + 2; l <= n; l++) {
      var fn = Math.sqrt(l * l - m * m);
      var next = ((2 * l - 1) * ct * curr - Math.sqrt((l - 1) * (l - 1) - m * m) * prev) / fn;
      prev = curr;
      curr = next;
    }
    return curr;
  }

  function dAssocLegendre(n, m, ct, st) {
    if (st < 1e-10) return 0;
    var Snm = assocLegendre(n, m, ct, st);
    if (n === m) return n * ct * Snm / st;
    var Sn1m = assocLegendre(n - 1, m, ct, st);
    return (n * ct * Snm - Math.sqrt(n * n - m * m) * Sn1m) / st;
  }

  /* ==========================================================================
     Астрономические формулы: Солнце и Луна → AZ/EL
     ========================================================================== */
  function julianDate(date) {
    return date.getTime() / 86400000 + 2440587.5;
  }

  function julianCenturies(date) {
    return (julianDate(date) - 2451545.0) / 36525.0;
  }

  function localSiderealTime(date, lonDeg) {
    const T = julianCenturies(date);
    let gmst = 280.46061837 + 360.98564736629 * (julianDate(date) - 2451545.0) +
               0.000387933 * T * T;
    gmst = ((gmst % 360) + 360) % 360;
    return ((gmst + lonDeg) % 360 + 360) % 360;
  }

  function raDecToAzEl(raDeg, decDeg, observer, date) {
    const lst = localSiderealTime(date, observer.longitude);
    const ha = ((lst - raDeg) % 360 + 360) % 360;
    const haR = ha * DEG;
    const decR = decDeg * DEG;
    const latR = observer.latitude * DEG;

    const sinAlt = Math.sin(decR) * Math.sin(latR) + Math.cos(decR) * Math.cos(latR) * Math.cos(haR);
    const alt = Math.asin(sinAlt);

    const cosA = (Math.sin(decR) - sinAlt * Math.sin(latR)) / (Math.cos(alt) * Math.cos(latR));
    let az = Math.acos(Math.max(-1, Math.min(1, cosA))) * RAD;
    if (Math.sin(haR) > 0) az = 360 - az;

    return { azimuth: az, elevation: alt * RAD };
  }

  function getSunAzEl(observer, date) {
    const T = julianCenturies(date);
    const L0 = (280.46646 + 36000.76983 * T) % 360;
    const M = (357.52911 + 35999.05029 * T) % 360;
    const Mr = M * DEG;
    const C = (1.914602 - 0.004817 * T) * Math.sin(Mr) +
              0.019993 * Math.sin(2 * Mr) + 0.000289 * Math.sin(3 * Mr);
    const sunLon = (L0 + C) % 360;
    const omega = (125.04 - 1934.136 * T) % 360;
    const lambda = sunLon - 0.00569 - 0.00478 * Math.sin(omega * DEG);
    const epsilon = 23.439291 - 0.013004 * T;
    const lambdaR = lambda * DEG;
    const epsR = epsilon * DEG;
    const ra = Math.atan2(Math.cos(epsR) * Math.sin(lambdaR), Math.cos(lambdaR)) * RAD;
    const dec = Math.asin(Math.sin(epsR) * Math.sin(lambdaR)) * RAD;
    return raDecToAzEl(((ra % 360) + 360) % 360, dec, observer, date);
  }

  function getMoonAzEl(observer, date) {
    const T = julianCenturies(date);
    const L = (218.3165 + 481267.8813 * T) % 360;
    const M = (357.5291 + 35999.0503 * T) % 360;
    const Mm = (134.9634 + 477198.8676 * T) % 360;
    const D = (297.8502 + 445267.1115 * T) % 360;
    const F = (93.2720 + 483202.0175 * T) % 360;

    const Mr = M * DEG, Mmr = Mm * DEG, Dr = D * DEG, Fr = F * DEG;

    const lon = L + 6.289 * Math.sin(Mmr)
                  + 1.274 * Math.sin(2 * Dr - Mmr)
                  + 0.658 * Math.sin(2 * Dr)
                  + 0.214 * Math.sin(2 * Mmr)
                  - 0.186 * Math.sin(Mr)
                  - 0.114 * Math.sin(2 * Fr);

    const lat = 5.128 * Math.sin(Fr)
                + 0.281 * Math.sin(Mmr + Fr)
                + 0.278 * Math.sin(Mmr - Fr);

    const lonR = lon * DEG;
    const latR = lat * DEG;
    const epsilon = (23.439291 - 0.013004 * T) * DEG;

    const ra = Math.atan2(
      Math.sin(lonR) * Math.cos(epsilon) - Math.tan(latR) * Math.sin(epsilon),
      Math.cos(lonR)
    ) * RAD;
    const dec = Math.asin(
      Math.sin(latR) * Math.cos(epsilon) + Math.cos(latR) * Math.sin(epsilon) * Math.sin(lonR)
    ) * RAD;

    return raDecToAzEl(((ra % 360) + 360) % 360, dec, observer, date);
  }

  /* ==========================================================================
     Цели калибровки — то, на что наводят прицел: azEl(observer, date) → { azimuth, elevation }.
     Кнопка цели в панели калибровки несёт её ключ в data-calib-target.
     ========================================================================== */
  const CALIB_TARGETS = {
    sun: { azEl: getSunAzEl },
    moon: { azEl: getMoonAzEl }
  };

  /* ==========================================================================
     Матрица ориентации: R^T (world→device), row-major, ZXY Euler
     ========================================================================== */
  function computeOrientationMatrix(alpha, beta, gamma, out) {
    const a = alpha * DEG;
    const b = beta * DEG;
    const g = gamma * DEG;
    const ca = Math.cos(a), sa = Math.sin(a);
    const cb = Math.cos(b), sb = Math.sin(b);
    const cg = Math.cos(g), sg = Math.sin(g);
    const m = out || orientationMatrix; // куда писать; без out — в матрицу кадра
    // R = Rz(α)·Rx(β)·Ry(γ) — device→world (ZXY Euler).
    // Хранится R^T (world→device) row-major: Row_i · v_world = (R^T · v)[i].
    // Проекция, шейдер и aiming используют m[row]·v напрямую.
    m[0] =  ca * cg - sa * sb * sg;
    m[1] =  sa * cg + ca * sb * sg;
    m[2] = -cb * sg;
    m[3] = -sa * cb;
    m[4] =  ca * cb;
    m[5] =  sb;
    m[6] =  ca * sg + sa * sb * cg;
    m[7] =  sa * sg - ca * sb * cg;
    m[8] =  cb * cg;
  }

  function refreshOrientationMatrix() {
    var alpha = sensorState.alpha - calibrationDelta - magneticDeclination;
    computeOrientationMatrix(alpha, sensorState.beta, sensorState.gamma);
  }

  /**
   * Азимут оси камеры в мире, градусы 0…360 (0 — север, 90 — восток).
   * Ось камеры в мире = R·(0, 0, −1) = −(m6, m7, m8): так же её берёт звуковой прицел в ar-render.js.
   */
  function cameraAxisAzimuth(m) {
    return (Math.atan2(-m[6], -m[7]) * RAD + 360) % 360;
  }

  /* ==========================================================================
     Камера
     ========================================================================== */
  function checkArCapabilities() {
    const hasCamera = !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
    const hasOrientation = ('DeviceOrientationEvent' in window) || ('DeviceMotionEvent' in window);
    const isMobile = /Mobi|Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
    return hasCamera && hasOrientation && isMobile;
  }

  async function startCamera(session) {
    try {
      var stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment', width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false
      });
      if (session !== arSession || !active) {
        // из AR вышли, пока браузер спрашивал о камере: поток этому входу уже не нужен
        stream.getTracks().forEach(function (t) { t.stop(); });
        return;
      }
      cameraStream = stream;
      elVideo.srcObject = cameraStream;
      await elVideo.play();
    } catch (e) {
      if (session !== arSession || !active) return;
      console.error('ar.js: camera error', e);
      showFallback();
    }
    if (session === arSession && active && calibState === 'calibrating') updateCalibButtons();
  }

  function stopCamera() {
    if (cameraStream) {
      cameraStream.getTracks().forEach(function (t) { t.stop(); });
      cameraStream = null;
    }
    if (elVideo) elVideo.srcObject = null;
  }

  /* ==========================================================================
     Сенсоры: две ленты DeviceOrientation.
     Лента с компасом (deviceorientationabsolute) отсчитывает курс от магнитного севера. Обычная лента
     (deviceorientation) идёт без компаса, её ноль курса случаен — калибровка по телу этот ноль убирает.
     Углы берутся из ленты с компасом; не дала углов за ABSOLUTE_FEED_WAIT_MS — из обычной.
     Какая лента работает, записано в sensorState.feed.
     ========================================================================== */
  function applyOrientation(alpha, beta, gamma) {
    sensorState.alpha = alpha;
    sensorState.beta = beta || 0;
    sensorState.gamma = gamma || 0;
    sensorState.timestamp = Date.now();
    refreshOrientationMatrix();

    if (!sensorReady) {
      sensorReady = true;
      if (calibState === 'calibrating') updateCalibButtons();
    }
  }

  function onOrientationAbsolute(evt) {
    if (evt.alpha == null) return;
    if (sensorState.feed !== 'absolute') {
      // У лент разный ноль курса: после «Зафиксировать» лента не меняется до новой калибровки.
      if (sensorState.feed === 'relative' && calibState === 'rendering') return;
      sensorState.feed = 'absolute';
      if (sensorReady && calibState === 'calibrating') updateCalibButtons();
    }
    applyOrientation(evt.alpha, evt.beta, evt.gamma);
  }

  function onOrientationRelative(evt) {
    if (evt.alpha == null) return;
    if (!relativeAngles) relativeAngles = { alpha: 0, beta: 0, gamma: 0 };
    relativeAngles.alpha = evt.alpha;
    relativeAngles.beta = evt.beta || 0;
    relativeAngles.gamma = evt.gamma || 0;
    if (sensorState.feed === 'relative') applyOrientation(evt.alpha, evt.beta, evt.gamma);
    else if (sensorState.feed === null) adoptRelativeFeed();
  }

  /** Взять обычную ленту, если лента с компасом углов так и не дала, а обычная — дала. */
  function adoptRelativeFeed() {
    if (sensorState.feed !== null || !relativeAngles || Date.now() < relativeAllowedAt) return;
    sensorState.feed = 'relative';
    applyOrientation(relativeAngles.alpha, relativeAngles.beta, relativeAngles.gamma);
  }

  /** Ответ браузера о доступе к ленте ориентации: 'granted', 'denied', 'prompt' или 'error' (сам вызов не удался). */
  function askOrientationPermission(absolute) {
    try {
      return Promise.resolve(window.DeviceOrientationEvent.requestPermission(absolute)).catch(function (e) {
        console.warn('ar.js: orientation permission error', e);
        return 'error';
      });
    } catch (e) {
      console.warn('ar.js: orientation permission error', e);
      return Promise.resolve('error');
    }
  }

  /**
   * Подписка на датчики. Зовётся прямо из нажатия «НАВЕСТИСЬ»: разрешение браузер даёт только по жесту.
   * requestPermission есть в Safari и в Chrome на Android; для ленты с компасом её зовут с аргументом true.
   */
  async function startSensors(session) {
    sensorAccess = 'pending';
    var absoluteAllowed = true;
    var DOE = window.DeviceOrientationEvent;
    if (DOE && typeof DOE.requestPermission === 'function') {
      var answer = await askOrientationPermission(true);
      if (answer !== 'granted' && answer !== 'error') {
        // ленту с компасом не дали — просим обычную
        absoluteAllowed = false;
        answer = await askOrientationPermission(false);
      }
      if (session !== arSession || !active) return;
      if (answer !== 'granted' && answer !== 'error') {
        console.warn('ar.js: orientation permission denied');
        sensorAccess = 'denied';
        if (calibState === 'calibrating') updateCalibButtons();
        return;
      }
    }

    if (absoluteAllowed && 'ondeviceorientationabsolute' in window) {
      window.addEventListener('deviceorientationabsolute', onOrientationAbsolute);
      relativeAllowedAt = Date.now() + ABSOLUTE_FEED_WAIT_MS;
      feedTimerId = setTimeout(function () {
        feedTimerId = null;
        relativeAllowedAt = 0;
        adoptRelativeFeed();
      }, ABSOLUTE_FEED_WAIT_MS);
    } else {
      relativeAllowedAt = 0;        // ленты с компасом нет: обычная берётся с первого же события
    }
    window.addEventListener('deviceorientation', onOrientationRelative);

    silenceTimerId = setTimeout(function () {
      silenceTimerId = null;
      if (sensorReady) return;
      sensorAccess = 'silent';
      if (calibState === 'calibrating') updateCalibButtons();
    }, SENSOR_SILENCE_MS);
  }

  function stopSensors() {
    window.removeEventListener('deviceorientationabsolute', onOrientationAbsolute);
    window.removeEventListener('deviceorientation', onOrientationRelative);
    if (feedTimerId) { clearTimeout(feedTimerId); feedTimerId = null; }
    if (silenceTimerId) { clearTimeout(silenceTimerId); silenceTimerId = null; }
    relativeAngles = null;
  }

  /* ==========================================================================
     Экран не гаснет, пока открыт AR (Screen Wake Lock). Когда страница уходит с экрана, браузер снимает
     запрет сам — при возврате он берётся заново. Где такого запрета нет, AR работает без него.
     ========================================================================== */
  function requestWakeLock() {
    if (!active || wakeLock || wakeLockPending) return;
    if (!navigator.wakeLock || typeof navigator.wakeLock.request !== 'function') return;
    if (document.visibilityState !== 'visible') return;
    var request;
    try {
      request = navigator.wakeLock.request('screen');
    } catch (e) {
      console.warn('ar.js: wake lock unavailable', e);
      return;
    }
    wakeLockPending = true;
    var session = arSession;
    Promise.resolve(request).then(function (sentinel) {
      wakeLockPending = false;
      if (!active) {
        // из AR уже вышли: запрет не нужен
        Promise.resolve().then(function () { return sentinel.release(); }).catch(function () {});
        return;
      }
      wakeLock = sentinel;
      sentinel.addEventListener('release', function () {
        if (wakeLock === sentinel) wakeLock = null;
      });
    }, function (e) {
      wakeLockPending = false;
      console.warn('ar.js: wake lock unavailable', e);
      // отказ пришёл на запрос прошлого входа, а AR открыт заново: этот вход просит сам
      if (active && session !== arSession) requestWakeLock();
    });
  }

  function releaseWakeLock() {
    var sentinel = wakeLock;
    wakeLock = null;
    if (sentinel) Promise.resolve().then(function () { return sentinel.release(); }).catch(function () {});
  }

  function onPageVisibilityChange() {
    if (!active || document.visibilityState !== 'visible') return;
    if (wakeLock && wakeLock.released) wakeLock = null;   // запрет снят браузером, пока страницы не было на экране
    requestWakeLock();
  }

  /* ==========================================================================
     Орбиты (TLE): без них показывать нечего. Не загрузились — человеку об этом сказано,
     а загрузка повторяется, пока AR открыт (slowLoop).
     ========================================================================== */
  function loadOrbits(session) {
    if (orbitsState !== 'idle' && orbitsState !== 'failed') return Promise.resolve();
    // 'retrying' — повтор после неудачи: сообщение человеку остаётся, пока орбиты не загрузятся
    orbitsState = (orbitsState === 'failed') ? 'retrying' : 'loading';
    return Promise.resolve()
      .then(function () { return window.SatContactTle.loadTle(); })
      .then(function () {
        if (session === arSession) orbitsState = 'ready';
      }, function (e) {
        if (session !== arSession) return;
        console.warn('ar.js: TLE load error', e);
        orbitsState = 'failed';
        orbitsRetryAt = Date.now() + ORBITS_RETRY_MS;
      })
      .then(function () {
        if (session === arSession && active && calibState === 'calibrating') updateCalibButtons();
      });
  }

  /* ==========================================================================
     Аудио-прицел (Web Audio API)
     ========================================================================== */
  function initAudio() {
    try {
      audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      oscillator = audioCtx.createOscillator();
      gainNode = audioCtx.createGain();
      oscillator.type = 'sine';
      oscillator.frequency.value = AUDIO_MIN_HZ;
      gainNode.gain.value = 0;
      oscillator.connect(gainNode);
      gainNode.connect(audioCtx.destination);
      oscillator.start();
    } catch (e) {
      console.warn('ar.js: Web Audio API unavailable', e);
    }
  }

  function updateAudioPitch(angularOffsetDeg) {
    if (!oscillator || !gainNode || !audioCtx) return;
    var t = Math.min(Math.abs(angularOffsetDeg) / AUDIO_MAX_OFFSET_DEG, 1);
    var freq = AUDIO_MIN_HZ + t * (AUDIO_MAX_HZ - AUDIO_MIN_HZ);
    var vol = (state === 'focus' && soundEnabled) ? 0.15 : 0;
    oscillator.frequency.setTargetAtTime(freq, audioCtx.currentTime, 0.05);
    gainNode.gain.setTargetAtTime(vol, audioCtx.currentTime, 0.05);
  }

  function destroyAudio() {
    try {
      if (oscillator) { oscillator.stop(); oscillator.disconnect(); }
      if (gainNode) gainNode.disconnect();
      if (audioCtx) audioCtx.close();
    } catch (_) {}
    audioCtx = null;
    oscillator = null;
    gainNode = null;
  }

  /* ==========================================================================
     GPS-сервис: чтение координат из кеша
     ========================================================================== */
  function getGpsCoords() {
    return window.SatContactGps ? window.SatContactGps.getCoords() : null;
  }

  /* ==========================================================================
     Калибровочная машина состояний: переходы
     ========================================================================== */
  /** Что мешает калибровке — текст для человека: что случилось и что сделать. Пустая строка — всё готово. */
  function calibBlockReason() {
    if (orbitsState === 'failed' || orbitsState === 'retrying') {
      return 'Нет данных об орбитах — нужна сеть. Подключитесь к интернету: данные загрузятся сами.';
    }
    if (!getGpsCoords()) return 'Нет координат — обновите по сети или введите вручную в Модуле 2';
    if (!sensorReady) {
      if (sensorAccess === 'denied') {
        return 'Нет доступа к датчикам движения. Разрешите их сайту в настройках браузера и откройте AR заново.';
      }
      if (sensorAccess === 'silent') {
        return 'Датчики движения не отвечают. Проверьте, что они разрешены сайту в настройках браузера; ' +
          'если в телефоне их нет, AR работать не будет.';
      }
      return 'Ожидание сенсоров…';
    }
    if (!cameraStream) return 'Ожидание камеры…';
    // орбиты ещё грузятся: без них после «Зафиксировать» показывать нечего — ждём, пока загрузятся или не загрузятся
    if (orbitsState === 'loading') return 'Загрузка данных об орбитах…';
    return '';
  }

  function isReadyToCalibrate() {
    return calibBlockReason() === '';
  }

  function updateCalibButtons() {
    var reason = calibBlockReason();
    if (elCalibFixBtn) elCalibFixBtn.disabled = reason !== '' || !selectedCalibTarget;
    if (elCalibSensorStatus) {
      elCalibSensorStatus.textContent = reason;
      elCalibSensorStatus.hidden = reason === '';
    }
    // Работает обычная лента (без компаса) — об этом сказано отдельной строкой: калибровать можно.
    if (elCalibFeedNote) elCalibFeedNote.hidden = !(sensorReady && sensorState.feed === 'relative');
    var coords = getGpsCoords();
    if (coords) updateCalibTargetsAvailability();
  }

  function showCalibPanel(visible) {
    if (elCalibPanel) elCalibPanel.hidden = !visible;
    if (elRecalibBtn) elRecalibBtn.hidden = visible;
  }

  function clearCelestialAvailTimer() {
    if (celestialAvailTimerId) { clearInterval(celestialAvailTimerId); celestialAvailTimerId = null; }
  }

  /**
   * Цели калибровки сейчас: [{ id, azimuth, elevation, available }] — где цель на небе и можно ли по ней
   * калибровать (выше порога над горизонтом). Без координат — пустой список.
   */
  function getCalibTargetStates() {
    var coords = getGpsCoords();
    if (!coords) return [];
    var obs = { latitude: coords.latitude, longitude: coords.longitude };
    var now = new Date();
    return Object.keys(CALIB_TARGETS).map(function (id) {
      var pos = CALIB_TARGETS[id].azEl(obs, now);
      return {
        id: id,
        azimuth: pos.azimuth,
        elevation: pos.elevation,
        available: pos.elevation > CELESTIAL_ELEVATION_THRESHOLD
      };
    });
  }

  function updateCalibTargetsAvailability() {
    var states = getCalibTargetStates();
    if (!states.length) return;
    var available = {};
    var anyAvailable = false;
    states.forEach(function (s) {
      available[s.id] = s.available;
      if (s.available) anyAvailable = true;
    });

    calibTargetButtons.forEach(function (btn) {
      btn.disabled = !available[btn.dataset.calibTarget];
    });
    if (selectedCalibTarget && !available[selectedCalibTarget]) selectedCalibTarget = null;
    syncTargetSelection();
    updateCalibCrosshair();

    if (elCalibNoTargets) elCalibNoTargets.hidden = anyAvailable;
    updateFixButton();
  }

  function syncTargetSelection() {
    calibTargetButtons.forEach(function (btn) {
      btn.classList.toggle('selected', btn.dataset.calibTarget === selectedCalibTarget);
    });
  }

  function onSelectCalibTarget(evt) {
    var btn = evt.currentTarget;
    if (!btn || btn.disabled) return;
    var id = btn.dataset.calibTarget;
    selectedCalibTarget = (selectedCalibTarget === id) ? null : id;
    syncTargetSelection();
    updateFixButton();
    updateCalibCrosshair();
  }

  function updateFixButton() {
    if (!elCalibFixBtn) return;
    elCalibFixBtn.disabled = !selectedCalibTarget || !isReadyToCalibrate();
  }

  function updateCalibCrosshair() {
    if (!elCalibCrosshair) return;
    if (calibState !== 'calibrating' || !selectedCalibTarget) {
      elCalibCrosshair.classList.remove('visible');
      return;
    }
    elCalibCrosshair.className =
      'ar-view__calib-crosshair visible ar-view__calib-crosshair--' + selectedCalibTarget;
  }

  function onFixCalibration() {
    if (!isReadyToCalibrate() || !selectedCalibTarget) return;
    var coords = getGpsCoords();
    if (!coords) return;
    var target = CALIB_TARGETS[selectedCalibTarget];
    if (!target) return;
    if (navigator.vibrate) navigator.vibrate(50);
    var obs = { latitude: coords.latitude, longitude: coords.longitude };
    var truePos = target.azEl(obs, new Date());
    if (!truePos) return;

    // Курс камеры — азимут её оси в мире по полной матрице, а не по одному углу alpha: alpha меняется
    // и от наклона телефона вбок. Матрица для курса собирается заново из нынешних углов датчика с нулевой
    // поправкой: хранимая могла остаться от прошлой калибровки («Калиб.» обнуляет поправку, а матрица
    // до нового события датчика — прежняя). Склонение входит в курс и в матрицу кадра одинаково и сокращается.
    computeOrientationMatrix(sensorState.alpha - magneticDeclination, sensorState.beta, sensorState.gamma, headingMatrix);
    var sensorAz = cameraAxisAzimuth(headingMatrix);
    calibrationDelta = truePos.azimuth - sensorAz;
    if (calibrationDelta > 180) calibrationDelta -= 360;
    if (calibrationDelta < -180) calibrationDelta += 360;

    refreshOrientationMatrix();
    clearCelestialAvailTimer();
    enterRendering();
  }

  function enterRendering() {
    calibState = 'rendering';
    showCalibPanel(false);
    updateCalibCrosshair();

    if (!renderingStarted) {
      startRendering();
    } else {
      startTrajectoryTimer();
      lastRenderTime = 0;
      rafId = requestAnimationFrame(renderLoop);
    }

    if (focusedNoradId) {
      setFocus(focusedNoradId);
      soundEnabled = true;
    } else if (currentNoradIds.length === 1) {
      setFocus(currentNoradIds[0]);
      soundEnabled = true;
    }

    slowLoop();
  }

  function triggerRecalibration() {
    if (rafId) { cancelAnimationFrame(rafId); rafId = null; }
    stopTrajectoryTimer();
    if (gainNode && audioCtx) {
      gainNode.gain.setTargetAtTime(0, audioCtx.currentTime, 0.05);
    }

    var renderer = window.SatContactArRender;
    if (renderer && renderer.clear) renderer.clear();
    if (elCrosshair) elCrosshair.classList.remove('visible');

    calibrationDelta = 0;
    calibState = 'calibrating';
    selectedCalibTarget = null;
    updateCalibCrosshair();
    showCalibPanel(true);
    updateCalibTargetsAvailability();
    updateCalibButtons();
    clearCelestialAvailTimer();
    celestialAvailTimerId = setInterval(updateCalibTargetsAvailability, CELESTIAL_AVAILABILITY_INTERVAL_MS);
  }

  /* ==========================================================================
     Машина состояний
     ========================================================================== */
  function setFocus(noradId) {
    if (noradId) {
      state = 'focus';
      focusedNoradId = noradId;
    } else {
      state = 'overview';
      focusedNoradId = null;
    }
    if (elCrosshair) elCrosshair.classList.toggle('visible', state === 'focus');
    updateHud();                    // строка АЗ/ЭЛ — сразу для нового фокуса, по последнему такту
    document.dispatchEvent(new CustomEvent('satcontact:ar-focus', {
      detail: { focusedIds: noradId ? [noradId] : [] }
    }));
  }

  function onCanvasClick(evt) {
    if (!active) return;
    var rect = elCanvas.getBoundingClientRect();
    var x = evt.clientX - rect.left;
    var y = evt.clientY - rect.top;
    var renderer = window.SatContactArRender;

    if (state === 'overview') {
      var hitId = renderer ? renderer.hitTest(x, y) : null;
      if (hitId) {
        setFocus(hitId);
      }
    } else {
      var hitFocused = renderer ? renderer.hitTest(x, y) : null;
      if (!hitFocused) {
        setFocus(null);
      }
    }
  }

  /* ==========================================================================
     Медленный цикл (1 Hz): пересчёт позиций спутников (ТАКТ 2)
     ========================================================================== */
  function slowLoop() {
    if (!active) return;

    updateArGpsStatusRow();

    // орбиты не загрузились — пробуем снова: сеть могла появиться
    if (orbitsState === 'failed' && Date.now() >= orbitsRetryAt) loadOrbits(arSession);

    if (calibState === 'calibrating') {
      updateCalibButtons();
    }

    recomputePositions();
    // Строка АЗ/ЭЛ — после пересчёта: в ней положение из этого же такта
    updateHud();
  }

  /** Такт положений: где сейчас каждый спутник набора; кто над горизонтом — идёт в кадр (visibleSatellites). */
  function recomputePositions() {
    var coords = getGpsCoords();
    if (!coords) return;

    var tleCache = window.SatContactTle ? window.SatContactTle.getCache() : null;
    if (!tleCache) return;

    var now = new Date();
    var nowMs = now.getTime();
    var observer = {
      latitude: coords.latitude,
      longitude: coords.longitude,
      altitude: coords.altitude || 0
    };

    var newVisible = [];
    var newTick = {};
    for (var i = 0; i < currentNoradIds.length; i++) {
      var nid = currentNoradIds[i];
      var tleData = tleCache.get(nid);
      if (!tleData) continue;
      var pos = window.SatContactTle.computeSatellite(tleData, observer, now);
      if (!pos) continue;
      newTick[nid] = { azimuth: pos.azimuth, elevation: pos.elevation, distance: pos.distance };
      if (pos.elevation > 0) {
        newVisible.push({
          noradId: nid,
          name: currentNoradIdToName[nid] || nid,
          lonText: window.SatContactTle.formatLongitude(pos.lon),
          ageText: window.SatContactTle.formatTleAge(window.SatContactTle.getTleAgeDays(nid, nowMs)),
          azimuth: pos.azimuth,
          elevation: pos.elevation,
          distance: pos.distance,
          height: pos.height
        });

        if (currentPositions[nid]) {
          prevPositions[nid] = currentPositions[nid];
        }
        currentPositions[nid] = { az: pos.azimuth, el: pos.elevation, time: nowMs };
      }
    }
    visibleSatellites = newVisible;
    tickPositions = newTick;
  }

  /* ==========================================================================
     Worker trajectory requests (ТАКТ 3, ~1.3s)
     ========================================================================== */
  function requestWorkerTrajectories() {
    var coords = getGpsCoords();
    if (!active || !coords) return;
    if (!window.SatContactTle || !window.SatContactTle.requestArTrajectories) return;

    var observer = {
      latitude: coords.latitude,
      longitude: coords.longitude,
      altitude: coords.altitude || 0
    };

    window.SatContactTle.requestArTrajectories(currentNoradIds, observer, 120)
      .then(function (trajectories) {
        if (!active) return;
        allTrajectories = trajectories || {};
        var renderer = window.SatContactArRender;
        if (renderer && renderer.updateTrajectories) {
          renderer.updateTrajectories(allTrajectories);
        }
      })
      .catch(function (err) {
        console.warn('ar.js: Worker trajectory error', err);
      });
  }

  function startTrajectoryTimer() {
    if (trajectoryTimerId) return;
    requestWorkerTrajectories();
    trajectoryTimerId = setInterval(requestWorkerTrajectories, TRAJECTORY_INTERVAL_MS);
  }

  function stopTrajectoryTimer() {
    if (trajectoryTimerId) {
      clearInterval(trajectoryTimerId);
      trajectoryTimerId = null;
    }
  }

  /* ==========================================================================
     Быстрый цикл (RAF, target ~30 FPS): рендеринг (ТАКТ 1)
     ========================================================================== */
  var lastRenderTime = 0;
  var RENDER_INTERVAL_MS = 33; // ~30 FPS

  function interpolateSatellites() {
    var now = Date.now();
    var interpolated = [];
    for (var i = 0; i < visibleSatellites.length; i++) {
      var sat = visibleSatellites[i];
      var curr = currentPositions[sat.noradId];
      var prev = prevPositions[sat.noradId];
      if (curr && prev) {
        var fraction = Math.min((now - curr.time) / 1000, 1);
        var dAz = curr.az - prev.az;
        if (dAz > 180) dAz -= 360;
        if (dAz < -180) dAz += 360;
        interpolated.push({
          noradId: sat.noradId,
          name: sat.name,
          lonText: sat.lonText,
          ageText: sat.ageText,
          azimuth: prev.az + dAz * fraction,
          elevation: prev.el + (curr.el - prev.el) * fraction,
          distance: sat.distance,
          height: sat.height
        });
      } else {
        interpolated.push(sat);
      }
    }
    return interpolated;
  }

  function renderLoop() {
    if (!active || calibState !== 'rendering') return;
    rafId = requestAnimationFrame(renderLoop);

    var now = Date.now();
    if (now - lastRenderTime < RENDER_INTERVAL_MS) return;
    lastRenderTime = now;

    var renderer = window.SatContactArRender;
    var interpSats = interpolateSatellites();

    if (renderer) {
      renderer.draw({
        satellites: interpSats,
        allTrajectories: allTrajectories,
        orientationMatrix: orientationMatrix,
        mode: state,
        focusedId: focusedNoradId,
        // камера: угол обзора по длинной стороне кадра и размер кадра потока сейчас (0 — ещё неизвестен)
        fovLongDeg: DEFAULT_FOV_LONG_DEG,
        streamWidth: elVideo ? elVideo.videoWidth : 0,
        streamHeight: elVideo ? elVideo.videoHeight : 0,
        // набор AR: по месту спутника в нём выбирается цвет — один у метки и у линии
        noradIds: currentNoradIds
      });
    }

    if (state === 'focus' && focusedNoradId) {
      var focSat = null;
      for (var i = 0; i < interpSats.length; i++) {
        if (interpSats[i].noradId === focusedNoradId) {
          focSat = interpSats[i]; break;
        }
      }
      if (focSat) {
        var angOffset = AUDIO_MAX_OFFSET_DEG;
        if (renderer && renderer.computeAimingAngularErrorDeg) {
          var computed = renderer.computeAimingAngularErrorDeg(
            focSat.azimuth,
            focSat.elevation,
            orientationMatrix
          );
          if (computed != null) angOffset = computed;
        }
        updateAudioPitch(angOffset);
      }
    } else {
      updateAudioPitch(AUDIO_MAX_OFFSET_DEG);
    }
  }

  /* ==========================================================================
     GPS Status Row (AR HUD)
     ========================================================================== */
  function formatCacheAge(ageMs) {
    if (!Number.isFinite(ageMs) || ageMs < 60000) return '';
    if (ageMs < 3600000) {
      var m = Math.floor(ageMs / 60000);
      var s = Math.floor((ageMs % 60000) / 1000);
      return '(кеш ' + m + ':' + String(s).padStart(2, '0') + ')';
    }
    if (ageMs < 86400000) return '(кеш ' + Math.floor(ageMs / 3600000) + 'ч)';
    return '(кеш ' + Math.floor(ageMs / 86400000) + 'д)';
  }

  function updateArGpsStatusRow() {
    var gps = window.SatContactGps;
    if (!gps) return;

    var coords = gps.getCoords();
    var status = gps.getReceiverStatus();
    var ageMs = gps.getCacheAgeMs();

    if (elArGpsIndicator) {
      if (status === 'fix')          elArGpsIndicator.textContent = '\uD83D\uDFE2 GPS';
      else if (status === 'searching') elArGpsIndicator.textContent = '\uD83D\uDFE1 ПОИСК';
      else if (status === 'denied')  elArGpsIndicator.textContent = '\uD83D\uDD34 ЗАПРЕЩЁН';
      else                           elArGpsIndicator.textContent = '\u26AA ВЫКЛ';
    }

    if (elArGpsCoords) {
      elArGpsCoords.textContent = coords
        ? coords.latitude.toFixed(2) + '\u00B0, ' + coords.longitude.toFixed(2) + '\u00B0'
        : 'НЕТ ДАННЫХ';
    }

    if (elArGpsAge) {
      elArGpsAge.textContent = coords ? formatCacheAge(ageMs) : '';
    }
  }

  function onArNetworkBtnClick() {
    if (!elArGpsNetBtn || !window.SatContactGps) return;
    var savedText = elArGpsNetBtn.textContent;
    elArGpsNetBtn.textContent = '...';
    elArGpsNetBtn.disabled = true;

    window.SatContactGps.updateFromNetwork().then(function (ok) {
      elArGpsNetBtn.textContent = ok ? '\u2713' : 'Сеть недоступна';
      if (arNetBtnFeedbackTimerId) clearTimeout(arNetBtnFeedbackTimerId);
      arNetBtnFeedbackTimerId = setTimeout(function () {
        elArGpsNetBtn.textContent = savedText;
        elArGpsNetBtn.disabled = false;
        arNetBtnFeedbackTimerId = null;
      }, 2000);
    });
  }

  /* ==========================================================================
     HUD (satellite telemetry only)
     ========================================================================== */
  function updateHud() {
    var showTel = (state === 'focus' && focusedNoradId);
    if (elTelemetryRow) elTelemetryRow.hidden = !showTel;
    if (!showTel) return;

    // Положение спутника в фокусе из последнего такта — и под горизонтом: тогда строка ЭЛ так и пишет
    // («За горизонтом», formatElevation). Такта ещё не было или орбиты спутника нет — прочерки.
    var pos = tickPositions[focusedNoradId] || null;
    var T = window.SatContactTle;
    if (elTelAz) elTelAz.textContent = 'АЗ: ' + (pos ? T.formatAzimuth(pos.azimuth) : '---°');
    if (elTelEl) elTelEl.textContent = 'ЭЛ: ' + (pos ? T.formatElevation(pos.elevation) : '---°');
    if (elTelDist) elTelDist.textContent = 'ДИСТ: ' + (pos ? Math.round(pos.distance) + ' км' : '--- км');
  }

  /* ==========================================================================
     GPS onChange handler
     ========================================================================== */
  function arGpsChangeHandler(payload) {
    if (payload && payload.coords) {
      var c = payload.coords;
      if (calibState !== 'rendering') {
        magneticDeclination = getMagneticDeclination(c.latitude, c.longitude, (c.altitude || 0) / 1000);
        refreshOrientationMatrix();
      }
    }
    if (calibState === 'calibrating') {
      updateCalibButtons();
      updateCalibTargetsAvailability();
    }
    updateArGpsStatusRow();
  }

  /* ==========================================================================
     UI handlers
     ========================================================================== */
  function showFallback() {
    if (elFallback) elFallback.hidden = false;
  }

  function onBackClick() { if (window.closeArView) window.closeArView(); }
  /** Подсветка «ВСЕ» — ровно тогда, когда режим включён. */
  function syncShowAllButton() {
    if (elShowAll) elShowAll.classList.toggle('active', showAllActive);
  }

  function onShowAllClick() {
    showAllActive = !showAllActive;

    if (showAllActive) {
      var filteredEntries = typeof window.getSatContactFilteredEntries === 'function'
        ? window.getSatContactFilteredEntries()
        : [];
      var idSet = {};
      var nameMap = {};
      for (var i = 0; i < filteredEntries.length; i++) {
        var entry = filteredEntries[i];
        var name = (entry && entry.cleanName) || '';
        var ids = (entry && entry.noradIds) || [];
        for (var j = 0; j < ids.length; j++) {
          var key = String(ids[j]);
          if (key) {
            idSet[key] = true;
            if (!nameMap[key]) nameMap[key] = name || ('NORAD ' + key);
          }
        }
      }
      var allIds = Object.keys(idSet);
      if (!allIds.length) {
        // список пуст — включать нечего: «ВСЕ» не подсвечивается, как тумблер на карте
        showAllActive = false;
        syncShowAllButton();
        return;
      }
      currentNoradIds = allIds;
      currentNoradIdToName = nameMap;
    } else {
      if (focusedNoradId && currentNoradIdToName[focusedNoradId]) {
        var keepId = focusedNoradId;
        var keepName = currentNoradIdToName[keepId];
        currentNoradIds = [keepId];
        currentNoradIdToName = {};
        currentNoradIdToName[keepId] = keepName;
      } else {
        currentNoradIds = initialNoradIds.slice();
        currentNoradIdToName = Object.assign({}, initialNoradIdToName);
      }
    }
    syncShowAllButton();

    var keepFocus = !showAllActive && focusedNoradId && currentNoradIds.indexOf(String(focusedNoradId)) !== -1;
    if (!keepFocus) setFocus(null);
    allTrajectories = {};
    prevPositions = {};
    currentPositions = {};
    tickPositions = {};
    if (renderingStarted) {
      requestWorkerTrajectories();
    }
    slowLoop();
  }
  function onSoundToggleClick() {
    soundEnabled = !soundEnabled;
    if (elSoundToggle) {
      elSoundToggle.classList.toggle('muted', !soundEnabled);
      elSoundToggle.innerHTML = soundEnabled ? '&#128264;' : '&#128263;';
    }
    if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume();
  }

  function bindUi() {
    if (elBack) elBack.addEventListener('click', onBackClick);
    if (elFallbackBack) elFallbackBack.addEventListener('click', onBackClick);
    if (elCanvas) elCanvas.addEventListener('click', onCanvasClick);
    if (elShowAll) elShowAll.addEventListener('click', onShowAllClick);
    if (elSoundToggle) elSoundToggle.addEventListener('click', onSoundToggleClick);
    if (elCalibFixBtn) elCalibFixBtn.addEventListener('click', onFixCalibration);
    if (elRecalibBtn) elRecalibBtn.addEventListener('click', triggerRecalibration);
    calibTargetButtons.forEach(function (btn) { btn.addEventListener('click', onSelectCalibTarget); });
    if (elArGpsNetBtn) elArGpsNetBtn.addEventListener('click', onArNetworkBtnClick);
  }

  function unbindUi() {
    if (elBack) elBack.removeEventListener('click', onBackClick);
    if (elFallbackBack) elFallbackBack.removeEventListener('click', onBackClick);
    if (elCanvas) elCanvas.removeEventListener('click', onCanvasClick);
    if (elShowAll) elShowAll.removeEventListener('click', onShowAllClick);
    if (elSoundToggle) elSoundToggle.removeEventListener('click', onSoundToggleClick);
    if (elCalibFixBtn) elCalibFixBtn.removeEventListener('click', onFixCalibration);
    if (elRecalibBtn) elRecalibBtn.removeEventListener('click', triggerRecalibration);
    calibTargetButtons.forEach(function (btn) { btn.removeEventListener('click', onSelectCalibTarget); });
    if (elArGpsNetBtn) elArGpsNetBtn.removeEventListener('click', onArNetworkBtnClick);
  }

  /* ==========================================================================
     init / cleanup (public API)
     ========================================================================== */
  function cacheDom() {
    elVideo = document.getElementById('arVideo');
    elCanvas = document.getElementById('arCanvas');
    elCanvasGL = document.getElementById('arCanvasGL');
    elBack = document.getElementById('arBack');
    elShowAll = document.getElementById('arShowAll');
    elSoundToggle = document.getElementById('arSoundToggle');
    elTelemetryRow = document.getElementById('arTelemetryRow');
    elTelAz = document.getElementById('arTelAz');
    elTelEl = document.getElementById('arTelEl');
    elTelDist = document.getElementById('arTelDist');
    elFallback = document.getElementById('arDesktopFallback');
    elFallbackBack = document.getElementById('arFallbackBack');
    elCrosshair = document.getElementById('arCrosshair');
    elCalibCrosshair = document.getElementById('arCalibCrosshair');
    elCalibPanel = document.getElementById('arCalibPanel');
    // цели калибровки — все кнопки панели с data-calib-target, чьи ключи есть в CALIB_TARGETS
    calibTargetButtons = elCalibPanel
      ? Array.prototype.filter.call(elCalibPanel.querySelectorAll('[data-calib-target]'), function (btn) {
        return Object.prototype.hasOwnProperty.call(CALIB_TARGETS, btn.dataset.calibTarget);
      })
      : [];
    elCalibFixBtn = document.getElementById('arCalibFixBtn');
    elCalibSensorStatus = document.getElementById('arCalibSensorStatus');
    elCalibFeedNote = document.getElementById('arCalibFeedNote');
    elCalibNoTargets = document.getElementById('arCalibNoTargets');
    elRecalibBtn = document.getElementById('arRecalibBtn');
    elArGpsIndicator = document.getElementById('arGpsIndicator');
    elArGpsCoords = document.getElementById('arGpsCoords');
    elArGpsAge = document.getElementById('arGpsAge');
    elArGpsNetBtn = document.getElementById('arGpsNetBtn');
  }

  function startRendering() {
    if (renderingStarted) return;
    renderingStarted = true;

    if (window.SatContactArRender) {
      window.SatContactArRender.init(elCanvasGL, elCanvas);
    }

    slowLoop();
    startTrajectoryTimer();
    lastRenderTime = 0;
    rafId = requestAnimationFrame(renderLoop);
  }

  async function initAr(options) {
    cacheDom();
    var session = ++arSession;
    active = true;
    state = 'overview';
    focusedNoradId = null;
    calibrationDelta = 0;
    magneticDeclination = 0;
    calibState = 'calibrating';
    renderingStarted = false;
    sensorState = { alpha: 0, beta: 0, gamma: 0, feed: null, timestamp: 0 };
    sensorReady = false;
    sensorAccess = 'pending';
    relativeAngles = null;
    orbitsState = 'idle';
    selectedCalibTarget = null;
    soundEnabled = false;
    visibleSatellites = [];
    allTrajectories = {};
    prevPositions = {};
    currentPositions = {};
    tickPositions = {};

    currentNoradIds = (options && options.noradIds) || [];
    currentNoradIdToName = (options && options.noradIdToName) || {};
    if (options && options.satelliteName && currentNoradIds.length === 1) {
      currentNoradIdToName[currentNoradIds[0]] = options.satelliteName;
    }
    initialNoradIds = currentNoradIds.slice();
    initialNoradIdToName = Object.assign({}, currentNoradIdToName);
    showAllActive = false;
    syncShowAllButton();            // подсветка «ВСЕ» с прошлого входа не остаётся
    syncTargetSelection();          // и выбор цели калибровки — тоже
    if (elCrosshair) elCrosshair.classList.remove('visible');   // прицел фокуса появится с фокусом после калибровки

    if (currentNoradIds.length === 1) {
      focusedNoradId = currentNoradIds[0];
      soundEnabled = true;
    }

    if (!checkArCapabilities()) {
      showFallback();
      bindUi();
      return;
    }

    if (elFallback) elFallback.hidden = true;

    bindUi();

    if (window.SatContactGps) {
      window.SatContactGps.start();
      window.SatContactGps.onChange(arGpsChangeHandler);
    }

    var initCoords = getGpsCoords();
    if (initCoords) {
      magneticDeclination = getMagneticDeclination(initCoords.latitude, initCoords.longitude, (initCoords.altitude || 0) / 1000);
    }

    updateArGpsStatusRow();

    // Всё, что браузер даёт только по жесту, запрашивается здесь же, в нажатии «НАВЕСТИСЬ», до первого
    // ожидания: камера, разрешение на датчики, запрет гасить экран.
    var starting = [loadOrbits(session), startCamera(session), startSensors(session)];
    requestWakeLock();
    document.addEventListener('visibilitychange', onPageVisibilityChange);

    // Панель калибровки видна сразу: её строка состояния говорит, чего AR ждёт или что не получилось.
    showCalibPanel(true);
    updateCalibButtons();

    await Promise.all(starting);
    if (session !== arSession || !active) return;   // из AR вышли, пока шло ожидание

    initAudio();

    slowLoopId = setInterval(slowLoop, SLOW_LOOP_MS);

    // Пока шло ожидание (видео ещё запускалось), человек мог уже откалибровать: тогда панель скрыта и таймер
    // доступности тел не нужен.
    if (calibState === 'calibrating') {
      updateCalibButtons();
      clearCelestialAvailTimer();
      celestialAvailTimerId = setInterval(updateCalibTargetsAvailability, CELESTIAL_AVAILABILITY_INTERVAL_MS);
    }

    slowLoop();
  }

  function cleanupAr() {
    active = false;
    if (slowLoopId) { clearInterval(slowLoopId); slowLoopId = null; }
    if (rafId) { cancelAnimationFrame(rafId); rafId = null; }
    stopTrajectoryTimer();
    clearCelestialAvailTimer();
    if (arNetBtnFeedbackTimerId) { clearTimeout(arNetBtnFeedbackTimerId); arNetBtnFeedbackTimerId = null; }

    stopCamera();
    stopSensors();
    document.removeEventListener('visibilitychange', onPageVisibilityChange);
    releaseWakeLock();
    destroyAudio();
    unbindUi();

    if (window.SatContactGps) {
      window.SatContactGps.enterCooldown();
      window.SatContactGps.offChange(arGpsChangeHandler);
    }

    if (window.SatContactArRender) {
      window.SatContactArRender.destroy();
    }

    state = 'overview';
    focusedNoradId = null;
    renderingStarted = false;
    showAllActive = false;
    syncShowAllButton();
    calibState = 'calibrating';
    selectedCalibTarget = null;
    updateCalibCrosshair();
    sensorReady = false;
    visibleSatellites = [];
    allTrajectories = {};
    prevPositions = {};
    currentPositions = {};
    tickPositions = {};
  }

  window.initAr = initAr;
  window.cleanupAr = cleanupAr;

  window.SatContactAr = {
    getState: function () { return state; },
    getFocusedId: function () { return focusedNoradId; },
    setFocus: setFocus,
    getSensorState: function () { return sensorState; },
    // только для чтения: цели калибровки сейчас — [{ id, azimuth, elevation, available }]
    getCalibTargets: getCalibTargetStates,
    // только для чтения: модель камеры — угол обзора по длинной стороне кадра и размер кадра потока
    getCamera: function () {
      return {
        fovLongDeg: DEFAULT_FOV_LONG_DEG,
        streamWidth: elVideo ? elVideo.videoWidth : 0,
        streamHeight: elVideo ? elVideo.videoHeight : 0
      };
    }
  };
})();
