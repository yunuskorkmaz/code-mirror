'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const WebSocket = require('ws');

process.env.CODE_MIRROR_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'code-mirror-ctl-'));

const { startServer } = require('../src/server');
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

test('a client can reshape the session, but a read-only one cannot', async () => {
  const session = await createSession({ name: 'setsize', cols: 120, rows: 32 });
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
