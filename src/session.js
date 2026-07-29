'use strict';

const fs = require('fs');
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
 * How long output may be held back so that it travels as one frame.
 *
 * ConPTY hands over tiny pieces: measured on `dir /s C:\Windows\System32`, a
 * 100×30 session produced **9,050 chunks a second averaging 55 bytes**, and a
 * 40×30 one — a phone — produced **15,553 a second averaging 38 bytes**. Sent
 * one WebSocket frame each, that is fifteen thousand socket messages, fifteen
 * thousand `onmessage` callbacks and fifteen thousand `term.write()` calls per
 * second on a device holding the whole thing in one JavaScript thread. The
 * bytes are nothing; the *frames* are the load, and no faster renderer — native
 * Android included — makes fifteen thousand messages a second cheap.
 *
 * The window is leading-edge on purpose: the first chunk after a quiet period
 * goes out immediately, so an echoed keystroke is never delayed, and only a
 * program that is already flooding pays the 8ms. Batching from the first byte
 * instead would tax exactly the interactive case this exists to keep fast.
 */
const COALESCE_MS = Number(process.env.CODE_MIRROR_COALESCE_MS ?? 8);

/**
 * How the PTY's geometry is decided when clients come, go and type.
 *
 * `latest`   the session wears the shape of whichever client is being used —
 *            tmux's `window-size latest`. Pick up the phone and the session
 *            becomes phone-shaped; type on the desktop and it comes back.
 * `smallest` tmux's default: shrink to fit every attached client at once.
 * `pinned`   keep the geometry the session was created with, whoever attaches.
 */
const SIZE_POLICIES = ['latest', 'smallest', 'pinned'];

