'use strict';

const $ = (id) => document.getElementById(id);
const K = window.CodeMirrorKeys;

const statusEl = $('status');
const peerEl = $('peer');
const sessionsEl = $('sessions');
const stageEl = $('stage');
const screenEl = $('screen');

const encoder = new TextEncoder();
// The daemon runs without auth by default; a token only appears when it was
// deliberately bound beyond loopback.
const token = new URL(location.href).searchParams.get('token');

let socket = null;
let term = null;
let fitAddon = null;
let session = null;
let state = null;
let currentId = null;
let retry = 0;
let retryTimer = null;
let lockHeld = false;
let events = [];

/** Sticky modifiers: a phone keyboard has no Ctrl or Alt to hold down. */
const mods = { ctrl: false, alt: false, shift: false };
const locked = { ctrl: false, alt: false, shift: false };

/**
 * `fit` scales the whole grid into the viewport; `read` keeps a legible font and
 * pans instead. With the keyboard up, fitting would shrink the text to nothing,
 * so the mode switches automatically and switches back when the keyboard goes.
 */
let mode = 'fit';
let modePinnedByUser = false;
let pan = { x: 0, y: 0 };

const touch = matchMedia('(pointer: coarse)').matches;
if (touch) document.body.classList.add('touch');

/**
 * On a phone a tap should place the cursor, which is what a finger is for. With
 * a real mouse the TUI's own mouse handling is more useful, so leave it alone.
 */
let tapToMove = touch;

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
const setStatus = (text, cls = '') => { statusEl.textContent = text; statusEl.className = cls; };
const withToken = (url) => { if (token) url.searchParams.set('token', token); return url; };
const escapeHtml = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

let toastTimer = null;
function toast(text) {
  const el = $('toast');
  el.textContent = text;
  el.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('on'), 2600);
}

function send(data) {
  if (!data) return;
  if (socket?.readyState === WebSocket.OPEN) socket.send(encoder.encode(data));
}

// ---------------------------------------------------------------- modifiers

function renderMods() {
  for (const button of document.querySelectorAll('.mod')) {
    const name = button.dataset.mod;
    button.classList.toggle('armed', mods[name] && !locked[name]);
    button.classList.toggle('locked', locked[name]);
  }
}

/**
 * One tap arms a modifier for the next key only; a second tap locks it until
 * tapped off. Without the locked state, chords like Ctrl+C followed by Ctrl+D
 * mean re-arming between every keystroke.
 */
function toggleMod(name) {
  if (locked[name]) { locked[name] = false; mods[name] = false; }
  else if (mods[name]) { locked[name] = true; }
  else { mods[name] = true; }
  renderMods();
}

function consumeMods() {
  let changed = false;
  for (const name of ['ctrl', 'alt', 'shift']) {
    if (mods[name] && !locked[name]) { mods[name] = false; changed = true; }
  }
  if (changed) renderMods();
}

// ------------------------------------------------------------------ terminal

function buildTerminal() {
  if (term) term.dispose();
  screenEl.innerHTML = '';
  term = new Terminal({
    fontFamily: 'ui-monospace, "Cascadia Mono", "SF Mono", Consolas, monospace',
    fontSize: 14,
    cursorBlink: true,
    allowProposedApi: true,
    scrollback: 5000,
    theme: { background: '#0b0d10', foreground: '#d7dde4', cursor: '#6ea8fe' },
  });
  fitAddon = new FitAddon.FitAddon();
  term.loadAddon(fitAddon);
  term.open(screenEl);

  // Everything the user types — soft keyboard included — passes through the
  // sticky modifiers before it reaches the wire.
  term.onData((data) => {
    send(K.encodeChar(data, mods));
    consumeMods();
  });

  term.onCursorMove(() => { if (mode === 'read') panToCursor(); });
}

/** Cell size measured from the rendered grid rather than xterm internals. */
function cellSize() {
  const w = screenEl.offsetWidth / (term.cols || 1);
  const h = screenEl.offsetHeight / (term.rows || 1);
  return { w, h };
}

function applyPan() {
  screenEl.style.transform = `translate(${-pan.x}px, ${-pan.y}px)`;
}

function clampPan() {
  pan.x = clamp(pan.x, 0, Math.max(0, screenEl.offsetWidth - stageEl.clientWidth));
  pan.y = clamp(pan.y, 0, Math.max(0, screenEl.offsetHeight - stageEl.clientHeight));
}

