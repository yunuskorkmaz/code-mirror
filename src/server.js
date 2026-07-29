'use strict';

const fs = require('fs');
const http = require('http');
const path = require('path');
const { randomBytes } = require('crypto');
const { execFile } = require('child_process');
const { EventEmitter } = require('events');
const { WebSocketServer } = require('ws');

const { Session, SIZE_POLICIES } = require('./session');
const { PushService } = require('./push');
const config = require('./config');

const WEB_DIR = path.join(__dirname, '..', 'web');

/** xterm ships as UMD in node_modules; serve it from there instead of vendoring a copy. */
const VENDOR = {
  '/vendor/xterm.js': require.resolve('@xterm/xterm/lib/xterm.js'),
  '/vendor/xterm.css': require.resolve('@xterm/xterm/css/xterm.css'),
  '/vendor/addon-fit.js': require.resolve('@xterm/addon-fit/lib/addon-fit.js'),
};

const MIME = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
};

/**
 * Files the browser fetches for itself rather than because the app asked. They
 * are what turn the page into something a phone will install to its home screen
 * instead of bookmarking, so they have to answer before any auth check — a
 * manifest fetch carries no token.
 */
const APP_SHELL = {
  '/': 'index.html',
  '/index.html': 'index.html',
  '/app.js': 'app.js',
  '/keys.js': 'keys.js',
  // The service worker must be served from the root to control the whole scope.
  '/sw.js': 'sw.js',
  '/manifest.webmanifest': 'manifest.webmanifest',
  '/icon.svg': 'icon.svg',
};

class Registry extends EventEmitter {
  constructor() {
    super();
    this.sessions = new Map();
  }

  create(opts) {
    const session = new Session(opts);
    // Re-emitted so subscribers watch one object instead of every session.
    session.on('state', (payload) => this.emit('state', payload));
    this.sessions.set(session.id, session);
    return session;
  }

  /** Sessions are addressable by id or by the friendlier name, since both are typed by hand. */
  find(key) {
    if (this.sessions.has(key)) return this.sessions.get(key);
    for (const session of this.sessions.values()) {
      if (session.name === key) return session;
    }
    return null;
  }

  list() {
    return [...this.sessions.values()].map((s) => s.toJSON());
  }

  /**
   * Directories worth offering when starting a session. Where sessions already
   * run is the best available guess at where the next one belongs, newest first;
   * the caller adds its own cwd.
   */
  knownDirs() {
    const seen = new Map();
    for (const session of [...this.sessions.values()].sort((a, b) => b.createdAt - a.createdAt)) {
      const key = path.resolve(session.cwd).toLowerCase();
      if (!seen.has(key)) seen.set(key, session.cwd);
    }
    return [...seen.values()];
  }

  /** Hooks identify themselves by working directory, which is all they know about us. */
  findByCwd(cwd) {
    if (!cwd) return null;
    const wanted = path.resolve(cwd).toLowerCase();
    let newest = null;
    for (const session of this.sessions.values()) {
      if (session.exited || path.resolve(session.cwd).toLowerCase() !== wanted) continue;
      if (!newest || session.createdAt > newest.createdAt) newest = session;
    }
    return newest;
  }

  remove(key) {
    const session = this.find(key);
    if (!session) return false;
    session.kill();
    this.sessions.delete(session.id);
    // Clients must not be left holding a socket to a session that no longer
    // exists: everything they send is silently dropped, which looks like the
    // daemon ignoring them rather than like a session that is gone.
    session.closeClients();
    return true;
  }

  killAll() {
    for (const session of this.sessions.values()) session.kill();
    this.sessions.clear();
  }
}

