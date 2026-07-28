# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

`code-mirror` is a Windows-native broker that owns Claude Code sessions and mirrors them, live and
bidirectionally, to a browser and to other terminals. Someone on a phone can read what the session is
doing and answer a permission prompt the desktop is blocked on — without the session pausing.

Read `docs/ARCHITECTURE.md` before making design decisions. It records *why* the load-bearing choices
were made; several of them look like bugs if you only read the code.

## Commands

```powershell
npm test                                        # full suite (spawns real ConPTYs)
node --test --test-name-pattern "scrollback" "test/*.test.js"   # single test
node bin/code-mirror.js daemon                  # run the broker in the foreground (see its logs)

node bin/code-mirror.js new --name work         # start a mirrored claude session in cwd
node bin/code-mirror.js new -- cmd.exe          # mirror something other than claude
node bin/code-mirror.js ls                      # sessions, client counts, sizes
node bin/code-mirror.js attach work             # mirror into this terminal (Ctrl-\ detaches)
node bin/code-mirror.js web                     # print the browser URL
node bin/code-mirror.js kill work
```

`new` auto-starts a detached daemon if one is not already listening. Tests and the daemon both bind
`127.0.0.1`; remote devices reach it over an SSH tunnel (`ssh -L 4577:localhost:4577 host`).

## Architecture

Four layers, top to bottom: **clients** (browser `web/`, terminal `src/attach.js`) → **daemon**
(`src/server.js`: HTTP + WebSocket, `Registry`) → **session** (`src/session.js`: ConPTY + authoritative
screen model + client set) → **agent** (`claude.exe` under node-pty).

`Session` is the central object and is deliberately more than a process: it owns the PTY, the screen
state, the size policy, and the client set. Clients attach to a `Session`, never to a process. A session
outlives every client — when the last one disconnects the PTY keeps running.

The WebSocket carries two kinds of frame: **binary frames are raw PTY bytes** in both directions (fast
path), **text frames are JSON control messages** (`hello`, `resized`, `peers`, `exit` from the server;
`resize`, `repaint` from the client).

## Invariants — do not "fix" these

**Sessions can only be created through the daemon.** There is no attach-to-an-existing-terminal path
and there will not be one; Windows offers no reliable way to adopt a foreign ConPTY. If a task sounds
like "let the user attach to the claude they already started", the answer is that they must start it
through `code-mirror new`.

**The server holds the authoritative screen, not a raw byte log.** Every PTY chunk is also fed into an
`@xterm/headless` terminal; a joining client gets `SerializeAddon.serialize()` — one ANSI blob that
reconstructs the exact screen. Do not reintroduce raw-scrollback replay, and do not reintroduce the
resize-jiggle repaint trick: both were removed because they flicker every *other* attached client.

**`attachClient` registers its `message` handler synchronously, before awaiting the snapshot.** `ws`
drops messages that arrive with no listener attached, so a client typing the instant its socket opens
would lose those keystrokes — which is precisely what a reconnecting phone does. For the same reason the
client is attached to the session and the snapshot requested in one synchronous step, with live output
queued until the snapshot has been sent. Reordering any of this reintroduces silent input loss that
surfaces only as flaky tests.

**Size policy is pinned by default.** A session keeps the geometry it was created with; small clients
scale the rendering down (CSS `transform`) instead of reflowing the PTY. `--follow` opts into tmux's
shrink-to-smallest behaviour. Do not make follow the default — a phone attaching would wreck the
desktop's TUI.

**There is no authentication by default.** This is a decision, not an oversight: the daemon is on
loopback and reached over SSH. An optional `--token` exists for binding beyond loopback. Do not add
token gates, login screens, or auth prompts to the default path.

**Semantic events must never be scraped from the ANSI stream.** When the event layer lands (Phase 2),
it reads Claude Code's JSONL transcript (`~/.claude/projects/<project>/<session>.jsonl`) and hooks.
Parsing the TUI's rendered output is brittle by construction.

**Agent adapters belong to the event layer, not the terminal layer.** The PTY layer is already
agent-agnostic — it is just `argv`. Adding an adapter abstraction below the event layer would be an
empty one.

**Claude Code's session-nesting env markers are stripped before spawning** (`NESTING_MARKERS` in
`src/session.js`). If the daemon was itself launched from inside a Claude Code session it inherits
`CLAUDE_CODE_CHILD_SESSION`, and the agent then disables transcript writing — which would silently
starve the Phase 2 event layer, since that reads the JSONL transcript. Real configuration
(`ANTHROPIC_*`, model overrides) is deliberately left alone.

## Windows specifics

The npm global `claude` shim on PATH is `claude.ps1`, which `CreateProcess` cannot execute. `resolveClaude()`
in `bin/code-mirror.js` therefore probes for the package's real
`node_modules/@anthropic-ai/claude-code/bin/claude.exe` next to each PATH entry, then falls back to routing
a `.cmd`/`.bat` shim through `cmd.exe /c`. Preserve that ordering.

node-pty keeps the event loop alive after a PTY exits, so a script that spawns one will not terminate on
its own. The daemon relies on this; one-off scripts and the test runner do not, which is why `npm test`
passes `--test-force-exit`. Without it the suite passes and then hangs forever with no output.

Killing a ConPTY makes node-pty spawn a console-list helper that prints `Error: AttachConsole failed` to
stderr when the process has no console (i.e. under `npm test`). It is noise from a child process, not a
failure — check the `pass`/`fail` tallies, not the presence of stack traces.

Tests spawn real ConPTYs running `cmd.exe` and point `CODE_MIRROR_HOME` at a temp directory so they never
touch `~/.code-mirror`. Keep that redirect when adding tests.

## Conventions

Runtime state (daemon host/port/pid) lives in `~/.code-mirror`, never in the repo — the daemon serves any
working directory, not just this one.

The web UI is dependency-free beyond xterm, which is served straight out of `node_modules` via the
`VENDOR` map in `src/server.js` rather than copied into `web/`.

`layout()` in `web/app.js` fits a pinned session by adjusting the **font size**, not by CSS-scaling the
grid; scaling up a canvas-rendered terminal blurs it, and the viewport is usually larger than the session
on desktop. A CSS `scale()` only absorbs the remainder once the font has bottomed out on a narrow phone.
