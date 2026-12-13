/**
 * SatContact — Модуль 3: AR-трекер (Оркестратор)
 * Камера, сенсоры: компасный режим (DeviceOrientation + WMM),
 * координаты из SatContactGps, калибровка по Солнцу, Луне и ориентиру на карте, аудио-прицел.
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
  // Угол обзора, известный для камеры (источник — поле source: самокалибровка, данные телефона и т. п.), хранится в
  // браузере телефона отдельно от версий сайта, в двух копиях (раздел «Угол обзора камеры» ниже). Ключ камеры — её
  // метка и размер кадра потока (длинная × короткая сторона). Нет записи — DEFAULT_FOV_LONG_DEG.
  const FOV_STORE_KEY = 'satcontact_ar_fov';          // localStorage: постоянный, без версии сайта
  const FOV_STORE_FORMAT = 1;                         // версия формата записи (не сайта)
  const FOV_IDB_NAME = 'satcontact-camera';           // своя база IndexedDB (не база плиток карты)
  const FOV_IDB_STORE = 'fov';
  const FOV_IDB_RECORD = 'cameras';
  const FOV_MIN_DEG = 30;               // угол вне этих пределов — ошибка: не записывается и не читается
  const FOV_MAX_DEG = 130;
  // Камера. Chrome на Android по facingMode 'environment' открывает заднюю камеру с наибольшим номером (так он строит
  // список камер), а главная задняя по правилам Android — с наименьшим (CDD 2.2.7.2: «primary rear-facing camera is the
  // rear-facing camera with the lowest camera ID»). Номер — в метке камеры: «camera N, facing back» (Chrome; до 2025 года
  // «camera2 N, …»), «Camera N, Facing back, Orientation 90» (Firefox). Метки другого вида — выбор не трогается.
  const BACK_CAMERA_LABEL_RE = /^camera2?\s*(\d+),\s*facing back(?:,\s*orientation\s*\d+)?$/i;
  const CAMERA_STORE_KEY = 'satcontact_ar_camera';   // главная задняя камера прошлого входа: { deviceId, label }
  // Лупа на время калибровки: ступени увеличения. Зум самой камеры — не больше CAMERA_ZOOM_MAX (на Samsung с 3× телефон
  // может переключить объектив, и центр кадра сдвинется), остальное — увеличение картинки на экране вокруг центра.
  const MAGNIFIER_STEPS = [1, 2, 4];
  const CAMERA_ZOOM_MAX = 2;
  const CELESTIAL_ELEVATION_THRESHOLD = 1;
  const CELESTIAL_AVAILABILITY_INTERVAL_MS = 10000;
  const ABSOLUTE_FEED_WAIT_MS = 3000;   // сколько ждать углов от ленты с компасом, прежде чем взять обычную
  const SENSOR_SILENCE_MS = 8000;       // столько без единого события — и человеку говорится, что датчики молчат
  const ORBITS_RETRY_MS = 5000;         // как часто повторять загрузку орбит, пока их нет
  // Калибровка по ориентиру на карте. Пороги — по точности места (accuracy GPS-сервиса, метры), а не по слову «gps»:
  // ошибка азимута на ориентир ≈ atan(ошибка места / расстояние до ориентира).
  const LANDMARK_ACC_GOOD_M = 20;       // место точнее — норма; хуже — предупреждение (20 м на 1 км — 1,15°)
  const LANDMARK_ACC_MAX_M = 100;       // хуже — по метке на карте калибровать нельзя (100 м на 1 км — 5,7°; «по сети» — ±5 км)
  const LANDMARK_NEAR_M = 1000;         // ориентир ближе — предупреждение: ошибка азимута растёт
  const LANDMARK_SHIFT_M = 5;           // сдвиг снимка или места для оценки близкого ориентира (5 м на 300 м — 0,95°)
  const LANDMARK_MOVE_M = 50;           // ушли от места выбора дальше — ориентир не предлагается
  const LIVE_DELTA_MS = 100;            // живая разность в панели калибровки обновляется не чаще

  /* ====== DOM ====== */
  let elVideo, elCanvas, elCanvasGL, elBack, elShowAll;
  let elSoundToggle;
  let elTelemetryRow, elTelAz, elTelEl, elTelDist;
  let elFallback, elFallbackBack, elCrosshair, elCalibCrosshair;
  let elCalibPanel;
  let calibTargetButtons = [];      // кнопки целей калибровки в панели (разметка: data-calib-target)
  let elCalibFixBtn, elCalibNoTargets;
  let elCalibSensorStatus, elCalibFeedNote;
  let elCalibDelta;                 // живая разность «азимут цели − курс камеры» до «Зафиксировать»
  let elCalibLandmarkRow, elCalibLandmarkInfo, elCalibLandmarkWarn, elCalibLandmarkEdit, elCalibLandmarkSteer;
  let elRecalibBtn;
  let elArGpsIndicator, elArGpsCoords, elArGpsSrc, elArGpsAge, elArGpsNetBtn;
  let magnifierButtons = [];        // кнопка лупы в панели калибровки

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

  /* ====== Камера: выбор, угол обзора, лупа ====== */
  let cameraInfo = null;            // какая камера открыта и почему (для журнала: getCamera)
  let fovStore = null;              // хранение углов камер: обе копии, общий документ, что восстановлено (loadFovStore)
  let magnifier = 1;                // ступень лупы
  // Зум камеры: есть ли он, исходное значение (вид «1×»), предел, последнее запрошенное; screen — увеличение на экране
  let zoomState = { supported: false, base: 1, max: 1, requested: 1, screen: 1 };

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
  let selectedCalibTarget = null;  // ключ CALIB_TARGETS: 'sun' | 'moon' | 'landmark'
  let celestialAvailTimerId = null;
  let lastLiveDeltaAt = 0;

  /* ====== Ориентир для калибровки «по карте» ======
     Живёт, пока открыта страница: выход из AR его не сбрасывает, в хранилище браузера он не пишется.
     { kind: 'point', lat, lon, from, at, sourceId } — метка на снимке карты (азимут считается от нынешнего места);
     { kind: 'azimuth', azimuth, from, at } — азимут ориентира числом (от географического севера).
     from — место, откуда ориентир выбран: { lat, lon, accuracy, source }; у азимута числом, введённого без места, —
     null до первого появившегося места (bindLandmarkPlace). */
  let landmark = null;
  // После калибровки по ориентиру — где рисовать его метку: { azimuth, elevation, distance }; высота — где была ось
  // камеры (прицел) в момент нажатия «Зафиксировать».
  let landmarkFix = null;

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
     Цели калибровки — то, на что наводят прицел: azEl(observer, date) → { azimuth, elevation } или null.
     Кнопка цели в панели калибровки несёт её ключ в data-calib-target.
     sky: true — тело на небе: доступно выше CELESTIAL_ELEVATION_THRESHOLD над горизонтом, нужно место наблюдателя.
     sky: false — ориентир на местности (около 0° над горизонтом): порог высоты к нему не применяется, доступность —
     по выбранному ориентиру и точности места (assessLandmark).
     ========================================================================== */
  const CALIB_TARGETS = {
    sun: { sky: true, azEl: getSunAzEl },
    moon: { sky: true, azEl: getMoonAzEl },
    landmark: { sky: false, azEl: getLandmarkAzEl }
  };

  /** Ориентир: азимут от места наблюдателя (observer может быть null — тогда годится только азимут числом). */
  function getLandmarkAzEl(observer) {
    var coords = observer ? { latitude: observer.latitude, longitude: observer.longitude,
      accuracy: observer.accuracy, source: observer.source } : null;
    var a = assessLandmark(landmark, coords);
    return a.usable ? { azimuth: a.azimuth, elevation: 0 } : null;
  }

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

  function stopStream(stream) {
    if (stream && stream.getTracks) stream.getTracks().forEach(function (t) { t.stop(); });
  }

  function videoTrack(stream) {
    var tracks = stream && stream.getVideoTracks ? stream.getVideoTracks() : null;
    return tracks && tracks.length ? tracks[0] : null;
  }

  function trackSettings(track) {
    try { return (track && typeof track.getSettings === 'function' && track.getSettings()) || {}; } catch (e) { return {}; }
  }

  function trackCapabilities(track) {
    try { return (track && typeof track.getCapabilities === 'function' && track.getCapabilities()) || {}; } catch (e) { return {}; }
  }

  function videoConstraints(extra) {
    return Object.assign({ width: { ideal: 1280 }, height: { ideal: 720 } }, extra);
  }

  /** Поток камеры или null, если не открылась (причина — в консоли). */
  function openVideo(extra) {
    return navigator.mediaDevices.getUserMedia({ video: videoConstraints(extra), audio: false }).catch(function (e) {
      console.warn('ar.js: camera open error', e);
      return null;
    });
  }

  /** Номер задней камеры из метки («camera 0, facing back» → 0) или null, если метка другого вида. */
  function backCameraNumber(label) {
    var m = BACK_CAMERA_LABEL_RE.exec(String(label || '').trim());
    return m ? parseInt(m[1], 10) : null;
  }

  /**
   * Главная задняя камера среди устройств enumerateDevices: наименьший номер в метке «camera N, facing back».
   * → { device: { label, n, deviceId } | null, candidates: [{ label, n, deviceId }], reason — словами }.
   */
  function pickPrimaryBackCamera(devices) {
    var res = { device: null, candidates: [], reason: '' };
    if (!devices) { res.reason = 'браузер не даёт список камер — камера браузера оставлена'; return res; }
    var cams = devices.filter(function (d) { return d && d.kind === 'videoinput'; });
    if (!cams.length) { res.reason = 'список камер пуст — камера браузера оставлена'; return res; }
    if (cams.every(function (d) { return !d.label; })) {
      res.reason = 'метки камер не видны — камера браузера оставлена';
      return res;
    }
    cams.forEach(function (d) {
      var n = backCameraNumber(d.label);
      if (n != null) res.candidates.push({ label: d.label, n: n, deviceId: d.deviceId });
    });
    if (!res.candidates.length) { res.reason = 'метки камер незнакомого вида — камера браузера оставлена'; return res; }
    res.candidates.sort(function (a, b) { return a.n - b.n; });
    res.device = res.candidates[0];
    res.reason = res.candidates.length > 1
      ? 'главная задняя камера — с наименьшим номером в метке (правила Android, CDD 2.2.7.2)'
      : 'задняя камера одна';
    return res;
  }

  function listCameras() {
    var md = navigator.mediaDevices;
    if (!md || typeof md.enumerateDevices !== 'function') return Promise.resolve(null);
    return Promise.resolve().then(function () { return md.enumerateDevices(); }).catch(function (e) {
      console.warn('ar.js: enumerateDevices error', e);
      return null;
    });
  }

  function readJsonStore(key) {
    try {
      var raw = window.localStorage ? window.localStorage.getItem(key) : null;
      var o = raw ? JSON.parse(raw) : null;
      return (o && typeof o === 'object') ? o : null;
    } catch (e) { return null; }   // хранилища нет или запись испорчена
  }

  function writeJsonStore(key, value) {
    try {
      if (!window.localStorage) return false;
      if (value == null) window.localStorage.removeItem(key);
      else window.localStorage.setItem(key, JSON.stringify(value));
      return true;
    } catch (e) {
      console.warn('ar.js: storage error', e);
      return false;
    }
  }

  /**
   * Открыть камеру AR — одна функция для AR и для калибровки камеры (задача 5-11): своего выбора камеры и своих настроек
   * потока у вызывающих нет, поэтому угол меряется у той же камеры, что открывает AR. Первый запрос идёт синхронно, в
   * том же вызове (у AR — прямо в нажатии «НАВЕСТИСЬ»): задняя камера, а главная камера прошлого входа — пожеланием
   * (ideal): если её номер устройства устарел, браузер возьмёт заднюю сам. Когда метки камер видны (разрешение есть),
   * открыта не главная задняя (pickPrimaryBackCamera) — открывается она (deviceId exact; не открылась — снова камера
   * браузера). Метки незнакомого вида — выбор не трогается. Размер потока — 1280×720 «как пожелание»; зум камеры — 1.
   * isCurrent() — нужен ли ещё поток (у AR — тот же вход): нет — поток закрывается, ответ null.
   * → Promise<{ stream, info } | null>; info — что открыто и почему (getCamera().choice). Поток закрывает вызвавший.
   */
  async function openArCamera(isCurrent) {
    var alive = typeof isCurrent === 'function' ? isCurrent : function () { return true; };
    var info = { rule: 'главная задняя — наименьший номер в метке «camera N, facing back»', firstLabel: '', choice: null,
      reason: '', candidates: [], reopened: false, zoomAtOpen: null, zoomSetTo1: false };
    var saved = readJsonStore(CAMERA_STORE_KEY);
    var first = { facingMode: 'environment' };
    if (saved && typeof saved.deviceId === 'string' && saved.deviceId) first.deviceId = { ideal: saved.deviceId };
    var stream = await navigator.mediaDevices.getUserMedia({ video: videoConstraints(first), audio: false });
    if (!alive()) { stopStream(stream); return null; }
    info.firstLabel = (videoTrack(stream) || {}).label || '';
    var pick = pickPrimaryBackCamera(await listCameras());
    if (!alive()) { stopStream(stream); return null; }
    info.reason = pick.reason;
    info.candidates = pick.candidates.map(function (c) { return c.label; });
    if (pick.device) {
      info.choice = pick.device.label;
      var curId = trackSettings(videoTrack(stream)).deviceId;
      var same = (curId && curId === pick.device.deviceId) || (!curId && info.firstLabel === pick.device.label);
      if (!same) {
        // две камеры сразу телефон может не открыть: сначала закрыть нынешнюю
        stopStream(stream);
        var better = await openVideo({ deviceId: { exact: pick.device.deviceId } });
        if (!better) {
          info.reason += '; главная не открылась — снова камера браузера';
          better = await openVideo(first);
        } else {
          info.reopened = true;
        }
        if (!alive()) { stopStream(better); return null; }
        if (!better) throw new Error('камера не открылась повторно');
        stream = better;
      }
      if (pick.device.deviceId) writeJsonStore(CAMERA_STORE_KEY, { deviceId: pick.device.deviceId, label: pick.device.label });
    }
    // зум 1: угол обзора камеры и его запись — при обычном виде, без увеличения
    var track = videoTrack(stream), st = trackSettings(track), cap = trackCapabilities(track);
    info.zoomAtOpen = st.zoom > 0 ? st.zoom : null;
    if (st.zoom > 0 && st.zoom !== 1 && cap.zoom && cap.zoom.min <= 1 && cap.zoom.max >= 1 && typeof track.applyConstraints === 'function') {
      try {
        await track.applyConstraints({ advanced: [{ zoom: 1 }] });
        info.zoomSetTo1 = true;
      } catch (e) {
        console.warn('ar.js: camera zoom 1 error', e);
      }
      if (!alive()) { stopStream(stream); return null; }
    }
    return { stream: stream, info: info };
  }

  /** Ключ камеры потока: метка и размер кадра (длинная × короткая) — по кадру видео video, без него — по настройке дорожки. */
  function streamCameraKey(stream, video) {
    var t = videoTrack(stream);
    if (!t) return null;
    var st = trackSettings(t);
    var w = video && video.videoWidth > 0 ? video.videoWidth : st.width;
    var h = video && video.videoHeight > 0 ? video.videoHeight : st.height;
    return cameraFovKey(t.label || '', w, h);
  }

  /** Камера AR этого входа: openArCamera; из AR вышли, пока она открывалась, — поток закрыт. */
  async function startCamera(session) {
    cameraInfo = null;
    var alive = function () { return session === arSession && active; };
    try {
      var res = await openArCamera(alive);
      if (!res) return;
      cameraInfo = res.info;
      cameraStream = res.stream;
      elVideo.srcObject = cameraStream;
      await elVideo.play();
      if (alive()) onCameraReady();
    } catch (e) {
      if (!alive()) return;
      console.error('ar.js: camera error', e);
      showFallback();
    }
    if (alive() && calibState === 'calibrating') updateCalibButtons();
  }

  /** Камера работает: её метка, настройки и возможности — в cameraInfo; зум камеры — для лупы. */
  function onCameraReady() {
    var track = videoTrack(cameraStream);
    var st = trackSettings(track);
    var cap = trackCapabilities(track);
    if (cameraInfo) {
      cameraInfo.label = (track && track.label) || '';
      cameraInfo.settings = { width: st.width, height: st.height, frameRate: st.frameRate, zoom: st.zoom,
        facingMode: st.facingMode };
      cameraInfo.capabilities = {
        zoom: cap.zoom ? { min: cap.zoom.min, max: cap.zoom.max, step: cap.zoom.step } : null,
        torch: cap.torch === true,
        focusDistance: cap.focusDistance ? { min: cap.focusDistance.min, max: cap.focusDistance.max } : null,
        focusMode: cap.focusMode || null,
        width: cap.width ? cap.width.max : null,
        height: cap.height ? cap.height.max : null
      };
    }
    var base = st.zoom > 0 ? st.zoom : 1;
    zoomState = {
      supported: !!(cap.zoom && cap.zoom.max > base && track && typeof track.applyConstraints === 'function'),
      base: base, max: cap.zoom && cap.zoom.max > 0 ? cap.zoom.max : base, requested: base, screen: 1
    };
    setMagnifier(1);
    updateFovLabel();
    decideFovNote();
  }

  function stopCamera() {
    if (cameraStream) {
      stopStream(cameraStream);
      cameraStream = null;
    }
    if (elVideo) {
      elVideo.srcObject = null;
      elVideo.style.transform = '';
    }
    zoomState = { supported: false, base: 1, max: 1, requested: 1, screen: 1 };
  }

  /* ==========================================================================
     Угол обзора камеры: сохранённый для этой камеры (поле source — откуда он) или обычный DEFAULT_FOV_LONG_DEG.
     Хранение — отдельно от версий сайта (слово владельца: «чтобы обновление программы углы не затёрло»):
     - ключ постоянный, без версии сайта и без CACHE_VERSION; запись — документ
       { format: FOV_STORE_FORMAT, cameras: { "<метка камеры>|<длинная>x<короткая>": { fov, source, at, … } } };
       будущая версия кода читает старый формат и переводит его, а не стирает;
     - две копии: localStorage (FOV_STORE_KEY) и своя база IndexedDB (FOV_IDB_NAME, не база плиток карты); при входе
       в AR читаются обе, недостающая восстанавливается из другой, отставшая — дописывается;
     - стирается запись только явным сбросом (forget); испорченная копия или копия нового формата не применяется и не
       трогается — о ней сказано в getCamera().fovStore и в консоли;
     - у каждой явной записи — номер seq (на 1 больше всех номеров обеих копий), у сброса — отметка
       forgotten: { ключ: { seq, at } }: из двух записей камеры берётся та, чей номер больше, и только при равных
       номерах (записи до номеров) — более поздняя по времени at. Часы телефона могут спешить: время записи не решает,
       если одна копия не записалась (задача 5-11, уточнение 8); такая копия названа в fovStore.problems и в ответе
       записи, а при следующем входе её допишет другая копия.
     Вход для записи угла (самокалибровка 5-11, данные телефона): window.SatContactCamera — в конце файла.
     ========================================================================== */
  function streamSize() {
    return { w: elVideo ? elVideo.videoWidth : 0, h: elVideo ? elVideo.videoHeight : 0 };
  }

  function cameraLabel() {
    var t = videoTrack(cameraStream);
    return (t && t.label) || '';
  }

  /** Ключ угла камеры: метка камеры и размер кадра потока (длинная × короткая); null — размера нет. */
  function cameraFovKey(label, streamW, streamH) {
    if (!(streamW > 0 && streamH > 0)) return null;
    return (label || 'камера') + '|' + Math.max(streamW, streamH) + 'x' + Math.min(streamW, streamH);
  }

  /** Ключ камеры, что сейчас в AR; null — кадра ещё нет. */
  function fovKey() {
    var s = streamSize();
    return cameraFovKey(cameraLabel(), s.w, s.h);
  }

  function emptyFovDoc() {
    return { format: FOV_STORE_FORMAT, cameras: {} };
  }

  function cloneJson(o) {
    return JSON.parse(JSON.stringify(o));
  }

  /** Годная запись угла: объект с углом-числом в пределах FOV_MIN_DEG…FOV_MAX_DEG (строка «75» — не число). */
  function validFovEntry(e) {
    return !!(e && typeof e === 'object' && typeof e.fov === 'number' && isFinite(e.fov) &&
      e.fov >= FOV_MIN_DEG && e.fov <= FOV_MAX_DEG);
  }

  /**
   * Разбор копии (строка из localStorage или объект из IndexedDB) → { status, doc, error, format, converted }:
   * 'ok' — документ понятен (doc); 'missing' — записи нет; 'corrupt' — испорчена; 'newer' — формат новее этой версии.
   */
  function parseFovDoc(raw) {
    if (raw == null) return { status: 'missing', doc: null };
    var o = raw;
    if (typeof raw === 'string') {
      try { o = JSON.parse(raw); } catch (e) { return { status: 'corrupt', doc: null, error: 'не JSON' }; }
    }
    if (!o || typeof o !== 'object' || Array.isArray(o)) return { status: 'corrupt', doc: null, error: 'не объект' };
    if (o.format === undefined) {
      // вид до формата 1 (ветка до уточнения 5): словарь «ключ → { fov, … }» — переводится
      var cams = {};
      var keys = Object.keys(o);
      for (var i = 0; i < keys.length; i++) {
        if (!o[keys[i]] || typeof o[keys[i]] !== 'object') return { status: 'corrupt', doc: null, error: 'без поля format и не словарь камер' };
        cams[keys[i]] = o[keys[i]];
      }
      return { status: 'ok', doc: { format: FOV_STORE_FORMAT, cameras: cams }, converted: true };
    }
    if (typeof o.format !== 'number' || !isFinite(o.format) || o.format < 1) {
      return { status: 'corrupt', doc: null, error: 'поле format: ' + String(o.format) };
    }
    if (o.format > FOV_STORE_FORMAT) return { status: 'newer', doc: null, format: o.format };
    if (!o.cameras || typeof o.cameras !== 'object' || Array.isArray(o.cameras)) {
      return { status: 'corrupt', doc: null, error: 'нет словаря cameras' };
    }
    var doc = { format: FOV_STORE_FORMAT, cameras: Object.assign({}, o.cameras) };
    // отметки сброса: { ключ: { seq, at } }; негодные отметки не берутся (о них — не важно: они только мешали бы)
    if (o.forgotten && typeof o.forgotten === 'object' && !Array.isArray(o.forgotten)) {
      Object.keys(o.forgotten).forEach(function (k) {
        var g = o.forgotten[k];
        if (g && typeof g === 'object' && fovEntrySeq(g) > 0) {
          doc.forgotten = doc.forgotten || {};
          doc.forgotten[k] = { seq: fovEntrySeq(g), at: typeof g.at === 'string' ? g.at : '' };
        }
      });
    }
    return { status: 'ok', doc: doc };
  }

  /** Номер записи (seq) — целое ≥ 1; у записей до номеров — 0. */
  function fovEntrySeq(e) {
    return e && typeof e.seq === 'number' && isFinite(e.seq) && e.seq >= 1 ? Math.floor(e.seq) : 0;
  }

  /**
   * Какая из двух записей камеры новее: по номеру записи seq; при равных номерах (записи до номеров) — по полю at
   * (время ISO); запись без него старше любой с ним.
   */
  function laterFovEntry(a, b) {
    if (!a) return b;
    if (!b) return a;
    var sa = fovEntrySeq(a), sb = fovEntrySeq(b);
    if (sa !== sb) return sb > sa ? b : a;
    var ta = typeof a.at === 'string' ? a.at : '', tb = typeof b.at === 'string' ? b.at : '';
    return tb > ta ? b : a;
  }

  /**
   * Общий документ — только годные записи: у каждой камеры — более новая из годных (laterFovEntry). Негодная запись
   * (угол вне пределов, не число) не побеждает годную ни при каком времени и в общий документ не идёт: её копия хранит
   * её как была (st.keep, fovCopyTarget), состояние хранения и консоль о ней говорят (noteFovCopy). Отметка сброса
   * (forgotten) новее записи камеры — записи нет; запись новее отметки — отметка больше не нужна.
   */
  function mergeFovDocs(docs) {
    var out = emptyFovDoc(), gone = {};
    docs.forEach(function (d) {
      if (!d) return;
      Object.keys(d.cameras).forEach(function (k) {
        var e = d.cameras[k];
        if (validFovEntry(e)) out.cameras[k] = laterFovEntry(out.cameras[k], e);
      });
      Object.keys(d.forgotten || {}).forEach(function (k) { gone[k] = laterFovEntry(gone[k], d.forgotten[k]); });
    });
    Object.keys(gone).forEach(function (k) {
      var e = out.cameras[k];
      if (e && laterFovEntry(gone[k], e) === e) return;   // запись после сброса
      delete out.cameras[k];
      out.forgotten = out.forgotten || {};
      out.forgotten[k] = gone[k];
    });
    return out;
  }

  /** Наибольший номер записи в документах (записи камер, негодные тоже, и отметки сброса). */
  function maxFovSeq(docs) {
    var m = 0;
    docs.forEach(function (d) {
      if (!d) return;
      [d.cameras || {}, d.forgotten || {}].forEach(function (map) {
        Object.keys(map).forEach(function (k) { m = Math.max(m, fovEntrySeq(map[k])); });
      });
    });
    return m;
  }

  /**
   * Копии расходятся у камеры, и номер записи решил не так, как решило бы время (часы телефона шли иначе или копия
   * в прошлый раз не записалась) — строка в состоянии хранения: что взято и что нет.
   */
  function noteFovConflicts(st, local, idb) {
    if (!(local && local.status === 'ok' && idb && idb.status === 'ok')) return;
    var a = local.doc.cameras, b = idb.doc.cameras;
    // запись камеры в одной копии старше сброса в другой (сброс в эту копию в прошлый раз не записался) — не взята
    [[local, idb, 'localStorage', 'IndexedDB'], [idb, local, 'IndexedDB', 'localStorage']].forEach(function (q) {
      var gone = q[1].doc.forgotten || {};
      Object.keys(gone).forEach(function (k) {
        var e = q[0].doc.cameras[k];
        if (!validFovEntry(e) || laterFovEntry(gone[k], e) === e) return;
        st.problems.push('у камеры «' + k + '» в ' + q[2] + ' осталась запись ' + e.fov + '° (№' + fovEntrySeq(e) + '), а в ' + q[3] +
          ' — сброс новее (№' + fovEntrySeq(gone[k]) + '): запись не взята');
      });
    });
    Object.keys(a).forEach(function (k) {
      var x = a[k], y = b[k];
      if (!validFovEntry(x) || !validFovEntry(y) || JSON.stringify(x) === JSON.stringify(y)) return;
      var win = laterFovEntry(x, y), lose = win === x ? y : x;
      var tw = typeof win.at === 'string' ? win.at : '', tl = typeof lose.at === 'string' ? lose.at : '';
      if (fovEntrySeq(win) === fovEntrySeq(lose) || !(tl > tw)) return;
      st.problems.push('у камеры «' + k + '» копии расходились: взят угол ' + win.fov + '° (' + (win === x ? 'localStorage' : 'IndexedDB') +
        ', запись №' + fovEntrySeq(win) + '), а не ' + lose.fov + '° (' + (win === x ? 'IndexedDB' : 'localStorage') + ', запись №' +
        fovEntrySeq(lose) + ', время записи позже: ' + tl + ') — новее запись с бо́льшим номером');
      console.warn('ar.js: camera FOV store: copies disagree for «' + k + '» — took write #' + fovEntrySeq(win) + ' over a later-dated #' + fovEntrySeq(lose));
    });
  }

  /** Негодные записи камер понятной копии → { ключ: запись } — сами записи, как лежат. */
  function invalidFovEntries(copy) {
    var out = {};
    var cams = copy && copy.status === 'ok' && copy.doc ? copy.doc.cameras : {};
    Object.keys(cams).forEach(function (k) { if (!validFovEntry(cams[k])) out[k] = cams[k]; });
    return out;
  }

  /**
   * Что лежит в копии which ('local' | 'idb') после записи: годные записи общего документа и негодные записи самой копии
   * (st.keep[which]) как были — код их не стирает и годной записью не заменяет; заменяет или стирает негодную запись
   * только явная запись угла этой камеры или сброс (writeFovCopies).
   */
  function fovCopyTarget(st, which) {
    var cams = cloneJson(st.doc.cameras);
    var keep = st.keep[which];
    Object.keys(keep).forEach(function (k) { cams[k] = keep[k]; });
    var out = { format: FOV_STORE_FORMAT, cameras: cams };
    if (st.doc.forgotten && Object.keys(st.doc.forgotten).length) out.forgotten = cloneJson(st.doc.forgotten);
    return out;
  }

  /** Негодная запись для журнала: «угол 500», «угол "abc"», «запись null». */
  function describeFovEntry(e) {
    var isObj = !!(e && typeof e === 'object');
    var v = isObj ? e.fov : e, s;
    try { s = JSON.stringify(v); } catch (err) { s = undefined; }
    return (isObj ? 'угол ' : 'запись ') + (s === undefined ? String(v) : s);
  }

  /** Документ одной строкой с ключами по порядку — чтобы сравнить две копии. */
  function canonicalFovJson(doc) {
    if (!doc) return '';
    var keys = Object.keys(doc.cameras).sort();
    var gone = doc.forgotten || {}, gk = Object.keys(gone).sort();
    return JSON.stringify([doc.format, keys.map(function (k) { return [k, doc.cameras[k]]; }),
      gk.map(function (k) { return [k, fovEntrySeq(gone[k]), gone[k].at || '']; })]);
  }

  function readLocalFovCopy() {
    try {
      if (!window.localStorage) return { status: 'unavailable', doc: null };
      return parseFovDoc(window.localStorage.getItem(FOV_STORE_KEY));
    } catch (e) {
      return { status: 'unavailable', doc: null, error: String(e) };
    }
  }

  function writeLocalFovCopy(doc) {
    try {
      window.localStorage.setItem(FOV_STORE_KEY, JSON.stringify(doc));
      return true;
    } catch (e) {
      console.warn('ar.js: camera FOV store (localStorage) write error', e);
      return false;
    }
  }

  /** База IndexedDB угла камер (открывается на одну операцию) или null — её нет или не открылась. */
  function openFovDb() {
    return new Promise(function (resolve) {
      var idb = window.indexedDB;
      if (!idb || typeof idb.open !== 'function') { resolve(null); return; }
      var req;
      try { req = idb.open(FOV_IDB_NAME, 1); } catch (e) { resolve(null); return; }
      req.onupgradeneeded = function () {
        var db = req.result;
        if (!db.objectStoreNames.contains(FOV_IDB_STORE)) db.createObjectStore(FOV_IDB_STORE);
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { resolve(null); };
      req.onblocked = function () { resolve(null); };
    });
  }

  function readIdbFovCopy() {
    return openFovDb().then(function (db) {
      if (!db) return { status: 'unavailable', doc: null };
      return new Promise(function (resolve) {
        try {
          var rq = db.transaction(FOV_IDB_STORE, 'readonly').objectStore(FOV_IDB_STORE).get(FOV_IDB_RECORD);
          rq.onsuccess = function () { resolve(parseFovDoc(rq.result === undefined ? null : rq.result)); };
          rq.onerror = function () { resolve({ status: 'unavailable', doc: null, error: 'ошибка чтения' }); };
        } catch (e) {
          resolve({ status: 'unavailable', doc: null, error: String(e) });
        }
      }).then(function (r) {
        try { db.close(); } catch (e) { /* уже закрыта */ }
        return r;
      });
    });
  }

  function writeIdbFovCopy(doc) {
    return openFovDb().then(function (db) {
      if (!db) return false;
      return new Promise(function (resolve) {
        try {
          var tx = db.transaction(FOV_IDB_STORE, 'readwrite');
          tx.objectStore(FOV_IDB_STORE).put(cloneJson(doc), FOV_IDB_RECORD);
          tx.oncomplete = function () { resolve(true); };
          tx.onerror = function () { resolve(false); };
          tx.onabort = function () { resolve(false); };
        } catch (e) {
          resolve(false);
        }
      }).then(function (ok) {
        try { db.close(); } catch (e) { /* уже закрыта */ }
        if (!ok) console.warn('ar.js: camera FOV store (IndexedDB) write error');
        return ok;
      });
    });
  }

  function noteFovCopy(st, name, copy, keep) {
    if (copy.status === 'corrupt') {
      st.problems.push(name + ': запись испорчена (' + copy.error + ') — не применена и не тронута');
      console.warn('ar.js: camera FOV store: ' + name + ' copy is corrupt (' + copy.error + ') — kept, not applied');
    } else if (copy.status === 'newer') {
      st.problems.push(name + ': запись новее этой версии сайта (формат ' + copy.format + ') — не применена и не тронута');
      console.warn('ar.js: camera FOV store: ' + name + ' copy has newer format ' + copy.format + ' — kept, not applied');
    } else if (copy.converted) {
      st.problems.push(name + ': запись без поля format переведена в формат ' + FOV_STORE_FORMAT);
    }
    // негодные записи камер в понятной копии: не применяются и не стираются — о них сказано
    Object.keys(keep || {}).forEach(function (k) {
      var what = describeFovEntry(keep[k]);
      st.problems.push(name + ': у камеры «' + k + '» негодная запись (' + what + ') — не применена и не тронута');
      console.warn('ar.js: camera FOV store: ' + name + ' has an invalid entry for «' + k + '» (' + what + ') — kept, not applied');
    });
  }

  /** Копию можно писать: она понятна или её нет. Испорченную, новую по формату и недоступную код не трогает. */
  function fovCopyWritable(copy) {
    return copy.status === 'ok' || copy.status === 'missing';
  }

  /**
   * Записать общий документ в обе копии (те, что можно писать); негодные записи каждой копии остаются как были. Явное
   * действие по камерам explicitKeys — запись угла (action 'запись') или сброс ('сброс') — заменяет или стирает и их,
   * в обеих копиях; об этом — в состоянии хранения. → { local, idb }: 'записана' | 'ошибка' | 'не тронута'.
   */
  function writeFovCopies(st, explicitKeys, action) {
    var res = { local: 'не тронута', idb: 'не тронута' };
    var dropped = { local: [], idb: [] };
    // копия не записалась — в ней прежние записи: строка в состоянии хранения и в ответе (res.problems); при следующем
    // входе копии сведутся по номеру записи, и отставшую допишет другая
    var what = action + ' камер' + ((explicitKeys || []).length === 1 ? 'ы' : '') + ' «' + (explicitKeys || []).join('», «') + '»';
    function noteFailed(name) {
      var line = name + ': не записалась (' + what + ') — в ней прежние записи; угол действует, при следующем входе её допишет другая копия';
      st.problems.push(line);
      res.problems = (res.problems || []).concat([line]);
    }
    (explicitKeys || []).forEach(function (k) {
      ['local', 'idb'].forEach(function (w) {
        if (Object.prototype.hasOwnProperty.call(st.keep[w], k)) { delete st.keep[w][k]; dropped[w].push(k); }
      });
    });
    function noteDropped(name, w) {
      dropped[w].forEach(function (k) {
        st.problems.push(name + ': негодная запись камеры «' + k + '» ' + (action === 'сброс' ? 'стёрта сбросом' : 'заменена новым углом'));
      });
    }
    if (fovCopyWritable(st.local)) {
      var ldoc = fovCopyTarget(st, 'local');
      res.local = writeLocalFovCopy(ldoc) ? 'записана' : 'ошибка';
      if (res.local === 'записана') { st.local = { status: 'ok', doc: ldoc }; noteDropped('localStorage', 'local'); }
      else noteFailed('localStorage');
    }
    var idbJob = Promise.resolve();
    if (fovCopyWritable(st.idb)) {
      var idoc = fovCopyTarget(st, 'idb');
      idbJob = writeIdbFovCopy(idoc).then(function (ok) {
        res.idb = ok ? 'записана' : 'ошибка';
        if (ok) { st.idb = { status: 'ok', doc: idoc }; noteDropped('IndexedDB', 'idb'); }
        else noteFailed('IndexedDB');
      });
    }
    return idbJob.then(function () { return res; });
  }

  /**
   * Прочитать обе копии угла камер: localStorage — сразу (угол действует с первого кадра), IndexedDB — следом; затем
   * свести их (у каждой камеры — более новая из годных записей) и дописать недостающую или отставшую копию; негодные
   * записи копий остаются в них как были. → состояние хранения.
   */
  function loadFovStore() {
    var local = readLocalFovCopy();
    // keep — негодные записи каждой копии: лежат в ней как были (fovCopyTarget), пока их не заменит явное действие;
    // explicit — углы, записанные (set), пока шло чтение копий
    var st = { doc: mergeFovDocs([local.status === 'ok' ? local.doc : null]), local: local,
      idb: { status: 'reading', doc: null }, keep: { local: invalidFovEntries(local), idb: {} }, explicit: {},
      restored: [], problems: [], ready: null };
    noteFovCopy(st, 'localStorage', local, st.keep.local);
    fovStore = st;
    st.ready = readIdbFovCopy().then(function (idb) {
      st.idb = idb;
      st.keep.idb = invalidFovEntries(idb);
      noteFovCopy(st, 'IndexedDB', idb, st.keep.idb);
      st.doc = mergeFovDocs([local.status === 'ok' ? local.doc : null, idb.status === 'ok' ? idb.doc : null]);
      noteFovConflicts(st, local, idb);
      // угол, записанный, пока шло чтение, — последнее слово для своей камеры: номер записи — больше всех номеров обеих
      // копий, время записи в копии (часы телефона могли идти иначе) его не перебивает
      Object.keys(st.explicit).forEach(function (k) {
        var e = st.explicit[k];
        delete e.seq;
        e.seq = nextFovSeq(st);
        st.doc.cameras[k] = e;
        if (st.doc.forgotten) { delete st.doc.forgotten[k]; if (!Object.keys(st.doc.forgotten).length) delete st.doc.forgotten; }
      });
      st.explicit = null;
      var jobs = [];
      var copies = [['localStorage', 'local'], ['IndexedDB', 'idb']];
      copies.forEach(function (c) {
        var copy = st[c[1]];
        if (!fovCopyWritable(copy)) return;
        var doc = fovCopyTarget(st, c[1]);
        var hasData = Object.keys(doc.cameras).length > 0 || !!doc.forgotten;
        var stale = copy.status === 'ok' && (copy.converted || canonicalFovJson(copy.doc) !== canonicalFovJson(doc));
        if (!(hasData && (copy.status === 'missing' || stale))) return;
        var restoring = copy.status === 'missing';
        jobs.push((c[1] === 'local' ? Promise.resolve(writeLocalFovCopy(doc)) : writeIdbFovCopy(doc)).then(function (ok) {
          if (!ok) { st.problems.push(c[0] + ': не записалась'); return; }
          st[c[1]] = { status: 'ok', doc: doc };
          st.restored.push(c[0] + (restoring ? ': восстановлена из другой копии' : ': дописана до общей'));
        }));
      });
      return Promise.all(jobs).then(function () { return st; });
    }, function (e) {
      st.idb = { status: 'unavailable', doc: null, error: String(e) };
      st.explicit = null;
      return st;
    });
    return st;
  }

  function fovStoreState() {
    return fovStore || loadFovStore();
  }

  /** Сохранённый угол этой камеры, если он годен: { fov, source, at, … } или null. */
  function storedFov() {
    var k = fovKey();
    var e = k && fovStore ? fovStore.doc.cameras[k] : null;
    return validFovEntry(e) ? e : null;
  }

  /** Угол обзора по длинной стороне кадра потока, которым сейчас считаются метки и линии. */
  function currentFovLongDeg() {
    var u = storedFov();
    return u ? u.fov : DEFAULT_FOV_LONG_DEG;
  }

  /**
   * Записать угол обзора камеры (обе копии). key — ключ камеры (cameraFovKey); fov — угол по длинной стороне кадра
   * потока, FOV_MIN_DEG…FOV_MAX_DEG; source — откуда угол: 'auto' (самокалибровка), 'exif', 'webxr', 'user' и т. п.;
   * extra — что ещё сохранить (разброс, число замеров). Угол действует сразу; копии пишутся, когда прочитаны обе.
   * → Promise<{ ok, key, entry, copies: { local, idb } } | { ok: false, reason }>.
   */
  function setCameraFov(key, fov, source, extra) {
    if (!key || typeof key !== 'string') return Promise.resolve({ ok: false, key: key || null, reason: 'нет ключа камеры' });
    if (!(typeof fov === 'number' && fov >= FOV_MIN_DEG && fov <= FOV_MAX_DEG)) {
      return Promise.resolve({ ok: false, key: key, reason: 'угол вне ' + FOV_MIN_DEG + '…' + FOV_MAX_DEG + '°' });
    }
    var st = fovStoreState();
    var entry = Object.assign({}, extra && typeof extra === 'object' ? extra : {},
      { fov: Math.round(fov * 100) / 100, source: String(source || 'unknown'), at: new Date().toISOString() });
    delete entry.seq;
    st.doc.cameras[key] = entry;
    if (st.explicit) st.explicit[key] = entry;
    return st.ready.then(function () {
      // явная запись — последнее слово для этой камеры, какое бы время ни стояло в копиях: номер записи — больше всех
      // номеров обеих копий; в обеих копиях — новая запись (и вместо негодной, если была); отметка сброса снята
      if (!fovEntrySeq(entry)) entry.seq = nextFovSeq(st);
      st.doc.cameras[key] = entry;
      if (st.doc.forgotten) { delete st.doc.forgotten[key]; if (!Object.keys(st.doc.forgotten).length) delete st.doc.forgotten; }
      return writeFovCopies(st, [key], 'запись').then(function (copies) { return fovAnswer({ ok: true, key: key, entry: cloneJson(entry) }, copies); });
    });
  }

  /** Номер следующей явной записи или сброса: на 1 больше всех номеров (общий документ и обе копии как прочитаны). */
  function nextFovSeq(st) {
    return maxFovSeq([st.doc, st.local && st.local.doc, st.idb && st.idb.doc]) + 1;
  }

  /** Ответ записи или сброса: копии и, если какая-то не записалась, — строки о ней (problems). */
  function fovAnswer(base, copies) {
    var problems = copies.problems || [];
    delete copies.problems;
    base.copies = copies;
    base.problems = problems;
    return base;
  }

  /**
   * Стереть угол камеры — только по явному действию человека (сброс): из общего документа и из обеих копий, и годную, и
   * негодную запись. → Promise<{ ok, key, removed, copies }>.
   */
  function forgetCameraFov(key) {
    var st = fovStoreState();
    return st.ready.then(function () {
      var has = function (m) { return Object.prototype.hasOwnProperty.call(m, key); };
      if (!key || !(has(st.doc.cameras) || has(st.keep.local) || has(st.keep.idb))) return { ok: true, key: key || null, removed: false };
      delete st.doc.cameras[key];
      // отметка сброса с номером: копия, где сброс не записался, при следующем входе угол не вернёт
      st.doc.forgotten = st.doc.forgotten || {};
      st.doc.forgotten[key] = { seq: nextFovSeq(st), at: new Date().toISOString() };
      return writeFovCopies(st, [key], 'сброс').then(function (copies) { return fovAnswer({ ok: true, key: key, removed: true }, copies); });
    });
  }

  /** Состояние хранения для журнала: копии, что восстановлено, что не так. */
  function fovStoreStatus() {
    var st = fovStore;
    if (!st) return null;
    return { format: FOV_STORE_FORMAT, local: st.local.status, idb: st.idb.status, cameras: Object.keys(st.doc.cameras),
      restored: st.restored.slice(), problems: st.problems.slice() };
  }

  /* ==========================================================================
     Лупа на время калибровки: зум камеры (если он есть, до CAMERA_ZOOM_MAX) и увеличение картинки на экране вокруг
     центра. Курс калибровки от лупы не зависит: центр кадра и датчики те же. Метки и линии, если они видны при лупе,
     считаются с фокусом × увеличение (currentZoom).
     ========================================================================== */
  function setMagnifier(k) {
    magnifier = MAGNIFIER_STEPS.indexOf(k) >= 0 ? k : 1;
    var cam = 1;
    if (zoomState.supported) cam = Math.max(1, Math.min(magnifier, CAMERA_ZOOM_MAX, zoomState.max / zoomState.base));
    zoomState.screen = magnifier / cam;
    setCameraZoom(zoomState.base * cam);
    if (elVideo) elVideo.style.transform = zoomState.screen > 1 ? 'scale(' + zoomState.screen + ')' : '';
    magnifierButtons.forEach(function (btn) {
      btn.textContent = '🔍 ' + magnifier + '×';
      btn.classList.toggle('active', magnifier > 1);
    });
  }

  function setCameraZoom(z) {
    if (!zoomState.supported) return;
    var track = videoTrack(cameraStream);
    if (!track || Math.abs(z - zoomState.requested) < 1e-6) return;
    zoomState.requested = z;
    var session = arSession;
    Promise.resolve().then(function () { return track.applyConstraints({ advanced: [{ zoom: z }] }); }).catch(function (e) {
      console.warn('ar.js: camera zoom error', e);
      if (session !== arSession || !active) return;
      // зум камеры не вышел — лупа дальше только увеличивает картинку на экране
      zoomState.supported = false;
      zoomState.requested = zoomState.base;
      setMagnifier(magnifier);
    });
  }

  /** Во сколько раз картинка на экране крупнее обычной: зум камеры (по настройкам дорожки) × увеличение на экране. */
  function currentZoom() {
    var cam = 1;
    if (zoomState.supported) {
      // настройка дорожки меняется, когда камера приняла зум: до того картинка ещё прежняя
      var z = trackSettings(videoTrack(cameraStream)).zoom;
      if (z > 0 && zoomState.base > 0) cam = z / zoomState.base;
    }
    return cam * (zoomState.screen || 1);
  }

  function onMagnifierClick() {
    var i = MAGNIFIER_STEPS.indexOf(magnifier);
    setMagnifier(MAGNIFIER_STEPS[(i + 1) % MAGNIFIER_STEPS.length]);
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
    if (calibState === 'calibrating') updateLiveDelta(false);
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
    // Без места не посчитать ни Солнце с Луной, ни азимут на метку карты; азимуту ориентира числом место не нужно.
    if (!getGpsCoords() && targetNeedsPlace(selectedCalibTarget)) {
      return 'Нет координат — обновите по сети или введите вручную в Модуле 2';
    }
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

  /** Нужно ли цели место наблюдателя. Цель не выбрана — нужно: так строка состояния и говорит до выбора. */
  function targetNeedsPlace(id) {
    return !(id === 'landmark' && landmark && landmark.kind === 'azimuth');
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
    updateCalibTargetsAvailability();
  }

  function showCalibPanel(visible) {
    if (elCalibPanel) elCalibPanel.hidden = !visible;
    if (elRecalibBtn) elRecalibBtn.hidden = visible;
  }

  function clearCelestialAvailTimer() {
    if (celestialAvailTimerId) { clearInterval(celestialAvailTimerId); celestialAvailTimerId = null; }
  }

  /**
   * Где цель калибровки сейчас: { azimuth, elevation } или null — цель недоступна (нет места, нет ориентира).
   * coords — место из GPS-сервиса (с точностью и источником: они нужны ориентиру).
   */
  function targetPosition(id, coords, now) {
    var t = CALIB_TARGETS[id];
    if (!t) return null;
    if (t.sky && !coords) return null;
    var obs = coords ? { latitude: coords.latitude, longitude: coords.longitude,
      accuracy: coords.accuracy, source: coords.source } : null;
    return t.azEl(obs, now || new Date());
  }

  /**
   * Цели калибровки сейчас: [{ id, sky, azimuth, elevation, available, … }] — где цель и можно ли по ней калибровать.
   * Тела на небе — выше порога над горизонтом, без места их нет в списке. Ориентир — всегда в списке: годен ли он
   * (выбран, место достаточно точное, отсюда), где он (азимут, расстояние) и что сказать человеку — assessLandmark.
   */
  function getCalibTargetStates() {
    var coords = getGpsCoords();
    var now = new Date();
    var out = [];
    Object.keys(CALIB_TARGETS).forEach(function (id) {
      var t = CALIB_TARGETS[id];
      if (t.sky && !coords) return;
      var pos = targetPosition(id, coords, now);
      var st = {
        id: id,
        sky: !!t.sky,
        azimuth: pos ? pos.azimuth : null,
        elevation: pos ? pos.elevation : null,
        // порог высоты — только для тел на небе: ориентир стоит около 0° над горизонтом
        available: t.sky ? pos.elevation > CELESTIAL_ELEVATION_THRESHOLD : !!pos
      };
      if (!t.sky) {
        var a = assessLandmark(landmark, coords);
        st.kind = a.kind;
        st.distance = a.distance;
        st.block = a.block;
        st.warnings = a.warnings.slice();
      }
      out.push(st);
    });
    return out;
  }

  function updateCalibTargetsAvailability() {
    bindLandmarkPlace(getGpsCoords());
    var states = getCalibTargetStates();
    var byId = {};
    var skyKnown = false;
    var skyAvailable = false;
    states.forEach(function (s) {
      byId[s.id] = s;
      if (s.sky) {
        skyKnown = true;
        if (s.available) skyAvailable = true;
      }
    });

    calibTargetButtons.forEach(function (btn) {
      var s = byId[btn.dataset.calibTarget];
      // Кнопка ориентира доступна всегда: без годного ориентира она открывает выбор на карте
      btn.disabled = !s || (s.sky && !s.available);
    });
    if (selectedCalibTarget && !(byId[selectedCalibTarget] && byId[selectedCalibTarget].available)) {
      selectedCalibTarget = null;
    }
    syncTargetSelection();
    updateCalibCrosshair();
    updateLandmarkUi(byId.landmark || null);

    // Солнце и Луна под горизонтом (место известно): сказать, что есть калибровка по карте
    if (elCalibNoTargets) elCalibNoTargets.hidden = !skyKnown || skyAvailable;
    updateFixButton();
    updateLiveDelta(true);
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
    // «Карта» без годного ориентира — сразу выбор ориентира на карте
    if (!CALIB_TARGETS[id].sky && !targetPosition(id, getGpsCoords())) {
      openPicker('pick');
      return;
    }
    selectedCalibTarget = (selectedCalibTarget === id) ? null : id;
    updateCalibTargetsAvailability();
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

  /**
   * Курс оси камеры по датчику — без поправки калибровки: азимут её оси в мире по полной матрице, а не по одному
   * углу alpha (alpha меняется и от наклона телефона вбок). Матрица собирается заново из нынешних углов датчика:
   * хранимая могла остаться от прошлой калибровки («Калиб.» обнуляет поправку, а матрица до нового события
   * датчика — прежняя). Склонение входит в курс и в матрицу кадра одинаково и сокращается.
   * Одна формула для «Зафиксировать», живой разности в панели и подруливания по карте.
   */
  function sensorHeading() {
    computeOrientationMatrix(sensorState.alpha - magneticDeclination, sensorState.beta, sensorState.gamma, headingMatrix);
    var sensorAz = cameraAxisAzimuth(headingMatrix);
    return sensorAz;
  }

  /** Высота оси камеры над горизонтом, градусы: z оси камеры в мире = −m8. От поправки курса не зависит. */
  function cameraAxisElevation(m) {
    return Math.asin(Math.max(-1, Math.min(1, -m[8]))) * RAD;
  }

  /**
   * Калибровка: ось камеры сейчас смотрит на азимут trueAzimuth. Поправка курса = trueAzimuth − курс оси камеры
   * по датчику (sensorHeading), к ±180°. targetId — цель; у ориентира запоминается, где рисовать его метку.
   */
  function applyCalibration(trueAzimuth, targetId) {
    var sensorAz = sensorHeading();
    calibrationDelta = trueAzimuth - sensorAz;
    if (calibrationDelta > 180) calibrationDelta -= 360;
    if (calibrationDelta < -180) calibrationDelta += 360;

    landmarkFix = null;
    if (targetId === 'landmark') {
      var a = assessLandmark(landmark, getGpsCoords());
      if (a.usable) {
        // метка ориентира — на его азимуте; высота — где был прицел (ось камеры) в момент нажатия
        landmarkFix = { azimuth: a.azimuth, elevation: cameraAxisElevation(headingMatrix), distance: a.distance };
      }
    }

    refreshOrientationMatrix();
    clearCelestialAvailTimer();
    setMagnifier(1);                // после «Зафиксировать» вид обычный
    enterRendering();
  }

  function onFixCalibration() {
    if (!isReadyToCalibrate() || !selectedCalibTarget) return;
    var target = CALIB_TARGETS[selectedCalibTarget];
    if (!target) return;
    var truePos = targetPosition(selectedCalibTarget, getGpsCoords(), new Date());
    if (!truePos) return;
    if (navigator.vibrate) navigator.vibrate(50);
    applyCalibration(truePos.azimuth, selectedCalibTarget);
  }

  /* ==========================================================================
     Живая разность до «Зафиксировать»: азимут цели минус курс оси камеры по датчику — то, что станет поправкой.
     Прицел на цели — число держится на месте; скачет — компас неспокоен.
     ========================================================================== */
  function updateLiveDelta(force) {
    if (!elCalibDelta) return;
    var now = Date.now();
    if (!force && now - lastLiveDeltaAt < LIVE_DELTA_MS) return;
    lastLiveDeltaAt = now;
    var pos = (active && calibState === 'calibrating' && selectedCalibTarget && sensorReady)
      ? targetPosition(selectedCalibTarget, getGpsCoords(), new Date(now)) : null;
    if (!pos) {
      elCalibDelta.hidden = true;
      return;
    }
    var heading = sensorHeading();
    var delta = wrap180(pos.azimuth - heading);
    elCalibDelta.textContent = 'Азимут цели ' + formatDeg(pos.azimuth) + ' · камера ' + formatDeg(heading) +
      ' · разница ' + (delta >= 0 ? '+' : '−') + formatDeg(Math.abs(delta));
    elCalibDelta.hidden = false;
  }

  /* ==========================================================================
     Ориентир «по карте»: годен ли он для калибровки и что сказать человеку
     ========================================================================== */
  function wrap180(x) { return ((x + 180) % 360 + 360) % 360 - 180; }
  function norm360(x) { return ((x % 360) + 360) % 360; }

  /** 123.44 → «123,4°» */
  function formatDeg(x) { return x.toFixed(1).replace('.', ',') + '°'; }

  /** Ошибка азимута при сдвиге точки на shiftM метров на расстоянии distM: «0,29°», «5,7°», «76°» */
  function errorDegText(shiftM, distM) {
    var e = Math.atan(shiftM / distM) * RAD;
    return (e < 1 ? e.toFixed(2) : e < 10 ? e.toFixed(1) : String(Math.round(e))).replace('.', ',') + '°';
  }

  /** 856 → «856 м», 1234 → «1,23 км», 12345 → «12,3 км» */
  function formatDistance(m) {
    if (m < 1000) return Math.round(m) + ' м';
    var km = m / 1000;
    return (km < 10 ? km.toFixed(2) : km < 100 ? km.toFixed(1) : String(Math.round(km))).replace('.', ',') + ' км';
  }

  /** Точность места: 5 → «±5 м», 5000 → «±5 км», 1500 → «±1,5 км» */
  function formatAccuracy(acc) {
    if (acc < 1000) return '±' + Math.round(acc) + ' м';
    var km = acc / 1000;
    return '±' + (Math.abs(km - Math.round(km)) < 0.05 ? String(Math.round(km)) : km.toFixed(1).replace('.', ',')) + ' км';
  }

  /** Источник и точность места: «GPS ±5 м», «сеть ±5 км», «вручную» */
  function placeText(coords) {
    if (!coords) return '';
    var names = { gps: 'GPS', network: 'сеть', manual: 'вручную', cached: 'кеш' };
    var src = names[coords.source] || (coords.source ? String(coords.source) : 'место');
    return coords.accuracy > 0 ? src + ' ' + formatAccuracy(coords.accuracy) : src;
  }

  /**
   * Годен ли ориентир lm для калибровки с места coords (из GPS-сервиса) и что сказать человеку.
   * → { kind, usable, azimuth, distance, moved, place, block — почему нельзя, warnings — о чём предупредить }.
   * Метка на карте: азимут и расстояние — обратная задача на эллипсоиде от нынешнего места до метки; нельзя без места,
   * при месте хуже LANDMARK_ACC_MAX_M (и «по сети») и если отсюда до места выбора дальше LANDMARK_MOVE_M.
   * Азимут числом: годен без места; нельзя, если отсюда до места выбора дальше LANDMARK_MOVE_M (место выбора — место
   * при вводе или первое появившееся после, bindLandmarkPlace).
   */
  function assessLandmark(lm, coords) {
    var res = { kind: lm ? lm.kind : null, usable: false, azimuth: null, distance: null, moved: null,
      text: '', place: placeText(coords), block: '', warnings: [] };
    if (!lm) {
      res.block = 'Ориентир не выбран.';
      return res;
    }
    var Geo = window.SatContactMapGeo;
    if (lm.from && coords && Geo) {
      var mv = Geo.inverseGeodesic(lm.from.lat, lm.from.lon, coords.latitude, coords.longitude);
      res.moved = mv ? mv.distance : null;
    }
    if (res.moved != null && res.moved > LANDMARK_MOVE_M) {
      res.block = (lm.kind === 'azimuth' ? 'Азимут введён' : 'Ориентир выбран') + ' в ' + formatDistance(res.moved) +
        ' отсюда — выберите его заново.';
      return res;
    }
    if (lm.kind === 'azimuth') {
      res.azimuth = norm360(lm.azimuth);
      res.text = 'азимут ' + formatDeg(res.azimuth) + ' (числом)';
      res.usable = true;
      return res;
    }
    if (!coords) {
      res.block = 'Нет координат — азимут на метку не посчитать. Дождитесь места или введите азимут числом.';
      return res;
    }
    if (!Geo) {
      res.block = 'Нет расчёта карты (map-geo.js не загрузился).';
      return res;
    }
    var g = Geo.inverseGeodesic(coords.latitude, coords.longitude, lm.lat, lm.lon);
    if (!g || !(g.distance >= 1)) {
      res.block = 'Метка стоит там же, где вы: выберите предмет вдали.';
      return res;
    }
    res.azimuth = g.azimuth1;
    res.distance = g.distance;
    res.text = 'азимут ' + formatDeg(g.azimuth1) + ' · ' + formatDistance(g.distance);
    var acc = coords.accuracy > 0 ? coords.accuracy : null;
    if (acc != null && acc > LANDMARK_ACC_MAX_M) {
      res.block = 'Место известно лишь с точностью ' + formatAccuracy(acc) +
        (coords.source === 'network' ? ' (по сети)' : '') + ': по метке на карте ошибка до ' +
        errorDegText(acc, g.distance) + '. Включите GPS и дождитесь точного места — или введите азимут числом.';
      return res;
    }
    if (acc == null) {
      res.warnings.push('Точность места неизвестна' + (coords.source === 'manual' ? ' (введено вручную)' : '') +
        ': ошибка места 10 м даст ' + errorDegText(10, g.distance) + '.');
    } else if (acc > LANDMARK_ACC_GOOD_M) {
      res.warnings.push('Место известно с точностью ' + formatAccuracy(acc) + ': ошибка азимута до ' +
        errorDegText(acc, g.distance) + '.');
    }
    if (g.distance < LANDMARK_NEAR_M) {
      res.warnings.push('Ориентир ближе 1 км: сдвиг снимка или места на ' + LANDMARK_SHIFT_M + ' м даёт ошибку ' +
        errorDegText(LANDMARK_SHIFT_M, g.distance) + ' — лучше предмет дальше.');
    }
    res.usable = true;
    return res;
  }

  /**
   * Азимут числом, введённый без места: местом выбора становится первое место, что появилось после ввода, — дальше
   * то же правило «ушёл дальше LANDMARK_MOVE_M — не предлагается». Пока места нет, в панели — предупреждение.
   */
  function bindLandmarkPlace(coords) {
    if (!landmark || landmark.from || !coords) return;
    landmark.from = { lat: coords.latitude, lon: coords.longitude, accuracy: coords.accuracy, source: coords.source };
  }

  function landmarkButton() {
    for (var i = 0; i < calibTargetButtons.length; i++) {
      if (calibTargetButtons[i].dataset.calibTarget === 'landmark') return calibTargetButtons[i];
    }
    return null;
  }

  /** Кнопка ориентира и строка о нём в панели калибровки; st — состояние цели из getCalibTargetStates. */
  function updateLandmarkUi(st) {
    var btn = landmarkButton();
    if (btn) {
      var text = '🗺️ Карта';
      if (st && st.available) {
        text = '🗺️ ' + Math.round(st.azimuth) % 360 + '°' +
          (st.kind === 'point' ? ' · ' + formatDistance(st.distance) : ' (число)');
      }
      if (btn.textContent !== text) btn.textContent = text;
    }
    if (!elCalibLandmarkRow) return;
    var show = !!(st && st.available && selectedCalibTarget === 'landmark' && calibState === 'calibrating');
    elCalibLandmarkRow.hidden = !show;
    if (!show) return;
    var coords = getGpsCoords();
    var info = 'Ориентир: азимут ' + formatDeg(st.azimuth);
    if (st.kind === 'point') {
      info += ' · ' + formatDistance(st.distance) + (coords ? ' · место ' + placeText(coords) : '');
    } else {
      info += ' (введён числом)';
    }
    if (elCalibLandmarkInfo) elCalibLandmarkInfo.textContent = info;
    var warns = (st.warnings || []).slice();
    if (st.kind === 'azimuth' && !coords) {
      warns.push('Нет координат: по азимуту числом калибровать можно, спутники появятся, когда место определится.');
    }
    if (elCalibLandmarkWarn) {
      elCalibLandmarkWarn.textContent = warns.join(' ');
      elCalibLandmarkWarn.hidden = !warns.length;
    }
  }

  /* ==========================================================================
     Выбор ориентира и подруливание — на карте модуля 2 поверх AR (app.js: window.openLandmarkPicker).
     AR при этом не останавливается: камера, датчики и место продолжают работать.
     ========================================================================== */
  function openPicker(mode) {
    if (!active || calibState !== 'calibrating' || typeof window.openLandmarkPicker !== 'function') return false;
    var session = arSession;
    return !!window.openLandmarkPicker({
      mode: mode,                   // 'pick' — выбрать ориентир; 'steer' — подрулить лучом
      landmark: landmark ? JSON.parse(JSON.stringify(landmark)) : null,
      // годен ли ориентир отсюда: новая метка или число (место выбора — нынешнее); без аргумента — нынешний ориентир
      assess: function (candidate) { return assessLandmark(candidate || landmark, getGpsCoords()); },
      // курс оси камеры по датчику без поправки — для луча подруливания; null — датчики ещё молчат
      heading: function () { return (active && sensorReady) ? sensorHeading() : null; },
      // откуда место и с какой точностью: «GPS ±5 м»
      place: function () { return placeText(getGpsCoords()); },
      onClose: function (result) { onPickerClosed(session, result); }
    });
  }

  /** Карта закрыта: result — { kind: 'point', lat, lon, sourceId } | { kind: 'azimuth', azimuth } |
   *  { kind: 'steer', offset } | null (отмена). */
  function onPickerClosed(session, result) {
    if (session !== arSession || !active || calibState !== 'calibrating') return;
    if (result && (result.kind === 'point' || result.kind === 'azimuth')) {
      var c = getGpsCoords();
      landmark = {
        kind: result.kind,
        lat: result.kind === 'point' ? result.lat : null,
        lon: result.kind === 'point' ? result.lon : null,
        azimuth: result.kind === 'azimuth' ? norm360(result.azimuth) : null,
        from: c ? { lat: c.latitude, lon: c.longitude, accuracy: c.accuracy, source: c.source } : null,
        at: Date.now(),
        sourceId: result.sourceId || null
      };
      if (targetPosition('landmark', c)) selectedCalibTarget = 'landmark';
    } else if (result && result.kind === 'steer') {
      if (applySteer(result.offset)) return;
    }
    updateCalibButtons();
  }

  /**
   * Подруливание: на карте луч от своей точки = курс оси камеры по датчику + поворот (кнопки ±1°, ±5°). Телефон
   * смотрит на ориентир, луч доведён до ориентира — значит, настоящий курс камеры = курс по датчику + поворот:
   * та же калибровка, что «Зафиксировать», поправка курса равна повороту.
   */
  function applySteer(offset) {
    if (!isFinite(offset) || !isReadyToCalibrate()) return false;
    if (navigator.vibrate) navigator.vibrate(50);
    applyCalibration(sensorHeading() + offset, landmark ? 'landmark' : null);
    return true;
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
    landmarkFix = null;
    setMagnifier(1);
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
    } else {
      refreshLandmarkFix();
    }

    recomputePositions();
    // Строка АЗ/ЭЛ — после пересчёта: в ней положение из этого же такта
    updateHud();
    // метка угла (ключ камеры мог смениться: другой размер потока) и подсказка под «Замерить» на этот вход
    updateFovLabel();
    decideFovNote();
  }

  /**
   * Метка ориентира после калибровки: азимут на метку карты пересчитывается от нынешнего места (место уточнилось
   * или человек отошёл на несколько шагов); высота — та, что была у прицела при «Зафиксировать».
   */
  function refreshLandmarkFix() {
    if (!landmarkFix || !landmark || landmark.kind !== 'point') return;
    var a = assessLandmark(landmark, getGpsCoords());
    if (!a.usable) return;
    landmarkFix.azimuth = a.azimuth;
    landmarkFix.distance = a.distance;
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
        // камера: угол обзора по длинной стороне кадра (сохранённый для этой камеры или обычный) и размер кадра потока
        // сейчас (0 — ещё неизвестен); zoom — во сколько раз картинка крупнее обычной (лупа)
        fovLongDeg: currentFovLongDeg(),
        streamWidth: elVideo ? elVideo.videoWidth : 0,
        streamHeight: elVideo ? elVideo.videoHeight : 0,
        zoom: currentZoom(),
        // набор AR: по месту спутника в нём выбирается цвет — один у метки и у линии
        noradIds: currentNoradIds,
        // метка ориентира после калибровки по нему: видно, легла ли она на предмет
        landmark: landmarkFix ? {
          azimuth: landmarkFix.azimuth,
          elevation: landmarkFix.elevation,
          label: 'Ориентир' + (landmarkFix.distance ? ' · ' + formatDistance(landmarkFix.distance) : '')
        } : null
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

    // откуда место и с какой точностью: «GPS ±5 м», «сеть ±5 км», «вручную»
    if (elArGpsSrc) elArGpsSrc.textContent = coords ? placeText(coords) : '';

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
      bindLandmarkPlace(c);           // азимут числом, введённый без места, — к первому появившемуся месту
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
    if (elCalibLandmarkEdit) elCalibLandmarkEdit.addEventListener('click', onLandmarkEditClick);
    if (elCalibLandmarkSteer) elCalibLandmarkSteer.addEventListener('click', onLandmarkSteerClick);
    if (elArGpsNetBtn) elArGpsNetBtn.addEventListener('click', onArNetworkBtnClick);
    magnifierButtons.forEach(function (btn) { btn.addEventListener('click', onMagnifierClick); });
    measureHandlers().forEach(function (h) { if (h[0]) h[0].addEventListener('click', h[1]); });
  }

  /** Кнопки замера угла и их обработчики: [элемент, обработчик]. */
  function measureHandlers() {
    return [[elMeasureBtn, startMeasure], [elFovLabel, openFovCard], [elFovNote, hideFovNote], [elFovRemeasure, startMeasure],
      [elFovReset, onFovResetAsk], [elFovClose, closeFovCard], [elFovResetYes, onFovResetYes], [elFovResetNo, onFovResetNo],
      [elMeasureCancel, onMeasureCancel], [elMeasureClose, onMeasureClose]];
  }

  function onLandmarkEditClick() { openPicker('pick'); }
  function onLandmarkSteerClick() { openPicker('steer'); }

  /* ==========================================================================
     Замер угла камеры (задача 5-11): «Замерить» и метка угла — в правой колонке AR (только в AR); метка оранжевая —
     угол этой камеры не измерен (обычный), зелёная — замерен; нажатие на метку — карточка угла («Перемерить»,
     «Сбросить»). Замер идёт на потоке AR (модуль camera-calib.js своей камеры не открывает), лупа на время замера — 1×.
     Удался и ключ камеры тот же, что у AR, — угол сразу пишется в хранение (source 'auto'), без вопроса «было — стало».
     Не удался — одно напоминание под «Замерить» при следующем входе. Камера сменилась (другой ключ, угол для неё не
     измерен) — метка оранжевая и одна подсказка. Угол прежней камеры не стирается. «Отмена» — ничего не пишется.
     ========================================================================== */
  // элементы: метка угла и «Замерить» в правой колонке, подсказка под ними, карточка угла, экран замера (cacheDom);
  // объявлены здесь, а не в начале файла: строки до computeOrientationMatrix не сдвигаются (эталоны приборов SatView
  // печатают её место в файле — tools/stage5/sv-checks/compare_ref.sh)
  let elFovBlock, elFovLabel, elMeasureBtn, elFovNote;
  let elFovCard, elFovCardText, elFovCardCamera, elFovCardMsg, elFovCardActions, elFovRemeasure, elFovReset, elFovClose;
  let elFovConfirm, elFovConfirmText, elFovResetYes, elFovResetNo;
  let elMeasure, elMeasureTitle, elMeasureText, elMeasureStatus, elMeasureHold, elMeasureGauge, elMeasureGaugeBand;
  let elMeasureGaugeMark, elMeasureHint, elMeasureCancel, elMeasureClose;
  let measureRun = null;            // идущий замер угла: { run — start() модуля 5-11, session — номер входа, panel — была ли видна панель калибровки }
  let measureEntry = null;          // этот вход: { noteDecided — подсказка под «Замерить» уже решена }
  let measureNoteTimerId = null;
  const FOV_REMIND_KEY = 'satcontact_ar_fov_remind';   // '1' — замер не удался: напомнить при следующем входе (один раз)
  const FOV_HINTED_KEY = 'satcontact_ar_fov_hinted';   // ключи камер, о смене на которые уже подсказано: ["ключ", …]
  const FOV_NOTE_MS = 30000;                           // подсказка под «Замерить» видна столько (или до нажатия)
  const MEASURE_ZOOM_WAIT_MS = 1500;                   // сколько ждать, пока камера примет зум 1× перед замером
  const MT = {
    label: 'Угол {fov}',
    remind: 'Угол камеры не измерен — нажмите «Замерить» днём, наведя на дома вдали.',
    keyChanged: 'Камера сменилась — для неё угол не измерен. Нажмите «Замерить» днём, наведя на дома вдали.',
    noModule: 'Замер угла недоступен: страница загрузилась не полностью. Обновите её.',
    noCamera: 'Камера ещё не включилась — подождите и нажмите «Замерить» снова.',
    cardMeasured: 'Угол обзора камеры: {fov} — замерен {date}.',
    cardAcc: 'Точность меток у края кадра — около ±{e}.',
    cardOther: 'Угол обзора камеры: {fov} — {source}, {date}.',
    cardDefault: 'Угол обзора камеры: {fov} — обычный, для этой камеры не измерен.',
    cardCamera: 'Камера: {label}, кадр {size}.',
    cardNoCamera: 'Камера ещё не включилась.',
    remeasure: 'Перемерить',
    measure: 'Замерить',
    resetAsk: 'Сбросить замеренный угол этой камеры? Будет обычный {def}.',
    resetDone: 'Угол сброшен: обычный {def}.',
    resetPartly: 'Угол сброшен, но не во всех копиях хранения: {p}',
    resetFail: 'Сбросить не вышло: {r}.',
    saved: 'Угол сохранён — метки уже по нему.',
    savedPartly: 'Угол действует, но одна из двух копий хранения не записалась: {p}',
    notSavedKey: 'Камера AR сменилась во время замера — угол не сохранён. Начните снова.',
    notSaved: 'Угол не сохранён: {r}.'
  };
  const FOV_SOURCE_NAMES = { exif: 'по данным снимка', webxr: 'по данным WebXR', user: 'задан вручную' };

  function fmtT(s, o) {
    return String(s).replace(/\{(\w+)\}/g, function (m, k) { return o && o[k] != null ? String(o[k]) : m; });
  }

  function readUiFlag(key) {
    try { return window.localStorage ? window.localStorage.getItem(key) : null; } catch (e) { return null; }
  }

  function writeUiFlag(key, value) {
    try {
      if (!window.localStorage) return;
      if (value == null) window.localStorage.removeItem(key); else window.localStorage.setItem(key, value);
    } catch (e) { /* хранилища нет — напоминание не сохранится, только и всего */ }
  }

  function vibrate(pattern) {
    try { if (navigator.vibrate) navigator.vibrate(pattern); } catch (e) { /* телефон не умеет */ }
  }

  /** Метка угла: угол, которым сейчас считаются метки; зелёная — замерен (есть запись этой камеры), оранжевая — обычный. */
  function updateFovLabel() {
    if (!elFovLabel) return;
    var u = storedFov();
    elFovLabel.textContent = fmtT(MT.label, { fov: formatDeg(currentFovLongDeg()) });
    elFovLabel.classList.toggle('ar-view__fov-label--measured', !!u);
    elFovLabel.classList.toggle('ar-view__fov-label--default', !u);
    elFovLabel.title = u ? 'Угол камеры замерен: ' + formatDeg(u.fov) : 'Угол камеры не измерен (обычный)';
    if (elMeasureBtn) elMeasureBtn.disabled = !!measureRun;
  }

  function showFovNote(text, ms) {
    if (!elFovNote) return;
    elFovNote.textContent = text;
    elFovNote.hidden = false;
    if (measureNoteTimerId) clearTimeout(measureNoteTimerId);
    measureNoteTimerId = setTimeout(hideFovNote, ms || FOV_NOTE_MS);
  }

  function hideFovNote() {
    if (measureNoteTimerId) { clearTimeout(measureNoteTimerId); measureNoteTimerId = null; }
    if (elFovNote) { elFovNote.hidden = true; elFovNote.textContent = ''; }
  }

  /**
   * Подсказка под «Замерить» на этот вход — один раз, когда известны ключ камеры и обе копии хранения: угол не измерен и
   * прошлый замер не удался — напоминание (флаг снимается: при следующем входе его нет); угол не измерен, а у других
   * камер замер есть — камера сменилась: подсказка один раз для этого ключа.
   */
  function decideFovNote() {
    if (!measureEntry || measureEntry.noteDecided || measureEntry.deciding || measureRun) return;
    var key = fovKey();
    if (!key || !fovStore) return;
    measureEntry.deciding = true;
    var entry = measureEntry, session = arSession;
    fovStore.ready.then(function () {
      if (entry !== measureEntry || session !== arSession || !active) return;
      entry.noteDecided = true;
      updateFovLabel();
      var k = fovKey();
      if (!k || storedFov()) { writeUiFlag(FOV_REMIND_KEY, null); return; }
      if (readUiFlag(FOV_REMIND_KEY) === '1') {
        writeUiFlag(FOV_REMIND_KEY, null);   // напоминание — один раз: при следующем входе его уже нет
        showFovNote(MT.remind);
        return;
      }
      var others = Object.keys(fovStore.doc.cameras).filter(function (x) { return x !== k; });
      if (!others.length) return;
      var hinted = [];
      try { hinted = JSON.parse(readUiFlag(FOV_HINTED_KEY) || '[]'); } catch (e) { hinted = []; }
      if (!Array.isArray(hinted)) hinted = [];
      if (hinted.indexOf(k) >= 0) return;
      hinted.push(k);
      writeUiFlag(FOV_HINTED_KEY, JSON.stringify(hinted.slice(-20)));
      showFovNote(MT.keyChanged);
    });
  }

  /* ---------- карточка угла ---------- */
  function renderFovCard(msg) {
    var u = storedFov();
    var fov = formatDeg(currentFovLongDeg());
    var lines = [];
    if (u) {
      var date = typeof u.at === 'string' && u.at ? new Date(u.at).toLocaleDateString('ru-RU') : '—';
      var src = u.source || 'user';
      if (src === 'auto') lines.push(fmtT(MT.cardMeasured, { fov: fov, date: date }));
      else lines.push(fmtT(MT.cardOther, { fov: fov, source: FOV_SOURCE_NAMES[src] || src, date: date }));
      if (typeof u.edgeErrDeg === 'number') lines.push(fmtT(MT.cardAcc, { e: formatDeg(Math.max(0.1, u.edgeErrDeg)) }));
    } else {
      lines.push(fmtT(MT.cardDefault, { fov: fov }));
    }
    elFovCardText.textContent = lines.join(' ');
    var s = streamSize();
    elFovCardCamera.textContent = s.w > 0 ? fmtT(MT.cardCamera, { label: cameraLabel() || 'без названия',
      size: Math.max(s.w, s.h) + '×' + Math.min(s.w, s.h) }) : MT.cardNoCamera;
    elFovRemeasure.textContent = u ? MT.remeasure : MT.measure;
    elFovReset.hidden = !u;
    elFovCardMsg.textContent = msg || '';
    elFovCardMsg.hidden = !msg;
  }

  function openFovCard() {
    if (!elFovCard || measureRun) return;
    hideFovNote();
    elFovConfirm.hidden = true;
    elFovCardActions.hidden = false;
    renderFovCard('');
    elFovCard.hidden = false;
  }

  function closeFovCard() {
    if (elFovCard) elFovCard.hidden = true;
  }

  function onFovResetAsk() {
    elFovConfirmText.textContent = fmtT(MT.resetAsk, { def: formatDeg(DEFAULT_FOV_LONG_DEG) });
    elFovConfirm.hidden = false;
    elFovCardActions.hidden = true;
  }

  function onFovResetNo() {
    elFovConfirm.hidden = true;
    elFovCardActions.hidden = false;
  }

  function onFovResetYes() {
    var key = fovKey(), session = arSession;
    elFovConfirm.hidden = true;
    elFovCardActions.hidden = false;
    if (!key) { renderFovCard(fmtT(MT.resetFail, { r: 'камера ещё не включилась' })); return; }
    forgetCameraFov(key).then(function (r) {
      if (session !== arSession || !active) return;
      updateFovLabel();
      var msg = r && r.ok ? (r.problems && r.problems.length ? fmtT(MT.resetPartly, { p: r.problems.join('; ') }) :
        fmtT(MT.resetDone, { def: formatDeg(DEFAULT_FOV_LONG_DEG) })) : fmtT(MT.resetFail, { r: (r && r.reason) || 'ошибка' });
      renderFovCard(msg);
    });
  }

  /* ---------- замер ---------- */
  /** Журнал датчиков открыт (?arlog=1 или arLog в консоли) — замер сохраняет снимки и отсчёты для разбора. */
  function wantMeasureRecord() {
    return !!window.arLog || /[?&]arlog=1(&|$)/.test(location.search);
  }

  /** Лупа 1× и камера приняла зум 1× (замер идёт без увеличения); не дождались — замер скажет сам. */
  function waitZoomOne() {
    setMagnifier(1);
    if (!zoomState.supported) return Promise.resolve();
    var t0 = Date.now();
    return new Promise(function (resolve) {
      (function check() {
        var z = trackSettings(videoTrack(cameraStream)).zoom;
        if (!(z > 0) || Math.abs(z - zoomState.base) < 1e-6 || Date.now() - t0 > MEASURE_ZOOM_WAIT_MS) { resolve(); return; }
        setTimeout(check, 50);
      })();
    });
  }

  function startMeasure() {
    if (measureRun || !active) return;
    closeFovCard();
    hideFovNote();
    var Calib = window.SatContactCameraCalib;
    if (!Calib || typeof Calib.start !== 'function') { showFovNote(MT.noModule, 8000); return; }
    if (!cameraStream || !elVideo || !(elVideo.videoWidth > 0)) { showFovNote(MT.noCamera, 8000); return; }
    var session = arSession;
    measureRun = { run: null, session: session, panel: !!(elCalibPanel && !elCalibPanel.hidden), phase: null, done: false };
    var mr = measureRun;
    showCalibPanel(false);
    if (elRecalibBtn) elRecalibBtn.hidden = true;
    if (elFovBlock) elFovBlock.hidden = true;
    showMeasureView();
    updateFovLabel();
    waitZoomOne().then(function () {
      if (mr !== measureRun || mr.done || session !== arSession || !active) return;
      // поток и видео — AR: модуль камеру не открывает и поток не закрывает; ключ сверяется с ключом AR (SatContactCamera)
      mr.run = Calib.start({
        camera: window.SatContactCamera, stream: cameraStream, video: elVideo, record: wantMeasureRecord(),
        onUpdate: function (v) { if (mr === measureRun && !mr.done) renderMeasureView(v); },
        onDone: function (res) { onMeasureDone(mr, res); }
      });
    });
  }

  function showMeasureView() {
    if (!elMeasure) return;
    elMeasureTitle.textContent = '';
    elMeasureText.textContent = '';
    elMeasureStatus.textContent = '';
    elMeasureHint.hidden = true;
    elMeasureHold.style.width = '0%';
    elMeasureGauge.hidden = true;
    elMeasureCancel.hidden = false;
    elMeasureClose.hidden = true;
    elMeasure.classList.remove('ar-measure--ok');
    elMeasure.classList.remove('ar-measure--fail');
    elMeasure.hidden = false;
  }

  function setText(el, s) { if (el && el.textContent !== s) el.textContent = s; }

  function renderMeasureView(v) {
    if (!v || !elMeasure) return;
    setText(elMeasureTitle, v.title || '');
    setText(elMeasureText, v.text || '');
    setText(elMeasureStatus, v.status === 'progress' || v.status === 'bad' || v.status === 'ok' ? (v.statusText || '') : '');
    elMeasureStatus.classList.toggle('ar-measure__status--bad', v.status === 'bad');
    elMeasureHold.style.width = Math.round(100 * Math.max(0, Math.min(1, v.progress || 0))) + '%';
    if (v.gauge && v.gauge.hi > 0) {
      var top = v.gauge.hi * 1.15;
      var pos = function (x) { return Math.max(0, Math.min(100, 100 * x / top)); };
      elMeasureGaugeBand.style.left = pos(v.gauge.lo) + '%';
      elMeasureGaugeBand.style.width = (pos(v.gauge.hi) - pos(v.gauge.lo)) + '%';
      elMeasureGaugeMark.style.left = pos(v.gauge.value) + '%';
      elMeasureGauge.hidden = false;
    } else {
      elMeasureGauge.hidden = true;
    }
    if (v.hint) { setText(elMeasureHint, v.hint); elMeasureHint.hidden = false; } else elMeasureHint.hidden = true;
    // снимок сделан (из прицеливания в поворот или из поворота в расчёт) — короткий толчок, если телефон умеет
    var mr = measureRun;
    if (mr) mr.view = v;
    if (mr && mr.phase && mr.phase !== v.phase && ((mr.phase === 'aim' && v.phase === 'move') || (mr.phase === 'move' && v.phase === 'compute'))) vibrate(40);
    if (mr) mr.phase = v.phase;
  }

  /** Итог замера: удался и ключ камеры тот же — сразу запись угла (source 'auto'); нет — причина и напоминание. */
  function onMeasureDone(mr, res) {
    if (mr !== measureRun || mr.done) return;
    mr.done = true;
    if (res && res.record) deliverMeasureRecord(res);
    if (mr.session !== arSession || !active) { measureRun = null; return; }
    if (!res || res.reason === 'cancelled') { endMeasure(); return; }
    // ключ камеры AR сейчас — тем же входом камеры, которым шёл замер (SatContactCamera); не тот, что у замера, — не пишем
    var cam = window.SatContactCamera, key = cam && typeof cam.currentKey === 'function' ? cam.currentKey() : fovKey();
    if (res.ok && key && res.cameraKey === key) {
      var extra = { edgeErrDeg: round2(res.edgeErrDeg), fovErrDeg: round2(res.fovErrDeg), pairs: res.combined ? res.combined.n : null,
        nYaw: res.combined ? res.combined.nYaw : null, nPitch: res.combined ? res.combined.nPitch : null, version: res.version };
      setCameraFov(key, res.fovLongDeg, 'auto', extra).then(function (w) {
        if (mr !== measureRun) return;
        writeUiFlag(FOV_REMIND_KEY, null);
        var tail = w && w.ok ? (w.problems && w.problems.length ? fmtT(MT.savedPartly, { p: w.problems.join('; ') }) : MT.saved) :
          fmtT(MT.notSaved, { r: (w && w.reason) || 'ошибка' });
        if (!(w && w.ok)) writeUiFlag(FOV_REMIND_KEY, '1');
        showMeasureResult(true, res.text + ' ' + tail);
        vibrate(w && w.ok ? 120 : [60, 80, 60]);
      });
      updateFovLabel();
      return;
    }
    // не удался или камера AR уже другая: угол не пишется; при следующем входе — одно напоминание
    writeUiFlag(FOV_REMIND_KEY, '1');   // замер не удался — напомнить при следующем входе (decideFovNote)
    showMeasureResult(false, res.ok ? MT.notSavedKey : (res.text || ''));
    vibrate([60, 80, 60]);
  }

  function round2(x) { return typeof x === 'number' && isFinite(x) ? Math.round(x * 100) / 100 : null; }

  function showMeasureResult(ok, text) {
    if (!elMeasure) return;
    setText(elMeasureTitle, ok ? 'Угол камеры замерен' : 'Угол камеры не замерен');
    setText(elMeasureText, text);
    setText(elMeasureStatus, '');
    elMeasureHint.hidden = true;
    elMeasureGauge.hidden = true;
    elMeasureHold.style.width = '0%';
    elMeasureCancel.hidden = true;
    elMeasureClose.hidden = false;
    elMeasure.classList.toggle('ar-measure--ok', ok);
    elMeasure.classList.toggle('ar-measure--fail', !ok);
    updateFovLabel();
  }

  /** Экран замера закрыт: панель калибровки и кнопки — как были до замера. */
  function endMeasure() {
    var mr = measureRun;
    measureRun = null;
    if (elMeasure) elMeasure.hidden = true;
    if (elFovBlock) elFovBlock.hidden = false;
    if (active && mr && mr.session === arSession) {
      showCalibPanel(calibState === 'calibrating');
      if (calibState === 'calibrating') updateCalibButtons();
    }
    updateFovLabel();
  }

  function onMeasureCancel() {
    var mr = measureRun;
    if (!mr) return;
    if (mr.run) mr.run.stop();   // итог «прерван» придёт в onMeasureDone — ничего не пишется
    else { mr.done = true; endMeasure(); }
  }

  function onMeasureClose() { endMeasure(); }

  /** Замер прерван выходом из AR: ничего не пишется, экран закрыт. */
  function abortMeasure() {
    var mr = measureRun;
    if (!mr) return;
    mr.done = true;
    if (mr.run) { try { mr.run.stop(); } catch (e) { /* уже остановлен */ } }
    measureRun = null;
    if (elMeasure) elMeasure.hidden = true;
    if (elFovBlock) elFovBlock.hidden = false;
  }

  /**
   * Записанный замер (снимки, ориентации, время расчёта) — событием 'satcontact-fov-measure' (detail — итог замера с
   * record): его берёт журнал датчиков (tasks/5-02-work/sensor-log.js), если он открыт. Сайт от журнала не зависит.
   */
  function deliverMeasureRecord(res) {
    try {
      window.dispatchEvent(new CustomEvent('satcontact-fov-measure', { detail: res }));
    } catch (e) { console.warn('ar.js: measure record not delivered', e); }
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
    if (elCalibLandmarkEdit) elCalibLandmarkEdit.removeEventListener('click', onLandmarkEditClick);
    if (elCalibLandmarkSteer) elCalibLandmarkSteer.removeEventListener('click', onLandmarkSteerClick);
    if (elArGpsNetBtn) elArGpsNetBtn.removeEventListener('click', onArNetworkBtnClick);
    magnifierButtons.forEach(function (btn) { btn.removeEventListener('click', onMagnifierClick); });
    measureHandlers().forEach(function (h) { if (h[0]) h[0].removeEventListener('click', h[1]); });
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
    elCalibDelta = document.getElementById('arCalibDelta');
    elCalibLandmarkRow = document.getElementById('arCalibLandmarkRow');
    elCalibLandmarkInfo = document.getElementById('arCalibLandmarkInfo');
    elCalibLandmarkWarn = document.getElementById('arCalibLandmarkWarn');
    elCalibLandmarkEdit = document.getElementById('arCalibLandmarkEdit');
    elCalibLandmarkSteer = document.getElementById('arCalibLandmarkSteer');
    elRecalibBtn = document.getElementById('arRecalibBtn');
    elArGpsIndicator = document.getElementById('arGpsIndicator');
    elArGpsCoords = document.getElementById('arGpsCoords');
    elArGpsSrc = document.getElementById('arGpsSrc');
    elArGpsAge = document.getElementById('arGpsAge');
    elArGpsNetBtn = document.getElementById('arGpsNetBtn');
    magnifierButtons = [document.getElementById('arCalibZoomBtn')].filter(Boolean);
    var byId = function (id) { return document.getElementById(id); };
    elFovBlock = byId('arFovBlock'); elFovLabel = byId('arFovLabel'); elMeasureBtn = byId('arMeasureBtn'); elFovNote = byId('arFovNote');
    elFovCard = byId('arFovCard'); elFovCardText = byId('arFovCardText'); elFovCardCamera = byId('arFovCardCamera');
    elFovCardMsg = byId('arFovCardMsg'); elFovCardActions = byId('arFovCardActions'); elFovRemeasure = byId('arFovRemeasure');
    elFovReset = byId('arFovReset'); elFovClose = byId('arFovClose'); elFovConfirm = byId('arFovConfirm');
    elFovConfirmText = byId('arFovConfirmText'); elFovResetYes = byId('arFovResetYes'); elFovResetNo = byId('arFovResetNo');
    elMeasure = byId('arMeasure'); elMeasureTitle = byId('arMeasureTitle'); elMeasureText = byId('arMeasureText');
    elMeasureStatus = byId('arMeasureStatus'); elMeasureHold = byId('arMeasureHold'); elMeasureGauge = byId('arMeasureGauge');
    elMeasureGaugeBand = byId('arMeasureGaugeBand'); elMeasureGaugeMark = byId('arMeasureGaugeMark'); elMeasureHint = byId('arMeasureHint');
    elMeasureCancel = byId('arMeasureCancel'); elMeasureClose = byId('arMeasureClose');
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
    // Метка ориентира — только после калибровки по нему в этом входе; сам ориентир (выбор на карте) остаётся
    landmarkFix = null;
    lastLiveDeltaAt = 0;
    if (elCalibDelta) elCalibDelta.hidden = true;
    if (elCalibLandmarkRow) elCalibLandmarkRow.hidden = true;
    // лупа прошлого входа не остаётся; углы камер читаются заново — обе копии (недостающая восстанавливается)
    loadFovStore();
    cameraInfo = null;
    zoomState = { supported: false, base: 1, max: 1, requested: 1, screen: 1 };
    setMagnifier(1);
    // замер угла: экран замера и карточка прошлого входа закрыты; подсказка под «Замерить» решается заново
    abortMeasure();
    hideFovNote();
    closeFovCard();
    if (elMeasure) elMeasure.hidden = true;
    if (elFovBlock) elFovBlock.hidden = false;
    measureEntry = { noteDecided: false, deciding: false };
    updateFovLabel();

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
    // замер угла прерван выходом: ничего не пишется
    abortMeasure();
    hideFovNote();
    closeFovCard();
    measureEntry = null;
    active = false;
    if (slowLoopId) { clearInterval(slowLoopId); slowLoopId = null; }
    if (rafId) { cancelAnimationFrame(rafId); rafId = null; }
    magnifier = 1;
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
    landmarkFix = null;
    updateCalibCrosshair();
    if (elCalibDelta) elCalibDelta.hidden = true;
    if (elCalibLandmarkRow) elCalibLandmarkRow.hidden = true;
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
    // только для чтения: цели калибровки сейчас — [{ id, sky, azimuth, elevation, available, … }]
    getCalibTargets: getCalibTargetStates,
    // только для чтения: выбранный ориентир (копия) и где после калибровки по нему рисуется его метка
    getLandmark: function () { return landmark ? JSON.parse(JSON.stringify(landmark)) : null; },
    getLandmarkFix: function () { return landmarkFix ? Object.assign({}, landmarkFix) : null; },
    // только для чтения: идущий замер угла камеры (5-11) — что сейчас показано человеку (view модуля, без итога) или null
    getMeasure: function () {
      if (!measureRun) return null;
      var v = measureRun.view ? Object.assign({}, measureRun.view, { result: undefined }) : null;
      return { running: !!measureRun.run && !measureRun.done, done: measureRun.done, view: v ? JSON.parse(JSON.stringify(v)) : null };
    },
    // только для чтения: модель камеры — угол обзора по длинной стороне кадра (сохранённый для камеры или обычный) и
    // откуда он (fovSource), размер кадра потока; какая камера открыта и почему (choice); лупа (zoom)
    getCamera: function () {
      var u = storedFov();
      var cz = 1;
      if (zoomState.supported) {
        var z = trackSettings(videoTrack(cameraStream)).zoom;
        if (z > 0 && zoomState.base > 0) cz = z / zoomState.base;
      }
      return {
        fovLongDeg: currentFovLongDeg(),
        fovDefaultDeg: DEFAULT_FOV_LONG_DEG,
        fovSource: u ? (u.source || 'user') : 'default',
        fovStored: u ? Object.assign({}, u) : null,
        fovKey: fovKey(),
        fovStore: fovStoreStatus(),
        streamWidth: elVideo ? elVideo.videoWidth : 0,
        streamHeight: elVideo ? elVideo.videoHeight : 0,
        label: cameraLabel(),
        choice: cameraInfo ? JSON.parse(JSON.stringify(cameraInfo)) : null,
        zoom: { magnifier: magnifier, camera: cz, screen: zoomState.screen || 1, total: currentZoom(),
          cameraZoomSupported: zoomState.supported, cameraZoomMax: zoomState.max, cameraZoomLimit: CAMERA_ZOOM_MAX }
      };
    }
  };

  /**
   * Камера AR и угол её обзора — вход для модулей, которые угол находят (самокалибровка по видео и гироскопу — задача
   * 5-11; данные телефона, если опыт их подтвердит). Своего выбора камеры и своего хранения у них нет: только этот вход.
   *   open()                          — открыть камеру AR той же функцией, что AR (главная задняя, размер потока, зум 1)
   *                                     → Promise<{ stream, info } | null>; поток закрывает вызвавший (track.stop());
   *   keyFor(label, streamW, streamH) — ключ камеры: метка и размер кадра (длинная × короткая); null — размера нет;
   *   keyOf(stream, video?)           — ключ камеры потока (по кадру видео, без него — по настройке дорожки);
   *   currentKey()                    — ключ камеры, что сейчас в AR (null — кадра ещё нет);
   *   fov.get(key)                    — годная запись угла камеры { fov, source, at, … } (копия) или null;
   *   fov.set(key, fov, source, extra) — записать угол: fov — по длинной стороне кадра потока, 30…130°; source — откуда
   *                                     ('auto', 'exif', 'webxr', 'user' …); extra — разброс, число замеров и т. п.;
   *                                     заменяет запись камеры в обеих копиях, и негодную тоже
   *                                     → Promise<{ ok, key, entry, copies } | { ok: false, reason }>;
   *   fov.setForCurrentCamera(fov, source, extra) — то же для камеры, что сейчас в AR;
   *   fov.forget(key)                 — стереть угол камеры (и негодную запись) в обеих копиях: только по явному сбросу
   *                                     человеком → Promise;
   *   fov.status()                    — копии (ok / missing / corrupt / newer / unavailable), что восстановлено, что не так;
   *   fov.ready()                     — Promise: обе копии прочитаны и сведены.
   * Угол применяется в AR, только если ключ открытой камеры равен ключу записи: Chrome дал другую камеру или другой
   * размер потока — угол обычный (DEFAULT_FOV_LONG_DEG). Хранение — отдельно от версий сайта, две копии (раздел
   * «Угол обзора камеры»).
   */
  window.SatContactCamera = {
    open: function () { return openArCamera(); },
    keyFor: cameraFovKey,
    keyOf: streamCameraKey,
    currentKey: function () { return fovKey(); },
    fov: {
      format: FOV_STORE_FORMAT,
      get: function (key) {
        var e = fovStoreState().doc.cameras[key];
        return e ? cloneJson(e) : null;
      },
      set: setCameraFov,
      setForCurrentCamera: function (fov, source, extra) { return setCameraFov(fovKey(), fov, source, extra); },
      forget: forgetCameraFov,
      status: function () { fovStoreState(); return fovStoreStatus(); },
      ready: function () { return fovStoreState().ready.then(function () { return fovStoreStatus(); }); }
    }
  };
})();
