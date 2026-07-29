'use strict';

const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const path = require('path');
const fs = require('fs');
const WebSocket = require('ws');

// Point config at a throwaway state dir before anything reads the real one.
process.env.CODE_MIRROR_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'code-mirror-test-'));

const { startServer } = require('../src/server');

const PORT = 45771;
const BASE = `http://127.0.0.1:${PORT}`;

/** cmd.exe echoes what it is given, which is enough to prove the PTY round-trips. */
const SHELL = { command: process.env.COMSPEC || 'cmd.exe', args: [] };

let server;
let registry;

test.before(async () => {
  ({ server, registry } = await startServer({ host: '127.0.0.1', port: PORT, defaultCommand: SHELL }));
});

test.after(async () => {
  registry.killAll();
  server.close();
  // node-pty tears a ConPTY down asynchronously and spawns a helper to do it.
  // Exiting mid-teardown trips a libuv assertion on Windows, so let it settle
  // before the runner forces the process down.
  await new Promise((r) => setTimeout(r, 800));
});

const api = (method, route, body) => fetch(`${BASE}${route}`, {
  method,
  headers: body ? { 'content-type': 'application/json' } : {},
  body: body ? JSON.stringify(body) : undefined,
});

const createSession = async (body = {}) => (await (await api('POST', '/api/sessions', body)).json()).session;
const getSession = async (id) => (await (await api('GET', '/api/sessions')).json()).sessions.find((s) => s.id === id);

function open(id, cols = 100, rows = 30) {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/attach?id=${id}&cols=${cols}&rows=${rows}`);
  // `frames` counts binary messages, not bytes: the cost a client pays for
  // output is per-message, so that is the number worth being able to assert on.
  const seen = { text: '', control: [], frames: 0 };
  ws.on('message', (data, isBinary) => {
    if (isBinary) { seen.text += data.toString('utf8'); seen.frames++; }
    else seen.control.push(JSON.parse(data.toString('utf8')));
  });
  return new Promise((resolve, reject) => {
    ws.once('open', () => resolve({ ws, seen }));
    ws.once('error', reject);
  });
}

/** Accepts sync or async predicates — an async one must be awaited, not merely truthy. */
async function waitFor(predicate, ms = 10000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

/**
 * Wait until a client stops receiving output. A marker string appears in the
 * echo of the typed characters before the command has actually run, so anything
 * that measures byte counts must wait for the shell to finish talking first.
 */
async function settle(client, quietMs = 500) {
  let last = -1;
  while (last !== client.seen.text.length) {
    last = client.seen.text.length;
    await new Promise((r) => setTimeout(r, quietMs));
  }
}

/**
 * Bytes written before cmd.exe has attached its input can be swallowed by
 * ConPTY, which made these tests race the shell's startup instead of exercising
 * the mirror. Wait for a prompt before typing.
 */
async function openReady(id, cols, rows) {
  const client = await open(id, cols, rows);
  assert.ok(await waitFor(() => client.seen.text.includes('>')), 'shell never produced a prompt');
  return client;
}

test('two clients mirror the same PTY and both can drive it', async () => {
  const session = await createSession({ name: 'mirror-test', cols: 100, rows: 30 });
  const a = await openReady(session.id);
  const b = await open(session.id);

  // Input typed on the second client must surface on the first — this is the
  // property the whole project exists for.
  b.ws.send(Buffer.from('echo MIRROR_MARKER\r'), { binary: true });

  assert.ok(await waitFor(() => a.seen.text.includes('MIRROR_MARKER')), 'client A never saw client B input');
  assert.ok(await waitFor(() => b.seen.text.includes('MIRROR_MARKER')), 'client B never saw its own input');

  assert.strictEqual(a.seen.control.find((m) => m.t === 'hello').session.name, 'mirror-test');
  assert.ok(await waitFor(() => a.seen.control.some((m) => m.t === 'peers' && m.n === 2)), 'peer count not broadcast');
  assert.ok(await waitFor(() => a.seen.control.some((m) => m.t === 'writer')), 'writer change not announced');

  a.ws.close();
  b.ws.close();
  await api('DELETE', `/api/sessions/${session.id}`);
});

test('a late client is handed the current screen, not a byte replay', async () => {
  const session = await createSession({ name: 'snapshot-test' });
  const early = await openReady(session.id);
  early.ws.send(Buffer.from('echo EARLY_OUTPUT\r'), { binary: true });
  assert.ok(await waitFor(() => early.seen.text.includes('EARLY_OUTPUT')));

  await settle(early);
  const before = early.seen.text.length;
  const late = await open(session.id);
  assert.ok(await waitFor(() => late.seen.text.includes('EARLY_OUTPUT')), 'late client got no screen state');

  // Serializing state must not perturb anyone already watching: no resize
  // jiggle, no rebroadcast. The early client should receive nothing extra.
  await new Promise((r) => setTimeout(r, 600));
  assert.strictEqual(early.seen.text.length, before, 'attaching disturbed an existing client');

  early.ws.close();
  late.ws.close();
  await api('DELETE', `/api/sessions/${session.id}`);
});

test('keystrokes sent the instant a socket opens are not lost', async () => {
  const session = await createSession({ name: 'race-test' });
  const watcher = await openReady(session.id);

  // Type from inside the open handler — the tightest possible race with the
  // server's snapshot handover, and what a reconnecting phone actually does.
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/attach?id=${session.id}`);
  await new Promise((resolve, reject) => {
    ws.once('open', () => { ws.send(Buffer.from('echo RACE_MARKER\r'), { binary: true }); resolve(); });
    ws.once('error', reject);
  });

  assert.ok(await waitFor(() => watcher.seen.text.includes('RACE_MARKER')), 'input sent at open was dropped');
  ws.close();
  watcher.ws.close();
  await api('DELETE', `/api/sessions/${session.id}`);
});

