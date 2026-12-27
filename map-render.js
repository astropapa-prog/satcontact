/**
 * SatContact — Модуль 2: рисование карты (map-render.js)
 * Leaflet ведёт плитки, жесты и уровни. Плитку слой берёт только через SatContactTileSources.getTile —
 * свой кеш и поставщик внутри. Под плитками — свой холст с рисованной картой (океан, суша; на «Схеме» —
 * ночная тень, терминатор, огни городов): запас без сети и там, где плитки нет. Поверх плиток — свой
 * холст: орбиты, зоны покрытия, значки с подписями, точка пользователя, кольца 300 м и 1 км и линия
 * к спутнику. Всё считается в экранных координатах: точка = «мировые пиксели» уровня минус левый
 * верхний угол окна (map-geo.js) — так рисунок стоит на месте до 19-го уровня.
 * Контур суши дорог (до 95 тысяч точек), поэтому нижний холст заново рисуется, только когда карта
 * стоит и на нём есть что менять; пока она едет, переносится готовая картинка чуть больше окна, а
 * контуром время от времени дорисовывается её край (drawBase).
 */

(function () {
  'use strict';

  const Geo = window.SatContactMapGeo;

  const WORLD_URL = 'data/countries-50m.json';
  const FAST_LOOP_MS = 1000;
  const SLOW_LOOP_MS = 60000;
  const MAX_ZOOM = 19;
  const ZOOM_ANIMATION = true;       // плавная смена уровня; холсты на это время двигает CSS
  const ZOOM_ANIM_MS = 250;          // длительность перехода Leaflet (leaflet.css)
  const ENTRY_MAX_ZOOM = 6;          // при входе «спутник и я в кадре» — не глубже
  const SAT_VIEW_MAX_ZOOM = 4;       // кнопка «к спутнику» — не глубже
  const SAT_VIEW_MIN_ZOOM = 3;       // и не мельче: у края карты мира значок не прижат к краю окна
  const MIN_ZOOM_FLOOR = -3;         // ниже нулевого уровня — для низкого окна (телефон боком)
  const WORLD_MARGIN_PX = 16;        // поля вокруг мира на самом мелком уровне
  const VIEW_HOLD_MS = 600;          // сколько помнить вид, заданный кнопкой: его может сбить начатая раньше смена уровня
  const CLICK_CLEAR_MS = 280;        // клик мимо значка снимает фокус не сразу: вдруг это двойной щелчок
  const LINE_LEG_M = 5000;           // первый отрезок линии — строго по азимуту
  const RINGS_M = [300, 1000];       // кольца вокруг пользователя: ориентир не ближе 300 м
  const RING_MIN_PX = 40;            // кольцо мельче не рисуется
  const ICON_PX = 26;
  const ICON_FOCUS_PX = 30;
  const HIT_PX = 28;
  const FOOTPRINT_FILL_MAX_ZOOM = 8; // глубже заливка зоны покрытия только мешала бы снимку
  const ANCESTOR_MAX_DEPTH = 8;      // на сколько уровней вверх искать плитку-родителя
  const ELL_STRIP_ROWS = 16;         // плитка источника с эллипсоидной сеткой (Яндекс) пересчитывается полосами такой высоты
  const SMALL_WORLD_PX = 4096;       // мир не шире — рисунок строится сразу на весь мир
  const LAND_CUT_PAD_PX = 8;         // запас у вырезки контура суши: острый угол обводки торчит до 5 px
  const PIC_PAD_PX = 96;             // картинка для движения больше окна на столько с каждой стороны
  const BASE_SETTLE_MS = 100;        // карта стоит столько — нижний холст рисуется заново, чётко
  const BASE_REPAINT_SHARE = 1 / 3;  // щипок открыл больше такой доли окна — проще нарисовать всё окно
  // Режим ориентира (калибровка AR «по карте», карта поверх AR)
  const HOLD_MS = 3000;              // палец на ориентире 3 с — метка (схема владельца)
  const HOLD_MOVE_PX = 10;           // палец ушёл дальше — это сдвиг карты, а не долгое касание
  const HOLD_RING_PX = 30;           // кольцо-отсчёт вокруг пальца
  const HOLD_VIBRATE_MS = 40;        // один короткий отклик вибрации
  const STEER_MIN_M = 2000;          // луч подруливания — не короче

  const MAJOR_CITIES = [
    { name: 'Moscow', lat: 55.75, lon: 37.61 },
    { name: 'London', lat: 51.51, lon: -0.13 },
    { name: 'Paris', lat: 48.86, lon: 2.35 },
    { name: 'Berlin', lat: 52.52, lon: 13.41 },
    { name: 'Madrid', lat: 40.42, lon: -3.70 },
    { name: 'Rome', lat: 41.90, lon: 12.50 },
    { name: 'Amsterdam', lat: 52.37, lon: 4.89 },
    { name: 'Brussels', lat: 50.85, lon: 4.35 },
    { name: 'Vienna', lat: 48.21, lon: 16.37 },
    { name: 'Warsaw', lat: 52.23, lon: 21.01 },
    { name: 'Prague', lat: 50.08, lon: 14.44 },
    { name: 'Budapest', lat: 47.50, lon: 19.04 },
    { name: 'Athens', lat: 37.98, lon: 23.73 },
    { name: 'Istanbul', lat: 41.01, lon: 28.95 },
    { name: 'Cairo', lat: 30.04, lon: 31.24 },
    { name: 'Tehran', lat: 35.69, lon: 51.39 },
    { name: 'Baghdad', lat: 33.31, lon: 44.36 },
    { name: 'Riyadh', lat: 24.71, lon: 46.68 },
    { name: 'Dubai', lat: 25.20, lon: 55.27 },
    { name: 'Mumbai', lat: 19.08, lon: 72.88 },
    { name: 'Delhi', lat: 28.61, lon: 77.21 },
    { name: 'Bangalore', lat: 12.97, lon: 77.59 },
    { name: 'Chennai', lat: 13.08, lon: 80.27 },
    { name: 'Kolkata', lat: 22.57, lon: 88.36 },
    { name: 'Karachi', lat: 24.86, lon: 67.01 },
    { name: 'Lahore', lat: 31.55, lon: 74.36 },
    { name: 'Dhaka', lat: 23.81, lon: 90.41 },
    { name: 'Bangkok', lat: 13.76, lon: 100.50 },
    { name: 'Singapore', lat: 1.35, lon: 103.82 },
    { name: 'Jakarta', lat: -6.21, lon: 106.85 },
    { name: 'Manila', lat: 14.60, lon: 120.98 },
    { name: 'Ho Chi Minh', lat: 10.82, lon: 106.63 },
    { name: 'Hanoi', lat: 21.03, lon: 105.85 },
    { name: 'Hong Kong', lat: 22.28, lon: 114.16 },
    { name: 'Shanghai', lat: 31.23, lon: 121.47 },
    { name: 'Beijing', lat: 39.90, lon: 116.41 },
    { name: 'Tokyo', lat: 35.68, lon: 139.69 },
    { name: 'Osaka', lat: 34.69, lon: 135.50 },
    { name: 'Seoul', lat: 37.57, lon: 126.98 },
    { name: 'Sydney', lat: -33.87, lon: 151.21 },
    { name: 'Melbourne', lat: -37.81, lon: 144.96 },
    { name: 'Auckland', lat: -36.85, lon: 174.76 },
    { name: 'New York', lat: 40.71, lon: -74.01 },
    { name: 'Los Angeles', lat: 34.05, lon: -118.24 },
    { name: 'Chicago', lat: 41.88, lon: -87.63 },
    { name: 'Houston', lat: 29.76, lon: -95.37 },
    { name: 'Phoenix', lat: 33.45, lon: -112.07 },
    { name: 'Philadelphia', lat: 39.95, lon: -75.17 },
    { name: 'San Antonio', lat: 29.42, lon: -98.49 },
    { name: 'San Diego', lat: 32.72, lon: -117.16 },
    { name: 'Dallas', lat: 32.78, lon: -96.80 },
    { name: 'San Francisco', lat: 37.77, lon: -122.42 },
    { name: 'Washington', lat: 38.91, lon: -77.04 },
    { name: 'Boston', lat: 42.36, lon: -71.06 },
    { name: 'Miami', lat: 25.76, lon: -80.19 },
    { name: 'Atlanta', lat: 33.75, lon: -84.39 },
    { name: 'Seattle', lat: 47.61, lon: -122.33 },
    { name: 'Denver', lat: 39.74, lon: -104.99 },
    { name: 'Toronto', lat: 43.65, lon: -79.38 },
    { name: 'Montreal', lat: 45.50, lon: -73.57 },
    { name: 'Vancouver', lat: 49.28, lon: -123.12 },
    { name: 'Mexico City', lat: 19.43, lon: -99.13 },
    { name: 'Lima', lat: -12.05, lon: -77.04 },
    { name: 'Bogota', lat: 4.71, lon: -74.07 },
    { name: 'Buenos Aires', lat: -34.60, lon: -58.38 },
    { name: 'Sao Paulo', lat: -23.55, lon: -46.63 },
    { name: 'Rio de Janeiro', lat: -22.91, lon: -43.17 },
    { name: 'Santiago', lat: -33.45, lon: -70.67 },
    { name: 'Caracas', lat: 10.48, lon: -66.90 },
    { name: 'Lagos', lat: 6.45, lon: 3.40 },
    { name: 'Johannesburg', lat: -26.20, lon: 28.04 },
    { name: 'Nairobi', lat: -1.29, lon: 36.82 },
    { name: 'Casablanca', lat: 33.59, lon: -7.62 },
    { name: 'Algiers', lat: 36.75, lon: 3.04 },
    { name: 'Kiev', lat: 50.45, lon: 30.52 },
    { name: 'Minsk', lat: 53.90, lon: 27.56 },
    { name: 'Almaty', lat: 43.22, lon: 76.85 },
    { name: 'Tashkent', lat: 41.31, lon: 69.24 },
    { name: 'Baku', lat: 40.41, lon: 49.87 },
    { name: 'Tbilisi', lat: 41.72, lon: 44.83 },
    { name: 'Yerevan', lat: 40.18, lon: 44.51 }
  ];

  const COLORS = {
    dayOcean: '#6b9bc2',
    dayLand: '#c6dbe8',
    dayBorder: 'rgba(0,0,0,0.25)',
    nightOverlay: 'rgba(28, 36, 45, 0.55)',
    nightBorder: 'rgba(255,255,255,0.25)',
    terminatorLine: 'rgba(255,255,255,0.35)',
    orbit: 'rgba(82, 136, 193, 0.6)',
    orbitHalo: 'rgba(0, 0, 0, 0.3)',
    footprint: 'rgba(154, 205, 50, 0.15)',
    marker: '#5288c1',
    observer: '#81c784',
    line: '#ffd54f',
    lineHalo: 'rgba(0, 0, 0, 0.65)',
    ring: 'rgba(255, 255, 255, 0.9)',
    ringHalo: 'rgba(0, 0, 0, 0.5)',
    landmark: '#ff9100',
    steer: '#4dd0e1'
  };

  /** Палитра цветов орбит и маркеров для различения спутников */
  const ORBIT_PALETTE = [
    { orbit: 'rgba(82, 136, 193, 0.75)', marker: '#5288c1' },    // синий
    { orbit: 'rgba(230, 126, 34, 0.75)', marker: '#e67e22' },    // оранжевый
    { orbit: 'rgba(46, 204, 113, 0.75)', marker: '#2ecc71' },    // зелёный
    { orbit: 'rgba(155, 89, 182, 0.75)', marker: '#9b59b6' },    // фиолетовый
    { orbit: 'rgba(231, 76, 60, 0.75)', marker: '#e74c3c' },     // красный
    { orbit: 'rgba(26, 188, 156, 0.75)', marker: '#1abc9c' },    // бирюзовый
    { orbit: 'rgba(241, 196, 15, 0.75)', marker: '#f1c40f' },    // жёлтый
    { orbit: 'rgba(192, 57, 43, 0.75)', marker: '#c0392b' },     // тёмно-красный
    { orbit: 'rgba(52, 152, 219, 0.75)', marker: '#3498db' },   // голубой
    { orbit: 'rgba(142, 68, 173, 0.75)', marker: '#8e44ad' }     // пурпурный
  ];

  window.SatContactOrbitPalette = ORBIT_PALETTE;

  let containerEl = null;
  let map = null;
  let baseCanvas = null, baseCtx = null;
  let overlayCanvas = null, overlayCtx = null;
  let resizeObserver = null;
  let fastLoopId = null;
  let slowLoopId = null;
  let zoomAnimTimer = null;
  let zoomAnimating = false;
  let wantedView = null;             // вид, заданный кнопкой: { lat, lon, zoom, until }
  let clearFocusTimer = null;
  let width = 0, height = 0, dpr = 1;

  let tileLayer = null;
  let currentSource = null;          // запись источника из SatContactTileSources
  let tileStats = null;
  let landRings = null;              // суша: кольца в долях мира, считаются один раз
  let landLoading = null;

  let lastNoradIds = [];
  let focusedNoradIds = new Set();
  let activeSatellites = [];
  let orbitData = [];                // [{ segments, color }] — ответ расчёта траекторий
  let observerPos = null;            // { lat, lon }
  let lineState = null;              // линия к спутнику: { noradId, azimuth, elevation, obs, sub }
  let sunPos = null;
  let nightCities = [];
  let cache = null;                  // готовые контуры для текущего вида (buildCache)
  // Вид, который сейчас на нижнем холсте: { z, tlx, tly; px, py — его угол в целых пикселях холста };
  // null — рисунок устарел, холст рисуется целиком
  let baseView = null;
  // Картинка для движения: рисунок холста с запасом по краям. { z — уровень; px, py — её угол в пикселях
  // мира; x0, y0, x1, y1 — какая её часть уже нарисована }; null — начать её с нынешнего рисунка холста
  let pic = null;
  let picCanvas = null, picCtx = null;
  let baseMoving = false;            // карта едет под пальцем или по инерции: показывается картинка
  let baseMovedAt = 0;
  let baseSettleTimer = null;
  let viewJumping = false;           // вид ставится сразу, без движения (setView): переносить нечего
  let sunDue = false;                // минута прошла посреди движения: тень обновится, когда карта встанет
  let userInteracted = false;
  let generation = 0;                // растёт при каждом init/destroy: старые ответы не трогают новую карту
  // Режим ориентира: { mode: 'pick' | 'steer', mark: { lat, lon } | null, label, targetAzimuth, steer: { azimuth } | null,
  // onMark(mark) } — карта открыта поверх AR; null — обычная карта
  let lm = null;
  let hold = null;                   // идущее долгое касание: { id, x0, y0, x, y, t0, timer }
  const pointersDown = new Set();

  /* ====== Мелочи ====== */

  function tileSources() { return window.SatContactTileSources || null; }

  function noradIdsEqual(a, b) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }

  function dispatchFocusChange() {
    window.dispatchEvent(new CustomEvent('satcontact:map-focus', {
      detail: { focusedIds: Array.from(focusedNoradIds) }
    }));
  }

  function isScheme() {
    return !currentSource || currentSource.kind === 'drawn';
  }

  // Наименьший уровень: весь мир помещается в окно и по ширине, и по высоте — тогда при входе в кадре
  // и спутник, и пользователь, где бы они ни были (низкое окно — телефон боком — уровень ниже нулевого)
  // С полями WORLD_MARGIN_PX: значок спутника у самого края мира (180-й меридиан) виден целиком.
  function minZoomForSize(w, h) {
    const side = Math.max(Math.min(w, h) - 2 * WORLD_MARGIN_PX, 32);
    return Math.max(MIN_ZOOM_FLOOR, Math.log(side / Geo.TILE_SIZE) / Math.LN2);
  }

  // Наименьший уровень бывает дробным, а Leaflet округляет заданный уровень до целого и только потом
  // сравнивает с наименьшим: чтобы получить именно наименьший, просить надо целый уровень ниже него
  function minZoomArg() {
    return Math.floor(map.getMinZoom());
  }

  /** Вид карты сейчас: уровень и «мировые пиксели» левого верхнего угла окна */
  function viewParams() {
    const tl = map.getPixelBounds().min;
    return { z: map.getZoom(), tlx: tl.x, tly: tl.y };
  }

  function screenX(lon, v) { return Geo.lonToX(lon, v.z) - v.tlx; }
  function screenY(lat, v) { return Geo.latToY(lat, v.z) - v.tly; }

  /* ====== Суша: один раз в доли мира ====== */

  function topoToGeo(topology, objectName) {
    const obj = topology.objects[objectName];
    if (!obj) return null;
    const topo = window.topojson || window.topojsonClient || {};
    const featureFn = typeof topo === 'function' ? topo : topo.feature;
    if (!featureFn) return null;
    return featureFn(topology, obj);
  }

  /**
   * Кольца суши в долях мира. Кольцо, которое переходит через 180-й меридиан (Чукотка, остров Врангеля, Фиджи), в данных
   * не разрезано: точки 180° и −180° рядом, а прямая между ними шла бы через весь мир. Такое кольцо разворачивается
   * в сплошную полосу долгот и режется по краям карты; кольцо вокруг полюса (Антарктида) сначала замыкается по краю.
   */
  function prepareLand(geo) {
    const rings = [];
    function pushRing(x, y) {
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      for (let i = 0; i < x.length; i++) {
        if (x[i] < minX) minX = x[i];
        if (x[i] > maxX) maxX = x[i];
        if (y[i] < minY) minY = y[i];
        if (y[i] > maxY) maxY = y[i];
      }
      rings.push({ x, y, n: x.length, minX, maxX, minY, maxY });
    }
    function addRing(coords) {
      const n = coords.length;
      if (n < 3) return;
      const x = new Float64Array(n), y = new Float64Array(n);
      let turn = 0, crosses = false;   // turn — на сколько миров кольцо уже ушло от начала
      for (let i = 0; i < n; i++) {
        const step = i ? coords[i][0] - coords[i - 1][0] : 0;
        if (Math.abs(step) > 180) {
          turn -= Math.sign(step);
          crosses = true;
        }
        x[i] = Geo.lonToUnit(coords[i][0]) + turn;
        y[i] = Geo.latToUnit(coords[i][1]);
      }
      if (crosses) cutByWorld(x, y, turn !== 0);
      else pushRing(x, y);
    }
    function cutByWorld(x, y, aroundPole) {
      const n = x.length;
      const strip = [];
      let minX = Infinity, maxX = -Infinity;
      for (let i = 0; i < n; i++) {
        strip.push(x[i], y[i]);
        if (x[i] < minX) minX = x[i];
        if (x[i] > maxX) maxX = x[i];
      }
      if (aroundPole) {
        const edge = y[0] > 0.5 ? 1 : 0;
        strip.push(x[n - 1], edge, x[0], edge);
      }
      for (let world = Math.floor(minX); world < maxX; world++) {
        const part = Geo.clipPolygon(strip, world, 0, world + 1, 1);
        if (part.length < 6) continue;
        const px = new Float64Array(part.length / 2), py = new Float64Array(part.length / 2);
        for (let i = 0; i < px.length; i++) {
          px[i] = part[i * 2] - world;
          py[i] = part[i * 2 + 1];
        }
        pushRing(px, py);
      }
    }
    function addGeometry(g) {
      if (!g) return;
      if (g.type === 'Polygon') g.coordinates.forEach(addRing);
      else if (g.type === 'MultiPolygon') g.coordinates.forEach((poly) => poly.forEach(addRing));
      else if (g.type === 'GeometryCollection') (g.geometries || []).forEach(addGeometry);
    }
    if (geo.type === 'FeatureCollection') geo.features.forEach((f) => addGeometry(f.geometry));
    else if (geo.type === 'Feature') addGeometry(geo.geometry);
    else addGeometry(geo);
    return rings;
  }

  function loadLand() {
    if (landRings || landLoading) return landLoading || Promise.resolve();
    landLoading = (async function () {
      try {
        const res = await fetch(window.SatContactResolveUrl(WORLD_URL));
        if (!res.ok) return;
        const topology = await res.json();
        const geo = topoToGeo(topology, 'countries') || topoToGeo(topology, 'land');
        if (geo) landRings = prepareLand(geo);
      } catch (e) {
        console.warn('map-render: не удалось загрузить карту', e);
      } finally {
        landLoading = null;
      }
    })();
    return landLoading;
  }

  /* ====== Готовые контуры для текущего вида ====== */

  // Контуры (суша, тень, орбиты, зоны покрытия) строятся в координатах окна на момент постройки
  // с запасом в один экран и при сдвиге карты только переносятся. Перестройка — когда окно вышло
  // за запас, сменился уровень или данные.

  function cacheScale(v) {
    return Math.pow(2, v.z - cache.z);
  }

  function cacheValid(v) {
    if (!cache) return false;
    const s = cacheScale(v);
    if (s < 0.5 || s > 2) return false;
    const lx0 = v.tlx / s - cache.ox;
    const ly0 = v.tly / s - cache.oy;
    return lx0 >= cache.x0 && ly0 >= cache.y0 &&
      lx0 + width / s <= cache.x1 && ly0 + height / s <= cache.y1;
  }

  function buildCache(v) {
    const margin = Math.max(width, height);
    const c = {
      z: v.z, ox: v.tlx, oy: v.tly,
      x0: -margin, y0: -margin, x1: width + margin, y1: height + margin,
      land: null, shadow: null, terminator: null, orbits: [], footprints: new Map()
    };
    const ws = Geo.worldSize(v.z);
    if (ws <= SMALL_WORLD_PX) {
      c.x0 = Math.min(c.x0, -c.ox - 2);
      c.y0 = Math.min(c.y0, -c.oy - 2);
      c.x1 = Math.max(c.x1, ws - c.ox + 2);
      c.y1 = Math.max(c.y1, ws - c.oy + 2);
    }
    cache = c;
    c.land = buildLand(c);
    buildTerminator(c);
    buildOrbits(c);
    buildFootprints(c);
  }

  /** Суша в координатах контуров: [{ pts: [x0, y0, x1, y1, …], x0, y0, x1, y1 }] — кольца и их рамки */
  function buildLand(c) {
    if (!landRings) return null;
    const ws = Geo.worldSize(c.z);
    const land = [];
    for (let r = 0; r < landRings.length; r++) {
      const ring = landRings[r];
      const bx0 = ring.minX * ws - c.ox, bx1 = ring.maxX * ws - c.ox;
      const by0 = ring.minY * ws - c.oy, by1 = ring.maxY * ws - c.oy;
      if (bx1 < c.x0 || bx0 > c.x1 || by1 < c.y0 || by0 > c.y1) continue;
      if (bx1 - bx0 < 0.4 && by1 - by0 < 0.4) continue; // остров меньше пикселя
      const n = ring.n;
      let pts;
      if (bx0 >= c.x0 && bx1 <= c.x1 && by0 >= c.y0 && by1 <= c.y1) {
        let lx = ring.x[0] * ws - c.ox, ly = ring.y[0] * ws - c.oy;
        pts = [lx, ly];
        for (let i = 1; i < n; i++) {
          const x = ring.x[i] * ws - c.ox, y = ring.y[i] * ws - c.oy;
          if (i < n - 1 && Math.abs(x - lx) < 0.35 && Math.abs(y - ly) < 0.35) continue;
          pts.push(x, y);
          lx = x; ly = y;
        }
      } else {
        // кольцо выходит за запас: обрезать, иначе на глубоких уровнях координаты огромны
        const all = new Array(n * 2);
        for (let i = 0; i < n; i++) {
          all[i * 2] = ring.x[i] * ws - c.ox;
          all[i * 2 + 1] = ring.y[i] * ws - c.oy;
        }
        pts = Geo.clipPolygon(all, c.x0, c.y0, c.x1, c.y1);
        if (pts.length < 6) continue;
      }
      land.push({ pts, x0: bx0, y0: by0, x1: bx1, y1: by1 });
    }
    return land;
  }

  /**
   * Контур суши для одного прямоугольника (в координатах контуров): кольца мимо него пропускаются, а у
   * остальных подряд идущие точки по одну и ту же сторону от него сводятся к первой и последней. Всё, что
   * видно в прямоугольнике, строится по тем же точкам, что и полный контур, — рисунок в нём тот же.
   */
  function cutLand(land, x0, y0, x1, y1) {
    const path = new Path2D();
    for (let r = 0; r < land.length; r++) {
      const ring = land[r];
      if (ring.x1 < x0 || ring.x0 > x1 || ring.y1 < y0 || ring.y0 > y1) continue;
      const pts = ring.pts;
      let side = 0, skipped = -1;    // side — с каких сторон снаружи все точки хвоста; skipped — его последняя точка
      for (let i = 0; i < pts.length; i += 2) {
        const x = pts[i], y = pts[i + 1];
        const out = (x < x0 ? 1 : 0) | (x > x1 ? 2 : 0) | (y < y0 ? 4 : 0) | (y > y1 ? 8 : 0);
        if (i === 0) {
          path.moveTo(x, y);
          side = out;
        } else if (side & out) {
          side &= out;
          skipped = i;
        } else {
          if (skipped > 0) path.lineTo(pts[skipped], pts[skipped + 1]);
          path.lineTo(x, y);
          skipped = -1;
          side = out;
        }
      }
      if (skipped > 0) path.lineTo(pts[skipped], pts[skipped + 1]);
      path.closePath();
    }
    return path;
  }

  /** Проекция d3 в координатах контуров: то же, что плитки (Web Mercator), с обрезкой по запасу */
  function cacheProjection(c, precision) {
    const ws = Geo.worldSize(c.z);
    return d3.geoMercator()
      .scale(ws / (2 * Math.PI))
      .translate([ws / 2 - c.ox, ws / 2 - c.oy])
      .clipExtent([[c.x0, c.y0], [c.x1, c.y1]])
      .precision(precision);
  }

  // На глубоких уровнях d3 дробил бы каждую сторону многоугольника до пикселя ещё до обрезки —
  // тысячи точек; там хватает прямых сторон (precision 0).
  function shapePrecision(c) {
    return c.z > 7 ? 0 : 0.5;
  }

  function buildTerminator(c) {
    c.shadow = null;
    c.terminator = null;
    if (!sunPos || !isScheme()) return;
    const proj = cacheProjection(c, shapePrecision(c));
    let antiLon = sunPos.lon + 180;
    if (antiLon > 180) antiLon -= 360;
    const shadowGeo = d3.geoCircle().center([antiLon, -sunPos.lat]).radius(90).precision(2)();
    const lineGeo = d3.geoCircle().center([sunPos.lon, sunPos.lat]).radius(90).precision(2)();
    c.shadow = new Path2D();
    d3.geoPath(proj, c.shadow)(shadowGeo);
    c.terminator = new Path2D();
    d3.geoPath(proj, c.terminator)({ type: 'LineString', coordinates: lineGeo.coordinates[0] });
  }

  /**
   * Орбита к рисованию: на глубоких уровнях остаются только отрезки рядом с окном (иначе d3
   * дробит всю орбиту), точки ближе полупикселя друг к другу сливаются.
   */
  function prepareOrbitSegments(c, segments) {
    const out = [];
    const cull = c.z > 5;
    for (let s = 0; s < segments.length; s++) {
      const seg = segments[s];
      const n = seg.length;
      if (n < 2) continue;
      let run = null;
      let px = Geo.lonToX(seg[0][0], c.z) - c.ox;
      let py = Geo.latToY(seg[0][1], c.z) - c.oy;
      let lastX = 0, lastY = 0;
      for (let i = 1; i < n; i++) {
        const x = Geo.lonToX(seg[i][0], c.z) - c.ox;
        const y = Geo.latToY(seg[i][1], c.z) - c.oy;
        let near = true;
        if (cull) {
          const pad = 0.25 * (Math.abs(x - px) + Math.abs(y - py)) + 64;
          near = !(Math.max(px, x) + pad < c.x0 || Math.min(px, x) - pad > c.x1 ||
            Math.max(py, y) + pad < c.y0 || Math.min(py, y) - pad > c.y1);
        }
        if (near) {
          if (!run) {
            run = [seg[i - 1]];
            lastX = px; lastY = py;
          }
          if (i === n - 1 || Math.abs(x - lastX) >= 0.5 || Math.abs(y - lastY) >= 0.5) {
            run.push(seg[i]);
            lastX = x; lastY = y;
          }
        } else if (run) {
          if (run.length > 1) out.push(run);
          run = null;
        }
        px = x; py = y;
      }
      if (run && run.length > 1) out.push(run);
    }
    return out;
  }

  function buildOrbits(c) {
    c.orbits = [];
    if (!orbitData.length) return;
    const proj = cacheProjection(c, 0.5);
    orbitData.forEach((item) => {
      const coords = prepareOrbitSegments(c, item.segments);
      if (!coords.length) return;
      const path = new Path2D();
      d3.geoPath(proj, path)({ type: 'MultiLineString', coordinates: coords });
      c.orbits.push({ path, color: item.color });
    });
  }

  function buildFootprints(c) {
    c.footprints = new Map();
    const proj = cacheProjection(c, shapePrecision(c));
    activeSatellites.forEach((sat) => {
      if (!sat.focused || !sat.pos || !(sat.footprintDeg > 0)) return;
      const geo = d3.geoCircle().center([sat.pos.lon, sat.pos.lat]).radius(sat.footprintDeg).precision(1)();
      const fill = new Path2D();
      d3.geoPath(proj, fill)(geo);
      const edge = new Path2D();
      d3.geoPath(proj, edge)({ type: 'LineString', coordinates: geo.coordinates[0] });
      c.footprints.set(sat.noradId, { fill, edge, color: sat.orbitColor });
    });
  }

  /* ====== Слой плиток ====== */

  function resetTileStats() {
    tileStats = { cache: 0, net: 0, ancestor: 0, failed: 0, reasons: {}, lastNetOk: 0, lastNetFail: 0 };
  }

  function decodeBlob(blob) {
    if (typeof createImageBitmap === 'function') return createImageBitmap(blob);
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('decode')); };
      img.src = url;
    });
  }

  /** Рисует плитку в холст. depth > 0 — из плитки-родителя: её четверть (или меньше), растянутая */
  function drawTileImage(el, blob, depth, x, y) {
    return decodeBlob(blob).then((img) => {
      const ctx = el.getContext('2d');
      if (!ctx) throw new Error('canvas');
      const size = Geo.TILE_SIZE;
      if (!depth) {
        ctx.drawImage(img, 0, 0, size, size);
      } else {
        const parts = 1 << depth;
        const sw = img.width / parts, sh = img.height / parts;
        ctx.drawImage(img, (x & (parts - 1)) * sw, (y & (parts - 1)) * sh, sw, sh, 0, 0, size, size);
      }
      if (typeof img.close === 'function') img.close();
    });
  }

  // Плитку-родителя можно искать даром, только когда запросов к поставщику всё равно не будет:
  // сети нет или источник на паузе после отказов — тогда getTile отвечает из кеша или сразу отказом.
  function lookupIsFree(sourceId) {
    const ts = tileSources();
    return (window.navigator && window.navigator.onLine === false) || (ts && ts.isPaused(sourceId));
  }

  function fromAncestor(sourceId, z, x, y, el, signal, reason) {
    const ts = tileSources();
    const src = ts.get(sourceId);
    const minZoom = src && typeof src.minZoom === 'number' ? src.minZoom : 0;
    let depth = 1;
    function step() {
      const az = z - depth;
      if (az < minZoom || depth > ANCESTOR_MAX_DEPTH) return Promise.resolve({ ok: false, reason });
      if (signal.aborted) return Promise.resolve({ ok: false, reason: 'aborted' });
      return ts.getTile(sourceId, az, x >> depth, y >> depth, { signal }).then((res) => {
        if (res.blob) {
          return drawTileImage(el, res.blob, depth, x, y).then(
            () => ({ ok: true, from: 'ancestor', depth, sourceReason: reason }),
            () => ({ ok: false, reason: 'decode' })
          );
        }
        if (res.reason === 'placeholder' || (res.reason === 'network' && lookupIsFree(sourceId))) {
          depth += 1;
          return step();
        }
        return { ok: false, reason: res.reason === 'aborted' ? 'aborted' : reason };
      });
    }
    return step();
  }

  /**
   * Плитка в холст: своя; вместо заглушки поставщика «нет снимка» — растянутый родитель; без сети —
   * родитель из кеша, если он там есть. Не получилось — холст остаётся пустым и скрытым, сквозь
   * него видна рисованная карта.
   */
  function loadTile(sourceId, z, x, y, el, signal) {
    const ts = tileSources();
    return ts.getTile(sourceId, z, x, y, { signal }).then((res) => {
      if (res.blob) {
        return drawTileImage(el, res.blob, 0, x, y).then(
          () => ({ ok: true, from: res.from }),
          () => ({ ok: false, reason: 'decode' })
        );
      }
      if (res.reason === 'placeholder' || (res.reason === 'network' && lookupIsFree(sourceId))) {
        return fromAncestor(sourceId, z, x, y, el, signal, res.reason);
      }
      return { ok: false, reason: res.reason };
    });
  }

  /**
   * Кусок источника для плитки (z, x, y) ЕГО сетки: картинка и прямоугольник в ней, отвечающий плитке.
   * Своя плитка — целиком; вместо заглушки поставщика и без сети — часть растянутого родителя
   * (withAncestor). → { ok, img, sx, sy, sw, sh, from, sourceReason } или { ok: false, reason }.
   */
  function sourcePiece(sourceId, z, x, y, signal, withAncestor) {
    const ts = tileSources();
    const src = ts.get(sourceId);
    const minZoom = src && typeof src.minZoom === 'number' ? src.minZoom : 0;
    let depth = 0;
    let firstReason = null;
    function step() {
      const az = z - depth;
      if (az < minZoom || depth > ANCESTOR_MAX_DEPTH) return Promise.resolve({ ok: false, reason: firstReason || 'beyond' });
      if (signal.aborted) return Promise.resolve({ ok: false, reason: 'aborted' });
      return ts.getTile(sourceId, az, x >> depth, y >> depth, { signal }).then((res) => {
        if (res.blob) {
          return decodeBlob(res.blob).then((img) => {
            const parts = 1 << depth;
            const sw = img.width / parts, sh = img.height / parts;
            return {
              ok: true, img: img, sx: (x & (parts - 1)) * sw, sy: (y & (parts - 1)) * sh, sw: sw, sh: sh,
              from: depth ? 'ancestor' : res.from, sourceReason: firstReason
            };
          }, () => ({ ok: false, reason: 'decode' }));
        }
        if (res.reason === 'aborted') return { ok: false, reason: 'aborted' };
        if (firstReason === null) firstReason = res.reason;
        if (withAncestor && (res.reason === 'placeholder' || (res.reason === 'network' && lookupIsFree(sourceId)))) {
          depth += 1;
          return step();
        }
        return { ok: false, reason: firstReason };
      });
    }
    return step();
  }

  /**
   * Плитка карты из источника с ЭЛЛИПСОИДНОЙ сеткой (Яндекс, grid: 'epsg3395'). Карта стоит в обычной
   * сетке, а у такого источника та же широта лежит в другой строке и даже в другой плитке, поэтому
   * плитка карты собирается полосами из одной-двух его плиток (Geo.ellStrips). Поверх снимка — слой
   * подписей источника (поле labels), если он есть и пришёл; не пришёл — остаётся снимок.
   */
  function loadTileEll(sourceId, z, x, y, el, signal) {
    const ts = tileSources();
    const src = ts.get(sourceId);
    const strips = Geo.ellStrips(z, y, ELL_STRIP_ROWS);
    const rows = [];
    strips.forEach((s) => { if (rows.indexOf(s.ty) === -1) rows.push(s.ty); });
    if (!rows.length) return Promise.resolve({ ok: false, reason: 'beyond' });
    const labelsId = src && typeof src.labels === 'string' && ts.get(src.labels) ? src.labels : null;
    const noPiece = () => ({ ok: false, reason: 'error' });
    const base = Promise.all(rows.map((ty) => sourcePiece(sourceId, z, x, ty, signal, true)));
    const labels = labelsId
      ? Promise.all(rows.map((ty) => sourcePiece(labelsId, z, x, ty, signal, false).then(null, noPiece)))
      : Promise.resolve([]);
    return Promise.all([base, labels]).then((got) => {
      const pieces = got[0], lab = got[1];
      const ctx = el.getContext('2d');
      const bad = pieces.find((p) => !p.ok);
      // Не пришла хотя бы одна из плиток снимка — плитка карты не показывается вовсе (сквозь неё видна
      // рисованная карта), как и у обычных источников: половина плитки с пустой полосой хуже, чем ничего
      const good = bad ? [] : pieces;
      const size = Geo.TILE_SIZE;
      const paint = (list) => {
        strips.forEach((s) => {
          const p = list[rows.indexOf(s.ty)];
          if (!p || !p.ok) return;
          const k = p.sh / size;
          ctx.drawImage(p.img, p.sx, p.sy + s.s0 * k, p.sw, (s.s1 - s.s0) * k, 0, s.r0, size, s.r1 - s.r0);
        });
      };
      if (ctx && good.length) {
        paint(pieces);
        paint(lab);
      }
      pieces.concat(lab).forEach((p) => { if (p && p.ok && typeof p.img.close === 'function') p.img.close(); });
      if (pieces.some((p) => !p.ok && p.reason === 'aborted')) return { ok: false, reason: 'aborted' };
      if (!ctx || !good.length) return { ok: false, reason: (bad && bad.reason) || 'network' };
      const anc = good.find((p) => p.from === 'ancestor');
      return {
        ok: true,
        from: anc ? 'ancestor' : (good.some((p) => p.from === 'net') ? 'net' : 'cache'),
        sourceReason: anc ? anc.sourceReason : null
      };
    });
  }

  function noteTileResult(sourceId, info) {
    if (!tileStats || !currentSource || currentSource.id !== sourceId) return;
    if (info.ok) {
      if (info.from === 'net') { tileStats.net += 1; tileStats.lastNetOk = Date.now(); }
      else if (info.from === 'cache') tileStats.cache += 1;
      else tileStats.ancestor += 1;
      if (info.from === 'ancestor' && info.sourceReason === 'network') tileStats.lastNetFail = Date.now();
    } else if (info.reason !== 'aborted') {
      tileStats.failed += 1;
      tileStats.reasons[info.reason] = (tileStats.reasons[info.reason] || 0) + 1;
      if (info.reason === 'network') tileStats.lastNetFail = Date.now();
    }
    updateNotice();
  }

  let SatTileLayer = null;

  function defineTileLayer() {
    if (SatTileLayer) return;
    SatTileLayer = L.GridLayer.extend({
      initialize: function (sourceId, options) {
        this._scSourceId = sourceId;
        L.setOptions(this, options);
      },

      createTile: function (coords, done) {
        const el = document.createElement('canvas');
        el.width = Geo.TILE_SIZE;
        el.height = Geo.TILE_SIZE;
        const ctrl = new AbortController();
        el._scAbort = ctrl;
        const sourceId = this._scSourceId;
        const src = tileSources().get(sourceId);
        const load = src && src.grid === 'epsg3395' ? loadTileEll : loadTile;
        load(sourceId, coords.z, coords.x, coords.y, el, ctrl.signal).then((info) => {
          noteTileResult(sourceId, info);
          done(info.ok ? null : new Error(info.reason), el);
        }, (err) => {
          noteTileResult(sourceId, { ok: false, reason: 'error' });
          done(err, el);
        });
        return el;
      },

      // Leaflet зовёт это при смене уровня: плитки прежнего уровня, которые ещё не пришли, не нужны
      _abortLoading: function () {
        for (const key in this._tiles) {
          const tile = this._tiles[key];
          if (tile.coords.z !== this._tileZoom && !tile.loaded) {
            if (tile.el._scAbort) tile.el._scAbort.abort();
            L.DomUtil.remove(tile.el);
            delete this._tiles[key];
            this.fire('tileabort', { tile: tile.el, coords: tile.coords });
          }
        }
      }
    });
  }

  function onTileUnload(e) {
    // плитка ушла с экрана: её запрос к поставщику отменяется
    if (e.tile && e.tile._scAbort) e.tile._scAbort.abort();
  }

  /** Поставить источник подложки: «Схема» — без слоя плиток, остальные — слой со своим кешем */
  function applySource(id) {
    const ts = tileSources();
    if (!map) return;
    const src = (ts && (ts.get(id) || ts.get(ts.getSelectedId()))) || null;
    currentSource = src;
    if (tileLayer) {
      // слой снимается при живом обработчике: каждая его плитка отменяет свой запрос к поставщику
      map.removeLayer(tileLayer);
      tileLayer.off('tileunload', onTileUnload);
      tileLayer = null;
    }
    resetTileStats();
    if (src && src.kind !== 'drawn') {
      defineTileLayer();
      tileLayer = new SatTileLayer(src.id, {
        tileSize: Geo.TILE_SIZE,
        minZoom: MIN_ZOOM_FLOOR - 1,
        maxZoom: MAX_ZOOM,
        minNativeZoom: src.minZoom,
        maxNativeZoom: Math.min(src.maxZoom, MAX_ZOOM),
        noWrap: true,
        bounds: worldBounds(),
        keepBuffer: 1,
        className: 'map-view__tiles'
      });
      tileLayer.on('tileunload', onTileUnload);
      tileLayer.addTo(map);
    }
    const attr = document.getElementById('mapAttribution');
    if (attr) {
      attr.textContent = src && src.attribution ? src.attribution : '';
      attr.hidden = !attr.textContent;
    }
    updateNotice();
    cache = null;
    baseView = null;
    render();
  }

  function updateNotice() {
    const el = document.getElementById('mapNotice');
    if (!el) return;
    let text = '';
    if (!isScheme() && tileStats && tileStats.lastNetFail > tileStats.lastNetOk) {
      if (window.navigator && window.navigator.onLine === false) {
        text = 'Нет сети: видны сохранённые снимки, где их нет — схема.';
      } else {
        text = 'Источник «' + currentSource.name + '» не отдаёт снимки: нет связи с ним или он не ' +
          'разрешает загрузку. Видны сохранённые снимки, где их нет — схема.';
      }
    }
    if (el.textContent !== text) el.textContent = text;
    el.hidden = !text;
  }

  function onOnline() {
    if (!map) return;
    if (tileStats) tileStats.lastNetFail = 0;
    updateNotice();
    if (tileLayer) tileLayer.redraw(); // плитки, не пришедшие без сети, запрашиваются заново
  }

  function worldBounds() {
    return L.latLngBounds([-Geo.MAX_LAT, -180], [Geo.MAX_LAT, 180]);
  }

  /* ====== Рисованная карта под плитками ====== */

  function applyCacheTransform(ctx, v) {
    const s = cacheScale(v);
    ctx.transform(s, 0, 0, s, cache.ox * s - v.tlx, cache.oy * s - v.tly);
    return s;
  }

  /**
   * Нарисовать рисованную карту на холсте ctx, левый верхний угол которого стоит в точке (v.tlx, v.tly) мира:
   * окно целиком или только прямоугольник r = [x0, y0, x1, y1] в целых пикселях холста. Прямоугольник
   * рисуется теми же командами, поэтому стыка с соседним рисунком не видно.
   */
  function paintBase(ctx, v, r) {
    ctx.save();
    if (r) {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.beginPath();
      ctx.rect(r[0], r[1], r[2] - r[0], r[3] - r[1]);
      ctx.clip();
    }
    // Холст целиком — по его пикселям: при дробной плотности он на долю пикселя шире окна
    const wx0 = r ? r[0] / dpr : 0, wy0 = r ? r[1] / dpr : 0;
    const wx1 = (r ? r[2] : ctx.canvas.width) / dpr, wy1 = (r ? r[3] : ctx.canvas.height) / dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = COLORS.dayOcean;
    ctx.fillRect(wx0, wy0, wx1 - wx0, wy1 - wy0);

    ctx.save();
    const s = applyCacheTransform(ctx, v);
    const land = cache.land ? cutLand(cache.land,
      (wx0 - LAND_CUT_PAD_PX + v.tlx) / s - cache.ox, (wy0 - LAND_CUT_PAD_PX + v.tly) / s - cache.oy,
      (wx1 + LAND_CUT_PAD_PX + v.tlx) / s - cache.ox, (wy1 + LAND_CUT_PAD_PX + v.tly) / s - cache.oy) : null;
    if (cache.land) {
      ctx.fillStyle = COLORS.dayLand;
      ctx.fill(land, 'evenodd');
      ctx.strokeStyle = COLORS.dayBorder;
      ctx.lineWidth = 1 / s;
      ctx.stroke(land);
    }
    if (cache.shadow) {
      ctx.fillStyle = COLORS.nightOverlay;
      ctx.fill(cache.shadow);
      if (cache.land) {
        ctx.strokeStyle = COLORS.nightBorder;
        ctx.lineWidth = 1 / s;
        ctx.stroke(land);
      }
    }
    if (cache.terminator) {
      ctx.strokeStyle = COLORS.terminatorLine;
      ctx.lineWidth = 1 / s;
      ctx.stroke(cache.terminator);
    }
    ctx.restore();

    if (isScheme() && nightCities.length) {
      ctx.globalAlpha = 0.85;
      for (let i = 0; i < nightCities.length; i++) {
        const city = nightCities[i];
        const x = screenX(city.lon, v), y = screenY(city.lat, v);
        if (x < wx0 - 4 || y < wy0 - 4 || x > wx1 + 4 || y > wy1 + 4) continue;
        const grad = ctx.createRadialGradient(x, y, 0, x, y, 2.5);
        grad.addColorStop(0, 'rgba(255, 222, 107, 1)');
        grad.addColorStop(0.4, 'rgba(255, 222, 107, 0.6)');
        grad.addColorStop(1, 'rgba(255, 222, 107, 0)');
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(x, y, 2.5, 0, 2 * Math.PI);
        ctx.fill();
      }
      ctx.globalAlpha = 1;
    }
    ctx.restore();
  }

  function contextLost(ctx) {
    return typeof ctx.isContextLost === 'function' && ctx.isContextLost();
  }

  function dropPicCanvas() {
    pic = null;
    if (picCanvas) picCanvas.width = picCanvas.height = 0; // память — сразу, не дожидаясь сборки мусора
    picCanvas = null;
    picCtx = null;
  }

  /** Начать картинку для движения: в середине — то, что сейчас на нижнем холсте, запас по краям пуст.
   *  Холст под неё браузер не дал — false: тогда каждый кадр рисуется целиком */
  function startPic() {
    const pad = Math.round(PIC_PAD_PX * dpr);
    const w = baseCanvas.width, h = baseCanvas.height;
    if (picCtx && contextLost(picCtx)) dropPicCanvas();
    if (!picCanvas) {
      picCanvas = document.createElement('canvas');
      // непрозрачная: перенося её на весь холст, браузер не копирует то, что на нём было
      picCtx = picCanvas.getContext('2d', { alpha: false });
    }
    if (!picCtx) return false;
    if (picCanvas.width !== w + 2 * pad || picCanvas.height !== h + 2 * pad) {
      picCanvas.width = w + 2 * pad;
      picCanvas.height = h + 2 * pad;
    }
    picCtx.setTransform(1, 0, 0, 1, 0, 0);
    picCtx.drawImage(baseCanvas, pad, pad);
    pic = { z: baseView.z, px: baseView.px - pad, py: baseView.py - pad, x0: pad, y0: pad, x1: pad + w, y1: pad + h };
    return true;
  }

  function paintPic(x0, y0, x1, y1) {
    paintBase(picCtx, { z: pic.z, tlx: pic.px / dpr, tly: pic.py / dpr }, [x0, y0, x1, y1]);
  }

  /**
   * Сдвиг: окно берётся из картинки, на целое число пикселей холста — без размытия, не дальше полупикселя
   * от места. Окно вышло за нарисованное — картинка дорисовывается с этой стороны до своего края, сразу
   * на весь запас (но не дальше построенных контуров); вышло за саму картинку — она сперва переносится
   * так, чтобы окно снова было в середине.
   */
  function slidePic(px, py) {
    const w = baseCanvas.width, h = baseCanvas.height;
    const pw = picCanvas.width, ph = picCanvas.height;
    let x = px - pic.px, y = py - pic.py;
    const outX = x < 0 || x + w > pw, outY = y < 0 || y + h > ph;
    if (outX || outY) {
      const dx = outX ? Math.round((pw - w) / 2) - x : 0;
      const dy = outY ? Math.round((ph - h) / 2) - y : 0;
      picCtx.setTransform(1, 0, 0, 1, 0, 0);
      picCtx.drawImage(picCanvas, dx, dy);
      pic.px -= dx; pic.py -= dy;
      x += dx; y += dy;
      pic.x0 = Math.max(pic.x0 + dx, 0); pic.x1 = Math.min(pic.x1 + dx, pw);
      pic.y0 = Math.max(pic.y0 + dy, 0); pic.y1 = Math.min(pic.y1 + dy, ph);
      if (pic.x0 >= pic.x1 || pic.y0 >= pic.y1) { // от прежнего ничего не осталось
        paintPic(x, y, x + w, y + h);
        pic.x0 = x; pic.y0 = y; pic.x1 = x + w; pic.y1 = y + h;
      }
    }
    // Край построенных контуров в пикселях картинки; у самого края обрезка оставляет линию — на 2 px раньше
    const k = cacheScale(pic) * dpr;
    const left = Math.min(x, Math.max(0, Math.ceil((cache.ox + cache.x0) * k - pic.px) + 2));
    const top = Math.min(y, Math.max(0, Math.ceil((cache.oy + cache.y0) * k - pic.py) + 2));
    const right = Math.max(x + w, Math.min(pw, Math.floor((cache.ox + cache.x1) * k - pic.px) - 2));
    const bottom = Math.max(y + h, Math.min(ph, Math.floor((cache.oy + cache.y1) * k - pic.py) - 2));
    if (x < pic.x0) { paintPic(left, pic.y0, pic.x0, pic.y1); pic.x0 = left; }
    if (x + w > pic.x1) { paintPic(pic.x1, pic.y0, right, pic.y1); pic.x1 = right; }
    if (y < pic.y0) { paintPic(pic.x0, top, pic.x1, pic.y0); pic.y0 = top; }
    if (y + h > pic.y1) { paintPic(pic.x0, pic.y1, pic.x1, bottom); pic.y1 = bottom; }
    baseCtx.setTransform(1, 0, 0, 1, 0, 0);
    baseCtx.drawImage(picCanvas, x, y, w, h, 0, 0, w, h);
  }

  /** Щипок: картинка растягивается к нынешнему виду; что она не закрыла при отдалении — дорисовывается */
  function stretchPic(v) {
    const w = baseCanvas.width, h = baseCanvas.height;
    const s = Math.pow(2, v.z - pic.z);
    const left = (pic.px + pic.x0) * s - v.tlx * dpr, top = (pic.py + pic.y0) * s - v.tly * dpr;
    const x0 = Math.round(left), y0 = Math.round(top);
    const x1 = Math.round(left + (pic.x1 - pic.x0) * s), y1 = Math.round(top + (pic.y1 - pic.y0) * s);
    const cx0 = Math.max(x0, 0), cy0 = Math.max(y0, 0), cx1 = Math.min(x1, w), cy1 = Math.min(y1, h);
    const covered = cx1 > cx0 && cy1 > cy0 ? (cx1 - cx0) * (cy1 - cy0) / (w * h) : 0;
    if (s > 2 || 1 - covered > BASE_REPAINT_SHARE) {
      paintBase(baseCtx, v, null);
      pic = null; // дальше растягивается уже этот рисунок
      return;
    }
    baseCtx.setTransform(1, 0, 0, 1, 0, 0);
    baseCtx.drawImage(picCanvas, pic.x0, pic.y0, pic.x1 - pic.x0, pic.y1 - pic.y0, x0, y0, x1 - x0, y1 - y0);
    if (cy0 > 0) paintBase(baseCtx, v, [0, 0, w, cy0]);
    if (cy1 < h) paintBase(baseCtx, v, [0, cy1, w, h]);
    if (cx0 > 0) paintBase(baseCtx, v, [0, cy0, cx0, cy1]);
    if (cx1 < w) paintBase(baseCtx, v, [cx1, cy0, w, cy1]);
  }

  /**
   * Кадр нижнего холста. Карта стоит: рисунок уже есть — ничего, устарел — чётко заново. Карта едет:
   * показывается готовая картинка, контуром рисуется только то, чего в ней ещё нет.
   */
  function drawBase(v) {
    if (contextLost(baseCtx)) { // рисовать некуда: рисунок устарел, следующий такт попробует снова
      baseView = null;
      return;
    }
    const px = Math.round(v.tlx * dpr), py = Math.round(v.tly * dpr);
    const drawn = baseView && baseView.z === v.z;
    if (!baseView || !baseMoving) {
      if (drawn && baseView.tlx === v.tlx && baseView.tly === v.tly) return;
      pic = null;
      paintBase(baseCtx, v, null);
    } else if (!drawn || baseView.px !== px || baseView.py !== py) {
      if (!pic && !startPic()) paintBase(baseCtx, v, null);
      else if (pic.z === v.z) slidePic(px, py);
      else stretchPic(v);
    }
    baseView = { z: v.z, tlx: v.tlx, tly: v.tly, px, py };
  }

  /** Карта сдвинулась: пока она едет, рисунок переносится; встала — рисуется заново (settleBase) */
  function noteBaseMotion() {
    baseMoving = true;
    baseMovedAt = performance.now();
    if (!baseSettleTimer) baseSettleTimer = setTimeout(settleBase, BASE_SETTLE_MS);
  }

  /** Движение кончилось: рисунок считается устаревшим, следующий кадр будет чётким */
  function stopBaseMotion() {
    if (baseSettleTimer) { clearTimeout(baseSettleTimer); baseSettleTimer = null; }
    baseMoving = false;
    baseView = null;
    if (sunDue) updateSun();
  }

  function settleBase() {
    baseSettleTimer = null;
    if (!map || !baseMoving || zoomAnimating) return; // после плавной смены уровня чётко нарисует её конец
    const left = baseMovedAt + BASE_SETTLE_MS - performance.now();
    if (left > 1) {
      baseSettleTimer = setTimeout(settleBase, left);
      return;
    }
    stopBaseMotion();
    render();
  }

  /**
   * Браузер потерял содержимое холста (сбой видеокарты, страница долго была скрыта). Рисунок теперь не
   * обновляется сам каждую секунду, поэтому потеря ловится: по событию — и ежесекундный такт рисует заново,
   * как только холст снова принимает команды; без событий — при возврате на страницу, после любого
   * сдвига и раз в минуту.
   */
  function onBaseLost() {
    baseView = null;
  }

  function repaintBase() {
    if (!map) return;
    baseView = null;
    render();
  }

  function onPageVisible() {
    if (document.visibilityState === 'visible') repaintBase();
  }

  /* ====== Холст поверх плиток ====== */

  /**
   * Рисует иконку спутника: корпус, солнечные панели (крылья), параболическая антенна (к Земле), сопло Лаваля (от Земли).
   */
  function drawSatelliteIcon(ctx, x, y, size, fillColor, strokeColor) {
    const s = size / 8;
    ctx.save();
    ctx.translate(x, y);
    ctx.scale(s, s);

    // Корпус (прямоугольник по центру)
    ctx.fillStyle = fillColor;
    ctx.strokeStyle = strokeColor;
    ctx.lineWidth = 0.4;
    ctx.fillRect(-1.2, -0.8, 2.4, 1.6);
    ctx.strokeRect(-1.2, -0.8, 2.4, 1.6);

    // Солнечные панели (крылья)
    ctx.fillRect(-3.5, -1, 1.2, 2);
    ctx.strokeRect(-3.5, -1, 1.2, 2);
    ctx.fillRect(2.3, -1, 1.2, 2);
    ctx.strokeRect(2.3, -1, 1.2, 2);

    // Параболическая антенна (вниз, к Земле)
    ctx.beginPath();
    ctx.moveTo(-1.5, 0.9);
    ctx.quadraticCurveTo(0, 2.2, 1.5, 0.9);
    ctx.lineTo(1.2, 0.8);
    ctx.quadraticCurveTo(0, 2, -1.2, 0.8);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();

    // Сопло Лаваля (вверх, от Земли): сужение к горлу, расширение на срезе)
    ctx.beginPath();
    ctx.moveTo(-0.8, -0.9);
    ctx.lineTo(-0.3, -1.8);
    ctx.lineTo(0, -2.4);
    ctx.lineTo(0.3, -1.8);
    ctx.lineTo(0.8, -0.9);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();

    ctx.restore();
  }

  /**
   * Точки линии к спутнику на экране: [[x, y], …] кусками (кусок рвётся там, где линия уходит
   * далеко за окно или через 180-й меридиан). Первый отрезок — от пользователя строго по азимуту
   * (тому же, что в HUD), дальше — дуга большого круга до подспутниковой точки.
   */
  function lineScreenParts(v) {
    const st = lineState;
    if (!st) return null;
    const ox = screenX(st.obs.lon, v), oy = screenY(st.obs.lat, v);
    const sx = screenX(st.sub.lon, v), sy = screenY(st.sub.lat, v);
    const a = Geo.toUnitVector(st.obs.lat, st.obs.lon);
    const b = Geo.toUnitVector(st.sub.lat, st.sub.lon);
    const groundM = Geo.angleBetween(a, b) * 6371000;
    if (groundM < LINE_LEG_M * 1.2) {
      // спутник почти над головой: азимут теряет смысл, линия — прямо к подспутниковой точке
      return { parts: [[[ox, oy], [sx, sy]]], leg: null, origin: [ox, oy] };
    }
    const off = Geo.azimuthOffsetPx(st.obs.lat, v.z, st.azimuth, LINE_LEG_M);
    const lx = ox + off.dx, ly = oy + off.dy;
    const parts = [];
    let part = [[ox, oy], [lx, ly]];

    const legLat = Geo.yToLat(ly + v.tly, v.z);
    const legLon = Geo.xToLon(lx + v.tlx, v.z);
    const from = Geo.toUnitVector(legLat, legLon);
    const omega = Geo.angleBetween(from, b);
    if (omega > 1e-9) {
      const project = (t) => {
        const ll = Geo.fromUnitVector(Geo.slerp(from, b, omega, t));
        return [screenX(ll.lon, v), screenY(ll.lat, v), ll.lon];
      };
      const flush = () => {
        if (part && part.length > 1) parts.push(part);
        part = null;
      };
      const emit = (p0, p1) => {
        if (!part) part = [[p0[0], p0[1]]];
        part.push([p1[0], p1[1]]);
      };
      const divide = (p0, p1, t0, t1, depth) => {
        const len = Math.abs(p1[0] - p0[0]) + Math.abs(p1[1] - p0[1]);
        const pad = 0.3 * len + 50;
        if (Math.max(p0[0], p1[0]) + pad < 0 || Math.min(p0[0], p1[0]) - pad > width ||
            Math.max(p0[1], p1[1]) + pad < 0 || Math.min(p0[1], p1[1]) - pad > height) {
          flush();
          return;
        }
        const wraps = Math.abs(p1[2] - p0[2]) > 180;
        if (depth >= 16) {
          if (wraps) flush(); else emit(p0, p1);
          return;
        }
        const tm = (t0 + t1) / 2;
        const pm = project(tm);
        const dev = Math.abs(pm[0] - (p0[0] + p1[0]) / 2) + Math.abs(pm[1] - (p0[1] + p1[1]) / 2);
        if (wraps || dev > 0.4) {
          divide(p0, pm, t0, tm, depth + 1);
          divide(pm, p1, tm, t1, depth + 1);
        } else {
          emit(p0, p1);
        }
      };
      const pieces = 32;
      let prev = [lx, ly, legLon];
      for (let i = 1; i <= pieces; i++) {
        const cur = project(i / pieces);
        divide(prev, cur, (i - 1) / pieces, i / pieces, 0);
        prev = cur;
      }
      flush();
    } else if (part.length > 1) {
      parts.push(part);
    }
    return { parts, leg: [lx, ly], origin: [ox, oy] };
  }

  function drawLine(ctx, v, dbg) {
    const data = lineScreenParts(v);
    if (!data) return;
    ctx.save();
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    const trace = () => {
      ctx.beginPath();
      data.parts.forEach((part) => {
        ctx.moveTo(part[0][0], part[0][1]);
        for (let i = 1; i < part.length; i++) ctx.lineTo(part[i][0], part[i][1]);
      });
    };
    trace();
    ctx.strokeStyle = COLORS.lineHalo;
    ctx.lineWidth = 5;
    ctx.stroke();
    trace();
    ctx.strokeStyle = COLORS.line;
    ctx.lineWidth = 2.5;
    ctx.stroke();
    ctx.restore();
    if (dbg) {
      dbg.line = {
        noradId: lineState.noradId,
        azimuth: lineState.azimuth,
        origin: data.origin,
        leg: data.leg,
        parts: data.parts.length,
        points: data.parts.reduce((n, p) => n + p.length, 0)
      };
    }
  }

  function drawRings(ctx, v, ox, oy, dbg) {
    ctx.save();
    ctx.font = '11px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';
    RINGS_M.forEach((meters) => {
      const r = Geo.ringRadiiPx(observerPos.lat, v.z, meters);
      const runs = r.rx >= RING_MIN_PX ? ringRuns(ox, oy, r.rx, r.ry) : [];
      if (dbg) dbg.rings.push({ meters, rx: r.rx, ry: r.ry, drawn: runs.length > 0 });
      if (!runs.length) return;
      ctx.beginPath();
      runs.forEach((run) => {
        ctx.moveTo(run.pts[0], run.pts[1]);
        for (let i = 2; i < run.pts.length; i += 2) ctx.lineTo(run.pts[i], run.pts[i + 1]);
        if (run.closed) ctx.closePath();
      });
      ctx.setLineDash([]);
      ctx.strokeStyle = COLORS.ringHalo;
      ctx.lineWidth = 3;
      ctx.stroke();
      ctx.setLineDash([6, 5]);
      ctx.strokeStyle = COLORS.ring;
      ctx.lineWidth = 1.5;
      ctx.stroke();
      ctx.setLineDash([]);
      // Подпись — над верхней точкой кольца; если она за окном — у середины самой длинной видимой дуги
      const label = meters >= 1000 ? (meters / 1000) + ' км' : meters + ' м';
      let tx = ox, ty = oy - r.ry - 3;
      if (tx < 16 || tx > width - 16 || ty < 14 || ty > height) {
        let longest = runs[0];
        runs.forEach((run) => { if (run.pts.length > longest.pts.length) longest = run; });
        const mid = (longest.pts.length >> 2) << 1;
        tx = Math.max(20, Math.min(width - 20, longest.pts[mid]));
        ty = Math.max(16, Math.min(height - 4, longest.pts[mid + 1] - 4));
      }
      ctx.lineWidth = 3;
      ctx.strokeStyle = 'rgba(0,0,0,0.7)';
      ctx.strokeText(label, tx, ty);
      ctx.fillStyle = '#fff';
      ctx.fillText(label, tx, ty);
    });
    ctx.restore();
  }

  /**
   * Видимые дуги кольца (эллипс вокруг точки ox, oy) ломаными: [{ pts: [x, y, …], closed }].
   * На глубоком уровне кольцо 1 км в разы больше окна — рисуется только то, что в окне или рядом,
   * и считается в двойной точности, а не холстом.
   */
  function ringRuns(ox, oy, rx, ry) {
    const pad = 24;
    const n = Math.max(180, Math.min(8192, Math.ceil(2 * Math.PI * Math.max(rx, ry) / 8)));
    const step = 2 * Math.PI / n;
    // от верхней точки по часовой стрелке
    const px = (i) => ox + rx * Math.sin(i * step);
    const py = (i) => oy - ry * Math.cos(i * step);
    const inside = (i) => {
      const x = px(i), y = py(i);
      return x >= -pad && x <= width + pad && y >= -pad && y <= height + pad;
    };
    let start = -1;
    for (let i = 0; i < n; i++) {
      if (!inside(i)) { start = i; break; }
    }
    if (start < 0) {
      const pts = [];
      for (let i = 0; i < n; i++) pts.push(px(i), py(i));
      return [{ pts, closed: true }];
    }
    const runs = [];
    let pts = null;
    for (let k = 1; k <= n; k++) {
      const i = (start + k) % n;
      if (inside(i)) {
        if (!pts) pts = [px(i - 1), py(i - 1)]; // дуга начинается за краем окна
        pts.push(px(i), py(i));
      } else if (pts) {
        pts.push(px(i), py(i));
        runs.push({ pts, closed: false });
        pts = null;
      }
    }
    return runs;
  }

  function drawOverlay(v, dbg) {
    const ctx = overlayCtx;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    ctx.save();
    const s = applyCacheTransform(ctx, v);
    ctx.lineJoin = 'round';
    cache.orbits.forEach((item) => {
      ctx.strokeStyle = COLORS.orbitHalo;
      ctx.lineWidth = 3.5 / s;
      ctx.stroke(item.path);
      ctx.strokeStyle = item.color.orbit;
      ctx.lineWidth = 1.75 / s;
      ctx.stroke(item.path);
    });
    cache.footprints.forEach((fp) => {
      if (v.z < FOOTPRINT_FILL_MAX_ZOOM) {
        ctx.fillStyle = COLORS.footprint;
        ctx.fill(fp.fill);
      }
      ctx.strokeStyle = (fp.color && fp.color.orbit) || COLORS.orbit;
      ctx.lineWidth = 1 / s;
      ctx.stroke(fp.edge);
    });
    ctx.restore();

    let ox = 0, oy = 0;
    if (observerPos) {
      ox = screenX(observerPos.lon, v);
      oy = screenY(observerPos.lat, v);
      if (dbg) dbg.observer = { x: ox, y: oy, lat: observerPos.lat, lon: observerPos.lon };
      drawRings(ctx, v, ox, oy, dbg);
    }

    drawLine(ctx, v, dbg);

    if (lm) drawLandmark(ctx, v, ox, oy, dbg);

    if (observerPos) {
      ctx.fillStyle = COLORS.observer;
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(ox, oy, 5, 0, 2 * Math.PI);
      ctx.fill();
      ctx.stroke();
    }

    // Значки и подписи: сначала спутники в фокусе; подпись не в фокусе пропускается, если легла бы
    // на уже нарисованную
    const order = activeSatellites.slice().sort((p, q) => (q.focused ? 1 : 0) - (p.focused ? 1 : 0));
    const placed = [];
    ctx.font = '12px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    for (let i = order.length - 1; i >= 0; i--) {
      const sat = order[i];
      if (!sat.pos) continue;
      const x = screenX(sat.pos.lon, v), y = screenY(sat.pos.lat, v);
      sat.sx = x; sat.sy = y;
      if (x < -40 || y < -40 || x > width + 40 || y > height + 40) continue;
      const size = sat.focused ? ICON_FOCUS_PX : ICON_PX;
      drawSatelliteIcon(ctx, x, y, size, (sat.orbitColor && sat.orbitColor.marker) || COLORS.marker, '#fff');
    }
    for (let i = 0; i < order.length; i++) {
      const sat = order[i];
      if (!sat.pos) continue;
      const x = sat.sx, y = sat.sy;
      const info = dbg
        ? { noradId: sat.noradId, x, y, lat: sat.pos.lat, lon: sat.pos.lon, focused: sat.focused, label: '', labelDrawn: false }
        : null;
      if (dbg) dbg.sats.push(info);
      if (x < -40 || y < -40 || x > width + 40 || y > height + 40) continue;
      const text = sat.focused ? sat.label : sat.name;
      if (!text) continue;
      if (info) info.label = text;
      const size = sat.focused ? ICON_FOCUS_PX : ICON_PX;
      const tw = ctx.measureText(text).width;
      // подпись не уходит за край окна, пока значок виден
      const tx = Math.max(tw / 2 + 4, Math.min(width - tw / 2 - 4, x));
      const rect = { x0: tx - tw / 2 - 3, y0: y + size / 2 + 2, x1: tx + tw / 2 + 3, y1: y + size / 2 + 18 };
      if (!sat.focused && placed.some((r) => rect.x0 < r.x1 && rect.x1 > r.x0 && rect.y0 < r.y1 && rect.y1 > r.y0)) {
        continue;
      }
      placed.push(rect);
      ctx.lineWidth = 3;
      ctx.strokeStyle = 'rgba(0,0,0,0.7)';
      ctx.strokeText(text, tx, rect.y0 + 2);
      ctx.fillStyle = '#fff';
      ctx.fillText(text, tx, rect.y0 + 2);
      if (info) info.labelDrawn = true;
    }
  }

  /* ====== Режим ориентира: метка, линия к ней, луч подруливания, кольцо-отсчёт долгого касания ====== */

  function strokeHaloLine(ctx, x0, y0, x1, y1, color, dash) {
    ctx.beginPath();
    ctx.moveTo(x0, y0);
    ctx.lineTo(x1, y1);
    ctx.setLineDash([]);
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.6)';
    ctx.lineWidth = 4.5;
    ctx.stroke();
    ctx.setLineDash(dash || []);
    ctx.strokeStyle = color;
    ctx.lineWidth = 2.5;
    ctx.stroke();
    ctx.setLineDash([]);
  }

  /** Метка ориентира: кольцо с крестом и точкой в центре — центр ставят на основание предмета */
  function drawMark(ctx, x, y, label) {
    ctx.beginPath();
    ctx.arc(x, y, 10, 0, 2 * Math.PI);
    ctx.moveTo(x - 18, y); ctx.lineTo(x - 5, y);
    ctx.moveTo(x + 5, y); ctx.lineTo(x + 18, y);
    ctx.moveTo(x, y - 18); ctx.lineTo(x, y - 5);
    ctx.moveTo(x, y + 5); ctx.lineTo(x, y + 18);
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.65)';
    ctx.lineWidth = 4.5;
    ctx.stroke();
    ctx.strokeStyle = COLORS.landmark;
    ctx.lineWidth = 2.5;
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(x, y, 2, 0, 2 * Math.PI);
    ctx.fillStyle = COLORS.landmark;
    ctx.fill();
    if (label) {
      ctx.font = '600 13px sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'bottom';
      const tw = ctx.measureText(label).width;
      const tx = Math.max(tw / 2 + 4, Math.min(width - tw / 2 - 4, x));
      const ty = y - 22 < 16 ? y + 40 : y - 22;
      ctx.lineJoin = 'round';
      ctx.lineWidth = 3.5;
      ctx.strokeStyle = 'rgba(0, 0, 0, 0.8)';
      ctx.strokeText(label, tx, ty);
      ctx.fillStyle = '#fff';
      ctx.fillText(label, tx, ty);
    }
  }

  function drawLandmark(ctx, v, ox, oy, dbg) {
    const info = dbg ? { mode: lm.mode, mark: null, target: null, ray: null, hold: null } : null;
    ctx.save();
    ctx.lineCap = 'round';
    let mx = null, my = null;
    if (lm.mark) {
      mx = screenX(lm.mark.lon, v);
      my = screenY(lm.mark.lat, v);
      if (info) info.mark = { x: mx, y: my, lat: lm.mark.lat, lon: lm.mark.lon };
    }
    if (observerPos) {
      // от своей точки — к метке или, у ориентира числом, по его азимуту
      let tx = null, ty = null;
      if (lm.mark) {
        tx = mx; ty = my;
      } else if (isFinite(lm.targetAzimuth) && lm.targetAzimuth !== null) {
        const off = Geo.azimuthOffsetPx(observerPos.lat, v.z, lm.targetAzimuth, STEER_MIN_M);
        tx = ox + off.dx; ty = oy + off.dy;
      }
      if (tx !== null) {
        strokeHaloLine(ctx, ox, oy, tx, ty, COLORS.landmark, [9, 7]);
        if (info) info.target = { x0: ox, y0: oy, x1: tx, y1: ty };
      }
      // Луч подруливания: курс оси камеры по датчику + поворот. Строится поворотом вектора «я → метка» в метрах
      // местности на разницу азимутов: при совпадении азимутов луч проходит ровно через метку.
      if (lm.steer && isFinite(lm.steer.azimuth)) {
        const rayAz = lm.steer.azimuth;
        let ex, ey;
        if (lm.mark) {
          const g = Geo.inverseGeodesic(observerPos.lat, observerPos.lon, lm.mark.lat, lm.mark.lon);
          const mpp = Geo.metersPerPixel(observerPos.lat, v.z);
          const d = ((rayAz - (g ? g.azimuth1 : rayAz)) * Math.PI / 180);
          const east = (mx - ox) * mpp.x, north = -(my - oy) * mpp.y;
          const k = g && g.distance > 0 ? Math.max(1.4, STEER_MIN_M / g.distance) : 1;
          const e2 = (east * Math.cos(d) + north * Math.sin(d)) * k;
          const n2 = (north * Math.cos(d) - east * Math.sin(d)) * k;
          ex = ox + e2 / mpp.x; ey = oy - n2 / mpp.y;
        } else {
          const off = Geo.azimuthOffsetPx(observerPos.lat, v.z, rayAz, STEER_MIN_M);
          ex = ox + off.dx; ey = oy + off.dy;
        }
        strokeHaloLine(ctx, ox, oy, ex, ey, COLORS.steer, []);
        if (info) info.ray = { azimuth: rayAz, x0: ox, y0: oy, x1: ex, y1: ey };
      }
    }
    if (lm.mark) drawMark(ctx, mx, my, lm.label || '');
    if (hold) {
      // кольцо-отсчёт вокруг пальца: замкнётся — встанет метка
      const p = Math.min(1, (Date.now() - hold.t0) / HOLD_MS);
      ctx.beginPath();
      ctx.arc(hold.x, hold.y, HOLD_RING_PX, 0, 2 * Math.PI);
      ctx.strokeStyle = 'rgba(0, 0, 0, 0.45)';
      ctx.lineWidth = 6;
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(hold.x, hold.y, HOLD_RING_PX, -Math.PI / 2, -Math.PI / 2 + 2 * Math.PI * p);
      ctx.strokeStyle = COLORS.landmark;
      ctx.lineWidth = 4;
      ctx.stroke();
      if (info) info.hold = { x: hold.x, y: hold.y, progress: p };
    }
    ctx.restore();
    if (dbg) dbg.landmark = info;
  }

  /** Точка указателя в координатах контейнера карты */
  function pointerXY(e) {
    const r = containerEl.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  function cancelHold() {
    if (!hold) return;
    clearTimeout(hold.timer);
    hold = null;
    render();
  }

  /** Палец продержался HOLD_MS: метка — там, где он сейчас; один короткий отклик вибрации */
  function fireHold() {
    if (!hold || !map || !lm) return;
    const h = hold;
    hold = null;
    const ll = map.containerPointToLatLng([h.x, h.y]);
    const lon = ((ll.lng + 540) % 360) - 180;
    lm.mark = { lat: ll.lat, lon: lon };
    if (navigator.vibrate) {
      try { navigator.vibrate(HOLD_VIBRATE_MS); } catch (e) { /* вибрации нет — метка всё равно ставится */ }
    }
    render();
    if (typeof lm.onMark === 'function') lm.onMark({ lat: ll.lat, lon: lon, zoom: map.getZoom() });
  }

  function holdFrame() {
    if (!hold) return;
    render();
    requestAnimationFrame(holdFrame);
  }

  function onHoldDown(e) {
    if (e.isPrimary) pointersDown.clear();   // первый палец: прежние (потерянные) касания не в счёт
    pointersDown.add(e.pointerId);
    if (!lm || lm.mode !== 'pick' || !map) return;
    // второй палец (щипок) или не левая кнопка мыши — не долгое касание
    if (pointersDown.size > 1 || (e.pointerType === 'mouse' && e.button !== 0)) {
      cancelHold();
      return;
    }
    if (hold) clearTimeout(hold.timer);
    const p = pointerXY(e);
    hold = { id: e.pointerId, x0: p.x, y0: p.y, x: p.x, y: p.y, t0: Date.now(), timer: setTimeout(fireHold, HOLD_MS) };
    requestAnimationFrame(holdFrame);
  }

  function onHoldMove(e) {
    if (!hold || e.pointerId !== hold.id) return;
    const p = pointerXY(e);
    hold.x = p.x;
    hold.y = p.y;
    if (Math.hypot(p.x - hold.x0, p.y - hold.y0) > HOLD_MOVE_PX) cancelHold();
  }

  function onHoldEnd(e) {
    pointersDown.delete(e.pointerId);
    if (hold && e.pointerId === hold.id) cancelHold();
  }

  // долгое касание не должно открывать меню браузера
  function onHoldContextMenu(e) {
    if (lm) e.preventDefault();
  }

  /** Вид при входе в режим ориентира: своя точка на «уровне ориентира», а если метка есть — и она в кадре */
  function landmarkEntryView() {
    if (!map) return;
    if (lm.mark && observerPos) {
      wantedView = null;
      const bounds = L.latLngBounds([[observerPos.lat, observerPos.lon], [lm.mark.lat, lm.mark.lon]]);
      // снизу карту закрывает панель ориентира — там поле больше
      jumpView(() => map.fitBounds(bounds, {
        paddingTopLeft: L.point(40, 60),
        paddingBottomRight: L.point(70, Math.min(260, Math.round(height * 0.45))),
        maxZoom: 18,
        animate: false
      }));
      return;
    }
    if (lm.mark) {
      setView(lm.mark.lat, lm.mark.lon, 17);
      return;
    }
    if (observerPos) {
      setView(observerPos.lat, observerPos.lon,
        Geo.landmarkZoom(observerPos.lat, width, height, Math.ceil(map.getMinZoom()), MAX_ZOOM));
      return;
    }
    setView(20, 0, minZoomArg());
  }

  /** Режим ориентира: обновить метку, подпись, луч подруливания (map.js) */
  function setLandmark(patch) {
    if (!lm || !patch) return false;
    Object.keys(patch).forEach((k) => { lm[k] = patch[k]; });
    render();
    return true;
  }

  /** Кадр: при надобности перестроить контуры, нарисовать оба холста */
  function render(dbg) {
    if (!map || !baseCtx || !overlayCtx || width <= 0 || height <= 0) return;
    if (zoomAnimating) return; // на время плавной смены уровня холсты двигает CSS
    const v = viewParams();
    if (!cacheValid(v)) buildCache(v);
    drawBase(v);
    drawOverlay(v, dbg);
  }

  /* ====== Плавная смена уровня ====== */

  function setCanvasTransform(transform, animated) {
    [baseCanvas, overlayCanvas].forEach((cv) => {
      if (!cv) return;
      cv.style.transition = animated ? 'transform ' + ZOOM_ANIM_MS + 'ms cubic-bezier(0,0,0.25,1)' : 'none';
      cv.style.transform = transform;
    });
  }

  function onZoomAnim(e) {
    if (!map || !ZOOM_ANIMATION) return;
    // Leaflet 250 мс плавно растягивает плитки к новому виду; холсты едут тем же преобразованием
    const v = viewParams();
    const s = map.getZoomScale(e.zoom, v.z);
    const half = map.getSize().divideBy(2);
    const target = map.project(e.center, e.zoom).subtract(half);
    zoomAnimating = true;
    setCanvasTransform('translate3d(' + (v.tlx * s - target.x) + 'px,' + (v.tly * s - target.y) + 'px,0) scale(' + s + ')', true);
    if (zoomAnimTimer) clearTimeout(zoomAnimTimer);
    zoomAnimTimer = setTimeout(endZoomAnim, ZOOM_ANIM_MS + 200); // страховка, если zoomend не придёт
  }

  function endZoomAnim() {
    if (zoomAnimTimer) { clearTimeout(zoomAnimTimer); zoomAnimTimer = null; }
    if (!zoomAnimating) return;
    zoomAnimating = false;
    setCanvasTransform('none', false);
    if (cache && cache.z !== viewParams().z) cache = null; // контуры — сразу в точном масштабе
    stopBaseMotion();
    render();
    // Кнопку «ко мне» или «к спутнику» нажали во время смены уровня: теперь её вид можно поставить
    if (wantedView && map) {
      const w = wantedView;
      wantedView = null;
      if (Date.now() <= w.until) jumpView(() => map.setView([w.lat, w.lon], w.zoom, { animate: false }));
    }
  }

  /* ====== События карты ====== */

  // Вид ставится сразу: Leaflet обрамляет это событиями viewprereset и viewreset, а близкий вид того же
  // уровня — просто move и moveend (setView, fitBounds), поэтому свои вызовы идут через jumpView
  function onViewPreReset() { viewJumping = true; }
  function onViewReset() { viewJumping = false; }

  function jumpView(set) {
    viewJumping = true;
    try { set(); } finally { viewJumping = false; }
  }

  function onMove() {
    if (zoomAnimating || viewJumping) return; // кадр нарисует конец смены вида
    noteBaseMotion();
    render();
  }

  function onMoveEnd() {
    if (!map || zoomAnimating) return;
    const v = viewParams();
    if (cache && cache.z !== v.z) { // после жеста — контуры в точном масштабе
      buildCache(v);
      stopBaseMotion();
    }
    if (viewJumping && baseMoving) stopBaseMotion();
    render();
  }

  function onZoomEnd() {
    if (zoomAnimating) endZoomAnim();
    else onMoveEnd();
  }

  function onMapClick(e) {
    if (!map || !activeSatellites.length) return;
    const v = viewParams();
    const p = e.containerPoint;
    let clickedSatId = null;
    let best = HIT_PX;
    for (const sat of activeSatellites) {
      if (!sat.pos) continue;
      const dist = Math.hypot(p.x - screenX(sat.pos.lon, v), p.y - screenY(sat.pos.lat, v));
      if (dist < best) {
        best = dist;
        clickedSatId = sat.noradId;
      }
    }

    if (clearFocusTimer) {
      clearTimeout(clearFocusTimer);
      clearFocusTimer = null;
    }
    if (clickedSatId) {
      if (focusedNoradIds.has(clickedSatId)) focusedNoradIds.delete(clickedSatId);
      else focusedNoradIds.add(clickedSatId);
    } else {
      if (!focusedNoradIds.size) return;
      // Значки всех спутников в фокусе за экраном (глубокое приближение у пользователя): касание карты
      // фокус не снимает — иначе линия к спутнику пропадала бы от случайного касания (решение владельца
      // 11.12.2026). Снять фокус — кнопкой «к спутнику» и касанием мимо значка.
      const pad = ICON_FOCUS_PX / 2;
      const iconInView = activeSatellites.some((sat) => {
        if (!sat.focused || !sat.pos) return false;
        const x = screenX(sat.pos.lon, v), y = screenY(sat.pos.lat, v);
        return x >= -pad && y >= -pad && x <= width + pad && y <= height + pad;
      });
      if (!iconInView) return;
      // Первый щелчок двойного (приближение) фокус не снимает: линия и частоты остаются
      const gen = generation;
      clearFocusTimer = setTimeout(() => {
        clearFocusTimer = null;
        if (gen !== generation || !map || !focusedNoradIds.size) return;
        focusedNoradIds.clear();
        dispatchFocusChange();
        fastLoop();
      }, CLICK_CLEAR_MS);
      return;
    }

    dispatchFocusChange();
    fastLoop();
  }

  function onMapDblClick() {
    if (clearFocusTimer) {
      clearTimeout(clearFocusTimer);
      clearFocusTimer = null;
    }
  }

  function onResize() {
    if (!map || !containerEl) return;
    const w = Math.max(containerEl.clientWidth, 1);
    const h = Math.max(containerEl.clientHeight, 1);
    const nextDpr = Math.min(window.devicePixelRatio || 1, 2);
    if (w === width && h === height && nextDpr === dpr) return;
    width = w; height = h; dpr = nextDpr;
    [baseCanvas, overlayCanvas].forEach((cv) => {
      cv.width = Math.round(width * dpr);
      cv.height = Math.round(height * dpr);
      cv.style.width = width + 'px';
      cv.style.height = height + 'px';
    });
    baseView = null; // холст пуст, запас контуров — под прежнее окно
    cache = null;
    map.invalidateSize({ animate: false, pan: false });
    map.setMinZoom(minZoomForSize(width, height));
    stopBaseMotion();
    cache = null;
    render();
  }

  function markInteraction() {
    userInteracted = true;
    wantedView = null; // пользователь сам двигает карту: вид, заданный кнопкой, больше не держим
  }

  /* ====== Циклы ====== */

  /** Медленный цикл (60 с): Солнце — ночная тень, терминатор, огни городов */
  function slowLoop() {
    if (!map) return;
    if (baseMoving) { // полоса у края с новой тенью не сошлась бы с уже нарисованным: обновится, когда карта встанет
      sunDue = true;
      return;
    }
    updateSun();
    baseView = null;
    render();
  }

  function updateSun() {
    sunDue = false;
    sunPos = Geo.sunPosition(new Date());
    const sunPt = [sunPos.lon, sunPos.lat];
    nightCities = MAJOR_CITIES.filter((city) => d3.geoDistance([city.lon, city.lat], sunPt) > Math.PI / 2);
    if (cache) buildTerminator(cache);
  }

  /** Быстрый цикл (1 с): наблюдатель, спутники, зоны покрытия, линия к спутнику */
  function fastLoop() {
    if (!map) return;

    const tle = window.SatContactTle;
    const noradIds = typeof window.getMapNoradIds === 'function' ? window.getMapNoradIds() : [];
    const observer = typeof window.getMapObserver === 'function' ? window.getMapObserver() : null;
    const noradIdsChanged = !noradIdsEqual(noradIds, lastNoradIds);
    const hadObserver = !!observerPos;

    observerPos = observer ? { lat: observer.latitude, lon: observer.longitude } : null;

    if (noradIdsChanged) {
      focusedNoradIds.clear();
      dispatchFocusChange();
      lastNoradIds = noradIds.slice();
      orbitData = [];
      if (cache) buildOrbits(cache);

      if (tle && typeof tle.requestTrajectories === 'function' && noradIds.length > 0) {
        const requestedNoradIds = noradIds.slice();
        const gen = generation;
        tle.requestTrajectories(requestedNoradIds).then((trajectories) => {
          if (gen !== generation || !noradIdsEqual(lastNoradIds, requestedNoradIds)) return;
          orbitData = [];
          (trajectories || []).forEach((segments, i) => {
            if (segments && segments.length > 0) {
              orbitData.push({ segments, color: ORBIT_PALETTE[i % ORBIT_PALETTE.length] });
            }
          });
          if (cache) buildOrbits(cache);
          render();
        });
      }
    }

    activeSatellites = [];
    lineState = null;

    if (tle && noradIds.length) {
      const now = new Date();
      const tleMap = tle.getCache();
      const noradIdToName = typeof window.getMapNoradIdToName === 'function' ? window.getMapNoradIdToName() : {};
      noradIds.forEach((noradId, idx) => {
        const tleData = tleMap ? tleMap.get(noradId) : null;
        const pos = tleData ? tle.computeSubpoint(tleData, now) : null;
        const focused = focusedNoradIds.has(noradId);
        const name = noradIdToName[noradId] || `NORAD ${noradId}`;
        // Подпись в фокусе: долгота по TLE на этот момент, название, возраст набора TLE
        const lonText = pos ? tle.formatLongitude(pos.lon) : '';
        const ageText = tle.formatTleAge(tle.getTleAgeDays(noradId));
        activeSatellites.push({
          noradId: noradId,
          pos: pos,
          focused: focused,
          footprintDeg: focused && pos ? Geo.footprintRadiusDeg(pos.height) : 0,
          name: name,
          label: (lonText ? lonText + ' ' : '') + name + ' · ' + ageText,
          orbitColor: ORBIT_PALETTE[idx % ORBIT_PALETTE.length],
          sx: 0,
          sy: 0
        });
      });

      // Линия — при фокусе ровно на одном спутнике, когда известны координаты пользователя
      if (focusedNoradIds.size === 1 && observer) {
        const sat = activeSatellites.find((s) => s.focused);
        const tleData = sat && tleMap ? tleMap.get(sat.noradId) : null;
        const look = tleData && sat.pos ? tle.computeSatellite(tleData, observer, now) : null;
        if (look && isFinite(look.azimuth)) {
          lineState = {
            noradId: sat.noradId,
            azimuth: look.azimuth,
            elevation: look.elevation,
            obs: { lat: observer.latitude, lon: observer.longitude },
            sub: { lat: sat.pos.lat, lon: sat.pos.lon }
          };
        }
      }
    }

    if (cache) buildFootprints(cache);

    // Координаты пришли уже после входа, а карту ещё не трогали — показать и спутник, и пользователя
    // (в режиме ориентира — своё место на «уровне ориентира»)
    if (!hadObserver && observerPos && !userInteracted && !noradIdsChanged) {
      if (lm) landmarkEntryView();
      else fitEntryView();
    }

    render();
  }

  /* ====== Вид: вход, «ко мне», «к спутнику» ====== */

  /**
   * Поставить вид сразу. Если идёт плавная смена уровня, Leaflet по её концу вернул бы карту к цели
   * перехода — поэтому вид запоминается и ставится (или ставится повторно) в конце перехода.
   */
  function setView(lat, lon, zoom) {
    wantedView = { lat: Geo.clampLat(lat), lon: lon, zoom: zoom, until: Date.now() + VIEW_HOLD_MS };
    if (!zoomAnimating) jumpView(() => map.setView([wantedView.lat, wantedView.lon], zoom, { animate: false }));
  }

  /** При входе в кадре и спутники набора, и пользователь */
  function fitEntryView() {
    if (!map) return;
    const pts = [];
    if (observerPos) pts.push([Geo.clampLat(observerPos.lat), observerPos.lon]);
    activeSatellites.forEach((sat) => {
      if (sat.pos) pts.push([Geo.clampLat(sat.pos.lat), sat.pos.lon]);
    });
    if (!pts.length) {
      setView(20, 0, minZoomArg());
      return;
    }
    if (pts.length === 1) {
      setView(pts[0][0], pts[0][1], Math.max(map.getMinZoom(), 3));
      return;
    }
    // Поля — под кнопки справа, сведения сверху и подпись со шкалой частот снизу; в низком окне они
    // сжимаются, иначе на точки не осталось бы места
    wantedView = null;
    const bounds = L.latLngBounds(pts);
    const padTL = L.point(Math.min(44, Math.round(width * 0.1)), Math.min(56, Math.round(height * 0.18)));
    const padBR = L.point(Math.min(64, Math.round(width * 0.15)), Math.min(96, Math.round(height * 0.22)));
    // То же, что map.fitBounds, но точки, не помещающиеся ни на одном целом уровне, получают
    // наименьший (дробный) уровень — на нём виден весь мир
    const zoom = Math.min(map.getBoundsZoom(bounds, false, padTL.add(padBR)), ENTRY_MAX_ZOOM);
    const mid = map.project(bounds.getSouthWest(), zoom).add(map.project(bounds.getNorthEast(), zoom)).divideBy(2);
    const center = map.unproject(mid.add(padBR.subtract(padTL).divideBy(2)), zoom);
    jumpView(() => map.setView(center, zoom <= map.getMinZoom() ? minZoomArg() : zoom, { animate: false }));
  }

  function goToObserver() {
    if (!map || !observerPos) return false;
    markInteraction();
    setView(observerPos.lat, observerPos.lon,
      Geo.landmarkZoom(observerPos.lat, width, height, Math.ceil(map.getMinZoom()), MAX_ZOOM));
    return true;
  }

  function goToSatellite(noradId) {
    if (!map) return false;
    const id = noradId != null ? String(noradId) : null;
    const sat = activeSatellites.find((s) => s.noradId === id && s.pos) ||
      activeSatellites.find((s) => s.focused && s.pos) ||
      activeSatellites.find((s) => s.pos);
    if (!sat) return false;
    markInteraction();
    // У края карты мира (180-й меридиан, полюс) карта упирается в край: точка остаётся в кадре, но не в центре
    setView(sat.pos.lat, sat.pos.lon,
      Math.max(SAT_VIEW_MIN_ZOOM, Math.min(Math.round(map.getZoom()), SAT_VIEW_MAX_ZOOM)));
    return true;
  }

  function zoomBy(delta) {
    if (!map) return;
    markInteraction();
    const z = map.getZoom();
    map.setZoom(delta > 0 ? Math.floor(z) + 1 : Math.ceil(z) - 1);
  }

  function setSource(id) {
    const ts = tileSources();
    if (!ts || !ts.setSelectedId(id)) return false;
    applySource(id);
    return true;
  }

  /* ====== Инициализация и снятие ====== */

  function makeCanvas(className) {
    const cv = document.createElement('canvas');
    cv.className = className;
    cv.width = Math.round(width * dpr);
    cv.height = Math.round(height * dpr);
    cv.style.width = width + 'px';
    cv.style.height = height + 'px';
    return cv;
  }

  /**
   * Инициализация карты в контейнере
   */
  async function initMapRender(container, opts) {
    if (!container || !window.L || !window.d3 || !Geo) return;
    if (map) destroyMapRender();
    const gen = ++generation;
    // Режим ориентира (карта поверх AR, map.js): метка долгим касанием, луч подруливания
    lm = (opts && opts.landmark) ? Object.assign({ label: '', steer: null }, opts.landmark) : null;
    hold = null;
    pointersDown.clear();

    containerEl = container;
    width = Math.max(container.clientWidth, 1);
    height = Math.max(container.clientHeight, 1);
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    userInteracted = false;

    const minZoom = minZoomForSize(width, height);
    map = L.map(container, {
      zoomControl: false,
      attributionControl: false,
      zoomAnimation: ZOOM_ANIMATION,
      fadeAnimation: true,
      markerZoomAnimation: false,
      inertia: true,
      worldCopyJump: false,
      maxBounds: worldBounds(),
      maxBoundsViscosity: 1,
      minZoom: minZoom,
      maxZoom: MAX_ZOOM,
      zoomSnap: 1,
      zoomDelta: 1,
      bounceAtZoomLimits: false,
      keyboard: false
    });

    baseCanvas = makeCanvas('map-view__layer map-view__layer--base');
    overlayCanvas = makeCanvas('map-view__layer map-view__layer--overlay');
    container.insertBefore(baseCanvas, container.firstChild);
    container.appendChild(overlayCanvas);
    baseCtx = baseCanvas.getContext('2d');
    overlayCtx = overlayCanvas.getContext('2d');
    if (!baseCtx || !overlayCtx) {
      destroyMapRender();
      return;
    }

    map.setView([20, 0], minZoomArg(), { animate: false });
    map.on('viewprereset', onViewPreReset);
    map.on('viewreset', onViewReset);
    map.on('move', onMove);
    map.on('moveend', onMoveEnd);
    map.on('zoomend', onZoomEnd);
    map.on('zoomanim', onZoomAnim);
    map.on('click', onMapClick);
    map.on('dblclick', onMapDblClick);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', updateNotice);
    baseCanvas.addEventListener('contextlost', onBaseLost);
    baseCanvas.addEventListener('contextrestored', repaintBase);
    document.addEventListener('visibilitychange', onPageVisible);
    ['pointerdown', 'touchstart', 'wheel'].forEach((type) => {
      container.addEventListener(type, markInteraction, { passive: true });
    });
    if (lm) {
      container.addEventListener('pointerdown', onHoldDown);
      container.addEventListener('pointermove', onHoldMove);
      container.addEventListener('contextmenu', onHoldContextMenu);
      // палец могут поднять и над другой частью экрана — конец касания ловится на всём окне
      window.addEventListener('pointerup', onHoldEnd);
      window.addEventListener('pointercancel', onHoldEnd);
    }

    const ts = tileSources();
    applySource(ts ? ts.getSelectedId() : null);
    if (ts) {
      // Список источников меняется без выпуска версии: перечитать и, если надо, сменить слой
      ts.load().then(() => {
        if (gen !== generation || !map) return;
        const selected = ts.get(ts.getSelectedId());
        // слой пересоздаётся, только если запись источника и правда другая
        if (JSON.stringify(selected) !== JSON.stringify(currentSource)) applySource(selected ? selected.id : null);
        else currentSource = selected;
        window.dispatchEvent(new CustomEvent('satcontact:map-sources'));
      });
    }

    resizeObserver = new ResizeObserver(() => onResize());
    resizeObserver.observe(container);

    slowLoop();
    fastLoop();
    // Вход с карточки одного спутника: он сразу в фокусе — видны линия к нему и его частоты
    if (lastNoradIds.length === 1) {
      focusedNoradIds.add(lastNoradIds[0]);
      dispatchFocusChange();
      fastLoop();
    }
    if (lm) landmarkEntryView();
    else fitEntryView();
    fastLoopId = setInterval(fastLoop, FAST_LOOP_MS);
    slowLoopId = setInterval(slowLoop, SLOW_LOOP_MS);

    await loadLand();
    if (gen !== generation || !map) return;
    cache = null;
    baseView = null;
    render();
  }

  function destroyMapRender() {
    generation += 1;
    if (fastLoopId) {
      clearInterval(fastLoopId);
      fastLoopId = null;
    }
    if (slowLoopId) {
      clearInterval(slowLoopId);
      slowLoopId = null;
    }
    if (zoomAnimTimer) {
      clearTimeout(zoomAnimTimer);
      zoomAnimTimer = null;
    }
    zoomAnimating = false;
    sunDue = false;
    stopBaseMotion();
    viewJumping = false;
    dropPicCanvas();
    document.removeEventListener('visibilitychange', onPageVisible);
    if (resizeObserver) {
      resizeObserver.disconnect();
      resizeObserver = null;
    }
    if (containerEl) {
      ['pointerdown', 'touchstart', 'wheel'].forEach((type) => {
        containerEl.removeEventListener(type, markInteraction);
      });
      containerEl.removeEventListener('pointerdown', onHoldDown);
      containerEl.removeEventListener('pointermove', onHoldMove);
      containerEl.removeEventListener('contextmenu', onHoldContextMenu);
    }
    window.removeEventListener('pointerup', onHoldEnd);
    window.removeEventListener('pointercancel', onHoldEnd);
    if (hold) { clearTimeout(hold.timer); hold = null; }
    pointersDown.clear();
    lm = null;
    if (clearFocusTimer) {
      clearTimeout(clearFocusTimer);
      clearFocusTimer = null;
    }
    wantedView = null;
    window.removeEventListener('online', onOnline);
    window.removeEventListener('offline', updateNotice);
    if (tileLayer) {
      if (map) map.removeLayer(tileLayer);
      tileLayer.off('tileunload', onTileUnload);
      tileLayer = null;
    }
    if (map) {
      // Плавная смена уровня ещё идёт: Leaflet 1.9.4 завершил бы её по таймеру уже на снятой карте
      // и упал («_leaflet_pos» у undefined) — завершаем её сейчас, пока карта цела
      if (map._animatingZoom && typeof map._onZoomTransitionEnd === 'function') {
        try { map._onZoomTransitionEnd(); } catch (e) { /* карта всё равно снимается */ }
      }
      map.remove();
      map = null;
    }
    [baseCanvas, overlayCanvas].forEach((cv) => {
      if (cv && cv.parentNode) cv.parentNode.removeChild(cv);
    });
    baseCanvas = null; baseCtx = null;
    overlayCanvas = null; overlayCtx = null;
    containerEl = null;
    currentSource = null;
    tileStats = null;
    lastNoradIds = [];
    activeSatellites = [];
    orbitData = [];
    observerPos = null;
    lineState = null;
    sunPos = null;
    nightCities = [];
    cache = null;
    focusedNoradIds.clear();
    const store = window.SatContactTileStore;
    if (store && typeof store.flush === 'function') {
      try { store.flush().then(null, function () {}); } catch (e) { /* кеша нет */ }
    }
    const notice = document.getElementById('mapNotice');
    if (notice) { notice.textContent = ''; notice.hidden = true; }
    const attr = document.getElementById('mapAttribution');
    if (attr) { attr.textContent = ''; attr.hidden = true; }
  }

  /** Снимок состояния для прибора проверки: что и где нарисовано в текущем кадре */
  function debugState() {
    if (!map) return null;
    if (baseMoving) stopBaseMotion(); // в снимке — чёткий рисунок
    const dbg = { observer: null, sats: [], rings: [], line: null, landmark: null };
    render(dbg);
    const v = viewParams();
    const notice = document.getElementById('mapNotice');
    return {
      map: map,
      zoom: v.z,
      topLeft: [v.tlx, v.tly],
      size: [width, height],
      dpr: dpr,
      source: currentSource ? currentSource.id : null,
      scheme: isScheme(),
      hasLand: !!(cache && cache.land),
      hasShadow: !!(cache && cache.shadow),
      hasTerminator: !!(cache && cache.terminator),
      nightCities: isScheme() ? nightCities.length : 0,
      orbits: cache ? cache.orbits.length : 0,
      footprints: cache ? Array.from(cache.footprints.keys()) : [],
      observer: dbg.observer,
      sats: dbg.sats,
      rings: dbg.rings,
      line: dbg.line,
      landmark: dbg.landmark,
      tiles: tileStats ? JSON.parse(JSON.stringify(tileStats)) : null,
      notice: notice && !notice.hidden ? notice.textContent : '',
      zoomAnimating: zoomAnimating,
      userInteracted: userInteracted,
      baseCanvas: baseCanvas,
      overlayCanvas: overlayCanvas
    };
  }

  window.SatContactMapRender = {
    init: initMapRender,
    update: fastLoop,
    destroy: destroyMapRender,
    getFocusedNoradIds: function () {
      return Array.from(focusedNoradIds);
    },
    setSource: setSource,
    getSourceId: function () { return currentSource ? currentSource.id : null; },
    goToObserver: goToObserver,
    goToSatellite: goToSatellite,
    zoomBy: zoomBy,
    debugState: debugState,
    // режим ориентира (карта поверх AR): метка, подпись, луч подруливания; снимок — только для чтения
    setLandmark: setLandmark,
    getLandmark: function () { return lm ? { mode: lm.mode, mark: lm.mark ? Object.assign({}, lm.mark) : null,
      steer: lm.steer ? Object.assign({}, lm.steer) : null, holding: !!hold } : null; },
    isScheme: isScheme
  };
})();
