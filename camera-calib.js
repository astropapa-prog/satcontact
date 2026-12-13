/**
 * SatContact — замер угла обзора камеры: самокалибровка по видео и гироскопу с подсказками (задача 5-11).
 *
 * Как меряется. Телефон неподвижен — снимок A и ориентация; человек по подсказке поворачивает телефон на 15–30° и
 * замирает — снимок B. Поворот между снимками даёт лента ориентации без компаса (событие deviceorientation,
 * absolute: false); сдвиг картинки — сравнение участков кадра. Поворот известен, неизвестен один фокус: перебором фокуса
 * ищется тот, при котором участки кадра A, перенесённые моделью камеры, совпадают с кадром B; затем у каждого участка —
 * своё смещение с долей пикселя и свой фокус (estimateFocalPx из ar-render.js, задача 5-10); участки, которые с
 * большинством не согласны (машина, облако, блик, близкий предмет), отбрасываются; по оставшимся — фокус пары «по
 * датчику». Вторая оценка — «по картинке»: фокус и поворот по самим точкам (перспектива: края кадра сдвигаются не так, как
 * середина), она не зависит от масштаба гироскопа; фокус пары — середина между ними, расхождение — в ожидаемую ошибку.
 * Остаток подгонки «по картинке» велик — в кадре близкие предметы (поворот рукой или телом сдвигает камеру): пара не
 * считается. Маршрут «квадрат»: вбок, вверх, вбок обратно, вниз — 4 пары. Итог — среднее, разброс и ожидаемая ошибка
 * метки у края кадра; итог принимается, если она не больше 1° (карточка 5-11, уточнение 3).
 *
 * Камеру модуль сам не открывает и настроек потока не меняет (карточка 5-11, уточнение 2): поток — от AR (start({ stream,
 * video })) или функцией AR задачи 5-10 (window.SatContactCamera: open(), keyOf(stream, video), currentKey()); зум камеры —
 * 1; ключ камеры (метка + размер потока) сверяется на каждом кадре и в конце — с ключом AR. Своего хранения нет
 * (уточнение 1): угол и разброс отдаются наружу, записывает их AR в хранение 5-10.
 *
 * Наружу — window.SatContactCameraCalib: чистые функции расчёта, логика шагов (createSession) и обвязка для браузера
 * (start). Кнопка «Замерить» и запись угла — в ar.js (этап 2).
 */
