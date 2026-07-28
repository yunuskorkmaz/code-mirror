'use strict';

const fs = require('fs');
const http = require('http');
const path = require('path');
const { randomBytes } = require('crypto');
const { EventEmitter } = require('events');
const { WebSocketServer } = require('ws');

const { Session } = require('./session');
const { PushService } = require('./push');
const config = require('./config');

const WEB_DIR = path.join(__dirname, '..', 'web');

/** xterm ships as UMD in node_modules; serve it from there instead of vendoring a copy. */
const VENDOR = {
  '/vendor/xterm.js': require.resolve('@xterm/xterm/lib/xterm.js'),
  '/vendor/xterm.css': require.resolve('@xterm/xterm/css/xterm.css'),
  '/vendor/addon-fit.js': require.resolve('@xterm/addon-fit/lib/addon-fit.js'),
};

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };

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

function startServer({ host = config.DEFAULT_HOST, port = config.DEFAULT_PORT, defaultCommand, token = null }) {
  const registry = new Registry();
  const authorized = config.makeAuthorizer(token);
  const push = new PushService();
  const server = http.createServer(handleHttp);
  const wss = new WebSocketServer({ noServer: true });

  /**
   * Notify only when a session starts waiting on a human. Every other
   * transition is something the agent is doing on its own, and a phone that
   * buzzes for those is a phone that gets muted.
   */
  registry.on('state', ({ session, state }) => {
    if (state.status !== 'awaiting-input') return;
    push.send({
      title: `${session.name} needs you`,
      body: state.message || 'Claude is waiting for an answer.',
      sessionId: session.id,
    }).catch(() => { /* a phone being unreachable is not the daemon's problem */ });
  });

  async function handleHttp(req, res) {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

    if (url.pathname === '/' || url.pathname === '/index.html') return serveStatic(res, path.join(WEB_DIR, 'index.html'));
    if (url.pathname === '/app.js') return serveStatic(res, path.join(WEB_DIR, 'app.js'));
    if (url.pathname === '/keys.js') return serveStatic(res, path.join(WEB_DIR, 'keys.js'));
    // The service worker must be served from the root to control the whole scope.
    if (url.pathname === '/sw.js') return serveStatic(res, path.join(WEB_DIR, 'sw.js'));
    if (VENDOR[url.pathname]) return serveStatic(res, VENDOR[url.pathname]);

    // No-op unless the daemon was started with an explicit token.
    if (!authorized(bearer(req, url))) return sendJson(res, 401, { error: 'unauthorized' });

    if (url.pathname === '/api/health') {
      return sendJson(res, 200, { ok: true, pid: process.pid, sessions: registry.sessions.size });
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
      if (!fs.existsSync(cwd)) return sendJson(res, 400, { error: `cwd does not exist: ${cwd}` });
      if (body.name && registry.find(body.name)) return sendJson(res, 409, { error: `name in use: ${body.name}` });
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
      session.applyHook({ name: body.hook_event_name, message: body.message });
      return sendJson(res, 200, { ok: true, session: session.id });
    }

    const sizeMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/size$/);
    if (sizeMatch && req.method === 'POST') {
      const session = registry.find(decodeURIComponent(sizeMatch[1]));
      if (!session) return sendJson(res, 404, { error: 'no such session' });
      let body;
      try { body = await readBody(req); } catch { return sendJson(res, 400, { error: 'bad body' }); }
      session.resize(body.cols, body.rows);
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
        client.cols = msg.cols;
        client.rows = msg.rows;
        session.clientResized();
      } else if (msg.t === 'refresh') {
        session.snapshot().then((s) => raw(Buffer.from(s, 'utf8')));
      } else if (msg.t === 'setsize') {
        // An explicit request to reshape the session, unlike `resize`, which
        // only reports a client's own geometry. It changes the terminal for
        // every viewer, so a read-only client must not be able to do it.
        const refusal = session.refusalFor(client);
        if (refusal) client.control({ t: 'refused', reason: refusal });
        else session.resize(msg.cols, msg.rows);
      } else if (msg.t === 'lock') {
        const result = session.acquireLock(client);
        if (!result.ok) client.control({ t: 'refused', reason: result.reason });
      } else if (msg.t === 'unlock') {
        session.releaseLock(client);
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

module.exports = { startServer, Registry };
