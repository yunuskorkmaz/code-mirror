'use strict';

const $ = (id) => document.getElementById(id);
const K = window.CodeMirrorKeys;

const statusEl = $('status');
const sessionsEl = $('sessions');
const stageEl = $('stage');
const screenEl = $('screen');

const encoder = new TextEncoder();

const TOKEN_KEY = 'code-mirror-token';

/**
 * The token, remembered once it has been seen.
 *
 * An installed app launches at the manifest's `start_url`, which is `/` — no
 * query string, so the token that was in the link you installed from is gone and
 * every API call comes back 401. The same happens to a bookmark. Keeping it here
 * is what makes "add to home screen" produce something that actually opens.
 *
 * It is no more exposed than it already was: the token arrived in a URL, so it
 * is in history anyway, and this store is per-origin. It is cleared as soon as
 * the daemon rejects it, which is what happens when the daemon restarts and
 * generates a new one.
 */
const token = readToken();

function readToken() {
  const fromUrl = new URL(location.href).searchParams.get('token');
  try {
    if (fromUrl) { localStorage.setItem(TOKEN_KEY, fromUrl); return fromUrl; }
    return localStorage.getItem(TOKEN_KEY);
  } catch { return fromUrl; }
}

function forgetToken() {
  try { localStorage.removeItem(TOKEN_KEY); } catch { /* nothing to forget */ }
}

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
/** Rows currently rendered, so a changed grid is only re-anchored once. */
let renderedRows = 0;
/**
 * Whether the view is still tracking the cursor.
 *
 * Maintained in `scrollHistory()` — the one place every deliberate scroll goes
 * through — rather than from the stage's `scroll` event, which is delivered a
 * frame late: an agent repaint arriving in between drags the reader back down,
 * which is exactly the "I scrolled up and it jumped back" failure.
 *
 * This replaces a test for "is the view at the bottom of the grid", which is the
 * same question only when the cursor is at the bottom of the grid. It is for an
 * agent, whose input box is pinned there; it is not for a shell, whose prompt
 * walks down the grid as output arrives — so pressing Enter in a session taller
 * than the window moved the cursor out of sight and nothing followed it.
 */
let followingCursor = true;
/**
 * Stage height with no on-screen keyboard.
 *
 * The session is sized against this rather than the live height. A keyboard is
 * transient — reshaping the terminal every time it appears would reflow the
 * agent's whole view in the middle of typing into it. What the keyboard does
 * change is how many rows we *render*, which costs nothing.
 */
let fullStageHeight = 0;
/** How many clients are attached, us included; drives the peer readout. */
let peerCount = 1;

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

/**
 * Send scrolling to the program instead of moving this view. Off by default.
 *
 * A TUI that wants the wheel says so with `CSI ?1000h`, and under ConPTY that
 * request never arrives: measured with a program that turned on 1000/1002/1003
 * and SGR, xterm still reported `mouseTrackingMode: "none"` while the same
 * program's text rendered fine. ConPTY swallows the mode-setting sequences, so
 * there is nothing to detect.
 *
 * The input direction is fine. With the mode set locally, xterm encodes a wheel
 * as SGR and the program receives it — verified end to end, three `WHEEL UP`
 * reports with the right column and row. So this is set here rather than
 * detected, and it has to be a choice: a program that does not want mouse
 * reports gets `ESC[<64;8;4M` typed into it, which is worse than a scroll that
 * does nothing.
 */
let scrollToApp = false;

/**
 * Tracking *and* SGR, for a program whose own request never arrived. Never sent
 * when the program already has a mode: `?1002h` after a program asked for
 * `?1003h` downgrades "any movement" to "drag only", which is a worse terminal
 * than the one it asked for.
 */
const MOUSE_ON = '\x1b[?1003h\x1b[?1006h';
const MOUSE_OFF = '\x1b[?1003l\x1b[?1002l\x1b[?1000l';
/** The encoding, kept separate: it is set for the program's own mode too. */
const SGR_ON = '\x1b[?1006h';

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

/**
 * The reading font, and the ceiling fit mode is allowed to grow to.
 *
 * A guessed default is always wrong for somebody: eyesight, screen density and
 * how far away a phone is held are not things this code can measure, and the
 * only honest answer to "the text is too big" is a control. Remembered per
 * device rather than per session, because it describes the person looking and
 * not the thing being looked at.
 *
 * It does more than legibility. The grid this client asks the session for is
 * derived from the cell size, so a larger font means a smaller session — fewer
 * columns for the agent to lay out in. That trade is the user's to make.
 */
const FONT_MIN = 9;
const FONT_MAX = 26;
let readFont = clamp(Number(localStorage.getItem('code-mirror-font')) || (touch ? 14 : 15), FONT_MIN, FONT_MAX);

// ------------------------------------------------------------------ theme

/**
 * Two settings, not one.
 *
 * The chrome follows `system`, `light` or `dark`; the terminal has its own
 * choice and defaults to dark whatever the page is doing. Every TUI worth
 * mirroring — Claude Code, psmux, anything with a status line — is written for a
 * dark terminal: dim greys for secondary text, bright primaries for emphasis.
 * On white the greys vanish and the brights glare, so a light terminal is a
 * thing to opt into rather than something the page theme should impose.
 */
const THEME_KEY = 'code-mirror-theme';
const TERM_THEME_KEY = 'code-mirror-term-theme';
let themeMode = localStorage.getItem(THEME_KEY) || 'system';
let termThemeMode = localStorage.getItem(TERM_THEME_KEY) || 'dark';

/**
 * Neither background is at the extreme of its range, and that is load-bearing:
 * agent menus mark the selected row with background colour 16 (#000000) and
 * colour 15 (#ffffff), so a terminal painted with either has rows that are
 * highlighted and look identical to the rest of the list.
 */
function termTheme() {
  return termThemeMode === 'light'
    ? { background: '#fcfcfd', foreground: '#1a1f26', cursor: '#2563eb', selectionBackground: '#cfe0fb' }
    : { background: '#12181f', foreground: '#d7dde4', cursor: '#6ea8fe' };
}

