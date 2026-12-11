/**
 * SatContact — Модуль 2: геометрия карты (map-geo.js)
 * Чистые расчёты без DOM: проекция плиток (Web Mercator), масштаб на местности с учётом эллипсоида
 * WGS84, направление по азимуту на экране, дуга большого круга, зона покрытия, Солнце.
 * Экранная точка = точка в «мировых пикселях» уровня z минус левый верхний угол окна карты.
 * Наружу — window.SatContactMapGeo (в Node — module.exports: по этим функциям считает прибор проверки).
 */
(function (root) {
  'use strict';

  var TILE_SIZE = 256;
  var MAX_LAT = 85.0511287798066;      // край квадратного мира Web Mercator
  var WGS84_A = 6378137;               // большая полуось, м
  var WGS84_E2 = 0.00669437999014;     // квадрат эксцентриситета
  var EARTH_RADIUS_KM = 6378.135;      // радиус для зоны покрытия (как в прежней карте)
  var D2R = Math.PI / 180;
  var R2D = 180 / Math.PI;

  function worldSize(z) {
    return TILE_SIZE * Math.pow(2, z);
  }

  function clampLat(lat) {
    return lat > MAX_LAT ? MAX_LAT : (lat < -MAX_LAT ? -MAX_LAT : lat);
  }

  /** Долгота → доля ширины мира (0 — 180° з.д., 1 — 180° в.д.) */
  function lonToUnit(lon) {
    return (lon + 180) / 360;
  }

  /** Широта → доля высоты мира (0 — северный край, 1 — южный) */
  function latToUnit(lat) {
    var s = Math.sin(clampLat(lat) * D2R);
    return 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI);
  }

  function lonToX(lon, z) {
    return lonToUnit(lon) * worldSize(z);
  }

  function latToY(lat, z) {
    return latToUnit(lat) * worldSize(z);
  }

  function xToLon(x, z) {
    return x / worldSize(z) * 360 - 180;
  }

  function yToLat(y, z) {
    var n = Math.PI * (1 - 2 * y / worldSize(z));
    return Math.atan(0.5 * (Math.exp(n) - Math.exp(-n))) * R2D;
  }

  /** Радиусы кривизны эллипсоида на широте: N — вдоль параллели, M — вдоль меридиана (м) */
  function curvatureRadii(lat) {
    var s = Math.sin(lat * D2R);
    var w = 1 - WGS84_E2 * s * s;
    return {
      N: WGS84_A / Math.sqrt(w),
      M: WGS84_A * (1 - WGS84_E2) / (w * Math.sqrt(w))
    };
  }

  /**
   * Сколько метров местности в одном пикселе карты на широте lat: x — вдоль параллели, y — вдоль
   * меридиана. Плитки считают Землю шаром, а широта на них геодезическая, поэтому x и y немного
   * разные (до 0,7 % у экватора).
   */
  function metersPerPixel(lat, z) {
    var r = curvatureRadii(lat);
    var k = 2 * Math.PI * Math.cos(lat * D2R) / worldSize(z);
    return { x: r.N * k, y: r.M * k };
  }

  /**
   * Смещение на экране (пиксели, y — вниз) для отрезка длиной meters по азимуту azimuthDeg
   * (от севера по часовой стрелке) из точки на широте lat. Годится для коротких отрезков
   * (километры): на экране это прямая.
   */
  function azimuthOffsetPx(lat, z, azimuthDeg, meters) {
    var mpp = metersPerPixel(lat, z);
    var a = azimuthDeg * D2R;
    return { dx: Math.sin(a) * meters / mpp.x, dy: -Math.cos(a) * meters / mpp.y };
  }

  /** Азимут (градусы, 0…360), которому отвечает направление (dx, dy) на экране на широте lat */
  function screenVectorToAzimuth(lat, dx, dy) {
    var r = curvatureRadii(lat);
    var a = Math.atan2(dx * r.N, -dy * r.M) * R2D;
    return (a + 360) % 360;
  }

  /** Полуоси кольца радиусом meters вокруг точки на широте lat, в пикселях */
  function ringRadiiPx(lat, z, meters) {
    var mpp = metersPerPixel(lat, z);
    return { rx: meters / mpp.x, ry: meters / mpp.y };
  }

  /**
   * «Уровень ориентира»: самый глубокий целый уровень, на котором кольцо 1 км вокруг точки
   * целиком помещается в окно width × height.
   */
  function landmarkZoom(lat, width, height, minZoom, maxZoom) {
    var half = Math.min(width, height) / 2 - 12;
    var lo = minZoom != null ? minZoom : 0;
    var hi = maxZoom != null ? maxZoom : 19;
    if (!(half > 0)) return lo;
    var r0 = 1000 / metersPerPixel(lat, 0).x; // радиус кольца на нулевом уровне
    var z = Math.floor(Math.log(half / r0) / Math.LN2);
    return Math.max(lo, Math.min(hi, z));
  }

  /* ====== Сфера: дуга большого круга ====== */

  function toUnitVector(lat, lon) {
    var f = lat * D2R, l = lon * D2R, c = Math.cos(f);
    return [c * Math.cos(l), c * Math.sin(l), Math.sin(f)];
  }

  function fromUnitVector(v) {
    var z = v[2] > 1 ? 1 : (v[2] < -1 ? -1 : v[2]);
    return { lat: Math.asin(z) * R2D, lon: Math.atan2(v[1], v[0]) * R2D };
  }

  /** Угол между двумя единичными векторами, радианы */
  function angleBetween(a, b) {
    var cx = a[1] * b[2] - a[2] * b[1];
    var cy = a[2] * b[0] - a[0] * b[2];
    var cz = a[0] * b[1] - a[1] * b[0];
    var dot = a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    return Math.atan2(Math.sqrt(cx * cx + cy * cy + cz * cz), dot);
  }

  /** Точка дуги большого круга между a и b: t = 0 — a, t = 1 — b; omega — угол между ними */
  function slerp(a, b, omega, t) {
    var so = Math.sin(omega);
    if (so < 1e-12) return a.slice();
    var ka = Math.sin((1 - t) * omega) / so;
    var kb = Math.sin(t * omega) / so;
    var x = ka * a[0] + kb * b[0], y = ka * a[1] + kb * b[1], z = ka * a[2] + kb * b[2];
    var n = Math.sqrt(x * x + y * y + z * z) || 1;
    return [x / n, y / n, z / n];
  }

  /**
   * Радиус зоны покрытия в градусах дуги: β = arccos(R / (R + h)) — угол в центре Земли между
   * подспутниковой точкой и точкой, где спутник на горизонте.
   */
  function footprintRadiusDeg(heightKm) {
    if (!heightKm || heightKm <= 0) return 0;
    return Math.acos(EARTH_RADIUS_KM / (EARTH_RADIUS_KM + heightKm)) * R2D;
  }

  /** Подсолнечная точка по UTC (упрощённо, без уравнения времени) */
  function sunPosition(date) {
    var utcHours = date.getUTCHours() + date.getUTCMinutes() / 60 + date.getUTCSeconds() / 3600;
    var lon = 180 - 15 * utcHours;
    var startOfYear = new Date(Date.UTC(date.getUTCFullYear(), 0, 0));
    var dayOfYear = Math.floor((date - startOfYear) / 86400000);
    var lat = 23.45 * Math.sin((2 * Math.PI / 365.25) * (dayOfYear - 81));
    return { lon: ((lon + 540) % 360) - 180, lat: lat };
  }

  /* ====== Обрезка многоугольника прямоугольником (Сазерленд — Ходжмен) ====== */

  function clipEdge(p, axis, bound, keepGreater) {
    var n = p.length;
    var out = [];
    if (n < 6) return out;
    var ax = p[n - 2], ay = p[n - 1];
    var av = axis === 0 ? ax : ay;
    var aIn = keepGreater ? av >= bound : av <= bound;
    for (var i = 0; i < n; i += 2) {
      var bx = p[i], by = p[i + 1];
      var bv = axis === 0 ? bx : by;
      var bIn = keepGreater ? bv >= bound : bv <= bound;
      if (aIn !== bIn) {
        var t = (bound - av) / (bv - av);
        if (axis === 0) out.push(bound, ay + t * (by - ay));
        else out.push(ax + t * (bx - ax), bound);
      }
      if (bIn) out.push(bx, by);
      ax = bx; ay = by; av = bv; aIn = bIn;
    }
    return out;
  }

  /** pts — [x0, y0, x1, y1, …]; возвращает такой же список вершин внутри прямоугольника */
  function clipPolygon(pts, x0, y0, x1, y1) {
    var out = clipEdge(pts, 0, x0, true);
    out = clipEdge(out, 0, x1, false);
    out = clipEdge(out, 1, y0, true);
    return clipEdge(out, 1, y1, false);
  }

  var api = {
    TILE_SIZE: TILE_SIZE,
    MAX_LAT: MAX_LAT,
    worldSize: worldSize,
    clampLat: clampLat,
    lonToUnit: lonToUnit,
    latToUnit: latToUnit,
    lonToX: lonToX,
    latToY: latToY,
    xToLon: xToLon,
    yToLat: yToLat,
    curvatureRadii: curvatureRadii,
    metersPerPixel: metersPerPixel,
    azimuthOffsetPx: azimuthOffsetPx,
    screenVectorToAzimuth: screenVectorToAzimuth,
    ringRadiiPx: ringRadiiPx,
    landmarkZoom: landmarkZoom,
    toUnitVector: toUnitVector,
    fromUnitVector: fromUnitVector,
    angleBetween: angleBetween,
    slerp: slerp,
    footprintRadiusDeg: footprintRadiusDeg,
    sunPosition: sunPosition,
    clipPolygon: clipPolygon
  };

  root.SatContactMapGeo = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
