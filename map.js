/**
 * SatContact — Модуль 2: Интерактивная карта (map.js)
 * Телеметрия, NORAD-фокус, HUD, кнопки карты и её настройки (источник подложки, кеш снимков).
 * Координаты — из SatContactGps.
 * Режим ориентира (initMap({ landmark })) — карта поверх открытого AR: выбор ориентира для калибровки долгим
 * касанием, азимут числом, подруливание лучом; без спутников. Что годно для калибровки — решает AR (assess).
 */
(function () {
  'use strict';

  const HUD_UPDATE_MS = 1000;
  const USAGE_REFRESH_MS = 2000;
  // Пределы кеша 2 и 5 ГБ видны в списке, но выключены до замера скорости большого кеша на телефоне
  // (решение владельца 11.12.2026). Включить — поставить true.
  const BIG_LIMITS_ENABLED = false;
  const BIG_LIMIT_FROM = 2e9;
  const TELEMETRY_EMPTY_PLACEHOLDER = '—';
  const TELEMETRY_MULTI_AZ_EL_PLACEHOLDER = '---';
  const TELEMETRY_MULTI_DISTANCE_PLACEHOLDER = '----';

  let hudTimerId = null;
  let currentNoradIds = [];
  let initialNoradIds = [];
  let currentNoradIdToName = {};
  let isShowAllMode = false;
  let focusedNoradIds = [];
  let hudTelemetryNoradId = null;
  let lastSingleFocusedNoradId = null;
  let mapFocusListener = null;
  let netBtnFeedbackTimerId = null;
  let manualBtnFeedbackTimerId = null;

  // DOM
  let mapShowAllBtn;
  let mapAzimuth, mapElevation, mapDistance;
  let mapGpsIndicator, mapGpsCoords, mapGpsAge, mapGpsNetBtn;
  let mapManualCoordsInput, mapManualWriteBtn;
  let mapSettings, mapSourceSelect, mapCacheLimit, mapCacheUsage, mapCacheStatus, mapCacheRows;
  let toolsBound = false;
  let usageTimerId = null;
  let mapSession = 0;                // растёт при каждом входе и выходе: запоздавший вход уже закрытой карты не создаёт

  /* ====== Режим ориентира (калибровка AR «по карте») ======
     landmarkMode — параметры от AR через app.js: { mode: 'pick' | 'steer', landmark, assess(candidate), heading(),
     onClose(result) }; null — обычная карта. */
  const LANDMARK_TOUCH_PX = 8;       // палец ставит метку с ошибкой около ±8 px (5–10 px, recomendacia.md, 5.6)
  const LANDMARK_TOUCH_WARN_DEG = 0.3; // ошибка от пальца больше — совет приблизить карту
  const STEER_REFRESH_MS = 100;      // луч подруливания следует за телефоном не чаще
  let landmarkMode = null;
  let landmarkMark = null;           // метка: { lat, lon, zoom, sourceId }
  let steerOffset = 0;               // подруливание: поворот луча, градусы
  let steerTimerId = null;
  let landmarkBound = false;
  let numberError = '';              // поле «азимут числом»: что не так с введённым
  let lmPanel, lmHint, lmInfo, lmPlace, lmWarn, lmSteerRow, lmAccept, lmCancel, lmNumberRow, lmAzInput, lmAzBtn;

  /* ====== Кнопки карты и настройки ====== */

  function tileStore() { return window.SatContactTileStore || null; }
  function tileSources() { return window.SatContactTileSources || null; }

  /** 500 000 000 → «500 МБ», 1 500 000 000 → «1,5 ГБ», 12 340 000 → «12,3 МБ» */
  function formatBytes(bytes) {
    if (!isFinite(bytes) || bytes < 0) return '—';
    const big = bytes >= 1e9;
    const value = bytes / (big ? 1e9 : 1e6);
    const digits = (value >= 100 || Math.abs(value - Math.round(value)) < 0.05) ? 0 : 1;
    return value.toFixed(digits).replace('.', ',') + (big ? ' ГБ' : ' МБ');
  }

  function pluralTiles(n) {
    const d = n % 10, h = n % 100;
    if (d === 1 && h !== 11) return n + ' плитка';
    if (d >= 2 && d <= 4 && (h < 12 || h > 14)) return n + ' плитки';
    return n + ' плиток';
  }

  function fillSourceSelect() {
    const ts = tileSources();
    if (!mapSourceSelect || !ts) return;
    const selected = ts.getSelectedId();
    mapSourceSelect.textContent = '';
    ts.list().forEach((src) => {
      if (src.service === true) return; // служебная запись (слой подписей): подложкой не выбирается
      const opt = document.createElement('option');
      opt.value = src.id;
      opt.textContent = src.name;
      if (src.id === selected) opt.selected = true;
      mapSourceSelect.appendChild(opt);
    });
  }

  function fillLimitSelect() {
    const store = tileStore();
    if (!mapCacheLimit || !store) return;
    const current = store.getLimit();
    const limits = Array.prototype.slice.call(store.LIMITS || []);
    mapCacheLimit.textContent = '';
    if (limits.indexOf(current) === -1) limits.push(current); // сохранённое значение не из списка
    limits.sort((a, b) => a - b);
    limits.forEach((bytes) => {
      const opt = document.createElement('option');
      opt.value = String(bytes);
      const off = !BIG_LIMITS_ENABLED && bytes >= BIG_LIMIT_FROM && bytes !== current;
      opt.textContent = formatBytes(bytes) + (off ? ' — после проверки' : '');
      opt.disabled = off;
      if (bytes === current) opt.selected = true;
      mapCacheLimit.appendChild(opt);
    });
  }

  function refreshCacheInfo() {
    const store = tileStore();
    if (!store || !mapCacheUsage) return;
    store.getUsage().then((u) => {
      if (!mapCacheUsage) return;
      mapCacheUsage.textContent = 'Занято: ' + formatBytes(u.bytes) + ' из ' + formatBytes(u.limit) +
        ' · ' + pluralTiles(u.tiles);
    }, () => {
      if (mapCacheUsage) mapCacheUsage.textContent = 'Занято: —';
    });
    store.storageStatus().then((st) => {
      if (!mapCacheStatus) return;
      mapCacheStatus.textContent = st.reason || '';
      mapCacheStatus.classList.toggle('map-settings__status--warn', !st.available);
    }, () => {});
  }

  function stopUsageTimer() {
    if (usageTimerId) {
      clearInterval(usageTimerId);
      usageTimerId = null;
    }
  }

  function setSettingsOpen(open) {
    if (!mapSettings) return;
    mapSettings.hidden = !open;
    stopUsageTimer();
    if (!open) return;
    fillSourceSelect();
    const hasStore = !!tileStore();
    if (mapCacheRows) mapCacheRows.hidden = !hasStore;
    if (hasStore) {
      fillLimitSelect();
      refreshCacheInfo();
      usageTimerId = setInterval(refreshCacheInfo, USAGE_REFRESH_MS);
    }
  }

  function onSourceChange() {
    if (!mapSourceSelect || !window.SatContactMapRender) return;
    if (!window.SatContactMapRender.setSource(mapSourceSelect.value)) fillSourceSelect();
  }

  function onLimitChange() {
    const store = tileStore();
    if (!mapCacheLimit || !store) return;
    store.setLimit(Number(mapCacheLimit.value)).then(refreshCacheInfo, () => {
      fillLimitSelect();
      refreshCacheInfo();
    });
  }

  function onCacheClear() {
    const store = tileStore();
    if (!store) return;
    if (!window.confirm('Удалить все сохранённые снимки карты с этого устройства?')) return;
    store.clear().then(refreshCacheInfo, refreshCacheInfo);
  }

  function bindMapTools() {
    mapSettings = document.getElementById('mapSettings');
    mapSourceSelect = document.getElementById('mapSourceSelect');
    mapCacheLimit = document.getElementById('mapCacheLimit');
    mapCacheUsage = document.getElementById('mapCacheUsage');
    mapCacheStatus = document.getElementById('mapCacheStatus');
    mapCacheRows = document.getElementById('mapCacheRows');
    if (toolsBound) return;
    toolsBound = true;

    const on = (id, type, handler) => {
      const el = document.getElementById(id);
      if (el) el.addEventListener(type, handler);
    };
    const render = () => window.SatContactMapRender;
    on('mapSettingsBtn', 'click', () => setSettingsOpen(mapSettings ? mapSettings.hidden : false));
    on('mapSettingsClose', 'click', () => setSettingsOpen(false));
    on('mapToObserverBtn', 'click', () => { if (render()) render().goToObserver(); });
    on('mapToSatBtn', 'click', () => { if (render()) render().goToSatellite(resolveTelemetryNoradId()); });
    on('mapZoomInBtn', 'click', () => { if (render()) render().zoomBy(1); });
    on('mapZoomOutBtn', 'click', () => { if (render()) render().zoomBy(-1); });
    on('mapSourceSelect', 'change', onSourceChange);
    on('mapCacheLimit', 'change', onLimitChange);
    on('mapCacheClear', 'click', onCacheClear);
    // Список источников перечитан с сайта — обновить меню, если оно открыто
    window.addEventListener('satcontact:map-sources', () => {
      if (mapSettings && !mapSettings.hidden) fillSourceSelect();
    });
  }

  /* ====== NORAD / Show All / Focus ====== */

  function setMapShowAllButtonState(active) {
    isShowAllMode = !!active;
    if (!mapShowAllBtn) return;
    mapShowAllBtn.classList.toggle('active', isShowAllMode);
    mapShowAllBtn.setAttribute('aria-pressed', String(isShowAllMode));
  }

  function buildNoradNameMap(entries) {
    const map = {};
    (entries || []).forEach((entry) => {
      const name = entry?.cleanName || '';
      (entry?.noradIds || []).forEach((id) => {
        const key = String(id);
        if (!map[key]) map[key] = name || `NORAD ${key}`;
      });
    });
    return map;
  }

  function applyNoradSelection(nextNoradIds, nextNameMap) {
    const uniqueIds = [...new Set((nextNoradIds || []).map((id) => String(id)).filter(Boolean))];
    if (!uniqueIds.length) return;
    currentNoradIds = uniqueIds;
    focusedNoradIds = focusedNoradIds.filter((id) => currentNoradIds.includes(id));
    if (hudTelemetryNoradId && !currentNoradIds.includes(hudTelemetryNoradId)) {
      hudTelemetryNoradId = null;
    }
    if (lastSingleFocusedNoradId && !currentNoradIds.includes(lastSingleFocusedNoradId)) {
      lastSingleFocusedNoradId = null;
    }

    const mergedMap = {};
    uniqueIds.forEach((id) => {
      mergedMap[id] = (nextNameMap && nextNameMap[id]) || currentNoradIdToName[id] || `NORAD ${id}`;
    });
    currentNoradIdToName = mergedMap;

    if (window.SatContactMapRender && typeof window.SatContactMapRender.update === 'function') {
      window.SatContactMapRender.update();
    }
  }

  /* ====== HUD Telemetry helpers ====== */

  function setHudTelemetryPlaceholder(isMultiFocus) {
    if (!mapAzimuth || !mapElevation || !mapDistance) return;
    if (isMultiFocus) {
      mapAzimuth.textContent = TELEMETRY_MULTI_AZ_EL_PLACEHOLDER;
      mapElevation.textContent = TELEMETRY_MULTI_AZ_EL_PLACEHOLDER;
      mapDistance.textContent = TELEMETRY_MULTI_DISTANCE_PLACEHOLDER;
      return;
    }
    mapAzimuth.textContent = TELEMETRY_EMPTY_PLACEHOLDER;
    mapElevation.textContent = TELEMETRY_EMPTY_PLACEHOLDER;
    mapDistance.textContent = TELEMETRY_EMPTY_PLACEHOLDER;
  }

  function getDefaultTelemetryNoradId() {
    if (lastSingleFocusedNoradId && currentNoradIds.includes(lastSingleFocusedNoradId)) {
      return lastSingleFocusedNoradId;
    }
    return currentNoradIds[0] || null;
  }

  function resolveTelemetryNoradId() {
    if (focusedNoradIds.length > 1) return null;
    if (focusedNoradIds.length === 1) return focusedNoradIds[0];
    if (hudTelemetryNoradId && currentNoradIds.includes(hudTelemetryNoradId)) {
      return hudTelemetryNoradId;
    }
    return getDefaultTelemetryNoradId();
  }

  /* ====== Map Focus Telemetry ====== */

  function onMapFocusChange(evt) {
    const nextFocusedIds = Array.isArray(evt?.detail?.focusedIds)
      ? [...new Set(evt.detail.focusedIds.map((id) => String(id)).filter(Boolean))]
      : [];

    focusedNoradIds = nextFocusedIds.filter((id) => currentNoradIds.includes(id));

    if (focusedNoradIds.length === 1) {
      hudTelemetryNoradId = focusedNoradIds[0];
      lastSingleFocusedNoradId = focusedNoradIds[0];
    } else if (focusedNoradIds.length === 0) {
      hudTelemetryNoradId = getDefaultTelemetryNoradId();
    } else {
      hudTelemetryNoradId = null;
    }

    updateHudTelem();
  }

  function bindMapFocusTelemetry() {
    unbindMapFocusTelemetry();
    mapFocusListener = (evt) => onMapFocusChange(evt);
    window.addEventListener('satcontact:map-focus', mapFocusListener);
  }

  function unbindMapFocusTelemetry() {
    if (!mapFocusListener) return;
    window.removeEventListener('satcontact:map-focus', mapFocusListener);
    mapFocusListener = null;
  }

  function bindMapShowAllButton() {
    if (!mapShowAllBtn) return;
    mapShowAllBtn.replaceWith(mapShowAllBtn.cloneNode(true));
    mapShowAllBtn = document.getElementById('mapShowAll');
    if (!mapShowAllBtn) return;

    setMapShowAllButtonState(false);
    mapShowAllBtn.addEventListener('click', () => {
      const nextState = !isShowAllMode;
      setMapShowAllButtonState(nextState);

      if (nextState) {
        const filteredEntries = typeof window.getSatContactFilteredEntries === 'function'
          ? window.getSatContactFilteredEntries()
          : [];
        const idsFromFiltered = [...new Set(filteredEntries.flatMap((entry) => entry?.noradIds || []).map((id) => String(id)).filter(Boolean))];
        if (!idsFromFiltered.length) {
          setMapShowAllButtonState(false);
          return;
        }
        const namesFromFiltered = buildNoradNameMap(filteredEntries);
        applyNoradSelection(idsFromFiltered, namesFromFiltered);
        return;
      }

      const focusedIds = (window.SatContactMapRender && typeof window.SatContactMapRender.getFocusedNoradIds === 'function')
        ? window.SatContactMapRender.getFocusedNoradIds()
        : [];
      if (focusedIds.length > 0) {
        applyNoradSelection(focusedIds, currentNoradIdToName);
      } else {
        applyNoradSelection(initialNoradIds, currentNoradIdToName);
      }
    });
  }

  /* ====== GPS Status Row ====== */

  function formatCacheAge(ageMs) {
    if (!Number.isFinite(ageMs) || ageMs < 60000) return '';
    if (ageMs < 3600000) {
      const m = Math.floor(ageMs / 60000);
      const s = Math.floor((ageMs % 60000) / 1000);
      return '(кеш ' + m + ':' + String(s).padStart(2, '0') + ')';
    }
    if (ageMs < 86400000) return '(кеш ' + Math.floor(ageMs / 3600000) + 'ч)';
    return '(кеш ' + Math.floor(ageMs / 86400000) + 'д)';
  }

  function updateGpsStatusRow() {
    const gps = window.SatContactGps;
    if (!gps) return;

    const coords = gps.getCoords();
    const status = gps.getReceiverStatus();
    const ageMs = gps.getCacheAgeMs();

    if (mapGpsIndicator) {
      if (status === 'fix')          mapGpsIndicator.textContent = '\uD83D\uDFE2 GPS';
      else if (status === 'searching') mapGpsIndicator.textContent = '\uD83D\uDFE1 ПОИСК';
      else if (status === 'denied')  mapGpsIndicator.textContent = '\uD83D\uDD34 ЗАПРЕЩЁН';
      else                           mapGpsIndicator.textContent = '\u26AA ВЫКЛ';
    }

    if (mapGpsCoords) {
      mapGpsCoords.textContent = coords
        ? coords.latitude.toFixed(2) + '\u00B0, ' + coords.longitude.toFixed(2) + '\u00B0'
        : 'НЕТ ДАННЫХ';
    }

    if (mapGpsAge) {
      mapGpsAge.textContent = coords ? formatCacheAge(ageMs) : '';
    }
  }

  /* ====== GPS Controls Binding ====== */

  function onNetworkBtnClick() {
    if (!mapGpsNetBtn || !window.SatContactGps) return;
    const savedText = mapGpsNetBtn.textContent;
    mapGpsNetBtn.textContent = '...';
    mapGpsNetBtn.disabled = true;

    window.SatContactGps.updateFromNetwork().then(function (ok) {
      if (ok) {
        mapGpsNetBtn.textContent = '\u2713';
        if (window.SatContactMapRender && typeof window.SatContactMapRender.update === 'function') {
          window.SatContactMapRender.update();
        }
      } else {
        mapGpsNetBtn.textContent = 'Сеть недоступна';
      }
      if (netBtnFeedbackTimerId) clearTimeout(netBtnFeedbackTimerId);
      netBtnFeedbackTimerId = setTimeout(() => {
        mapGpsNetBtn.textContent = savedText;
        mapGpsNetBtn.disabled = false;
        netBtnFeedbackTimerId = null;
      }, 2000);
    });
  }

  function onManualWriteBtnClick() {
    if (!mapManualCoordsInput || !mapManualWriteBtn || !window.SatContactGps) return;
    const text = mapManualCoordsInput.value.trim();
    const matches = text.match(/-?\d+(?:[.,]\d+)?/g);
    if (!matches || matches.length < 2) {
      showBriefFeedback(mapManualWriteBtn, 'Неверный формат', manualBtnFeedbackTimerId, (tid) => { manualBtnFeedbackTimerId = tid; }, true);
      return;
    }
    const lat = Number(matches[0].replace(',', '.'));
    const lon = Number(matches[1].replace(',', '.'));
    const ok = window.SatContactGps.updateManual(lat, lon);
    if (ok) {
      showBriefFeedback(mapManualWriteBtn, '\u2713', manualBtnFeedbackTimerId, (tid) => { manualBtnFeedbackTimerId = tid; }, false);
      if (window.SatContactMapRender && typeof window.SatContactMapRender.update === 'function') {
        window.SatContactMapRender.update();
      }
    } else {
      showBriefFeedback(mapManualWriteBtn, 'Неверный формат', manualBtnFeedbackTimerId, (tid) => { manualBtnFeedbackTimerId = tid; }, true);
    }
  }

  function showBriefFeedback(btn, text, timerId, setTimerId, isError) {
    if (!btn) return;
    const savedText = btn.textContent;
    btn.textContent = text;
    if (isError) btn.style.color = '#ef9a9a';
    if (timerId) clearTimeout(timerId);
    setTimerId(setTimeout(() => {
      btn.textContent = savedText;
      btn.style.color = '';
      setTimerId(null);
    }, 2000));
  }

  function gpsChangeHandler() {
    updateGpsStatusRow();
    if (window.SatContactMapRender && typeof window.SatContactMapRender.update === 'function') {
      window.SatContactMapRender.update();
    }
    if (landmarkMode) refreshLandmarkPanel();     // место и его точность меняют азимут на метку и предупреждения
  }

  /* ====== HUD Telemetry ====== */

  function updateHudTelem() {
    if (!mapAzimuth || !mapElevation || !mapDistance) return;
    if (!window.SatContactTle) return;

    const isMultiFocus = focusedNoradIds.length > 1;
    const noradId = resolveTelemetryNoradId();
    if (!noradId) {
      setHudTelemetryPlaceholder(isMultiFocus);
      return;
    }

    const tleMap = window.SatContactTle.getCache();
    if (!tleMap) return;

    const tleData = tleMap.get(noradId);
    if (!tleData) {
      setHudTelemetryPlaceholder(isMultiFocus);
      return;
    }

    const observer = window.SatContactGps ? window.SatContactGps.getCoords() : null;
    if (!observer) {
      setHudTelemetryPlaceholder(isMultiFocus);
      return;
    }

    const result = window.SatContactTle.computeSatellite(tleData, observer, new Date());
    if (!result) {
      setHudTelemetryPlaceholder(isMultiFocus);
      return;
    }

    mapAzimuth.textContent = window.SatContactTle.formatAzimuth(result.azimuth);
    mapElevation.textContent = window.SatContactTle.formatElevation(result.elevation);
    mapDistance.textContent = result.distance != null
      ? `${Math.round(result.distance)} км`
      : TELEMETRY_EMPTY_PLACEHOLDER;
  }

  function startHudUpdate() {
    stopHudUpdate();
    updateHudTelem();
    updateGpsStatusRow();
    hudTimerId = setInterval(() => {
      updateHudTelem();
      updateGpsStatusRow();
      if (landmarkMode && landmarkMode.mode === 'pick') refreshLandmarkPanel();
    }, HUD_UPDATE_MS);
  }

  function stopHudUpdate() {
    if (hudTimerId) {
      clearInterval(hudTimerId);
      hudTimerId = null;
    }
  }

  /* ====== Режим ориентира: калибровка AR «по карте» ====== */

  function mapRender() { return window.SatContactMapRender || null; }
  function wrap180(x) { return ((x + 180) % 360 + 360) % 360 - 180; }
  /** 123.44 → «123,4°» */
  function fmtDeg(x) { return (((x % 360) + 360) % 360).toFixed(1).replace('.', ',') + '°'; }
  /** +3 → «+3°», −2.5 → «−2,5°» */
  function fmtSigned(x) {
    const r = Math.round(x * 10) / 10;
    return (r > 0 ? '+' : r < 0 ? '−' : '') + String(Math.abs(r)).replace('.', ',') + '°';
  }

  function bindLandmarkPanel() {
    lmPanel = document.getElementById('mapLandmarkPanel');
    lmHint = document.getElementById('mapLandmarkHint');
    lmInfo = document.getElementById('mapLandmarkInfo');
    lmPlace = document.getElementById('mapLandmarkPlace');
    lmWarn = document.getElementById('mapLandmarkWarn');
    lmSteerRow = document.getElementById('mapLandmarkSteer');
    lmAccept = document.getElementById('mapLandmarkAccept');
    lmCancel = document.getElementById('mapLandmarkCancel');
    lmNumberRow = document.getElementById('mapLandmarkNumber');
    lmAzInput = document.getElementById('mapLandmarkAzInput');
    lmAzBtn = document.getElementById('mapLandmarkAzBtn');
    if (landmarkBound || !lmPanel) return;
    landmarkBound = true;
    if (lmAccept) lmAccept.addEventListener('click', onLandmarkAccept);
    if (lmCancel) lmCancel.addEventListener('click', () => closeLandmark(null));
    if (lmAzBtn) lmAzBtn.addEventListener('click', onLandmarkNumber);
    if (lmAzInput) {
      lmAzInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') onLandmarkNumber(); });
      lmAzInput.addEventListener('input', () => {
        if (!landmarkMode || !numberError) return;
        numberError = '';
        refreshLandmarkPanel();
      });
    }
    if (lmSteerRow) {
      Array.prototype.forEach.call(lmSteerRow.querySelectorAll('[data-steer]'), (btn) => {
        btn.addEventListener('click', () => {
          if (!landmarkMode || landmarkMode.mode !== 'steer') return;
          steerOffset = wrap180(steerOffset + Number(btn.dataset.steer));
          refreshSteer();
        });
      });
    }
  }

  /** Закрыть карту ориентира: result уходит в AR (app.js закрывает карту и возвращает экран AR). */
  function closeLandmark(result) {
    if (!landmarkMode) return;
    const done = landmarkMode.onClose;
    if (typeof done === 'function') done(result || null);
  }

  /** Метка поставлена долгим касанием (map-render.js): запомнить и показать азимут и расстояние. */
  function onLandmarkMark(mark) {
    if (!landmarkMode || landmarkMode.mode !== 'pick') return;
    const r = mapRender();
    landmarkMark = { lat: mark.lat, lon: mark.lon, zoom: mark.zoom, sourceId: r ? r.getSourceId() : null };
    refreshLandmarkPanel();
  }

  function onLandmarkAccept() {
    if (!landmarkMode) return;
    if (landmarkMode.mode === 'steer') {
      if (lmAccept && lmAccept.disabled) return;
      closeLandmark({ kind: 'steer', offset: steerOffset });
      return;
    }
    if (!landmarkMark || (lmAccept && lmAccept.disabled)) return;
    closeLandmark({ kind: 'point', lat: landmarkMark.lat, lon: landmarkMark.lon, sourceId: landmarkMark.sourceId });
  }

  /** Азимут числом: 0…360 от географического севера; запятая или точка. */
  function parseAzimuth(text) {
    const t = String(text || '').trim().replace(',', '.').replace(/°$/, '').trim();
    if (!/^\d+(\.\d+)?$/.test(t)) return null;
    const v = Number(t);
    if (!(v >= 0 && v <= 360)) return null;
    return v === 360 ? 0 : v;
  }

  function onLandmarkNumber() {
    if (!landmarkMode || landmarkMode.mode !== 'pick' || !lmAzInput) return;
    const v = parseAzimuth(lmAzInput.value);
    if (v === null) {
      numberError = 'Азимут — число от 0 до 360 (градусы от севера по часовой стрелке).';
      refreshLandmarkPanel();
      return;
    }
    closeLandmark({ kind: 'azimuth', azimuth: v });
  }

  /** Текст панели ориентира: подсказка, азимут и расстояние до метки, место, предупреждения, «Принять». */
  function refreshLandmarkPanel() {
    if (!landmarkMode || !lmPanel) return;
    const r = mapRender();
    const steer = landmarkMode.mode === 'steer';
    const place = typeof landmarkMode.place === 'function' ? landmarkMode.place() : '';
    const hints = [];
    const warns = [];
    let info = '';
    let canAccept = false;
    if (steer) {
      return refreshSteer();
    }
    hints.push(landmarkMark
      ? 'Другой ориентир — снова палец на 3 секунды.'
      : 'Держите палец на ориентире 3 секунды — встанет метка. Ориентир — вышка, труба, угол дома, лучше дальше 1 км; ' +
        'метку ставьте на основание предмета.');
    if (r && r.isScheme && r.isScheme()) hints.push('На «Схеме» предметов не видно — выберите снимки: ⚙ → «Карта».');
    if (landmarkMark) {
      const a = landmarkMode.assess({ kind: 'point', lat: landmarkMark.lat, lon: landmarkMark.lon });
      info = 'Ориентир: ' + (a.text || 'азимут не посчитать');
      if (a.block) warns.push(a.block);
      (a.warnings || []).forEach((w) => warns.push(w));
      // палец ставит метку с ошибкой около ±8 px: на мелком приближении это много
      const G = window.SatContactMapGeo;
      if (a.distance && G && isFinite(landmarkMark.zoom)) {
        const touchM = LANDMARK_TOUCH_PX * G.metersPerPixel(landmarkMark.lat, landmarkMark.zoom).x;
        const errDeg = Math.atan(touchM / a.distance) * 180 / Math.PI;
        if (errDeg > LANDMARK_TOUCH_WARN_DEG) {
          warns.push('На этом приближении палец ставит метку с точностью около ±' + Math.round(touchM) + ' м — это до ' +
            errDeg.toFixed(errDeg < 10 ? 1 : 0).replace('.', ',') + '°. Приблизьте карту и поставьте метку заново.');
        }
      }
      canAccept = !!a.usable;
      if (r) r.setLandmark({ label: a.text || '' });
    }
    if (numberError) warns.push(numberError);
    if (lmHint) lmHint.textContent = hints.join(' ');
    if (lmInfo) { lmInfo.textContent = info; lmInfo.hidden = !info; }
    if (lmPlace) lmPlace.textContent = 'Ваше место: ' + (place || 'нет координат');
    if (lmWarn) { lmWarn.textContent = warns.join(' '); lmWarn.hidden = !warns.length; }
    if (lmAccept) { lmAccept.textContent = 'Принять'; lmAccept.disabled = !canAccept; }
    if (lmSteerRow) lmSteerRow.hidden = true;
    if (lmNumberRow) lmNumberRow.hidden = false;
  }

  /** Подруливание: луч от своей точки = курс оси камеры по датчику + поворот; ориентир — метка или азимут числом. */
  function refreshSteer() {
    if (!landmarkMode || landmarkMode.mode !== 'steer') return;
    const r = mapRender();
    const heading = typeof landmarkMode.heading === 'function' ? landmarkMode.heading() : null;
    const coords = window.SatContactGps ? window.SatContactGps.getCoords() : null;
    const a = landmarkMode.assess(null);
    const warns = [];
    const ray = heading === null ? null : heading + steerOffset;
    if (r) r.setLandmark({ steer: ray === null ? null : { azimuth: ray } });
    let info = '';
    if (ray !== null && a.azimuth !== null) {
      info = 'Луч ' + fmtDeg(ray) + ' · ориентир ' + fmtDeg(a.azimuth) + ' · поворот ' + fmtSigned(steerOffset);
    } else if (ray !== null) {
      info = 'Луч ' + fmtDeg(ray) + ' · поворот ' + fmtSigned(steerOffset);
    }
    if (heading === null) warns.push('Датчики движения молчат — луча нет.');
    if (!coords) warns.push('Нет координат — луч не от чего строить.');
    if (a.block) warns.push(a.block);
    if (lmHint) {
      lmHint.textContent = 'Держите телефон направленным на ориентир и поворачивайте луч кнопками, пока он не пройдёт ' +
        'через ориентир. Минус — против часовой стрелки.';
    }
    if (lmInfo) { lmInfo.textContent = info; lmInfo.hidden = !info; }
    if (lmPlace) lmPlace.textContent = 'Ваше место: ' + ((typeof landmarkMode.place === 'function' && landmarkMode.place()) || 'нет координат');
    if (lmWarn) { lmWarn.textContent = warns.join(' '); lmWarn.hidden = !warns.length; }
    if (lmAccept) {
      lmAccept.textContent = 'Зафиксировать';
      lmAccept.disabled = !(heading !== null && coords && a.usable);
    }
    if (lmSteerRow) lmSteerRow.hidden = false;
    if (lmNumberRow) lmNumberRow.hidden = true;
  }

  function stopSteerTimer() {
    if (steerTimerId) { clearInterval(steerTimerId); steerTimerId = null; }
  }

  /** Войти в режим ориентира или выйти из него (opts — null): панель, что спрятать, начальная метка. */
  function setLandmarkMode(opts) {
    stopSteerTimer();
    landmarkMode = opts || null;
    landmarkMark = null;
    steerOffset = 0;
    numberError = '';
    bindLandmarkPanel();
    if (lmPanel) lmPanel.hidden = !landmarkMode;
    if (lmAzInput) lmAzInput.value = '';
    if (!landmarkMode) return;
    // Ориентир, ещё годный отсюда, виден сразу: его можно принять снова или поставить другой
    const cur = landmarkMode.landmark;
    const usable = cur ? landmarkMode.assess(null).usable : false;
    if (cur && usable && cur.kind === 'point') {
      landmarkMark = { lat: cur.lat, lon: cur.lon, zoom: NaN, sourceId: cur.sourceId || null };
    }
    if (cur && usable && cur.kind === 'azimuth' && lmAzInput) lmAzInput.value = String(Math.round(cur.azimuth * 10) / 10).replace('.', ',');
    if (landmarkMode.mode === 'steer') steerTimerId = setInterval(refreshSteer, STEER_REFRESH_MS);
  }

  /** Параметры режима ориентира для map-render.js: что рисовать и куда сообщить о новой метке. */
  function landmarkRenderOptions() {
    if (!landmarkMode) return undefined;
    const cur = landmarkMode.landmark;
    const usable = cur ? landmarkMode.assess(null).usable : false;
    return {
      landmark: {
        mode: landmarkMode.mode,
        mark: landmarkMark ? { lat: landmarkMark.lat, lon: landmarkMark.lon } : null,
        // ориентир числом при подруливании — линия по его азимуту от своей точки
        targetAzimuth: (usable && cur.kind === 'azimuth') ? cur.azimuth : null,
        onMark: onLandmarkMark
      }
    };
  }

  /* ====== Init / Cleanup ====== */

  window.initMap = function (options) {
    // Режим ориентира: карта поверх AR, без спутников (app.js, openLandmarkPicker)
    const landmarkOpts = options && options.landmark ? options.landmark : null;
    const { noradIds = [], satelliteName, noradIdToName = {} } = landmarkOpts ? {} : (options || {});
    initialNoradIds = [...new Set((noradIds || []).map((id) => String(id)).filter(Boolean))];
    currentNoradIds = initialNoradIds.slice();
    focusedNoradIds = [];
    lastSingleFocusedNoradId = currentNoradIds[0] || null;
    hudTelemetryNoradId = currentNoradIds[0] || null;
    currentNoradIdToName = (noradIdToName && Object.keys(noradIdToName).length > 0)
      ? Object.fromEntries(Object.entries(noradIdToName).map(([id, name]) => [String(id), name]))
      : Object.fromEntries(initialNoradIds.map((id) => [id, satelliteName || `NORAD ${id}`]));

    const mapCanvas = document.getElementById('mapCanvas');
    mapShowAllBtn = document.getElementById('mapShowAll');
    mapAzimuth = document.getElementById('mapAzimuth');
    mapElevation = document.getElementById('mapElevation');
    mapDistance = document.getElementById('mapDistance');
    mapGpsIndicator = document.getElementById('mapGpsIndicator');
    mapGpsCoords = document.getElementById('mapGpsCoords');
    mapGpsAge = document.getElementById('mapGpsAge');
    mapGpsNetBtn = document.getElementById('mapGpsNetBtn');
    mapManualCoordsInput = document.getElementById('mapManualCoordsInput');
    mapManualWriteBtn = document.getElementById('mapManualWriteBtn');

    bindMapShowAllButton();
    bindMapFocusTelemetry();
    bindMapTools();
    setSettingsOpen(false);

    if (mapGpsNetBtn) {
      mapGpsNetBtn.replaceWith(mapGpsNetBtn.cloneNode(true));
      mapGpsNetBtn = document.getElementById('mapGpsNetBtn');
      mapGpsNetBtn.addEventListener('click', onNetworkBtnClick);
    }
    if (mapManualWriteBtn) {
      mapManualWriteBtn.replaceWith(mapManualWriteBtn.cloneNode(true));
      mapManualWriteBtn = document.getElementById('mapManualWriteBtn');
      mapManualWriteBtn.addEventListener('click', onManualWriteBtnClick);
    }

    if (window.SatContactGps) {
      window.SatContactGps.start();
      window.SatContactGps.onChange(gpsChangeHandler);
    }

    updateGpsStatusRow();
    setLandmarkMode(landmarkOpts);
    const session = ++mapSession;

    (async function () {
      try {
        if (window.SatContactTle) {
          await window.SatContactTle.loadTle();
        }
      } catch (e) {
        console.warn('map.js: не удалось загрузить TLE', e);
      }
      if (session !== mapSession) return;    // карту закрыли, пока шла загрузка
      startHudUpdate();
      if (window.SatContactMapRender && mapCanvas) {
        window.SatContactMapRender.init(mapCanvas, landmarkRenderOptions());
      }
      if (landmarkMode) refreshLandmarkPanel();
    })();
  };

  window.cleanupMap = function () {
    mapSession += 1;
    stopHudUpdate();
    unbindMapFocusTelemetry();
    setSettingsOpen(false);

    if (netBtnFeedbackTimerId) { clearTimeout(netBtnFeedbackTimerId); netBtnFeedbackTimerId = null; }
    if (manualBtnFeedbackTimerId) { clearTimeout(manualBtnFeedbackTimerId); manualBtnFeedbackTimerId = null; }

    if (window.SatContactGps) {
      // Карта ориентира открыта поверх AR: приёмник GPS держит AR — в ожидание его не переводить
      if (!landmarkMode) window.SatContactGps.enterCooldown();
      window.SatContactGps.offChange(gpsChangeHandler);
    }
    setLandmarkMode(null);

    setMapShowAllButtonState(false);
    focusedNoradIds = [];
    hudTelemetryNoradId = null;
    lastSingleFocusedNoradId = null;
    if (window.SatContactMapRender) window.SatContactMapRender.destroy();
  };

  window.getMapObserver = function () {
    return window.SatContactGps ? window.SatContactGps.getCoords() : null;
  };

  window.getMapNoradIds = function () {
    return currentNoradIds;
  };

  window.getMapNoradIdToName = function () {
    return currentNoradIdToName || {};
  };

  window.getSatellitePosition = function (noradId, date) {
    if (!window.SatContactTle) return null;
    const tleMap = window.SatContactTle.getCache();
    if (!tleMap) return null;
    const tleData = tleMap.get(noradId);
    if (!tleData) return null;
    const observer = (window.SatContactGps && window.SatContactGps.getCoords()) || { latitude: 0, longitude: 0, altitude: 0 };
    const result = window.SatContactTle.computeSatellite(tleData, observer, date || new Date());
    return result ? { lat: result.lat, lon: result.lon } : null;
  };
})();