/** First match for an executable name on PATH, or null. */
function onPath(name) {
  if (!name) return null;
  if (path.isAbsolute(name)) return fs.existsSync(name) ? name : null;
  for (const dir of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * What a "new session" form can offer to run.
 *
 * A browser cannot look at this machine's PATH, and the whole point of starting
 * sessions from the web is that a phone does not have to know what anything here
 * is called. The agent leads because it is why this project exists; a plain
 * shell is offered because a mirror you can only ever point at an agent cannot
 * be used to tail a log or watch a build, and those are the other two reasons
 * anyone opens a terminal from their phone.
 *
 * Only shells that actually exist are listed — an option that fails at spawn is
 * worse than an option that was never there.
 *
 * `cmd.exe` and Git Bash were offered here and are not any more. This is a menu,
 * not an inventory of the machine: every entry costs a tap to read past on a
 * phone, and neither is what anyone starts a mirrored session with. The command
 * field still takes either one, typed.
 *
 * `pwsh.exe` and `powershell.exe` share a button because they are the same
 * answer to "give me a shell" — a machine without PowerShell 7 should get the
 * one it has rather than nothing at all.
 */
function runners(defaultCommand) {
  const found = [{
    id: 'agent',
    label: 'Claude Code',
    command: defaultCommand.command,
    args: defaultCommand.args,
  }];
  const shells = [
    { id: 'pwsh', label: 'PowerShell', names: ['pwsh.exe', 'powershell.exe'] },
    { id: 'psmux', label: 'psmux', names: ['psmux.exe'] },
  ];
  for (const shell of shells) {
    const command = shell.names.map((name) => onPath(name)).find(Boolean);
    if (command) found.push({ id: shell.id, label: shell.label, command, args: [] });
  }
  return found;
}

/**
 * Parse `psmux ls`:
 *
 *     work: 1 windows (created Tue Jul 28 19:02:17 2026) (attached)
 *
 * `attached` is carried through because it changes what attaching means: psmux
 * shrinks a session to its smallest client, so joining one that a desktop is
 * already looking at reshapes the desktop's view too. That is worth saying
 * before the tap, not after it.
 */
function parsePsmuxSessions(stdout) {
  const sessions = [];
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const match = /^([^:]+):\s+(\d+)\s+windows?\b/.exec(line.trim());
    if (!match) continue;
    sessions.push({
      name: match[1],
      windows: Number(match[2]),
      attached: /\(attached\)/.test(line),
      created: (/\(created ([^)]+)\)/.exec(line) || [])[1] || null,
    });
  }
  return sessions;
}

/**
 * What psmux already has running, so the web UI can attach to one instead of
 * only ever starting something new. A multiplexer session is the thing most
 * worth reaching from a phone precisely because it was left behind on purpose.
 *
 * `ls` exits non-zero when no psmux server is running, and that is the ordinary
 * "none" answer rather than a failure — reporting an error for an idle
 * multiplexer would put a red line in the dialog on most days. The timeout is
 * because this runs inside a request: an `ls` that hangs must lose, not hold the
 * new-session dialog shut.
 */
function psmuxSessions(command) {
  return new Promise((resolve) => {
    execFile(command, ['ls'], { timeout: 1500, windowsHide: true }, (err, stdout) => {
      resolve(parsePsmuxSessions(stdout));
    });
  });
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
  res.end(payload);
}

function bearer(req, url) {
  const header = req.headers.authorization || '';
  if (header.startsWith('Bearer ')) return header.slice(7);
  return url.searchParams.get('token');
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      // A create request is a few hundred bytes; anything larger is not us.
      if (size > 64 * 1024) { reject(new Error('body too large')); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks)) : {}); } catch (err) { reject(err); }
    });
    req.on('error', reject);
  });
}

function serveStatic(res, file) {
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404).end('not found'); return; }
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
}

