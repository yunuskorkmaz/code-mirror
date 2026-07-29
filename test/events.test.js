'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { mapEntry, describeTool, ClaudeCodeFeed, projectDir } = require('../src/adapters/claude-code');
const { EventLog, IDLE_AFTER_MS } = require('../src/events');
// A session here spawns a real ConPTY, so keep it away from ~/.code-mirror.
process.env.CODE_MIRROR_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'code-mirror-events-'));

const { Session, agentEnv, NESTING_MARKERS } = require('../src/session');

const entry = (extra) => ({ uuid: 'u1', timestamp: '2026-07-28T09:25:04.380Z', ...extra });

const until = async (predicate, ms = 6000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
};

test('the agent environment declares the terminal we actually provide', () => {
  // This test asks what `agentEnv()` *adds*, so it must not inherit the answer.
  // Run from a colour-capable terminal the shell exports FORCE_COLOR, and the
  // test runner rewrites it to '1' in the worker — which then survives into a
  // session that asked for NO_COLOR and fails the last assertion here for a
  // reason that has nothing to do with the code under test.
  const inherited = { FORCE_COLOR: process.env.FORCE_COLOR, NO_COLOR: process.env.NO_COLOR };
  delete process.env.FORCE_COLOR;
  delete process.env.NO_COLOR;
  try {
    checkAgentEnv();
  } finally {
    for (const [key, value] of Object.entries(inherited)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

function checkAgentEnv() {
  const env = agentEnv();

  // Every client is xterm.js. Left to probe its environment — and the logon
  // task provides none — the agent renders in one colour, which makes a menu's
  // selected row indistinguishable from the rest of the list.
  assert.strictEqual(env.TERM, 'xterm-256color');
  assert.strictEqual(env.COLORTERM, 'truecolor');
  assert.strictEqual(env.FORCE_COLOR, '3');

  // Nesting markers would make the agent stop writing the transcript the event
  // layer reads, and make a multiplexer refuse to attach from inside a session.
  for (const marker of NESTING_MARKERS) assert.strictEqual(env[marker], undefined, marker);

  // Measured inside a psmux pane: these are what a daemon started from one
  // inherits and would otherwise hand to every session it spawns.
  const inherited = {
    TMUX: '/tmp/psmux-2108/default,49771,0',
    TMUX_PANE: '%1',
    PSMUX_SESSION: 'work',
    PSMUX_TARGET_SESSION: 'work',
  };
  Object.assign(process.env, inherited);
  try {
    const nested = agentEnv();
    for (const marker of Object.keys(inherited)) {
      assert.strictEqual(nested[marker], undefined, `${marker} reached the session`);
    }
  } finally {
    for (const marker of Object.keys(inherited)) delete process.env[marker];
  }

  // An inherited NO_COLOR describes where the daemon's own output goes — a pipe
  // or a CI log — not the terminal handed to the agent, so it is dropped.
  process.env.NO_COLOR = '1';
  try {
    assert.strictEqual(agentEnv().NO_COLOR, undefined, 'inherited NO_COLOR reached the agent');
    assert.strictEqual(agentEnv().FORCE_COLOR, '3');
  } finally {
    delete process.env.NO_COLOR;
  }

  // A per-session choice is about this terminal, so it still wins.
  assert.strictEqual(agentEnv({ FORCE_COLOR: '0' }).FORCE_COLOR, '0');
  const plain = agentEnv({ NO_COLOR: '1' });
  assert.strictEqual(plain.NO_COLOR, '1');
  assert.strictEqual(plain.FORCE_COLOR, undefined);
}

test('a hook can hand a session the transcript of an agent it did not spawn', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-adopt-'));
  const transcript = path.join(home, 'already-running.jsonl');
  fs.writeFileSync(transcript, '');

  // cmd.exe, so `matches()` says no and the session starts with no feed — which
  // is exactly the shape of a `psmux attach` session with an agent inside it.
  const session = new Session({
    name: 'adopt',
    cwd: process.cwd(),
    command: process.env.COMSPEC || 'cmd.exe',
    args: [],
    cols: 80,
    rows: 24,
  });
  try {
    assert.strictEqual(session.adapter, null, 'a multiplexer should not look like an agent');
    assert.strictEqual(session.feed, null);

    session.applyHook({
      name: 'Notification',
      message: 'Claude needs your permission',
      transcriptPath: transcript,
    });
    assert.strictEqual(session.events.state().status, 'awaiting-input');
    assert.strictEqual(session.events.state().source, 'hook');
    assert.ok(session.feed, 'the hook did not hand over a feed');

    // Discovery could never have found this file — it matches on birth time, and
    // an agent that was already running fails that test by design. So this is
    // the only way these events reach the session.
    fs.appendFileSync(transcript, `${JSON.stringify(entry({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 't1', name: 'PowerShell', input: { description: 'Run the tests' } }] },
    }))}\n`);

    const sawTool = await until(() => session.events.state().detail === 'Run the tests', 5000);
    assert.ok(sawTool, 'the adopted transcript produced no events');
    assert.strictEqual(session.events.state().source, 'transcript');
  } finally {
    session.kill();
  }
});

test('transcript entries map to activity events', () => {
  const toolUse = mapEntry(entry({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', id: 't1', name: 'PowerShell', input: { description: 'Run the tests' } }] },
  }));
  assert.strictEqual(toolUse.kind, 'tool-start');
  assert.strictEqual(toolUse.tool, 'PowerShell');
  assert.strictEqual(toolUse.detail, 'Run the tests');

  const done = mapEntry(entry({
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: 't1' }] },
  }));
  assert.strictEqual(done.kind, 'tool-done');
  assert.strictEqual(done.ok, true);

  const denied = mapEntry(entry({
    type: 'user',
    toolDenialKind: 'user-rejected',
    message: { content: [{ type: 'tool_result', tool_use_id: 't1' }] },
  }));
  assert.strictEqual(denied.kind, 'tool-denied');
  assert.strictEqual(denied.denial, 'user-rejected');

  const prompt = mapEntry(entry({ type: 'user', message: { content: 'do the thing' } }));
  assert.deepStrictEqual([prompt.kind, prompt.text], ['prompt', 'do the thing']);

  const text = mapEntry(entry({ type: 'assistant', message: { content: [{ type: 'text', text: '  hello  ' }] } }));
  assert.deepStrictEqual([text.kind, text.text], ['message', 'hello']);

  // Bookkeeping entries carry nothing a viewer would act on.
  assert.strictEqual(mapEntry(entry({ type: 'file-history-snapshot' })), null);
  assert.strictEqual(mapEntry(entry({ type: 'user', isMeta: true, message: { content: 'internal' } })), null);
});

