/* ============================================================================
   ATINY TALK · app.js  (classic script — supabase-js v2는 런타임에 ESM으로 불러옵니다)
   ----------------------------------------------------------------------------
   - 대기열 기반 1:1 랜덤 매칭 (Supabase Realtime + 폴링 폴백)
   - 20초 하트비트, 2초 매칭 폴링, 종료 시 sendBeacon/keepalive 정리
   - 전송 쿨다운 800ms, 500자 제한, textContent만 사용 (XSS 방지)
   ========================================================================== */
(function () {
  'use strict';

  /* ── 설정 ─────────────────────────────────────────────────────────────── */
  var CFG = window.ATINY_TALK_CONFIG || {};
  var SUPABASE_ESM = CFG.SUPABASE_ESM_URL || 'https://esm.sh/@supabase/supabase-js@2';

  var MATCH_POLL_MS      = Number(CFG.MATCH_POLL_MS) || 2000;
  var HEARTBEAT_MS       = Number(CFG.HEARTBEAT_MS) || 20000;
  var ROOM_POLL_MS       = Number(CFG.ROOM_POLL_MS) || 8000;
  var SEND_COOLDOWN_MS   = Number(CFG.SEND_COOLDOWN_MS) || 800;
  var MESSAGE_MAX_LENGTH = Number(CFG.MESSAGE_MAX_LENGTH) || 500;
  // 상대 접속이 끊긴 것으로 보일 때, 바로 "나갔어요"로 처리하지 않고 기다리는 시간
  var PEER_LEFT_GRACE_MS = Number(CFG.PEER_LEFT_GRACE_MS) || 25000;

  var RECONNECT_TEXT = '연결이 불안정해 다시 연결 중입니다...';

  var BIAS_LABELS = {
    hongjoong: '홍중',
    seonghwa: '성화',
    yunho: '윤호',
    yeosang: '여상',
    san: '산',
    mingi: '민기',
    wooyoung: '우영',
    jongho: '종호',
    all: '올팬'
  };

  var IMAGE_BASE   = 'public/images/';
  var SESSION_KEY  = 'atiny-talk.session';
  var PREFS_KEY    = 'atiny-talk.prefs';

  /* ── 상태 ─────────────────────────────────────────────────────────────── */
  var state = {
    sessionId: '',
    bias: 'hongjoong',
    age: '10대',
    screen: 'select',
    waiting: false,
    starting: false,
    matchBusy: false,
    roomId: null,
    room: null,
    peer: null,
    peerSeen: false,
    partnerLeft: false,
    lastSentAt: 0,
    rendered: Object.create(null),
    client: null,
    waitChannel: null,
    roomChannel: null,
    matchTimer: null,
    heartbeatTimer: null,
    statusTimer: null,
    peerLeftTimer: null,
    toastTimer: null,
    channelSeq: 0,
    flushed: false
  };

  var clientPromise = null;

  /* ── 작은 도구들 ──────────────────────────────────────────────────────── */
  function el(id) { return document.getElementById(id); }

  function sleep(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  function safeBiasKey(key) {
    return Object.prototype.hasOwnProperty.call(BIAS_LABELS, key) ? key : 'all';
  }

  function biasLabel(key) {
    return BIAS_LABELS[safeBiasKey(key)];
  }

  function avatarFor(key) {
    return IMAGE_BASE + safeBiasKey(key) + '.webp';
  }

  function shortText(value, max) {
    var text = value === null || value === undefined ? '' : String(value);
    return text.length > max ? text.slice(0, max) : text;
  }

  function makeSessionId() {
    try {
      if (window.crypto && typeof window.crypto.randomUUID === 'function') {
        return window.crypto.randomUUID();
      }
    } catch (err) { /* fall through */ }
    return 'atiny-' + Date.now().toString(36) + '-' +
      Math.random().toString(36).slice(2, 10) +
      Math.random().toString(36).slice(2, 6);
  }

  function loadSessionId() {
    var id = null;
    try { id = window.sessionStorage.getItem(SESSION_KEY); } catch (err) { id = null; }
    if (!id) {
      id = makeSessionId();
      try { window.sessionStorage.setItem(SESSION_KEY, id); } catch (err) { /* private mode */ }
    }
    return id;
  }

  function formatTime(value) {
    var date = value instanceof Date ? value : new Date(value);
    if (isNaN(date.getTime())) return '';
    var hours = date.getHours();
    var minutes = date.getMinutes();
    var suffix = hours < 12 ? '오전' : '오후';
    var hour12 = hours % 12;
    if (hour12 === 0) hour12 = 12;
    return suffix + ' ' + hour12 + ':' + (minutes < 10 ? '0' + minutes : minutes);
  }

  /* ── 알림 UI ──────────────────────────────────────────────────────────── */
  function showBanner(text) {
    var banner = el('net-banner');
    if (!banner) return;
    var label = el('net-banner-text');
    if (label) label.textContent = text || RECONNECT_TEXT;
    banner.classList.add('is-visible');
  }

  function hideBanner() {
    var banner = el('net-banner');
    if (banner) banner.classList.remove('is-visible');
  }

  function toast(message, ms) {
    var node = el('toast');
    if (!node) return;
    node.textContent = message;
    node.classList.add('is-visible');
    if (state.toastTimer) clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(function () {
      node.classList.remove('is-visible');
    }, ms || 2600);
  }

  /* ── 설정 확인 ────────────────────────────────────────────────────────── */
  function isConfigured() {
    var url = String(CFG.SUPABASE_URL || '');
    var key = String(CFG.SUPABASE_ANON_KEY || '');
    if (!/^https:\/\/\S+$/i.test(url)) return false;
    if (url.length < 20 || key.length < 30) return false;
    if (/YOUR[-_]?(PROJECT|PUBLIC)/i.test(url) || /YOUR[-_]/i.test(key)) return false;
    return true;
  }

  /* ── Supabase 클라이언트 ──────────────────────────────────────────────── */
  function ensureClient() {
    if (state.client) return Promise.resolve(state.client);
    if (clientPromise) return clientPromise;

    clientPromise = (function () {
      return (async function () {
        // 테스트/데모용 주입 지점 (실서비스에서는 비어 있습니다)
        if (window.__ATINY_TALK_TEST_CLIENT__) {
          state.client = window.__ATINY_TALK_TEST_CLIENT__;
          return state.client;
        }
        var mod = await importWithRetry(SUPABASE_ESM, 3);
        var createClient = mod && (mod.createClient || (mod.default && mod.default.createClient));
        if (typeof createClient !== 'function') {
          throw new Error('supabase-js를 불러오지 못했어요');
        }
        state.client = createClient(CFG.SUPABASE_URL, CFG.SUPABASE_ANON_KEY, {
          auth: { persistSession: false, autoRefreshToken: false },
          realtime: { params: { eventsPerSecond: 10 } }
        });
        return state.client;
      })();
    })();

    clientPromise.catch(function () { clientPromise = null; });
    return clientPromise;
  }

  async function importWithRetry(url, attempts) {
    var lastError = null;
    for (var i = 0; i < attempts; i += 1) {
      try {
        return await import(url);
      } catch (err) {
        lastError = err;
        if (i < attempts - 1) {
          showBanner(RECONNECT_TEXT);
          await sleep(500 * Math.pow(2, i));
        }
      }
    }
    throw lastError || new Error('module load failed');
  }

  /* 요청 + 3회 재시도(백오프). 성공하면 {data} 또는 data를 돌려줍니다. */
  function rest(promiseLike) {
    return Promise.resolve(promiseLike).then(function (res) {
      if (res && res.error) throw res.error;
      return res ? res.data : null;
    });
  }

  async function retry(fn, attempts) {
    var tries = attempts || 3;
    var lastError = null;
    for (var i = 0; i < tries; i += 1) {
      try {
        return await fn();
      } catch (err) {
        lastError = err;
        if (i < tries - 1) {
          showBanner(RECONNECT_TEXT);
          await sleep(400 * Math.pow(2, i));
        }
      }
    }
    throw lastError;
  }

  /* ── 화면 전환 ────────────────────────────────────────────────────────── */
  function setScreen(name) {
    state.screen = name;
    var screens = document.querySelectorAll('.screen');
    for (var i = 0; i < screens.length; i += 1) {
      screens[i].classList.toggle('screen--active', screens[i].id === 'screen-' + name);
    }
    document.body.setAttribute('data-screen', name);
    if (name === 'chat') setTimeout(scrollToBottom, 40);
  }

  /* ── 선택 UI ──────────────────────────────────────────────────────────── */
  function selectBias(key) {
    var chosen = safeBiasKey(key);
    var tiles = document.querySelectorAll('.tile');
    for (var i = 0; i < tiles.length; i += 1) {
      var on = tiles[i].getAttribute('data-bias') === chosen;
      tiles[i].classList.toggle('is-selected', on);
      var input = tiles[i].querySelector('input');
      if (input) input.checked = on;
    }
    state.bias = chosen;
  }

  function selectAge(age) {
    var chips = document.querySelectorAll('.chip');
    for (var i = 0; i < chips.length; i += 1) {
      var input = chips[i].querySelector('input');
      var on = !!input && input.value === age;
      chips[i].classList.toggle('is-selected', on);
      if (input) input.checked = on;
    }
    state.age = age;
  }

  function getCheckedValue(name) {
    var input = document.querySelector('input[name="' + name + '"]:checked');
    return input ? input.value : '';
  }

  function savePrefs() {
    try {
      window.localStorage.setItem(PREFS_KEY, JSON.stringify({ bias: state.bias, age: state.age }));
    } catch (err) { /* private mode */ }
  }

  function restorePrefs() {
    var prefs = null;
    try { prefs = JSON.parse(window.localStorage.getItem(PREFS_KEY) || 'null'); } catch (err) { prefs = null; }
    selectBias(prefs && prefs.bias ? prefs.bias : getCheckedValue('bias') || 'hongjoong');
    var age = prefs && prefs.age ? String(prefs.age) : getCheckedValue('age') || '10대';
    var known = ['10대', '20대', '30대 이상'];
    selectAge(known.indexOf(age) >= 0 ? age : '10대');
  }

  function renderSearching() {
    var avatar = el('search-avatar');
    if (avatar) {
      avatar.src = avatarFor(state.bias);
      avatar.alt = '';
    }
    var meta = el('searching-meta');
    if (meta) {
      meta.textContent = '최애 · ' + biasLabel(state.bias) + ' / 나이 · ' + state.age;
    }
  }

  /* ── 대화 목록 ────────────────────────────────────────────────────────── */
  function clearMessages() {
    var list = el('messages');
    if (list) list.textContent = '';
    state.rendered = Object.create(null);
  }

  function isNearBottom() {
    var list = el('messages');
    if (!list) return true;
    return list.scrollHeight - list.scrollTop - list.clientHeight < 120;
  }

  function scrollToBottom() {
    var list = el('messages');
    if (!list) return;
    list.scrollTop = list.scrollHeight;
  }

  function appendMessage(opts) {
    var list = el('messages');
    if (!list) return null;
    var stick = isNearBottom();

    var kind = opts.kind || 'peer';
    var node = document.createElement('div');
    node.className = 'msg ' + (kind === 'system' ? 'msg--system' : kind === 'mine' ? 'msg--mine' : 'msg--peer');

    var body = document.createElement('span');
    body.className = 'msg__body';
    body.textContent = opts.content;               // XSS 방지: HTML을 해석하지 않습니다
    node.appendChild(body);

    if (kind !== 'system') {
      var meta = document.createElement('span');
      meta.className = 'msg__meta';
      meta.textContent = formatTime(opts.at || new Date());
      node.appendChild(meta);
    }

    list.appendChild(node);
    if (stick || opts.scroll !== false) scrollToBottom();
    return node;
  }

  /* ── 매칭 대기 흐름 ───────────────────────────────────────────────────── */
  async function startSearch() {
    if (state.starting) return;

    if (!isConfigured() && !window.__ATINY_TALK_TEST_CLIENT__) {
      var notice = el('setup-notice');
      if (notice) notice.hidden = false;
      setScreen('select');
      toast('config.js에 Supabase 주소와 anon 키를 먼저 넣어 주세요.');
      return;
    }

    state.starting = true;
    try {
      await ensureClient();

      state.bias = safeBiasKey(getCheckedValue('bias') || state.bias);
      state.age = getCheckedValue('age') || state.age;
      savePrefs();

      if (state.roomId) await leaveRoom();

      resetChatView();
      state.waiting = true;
      state.partnerLeft = false;

      renderSearching();
      setScreen('searching');

      subscribeWaiting();
      startWaitingTimers();
      pollMatch();
      hideBanner();
    } catch (err) {
      state.waiting = false;
      stopWaiting();
      setScreen('select');
      showBanner(RECONNECT_TEXT);
      toast('연결에 실패했어요. 잠시 후 다시 시도해 주세요.');
    } finally {
      state.starting = false;
    }
  }

  async function cancelSearch() {
    state.waiting = false;
    stopWaiting();
    setScreen('select');
    if (state.client) {
      try {
        await state.client.rpc('leave_chat', { p_session_id: state.sessionId, p_room_id: null });
      } catch (err) { /* 15분 정리가 대신 처리합니다 */ }
    }
  }

  async function pollMatch() {
    if (!state.waiting || state.matchBusy || !state.client) return;
    state.matchBusy = true;
    try {
      var roomId = await retry(function () {
        return rest(state.client.rpc('match_atiny', {
          p_session_id: state.sessionId,
          p_bias: state.bias,
          p_age: state.age
        }));
      }, 3);
      hideBanner();
      if (roomId && state.waiting) await enterRoom(roomId);
    } catch (err) {
      showBanner(RECONNECT_TEXT);
    } finally {
      state.matchBusy = false;
    }
  }

  async function heartbeat() {
    if (!state.client) return;
    if (!state.waiting && !state.roomId) return;
    try {
      await rest(state.client.rpc('heartbeat_atiny', { p_session_id: state.sessionId }));
      hideBanner();
    } catch (err) {
      showBanner(RECONNECT_TEXT);
    }
  }

  function subscribeWaiting() {
    if (!state.client) return;
    stopWaitingChannel();
    state.channelSeq += 1;
    var channel = state.client.channel('atiny-wait-' + state.sessionId + '-' + state.channelSeq);

    channel.on('postgres_changes', {
      event: 'UPDATE',
      schema: 'public',
      table: 'waiting_queue',
      filter: 'session_id=eq.' + state.sessionId
    }, function (payload) {
      var matched = payload && payload.new ? payload.new.matched_room_id : null;
      if (matched && state.waiting) enterRoom(matched);
    });

    channel.subscribe(function (status) {
      if (status === 'SUBSCRIBED') {
        hideBanner();
      } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
        showBanner(RECONNECT_TEXT);
      }
    });

    state.waitChannel = channel;
  }

  function stopWaitingChannel() {
    if (state.waitChannel && state.client) {
      try { state.client.removeChannel(state.waitChannel); } catch (err) { /* noop */ }
    }
    state.waitChannel = null;
  }

  function startWaitingTimers() {
    stopWaitingTimers();
    state.matchTimer = setInterval(pollMatch, MATCH_POLL_MS);
    state.heartbeatTimer = setInterval(heartbeat, HEARTBEAT_MS);
  }

  function stopWaitingTimers() {
    if (state.matchTimer) { clearInterval(state.matchTimer); state.matchTimer = null; }
    if (state.heartbeatTimer) { clearInterval(state.heartbeatTimer); state.heartbeatTimer = null; }
  }

  function stopWaiting() {
    stopWaitingTimers();
    stopWaitingChannel();
  }

  /* ── 채팅방 입장 ──────────────────────────────────────────────────────── */
  async function enterRoom(roomId) {
    if (!roomId || state.roomId === roomId) return;

    state.waiting = false;
    stopWaiting();

    var room = null;
    try {
      room = await retry(function () {
        return rest(state.client.from('chat_rooms').select('*').eq('id', roomId).maybeSingle());
      }, 3);
    } catch (err) {
      toast('채팅방에 들어가지 못했어요. 다시 찾아볼게요.');
      startSearch();
      return;
    }

    if (!room) {
      toast('채팅방을 찾지 못했어요. 다시 찾아볼게요.');
      startSearch();
      return;
    }

    if (room.status !== 'active') {
      toast('이미 종료된 대화예요. 다시 찾아볼게요.');
      startSearch();
      return;
    }

    state.room = room;
    state.roomId = room.id;
    state.partnerLeft = false;
    state.peerSeen = false;

    var iAmUser1 = room.user1_id === state.sessionId;
    state.peer = iAmUser1
      ? { id: room.user2_id, bias: room.user2_bias, age: room.user2_age }
      : { id: room.user1_id, bias: room.user1_bias, age: room.user1_age };

    clearMessages();
    renderChatHeader();
    setScreen('chat');
    setPeerLeftVisible(false);
    updateComposer();
    appendMessage({ kind: 'system', content: '에이티니와 연결됐어요! 서로 존중하는 대화를 나눠 주세요 🏴‍☠️' });

    try {
      await loadHistory(room.id);
    } catch (err) {
      /* 지난 대화를 못 불러와도 채팅은 계속할 수 있어요 */
    }

    subscribeRoom();
    startRoomTimers();
    hideBanner();
    focusInput();
  }

  async function loadHistory(roomId) {
    var rows = await retry(function () {
      return rest(state.client
        .from('chat_messages')
        .select('id, room_id, sender_id, content, created_at')
        .eq('room_id', roomId)
        .order('created_at', { ascending: false })
        .limit(200));
    }, 3);

    rows = (rows || []).slice().reverse();
    for (var i = 0; i < rows.length; i += 1) {
      var row = rows[i];
      if (!row || !row.id) continue;
      state.rendered[row.id] = true;
      appendMessage({
        kind: row.sender_id === state.sessionId ? 'mine' : 'peer',
        content: typeof row.content === 'string' ? row.content : '',
        at: row.created_at,
        scroll: false
      });
    }
    scrollToBottom();
  }

  function renderChatHeader() {
    var peer = state.peer || {};
    var nameNode = el('peer-name');
    var ageNode = el('peer-age');
    var biasNode = el('peer-bias');
    var avatar = el('peer-avatar');

    if (nameNode) nameNode.textContent = '에이티니';
    if (ageNode) ageNode.textContent = shortText(peer.age, 12) || '-';
    if (biasNode) biasNode.textContent = '최애 · ' + biasLabel(peer.bias);
    if (avatar) {
      avatar.src = avatarFor(peer.bias);
      avatar.alt = biasLabel(peer.bias) + ' 아바타';
    }
  }

  function subscribeRoom() {
    if (!state.client || !state.roomId) return;
    stopRoomChannel();
    state.channelSeq += 1;

    var channel = state.client.channel('atiny-room-' + state.roomId + '-' + state.channelSeq, {
      config: { presence: { key: state.sessionId } }
    });

    channel.on('postgres_changes', {
      event: 'INSERT',
      schema: 'public',
      table: 'chat_messages',
      filter: 'room_id=eq.' + state.roomId
    }, function (payload) {
      if (payload && payload.new) handleIncomingMessage(payload.new);
    });

    channel.on('postgres_changes', {
      event: 'UPDATE',
      schema: 'public',
      table: 'chat_rooms',
      filter: 'id=eq.' + state.roomId
    }, function (payload) {
      if (payload && payload.new && payload.new.status === 'closed') handlePeerLeft();
    });

    channel.on('presence', { event: 'sync' }, function () {
      if (!state.roomId || state.partnerLeft) return;
      var presence = {};
      try { presence = channel.presenceState() || {}; } catch (err) { presence = {}; }
      var peerKey = state.peer ? state.peer.id : null;
      var online = !!(peerKey && presence[peerKey] && presence[peerKey].length);
      if (online) {
        state.peerSeen = true;
        clearPeerLeftGrace();
        setPeerLeftVisible(false);
      } else if (state.peerSeen) {
        // 잠깐 끊긴 것일 수 있으니 유예 시간을 두고 확인합니다
        schedulePeerLeftCheck();
      }
    });

    channel.subscribe(function (status) {
      if (status === 'SUBSCRIBED') {
        try {
          channel.track({ online: true, at: new Date().toISOString() });
        } catch (err) { /* noop */ }
        hideBanner();
      } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
        showBanner(RECONNECT_TEXT);
      }
    });

    state.roomChannel = channel;
  }

  function stopRoomChannel() {
    if (state.roomChannel && state.client) {
      try { state.client.removeChannel(state.roomChannel); } catch (err) { /* noop */ }
    }
    state.roomChannel = null;
  }

  function startRoomTimers() {
    stopRoomTimers();
    state.heartbeatTimer = setInterval(heartbeat, HEARTBEAT_MS);
    state.statusTimer = setInterval(pollRoomStatus, ROOM_POLL_MS);
  }

  function stopRoomTimers() {
    if (state.heartbeatTimer) { clearInterval(state.heartbeatTimer); state.heartbeatTimer = null; }
    if (state.statusTimer) { clearInterval(state.statusTimer); state.statusTimer = null; }
    clearPeerLeftGrace();
  }

  function clearPeerLeftGrace() {
    if (state.peerLeftTimer) {
      clearTimeout(state.peerLeftTimer);
      state.peerLeftTimer = null;
    }
  }

  /* 프레즌스에서 상대가 사라졌을 때: 유예 후에도 안 보이면 퇴장으로 처리 */
  function schedulePeerLeftCheck() {
    if (state.peerLeftTimer || state.partnerLeft || !state.roomId) return;
    var roomId = state.roomId;
    state.peerLeftTimer = setTimeout(function () {
      state.peerLeftTimer = null;
      recheckPeerPresence(roomId);
    }, PEER_LEFT_GRACE_MS);
  }

  function currentPeerOnline() {
    var presence = {};
    try { presence = state.roomChannel ? (state.roomChannel.presenceState() || {}) : {}; } catch (err) { presence = {}; }
    return !!(state.peer && presence[state.peer.id] && presence[state.peer.id].length);
  }

  function recheckPeerPresence(roomId) {
    if (!state.roomId || state.roomId !== roomId || state.partnerLeft || !state.client) return;

    rest(state.client.from('chat_rooms').select('status').eq('id', roomId).maybeSingle())
      .then(function (row) {
        if (!state.roomId || state.roomId !== roomId || state.partnerLeft) return;
        if (!row || row.status === 'closed') { handlePeerLeft(); return; }
        if (!currentPeerOnline()) handlePeerLeft();
      })
      .catch(function () {
        if (!state.roomId || state.roomId !== roomId || state.partnerLeft) return;
        if (!currentPeerOnline()) handlePeerLeft();
      });
  }

  async function pollRoomStatus() {
    if (!state.client || !state.roomId || state.partnerLeft) return;
    try {
      var row = await rest(state.client
        .from('chat_rooms')
        .select('status')
        .eq('id', state.roomId)
        .maybeSingle());
      hideBanner();
      if (!row || row.status === 'closed') handlePeerLeft();
    } catch (err) {
      showBanner(RECONNECT_TEXT);
    }
  }

  /* ── 메시지 ───────────────────────────────────────────────────────────── */
  function handleIncomingMessage(row) {
    if (!row || !row.id) return;
    if (state.rendered[row.id]) return;
    state.rendered[row.id] = true;
    if (row.sender_id === state.sessionId) return;   // 내 메시지는 전송 시 이미 표시
    appendMessage({
      kind: 'peer',
      content: typeof row.content === 'string' ? row.content : '',
      at: row.created_at
    });
  }

  function updateCounter() {
    var input = el('message-input');
    var counter = el('char-count');
    if (!input || !counter) return;
    var length = (input.value || '').length;
    counter.textContent = length + '/' + MESSAGE_MAX_LENGTH;
    counter.classList.toggle('is-over', length > MESSAGE_MAX_LENGTH);
  }

  function updateComposer() {
    var blocked = !state.roomId || state.partnerLeft;
    var input = el('message-input');
    var send = el('btn-send');
    if (input) input.disabled = blocked;
    if (send) send.disabled = blocked;
    updateCounter();
  }

  function focusInput() {
    var input = el('message-input');
    if (!input || input.disabled) return;
    setTimeout(function () {
      try { input.focus({ preventScroll: true }); } catch (err) { /* noop */ }
    }, 60);
  }

  function sendMessage() {
    if (!state.roomId || state.partnerLeft || !state.client) return;

    var input = el('message-input');
    if (!input) return;
    var text = (input.value || '').trim();
    if (!text) return;

    if (text.length > MESSAGE_MAX_LENGTH) {
      toast('메시지는 ' + MESSAGE_MAX_LENGTH + '자까지 보낼 수 있어요.');
      return;
    }

    var now = Date.now();
    if (now - state.lastSentAt < SEND_COOLDOWN_MS) return;   // 연타·도배 방지
    state.lastSentAt = now;

    input.value = '';
    updateCounter();

    var node = appendMessage({ kind: 'mine', content: text, at: new Date() });
    if (!node) return;
    deliverMessage(node, text);
  }

  function deliverMessage(node, text) {
    var meta = node.querySelector('.msg__meta');
    node.classList.add('is-pending');
    node.classList.remove('is-failed');
    node.onclick = null;
    if (meta) meta.textContent = '전송 중...';

    rest(state.client.rpc('send_chat_message', {
      p_room_id: state.roomId,
      p_session_id: state.sessionId,
      p_content: text
    })).then(function (messageId) {
      node.classList.remove('is-pending');
      if (messageId) state.rendered[messageId] = true;
      if (meta) meta.textContent = formatTime(new Date());
      hideBanner();
    }).catch(function () {
      node.classList.remove('is-pending');
      node.classList.add('is-failed');
      if (meta) meta.textContent = '전송 실패 · 눌러서 다시 보내기';
      toast('메시지를 보내지 못했어요. 눌러서 다시 보내 주세요.');
      node.onclick = function () {
        if (!state.partnerLeft && state.roomId) deliverMessage(node, text);
      };
    });
  }

  /* ── 상대방 퇴장 ──────────────────────────────────────────────────────── */
  function setPeerLeftVisible(visible) {
    var panel = el('peer-left');
    var composer = el('composer');
    if (panel) panel.hidden = !visible;
    if (composer) composer.hidden = visible;
  }

  function handlePeerLeft() {
    if (state.partnerLeft || !state.roomId) return;
    state.partnerLeft = true;
    clearPeerLeftGrace();
    stopRoomTimers();
    appendMessage({ kind: 'system', content: '상대방이 나갔어요 🏴‍☠️' });
    setPeerLeftVisible(true);
    updateComposer();
  }

  /* ── 떠나기 ───────────────────────────────────────────────────────────── */
  function resetChatView() {
    state.roomId = null;
    state.room = null;
    state.peer = null;
    state.peerSeen = false;
    state.partnerLeft = false;
    clearMessages();
    setPeerLeftVisible(false);
    updateComposer();
  }

  function stopRoom() {
    stopRoomTimers();
    stopRoomChannel();
  }

  async function leaveRoom() {
    var roomId = state.roomId;
    var wasWaiting = state.waiting;

    stopRoom();
    resetChatView();
    state.waiting = false;

    if (!state.client) return;
    if (!roomId && !wasWaiting) return;

    try {
      await state.client.rpc('leave_chat', { p_session_id: state.sessionId, p_room_id: roomId });
    } catch (err) {
      /* 종료 시 keepalive 전송이나 서버의 15분 정리가 대신 처리합니다 */
    }
  }

  async function newMatch() {
    if (state.starting) return;
    state.waiting = false;
    stopWaiting();
    if (state.roomId) await leaveRoom();
    await startSearch();
  }

  async function leaveToSelect() {
    if (state.starting) return;
    state.starting = true;
    try {
      state.waiting = false;
      stopWaiting();
      if (state.roomId) await leaveRoom();
      resetChatView();
      setScreen('select');
    } finally {
      state.starting = false;
    }
  }

  /* 탭을 닫거나 새로고침할 때 대기열/채팅방 정리 (best-effort) */
  function flushLeave() {
    if (state.flushed) return;
    if (!state.client) return;
    if (!state.roomId && !state.waiting) return;
    state.flushed = true;

    var base = String(CFG.SUPABASE_URL || '').replace(/\/+$/, '');
    if (!base) return;

    var url = base + '/rest/v1/rpc/leave_chat?apikey=' + encodeURIComponent(CFG.SUPABASE_ANON_KEY || '');
    var body = JSON.stringify({ p_session_id: state.sessionId, p_room_id: state.roomId });

    try {
      fetch(url, {
        method: 'POST',
        keepalive: true,
        headers: {
          'Content-Type': 'application/json',
          apikey: CFG.SUPABASE_ANON_KEY || '',
          Authorization: 'Bearer ' + (CFG.SUPABASE_ANON_KEY || '')
        },
        body: body
      });
      return;
    } catch (err) { /* sendBeacon으로 재시도 */ }

    try {
      if (navigator.sendBeacon) {
        navigator.sendBeacon(url, new Blob([body], { type: 'application/json' }));
      }
    } catch (err) { /* noop */ }
  }

  /* ── UI 연결 ──────────────────────────────────────────────────────────── */
  function bindUi() {
    var biasGrid = document.querySelector('.bias-grid');
    if (biasGrid) {
      biasGrid.addEventListener('change', function (event) {
        if (event.target && event.target.name === 'bias') {
          selectBias(event.target.value);
          savePrefs();
        }
      });
    }

    var ageRow = document.querySelector('.age-row');
    if (ageRow) {
      ageRow.addEventListener('change', function (event) {
        if (event.target && event.target.name === 'age') {
          selectAge(event.target.value);
          savePrefs();
        }
      });
    }

    var startBtn = el('btn-start');
    if (startBtn) startBtn.addEventListener('click', function () { startSearch(); });

    var cancelBtn = el('btn-cancel-search');
    if (cancelBtn) cancelBtn.addEventListener('click', function () { cancelSearch(); });

    var newMatchBtn = el('btn-new-match');
    if (newMatchBtn) newMatchBtn.addEventListener('click', function () { newMatch(); });

    var findAgainBtn = el('btn-find-again');
    if (findAgainBtn) findAgainBtn.addEventListener('click', function () { newMatch(); });

    var leaveBtn = el('btn-leave');
    if (leaveBtn) leaveBtn.addEventListener('click', function () { leaveToSelect(); });

    var composer = el('composer');
    if (composer) {
      composer.addEventListener('submit', function (event) {
        event.preventDefault();
        sendMessage();
      });
    }

    var input = el('message-input');
    if (input) input.addEventListener('input', updateCounter);

    window.addEventListener('pagehide', flushLeave);
    window.addEventListener('beforeunload', flushLeave);

    window.addEventListener('online', function () {
      hideBanner();
      if (state.waiting) pollMatch();
      if (state.roomId) pollRoomStatus();
    });

    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible') {
        if (state.waiting) pollMatch();
        else if (state.roomId) pollRoomStatus();
      }
    });
  }

  /* ── 시작 ─────────────────────────────────────────────────────────────── */
  function boot() {
    state.sessionId = loadSessionId();
    bindUi();
    restorePrefs();
    setScreen('select');
    updateComposer();

    if (!isConfigured() && !window.__ATINY_TALK_TEST_CLIENT__) {
      var notice = el('setup-notice');
      if (notice) notice.hidden = false;
      return;
    }

    ensureClient().catch(function () { /* 시작 버튼에서 다시 시도합니다 */ });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }

  /* 테스트/디버깅용 (필요 없으면 지워도 됩니다) */
  window.ATINY_TALK = { state: state, startSearch: startSearch, leaveToSelect: leaveToSelect };
})();