/** Keep the cursor on screen — the whole point of read mode. */
function panToCursor() {
  if (!term || mode !== 'read') return;
  const buffer = term.buffer.active;
  const { w, h } = cellSize();
  const x = buffer.cursorX * w;
  const y = (buffer.cursorY + buffer.baseY - buffer.viewportY) * h;
  const margin = 2;
  if (x - pan.x < w * margin) pan.x = Math.max(0, x - w * margin);
  if (x - pan.x > stageEl.clientWidth - w * (margin + 1)) pan.x = x - stageEl.clientWidth + w * (margin + 1);
  if (y - pan.y < h) pan.y = Math.max(0, y - h);
  if (y - pan.y > stageEl.clientHeight - h * 2) pan.y = y - stageEl.clientHeight + h * 2;
  clampPan();
  applyPan();
}

function layout() {
  if (!term || !session) return;
  document.body.classList.toggle('read', mode === 'read');

  if (session.follow) {
    screenEl.style.transform = 'none';
    screenEl.style.width = `${stageEl.clientWidth}px`;
    screenEl.style.height = `${stageEl.clientHeight}px`;
    fitAddon.fit();
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ t: 'resize', cols: term.cols, rows: term.rows }));
    }
    return;
  }

  screenEl.style.width = 'max-content';
  screenEl.style.height = 'max-content';
  screenEl.style.transform = 'none';
  term.resize(session.cols, session.rows);

  if (mode === 'read') {
    // Legibility wins over seeing everything: fix the font and pan.
    term.options.fontSize = touch ? 13 : 14;
    pan = { x: pan.x, y: pan.y };
    clampPan();
    applyPan();
    panToCursor();
    return;
  }

  const availW = stageEl.clientWidth - 8;
  const availH = stageEl.clientHeight - 8;
  if (availW <= 0 || availH <= 0) return;

  // Fitting by font size rather than CSS scale keeps text crisp when the
  // viewport is larger than the session, which is the usual desktop case.
  for (let i = 0; i < 4; i++) {
    const w = screenEl.offsetWidth;
    const h = screenEl.offsetHeight;
    if (!w || !h) return;
    const ratio = Math.min(availW / w, availH / h);
    if (Math.abs(ratio - 1) < 0.02) break;
    const next = Math.round(clamp(term.options.fontSize * ratio, 6, 40) * 10) / 10;
    if (next === term.options.fontSize) break;
    term.options.fontSize = next;
  }

  const leftover = Math.min(availW / screenEl.offsetWidth, availH / screenEl.offsetHeight);
  screenEl.style.transform = leftover < 1 ? `scale(${leftover})` : 'none';
}

function setMode(next, byUser = false) {
  if (byUser) modePinnedByUser = true;
  mode = next;
  $('mode').textContent = next === 'read' ? 'fit' : 'read';
  $('mode').classList.toggle('on', next === 'read');
  pan = { x: 0, y: 0 };
  layout();
}

// ------------------------------------------------------- keyboard-aware sizing

/**
 * The on-screen keyboard does not resize the window, it shrinks the visual
 * viewport. Sizing the app to that — and offsetting by its scroll position —
 * is what stops the terminal and the key bar disappearing underneath it.
 */
function applyViewport() {
  const vv = window.visualViewport;
  const height = vv ? vv.height : window.innerHeight;
  document.body.style.height = `${height}px`;
  document.body.style.transform = vv && vv.offsetTop ? `translateY(${vv.offsetTop}px)` : '';

  const keyboardOpen = vv ? window.innerHeight - vv.height > 140 : false;
  document.body.classList.toggle('keys', keyboardOpen);
  // Auto-switch unless the user has expressed a preference this session.
  if (!modePinnedByUser) setMode(keyboardOpen ? 'read' : 'fit');
  else layout();
}

// ------------------------------------------------------------ tap to move

/**
 * Agent TUIs (Claude Code included) turn mouse reporting on, so a tap is
 * swallowed as a mouse event that the application does not act on — the cursor
 * simply does not move. Tap-to-move therefore cannot defer to mouse mode; it has
 * to take the tap and suppress xterm's own handling. Which behaviour applies is
 * an explicit user choice rather than a guess about the running program.
 */
