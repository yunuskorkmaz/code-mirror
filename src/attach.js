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
 * The grid this window would like the session to be: exactly this window.
 *
 * This used to ask for a session taller than the terminal, so that each repaint
 * would overflow and spill into the terminal's own scrollback. Measured, it does
 * neither of the things that were hoped for. An agent draws its frame with
 * absolute positioning and `ESC[K`, so nothing is ever pushed past the top and
 * no scrollback accumulates however short the window is. What the overshoot does
 * accomplish is breaking the cursor: the agent ends its frame by moving the
 * cursor back into its input box at an absolute row, and in a window that has
 * fewer rows than that, the move is clamped to the bottom — so the caret sits a
 * line or two below the box you are typing into.
 *
 * Reported rather than imposed: the session's own size policy decides whether to
 * take it. That split is what stopped this client and the browser from each
 * holding half of the resize logic and disagreeing about the other half.
 */
function desiredGrid(stdout) {
  return {
    cols: stdout.columns || 120,
    rows: Math.max(10, stdout.rows || 32),
  };
}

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
  // `--keep-size` means "do not count my window": reporting nothing is how a
  // client opts out of every size policy at once.
  const grid = keepSize ? { cols: 0, rows: 0 } : desiredGrid(stdout);
  url.searchParams.set('cols', String(grid.cols));
  url.searchParams.set('rows', String(grid.rows));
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

  const onResize = () => {
    if (keepSize || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ t: 'resize', ...desiredGrid(stdout) }));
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
    else if (msg.t === 'hello') {
      const mode = msg.role === 'viewer' ? ' — read-only' : '';
      const policy = msg.session.sizePolicy === 'latest' ? ''
        : ` — size policy: ${msg.session.sizePolicy}`;
      stdout.write(`\x1b[2mattached to ${msg.session.name} (${msg.session.id})${mode}${policy}`
        + ` — ${keyName(detach)} to detach\x1b[0m\r\n`);
    }
  });

  ws.on('close', () => finish('connection closed'));
  ws.on('error', (err) => finish(`connection failed: ${err.message}`, 1));
}

module.exports = { attach, parseDetachKey };
