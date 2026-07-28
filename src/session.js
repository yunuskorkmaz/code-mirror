'use strict';

const { randomBytes } = require('crypto');
const { EventEmitter } = require('events');
const pty = require('node-pty');

const { Screen } = require('./screen');
const { EventLog } = require('./events');

/**
 * Agent adapters live at the event layer, not the terminal layer: the PTY is
 * just `argv` and already agent-agnostic. What differs between agents is how
 * their activity can be observed.
 */
const ADAPTERS = [require('./adapters/claude-code')];

/** Lower bound so a phone attaching can never squeeze the PTY into uselessness. */
const MIN_COLS = 40;
const MIN_ROWS = 10;

/**
 * Markers Claude Code sets to signal "you are running inside another Claude
 * Code session". The daemon inherits them whenever it was launched from one,
 * and a child that sees them disables transcript writing — which would also
 * starve the Phase 2 event layer, since that reads the JSONL transcript. Agents
 * we spawn are top-level sessions, so these are cleared. Real configuration
 * (API keys, model overrides) is left untouched.
 */
const NESTING_MARKERS = [
  'CLAUDECODE',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_SSE_PORT',
];

/**
 * The daemon owns the terminal, so it declares that terminal's capabilities
 * rather than passing on whatever environment it happened to inherit.
 *
 * Every client is xterm.js, which does 24-bit colour. An agent left to probe
 * its environment gets this wrong in both directions: a daemon started from the
 * logon task has no terminal environment at all, and a daemon started from a
 * piped shell inherits `NO_COLOR=1`. Either way the agent renders in one
 * colour, and a menu's selected row becomes indistinguishable from the rest of
 * the list — the selection is drawn, just invisibly.
 *
 * An inherited `NO_COLOR` describes where the *daemon's own* output goes, not
 * the PTY it creates, so it is dropped. Only a per-session choice suppresses
 * colour, because that one is about this terminal.
 */
function colourEnv(env, extra) {
  if (extra.NO_COLOR) return;
  delete env.NO_COLOR;
  if (!extra.COLORTERM) env.COLORTERM = 'truecolor';
  if (!extra.FORCE_COLOR) env.FORCE_COLOR = '3';
}

function agentEnv(extra = {}) {
  const env = { ...process.env, ...extra, TERM: 'xterm-256color' };
  for (const key of NESTING_MARKERS) delete env[key];
  colourEnv(env, extra);
  return env;
}

/**
 * One AI agent bound to a Windows ConPTY, fanned out to N clients.
 *
 * A session is deliberately more than the process: it owns the terminal, the
 * authoritative screen state, the size policy and the client set, and it
 * outlives every client. When the last viewer disconnects the agent keeps
 * working — that is the entire point of the project.
 */
class Session extends EventEmitter {
  constructor({ name, cwd, cols, rows, command, args = [], env, follow = false }) {
    super();
    this.id = randomBytes(4).toString('hex');
    this.name = name || `s-${this.id}`;
    this.cwd = cwd;
    this.command = command;
    this.args = args;
    /**
     * `follow: false` (default) pins the PTY to the size requested at creation,
     * so a small client attaching later cannot reflow the TUI out from under the
     * primary terminal. `follow: true` is tmux behaviour: shrink to the smallest
     * attached client.
     */
    this.follow = follow;
    this.cols = Math.max(MIN_COLS, cols | 0 || 120);
    this.rows = Math.max(MIN_ROWS, rows | 0 || 32);

    this.clients = new Set();
    this.screen = new Screen(this.cols, this.rows);
    this.exited = null;
    this.killed = false;
    this.createdAt = Date.now();
    this.lastWriter = null;

    this.pty = pty.spawn(command, args, {
      name: 'xterm-256color',
      cols: this.cols,
      rows: this.rows,
      cwd,
      env: agentEnv(env),
      useConpty: true,
    });

    this.pty.onData((data) => {
      this.screen.write(data);
      const chunk = Buffer.from(data, 'utf8');
      for (const client of this.clients) client.send(chunk);
    });

    this.pty.onExit(({ exitCode, signal }) => {
      this.exited = { exitCode, signal, at: Date.now() };
      this.feed?.stop();
      for (const client of this.clients) client.exit(exitCode, signal);
    });

    this.events = new EventLog();
    this.lastStatus = null;
    /** When set, only this client's input reaches the PTY. */
    this.lock = null;
    this.adapter = ADAPTERS.find((a) => a.matches(command)) || null;
    this.feed = this.adapter?.createFeed({ cwd, startedAt: this.createdAt }) || null;
    this.feedUnavailable = null;
    this.feed?.on('event', (event) => this.#publish(this.events.push(event)));
    this.feed?.on('unavailable', (reason) => { this.feedUnavailable = reason; });
    this.feed?.on('available', () => { this.feedUnavailable = null; });
  }

  #publish(event) {
    if (!event) return;
    const state = this.events.state();
    for (const client of this.clients) client.control({ t: 'event', event, state });
    // Emitted for whoever cares about transitions — notifications, in practice.
    // The session itself stays unaware of how they are delivered.
    if (state.status !== this.lastStatus) {
      const previous = this.lastStatus;
      this.lastStatus = state.status;
      this.emit('state', { session: this, state, previous });
    }
  }

  /** Hooks report what the transcript cannot: that the agent is waiting on a human. */
  applyHook(hook) {
    this.#publish(this.events.applyHook(hook));
  }