/** `follow: true` was this project's earlier name for `smallest`. */
function normalisePolicy(sizePolicy, follow) {
  if (SIZE_POLICIES.includes(sizePolicy)) return sizePolicy;
  return follow ? 'smallest' : 'latest';
}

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
  // The same problem one layer out. A daemon started from inside tmux, psmux or
  // any clone passes these on, and every session it spawns then believes it is
  // running inside that multiplexer — so `psmux attach` refuses with "sessions
  // should be nested with care", and a prefix key becomes ambiguous between two
  // layers that are not actually stacked. A code-mirror session is a peer of the
  // multiplexer, not a pane inside it.
  //
  // Only the "you are inside" markers go. Real configuration is left alone, the
  // same way `ANTHROPIC_*` is above.
  'TMUX',
  'TMUX_PANE',
  'PSMUX_SESSION',
  'PSMUX_TARGET_SESSION',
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
  constructor({ name, cwd, cols, rows, command, args = [], env, follow = false, sizePolicy }) {
    super();
    this.id = randomBytes(4).toString('hex');
    this.name = name || `s-${this.id}`;
    this.cwd = cwd;
    this.command = command;
    this.args = args;
    this.sizePolicy = normalisePolicy(sizePolicy, follow);
    this.cols = Math.max(MIN_COLS, cols | 0 || 120);
    this.rows = Math.max(MIN_ROWS, rows | 0 || 32);

    this.clients = new Set();
    /** Whose geometry the session is currently wearing, under `latest`. */
    this.activeClient = null;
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

    /** Output waiting to go out as one frame; see COALESCE_MS. */
    this.pending = [];
    this.flushTimer = null;
    this.lastFlush = 0;

    this.pty.onData((data) => {
      this.pending.push(data);
      if (this.flushTimer) return;
      const since = Date.now() - this.lastFlush;
      if (since >= COALESCE_MS) this.flush();
      else this.flushTimer = setTimeout(() => this.flush(), COALESCE_MS - since);
    });

    this.pty.onExit(({ exitCode, signal }) => {
      // Whatever the program printed on its way out is part of the session, not
      // an optional extra: exit must not race the last frame off the wire.
      this.flush();
      this.exited = { exitCode, signal, at: Date.now() };
      this.feed?.stop();
      for (const client of this.clients) client.exit(exitCode, signal);
    });

    this.events = new EventLog();
    this.lastStatus = null;
    /** When set, only this client's input reaches the PTY. */
    this.lock = null;
    /**
     * Whether this session is allowed to buzz a phone.
     *
     * Per session rather than per device: the thing you get tired of is one
     * session asking constantly, not notifications as an idea. A muted session
     * still derives and reports its state — the strip keeps working, the log
     * keeps filling — it just stops being a reason to reach for the phone.
     */
    this.muted = false;
    this.adapter = ADAPTERS.find((a) => a.matches(command)) || null;
    this.feedUnavailable = null;
    this.feed = null;
    this.#useFeed(this.adapter?.createFeed({ cwd, startedAt: this.createdAt }) || null);
  }

  #useFeed(feed) {
    this.feed = feed;
    if (!feed) return;
    feed.on('event', (event) => this.#publish(this.events.push(event)));
    feed.on('unavailable', (reason) => { this.feedUnavailable = reason; });
    feed.on('available', () => { this.feedUnavailable = null; });
  }

  /**
   * Start watching a transcript a hook told us about.
   *
   * This is what lets an agent be observed inside something else — `psmux
   * attach` runs a multiplexer, not an agent, so `matches(command)` says no and
   * the session gets no feed. But the agent in that pane still fires hooks, and
   * a hook payload carries the path of its own transcript. One arrives, and from
   * then on the session has the full event feed rather than only the two states
   * a hook can express.
   *
   * Discovery could never have found this file: it matches on birth time so that
   * a session the user started themselves is never mistaken for this one's, and
   * an agent that was already running fails that test by design.
   */
  #adoptTranscript(file) {
    if (!file || this.feed || this.killed || this.exited) return;
    if (!fs.existsSync(file)) return;
    const adapter = ADAPTERS.find((a) => a.id === 'claude-code');
    if (!adapter) return;
    this.adapter = this.adapter || adapter;
    this.feedUnavailable = null;
    this.#useFeed(adapter.createFeed({ cwd: this.cwd, startedAt: this.createdAt, file }));
  }

  #publish(event) {
    if (!event) return;
    const state = this.events.state();
    // `adapter` rides along because it can turn up after `hello` has been sent:
    // a hook can give a session a feed at any point, and a client that decided
    // there was nothing to observe would otherwise never find out.
    const adapter = this.adapter?.id || null;
    for (const client of this.clients) client.control({ t: 'event', event, state, adapter });
    // Emitted for whoever cares about transitions — notifications, in practice.
    // The session itself stays unaware of how they are delivered.
    if (state.status !== this.lastStatus) {
      const previous = this.lastStatus;
      this.lastStatus = state.status;
      this.emit('state', { session: this, state, previous });
    }
  }

  /** Stop this session notifying, or let it again. Broadcast so every client agrees. */
  setMuted(muted) {
    this.muted = Boolean(muted);
    for (const client of this.clients) client.control({ t: 'muted', muted: this.muted });
    return this.muted;
  }

  /** Hooks report what the transcript cannot: that the agent is waiting on a human. */
  applyHook(hook) {
    // A hook also names its own transcript, which is how a session running
    // something other than the agent — `psmux attach`, most of the time — picks
    // up a feed it could not have discovered.
    this.#adoptTranscript(hook.transcriptPath);
    this.#publish(this.events.applyHook(hook));
  }

  /**
   * Hand the held-back output to the screen and to every client, as one frame.
   *
   * The screen is written here rather than on arrival, and that is load-bearing:
   * "the authoritative screen has these bytes" and "the clients have been sent
   * these bytes" become one step. A joining client is handed a snapshot of the
   * screen and then everything that arrived after it, so the two must never
   * disagree — feeding the screen early would put the same bytes in both the
   * snapshot and the queue behind it, and the client would render them twice.
   */
  flush() {
    clearTimeout(this.flushTimer);
    this.flushTimer = null;
    this.lastFlush = Date.now();
    if (!this.pending.length) return;
    const data = this.pending.join('');
    this.pending.length = 0;
    this.screen.write(data);
    const chunk = Buffer.from(data, 'utf8');
    for (const client of this.clients) client.send(chunk);
  }

  /** ANSI that reconstructs the current screen exactly, for a client that just joined. */
  snapshot() {
    if (this.killed) return Promise.resolve('');
    return this.screen.snapshot();
  }

  attach(client) {
    // Everything produced before this client existed belongs in its snapshot,
    // not in the queue behind it. Flushing first draws that line exactly.
    this.flush();
    this.clients.add(client);
    // Attaching is the loudest signal there is that you are the one using this
    // session, so a joining client goes straight to the front of the queue.
    client.activeAt = Date.now();
    if (this.#steers(client)) this.activeClient = client;
    this.#applySize();
    this.#broadcastPeers();
  }

  detach(client) {
    this.clients.delete(client);
    // A lock must never outlive the client holding it.
    if (this.lock?.clientId === client.id) this.releaseLock(client);
    // Nor may the geometry: whoever used the session most recently before this
    // one gets it back, rather than everyone being left in the shape of a
    // window that has closed.
    if (this.activeClient === client) this.activeClient = null;
    this.#applySize();
    this.#broadcastPeers();
  }

  #broadcastPeers() {
    const peers = [...this.clients].map((c) => ({ id: c.id, label: c.label, role: c.role }));
    for (const client of this.clients) {
      client.control({ t: 'peers', n: peers.length, peers, you: client.id });
    }
  }

  /**
   * Whether this client's geometry is allowed to reshape the session.
   *
   * A viewer never reshapes anything — the same rule `refusalFor()` enforces for
   * an explicit resize, applied to the implicit one. A client that reported no
   * geometry (`attach --keep-size`, a bare API socket) has nothing to offer, and
   * treating its absent size as a request would collapse the session to the
   * minimum.
   */
  #steers(client) {
    return client.role !== 'viewer' && client.cols > 0 && client.rows > 0;
  }

  /**
   * Remember who is driving, and reshape if the policy says the session should
   * follow them.
   *
   * Under `latest` this is the whole mechanism: attaching, typing and reporting
   * a new window size all count as using the session, and the session wears the
   * shape of whoever did it last.
   */
  noteActivity(client) {
    if (!client || !this.clients.has(client)) return;
    client.activeAt = Date.now();
    if (this.#steers(client)) this.activeClient = client;
    this.#applySize();
  }

  /** Recompute PTY size from the attached clients under the current size policy. */
  #applySize() {
    if (this.exited || this.clients.size === 0) return;
    const grid = this.sizePolicy === 'smallest' ? this.#smallestGrid()
      : this.sizePolicy === 'latest' ? this.#activeGrid()
        : null;
    if (!grid) return;
    // Only speak up when something actually changes. `resize()` deliberately
    // acknowledges even a no-op, which is right for an explicit request and
    // wrong here: this runs on every keystroke.
    if (grid.cols === this.cols && grid.rows === this.rows) return;
    this.resize(grid.cols, grid.rows);
  }

  /** tmux's default: small enough for every attached client to see all of it. */
  #smallestGrid() {
    let cols = Infinity;
    let rows = Infinity;
    for (const client of this.clients) {
      if (!this.#steers(client)) continue;
      cols = Math.min(cols, client.cols);
      rows = Math.min(rows, client.rows);
    }
    return Number.isFinite(cols) ? { cols, rows } : null;
  }

  /**
   * The shape of the client being used right now. When that client goes away —
   * or turns out not to steer at all — fall back to whoever used the session
   * most recently before it, rather than leaving the geometry stranded.
   */
  #activeGrid() {
    if (!this.activeClient || !this.clients.has(this.activeClient) || !this.#steers(this.activeClient)) {
      this.activeClient = [...this.clients]
        .filter((client) => this.#steers(client))
        .sort((a, b) => (b.activeAt || 0) - (a.activeAt || 0))[0] || null;
    }
    return this.activeClient ? { cols: this.activeClient.cols, rows: this.activeClient.rows } : null;
  }

  /** Switch policy at runtime and apply it immediately. */
  setSizePolicy(policy) {
    if (!SIZE_POLICIES.includes(policy)) return false;
    this.sizePolicy = policy;
    this.#applySize();
    for (const client of this.clients) client.control({ t: 'policy', sizePolicy: policy });
    return true;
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
    // Output drawn for the old grid has to reach the screen while the screen is
    // still that shape; reflowing it afterwards is not the same picture.
    this.flush();
    this.cols = c;
    this.rows = r;
    this.screen.resize(c, r);
    try { this.pty.resize(c, r); } catch { /* raced with exit */ }
    for (const client of this.clients) client.control({ t: 'resized', cols: c, rows: r });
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
    // Typing is the clearest statement of which machine you are actually at, so
    // under `latest` the first keystroke on a device brings the session to it.
    this.noteActivity(client);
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
    // The screen is about to be disposed, so held-back output has nowhere left
    // to go; drop the timer rather than let it fire into a dead terminal.
    clearTimeout(this.flushTimer);
    this.flushTimer = null;
    this.pending.length = 0;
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
      sizePolicy: this.sizePolicy,
      // Kept for clients built against the older name for shrink-to-smallest.
      follow: this.sizePolicy === 'smallest',
      activeClient: this.activeClient?.id || null,
      clients: this.clients.size,
      createdAt: this.createdAt,
      exited: this.exited,
      adapter: this.adapter?.id || null,
      muted: this.muted,
      // How much scrolled-off history the snapshot can hand a joining client.
      historyLines: this.killed ? 0 : this.screen.historyLines,
      lock: this.lock,
      state: { ...this.events.state(), unavailable: this.feedUnavailable },
    };
  }
}

module.exports = { Session, MIN_COLS, MIN_ROWS, SIZE_POLICIES, agentEnv, NESTING_MARKERS };
