/*
 * Страница датчиков SatContact — sensors.html (задача 5-04). Ссылки из меню нет, в кеш service worker
 * (PRECACHE_URLS) страница не входит.
 *
 * Что меряет: две ленты ориентации Chrome — deviceorientationabsolute («с компасом») и deviceorientation
 * («обычная», гироскоп без компаса): идут ли, частоту, флаг absolute, курс оси камеры по каждой и разность
 * курсов; уход гироскопа в покое; Generic Sensor API; WebXR immersive-ar; частоту кадров страницы.
 * Итог — файл JSON на телефон. Место наблюдателя страница не спрашивает и в файл не пишет.
 *
 * Матрица — по соглашению AR (docs/ar.md, «Матрица ориентации»): R = Rz(α)·Rx(β)·Ry(γ) (устройство → мир),
 * хранится Rᵀ по строкам; ось камеры в мире = R·(0, 0, −1) = −(m6, m7, m8), курс — atan2(−m6, −m7).
 * Курс по alpha не берётся: у телефона, который держат стоймя, alpha «раздувается» от наклона.
 *
 * Ядро расчётов — window.SatSensors, без DOM. Его же исполняет в Node прибор tools/stage5/sensors-check.
 */
(function (root) {
  'use strict';

  var FORMAT = 'satcontact-sensors';
  var FORMAT_VERSION = 1;
  var PAGE_VERSION = '1';
  var DEG = Math.PI / 180;
  var RAD = 180 / Math.PI;

  /*
   * Пороги расчёта. Доводы — tools/stage5/sensors-check/README.md, раздел «Пороги».
   * Chrome шлёт событие ориентации, только когда угол сдвинулся на 0,1° и больше: у неподвижного телефона событий
   * бывает мало, и последнее значение ленты действует до следующего события. Поэтому обе ленты снимаются на сетку
   * gridMs «последним известным значением», а не сводятся в пары по близости событий.
   */
  var LIMITS = {
    camElDeg: 70,          // ось камеры круче ±70° к горизонту — курс по ней не считается (телефон лежит)
    gridMs: 100,           // сетка: состояние обеих лент каждые 0,1 с
    jumpDeg: 1,            // скачок: разность изменилась больше чем на 1° за 2 с
    jumpWindowMs: 2000,
    driftWindowMs: 60000,  // уход — медиана изменений разности за 60 с (на коротком замере — за треть его)
    edgeMs: 10000,         // «в начале» и «в конце» замера — медиана за 10 с
    moveTiltDeg: 2,        // телефон двигали: наклон по обычной ленте ушёл больше чем на 2°
    moveYawDeg: 3          // … или поворот по обычной ленте больше 3° за 2 с
  };

  /* ---------- углы и матрица ---------- */
  function wrap360(x) { x = x % 360; return x < 0 ? x + 360 : x; }
  function wrap180(x) { return wrap360(x + 180) - 180; }

  /** Rᵀ (мир → устройство) по строкам для R = Rz(α)·Rx(β)·Ry(γ); углы в градусах. */
  function orientationMatrix(alpha, beta, gamma) {
    var a = alpha * DEG, b = beta * DEG, g = gamma * DEG;
    var ca = Math.cos(a), sa = Math.sin(a);
    var cb = Math.cos(b), sb = Math.sin(b);
    var cg = Math.cos(g), sg = Math.sin(g);
    return [
      ca * cg - sa * sb * sg, sa * cg + ca * sb * sg, -cb * sg,
      -sa * cb, ca * cb, sb,
      ca * sg + sa * sb * cg, sa * sg - ca * sb * cg, cb * cg
    ];
  }

  /** Ось камеры в мире −(m6, m7, m8): курс 0…360 (0 — север, 90 — восток) и высота над горизонтом, градусы. */
  function cameraAxis(m) {
    var x = -m[6], y = -m[7], z = -m[8];
    return { az: wrap360(Math.atan2(x, y) * RAD), el: Math.asin(Math.max(-1, Math.min(1, z))) * RAD };
  }

  /**
   * Поворот вокруг отвеса между двумя ориентациями: на сколько градусов курс по A больше курса по B
   * (R_A ≈ Rz(−d)·R_B). Берётся из полной матрицы M = R_A·R_Bᵀ и не зависит от того, как лежит телефон:
   * годится и тогда, когда ось камеры смотрит вниз и курса по ней нет. m — это Rᵀ, поэтому R[i][k] = m[3k + i].
   */
  function yawDiff(mA, mB) {
    var M00 = mA[0] * mB[0] + mA[3] * mB[3] + mA[6] * mB[6];
    var M01 = mA[0] * mB[1] + mA[3] * mB[4] + mA[6] * mB[7];
    var M10 = mA[1] * mB[0] + mA[4] * mB[3] + mA[7] * mB[6];
    var M11 = mA[1] * mB[1] + mA[4] * mB[4] + mA[7] * mB[7];
    return Math.atan2(M01 - M10, M00 + M11) * RAD;
  }

  /** Разность курсов a − b, приведённая к −180…180° (переход 359° → 1° — это 2°, а не −358°). */
  function courseDiff(a, b) { return wrap180(a - b); }

  /** Углы события → матрица, курс и высота оси камеры. */
  function eventPose(alpha, beta, gamma) {
    var m = orientationMatrix(alpha, beta, gamma);
    var axis = cameraAxis(m);
    return { m: m, course: axis.az, el: axis.el };
  }

  /* ---------- запись лент ---------- */
  /** Лента одного вида за замер: время события (мс от начала замера) и углы. */
  function FeedLog() {
    this.t = []; this.a = []; this.b = []; this.g = [];
    this.empty = 0;                                  // события без углов (alpha = null)
    this.flags = { yes: 0, no: 0, none: 0 };         // event.absolute: true / false / нет поля
    this.seed = null;                                // значение ленты на начало замера (последнее событие до него)
  }
  FeedLog.prototype.push = function (tMs, evt) {
    if (evt.alpha == null || evt.beta == null || evt.gamma == null) { this.empty++; return false; }
    this.t.push(tMs); this.a.push(+evt.alpha); this.b.push(+evt.beta); this.g.push(+evt.gamma);
    if (evt.absolute === true) this.flags.yes++;
    else if (evt.absolute === false) this.flags.no++;
    else this.flags.none++;
    return true;
  };

  /**
   * Замер. kind: 'rest' (покой), 'record' (запись), 'magnet' (магнит), 'xr' (опыт WebXR).
   * opts: plannedMs, t0 (мс, та же шкала, что event.timeStamp), startedAt (ISO), phases [{id, fromMs, toMs}].
   */
  function Session(kind, opts) {
    this.kind = kind;
    this.plannedMs = opts.plannedMs;
    this.t0 = opts.t0;
    this.startedAt = opts.startedAt || null;
    this.phases = opts.phases || null;
    this.abs = new FeedLog();
    this.rel = new FeedLog();
    this.marks = [];          // {tMs, what}: страница уходила с экрана и возвращалась
    this.fps = [];            // кадров страницы за каждую секунду замера
    this.endMs = null;
    this.completed = false;
    this.stopped = false;
    this.extra = {};
  }
  /** Событие ленты: feed 'abs' или 'rel'; tMs — время события на шкале t0 (обычно event.timeStamp). */
  Session.prototype.onEvent = function (feed, evt, tMs) {
    var t = tMs - this.t0;
    if (!(t >= 0)) return false;
    return (feed === 'abs' ? this.abs : this.rel).push(t, evt);
  };
  /** Значение ленты на начало замера — последнее событие до него: оно действует, пока не придёт новое. */
  Session.prototype.seed = function (feed, evt) {
    if (!evt || evt.alpha == null || evt.beta == null || evt.gamma == null) return;
    (feed === 'abs' ? this.abs : this.rel).seed = { a: +evt.alpha, b: +evt.beta, g: +evt.gamma, absolute: evt.absolute };
  };
  Session.prototype.mark = function (tMs, what) { this.marks.push({ tMs: round(tMs - this.t0, 1), what: what }); };
  Session.prototype.finish = function (endMs, completed) {
    this.endMs = endMs;
    this.completed = !!completed;
    this.stopped = !completed;
  };

  /* ---------- расчёт ---------- */
  function round(x, d) { var k = Math.pow(10, d); return Math.round(x * k) / k; }
  function sortNum(arr) { return arr.slice().sort(function (p, q) { return p - q; }); }
  function quantile(sorted, q) {
    if (!sorted.length) return null;
    var i = (sorted.length - 1) * q, lo = Math.floor(i), hi = Math.ceil(i);
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo);
  }
  function median(arr) { return quantile(sortNum(arr), 0.5); }

  /**
   * Частота ленты за замер. rateHz — событий в секунду за весь замер (у неподвижного телефона их мало: Chrome
   * шлёт событие при сдвиге угла от 0,1°); flowHz — частота по медиане промежутков, то есть пока углы меняются
   * (это частота самого датчика). status: 'ok' | 'empty' (только пустые события) | 'none' (событий нет).
   */
  function feedStats(log, endMs) {
    var n = log.t.length;
    var s = {
      events: n, emptyEvents: log.empty,
      absolute: log.flags.yes && !log.flags.no ? 'true' : log.flags.no && !log.flags.yes ? 'false'
        : log.flags.yes || log.flags.no ? 'mixed' : n ? 'none' : null,
      flags: { yes: log.flags.yes, no: log.flags.no, none: log.flags.none },
      rateHz: endMs > 0 ? round(n / (endMs / 1000), 2) : null, flowHz: null, intervalMs: null,
      firstMs: n ? round(log.t[0], 1) : null, lastMs: n ? round(log.t[n - 1], 1) : null, seeded: !!log.seed
    };
    if (n >= 2) {
      var iv = [];
      for (var i = 1; i < n; i++) iv.push(log.t[i] - log.t[i - 1]);
      iv = sortNum(iv);
      var med = quantile(iv, 0.5);
      s.flowHz = med > 0 ? round(1000 / med, 1) : null;
      s.intervalMs = { median: round(med, 2), p95: round(quantile(iv, 0.95), 2), max: round(iv[iv.length - 1], 1) };
    }
    s.status = n === 0 ? (log.empty ? 'empty' : 'none') : 'ok';
    return s;
  }

  /**
   * Обе ленты на сетке gridMs: в каждый момент — последнее событие каждой ленты (или её значение на начало
   * замера). Для момента, где известны обе: курс и высота оси камеры по каждой ленте, разность по оси камеры
   * (dCam; null, если ось камеры у одной из лент круче camElDeg) и разность по повороту вокруг отвеса (dYaw).
   */
  function sampleFeeds(abs, rel, endMs) {
    var step = LIMITS.gridMs, n = Math.max(1, Math.floor(endMs / step) + 1);
    var out = [];
    var ia = -1, ir = -1;
    var pa = abs.seed ? eventPose(abs.seed.a, abs.seed.b, abs.seed.g) : null;
    var pr = rel.seed ? eventPose(rel.seed.a, rel.seed.b, rel.seed.g) : null;
    for (var k = 0; k < n; k++) {
      var t = k * step, ja = ia, jr = ir;
      while (ja + 1 < abs.t.length && abs.t[ja + 1] <= t) ja++;
      while (jr + 1 < rel.t.length && rel.t[jr + 1] <= t) jr++;
      if (ja !== ia) { ia = ja; pa = eventPose(abs.a[ia], abs.b[ia], abs.g[ia]); }
      if (jr !== ir) { ir = jr; pr = eventPose(rel.a[ir], rel.b[ir], rel.g[ir]); }
      if (!pa || !pr) continue;
      var camOk = Math.abs(pa.el) <= LIMITS.camElDeg && Math.abs(pr.el) <= LIMITS.camElDeg;
      out.push({
        t: t,
        courseAbs: pa.course, courseRel: pr.course, elAbs: pa.el, elRel: pr.el,
        dCam: camOk ? courseDiff(pa.course, pr.course) : null,
        dYaw: yawDiff(pa.m, pr.m)
      });
    }
    return out;
  }

  /**
   * Ряд на сетке gridMs от начала замера: каждое значение (разность, градусы) берётся ближайшим к предыдущему —
   * без скачков через ±180°, затем среднее по ячейке (у точек sampleFeeds — по одной на ячейку). Пустая ячейка — null.
   */
  function gridSeries(pairs, key, endMs) {
    var step = LIMITS.gridMs;
    var n = Math.max(1, Math.floor(endMs / step) + 1);
    var sum = new Array(n).fill(0), cnt = new Array(n).fill(0);
    var prev = null;
    for (var k = 0; k < pairs.length; k++) {
      var v = pairs[k][key];
      if (v == null) continue;
      var u = prev === null ? v : prev + wrap180(v - prev);
      prev = u;
      var idx = Math.floor(pairs[k].t / step);
      if (idx < 0 || idx >= n) continue;
      sum[idx] += u; cnt[idx]++;
    }
    var vals = new Array(n), filled = 0;
    for (var q = 0; q < n; q++) { vals[q] = cnt[q] ? sum[q] / cnt[q] : null; if (cnt[q]) filled++; }
    return { stepMs: step, v: vals, filled: filled };
  }

  function valuesIn(grid, fromMs, toMs) {
    var out = [];
    var a = Math.max(0, Math.ceil(fromMs / grid.stepMs)), b = Math.min(grid.v.length - 1, Math.floor((toMs - 1e-9) / grid.stepMs));
    for (var i = a; i <= b; i++) if (grid.v[i] != null) out.push(grid.v[i]);
    return out;
  }
  function firstLast(grid) {
    var f = -1, l = -1;
    for (var i = 0; i < grid.v.length; i++) if (grid.v[i] != null) { if (f < 0) f = i; l = i; }
    return { f: f, l: l };
  }

  /**
   * Уход: медиана изменений за окно (°/мин) — окна, задевшие скачок (jumps), не берутся; наклон прямой МНК и
   * изменение «конец − начало» — по всем точкам, со скачками; средние по минутам.
   */
  function driftOf(grid, jumps) {
    var fl = firstLast(grid);
    if (fl.f < 0 || fl.l - fl.f < 2) return null;
    var step = grid.stepMs, v = grid.v;
    var spanMs = (fl.l - fl.f) * step;
    var winMs = spanMs >= 3 * LIMITS.driftWindowMs ? LIMITS.driftWindowMs : Math.max(step, Math.round(spanMs / 3 / step) * step);
    var k = Math.round(winMs / step);
    var slopes = [], skipped = 0;
    var spans = (jumps || []).map(function (j) { return [j.fromS * 1000, j.toS * 1000]; });
    for (var i = fl.f; i + k <= fl.l; i++) {
      if (v[i] == null || v[i + k] == null) continue;
      var a = i * step, b = (i + k) * step, hit = false;
      for (var s = 0; s < spans.length; s++) if (a <= spans[s][1] && b >= spans[s][0]) { hit = true; break; }
      if (hit) { skipped++; continue; }
      slopes.push((v[i + k] - v[i]) / (winMs / 60000));
    }
    var sx = 0, sy = 0, sxx = 0, sxy = 0, n = 0;
    for (var j = fl.f; j <= fl.l; j++) {
      if (v[j] == null) continue;
      var x = j * step / 60000;
      sx += x; sy += v[j]; sxx += x * x; sxy += x * v[j]; n++;
    }
    var den = n * sxx - sx * sx;
    var edge = Math.min(LIMITS.edgeMs, spanMs / 3);
    var startVals = valuesIn(grid, fl.f * step, fl.f * step + edge);
    var endVals = valuesIn(grid, fl.l * step - edge + step, fl.l * step + step);
    var start = startVals.length ? median(startVals) : v[fl.f];
    var end = endVals.length ? median(endVals) : v[fl.l];
    var perMinute = [];
    for (var m0 = 0; m0 * 60000 < (fl.l + 1) * step; m0++) {
      var mv = valuesIn(grid, m0 * 60000, (m0 + 1) * 60000);
      perMinute.push(mv.length ? round(mv.reduce(function (p, q) { return p + q; }, 0) / mv.length - start, 3) : null);
    }
    return {
      degPerMin: slopes.length ? round(median(slopes), 4) : null,
      windowS: winMs / 1000, windows: slopes.length, windowsSkipped: skipped,
      lsDegPerMin: den > 0 ? round((n * sxy - sx * sy) / den, 4) : null,
      startDeg: round(wrap180(start), 3),
      endDeg: round(wrap180(end), 3),
      totalDeg: round(end - start, 3),
      spanS: round(spanMs / 1000, 1),
      perMinuteDeg: perMinute
    };
  }

  /** Насколько разность меняется за окно wMs: доли 50 / 95 / 99 % и наибольшее, градусы. */
  function changeStats(grid, wMs) {
    var k = Math.round(wMs / grid.stepMs), d = [];
    for (var i = 0; i + k < grid.v.length; i++) {
      if (grid.v[i] != null && grid.v[i + k] != null) d.push(Math.abs(grid.v[i + k] - grid.v[i]));
    }
    if (!d.length) return null;
    d = sortNum(d);
    return {
      windowS: wMs / 1000, n: d.length,
      p50: round(quantile(d, 0.5), 3), p95: round(quantile(d, 0.95), 3), p99: round(quantile(d, 0.99), 3),
      max: round(d[d.length - 1], 3)
    };
  }

  /**
   * Скачки: окна jumpWindowMs, где разность изменилась больше чем на jumpDeg. Соседние окна — один скачок;
   * его время — середина окна с наибольшим изменением, размер — это изменение со знаком.
   */
  function findJumps(grid) {
    var k = Math.round(LIMITS.jumpWindowMs / grid.stepMs), v = grid.v, out = [], cur = null;
    for (var i = 0; i + k < v.length; i++) {
      if (v[i] == null || v[i + k] == null) continue;
      var d = v[i + k] - v[i];
      if (Math.abs(d) <= LIMITS.jumpDeg) continue;
      if (cur && i <= cur.lastI + k) {
        cur.lastI = i;
        if (Math.abs(d) > Math.abs(cur.size)) { cur.size = d; cur.bestI = i; }
      } else {
        cur = { firstI: i, lastI: i, bestI: i, size: d };
        out.push(cur);
      }
    }
    return out.map(function (e) {
      return { atS: round((e.bestI + k / 2) * grid.stepMs / 1000, 1), sizeDeg: round(e.size, 2),
        fromS: round(e.firstI * grid.stepMs / 1000, 1), toS: round((e.lastI + k) * grid.stepMs / 1000, 1) };
    });
  }

  /**
   * Двигали ли телефон: наклон и поворот по обычной ленте относительно её первого события; поворот — на сетке
   * последним известным значением (событий у неподвижного телефона мало).
   */
  function motionOf(rel, endMs) {
    var n = rel.t.length;
    if (n < 2) return null;
    var m0 = orientationMatrix(rel.a[0], rel.b[0], rel.g[0]);
    var step = LIMITS.gridMs, nb = Math.max(1, Math.floor(endMs / step) + 1);
    var tiltMax = 0, v = new Array(nb).fill(null), prev = null, j = 0;
    for (var k = 0; k < nb; k++) {
      while (j < n && rel.t[j] <= k * step) {
        var m = orientationMatrix(rel.a[j], rel.b[j], rel.g[j]);
        // отвес в осях телефона — третий столбец Rᵀ: (m2, m5, m8)
        var c = m[2] * m0[2] + m[5] * m0[5] + m[8] * m0[8];
        var tilt = Math.acos(Math.max(-1, Math.min(1, c))) * RAD;
        if (tilt > tiltMax) tiltMax = tilt;
        var y = yawDiff(m, m0);
        prev = prev === null ? y : prev + wrap180(y - prev);
        j++;
      }
      v[k] = prev;
    }
    var ch = changeStats({ stepMs: step, v: v }, LIMITS.jumpWindowMs);
    var yaw2s = ch ? ch.max : 0;
    return { tiltMaxDeg: round(tiltMax, 2), yawChange2sDeg: round(yaw2s, 2),
      moved: tiltMax > LIMITS.moveTiltDeg || yaw2s > LIMITS.moveYawDeg };
  }

  /** Можно ли сравнивать ленты. */
  function controlOf(fa, fr, nSamples) {
    if (fa.status === 'none' || fa.status === 'empty') return { state: 'abs-missing', text: 'лента с компасом не идёт — разности нет' };
    if (fr.status === 'none' || fr.status === 'empty') return { state: 'rel-missing', text: 'обычная лента не идёт — разности нет' };
    if (fr.flags.yes > fr.flags.no) {
      return { state: 'unavailable', text: 'контроль недоступен: обычная лента приходит с absolute = true — это та же лента с компасом, разность всегда около нуля' };
    }
    if (!nSamples) return { state: 'no-samples', text: 'обе ленты ни разу не были известны одновременно — разности нет' };
    return { state: 'ok', text: 'обе ленты идут' };
  }

  function phaseOf(phases, id) {
    if (!phases) return null;
    for (var i = 0; i < phases.length; i++) if (phases[i].id === id) return phases[i];
    return null;
  }

  /** Магнит: разность до магнита, наибольший отход при магните, сдвиг после того, как магнит убран. */
  function magnetOf(grid, phases) {
    var still = phaseOf(phases, 'still'), mag = phaseOf(phases, 'magnet'), after = phaseOf(phases, 'after');
    if (!still || !mag || !after) return null;
    var base = valuesIn(grid, still.fromMs + (still.toMs - still.fromMs) / 3, still.toMs);
    if (!base.length) return null;
    var b = median(base);
    var during = valuesIn(grid, mag.fromMs, mag.toMs), dev = 0;
    for (var i = 0; i < during.length; i++) if (Math.abs(during[i] - b) > Math.abs(dev)) dev = during[i] - b;
    var aft = valuesIn(grid, after.fromMs + (after.toMs - after.fromMs) / 2, after.toMs);
    return { baselineDeg: round(wrap180(b), 3), maxDevDeg: round(dev, 3), residualDeg: aft.length ? round(median(aft) - b, 3) : null };
  }

  function diffOf(samples, key, endMs, session) {
    var defined = 0;
    for (var i = 0; i < samples.length; i++) if (samples[i][key] != null) defined++;
    var res = { definedShare: samples.length ? round(defined / samples.length, 4) : 0 };
    if (!defined) {
      res.reason = key === 'dCam' ? 'ось камеры круче ' + LIMITS.camElDeg + '° к горизонту (телефон лежит) — курс по ней не определён' : 'разности нет';
      return res;
    }
    var grid = gridSeries(samples, key, endMs);
    res.jumps = findJumps(grid);
    res.drift = driftOf(grid, res.jumps);
    res.change1s = changeStats(grid, 1000);
    res.change2s = changeStats(grid, 2000);
    if (session.kind === 'magnet') res.magnet = magnetOf(grid, session.phases);
    return res;
  }

  /** Итог замера — то, что страница показывает и пишет в файл. */
  function analyze(session) {
    var endMs = session.endMs != null ? session.endMs : session.plannedMs;
    var fa = feedStats(session.abs, endMs), fr = feedStats(session.rel, endMs);
    var samples = sampleFeeds(session.abs, session.rel, endMs);
    var control = controlOf(fa, fr, samples.length);
    var out = {
      kind: session.kind,
      plannedS: round(session.plannedMs / 1000, 1),
      durationS: round(endMs / 1000, 1),
      completed: session.completed, stopped: session.stopped,
      interrupted: session.marks.some(function (mk) { return mk.what === 'hidden'; }),
      feeds: { abs: fa, rel: fr },
      control: control.state, controlText: control.text,
      samples: samples.length
    };
    if (samples.length) {
      var el = sortNum(samples.map(function (p) { return p.elRel; }));
      out.camElDeg = { min: round(el[0], 2), median: round(quantile(el, 0.5), 2), max: round(el[el.length - 1], 2) };
      out.diff = { cam: diffOf(samples, 'dCam', endMs, session), yaw: diffOf(samples, 'dYaw', endMs, session) };
    } else {
      out.diff = null;
    }
    if (session.kind === 'rest' || session.kind === 'magnet') out.motion = motionOf(session.rel, endMs);
    if (session.fps.length) {
      var f = sortNum(session.fps);
      out.fps = { median: quantile(f, 0.5), min: f[0] };
    }
    return out;
  }

  /* ---------- файл итога ---------- */
  function compactLog(log) {
    return {
      t: log.t.map(function (x) { return round(x, 2); }),
      a: log.a.map(function (x) { return round(x, 4); }),
      b: log.b.map(function (x) { return round(x, 4); }),
      g: log.g.map(function (x) { return round(x, 4); }),
      empty: log.empty,
      flags: { yes: log.flags.yes, no: log.flags.no, none: log.flags.none },
      seed: log.seed ? { a: round(log.seed.a, 4), b: round(log.seed.b, 4), g: round(log.seed.g, 4), absolute: log.seed.absolute } : null
    };
  }

  function sessionRecord(s) {
    return {
      kind: s.kind, startedAt: s.startedAt, plannedMs: s.plannedMs, endMs: s.endMs != null ? round(s.endMs, 1) : null,
      completed: s.completed, stopped: s.stopped, phases: s.phases, marks: s.marks, fps: s.fps,
      extra: s.extra, summary: s.summary || analyze(s),
      feeds: { abs: compactLog(s.abs), rel: compactLog(s.rel) }
    };
  }

  /** Всё, что уходит в файл. Места наблюдателя здесь нет и быть не должно. */
  function buildReport(st) {
    return {
      format: FORMAT, formatVersion: FORMAT_VERSION, pageVersion: PAGE_VERSION,
      savedAt: st.savedAt || null,
      site: st.site || null,
      device: st.device || null,
      permission: st.permission || null,
      generic: st.generic || null,
      xr: st.xr || null,
      frames: st.frames || null,
      limits: LIMITS,
      tests: (st.tests || []).map(sessionRecord)
    };
  }

  var Core = {
    FORMAT: FORMAT, FORMAT_VERSION: FORMAT_VERSION, PAGE_VERSION: PAGE_VERSION, LIMITS: LIMITS,
    wrap360: wrap360, wrap180: wrap180, orientationMatrix: orientationMatrix, cameraAxis: cameraAxis,
    yawDiff: yawDiff, courseDiff: courseDiff, eventPose: eventPose,
    FeedLog: FeedLog, Session: Session,
    feedStats: feedStats, sampleFeeds: sampleFeeds, gridSeries: gridSeries, driftOf: driftOf,
    changeStats: changeStats, findJumps: findJumps, motionOf: motionOf, controlOf: controlOf,
    magnetOf: magnetOf, analyze: analyze, compactLog: compactLog, buildReport: buildReport,
    quantile: quantile, median: median, round: round
  };
  root.SatSensors = Core;

  /* ======================================================================================================
     Страница (только в браузере)
     ====================================================================================================== */
  if (typeof document === 'undefined' || !root.document) return;

  var $ = function (id) { return document.getElementById(id); };
  var params = new URLSearchParams(location.search);
  function intParam(name, def, min, max) {
    var v = parseInt(params.get(name), 10);
    return isFinite(v) && v >= min && v <= max ? v : def;
  }
  // Длительности можно сократить в адресе (?rest=30&magnet=15&prep=0&xrs=6) — для проверки страницы на ПК.
  var REST_S = intParam('rest', 600, 5, 3600);
  var MAGNET_S = intParam('magnet', 60, 6, 600);
  var PREP_S = intParam('prep', 10, 0, 60);
  var XR_S = intParam('xrs', 30, 6, 120);
  var XR_ROOM_S = Math.round(XR_S / 3);
  var MOBILE = /Android|iPhone|iPad|Mobi/i.test(navigator.userAgent);
  // встроенный браузер приложения (WebView: мессенджер и т. п.) — файл там обычно не скачивается
  var WEBVIEW = /; wv\)/.test(navigator.userAgent);

  var state = {
    sensorsOn: false, startedPerf: null,
    permission: { api: null, absolute: null, relative: null },
    absSupported: 'ondeviceorientationabsolute' in window,
    live: { abs: newLive(), rel: newLive() },
    tests: [], run: null, busy: null,
    sink: null,          // замер, в который сейчас пишутся события лент (Session) или null
    xrSession: null, xrCancel: null,
    generic: null, xr: { support: null, experiments: [] },
    frames: { perSecond: [], count: 0, secStart: 0 },
    device: null, site: null,
    wake: null, wakeInfo: null,
    savedCount: 0, unsaved: false,
    recSeconds: 30
  };
  function newLive() { return { count: 0, empty: 0, recent: [], last: null }; }

  /* ---------- числа словами ---------- */
  function num(x, d) {
    if (x == null || !isFinite(x)) return '—';
    var s = (+x).toFixed(d == null ? 1 : d).replace('.', ',');
    return s.charAt(0) === '-' ? '−' + s.slice(1) : s;
  }
  function signed(x, d) { return x > 0 ? '+' + num(x, d) : num(x, d); }
  function mmss(s) { s = Math.max(0, Math.ceil(s)); return Math.floor(s / 60) + ':' + ('0' + (s % 60)).slice(-2); }
  function durWord(s) { return s >= 60 && s % 60 === 0 ? (s / 60) + ' мин' : s + ' с'; }
  function setText(id, text) { var el = $(id); if (el && el.textContent !== text) el.textContent = text; }

  /* ---------- ленты ---------- */
  function eventTime(e) {
    var now = performance.now();
    var t = e.timeStamp;
    // timeStamp события — на шкале performance.now(); иная шкала (старые браузеры) — берём время прихода
    return typeof t === 'number' && Math.abs(t - now) < 60000 ? t : now;
  }
  function onFeed(feed, e) {
    var live = state.live[feed];
    var t = eventTime(e);
    if (state.sink) state.sink.onEvent(feed, e, t);   // пустые события замер тоже считает
    if (e.alpha == null || e.beta == null || e.gamma == null) { live.empty++; return; }
    live.count++;
    live.recent.push(t);
    while (live.recent.length && live.recent[0] < t - 2000) live.recent.shift();
    live.last = { t: t, alpha: e.alpha, beta: e.beta, gamma: e.gamma, absolute: e.absolute };
  }
  function onAbs(e) { onFeed('abs', e); }
  function onRel(e) { onFeed('rel', e); }

  async function askPermission(DOE, absolute) {
    try { return String(await DOE.requestPermission(absolute)); } catch (e) { return 'ошибка: ' + e.name + ' — ' + e.message; }
  }

  /** Разрешение и слушатели. Зовётся из нажатия: разрешение браузер даёт только по жесту. */
  async function ensureSensors() {
    if (state.sensorsOn) return;
    state.sensorsOn = true;
    state.startedPerf = performance.now();
    // Слушатели — сразу и при любом ответе: события пойдут, как только браузер их даст; при отказе страница
    // честно покажет, что событий нет
    if (state.absSupported) window.addEventListener('deviceorientationabsolute', onAbs);
    window.addEventListener('deviceorientation', onRel);
    var p = state.permission;
    var DOE = window.DeviceOrientationEvent;
    if (!DOE) p.api = 'нет DeviceOrientationEvent';
    else if (typeof DOE.requestPermission !== 'function') p.api = 'запрос не нужен';
    else {
      p.api = 'есть';
      p.absolute = await askPermission(DOE, true);
      if (p.absolute !== 'granted') p.relative = await askPermission(DOE, false);
    }
    state.startedPerf = performance.now();
    state.unsaved = true;
    $('btnStart').disabled = true;
    $('btnStart').textContent = permissionDenied() ? 'Нет доступа к датчикам' : 'Датчики включены';
    setText('startNote', permissionWords());
    $('btnSave').disabled = false;
    setButtons();
  }
  function permissionDenied() {
    var p = state.permission;
    return p.api === 'есть' && p.absolute !== 'granted' && p.relative !== 'granted';
  }
  function permissionWords() {
    var p = state.permission;
    if (permissionDenied()) {
      return 'Браузер не дал доступа к датчикам движения (ответ: ' + p.absolute + '). ' + (MOBILE
        ? 'Разрешите их: значок слева от адреса → «Разрешения» или «Настройки сайта» → «Датчики движения» → «Разрешить», затем обновите страницу.'
        : 'На компьютере так и должно быть.');
    }
    if (p.api === 'есть') {
      var s = 'Разрешение на датчики: с компасом — ' + p.absolute;
      if (p.relative) s += ', без компаса — ' + p.relative;
      return s + '.';
    }
    return p.api === 'запрос не нужен' ? 'Браузер не спрашивает разрешения на датчики.' : 'В браузере нет DeviceOrientationEvent.';
  }

  /*
   * Лента «идёт», если от неё было хоть одно событие: Chrome шлёт событие, только когда угол сдвинулся на 0,1° и
   * больше, и у неподвижного телефона их может не быть секундами — последнее значение действует дальше.
   */
  function feedWord(feed, now) {
    var live = state.live[feed];
    if (!state.sensorsOn) return '—';
    if (feed === 'abs' && !state.absSupported) return 'нет в браузере';
    if (live.last && now - live.last.t < 1000) return 'да';
    if (live.last) return 'да (углы не менялись ' + mmss((now - live.last.t) / 1000) + ')';
    if (now - state.startedPerf < 3000) return 'ждём…';
    return live.empty ? 'нет: события пустые (' + live.empty + ')' : 'нет: событий нет (если телефон неподвижен — пошевелите его)';
  }
  function liveRate(feed, now) {
    var r = state.live[feed].recent, n = 0;
    for (var i = 0; i < r.length; i++) if (r[i] >= now - 2000) n++;
    return n / 2;
  }
  function livePose(feed) {
    var l = state.live[feed].last;
    return l ? eventPose(l.alpha, l.beta, l.gamma) : null;
  }

  function renderLive() {
    var now = performance.now();
    var going = { abs: false, rel: false };
    ['abs', 'rel'].forEach(function (f) {
      var P = f === 'abs' ? 'fAbs' : 'fRel';
      var word = feedWord(f, now);
      going[f] = !!state.live[f].last;
      setText(P + 'Go', word);
      setText(P + 'Hz', state.sensorsOn ? num(liveRate(f, now), 0) : '—');
      var l = state.live[f].last;
      setText(P + 'Flag', l ? String(l.absolute) : '—');
      setText(P + 'Ang', l ? num(l.alpha, 1) + ' / ' + num(l.beta, 1) + ' / ' + num(l.gamma, 1) : '—');
      var pose = livePose(f, now);
      var camOk = pose && Math.abs(pose.el) <= LIMITS.camElDeg;
      setText(P + 'Course', pose ? (camOk ? num(pose.course, 1) + '°' : 'не определён') : '—');
      setText(P + 'El', pose ? num(pose.el, 1) + '°' : '—');
    });
    var pa = livePose('abs', now), pr = livePose('rel', now);
    if (pa && pr) {
      var camOk = Math.abs(pa.el) <= LIMITS.camElDeg && Math.abs(pr.el) <= LIMITS.camElDeg;
      setText('dCam', camOk ? signed(courseDiff(pa.course, pr.course), 2) + '°' : 'не определена');
      setText('dYaw', signed(yawDiff(pa.m, pr.m), 2) + '°');
    } else {
      setText('dCam', '—'); setText('dYaw', '—');
    }
    setText('feedsNote', feedsNote(now, going, pa, pr));
  }

  function feedsNote(now, going, pa, pr) {
    if (!state.sensorsOn) return 'Нажмите «Включить датчики».';
    if (now - state.startedPerf < 3000 && !going.abs && !going.rel) return 'Ждём события датчиков…';
    if (!going.abs && !going.rel) {
      return 'Лент нет: браузер не отдаёт углы ориентации' + (permissionDenied() ? ' (нет разрешения — см. выше)' : '') +
        (MOBILE ? '. На телефоне так быть не должно: замеры пока бесполезны.' : '. На компьютере так и должно быть.');
    }
    if (!going.abs) return 'Идёт только обычная лента: ленты с компасом нет — разность курсов не посчитать.';
    if (!going.rel) return 'Идёт только лента с компасом: обычной ленты нет — разность курсов не посчитать.';
    var lr = state.live.rel.last;
    if (lr && lr.absolute === true) {
      return 'Обычная лента приходит с absolute = true: это та же лента с компасом, контроль разностью недоступен.';
    }
    var s = 'Обе ленты идут.';
    if (pa && pr && (Math.abs(pa.el) > LIMITS.camElDeg || Math.abs(pr.el) > LIMITS.camElDeg)) {
      s += ' Телефон лежит: ось камеры смотрит почти отвесно, курс по ней не определён — для замеров поставьте телефон стоймя.';
    }
    return s;
  }

  /* ---------- экран не гаснет во время замера ---------- */
  async function holdWake() {
    if (state.wake) return;
    if (!('wakeLock' in navigator)) { state.wakeInfo = 'нет в браузере'; return; }
    try {
      var lock = await navigator.wakeLock.request('screen');
      if (!state.run) { lock.release().catch(function () { /* уже снят */ }); return; }   // замер уже снят
      state.wake = lock;
      state.wakeInfo = 'взят';
      lock.addEventListener('release', function () {
        if (state.wake === lock) state.wake = null;
        // браузер снял запрет при видимой странице — взять заново, пока идёт замер
        if (state.run && !document.hidden) holdWake();
      });
    } catch (e) {
      state.wakeInfo = 'отказ: ' + e.name;
    }
  }
  function releaseWake() {
    var lock = state.wake;
    state.wake = null;
    if (lock) lock.release().catch(function () { /* уже снят */ });
  }
  function wakeWords() {
    if (state.wake) return 'Экран не погаснет, пока идёт замер.';
    if (state.wakeInfo && state.wakeInfo !== 'взят') {
      return 'Экран может погаснуть (запрет: ' + state.wakeInfo + ') — тогда замер прервётся. Поставьте в настройках телефона отключение экрана через 10 минут или позже.';
    }
    return '';
  }
  document.addEventListener('visibilitychange', function () {
    if (state.sink) state.sink.mark(performance.now(), document.hidden ? 'hidden' : 'visible');
    // Страница уходила с экрана (погас экран, свернули): события в это время не идут — замер честно
    // заканчивается как прерванный, его надо повторить
    if (!document.hidden && state.run && state.run.session) {
      setText('testsNote', 'Замер «' + TESTS[state.run.kind].title + '» прерван: страница уходила с экрана. Повторите его.');
      finishRun(false);
    }
  });

  /* ---------- замеры ---------- */
  var TESTS = {
    rest: { title: 'Покой', prepHint: 'Поставьте телефон стоймя (прислоните к стене, книге или кружке) и уберите руки.',
      hint: 'Не трогайте телефон. Экран будет гореть.' },
    record: { title: 'Запись', prepHint: 'Возьмите телефон как в AR.',
      hint: 'Медленно поводите телефоном: на небо, вправо-влево, наклоните вбок. В конце — подержите неподвижно.' },
    magnet: { title: 'Магнит', prepHint: 'Поставьте телефон, как в замере покоя, и уберите руки.' },
    xr: { title: 'Ленты во время опыта WebXR' }
  };
  var MAGNET_HINTS = {
    still: 'Не трогайте телефон.',
    magnet: 'Поднесите магнит или ключи к телефону (на 2–5 см) и держите, телефон не трогайте.',
    after: 'Уберите магнит подальше. Телефон не трогайте.'
  };

  async function startTest(kind, seconds) {
    if (state.busy) return;
    state.busy = 'test';
    setButtons();
    await ensureSensors();
    var prep = kind === 'record' ? Math.min(3, PREP_S) : PREP_S;
    state.run = { kind: kind, seconds: seconds, prepUntil: performance.now() + prep * 1000, session: null };
    setButtons();
    setText('testsNote', '');
    $('runBox').hidden = false;
    setText('runTitle', TESTS[kind].title + ', ' + durWord(seconds));
    await holdWake();
    tickRun();
  }

  function beginSession(run) {
    var t0 = performance.now();
    var plannedMs = run.seconds * 1000;
    var phases = null;
    if (run.kind === 'magnet') {
      var third = plannedMs / 3;
      phases = [{ id: 'still', fromMs: 0, toMs: third }, { id: 'magnet', fromMs: third, toMs: 2 * third },
        { id: 'after', fromMs: 2 * third, toMs: plannedMs }];
    }
    run.session = new Core.Session(run.kind, { plannedMs: plannedMs, t0: t0, startedAt: new Date().toISOString(), phases: phases });
    // последнее значение каждой ленты действует и в начале замера, пока не придёт новое событие
    ['abs', 'rel'].forEach(function (f) { run.session.seed(f, state.live[f].last); });
    run.session.extra.wakeLock = state.wakeInfo;
    run.fpsMark = state.frames.perSecond.length;
    state.sink = run.session;
  }

  function tickRun() {
    var run = state.run;
    if (!run) return;
    var now = performance.now();
    if (!run.session) {
      setText('runWake', wakeWords());
      if (now < run.prepUntil) {
        setText('runHint', TESTS[run.kind].prepHint);
        setText('runTime', 'начало через ' + mmss((run.prepUntil - now) / 1000));
        setText('runLive', '');
        return;
      }
      if (!state.live.abs.last && !state.live.rel.last) {
        // ни одного события ни от одной ленты — замер бесполезен, не тратить на него время
        cancelRun('Замер не начат: датчики не прислали ни одного события. ' +
          (permissionDenied() ? 'Нет разрешения на датчики движения — см. вверху страницы.' : 'Проверьте, что страница открыта в Chrome.'));
        return;
      }
      beginSession(run);
    }
    setText('runWake', wakeWords());
    var s = run.session;
    var el = now - s.t0;
    // кадры страницы за прошедшие секунды замера
    while (run.fpsMark < state.frames.perSecond.length) s.fps.push(state.frames.perSecond[run.fpsMark++]);
    if (el >= s.plannedMs) { finishRun(true); return; }
    var hint = TESTS[run.kind].hint;
    if (run.kind === 'magnet') {
      for (var i = 0; i < s.phases.length; i++) {
        if (el >= s.phases[i].fromMs && el < s.phases[i].toMs) { hint = MAGNET_HINTS[s.phases[i].id]; run.phase = s.phases[i].id; }
      }
    }
    setText('runHint', hint);
    setText('runTime', 'осталось ' + mmss((s.plannedMs - el) / 1000));
    var pa = livePose('abs', now), pr = livePose('rel', now);
    var d = '—';
    if (pa && pr) {
      var camOk = Math.abs(pa.el) <= LIMITS.camElDeg && Math.abs(pr.el) <= LIMITS.camElDeg;
      d = (camOk ? signed(courseDiff(pa.course, pr.course), 2) + '°' : 'по оси камеры не определена') +
        ' (по повороту ' + signed(yawDiff(pa.m, pr.m), 2) + '°)';
    }
    setText('runLive', 'Разность курсов: ' + d + ' · событий: ' + s.abs.t.length + ' и ' + s.rel.t.length);
  }

  function finishRun(completed) {
    var run = state.run;
    if (!run) return;
    state.run = null;
    state.sink = null;
    if (run.session) {
      var s = run.session;
      s.finish(Math.min(performance.now() - s.t0, s.plannedMs), completed);
      s.summary = analyze(s);
      state.tests.push(s);
      state.unsaved = true;
    }
    releaseWake();
    $('runBox').hidden = true;
    state.busy = null;
    setButtons();
    renderResults();
  }
  /** Снять замер до его начала (отсчёт ещё шёл): ничего не записывается. */
  function cancelRun(note) {
    state.run = null;
    state.sink = null;
    releaseWake();
    $('runBox').hidden = true;
    state.busy = null;
    setButtons();
    setText('testsNote', note || '');
  }

  /* ---------- итоги словами ---------- */
  function flagWord(fs) {
    return fs.absolute === null ? '' : ' (absolute = ' + fs.absolute + ')';
  }
  function feedLine(name, fs) {
    if (fs.status === 'none') return name + ': не идёт (событий нет)';
    if (fs.status === 'empty') return name + ': не идёт (события пустые: ' + fs.emptyEvents + ')';
    return name + ': событий ' + fs.events + ' (' + num(fs.rateHz, 1) + ' в секунду' +
      (fs.flowHz != null ? ', пока углы меняются — ' + num(fs.flowHz, 0) + ' Гц' : '') + ')' + flagWord(fs) +
      (fs.intervalMs && fs.intervalMs.max > 1000 ? '; углы не менялись до ' + num(fs.intervalMs.max / 1000, 1) + ' с' : '');
  }
  function diffLines(label, d, kind) {
    var out = [];
    if (!d || d.reason) { out.push(label + ': ' + (d ? d.reason : 'нет')); return out; }
    var dr = d.drift;
    if (kind !== 'magnet' && dr) {
      out.push(label + ': в начале ' + num(dr.startDeg, 2) + '°, уход ' + signed(dr.degPerMin, 3) + '°/мин' +
        ' (за ' + mmss(dr.spanS) + ' ' + signed(dr.totalDeg, 2) + '°)');
    }
    if (d.change1s && d.change2s) {
      out.push('  изменение за 1 с: 95 % до ' + num(d.change1s.p95, 2) + '°, наибольшее ' + num(d.change1s.max, 2) +
        '°; за 2 с: 95 % до ' + num(d.change2s.p95, 2) + '°, наибольшее ' + num(d.change2s.max, 2) + '°');
    }
    if (kind === 'magnet' && d.magnet) {
      out.push('  до магнита ' + num(d.magnet.baselineDeg, 2) + '°; с магнитом отход до ' + signed(d.magnet.maxDevDeg, 2) +
        '°; после — сдвиг ' + signed(d.magnet.residualDeg, 2) + '°');
    } else if (d.jumps) {
      out.push('  скачков больше ' + LIMITS.jumpDeg + '° за 2 с: ' + (d.jumps.length ? d.jumps.slice(0, 5).map(function (j) {
        return mmss(j.atS) + ' (' + signed(j.sizeDeg, 1) + '°)';
      }).join(', ') + (d.jumps.length > 5 ? ' и ещё ' + (d.jumps.length - 5) : '') : 'нет'));
    }
    return out;
  }
  function describe(sm) {
    var lines = [];
    var head = TESTS[sm.kind] ? TESTS[sm.kind].title : sm.kind;
    lines.push(head + ' · ' + mmss(sm.durationS) + (sm.completed ? '' : ' · остановлен') +
      (sm.interrupted ? ' · страница уходила с экрана' : ''));
    lines.push(feedLine('С компасом', sm.feeds.abs));
    lines.push(feedLine('Обычная', sm.feeds.rel));
    if (sm.control !== 'ok') lines.push('Внимание: ' + sm.controlText);
    if (sm.diff) {
      lines = lines.concat(diffLines('Разность по оси камеры', sm.diff.cam, sm.kind));
      lines = lines.concat(diffLines('Разность по повороту', sm.diff.yaw, sm.kind));
      if (sm.camElDeg) lines.push('Высота оси камеры: ' + num(sm.camElDeg.median, 0) + '° (от ' + num(sm.camElDeg.min, 0) + ' до ' + num(sm.camElDeg.max, 0) + '°)');
    }
    if (sm.motion) lines.push('Телефон двигали: ' + (sm.motion.moved ? 'да' : 'нет') + ' (наклон до ' + num(sm.motion.tiltMaxDeg, 1) + '°)');
    return lines;
  }
  function renderResults() {
    var box = $('results');
    box.textContent = '';
    if (state.savedCount && state.unsaved) setText('saveNote', 'Есть новые замеры или проверки — сохраните файл ещё раз (новый файл будет содержать всё).');
    if (!state.tests.length) { box.textContent = 'Замеров ещё нет.'; return; }
    state.tests.forEach(function (s) {
      var card = document.createElement('div');
      card.className = 'card';
      describe(s.summary).forEach(function (line, i) {
        var p = document.createElement(i === 0 ? 'h3' : 'p');
        p.textContent = line;
        card.appendChild(p);
      });
      box.appendChild(card);
    });
  }

  /* ---------- Generic Sensor API ---------- */
  var GENERIC = ['AbsoluteOrientationSensor', 'RelativeOrientationSensor', 'Magnetometer'];
  async function checkGeneric() {
    if (state.busy) return;
    state.busy = 'generic';
    setButtons();
    setText('gNote', 'Проверка идёт 5 с…');
    var res = { at: new Date().toISOString(), seconds: 5, permissions: {}, sensors: {} };
    var names = ['accelerometer', 'gyroscope', 'magnetometer'];
    for (var i = 0; i < names.length; i++) {
      try { res.permissions[names[i]] = (await navigator.permissions.query({ name: names[i] })).state; }
      catch (e) { res.permissions[names[i]] = 'не спросить: ' + e.name; }
    }
    var running = [];
    GENERIC.forEach(function (name) {
      var C = window[name];
      var r = { present: typeof C === 'function', readings: 0, rateHz: null, error: null, sample: null };
      res.sensors[name] = r;
      if (!r.present) return;
      var ts = [], sensor;
      try {
        sensor = new C({ frequency: 60 });
      } catch (e) {
        r.error = e.name + ': ' + e.message;
        return;
      }
      sensor.addEventListener('reading', function () {
        r.readings++;
        if (typeof sensor.timestamp === 'number') ts.push(sensor.timestamp);
        if (sensor.quaternion) r.sample = Array.prototype.map.call(sensor.quaternion, function (x) { return round(x, 5); });
        else if (sensor.x != null) r.sample = [round(sensor.x, 3), round(sensor.y, 3), round(sensor.z, 3)];
      });
      sensor.addEventListener('error', function (ev) {
        var er = ev.error || {};
        r.error = (er.name || 'Error') + ': ' + (er.message || '');
      });
      try { sensor.start(); } catch (e) { r.error = e.name + ': ' + e.message; }
      running.push({ sensor: sensor, ts: ts, r: r });
    });
    await new Promise(function (ok) { setTimeout(ok, res.seconds * 1000); });
    running.forEach(function (x) {
      try { x.sensor.stop(); } catch (e) { /* уже остановлен */ }
      var n = x.ts.length;
      if (n >= 2 && x.ts[n - 1] > x.ts[0]) x.r.rateHz = round((n - 1) / ((x.ts[n - 1] - x.ts[0]) / 1000), 1);
    });
    state.generic = res;
    state.unsaved = true;
    $('btnSave').disabled = false;
    state.busy = null;
    setButtons();
    renderGeneric();
    renderResults();
  }
  function genericWord(r) {
    if (!r) return '—';
    if (!r.present) return 'нет в браузере';
    if (r.readings > 0) return 'есть, ' + (r.rateHz != null ? num(r.rateHz, 0) + ' Гц' : 'показания идут') + ' (' + r.readings + ' показаний)' +
      (r.error ? '; ошибка: ' + r.error : '');
    if (r.error) return 'есть, но не запустился: ' + r.error;
    return 'есть, но показаний не было';
  }
  function renderGeneric() {
    var g = state.generic;
    var present = GENERIC.map(function (n) { return typeof window[n] === 'function'; });
    setText('gAbs', g ? genericWord(g.sensors.AbsoluteOrientationSensor) : (present[0] ? 'есть (не проверен)' : 'нет в браузере'));
    setText('gRel', g ? genericWord(g.sensors.RelativeOrientationSensor) : (present[1] ? 'есть (не проверен)' : 'нет в браузере'));
    setText('gMag', g ? genericWord(g.sensors.Magnetometer) : (present[2] ? 'есть (не проверен)' : 'нет в браузере'));
    if (g) {
      var p = g.permissions;
      setText('gNote', 'Разрешения: accelerometer — ' + p.accelerometer + ', gyroscope — ' + p.gyroscope + ', magnetometer — ' + p.magnetometer + '.');
    }
  }

  /* ---------- WebXR ---------- */
  async function checkXrSupport() {
    var xr = state.xr;
    xr.secureContext = !!window.isSecureContext;
    if (!navigator.xr) { xr.support = 'нет navigator.xr'; renderXr(); return; }
    try {
      xr.immersiveAr = !!(await navigator.xr.isSessionSupported('immersive-ar'));
      xr.support = xr.immersiveAr ? 'поддерживается' : 'не поддерживается';
    } catch (e) {
      xr.support = 'ошибка проверки: ' + e.name + ' — ' + e.message;
    }
    renderXr();
  }
  function renderXr() {
    var xr = state.xr;
    setText('xrSupport', 'WebXR immersive-ar: ' + (xr.support || 'проверяем…') + (xr.secureContext === false ? ' (страница не по https)' : ''));
    var last = xr.experiments[xr.experiments.length - 1];
    setText('xrResult', last ? xrWords(last) : '');
    setButtons();
  }
  function share(n, d) { return d ? num(100 * n / d, 0) + ' %' : '—'; }
  function xrWords(x) {
    if (x.error) return 'Опыт WebXR не удался: ' + x.error;
    var s = 'Опыт WebXR: ' + mmss(x.durationS) + ', кадров ' + x.frames + ' (' + num(x.fps, 0) + ' в секунду)';
    (x.phases || []).forEach(function (p) {
      s += '. ' + (p.id === 'room' ? 'Комната' : 'Небо') + ': положение есть в ' + share(p.withPose, p.frames) +
        ' кадров, только поворот — в ' + share(p.emulated, p.frames) +
        (p.camElFeedDeg != null ? ', высота оси камеры по ленте ' + num(p.camElFeedDeg, 0) + '°' : '');
    });
    if (x.projection) {
      s += '. Угол вида WebXR (матрица проекции ARCore): по вертикали ' + num(x.projection.fovVerticalDeg, 1) +
        '°, по горизонтали ' + num(x.projection.fovHorizontalDeg, 1) + '°';
    }
    return s + '. Сбросов слежения: ' + x.resets + '.' + (x.endedBy === 'user' ? ' Закончено вручную.' : '');
  }

  async function runXr() {
    // Датчики уже включены (кнопка до того закрыта): requestSession — первый вызов нажатия, иначе Chrome может
    // отказать в сессии без жеста пользователя
    if (state.busy || !state.xr.immersiveAr || !state.sensorsOn) return;
    state.busy = 'xr';
    setButtons();
    var x = { at: new Date().toISOString(), plannedS: XR_S, roomS: XR_ROOM_S, frames: 0, resets: 0, endedBy: null, error: null,
      domOverlay: null, rec: { t: [], has: [], emu: [], q: [], p: [] } };
    var overlay = $('xrOverlay');
    overlay.hidden = false;
    var session = null, ended = false, t0 = 0, timer = null;
    var feedSession = null;
    function done() {
      if (ended) return;
      ended = true;
      if (timer) clearInterval(timer);
      overlay.hidden = true;
      state.xrSession = null;
      state.xrCancel = null;
      if (state.sink === feedSession) state.sink = null;
      if (feedSession) {
        feedSession.finish(Math.min(performance.now() - feedSession.t0, x.plannedS * 1000), x.endedBy === 'timer');
        feedSession.summary = analyze(feedSession);
        state.tests.push(feedSession);
      }
      summarizeXr(x, feedSession);
      state.xr.experiments.push(x);
      state.unsaved = true;
      state.busy = null;
      renderXr();
      renderResults();
    }
    // Сессия может не открыться долго (например, Chrome ставит «Сервисы Google Play для AR»): «Закончить» в
    // оверлее тогда отменяет опыт, чтобы страница не осталась закрытой оверлеем
    state.xrCancel = function () { x.error = 'отменено: сессия WebXR так и не открылась'; done(); };
    try {
      session = await navigator.xr.requestSession('immersive-ar', {
        requiredFeatures: ['local'], optionalFeatures: ['dom-overlay'], domOverlay: { root: overlay }
      });
      if (ended) { session.end().catch(function () { /* уже закрыта */ }); return; }   // опыт отменён, пока ждали
      state.xrCancel = null;
      state.xrSession = session;
      x.domOverlay = session.domOverlayState ? session.domOverlayState.type : null;
      var canvas = document.createElement('canvas');
      var gl = canvas.getContext('webgl', { xrCompatible: true, alpha: true });
      if (gl && gl.makeXRCompatible) await gl.makeXRCompatible();
      session.updateRenderState({ baseLayer: new XRWebGLLayer(session, gl) });
      var space = await session.requestReferenceSpace('local');
      space.addEventListener('reset', function () { x.resets++; });
      session.addEventListener('end', function () { if (!x.endedBy) x.endedBy = 'user'; done(); });
      t0 = performance.now();
      // ленты во время опыта пишутся замером 'xr': по ним видно, куда смотрела камера
      feedSession = new Core.Session('xr', { plannedMs: x.plannedS * 1000, t0: t0, startedAt: x.at,
        phases: [{ id: 'room', fromMs: 0, toMs: x.roomS * 1000 }, { id: 'sky', fromMs: x.roomS * 1000, toMs: x.plannedS * 1000 }] });
      state.sink = feedSession;
      var onFrame = function (time, frame) {
        if (ended) return;
        session.requestAnimationFrame(onFrame);
        var layer = session.renderState.baseLayer;
        gl.bindFramebuffer(gl.FRAMEBUFFER, layer.framebuffer);
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
        var pose = frame.getViewerPose(space);
        if (pose && pose.views && pose.views.length) recordProjection(x, pose.views[0], layer);
        var t = performance.now() - t0;
        x.frames++;
        x.rec.t.push(round(t, 1));
        x.rec.has.push(pose ? 1 : 0);
        x.rec.emu.push(pose && pose.emulatedPosition ? 1 : 0);
        if (pose) {
          var o = pose.transform.orientation, p = pose.transform.position;
          x.rec.q.push([round(o.x, 5), round(o.y, 5), round(o.z, 5), round(o.w, 5)]);
          x.rec.p.push([round(p.x, 4), round(p.y, 4), round(p.z, 4)]);
        } else {
          x.rec.q.push(null); x.rec.p.push(null);
        }
        setText('xrPose', pose ? (pose.emulatedPosition ? 'положение: только поворот' : 'положение: есть') : 'положение: нет');
      };
      session.requestAnimationFrame(onFrame);
      timer = setInterval(function () {
        var el = (performance.now() - t0) / 1000;
        setText('xrPhase', el < x.roomS ? 'Наведите камеру на комнату или землю.' : 'Наведите камеру на небо: в кадре — только небо.');
        setText('xrTime', 'осталось ' + mmss(x.plannedS - el));
        if (el >= x.plannedS) { x.endedBy = 'timer'; session.end().catch(function () { done(); }); }
      }, 250);
    } catch (e) {
      if (!x.error) x.error = e.name + ': ' + e.message;
      if (session) { try { session.end().catch(function () { /* уже закрыта */ }); } catch (er) { /* уже закрыта */ } }
      done();
    }
  }

  /**
   * Угол обзора вида WebXR по матрице проекции (XRView.projectionMatrix: её Chrome берёт у ARCore — данные камеры из
   * самого телефона; задача 5-10, опыт для владельца). Перспективная матрица по столбцам: m0 = 2n/(r−l), m5 = 2n/(t−b),
   * m8 = (r+l)/(r−l), m9 = (t+b)/(t−b) — отсюда тангенсы краёв вида. Пишутся первые 5 кадров с положением, затем раз
   * в 30 кадров; в итоге опыта — медиана. Вид заполняет экран: в портрете угол по вертикали — угол камеры ARCore по
   * длинной стороне кадра, если экран вытянут сильнее кадра камеры (обрезка как object-fit: cover).
   */
  function recordProjection(x, view, layer) {
    var p = view.projectionMatrix;
    if (!p || p.length < 16 || !(p[0] > 0) || !(p[5] > 0)) return;
    x.projCount = (x.projCount || 0) + 1;
    if (x.projCount > 5 && x.projCount % 30) return;
    var vp = layer && layer.getViewport ? layer.getViewport(view) : null;
    var tl = (p[8] - 1) / p[0], tr = (p[8] + 1) / p[0], tb = (p[9] - 1) / p[5], tt = (p[9] + 1) / p[5];
    (x.proj = x.proj || []).push({
      fovH: round((Math.atan(tr) - Math.atan(tl)) * RAD, 3),
      fovV: round((Math.atan(tt) - Math.atan(tb)) * RAD, 3),
      viewport: vp ? [vp.width, vp.height] : null,
      fxPx: vp ? round(p[0] * vp.width / 2, 2) : null,
      fyPx: vp ? round(p[5] * vp.height / 2, 2) : null,
      m: Array.prototype.slice.call(p, 0, 16).map(function (v) { return round(v, 6); })
    });
  }

  /** Итог опыта WebXR по фазам: доля кадров с положением и «только поворот», высота оси камеры по ленте и по WebXR. */
  function summarizeXr(x, feedSession) {
    if (x.proj && x.proj.length) {
      x.projection = {
        fovHorizontalDeg: round(median(x.proj.map(function (q) { return q.fovH; })), 2),
        fovVerticalDeg: round(median(x.proj.map(function (q) { return q.fovV; })), 2),
        viewport: x.proj[0].viewport, samples: x.proj.length
      };
    }
    var n = x.rec.t.length;
    x.durationS = n ? round(x.rec.t[n - 1] / 1000, 1) : 0;
    x.fps = n > 1 && x.rec.t[n - 1] > 0 ? round((n - 1) / (x.rec.t[n - 1] / 1000), 1) : null;
    var phases = [{ id: 'room', fromMs: 0, toMs: x.roomS * 1000 }, { id: 'sky', fromMs: x.roomS * 1000, toMs: x.plannedS * 1000 + 1 }];
    x.phases = phases.map(function (ph) {
      var r = { id: ph.id, frames: 0, withPose: 0, emulated: 0, camElXrDeg: null, camElFeedDeg: null };
      var elXr = [];
      for (var i = 0; i < n; i++) {
        if (x.rec.t[i] < ph.fromMs || x.rec.t[i] >= ph.toMs) continue;
        r.frames++;
        if (x.rec.has[i]) {
          r.withPose++;
          if (x.rec.emu[i]) r.emulated++;
          var q = x.rec.q[i];
          // взгляд камеры в WebXR — ось −z: её подъём над горизонтом (ось y вверх)
          var fy = -2 * (q[1] * q[2] - q[3] * q[0]);
          elXr.push(Math.asin(Math.max(-1, Math.min(1, fy))) * RAD);
        }
      }
      if (elXr.length) r.camElXrDeg = round(median(elXr), 1);
      if (feedSession) {
        var els = [];
        for (var k = 0; k < feedSession.rel.t.length; k++) {
          var t = feedSession.rel.t[k];
          if (t < ph.fromMs || t >= ph.toMs) continue;
          els.push(eventPose(feedSession.rel.a[k], feedSession.rel.b[k], feedSession.rel.g[k]).el);
        }
        if (els.length) r.camElFeedDeg = round(median(els), 1);
      }
      return r;
    });
  }

  /* ---------- кадры страницы ---------- */
  function frameLoop(ts) {
    var fr = state.frames;
    if (!fr.secStart) fr.secStart = ts;
    fr.count++;
    if (ts - fr.secStart >= 1000) {
      fr.perSecond.push(round(fr.count * 1000 / (ts - fr.secStart), 1));
      if (fr.perSecond.length > 7200) fr.perSecond.shift();
      fr.count = 0;
      fr.secStart = ts;
    }
    requestAnimationFrame(frameLoop);
  }
  function framesSummary() {
    var p = state.frames.perSecond;
    if (!p.length) return null;
    var s = p.slice().sort(function (a, b) { return a - b; });
    return { seconds: p.length, median: quantile(s, 0.5), p5: quantile(s, 0.05), min: s[0], last: p.slice(-600) };
  }

  /* ---------- версия сайта, телефон, браузер ---------- */
  async function loadSiteVersion() {
    try {
      var r = await fetch('sw.js', { cache: 'no-store' });
      var text = await r.text();
      var m = /const CACHE_VERSION = '([^']+)'/.exec(text);
      state.site = { cacheVersion: m ? m[1] : null, path: location.pathname };
    } catch (e) {
      state.site = { cacheVersion: null, error: e.name, path: location.pathname };
    }
    setText('iSite', state.site.cacheVersion || 'не узнать');
  }
  async function loadDevice() {
    var d = { userAgent: navigator.userAgent, screen: { w: screen.width, h: screen.height, dpr: window.devicePixelRatio || 1 } };
    var ua = navigator.userAgentData;
    if (ua) {
      d.mobile = ua.mobile; d.platform = ua.platform;
      try {
        var h = await ua.getHighEntropyValues(['model', 'platformVersion', 'fullVersionList']);
        d.model = h.model || null;
        d.platformVersion = h.platformVersion || null;
        d.browsers = (h.fullVersionList || []).map(function (b) { return b.brand + ' ' + b.version; });
      } catch (e) {
        d.uaDataError = e.name;
      }
    }
    state.device = d;
    var chrome = (d.browsers || []).filter(function (b) { return /Chrome|Edge|Opera|Samsung/i.test(b) && !/Not/.test(b); });
    var m = /Chrome\/([\d.]+)/.exec(d.userAgent);
    setText('iPhone', d.model || (/Android/.test(d.userAgent) ? 'не узнать' : 'не телефон'));
    setText('iOs', d.platformVersion ? (d.platform || '') + ' ' + d.platformVersion : (d.platform || '—'));
    setText('iBrowser', chrome.length ? chrome.join(', ') : (m ? 'Chrome ' + m[1] : '—'));
    setText('iScreen', d.screen.w + '×' + d.screen.h + ', плотность ' + num(d.screen.dpr, 2));
  }

  /* ---------- сохранение ---------- */
  function fileName() {
    var d = new Date();
    var p = function (x) { return ('0' + x).slice(-2); };
    var model = state.device && state.device.model ? state.device.model.replace(/[^A-Za-z0-9_-]+/g, '') : '';
    return 'sensors-' + (model ? model + '-' : '') + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' +
      p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds()) + '.json';
  }
  function save() {
    var report = buildReport({
      savedAt: new Date().toISOString(), site: state.site, device: state.device,
      permission: Object.assign({ absSupported: state.absSupported, sensorsOn: state.sensorsOn,
        liveEvents: { abs: state.live.abs.count, rel: state.live.rel.count },
        liveEmpty: { abs: state.live.abs.empty, rel: state.live.rel.empty } }, state.permission),
      generic: state.generic, xr: state.xr, frames: framesSummary(), tests: state.tests
    });
    var name = fileName();
    var body = JSON.stringify(report);
    var blob = new Blob([body], { type: 'application/json' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url; a.download = name; a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(url); a.remove(); }, 4000);
    state.savedCount++;
    state.unsaved = false;
    setText('saveNote', 'Файл ' + name + ' (' + num(body.length / 1024, 0) + ' КБ) — в «Загрузках» телефона. Перешлите его. Места в нём нет.');
  }

  /* ---------- кнопки ---------- */
  function setButtons() {
    var busy = !!state.busy;
    ['btnRest', 'btnRecord', 'btnMagnet', 'btnGeneric'].forEach(function (id) { $(id).disabled = busy; });
    $('btnXr').disabled = busy || !state.xr.immersiveAr || !state.sensorsOn;
    $('btnStop').disabled = !state.run || state.busy !== 'test';
  }
  function setRecSeconds(s) {
    state.recSeconds = s;
    Array.prototype.forEach.call(document.querySelectorAll('[data-rec]'), function (b) {
      b.classList.toggle('on', +b.getAttribute('data-rec') === s);
    });
    setText('btnRecord', 'Запись ' + durWord(s));
  }

  function init() {
    setText('btnRest', 'Покой, ' + durWord(REST_S));
    setText('btnMagnet', 'Магнит, ' + durWord(MAGNET_S));
    setText('magnetNote', 'По желанию. Нужен магнит или связка ключей. Первая треть — не трогать, вторая — поднести магнит, последняя — убрать (страница подскажет).');
    setText('xrNote', 'Сначала нажмите «Включить датчики» вверху. Камера откроется на весь экран. Первые ' + XR_ROOM_S +
      ' с наведите её на комнату или землю, потом ' + (XR_S - XR_ROOM_S) + ' с — на небо, чтобы в кадре было только небо. Опыт закончится сам.');
    setText('btnXr', 'Опыт WebXR, ' + durWord(XR_S));
    if (WEBVIEW) {
      setText('webviewNote', 'Страница открыта во встроенном браузере приложения, а не в Chrome: файл здесь может не сохраниться. ' +
        'Откройте её в Chrome (меню ⋮ → «Открыть в Chrome» или скопируйте адрес в Chrome).');
      $('webviewNote').hidden = false;
    }
    setText('iPage', PAGE_VERSION + ' (формат файла ' + FORMAT_VERSION + ')');
    setText('iSecure', window.isSecureContext ? 'да' : 'нет');
    $('btnStart').addEventListener('click', function () { ensureSensors(); });
    $('btnRest').addEventListener('click', function () { startTest('rest', REST_S); });
    $('btnRecord').addEventListener('click', function () { startTest('record', state.recSeconds); });
    $('btnMagnet').addEventListener('click', function () { startTest('magnet', MAGNET_S); });
    $('btnStop').addEventListener('click', function () {
      if (state.run && !state.run.session) { cancelRun('Замер отменён до начала.'); return; }
      finishRun(false);
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-rec]'), function (b) {
      b.addEventListener('click', function () { setRecSeconds(+b.getAttribute('data-rec')); });
    });
    $('btnGeneric').addEventListener('click', checkGeneric);
    $('btnXr').addEventListener('click', runXr);
    $('xrEnd').addEventListener('click', function () {
      // «Закончить» в оверлее WebXR: 'end' сессии запишет, что опыт закончен вручную; сессии ещё нет — отмена
      if (state.xrSession) state.xrSession.end().catch(function () { /* уже закрыта */ });
      else if (state.xrCancel) state.xrCancel();
    });
    $('btnSave').addEventListener('click', save);
    window.addEventListener('beforeunload', function (e) {
      // Спросить «уйти со страницы?», если есть несохранённые замеры. Без касания страницы Chrome такой вопрос
      // не показывает и пишет ошибку в консоль — тогда и не просим.
      var touched = !navigator.userActivation || navigator.userActivation.hasBeenActive;
      if (touched && state.unsaved && (state.tests.length || state.generic || state.xr.experiments.length)) { e.preventDefault(); e.returnValue = ''; }
    });
    setRecSeconds(30);
    setButtons();
    renderGeneric();
    renderResults();
    requestAnimationFrame(frameLoop);
    setInterval(function () {
      renderLive();
      tickRun();
      var p = state.frames.perSecond;
      setText('iFps', p.length ? num(p[p.length - 1], 0) : '—');
    }, 200);
    checkXrSupport();
    loadSiteVersion();
    loadDevice();
    renderLive();
  }
  init();
})(typeof window !== 'undefined' ? window : this);
