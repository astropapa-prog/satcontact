/**
 * SatContact — Module 1
 * Vanilla JS, PWA-ready
 */

(function () {
  'use strict';

  const CACHE_VERSION = 'satcontact-v37';

  // Новая версия сайта (controllerchange) перезагружает страницу: сразу, если вкладка на экране, иначе при
  // возврате на неё. Пока открыт экран AR, перезагрузка ждёт выхода из него (closeArView): она сбросила бы
  // калибровку.
  var swReloadPending = false;

  function reloadForNewVersion() {
    if (!swReloadPending) return;
    if (arView && !arView.hidden) return;
    if (document.visibilityState !== 'visible') return;
    swReloadPending = false;
    document.removeEventListener('visibilitychange', reloadForNewVersion);
    location.reload();
  }

  if ('serviceWorker' in navigator) {
    var swController = navigator.serviceWorker.controller;

    navigator.serviceWorker.addEventListener('controllerchange', function () {
      if (swController) {
        swController = null;
        swReloadPending = true;
        document.addEventListener('visibilitychange', reloadForNewVersion);
        reloadForNewVersion();
      }
    });
    navigator.serviceWorker.register('sw.js');
  }

  const DATA_URL = 'data/Frequencies.xml';
  const GROUP_STORAGE_KEY = 'satcontact_selected_group';
  const DYNAMIC_LABELS_MS = 1000; // как часто пересчитывать долготу спутников по TLE
  const TLE_WAIT_MS = 1500;       // сколько ждать TLE и правило частот по орбите перед первой отрисовкой списка
  const TLE_OLD_DAYS = 14;        // набор старше — возраст выделяется цветом
  const TLE_RETRY_TICKS = 30;     // без TLE — повторять загрузку раз в столько тактов
  let dynamicLabelsTimer = null;
  let tleShown = false;
  let tleRetryTicks = 0;
  let currentGroupEntries = [];

  // Строки «сейчас» — частота с доплером и место «Меридиана» на орбите (freq-now.js)
  const freqNow = window.SatContactFreqNow;
  const nowCards = new WeakMap();   // карточка списка или ленты со строками «сейчас» → { entry, record }
  const NOW_NOTES = {               // вместо частоты: в карточке списка и, короче, в ленте на карте
    place: { card: 'нет вашего места — откройте карту', ribbon: 'нет вашего места' },
    below: { card: 'за горизонтом', ribbon: 'за горизонтом' },
  };
  // частоты сейчас нет; знаков столько же, сколько в частоте, и они не рвутся: строка переносится так же
  const NO_FREQ_HTML = '<span class="no-freq">---.---</span>';

  // DOM elements
  let searchInput, cardList, emptyState, statusText, groupSelect;
  let chipAll, chipRowSatellites, chipRowBandwidth, chipRowSensitivity;
  let toggleBandwidth, toggleSensitivity;
  let header, main, mapView, mapBack, mapTitle, mapHud, mapFreqRibbon, arView, newsView;
  let allEntries = [];
  let filteredEntries = [];
  let lastRenderedGroup = null;
  let ribbonHideTimer = null;

  // Карточки списка (см. renderCards и «Отложенные карточки»)
  const cardNodes = new Map();    // запись → её карточка: строится один раз, фильтр только переставляет готовые
  const cardHeights = new Map();  // карточка → высота её содержимого при ширине списка cardsWidth
  let cardsWidth = 0;
  let unfoldQueue = [];           // отложенные карточки, которые ещё предстоит разложить
  let unfoldTimer = null;
  let listPlace = null;           // место в списке, с которого ушли на карту, в AR или в новости

  // Состояние фильтров по кнопкам (независимо от строки поиска)
  const selectedFilters = {
    satellites: new Set(),
    bandwidths: new Set(),
    sensitivities: new Set()
  };

  /**
   * Снятие фокуса с элемента. На мобильных blur() часто не срабатывает —
   * используем временный input для «кражи» фокуса.
   */
  function forceBlur(el) {
    if (!el) return;
    el.blur();
    setTimeout(() => {
      if (document.activeElement === el) {
        const tmp = document.createElement('input');
        tmp.setAttribute('type', 'text');
        tmp.setAttribute('tabindex', '-1');
        tmp.style.cssText = 'position:absolute;left:-9999px;width:1px;height:1px;opacity:0;pointer-events:none;';
        document.body.appendChild(tmp);
        tmp.focus();
        tmp.remove();
      }
    }, 0);
  }

  /**
   * Извлечение всех NORAD ID из Name (все значения в квадратных скобках [123][456]...)
   */
  function extractNoradIds(name) {
    if (!name || typeof name !== 'string') return [];
    const matches = [...name.matchAll(/\[(\d+)\]/g)];
    return matches.map((m) => m[1]);
  }

  /**
   * Извлечение TX (Uplink) частоты из Name (значение в круглых скобках)
   * Поддержка форматов: (316.725), (317,045), (317.085)
   */
  function extractTxFreq(name) {
    const match = name.match(/\(([\d.,\s]+)\)/);
    if (!match) return null;
    const normalized = match[1].replace(',', '.').trim();
    const num = parseFloat(normalized);
    return isNaN(num) ? null : num;
  }

  /**
   * Определение статуса по ключевым словам в Name или GroupName
   */
  function getStatus(name, groupName) {
    const text = `${name || ''} ${groupName || ''}`.toLowerCase();
    if (text.includes('чувствительный')) return { label: 'Чувствительный', emoji: '🟢', class: 'status-sens' };
    if (text.includes('средняя') || text.includes('средний') || text.includes('ср ')) return { label: 'Средняя', emoji: '🟡', class: 'status-med' };
    if (text.includes('тупой') || text.includes('ту ')) return { label: 'Тупой', emoji: '🔴', class: 'status-dull' };
    return { label: 'Не исследован', emoji: '⚫', class: 'status-unknown' };
  }

  /**
   * Очистка названия: удаление NORAD, TX, статусов, упоминаний "кгц" и градусов в начале.
   * Пример: "75° UFO F11 6кгц (317,045)[28117] тупой" → "UFO F11"
   * Градусы из файла не показываются: долгота считается по TLE на лету (refreshDynamicLabels).
   */
  function getCleanName(name) {
    if (!name || typeof name !== 'string') return '';
    let clean = name
      .replace(/\s*\[\d+\]\s*/g, ' ')          // NORAD [28117]
      .replace(/\s*\([\d.,\s]*\)\s*/g, ' ')      // TX (317.045), пустые скобки ()
      .replace(/\s*(чувствительный|средняя|средний|ср|тупой|ту)\s*$/gi, '')
      .replace(/\s*\d+\s*кгц\s*/gi, ' ')         // 6кгц, 8 кгц, 575 кгц
      .replace(/\s*кгц\s*/gi, ' ')
      .replace(/^\s*-?\d+(?:[.,]\d+)?\s*°\s*/, '') // градусы в начале: 13°, -29°, 143.5°
      .replace(/\s+/g, ' ')
      .trim();
    return clean;
  }

  /**
   * Форматирование частоты: 243625000 → "243.625 MHz"
   */
  function formatFreq(hz) {
    const mhz = (hz / 1e6).toFixed(3);
    return `${mhz} MHz`;
  }

  /**
   * Форматирование FilterBandwidth: 32000 → "32k", 6000 → "6k"
   */
  function formatBandwidth(bw) {
    const num = parseInt(bw, 10);
    if (isNaN(num)) return String(bw);
    if (num >= 1000) return `${num / 1000}k`;
    return `${num}`;
  }

  /**
   * Парсинг XML и преобразование в массив объектов
   */
  function parseXml(xmlText) {
    const parser = new DOMParser();
    const doc = parser.parseFromString(xmlText, 'text/xml');
    const entries = doc.querySelectorAll('MemoryEntry');
    const result = [];

    entries.forEach((el) => {
      const name = el.querySelector('Name')?.textContent?.trim() || '';
      const groupName = el.querySelector('GroupName')?.textContent?.trim() || '';
      const frequency = el.querySelector('Frequency')?.textContent?.trim() || '0';
      const detectorType = el.querySelector('DetectorType')?.textContent?.trim() || '';
      const filterBandwidth = el.querySelector('FilterBandwidth')?.textContent?.trim() || '';

      const noradIds = extractNoradIds(name);
      const txFreq = extractTxFreq(name);
      const cleanName = getCleanName(name);
      const status = getStatus(name, groupName);
      const bandwidthFormatted = formatBandwidth(filterBandwidth);

      result.push({
        name,
        cleanName,
        groupName,
        frequency: parseInt(frequency, 10) || 0,
        detectorType,
        filterBandwidth,
        bandwidthFormatted,
        noradIds,
        txFreq,
        status
      });
    });

    return result;
  }

  /**
   * Генерация уникальных групп из GroupName (для выпадающего списка)
   */
  function getUniqueGroups(entries) {
    const seen = new Set();
    const list = [];
    entries.forEach((e) => {
      const g = e.groupName || '(Без группы)';
      if (!seen.has(g)) {
        seen.add(g);
        list.push(g);
      }
    });
    if (list.length > 1) list.sort((a, b) => a.localeCompare(b));
    return list;
  }

  /**
   * Генерация уникальных спутников для кнопок: [{ cleanName, noradIds }].
   * Сначала геостационары по долготе, посчитанной по TLE (с запада на восток),
   * затем остальные — в порядке файла. Без TLE порядок — как в файле.
   */
  function getUniqueSatellites(entries) {
    const seen = new Map();
    entries.forEach((e) => {
      if (e.cleanName && !seen.has(e.cleanName)) seen.set(e.cleanName, e.noradIds || []);
    });
    const tle = window.SatContactTle;
    const now = new Date();
    const list = Array.from(seen, ([cleanName, noradIds], idx) => {
      let lon = null;
      if (tle && noradIds.length === 1 && tle.isGeoLike(noradIds[0])) {
        lon = tle.getLongitude(noradIds[0], now);
      }
      return { cleanName, noradIds, lon, idx };
    });
    list.sort((a, b) => {
      if (a.lon != null && b.lon != null) return (a.lon - b.lon) || (a.idx - b.idx);
      if (a.lon != null) return -1;
      if (b.lon != null) return 1;
      return a.idx - b.idx;
    });
    return list;
  }

  /**
   * Место для долготы спутника перед его названием. Текст вписывает refreshDynamicLabels.
   * У записи с несколькими спутниками (или без номера) долготы нет.
   */
  function lonSpanHtml(noradIds) {
    if (!noradIds || noradIds.length !== 1) return '';
    return `<span class="sat-lon" data-lon-norad="${escapeHtml(noradIds[0])}"></span>`;
  }

  /**
   * Долгота спутников (по TLE, на этот момент) и возраст наборов TLE — во все места страницы,
   * где они показаны: карточки, чипсы, заголовок карты; строки «сейчас» — в карточки и ленту частот.
   * Вызывается раз в секунду и после перерисовки.
   */
  function refreshDynamicLabels() {
    const now = new Date();
    refreshFreqNow(now);
    const tle = window.SatContactTle;
    if (!tle || !tle.getCache()) return;
    const nowMs = now.getTime();

    const lonText = {};
    document.querySelectorAll('[data-lon-norad]').forEach((el) => {
      const id = el.dataset.lonNorad;
      if (!(id in lonText)) lonText[id] = tle.formatLongitude(tle.getLongitude(id, now));
      setLabelText(el, lonText[id]);
    });

    const age = {};
    document.querySelectorAll('[data-age-norad]').forEach((el) => {
      const id = el.dataset.ageNorad;
      if (!(id in age)) age[id] = tle.getTleAgeDays(id, nowMs);
      setLabelText(el, ' · ' + tle.formatTleAge(age[id]));
      el.classList.toggle('tle-age--old', age[id] == null || age[id] > TLE_OLD_DAYS);
    });
  }

  /**
   * Вписать подпись. Стала она другой длины (все цифры в ней одной ширины) — строка в карточке могла
   * перенестись: запомненная высота не годится, карточка раскладывается сразу.
   */
  function setLabelText(el, text) {
    const old = el.textContent;
    if (old === text) return;
    el.textContent = text;
    if (old.replace(/\d/g, '0') === text.replace(/\d/g, '0')) return;
    const card = el.closest('.freq-card');
    if (!card) return;
    cardHeights.delete(card);
    card.classList.remove(CARD_LAZY);
  }

  /**
   * Строки «сейчас» у карточек списка и ленты: частота с доплером для последнего известного места (GPS ради
   * списка не включается) и место «Меридиана» на орбите. Место под строки и под всё, что меняется вместе с местом
   * на орбите (steadyHtml), занято всегда, поэтому карточка высоты не меняет и запомненная высота годится.
   */
  function refreshFreqNow(now) {
    const nodes = document.querySelectorAll('.has-now');
    if (!nodes.length) return;
    const place = window.SatContactGps ? window.SatContactGps.getCoords() : null;
    nodes.forEach((node) => {
      const card = nowCards.get(node);
      if (!card) return;
      const ribbon = node.classList.contains('ribbon-card');
      const view = freqNow.describe(card.entry, place, now);
      if (view.record !== card.record) {
        card.record = view.record;
        if (ribbon) showRibbonRecord(node, view.record, card.entry);
        else showCardRecord(node, view.record, card.entry);
      }
      const note = view.note ? NOW_NOTES[view.note][ribbon ? 'ribbon' : 'card'] : '';
      const freq = (name, f) => ribbon ? `<b>${f.mhz}</b>` : `${name} сейчас <b>${f.mhz}</b> (${f.shift} кГц)`;
      setNowLine(node, 'phase', view.phase);
      setNowLine(node, 'rx', view.rx ? freq('RX', view.rx) : note);
      setNowLine(node, 'tx', view.tx ? freq('TX', view.tx) : '');
    });
  }

  /** Карточка только что построена: если в ней есть строки «сейчас», запомнить, чью запись она показывает. */
  function watchNow(node, entry) {
    if (node.classList.contains('has-now')) nowCards.set(node, { entry, record: entryRecords(entry)[0] });
  }

  function setNowLine(node, part, html) {
    const line = node.querySelector(`[data-now="${part}"]`);
    if (line && line.innerHTML !== html) line.innerHTML = html;
  }

  /**
   * TLE появились (при старте или позже, когда вернулась сеть): чипсы встают по долготе,
   * подписи заполняются. Срабатывает один раз.
   */
  function onTleAvailable() {
    if (tleShown) return;
    tleShown = true;
    addNowLines();
    renderFilterChips(currentGroupEntries);
    updateChipActiveStates();
    refreshDynamicLabels();
  }

  /**
   * Такт раз в секунду: пересчёт долготы и возраста. Таймер идёт всегда, и без TLE тоже:
   * если TLE не загрузились при старте (нет сети), он раз в TLE_RETRY_TICKS тактов пробует
   * загрузить их снова и подхватывает TLE, которые загрузили карта или AR.
   */
  function startDynamicLabelsTimer() {
    if (dynamicLabelsTimer) return;
    dynamicLabelsTimer = setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      const tle = window.SatContactTle;
      if (!tle) return;
      if (!tle.getCache()) {
        tleRetryTicks += 1;
        if (tleRetryTicks % TLE_RETRY_TICKS === 0) tle.loadTle().catch(() => {});
        return;
      }
      if (!tleShown) onTleAvailable();
      else refreshDynamicLabels();
    }, DYNAMIC_LABELS_MS);
  }

  /** Записи файла частот, из которых сделана карточка: у «Меридиана» их три, у остальных — одна, она сама. */
  function entryRecords(entry) {
    return entry.records || [entry];
  }

  /**
   * Генерация уникальных полос пропускания (сортировка по возрастанию)
   */
  function getUniqueBandwidths(entries) {
    const seen = new Set();
    const list = [];
    entries.flatMap(entryRecords).forEach((e) => {
      const bw = parseInt(e.filterBandwidth, 10);
      if (!isNaN(bw) && !seen.has(bw)) {
        seen.add(bw);
        list.push({ raw: bw, formatted: e.bandwidthFormatted });
      }
    });
    list.sort((a, b) => a.raw - b.raw);
    return list.map((b) => b.formatted);
  }

  /**
   * Фильтрация по выбранным кнопкам (множественный выбор)
   * Внутри категории: OR. Между категориями: AND.
   */
  function filterByButtons(entries) {
    const hasSat = selectedFilters.satellites.size > 0;
    const hasBw = selectedFilters.bandwidths.size > 0;
    const hasSens = selectedFilters.sensitivities.size > 0;
    if (!hasSat && !hasBw && !hasSens) return entries;

    return entries.filter((e) => {
      const matchSat = !hasSat || selectedFilters.satellites.has(e.cleanName);
      const matchBw = !hasBw || entryRecords(e).some((r) => selectedFilters.bandwidths.has(r.bandwidthFormatted));
      const matchSens = !hasSens || entryRecords(e).some((r) => selectedFilters.sensitivities.has(r.status.label));
      return matchSat && matchBw && matchSens;
    });
  }

  /**
   * Фильтрация по частоте (только цифры, без точек/запятых)
   * Ввод должен быть префиксом частоты: "25" → только частоты, начинающиеся на 25
   */
  function filterByFrequency(entries, freqInput) {
    const digits = (freqInput || '').replace(/\D/g, '');
    if (!digits) return entries;

    return entries.filter((e) => entryRecords(e).some((r) => {
      const rxDigits = String(r.frequency);
      if (rxDigits.startsWith(digits)) return true;
      if (r.txFreq != null) {
        const txDigits = String(Math.round(r.txFreq * 1000));
        if (txDigits.startsWith(digits)) return true;
      }
      return false;
    }));
  }

  /* Части карточки, которые берутся из записи файла частот: у «Меридиана» они меняются вместе с местом на орбите. */
  function txHtml(record) {
    return `<span class="freq-card__tx">${record.txFreq ? escapeHtml(`TX: ${record.txFreq.toFixed(3)} MHz`) : ''}</span>`;
  }

  function isBrightBw(record) {
    const bwNum = parseInt(record.filterBandwidth, 10) || 0;
    return bwNum >= 6000 && bwNum <= 8000;
  }

  function bwHtml(record) {
    const bwClass = isBrightBw(record) ? 'freq-card__bw--bright' : 'freq-card__bw--muted';
    return `<span class="freq-card__bw ${bwClass}">${escapeHtml(record.bandwidthFormatted || '')}</span>`;
  }

  function badgesHtml(record) {
    const detectorBadge = record.detectorType
      ? `<span class="badge badge--detector">${escapeHtml(record.detectorType)}</span>`
      : '';
    return `<div class="freq-card__badges">
            ${detectorBadge}
            <span class="badge badge--${record.status.class}">${record.status.emoji} ${record.status.label}</span>
          </div>`;
  }

  /**
   * Часть карточки, которая у записей «Меридиана» может быть разной: передача есть или нет, статус длиннее или короче.
   * Место держится сразу под все варианты: в той же ячейке лежат их невидимые двойники, и смена записи высоты карточки не
   * меняет. Запись одна или варианты одинаковы — двойников нет.
   */
  function steadyHtml(records, partHtml) {
    const variants = [...new Set(records.map(partHtml))];
    if (variants.length === 1) return variants[0];
    const twins = variants.map((html) => `<span class="steady__twin" aria-hidden="true">${html}</span>`).join('');
    return `<span class="steady"><span class="steady__live">${partHtml(records[0])}</span>${twins}</span>`;
  }

  /**
   * Место под строки «сейчас» — под частотами, во всю ширину карточки. Оно занято всегда, и когда строк нет (спутник
   * за горизонтом): карточка не меняет высоту, список не прыгает. Вписывает строки refreshFreqNow.
   */
  function nowLinesHtml(entry) {
    const line = (part) => `<span class="freq-card__now-line freq-card__now-line--${part}" data-now="${part}"></span>`;
    return `
        <div class="freq-card__now">${entry.orbit ? line('phase') : ''}${line('rx')}${freqNow.hasTxNow(entry) ? line('tx') : ''}</div>`;
  }

  /** «Меридиан» перешёл на другую частоту: в карточке — данные другой записи. record — null: частоты нет. */
  function showCardRecord(node, record, entry) {
    const shown = record || entryRecords(entry)[0];
    node.querySelector('.freq-card__rx').innerHTML = record ? escapeHtml(formatFreq(record.frequency)) : `${NO_FREQ_HTML} MHz`;
    // первый по порядку — видимый: двойники (steadyHtml) стоят после него
    node.querySelector('.freq-card__tx').outerHTML = txHtml(shown);
    node.querySelector('.freq-card__bw').outerHTML = bwHtml(shown);
    node.querySelector('.freq-card__badges').outerHTML = badgesHtml(shown);
  }

  /**
   * TLE пришли, когда карточки уже построены: у движущихся спутников карточка — новая, со строками «сейчас».
   */
  function addNowLines() {
    cardNodes.forEach((node, entry) => {
      if (nowCards.has(node) || !freqNow || !freqNow.isMoving(entry)) return;
      const fresh = buildCards([entry])[0];
      if (node.parentNode) node.parentNode.replaceChild(fresh, node);
      cardHeights.delete(node);
      if (listPlace && listPlace.card === node) listPlace.card = fresh;
    });
  }

  /** Построить карточки записей и запомнить их. */
  function buildCards(entries) {
    const box = document.createElement('div');
    box.innerHTML = entries.map(createCardHtml).join('');
    const nodes = Array.from(box.children);
    nodes.forEach((node, i) => {
      cardNodes.set(entries[i], node);
      watchNow(node, entries[i]);
    });
    return nodes;
  }

  /**
   * Создание HTML карточки (4 зоны и, у движущихся спутников, строки «сейчас»)
   */
  function createCardHtml(entry) {
    const records = entryRecords(entry);
    const record = records[0];
    const moving = !!freqNow && freqNow.isMoving(entry);
    const rxFreq = records.map((r) => formatFreq(r.frequency)).join(' ');
    const noradIds = entry.noradIds || [];
    const noradHtml = noradIds.length > 0
      ? noradIds.map((id) => `<span class="freq-card__norad">NORAD ${escapeHtml(id)}<span class="tle-age" data-age-norad="${escapeHtml(id)}"></span></span>`).join(' ')
      : '';

    const name = escapeHtml(entry.cleanName || '—');

    return `
      <article class="freq-card${moving ? ' has-now' : ''}" data-norad="${noradIds.join(',')}" data-clean-name="${escapeHtml(entry.cleanName || '')}" data-searchable="${escapeHtml(entry.cleanName + ' ' + rxFreq + ' ' + noradIds.join(' '))}">
        <div class="freq-card__main">
          <div class="freq-card__left">
            ${moving
              ? `<span class="freq-card__name freq-card__name--steady"><span>${lonSpanHtml(noradIds)}<wbr>${name.replace(/\//g, '/<wbr>')}</span><i class="freq-card__name-size" data-name="${name.replace(/\//g, '/\u200b')}"><wbr></i></span>`
              : `<span class="freq-card__name">${lonSpanHtml(noradIds)}${name}</span>`}
            <div class="freq-card__freq-block">
              <span class="freq-card__rx">${escapeHtml(formatFreq(record.frequency))}</span>
              ${record.txFreq || entry.orbit ? steadyHtml(records, txHtml) : ''}
            </div>
          </div>
          <div class="freq-card__center">
            <span class="freq-card__transponder-label">транспондер</span>
            ${steadyHtml(records, bwHtml)}
          </div>
          <div class="freq-card__buttons">
            <button type="button" class="freq-card__action-btn" data-action="map">посмотреть на карте</button>
            <button type="button" class="freq-card__action-btn" data-action="track">НАВЕСТИСЬ</button>
          </div>
        </div>${moving ? nowLinesHtml(entry) : ''}
        <div class="freq-card__footer">
          ${steadyHtml(records, badgesHtml)}
          ${noradHtml}
        </div>
      </article>
    `;
  }

  /** Текст → разметка. Кавычки — тоже: текст стоит и в значениях атрибутов. */
  function escapeHtml(str) {
    const div = document.createElement('div');
    div.textContent = str;
    return div.innerHTML.replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  /**
   * Карточка ленты частот на карте. У движущегося спутника под приёмом и передачей — частота на сейчас, у
   * «Меридиана» сверху — место на орбите; место под эти строки занято всегда, вписывает их refreshFreqNow.
   */
  function createRibbonCardHtml(entry) {
    const moving = !!freqNow && freqNow.isMoving(entry);
    return `
      <article class="${ribbonClass(entry, entryRecords(entry)[0], moving)}">${entry.orbit ? `
        <div class="ribbon-card__phase" data-now="phase"></div>` : ''}
        <div class="ribbon-card__content">${ribbonContentHtml(entryRecords(entry)[0], moving)}</div>
      </article>
    `;
  }

  function ribbonClass(entry, record, moving) {
    return `ribbon-card ${escapeHtml(record.status?.class || 'status-unknown')}${moving ? ' has-now' : ''}${entry.orbit ? ' ribbon-card--orbit' : ''}`;
  }

  function ribbonContentHtml(record, moving, noFreq) {
    const txText = record.txFreq != null ? `${record.txFreq.toFixed(3)}` : '—';
    const rxHtml = noFreq ? NO_FREQ_HTML : escapeHtml(formatFreq(record.frequency).replace(' MHz', ''));
    const bwText = record.bandwidthFormatted || '—';
    const rx = `<span class="ribbon-card__rx">${rxHtml}</span>`;
    const tx = `<span class="ribbon-card__tx">${escapeHtml(txText)}</span>`;
    const side = (html, part) => moving
      ? `<span class="ribbon-card__side">${html}<span class="ribbon-card__now" data-now="${part}"></span></span>`
      : html;
    return `
          ${side(rx, 'rx')}
          <span class="ribbon-card__bw${isBrightBw(record) ? ' ribbon-card__bw--bright' : ''}">${escapeHtml(bwText)}</span>
          ${side(tx, 'tx')}
        `;
  }

  function showRibbonRecord(node, record, entry) {
    const shown = record || entryRecords(entry)[0];
    node.className = ribbonClass(entry, shown, true);
    node.querySelector('.ribbon-card__content').innerHTML = ribbonContentHtml(shown, true, !record);
  }

  function bindRibbonHorizontalScroll() {
    if (!mapFreqRibbon) return;
    const ribbonScroll = mapFreqRibbon.querySelector('.ribbon-scroll');
    if (!ribbonScroll) return;

    ribbonScroll.addEventListener('wheel', (e) => {
      const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      if (delta !== 0 && ribbonScroll.scrollWidth > ribbonScroll.clientWidth) {
        e.preventDefault();
        ribbonScroll.scrollLeft += delta;
      }
    }, { passive: false });

    let isDragging = false;
    let hasDragged = false;
    let dragStartX = 0;
    let dragStartScrollLeft = 0;

    ribbonScroll.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      isDragging = true;
      hasDragged = false;
      dragStartX = e.clientX;
      dragStartScrollLeft = ribbonScroll.scrollLeft;
      ribbonScroll.classList.add('ribbon-scroll--dragging');
      e.preventDefault();
    });

    ribbonScroll.addEventListener('mousemove', (e) => {
      if (!isDragging) return;
      const dx = e.clientX - dragStartX;
      if (Math.abs(dx) > 3) hasDragged = true;
      ribbonScroll.scrollLeft = dragStartScrollLeft - dx;
      e.preventDefault();
    });

    const stopMouseDrag = () => {
      isDragging = false;
      ribbonScroll.classList.remove('ribbon-scroll--dragging');
    };
    ribbonScroll.addEventListener('mouseup', stopMouseDrag);
    ribbonScroll.addEventListener('mouseleave', stopMouseDrag);

    ribbonScroll.querySelectorAll('.ribbon-card').forEach((card) => {
      card.addEventListener('click', () => {
        if (hasDragged) {
          hasDragged = false;
          return;
        }
        card.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
      });
    });

    bindTouchOverscrollPrevention(ribbonScroll);
  }

  function updateRibbonBottomOffset() {
    if (!mapView || !mapHud || !mapFreqRibbon) return;
    const viewRect = mapView.getBoundingClientRect();
    const hudRect = mapHud.getBoundingClientRect();
    if (!viewRect.height || !hudRect.height) return;
    const bottomOffset = Math.max(0, Math.round(viewRect.bottom - hudRect.top + 8));
    mapFreqRibbon.style.bottom = `${bottomOffset}px`;
  }

  function hideMapFreqRibbon() {
    if (!mapFreqRibbon) return;
    mapFreqRibbon.classList.remove('map-view__freq-ribbon--visible');
    if (ribbonHideTimer) {
      clearTimeout(ribbonHideTimer);
      ribbonHideTimer = null;
    }
    ribbonHideTimer = setTimeout(() => {
      mapFreqRibbon.innerHTML = '';
      ribbonHideTimer = null;
    }, 300);
  }

  function showMapFreqRibbonForNorad(focusedId) {
    if (!mapFreqRibbon) return;
    if (ribbonHideTimer) {
      clearTimeout(ribbonHideTimer);
      ribbonHideTimer = null;
    }

    const relatedEntries = allEntries.filter((entry) => (entry.noradIds || []).includes(focusedId));
    if (!relatedEntries.length) {
      hideMapFreqRibbon();
      return;
    }

    updateRibbonBottomOffset();
    mapFreqRibbon.innerHTML = `<div class="ribbon-scroll">${relatedEntries.map(createRibbonCardHtml).join('')}</div>`;
    mapFreqRibbon.querySelectorAll('.ribbon-card').forEach((node, i) => watchNow(node, relatedEntries[i]));
    refreshFreqNow(new Date());
    bindRibbonHorizontalScroll();
    mapFreqRibbon.classList.add('map-view__freq-ribbon--visible');
  }

  function bindMapFocusRibbon() {
    window.addEventListener('satcontact:map-focus', (e) => {
      const focusedIds = Array.isArray(e?.detail?.focusedIds) ? e.detail.focusedIds : [];
      if (focusedIds.length === 1) {
        showMapFreqRibbonForNorad(String(focusedIds[0]));
      } else {
        hideMapFreqRibbon();
      }
    });
  }

  /**
   * Отрисовка списка карточек. Карточка записи строится один раз; фильтр и поиск ставят в список готовые.
   * @param {Array} entries - отфильтрованные записи
   * @param {number} [totalInGroup] - всего в выбранной группе (для статус-бара)
   */
  function renderCards(entries, totalInGroup) {
    if (!cardList) return;
    rememberCardHeights();
    const fresh = entries.filter((entry) => !cardNodes.has(entry));
    if (fresh.length) buildCards(fresh);
    const nodes = entries.map((entry) => cardNodes.get(entry));
    deferCards(nodes);
    const list = document.createDocumentFragment();
    nodes.forEach((node) => list.appendChild(node));
    cardList.textContent = '';
    cardList.appendChild(list);
    refreshDynamicLabels();

    if (emptyState) {
      emptyState.hidden = entries.length > 0;
    }

    if (statusText) {
      const total = totalInGroup !== undefined ? totalInGroup : allEntries.length;
      statusText.textContent = `Показано: ${entries.length} из ${total}`;
    }

    // Последним: здесь страница раскладывается. Раньше, чем показано «Нет совпадений», она на миг короче окна,
    // и браузер сбросил бы прокрутку.
    unfoldCards();
  }

  /* ====== Отложенные карточки ======
     Разложить и нарисовать разом все карточки списка — на слабом телефоне сотни миллисекунд, и их ждали «ВСЕ»,
     каждая цифра поиска и «Назад». Поэтому карточка, чья высота уже известна, показывается отложенной (класс
     CARD_LAZY, в стилях — content-visibility: auto): браузер раскладывает её, только когда она у экрана,
     а до того держит под неё место ровно в её высоту — страница и полоса прокрутки не прыгают.
     Карточки на экране и рядом — обычные с первого кадра, остальные раскладываются следом, порциями в паузах:
     через секунду-другую список снова обычный, и прокрутка, поиск по странице и чтение с экрана идут по нему
     как всегда. Высоты берутся с экрана перед тем, как карточки убрать. Браузер не знает content-visibility
     или высота не известна (первый показ) — карточка раскладывается сразу, как раньше. */
  const CARD_LAZY = 'freq-card--lazy';
  const UNFOLD_DELAY_MS = 300;  // пауза перед раскладкой отложенных: при быстром наборе в поиске она не нужна
  const UNFOLD_SLICE_MS = 16;   // столько занимает раскладка одной порции
  const canDeferCards = !!(window.CSS && CSS.supports
    && CSS.supports('content-visibility', 'auto') && CSS.supports('contain-intrinsic-height', '1px'));

  /** Запомнить высоты карточек, которые сейчас разложены в списке. */
  function rememberCardHeights() {
    if (!canDeferCards || !cardList) return;
    if (!cardList.firstElementChild) return; // пустой список не раскладывать: после перезагрузки страницы браузер
                                             // возвращает прокрутку, а короткая страница её сбросила бы
    const width = cardList.getBoundingClientRect().width;
    if (!width) return; // список закрыт картой, AR или новостями
    checkCardsWidth();
    cardsWidth = width;
    const nodes = Array.from(cardList.children).filter((node) => !node.classList.contains(CARD_LAZY));
    if (!nodes.length) return;
    const css = getComputedStyle(nodes[0]);
    const padding = parseFloat(css.paddingTop) + parseFloat(css.paddingBottom);
    nodes.forEach((node) => cardHeights.set(node, node.getBoundingClientRect().height - padding));
  }

  /** Список стал другой ширины (повернули телефон): запомненные высоты не годятся, все карточки — обычные. */
  function checkCardsWidth() {
    if (!cardHeights.size) return;
    const width = cardList.getBoundingClientRect().width;
    if (!width || width === cardsWidth) return;
    cardHeights.clear();
    unfoldQueue = [];
    cardNodes.forEach((node) => node.classList.remove(CARD_LAZY));
  }

  function deferCards(nodes) {
    nodes.forEach((node) => {
      const height = cardHeights.get(node);
      if (height === undefined) return;
      node.style.containIntrinsicHeight = height + 'px';
      node.classList.add(CARD_LAZY);
    });
  }

  /** Список показан и прокручен, куда надо: то, что на экране и рядом, раскладывается сразу, остальное — порциями. */
  function unfoldCards() {
    clearTimeout(unfoldTimer);
    unfoldQueue = [];
    checkCardsWidth();
    const nodes = Array.from(cardList.children);
    if (!nodes.some((node) => node.classList.contains(CARD_LAZY))) return;
    const first = cardIndexBelow(-2 * window.innerHeight);
    const last = cardIndexBelow(3 * window.innerHeight);
    nodes.slice(first, last + 1).forEach((node) => node.classList.remove(CARD_LAZY));
    const rest = nodes.map((node, i) => ({ node, far: Math.abs(i - (first + last) / 2) }));
    unfoldQueue = rest.filter((item) => item.node.classList.contains(CARD_LAZY)).sort((a, b) => a.far - b.far);
    unfoldTimer = setTimeout(() => unfoldNext(10), UNFOLD_DELAY_MS);
  }

  function unfoldNext(count) {
    if (!unfoldQueue.length) return;
    const queue = unfoldQueue;
    const idle = window.requestIdleCallback || ((fn) => setTimeout(fn, 30));
    idle(() => {
      if (queue !== unfoldQueue) return; // список с тех пор перестроен или закрыт
      const start = performance.now();
      queue.splice(0, count).forEach((item) => item.node.classList.remove(CARD_LAZY));
      cardList.getBoundingClientRect(); // раскладка порции — здесь, чтобы измерить её и подобрать следующую
      const ms = Math.max(1, performance.now() - start);
      unfoldNext(Math.max(4, Math.min(60, Math.round(count * UNFOLD_SLICE_MS / ms))));
    });
  }

  /** Номер первой карточки, чей низ ниже y (от верха экрана). */
  function cardIndexBelow(y) {
    const cards = cardList.children;
    let lo = 0;
    let hi = cards.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cards[mid].getBoundingClientRect().bottom > y) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  }

  /**
   * Уход со списка на карту, в AR или в новости: список прячется, место в нём запоминается.
   * @param {Element} [card] - карточка, с которой ушли; без неё — первая видная под шапкой
   */
  function leaveList(card) {
    if (!main.classList.contains('hidden')) {
      const anchor = card || (cardList && cardList.children[cardIndexBelow(header.getBoundingClientRect().bottom)]);
      listPlace = {
        y: window.scrollY,
        card: anchor,
        top: anchor ? anchor.getBoundingClientRect().top : 0,
        width: window.innerWidth
      };
      rememberCardHeights();
    }
    unfoldQueue = [];
    header.classList.add('hidden');
    main.classList.add('hidden');
  }

  /**
   * Возврат к списку — на то же место. Если за это время карточки выше стали другой высоты (подпись стала
   * длиннее, телефон повернули), на прежнее место экрана встаёт та же карточка. Повернули — окно другой
   * высоты, и прежнее место может быть за его краем: тогда карточка встаёт целиком в окно под шапкой.
   */
  function returnToList() {
    if (cardList) deferCards(Array.from(cardList.children));
    header.classList.remove('hidden');
    main.classList.remove('hidden');
    if (!cardList) return;
    checkCardsWidth();
    const place = listPlace;
    listPlace = null;
    if (place) {
      const turned = window.innerWidth !== place.width;
      if (place.y > 0) window.scrollTo(0, place.y);
      if (place.card && place.card.parentNode === cardList && (place.y > 0 || turned)) {
        const now = place.card.getBoundingClientRect();
        let top = place.top;
        if (turned) top = Math.max(header.getBoundingClientRect().bottom, Math.min(top, window.innerHeight - now.height));
        if (Math.abs(now.top - top) > 1) window.scrollBy(0, now.top - top);
      }
    }
    unfoldCards();
  }

  /**
   * Открытие карты (SPA-переход). Скрытие списка, показ map-view.
   * @param {string[]} noradIds - NORAD ID спутников
   * @param {string} satelliteName - название для шапки (и для меток, если noradIdToName не передан)
   * @param {Object} [noradIdToName] - соответствие NORAD ID → название (для режима «ВСЕ»)
   * @param {Element} [card] - карточка, с которой открыли
   */
  function openMapView(noradIds, satelliteName, noradIdToName, card) {
    if (!mapView || !header || !main) return;
    if (noradIds.length === 0) return;

    leaveList(card);
    if (newsView) newsView.hidden = true;
    mapView.hidden = false;

    if (mapTitle) {
      mapTitle.innerHTML = lonSpanHtml(noradIds) + escapeHtml(satelliteName || 'Карта');
      refreshDynamicLabels();
    }
    hideMapFreqRibbon();

    if (typeof window.initMap === 'function') {
      window.initMap({ noradIds, satelliteName, noradIdToName });
    }
  }

  /**
   * Закрытие карты, возврат к списку частот
   */
  function closeMapView() {
    if (!mapView || !header || !main) return;

    mapView.hidden = true;
    returnToList();

    if (typeof window.cleanupMap === 'function') {
      window.cleanupMap();
    }
    hideMapFreqRibbon();
  }

  function openArView(noradIds, satelliteName, card) {
    if (!arView || !header || !main) return;
    if (noradIds.length === 0) return;

    leaveList(card);
    if (mapView) mapView.hidden = true;
    if (newsView) newsView.hidden = true;
    arView.hidden = false;
    hideMapFreqRibbon();

    var noradIdToName = {};
    var noradIdToFreq = {};
    filteredEntries.forEach(function (e) {
      var record = e.orbit ? freqNow.describe(e, null, new Date()).record : e;
      (e.noradIds || []).forEach(function (nid) {
        if (!noradIdToName[nid]) noradIdToName[nid] = e.cleanName || e.name || nid;
        if (!noradIdToFreq[nid] && record && record.frequency) {
          noradIdToFreq[nid] = (record.frequency / 1e6).toFixed(3);
        }
      });
    });

    if (typeof window.initAr === 'function') {
      window.initAr({ noradIds: noradIds, satelliteName: satelliteName, noradIdToName: noradIdToName, noradIdToFreq: noradIdToFreq });
    }
  }

  /* ====== Ориентир для калибровки AR: карта модуля 2 поверх открытого AR ======
     AR при этом не закрывается — камера, датчики и место работают дальше, экран AR остаётся под картой.
     Карта открывается в режиме ориентира (map.js): без спутников, с долгим касанием и панелью «Принять». */
  var landmarkPicker = null;          // { onClose } — карта ориентира открыта

  /** opts от ar.js: { mode: 'pick' | 'steer', landmark, assess, heading, place, onClose(result) } */
  function openLandmarkPicker(opts) {
    if (!mapView || !arView || arView.hidden || landmarkPicker) return false;
    if (typeof window.initMap !== 'function') return false;
    landmarkPicker = { onClose: opts && opts.onClose };
    hideMapFreqRibbon();
    mapView.classList.add('map-view--landmark');
    mapView.hidden = false;
    if (mapTitle) mapTitle.textContent = (opts && opts.mode === 'steer') ? 'Подруливание по карте' : 'Ориентир для калибровки';
    window.initMap({ landmark: Object.assign({}, opts, { onClose: finishLandmarkPicker }) });
    return true;
  }

  /** Карта ориентира закрывается («Принять», «Отмена», «Назад»): результат уходит в AR (null — отмена). */
  function finishLandmarkPicker(result) {
    if (!landmarkPicker) return;
    var done = landmarkPicker.onClose;
    landmarkPicker = null;
    try {
      if (typeof window.cleanupMap === 'function') window.cleanupMap();
    } finally {
      // и если снятие карты споткнулось, экран AR возвращается, а ответ уходит в AR
      mapView.hidden = true;
      mapView.classList.remove('map-view--landmark');
      hideMapFreqRibbon();
      if (typeof done === 'function') done(result || null);
    }
  }

  function closeArView() {
    if (!arView || !header || !main) return;
    if (landmarkPicker) finishLandmarkPicker(null);   // карта ориентира поверх AR закрывается вместе с ним
    arView.hidden = true;
    returnToList();
    if (typeof window.cleanupAr === 'function') {
      window.cleanupAr();
    }
    reloadForNewVersion(); // обновление сайта, отложенное на время AR
  }

  function openNewsView() {
    if (!newsView || !header || !main) return;
    leaveList();
    if (mapView) mapView.hidden = true;
    if (arView) arView.hidden = true;
    newsView.hidden = false;
    hideMapFreqRibbon();
    if (typeof window.initNews === 'function') window.initNews();
  }

  function closeNewsView() {
    if (!newsView || !header || !main) return;
    newsView.hidden = true;
    returnToList();
    if (typeof window.cleanupNews === 'function') window.cleanupNews();
  }

  /**
   * Кнопки «посмотреть на карте» и «навестись»: один обработчик на весь список
   */
  function bindCardActionButtons() {
    if (!cardList) return;
    cardList.addEventListener('click', (e) => {
      const btn = e.target.closest('.freq-card__action-btn');
      if (!btn) return;
      e.stopPropagation();
      const card = btn.closest('.freq-card');
      const noradIds = (card?.dataset.norad || '').split(',').filter(Boolean);
      const satelliteName = card?.dataset.cleanName || '';
      const action = btn.dataset.action;
      if (action === 'map') {
        openMapView(noradIds, satelliteName, undefined, card);
      } else if (action === 'track') {
        openArView(noradIds, satelliteName, card);
      }
    });
  }

  /**
   * Привязка кнопок карты (Назад, ВСЕ)
   */
  function bindMapButtons() {
    if (mapBack) {
      // «Назад» на карте ориентира — отмена выбора и возврат в AR
      mapBack.addEventListener('click', () => {
        if (landmarkPicker) finishLandmarkPicker(null);
        else closeMapView();
      });
    }
  }

  /**
   * Заполнение выпадающего списка групп
   */
  function renderGroupSelect() {
    if (!groupSelect) return;
    const groups = getUniqueGroups(allEntries);
    groupSelect.innerHTML = '<option value="">Все группы</option>' +
      groups.map((g) => `<option value="${escapeHtml(g)}">${escapeHtml(g)}</option>`).join('');

    try {
      const saved = localStorage.getItem(GROUP_STORAGE_KEY);
      if (saved && groupSelect.querySelector('option[value="' + CSS.escape(saved) + '"]')) {
        groupSelect.value = saved;
      }
    } catch (e) { /* localStorage недоступен */ }

    groupSelect.addEventListener('change', () => {
      try { localStorage.setItem(GROUP_STORAGE_KEY, groupSelect.value); } catch (e) { /* */ }
      applyFilter();
    });
  }

  /**
   * Генерация кнопок-чипсов на основе актуального списка (отфильтрованного по группе)
   * @param {Array} entries - записи выбранной группы (или все при "Все группы")
   */
  function renderFilterChips(entries) {
    const satellites = getUniqueSatellites(entries);
    const bandwidths = getUniqueBandwidths(entries);

    if (chipRowSatellites) {
      chipRowSatellites.innerHTML = satellites
        .map((s) => {
          const active = selectedFilters.satellites.has(s.cleanName) ? ' chip--active' : '';
          return `<button type="button" class="chip${active}" data-filter="${escapeHtml(s.cleanName)}">${lonSpanHtml(s.noradIds)}${escapeHtml(s.cleanName)}</button>`;
        })
        .join('');
    }

    if (chipRowBandwidth) {
      chipRowBandwidth.innerHTML = bandwidths
        .map((b) => {
          const active = selectedFilters.bandwidths.has(b) ? ' chip--active' : '';
          return `<button type="button" class="chip${active}" data-filter="${escapeHtml(b)}">${escapeHtml(b)}</button>`;
        })
        .join('');
    }

    bindChipClicks();
    refreshDynamicLabels();
  }

  /**
   * Получить Set фильтров по родительскому ряду чипса (надёжнее, чем data-category)
   */
  function getFilterSetForChip(btn) {
    const parent = btn.closest('.chip-scroll');
    if (!parent) return null;
    if (parent.id === 'chipRowSatellites') return selectedFilters.satellites;
    if (parent.id === 'chipRowBandwidth') return selectedFilters.bandwidths;
    if (parent.id === 'chipRowSensitivity') return selectedFilters.sensitivities;
    return null;
  }

  /**
   * Обновление визуального состояния всех кнопок-фильтров
   * Категория определяется по родительскому ряду, а не по data-атрибуту
   */
  function updateChipActiveStates() {
    document.querySelectorAll('.chip[data-filter]').forEach((btn) => {
      const set = getFilterSetForChip(btn);
      const val = btn.dataset.filter;
      if (!set || val == null) return;
      if (set.has(val)) {
        btn.classList.add('chip--active');
      } else {
        btn.classList.remove('chip--active');
      }
    });
  }

  /**
   * Сброс всех фильтров и сворачивание рядов (для кнопки ВСЕ)
   */
  function resetAllAndCollapse() {
    selectedFilters.satellites.clear();
    selectedFilters.bandwidths.clear();
    selectedFilters.sensitivities.clear();
    if (searchInput) searchInput.value = '';
    if (chipRowBandwidth) {
      chipRowBandwidth.classList.add('chip-row--collapsed');
    }
    if (chipRowSensitivity) {
      chipRowSensitivity.classList.add('chip-row--collapsed');
    }
    if (toggleBandwidth) {
      toggleBandwidth.classList.remove('active');
      toggleBandwidth.setAttribute('aria-pressed', 'false');
    }
    if (toggleSensitivity) {
      toggleSensitivity.classList.remove('active');
      toggleSensitivity.setAttribute('aria-pressed', 'false');
    }
  }

  /**
   * Привязка панели управления (ВСЕ, тумблеры)
   */
  function bindControlPanel() {
    if (chipAll) {
      chipAll.addEventListener('click', () => {
        resetAllAndCollapse();
        applyFilter();
        chipAll.blur();
      });
    }
    if (toggleBandwidth && chipRowBandwidth) {
      toggleBandwidth.addEventListener('click', () => {
        const isCollapsed = chipRowBandwidth.classList.contains('chip-row--collapsed');
        chipRowBandwidth.classList.toggle('chip-row--collapsed', !isCollapsed);
        toggleBandwidth.classList.toggle('active', isCollapsed);
        toggleBandwidth.setAttribute('aria-pressed', String(isCollapsed));
        if (!isCollapsed) {
          selectedFilters.bandwidths.clear();
          applyFilter();
        }
        toggleBandwidth.classList.add('btn--blurred');
        forceBlur(toggleBandwidth);
      });
    }
    if (toggleSensitivity && chipRowSensitivity) {
      toggleSensitivity.addEventListener('click', () => {
        const isCollapsed = chipRowSensitivity.classList.contains('chip-row--collapsed');
        chipRowSensitivity.classList.toggle('chip-row--collapsed', !isCollapsed);
        toggleSensitivity.classList.toggle('active', isCollapsed);
        toggleSensitivity.setAttribute('aria-pressed', String(isCollapsed));
        if (!isCollapsed) {
          selectedFilters.sensitivities.clear();
          applyFilter();
        }
        toggleSensitivity.classList.add('btn--blurred');
        forceBlur(toggleSensitivity);
      });
    }
  }

  /**
   * Блокировка overscroll на touch: при достижении края предотвращаем передачу жеста браузеру
   */
  function bindTouchOverscrollPrevention(el) {
    let touchStartX = 0;
    el.addEventListener('touchstart', (e) => {
      touchStartX = e.touches[0].clientX;
    }, { passive: true });
    el.addEventListener('touchmove', (e) => {
      const maxScroll = el.scrollWidth - el.clientWidth;
      if (maxScroll <= 0) return;
      const deltaX = e.touches[0].clientX - touchStartX;
      const atLeft = el.scrollLeft <= 2;
      const atRight = el.scrollLeft >= maxScroll - 2;
      if ((atLeft && deltaX > 0) || (atRight && deltaX < 0)) {
        e.preventDefault();
      }
      touchStartX = e.touches[0].clientX;
    }, { passive: false });
  }

  /**
   * Горизонтальный скролл колёсиком мыши на десктопе
   */
  function bindHorizontalScroll() {
    document.querySelectorAll('.chip-scroll').forEach((el) => {
      el.addEventListener('wheel', (e) => {
        if (e.deltaY !== 0 && el.scrollWidth > el.clientWidth) {
          e.preventDefault();
          el.scrollLeft += e.deltaY;
        }
      }, { passive: false });
      bindTouchOverscrollPrevention(el);
    });
  }

  /**
   * При касании вне чипсов и тумблеров — снимаем chip--blurred, btn--blurred (сброс «залипшего» hover на мобильных)
   */
  function bindChipBlurReset() {
    const handler = (e) => {
      if (!e.target.closest('.chip') && !e.target.closest('.btn--toggle')) {
        document.querySelectorAll('.chip.chip--blurred').forEach((c) => c.classList.remove('chip--blurred'));
        document.querySelectorAll('.btn--toggle.btn--blurred').forEach((b) => b.classList.remove('btn--blurred'));
      }
    };
    document.addEventListener('touchstart', handler, { passive: true });
    document.addEventListener('click', handler);
  }

  /**
   * Обработка кликов по чипсам — переключение выбора (toggle)
   * Категория определяется по родительскому ряду
   */
  function bindChipClicks() {
    document.querySelectorAll('.chip').forEach((btn) => {
      btn.replaceWith(btn.cloneNode(true));
    });
    document.querySelectorAll('.chip').forEach((btn) => {
      btn.addEventListener('click', () => {
        const set = getFilterSetForChip(btn);
        const filter = btn.dataset.filter;
        if (!set || !filter) return;
        if (set.has(filter)) {
          set.delete(filter);
        } else {
          set.add(filter);
        }
        if (set.has(filter)) {
          btn.classList.add('chip--active');
          btn.classList.remove('chip--blurred');
        } else {
          btn.classList.remove('chip--active');
          btn.classList.add('chip--blurred');
        }
        forceBlur(btn);
        applyFilter();
      });
    });
  }

  /**
   * Применение фильтра и перерисовка
   */
  function applyFilter() {
    const freqInput = searchInput ? searchInput.value.trim() : '';
    const group = groupSelect ? groupSelect.value : '';
    let base = allEntries;
    if (group) {
      base = base.filter((e) => (e.groupName || '(Без группы)') === group);
    }
    currentGroupEntries = base;
    if (lastRenderedGroup !== group) {
      lastRenderedGroup = group;
      selectedFilters.satellites.clear();
      selectedFilters.bandwidths.clear();
      selectedFilters.sensitivities.clear();
      renderFilterChips(base);
    }
    let result = filterByButtons(base);
    result = filterByFrequency(result, freqInput);
    filteredEntries = result;
    renderCards(filteredEntries, base.length);
    updateChipActiveStates();
  }

  /**
   * Загрузка XML и инициализация
   */
  async function loadData() {
    // TLE нужны уже списку: по ним считается долгота спутников в карточках и чипсах.
    // Без TLE (нет сети и кеша) список работает как раньше, только без долготы и возраста.
    const tleReady = (window.SatContactTle
      ? window.SatContactTle.loadTle()
      : Promise.reject(new Error('нет модуля TLE'))
    ).then(() => true, (err) => {
      console.warn('TLE не загружены, долгота спутников не показывается:', err);
      return false;
    });

    // Какая частота «Меридиана» на каком месте орбиты действует. Без правила в списке — записи как в файле частот.
    let orbitRules = null;
    const rulesReady = freqNow ? freqNow.loadRules().then((rules) => { orbitRules = rules; }) : null;

    try {
      const res = await fetch(DATA_URL);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const xmlText = await res.text();
      const entries = parseXml(xmlText);

      // Коротко ждём TLE, чтобы чипсы сразу встали по долготе и не прыгали, и правило частот по орбите
      await Promise.race([Promise.all([tleReady, rulesReady]), new Promise((resolve) => setTimeout(resolve, TLE_WAIT_MS))]);
      allEntries = freqNow ? freqNow.splitByOrbit(entries, orbitRules) : entries;
      filteredEntries = [...allEntries];

      renderGroupSelect();
      bindControlPanel();
      bindHorizontalScroll();
      bindChipBlurReset();
      applyFilter();
      bindSearchInput();

      // Таймер запускается в любом случае: без TLE он ждёт их появления (см. startDynamicLabelsTimer)
      tleReady.then((ok) => {
        if (ok) onTleAvailable(); // порядок чипсов по долготе, если TLE пришли после отрисовки
        startDynamicLabelsTimer();
      });
    } catch (err) {
      console.error('Load error:', err);
      if (statusText) statusText.textContent = `Ошибка загрузки: ${err.message}`;
      if (cardList) cardList.innerHTML = '';
      if (emptyState) {
        emptyState.hidden = false;
        emptyState.innerHTML = '<p>Не удалось загрузить data/Frequencies.xml. Проверьте путь и доступность файла.</p>';
      }
    }
  }

  /**
   * Обработка ввода частоты (только цифры, без точек/запятых)
   */
  function bindSearchInput() {
    if (!searchInput) return;
    searchInput.addEventListener('input', () => {
      searchInput.value = searchInput.value.replace(/\D/g, '');
      applyFilter();
    });
    searchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        searchInput.value = '';
        searchInput.blur(); // до фильтра: пока поле в фокусе, браузер по-своему правит прокрутку при раскладке
        applyFilter();
      }
    });
  }

  function isInAppBrowser() {
    var ua = navigator.userAgent || '';
    if (/FBAN|FBAV|FB_IAB|Instagram|Line\/|Twitter|Snapchat|WhatsApp|Telegram/i.test(ua)) return true;
    if (/; wv\)/.test(ua)) return true;
    if (/iPhone|iPad|iPod/.test(ua) && /AppleWebKit/.test(ua) && !/Safari\//.test(ua)) return true;
    return false;
  }

  function isNewsDismissed() {
    try { return localStorage.getItem('satcontact_news_dismissed') === CACHE_VERSION; }
    catch (e) { return false; }
  }
  function dismissNews() {
    try { localStorage.setItem('satcontact_news_dismissed', CACHE_VERSION); }
    catch (e) {}
  }

  function init() {
    if (isInAppBrowser()) {
      var overlay = document.getElementById('inappOverlay');
      if (overlay) overlay.hidden = false;
      return;
    }

    if (navigator.storage && navigator.storage.persist) {
      navigator.storage.persist();
    }

    searchInput = document.getElementById('searchInput');
    cardList = document.getElementById('cardList');
    emptyState = document.getElementById('emptyState');
    statusText = document.getElementById('statusText');
    groupSelect = document.getElementById('groupSelect');
    chipAll = document.getElementById('chipAll');
    chipRowSatellites = document.getElementById('chipRowSatellites');
    chipRowBandwidth = document.getElementById('chipRowBandwidth');
    chipRowSensitivity = document.getElementById('chipRowSensitivity');
    toggleBandwidth = document.getElementById('toggleBandwidth');
    toggleSensitivity = document.getElementById('toggleSensitivity');

    header = document.getElementById('header');
    main = document.querySelector('.main');
    mapView = document.getElementById('mapView');
    mapBack = document.getElementById('mapBack');
    mapTitle = document.getElementById('mapTitle');
    mapHud = document.getElementById('mapHud');
    mapFreqRibbon = document.getElementById('mapFreqRibbon');
    arView = document.getElementById('arView');
    newsView = document.getElementById('newsView');

    const newsBtn = document.getElementById('newsBtn');
    if (newsBtn) {
      if (!isNewsDismissed()) newsBtn.classList.add('btn--news-updated');
      newsBtn.addEventListener('click', () => {
        if (newsBtn.classList.contains('btn--news-updated')) {
          newsBtn.classList.remove('btn--news-updated');
          dismissNews();
        }
        openNewsView();
      });
    }

    bindCardActionButtons();
    bindMapButtons();
    bindMapFocusRibbon();
    window.addEventListener('resize', updateRibbonBottomOffset);
    window.addEventListener('resize', checkCardsWidth);
    loadData();

  }

  window.getSatContactFilteredEntries = function () {
    return filteredEntries.slice();
  };

  window.closeArView = closeArView;
  window.closeNewsView = closeNewsView;
  window.openLandmarkPicker = openLandmarkPicker;

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
