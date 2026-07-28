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
let pendingResize = null;
/** The last geometry we asked for, so an unchanged view does not ask again. */
let requestedGrid = null;
/**
 * Stage height with no on-screen keyboard.
 *
 * The session is sized against this rather than the live height. A keyboard is
 * transient — reshaping the terminal every time it appears would reflow the
 * agent's whole view in the middle of typing into it. What the keyboard does
 * change is how many rows we *render*, which costs nothing.
 */
let fullStageHeight = 0;
/** `hello` reports the client count before we are added, so 0 means nobody else. */
let soleViewer = false;

/** Sticky modifiers: a phone keyboard has no Ctrl or Alt to hold down. */
const mods = { ctrl: false, alt: false, shift: false };
const locked = { ctrl: false, alt: false, shift: false };

const touch = matchMedia('(pointer: coarse)').matches;
if (touch) document.body.classList.add('touch');

/**
 * `fit` scales the whole grid into the viewport; `read` keeps a legible font and
 * lets the stage scroll.
 *
 * Phones default to `read`. Fitting a wide session into a portrait screen leaves
 * a letterboxed strip of unreadable text with nothing to scroll — the grid is
 * already fully visible, just too small to use.
 */
let mode = touch ? 'read' : 'fit';
let modePinnedByUser = false;

/**
 * Off by default, including on phones.
 *
 * Tap-to-move works by sending arrow keys, and in an agent TUI the arrows are
 * usually navigating something — a slash-command menu, the prompt history, a
 * mode picker. A stray tap then moves the selection instead of the cursor, which
 * reads as the session ignoring what you type. It stays available for editing a
 * long prompt, but it has to be asked for.
 */
let tapToMove = false;

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
const setStatus = (text, cls = '') => { statusEl.textContent = text; statusEl.className = cls; };
const withToken = (url) => { if (token) url.searchParams.set('token', token); return url; };
const escapeHtml = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

let toastTimer = null;
function toast(text, ms = 2600) {
  const el = $('toast');
  el.textContent = text;
  el.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('on'), ms);
}

function send(data) {
  if (!data) return;
  if (socket?.readyState === WebSocket.OPEN) socket.send(encoder.encode(data));
}

const control = (msg) => { if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(msg)); };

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
    // Deliberately not near-black. Agent menus mark the selected row with
    // background colour 16 (#000000), which against a near-black terminal
    // background is invisible — the row is highlighted and looks identical.
    theme: { background: '#12181f', foreground: '#d7dde4', cursor: '#6ea8fe' },
  });
  fitAddon = new FitAddon.FitAddon();
  term.loadAddon(fitAddon);
  term.open(screenEl);
  disablePrediction();

  // Everything the user types — soft keyboard included — passes through the
  // sticky modifiers before it reaches the wire.
  term.onData((data) => {
    send(K.encodeChar(data, mods));
    consumeMods();
  });

  term.onCursorMove(() => { if (mode === 'read') scrollToCursor(); });
}

/**
 * Stop the phone keyboard from composing.
 *
 * A predictive keyboard holds keystrokes in its own buffer and only commits them
 * on a space, so a terminal receives nothing until then — the letters sit in the
 * suggestion bar while xterm paints an in-progress composition over whatever
 * happens to be below the cursor. Prediction is unwanted in a terminal anyway:
 * there is no word being written, there is a command being sent.
 *
 * `inputmode=url` is the lever that actually works on Android — it is the one
 * field type Gboard will not try to predict into — and the rest are honoured by
 * other keyboards. Intercepting the composition events instead was tempting but
 * fights xterm for the same textarea, and getting it half-right sends every
 * character twice.
 */
function disablePrediction() {
  const textarea = screenEl.querySelector('.xterm-helper-textarea');
  if (!textarea) return;
  for (const [name, value] of Object.entries({
    autocomplete: 'off',
    autocorrect: 'off',
    autocapitalize: 'none',
    spellcheck: 'false',
    inputmode: 'url',
    enterkeyhint: 'send',
  })) textarea.setAttribute(name, value);
}

/** Cell size measured from the rendered grid rather than xterm internals. */
function cellSize() {
  return { w: screenEl.offsetWidth / (term.cols || 1), h: screenEl.offsetHeight / (term.rows || 1) };
}