  /** ANSI that reconstructs the current screen exactly, for a client that just joined. */
  snapshot() {
    if (this.killed) return Promise.resolve('');
    return this.screen.snapshot();
  }

  attach(client) {
    this.clients.add(client);
    this.#applySize();
    this.#broadcastPeers();
  }

  detach(client) {
    this.clients.delete(client);
    // A lock must never outlive the client holding it.
    if (this.lock?.clientId === client.id) this.releaseLock(client);
    this.#applySize();
    this.#broadcastPeers();
  }

  #broadcastPeers() {
    const peers = [...this.clients].map((c) => ({ id: c.id, label: c.label, role: c.role }));
    for (const client of this.clients) {
      client.control({ t: 'peers', n: peers.length, peers, you: client.id });
    }
  }

  /** Recompute PTY size from the attached clients under the current size policy. */
  #applySize() {
    if (!this.follow || this.exited || this.clients.size === 0) return;
    let cols = Infinity;
    let rows = Infinity;
    for (const client of this.clients) {
      if (client.cols) cols = Math.min(cols, client.cols);
      if (client.rows) rows = Math.min(rows, client.rows);
    }
    if (!Number.isFinite(cols) || !Number.isFinite(rows)) return;
    this.resize(cols, rows);
  }

  resize(cols, rows) {
    const c = Math.max(MIN_COLS, cols | 0);
    const r = Math.max(MIN_ROWS, rows | 0);
    // Always answer, even when there is nothing to do. A silent no-op leaves the
    // asker waiting for a confirmation that never comes, which reads as the
    // resize having been ignored.
    if (this.exited || (c === this.cols && r === this.rows)) {
      for (const client of this.clients) client.control({ t: 'resized', cols: this.cols, rows: this.rows });
      return;
    }
    this.cols = c;
    this.rows = r;
    this.screen.resize(c, r);
    try { this.pty.resize(c, r); } catch { /* raced with exit */ }
    for (const client of this.clients) client.control({ t: 'resized', cols: c, rows: r });
  }

  /** A client reported its own terminal size; only honoured in follow mode. */
  clientResized() {
    this.#applySize();
  }

  /** Hang up on everyone, so nobody keeps talking to a session that is gone. */
  closeClients() {
    for (const client of [...this.clients]) client.close?.();
    this.clients.clear();
  }

  /** Why this client's input would be refused, or null if it is allowed through. */
  refusalFor(client) {
    if (client?.role === 'viewer') return 'read-only';
    if (this.lock && client && this.lock.clientId !== client.id) return `locked by ${this.lock.label}`;
    return null;
  }

  /**
   * Two clients typing at once interleave bytes mid-line — unavoidable with a
   * single PTY. Input is open by default and the last writer is announced, so
   * everyone can see who is driving; a client that wants exclusivity takes the
   * lock explicitly.
   */
  write(data, client) {
    if (this.exited) return false;
    const refusal = this.refusalFor(client);
    if (refusal) {
      client?.control({ t: 'refused', reason: refusal });
      return false;
    }
    this.pty.write(data);
    const writer = client?.id ?? null;
    if (writer && writer !== this.lastWriter) {
      this.lastWriter = writer;
      for (const other of this.clients) {
        if (other !== client) other.control({ t: 'writer', id: writer, label: client.label });
      }
    }
    return true;
  }

  /**
   * Exclusive input. Held until released or until the holder disconnects — a
   * lock that outlives its owner would strand the session.
   */
  acquireLock(client) {
    if (client.role === 'viewer') return { ok: false, reason: 'read-only' };
    if (this.lock && this.lock.clientId !== client.id) return { ok: false, reason: `locked by ${this.lock.label}` };
    this.lock = { clientId: client.id, label: client.label, at: Date.now() };
    this.#broadcastLock();
    return { ok: true, lock: this.lock };
  }

  releaseLock(client) {
    if (!this.lock || (client && this.lock.clientId !== client.id)) return false;
    this.lock = null;
    this.#broadcastLock();
    return true;
  }

  #broadcastLock() {
    for (const client of this.clients) {
      client.control({ t: 'lock', lock: this.lock, held: this.lock?.clientId === client.id });
    }
  }

  /**
   * Idempotent: a session can be removed from the registry and then swept again
   * on shutdown. Keyed on its own flag rather than on `exited`, so a PTY that
   * died on its own still releases the screen model.
   */
  kill() {
    if (this.killed) return;
    this.killed = true;
    this.feed?.stop();
    try { this.pty.kill(); } catch { /* already gone */ }
    this.screen.dispose();
  }

  toJSON() {
    return {
      id: this.id,
      name: this.name,
      cwd: this.cwd,
      command: [this.command, ...this.args].join(' '),
      cols: this.cols,
      rows: this.rows,
      follow: this.follow,
      clients: this.clients.size,
      createdAt: this.createdAt,
      exited: this.exited,
      adapter: this.adapter?.id || null,
      // How much scrolled-off history the snapshot can hand a joining client.
      historyLines: this.killed ? 0 : this.screen.historyLines,
      lock: this.lock,
      state: { ...this.events.state(), unavailable: this.feedUnavailable },
    };
  }
}

module.exports = { Session, MIN_COLS, MIN_ROWS, agentEnv, NESTING_MARKERS };