(function () {
  'use strict';

  var DEG = Math.PI / 180;
  var VERSION = '5-11.2';

  /* ==========================================================================
     Параметры
     ========================================================================== */
  var P = {
    analysisLong: 320,        // длинная сторона уменьшенного кадра, px (поток 720×1280 → 180×320)
    fovMinDeg: 30,            // пределы угла по длинной стороне — как у хранения 5-10 (FOV_MIN_DEG, FOV_MAX_DEG)
    fovMaxDeg: 130,
    searchFovMinDeg: 35,      // перебор фокуса в первой паре
    searchFovMaxDeg: 125,
    searchNarrow: 0.15,       // когда угол уже примерно известен — перебор ±15 % от него
    tile: 16,                 // участок кадра, px уменьшенного кадра
    tileStep: 12,
    tileMargin: 2,
    texMin: 12,               // рисунок участка: меньшее собственное число матрицы градиентов на пиксель
    stdMin: 4,                // и разброс яркости
    satMax: 0.2,              // доля пересвеченных и чёрных пикселей участка
    coarseSMin: 0.55,         // грубый перебор: средняя корреляция участков в вершине — не меньше
    coarseMargin: 0.12,       // и выше второй вершины на столько
    fineRadius: 2,            // точный поиск участка: ±2 px уменьшенного кадра вокруг предсказанного места
    wideRadius: 6,            // не нашёлся рядом — поиск ±6 px (часть кадра сдвинулась иначе?)
    fineZMin: 0.6,            // корреляция участка в вершине — не меньше
    inlierBandMin: 0.006,     // согласие участка с большинством: |ln f − медиана| ≤ max(3·σ по MAD, 0,6 %)
    inlierMin: 10,            // согласных участков — не меньше
    inlierFrac: 0.6,          // и не меньше этой доли сопоставленных
    inlierRowsCols: 3,        // согласные участки — хотя бы в 3 рядах и 3 столбцах сетки
    nearFracMin: 0.7,         // участков с рисунком, нашедшихся рядом со своим местом (±2 px), — не меньше 70 %:
                              // иначе в кадре что-то двигалось или совпадение ложное (повторяющийся рисунок)
    secondMin: 8,             // вторая согласная группа из стольких участков
    secondFrac: 0.2,          // (и не меньше этой доли сопоставленных) — в кадре два движения, пара не считается
    rmsMaxDeg: 0.4,           // остаток модели на паре (СКО по точкам), в угле: atan(остаток / фокус), °
    perpMaxDeg: 0.5,          // сдвиг поперёк поворота, которого датчик не видел (ложный поворот ленты), °
    skyElDeg: 15,             // участки выше 15° над горизонтом не участвуют (облака плывут)
    groundElDeg: -8,          // и ниже 8° под горизонтом: земля там ближе 11 м (камера в 1,5 м над ней), при повороте
                              // рукой камера сдвигается на 3–5 см — близкое смещается иначе, чем далёкое (параллакс)
    imgRmsMaxPx: 1.0,         // остаток подгонки «чистым поворотом» по картинке (фокус и поворот — по самим кадрам),
                              // px потока; больше — в кадре близкие предметы (параллакс): пара не считается
    imgPasses: 3,             // сколько раз переискать участки вокруг предсказания по картинке (matchPair)
    imgSigmaMin: 0.002,       // разброс ln f оценки по картинке у пары — не меньше 0,2 % (веса в combinePairs)
    dgiFactor: 0.6,           // доля расхождения фокуса «по датчику» и «по картинке» в ожидаемой ошибке (combinePairs)
    pairOutlier: 0.04,        // пара, чей фокус дальше 4 % от медианы пар, — выброс
    sensorSigmaDeg: 0.1,      // шум поворота между двумя отсчётами ленты (модель для оценки ошибки), °
    edgeMaxDeg: 1.0,          // приём итога: ожидаемая ошибка метки у края кадра (уточнение 3)
    pairsNeeded: 4,
    pairsMin: 3,              // при неудачах итог можно дать и по 3 парам (обоих видов)
    pairsMax: 6,
    failsMax: 6,
    minPairRotDeg: 8,         // поворот пары меньше — пара не считается
    yawFirstDeg: 15,          // первый шаг: угол ещё неизвестен
    pitchFirstDeg: 20,
    yawFrac: 0.45,            // дальше — доля поля зрения по ширине и по высоте
    pitchFrac: 0.38,
    yawMaxDeg: 25,
    pitchMaxDeg: 30,
    rotMinDeg: 12,            // нижняя граница полосы приёма поворота
    bandLo: 0.75,             // полоса приёма поворота: [max(12°, 0,75·цель), 1,3·цель]
    bandHi: 1.3,
    overlapMax: 0.6,          // поворот не больше 60 % поля зрения (в кадре должна остаться общая часть)
    wrongDirDeg: 3,           // повернул не туда больше чем на столько — подсказка
    offAxisMaxDeg: 8,         // уход по другой оси во время шага
    rollMaxDeg: 12,           // крен (завал набок)
    aimElMaxDeg: 20,          // первый снимок — камера не дальше 20° от горизонта
    aimTexTiles: 30,          // участков с рисунком в кадре — не меньше
    darkMean: 20,             // средняя яркость меньше — «темно»
    brightSat: 0.5,           // пересвечено больше половины кадра — «ярко»
    stillDeg: 0.25,           // неподвижность: ни лента, ни картинка не сдвинулись больше чем на 0,25°
    holdMs: 1000,             // замереть на 1 с
    avgMs: 500,               // снимок — среднее кадров последних 0,5 с покоя
    feedbackMs: 1500,         // «шаг засчитан» / «не засчитан» на экране
    feedWaitMs: 4000,         // нет ни одного события ленты за это время — «датчики не отвечают»
    hintMs: 25000,            // на шаге дольше — подсказка «не получается?»
    sessionMs: 240000,        // весь замер — не дольше 4 мин
    ringMs: 900,              // кадры для снимка: последние 0,9 с (окно усреднения avgMs — по времени, а не по числу)
    ringMinDtMs: 20           // не чаще одного кадра в 20 мс (при 30 кадрах/с — каждый, при 60 — через один)
  };

  /* ==========================================================================
     Тексты для человека (все в одном месте — список в отчёте задачи)
     ========================================================================== */
  var T = {
    titleAim: 'Замер угла камеры',
    titleMove: 'Шаг {n} из {m}',
    aim: 'Наведите камеру на дома или деревья вдали, чтобы в кадре был горизонт. Держите телефон вертикально, двумя руками, и поворачивайте его кистями, а не всем телом.',
    aimHold: 'Хорошо. Замрите на секунду…',
    portrait: 'Держите телефон вертикально.',
    tooHigh: 'Опустите камеру ниже — к горизонту.',
    tooLow: 'Поднимите камеру выше — к горизонту.',
    roll: 'Не заваливайте телефон набок.',
    dark: 'Слишком темно: замер нужен при дневном свете.',
    bright: 'Слишком ярко: отведите камеру от Солнца.',
    fewObjects: 'В кадре мало предметов. Наведите на дома или деревья вдали — не на небо и не на гладкую стену.',
    yawRight: 'Плавно поверните телефон вправо примерно на {n}°.',
    yawLeft: 'Плавно поверните телефон влево примерно на {n}°.',
    pitchDown: 'Плавно наклоните камеру вниз примерно на {n}°.',
    pitchUp: 'Плавно поднимите камеру вверх примерно на {n}°.',
    progress: 'Повёрнуто {x}° из {n}°',
    wrongRight: 'Не туда — поворачивайте вправо.',
    wrongLeft: 'Не туда — поворачивайте влево.',
    wrongDown: 'Не туда — наклоняйте вниз.',
    wrongUp: 'Не туда — поднимайте вверх.',
    tooFar: 'Слишком далеко — верните немного назад.',
    keepLevel: 'Не наклоняйте телефон — только поворот вбок.',
    keepAzimuth: 'Не поворачивайте вбок — только наклон.',
    hold: 'Хорошо! Замрите…',
    moving: 'Замрите — телефон двигается.',
    compute: 'Считаю…',
    pairOk: 'Шаг засчитан.',
    pairFewObjects: 'Шаг не засчитан: в кадре мало предметов. Наведите на дома или деревья вдали и повторите.',
    pairNoMatch: 'Шаг не засчитан: картинки до и после поворота не совпали — что-то двигалось или предметы слишком близко. Наведите на дальние неподвижные предметы и повторите.',
    pairSensor: 'Шаг не засчитан: датчик поворота не согласуется с картинкой. Повторите плавнее и ровнее.',
    pairNear: 'Шаг не засчитан: в кадре близкие предметы. Наведите на дома или деревья дальше 100 м и поворачивайте телефон кистями, а не всем телом.',
    pairSmall: 'Шаг не засчитан: поворот слишком мал. Повторите.',
    hint: 'Не получается? Нужны дома или деревья вдали и дневной свет; держите телефон двумя руками, локти прижмите.',
    done: 'Готово: угол обзора камеры {fov}° (точность у края кадра около ±{e}°).',
    failFeedNone: 'Датчики движения не отвечают — замер угла невозможен.',
    failFeedAbsolute: 'Браузер даёт только ленту с компасом — для замера нужен гироскоп без компаса.',
    failZoom: 'Выключите увеличение (лупу) — замер идёт без увеличения.',
    failCameraChanged: 'Камера сменилась во время замера — угол не сохранён. Начните снова.',
    failKeyMismatch: 'Замер шёл не той камерой, что показывает AR, — угол не сохранён. Начните снова.',
    failSpread: 'Замеры разошлись: точность у края кадра хуже 1°. Повторите при лучших условиях: дальние дома, день, телефон двумя руками.',
    failFewObjects: 'Замер не удался: в кадре мало предметов (небо, темнота или гладкая стена).',
    failNoMatch: 'Замер не удался: картинки до и после поворота не совпадают — в кадре движение или слишком близкие предметы.',
    failSensor: 'Замер не удался: датчик поворота не согласуется с картинкой.',
    failNear: 'Замер не удался: в кадре близкие предметы. Нужны дома или деревья дальше 100 м; поворачивайте телефон кистями, а не всем телом.',
    failTimeout: 'Замер не удался за отведённое время.',
    failNoApi: 'Замер угла недоступен: нет функции камеры AR.',
    failNoFocal: 'Замер угла недоступен: нет расчёта фокуса (ar-render.js).',
    failCamera: 'Камера не открылась.',
    cancelled: 'Замер прерван.'
  };
  function fmt(s, o) {
    return String(s).replace(/\{(\w+)\}/g, function (m, k) { return o && o[k] != null ? String(o[k]) : m; });
  }
  function fmtNum(x, d) { return (Math.round(x * Math.pow(10, d)) / Math.pow(10, d)).toFixed(d).replace('.', ','); }

  /* ==========================================================================
     Повороты: матрицы и кватернионы
     ========================================================================== */
  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }
  function wrap180(a) { a = ((a % 360) + 360) % 360; return a >= 180 ? a - 360 : a; }

  /** Матрица устройство → мир (x — восток, y — север, z — вверх) по углам события ориентации, построчно (W3C, ZXY). */
  function matFromEuler(alpha, beta, gamma) {
    var a = alpha * DEG, b = beta * DEG, g = gamma * DEG;
    var ca = Math.cos(a), sa = Math.sin(a), cb = Math.cos(b), sb = Math.sin(b), cg = Math.cos(g), sg = Math.sin(g);
    return [ca * cg - sa * sb * sg, -cb * sa, cg * sa * sb + ca * sg,
            cg * sa + ca * sb * sg, ca * cb, sa * sg - ca * cg * sb,
            -cb * sg, sb, cb * cg];
  }
  function transpose3(R) { return [R[0], R[3], R[6], R[1], R[4], R[7], R[2], R[5], R[8]]; }
  /** Матрица в соглашении AR: Rᵀ (мир → устройство) построчно — как orientationMatrix в ar.js. */
  function arMatrixFromEuler(alpha, beta, gamma) { return transpose3(matFromEuler(alpha, beta, gamma)); }
  /** Поворот между положениями: Q = m2 · m1ᵀ (устройство 1 → устройство 2), m — матрицы AR. */
  function relRotation(m1, m2) {
    var q = new Array(9);
    for (var r = 0; r < 3; r++) {
      for (var c = 0; c < 3; c++) q[r * 3 + c] = m2[r * 3] * m1[c * 3] + m2[r * 3 + 1] * m1[c * 3 + 1] + m2[r * 3 + 2] * m1[c * 3 + 2];
    }
    return q;
  }
  function rotAngleDeg(Q) { return Math.acos(clamp((Q[0] + Q[4] + Q[8] - 1) / 2, -1, 1)) / DEG; }
  /** Угол между двумя матрицами устройство → мир, градусы. */
  function angleBetween(R1, R2) {
    var tr = 0;
    for (var i = 0; i < 3; i++) for (var k = 0; k < 3; k++) tr += R1[k * 3 + i] * R2[k * 3 + i];
    return Math.acos(clamp((tr - 1) / 2, -1, 1)) / DEG;
  }
  /** Ось камеры (−z устройства) в мире: азимут и высота, градусы; крен — наклон правого края экрана, градусы. */
  function poseOf(R) {
    var cx = -R[2], cy = -R[5], cz = -R[8];
    var az = Math.atan2(cx, cy) / DEG;
    var el = Math.asin(clamp(cz, -1, 1)) / DEG;
    // правый край экрана против «горизонтального правого» для этой оси камеры
    var hx = cy, hy = -cx, hn = Math.hypot(hx, hy);
    var roll = 0;
    if (hn > 1e-6) {
      hx /= hn; hy /= hn;
      var ux = hy * cz - 0 * cy, uy = 0 * cx - hx * cz, uz = hx * cy - hy * cx;   // u0 = h × c
      var xr0 = R[0], xr1 = R[3], xr2 = R[6];
      roll = Math.atan2(xr0 * ux + xr1 * uy + xr2 * uz, xr0 * hx + xr1 * hy) / DEG;
    }
    return { az: ((az % 360) + 360) % 360, el: el, roll: roll };
  }
  function quatFromMat(R) {
    var tr = R[0] + R[4] + R[8], s, w, x, y, z;
    if (tr > 0) { s = Math.sqrt(tr + 1) * 2; w = s / 4; x = (R[7] - R[5]) / s; y = (R[2] - R[6]) / s; z = (R[3] - R[1]) / s; }
    else if (R[0] > R[4] && R[0] > R[8]) { s = Math.sqrt(1 + R[0] - R[4] - R[8]) * 2; w = (R[7] - R[5]) / s; x = s / 4; y = (R[1] + R[3]) / s; z = (R[2] + R[6]) / s; }
    else if (R[4] > R[8]) { s = Math.sqrt(1 + R[4] - R[0] - R[8]) * 2; w = (R[2] - R[6]) / s; x = (R[1] + R[3]) / s; y = s / 4; z = (R[5] + R[7]) / s; }
    else { s = Math.sqrt(1 + R[8] - R[0] - R[4]) * 2; w = (R[3] - R[1]) / s; x = (R[2] + R[6]) / s; y = (R[5] + R[7]) / s; z = s / 4; }
    return [w, x, y, z];
  }
  function matFromQuat(q) {
    var w = q[0], x = q[1], y = q[2], z = q[3];
    return [1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y),
            2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x),
            2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y)];
  }
  /** Среднее нескольких близких поворотов (кватернионы одного знака, сумма, нормировка). */
  function meanRotation(list) {
    var q0 = quatFromMat(list[0]), acc = [0, 0, 0, 0];
    for (var i = 0; i < list.length; i++) {
      var q = quatFromMat(list[i]);
      var sgn = (q[0] * q0[0] + q[1] * q0[1] + q[2] * q0[2] + q[3] * q0[3]) < 0 ? -1 : 1;
      for (var k = 0; k < 4; k++) acc[k] += sgn * q[k];
    }
    var n = Math.hypot(acc[0], acc[1], acc[2], acc[3]);
    return matFromQuat(acc.map(function (v) { return v / n; }));
  }
  /** Место точки p1 (px от центра кадра, y вверх) в положении 2 при фокусе f: та же модель, что у estimateFocalPx. */
  function proj(Q, p, f) {
    var x = p[0] / f, y = p[1] / f;
    var wx = Q[0] * x + Q[1] * y - Q[2], wy = Q[3] * x + Q[4] * y - Q[5], wz = Q[6] * x + Q[7] * y - Q[8];
    if (!(-wz > 0.01)) return null;
    return [f * wx / -wz, f * wy / -wz];
  }
  /** Сдвиг середины кадра при повороте Q и фокусе f, px потока. */
  function centerShiftPx(Q, f) { return Q[8] > 0.05 ? f * Math.hypot(Q[2], Q[5]) / Q[8] : Infinity; }
  /** Высота над горизонтом луча через центр участка t (px потока X, Y) при фокусе f; R — устройство → мир, градусы. */
  function tileElevation(R, t, f) {
    var x = t.X / f, y = t.Y / f;
    var wx = R[0] * x + R[1] * y - R[2], wy = R[3] * x + R[4] * y - R[5], wz = R[6] * x + R[7] * y - R[8];
    return Math.atan2(wz, Math.hypot(wx, wy)) / DEG;
  }

  /* ==========================================================================
     Кадры: уменьшенный серый кадр, два уровня, участки с рисунком
     ========================================================================== */
  /** Размер уменьшенного кадра для потока sw×sh: длинная сторона — P.analysisLong. */
  function analysisSize(sw, sh) {
    var k = P.analysisLong / Math.max(sw, sh);
    var w = Math.max(32, Math.round(sw * k)), h = Math.max(32, Math.round(sh * k));
    return { w: w, h: h, kx: w / sw, ky: h / sh };
  }
  /** Яркость из RGBA (данные холста), 0…255. */
  function grayFromRGBA(data, w, h, out) {
    var n = w * h;
    out = out || new Float32Array(n);
    for (var i = 0, j = 0; i < n; i++, j += 4) out[i] = 0.299 * data[j] + 0.587 * data[j + 1] + 0.114 * data[j + 2];
    return out;
  }
  function halfLevel(L) {
    var w = L.w >> 1, h = L.h >> 1, g = new Float32Array(w * h), s = L.g, W = L.w;
    for (var y = 0; y < h; y++) {
      var r0 = 2 * y * W, r1 = r0 + W, o = y * w;
      for (var x = 0; x < w; x++) {
        var i = 2 * x;
        g[o + x] = (s[r0 + i] + s[r0 + i + 1] + s[r1 + i] + s[r1 + i + 1]) * 0.25;
      }
    }
    return { g: g, w: w, h: h, kx: L.kx / 2, ky: L.ky / 2 };
  }

  /** Сетка участков и их рисунок (по градиентам, через суммы по прямоугольникам). */
  function tileGrid(g, w, h) {
    var W1 = w + 1, H1 = h + 1;
    var Ixx = new Float64Array(W1 * H1), Iyy = new Float64Array(W1 * H1), Ixy = new Float64Array(W1 * H1);
    var Is = new Float64Array(W1 * H1), Iss = new Float64Array(W1 * H1), Isat = new Float64Array(W1 * H1);
    var sum = 0, sat = 0;
    for (var y = 0; y < h; y++) {
      var rxx = 0, ryy = 0, rxy = 0, rs = 0, rss = 0, rsat = 0;
      for (var x = 0; x < w; x++) {
        var i = y * w + x, v = g[i];
        var gx = (x > 0 && x < w - 1) ? (g[i + 1] - g[i - 1]) * 0.5 : 0;
        var gy = (y > 0 && y < h - 1) ? (g[i + w] - g[i - w]) * 0.5 : 0;
        var sv = (v >= 250 || v <= 4) ? 1 : 0;
        rxx += gx * gx; ryy += gy * gy; rxy += gx * gy; rs += v; rss += v * v; rsat += sv;
        sum += v; sat += sv;
        var o = (y + 1) * W1 + x + 1, u = y * W1 + x + 1;
        Ixx[o] = Ixx[u] + rxx; Iyy[o] = Iyy[u] + ryy; Ixy[o] = Ixy[u] + rxy;
        Is[o] = Is[u] + rs; Iss[o] = Iss[u] + rss; Isat[o] = Isat[u] + rsat;
      }
    }
    function rect(I, x0, y0, x1, y1) { return I[y1 * W1 + x1] - I[y0 * W1 + x1] - I[y1 * W1 + x0] + I[y0 * W1 + x0]; }
    var Tt = P.tile, S = P.tileStep, M = P.tileMargin, n = Tt * Tt, tiles = [], nTex = 0;
    for (var ty = 0, y0 = M; y0 + Tt <= h - M; y0 += S, ty++) {
      for (var tx = 0, x0 = M; x0 + Tt <= w - M; x0 += S, tx++) {
        var sxx = rect(Ixx, x0, y0, x0 + Tt, y0 + Tt) / n, syy = rect(Iyy, x0, y0, x0 + Tt, y0 + Tt) / n;
        var sxy = rect(Ixy, x0, y0, x0 + Tt, y0 + Tt) / n;
        var lam = (sxx + syy) / 2 - Math.sqrt(Math.pow((sxx - syy) / 2, 2) + sxy * sxy);
        var mean = rect(Is, x0, y0, x0 + Tt, y0 + Tt) / n;
        var std = Math.sqrt(Math.max(0, rect(Iss, x0, y0, x0 + Tt, y0 + Tt) / n - mean * mean));
        var fsat = rect(Isat, x0, y0, x0 + Tt, y0 + Tt) / n;
        var tex = lam >= P.texMin && std >= P.stdMin && fsat <= P.satMax;
        if (tex) nTex++;
        tiles.push({ tx: tx, ty: ty, x0: x0, y0: y0, lam: lam, std: std, sat: fsat, tex: tex });
      }
    }
    return { tiles: tiles, nTex: nTex, mean: sum / (w * h), satFrac: sat / (w * h) };
  }

  /** Подготовленный кадр: уровни, участки, их центры в px потока (от центра, y вверх). */
  function prepFrame(gray, w, h, sw, sh) {
    var L0 = { g: gray, w: w, h: h, kx: w / sw, ky: h / sh };
    var L1 = halfLevel(L0);
    var grid = tileGrid(gray, w, h);
    grid.tiles.forEach(function (t) {
      t.X = (t.x0 + P.tile / 2) / L0.kx - sw / 2;
      t.Y = sh / 2 - (t.y0 + P.tile / 2) / L0.ky;
    });
    return { sw: sw, sh: sh, w: w, h: h, L: [L0, L1], tiles: grid.tiles, nTex: grid.nTex, mean: grid.mean, satFrac: grid.satFrac };
  }

  /** Участок кадра на уровне lev: координаты пикселей в px потока и значения (среднее 0, норма 1); null — гладкий. */
  function tilePatch(frame, t, lev) {
    var L = frame.L[lev], Tt = P.tile >> lev, x0 = t.x0 >> lev, y0 = t.y0 >> lev, n = Tt * Tt;
    var X = new Float32Array(n), Y = new Float32Array(n), a = new Float32Array(n), s = 0, k = 0;
    for (var j = 0; j < Tt; j++) {
      for (var i = 0; i < Tt; i++) {
        X[k] = (x0 + i + 0.5) / L.kx - frame.sw / 2;
        Y[k] = frame.sh / 2 - (y0 + j + 0.5) / L.ky;
        a[k] = L.g[(y0 + j) * L.w + x0 + i];
        s += a[k]; k++;
      }
    }
    var mean = s / n, ss = 0;
    for (k = 0; k < n; k++) { a[k] -= mean; ss += a[k] * a[k]; }
    if (!(ss > 1e-6)) return null;
    var inv = 1 / Math.sqrt(ss);
    for (k = 0; k < n; k++) a[k] *= inv;
    return { n: n, X: X, Y: Y, a: a };
  }

  /** Где пиксели участка окажутся в кадре B (px уровня) при повороте Q и фокусе f; false — вне кадра или сзади. */
  function warpPatch(patch, L, Q, f, sw, sh, px, py, margin) {
    var n = patch.n, X = patch.X, Y = patch.Y, inv = 1 / f, hw = sw / 2, hh = sh / 2;
    var xmax = L.w - 1 - margin, ymax = L.h - 1 - margin;
    for (var i = 0; i < n; i++) {
      var x1 = X[i] * inv, y1 = Y[i] * inv;
      var wz = Q[6] * x1 + Q[7] * y1 - Q[8];
      if (!(-wz > 0.05)) return false;
      var s = -f / wz;
      var X2 = (Q[0] * x1 + Q[1] * y1 - Q[2]) * s, Y2 = (Q[3] * x1 + Q[4] * y1 - Q[5]) * s;
      var x = (X2 + hw) * L.kx - 0.5, y = (hh - Y2) * L.ky - 0.5;
      if (x < margin || y < margin || x > xmax || y > ymax) return false;
      px[i] = x; py[i] = y;
    }
    return true;
  }

  /** Корреляция участка с кадром L по готовым местам (px, py) со сдвигом (dx, dy). */
  function znccAt(patch, L, px, py, dx, dy) {
    var n = patch.n, a = patch.a, g = L.g, w = L.w, sb = 0, sbb = 0, sab = 0;
    for (var i = 0; i < n; i++) {
      var x = px[i] + dx, y = py[i] + dy;
      var ix = x | 0, iy = y | 0, fx = x - ix, fy = y - iy, o = iy * w + ix;
      var v0 = g[o] + (g[o + 1] - g[o]) * fx;
      var v1 = g[o + w] + (g[o + w + 1] - g[o + w]) * fx;
      var v = v0 + (v1 - v0) * fy;
      sb += v; sbb += v * v; sab += a[i] * v;
    }
    var vb = sbb - sb * sb / n;
    return vb > 1e-6 ? sab / Math.sqrt(vb) : 0;
  }

  function median(arr) {
    if (!arr.length) return NaN;
    var s = arr.slice().sort(function (a, b) { return a - b; });
    var m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }

  /* ==========================================================================
     Пара снимков → фокус
     ========================================================================== */
  /** Перебор фокуса на сетке ln f: средняя корреляция участков; вершина, вторая вершина. */
  function scanFocal(patches, L, Q, sw, sh, fLo, fHi, d, nvMin) {
    var K = Math.max(2, Math.ceil(Math.log(fHi / fLo) / d));
    var S = new Float64Array(K + 1), maxN = 0;
    for (var p = 0; p < patches.length; p++) maxN = Math.max(maxN, patches[p].n);
    var px = new Float32Array(maxN), py = new Float32Array(maxN);
    for (var k = 0; k <= K; k++) {
      var f = fLo * Math.exp(k * d), s = 0, nv = 0;
      for (var i = 0; i < patches.length; i++) {
        if (!warpPatch(patches[i], L, Q, f, sw, sh, px, py, 0)) continue;
        s += znccAt(patches[i], L, px, py, 0, 0); nv++;
      }
      S[k] = nv >= nvMin ? s / nv : NaN;
    }
    var best = -1;
    for (k = 0; k <= K; k++) if (!isNaN(S[k]) && (best < 0 || S[k] > S[best])) best = k;
    return { S: S, K: K, d: d, best: best, fLo: fLo };
  }
  function peakRefine(scan) {
    var k = scan.best, S = scan.S, off = 0;
    if (k > 0 && k < scan.K && !isNaN(S[k - 1]) && !isNaN(S[k + 1])) {
      var den = S[k - 1] - 2 * S[k] + S[k + 1];
      if (den < 0) off = clamp(0.5 * (S[k - 1] - S[k + 1]) / den, -0.5, 0.5);
    }
    return scan.fLo * Math.exp((k + off) * scan.d);
  }

  /**
   * Пара снимков A и B → фокус, px потока.
   * A, B — подготовленные кадры (prepFrame) одного потока; mA, mB — ориентация (матрицы AR, лента без компаса).
   * opts: { estimateFocalPx (5-10), fRange: [lo, hi] px потока — пределы перебора }.
   * → { ok, reason?, kind, rotDeg, focalPx, rmsPx, perpDeg, nTex, nValid, nMatched, nInliers, coarse, ms }.
   */
  function matchPair(A, B, mA, mB, opts) {
    var t0 = nowMs();
    var est = opts.estimateFocalPx;
    var sw = A.sw, sh = A.sh;
    var Q = relRotation(mA, mB);
    var rot = rotAngleDeg(Q);
    var RA = transpose3(mA), RB = transpose3(mB), pa = poseOf(RA), pb = poseOf(RB);
    var dAz = wrap180(pb.az - pa.az) * Math.cos(((pa.el + pb.el) / 2) * DEG), dEl = pb.el - pa.el;
    var kind = Math.abs(dAz) >= Math.abs(dEl) ? 'yaw' : 'pitch';
    var res = { ok: false, kind: kind, rotDeg: rot, dAzDeg: dAz, dElDeg: dEl, nTex: 0, nValid: 0, nMatched: 0, nInliers: 0 };
    function fail(reason, extra) {
      res.reason = reason; res.ms = nowMs() - t0;
      if (extra) Object.keys(extra).forEach(function (k) { res[k] = extra[k]; });
      return res;
    }
    if (rot < P.minPairRotDeg) return fail('small');
    var fLo = opts.fRange[0], fHi = opts.fRange[1];

    // участки с рисунком в кадре A; заведомо небо или ближняя земля при любом фокусе перебора — сразу не участвуют
    var tiles = A.tiles.filter(function (t) {
      if (!t.tex) return false;
      var e1 = tileElevation(RA, t, fLo), e2 = tileElevation(RA, t, fHi);
      return !(Math.min(e1, e2) > P.skyElDeg || Math.max(e1, e2) < P.groundElDeg);
    });
    res.nTex = tiles.length;
    if (tiles.length < P.inlierMin) return fail('few');
    var p1 = [], p0 = [];
    tiles.forEach(function (t) {
      var a1 = tilePatch(A, t, 1), a0 = tilePatch(A, t, 0);
      if (a1 && a0) { p1.push(a1); p0.push(a0); t.patch1 = a1; t.patch0 = a0; }
    });
    tiles = tiles.filter(function (t) { return t.patch0 && t.patch1; });
    var nvMin = Math.max(8, Math.round(0.15 * tiles.length));

    // грубо: уровень 1 (половина), шаг — не больше 0,6 px сдвига
    var L1 = B.L[1];
    var shiftHi = centerShiftPx(Q, fHi) * L1.kx;
    var d1 = Math.min(0.012, 0.6 / Math.max(1, Math.min(shiftHi, 400)));
    var sc = scanFocal(p1, L1, Q, sw, sh, fLo, fHi, d1, nvMin);
    if (sc.best < 0) return fail('few', { coarse: null });
    var sBest = sc.S[sc.best];
    var fC = peakRefine(sc);
    // вторая вершина: местные максимумы дальше 2,5 px сдвига от первой
    var excl = 2.5 / Math.max(1, centerShiftPx(Q, fC) * L1.kx);
    var s2 = -1;
    for (var k = 0; k <= sc.K; k++) {
      if (isNaN(sc.S[k]) || Math.abs(k - sc.best) * d1 <= excl) continue;
      var l = k > 0 ? sc.S[k - 1] : -Infinity, r = k < sc.K ? sc.S[k + 1] : -Infinity;
      if ((isNaN(l) || sc.S[k] >= l) && (isNaN(r) || sc.S[k] >= r)) s2 = Math.max(s2, sc.S[k]);
    }
    res.coarse = { f: fC, s: sBest, s2: s2, steps: sc.K + 1 };
    if (sBest < P.coarseSMin || sBest - s2 < P.coarseMargin) return fail('nomatch');

    // участки выше P.skyElDeg над горизонтом (облака плывут, небо гладкое) и ниже P.groundElDeg (ближняя земля: при
    // повороте рукой камера сдвигается, и близкое смещается не так, как далёкое) — не участвуют
    tiles = tiles.filter(function (t) {
      t.elDeg = tileElevation(RA, t, fC);
      return t.elDeg <= P.skyElDeg && t.elDeg >= P.groundElDeg;
    });
    res.nGround = tiles.length;
    if (tiles.length < P.inlierMin) return fail('few');
    p0 = tiles.map(function (t) { return t.patch0; });

    // уточнение: уровень 0, ±2,5 шага грубой сетки
    var L0 = B.L[0];
    var shift0 = centerShiftPx(Q, fC) * L0.kx;
    var d0 = Math.min(d1 / 3, 0.25 / Math.max(1, shift0));
    var span = 2.5 * d1;
    var sc0 = scanFocal(p0, L0, Q, sw, sh, fC * Math.exp(-span), fC * Math.exp(span), d0, nvMin);
    if (sc0.best < 0) return fail('nomatch');
    var f1 = peakRefine(sc0);
    res.f1 = f1;

    // каждый участок: поиск ±R px вокруг предсказанного места, доля пикселя по параболе; участок, что не нашёлся
    // рядом, ищется шире (±P.wideRadius): если часть кадра сдвинулась иначе (предмет, близкие предметы), она
    // найдётся там и даст вторую согласную группу — пара тогда не считается (fitMatches)
    var px = new Float32Array(P.tile * P.tile), py = new Float32Array(P.tile * P.tile);
    var matches = [], nValid = 0, nWide = 0;
    var fRange = { minPx: fLo / 1.5, maxPx: fHi * 1.5 };
    function search(t, R) {
      var side = 2 * R + 1, z = new Float64Array(side * side), bi = 0;
      for (var dy = -R; dy <= R; dy++) {
        for (var dx = -R; dx <= R; dx++) {
          var zi = (dy + R) * side + dx + R;
          z[zi] = znccAt(t.patch0, L0, px, py, dx, dy);
          if (z[zi] > z[bi]) bi = zi;
        }
      }
      var bx = (bi % side) - R, by = ((bi / side) | 0) - R, zb = z[bi];
      if (Math.abs(bx) === R || Math.abs(by) === R || zb < P.fineZMin) return null;
      var zl = z[bi - 1], zr = z[bi + 1], zu = z[bi - side], zd = z[bi + side];
      var denx = zl - 2 * zb + zr, deny = zu - 2 * zb + zd;
      var ox = denx < 0 ? clamp(0.5 * (zl - zr) / denx, -0.5, 0.5) : 0;
      var oy = deny < 0 ? clamp(0.5 * (zu - zd) / deny, -0.5, 0.5) : 0;
      return { x: bx + ox, y: by + oy, z: zb };
    }
    /** Все участки: место в кадре B по модели (поворот Qm, фокус fm) и поиск вокруг него → { list, nValid, nWide }. */
    function matchAll(Qm, fm) {
      var list = [], nv = 0, nw = 0;
      for (var i = 0; i < tiles.length; i++) {
        var t = tiles[i];
        if (!warpPatch(t.patch0, L0, Qm, fm, sw, sh, px, py, P.fineRadius + 1)) continue;
        nv++;
        var hit = search(t, P.fineRadius), wide = false;
        if (!hit && warpPatch(t.patch0, L0, Qm, fm, sw, sh, px, py, P.wideRadius + 1)) {
          hit = search(t, P.wideRadius);
          wide = !!hit;
        }
        if (!hit) continue;
        if (wide) nw++;
        var c2 = proj(Qm, [t.X, t.Y], fm);
        if (!c2) continue;
        list.push({ tx: t.tx, ty: t.ty, p1: [t.X, t.Y], p2: [c2[0] + hit.x / L0.kx, c2[1] - hit.y / L0.ky], z: hit.z, wide: wide });
      }
      return { list: list, nValid: nv, nWide: nw };
    }
    var ma = matchAll(Q, f1);
    matches = ma.list; nValid = ma.nValid; nWide = ma.nWide;
    res.nWide = nWide;
    res.nValid = nValid;
    res.nearFrac = nValid ? (matches.length - nWide) / nValid : 0;
    if (opts.keepMatches) res.matches = matches;
    if (matches.length < P.inlierMin) { res.nMatched = matches.length; return fail(nValid < P.inlierMin ? 'few' : 'nomatch'); }
    if (res.nearFrac < P.nearFracMin) { res.nMatched = matches.length; return fail('nomatch'); }
    fitMatches(matches, mA, mB, est, fRange, res);
    if (res.ok) {
      // вторая оценка — по самой картинке (перспектива): не зависит от масштаба гироскопа; фокус пары — середина между
      // оценками, их расхождение входит в ожидаемую ошибку (combinePairs); большой остаток — близкие предметы
      res.fGyroPx = res.focalPx;
      // все сопоставленные участки, а не согласные «по датчику»: отбор по фокусу датчика тянул бы оценку по картинке к нему
      // (при ошибке масштаба гироскопа отбор оставляет участки, чьи сдвиги с ним согласны); выбросы гасят веса Тьюки
      var img = fitImageRotation(Q, matches, res.focalPx);
      if (img) {
        // места участков искались вокруг предсказания по датчику и к нему «прилипают» (шаблон повёрнут и растянут по
        // нему, доля пикселя — по параболе вокруг него): заново — вокруг предсказания по картинке, и подгонка заново,
        // пока фокус меняется больше чем на 0,1 % (не больше P.imgPasses раз)
        var Qi = Q;
        for (var pass = 0; pass < P.imgPasses; pass++) {
          var Q2 = mul33(smallRotation(img.delta), Qi);
          var again = matchAll(Q2, img.f);
          var img2 = again.list.length >= P.inlierMin ? fitImageRotation(Q2, again.list, img.f) : null;
          if (!img2) break;
          var moved = Math.abs(Math.log(img2.f / img.f));
          img = img2; Qi = Q2;
          if (moved < 0.001) break;
        }
        res.fImgPx = img.f;
        res.sImgLn = img.sLnF;
        res.imgRmsPx = img.rmsPx;
        res.imgUsed = img.used;
        res.focalPx = Math.sqrt(res.fGyroPx * img.f);
        if (img.rmsPx > P.imgRmsMaxPx) { res.ok = false; res.reason = 'near'; }
      }
    }
    res.ms = nowMs() - t0;
    return res;
  }

  /**
   * Соответствия точек одной пары → фокус пары (без картинок: для разбора и приборов).
   * matches: [{ p1, p2 — px потока от центра, y вверх; tx, ty — номер участка в сетке (ряды и столбцы) }];
   * mA, mB — матрицы AR; est — estimateFocalPx (5-10); fRange — { minPx, maxPx }; res — куда писать итог.
   * Своя оценка фокуса у каждой точки, отбор согласных с большинством (медиана и MAD ln f), наименьшие квадраты по
   * согласным, проверка сдвига поперёк поворота и остатка модели. → res: { ok, reason?, focalPx, rmsPx, perpDeg, … }.
   */
  function fitMatches(matches, mA, mB, est, fRange, res) {
    res = res || { ok: false };
    var Q = relRotation(mA, mB);
    matches.forEach(function (m) {
      if (m.lf == null) {
        var e = est([{ m1: mA, m2: mB, p1: m.p1, p2: m.p2 }], fRange);
        m.f = e && e.focalPx > 0 ? e.focalPx : NaN;
        m.lf = Math.log(m.f);
      }
    });
    matches = matches.filter(function (m) { return isFinite(m.lf); });
    res.nMatched = matches.length;
    if (matches.length < P.inlierMin) { res.ok = false; res.reason = 'nomatch'; return res; }
    // согласие участков: медиана ln f и разброс по MAD
    var lfs = matches.map(function (m) { return m.lf; });
    var med = median(lfs);
    var mad = median(lfs.map(function (v) { return Math.abs(v - med); }));
    var band = Math.max(3 * 1.4826 * mad, P.inlierBandMin);
    var inl = matches.filter(function (m) { m.inlier = Math.abs(m.lf - med) <= band; return m.inlier; });
    res.nInliers = inl.length;
    var rows = {}, cols = {};
    inl.forEach(function (m) { rows[m.ty] = 1; cols[m.tx] = 1; });
    res.rows = Object.keys(rows).length; res.cols = Object.keys(cols).length;
    if (inl.length < P.inlierMin || inl.length < P.inlierFrac * matches.length ||
        res.rows < P.inlierRowsCols || res.cols < P.inlierRowsCols) { res.ok = false; res.reason = 'nomatch'; return res; }
    // вторая согласная группа среди отброшенных: в кадре два движения (неподвижный фон и предмет, что сдвинулся,
    // или дальние и близкие предметы) — какое из них верное, по одной паре не сказать
    var out = matches.filter(function (m) { return Math.abs(m.lf - med) > band; });
    res.nSecond = 0;
    if (out.length >= P.secondMin) {
      var med2 = median(out.map(function (m) { return m.lf; }));
      var mad2 = median(out.map(function (m) { return Math.abs(m.lf - med2); }));
      var band2 = Math.max(3 * 1.4826 * mad2, P.inlierBandMin);
      res.nSecond = out.filter(function (m) { return Math.abs(m.lf - med2) <= band2; }).length;
      if (res.nSecond >= Math.max(P.secondMin, P.secondFrac * matches.length)) { res.ok = false; res.reason = 'nomatch'; return res; }
    }
    // фокус пары — наименьшие квадраты по согласным участкам (5-10)
    var fin = est(inl.map(function (m) { return { m1: mA, m2: mB, p1: m.p1, p2: m.p2 }; }), fRange);
    if (!fin || !(fin.focalPx > 0)) { res.ok = false; res.reason = 'nomatch'; return res; }
    var f = fin.focalPx;
    // сдвиг поперёк поворота, которого датчик не видел (ложный поворот ленты)
    var ux = -Q[2], uy = -Q[5], un = Math.hypot(ux, uy), perp = [];
    if (un > 1e-9) {
      ux /= un; uy /= un;
      inl.forEach(function (m) {
        var q2 = proj(Q, m.p1, f);
        if (q2) perp.push((m.p2[0] - q2[0]) * -uy + (m.p2[1] - q2[1]) * ux);
      });
    }
    var perpMed = perp.length ? median(perp) : 0;
    res.focalPx = f;
    res.rmsPx = fin.rmsPx;
    res.rmsDeg = Math.atan(fin.rmsPx / f) / DEG;
    res.perpDeg = Math.atan(Math.abs(perpMed) / f) / DEG;
    if (res.perpDeg > P.perpMaxDeg || res.rmsDeg > P.rmsMaxDeg) { res.ok = false; res.reason = 'sensor'; return res; }
    res.ok = true;
    res.reason = null;
    return res;
  }

  /** Поворот на малый вектор v (радианы; направление — ось, длина — угол), матрица построчно. */
  function smallRotation(v) {
    var a = Math.hypot(v[0], v[1], v[2]);
    if (a < 1e-15) return [1, 0, 0, 0, 1, 0, 0, 0, 1];
    var x = v[0] / a, y = v[1] / a, z = v[2] / a, c = Math.cos(a), s = Math.sin(a), t = 1 - c;
    return [t * x * x + c, t * x * y - s * z, t * x * z + s * y,
            t * x * y + s * z, t * y * y + c, t * y * z - s * x,
            t * x * z - s * y, t * y * z + s * x, t * z * z + c];
  }
  function mul33(A, B) {
    var C = new Array(9);
    for (var r = 0; r < 3; r++) for (var c = 0; c < 3; c++) C[r * 3 + c] = A[r * 3] * B[c] + A[r * 3 + 1] * B[3 + c] + A[r * 3 + 2] * B[6 + c];
    return C;
  }
  /** Решение 4×4 (Гаусс с выбором главного): A·x = b; null — вырождено. */
  function solve4(A, b) {
    var M = A.map(function (row, i) { return row.concat([b[i]]); });
    for (var c = 0; c < 4; c++) {
      var p = c;
      for (var r = c + 1; r < 4; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
      if (!(Math.abs(M[p][c]) > 1e-300)) return null;
      var tmp = M[c]; M[c] = M[p]; M[p] = tmp;
      for (r = 0; r < 4; r++) {
        if (r === c) continue;
        var k = M[r][c] / M[c][c];
        for (var j = c; j < 5; j++) M[r][j] -= k * M[c][j];
      }
    }
    return M.map(function (row, i) { return row[4] / row[i]; });
  }

  /**
   * Фокус и поворот по самой картинке: p2 ≈ proj(exp([δ]×)·Qs, p1, f) — четыре числа (ln f и малый поворот δ к
   * повороту датчика Qs); наименьшие квадраты с весами Тьюки (выбросы — без веса). Перспектива кадра (края сдвигаются не
   * так, как середина) отделяет фокус от величины поворота: датчик задаёт только начало подгонки. Остаток этой подгонки
   * велик, если в кадре близкие предметы: при повороте рукой или телом камера сдвигается, и близкое смещается не так,
   * как далёкое (параллакс), — чистым поворотом это не объяснить.
   * → { f, delta, rmsPx — взвешенный остаток, px потока; used — участков с весом } | null (мало точек, вырождено).
   */
  function fitImageRotation(Qs, matches, f0) {
    var n = matches.length;
    if (n < P.inlierMin) return null;
    var x = [Math.log(f0), 0, 0, 0], w = matches.map(function () { return 1; });
    function resid(xx) {
      var Q = mul33(smallRotation([xx[1], xx[2], xx[3]]), Qs), f = Math.exp(xx[0]), out = new Float64Array(2 * n);
      for (var i = 0; i < n; i++) {
        var pp = proj(Q, matches[i].p1, f);
        if (!pp) { out[2 * i] = 1e3; out[2 * i + 1] = 1e3; continue; }
        out[2 * i] = pp[0] - matches[i].p2[0]; out[2 * i + 1] = pp[1] - matches[i].p2[1];
      }
      return out;
    }
    var H = [1e-5, 1e-6, 1e-6, 1e-6], A = null;
    for (var round = 0; round < 4; round++) {
      for (var it = 0; it < 8; it++) {
        var r0 = resid(x), J = [];
        for (var k = 0; k < 4; k++) {
          var xk = x.slice(); xk[k] += H[k];
          var r1 = resid(xk), col = new Float64Array(2 * n);
          for (var q = 0; q < 2 * n; q++) col[q] = (r1[q] - r0[q]) / H[k];
          J.push(col);
        }
        A = [[0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]];
        var b = [0, 0, 0, 0];
        for (var i = 0; i < 2 * n; i++) {
          var wi = w[i >> 1];
          if (!wi) continue;
          for (var a = 0; a < 4; a++) {
            b[a] -= wi * J[a][i] * r0[i];
            for (var c = 0; c < 4; c++) A[a][c] += wi * J[a][i] * J[c][i];
          }
        }
        var dx = solve4(A, b);
        if (!dx) return null;
        for (k = 0; k < 4; k++) x[k] += dx[k];
        if (Math.hypot(dx[0], dx[1], dx[2], dx[3]) < 1e-10) break;
      }
      var rr = resid(x), d = new Array(n);
      for (i = 0; i < n; i++) d[i] = Math.hypot(rr[2 * i], rr[2 * i + 1]);
      var s = Math.max(0.3, 1.4826 * median(d));
      for (i = 0; i < n; i++) { var u = d[i] / (4.685 * s); w[i] = u < 1 ? (1 - u * u) * (1 - u * u) : 0; }
    }
    var rf = resid(x), sw2 = 0, swr = 0, used = 0;
    for (i = 0; i < n; i++) {
      if (!w[i]) continue;
      used++; sw2 += w[i]; swr += w[i] * (rf[2 * i] * rf[2 * i] + rf[2 * i + 1] * rf[2 * i + 1]);
    }
    if (used < P.inlierMin || !isFinite(x[0])) return null;
    // разброс ln f: σ² остатка × (JᵀWJ)⁻¹[0][0] (матрица — с последнего шага)
    var col = A ? solve4(A, [1, 0, 0, 0]) : null;
    var s2 = swr / Math.max(1, 2 * sw2 - 4);
    var sLnF = col && col[0] > 0 ? Math.sqrt(s2 * col[0]) : null;
    return { f: Math.exp(x[0]), delta: [x[1], x[2], x[3]], rmsPx: Math.sqrt(swr / sw2), used: used, sLnF: sLnF };
  }

  /* ==========================================================================
     Пары → угол, разброс, ожидаемая ошибка у края
     ========================================================================== */
  /**
   * pairs — итоги matchPair; sw, sh — поток; fovFromF(f) — угол по длинной стороне (fovLongFromFocalPx 5-10).
   * → { focalPx, fovLongDeg, fovErrDeg, edgeErrDeg, eRel, n, nYaw, nPitch, used, dropped, sd, sModel, dYawPitch } | null.
   */
  function combinePairs(pairs, sw, sh, fovFromF) {
    var ok = pairs.filter(function (p) { return p.ok; });
    if (!ok.length) return null;
    var med = median(ok.map(function (p) { return Math.log(p.focalPx); }));
    var used = [], dropped = [];
    ok.forEach(function (p) { (Math.abs(Math.log(p.focalPx) - med) <= P.pairOutlier ? used : dropped).push(p); });
    var n = used.length;
    if (!n) return null;
    var lf = used.map(function (p) { return Math.log(p.focalPx); });
    var mean = lf.reduce(function (a, b) { return a + b; }, 0) / n;
    var sd = n > 1 ? Math.sqrt(lf.reduce(function (a, b) { return a + (b - mean) * (b - mean); }, 0) / (n - 1)) : 0;
    var sm = 0;
    used.forEach(function (p) {
      var th = Math.max(P.minPairRotDeg, p.rotDeg) * DEG;
      sm += Math.pow(2 * P.sensorSigmaDeg * DEG / Math.sin(2 * th), 2);
    });
    var sModel = Math.sqrt(sm / n);
    var yaw = used.filter(function (p) { return p.kind === 'yaw'; }), pit = used.filter(function (p) { return p.kind === 'pitch'; });
    function mlf(list) { return list.reduce(function (a, p) { return a + Math.log(p.focalPx); }, 0) / list.length; }
    var dyp = yaw.length && pit.length ? Math.abs(mlf(yaw) - mlf(pit)) : 0;
    // расхождение оценки по датчику и по картинке (у пар, где есть обе): ошибается одна из них — гироскоп (масштаб)
    // или картинка (искажения объектива); итог — середина между ними, доля P.dgiFactor расхождения — в ожидаемую ошибку
    var both = used.filter(function (p) { return p.fGyroPx > 0 && p.fImgPx > 0; });
    var lgG = both.length ? both.reduce(function (a, p) { return a + Math.log(p.fGyroPx); }, 0) / both.length : NaN;
    // оценка по картинке — с весами по её разбросу: у пар вбок (короткая сторона кадра) перспектива слабее, разброс
    // больше (0,3–1 % против 0,03–0,1 % у пар наклоном)
    var wsum = 0, lgI = NaN;
    if (both.length) {
      lgI = 0;
      both.forEach(function (p) {
        var s = Math.max(P.imgSigmaMin, p.sImgLn > 0 ? p.sImgLn : P.imgSigmaMin), w = 1 / (s * s);
        lgI += w * Math.log(p.fImgPx); wsum += w;
      });
      lgI /= wsum;
    }
    var dgi = both.length ? Math.abs(lgG - lgI) : 0;
    var sem = Math.max(sd, sModel) / Math.sqrt(n);
    // сумма, а не корень из суммы квадратов: части не независимы (поворот рукой с близкими предметами сдвигает и пары
    // вбок, и наклоном, и расхождение датчик—картинка в одну сторону). Середина между оценками ошибается на половину
    // расхождения плюс ошибку верной из двух, а та бывает больше своего разброса (опыт с гироскопом +5 %: картинка
    // −0,2…−0,8 %) — отсюда P.dgiFactor 0,6, а не 0,5
    // движение картинки, которого поворот не объясняет (остаток подгонки по картинке — близкие предметы, сдвиг руки),
    // относительно сдвига от поворота: доля, на которую оно может увести фокус
    var nearList = used.filter(function (p) { return p.imgRmsPx != null && p.rotDeg > 0; });
    var eNear = nearList.length ? nearList.reduce(function (a, p) {
      return a + p.imgRmsPx / (Math.exp(mean) * Math.tan(Math.max(P.minPairRotDeg, p.rotDeg) * DEG));
    }, 0) / nearList.length : 0;
    var eRel = 2 * sem + dyp / 2 + P.dgiFactor * dgi + eNear;
    // фокус — середина между оценкой по датчику и по картинке (у каждой своя ошибка: масштаб гироскопа или искажения
    // объектива); оценок по картинке нет — среднее пар
    var f = both.length ? Math.exp((lgG + lgI) / 2) : Math.exp(mean);
    // чувствительность метки к ошибке фокуса: худшая точка кадра потока (угол рамки)
    var uc = Math.hypot(sw / 2, sh / 2) / f;
    var sens = (uc < 1 ? uc / (1 + uc * uc) : 0.5) / DEG;
    var uL = (Math.max(sw, sh) / 2) / f;
    return {
      focalPx: f, fovLongDeg: fovFromF(f), fovErrDeg: 2 * uL / (1 + uL * uL) / DEG * eRel,
      edgeErrDeg: sens * eRel, eRel: eRel, n: n, nYaw: yaw.length, nPitch: pit.length,
      used: used.map(function (p) { return p.id; }), dropped: dropped.map(function (p) { return p.id; }),
      sd: sd, sModel: sModel, dYawPitch: dyp, dGyroImage: dgi, sem: sem, eNear: eNear,
      fGyroPx: both.length ? Math.exp(lgG) : null, fImgPx: both.length ? Math.exp(lgI) : null
    };
  }

  /** Правило приёма итога (карточка 5-11, уточнение 3): есть пары обоих видов (вбок и наклоном), ожидаемая ошибка метки
   *  у края кадра — не больше P.edgeMaxDeg (1°), угол — в пределах хранения 5-10 (30…130°). c — итог combinePairs. */
  function acceptable(c) {
    return !!c && c.nYaw > 0 && c.nPitch > 0 && c.edgeErrDeg <= P.edgeMaxDeg &&
      c.fovLongDeg >= P.fovMinDeg && c.fovLongDeg <= P.fovMaxDeg;
  }

  /* ==========================================================================
     Логика шагов (без страницы): события ориентации и кадры → подсказки, снимки, пары, итог
     ========================================================================== */
  /**
   * opts:
   *   estimateFocalPx, fovLongFromFocalPx, computeFocalPx — функции ar-render.js (5-10);
   *   arKey() — ключ камеры AR (5-10: SatContactCamera.currentKey); null — сверить не с чем;
   *   record — держать снимки и отсчёты для разбора (итог: result.record).
   * Вызовы (t — мс, одни часы для всего):
   *   orientation(t, alpha, beta, gamma, absolute) — событие deviceorientation;
   *   frame(t, gray, w, h, streamW, streamH, { key, zoom }) — уменьшенный серый кадр потока;
   *   tick(t) — таймеры; view() — что показать человеку; result() — итог или null; cancel().
   */
  function createSession(opts) {
    opts = opts || {};
    var est = opts.estimateFocalPx, fovFromF0 = opts.fovLongFromFocalPx, fFromFov0 = opts.computeFocalPx;
    var S = {
      phase: 'start', t0: null, now: 0, phaseSince: 0,
      R: null, tR: null, nReadings: 0, nAbsolute: 0,
      stream: null, key0: null, frames: [],
      still: null,
      stops: [], ref: null, az0: null,
      move: null, pairs: [], fails: 0, failKind: null, failRun: 0, fEst: null, comb: null,
      feedback: null, status: 'wait', statusText: '', progress: 0, lastAim: null, aimCheckT: -1e9,
      lastKeptT: null, frameCost: [],
      out: null, record: opts.record ? { stops: [], pairs: [], orient: [], lastOrientT: null } : null
    };

    function fovFromF(f) { return fovFromF0(S.stream.sw, S.stream.sh, S.stream.sw, S.stream.sh, f); }
    function fFromFov(fov) { return fFromFov0(S.stream.sw, S.stream.sh, S.stream.sw, S.stream.sh, fov); }
    function setPhase(p) { S.phase = p; S.phaseSince = S.now; S.progress = 0; }
    function finish(ok, reason, text) {
      var c = S.comb;
      S.out = {
        ok: ok, reason: reason || null, text: text, version: VERSION, source: 'auto',
        cameraKey: S.key0, streamWidth: S.stream ? S.stream.sw : 0, streamHeight: S.stream ? S.stream.sh : 0,
        fovLongDeg: ok && c ? c.fovLongDeg : null, focalPx: ok && c ? c.focalPx : null,
        fovErrDeg: ok && c ? c.fovErrDeg : null, edgeErrDeg: ok && c ? c.edgeErrDeg : null,
        combined: c ? JSON.parse(JSON.stringify(c)) : null,
        pairs: S.pairs.map(pairSummary), durationMs: S.t0 != null ? S.now - S.t0 : 0,
        computeMs: S.pairs.reduce(function (a, p) { return a + (p.ms || 0); }, 0),
        computeMsMax: S.pairs.reduce(function (a, p) { return Math.max(a, p.ms || 0); }, 0),
        // время расчёта: каждой пары и обработки кадров логикой шагов (кадр, где считалась пара, — самый долгий)
        timing: { pairMs: S.pairs.map(function (p) { return p.ms != null ? Math.round(p.ms) : null; }),
                  frames: costStats(S.frameCost) }
      };
      if (S.record) {
        delete S.record.lastOrientT;
        S.out.record = S.record;
        S.out.timing.frameMs = S.frameCost.map(function (v) { return Math.round(v * 10) / 10; });
      }
      setPhase(ok ? 'done' : (reason === 'cancelled' ? 'cancelled' : 'failed'));
      S.status = ok ? 'ok' : 'bad';
      S.statusText = text;
    }
    function pairSummary(p) {
      return { id: p.id, ok: p.ok, reason: p.reason || null, kind: p.kind, rotDeg: round3(p.rotDeg),
               focalPx: p.focalPx ? round3(p.focalPx) : null,
               fovLongDeg: p.focalPx ? round3(fovFromF(p.focalPx)) : null, rmsPx: p.rmsPx != null ? round3(p.rmsPx) : null,
               perpDeg: p.perpDeg != null ? round3(p.perpDeg) : null, nTex: p.nTex, nValid: p.nValid,
               nMatched: p.nMatched, nInliers: p.nInliers, coarse: p.coarse || null, ms: p.ms != null ? Math.round(p.ms) : null,
               fGyroPx: p.fGyroPx ? round3(p.fGyroPx) : null, fImgPx: p.fImgPx ? round3(p.fImgPx) : null,
               imgRmsPx: p.imgRmsPx != null ? round3(p.imgRmsPx) : null, sImgLn: p.sImgLn != null ? round9(p.sImgLn) : null };
    }
    function terminal() { return S.phase === 'done' || S.phase === 'failed' || S.phase === 'cancelled'; }

    /* ---------- неподвижность: лента и картинка ---------- */
    function stillTolPx() {
      var f = S.fEst || fFromFov(67.5);
      return Math.max(0.35, f * S.stream.kx * Math.tan(P.stillDeg * DEG));
    }
    function resetStill(fr) {
      var grid = tileGrid(fr.g, S.stream.w, S.stream.h);
      var cand = grid.tiles.filter(function (t) { return t.tex; }).sort(function (a, b) { return b.lam - a.lam; });
      // до 12 участков, разнесённых по кадру
      var pick = [], used = {};
      for (var i = 0; i < cand.length && pick.length < 12; i++) {
        var c = cand[i], key = (c.tx >> 2) + ':' + (c.ty >> 2);
        if (used[key]) continue;
        used[key] = 1; pick.push(c);
      }
      var ref = { sw: S.stream.sw, sh: S.stream.sh, L: [{ g: fr.g, w: S.stream.w, h: S.stream.h, kx: S.stream.kx, ky: S.stream.ky }] };
      S.still = {
        imgT: fr.t, R: S.R, sensT: fr.t,
        patches: pick.map(function (t) { return tilePatch(ref, t, 0); }).filter(Boolean)
      };
    }
    var IDQ = [1, 0, 0, 0, 1, 0, 0, 0, 1];
    function imageShift(fr) {
      var st = S.still, L = { g: fr.g, w: S.stream.w, h: S.stream.h, kx: S.stream.kx, ky: S.stream.ky };
      if (!st.patches.length) return 0;
      var R = 2, px = new Float32Array(P.tile * P.tile), py = new Float32Array(P.tile * P.tile), shifts = [], border = 0;
      for (var i = 0; i < st.patches.length; i++) {
        var p = st.patches[i];
        if (!warpPatch(p, L, IDQ, 1000, S.stream.sw, S.stream.sh, px, py, R + 1)) continue;
        var best = -2, bx = 0, by = 0, zz = {};
        for (var dy = -R; dy <= R; dy++) {
          for (var dx = -R; dx <= R; dx++) {
            var v = znccAt(p, L, px, py, dx, dy);
            zz[dx + ',' + dy] = v;
            if (v > best) { best = v; bx = dx; by = dy; }
          }
        }
        if (Math.abs(bx) === R || Math.abs(by) === R) { border++; continue; }
        var zl = zz[(bx - 1) + ',' + by], zr = zz[(bx + 1) + ',' + by], zu = zz[bx + ',' + (by - 1)], zd = zz[bx + ',' + (by + 1)];
        var ox = (zl - 2 * best + zr) < 0 ? clamp(0.5 * (zl - zr) / (zl - 2 * best + zr), -0.5, 0.5) : 0;
        var oy = (zu - 2 * best + zd) < 0 ? clamp(0.5 * (zu - zd) / (zu - 2 * best + zd), -0.5, 0.5) : 0;
        shifts.push(Math.hypot(bx + ox, by + oy));
      }
      if (border > shifts.length) return Infinity;
      return shifts.length ? median(shifts) : 0;
    }
    function updateStill(fr) {
      if (!S.still) { resetStill(fr); return; }
      if (S.R && S.still.R && angleBetween(S.R, S.still.R) > P.stillDeg) { S.still.R = S.R; S.still.sensT = fr.t; S.lastMoveT = fr.t; }
      if (!S.still.R && S.R) { S.still.R = S.R; S.still.sensT = fr.t; }
      var sh = imageShift(fr);
      if (sh > stillTolPx()) { resetStill(fr); S.lastMoveT = fr.t; }
    }
    function stillFor() { return S.still ? S.now - Math.max(S.still.imgT, S.still.sensT) : 0; }
    /** «Замрите» или «телефон двигается»: неподвижность сбило движение меньше 0,4 с назад. */
    function holdText(base) { return S.lastMoveT != null && S.now - S.lastMoveT < 400 ? T.moving : base; }

    /* ---------- снимок ---------- */
    function capture() {
      var from = Math.max(S.now - P.avgMs, S.still ? Math.max(S.still.imgT, S.still.sensT) : 0);
      var list = S.frames.filter(function (f) { return f.t >= from && f.R; });
      if (list.length < 2) return null;
      var n = S.stream.w * S.stream.h, g = new Float32Array(n);
      list.forEach(function (f) { for (var i = 0; i < n; i++) g[i] += f.g[i]; });
      for (var i = 0; i < n; i++) g[i] /= list.length;
      var R = meanRotation(list.map(function (f) { return f.R; }));
      var stop = { id: S.stops.length, t: S.now, R: R, m: transpose3(R), pose: poseOf(R), nFrames: list.length,
                   frame: prepFrame(g, S.stream.w, S.stream.h, S.stream.sw, S.stream.sh) };
      S.stops.push(stop);
      if (S.record) {
        S.record.stops.push({ id: stop.id, t: Math.round(S.now - S.t0), m: stop.m.map(round9), nFrames: list.length,
                              spanMs: Math.round(list[list.length - 1].t - list[0].t), w: S.stream.w, h: S.stream.h, gray: encodeGray(g) });
      }
      S.still = null;
      return stop;
    }

    /* ---------- шаг: какой поворот следующий ---------- */
    function nextMove() {
      var okP = S.pairs.filter(function (p) { return p.ok; });
      var nY = okP.filter(function (p) { return p.kind === 'yaw'; }).length, nP = okP.length - nY;
      var kind;
      if (S.failKind && S.failRun > 0 && S.failRun < 3) kind = S.failKind;
      else if (S.failKind && S.failRun >= 3) kind = S.failKind === 'yaw' ? 'pitch' : 'yaw';
      else kind = nY <= nP ? 'yaw' : 'pitch';
      var ref = S.ref.pose, dir;
      if (kind === 'yaw') dir = wrap180(ref.az - S.az0) > 2 ? -1 : 1;
      // наклон — сначала вверх: ниже горизонта близкая земля (параллакс), выше — дома и небо; с высоты — обратно вниз
      else dir = ref.el < 5 ? 1 : -1;
      var hfov = null, vfov = null;
      if (S.fEst) {
        hfov = 2 * Math.atan((S.stream.sw / 2) / S.fEst) / DEG;
        vfov = 2 * Math.atan((S.stream.sh / 2) / S.fEst) / DEG;
      }
      var target;
      if (kind === 'yaw') target = hfov ? clamp(P.yawFrac * hfov, P.rotMinDeg, P.yawMaxDeg) : P.yawFirstDeg;
      else target = vfov ? clamp(P.pitchFrac * vfov, P.rotMinDeg, P.pitchMaxDeg) : P.pitchFirstDeg;
      target = Math.round(target);
      var lo = Math.max(P.rotMinDeg, P.bandLo * target), hi = P.bandHi * target;
      var fovAxis = kind === 'yaw' ? hfov : vfov;
      if (fovAxis) hi = Math.min(hi, P.overlapMax * fovAxis);
      if (hi < lo + 2) hi = lo + 2;
      S.move = { kind: kind, dir: dir, target: target, lo: lo, hi: hi };
      setPhase('move');
    }

    /* ---------- пара: расчёт и решение ---------- */
    function fRange() {
      if (S.fEst) return [S.fEst / (1 + P.searchNarrow), S.fEst * (1 + P.searchNarrow)];
      return [fFromFov(P.searchFovMaxDeg), fFromFov(P.searchFovMinDeg)];
    }
    function computePair(a, b) {
      var r;
      try {
        r = matchPair(a.frame, b.frame, a.m, b.m, { estimateFocalPx: est, fRange: fRange() });
        // узкий поиск (±15 % от найденного раньше) не нашёл — вдруг раньше ошиблись: широкий поиск
        if (!r.ok && r.reason === 'nomatch' && S.fEst) {
          var wide = matchPair(a.frame, b.frame, a.m, b.m, { estimateFocalPx: est,
            fRange: [fFromFov(P.searchFovMaxDeg), fFromFov(P.searchFovMinDeg)] });
          wide.narrowFailed = true;
          wide.ms = (wide.ms || 0) + (r.ms || 0);
          r = wide;
        }
      } catch (e) {
        r = { ok: false, reason: 'error', error: String(e && e.message || e), kind: S.move ? S.move.kind : null, rotDeg: 0 };
      }
      r.id = S.pairs.length; r.a = a.id; r.b = b.id;
      S.pairs.push(r);
      if (S.record) S.record.pairs.push({ id: r.id, a: a.id, b: b.id });
      return r;
    }
    function pairText(r) {
      if (r.ok) return T.pairOk;
      if (r.reason === 'few') return T.pairFewObjects;
      if (r.reason === 'sensor') return T.pairSensor;
      if (r.reason === 'near') return T.pairNear;
      if (r.reason === 'small') return T.pairSmall;
      return T.pairNoMatch;
    }
    function afterPair(r, stop) {
      if (r.ok) {
        S.failKind = null; S.failRun = 0;
        S.comb = combinePairs(S.pairs, S.stream.sw, S.stream.sh, fovFromF);
        if (S.comb) S.fEst = S.comb.focalPx;
        S.ref = stop;
      } else {
        S.fails++;
        if (S.failKind === r.kind) S.failRun++; else { S.failKind = r.kind; S.failRun = 1; }
        S.ref = stop;
      }
      S.feedback = { until: S.now + P.feedbackMs, ok: r.ok, text: pairText(r), reason: r.reason, reaim: !r.ok && (r.reason === 'few' || r.reason === 'nomatch') };
      setPhase('feedback');
      S.status = r.ok ? 'ok' : 'bad';
      S.statusText = S.feedback.text;
    }
    function decide() {
      var c = S.comb, okN = S.pairs.filter(function (p) { return p.ok; }).length;
      var good = acceptable(c);
      if (good && c.n >= P.pairsNeeded) return done();
      if (okN >= P.pairsMax) return finish(false, 'spread', T.failSpread);
      if (S.fails >= P.failsMax) {
        if (good && c.n >= P.pairsMin) return done();
        var counts = {};
        S.pairs.forEach(function (p) { if (!p.ok) counts[p.reason] = (counts[p.reason] || 0) + 1; });
        var top = Object.keys(counts).sort(function (a, b) { return counts[b] - counts[a]; })[0];
        var why = { few: ['few-objects', T.failFewObjects], sensor: ['sensor', T.failSensor], near: ['near', T.failNear] }[top] ||
          ['no-match', T.failNoMatch];
        return finish(false, why[0], why[1]);
      }
      if (S.feedback && S.feedback.reaim) { S.ref = null; S.still = null; setPhase('aim'); return; }
      nextMove();
    }
    function done() {
      if (typeof opts.arKey === 'function') {
        var k = null;
        try { k = opts.arKey(); } catch (e) { k = null; }
        if (k != null && k !== S.key0) return finish(false, 'key-mismatch', T.failKeyMismatch);
      }
      var c = S.comb;
      finish(true, null, fmt(T.done, { fov: fmtNum(c.fovLongDeg, 1), e: fmtNum(Math.max(0.1, c.edgeErrDeg), 1) }));
    }

    /* ---------- проверки кадра для прицеливания ---------- */
    function aimCheck(fr) {
      if (S.now - S.aimCheckT >= 250 || !S.lastAim) {
        S.aimCheckT = S.now;
        var grid = tileGrid(fr.g, S.stream.w, S.stream.h);
        S.lastAim = { nTex: grid.nTex, mean: grid.mean, satFrac: grid.satFrac };
      }
      var a = S.lastAim, pose = S.R ? poseOf(S.R) : null;
      if (!pose) return T.aim;
      if (S.stream.sw > S.stream.sh) return T.portrait;
      if (pose.el > P.aimElMaxDeg) return T.tooHigh;
      if (pose.el < -P.aimElMaxDeg) return T.tooLow;
      if (Math.abs(pose.roll) > P.rollMaxDeg) return T.roll;
      if (a.mean < P.darkMean) return T.dark;
      if (a.satFrac > P.brightSat) return T.bright;
      if (a.nTex < P.aimTexTiles) return T.fewObjects;
      return null;
    }

    /* ---------- что видит человек ---------- */
    function moveState() {
      var m = S.move, ref = S.ref.pose, cur = S.R ? poseOf(S.R) : ref;
      var dAz = wrap180(cur.az - ref.az) * Math.cos(((cur.el + ref.el) / 2) * DEG), dEl = cur.el - ref.el;
      var along = (m.kind === 'yaw' ? dAz : dEl) * m.dir;
      var off = m.kind === 'yaw' ? dEl : dAz;
      var bad = null;
      if (along < -P.wrongDirDeg) bad = m.kind === 'yaw' ? (m.dir > 0 ? T.wrongRight : T.wrongLeft) : (m.dir > 0 ? T.wrongUp : T.wrongDown);
      else if (along > m.hi) bad = T.tooFar;
      else if (Math.abs(off) > P.offAxisMaxDeg) bad = m.kind === 'yaw' ? T.keepLevel : T.keepAzimuth;
      else if (Math.abs(cur.roll) > P.rollMaxDeg) bad = T.roll;
      return { along: along, off: off, bad: bad, inBand: !bad && along >= m.lo && along <= m.hi };
    }

    /* ---------- входы ---------- */
    function orientation(t, alpha, beta, gamma, absolute) {
      S.now = Math.max(S.now, t);
      if (S.t0 == null) S.t0 = t;
      if (terminal()) return;
      if (alpha == null || beta == null || gamma == null || !isFinite(alpha) || !isFinite(beta) || !isFinite(gamma)) return;
      if (absolute === true) { S.nAbsolute++; return; }
      S.R = matFromEuler(alpha, beta, gamma);
      S.tR = t;
      S.nReadings++;
      // для разбора: углы ленты — не чаще раза в 30 мс, мс от начала и градусы
      if (S.record && (S.record.lastOrientT == null || t - S.record.lastOrientT >= 30)) {
        S.record.lastOrientT = t;
        S.record.orient.push([Math.round(t - S.t0), round3(alpha), round3(beta), round3(gamma)]);
      }
    }

    function frame(t, gray, w, h, sw, sh, info) {
      S.now = Math.max(S.now, t);
      if (S.t0 == null) S.t0 = t;
      if (terminal()) return;
      info = info || {};
      if (!S.stream) {
        var as = analysisSize(sw, sh);
        S.stream = { sw: sw, sh: sh, w: as.w, h: as.h, kx: as.w / sw, ky: as.h / sh };
        S.key0 = info.key != null ? info.key : null;
        if (S.record) S.record.stream = { sw: sw, sh: sh, w: as.w, h: as.h, key: S.key0 };
        setPhase('aim');
      }
      if (w !== S.stream.w || h !== S.stream.h || sw !== S.stream.sw || sh !== S.stream.sh ||
          (info.key != null && info.key !== S.key0)) {
        return finish(false, 'camera-changed', T.failCameraChanged);
      }
      if (info.zoom != null && Math.abs(info.zoom - 1) > 1e-6) return finish(false, 'zoom', T.failZoom);
      var t0 = nowMs();
      var fr = { t: t, g: gray, R: S.R };
      // кадр для снимка — копией в байтах, не чаще P.ringMinDtMs; держатся кадры последних P.ringMs
      if (S.lastKeptT == null || t - S.lastKeptT >= P.ringMinDtMs) {
        var n = gray.length, u8 = new Uint8Array(n);
        for (var i = 0; i < n; i++) { var v = gray[i]; u8[i] = v <= 0 ? 0 : (v >= 255 ? 255 : (v + 0.5) | 0); }
        S.frames.push({ t: t, g: u8, R: S.R });
        S.lastKeptT = t;
      }
      while (S.frames.length && S.frames[0].t < t - P.ringMs) S.frames.shift();
      step(fr);
      if (S.frameCost.length < 20000) S.frameCost.push(nowMs() - t0);
    }

    function step(fr) {
      if (S.phase === 'feedback' || S.phase === 'start' || terminal()) return;
      if (S.phase === 'compute') {
        // пара считается на следующем кадре после снимка: человек успевает увидеть «Считаю…»
        if (S.pending) {
          var pend = S.pending;
          S.pending = null;
          afterPair(computePair(pend.a, pend.b), pend.b);
        }
        return;
      }
      if (!S.R) { S.status = 'wait'; S.statusText = T.aim; return; }
      updateStill(fr);
      if (S.phase === 'aim') {
        var why = aimCheck(fr);
        if (why) { S.status = 'bad'; S.statusText = why; S.progress = 0; S.still = null; return; }
        S.status = 'progress'; S.statusText = holdText(T.aimHold);
        S.progress = clamp(stillFor() / P.holdMs, 0, 1);
        if (stillFor() >= P.holdMs) {
          var st = capture();
          if (st) {
            S.ref = st;
            if (S.az0 == null) S.az0 = st.pose.az;
            nextMove();
          }
        }
        return;
      }
      if (S.phase === 'move') {
        var ms = moveState();
        if (ms.bad) { S.status = 'bad'; S.statusText = ms.bad; S.progress = 0; return; }
        if (!ms.inBand) {
          S.status = 'progress';
          S.statusText = fmt(T.progress, { x: Math.max(0, Math.round(ms.along)), n: S.move.target });
          S.progress = 0;
          return;
        }
        S.status = 'progress'; S.statusText = holdText(T.hold);
        S.progress = clamp(stillFor() / P.holdMs, 0, 1);
        if (stillFor() >= P.holdMs) {
          var b = capture();
          if (!b) return;
          setPhase('compute');
          S.status = 'wait'; S.statusText = T.compute;
          S.pending = { a: S.ref, b: b };
        }
      }
    }

    function tick(t) {
      S.now = Math.max(S.now, t);
      if (S.t0 == null) S.t0 = t;
      if (terminal()) return view();
      if (S.now - S.t0 > P.sessionMs) { finish(false, 'timeout', T.failTimeout); return view(); }
      if (!S.nReadings && S.now - S.t0 > P.feedWaitMs) {
        if (S.nAbsolute) finish(false, 'feed-absolute', T.failFeedAbsolute);
        else finish(false, 'feed-none', T.failFeedNone);
        return view();
      }
      if (S.phase === 'feedback' && S.now >= S.feedback.until) decide();
      return view();
    }

    function view() {
      var v = {
        phase: S.phase, status: S.status, statusText: S.statusText, progress: S.progress,
        step: Math.min(P.pairsNeeded, S.pairs.filter(function (p) { return p.ok; }).length + (S.phase === 'done' ? 0 : 1)),
        steps: P.pairsNeeded, title: '', text: '', gauge: null, hint: null,
        pairs: S.pairs.map(function (p) { return { kind: p.kind, ok: p.ok, reason: p.reason || null }; }),
        result: S.out
      };
      if (S.phase === 'aim' || S.phase === 'start') { v.title = T.titleAim; v.text = T.aim; }
      else if (S.phase === 'move' || S.phase === 'compute' || S.phase === 'feedback') {
        var m = S.move;
        v.title = fmt(T.titleMove, { n: v.step, m: v.steps });
        if (m) {
          var key = m.kind === 'yaw' ? (m.dir > 0 ? 'yawRight' : 'yawLeft') : (m.dir > 0 ? 'pitchUp' : 'pitchDown');
          v.text = fmt(T[key], { n: m.target });
          if (S.phase === 'move' && S.ref) {
            var ms = moveState();
            v.gauge = { axis: m.kind, dir: m.dir, value: Math.round(ms.along * 10) / 10, target: m.target,
                        lo: Math.round(m.lo * 10) / 10, hi: Math.round(m.hi * 10) / 10 };
          }
        }
      } else if (S.out) { v.title = T.titleAim; v.text = S.out.text; }
      if ((S.phase === 'aim' || S.phase === 'move') && S.now - S.phaseSince > P.hintMs) v.hint = T.hint;
      return v;
    }

    function cancel() { if (!terminal()) finish(false, 'cancelled', T.cancelled); }

    return {
      orientation: orientation, frame: frame, tick: tick, view: view, cancel: cancel,
      result: function () { return S.out; },
      debug: function () {
        return { phase: S.phase, move: S.move, fEst: S.fEst, comb: S.comb, nStops: S.stops.length,
                 pairs: S.pairs.map(pairSummary), still: S.still ? { imgT: S.still.imgT, sensT: S.still.sensT } : null,
                 ref: S.ref ? { id: S.ref.id, pose: S.ref.pose } : null, pose: S.R ? poseOf(S.R) : null };
      }
    };
  }

  /* ==========================================================================
     Снимки для разбора: серый кадр ↔ строка base64 (без Buffer и btoa)
     ========================================================================== */
  var B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  function encodeGray(g) {
    var n = g.length, out = [], i;
    var b = new Uint8Array(n);
    for (i = 0; i < n; i++) b[i] = clamp(Math.round(g[i]), 0, 255);
    for (i = 0; i < n; i += 3) {
      var a0 = b[i], a1 = i + 1 < n ? b[i + 1] : 0, a2 = i + 2 < n ? b[i + 2] : 0;
      var v = (a0 << 16) | (a1 << 8) | a2;
      out.push(B64[(v >> 18) & 63], B64[(v >> 12) & 63], i + 1 < n ? B64[(v >> 6) & 63] : '=', i + 2 < n ? B64[v & 63] : '=');
    }
    return out.join('');
  }
  function decodeGray(s, n) {
    var map = {}, i;
    for (i = 0; i < 64; i++) map[B64[i]] = i;
    var g = new Float32Array(n), k = 0;
    for (i = 0; i < s.length && k < n; i += 4) {
      var v = (map[s[i]] << 18) | (map[s[i + 1]] << 12) | ((map[s[i + 2]] || 0) << 6) | (map[s[i + 3]] || 0);
      g[k++] = (v >> 16) & 255;
      if (k < n) g[k++] = (v >> 8) & 255;
      if (k < n) g[k++] = v & 255;
    }
    return g;
  }
  function round3(x) { return Math.round(x * 1000) / 1000; }
  function round9(x) { return Math.round(x * 1e9) / 1e9; }
  /** Сводка времени, мс: число, медиана, 95 %, худшее. */
  function costStats(arr) {
    if (!arr.length) return { n: 0, medianMs: null, p95Ms: null, maxMs: null };
    var s = arr.slice().sort(function (a, b) { return a - b; });
    var q = function (p) { return Math.round(s[Math.min(s.length - 1, Math.floor(p * s.length))] * 100) / 100; };
    return { n: s.length, medianMs: q(0.5), p95Ms: q(0.95), maxMs: Math.round(s[s.length - 1] * 100) / 100 };
  }

  /** Разбор записанного замера (record из result): снова считает пары и итог. */
  function analyzeRecord(rec, fns) {
    var sw = rec.stream.sw, sh = rec.stream.sh, w = rec.stream.w, h = rec.stream.h;
    var stops = rec.stops.map(function (s) {
      return { id: s.id, m: s.m, frame: prepFrame(decodeGray(s.gray, w * h), w, h, sw, sh) };
    });
    var byId = {};
    stops.forEach(function (s) { byId[s.id] = s; });
    var fLo = fns.computeFocalPx(sw, sh, sw, sh, P.searchFovMaxDeg), fHi = fns.computeFocalPx(sw, sh, sw, sh, P.searchFovMinDeg);
    var pairs = rec.pairs.map(function (pp) {
      var r = matchPair(byId[pp.a].frame, byId[pp.b].frame, byId[pp.a].m, byId[pp.b].m,
        { estimateFocalPx: fns.estimateFocalPx, fRange: [fLo, fHi] });
      r.id = pp.id; r.a = pp.a; r.b = pp.b;
      return r;
    });
    var comb = combinePairs(pairs, sw, sh, function (f) { return fns.fovLongFromFocalPx(sw, sh, sw, sh, f); });
    return { pairs: pairs, combined: comb };
  }

  /* ==========================================================================
     Обвязка для браузера: камера AR (5-10), кадры видео, лента ориентации
     ========================================================================== */
  function nowMs() {
    return (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
  }

  /**
   * Замер угла в браузере.
   * opts:
   *   camera — вход камеры AR задачи 5-10 (по умолчанию window.SatContactCamera): open() → Promise<{ stream }>,
   *            keyOf(stream, video) — ключ камеры, currentKey() — ключ камеры AR; сам модуль камеру не открывает;
   *   stream — уже открытый той же функцией поток (тогда open() не зовётся; закрывает его вызвавший);
   *   video  — элемент <video> с этим потоком (если нет — модуль заводит свой, невидимый);
   *   onUpdate(view) — что показать человеку (зовётся на каждом кадре и раз в 100 мс);
   *   onDone(result) — итог (угол, разброс, ключ камеры) или отказ с причиной; записи нет (её делает AR, этап 2);
   *   record — сохранить снимки и отсчёты в итоге (для разбора);
   *   keepStream — поток, открытый модулем через open(), в конце не закрывать (по умолчанию закрывается).
   * → { stop() — прервать без итога-угла (отказ cancelled), view(), session }.
   */
  function start(opts) {
    opts = opts || {};
    var camera = opts.camera || window.SatContactCamera;
    var R = window.SatContactArRender;
    var stopped = false, session = null, stream = null, video = null, ownStream = false, ownVideo = false;
    var canvas = null, ctx = null, gray = null, timer = null, size = null, fullCost = [];
    var onUpdate = typeof opts.onUpdate === 'function' ? opts.onUpdate : function () {};
    var onDone = typeof opts.onDone === 'function' ? opts.onDone : function () {};
    var doneSent = false;

    function report(r) {
      if (doneSent) return;
      doneSent = true;
      cleanup();
      // полная цена кадра у модуля: уменьшение на холсте, чтение пикселей, серый, логика шагов
      if (r) {
        r.timing = r.timing || {};
        r.timing.fullFrames = costStats(fullCost);
        if (opts.record === true) r.timing.fullFrameMs = fullCost.map(function (v) { return Math.round(v * 10) / 10; });
      }
      try { onDone(r); } catch (e) { /* итог отдан */ }
    }
    function failNow(reason, text) {
      report({ ok: false, reason: reason, text: text, version: VERSION, source: 'auto', cameraKey: null, pairs: [] });
    }
    if (!camera || typeof camera.open !== 'function' || typeof camera.keyOf !== 'function') {
      failNow('no-camera-api', T.failNoApi);
      return { stop: function () {}, view: function () { return null; }, session: null };
    }
    if (!R || typeof R.estimateFocalPx !== 'function' || typeof R.fovLongFromFocalPx !== 'function' ||
        typeof R.computeFocalPx !== 'function') {
      failNow('no-focal', T.failNoFocal);
      return { stop: function () {}, view: function () { return null; }, session: null };
    }

    function onOrientation(e) {
      if (!session) return;
      session.orientation(nowMs(), e.alpha, e.beta, e.gamma, e.absolute === true);
    }
    function trackZoom() {
      try {
        var tr = stream.getVideoTracks()[0];
        var st = tr && tr.getSettings ? tr.getSettings() : null;
        return st && typeof st.zoom === 'number' ? st.zoom : null;
      } catch (e) { return null; }
    }
    function cleanup() {
      stopped = true;
      window.removeEventListener('deviceorientation', onOrientation, true);
      if (timer) { clearInterval(timer); timer = null; }
      if (video && ownVideo) { try { video.pause(); video.srcObject = null; } catch (e) { /* видео снято */ } }
      if (stream && ownStream && opts.keepStream !== true) {
        try { stream.getTracks().forEach(function (t) { t.stop(); }); } catch (e) { /* поток закрыт */ }
      }
    }
    function checkEnd() {
      var r = session && session.result();
      if (r) report(r);
    }
    function onFrame() {
      if (stopped || !session) return;
      var sw = video.videoWidth, sh = video.videoHeight;
      var tf = nowMs();
      if (sw > 0 && sh > 0) {
        if (!size) {
          size = analysisSize(sw, sh);
          canvas = document.createElement('canvas');
          canvas.width = size.w; canvas.height = size.h;
          ctx = canvas.getContext('2d', { willReadFrequently: true });
          ctx.imageSmoothingEnabled = true;
          ctx.imageSmoothingQuality = 'high';
        }
        ctx.drawImage(video, 0, 0, size.w, size.h);
        var data = ctx.getImageData(0, 0, size.w, size.h).data;
        gray = grayFromRGBA(data, size.w, size.h, new Float32Array(size.w * size.h));
        var key = null;
        try { key = camera.keyOf(stream, video); } catch (e) { key = null; }
        session.frame(nowMs(), gray, size.w, size.h, sw, sh, { key: key, zoom: trackZoom() });
        onUpdate(session.view());
        if (fullCost.length < 20000) fullCost.push(nowMs() - tf);
        checkEnd();
      }
      schedule();
    }
    function schedule() {
      if (stopped) return;
      if (typeof video.requestVideoFrameCallback === 'function') video.requestVideoFrameCallback(onFrame);
      else requestAnimationFrame(onFrame);
    }

    var opened = opts.stream ? Promise.resolve({ stream: opts.stream }) : Promise.resolve().then(function () {
      ownStream = true;
      return camera.open();
    });
    opened.then(function (res) {
      if (stopped) { if (res && res.stream && ownStream) res.stream.getTracks().forEach(function (t) { t.stop(); }); return; }
      if (!res || !res.stream) { failNow('camera', T.failCamera); return; }
      stream = res.stream;
      video = opts.video || null;
      if (!video) {
        video = document.createElement('video');
        video.muted = true; video.playsInline = true; video.setAttribute('playsinline', '');
        video.srcObject = stream;
        ownVideo = true;
        var pr = video.play();
        if (pr && pr.catch) pr.catch(function () { /* без звука играет и так */ });
      }
      session = createSession({
        estimateFocalPx: R.estimateFocalPx, fovLongFromFocalPx: R.fovLongFromFocalPx, computeFocalPx: R.computeFocalPx,
        arKey: typeof camera.currentKey === 'function' ? function () { return camera.currentKey(); } : null,
        record: opts.record === true
      });
      window.addEventListener('deviceorientation', onOrientation, true);
      timer = setInterval(function () {
        if (!session) return;
        onUpdate(session.tick(nowMs()));
        checkEnd();
      }, 100);
      schedule();
    }, function (err) {
      failNow('camera', T.failCamera + (err && err.name ? ' (' + err.name + ')' : ''));
    });

    return {
      stop: function () {
        if (session) { session.cancel(); report(session.result()); } else { failNow('cancelled', T.cancelled); }
      },
      view: function () { return session ? session.view() : null; },
      get session() { return session; }
    };
  }

  window.SatContactCameraCalib = {
    version: VERSION,
    params: P,
    texts: T,
    // расчёт (чистые функции)
    matFromEuler: matFromEuler, arMatrixFromEuler: arMatrixFromEuler, relRotation: relRotation,
    rotAngleDeg: rotAngleDeg, poseOf: poseOf, meanRotation: meanRotation, proj: proj,
    analysisSize: analysisSize, grayFromRGBA: grayFromRGBA, prepFrame: prepFrame, tileGrid: tileGrid,
    matchPair: matchPair, fitMatches: fitMatches, combinePairs: combinePairs, acceptable: acceptable,
    encodeGray: encodeGray, decodeGray: decodeGray, analyzeRecord: analyzeRecord,
    // логика шагов и браузер
    createSession: createSession, start: start
  };
})();