/**
 * Keep the cursor in view. Scrolling the stage natively rather than translating
 * the grid is what lets a finger drag work at all — the browser owns the
 * gesture, so momentum, bounce and two-axis panning come for free.
 */
function scrollToCursor() {
  if (!term || mode !== 'read') return;
  const buffer = term.buffer.active;
  // Reading back through history is a deliberate act; do not drag the view back
  // to the cursor every time the agent repaints its status line. Both places
  // history can live have to be respected: xterm's scrollback for a shell, and
  // a scrolled-up stage for an agent whose grid is taller than the screen.
  if (buffer.viewportY < buffer.baseY) return;
  const { w, h } = cellSize();
  // Read the position now rather than trusting a flag set from the scroll
  // event: that event is delivered a frame late, and a repaint arriving in
  // between would drag the reader back down before the flag had been updated.
  const slack = h * 2;
  const atLiveEnd = stageEl.scrollTop + stageEl.clientHeight >= stageEl.scrollHeight - slack;
  if (!atLiveEnd) return;
  const x = buffer.cursorX * w;
  const y = buffer.cursorY * h;
  const padX = w * 3;
  const padY = h * 2;

  if (x < stageEl.scrollLeft + padX) stageEl.scrollLeft = Math.max(0, x - padX);
  else if (x > stageEl.scrollLeft + stageEl.clientWidth - padX) stageEl.scrollLeft = x - stageEl.clientWidth + padX;

  if (y < stageEl.scrollTop + padY) stageEl.scrollTop = Math.max(0, y - padY);
  else if (y > stageEl.scrollTop + stageEl.clientHeight - padY) stageEl.scrollTop = y - stageEl.clientHeight + padY;
}

function layout() {
  if (!term || !session) return;
  document.body.classList.toggle('read', mode === 'read');

  if (session.follow) {
    screenEl.style.transform = 'none';
    screenEl.style.width = `${stageEl.clientWidth}px`;
    screenEl.style.height = `${stageEl.clientHeight}px`;
    fitAddon.fit();
    control({ t: 'resize', cols: term.cols, rows: term.rows });
    return;
  }

  screenEl.style.width = 'max-content';
  screenEl.style.height = 'max-content';
  screenEl.style.transform = 'none';

  if (mode === 'read') {
    term.options.fontSize = touch ? 14 : 15;
    term.resize(session.cols, term.rows);

    /**
     * Render fewer rows than the session has, on purpose.
     *
     * This is the whole trick behind `code-mirror attach` scrolling back
     * indefinitely: the desktop window is shorter than the frame the agent
     * draws, so every frame overflows and the surplus lands in that terminal's
     * own scrollback. Matching the PTY exactly — which looks like the obviously
     * correct thing to do — is precisely what leaves nothing to scroll.
     *
     * Columns still have to match, or wrapping lands in the wrong place.
     */
    const cellH = screenEl.offsetHeight / (term.rows || 1);
    const visibleRows = Math.max(6, Math.floor((stageEl.clientHeight - 4) / cellH));
    if (visibleRows !== term.rows) term.resize(session.cols, visibleRows);

    scrollToCursor();
    maybeSuggestResize();
    return;
  }

  term.resize(session.cols, session.rows);
  maybeSuggestResize();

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
  stageEl.scrollLeft = 0;
  stageEl.scrollTop = 0;
  layout();
}

/**
 * How much taller than the visible area the session is made.
 *
 * Only a little. The overshoot is what makes each repaint overflow the view and
 * spill into scrollback, but the agent pins its input box to the *bottom of the
 * session*, so overshooting hard leaves a gap of blank rows between the
 * conversation and the prompt — the input ends up alone at the bottom of the
 * screen with nothing above it. A small margin accumulates history steadily and
 * keeps the layout looking like a terminal of this size.
 *
 * Overridable with `?history=N`; raising it trades that layout for deeper
 * scrollback, and costs bytes too, since the agent redraws every row it owns.
 */
const HISTORY_FACTOR = clampFactor(new URL(location.href).searchParams.get('history'));