function suppressNativeMouse() {
  for (const type of ['mousedown', 'mouseup', 'click']) {
    screenEl.addEventListener(type, (ev) => {
      if (!tapToMove) return;
      // Capture phase: stop the event before xterm's own listener sees it.
      ev.stopPropagation();
      // xterm focuses its textarea from that same handler, so do it by hand —
      // otherwise tapping would never raise the soft keyboard.
      if (type === 'mousedown') term?.focus();
    }, true);
  }
}

function cellAt(clientX, clientY) {
  const rect = screenEl.getBoundingClientRect();
  const { w, h } = cellSize();
  // getBoundingClientRect already accounts for any CSS scale in fit mode.
  const scale = rect.width / screenEl.offsetWidth || 1;
  return {
    col: clamp(Math.floor((clientX - rect.left) / (w * scale)), 0, term.cols - 1),
    row: clamp(Math.floor((clientY - rect.top) / (h * scale)), 0, term.rows - 1),
  };
}

let pointer = null;

stageEl.addEventListener('pointerdown', (ev) => {
  pointer = { x: ev.clientX, y: ev.clientY, at: Date.now(), panX: pan.x, panY: pan.y, moved: false };
});

stageEl.addEventListener('pointermove', (ev) => {
  if (!pointer) return;
  const dx = ev.clientX - pointer.x;
  const dy = ev.clientY - pointer.y;
  if (Math.abs(dx) > 8 || Math.abs(dy) > 8) pointer.moved = true;
  // Dragging pans in read mode; in fit mode there is nothing to pan.
  if (pointer.moved && mode === 'read') {
    pan.x = pointer.panX - dx;
    pan.y = pointer.panY - dy;
    clampPan();
    applyPan();
  }
});

stageEl.addEventListener('pointerup', (ev) => {
  const p = pointer;
  pointer = null;
  if (!p || p.moved || !term || !tapToMove) return;
  if (Date.now() - p.at > 600) return;
  if ($('history').classList.contains('on')) return;

  const target = cellAt(ev.clientX, ev.clientY);
  const buffer = term.buffer.active;
  const from = { row: buffer.cursorY, col: buffer.cursorX };
  const path = K.cursorPath(from, target);
  if (path) { send(path); return; }
  if (Math.abs(target.row - from.row) > 5) toast('tap closer to the cursor line');
});

// ----------------------------------------------------------------- history

const EVENT_LABEL = {
  'tool-start': 'tool', 'tool-done': 'result', 'tool-denied': 'denied',
  prompt: 'prompt', message: 'reply', hook: 'hook',
};

function summarise(e) {
  if (e.kind === 'tool-start') return `${e.tool}${e.detail ? ` — ${e.detail}` : ''}`;
  if (e.kind === 'tool-done') return e.ok ? 'ok' : 'error';
  if (e.kind === 'tool-denied') return e.denial || 'denied';
  if (e.kind === 'hook') return e.message || e.name;
  return (e.text || '').replace(/\s+/g, ' ');
}

function renderHistory() {
  const box = $('events');
  if (!events.length) { box.innerHTML = '<div class="empty">Nothing recorded yet.</div>'; return; }
  box.innerHTML = events.slice(-80).reverse().map((e) => {
    const time = new Date(e.at).toTimeString().slice(0, 8);
    const cls = e.kind === 'tool-denied' ? 'denied' : e.kind === 'prompt' ? 'prompt' : '';
    return `<div class="ev"><time>${time}</time><span class="k ${cls}">${EVENT_LABEL[e.kind] || e.kind}</span>`
      + `<span class="d">${escapeHtml(summarise(e))}</span></div>`;
  }).join('');
}

// ------------------------------------------------------------ activity strip

function renderState() {
  const strip = $('activity');
  // With no adapter there is no activity feed, so there is nothing to report —
  // showing an inferred state for a plain shell would be inventing information.
  if (!state || !session?.adapter) { strip.className = ''; return; }
  strip.className = `on ${state.status}`;

  const label = state.status === 'awaiting-input' ? 'Waiting for you'
    : state.status === 'working' ? (state.tool ? `Running <b>${escapeHtml(state.tool)}</b>` : 'Working')
      : 'Idle';
  const detail = state.message || state.detail;
  $('what').innerHTML = detail ? `${label} — ${escapeHtml(detail)}` : label;
  $('inferred').textContent = state.source === 'hook' ? '' : state.inferred ? '· inferred' : '';
  renderElapsed();
}

