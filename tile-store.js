/**
 * SatContact — свой кеш плиток карты (tile-store.js)
 * IndexedDB в коде карты, не в service worker. Тело плитки и её учётная запись лежат в разных таблицах:
 * тело (Blob) пишется один раз, а просмотр правит только маленькую запись со временем — так отметка
 * «смотрели» не переписывает картинку. Предел выбирает пользователь; при превышении удаляется давно не
 * смотренное; запись — пачками. Устройство и замеры — docs/tiles.md («Хранилище плиток»).
 * Наружу — window.SatContactTileStore.
 */
(function () {
  'use strict';

  var DB_NAME = 'satcontact-tiles';
  var DB_VERSION = 1;
  var TILES = 'tiles';          // ключ 'источник/z/x/y' → Blob (тело плитки)
  var IDX = 'idx';              // {k, n: счёт плитки, t | tp: время просмотра} — по ней идёт вытеснение
  var META = 'meta';            // {k: 'total', bytes, count, pbytes: счёт закреплённых} — в той же транзакции, что и плитки
  var META_KEY = 'total';
  var LIMIT_KEY = 'satcontact_tile_cache_limit';
  var MB = 1e6;
  var GB = 1e9;
  var LIMITS = Object.freeze([500 * MB, 1 * GB, 2 * GB, 5 * GB]);
  var DEFAULT_LIMIT = 500 * MB;
  var OVERHEAD = 2048;          // надбавка движка на плитку: в счёт идёт тело + 2 КБ (замер 4-02)
  var BATCH_TILES = 50;         // в одной транзакции записи — не больше 50 плиток…
  var BATCH_ENTRIES = 200;      // …и не больше 200 записей вместе с отметками просмотра
  var EVICT_TO = 0.9;           // вытеснение — до 90 % предела…
  var EVICT_EXTRA_MAX = BATCH_TILES; // …но сверх обязательного — не больше одной пачки плиток за транзакцию:
                                // длинная транзакция задерживает чтение, а запас больше пачки дал бы
                                // закреплённым уйти за свою долю дальше, чем на пачку
  var PINNED_SHARE = 0.5;       // закреплённые защищены, пока занимают не больше половины действующего предела
  var SHRINK_CHUNK = 500;       // уменьшение предела: по 500 плиток за транзакцию, чтобы не запирать чтение
  var FLUSH_DELAY_MS = 500;     // очередь пишется, когда набралась пачка или через 0,5 с
  var QUEUE_MAX_BYTES = 48 * MB; // больше в памяти не копим: лишние плитки просто не попадут в кеш
  var OPEN_TIMEOUT_MS = 10000;
  var REOPEN_AFTER_MS = 30000;  // база не открылась — следующая попытка не раньше чем через 30 с
  var MIN_QUOTA_LIMIT = 1 * MB; // после переполнения в предел не влезает и 1 МБ — запись выключается
  var FAILS_TO_OFF = 3;         // столько сбоев записи подряд (не переполнение) — запись выключается…
  var RETRY_WRITES_MS = 60000;  // …на минуту

  // Закреплённая плитка (дальние планы) хранит время в поле tp, обычная — в t; у каждого поля свой индекс.
  // Закреплённые защищены от вытеснения, пока занимают не больше доли PINNED_SHARE действующего предела.
  // Доля — граница защиты, а не потолок: пока место есть, закреплённые могут занимать и больше.
  // Порядок вытеснения, когда занятое выше предела: давно не смотренные закреплённые сверх доли, затем
  // давно не смотренные обычные; закреплённые в пределах доли — последними, если иначе в предел не уложиться.

  var dbPromise = null;      // Promise<IDBDatabase | null>
  var openFail = '';         // '' | 'noidb' | 'error' | 'timeout'
  var quotaLimit = null;     // действующий предел после QuotaExceededError (до конца сеанса)
  var writesOff = '';        // '' | 'quota' | 'error' — запись выключена до конца сеанса
  var writeFails = 0;
  var memLimit = null;       // выбор предела, если localStorage недоступен
  var queue = new Map();     // ключ → {b: Blob | null (только отметка просмотра), p: закреплена, t: время}
  var queuedBodies = 0;      // сколько в очереди записей с телом…
  var queuedBytes = 0;       // …и сколько в них байт
  var writing = null;        // пачка, которая пишется сейчас: get видит её до конца транзакции
  var timer = null;
  var chain = Promise.resolve(); // запись, смена предела и очистка идут строго по очереди
  var flushP = null;         // запись очереди, поставленная в цепочку, но ещё не начатая
  var seq = 0;

  function noop() {}

  function stamp() {
    seq = (seq + 1) % 1000;
    return Date.now() + seq / 1000;
  }

  function isQuotaError(err) {
    return !!err && (err.name === 'QuotaExceededError' || err.name === 'NS_ERROR_DOM_QUOTA_REACHED');
  }

  /* ====== Предел ====== */

  function getLimit() {
    var raw = null;
    try { raw = window.localStorage.getItem(LIMIT_KEY); } catch (e) { raw = null; }
    var v = raw === null ? NaN : Number(raw);
    if (isFinite(v) && v > 0) return v;
    return memLimit !== null ? memLimit : DEFAULT_LIMIT;
  }

  function effectiveLimit() {
    var l = getLimit();
    return quotaLimit !== null ? Math.min(l, quotaLimit) : l;
  }

  /* ====== База ====== */

  function resetDb(db) {
    if (db) { try { db.close(); } catch (e) { /* уже закрыта */ } }
    dbPromise = null;
  }

  function openDb() {
    if (dbPromise) return dbPromise;
    var mine = null;
    var p = new Promise(function (resolve) {
      var settled = false;
      var guardTimer = null;
      function finish(db, fail) {
        if (settled) {
          if (db) { try { db.close(); } catch (e) { /* */ } }
          return;
        }
        settled = true;
        if (guardTimer) clearTimeout(guardTimer);
        openFail = db ? '' : fail;
        mine = db;
        // Не открылась (сбой или не ответила): позже попробовать снова — вдруг это было временно.
        if (!db && fail !== 'noidb') {
          setTimeout(function () { if (dbPromise === p) dbPromise = null; }, REOPEN_AFTER_MS);
        }
        resolve(db);
      }
      var idb = null;
      try { idb = window.indexedDB || null; } catch (e) { idb = null; }
      if (!idb) { finish(null, 'noidb'); return; }
      var req;
      try {
        req = idb.open(DB_NAME, DB_VERSION);
      } catch (e) {
        finish(null, 'error');
        return;
      }
      guardTimer = setTimeout(function () { finish(null, 'timeout'); }, OPEN_TIMEOUT_MS);
      req.onupgradeneeded = function () {
        var db = req.result;
        if (!db.objectStoreNames.contains(TILES)) db.createObjectStore(TILES);
        if (!db.objectStoreNames.contains(IDX)) {
          var s = db.createObjectStore(IDX, { keyPath: 'k' });
          s.createIndex('t', 't');
          s.createIndex('tp', 'tp');
        }
        if (!db.objectStoreNames.contains(META)) db.createObjectStore(META, { keyPath: 'k' });
      };
      req.onsuccess = function () {
        var db = req.result;
        // Другая вкладка меняет версию базы — уступить; следующий вызов откроет заново.
        db.onversionchange = function () {
          try { db.close(); } catch (e) { /* */ }
          if (mine === db && dbPromise === p) dbPromise = null;
        };
        // Браузер закрыл соединение сам (например, пользователь стёр данные сайта).
        db.onclose = function () { if (mine === db && dbPromise === p) dbPromise = null; };
        finish(db, '');
      };
      req.onerror = function (ev) {
        if (ev && ev.preventDefault) ev.preventDefault();
        finish(null, 'error');
      };
    });
    dbPromise = p;
    return p;
  }

  // Одна транзакция. body(tx, out, guard) ставит запросы; итог кладёт в out.value. Promise завершается,
  // когда транзакция записана целиком, и отклоняется, если она отменена (вся, без следов).
  // Соединение закрылось на ходу (InvalidStateError) — одна попытка с новым. Нет базы — null.
  function runTx(stores, mode, body) {
    function attempt(db, retry) {
      return new Promise(function (resolve, reject) {
        var tx;
        try {
          tx = db.transaction(stores, mode);
        } catch (e) {
          if (retry && e && e.name === 'InvalidStateError') {
            resetDb(db);
            resolve(openDb().then(function (db2) { return db2 ? attempt(db2, false) : null; }));
            return;
          }
          reject(e);
          return;
        }
        var failure = null;
        var out = { value: undefined };
        function fail(e) {
          if (!failure) failure = e || new Error('tile-store');
          try { tx.abort(); } catch (e2) { /* уже завершена */ }
        }
        // Обёртка обработчика запроса: исключение внутри не уходит в window.onerror, а отменяет транзакцию.
        function guard(fn) {
          return function () {
            try { fn.apply(this, arguments); } catch (e) { fail(e); }
          };
        }
        // Ошибка запроса не гасится: по умолчанию она отменяет транзакцию целиком — счёт и плитки не расходятся.
        tx.oncomplete = function () { resolve(out.value); };
        tx.onabort = function () { reject(failure || tx.error || new Error('AbortError')); };
        try { body(tx, out, guard); } catch (e) { fail(e); }
      });
    }
    return openDb().then(function (db) { return db ? attempt(db, true) : null; });
  }

  function cleanMeta(m) {
    var bytes = m && isFinite(m.bytes) && m.bytes > 0 ? m.bytes : 0;
    var count = m && isFinite(m.count) && m.count > 0 ? m.count : 0;
    var pbytes = m && isFinite(m.pbytes) && m.pbytes > 0 ? m.pbytes : 0;
    if (!count) bytes = 0;
    if (pbytes > bytes) pbytes = bytes;
    return { k: META_KEY, bytes: bytes, count: count, pbytes: pbytes };
  }

  function readMeta() {
    return runTx(META, 'readonly', function (tx, out, guard) {
      var r = tx.objectStore(META).get(META_KEY);
      r.onsuccess = guard(function () { out.value = cleanMeta(r.result); });
    }).then(function (m) { return m || cleanMeta(null); });
  }

  // Внутри транзакции записи: прочитать счёт. Если в нём нет счёта закреплённых (запись старого вида),
  // он пересчитывается по индексу закреплённых.
  function loadMeta(tx, guard, next) {
    var r = tx.objectStore(META).get(META_KEY);
    r.onsuccess = guard(function () {
      var raw = r.result;
      var m = cleanMeta(raw);
      if (!raw || typeof raw.pbytes === 'number' || !m.count) { next(m); return; }
      var sum = 0;
      var c = tx.objectStore(IDX).index('tp').openCursor();
      c.onsuccess = guard(function () {
        var cur = c.result;
        if (cur) { sum += cur.value.n || 0; cur.continue(); return; }
        m.pbytes = Math.min(sum, m.bytes);
        next(m);
      });
    });
  }

  // Внутри транзакции записи: удалять давно не смотренные.
  //   пока счёт выше limit — обязательно (но не больше hardMax записей за эту транзакцию);
  //   дальше, до target, — не больше softMax записей (длинная транзакция задерживает чтение плиток).
  // Порядок: закреплённые сверх своей доли; обычные; закреплённые в пределах доли — только если обычных
  // не осталось, а счёт всё ещё выше limit.
  function evictInTx(tx, m, limit, target, softMax, hardMax, guard, done) {
    if (m.bytes <= limit) { done(0); return; }
    var tiles = tx.objectStore(TILES);
    var idx = tx.objectStore(IDX);
    var share = Math.floor(limit * PINNED_SHARE);
    var removed = 0;
    function enough() {
      return removed >= hardMax || m.bytes <= target || (m.bytes <= limit && removed >= softMax);
    }
    function pass(indexName, stop, next) {
      var c = idx.index(indexName).openCursor();
      c.onsuccess = guard(function () {
        var cur = c.result;
        if (!cur) { next(true); return; }
        if (stop()) { next(false); return; }
        var v = cur.value;
        var n = v.n || 0;
        m.bytes -= n;
        m.count -= 1;
        if (v.tp !== undefined) m.pbytes -= n;
        removed += 1;
        tiles.delete(v.k);
        cur.delete();
        cur.continue();
      });
    }
    function unpinnedThenRest() {
      if (enough()) { done(removed); return; }
      pass('t', enough, function (noneLeft) {
        if (!noneLeft || m.bytes <= limit) { done(removed); return; }
        pass('tp', enough, function (noPinnedLeft) {
          // Записей не осталось вовсе, а счёт не ноль — счёт разошёлся с базой: поправить.
          if (noPinnedLeft) { m.bytes = 0; m.count = 0; m.pbytes = 0; }
          done(removed);
        });
      });
    }
    if (m.pbytes > share) {
      pass('tp', function () { return enough() || m.pbytes <= share; }, function (noPinnedLeft) {
        if (noPinnedLeft) m.pbytes = 0; // закреплённых нет вовсе — их счёт не может быть больше нуля
        unpinnedThenRest();
      });
    } else {
      unpinnedThenRest();
    }
  }

  // Одна транзакция записи: пачка плиток и отметок просмотра, вытеснение, сумма.
  function writeBatch(batch, limit) {
    var hasBodies = false;
    batch.forEach(function (e) { if (e.b) hasBodies = true; });
    if (!hasBodies) return touchBatch(batch);
    return runTx([TILES, IDX, META], 'readwrite', function (tx, out, guard) {
      var tiles = tx.objectStore(TILES);
      var idx = tx.objectStore(IDX);
      var meta = tx.objectStore(META);
      loadMeta(tx, guard, function (m) {
        var left = batch.size;
        function afterWrites() {
          evictInTx(tx, m, limit, Math.floor(limit * EVICT_TO), EVICT_EXTRA_MAX, Infinity, guard, function () {
            meta.put(cleanMeta(m));
          });
        }
        batch.forEach(function (e, key) {
          var g = idx.get(key);
          g.onsuccess = guard(function () {
            var old = g.result;
            if (e.b) {
              var n = e.b.size + OVERHEAD;
              var rec = { k: key, n: n };
              if (e.p) rec.tp = e.t; else rec.t = e.t;
              tiles.put(e.b, key);
              idx.put(rec);
              m.bytes += n - (old ? old.n || 0 : 0);
              if (!old) m.count += 1;
              if (old && old.tp !== undefined) m.pbytes -= old.n || 0;
              if (e.p) m.pbytes += n;
            } else if (old) {
              if (old.tp !== undefined) old.tp = e.t; else old.t = e.t;
              idx.put(old);
            }
            left -= 1;
            if (left === 0) afterWrites();
          });
        });
      });
    });
  }

  // Только отметки просмотра: правится одна таблица маленьких записей, тела плиток не трогаются
  // и чтение плиток не ждёт.
  function touchBatch(batch) {
    return runTx(IDX, 'readwrite', function (tx, out, guard) {
      var idx = tx.objectStore(IDX);
      batch.forEach(function (e, key) {
        var g = idx.get(key);
        g.onsuccess = guard(function () {
          var old = g.result;
          if (!old) return;
          if (old.tp !== undefined) old.tp = e.t; else old.t = e.t;
          idx.put(old);
        });
      });
    });
  }

  // Довести занятое до предела короткими транзакциями (уменьшение предела, переполнение).
  function shrinkTo(limit) {
    function step() {
      return runTx([TILES, IDX, META], 'readwrite', function (tx, out, guard) {
        var meta = tx.objectStore(META);
        loadMeta(tx, guard, function (m) {
          evictInTx(tx, m, limit, limit, 0, SHRINK_CHUNK, guard, function (removed) {
            meta.put(cleanMeta(m));
            out.value = { more: removed > 0 && m.bytes > limit };
          });
        });
      }).then(function (r) { return r && r.more ? step() : null; });
    }
    return step();
  }

  // Переполнение: действующий предел — 90 % того, что уже лежит (и не выше прежнего), до конца сеанса.
  function onQuota() {
    return readMeta().then(function (m) {
      var cap = Math.floor(EVICT_TO * Math.min(m.bytes, effectiveLimit()));
      quotaLimit = quotaLimit === null ? cap : Math.min(quotaLimit, cap);
      if (quotaLimit < MIN_QUOTA_LIMIT) {
        switchWritesOff('quota');
        return null;
      }
      return shrinkTo(quotaLimit);
    }).then(noop, noop);
  }

  function dropQueue() {
    queue = new Map();
    queuedBodies = 0;
    queuedBytes = 0;
  }

  function switchWritesOff(why) {
    writesOff = why;
    dropQueue();
    // Сбой записи мог быть временным: через минуту попробовать снова. Переполнение само не проходит.
    if (why === 'error') {
      setTimeout(function () {
        if (writesOff === 'error') { writesOff = ''; writeFails = 0; }
      }, RETRY_WRITES_MS);
    }
  }

  // Взять из очереди следующую пачку (в порядке постановки), не больше max записей.
  function takeBatch(max) {
    var batch = new Map();
    var bodies = 0;
    var cap = Math.min(max, BATCH_ENTRIES);
    var it = queue.entries();
    for (var step = it.next(); !step.done; step = it.next()) {
      var e = step.value[1];
      if (e.b) {
        if (bodies >= BATCH_TILES) break;
        bodies += 1;
        queuedBodies -= 1;
        queuedBytes -= e.b.size;
      }
      batch.set(step.value[0], e);
      if (batch.size >= cap) break;
    }
    batch.forEach(function (e, key) { queue.delete(key); });
    return batch;
  }

  // Записать первые n записей очереди, пачка за пачкой. Что встало в очередь позже — ждёт своей пачки:
  // иначе при плитках, приходящих по одной, каждая уходила бы отдельной транзакцией.
  function runFlush(n) {
    if (writesOff) { dropQueue(); return Promise.resolve(); }
    if (!queue.size || n <= 0) {
      if (queue.size) schedule();
      return Promise.resolve();
    }
    var batch = takeBatch(n);
    var left = n - batch.size;
    writing = batch;
    return writeBatch(batch, effectiveLimit()).then(function () {
      writing = null;
      writeFails = 0;
    }, function (err) {
      // Пачка потеряна: плитки скачаются снова, когда понадобятся.
      writing = null;
      if (isQuotaError(err)) return onQuota();
      writeFails += 1;
      if (writeFails >= FAILS_TO_OFF) switchWritesOff('error');
      return null;
    }).then(function () { return runFlush(left); });
  }

  function clearTimer() {
    if (timer) { clearTimeout(timer); timer = null; }
  }

  // Записать сейчас всё, что стоит в очереди. Promise завершается, когда это записано (или потеряно при сбое).
  function flush() {
    clearTimer();
    if (flushP) return flushP;
    var p = chain.then(function () {
      flushP = null;
      return runFlush(queue.size);
    }).then(noop, noop);
    flushP = p;
    chain = p;
    return p;
  }

  function schedule() {
    if (queuedBodies >= BATCH_TILES || queue.size >= BATCH_ENTRIES) { flush(); return; }
    if (!timer) timer = setTimeout(function () { timer = null; flush(); }, FLUSH_DELAY_MS);
  }

  function enqueue(key, entry) {
    var old = queue.get(key);
    if (!entry.b && old && old.b) {
      // плитка ещё стоит в очереди, а её уже посмотрели: тело остаётся, время новее
      old.t = entry.t;
      return;
    }
    if (old && old.b) { queuedBodies -= 1; queuedBytes -= old.b.size; }
    if (entry.b) { queuedBodies += 1; queuedBytes += entry.b.size; }
    queue.set(key, entry);
    schedule();
  }

  function touch(key) {
    if (writesOff) return;
    enqueue(key, { b: null, p: false, t: stamp() });
  }

  /* ====== Наружу ====== */

  // Открыть базу заранее; true — свой кеш работает в этом браузере.
  function open() {
    return openDb().then(function (db) { return !!db; });
  }

  // Плитка (Blob) или null; время просмотра обновится со следующей пачкой.
  function get(key) {
    var e = queue.get(key);
    if (!e || !e.b) e = writing ? writing.get(key) : null;
    if (e && e.b) {
      touch(key);
      return Promise.resolve(e.b);
    }
    return runTx(TILES, 'readonly', function (tx, out, guard) {
      var r = tx.objectStore(TILES).get(key);
      r.onsuccess = guard(function () { out.value = r.result || null; });
    }).then(function (b) {
      if (b) touch(key);
      return b || null;
    }, function () { return null; });
  }

  // Поставить плитку в очередь записи. Promise завершается сразу, запись — пачкой.
  function put(key, blob, opts) {
    if (typeof key !== 'string' || !key || !blob || typeof blob.size !== 'number') {
      return Promise.reject(new TypeError('SatContactTileStore.put: нужен ключ и Blob'));
    }
    if (writesOff || openFail === 'noidb') return Promise.resolve();
    if (openFail && dbPromise) return Promise.resolve(); // база не открылась, новая попытка ещё не скоро
    if (queuedBytes + blob.size > QUEUE_MAX_BYTES) return Promise.resolve();
    enqueue(key, { b: blob, p: !!(opts && opts.pinned), t: stamp() });
    return Promise.resolve();
  }

  // {bytes — занятое по своему счёту (тело + 2 КБ на плитку), tiles — число плиток, limit — действующий предел,
  //  pinnedBytes — сколько из занятого приходится на закреплённые (дальние планы)}
  function getUsage() {
    return flush().then(readMeta).then(function (m) {
      return { bytes: m.bytes, tiles: m.count, limit: effectiveLimit(), pinnedBytes: m.pbytes };
    }, function () {
      return { bytes: 0, tiles: 0, limit: effectiveLimit(), pinnedBytes: 0 };
    });
  }

  // Выбрать предел (байт). Уменьшение сразу удаляет лишнее; Promise завершается, когда удалено.
  function setLimit(bytes) {
    if (typeof bytes !== 'number' || !isFinite(bytes) || bytes <= 0) {
      return Promise.reject(new TypeError('SatContactTileStore.setLimit: нужно положительное число байт'));
    }
    var v = Math.floor(bytes) || 1;
    memLimit = v;
    try { window.localStorage.setItem(LIMIT_KEY, String(v)); } catch (e) { /* выбор живёт до конца сеанса */ }
    clearTimer();
    var p = chain.then(function () {
      return runFlush(queue.size);
    }).then(noop, noop).then(function () {
      return shrinkTo(effectiveLimit());
    }).then(noop, noop);
    chain = p;
    return p;
  }

  // Удалить все плитки. Заодно снимает ограничения, поставленные переполнением и сбоями записи.
  function clear() {
    clearTimer();
    dropQueue();
    var p = chain.then(function () {
      return runTx([TILES, IDX, META], 'readwrite', function (tx) {
        tx.objectStore(TILES).clear();
        tx.objectStore(IDX).clear();
        tx.objectStore(META).put(cleanMeta(null));
      });
    }).then(function () {
      quotaLimit = null;
      writesOff = '';
      writeFails = 0;
    }, noop);
    chain = p;
    return p;
  }

  function formatMb(bytes) {
    return String(Math.round(bytes / MB)) + ' МБ';
  }

  // Работает ли свой кеш и защищён ли он от очистки браузером — текст для настроек карты.
  function storageStatus() {
    return openDb().then(function (db) {
      var persistedP = Promise.resolve(false);
      try {
        if (navigator.storage && typeof navigator.storage.persisted === 'function') {
          persistedP = navigator.storage.persisted().then(function (v) { return !!v; }, function () { return false; });
        }
      } catch (e) { persistedP = Promise.resolve(false); }
      return persistedP.then(function (persisted) {
        if (!db) {
          var why = openFail === 'timeout'
            ? 'Хранилище браузера не ответило'
            : 'Этот браузер не даёт сайту хранить плитки (так бывает в приватном окне)';
          return {
            available: false,
            persisted: persisted,
            reason: why + ': свой кеш плиток не работает, карта загружает плитки из сети каждый раз.'
          };
        }
        if (writesOff === 'error') {
          return {
            available: false,
            persisted: persisted,
            reason: 'Браузер не записывает плитки в хранилище: свой кеш сейчас не пополняется, ' +
              'новые плитки карта загружает из сети.'
          };
        }
        var text = persisted
          ? 'Кеш плиток работает и защищён: браузер не удалит его сам при нехватке места.'
          : 'Кеш плиток работает, но не защищён: при нехватке места на устройстве браузер может его удалить.';
        if (writesOff === 'quota') {
          text += ' На устройстве кончилось место: до перезапуска страницы новые плитки в кеш не записываются.';
        } else if (quotaLimit !== null) {
          text += ' На устройстве кончилось место: до перезапуска страницы предел кеша снижен до ' +
            formatMb(effectiveLimit()) + '.';
        }
        return { available: true, persisted: persisted, reason: text };
      });
    });
  }

  // Страница уходит в фон — записать очередь, насколько успеет.
  if (typeof document !== 'undefined' && document.addEventListener) {
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'hidden') flush();
    });
  }
  if (typeof window.addEventListener === 'function') {
    window.addEventListener('pagehide', function () { flush(); });
  }

  window.SatContactTileStore = {
    LIMITS: LIMITS,
    open: open,
    get: get,
    put: put,
    flush: flush,
    getUsage: getUsage,
    getLimit: getLimit,
    setLimit: setLimit,
    clear: clear,
    storageStatus: storageStatus
  };
})();