function clampFactor(raw) {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1 ? Math.min(n, 12) : 1.25;
}

/**
 * The grid to give the session for this screen: wide enough to need no sideways
 * panning, and deliberately *taller* than the viewport.
 *
 * ConPTY never hands us the lines an agent scrolls past the top — Claude Code
 * repaints its whole frame each time, so nothing is ever pushed into scrollback
 * and there is nothing to scroll back to (measured: a shell accumulates history
 * on the same PTY, an agent does not). Making the terminal taller than the
 * screen keeps that history inside the frame, where it can simply be scrolled.
 */
/** The font a grid should be sized for, independent of any fit-mode scaling. */
const REFERENCE_FONT = 15;

function viewportGrid() {
  const { w, h } = cellSize();
  if (!w || !h) return null;
  // In read mode the rendered font is already the one we want to measure. In fit
  // mode it is not: that font was chosen to make the current grid fit, so using
  // it would be circular. Cell size scales linearly, so derive the reference
  // cell instead of re-rendering. Measuring at the wrong font is what left a
  // strip of unused screen down the right-hand side.
  const scale = mode === 'read' ? 1 : REFERENCE_FONT / (term.options.fontSize || REFERENCE_FONT);
  const cellW = w * scale;
  const cellH = h * scale;
  const height = fullStageHeight || stageEl.clientHeight;
  const visibleRows = Math.max(1, Math.floor(height / cellH));
  // Extra rows only help where the view scrolls. In fit mode the whole grid is
  // scaled into the window, so a taller terminal would just shrink the text.
  const factor = mode === 'read' ? HISTORY_FACTOR : 1;
  return {
    cols: clamp(Math.round(stageEl.clientWidth / cellW), 40, 400),
    rows: clamp(Math.ceil(visibleRows * factor), 10, 400),
    visibleRows,
  };
}

/**
 * The honest fix for "it does not fill my phone" is to make the session the size
 * of the phone. That reflows the terminal for everyone watching, so it is an
 * explicit button rather than something that happens when a phone connects.
 */
function resizeToViewport() {
  const grid = viewportGrid();
  if (!grid || !session) return;
  if (grid.cols === session.cols && grid.rows === session.rows) { toast('already this size'); return; }
  control({ t: 'setsize', cols: grid.cols, rows: grid.rows });

  // Confirm from the server's `resized` frame rather than announcing success
  // optimistically: an older daemon, or a refusal, would otherwise be reported
  // as a resize that never happened.
  clearTimeout(pendingResize?.timer);
  pendingResize = {
    ...grid,
    timer: setTimeout(() => { pendingResize = null; toast('the daemon did not resize the session'); }, 2500),
  };
}

/**
 * When you are the only client, the session is your terminal, so it takes the
 * shape of your screen — a phone gets a phone-shaped session, a desktop gets a
 * desktop-shaped one, and neither inherits the other's geometry.
 *
 * With someone else attached it stays a suggestion instead: there is one PTY, so
 * reshaping it reflows their terminal too, and that is their call to share.
 */
function maybeSuggestResize() {
  if (!session) return;
  const grid = viewportGrid();
  if (!grid) return;
  // Ignore a difference of a row or two; only reshape when it actually matters.
  const off = Math.abs(grid.cols - session.cols) > 2 || Math.abs(grid.rows - session.rows) > 2;
  if (!off) return;
  // Rotating the device or resizing the window should re-fit; asking for the
  // same geometry twice should not.
  if (requestedGrid && requestedGrid.cols === grid.cols && requestedGrid.rows === grid.rows) return;
  requestedGrid = { cols: grid.cols, rows: grid.rows };

  if (soleViewer) {
    control({ t: 'setsize', cols: grid.cols, rows: grid.rows });
    toast(`sized to this screen (${grid.cols}×${grid.rows})`, 3000);
    return;
  }
  toast('another viewer is attached — press “size” to reshape for everyone', 4200);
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
  // Offset with `top`, not a transform: a transformed body becomes the
  // containing block for every position:fixed descendant, which quietly
  // relocates the log panel and the toast.
  document.body.style.top = vv && vv.offsetTop ? `${vv.offsetTop}px` : '0px';

  const keyboardOpen = vv ? window.innerHeight - vv.height > 140 : false;
  document.body.classList.toggle('keys', keyboardOpen);
  // Remember the keyboard-free height; the session is sized against that so a
  // keyboard appearing does not reflow the agent's view while you type into it.
  if (!keyboardOpen) {
    // Read after the class change so the key bar's own height is accounted for.
    requestAnimationFrame(() => { if (stageEl.clientHeight) fullStageHeight = stageEl.clientHeight; });
  }
  // A phone stays in read mode either way; only a desktop switches for the keyboard.
  if (!modePinnedByUser && !touch) setMode(keyboardOpen ? 'read' : 'fit');
  else layout();
  if (keyboardOpen) scrollToCursor();
}