test('tool descriptions stay short and specific', () => {
  assert.strictEqual(describeTool('Read', { file_path: 'C:\\proj\\src\\server.js' }), 'server.js');
  assert.strictEqual(describeTool('Grep', { pattern: 'TODO' }), '/TODO/');
  assert.strictEqual(describeTool('Bash', { command: 'npm test\nsecond line' }), 'npm test');
  assert.strictEqual(describeTool('Unknown', { whatever: 1 }), '');
});

test('state reflects a pending tool, then goes quiet', () => {
  const log = new EventLog();
  const t0 = Date.now();
  log.push({ kind: 'prompt', at: t0, text: 'go' });
  log.push({ kind: 'tool-start', at: t0, toolUseId: 't1', tool: 'Bash', detail: 'npm test' });

  let state = log.state(t0 + 5000);
  assert.strictEqual(state.status, 'working');
  assert.strictEqual(state.tool, 'Bash');
  assert.strictEqual(state.elapsedMs, 5000);

  // A long-running tool must stay "working" no matter how long it takes.
  assert.strictEqual(log.state(t0 + 10 * IDLE_AFTER_MS).status, 'working');

  log.push({ kind: 'tool-done', at: t0 + 6000, toolUseId: 't1', ok: true });
  assert.strictEqual(log.state(t0 + 6100).status, 'working');
  const later = log.state(t0 + 6000 + IDLE_AFTER_MS + 1000);
  assert.strictEqual(later.status, 'idle');
  assert.strictEqual(later.inferred, true, 'idleness without hooks must be marked as inferred');
});

test('hooks override the inferred state and are marked as observed', () => {
  const log = new EventLog();
  log.push({ kind: 'tool-start', at: Date.now(), toolUseId: 't1', tool: 'Edit', detail: 'a.js' });

  log.applyHook({ name: 'Notification', message: 'Claude needs your permission to run Bash' });
  let state = log.state();
  assert.strictEqual(state.status, 'awaiting-input');
  assert.strictEqual(state.source, 'hook');
  assert.match(state.message, /permission/);
  assert.strictEqual(state.inferred, undefined);

  log.applyHook({ name: 'Stop' });
  assert.strictEqual(log.state().status, 'idle');

  // A fresh prompt supersedes the hook state rather than leaving it stuck.
  log.push({ kind: 'prompt', at: Date.now(), text: 'next' });
  assert.strictEqual(log.state().source, 'transcript');

  assert.strictEqual(log.applyHook({ name: 'PreToolUse' }), null, 'unknown hooks are ignored');
});

test('project directory encoding collapses every non-alphanumeric character', () => {
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = path.join('X:', 'cfg');
  try {
    // A dot in the username collapses too — matching only path separators
    // silently points the feed at a directory that does not exist.
    assert.strictEqual(
      path.basename(projectDir('C:\\Users\\ada.lovelace\\Desktop\\my_proj')),
      'C--Users-ada-lovelace-Desktop-my-proj',
    );
    assert.strictEqual(path.basename(projectDir('\\\\HOST\\Code\\test')), '--HOST-Code-test');
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previous;
  }
});

