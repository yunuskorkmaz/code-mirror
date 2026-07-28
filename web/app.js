'use strict';

const $ = (id) => document.getElementById(id);
const statusEl = $('status');
const peerEl = $('peer');
const sessionsEl = $('sessions');

const encoder = new TextEncoder();
// The daemon runs without auth by default; a token only appears when it was
// deliberately bound beyond loopback.
const token = new URL(location.href).searchParams.get('token');

let socket = null;
let term = null;
let fitAddon = null;
let session = null;
let currentId = null;
let retry = 0;
let retryTimer = null;
let lockHeld = false;

if (matchMedia('(pointer: coarse)').matches) document.body.classList.add('touch');

const setStatus = (text, cls = '') => { statusEl.textContent = text; statusEl.className = cls; };
const withToken = (url) => { if (token) url.searchParams.set('token', token); return url; };

async function loadSessions() {
  const res = await fetch(withToken(new URL('/api/sessions', location.href)));
  if (!res.ok) { setStatus(`api ${res.status}`, 'dead'); return null; }
  const { sessions } = await res.json();
  const previous = sessionsEl.value;
  sessionsEl.innerHTML = '';
  for (const s of sessions) {
    const opt = document.createElement('option');
    opt.value = s.id;
    opt.textContent = `${s.name} — ${s.exited ? 'exited' : 'running'} — ${s.cwd}`;
    sessionsEl.append(opt);
  }
  if (!sessions.length) { setStatus('no sessions', 'dead'); return sessions; }
  if (previous && sessions.some((s) => s.id === previous)) sessionsEl.value = previous;
  return sessions;
}

function buildTerminal() {
  if (term) term.dispose();
  $('screen').innerHTML = '';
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
  term.open($('screen'));
  term.onData((data) => {
    if (socket?.readyState === WebSocket.OPEN) socket.send(encoder.encode(data));
  });
}

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

let state = null;

const escapeHtml = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

/**
 * The activity strip answers "should I look at this right now" without reading
 * the terminal. It is deliberately explicit about provenance: a status derived
 * from hooks is observed, one derived from silence is a guess, and the strip
 * says which.
 */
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

/**
 * A pinned session has a fixed geometry chosen on the host. Rather than reflow
 * it to the phone, render the true grid and fit it to the viewport — the remote
 * view stays a faithful mirror instead of a differently-wrapped copy.
 *
 * Fitting is done by adjusting the font size rather than CSS-scaling, so the
 * text stays crisp when the viewport is larger than the session (the common
 * desktop case). A CSS scale is only used to absorb whatever is left over once
 * the font has hit its minimum on a genuinely narrow screen.
 */
function layout() {
  if (!term || !session) return;
  const stage = $('stage');
  const screen = $('screen');

  if (session.follow) {
    screen.style.transform = 'none';
    screen.style.width = `${stage.clientWidth}px`;
    screen.style.height = `${stage.clientHeight}px`;
    fitAddon.fit();
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ t: 'resize', cols: term.cols, rows: term.rows }));
    }
    return;
  }

  screen.style.transform = 'none';
  screen.style.width = 'max-content';
  screen.style.height = 'max-content';
  term.resize(session.cols, session.rows);

  const availW = stage.clientWidth - 8;
  const availH = stage.clientHeight - 8;
  if (availW <= 0 || availH <= 0) return;

  // Cell size is near-linear in font size, so a couple of passes converge.
  for (let i = 0; i < 4; i++) {
    const w = screen.offsetWidth;
    const h = screen.offsetHeight;
    if (!w || !h) return;
    const ratio = Math.min(availW / w, availH / h);
    if (Math.abs(ratio - 1) < 0.02) break;
    const next = Math.round(clamp(term.options.fontSize * ratio, 6, 40) * 10) / 10;
    if (next === term.options.fontSize) break;
    term.options.fontSize = next;
  }

  const leftover = Math.min(availW / screen.offsetWidth, availH / screen.offsetHeight);
  screen.style.transform = leftover < 1 ? `scale(${leftover})` : 'none';
}