// ------------------------------------------------------------ tap to move

/**
 * Agent TUIs (Claude Code included) turn mouse reporting on, so a tap is
 * swallowed as a mouse event that the application does not act on — the cursor
 * simply does not move. Tap-to-move therefore cannot defer to mouse mode; it has
 * to take the tap and suppress xterm's own handling.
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
  // getBoundingClientRect already accounts for CSS scale in fit mode and for
  // the stage's scroll offset in read mode.
  const scale = rect.width / screenEl.offsetWidth || 1;
  return {
    col: clamp(Math.floor((clientX - rect.left) / (w * scale)), 0, term.cols - 1),
    row: clamp(Math.floor((clientY - rect.top) / (h * scale)), 0, term.rows - 1),
  };
}

let pointer = null;

stageEl.addEventListener('pointerdown', (ev) => {
  pointer = { x: ev.clientX, y: ev.clientY, lastY: ev.clientY, at: Date.now(), moved: false, scrollAccum: 0 };
});

/**
 * Vertical dragging scrolls the terminal's scrollback directly.
 *
 * xterm keeps the history correctly — `scrollLines` reaches it — but its
 * viewport element does not always size its scroll area to match, so the
 * browser sees nothing to scroll and a swipe does nothing. Driving the terminal
 * ourselves sidesteps that entirely; horizontal panning is still the browser's.
 */
stageEl.addEventListener('pointermove', (ev) => {
  if (!pointer) return;
  if (Math.abs(ev.clientX - pointer.x) > 8 || Math.abs(ev.clientY - pointer.y) > 8) pointer.moved = true;
  if (!term || mode !== 'read') return;

  const dy = ev.clientY - pointer.lastY;
  pointer.lastY = ev.clientY;
  pointer.scrollAccum += dy;

  const { h } = cellSize();
  if (!h) return;
  const lines = Math.trunc(pointer.scrollAccum / h);
  if (!lines) return;
  pointer.scrollAccum -= lines * h;
  // Dragging down reveals earlier output, as it does on any touch surface.
  term.scrollLines(-lines);
});

// A wheel is the same gesture with a mouse.
stageEl.addEventListener('wheel', (ev) => {
  if (!term || mode !== 'read') return;
  ev.preventDefault();
  term.scrollLines(Math.sign(ev.deltaY) * 3);
}, { passive: false });