test('discovery ignores a transcript that predates the session', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-claim-'));
  process.env.CLAUDE_CONFIG_DIR = path.join(home, '.claude');
  const cwd = path.join(home, 'proj');
  fs.mkdirSync(cwd);
  const dir = projectDir(cwd);
  fs.mkdirSync(dir, { recursive: true });

  // Stands in for a Claude Code session the user started themselves: older, but
  // written to constantly, so it looks freshest by mtime.
  const foreign = path.join(dir, 'foreign.jsonl');
  fs.writeFileSync(foreign, `${JSON.stringify(entry({ type: 'user', message: { content: 'not ours' } }))}\n`);

  await new Promise((r) => setTimeout(r, 1200));
  const startedAt = Date.now();
  const feed = new ClaudeCodeFeed({ cwd, startedAt });
  const seen = [];
  feed.on('event', (e) => seen.push(e));

  // Keep touching the foreign transcript so mtime-based discovery would take it.
  fs.appendFileSync(foreign, `${JSON.stringify(entry({ type: 'user', message: { content: 'still not ours' } }))}\n`);

  const ours = path.join(dir, 'ours.jsonl');
  fs.writeFileSync(ours, `${JSON.stringify(entry({ type: 'user', message: { content: 'ours' } }))}\n`);

  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && seen.length === 0) await new Promise((r) => setTimeout(r, 50));

  assert.ok(seen.length > 0, 'feed never discovered a transcript');
  assert.strictEqual(seen[0].text, 'ours', 'feed latched onto a pre-existing transcript');

  feed.stop();
  delete process.env.CLAUDE_CONFIG_DIR;
  fs.rmSync(home, { recursive: true, force: true });
});

test('discovery keeps looking after the eager window closes', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-late-'));
  process.env.CLAUDE_CONFIG_DIR = path.join(home, '.claude');
  const cwd = path.join(home, 'proj');
  fs.mkdirSync(cwd);
  const dir = projectDir(cwd);
  fs.mkdirSync(dir, { recursive: true });

  // Claude Code writes the transcript on the first real prompt, not at startup.
  // A session started and picked up later therefore has no transcript for a
  // long time, and a feed that gives up on a timer would stay dead for good.
  const feed = new ClaudeCodeFeed({ cwd, startedAt: Date.now() - 20 * 60_000 });
  const seen = [];
  feed.on('event', (e) => seen.push(e));

  const file = path.join(dir, 'late.jsonl');
  fs.writeFileSync(file, `${JSON.stringify(entry({ type: 'user', message: { content: 'typed much later' } }))}\n`);

  const deadline = Date.now() + 8000;
  while (Date.now() < deadline && seen.length === 0) await new Promise((r) => setTimeout(r, 100));

  assert.strictEqual(seen.length, 1, 'feed stopped looking and never saw the transcript');
  assert.strictEqual(seen[0].text, 'typed much later');

  feed.stop();
  delete process.env.CLAUDE_CONFIG_DIR;
  fs.rmSync(home, { recursive: true, force: true });
});

test('the feed discovers a transcript and streams appended entries', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-feed-'));
  process.env.CLAUDE_CONFIG_DIR = path.join(home, '.claude');
  const cwd = path.join(home, 'proj');
  fs.mkdirSync(cwd);
  const dir = projectDir(cwd);
  fs.mkdirSync(dir, { recursive: true });

  const startedAt = Date.now();
  const feed = new ClaudeCodeFeed({ cwd, startedAt });
  const seen = [];
  feed.on('event', (e) => seen.push(e));

  const file = path.join(dir, 'session-abc.jsonl');
  const write = (obj) => fs.appendFileSync(file, `${JSON.stringify(obj)}\n`);
  write(entry({ type: 'user', message: { content: 'first prompt' } }));

  const waitFor = async (predicate, ms = 6000) => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (predicate()) return true;
      await new Promise((r) => setTimeout(r, 50));
    }
    return false;
  };

  assert.ok(await waitFor(() => seen.length === 1), 'feed never picked up the transcript');
  assert.strictEqual(seen[0].kind, 'prompt');

  write(entry({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/a/b.js' } }] } }));
  assert.ok(await waitFor(() => seen.length === 2), 'appended entry was not streamed');
  assert.strictEqual(seen[1].detail, 'b.js');

  // A record written in two chunks must not be parsed until it is complete.
  const partial = JSON.stringify(entry({ type: 'user', message: { content: 'split' } }));
  fs.appendFileSync(file, partial.slice(0, 20));
  await new Promise((r) => setTimeout(r, 600));
  assert.strictEqual(seen.length, 2, 'a half-written line was parsed');
  fs.appendFileSync(file, `${partial.slice(20)}\n`);
  assert.ok(await waitFor(() => seen.length === 3), 'completed line was not picked up');
  assert.strictEqual(seen[2].text, 'split');

  feed.stop();
  delete process.env.CLAUDE_CONFIG_DIR;
  fs.rmSync(home, { recursive: true, force: true });
});
