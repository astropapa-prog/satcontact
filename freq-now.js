/**
 * SatContact — частота «прямо сейчас»: доплер у движущихся спутников и частота «Меридиана» по месту на орбите.
 * Здесь только счёт и слова, в карточки и ленту их вписывает app.js. Сами частоты — всегда из Frequencies.xml,
 * множитель доплера и место на витке — из tle.js, какая частота где действует — из data/orbit-phases.json.
 */
(function () {
  'use strict';

  const RULES_URL = 'data/orbit-phases.json';
  const AMATEUR_GROUP = 'Радиолюбительские'; // поправка передачи — только у этой группы

  /**
   * Правило «какая частота на каком месте орбиты». Не загрузилось или испорчено — null: список останется
   * таким, как в Frequencies.xml.
   */
  async function loadRules() {
    try {
      const res = await fetch(window.SatContactResolveUrl(RULES_URL));
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const rules = await res.json();
      const word = (s) => typeof s === 'string' && s.trim() !== '';
      const minutes = (n) => typeof n === 'number' && n >= 0 && n < 360; // полвитка — 6 часов
      const ok = rules && rules.records && ['rise', 'apogee', 'america'].every((k) => word(rules.records[k]))
        && minutes(rules.transitionMin) && minutes(rules.perigeeMin)
        && Array.isArray(rules.satellites) && rules.satellites.length > 0
        && rules.satellites.every((s) => s && /^\d+$/.test(s.norad) && word(s.name) && minutes(s.switchMin));
      if (!ok) throw new Error('не тот вид файла');
      return rules;
    } catch (e) {
      console.warn('Правило частот по месту на орбите не загружено, записи — как в файле частот:', e);
      return null;
    }
  }

  /**
   * Записи-фазы из правила (три на всех) → по одной записи на спутник, на месте первой из них. Чего-то не
   * хватает — записи нет, она не одна или номера спутников в файле частот и в правиле разные — список прежний.
   */
  function splitByOrbit(entries, rules) {
    if (!rules) return entries;
    const phases = {};
    for (const key of ['rise', 'apogee', 'america']) {
      const words = rules.records[key].trim().toUpperCase();
      const found = entries.filter((e) => e.name.toUpperCase().includes(words));
      if (found.length !== 1) return entries;
      phases[key] = found[0];
    }
    const used = [phases.rise, phases.apogee, phases.america];
    const ids = (list) => list.slice().sort().join();
    const known = ids(rules.satellites.map((s) => s.norad));
    if (new Set(used).size !== 3 || used.some((e) => ids(e.noradIds) !== known)) return entries;

    const bySatellite = rules.satellites.map((s) => ({
      name: `${s.name} [${s.norad}]`,
      cleanName: s.name,
      groupName: phases.rise.groupName,
      noradIds: [String(s.norad)],
      records: used,
      orbit: {
        phases: phases,
        switchMin: s.switchMin,
        transitionMin: rules.transitionMin,
        perigeeMin: rules.perigeeMin
      }
    }));
    const first = entries.findIndex((e) => used.includes(e));
    const rest = entries.filter((e) => !used.includes(e));
    rest.splice(first, 0, ...bySatellite);
    return rest;
  }

  /** Карточке нужны строки «сейчас»: спутник один, и он движется по небу (не геостационар) или частота — по орбите. */
  function isMoving(entry) {
    if (entry.orbit) return true;
    const tle = window.SatContactTle;
    const ids = entry.noradIds || [];
    if (ids.length !== 1 || !tle || !tle.getCache()) return false;
    return tle.getCache().has(ids[0]) && !tle.isGeoLike(ids[0]);
  }

  function mhz(hz) {
    return (hz / 1e6).toFixed(3);
  }

  /**
   * Какая из частот спутника действует: { record, text }. record — запись Frequencies.xml, null — частоты нет.
   * Над Евразией до переключения — rise, после него и до конца витка — apogee; над Америкой — america.
   */
  function orbitPhase(entry, date) {
    const { phases, switchMin, transitionMin, perigeeMin } = entry.orbit;
    const tle = window.SatContactTle;
    const at = tle ? tle.getOrbitPlace(entry.noradIds[0], date) : null;
    if (!at) return { record: null, text: 'нет TLE: ' + entry.records.map((r) => mhz(r.frequency)).join('/') };
    if (Math.min(at.fromPerigee, at.toPerigee) < perigeeMin) return { record: null, text: 'у перигея, частоты нет' };
    if (at.apogeeLon < 0) return { record: phases.america, text: 'над Америкой' };
    const toSwitch = at.toApogee - switchMin;
    const record = toSwitch > 0 ? phases.rise : phases.apogee;
    if (Math.abs(toSwitch) < transitionMin) {
      return { record: record, text: 'переход: ' + mhz(phases.rise.frequency) + ' или ' + mhz(phases.apogee.frequency) };
    }
    if (toSwitch > 0) return { record: record, text: 'поднимается над Евразией' };
    return { record: record, text: at.toApogee > 0 ? 'апогей над Евразией' : 'спускается над Евразией' };
  }

  /** Частота с поправкой: { mhz: '145.9032', shift: '+3.2' } — МГц и сдвиг в кГц. */
  function shifted(hz, factor) {
    const khz = (hz * factor - hz) / 1000;
    const size = Math.abs(khz).toFixed(1);
    return { mhz: (hz * factor / 1e6).toFixed(4), shift: (khz < 0 && size !== '0.0' ? '−' : '+') + size };
  }

  /**
   * Что показать у записи прямо сейчас.
   * @param {object} entry - запись списка
   * @param {{ latitude, longitude, altitude? } | null} place - где человек; null — неизвестно
   * @param {Date} date
   * @returns {{ record: object|null, phase: string, note: string, rx: object|null, tx: object|null }}
   *   record — запись Frequencies.xml, чья частота действует (null — частоты нет); phase — место на орбите словами;
   *   note — почему частоты с поправкой нет: 'place' — неизвестно место человека, 'below' — спутник за горизонтом; rx, tx — приём и передача сейчас ({ mhz, shift })
   */
  function describe(entry, place, date) {
    const out = { record: entry, phase: '', note: '', rx: null, tx: null };
    if (entry.orbit) {
      const phase = orbitPhase(entry, date);
      out.record = phase.record;
      out.phase = phase.text;
    }
    const tle = window.SatContactTle;
    const id = (entry.noradIds || [])[0];
    if (!isMoving(entry) || !tle || !tle.getCache() || !tle.getCache().has(id)) return out;
    if (!place) {
      out.note = 'place';
      return out;
    }
    const doppler = tle.getDoppler(id, place, date);
    if (!doppler) return out;
    if (doppler.elevation < 0) {
      out.note = 'below';
      return out;
    }
    if (!out.record) return out;
    out.rx = shifted(out.record.frequency, doppler.factor);
    if (hasTxNow(entry)) out.tx = shifted(out.record.txFreq * 1e6, 1 / doppler.factor);
    return out;
  }

  /** Поправка передачи считается у любительских спутников; у прочих передача остаётся, как записана. */
  function hasTxNow(entry) {
    return entry.groupName === AMATEUR_GROUP && !!entry.txFreq;
  }

  window.SatContactFreqNow = { loadRules, splitByOrbit, isMoving, hasTxNow, describe };
})();
