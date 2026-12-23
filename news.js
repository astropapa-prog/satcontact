/**
 * SatContact — Module 4 (News: Board + Chat)
 * Vanilla JS, PWA-ready
 */
(function () {
  'use strict';

  // ═══════════════════════════════════════════
  // CONFIGURATION
  // ═══════════════════════════════════════════
  const S3_ENDPOINT = 'https://s3.eu-central-003.backblazeb2.com';
  const CHAT_BUCKET = 'satcontact-chat';
  const PUBLIC_URL  = 'https://f003.backblazeb2.com/file/satcontact-chat';
  const BOARD_PATH  = 'data/board.html';

  const B2_KEY_ID  = '003a862a1ffe1780000000002';
  const B2_APP_KEY = 'K003p3mK5LUuCKzLFEk3KZ5PJ6wTQkE';

  const MAX_IMAGE_SIZE   = 5 * 1024 * 1024;
  const MAX_VIDEO_SIZE   = 25 * 1024 * 1024;
  const MAX_ATTACH_SIZE  = 5 * 1024 * 1024;
  const IMAGE_MAX_DIM    = 1280;
  const IMAGE_QUALITY    = 0.75;
  const MSG_MAX_LENGTH   = 2000;
  const LISTING_CACHE_TTL = 30000;
  const POLL_INTERVAL     = 30000;
  const INACTIVITY_TIMEOUT = 300000;
  const MESSAGES_PER_PAGE = 30;
  const MESSAGES_LOAD_MORE = 20;

  const LS_CALLSIGN_KEY   = 'satcontact_news_callsign';
  const LS_HASH_KEY       = 'satcontact_news_hash';
  const SS_LISTING_KEY    = 'satcontact_chat_listing';

  // ═══════════════════════════════════════════
  // STATE
  // ═══════════════════════════════════════════
  let chatClient = null;
  let callsign = '';
  let userHash = '';
  let allFileNames = [];
  let loadedMessages = [];
  let renderedSet = new Set();
  let pollTimer = null;
  let pendingMedia = null;
  let pendingAttach = null;
  let editingFilename = null;
  let isInitialized = false;
  let isLoadingMore = false;
  let boardLoaded = false;
  let boardLoadInFlight = null;
  let chatLoaded = false;
  let pendingReply = null;
  let activeFilter = 'all';
  let allDmFiles = [];
  let loadedDmMessages = [];
  let allMessagesLoaded = false;
  let allDmsLoaded = false;
  let inactivityTimer = null;
  let lastListedKey = '';
  let eventsBound = false;
  let activeTab = 'board';      // открытая вкладка страницы: 'board', 'chat' или 'more'
  let chatPaused = false;       // опрос чата остановлен после 5 минут без действий
  let resumeListing = null;     // идущий полный листинг после паузы: отправка сообщения ждёт его конца
  let feedLoads = 0;            // сколько загрузок ленты идёт сейчас (первое открытие «Чата», «Обновить»)

  // ═══════════════════════════════════════════
  // DOM REFERENCES
  // ═══════════════════════════════════════════
  let els = {};

  // ═══════════════════════════════════════════
  // PUBLIC API
  // ═══════════════════════════════════════════
  window.initNews = initNews;
  window.cleanupNews = cleanupNews;

  // ═══════════════════════════════════════════
  // LIFECYCLE
  // ═══════════════════════════════════════════
  function initNews() {
    if (isInitialized) return;
    isInitialized = true;
    boardLoaded = false;
    chatLoaded = false;

    els = {
      body:           document.getElementById('newsBody'),
      tabs:           document.getElementById('newsTabs'),
      boardTab:       document.getElementById('newsBoardToggle'),
      chatTab:        document.getElementById('newsChatToggle'),
      moreTab:        document.getElementById('newsMoreToggle'),
      morePanel:      document.getElementById('newsMore'),
      boardContent:   document.getElementById('boardContent'),
      chatContent:    document.getElementById('chatContent'),
      chatSection:    document.getElementById('newsChat'),
      chatFeed:       document.getElementById('chatFeed'),
      chatLoader:     document.getElementById('chatLoader'),
      chatEmpty:      document.getElementById('chatEmpty'),
      chatPaused:     document.getElementById('chatPaused'),
      authModal:      document.getElementById('newsAuthModal'),
      authClose:      document.getElementById('newsAuthClose'),
      callsignInput:  document.getElementById('newsCallsignInput'),
      passwordInput:  document.getElementById('newsPasswordInput'),
      authError:      document.getElementById('newsAuthError'),
      callsignBtn:    document.getElementById('newsCallsignBtn'),
      inputBar:       document.getElementById('newsInputBar'),
      textInput:      document.getElementById('newsTextInput'),
      sendBtn:        document.getElementById('newsSendBtn'),
      mediaBtn:       document.getElementById('newsMediaBtn'),
      attachBtn:      document.getElementById('newsAttachBtn'),
      mediaInput:     document.getElementById('newsMediaInput'),
      attachInput:    document.getElementById('newsAttachInput'),
      preview:        document.getElementById('newsPreview'),
      previewName:    document.getElementById('newsPreviewName'),
      previewSize:    document.getElementById('newsPreviewSize'),
      previewRemove:  document.getElementById('newsPreviewRemove'),
      editModal:      document.getElementById('newsEditModal'),
      editText:       document.getElementById('newsEditText'),
      editCancel:     document.getElementById('newsEditCancel'),
      editSave:       document.getElementById('newsEditSave'),
      back:           document.getElementById('newsBack'),
      refresh:        document.getElementById('newsRefresh'),
      settings:       document.getElementById('newsSettings'),
      chatFilters:    document.getElementById('chatFilters'),
      replyPreview:   document.getElementById('newsReplyPreview'),
      replyAuthor:    document.getElementById('newsReplyAuthor'),
      replyText:      document.getElementById('newsReplyText'),
      replyBadge:     document.getElementById('newsReplyBadge'),
      replyClose:     document.getElementById('newsReplyClose'),
    };

    chatClient = new AwsClient({
      accessKeyId: B2_KEY_ID,
      secretAccessKey: B2_APP_KEY,
      region: 'eu-central-003',
      service: 's3'
    });

    // Вход на страницу всегда открывает «Доску»: прежний выбор вкладки не запоминается,
    // чат не трогает сервер, пока его вкладку не откроют
    showTab('board');
    loadBoard();
    setChatPaused(false);
    if (els.replyPreview) els.replyPreview.hidden = true;
    if (els.preview) els.preview.hidden = true;

    checkAuth();
    bindEvents();
  }

  function cleanupNews() {
    stopPolling();
    stopInactivityTimer();
    setChatPaused(false);
    if (els.chatFeed) els.chatFeed.innerHTML = '';
    allFileNames = [];
    loadedMessages = [];
    renderedSet.clear();
    // «Назад» при открытом фильтре «Личные»: фильтр ниже сбрасывается на «Все», поэтому набранный в «Личных» текст
    // убирается — иначе после нового входа на страницу он ушёл бы публичным сообщением
    if (activeFilter === 'dm') clearDraft();
    dropPersonalDraft();
    pendingMedia = null;
    pendingAttach = null;
    editingFilename = null;
    isInitialized = false;
    isLoadingMore = false;
    boardLoaded = false;
    chatLoaded = false;
    activeFilter = 'all';
    // Подсветка кнопок фильтра — как сам фильтр. Иначе после возврата в модуль подсвечены «Личные»,
    // а набранный там текст уходит публичным сообщением.
    document.querySelectorAll('.news-view__filter-btn').forEach(function (btn) {
      btn.classList.toggle('news-view__filter-btn--active', btn.dataset.filter === 'all');
    });
    allDmFiles = [];
    loadedDmMessages = [];
    allMessagesLoaded = false;
    allDmsLoaded = false;
    pendingReply = null;
    lastListedKey = '';
  }

  // ═══════════════════════════════════════════
  // BOARD
  // ═══════════════════════════════════════════
  async function loadBoard() {
    if (!els.boardContent) return;
    if (boardLoadInFlight) return boardLoadInFlight;

    var p = (async function () {
      boardLoaded = true;
      try {
        var res = await fetch(BOARD_PATH);
        if (!res.ok) throw new Error('HTTP ' + res.status);
        var html = await res.text();
        els.boardContent.innerHTML = html;
      } catch (err) {
        if (!els.boardContent.innerHTML || els.boardContent.innerHTML.includes('Загрузка')) {
          els.boardContent.innerHTML = '<p style="color:var(--text-secondary)">Доска объявлений недоступна</p>';
        }
      }
    })();

    boardLoadInFlight = p.finally(function () {
      boardLoadInFlight = null;
    });

    return boardLoadInFlight;
  }

  // ═══════════════════════════════════════════
  // TABS
  // ═══════════════════════════════════════════
  // Три вкладки: «Доска», «Чат» и третья — пустая заготовка. На экране всегда одна панель.
  function tabParts() {
    return [
      { name: 'board', tab: els.boardTab, panel: els.body },
      { name: 'chat',  tab: els.chatTab,  panel: els.chatSection },
      { name: 'more',  tab: els.moreTab,  panel: els.morePanel }
    ];
  }

  // Показать вкладку: подсветка, роли для чтения с экрана, панель. Данные не грузит — это делает selectTab.
  function showTab(name) {
    tabParts().forEach(function (part) {
      var on = part.name === name;
      if (part.tab) {
        part.tab.classList.toggle('news-view__tab--active', on);
        part.tab.setAttribute('aria-selected', on ? 'true' : 'false');
        part.tab.setAttribute('tabindex', on ? '0' : '-1');
      }
      if (part.panel) part.panel.hidden = !on;
    });
    activeTab = name;
    updateFiltersVisibility();
  }

  // Человек выбрал вкладку. Повторное нажатие открытой вкладки ничего не делает.
  function selectTab(name) {
    if (name === activeTab) return;
    if (!tabParts().some(function (part) { return part.name === name; })) return;
    if (activeTab === 'chat') leaveChat();
    showTab(name);
    if (name === 'board') loadBoard();
    if (name === 'chat') enterChat();
  }

  // Вкладка «Чат» открыта: первый раз — загрузка ленты, повторно — полный листинг (если загрузка ленты ещё
  // идёт, он не начинается — см. checkForNewMessagesFull); опрос идёт
  function enterChat() {
    if (!chatLoaded) {
      chatLoaded = true;
      fetchAndRenderFeed();
    } else {
      checkForNewMessagesFull();
    }
    startPolling();
    resetInactivityTimer();
  }

  // Ушли с вкладки «Чат»: опрос встаёт, сервер больше не запрашивается
  function leaveChat() {
    clearPendingOnLeave();
    stopPolling();
    stopInactivityTimer();
    setChatPaused(false);
  }

  // Закрытая вкладка «Чат» прячет превью ответа и файла — значит, сбрасываются и сами выбранный ответ, адресат и
  // приложенный файл: иначе следующее сообщение ушло бы ответом, личным или с файлом, которых уже не видно
  function clearPendingOnLeave() {
    dropPersonalDraft();
    clearPending();
    updateSendBtnState();
  }

  // Выбран личный адресат (🔒 или ответ на личное сообщение), и его сбрасывает не сам человек — уход с вкладки
  // «Чат» или кнопка «Назад»: набранный для него текст убирается вместе с адресатом. Иначе после возврата тот же
  // текст ушёл бы публичным сообщением. Публичный ответ и текст без адресата остаются в поле, как были.
  function dropPersonalDraft() {
    if (pendingReply && pendingReply.isDm) clearDraft();
  }

  // Убрать набранный текст из поля ввода
  function clearDraft() {
    if (!els.textInput) return;
    els.textInput.value = '';
    els.textInput.style.height = '';
  }

  // Чат открыт и страница новостей на экране
  function isChatOpen() {
    return isInitialized && activeTab === 'chat';
  }

  // Фильтры чата видны только после входа и только на вкладке «Чат»
  function updateFiltersVisibility() {
    if (els.chatFilters) els.chatFilters.hidden = !(userHash && activeTab === 'chat');
  }

  // ═══════════════════════════════════════════
  // AUTH
  // ═══════════════════════════════════════════
  function checkAuth() {
    try {
      callsign = localStorage.getItem(LS_CALLSIGN_KEY) || '';
      userHash = localStorage.getItem(LS_HASH_KEY) || '';
    } catch (e) { /* */ }

    if (callsign && userHash) {
      unlockInput();
    } else {
      lockInput();
    }
  }

  async function setCallsign(name, password) {
    const trimmed = name.trim().toUpperCase();
    if (!trimmed) return;
    const hash = await computeHash(trimmed + ':' + password);
    callsign = trimmed;
    userHash = hash;
    try {
      localStorage.setItem(LS_CALLSIGN_KEY, callsign);
      localStorage.setItem(LS_HASH_KEY, userHash);
    } catch (e) { /* */ }
    if (els.authModal) els.authModal.hidden = true;
    unlockInput();
  }

  function unlockInput() {
    if (els.textInput) els.textInput.disabled = false;
    if (els.sendBtn) els.sendBtn.disabled = false;
    if (els.mediaBtn) els.mediaBtn.disabled = false;
    if (els.attachBtn) els.attachBtn.disabled = false;
    if (els.textInput) els.textInput.placeholder = 'Сообщение...';
    updateFiltersVisibility();
    // Кнопка входа и после входа — человечек: шестерёнка на сайте одна, у входа на страницу новостей
    if (els.settings) { els.settings.textContent = '\uD83D\uDC64'; els.settings.setAttribute('aria-label', 'Настройки'); }
    updateSendBtnState();
  }

  function lockInput() {
    if (els.textInput) { els.textInput.disabled = true; els.textInput.placeholder = 'Введите позывной для отправки'; }
    if (els.sendBtn) els.sendBtn.disabled = true;
    if (els.mediaBtn) els.mediaBtn.disabled = true;
    if (els.attachBtn) els.attachBtn.disabled = true;
    updateFiltersVisibility();
    if (els.settings) { els.settings.textContent = '\uD83D\uDC64'; els.settings.setAttribute('aria-label', 'Регистрация'); }
  }

  function showAuthModal() {
    if (!els.authModal) return;
    els.authModal.hidden = false;
    if (els.callsignInput) {
      els.callsignInput.value = callsign || '';
      setTimeout(() => els.callsignInput.focus(), 100);
    }
    if (els.passwordInput) els.passwordInput.value = '';
    if (els.authError) els.authError.hidden = true;
  }

  // Закрыть окно входа без входа: кнопка «✕», нажатие мимо окна, Escape — и у того, кто ещё не входил.
  // Вход не выполняется: поле ввода чата остаётся, каким было.
  function hideAuthModal() {
    if (els.authModal) els.authModal.hidden = true;
  }

  async function computeHash(str) {
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
    return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('').substring(0, 8);
  }

  function hashToColor(hash) {
    if (!isHexHash(hash)) return 'var(--accent)'; // хеша нет или он не хеш — цвет по умолчанию
    var h = parseInt(hash.substring(0, 3), 16) % 360;
    var s = 40 + (parseInt(hash.substring(3, 5), 16) % 40);
    var l = 55 + (parseInt(hash.substring(5, 7), 16) % 20);
    return 'hsl(' + h + ', ' + s + '%, ' + l + '%)';
  }

  var blockieCache = {};

  function createBlockie(hash, size) {
    if (blockieCache[hash]) return blockieCache[hash];
    size = size || 32;

    var seed = parseInt(hash, 16);
    function xorshift() {
      seed ^= seed << 13;
      seed ^= seed >> 17;
      seed ^= seed << 5;
      return (seed >>> 0) / 4294967296;
    }

    function randColor() {
      var h = Math.floor(xorshift() * 360);
      var s = 40 + Math.floor(xorshift() * 40);
      var l = 45 + Math.floor(xorshift() * 30);
      return 'hsl(' + h + ',' + s + '%,' + l + '%)';
    }

    var bgColor = randColor();
    var mainColor = randColor();
    var accentColor = randColor();

    var grid = 8;
    var half = grid / 2;
    var data = [];
    for (var i = 0; i < grid * half; i++) {
      var v = Math.floor(xorshift() * 3);
      data.push(v);
    }

    var canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    var ctx = canvas.getContext('2d');
    var cell = size / grid;

    ctx.fillStyle = bgColor;
    ctx.fillRect(0, 0, size, size);

    for (var y = 0; y < grid; y++) {
      for (var x = 0; x < half; x++) {
        var val = data[y * half + x];
        if (val === 0) continue;
        ctx.fillStyle = val === 1 ? mainColor : accentColor;
        ctx.fillRect(x * cell, y * cell, cell, cell);
        ctx.fillRect((grid - 1 - x) * cell, y * cell, cell, cell);
      }
    }

    var url = canvas.toDataURL();
    blockieCache[hash] = url;
    return url;
  }

  // ═══════════════════════════════════════════
  // LISTING & FETCHING
  // ═══════════════════════════════════════════
  function sortByTimestamp(arr) {
    arr.sort(function (a, b) {
      var ta = parseInt(a.replace('messages/', '').split('-')[0], 10) || 0;
      var tb = parseInt(b.replace('messages/', '').split('-')[0], 10) || 0;
      return ta - tb;
    });
  }

  async function fetchFileList(useCache, incremental) {
    if (useCache) {
      try {
        var raw = sessionStorage.getItem(SS_LISTING_KEY);
        if (raw) {
          var cached = JSON.parse(raw);
          if (Date.now() - cached.ts < LISTING_CACHE_TTL) {
            if (cached.dmFiles) allDmFiles = cached.dmFiles;
            if (cached.lastKey) lastListedKey = cached.lastKey;
            return cached.files;
          }
        }
      } catch (e) { /* */ }
    }

    var allKeys = [];
    if (incremental && lastListedKey) {
      var url = S3_ENDPOINT + '/' + CHAT_BUCKET
        + '?list-type=2&prefix=messages/&max-keys=100&start-after='
        + encodeURIComponent(lastListedKey);
      var res = await chatClient.fetch(url);
      if (!res.ok) throw new Error('ListObjects failed: ' + res.status);
      allKeys = parseS3ListXml(await res.text());
    } else {
      var continuationToken = null;
      var isTruncated = true;
      while (isTruncated) {
        var pUrl = S3_ENDPOINT + '/' + CHAT_BUCKET
          + '?list-type=2&prefix=messages/&max-keys=1000';
        if (continuationToken) {
          pUrl += '&continuation-token=' + encodeURIComponent(continuationToken);
        }
        var pRes = await chatClient.fetch(pUrl);
        if (!pRes.ok) throw new Error('ListObjects failed: ' + pRes.status);
        var xmlText = await pRes.text();
        var pageKeys = parseS3ListXml(xmlText);
        allKeys = allKeys.concat(pageKeys);
        var parsed = parseS3ListXmlMeta(xmlText);
        isTruncated = parsed.isTruncated;
        continuationToken = parsed.nextToken;
      }
    }

    var newMsgFiles = allKeys.filter(function (k) { return k.endsWith('-msg.json'); });
    var newDmFiles = allKeys.filter(function (k) { return k.endsWith('-dm.json'); });

    if (incremental && lastListedKey) {
      if (newMsgFiles.length > 0) {
        var existingMsg = new Set(allFileNames);
        var dedupedMsg = newMsgFiles.filter(function (f) { return !existingMsg.has(f); });
        if (dedupedMsg.length > 0) {
          allFileNames = allFileNames.concat(dedupedMsg);
          sortByTimestamp(allFileNames);
        }
      }
      if (newDmFiles.length > 0) {
        var existingDm = new Set(allDmFiles);
        var dedupedDm = newDmFiles.filter(function (f) { return !existingDm.has(f); });
        if (dedupedDm.length > 0) {
          allDmFiles = allDmFiles.concat(dedupedDm);
          sortByTimestamp(allDmFiles);
        }
      }
    } else {
      sortByTimestamp(newMsgFiles);
      sortByTimestamp(newDmFiles);
      allDmFiles = newDmFiles;
    }

    if (allKeys.length > 0) {
      var sorted = allKeys.slice().sort();
      var candidate = sorted[sorted.length - 1];
      if (!lastListedKey || candidate > lastListedKey) {
        lastListedKey = candidate;
      }
    }

    var resultFiles = incremental ? allFileNames : newMsgFiles;
    try {
      sessionStorage.setItem(SS_LISTING_KEY, JSON.stringify({
        ts: Date.now(),
        files: incremental ? allFileNames : newMsgFiles,
        dmFiles: allDmFiles,
        lastKey: lastListedKey
      }));
    } catch (e) { /* */ }

    return resultFiles;
  }

  async function fetchAndRenderFeed() {
    feedLoads++;
    if (els.chatLoader) els.chatLoader.hidden = false;
    if (els.chatEmpty) els.chatEmpty.hidden = true;

    try {
      allFileNames = await fetchFileList(true);
      // Пока шёл листинг, с вкладки «Чат» ушли: сообщения не читаются, лента загрузится при возврате
      if (!isChatOpen()) { chatLoaded = false; return; }
      const toLoad = allFileNames.slice(-MESSAGES_PER_PAGE);
      const messages = await Promise.all(toLoad.map(fetchMessage));
      loadedMessages = messages.filter(Boolean);
      renderMessages();
      scrollToBottom();
    } catch (err) {
      console.error('Feed load error:', err);
    } finally {
      feedLoads--;
      if (els.chatLoader) els.chatLoader.hidden = true;
    }
  }

  async function loadMoreMessages() {
    if (isLoadingMore) return;
    const loadedNames = new Set(loadedMessages.map(m => m._filename));
    const remaining = allFileNames.filter(f => !loadedNames.has(f));
    if (remaining.length === 0) return;

    isLoadingMore = true;
    const toLoad = remaining.slice(-MESSAGES_LOAD_MORE);

    const scrollEl = els.chatContent;
    const prevScrollHeight = scrollEl ? scrollEl.scrollHeight : 0;
    const prevScrollTop = scrollEl ? scrollEl.scrollTop : 0;

    try {
      const messages = await Promise.all(toLoad.map(fetchMessage));
      const valid = messages.filter(Boolean);
      loadedMessages = [...valid, ...loadedMessages];
      renderMessages();
      if (scrollEl) {
        scrollEl.scrollTop = prevScrollTop + (scrollEl.scrollHeight - prevScrollHeight);
      }
    } catch (err) {
      console.error('Load more error:', err);
    } finally {
      isLoadingMore = false;
    }
  }

  async function fetchMessage(filename) {
    const name = filename.replace('messages/', '');
    try {
      const res = await fetch(PUBLIC_URL + '/messages/' + name);
      if (!res.ok) return null;
      const msg = normalizeMessage(await res.json());
      if (!msg) return null;
      msg._filename = filename;
      msg._name = name;
      return msg;
    } catch (e) {
      return null;
    }
  }

  // ═══════════════════════════════════════════
  // RENDERING
  // ═══════════════════════════════════════════
  function renderMessages() {
    if (!els.chatFeed) return;
    els.chatFeed.innerHTML = '';
    renderedSet.clear();

    var filtered = getFilteredMessages();
    if (filtered.length === 0) {
      if (els.chatEmpty) {
        els.chatEmpty.hidden = false;
        els.chatEmpty.textContent = getEmptyMessage();
      }
      return;
    }
    if (els.chatEmpty) els.chatEmpty.hidden = true;

    filtered.forEach(function (msg) {
      var el = createMessageElement(msg);
      els.chatFeed.appendChild(el);
      renderedSet.add(msg._filename);
    });
  }

  function createMessageElement(msg) {
    const isOwn = msg.author_hash === userHash && userHash !== '';
    const div = document.createElement('div');
    div.className = 'news-msg' + (isOwn ? ' news-msg--own' : '');
    div.dataset.filename = msg._filename || '';

    // Сообщение из бакета — чужие данные: записать туда может любой. Каждое значение идёт в разметку
    // только через escapeHtml (и в текст, и в атрибут), адрес файла — только через mediaUrl.
    const msgText = asText(msg.text);
    let html = '';

    // Header: author + time
    html += '<div class="news-msg__header">';
    var blockieSrc = isHexHash(msg.author_hash) ? createBlockie(msg.author_hash, 32) : '';
    if (blockieSrc) {
      html += '<img class="news-msg__avatar" src="' + escapeHtml(blockieSrc) + '" width="24" height="24" alt="">';
    }
    var authorColor = hashToColor(msg.author_hash);
    html += '<span class="news-msg__author" style="color:' + escapeHtml(authorColor) + '">' + escapeHtml(asText(msg.author) || '???') + '</span>';
    html += '<span class="news-msg__time">' + escapeHtml(relativeTime(msg.ts)) + '</span>';
    html += '</div>';

    var quote = (msg.reply_to && typeof msg.reply_to === 'object') ? msg.reply_to : null;
    if (quote && asText(quote.author)) {
      var quoteColor = hashToColor(quote.hash);
      html += '<div class="news-msg__quote" style="border-left-color:' + escapeHtml(quoteColor) + '">';
      html += '<span class="news-msg__quote-author" style="color:' + escapeHtml(quoteColor) + '">' + escapeHtml(asText(quote.author)) + '</span>';
      html += '<span class="news-msg__quote-text">' + escapeHtml(asText(quote.text)) + '</span>';
      html += '</div>';
    }

    // Text
    if (msgText) {
      html += '<div class="news-msg__text">' + escapeHtml(msgText).replace(/\n/g, '<br>') + '</div>';
    }

    // Media: файл с негодным путём не показывается, само сообщение остаётся
    const m = Array.isArray(msg.media) ? msg.media[0] : null;
    const mediaSrc = (m && typeof m === 'object') ? mediaUrl(m.path) : '';
    if (mediaSrc) {
      html += '<div class="news-msg__media">';
      if (m.type === 'video') {
        html += '<video src="' + escapeHtml(mediaSrc) + '" controls preload="metadata" playsinline class="news-msg__video"></video>';
      } else {
        html += '<img src="' + escapeHtml(mediaSrc) + '" alt="' + escapeHtml(asText(m.name)) + '" loading="lazy" class="news-msg__image">';
      }
      html += '</div>';
    }

    // Attachments
    if (Array.isArray(msg.attachments)) {
      msg.attachments.forEach(a => {
        const attachHref = (a && typeof a === 'object') ? mediaUrl(a.path) : '';
        if (!attachHref) return;
        html += '<div class="news-msg__attachment">';
        html += '<a href="' + escapeHtml(attachHref) + '" download="' + escapeHtml(a.name) + '" class="news-msg__attachment-link">';
        html += '\uD83D\uDCCE ' + escapeHtml(a.name) + ' <span class="news-msg__attachment-size">(' + formatFileSize(a.size) + ')</span>';
        html += '</a></div>';
      });
    }

    // Edited mark
    if (msg.edited_at) {
      html += '<span class="news-msg__edited">(изменено)</span>';
    }

    if (userHash) {
      var snippetText = escapeHtml(msgText.substring(0, 25));
      html += '<div class="news-msg__reply-actions">';
      html += '<button type="button" class="news-msg__reply-btn"'
        + ' data-filename="' + escapeHtml(msg._filename || '') + '"'
        + ' data-author="' + escapeHtml(msg.author || '') + '"'
        + ' data-hash="' + escapeHtml(msg.author_hash || '') + '"'
        + ' data-text="' + snippetText + '"'
        + ' aria-label="Ответить">\u21A9\uFE0F</button>';
      if (!isOwn) {
        html += '<button type="button" class="news-msg__dm-btn"'
          + ' data-filename="' + escapeHtml(msg._filename || '') + '"'
          + ' data-author="' + escapeHtml(msg.author || '') + '"'
          + ' data-hash="' + escapeHtml(msg.author_hash || '') + '"'
          + ' data-text="' + snippetText + '"'
          + ' aria-label="В личку">\uD83D\uDD12</button>';
      }
      html += '</div>';
    }

    if (isOwn) {
      html += '<div class="news-msg__actions">';
      html += '<button type="button" class="news-msg__edit-btn" data-filename="' + escapeHtml(msg._filename || '') + '" aria-label="Изменить">\u270F\uFE0F</button>';
      html += '<button type="button" class="news-msg__delete-btn" data-filename="' + escapeHtml(msg._filename || '') + '" aria-label="Удалить">\uD83D\uDDD1\uFE0F</button>';
      html += '</div>';
    }

    div.innerHTML = html;
    return div;
  }

  function relativeTime(ts) {
    if (typeof ts !== 'number' || !isFinite(ts) || !ts) return '';
    const now = Date.now();
    const diff = now - ts;
    if (diff < 60000) return 'только что';
    if (diff < 3600000) return Math.floor(diff / 60000) + ' мин';
    if (diff < 86400000) return Math.floor(diff / 3600000) + ' ч';

    const d = new Date(ts);
    const months = ['янв', 'фев', 'мар', 'апр', 'май', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];
    const day = d.getDate();
    const month = months[d.getMonth()];
    const hours = String(d.getHours()).padStart(2, '0');
    const mins = String(d.getMinutes()).padStart(2, '0');

    const today = new Date();
    const yesterday = new Date(today);
    yesterday.setDate(yesterday.getDate() - 1);

    if (d.toDateString() === yesterday.toDateString()) return 'вчера, ' + hours + ':' + mins;
    return day + ' ' + month + ', ' + hours + ':' + mins;
  }

  function formatFileSize(bytes) {
    if (typeof bytes !== 'number' || !isFinite(bytes) || bytes <= 0) return '0 Б';
    if (bytes < 1024) return bytes + ' Б';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' КБ';
    return (bytes / (1024 * 1024)).toFixed(1) + ' МБ';
  }

  // Значение для вставки в разметку: в тексте и в атрибуте в двойных кавычках оно остаётся значением —
  // не может закрыть атрибут или тег и добавить свой. Кавычки экранируются тоже: значения из сообщений
  // чата стоят и в атрибутах (data-*, src, href, alt, download).
  function escapeHtml(str) {
    str = asText(str); // не строка и не число — пусто: приведение объекта к строке может сорваться
    if (!str) return '';
    return str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // Поле сообщения как текст: строка — как есть, число — его запись, всё остальное — пусто
  function asText(value) {
    if (typeof value === 'string') return value;
    if (typeof value === 'number' && isFinite(value)) return String(value);
    return '';
  }

  // Хеш автора — только шестнадцатеричные знаки (у настоящего хеша их 8)
  function isHexHash(hash) {
    return typeof hash === 'string' && /^[0-9a-fA-F]{7,16}$/.test(hash);
  }

  // Адрес файла сообщения. Годится только файл нашего бакета вида media/<имя>, где имя — из знаков,
  // которые даёт sanitizeFilename (латиница, цифры, точка, подчёркивание, дефис). Схема, слэш, «..»
  // вместо имени, ?, #, %, пробел — такого файла у сообщения нет: возвращается пустая строка.
  function mediaUrl(path) {
    if (typeof path !== 'string' || !/^media\/[A-Za-z0-9._-]+$/.test(path)) return '';
    if (/^media\/\.+$/.test(path)) return '';
    return PUBLIC_URL + '/' + path;
  }

  // Сообщение из бакета — чужие данные: записать туда может любой. Поля приводятся к ожидаемому виду,
  // остальное отбрасывается: поле не того вида (число, список, объект вместо строки) не обрывает ленту,
  // а файл с негодным путём у сообщения не числится. Не объект — не сообщение (null).
  function normalizeMessage(raw) {
    var objectOf = function (v) { return (v && typeof v === 'object' && !Array.isArray(v)) ? v : null; };
    var numberOf = function (v) { return (typeof v === 'number' && isFinite(v)) ? v : 0; };
    var filesOf = function (list, withType) {
      var out = [];
      if (!Array.isArray(list)) return out;
      list.forEach(function (item) {
        var f = objectOf(item);
        if (!f || !mediaUrl(f.path)) return;
        var size = numberOf(f.size);
        out.push(withType
          ? { type: f.type === 'video' ? 'video' : 'image', name: asText(f.name), path: f.path, size: size }
          : { name: asText(f.name), path: f.path, size: size });
      });
      return out;
    };
    var msg = objectOf(raw);
    if (!msg) return null;
    var reply = objectOf(msg.reply_to);
    var priv = objectOf(msg.private);
    return {
      v: numberOf(msg.v) || 1,
      author: asText(msg.author),
      author_hash: asText(msg.author_hash),
      text: asText(msg.text),
      media: filesOf(msg.media, true),
      attachments: filesOf(msg.attachments, false),
      ts: numberOf(msg.ts),
      edited_at: numberOf(msg.edited_at) || null,
      reply_to: reply ? {
        hash: asText(reply.hash),
        author: asText(reply.author),
        text: asText(reply.text),
        filename: asText(reply.filename)
      } : null,
      private: priv ? { to_hash: asText(priv.to_hash), to_author: asText(priv.to_author) } : null
    };
  }

  function scrollToBottom() {
    if (els.chatContent) {
      setTimeout(() => { els.chatContent.scrollTop = els.chatContent.scrollHeight; }, 50);
    }
  }

  // ═══════════════════════════════════════════
  // FILTERS & REPLIES
  // ═══════════════════════════════════════════
  function getFilteredMessages() {
    if (activeFilter === 'all') {
      return loadedMessages.filter(function (m) { return !m.private; });
    }
    if (activeFilter === 'replies') {
      var repliesToMe = loadedMessages.filter(function (m) {
        return !m.private && m.reply_to && m.reply_to.hash === userHash;
      });
      var originFilenames = new Set(repliesToMe.map(function (m) { return m.reply_to.filename; }));
      var myOriginals = loadedMessages.filter(function (m) { return originFilenames.has(m._filename); });
      var combined = new Map();
      myOriginals.forEach(function (m) { combined.set(m._filename, m); });
      repliesToMe.forEach(function (m) { combined.set(m._filename, m); });
      var result = Array.from(combined.values());
      result.sort(function (a, b) { return (a.ts || 0) - (b.ts || 0); });
      return result;
    }
    if (activeFilter === 'dm') {
      return loadedDmMessages.filter(function (m) {
        return m.author_hash === userHash || (m.private && m.private.to_hash === userHash);
      });
    }
    return loadedMessages;
  }

  function getEmptyMessage() {
    if (activeFilter === 'replies') return 'Пока нет ответов на ваши сообщения.';
    if (activeFilter === 'dm') return 'Пока нет личных сообщений.';
    return 'Пока нет сообщений. Будьте первым!';
  }

  async function ensureAllMessagesLoaded() {
    if (allMessagesLoaded) return;
    var loadedNames = new Set(loadedMessages.map(function (m) { return m._filename; }));
    var remaining = allFileNames.filter(function (f) { return !loadedNames.has(f); });
    if (remaining.length === 0) { allMessagesLoaded = true; return; }
    if (els.chatLoader) els.chatLoader.hidden = false;
    var msgs = await Promise.all(remaining.map(fetchMessage));
    var valid = msgs.filter(Boolean);
    loadedMessages = loadedMessages.concat(valid);
    loadedMessages.sort(function (a, b) { return (a.ts || 0) - (b.ts || 0); });
    allMessagesLoaded = true;
    if (els.chatLoader) els.chatLoader.hidden = true;
  }

  async function ensureAllDmsLoaded() {
    if (allDmsLoaded) return;
    if (allDmFiles.length === 0) { allDmsLoaded = true; return; }
    if (els.chatLoader) els.chatLoader.hidden = false;
    var msgs = await Promise.all(allDmFiles.map(fetchMessage));
    var valid = msgs.filter(Boolean);
    loadedDmMessages = valid.filter(function (m) {
      return m.author_hash === userHash || (m.private && m.private.to_hash === userHash);
    });
    loadedDmMessages.sort(function (a, b) { return (a.ts || 0) - (b.ts || 0); });
    allDmsLoaded = true;
    if (els.chatLoader) els.chatLoader.hidden = true;
  }

  async function setFilter(filter) {
    activeFilter = filter;
    document.querySelectorAll('.news-view__filter-btn').forEach(function (btn) {
      btn.classList.toggle('news-view__filter-btn--active', btn.dataset.filter === filter);
    });
    if (filter === 'replies') await ensureAllMessagesLoaded();
    if (filter === 'dm') await ensureAllDmsLoaded();
    renderMessages();
    if (filter === 'all') scrollToBottom();
    updateSendBtnState();
  }

  // Кому уйдёт ответ на личное сообщение: собеседнику этой переписки — автору сообщения,
  // а если отвечают на своё — его адресату. Адресат неизвестен — null.
  function dmPeerOf(msg) {
    if (msg.author_hash === userHash) {
      return (msg.private && msg.private.to_hash)
        ? { hash: msg.private.to_hash, author: msg.private.to_author || '' }
        : null;
    }
    return msg.author_hash ? { hash: msg.author_hash, author: msg.author || '' } : null;
  }

  function setPendingReply(data, isDm) {
    // 🔒 — личное автору сообщения
    var dmTo = isDm ? { hash: data.hash, author: data.author } : null;

    // Ответ на личное сообщение (и ↩️, и 🔒) — всегда личное: цитата личного не должна попасть в публичный файл
    var quotedDm = null;
    for (var i = 0; i < loadedDmMessages.length; i++) {
      if (loadedDmMessages[i]._filename === data.filename) { quotedDm = loadedDmMessages[i]; break; }
    }
    if (quotedDm || /-dm\.json$/.test(data.filename || '')) {
      isDm = true;
      if (quotedDm) {
        dmTo = dmPeerOf(quotedDm);
      } else {
        dmTo = (data.hash && data.hash !== userHash) ? { hash: data.hash, author: data.author } : null;
      }
      if (!dmTo) return; // адресат неизвестен — ответ не выбирается, отправлять некому
    }

    pendingReply = {
      hash: data.hash,
      author: data.author,
      text: data.text,
      filename: data.filename,
      isDm: isDm,
      toHash: dmTo ? dmTo.hash : '',
      toAuthor: dmTo ? dmTo.author : ''
    };
    if (els.replyPreview) els.replyPreview.hidden = false;
    if (els.replyAuthor) {
      var replyLabel = (isDm ? '\uD83D\uDD12 ' : '\u21A9 ') + data.author;
      // ответ на своё личное: показать, кому он уйдёт
      if (isDm && dmTo.hash !== data.hash) replyLabel += ' \u2192 ' + dmTo.author;
      els.replyAuthor.textContent = replyLabel;
      els.replyAuthor.style.color = data.hash ? hashToColor(data.hash) : '';
    }
    if (els.replyText) els.replyText.textContent = data.text || '';
    if (els.replyBadge) els.replyBadge.hidden = !isDm;
    if (els.textInput) els.textInput.focus();
    updateSendBtnState();
  }

  // ═══════════════════════════════════════════
  // SEND MESSAGE
  // ═══════════════════════════════════════════
  // В фильтре «Личные» уходит только личное: пока не выбран адресат (🔒 или ↩️ на личном сообщении),
  // отправки нет — ни кнопкой ➤, ни клавишей Enter. Иначе набранное ушло бы публичным сообщением.
  function isDmSendBlocked() {
    return activeFilter === 'dm' && !(pendingReply && pendingReply.isDm);
  }

  async function sendMessage() {
    if (!callsign || !userHash) { showAuthModal(); return; }
    if (isDmSendBlocked()) return;

    const text = (els.textInput ? els.textInput.value.trim() : '');
    if (!text && !pendingMedia && !pendingAttach) return;

    // Ответ, адресат и файл берутся один раз, до загрузки файла. Пока файл грузится, их могут снять
    // (крестик, сворачивание чата, выход из новостей): сообщение уходит таким, каким его отправили, —
    // личное не становится публичным, а отправка не срывается на полпути.
    const reply = pendingReply;
    const isDm = !!(reply && reply.isDm);
    const media = pendingMedia;
    const attach = pendingAttach;

    if (els.sendBtn) els.sendBtn.disabled = true;
    // Отправка — первое действие после паузы: сначала заканчивается полный листинг, потом уходит сообщение.
    // Иначе листинг и запись идут вперемешку, и своё сообщение может встать в ленту дважды.
    if (chatPaused) resumeChat();
    if (resumeListing) await resumeListing;
    const ts = Date.now();

    try {
      const mediaArr = [];
      const attachArr = [];

      // Upload media
      if (media) {
        let blob = media.file;
        let fileName = sanitizeFilename(media.file.name);
        const mediaType = media.type;

        if (mediaType === 'image') {
          blob = await compressImage(media.file);
          const ext = '.jpg';
          fileName = fileName.replace(/\.[^.]+$/, '') + ext;
        }

        const mediaKey = 'media/' + ts + '-' + userHash + '-' + fileName;
        await chatClient.fetch(S3_ENDPOINT + '/' + CHAT_BUCKET + '/' + mediaKey, {
          method: 'PUT',
          headers: { 'Content-Type': blob.type || 'application/octet-stream', 'Cache-Control': 'public, max-age=3600' },
          body: blob
        });

        mediaArr.push({
          type: mediaType,
          name: fileName,
          path: mediaKey,
          size: blob.size
        });
      }

      // Upload attachment
      if (attach) {
        const fileName = sanitizeFilename(attach.file.name);
        const attachKey = 'media/' + ts + '-' + userHash + '-' + fileName;
        await chatClient.fetch(S3_ENDPOINT + '/' + CHAT_BUCKET + '/' + attachKey, {
          method: 'PUT',
          headers: { 'Content-Type': attach.file.type || 'application/octet-stream', 'Cache-Control': 'public, max-age=3600' },
          body: attach.file
        });

        attachArr.push({
          name: fileName,
          path: attachKey,
          size: attach.file.size
        });
      }

      // Build message JSON
      const messageData = {
        v: 1,
        author: callsign,
        author_hash: userHash,
        text: text,
        media: mediaArr,
        attachments: attachArr,
        ts: ts,
        edited_at: null,
        reply_to: reply ? {
          hash: reply.hash,
          author: reply.author,
          text: reply.text,
          filename: reply.filename
        } : null,
        private: isDm ? {
          to_hash: reply.toHash,
          to_author: reply.toAuthor
        } : null
      };

      var msgType = isDm ? 'dm' : 'msg';
      const msgFilename = ts + '-' + userHash + '-' + msgType + '.json';
      const msgKey = 'messages/' + msgFilename;
      await chatClient.fetch(S3_ENDPOINT + '/' + CHAT_BUCKET + '/' + msgKey, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=120' },
        body: JSON.stringify(messageData)
      });

      messageData._filename = msgKey;
      messageData._name = msgFilename;
      if (isDm) {
        loadedDmMessages.push(messageData);
        allDmFiles.push(msgKey);
      } else {
        loadedMessages.push(messageData);
        allFileNames.push(msgKey);
      }
      renderMessages();
      scrollToBottom();

      // Clear input
      if (els.textInput) els.textInput.value = '';
      clearPending();
      try { sessionStorage.removeItem(SS_LISTING_KEY); } catch (e) { /* */ }

    } catch (err) {
      console.error('Send error:', err);
      alert('Ошибка отправки: ' + err.message);
    } finally {
      updateSendBtnState();
    }
  }

  // ═══════════════════════════════════════════
  // IMAGE COMPRESSION
  // ═══════════════════════════════════════════
  function compressImage(file) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      const url = URL.createObjectURL(file);
      img.onload = () => {
        URL.revokeObjectURL(url);
        let w = img.naturalWidth;
        let h = img.naturalHeight;
        if (Math.max(w, h) > IMAGE_MAX_DIM) {
          const ratio = IMAGE_MAX_DIM / Math.max(w, h);
          w = Math.round(w * ratio);
          h = Math.round(h * ratio);
        }
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, w, h);
        canvas.toBlob(blob => {
          if (blob) resolve(blob); else reject(new Error('Compress failed'));
        }, 'image/jpeg', IMAGE_QUALITY);
      };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Image load failed')); };
      img.src = url;
    });
  }

  // ═══════════════════════════════════════════
  // EDIT MESSAGE
  // ═══════════════════════════════════════════
  function openEditModal(filename) {
    const msg = loadedMessages.find(m => m._filename === filename);
    if (!msg) return;
    editingFilename = filename;
    if (els.editText) els.editText.value = msg.text || '';
    if (els.editModal) els.editModal.hidden = false;
  }

  async function saveEdit() {
    if (!editingFilename) return;
    const msg = loadedMessages.find(m => m._filename === editingFilename);
    if (!msg) return;

    const newText = els.editText ? els.editText.value.trim() : '';
    msg.text = newText;
    msg.edited_at = Date.now();

    try {
      await chatClient.fetch(S3_ENDPOINT + '/' + CHAT_BUCKET + '/' + editingFilename, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=120' },
        body: JSON.stringify({
          v: msg.v || 1,
          author: msg.author,
          author_hash: msg.author_hash,
          text: msg.text,
          media: msg.media || [],
          attachments: msg.attachments || [],
          ts: msg.ts,
          edited_at: msg.edited_at
        })
      });
      renderMessages();
      scrollToBottom();
    } catch (err) {
      console.error('Edit error:', err);
      alert('Ошибка редактирования: ' + err.message);
    } finally {
      if (els.editModal) els.editModal.hidden = true;
      editingFilename = null;
    }
  }

  // ═══════════════════════════════════════════
  // DELETE MESSAGE
  // ═══════════════════════════════════════════
  async function deleteMessage(filename) {
    if (!confirm('Удалить сообщение?')) return;
    const msg = loadedMessages.find(m => m._filename === filename);
    if (!msg) return;

    try {
      await chatClient.fetch(S3_ENDPOINT + '/' + CHAT_BUCKET + '/' + filename, { method: 'DELETE' });

      if (msg.media) {
        for (const m of msg.media) {
          await chatClient.fetch(S3_ENDPOINT + '/' + CHAT_BUCKET + '/' + m.path, { method: 'DELETE' });
        }
      }
      if (msg.attachments) {
        for (const a of msg.attachments) {
          await chatClient.fetch(S3_ENDPOINT + '/' + CHAT_BUCKET + '/' + a.path, { method: 'DELETE' });
        }
      }

      loadedMessages = loadedMessages.filter(m => m._filename !== filename);
      allFileNames = allFileNames.filter(f => f !== filename);
      renderMessages();
      try { sessionStorage.removeItem(SS_LISTING_KEY); } catch (e) { /* */ }
    } catch (err) {
      console.error('Delete error:', err);
      alert('Ошибка удаления: ' + err.message);
    }
  }

  // ═══════════════════════════════════════════
  // POLLING
  // ═══════════════════════════════════════════
  function startPolling() {
    stopPolling();
    pollTimer = setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      checkForNewMessages();
    }, POLL_INTERVAL);

    document.addEventListener('visibilitychange', onVisibilityChange);
  }

  function stopPolling() {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    document.removeEventListener('visibilitychange', onVisibilityChange);
  }

  function resetInactivityTimer() {
    if (inactivityTimer) clearTimeout(inactivityTimer);
    inactivityTimer = setTimeout(pauseChat, INACTIVITY_TIMEOUT);
  }

  function stopInactivityTimer() {
    if (inactivityTimer) { clearTimeout(inactivityTimer); inactivityTimer = null; }
  }

  function setChatPaused(paused) {
    chatPaused = paused;
    if (els.chatPaused) els.chatPaused.hidden = !paused;
  }

  // 5 минут без действий в чате: опрос встаёт, чат остаётся на экране, человеку сказано словами.
  // Выбранный ответ, адресат и файл остаются: их превью видны.
  function pauseChat() {
    inactivityTimer = null;
    if (!isChatOpen()) return;
    stopPolling();
    // На паузе страница ждёт человека: вернулся из другого окна или приложения — пауза снимается
    document.addEventListener('visibilitychange', onVisibilityChange);
    setChatPaused(true);
  }

  // Паузу снимают: первое действие в чате, кнопка «Обновить», возврат на страницу из другого окна.
  // Полный листинг, строка о паузе пропадает, опрос идёт снова.
  function resumeChat() {
    setChatPaused(false);
    var listing = checkForNewMessagesFull().finally(function () {
      if (resumeListing === listing) resumeListing = null;
    });
    resumeListing = listing;
    startPolling();
    resetInactivityTimer();
  }

  // Действие человека в чате: нажатие, касание, клавиша, прокрутка ленты, ввод текста
  function noteChatActivity() {
    if (!isChatOpen()) return;
    if (chatPaused) resumeChat();
    else resetInactivityTimer();
  }

  // Страница снова на экране (вернулись из другого окна или приложения) при открытой вкладке «Чат»
  function onVisibilityChange() {
    if (document.visibilityState !== 'visible' || !isChatOpen()) return;
    if (chatPaused) { resumeChat(); return; }
    checkForNewMessagesFull();
    resetInactivityTimer();
  }

  async function checkForNewMessages() {
    try {
      var prevMsgCount = allFileNames.length;
      var prevDmCount = allDmFiles.length;

      await fetchFileList(false, true);

      var newMsgFiles = allFileNames.slice(prevMsgCount);
      var newDmFilesArr = allDmFiles.slice(prevDmCount);

      var changed = false;
      if (newMsgFiles.length > 0) {
        var newMsgs = await Promise.all(newMsgFiles.map(fetchMessage));
        var valid = newMsgs.filter(Boolean);
        loadedMessages.push.apply(loadedMessages, valid);
        loadedMessages.sort(function (a, b) { return (a.ts || 0) - (b.ts || 0); });
        changed = true;
      }

      var dmChanged = false;
      if (allDmsLoaded && newDmFilesArr.length > 0) {
        var dmMsgs = await Promise.all(newDmFilesArr.map(fetchMessage));
        var validDm = dmMsgs.filter(function (m) {
          return m && (m.author_hash === userHash || (m.private && m.private.to_hash === userHash));
        });
        if (validDm.length > 0) {
          loadedDmMessages.push.apply(loadedDmMessages, validDm);
          loadedDmMessages.sort(function (a, b) { return (a.ts || 0) - (b.ts || 0); });
          dmChanged = true;
        }
      }

      if (changed || dmChanged) {
        var wasAtBottom = isScrolledToBottom();
        renderMessages();
        if (wasAtBottom) scrollToBottom();
      }
    } catch (err) {
      console.error('Poll error:', err);
    }
  }

  async function checkForNewMessagesFull() {
    // Пока идёт загрузка ленты (первое открытие «Чата», «Обновить»), полный листинг не начинается: загрузка сама
    // берёт свежий листинг. Два листинга вперемешку — например, быстро «Чат» → «Доска» → «Чат» — ставили
    // сообщения в ленту дважды.
    if (feedLoads > 0) return;
    try {
      var prevMsgSet = new Set(allFileNames);
      var prevDmSet = new Set(allDmFiles);

      var freshMsgList = await fetchFileList(false, false);

      var newMsgFiles = freshMsgList.filter(function (f) { return !prevMsgSet.has(f); });
      var deletedMsgSet = new Set();
      prevMsgSet.forEach(function (f) { if (freshMsgList.indexOf(f) === -1) deletedMsgSet.add(f); });

      if (deletedMsgSet.size > 0) {
        loadedMessages = loadedMessages.filter(function (m) { return !deletedMsgSet.has(m._filename); });
      }

      allFileNames = freshMsgList;

      if (newMsgFiles.length > 0) {
        var newMsgs = await Promise.all(newMsgFiles.map(fetchMessage));
        var valid = newMsgs.filter(Boolean);
        loadedMessages.push.apply(loadedMessages, valid);
        loadedMessages.sort(function (a, b) { return (a.ts || 0) - (b.ts || 0); });
      }

      var dmChanged = false;
      if (allDmsLoaded) {
        var freshDmSet = new Set(allDmFiles);
        var newDmFiles = allDmFiles.filter(function (f) { return !prevDmSet.has(f); });
        var deletedDmArr = [];
        prevDmSet.forEach(function (f) { if (!freshDmSet.has(f)) deletedDmArr.push(f); });

        if (deletedDmArr.length > 0) {
          var delDmSet = new Set(deletedDmArr);
          loadedDmMessages = loadedDmMessages.filter(function (m) { return !delDmSet.has(m._filename); });
          dmChanged = true;
        }

        if (newDmFiles.length > 0) {
          var dmMsgs = await Promise.all(newDmFiles.map(fetchMessage));
          var validDm = dmMsgs.filter(function (m) {
            return m && (m.author_hash === userHash || (m.private && m.private.to_hash === userHash));
          });
          if (validDm.length > 0) {
            loadedDmMessages.push.apply(loadedDmMessages, validDm);
            loadedDmMessages.sort(function (a, b) { return (a.ts || 0) - (b.ts || 0); });
            dmChanged = true;
          }
        }
      }

      if (newMsgFiles.length > 0 || deletedMsgSet.size > 0 || dmChanged) {
        var wasAtBottom = isScrolledToBottom();
        renderMessages();
        if (wasAtBottom) scrollToBottom();
      }
    } catch (err) {
      console.error('Full refresh error:', err);
    }
  }

  function isScrolledToBottom() {
    if (!els.chatContent) return true;
    return els.chatContent.scrollHeight - els.chatContent.scrollTop - els.chatContent.clientHeight < 80;
  }

  // ═══════════════════════════════════════════
  // EVENTS
  // ═══════════════════════════════════════════
  function bindEvents() {
    if (eventsBound) return;
    eventsBound = true;

    if (els.back) els.back.addEventListener('click', () => {
      if (typeof window.closeNewsView === 'function') window.closeNewsView();
    });

    if (els.refresh) els.refresh.addEventListener('click', function () {
      try { sessionStorage.removeItem(SS_LISTING_KEY); } catch (e) { /* */ }
      lastListedKey = '';
      allMessagesLoaded = false;
      allDmsLoaded = false;
      if (!chatLoaded) return;
      // Вне вкладки «Чат» сервер не запрашивается: лента построится заново, когда вкладку откроют
      if (!isChatOpen()) { chatLoaded = false; return; }
      // «Обновить» на вкладке «Чат» — действие в чате: пауза снимается, опрос идёт, лента строится заново
      if (chatPaused) { setChatPaused(false); startPolling(); }
      resetInactivityTimer();
      fetchAndRenderFeed();
    });

    if (els.settings) els.settings.addEventListener('click', () => showAuthModal());

    // Вкладки: нажатие и клавиши ← → Home End (как у вкладок по правилам доступности)
    var tabButtons = [els.boardTab, els.chatTab, els.moreTab].filter(Boolean);
    tabButtons.forEach(function (tab) {
      tab.addEventListener('click', function () { selectTab(tab.dataset.tab); });
    });
    if (els.tabs) els.tabs.addEventListener('keydown', function (e) {
      var at = tabButtons.indexOf(e.target);
      if (at < 0) return;
      var to = e.key === 'ArrowRight' ? (at + 1) % tabButtons.length
        : e.key === 'ArrowLeft' ? (at + tabButtons.length - 1) % tabButtons.length
        : e.key === 'Home' ? 0
        : e.key === 'End' ? tabButtons.length - 1
        : -1;
      if (to < 0) return;
      e.preventDefault();
      selectTab(tabButtons[to].dataset.tab);
      tabButtons[to].focus();
    });

    function validateAndLogin() {
      var name = els.callsignInput ? els.callsignInput.value : '';
      var pass = els.passwordInput ? els.passwordInput.value : '';
      if (!name.trim() || name.trim().length > 12) {
        if (els.authError) {
          els.authError.textContent = 'Позывной не может быть пустым и должен быть не длиннее 12 символов';
          els.authError.hidden = false;
        }
        return;
      }
      if (pass.length < 8) {
        if (els.authError) {
          els.authError.textContent = 'Пароль должен содержать минимум 8 символов';
          els.authError.hidden = false;
        }
        return;
      }
      if (els.authError) els.authError.hidden = true;
      setCallsign(name, pass);
    }

    if (els.callsignBtn) els.callsignBtn.addEventListener('click', validateAndLogin);

    if (els.callsignInput) els.callsignInput.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); validateAndLogin(); }
    });

    if (els.passwordInput) els.passwordInput.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); validateAndLogin(); }
    });

    var pwToggle = document.getElementById('newsPasswordToggle');
    if (pwToggle && els.passwordInput) {
      pwToggle.addEventListener('click', function () {
        var hidden = els.passwordInput.type === 'password';
        els.passwordInput.type = hidden ? 'text' : 'password';
        pwToggle.textContent = hidden ? '\u25C9' : '\uD83D\uDC41';
      });
    }

    if (els.sendBtn) els.sendBtn.addEventListener('click', () => sendMessage());

    if (els.textInput) {
      els.textInput.addEventListener('input', () => {
        autoResizeTextarea();
        updateSendBtnState();
      });
      els.textInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          sendMessage();
        }
      });
    }

    if (els.mediaBtn) els.mediaBtn.addEventListener('click', () => {
      if (els.mediaInput) els.mediaInput.click();
    });

    if (els.attachBtn) els.attachBtn.addEventListener('click', () => {
      if (els.attachInput) els.attachInput.click();
    });

    if (els.mediaInput) els.mediaInput.addEventListener('change', (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      const isVideo = file.type.startsWith('video/');
      const maxSize = isVideo ? MAX_VIDEO_SIZE : MAX_IMAGE_SIZE;
      if (file.size > maxSize) {
        alert('Файл слишком большой. Максимум: ' + formatFileSize(maxSize));
        e.target.value = '';
        return;
      }
      pendingMedia = { file: file, type: isVideo ? 'video' : 'image' };
      pendingAttach = null;
      showPreview(file);
      updateSendBtnState();
      e.target.value = '';
    });

    if (els.attachInput) els.attachInput.addEventListener('change', (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      const isImage = file.type.startsWith('image/');
      const isVideo = file.type.startsWith('video/');
      const maxSize = isImage ? MAX_IMAGE_SIZE : isVideo ? MAX_VIDEO_SIZE : MAX_ATTACH_SIZE;
      if (file.size > maxSize) {
        alert('Файл слишком большой. Максимум: ' + formatFileSize(maxSize));
        e.target.value = '';
        return;
      }
      if (isImage || isVideo) {
        pendingMedia = { file: file, type: isImage ? 'image' : 'video' };
        pendingAttach = null;
      } else {
        pendingAttach = { file: file };
        pendingMedia = null;
      }
      showPreview(file);
      updateSendBtnState();
      e.target.value = '';
    });

    // Крестик превью файла убирает только файл: выбранный ответ и адресат остаются. Иначе личный адресат
    // пропадал бы вместе с файлом, а набранный для него текст уходил бы публичным сообщением.
    if (els.previewRemove) els.previewRemove.addEventListener('click', () => {
      clearPendingFile();
      updateSendBtnState();
    });

    if (els.editCancel) els.editCancel.addEventListener('click', () => {
      if (els.editModal) els.editModal.hidden = true;
      editingFilename = null;
    });

    if (els.editSave) els.editSave.addEventListener('click', () => saveEdit());

    if (els.chatFeed) els.chatFeed.addEventListener('click', function (e) {
      var replyBtn = e.target.closest('.news-msg__reply-btn');
      if (replyBtn) { setPendingReply(replyBtn.dataset, false); return; }
      var dmBtn = e.target.closest('.news-msg__dm-btn');
      if (dmBtn) { setPendingReply(dmBtn.dataset, true); return; }
      var editBtn = e.target.closest('.news-msg__edit-btn');
      if (editBtn) { openEditModal(editBtn.dataset.filename); return; }
      var deleteBtn = e.target.closest('.news-msg__delete-btn');
      if (deleteBtn) { deleteMessage(deleteBtn.dataset.filename); return; }
      var img = e.target.closest('.news-msg__image');
      if (img) { openFullscreenImage(img.src); return; }
    });

    var scrollTopBtn = document.getElementById('chatScrollTop');
    if (scrollTopBtn) scrollTopBtn.addEventListener('click', function () {
      if (els.chatContent) els.chatContent.scrollTop = 0;
      noteChatActivity();
    });

    if (els.chatFilters) els.chatFilters.addEventListener('click', function (e) {
      var btn = e.target.closest('.news-view__filter-btn');
      if (btn && btn.dataset.filter) setFilter(btn.dataset.filter);
    });

    if (els.replyClose) els.replyClose.addEventListener('click', function () {
      pendingReply = null;
      if (els.replyPreview) els.replyPreview.hidden = true;
      updateSendBtnState();
    });

    if (els.chatContent) els.chatContent.addEventListener('scroll', () => {
      if (els.chatContent.scrollTop < 100 && allFileNames.length > loadedMessages.length) {
        loadMoreMessages();
      }
    });

    // Окно входа закрывают кнопка «✕», нажатие мимо окна и Escape — всегда, и у того, кто не входил
    const authOverlay = els.authModal ? els.authModal.querySelector('.news-view__auth-overlay') : null;
    if (authOverlay) authOverlay.addEventListener('click', () => hideAuthModal());
    if (els.authClose) els.authClose.addEventListener('click', () => hideAuthModal());
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && isInitialized && els.authModal && !els.authModal.hidden) hideAuthModal();
    });

    // Close edit modal overlay click
    const editOverlay = els.editModal ? els.editModal.querySelector('.news-view__edit-overlay') : null;
    if (editOverlay) editOverlay.addEventListener('click', () => {
      if (els.editModal) els.editModal.hidden = true;
      editingFilename = null;
    });

    // Действия в чате — в любой части его панели: лента, поле ввода, превью ответа и файла.
    // Событие прокрутки не всплывает, его слушает сама лента.
    if (els.chatSection) {
      ['click', 'touchstart', 'keydown', 'input'].forEach(function (evtName) {
        els.chatSection.addEventListener(evtName, noteChatActivity, { passive: true });
      });
    }
    if (els.chatContent) els.chatContent.addEventListener('scroll', noteChatActivity, { passive: true });
  }

  function autoResizeTextarea() {
    if (!els.textInput) return;
    els.textInput.style.height = 'auto';
    els.textInput.style.height = Math.min(els.textInput.scrollHeight, 120) + 'px';
  }

  function updateSendBtnState() {
    if (!els.sendBtn) return;
    var hasText = els.textInput && els.textInput.value.trim().length > 0;
    var hasMedia = !!pendingMedia || !!pendingAttach;
    var hasAuth = !!(callsign && userHash);

    if (isDmSendBlocked()) {
      els.sendBtn.disabled = true;
      if (els.textInput) els.textInput.placeholder = 'Нажмите \u21A9\uFE0F или \uD83D\uDD12 на сообщении для ответа в личку';
      return;
    }
    if (els.textInput && activeFilter === 'dm' && pendingReply) {
      els.textInput.placeholder = 'Личное сообщение...';
    } else if (els.textInput && els.textInput.placeholder !== 'Сообщение...' && activeFilter !== 'dm') {
      if (hasAuth) els.textInput.placeholder = 'Сообщение...';
    }

    els.sendBtn.disabled = !(hasAuth && (hasText || hasMedia));
  }

  function showPreview(file) {
    if (els.previewName) els.previewName.textContent = file.name;
    if (els.previewSize) els.previewSize.textContent = formatFileSize(file.size);
    if (els.preview) els.preview.hidden = false;
  }

  // Приложенный файл и его превью
  function clearPendingFile() {
    pendingMedia = null;
    pendingAttach = null;
    if (els.preview) els.preview.hidden = true;
    if (els.previewName) els.previewName.textContent = '';
    if (els.previewSize) els.previewSize.textContent = '';
  }

  // Файл, выбранный ответ и адресат вместе с их превью
  function clearPending() {
    clearPendingFile();
    pendingReply = null;
    if (els.replyPreview) els.replyPreview.hidden = true;
  }

  function openFullscreenImage(src) {
    // во весь экран — только картинка сообщения из нашего бакета; разметка строкой здесь не собирается
    if (typeof src !== 'string' || src.indexOf(PUBLIC_URL + '/media/') !== 0) return;
    const overlay = document.createElement('div');
    overlay.className = 'news-view__fullscreen-overlay';
    const img = document.createElement('img');
    img.className = 'news-view__fullscreen-img';
    img.src = src;
    overlay.appendChild(img);
    overlay.addEventListener('click', () => overlay.remove());
    document.body.appendChild(overlay);
  }

  // ═══════════════════════════════════════════
  // UTILITIES
  // ═══════════════════════════════════════════
  function parseFilename(name) {
    const clean = name.replace('messages/', '').replace('.json', '');
    const parts = clean.split('-');
    return {
      ts: parseInt(parts[0], 10),
      hash: parts[1],
      type: parts[2]
    };
  }

  function parseS3ListXml(xmlText) {
    const parser = new DOMParser();
    const doc = parser.parseFromString(xmlText, 'text/xml');
    const contents = doc.querySelectorAll('Contents');
    const keys = [];
    contents.forEach(c => {
      const keyEl = c.querySelector('Key');
      if (keyEl) keys.push(keyEl.textContent);
    });
    return keys;
  }

  function parseS3ListXmlMeta(xmlText) {
    var parser = new DOMParser();
    var doc = parser.parseFromString(xmlText, 'text/xml');
    var truncEl = doc.querySelector('IsTruncated');
    var tokenEl = doc.querySelector('NextContinuationToken');
    return {
      isTruncated: truncEl ? truncEl.textContent === 'true' : false,
      nextToken: tokenEl ? tokenEl.textContent : null
    };
  }

  function sanitizeFilename(name) {
    return name.replace(/[^a-zA-Z0-9._-]/g, '_').substring(0, 60);
  }
})();