function connect(id, { fresh = true } = {}) {
  clearTimeout(retryTimer);
  currentId = id;
  if (socket) { socket.onclose = null; socket.close(); }
  // Reconnects rebuild from the server snapshot anyway, so a clean terminal
  // costs nothing and avoids stacking stale state.
  if (fresh || !term) buildTerminal();
  setStatus(retry ? `reconnecting… (${retry})` : 'connecting…');

  const url = withToken(new URL('/attach', location.href));
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  url.searchParams.set('id', id);
  url.searchParams.set('label', 'browser');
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
      lockHeld = false;
      $('lock').textContent = 'lock';
      $('lock').classList.toggle('on', Boolean(session.lock));
      setStatus(`live · ${session.cols}×${session.rows}`, 'live');
      renderState();
      layout();
    } else if (msg.t === 'event') {
      state = msg.state;
      renderState();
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
    retryTimer = setTimeout(() => connect(id, { fresh: true }), delay);
  };
}

// `data-seq` attributes carry literal backslash escapes; decode them here.
const unescape = (s) => s
  .replace(/\\x([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
  .replace(/\\t/g, '\t')
  .replace(/\\r/g, '\r')
  .replace(/\\n/g, '\n');

for (const button of document.querySelectorAll('#keys button')) {
  button.addEventListener('click', (ev) => {
    ev.preventDefault();
    if (socket?.readyState === WebSocket.OPEN) socket.send(encoder.encode(unescape(button.dataset.seq)));
    term?.focus();
  });
}

$('refresh').addEventListener('click', () => {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ t: 'refresh' }));
});

let toastTimer = null;
function toast(text) {
  const el = $('toast');
  el.textContent = text;
  el.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('on'), 2600);
}

$('lock').addEventListener('click', () => {
  if (socket?.readyState !== WebSocket.OPEN) return;
  socket.send(JSON.stringify({ t: lockHeld ? 'unlock' : 'lock' }));
});

// A VAPID public key arrives base64url-encoded; the subscribe API wants bytes.
function decodeKey(base64url) {
  const padded = (base64url + '='.repeat((4 - (base64url.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(padded);
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

/**
 * Subscribing must be driven by a click: browsers refuse a notification
 * permission prompt that no one asked for.
 */
async function enableNotifications() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
    toast('this browser has no push support');
    return;
  }
  // Service workers require a secure context. Over an SSH tunnel the page is
  // localhost, which counts; a raw LAN IP over http does not.
  if (!window.isSecureContext) {
    toast('needs https or an ssh tunnel to localhost');
    return;
  }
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

// Tapping a notification asks the page to switch to that session.
navigator.serviceWorker?.addEventListener('message', (ev) => {
  if (ev.data?.t === 'open-session' && ev.data.sessionId) {
    sessionsEl.value = ev.data.sessionId;
    connect(ev.data.sessionId);
  }
});

sessionsEl.addEventListener('change', () => connect(sessionsEl.value));
addEventListener('resize', layout);

// Coming back from a locked phone: reconnect immediately instead of waiting out the backoff.
addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && currentId && socket?.readyState !== WebSocket.OPEN) {
    retry = 0;
    connect(currentId);
  }
});

(async function boot() {
  const sessions = await loadSessions();
  // A notification tap lands on /?session=<id>; honour it over the default pick.
  const wanted = new URL(location.href).searchParams.get('session');
  if (wanted && sessions?.some((s) => s.id === wanted)) sessionsEl.value = wanted;
  if (Notification?.permission === 'granted') $('notify').classList.add('on');
  if (sessions?.length) connect(sessionsEl.value);
  // The daemon does not push session-list changes; a slow poll keeps the picker honest.
  setInterval(() => loadSessions().catch(() => {}), 5000);
  // Elapsed time advances on its own between events.
  setInterval(renderElapsed, 1000);
})();
