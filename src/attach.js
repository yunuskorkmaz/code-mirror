'use strict';

const os = require('os');
const WebSocket = require('ws');
const config = require('./config');

/** Ctrl-\ — not bound by Claude Code, so it is safe to steal as the detach key. */
const DEFAULT_DETACH = 0x1c;

function parseDetachKey(spec) {
  if (!spec || spec === true) return DEFAULT_DETACH;
  const m = /^(?:ctrl-|\^)(.)$/i.exec(String(spec).trim());
  if (!m) throw new Error(`unrecognised detach key: ${spec} (expected e.g. ctrl-\\)`);
  const ch = m[1].toUpperCase();
  if (ch === '\\') return 0x1c;
  return ch.charCodeAt(0) - 64;
}

const keyName = (code) => (code === 0x1c ? 'Ctrl-\\' : `Ctrl-${String.fromCharCode(code + 64)}`);

/**
 * How much taller than this window the session is made.
 *
 * A terminal only accumulates scrollback for what overflows it, and an agent
 * repaints its frame rather than scrolling content off, so a session exactly as
 * tall as the window leaves nothing to scroll back through. A little overshoot
 * spills each repaint into the terminal's own history. Much more than this and
 * the agent's input box — pinned to the bottom of the session — drifts below a
 * bank of blank rows.
 */
const HISTORY_FACTOR = 1.25;

/**
 * Mirror a session into this terminal. Output is written verbatim and every
 * keystroke is forwarded, so this terminal is a peer of the browser view and of
 * whichever terminal started the session — not a read-only tail.
 */
function attach({ id, detachKey, readOnly = false, keepSize = false } = {}) {
  const { host, port } = config.endpoint();
  const detach = parseDetachKey(detachKey);
  const stdin = process.stdin;
  const stdout = process.stdout;

  const url = new URL(`ws://${host}:${port}/attach`);
  url.searchParams.set('id', id);
  url.searchParams.set('cols', String(stdout.columns || 120));
  url.searchParams.set('rows', String(stdout.rows || 32));
  url.searchParams.set('label', `${os.userInfo().username}@terminal`);
  if (readOnly) url.searchParams.set('role', 'viewer');
  const token = config.localToken();
  if (token) url.searchParams.set('token', token);

  const ws = new WebSocket(url.toString());
  let raw = false;
  let done = false;

  function restore() {
    if (raw && stdin.isTTY) { try { stdin.setRawMode(false); } catch { /* closing */ } }
    stdin.pause();
    process.removeListener('SIGINT', swallowSigint);
    stdout.removeListener('resize', onResize);
  }

  function finish(message, code = 0) {
    if (done) return;
    done = true;
    restore();
    try { ws.close(); } catch { /* already closing */ }
    if (message) stdout.write(`\r\n\x1b[2m${message}\x1b[0m\r\n`);
    process.exit(code);
  }

  // Ctrl-C belongs to the remote session, not to this client.
  const swallowSigint = () => {};

  let peers = 1;

  /**
   * Take the session's shape when nobody else is watching.
   *
   * There is no button in a terminal, and typing a resize command by hand to
   * make a session fit the window you are already sitting in is not a thing
   * anyone should have to do. With another client attached this stays put: one
   * PTY means reshaping it reflows their view too.
   */
  const claimSize = () => {
    if (keepSize || readOnly || peers > 1 || ws.readyState !== WebSocket.OPEN) return;
    const cols = stdout.columns || 120;
    const rows = Math.max(10, Math.ceil((stdout.rows || 32) * HISTORY_FACTOR));
    ws.send(JSON.stringify({ t: 'setsize', cols, rows }));
  };

  const onResize = () => {
    if (ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ t: 'resize', cols: stdout.columns, rows: stdout.rows }));
    claimSize();
  };

  ws.on('open', () => {
    if (stdin.isTTY) { stdin.setRawMode(true); raw = true; }
    stdin.resume();
    process.on('SIGINT', swallowSigint);
    stdout.on('resize', onResize);

    stdin.on('data', (chunk) => {
      const at = chunk.indexOf(detach);
      if (at !== -1) {
        if (at > 0) ws.send(chunk.subarray(0, at), { binary: true });
        finish('detached — session keeps running');
        return;
      }
      ws.send(chunk, { binary: true });
    });
  });

  ws.on('message', (data, isBinary) => {
    if (isBinary) { stdout.write(data); return; }
    let msg;
    try { msg = JSON.parse(data.toString('utf8')); } catch { return; }
    if (msg.t === 'exit') finish(`session exited (code ${msg.code})`, msg.code || 0);
    else if (msg.t === 'refused') stdout.write(`\r\n\x1b[2minput refused — ${msg.reason}\x1b[0m\r\n`);
    else if (msg.t === 'peers') {
      const wasShared = peers > 1;
      peers = msg.n;
      // Everyone else left, so this window is the session's shape again. Without
      // this you sit in a terminal wearing the geometry of the phone that just
      // disconnected, with no way to fix it from inside an attached session.
      if (wasShared && peers === 1) claimSize();
    }
    else if (msg.t === 'hello') {
      const mode = msg.role === 'viewer' ? ' — read-only' : '';
      stdout.write(`\x1b[2mattached to ${msg.session.name} (${msg.session.id})${mode} — ${keyName(detach)} to detach\x1b[0m\r\n`);
      // `hello` counts the clients already attached, so zero means we are alone.
      peers = msg.session.clients + 1;
      claimSize();
    }
  });

  ws.on('close', () => finish('connection closed'));
  ws.on('error', (err) => finish(`connection failed: ${err.message}`, 1));
}

module.exports = { attach, parseDetachKey };