stageEl.addEventListener('pointerup', (ev) => {
  const p = pointer;
  pointer = null;
  if (!p || p.moved || !term || !tapToMove) return;
  if (Date.now() - p.at > 600) return;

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

/**
 * The conversation history, oldest first.
 *
 * This is not a convenience view — for an agent session it is the *only* one.
 * Claude Code repaints its viewport in place instead of letting output scroll
 * off, so the terminal accumulates no scrollback and there is nothing to scroll
 * back through. The transcript is what remembers.
 */
function renderHistory() {
  const box = $('events');
  if (!events.length) {
    box.innerHTML = session?.adapter
      ? '<div class="empty">Nothing recorded yet.</div>'
      : '<div class="empty">This session has no activity feed — scroll the terminal instead.</div>';
    return;
  }
  box.innerHTML = events.map((e) => {
    const time = new Date(e.at).toTimeString().slice(0, 8);
    const cls = e.kind === 'tool-denied' ? 'denied' : e.kind === 'prompt' ? 'prompt' : '';
    return `<div class="ev"><time>${time}</time><span class="k ${cls}">${EVENT_LABEL[e.kind] || e.kind}</span>`
      + `<span class="d">${escapeHtml(summarise(e))}</span></div>`;
  }).join('');
  box.scrollTop = box.scrollHeight;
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
    opt.textContent = `${s.name}${flag}`;
    opt.title = s.cwd;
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
      soleViewer = session.clients === 0;
      requestedGrid = null;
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
      if (pendingResize) {
        clearTimeout(pendingResize.timer);
        pendingResize = null;
        toast(`session is now ${msg.cols}×${msg.rows} for everyone`, 3400);
      }
      layout();
    } else if (msg.t === 'peers') {
      peerEl.textContent = msg.n > 1 ? `· ${msg.n} viewers` : '';
      // The same rule as a terminal: when everyone else leaves, this view is
      // the session's shape again.
      const nowAlone = msg.n === 1 && !soleViewer;
      soleViewer = msg.n === 1;
      if (nowAlone) { requestedGrid = null; maybeSuggestResize(); }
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

const CHORDS = { 'shift-tab': () => K.encodeSpecial('tab', { shift: true }) };

for (const button of document.querySelectorAll('#keys button[data-special], #keys button[data-text], #keys button[data-chord]')) {
  // pointerdown, not click: it fires before the soft keyboard can steal focus.
  button.addEventListener('pointerdown', (ev) => {
    ev.preventDefault();
    const { special, text, chord } = button.dataset;
    if (chord) send(CHORDS[chord]());
    else send(special ? K.encodeSpecial(special, mods) : K.encodeChar(text, mods));
    consumeMods();
  });
}

// Local scrollback movement — nothing is sent to the agent. A phone cannot rely
// on a swipe reaching the right layer, and being unable to read back over what
// the agent just did is worse than any missing key.
for (const button of document.querySelectorAll('#keys button[data-scroll]')) {
  button.addEventListener('pointerdown', (ev) => {
    ev.preventDefault();
    if (!term) return;
    const up = button.dataset.scroll === 'up';
    const page = Math.max(1, Math.floor(stageEl.clientHeight / cellSize().h) - 2);

    // History lives in two different places depending on the program. A shell
    // pushes it into scrollback; an agent repaints its frame, so its history is
    // the part of the grid above the viewport. Move whichever exists.
    if (term.buffer.active.baseY > 0) { term.scrollLines(up ? -page : page); return; }
    if (stageEl.scrollHeight > stageEl.clientHeight + 2) {
      stageEl.scrollTop += (up ? -page : page) * cellSize().h;
      return;
    }
    toast(session?.adapter ? 'no history yet — “log” has the conversation' : 'nothing to scroll back to');
  });
}

for (const button of document.querySelectorAll('.mod')) {
  button.addEventListener('pointerdown', (ev) => { ev.preventDefault(); toggleMod(button.dataset.mod); });
}

// Focusing xterm's textarea is what actually raises the soft keyboard, and it
// has to happen inside a real gesture handler.
$('kbd').addEventListener('click', () => {
  term?.focus();
  setTimeout(scrollToCursor, 350);
});

$('mode').addEventListener('click', () => setMode(mode === 'fit' ? 'read' : 'fit', true));
$('size').addEventListener('click', resizeToViewport);

$('tapmove').addEventListener('click', () => {
  tapToMove = !tapToMove;
  $('tapmove').classList.toggle('on', tapToMove);
  toast(tapToMove ? 'tap places the cursor' : 'taps go to the program as mouse clicks');
});

$('refresh').addEventListener('click', () => control({ t: 'refresh' }));

$('hist').addEventListener('click', () => {
  const panel = $('history');
  panel.classList.toggle('on');
  $('hist').classList.toggle('on', panel.classList.contains('on'));
  if (panel.classList.contains('on')) renderHistory();
});

$('lock').addEventListener('click', () => control({ t: lockHeld ? 'unlock' : 'lock' }));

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
  if (!window.isSecureContext) { toast('needs https or an ssh tunnel to localhost', 4000); return; }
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
  $('mode').textContent = mode === 'read' ? 'fit' : 'read';
  $('mode').classList.toggle('on', mode === 'read');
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