test('the session survives its last client disconnecting', async () => {
  const session = await createSession({ name: 'orphan-test' });
  const client = await openReady(session.id);
  client.ws.send(Buffer.from('echo BEFORE_DETACH\r'), { binary: true });
  assert.ok(await waitFor(() => client.seen.text.includes('BEFORE_DETACH')), 'shell never echoed');
  client.ws.close();

  assert.ok(await waitFor(async () => (await getSession(session.id))?.clients === 0), 'client never detached');
  const orphaned = await getSession(session.id);
  assert.strictEqual(orphaned.exited, null, 'session died with its last client');

  // Reattaching must find the earlier output still on the screen.
  const rejoined = await open(session.id);
  assert.ok(await waitFor(() => rejoined.seen.text.includes('BEFORE_DETACH')), 'screen state was lost');
  rejoined.ws.close();
  await api('DELETE', `/api/sessions/${session.id}`);
});

test('pinned sessions ignore client size, follow sessions track the smallest', async () => {
  const pinned = await createSession({ name: 'pinned', cols: 120, rows: 32, sizePolicy: 'pinned' });
  const small = await open(pinned.id, 60, 20);
  small.ws.send(JSON.stringify({ t: 'resize', cols: 60, rows: 20 }));
  await new Promise((r) => setTimeout(r, 300));
  assert.strictEqual((await getSession(pinned.id)).cols, 120, 'pinned session was reflowed by a small client');
  small.ws.close();

  // `follow: true` is the older spelling of `smallest`, and has to keep working.
  const following = await createSession({ name: 'following', cols: 120, rows: 32, follow: true });
  const tiny = await open(following.id, 60, 20);
  tiny.ws.send(JSON.stringify({ t: 'resize', cols: 60, rows: 20 }));
  assert.ok(await waitFor(() => tiny.seen.control.some((m) => m.t === 'resized' && m.cols === 60)));
  assert.strictEqual((await getSession(following.id)).cols, 60, 'follow session did not shrink to the smallest client');
  tiny.ws.close();

  await api('DELETE', `/api/sessions/${pinned.id}`);
  await api('DELETE', `/api/sessions/${following.id}`);
});

test('a flood reaches the client as few large frames, with nothing lost', async () => {
  const session = await createSession({ name: 'coalesce', cols: 100, rows: 30 });
  const client = await openReady(session.id);
  const framesBefore = client.seen.frames;
  const bytesBefore = client.seen.text.length;

  // ConPTY hands output over in ~40-55 byte pieces. Sent one WebSocket frame
  // each — as they were — this produced thousands of messages a second, which
  // is the load a phone actually feels: one callback and one term.write() each.
  client.ws.send(Buffer.from('for /l %i in (1,1,1500) do @echo line %i\r'), { binary: true });
  // `for /l` in cmd.exe is slow and gets slower under load — a machine also
  // running a dev server and a compiler took 13s for this. The number being
  // measured is bytes-per-frame, which does not care how long the flood took,
  // so the wait is generous rather than the flood being made smaller.
  assert.ok(await waitFor(() => client.seen.text.includes('line 1500'), 60000), 'the flood never finished');
  await settle(client);

  const frames = client.seen.frames - framesBefore;
  const bytes = client.seen.text.length - bytesBefore;
  assert.ok(bytes > 10000, `the flood was too small to measure: ${bytes} bytes`);
  // Uncoalesced this lands near 50 bytes a frame; the window makes it thousands.
  assert.ok(bytes / frames > 200,
    `output was not coalesced: ${bytes} bytes in ${frames} frames (${Math.round(bytes / frames)} B/frame)`);

  // Holding output back must never drop or reorder it.
  assert.ok(client.seen.text.includes('line 1'), 'the start of the flood went missing');
  assert.ok(client.seen.text.indexOf('line 1500') > client.seen.text.indexOf('line 1499'), 'frames arrived out of order');

  client.ws.close();
  await api('DELETE', `/api/sessions/${session.id}`);
});

test('duplicate session names are rejected', async () => {
  const session = await createSession({ name: 'unique' });
  const conflict = await api('POST', '/api/sessions', { name: 'unique' });
  assert.strictEqual(conflict.status, 409);
  await api('DELETE', `/api/sessions/${session.id}`);
});

test('an optional token, when configured, gates the API', async () => {
  const guarded = await startServer({ host: '127.0.0.1', port: PORT + 1, defaultCommand: SHELL, token: 'sekret' });
  try {
    assert.strictEqual((await fetch(`http://127.0.0.1:${PORT + 1}/api/sessions`)).status, 401);
    const ok = await fetch(`http://127.0.0.1:${PORT + 1}/api/sessions`, { headers: { authorization: 'Bearer sekret' } });
    assert.strictEqual(ok.status, 200);
  } finally {
    guarded.registry.killAll();
    guarded.server.close();
  }
});