function applyTheme() {
  document.documentElement.dataset.theme = themeMode;
  // The address bar and the app's own splash colour, which is what an installed
  // PWA shows before a single pixel of this page has painted.
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) {
    const dark = themeMode === 'dark'
      || (themeMode === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
    meta.setAttribute('content', dark ? '#0b0d10' : '#f4f6f8');
  }
  if (term) term.options.theme = termTheme();
  /**
 * Stop this session buzzing phones.
 *
 * Per session rather than per device, because what gets tiresome is one session
 * asking constantly — a long agent run that stops for permission every couple of
 * minutes — not notifications as an idea. Muting leaves the activity strip and
 * the log alone: the session is still observed, it just stops being a reason to
 * pick the phone up.
 */
$('mute').addEventListener('click', () => {
  const next = !(session && session.muted);
  if (session) session.muted = next;
  control({ t: 'mute', muted: next });
  renderMute();
});

function renderMute() {
  const muted = Boolean(session && session.muted);
  $('mute').classList.toggle('on', muted);
  $('mute').textContent = muted ? 'muted — tap to unmute' : 'mute this session';
}

for (const button of document.querySelectorAll('#menu button[data-theme-mode]')) {
    button.classList.toggle('on', button.dataset.themeMode === themeMode);
  }
  for (const button of document.querySelectorAll('#menu button[data-term-theme]')) {
    button.classList.toggle('on', button.dataset.termTheme === termThemeMode);
  }
}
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
  renderedRows = 0;
  followingCursor = true;
  // A new terminal starts with no modes at all, so the SGR decision is open again.
  sgrSetFor = 'none';
  term = new Terminal({
    fontFamily: 'ui-monospace, "Cascadia Mono", "SF Mono", Consolas, monospace',
    fontSize: 14,
    cursorBlink: true,
    allowProposedApi: true,
    scrollback: 5000,
    theme: termTheme(),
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
  interceptComposition(textarea);
}

/**
 * Send composing text as it is typed, and keep xterm out of it.
 *
 * The attributes above are a request, and Gboard honours them halfway: it stops
 * predicting, but it still opens a composition for each new word. xterm holds
 * composing text back until `compositionend`, so the first letter after every
 * space arrives late or not at all — "web de bazen ilk harfler" typed into the
 * terminal comes out as "eb e azen lk arfler". Every word, its first character.
 *
 * So the composition events are taken in the capture phase and
 * `stopImmediatePropagation()` keeps xterm's own handlers from ever seeing them.
 * That is the part the old comment here warned about — intercepting these while
 * xterm is also listening sends every character twice. Taking them away from
 * xterm entirely is what makes it safe: exactly one path sends, and it is this
 * one.
 *
 * Only the *new* part of the composing text is sent. A keyboard composing a word
 * re-sends the whole of it on every keystroke — "y", "yo", "yor" — so committing
 * each verbatim would type "yyoyor".
 */
function interceptComposition(textarea) {
  let composing = '';

  const flush = (text) => {
    const next = text || '';
    const delta = next.startsWith(composing) ? next.slice(composing.length) : next;
    composing = next;
    if (!delta) return;
    send(K.encodeChar(delta, mods));
    consumeMods();
  };

  const capture = (name, handler) => textarea.addEventListener(name, (ev) => {
    // xterm listens on the same element; without this both of us send.
    ev.stopImmediatePropagation();
    handler(ev);
  }, true);

  capture('compositionstart', () => { composing = ''; });
  capture('compositionupdate', (ev) => flush(ev.data));
  capture('compositionend', (ev) => {
    flush(ev.data);
    composing = '';
    // The textarea keeps whatever was composed; left there it becomes the next
    // composition's starting point and the delta maths goes wrong.
    textarea.value = '';
  });
}

/** Cell size measured from the rendered grid rather than xterm internals. */
function cellSize() {
  return { w: screenEl.offsetWidth / (term.cols || 1), h: screenEl.offsetHeight / (term.rows || 1) };
}

/**
 * Move through history by `lines`; negative goes backwards, as in xterm.
 *
 * Two different places can hold it, and for any given program only one of them
 * ever does. A shell pushes output past the top into xterm's scrollback. An
 * agent repaints its frame in place and never scrolls anything off, so its
 * earlier output is simply the part of the grid below the fold — `viewportGrid()`
 * makes the session taller than the screen precisely so there is one. Moving
 * whichever exists is what makes a swipe, a wheel and the ⇞/⇟ buttons behave
 * the same in both.
 */
function scrollHistory(lines) {
  if (!term || !lines) return false;
  let moved = false;
  if (term.buffer.active.baseY > 0) { term.scrollLines(lines); moved = true; }
  else {
    const { h } = cellSize();
    if (h && stageEl.scrollHeight > stageEl.clientHeight + 2) {
      stageEl.scrollTop += lines * h;
      moved = true;
    }
  }
  // Every deliberate scroll comes through here, so this is where the decision to
  // stop chasing the cursor is made — and it is made from where the view
  // actually ended up, not from the direction of the gesture.
  if (moved) followingCursor = cursorInView();
  return moved;
}

/**
 * Put the cursor in view once the new grid has actually been laid out.
 *
 * `term.resize()` does not resize the rendered element synchronously, and the
 * WebGL renderer reallocates its canvas a frame later again, so a single
 * `requestAnimationFrame` can measure the *old* height and anchor the view to a
 * position that no longer means anything. Nothing corrects it afterwards: a
 * shell sitting at an idle prompt emits no cursor moves, so the view stays
 * wherever that mistimed measurement left it — which is the blank screen you get
 * when the content is in the first two rows and the view is somewhere else.
 *
 * Two frames is the usual "after layout and paint" idiom; the timeout covers the
 * renderer taking longer than that. Re-anchoring an already-correct view is a
 * no-op, so running twice costs nothing.
 */
function anchorOnCursor() {
  requestAnimationFrame(() => requestAnimationFrame(() => scrollToCursor(true)));
  setTimeout(() => scrollToCursor(true), 120);
}

/** Is the cursor inside the visible band right now? */
function cursorInView() {
  if (!term) return true;
  const buffer = term.buffer.active;
  // Scrolled up into xterm's own scrollback: the cursor is below by definition.
  if (buffer.viewportY < buffer.baseY) return false;
  const { h } = cellSize();
  if (!h) return true;
  const y = buffer.cursorY * h;
  return y >= stageEl.scrollTop - h && y <= stageEl.scrollTop + stageEl.clientHeight;
}

/**
 * Set mouse reporting in this view, since the program's own request cannot get
 * here. Written into the local terminal only — it never reaches the PTY.
 */
function applyMouseMode() {
  if (!term) return;
  if (!scrollToApp) { term.write(MOUSE_OFF); ensureSgr(); return; }
  // A program that already asked for the mouse keeps the mode it chose; the
  // toggle exists for the one whose request never made it here.
  term.write(term.modes.mouseTrackingMode === 'none' ? MOUSE_ON : SGR_ON);
}

/**
 * Give mouse reports the SGR encoding whenever anything is tracking the mouse.
 *
 * ConPTY forwards the *tracking* mode and drops the *encoding* one: measured
 * against psmux, which asks for `?1003h` and `?1006h`, the snapshot a joining
 * client receives contains `?1003h` and no `?1006h` at all — not because the
 * serializer omits it, but because those bytes never reach the daemon. So the
 * client reports in the legacy X10 encoding while the application waits for SGR,
 * and scrolling does nothing.
 *
 * Enabling SGR unasked is safe here rather than a guess: X10 cannot express a
 * column past 223, and sessions are routinely wider than that, so for these
 * terminals it is not an encoding anyone can be relying on. There is no
 * mode-change event to hang this on, so it is re-checked on the same tick that
 * decides whether the scroll pad is worth showing.
 */
let sgrSetFor = 'none';

function ensureSgr() {
  if (!term) return;
  const tracking = term.modes.mouseTrackingMode;
  // Only on the transition. Writing it every tick would push a sequence into the
  // terminal once a second for the lifetime of the session, which is a repaint
  // and a wasted write for something that has not changed.
  if (tracking === sgrSetFor) return;
  sgrSetFor = tracking;
  if (tracking !== 'none') term.write(SGR_ON);
}

/**
 * Whether a scroll gesture belongs to the program rather than to this view.
 *
 * Asked of the terminal, not of the toggle. A program that is tracking the mouse
 * has already been handed this gesture by xterm, so moving the view as well
 * counts it twice. `scrollToApp` only decides whether a program that never asked
 * gets tracking turned on for it.
 */
const appWantsMouse = () => Boolean(term) && term.modes.mouseTrackingMode !== 'none';

/**
 * Hand a wheel to the program. Dispatched as a real event on xterm's own
 * element rather than encoded here, because xterm knows which protocol and
 * encoding are in force and this file would only be guessing at SGR.
 */
function sendWheel(up, count, clientX, clientY) {
  const el = screenEl.querySelector('.xterm-screen') || term?.element;
  if (!el) return;
  const rect = el.getBoundingClientRect();
  const x = clientX ?? rect.left + rect.width / 2;
  const y = clientY ?? rect.top + rect.height / 2;
  for (let i = 0; i < Math.min(Math.max(1, count), 12); i++) {
    el.dispatchEvent(new WheelEvent('wheel', {
      deltaY: up ? -120 : 120, clientX: x, clientY: y, bubbles: true, cancelable: true,
    }));
  }
}

/** Whether `scrollHistory()` would move anything — the two places, asked once. */
function hasHistory() {
  if (!term) return false;
  return term.buffer.active.baseY > 0 || stageEl.scrollHeight > stageEl.clientHeight + 2;
}

/**
 * Show the scroll pad only when it would do something.
 *
 * Whether there is anything to scroll is not a property of the UI but of the
 * program: an agent on the alternate screen has no history at all, and offering
 * a control that can only ever answer "nothing to scroll back to" is worse than
 * offering none. History appears the moment the program starts producing it, so
 * this is re-checked rather than decided once.
 */
function updateScrollPad() {
  // With scrolling handed to the program there is always something for the pad
  // to do, whether or not this view has any history of its own.
  $('scrollpad').classList.toggle('on', hasHistory() || appWantsMouse());
}

/**
 * Why there is nothing to scroll back to, said accurately rather than hopefully.
 *
 * A program on the alternate screen has no history *by construction* — the
 * alternate buffer does not have one — so "no history yet" is a lie: waiting
 * will never produce any. Which screen Claude Code draws to is its `tui`
 * setting, and on `default` its output scrolls into real scrollback that this
 * view walks like any other terminal's. Measured: the same session serialized
 * from the main screen hands a joining client `baseY` 37; from the alternate
 * screen, 0.
 */
function noHistoryReason() {
  if (term?.buffer.active.type === 'alternate') {
    return 'this program draws to the alternate screen, which has no scrollback at all'
      + ' — set Claude Code’s tui to “default”, or read “log”';
  }
  return session?.adapter ? 'no history yet — “log” has the conversation' : 'nothing to scroll back to';
}

/**
 * Keep the cursor in view. Scrolling the stage natively rather than translating
 * the grid is what lets a finger drag work at all — the browser owns the
 * gesture, so momentum, bounce and two-axis panning come for free.
 */
function scrollToCursor(force = false) {
  if (!term || mode !== 'read') return;
  const buffer = term.buffer.active;
  // Reading back through history is a deliberate act; do not drag the view back
  // to the cursor every time the agent repaints its status line. Both places
  // history can live have to be respected: xterm's scrollback for a shell, and
  // a scrolled-up stage for an agent whose grid is taller than the screen.
  if (buffer.viewportY < buffer.baseY) return;
  // `force` is for a grid that has just changed, where there is no reading
  // position to preserve and the cursor is the only thing worth showing.
  if (!force && !followingCursor) return;
  if (force) followingCursor = true;
  const { w, h } = cellSize();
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

  // Under `smallest` the session is only ever as big as the smallest client, so
  // there is nothing to scroll and nothing to scale: render exactly the grid.
  if (session.sizePolicy === 'smallest') {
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
    term.options.fontSize = readFont;

    /**
     * Render exactly the session's grid — every row of it, including the rows
     * that do not fit on screen.
     *
     * This used to render fewer rows on purpose, to make each repaint overflow
     * into xterm's scrollback. That is wrong for an agent in two ways, both
     * measured. An agent finishes its frame by putting the cursor back in its
     * input box with an absolute move (`ESC[38;9H` for a 40-row session); in a
     * 32-row terminal row 38 does not exist, so the cursor is clamped to the
     * bottom and lands on the hint line *below* the box — you type in one place
     * and watch the caret sit in another. And it buys nothing anyway: the same
     * frame left `baseY` at 0 in both terminals, because a frame drawn with
     * absolute positioning and `ESC[K` never scrolls anything off.
     *
     * By default the session is exactly this screen, so there is no fold. When
     * there is one — `?history=N`, or a session sized by a client with a bigger
     * screen — land on the cursor.
     *
     * This used to park at the bottom instead, which is right for an agent whose
     * input box is pinned to the bottom of the grid and badly wrong for a shell,
     * whose banner and first prompt are at the *top*: you open a shell, see a
     * screen of blank rows, and have to press Enter until the prompt walks down
     * into view. The cursor is where the interesting thing is in both cases.
     */
    term.resize(session.cols, session.rows);
    if (renderedRows !== session.rows) {
      renderedRows = session.rows;
      anchorOnCursor();
    }

    scrollToCursor();
    return;
  }

  term.resize(session.cols, session.rows);

  const availW = stageEl.clientWidth - 8;
  const availH = stageEl.clientHeight - 8;
  if (availW <= 0 || availH <= 0) return;

  // Fitting by font size rather than CSS scale keeps text crisp when the
  // viewport is larger than the session, which is the usual desktop case.
  //
  // The ceiling is the reading size, not an arbitrary maximum. Fit means "show
  // the whole grid", and it used to pursue "fill the whole window" as well —
  // which is the same thing only when the grid's aspect ratio matches the
  // window's. When it does not, the shorter axis has slack and the font grows to
  // take it: a 40×12 session in a 644×1015 stage reached 27.7px, measured, and a
  // narrower window drove it to the old 40px ceiling, where the loop stops with
  // the grid wider than the stage and the text is both enormous and cut off.
  // Growing past legible buys nothing anyone asked for.
  for (let i = 0; i < 4; i++) {
    const w = screenEl.offsetWidth;
    const h = screenEl.offsetHeight;
    if (!w || !h) return;
    const ratio = Math.min(availW / w, availH / h);
    if (Math.abs(ratio - 1) < 0.02) break;
    const next = Math.round(clamp(term.options.fontSize * ratio, 6, readFont) * 10) / 10;
    if (next === term.options.fontSize) break;
    term.options.fontSize = next;
  }

  const leftover = Math.min(availW / screenEl.offsetWidth, availH / screenEl.offsetHeight);
  screenEl.style.transform = leftover < 1 ? `scale(${leftover})` : 'none';
}

function setMode(next, byUser = false) {
  if (byUser) modePinnedByUser = true;
  mode = next;
  // The label is the mode you are *in*, not the one you would switch to. The
  // other way round reads as a statement about the current state and is wrong
  // exactly when you most need to know which one you are looking at.
  $('mode').textContent = next === 'read' ? 'readable text' : 'fit to screen';
  $('mode').classList.toggle('on', next === 'read');
  stageEl.scrollLeft = 0;
  stageEl.scrollTop = 0;
  layout();
  // The two modes derive different grids from the same window — fit scales the
  // whole thing in, read keeps a legible font — so the switch is a real change.
  reportGrid();
}

/**
 * How much taller than the visible area the session is made. Default: not at all.
 *
 * The idea was that a session taller than the screen keeps earlier output inside
 * the grid, where it can be scrolled back to. It works, and it is not worth what
 * it costs. The agent pins its input box to the bottom of the *session*, so any
 * overshoot puts the thing you type into below the fold: the screen fills with
 * conversation and the prompt is somewhere further down. A quarter of a screen
 * of recoverable history is a poor trade for not being able to see the prompt,
 * and the agent redraws every row it owns, so those rows cost bytes on every
 * frame — which is felt precisely on the phone the history was meant to help.
 *
 * For an agent the honest answer to reading further back is `log`, which is the
 * transcript itself and reaches far beyond any grid. For a shell nothing is
 * needed: output scrolls into xterm's scrollback on its own.
 *
 * `?history=N` still asks for the taller grid. When one is in use the view is
 * parked at the bottom so the prompt is where it belongs and the extra rows are
 * something you scroll *up* into.
 */
const HISTORY_FACTOR = clampFactor(new URL(location.href).searchParams.get('history'));

function clampFactor(raw) {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1 ? Math.min(n, 12) : 1;
}

/** The grid to give the session for this screen. */

function viewportGrid() {
  // Nothing has been rendered yet when the page opens with no sessions at all,
  // and the new-session form asks for a grid before there is one to measure.
  if (!term) return null;
  // A minimised window, a backgrounded tab and a hidden stage all measure zero.
  // Reporting what that implies — the 40×10 minimum — would collapse the session
  // for everyone else attached to it, because under `latest` this client is
  // still the one that most recently spoke. There is no geometry here to offer,
  // so offer none.
  if (!stageEl.clientWidth || !stageEl.clientHeight) return null;
  const { w, h } = cellSize();
  if (!w || !h) return null;
  // In read mode the rendered font is already the one we want to measure. In fit
  // mode it is not: that font was chosen to make the current grid fit, so using
  // it would be circular. Cell size scales linearly, so derive the reference
  // cell instead of re-rendering. Measuring at the wrong font is what left a
  // strip of unused screen down the right-hand side.
  const scale = mode === 'read' ? 1 : readFont / (term.options.fontSize || readFont);
  const cellW = w * scale;
  const cellH = h * scale;
  const height = fullStageHeight || stageEl.clientHeight;
  // The extra pixel absorbs fractional line heights. Without it the grid can end
  // up a hair taller than the stage, which raises a scrollbar and clips the last
  // row — the agent's hint line, sliced in half.
  const visibleRows = Math.max(1, Math.floor((height - 1) / cellH));
  // Extra rows only help where the view scrolls. In fit mode the whole grid is
  // scaled into the window, so a taller terminal would just shrink the text.
  const factor = mode === 'read' ? HISTORY_FACTOR : 1;
  return {
    // Floor, never round. Rounding up asks for a grid wider than the stage, and
    // the horizontal scrollbar that appears then eats height from the stage —
    // so half a column of rounding costs a whole row off the bottom.
    cols: clamp(Math.floor(stageEl.clientWidth / cellW), 40, 400),
    rows: clamp(Math.ceil(visibleRows * factor), 10, 400),
    visibleRows,
  };
}

/**
 * The honest fix for "it does not fill my phone" is to make the session the size
 * of the phone. Naming a geometry by hand and asking the session to keep
 * following whoever types are contradictory instructions, so this pins it — the
 * same thing tmux's `resize-window` does to `window-size`.
 */
function resizeToViewport() {
  const grid = viewportGrid();
  if (!grid || !session) return;
  control({ t: 'setsize', cols: grid.cols, rows: grid.rows, sizePolicy: 'pinned' });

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
 * Report the grid this screen wants, and let the session's policy decide.
 *
 * Deliberately *not* called from `layout()`. Layout runs on every `resized`
 * frame, so reporting from there means any change to the session provokes this
 * client into asking for its own shape back — two clients then take it in turns
 * to reshape the PTY forever. What this reports is a property of the window,
 * and only the window changing should send it.
 *
 * Under the default `latest` this is the entire resize story: the session wears
 * the shape of whichever client was used last, so picking up the phone gives a
 * phone-shaped session and typing on the desktop takes it back. Nothing here
 * demands a reshape — the daemon owns that decision, which is what stopped each
 * client from holding half the policy and disagreeing about the other half.
 */
function reportGrid() {
  if (!session) return;
  const grid = viewportGrid();
  if (!grid) return;
  // Only when this view genuinely changed shape. Fit mode chooses its font by
  // iterating to within a couple of percent, so the grid it derives wobbles by
  // a row or two between repaints; re-reporting on that wobble is how the
  // browser ended up shoving every other client aside the moment one attached.
  if (requestedGrid && Math.abs(requestedGrid.cols - grid.cols) <= 2 && Math.abs(requestedGrid.rows - grid.rows) <= 2) return;
  requestedGrid = { cols: grid.cols, rows: grid.rows };
  control({ t: 'resize', cols: grid.cols, rows: grid.rows });

  // A pinned session will not act on that, so say so once rather than leaving
  // the view mysteriously the wrong shape.
  const off = Math.abs(grid.cols - session.cols) > 2 || Math.abs(grid.rows - session.rows) > 2;
  if (off && session.sizePolicy === 'pinned') {
    toast('this session is pinned — “size” reshapes it for this screen', 4200);
  }
}

const POLICY_LABEL = { latest: 'follows whoever types', smallest: 'fits every client', pinned: 'pinned' };

function setPolicy(policy) {
  control({ t: 'policy', sizePolicy: policy });
}

function renderPolicy() {
  for (const button of document.querySelectorAll('#menu button[data-policy]')) {
    button.classList.toggle('on', button.dataset.policy === session?.sizePolicy);
  }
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
  // The window actually changed — rotation, a resized browser window, the
  // keyboard coming up. This is the one place that legitimately re-offers a
  // grid, which is why it is here and not in `layout()`.
  reportGrid();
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
 * The vertical gesture is taken from the browser and routed through
 * `scrollHistory()`.
 *
 * It cannot simply be left to native scrolling, because where the history lives
 * depends on the program: for a shell it is inside xterm's own viewport, whose
 * scroll area the browser does not reliably see, and for an agent it is the
 * off-screen part of the grid, which is the stage. One handler covers both.
 * Horizontal panning is still the browser's.
 */
stageEl.addEventListener('pointermove', (ev) => {
  if (!pointer) return;
  if (Math.abs(ev.clientX - pointer.x) > 8 || Math.abs(ev.clientY - pointer.y) > 8) pointer.moved = true;
  // Handing the drag to the program is worth doing in either view mode; moving
  // this view is only meaningful in `read`, where there is somewhere to move to.
  if (!term || (mode !== 'read' && !appWantsMouse())) return;

  const dy = ev.clientY - pointer.lastY;
  pointer.lastY = ev.clientY;
  pointer.scrollAccum += dy;

  const { h } = cellSize();
  if (!h) return;
  const lines = Math.trunc(pointer.scrollAccum / h);
  if (!lines) return;
  pointer.scrollAccum -= lines * h;
  // Dragging down reveals earlier output, as it does on any touch surface.
  if (appWantsMouse()) sendWheel(lines > 0, Math.abs(lines), ev.clientX, ev.clientY);
  else scrollHistory(-lines);
});

// A wheel is the same gesture with a mouse.
stageEl.addEventListener('wheel', (ev) => {
  if (!term) return;
  // xterm sits inside the stage, so it saw this event first and has already
  // encoded and sent it. Claiming it here as well would scroll the view too.
  if (appWantsMouse()) return;
  if (mode !== 'read') return;
  ev.preventDefault();
  scrollHistory(Math.sign(ev.deltaY) * 3);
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

/**
 * The status line, and the window title with it.
 *
 * An installed app shows its title in the task switcher and on the home screen,
 * so leaving it at "code-mirror" while three sessions are running is the
 * difference between switching to a session and hunting for one.
 */
function setLive() {
  if (!session) return;
  if (session.exited) setStatus(`exited (${session.exited.exitCode})`, 'dead');
  // Live is the boring case and says so with a dot; the geometry and the policy
  // moved into the menu, where they are read rather than glanced at.
  else setStatus(`live · ${session.cols}×${session.rows}`, 'live');
  statusEl.title = session.exited ? '' : `${session.cols}×${session.rows} — ${POLICY_LABEL[session.sizePolicy] || ''}`;
  renderTitle();
}

function renderTitle() {
  const flag = state?.status === 'awaiting-input' ? '⚠ ' : '';
  document.title = session ? `${flag}${session.name} · code-mirror` : 'code-mirror';
}

/** What the session actually is, for the times "live · 120×32" is not enough. */
function renderFacts() {
  if (!session) { $('facts').innerHTML = ''; return; }
  const rows = [
    ['where', session.cwd],
    ['running', session.command],
    ['size', `${session.cols}×${session.rows} — ${POLICY_LABEL[session.sizePolicy] || session.sizePolicy}`],
    ['viewers', String(peerCount)],
  ];
  if (session.exited) rows.push(['exited', `code ${session.exited.exitCode}`]);
  $('facts').innerHTML = rows.map(([k, v]) => `<span>${k}</span><b>${escapeHtml(v)}</b>`).join('');
  renderKillLabel();
}

/** A session whose whole job is being a client of something else that keeps running. */
function isAttachSession(s) {
  return /(^|[\\/])psmux(\.exe)?"?\s+(a|at|attach|attach-session)\b/i.test(s?.command || '');
}

/**
 * "Terminate" is the wrong word for a psmux client, and the wrong word here is
 * the difference between using the button and never touching it.
 *
 * Measured: killing the PTY of a `psmux attach` session leaves the psmux session
 * in `ls` and clears its `(attached)` flag — the multiplexer outlives its client,
 * which is the entire point of a multiplexer. What ends is the mirror, so that is
 * what the button says. The mirror's own session disappears either way; nothing
 * about the DELETE changes, only what it is called.
 */
function renderKillLabel() {
  const detach = isAttachSession(session);
  killLabel = detach ? 'detach from psmux' : 'terminate session';
  killConfirm = detach ? 'really detach?' : 'really terminate?';
  $('kill').classList.toggle('danger', !detach);
  $('kill').title = detach
    ? 'closes this mirror; the psmux session keeps running'
    : 'ends the session and whatever it is running';
  if (!killArmed) $('kill').textContent = killLabel;
}

function renderState() {
  renderTitle();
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

const api = async (method, route, body) => {
  const res = await fetch(withToken(new URL(route, location.href)), {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  // A remembered token outlives the daemon that issued it, and a stale one would
  // otherwise leave the app 401-ing forever with no way to notice. Drop it and
  // say what to do, rather than reporting "unauthorized" over and over.
  if (res.status === 401) {
    forgetToken();
    throw new Error('this daemon rejected the saved token — open the link from `code-mirror web` again');
  }
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
};

async function loadSessions() {
  let sessions;
  // The daemon going away is the one failure a phone actually hits — the laptop
  // slept. Say that rather than leaving the last known status sitting there
  // looking live.
  try { ({ sessions } = await api('GET', '/api/sessions')); } catch (err) {
    setStatus(`daemon unreachable — ${err.message}`, 'dead');
    return null;
  }
  const previous = sessionsEl.value;
  sessionsEl.innerHTML = '';
  for (const s of sessions) {
    const opt = document.createElement('option');
    opt.value = s.id;
    const flag = s.exited ? ' ✕' : s.state?.status === 'awaiting-input' ? ' ⚠' : '';
    opt.textContent = `${s.name}${flag}`;
    opt.title = s.cwd;
    sessionsEl.append(opt);
  }
  document.body.classList.toggle('empty', sessions.length === 0);
  if (!sessions.length) {
    setStatus('no sessions', 'dead');
    document.title = 'code-mirror';
    return sessions;
  }
  if (previous && sessions.some((s) => s.id === previous)) sessionsEl.value = previous;
  return sessions;
}

// ------------------------------------------------------------ new session

/**
 * Starting a session from the browser.
 *
 * Until this existed the web UI could only ever watch what a terminal had
 * already started, which meant the phone was useful for answering a prompt and
 * useless for beginning anything. The daemon serves every working directory, so
 * the only thing it genuinely needs is which one.
 */
async function openNewDialog() {
  const dialog = $('newdlg');
  $('newerr').textContent = '';
  try {
    const defaults = await api('GET', '/api/defaults');
    // Where sessions already run is a far better guess than the daemon's own
    // cwd, and typing a Windows path on a phone keyboard is nobody's idea of a
    // feature.
    const dirs = [...new Set([...defaults.dirs, defaults.cwd])];
    $('dirs').innerHTML = dirs.map((d) => `<option value="${escapeHtml(d)}">`).join('');
    $('newcwd').value = dirs[0] || defaults.cwd;
    // `renderRunners` selects the first — the agent — and fills the field from it.
    renderRunners(defaults.runners || []);
    renderPsmux(defaults.psmuxSessions || [], (defaults.runners || []).find((r) => r.id === 'psmux'));
  } catch (err) {
    $('newerr').textContent = err.message;
  }
  dialog.showModal();
}

/**
 * The things this machine can actually run, as buttons.
 *
 * The command field stays, because a session is just `argv` and pinning the UI
 * to a fixed menu would be a smaller product than the daemon already is. But
 * picking "Command Prompt" from a list is the difference between a phone being
 * able to start a shell and a phone being able to start a shell in theory.
 */
function renderRunners(list) {
  const box = $('runners');
  box.innerHTML = '';
  for (const runner of list) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = runner.label;
    button.title = runner.command;
    button.addEventListener('click', () => {
      pickCommand(button, [runner.command, ...(runner.args || [])]);
      suggestName('');
    });
    box.append(button);
  }
  // The agent leads, and the field starts filled so "start" works untouched.
  if (list.length) pickCommand(box.firstChild, [list[0].command, ...(list[0].args || [])]);
}

/**
 * The psmux sessions this machine already has, as buttons that attach to one.
 *
 * A multiplexer session is the case this project is worst at and best suited to:
 * it was detached on purpose and is still running, and until now the only way
 * back into one from a phone was to type `psmux attach -t work` into the command
 * field — which means knowing both the flag and the name.
 *
 * Nothing is shown when psmux is not installed or has nothing running. An empty
 * heading reads as a feature that is broken rather than one that is idle.
 */
function renderPsmux(sessions, runner) {
  const box = $('psmuxes');
  box.innerHTML = '';
  const show = Boolean(runner) && sessions.length > 0;
  box.hidden = !show;
  $('psmuxhead').hidden = !show;
  if (!show) return;
  for (const session of sessions) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = session.name;
    // psmux sizes a session to its smallest client, so attaching to one a
    // desktop is already watching reshapes what the desktop sees. Marked, not
    // refused — doing it deliberately is a normal thing to want.
    button.classList.toggle('busy', Boolean(session.attached));
    button.title = [
      `${session.windows} window${session.windows === 1 ? '' : 's'}`,
      session.created && `created ${session.created}`,
      session.attached && 'attached elsewhere — psmux will shrink it to the smaller client',
    ].filter(Boolean).join('\n');
    button.addEventListener('click', () => {
      pickCommand(button, [runner.command, 'attach', '-t', session.name]);
      suggestName(`psmux-${session.name}`);
    });
    box.append(button);
  }
}

/**
 * Fill the command field from a button and make that button the selected one.
 *
 * Selection spans both rows because they are one choice: a session is one argv,
 * and picking a psmux session to attach to is picking a different argv — not a
 * modifier on the runner above it.
 */
function pickCommand(button, argv) {
  $('newcmd').value = renderCommand(argv);
  for (const other of document.querySelectorAll('#runners button, #psmuxes button')) {
    other.classList.toggle('on', other === button);
  }
}

/**
 * Propose a name, without ever overwriting one that was typed.
 *
 * Attaching to psmux is the one case where a good name is derivable — the
 * session already has one — and `psmux-work` in the picker beats the daemon's
 * generated one. Tracking the last suggestion is what makes changing your mind
 * work: a suggestion may be replaced, a decision may not.
 */
let autoName = '';
function suggestName(value) {
  const field = $('newname');
  if (field.value && field.value !== autoName) return;
  field.value = autoName = value;
}

/** Windows paths are full of backslashes, so only split on unquoted spaces. */
function splitCommand(line) {
  const parts = line.match(/"[^"]*"|\S+/g) || [];
  return parts.map((p) => (p.startsWith('"') && p.endsWith('"') ? p.slice(1, -1) : p));
}

/**
 * Render argv into the command field so that splitting it again gives argv back.
 *
 * Almost every interesting path on Windows is under "Program Files", so putting
 * one in unquoted turns `C:\Program Files\PowerShell\7\pwsh.exe` into a command
 * called `C:\Program` with three arguments — which fails at spawn with a
 * message naming a file nobody asked for.
 */
function renderCommand(parts) {
  return parts.filter(Boolean).map((p) => (/\s/.test(p) ? `"${p}"` : p)).join(' ');
}

async function createSession() {
  const cwd = $('newcwd').value.trim();
  const name = $('newname').value.trim();
  const [command, ...args] = splitCommand($('newcmd').value.trim());
  const grid = viewportGrid();
  $('newerr').textContent = '';
  $('newgo').disabled = true;
  try {
    const { session: created } = await api('POST', '/api/sessions', {
      cwd,
      name: name || undefined,
      // Sent as typed. The runner buttons fill the field in, so the ordinary
      // case is a path the daemon itself resolved and the unusual one is
      // whatever was typed over it; an empty field falls back to the default.
      command: command || undefined,
      args: command ? args : undefined,
      // Born the shape of the screen that asked for it, rather than 120×32 and
      // an immediate reflow.
      cols: grid?.cols,
      rows: grid?.rows,
    });
    $('newdlg').close();
    await loadSessions();
    sessionsEl.value = created.id;
    connect(created.id);
    toast(`started ${created.name}`, 3000);
  } catch (err) {
    $('newerr').textContent = err.message;
  } finally {
    $('newgo').disabled = false;
  }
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
      // `hello` counts the clients attached before us.
      peerCount = session.clients + 1;
      requestedGrid = null;
      lockHeld = false;
      renderMute();
      $('lock').textContent = 'lock';
      $('lock').classList.toggle('on', Boolean(session.lock));
      setLive();
      renderState();
      renderHistory();
      renderPolicy();
      renderFacts();
      layout();
      // After layout, so there is a rendered grid to measure.
      reportGrid();
      // The snapshot rebuilt the screen and with it every mode, so a mouse mode
      // this view had asked for has to be asked for again.
      applyMouseMode();
    } else if (msg.t === 'muted') {
      if (session) session.muted = msg.muted;
      renderMute();
    } else if (msg.t === 'event') {
      state = msg.state;
      // A session can acquire an adapter after `hello`: a hook names the
      // transcript of an agent running inside something else — `psmux attach`,
      // usually — and the daemon starts watching it. Without this the strip
      // stays hidden for exactly the session that just started reporting.
      if (msg.adapter && session && !session.adapter) session.adapter = msg.adapter;
      events.push(msg.event);
      if (events.length > 300) events.shift();
      renderState();
      if ($('history').classList.contains('on')) renderHistory();
    } else if (msg.t === 'resized') {
      session = { ...session, cols: msg.cols, rows: msg.rows };
      setLive();
      renderFacts();
      if (pendingResize) {
        clearTimeout(pendingResize.timer);
        pendingResize = null;
        toast(`session is now ${msg.cols}×${msg.rows} for everyone`, 3400);
      }
      layout();
    } else if (msg.t === 'policy') {
      session = { ...session, sizePolicy: msg.sizePolicy };
      renderPolicy();
      renderFacts();
      setLive();
      layout();
      // Asking for a following policy is asking for this screen's shape, so
      // re-offer it even if nothing about the window changed.
      requestedGrid = null;
      reportGrid();
    } else if (msg.t === 'peers') {
      peerCount = msg.n;
      renderFacts();
      // Deliberately nothing else. Re-offering this screen whenever the peer
      // list changed meant every client that joined was immediately shoved
      // aside by whoever was already watching — the session never followed the
      // phone that had just attached. The daemon already has this view's
      // geometry on file and hands it back the moment this client is the one
      // being used.
    } else if (msg.t === 'writer') {
      // Someone else taking over is worth saying once, not worth a permanent
      // readout in a header that now holds three things.
      toast(`${msg.label} is typing`);
    } else if (msg.t === 'lock') {
      lockHeld = msg.held;
      $('lock').textContent = lockHeld ? 'unlock' : 'lock';
      $('lock').classList.toggle('on', Boolean(msg.lock));
      if (msg.lock && !msg.held) toast(`input locked by ${msg.lock.label}`);
    } else if (msg.t === 'refused') {
      toast(`input refused — ${msg.reason}`);
    } else if (msg.t === 'exit') {
      session = { ...session, exited: { exitCode: msg.code, signal: msg.signal } };
      setLive();
      renderFacts();
      loadSessions().catch(() => {});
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
for (const button of document.querySelectorAll('button[data-scroll]')) {
  button.addEventListener('pointerdown', (ev) => {
    ev.preventDefault();
    if (!term) return;
    const up = button.dataset.scroll === 'up';
    // Three notches is what a wheel sends per gesture, so a TUI treats it the
    // same way it treats a real one; a page is what a view scroll should move.
    if (appWantsMouse()) { sendWheel(up, 3); return; }
    const page = Math.max(1, Math.floor(stageEl.clientHeight / cellSize().h) - 2);
    if (!scrollHistory(up ? -page : page)) toast(noHistoryReason(), 5000);
    updateScrollPad();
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

/**
 * Changing the font changes the grid this screen can hold, so the session has to
 * be re-offered — otherwise the text gets bigger and the terminal keeps asking
 * for the same number of columns, which puts half of them off the edge.
 */
function setFont(size) {
  readFont = clamp(size, FONT_MIN, FONT_MAX);
  localStorage.setItem('code-mirror-font', String(readFont));
  $('fontnow').textContent = `${readFont}px`;
  $('fontdown').disabled = readFont === FONT_MIN;
  $('fontup').disabled = readFont === FONT_MAX;
  layout();
  requestedGrid = null;
  reportGrid();
}

$('fontdown').addEventListener('click', () => setFont(readFont - 1));
$('fontup').addEventListener('click', () => setFont(readFont + 1));

// ------------------------------------------------------------------- menu

const setMenu = (open) => {
  $('menu').classList.toggle('on', open);
  $('scrim').classList.toggle('on', open);
  $('more').classList.toggle('on', open);
  if (open) renderFacts();
};

$('more').addEventListener('click', () => setMenu(!$('menu').classList.contains('on')));
$('scrim').addEventListener('click', () => setMenu(false));

for (const button of document.querySelectorAll('#menu button[data-policy]')) {
  button.addEventListener('click', () => setPolicy(button.dataset.policy));
}

for (const button of document.querySelectorAll('#menu button[data-theme-mode]')) {
  button.addEventListener('click', () => {
    themeMode = button.dataset.themeMode;
    localStorage.setItem(THEME_KEY, themeMode);
    applyTheme();
  });
}
for (const button of document.querySelectorAll('#menu button[data-term-theme]')) {
  button.addEventListener('click', () => {
    termThemeMode = button.dataset.termTheme;
    localStorage.setItem(TERM_THEME_KEY, termThemeMode);
    applyTheme();
  });
}
// `system` means the device's setting, and a device changes its mind at sunset.
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
  if (themeMode === 'system') applyTheme();
});
applyTheme();

for (const id of ['new', 'emptynew']) {
  $(id).addEventListener('click', () => { setMenu(false); openNewDialog(); });
}
$('newcancel').addEventListener('click', () => $('newdlg').close());
$('newform').addEventListener('submit', (ev) => { ev.preventDefault(); createSession(); });

/**
 * Terminating asks twice, in place.
 *
 * A native confirm() blocks the page — and on a phone a mis-tapped "terminate"
 * would end a session that has been running for hours. Arming the button costs
 * one extra tap and takes the accident off the table.
 */
let killArmed = null;
let killLabel = 'terminate session';
let killConfirm = 'really terminate?';
$('kill').addEventListener('click', async () => {
  if (!session) return;
  if (!killArmed) {
    $('kill').textContent = killConfirm;
    killArmed = setTimeout(() => { killArmed = null; $('kill').textContent = killLabel; }, 4000);
    return;
  }
  clearTimeout(killArmed);
  killArmed = null;
  $('kill').textContent = killLabel;
  try {
    await api('DELETE', `/api/sessions/${encodeURIComponent(session.id)}`);
    setMenu(false);
    // Killing the session hangs up the socket, so stop the reconnect loop before
    // it starts retrying a session that no longer exists.
    currentId = null;
    clearTimeout(retryTimer);
    // `loadSessions()` puts the empty state up on its own when that was the last one.
    const sessions = await loadSessions();
    if (sessions?.length) connect(sessionsEl.value);
    else session = null;
  } catch (err) {
    toast(err.message);
  }
});

$('tapmove').addEventListener('click', () => {
  tapToMove = !tapToMove;
  $('tapmove').classList.toggle('on', tapToMove);
  toast(tapToMove ? 'tap places the cursor' : 'taps go to the program as mouse clicks');
});

$('scrollapp').addEventListener('click', () => {
  scrollToApp = !scrollToApp;
  $('scrollapp').classList.toggle('on', scrollToApp);
  applyMouseMode();
  updateScrollPad();
  toast(scrollToApp
    ? 'mouse reporting forced on — for a TUI whose own request never arrived'
    : 'mouse reporting left to the program', 4200);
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
 * Register the worker on load rather than only when notifications are enabled.
 *
 * It is what makes the page installable at all, and it is what serves the shell
 * when the daemon's machine is asleep. A secure context is still required — over
 * an SSH tunnel the page is localhost, which counts; a bare LAN IP over http
 * does not, and there is nothing to do about that but skip it.
 */
async function registerWorker() {
  if (!('serviceWorker' in navigator) || !window.isSecureContext) return null;
  try {
    await navigator.serviceWorker.register('/sw.js');
    return await navigator.serviceWorker.ready;
  } catch { return null; }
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

  const registration = await registerWorker() || await navigator.serviceWorker.ready;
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
  setFont(readFont);
  setMode(mode);
  suppressNativeMouse();
  renderMods();
  applyViewport();
  registerWorker();

  const sessions = await loadSessions();
  // A notification tap lands on /?session=<id>; honour it over the default pick.
  const wanted = new URL(location.href).searchParams.get('session');
  if (wanted && sessions?.some((s) => s.id === wanted)) sessionsEl.value = wanted;
  if (window.Notification && Notification.permission === 'granted') $('notify').classList.add('on');
  // With nothing running, the empty state is already the thing to do — opening a
  // modal over it would be asking the same question twice.
  if (sessions?.length) connect(sessionsEl.value);

  // The daemon does not push session-list changes; a slow poll keeps the picker honest.
  setInterval(() => loadSessions().catch(() => {}), 5000);
  // History appears as the program produces it, so whether the scroll pad is
  // worth showing is a question with a changing answer.
  setInterval(() => { renderElapsed(); updateScrollPad(); ensureSgr(); }, 1000);
})();
