'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const WebSocket = require('ws');

process.env.CODE_MIRROR_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'code-mirror-ctl-'));

const { startServer, parsePsmuxSessions } = require('../src/server');
const { PushService } = require('../src/push');

const PORT = 45781;
const SHELL = { command: process.env.COMSPEC || 'cmd.exe', args: [] };

let server;
let registry;

test.before(async () => {
  ({ server, registry } = await startServer({ host: '127.0.0.1', port: PORT, defaultCommand: SHELL }));
});

test.after(async () => {
  registry.killAll();
  server.close();
  await new Promise((r) => setTimeout(r, 800));
});

const api = (method, route, body) => fetch(`http://127.0.0.1:${PORT}${route}`, {
  method,
  headers: body ? { 'content-type': 'application/json' } : {},
  body: body ? JSON.stringify(body) : undefined,
});

const createSession = async (body = {}) => (await (await api('POST', '/api/sessions', body)).json()).session;

function open(id, params = {}) {
  const query = new URLSearchParams({ id, ...params });
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/attach?${query}`);
  const seen = { text: '', control: [] };
  ws.on('message', (data, isBinary) => {
    if (isBinary) seen.text += data.toString('utf8');
    else seen.control.push(JSON.parse(data.toString('utf8')));
  });
  return new Promise((resolve, reject) => {
    ws.once('open', () => resolve({ ws, seen }));
    ws.once('error', reject);
  });
}

async function waitFor(predicate, ms = 10000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

const ready = async (client) => {
  assert.ok(await waitFor(() => client.seen.text.includes('>')), 'shell never produced a prompt');
  return client;
};

test('a read-only client sees everything and changes nothing', async () => {
  const session = await createSession({ name: 'ro' });
  const writer = await ready(await open(session.id));
  const viewer = await open(session.id, { role: 'viewer', label: 'phone' });

  viewer.ws.send(Buffer.from('echo VIEWER_INPUT\r'), { binary: true });
  assert.ok(await waitFor(() => viewer.seen.control.some((m) => m.t === 'refused' && m.reason === 'read-only')));

  // It must not merely be hidden in the viewer's UI — the bytes never reach the PTY.
  await new Promise((r) => setTimeout(r, 600));
  assert.ok(!writer.seen.text.includes('VIEWER_INPUT'), 'read-only input reached the terminal');

  // But output still flows to it.
  writer.ws.send(Buffer.from('echo WRITER_INPUT\r'), { binary: true });
  assert.ok(await waitFor(() => viewer.seen.text.includes('WRITER_INPUT')), 'viewer stopped receiving output');

  writer.ws.close();
  viewer.ws.close();
  await api('DELETE', `/api/sessions/${session.id}`);
});

test('a lock makes input exclusive and never outlives its holder', async () => {
  const session = await createSession({ name: 'lock' });
  const holder = await ready(await open(session.id, { label: 'desk' }));
  const other = await open(session.id, { label: 'phone' });

  holder.ws.send(JSON.stringify({ t: 'lock' }));
  assert.ok(await waitFor(() => holder.seen.control.some((m) => m.t === 'lock' && m.held === true)));
  assert.ok(await waitFor(() => other.seen.control.some((m) => m.t === 'lock' && m.held === false)));

  other.ws.send(Buffer.from('echo LOCKED_OUT\r'), { binary: true });
  assert.ok(await waitFor(() => other.seen.control.some((m) => m.t === 'refused' && /locked by desk/.test(m.reason))));
  await new Promise((r) => setTimeout(r, 500));
  assert.ok(!holder.seen.text.includes('LOCKED_OUT'), 'locked-out input reached the terminal');

  // The holder itself still drives.
  holder.ws.send(Buffer.from('echo HOLDER_OK\r'), { binary: true });
  assert.ok(await waitFor(() => other.seen.text.includes('HOLDER_OK')));

  // Dropping the holder must free the session rather than strand it.
  holder.ws.close();
  assert.ok(await waitFor(() => other.seen.control.some((m) => m.t === 'lock' && m.lock === null)), 'lock outlived its holder');
  other.ws.send(Buffer.from('echo FREED\r'), { binary: true });
  assert.ok(await waitFor(() => other.seen.text.includes('FREED')), 'session stayed locked after the holder left');

  other.ws.close();
  await api('DELETE', `/api/sessions/${session.id}`);
});

test('the session takes the shape of whichever client is being used', async () => {
  const session = await createSession({ name: 'latest', cols: 120, rows: 32 });
  const live = registry.find(session.id);
  assert.strictEqual(live.sizePolicy, 'latest', 'latest is meant to be the default');

  // Attaching is enough on its own: a client that just arrived is the one in use.
  const desk = await ready(await open(session.id, { cols: '160', rows: '48', label: 'desk' }));
  assert.ok(await waitFor(() => live.cols === 160 && live.rows === 48), 'the session ignored the only client');

  // A phone joining takes it over — this is the whole point, and it is what
  // tmux's `window-size latest` does.
  const phone = await open(session.id, { cols: '52', rows: '30', label: 'phone' });
  assert.ok(await waitFor(() => live.cols === 52 && live.rows === 30), 'the session stayed desktop-shaped');
  assert.ok(await waitFor(() => desk.seen.control.some((m) => m.t === 'resized' && m.cols === 52)),
    'the other client was not told it had been reshaped');

  // Typing on the desktop brings it back without touching anything else.
  desk.ws.send(Buffer.from('\r'), { binary: true });
  assert.ok(await waitFor(() => live.cols === 160 && live.rows === 48), 'typing did not reclaim the session');

  // And when the client wearing the shape leaves, the remaining one gets it.
  desk.ws.close();
  assert.ok(await waitFor(() => live.cols === 52 && live.rows === 30),
    'the session kept the geometry of a window that had closed');

  phone.ws.close();
  await api('DELETE', `/api/sessions/${session.id}`);
});

test('a read-only client never reshapes the session, even by being latest', async () => {
  const session = await createSession({ name: 'viewer-size', cols: 100, rows: 30 });
  const live = registry.find(session.id);
  const writer = await ready(await open(session.id, { cols: '100', rows: '30' }));

  // A viewer attaching is the most recent client, but reshaping is exactly what
  // read-only exists to prevent.
  const viewer = await open(session.id, { role: 'viewer', cols: '44', rows: '14' });
  await new Promise((r) => setTimeout(r, 400));
  assert.strictEqual(live.cols, 100, 'a viewer reshaped the session by attaching');

  writer.ws.close();
  viewer.ws.close();
  await api('DELETE', `/api/sessions/${session.id}`);
});

test('the other policies still behave as tmux describes them', async () => {
  const smallest = await createSession({ name: 'smallest', sizePolicy: 'smallest', cols: 120, rows: 32 });
  const liveSmall = registry.find(smallest.id);
  const big = await ready(await open(smallest.id, { cols: '160', rows: '48' }));
  const small = await open(smallest.id, { cols: '60', rows: '20' });
  assert.ok(await waitFor(() => liveSmall.cols === 60 && liveSmall.rows === 20), 'smallest did not shrink to fit');
  big.ws.close();
  small.ws.close();
  await api('DELETE', `/api/sessions/${smallest.id}`);

  const pinned = await createSession({ name: 'pinned', sizePolicy: 'pinned', cols: 111, rows: 33 });
  const livePin = registry.find(pinned.id);
  const client = await ready(await open(pinned.id, { cols: '60', rows: '20' }));
  await new Promise((r) => setTimeout(r, 400));
  assert.strictEqual(livePin.cols, 111, 'a pinned session followed a client');
  client.ws.close();
  await api('DELETE', `/api/sessions/${pinned.id}`);
});

test('naming a geometry pins the session, and the policy can be handed back', async () => {
  const session = await createSession({ name: 'pin-on-setsize', cols: 120, rows: 32 });
  const live = registry.find(session.id);
  const client = await ready(await open(session.id, { cols: '90', rows: '28' }));
  assert.ok(await waitFor(() => live.cols === 90));

  // Asking for a specific size and asking to keep following whoever types are
  // contradictory; the explicit one wins until it is given back.
  client.ws.send(JSON.stringify({ t: 'setsize', cols: 70, rows: 24 }));
  assert.ok(await waitFor(() => live.cols === 70 && live.sizePolicy === 'pinned'));
  client.ws.send(JSON.stringify({ t: 'resize', cols: 90, rows: 28 }));
  await new Promise((r) => setTimeout(r, 300));
  assert.strictEqual(live.cols, 70, 'a pinned session followed a client anyway');

  client.ws.send(JSON.stringify({ t: 'policy', sizePolicy: 'latest' }));
  assert.ok(await waitFor(() => live.cols === 90), 'handing the policy back did not re-apply the client size');

  client.ws.close();
  await api('DELETE', `/api/sessions/${session.id}`);
});

test('the API offers somewhere to start a session from, and something to run', async () => {
  const session = await createSession({ name: 'defaults', cwd: process.cwd() });
  const defaults = await (await api('GET', '/api/defaults')).json();
  assert.ok(defaults.cwd, 'no default directory to offer');
  assert.ok(defaults.command, 'no default command to offer');
  assert.ok(defaults.dirs.includes(process.cwd()), 'a running session\'s directory was not offered');

  // A browser cannot look at this machine's PATH, so the daemon has to say what
  // is here — and every path it names must exist, or the button errors.
  assert.ok(defaults.runners.length >= 2, 'no shell was offered alongside the agent');
  assert.strictEqual(defaults.runners[0].id, 'agent', 'the agent should lead');
  for (const runner of defaults.runners) {
    assert.ok(fs.existsSync(runner.command), `offered a runner that is not there: ${runner.command}`);
  }

  // The list is a menu, not an inventory of the machine.
  assert.ok(!defaults.runners.some((r) => r.id === 'cmd'), 'Command Prompt is back in the runner list');

  // Present whether or not psmux is installed, so the web UI has one shape to
  // render — an absent multiplexer is an empty list, not a missing field.
  assert.ok(Array.isArray(defaults.psmuxSessions), 'no psmux session list to offer');

  // A phone typing a path is far likelier to get it wrong than a shell that
  // would have completed it, so the error has to name the actual problem.
  const bad = await (await api('POST', '/api/sessions', { cwd: 'C:\\nope\\nope' })).json();
  assert.match(bad.error, /no such directory/);

  await api('DELETE', `/api/sessions/${session.id}`);
});

test('psmux sessions are read off `ls`, including which are already attached', () => {
  // Captured from psmux v3.3.7 on Windows.
  const sessions = parsePsmuxSessions([
    '0: 1 windows (created Tue Jul 28 19:02:17 2026)',
    'a: 1 windows (created Wed Jul 29 09:46:05 2026) (attached)',
    'zz-shelltest: 3 windows (created Tue Jul 28 18:55:36 2026)',
  ].join('\r\n'));

  assert.deepStrictEqual(sessions.map((s) => s.name), ['0', 'a', 'zz-shelltest']);
  assert.strictEqual(sessions[2].windows, 3);
  // Attaching to one that a desktop is already watching shrinks it to the
  // smaller of the two clients, so the UI has to be able to say so first.
  assert.deepStrictEqual(sessions.map((s) => s.attached), [false, true, false]);
  assert.strictEqual(sessions[0].created, 'Tue Jul 28 19:02:17 2026');

  // `ls` exits non-zero and prints a message when no server is running. That is
  // "none", not an error, and it must not be parsed into a session called
  // "no server running".
  assert.deepStrictEqual(parsePsmuxSessions('no server running on \\\\.\\pipe\\psmux'), []);
  assert.deepStrictEqual(parsePsmuxSessions(''), []);
  assert.deepStrictEqual(parsePsmuxSessions(undefined), []);
});

test('a client can reshape the session, but a read-only one cannot', async () => {
  const session = await createSession({ name: 'setsize', cols: 120, rows: 32, sizePolicy: 'pinned' });
  const writer = await ready(await open(session.id));

  writer.ws.send(JSON.stringify({ t: 'setsize', cols: 60, rows: 20 }));
  assert.ok(await waitFor(() => writer.seen.control.some((m) => m.t === 'resized' && m.cols === 60 && m.rows === 20)));
  const live = registry.find(session.id);
  assert.strictEqual(live.cols, 60);

  // Reshaping changes the terminal for everyone, so a viewer must be refused.
  const viewer = await open(session.id, { role: 'viewer' });
  viewer.ws.send(JSON.stringify({ t: 'setsize', cols: 100, rows: 40 }));
  assert.ok(await waitFor(() => viewer.seen.control.some((m) => m.t === 'refused' && m.reason === 'read-only')));
  assert.strictEqual(live.cols, 60, 'a read-only client reshaped the session');

  writer.ws.close();
  viewer.ws.close();
  await api('DELETE', `/api/sessions/${session.id}`);
});

test('a killed session hangs up instead of silently swallowing input', async () => {
  const session = await createSession({ name: 'hangup' });
  const client = await ready(await open(session.id));

  await api('DELETE', `/api/sessions/${session.id}`);
  // Left attached to a session that no longer exists, everything a client sends
  // vanishes and it looks like the daemon is ignoring it.
  assert.ok(await waitFor(() => client.ws.readyState === client.ws.CLOSED || client.ws.readyState === client.ws.CLOSING),
    'client was left attached to a dead session');
});

test('a resize that changes nothing is still acknowledged', async () => {
  const session = await createSession({ name: 'ack', cols: 90, rows: 30 });
  const client = await ready(await open(session.id));

  // Asking for the size it already has must not leave the caller waiting for a
  // confirmation that never arrives.
  client.ws.send(JSON.stringify({ t: 'setsize', cols: 90, rows: 30 }));
  assert.ok(await waitFor(() => client.seen.control.some((m) => m.t === 'resized' && m.cols === 90 && m.rows === 30)),
    'an unchanged resize went unacknowledged');

  client.ws.close();
  await api('DELETE', `/api/sessions/${session.id}`);
});

test('push subscriptions are stored, deduplicated and pruned when dead', async () => {
  const push = new PushService();
  assert.ok(push.publicKey.length > 80, 'no VAPID key was generated');

  const sub = { endpoint: 'https://push.example/abc', keys: { p256dh: 'x', auth: 'y' } };
  assert.strictEqual(push.subscribe(sub), 1);
  // Re-subscribing the same device replaces rather than duplicates.
  assert.strictEqual(push.subscribe({ ...sub }), 1);
  assert.strictEqual(push.subscribe({ ...sub, endpoint: 'https://push.example/def' }), 2);

  assert.throws(() => push.subscribe({}), /endpoint/);
  assert.strictEqual(push.unsubscribe('https://push.example/abc'), 1);
  assert.strictEqual(push.unsubscribe('https://push.example/abc'), 0);

  // Survives a restart: a phone subscribes once, not once per daemon lifetime.
  assert.strictEqual(new PushService().subscriptions.length, 1);

  // An unreachable endpoint must not throw out of send().
  const result = await push.send({ title: 'x', body: 'y' });
  assert.strictEqual(typeof result.sent, 'number');
});

test('the API exposes the VAPID key and accepts a subscription', async () => {
  const { publicKey } = await (await api('GET', '/api/push/key')).json();
  assert.ok(publicKey);

  const res = await api('POST', '/api/push/subscribe', { endpoint: 'https://push.example/api', keys: {} });
  assert.strictEqual(res.status, 201);

  const removed = await (await api('DELETE', '/api/push/subscribe', { endpoint: 'https://push.example/api' })).json();
  assert.strictEqual(removed.removed, 1);
});

test('only a transition into awaiting-input raises a notification', async () => {
  const session = await createSession({ name: 'notify' });
  const live = registry.find(session.id);
  const transitions = [];
  registry.on('state', ({ state }) => transitions.push(state.status));

  live.applyHook({ name: 'Notification', message: 'permission needed' });
  live.applyHook({ name: 'Notification', message: 'permission needed' });
  live.applyHook({ name: 'Stop' });

  // Repeating a hook must not re-fire: a phone that buzzes twice for one
  // question is a phone that gets muted.
  assert.deepStrictEqual(transitions, ['awaiting-input', 'idle']);

  await api('DELETE', `/api/sessions/${session.id}`);
});