function renderElapsed() {
  if (!state?.since || state.status === 'idle') { $('elapsed').textContent = ''; return; }
  const secs = Math.max(0, Math.round((Date.now() - state.since) / 1000));
  $('elapsed').textContent = secs < 60 ? `${secs}s` : `${Math.floor(secs / 60)}m ${secs % 60}s`;
}

// ------------------------------------------------------------------ sessions

async function loadSessions() {
  const res = await fetch(withToken(new URL('/api/sessions', location.href)));
  if (!res.ok) { setStatus(`api ${res.status}`, 'dead'); return null; }
  const { sessions } = await res.json();
  const previous = sessionsEl.value;
  sessionsEl.innerHTML = '';
  for (const s of sessions) {
    const opt = document.createElement('option');
    opt.value = s.id;
    const flag = s.state?.status === 'awaiting-input' ? ' ⚠' : '';
    opt.textContent = `${s.name}${flag} — ${s.exited ? 'exited' : 'running'} — ${s.cwd}`;
    sessionsEl.append(opt);
  }
  if (!sessions.length) { setStatus('no sessions', 'dead'); return sessions; }
  if (previous && sessions.some((s) => s.id === previous)) sessionsEl.value = previous;
  return sessions;
}

function connect(id) {
  clearTimeout(retryTimer);
  currentId = id;
  if (socket) { socket.onclose = null; socket.close(); }
  buildTerminal();
  setStatus(retry ? `reconnecting… (${retry})` : 'connecting…');

  const url = withToken(new URL('/attach', location.href));
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  url.searchParams.set('id', id);
  url.searchParams.set('label', touch ? 'phone' : 'browser');
  url.searchParams.set('cols', '120');
  url.searchParams.set('rows', '32');

  socket = new WebSocket(url);
  socket.binaryType = 'arraybuffer';
  socket.onopen = () => { retry = 0; };

  socket.onmessage = (ev) => {
    if (typeof ev.data !== 'string') { term.write(new Uint8Array(ev.data)); return; }
    const msg = JSON.parse(ev.data);
    if (msg.t === 'hello') {
      session = msg.session;
      state = msg.state || null;
      events = msg.events || [];
      lockHeld = false;
      $('lock').textContent = 'lock';
      $('lock').classList.toggle('on', Boolean(session.lock));
      setStatus(`live · ${session.cols}×${session.rows}`, 'live');
      renderState();
      renderHistory();
      layout();
    } else if (msg.t === 'event') {
      state = msg.state;
      events.push(msg.event);
      if (events.length > 300) events.shift();
      renderState();
      if ($('history').classList.contains('on')) renderHistory();
    } else if (msg.t === 'resized') {
      session = { ...session, cols: msg.cols, rows: msg.rows };
      setStatus(`live · ${session.cols}×${session.rows}`, 'live');
      layout();
    } else if (msg.t === 'peers') {
      peerEl.textContent = msg.n > 1 ? `· ${msg.n} viewers` : '';
    } else if (msg.t === 'writer') {
      peerEl.textContent = `· ${msg.label} is typing`;
    } else if (msg.t === 'lock') {
      lockHeld = msg.held;
      $('lock').textContent = lockHeld ? 'unlock' : 'lock';
      $('lock').classList.toggle('on', Boolean(msg.lock));
      if (msg.lock && !msg.held) toast(`input locked by ${msg.lock.label}`);
    } else if (msg.t === 'refused') {
      toast(`input refused — ${msg.reason}`);
    } else if (msg.t === 'exit') {
      setStatus(`exited (${msg.code})`, 'dead');
    }
  };

  // Mobile connections drop constantly — screen lock, cellular↔wifi handover.
  // Treat it as routine and come back with exponential backoff.
  socket.onclose = () => {
    if (currentId !== id) return;
    retry += 1;
    const delay = Math.min(1000 * 2 ** (retry - 1), 15000);
    setStatus(`disconnected · retrying in ${Math.round(delay / 1000)}s`, 'dead');
    retryTimer = setTimeout(() => connect(id), delay);
  };
}

// ------------------------------------------------------------------- controls

