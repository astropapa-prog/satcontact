/**
 * SatContact — источники подложки карты и загрузчик плиток (tile-sources.js)
 * Список источников — data/map-sources.json (меняется без выпуска версии; тот же список встроен сюда на
 * случай, если файла нет или он испорчен). getTile берёт плитку из своего кеша (tile-store.js) или у
 * поставщика — запросом fetch с CORS, иначе тело плитки скрипту не видно и в кеш его не положить.
 * Что известно о поставщиках — docs/tiles.md («Источники снимков»). Наружу — window.SatContactTileSources.
 */
(function () {
  'use strict';

  var SOURCES_PATH = 'data/map-sources.json';
  var SELECT_KEY = 'satcontact_map_source';
  var DEFAULT_ID = 'scheme';        // «Схема» — рисованная карта, источник по умолчанию
  var DEFAULT_PIN_MAX_ZOOM = 5;
  var ZOOM_CAP = 30;
  var ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
  var KINDS = ['drawn', 'xyz', 'quadkey'];
  // Что из поля requires умеет эта версия кода: epsg3395 — эллипсоидная сетка плиток (Яндекс): поле
  // grid: 'epsg3395' у источника, плитку карты из его плиток собирает map-render.js. Слой подписей такого
  // источника — отдельная служебная запись (service: true, в меню не показывается), её id — в поле labels.
  var FEATURES = ['epsg3395'];
  var FETCH_TIMEOUT_MS = 60000;     // плитка, которая не пришла за минуту, — 'network'
  var PLACEHOLDER_MEMO_MAX = 2000;  // столько адресов заглушек помним до перезагрузки страницы
  var FAILS_TO_PAUSE = 10;          // столько отказов поставщика подряд — пауза запросов к нему…
  var PAUSE_MIN_MS = 15000;         // …на 15 с; каждый отказ после паузы удваивает её…
  var PAUSE_MAX_MS = 120000;        // …до 2 минут; любой ответ поставщика паузу снимает
  var STORE_RECHECK_MS = 30000;

  // Копия data/map-sources.json (совпадение проверяет прибор tools/stage4/tiles-test/urls-test.js).
  var BUILTIN = {
    version: 1,
    pinMaxZoom: 5,
    sources: [
      {
        id: 'scheme',
        name: 'Схема',
        kind: 'drawn',
        attribution: ''
      },
      {
        id: 'google',
        name: 'Google (гибрид)',
        kind: 'xyz',
        url: 'https://mt{s}.google.com/vt/lyrs=y&hl=ru&x={x}&y={y}&z={z}',
        subdomains: ['0', '1', '2', '3'],
        minZoom: 0,
        maxZoom: 19,
        placeholders: [],
        attribution: '© Google',
        hybrid: true
      },
      {
        id: 'bing',
        name: 'Bing (гибрид)',
        kind: 'quadkey',
        url: 'https://ecn.t{s}.tiles.virtualearth.net/tiles/h{q}.jpeg?g=1&mkt=ru-RU',
        subdomains: ['0', '1', '2', '3'],
        minZoom: 1,
        maxZoom: 19,
        placeholders: [
          { size: 1033, type: 'image/png' }
        ],
        attribution: '© Microsoft',
        hybrid: true
      },
      {
        id: 'yandex',
        name: 'Яндекс (гибрид)',
        kind: 'xyz',
        grid: 'epsg3395',
        requires: ['epsg3395'],
        url: 'https://core-sat.maps.yandex.net/tiles?l=sat&x={x}&y={y}&z={z}&lang=ru_RU',
        minZoom: 0,
        maxZoom: 18,
        placeholders: [],
        attribution: '© Яндекс',
        hybrid: true,
        labels: 'yandex-labels'
      },
      {
        id: 'yandex-labels',
        name: 'Яндекс: подписи',
        kind: 'xyz',
        grid: 'epsg3395',
        requires: ['epsg3395'],
        service: true,
        url: 'https://core-renderer-tiles.maps.yandex.net/tiles?l=skl&x={x}&y={y}&z={z}&scale=1&lang=ru_RU',
        minZoom: 0,
        maxZoom: 18,
        placeholders: [],
        attribution: '',
        hybrid: false
      },
      {
        id: 'esri',
        name: 'Esri (снимки)',
        kind: 'xyz',
        url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
        minZoom: 0,
        maxZoom: 19,
        placeholders: [
          { size: 2521, type: 'image/jpeg', sha256: '9eafd300d61393184a4abc1d458564cfd1cd9b6f9c4e9c74687045c0a0e5b858' }
        ],
        attribution: 'Powered by Esri · Source: Esri, Vantor, Earthstar Geographics, and the GIS User Community',
        hybrid: false
      },
      {
        id: 'eox',
        name: 'EOX (снимки 10 м)',
        kind: 'xyz',
        url: 'https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless-2024_3857/default/g/{z}/{y}/{x}.jpg',
        minZoom: 0,
        maxZoom: 13,
        placeholders: [],
        attribution: 'EOxCloudless https://cloudless.eox.at by EOX IT Services GmbH (Contains modified Copernicus Sentinel data 2024)',
        hybrid: false
      }
    ]
  };

  var state = null;                   // {pinMaxZoom, sources: [...], byId: Map}
  var listOrigin = 'builtin';         // 'builtin' | 'file' — откуда взят действующий список
  var loading = null;
  var memSelected = null;             // выбор источника, если localStorage недоступен
  var inflight = new Map();           // ключ плитки → запрос к поставщику, который ещё идёт
  var knownPlaceholders = new Map();  // ключи плиток, на месте которых поставщик отдал заглушку
  var breakers = new Map();           // id источника → {fails, until, pause, setAt}
  var storeOk = null;                 // работает ли свой кеш (null — ещё не знаем)
  var storeCheckedAt = -Infinity;

  function noop() {}

  function isInt(v) {
    return typeof v === 'number' && isFinite(v) && Math.floor(v) === v;
  }

  function deepFreeze(o) {
    if (o && typeof o === 'object' && !Object.isFrozen(o)) {
      Object.freeze(o);
      Object.keys(o).forEach(function (k) { deepFreeze(o[k]); });
    }
    return o;
  }

  function has(str, token) {
    return str.indexOf(token) !== -1;
  }

  /* ====== Список источников ====== */

  function normalizePlaceholders(list) {
    var out = [];
    if (!Array.isArray(list)) return out;
    list.forEach(function (p) {
      if (!p || typeof p !== 'object' || !isInt(p.size) || p.size <= 0) return;
      if (p.type !== undefined) {
        if (typeof p.type !== 'string' || !p.type) return;
        p.type = p.type.toLowerCase();
      }
      if (p.sha256 !== undefined) {
        if (typeof p.sha256 !== 'string' || !/^[0-9a-fA-F]{64}$/.test(p.sha256)) return;
        p.sha256 = p.sha256.toLowerCase();
      }
      out.push(p);
    });
    return out;
  }

  // Запись источника из списка: годная — приведённая копия (незнакомые поля сохраняются), негодная — null.
  function normalizeSource(item) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    var s;
    try { s = JSON.parse(JSON.stringify(item)); } catch (e) { return null; }
    if (typeof s.id !== 'string' || !ID_RE.test(s.id)) return null;
    if (KINDS.indexOf(s.kind) === -1) return null;          // незнакомый вид адреса — пропустить
    if (s.id === DEFAULT_ID && s.kind !== 'drawn') return null;
    if (s.requires !== undefined) {                         // источнику нужно то, чего эта версия не умеет
      if (!Array.isArray(s.requires)) return null;
      for (var i = 0; i < s.requires.length; i++) {
        if (FEATURES.indexOf(s.requires[i]) === -1) return null;
      }
    }
    if (typeof s.name !== 'string' || !s.name) s.name = s.id;
    if (typeof s.attribution !== 'string') s.attribution = '';
    s.hybrid = s.hybrid === true;
    if (s.kind === 'drawn') return deepFreeze(s);

    if (typeof s.url !== 'string' || !/^https?:\/\//i.test(s.url)) return null;
    if (s.kind === 'xyz' && !(has(s.url, '{z}') && has(s.url, '{x}') && has(s.url, '{y}'))) return null;
    if (s.kind === 'quadkey' && !has(s.url, '{q}')) return null;
    if (has(s.url, '{s}')) {
      if (!Array.isArray(s.subdomains) || !s.subdomains.length) return null;
      s.subdomains = s.subdomains.map(function (v) { return String(v); });
    } else if (!Array.isArray(s.subdomains)) {
      s.subdomains = [];
    }
    if (!isInt(s.maxZoom) || s.maxZoom < 0 || s.maxZoom > ZOOM_CAP) return null;
    if (!isInt(s.minZoom) || s.minZoom < 0 || s.minZoom > s.maxZoom) s.minZoom = 0;
    if (s.kind === 'quadkey' && s.minZoom < 1) s.minZoom = 1; // на нулевом уровне quadkey пустой
    if (s.minZoom > s.maxZoom) return null;
    s.placeholders = normalizePlaceholders(s.placeholders);
    return deepFreeze(s);
  }

  // Список целиком: годный — {pinMaxZoom, sources, byId}; без единого источника плиток — null (испорчен).
  function normalizeList(raw) {
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.sources)) return null;
    var sources = [];
    var byId = new Map();
    var withTiles = 0;
    raw.sources.forEach(function (item) {
      var s = normalizeSource(item);
      if (!s || byId.has(s.id)) return;
      byId.set(s.id, s);
      sources.push(s);
      if (s.kind !== 'drawn') withTiles += 1;
    });
    if (!withTiles) return null;
    if (!byId.has(DEFAULT_ID)) {
      var d = normalizeSource(BUILTIN.sources[0]);
      byId.set(d.id, d);
      sources.unshift(d);
    }
    var pin = raw.pinMaxZoom;
    if (!isInt(pin) || pin < 0 || pin > ZOOM_CAP) pin = DEFAULT_PIN_MAX_ZOOM;
    return { pinMaxZoom: pin, sources: sources, byId: byId };
  }

  state = normalizeList(BUILTIN);

  function resolveUrl(path) {
    return typeof window.SatContactResolveUrl === 'function' ? window.SatContactResolveUrl(path) : path;
  }

  // Прочитать data/map-sources.json. Не получилось — остаётся прежний список (в первый раз — встроенный).
  // Promise со списком; не отклоняется.
  function load() {
    if (loading) return loading;
    var p;
    try {
      p = window.fetch(resolveUrl(SOURCES_PATH), { cache: 'no-store' }).then(function (r) {
        if (!r.ok) throw new Error('map-sources: ' + r.status);
        return r.json();
      }).then(function (raw) {
        var st = normalizeList(raw);
        if (!st) throw new Error('map-sources: негодный список');
        state = st;
        listOrigin = 'file';
      });
    } catch (e) {
      p = Promise.reject(e);
    }
    loading = p.then(noop, noop).then(function () {
      loading = null;
      return list();
    });
    return loading;
  }

  function list() {
    return state.sources.slice();
  }

  function get(id) {
    return state.byId.get(id) || null;
  }

  function getSelectedId() {
    var id = null;
    try { id = window.localStorage.getItem(SELECT_KEY); } catch (e) { id = null; }
    if (id === null) id = memSelected;
    return id !== null && state.byId.has(id) && state.byId.get(id).service !== true ? id : DEFAULT_ID;
  }

  // true — источник есть в списке и выбор сохранён.
  function setSelectedId(id) {
    if (typeof id !== 'string' || !state.byId.has(id)) return false;
    if (state.byId.get(id).service === true) return false; // служебная запись (слой подписей) подложкой не выбирается
    memSelected = id;
    try { window.localStorage.setItem(SELECT_KEY, id); } catch (e) { /* выбор живёт до конца сеанса */ }
    return true;
  }

  /* ====== Адрес плитки ====== */

  function inGrid(z, x, y) {
    if (!isInt(z) || !isInt(x) || !isInt(y) || z < 0 || z > ZOOM_CAP) return false;
    var n = Math.pow(2, z);
    return x >= 0 && y >= 0 && x < n && y < n;
  }

  // Quadkey Bing: по одной четверичной цифре на уровень, старший уровень первым.
  function quadkey(z, x, y) {
    var q = '';
    for (var i = z; i > 0; i--) {
      var mask = 1 << (i - 1);
      var digit = 0;
      if (x & mask) digit += 1;
      if (y & mask) digit += 2;
      q += digit;
    }
    return q;
  }

  function fill(url, token, value) {
    return url.split(token).join(String(value));
  }

  // Адрес плитки; source — запись источника или её id. Рисованная карта и плитка вне сетки — null.
  // Глубину источника не проверяет: это делает getTile.
  function tileUrl(source, z, x, y) {
    var s = typeof source === 'string' ? get(source) : source;
    if (!s || typeof s.url !== 'string' || !inGrid(z, x, y)) return null;
    var url = s.url;
    if (has(url, '{s}')) {
      var subs = s.subdomains;
      if (!Array.isArray(subs) || !subs.length) return null;
      url = fill(url, '{s}', subs[(x + y) % subs.length]); // одна плитка — всегда один адрес
    }
    if (has(url, '{q}')) url = fill(url, '{q}', quadkey(z, x, y));
    url = fill(url, '{z}', z);
    url = fill(url, '{x}', x);
    return fill(url, '{y}', y);
  }

  function tileKey(sourceId, z, x, y) {
    return sourceId + '/' + z + '/' + x + '/' + y;
  }

  /* ====== Пауза запросов к поставщику, который отказывает ====== */

  function isPaused(id) {
    var b = breakers.get(id);
    return !!b && b.until > Date.now();
  }

  function noteFail(id, startedAt) {
    var b = breakers.get(id);
    if (!b) { b = { fails: 0, until: 0, pause: 0, setAt: 0 }; breakers.set(id, b); }
    if (startedAt < b.setAt) return; // запрос начат до уже объявленной паузы — тот же залп отказов
    b.fails += 1;
    if (b.fails >= FAILS_TO_PAUSE || b.pause) {
      b.pause = b.pause ? Math.min(b.pause * 2, PAUSE_MAX_MS) : PAUSE_MIN_MS;
      b.setAt = Date.now();
      b.until = b.setAt + b.pause;
      b.fails = 0;
    }
  }

  function noteOk(id) {
    breakers.delete(id);
  }

  // Снять паузы: сеть вернулась или пользователь просит повторить.
  function resetBackoff() {
    breakers.clear();
  }

  /* ====== Плитка ====== */

  function tileStore() {
    return window.SatContactTileStore || null;
  }

  function learnStore() {
    var store = tileStore();
    if (storeOk === true || !store || typeof store.open !== 'function') return;
    var now = Date.now();
    if (now - storeCheckedAt < STORE_RECHECK_MS) return; // кеш не работал — время от времени спрашиваем снова
    storeCheckedAt = now;
    if (storeOk === null) storeOk = true; // пока не знаем — считаем, что работает
    try {
      store.open().then(function (ok) { storeOk = !!ok; }, function () { storeOk = false; });
    } catch (e) { storeOk = false; }
  }

  function aborted() { return { blob: null, reason: 'aborted' }; }
  function net() { return { blob: null, reason: 'network' }; }

  function baseType(type) {
    return String(type || '').split(';')[0].trim().toLowerCase();
  }

  function readBuffer(blob) {
    if (typeof blob.arrayBuffer === 'function') return blob.arrayBuffer();
    return new Promise(function (resolve, reject) {
      var fr = new FileReader();
      fr.onload = function () { resolve(fr.result); };
      fr.onerror = function () { reject(fr.error); };
      fr.readAsArrayBuffer(blob);
    });
  }

  // Сумма SHA-256 тела шестнадцатеричной строкой; нечем посчитать — null.
  function sha256Hex(blob) {
    var subtle = window.crypto && window.crypto.subtle;
    if (!subtle || typeof subtle.digest !== 'function') return Promise.resolve(null);
    return readBuffer(blob).then(function (buf) {
      return subtle.digest('SHA-256', buf);
    }).then(function (digest) {
      var a = new Uint8Array(digest);
      var hex = '';
      for (var i = 0; i < a.length; i++) hex += (a[i] < 16 ? '0' : '') + a[i].toString(16);
      return hex;
    }).then(null, function () { return null; });
  }

  // Заглушка поставщика («нет снимка», код 200): размер и тип тела совпали с признаком из списка,
  // а если у признака есть сумма — то и она.
  function isPlaceholder(s, blob, type) {
    var cands = (s.placeholders || []).filter(function (p) {
      return p.size === blob.size && (!p.type || p.type === type);
    });
    if (!cands.length) return Promise.resolve(false);
    if (cands.some(function (p) { return !p.sha256; })) return Promise.resolve(true);
    return sha256Hex(blob).then(function (hex) {
      if (hex === null) return true; // сумму посчитать нечем — хватает размера и типа
      return cands.some(function (p) { return p.sha256 === hex; });
    });
  }

  function rememberPlaceholder(key) {
    if (knownPlaceholders.size >= PLACEHOLDER_MEMO_MAX) knownPlaceholders.clear();
    knownPlaceholders.set(key, true);
  }

  // Что делать с телом, которое пришло с кодом 200.
  function classify(s, key, z, blob, pinMaxZoom) {
    var type = baseType(blob.type);
    if (!blob.size || type.indexOf('image/') !== 0) return Promise.resolve(net());
    return isPlaceholder(s, blob, type).then(function (yes) {
      if (yes) {
        rememberPlaceholder(key);
        return { blob: null, reason: 'placeholder' };
      }
      var store = tileStore();
      if (store) {
        try { store.put(key, blob, { pinned: z <= pinMaxZoom }).then(noop, noop); } catch (e) { /* без кеша */ }
      }
      return { blob: blob, from: 'net' };
    });
  }

  // Запрос к поставщику. Один на плитку: второй getTile той же плитки ждёт тот же запрос.
  function startFetch(s, key, z, x, y, timeoutMs) {
    var entry = { waiters: 0, settled: false, dropped: false, timedOut: false, ctrl: null, promise: null };
    var ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    var startedAt = Date.now();
    var pinMaxZoom = state.pinMaxZoom;
    var ms = typeof timeoutMs === 'number' && timeoutMs > 0 ? timeoutMs : FETCH_TIMEOUT_MS;
    var timer = setTimeout(function () {
      entry.timedOut = true;
      if (ctrl) ctrl.abort();
    }, ms);
    // Свой кеш работает — HTTP-кеш браузера плитке не нужен (второй копии на диске не будет);
    // своего кеша нет — пусть плитку хранит хотя бы он.
    var init = { mode: 'cors', credentials: 'omit', cache: storeOk === false ? 'default' : 'no-store' };
    if (ctrl) init.signal = ctrl.signal;
    entry.ctrl = ctrl;
    var p;
    try { p = window.fetch(tileUrl(s, z, x, y), init); } catch (e) { p = Promise.reject(e); }
    entry.promise = p.then(function (resp) {
      if (!resp.ok) {
        if (resp.status === 403 || resp.status === 429 || resp.status >= 500) noteFail(s.id, startedAt);
        return net();
      }
      return resp.blob().then(function (blob) {
        noteOk(s.id);
        return classify(s, key, z, blob, pinMaxZoom);
      });
    }).then(null, function () {
      // нет сети, отказ CORS, обрыв, истёк срок — или запрос отменён, потому что плитка уже никому не нужна
      if (entry.dropped && !entry.timedOut) return aborted();
      noteFail(s.id, startedAt);
      return net();
    }).then(function (res) {
      clearTimeout(timer);
      entry.settled = true;
      if (inflight.get(key) === entry) inflight.delete(key);
      return res;
    });
    inflight.set(key, entry);
    return entry;
  }

  function fromNetwork(s, key, z, x, y, signal, timeoutMs) {
    var entry = inflight.get(key) || startFetch(s, key, z, x, y, timeoutMs);
    return new Promise(function (resolve) {
      var done = false;
      entry.waiters += 1;
      function onAbort() {
        if (done) return;
        done = true;
        signal.removeEventListener('abort', onAbort);
        entry.waiters -= 1;
        if (entry.waiters === 0 && !entry.settled) {
          entry.dropped = true;
          if (inflight.get(key) === entry) inflight.delete(key);
          if (entry.ctrl) entry.ctrl.abort();
        }
        resolve(aborted());
      }
      if (signal) signal.addEventListener('abort', onAbort);
      entry.promise.then(function (res) {
        if (done) return;
        done = true;
        if (signal) signal.removeEventListener('abort', onAbort);
        entry.waiters -= 1;
        resolve(res.blob ? { blob: res.blob, from: res.from } : { blob: null, reason: res.reason });
      });
    });
  }

  // Плитка: {blob, from: 'cache' | 'net'} либо {blob: null, reason}:
  //   'beyond' — уровня нет у источника или плитка вне сетки (запроса нет);
  //   'placeholder' — поставщик отдал заглушку «нет снимка» (в кеш не кладётся);
  //   'network' — нет сети, отказ CORS, ошибка сервера, не картинка, пауза после отказов;
  //   'aborted' — вызвавший отменил (opts.signal).
  // Неизвестный источник, «Схема», нецелые z, x, y — отклонённый Promise: это ошибка вызывающего кода.
  function getTile(sourceId, z, x, y, opts) {
    var s = get(sourceId);
    if (!s) {
      return Promise.reject(new Error('SatContactTileSources.getTile: неизвестный источник «' + sourceId + '»'));
    }
    if (s.kind === 'drawn') {
      return Promise.reject(new Error('SatContactTileSources.getTile: у источника «' + s.id + '» нет плиток'));
    }
    if (!isInt(z) || !isInt(x) || !isInt(y)) {
      return Promise.reject(new TypeError('SatContactTileSources.getTile: z, x, y — целые числа'));
    }
    var signal = opts && opts.signal ? opts.signal : null;
    var timeoutMs = opts ? opts.timeoutMs : undefined;
    if (z < s.minZoom || z > s.maxZoom || !inGrid(z, x, y)) return Promise.resolve({ blob: null, reason: 'beyond' });
    if (signal && signal.aborted) return Promise.resolve(aborted());
    var key = tileKey(s.id, z, x, y);
    if (knownPlaceholders.has(key)) return Promise.resolve({ blob: null, reason: 'placeholder' });
    learnStore();
    var store = tileStore();
    var cached;
    try {
      cached = store ? store.get(key).then(null, function () { return null; }) : Promise.resolve(null);
    } catch (e) {
      cached = Promise.resolve(null);
    }
    return cached.then(function (blob) {
      if (signal && signal.aborted) return aborted();
      if (blob) return { blob: blob, from: 'cache' };
      if (inflight.has(key)) return fromNetwork(s, key, z, x, y, signal, timeoutMs);
      if (window.navigator && window.navigator.onLine === false) return net();
      if (isPaused(s.id)) return net();
      return fromNetwork(s, key, z, x, y, signal, timeoutMs);
    });
  }

  if (typeof window.addEventListener === 'function') {
    window.addEventListener('online', resetBackoff);
  }

  window.SatContactTileSources = {
    load: load,
    list: list,
    get: get,
    getSelectedId: getSelectedId,
    setSelectedId: setSelectedId,
    tileUrl: tileUrl,
    getTile: getTile,
    // сверх карточки:
    tileKey: tileKey,
    loadedFrom: function () { return listOrigin; },
    getPinMaxZoom: function () { return state.pinMaxZoom; },
    isPaused: isPaused,
    resetBackoff: resetBackoff
  };
})();