function startServer({ host = config.DEFAULT_BIND, port = config.DEFAULT_PORT, defaultCommand, token = null }) {
  const registry = new Registry();
  const authorized = config.makeAuthorizer(token);
  const push = new PushService();
  const server = http.createServer(handleHttp);
  const wss = new WebSocketServer({
    noServer: true,
    /**
     * Compression, but only for frames big enough to be worth it.
     *
     * Measured on `dir /s C:\Windows\System32`: 1,966KB of pty output in 455
     * coalesced frames compressed to 404KB with per-frame contexts (21%) and
     * 301KB with context takeover (15%), for 32ms of CPU across the whole
     * four-second flood. On a LAN that saving buys nothing — the bytes were
     * never the problem — but this project exists to be reached from a phone,
     * over an SSH tunnel or a mobile connection, and there it is the difference
     * between a screenful arriving now and arriving eventually.
     *
     * `threshold` is what keeps it honest. An echoed keystroke is a handful of
     * bytes and compressing it would add a deflate round-trip to the one path
     * where latency is felt directly; below the threshold frames go out as they
     * are. Above it they are floods, and floods are what compresses.
     */
    perMessageDeflate: {
      threshold: 1024,
      zlibDeflateOptions: { level: 6 },
      // A client that cannot keep up must not make the daemon buffer for it.
      concurrencyLimit: 10,
    },
  });

  /**
   * Notify only when a session starts waiting on a human. Every other
   * transition is something the agent is doing on its own, and a phone that
   * buzzes for those is a phone that gets muted.
   */
  registry.on('state', ({ session, state }) => {
    if (state.status !== 'awaiting-input') return;
    // Muted stops the buzz, not the observation: the activity strip and the log
    // keep working, this session just stops being a reason to pick the phone up.
    if (session.muted) return;
    push.send({
      title: `${session.name} needs you`,
      body: state.message || 'Claude is waiting for an answer.',
      sessionId: session.id,
    }).catch(() => { /* a phone being unreachable is not the daemon's problem */ });
  });

  async function handleHttp(req, res) {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

    if (APP_SHELL[url.pathname]) return serveStatic(res, path.join(WEB_DIR, APP_SHELL[url.pathname]));
    if (VENDOR[url.pathname]) return serveStatic(res, VENDOR[url.pathname]);

    // No-op unless the daemon was started with an explicit token.
    if (!authorized(bearer(req, url))) return sendJson(res, 401, { error: 'unauthorized' });

    if (url.pathname === '/api/health') {
      return sendJson(res, 200, { ok: true, pid: process.pid, sessions: registry.sessions.size });
    }

    // What a "new session" form has to guess at otherwise. The browser has no
    // idea what this machine's directories are called, and asking someone to
    // type a Windows path on a phone keyboard is the difference between a
    // feature and a thing nobody uses.
    if (url.pathname === '/api/defaults' && req.method === 'GET') {
      const list = runners(defaultCommand);
      const psmux = list.find((runner) => runner.id === 'psmux');
      return sendJson(res, 200, {
        cwd: process.cwd(),
        command: [defaultCommand.command, ...defaultCommand.args].join(' '),
        dirs: registry.knownDirs(),
        runners: list,
        // Asked for every time the dialog opens rather than cached: a stale list
        // offers an attach to a session that has since been killed, which fails
        // at spawn with a message about a multiplexer the phone never saw.
        psmuxSessions: psmux ? await psmuxSessions(psmux.command) : [],
        sizePolicies: SIZE_POLICIES,
      });
    }

    if (url.pathname === '/api/sessions' && req.method === 'GET') {
      return sendJson(res, 200, { sessions: registry.list() });
    }

    if (url.pathname === '/api/sessions' && req.method === 'POST') {
      let body;
      try { body = await readBody(req); } catch { return sendJson(res, 400, { error: 'bad body' }); }
      const command = body.command || defaultCommand.command;
      const args = body.args || (body.command ? [] : defaultCommand.args);
      const cwd = body.cwd || process.cwd();
      // A directory typed on a phone is far likelier to be wrong than one typed
      // at a shell that would have completed it, so say which part is wrong
      // rather than failing at spawn with a bare errno.
      if (!fs.existsSync(cwd)) return sendJson(res, 400, { error: `no such directory: ${cwd}` });
      if (!fs.statSync(cwd).isDirectory()) return sendJson(res, 400, { error: `not a directory: ${cwd}` });
      if (body.name && registry.find(body.name)) return sendJson(res, 409, { error: `name in use: ${body.name}` });
      if (body.sizePolicy && !SIZE_POLICIES.includes(body.sizePolicy)) {
        return sendJson(res, 400, { error: `unknown size policy: ${body.sizePolicy}` });
      }
      try {
        const session = registry.create({
          name: body.name,
          cwd,
          cols: body.cols,
          rows: body.rows,
          command,
          args,
          env: body.env,
          follow: Boolean(body.follow),
          sizePolicy: body.sizePolicy,
        });
        return sendJson(res, 201, { session: session.toJSON() });
      } catch (err) {
        return sendJson(res, 500, { error: `spawn failed: ${err.message}` });
      }
    }

    if (url.pathname === '/api/push/key' && req.method === 'GET') {
      return sendJson(res, 200, { publicKey: push.publicKey });
    }

    if (url.pathname === '/api/push/subscribe' && req.method === 'POST') {
      let body;
      try { body = await readBody(req); } catch { return sendJson(res, 400, { error: 'bad body' }); }
      try { return sendJson(res, 201, { subscriptions: push.subscribe(body) }); } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
    }

    if (url.pathname === '/api/push/subscribe' && req.method === 'DELETE') {
      let body;
      try { body = await readBody(req); } catch { return sendJson(res, 400, { error: 'bad body' }); }
      return sendJson(res, 200, { removed: push.unsubscribe(body.endpoint) });
    }

    if (url.pathname === '/api/push/test' && req.method === 'POST') {
      const result = await push.send({ title: 'code-mirror', body: 'Notifications are working.', sessionId: null });
      return sendJson(res, 200, result);
    }

    // Claude Code hooks are shell commands, so they arrive as a plain POST of
    // the hook payload. They report what the transcript cannot see: that the
    // agent is blocked waiting for a human.
    if (url.pathname === '/api/hook' && req.method === 'POST') {
      let body;
      try { body = await readBody(req); } catch { return sendJson(res, 400, { error: 'bad body' }); }
      const session = registry.find(body.mirror_session || '') || registry.findByCwd(body.cwd);
      if (!session) return sendJson(res, 404, { error: 'no session for that cwd' });
      // `transcript_path` is forwarded because it is the one thing that lets a
      // session running something other than the agent — `psmux attach` — start
      // watching the agent inside it. See Session#adoptTranscript.
      session.applyHook({
        name: body.hook_event_name,
        message: body.message,
        transcriptPath: body.transcript_path,
      });
      return sendJson(res, 200, { ok: true, session: session.id });
    }

    const sizeMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/size$/);
    if (sizeMatch && req.method === 'POST') {
      const session = registry.find(decodeURIComponent(sizeMatch[1]));
      if (!session) return sendJson(res, 404, { error: 'no such session' });
      let body;
      try { body = await readBody(req); } catch { return sendJson(res, 400, { error: 'bad body' }); }
      // Setting a size by hand and asking the session to keep following whoever
      // types are contradictory instructions, so an explicit geometry pins it —
      // the same thing tmux's `resize-window` does to `window-size`.
      if (body.sizePolicy && !session.setSizePolicy(body.sizePolicy)) {
        return sendJson(res, 400, { error: `unknown size policy: ${body.sizePolicy}` });
      }
      if (body.cols || body.rows) {
        if (!body.sizePolicy) session.setSizePolicy('pinned');
        session.resize(body.cols || session.cols, body.rows || session.rows);
      }
      return sendJson(res, 200, { session: session.toJSON() });
    }

    const eventsMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/events$/);
    if (eventsMatch && req.method === 'GET') {
      const session = registry.find(decodeURIComponent(eventsMatch[1]));
      if (!session) return sendJson(res, 404, { error: 'no such session' });
      return sendJson(res, 200, { events: session.events.recent(), state: session.events.state() });
    }

    const idMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)$/);
    if (idMatch && req.method === 'DELETE') {
      const ok = registry.remove(decodeURIComponent(idMatch[1]));
      return sendJson(res, ok ? 200 : 404, ok ? { ok: true } : { error: 'no such session' });
    }

    return sendJson(res, 404, { error: 'not found' });
  }

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    // Browsers cannot set headers on a WebSocket handshake, so a configured
    // token travels as a query param instead.
    if (url.pathname !== '/attach' || !authorized(bearer(req, url))) { socket.destroy(); return; }
    const session = registry.find(url.searchParams.get('id') || '');
    if (!session) { socket.destroy(); return; }
    wss.handleUpgrade(req, socket, head, (ws) => attachClient(ws, session, url));
  });

  async function attachClient(ws, session, url) {
    const raw = (chunk) => { if (ws.readyState === ws.OPEN) ws.send(chunk, { binary: true }); };
    const queued = [];
    let live = false;

    const client = {
      id: randomBytes(3).toString('hex'),
      label: url.searchParams.get('label') || 'client',
      // A viewer can watch everything and change nothing. Enforced server-side:
      // a client cannot promote itself by editing its own UI.
      role: url.searchParams.get('role') === 'viewer' ? 'viewer' : 'writer',
      cols: Number(url.searchParams.get('cols')) || 0,
      rows: Number(url.searchParams.get('rows')) || 0,
      // Ordering for the `latest` size policy; `attach` stamps it properly.
      activeAt: 0,
      // Output produced while the snapshot is being serialized is held back so
      // it lands after it, in order, instead of being overwritten by it.
      send(chunk) { if (live) raw(chunk); else queued.push(chunk); },
      control(obj) { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj)); },
      exit(code, signal) { this.control({ t: 'exit', code, signal }); },
      close() { try { ws.close(); } catch { /* already closing */ } },
    };

    // Input handling is registered synchronously: a client that types the
    // instant its socket opens — exactly what a reconnecting phone does — must
    // not lose those keystrokes while the snapshot is being built.
    ws.on('message', (data, isBinary) => {
      if (isBinary) { session.write(data.toString('utf8'), client); return; }
      let msg;
      try { msg = JSON.parse(data.toString('utf8')); } catch { return; }
      if (msg.t === 'input') session.write(msg.d, client);
      else if (msg.t === 'resize') {
        // "This is the grid I would like when I am the one being used." Under
        // the `latest` policy that is all it takes; under the others it is
        // recorded and ignored until the policy asks for it.
        client.cols = Number(msg.cols) || 0;
        client.rows = Number(msg.rows) || 0;
        session.noteActivity(client);
      } else if (msg.t === 'refresh') {
        session.snapshot().then((s) => raw(Buffer.from(s, 'utf8')));
      } else if (msg.t === 'setsize') {
        // An explicit request to reshape the session, unlike `resize`, which
        // only reports a client's own geometry. It changes the terminal for
        // every viewer, so a read-only client must not be able to do it.
        const refusal = session.refusalFor(client);
        if (refusal) client.control({ t: 'refused', reason: refusal });
        else {
          // Naming a geometry by hand and following whoever types are
          // contradictory instructions; the explicit one wins until asked
          // otherwise.
          session.setSizePolicy(msg.sizePolicy || 'pinned');
          session.resize(msg.cols, msg.rows);
        }
      } else if (msg.t === 'policy') {
        const refusal = session.refusalFor(client);
        if (refusal) client.control({ t: 'refused', reason: refusal });
        else if (!session.setSizePolicy(msg.sizePolicy)) {
          client.control({ t: 'refused', reason: `unknown size policy: ${msg.sizePolicy}` });
        }
      } else if (msg.t === 'lock') {
        const result = session.acquireLock(client);
        if (!result.ok) client.control({ t: 'refused', reason: result.reason });
      } else if (msg.t === 'unlock') {
        session.releaseLock(client);
      } else if (msg.t === 'mute') {
        // Not gated by `refusalFor`: silencing a notification is not driving the
        // session, and a read-only viewer being buzzed by something it cannot
        // answer is the case most worth being able to stop.
        session.setMuted(msg.muted);
      }
    });

    const drop = () => session.detach(client);
    ws.on('close', drop);
    ws.on('error', drop);

    client.control({
      t: 'hello',
      session: session.toJSON(),
      clientId: client.id,
      role: client.role,
      events: session.events.recent(30),
      state: session.events.state(),
    });

    // Attaching and requesting the snapshot in one synchronous step is what
    // makes the handover seamless: nothing can slip between the screen state
    // being frozen and the live feed starting to queue.
    session.attach(client);
    const snapshot = await session.snapshot();
    if (ws.readyState !== ws.OPEN) return;

    // Hand over the exact current screen rather than a byte replay; everyone
    // already watching sees nothing at all.
    if (snapshot) raw(Buffer.from(snapshot, 'utf8'));
    live = true;
    for (const chunk of queued) raw(chunk);
    queued.length = 0;

    if (session.exited) client.exit(session.exited.exitCode, session.exited.signal);
  }

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      config.writeDaemonInfo({ host, port, pid: process.pid, startedAt: Date.now(), token });
      resolve({ server, registry, host, port });
    });
  });
}

module.exports = { startServer, Registry, parsePsmuxSessions };