for (const button of document.querySelectorAll('#keys button[data-special], #keys button[data-text]')) {
  // pointerdown, not click: it fires before the soft keyboard can steal focus.
  button.addEventListener('pointerdown', (ev) => {
    ev.preventDefault();
    const special = button.dataset.special;
    send(special ? K.encodeSpecial(special, mods) : K.encodeChar(button.dataset.text, mods));
    consumeMods();
  });
}

for (const button of document.querySelectorAll('.mod')) {
  button.addEventListener('pointerdown', (ev) => { ev.preventDefault(); toggleMod(button.dataset.mod); });
}

$('mode').addEventListener('click', () => setMode(mode === 'fit' ? 'read' : 'fit', true));

$('tapmove').addEventListener('click', () => {
  tapToMove = !tapToMove;
  $('tapmove').classList.toggle('on', tapToMove);
  $('tapmove').textContent = tapToMove ? 'tap:cursor' : 'tap:mouse';
  toast(tapToMove ? 'tap places the cursor' : 'taps go to the program as mouse clicks');
});

$('refresh').addEventListener('click', () => {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ t: 'refresh' }));
});

$('hist').addEventListener('click', () => {
  const panel = $('history');
  panel.classList.toggle('on');
  $('hist').classList.toggle('on', panel.classList.contains('on'));
  if (panel.classList.contains('on')) renderHistory();
});

$('lock').addEventListener('click', () => {
  if (socket?.readyState !== WebSocket.OPEN) return;
  socket.send(JSON.stringify({ t: lockHeld ? 'unlock' : 'lock' }));
});

// A VAPID public key arrives base64url-encoded; the subscribe API wants bytes.
function decodeKey(base64url) {
  const padded = (base64url + '='.repeat((4 - (base64url.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
}

/**
 * Subscribing must be driven by a click: browsers refuse a notification
 * permission prompt that no one asked for.
 */
async function enableNotifications() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) { toast('this browser has no push support'); return; }
  // Service workers require a secure context. Over an SSH tunnel the page is
  // localhost, which counts; a raw LAN IP over http does not.
  if (!window.isSecureContext) { toast('needs https or an ssh tunnel to localhost'); return; }
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') { toast('notifications blocked'); return; }

  const registration = await navigator.serviceWorker.register('/sw.js');
  await navigator.serviceWorker.ready;
  const { publicKey } = await (await fetch(withToken(new URL('/api/push/key', location.href)))).json();
  const subscription = await registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: decodeKey(publicKey),
  });
  await fetch(withToken(new URL('/api/push/subscribe', location.href)), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(subscription),
  });
  $('notify').classList.add('on');
  toast('this device will be notified');
}

$('notify').addEventListener('click', () => enableNotifications().catch((err) => toast(err.message)));

navigator.serviceWorker?.addEventListener('message', (ev) => {
  if (ev.data?.t === 'open-session' && ev.data.sessionId) {
    sessionsEl.value = ev.data.sessionId;
    connect(ev.data.sessionId);
  }
});

sessionsEl.addEventListener('change', () => connect(sessionsEl.value));

window.visualViewport?.addEventListener('resize', applyViewport);
window.visualViewport?.addEventListener('scroll', applyViewport);
addEventListener('resize', applyViewport);
addEventListener('orientationchange', () => setTimeout(applyViewport, 250));

// Coming back from a locked phone: reconnect immediately instead of waiting out the backoff.
addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && currentId && socket?.readyState !== WebSocket.OPEN) {
    retry = 0;
    connect(currentId);
  }
});

(async function boot() {
  $('tapmove').classList.toggle('on', tapToMove);
  $('tapmove').textContent = tapToMove ? 'tap:cursor' : 'tap:mouse';
  suppressNativeMouse();
  renderMods();
  applyViewport();

  const sessions = await loadSessions();
  // A notification tap lands on /?session=<id>; honour it over the default pick.
  const wanted = new URL(location.href).searchParams.get('session');
  if (wanted && sessions?.some((s) => s.id === wanted)) sessionsEl.value = wanted;
  if (window.Notification && Notification.permission === 'granted') $('notify').classList.add('on');
  if (sessions?.length) connect(sessionsEl.value);

  // The daemon does not push session-list changes; a slow poll keeps the picker honest.
  setInterval(() => loadSessions().catch(() => {}), 5000);
  setInterval(renderElapsed, 1000);
})();
