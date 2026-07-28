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
node bin/code-mirror.js events work             # derived activity and current state
node bin/code-mirror.js hooks                   # print the hook config (never installs it)
node bin/code-mirror.js attach work --read-only # watch without being able to type
node bin/code-mirror.js notify --test           # push a test notification to subscribers
node bin/code-mirror.js kill work
```

`new` auto-starts a detached daemon if one is not already listening. Tests and the daemon both bind
`127.0.0.1`; remote devices reach it over an SSH tunnel (`ssh -L 4577:localhost:4577 host`).

## Architecture

Four layers, top to bottom: **clients** (browser `web/`, terminal `src/attach.js`) → **daemon**
(`src/server.js`: HTTP + WebSocket, `Registry`) → **session** (`src/session.js`: ConPTY + authoritative
screen model + client set) → **agent** (`claude.exe` under node-pty).

Alongside the byte stream runs an **event layer**: `src/adapters/claude-code.js` tails the agent's JSONL
transcript and maps entries to activity events, `src/events.js` keeps a per-session log and derives the
"what is it doing right now" state, and both are pushed to clients as `event` control frames. Hooks
(`POST /api/hook`) supply the one thing the transcript cannot express — that the agent is blocked waiting
for a human.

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

**Size policy is pinned, but a sole client reshapes the session to its own screen.** A session keeps the
geometry it was created with while anyone else is watching, because there is one PTY and reflowing it
reflows their terminal too. When the connecting client is the only one, it takes the session's shape —
a phone gets a phone-shaped terminal, a desktop a desktop-shaped one, and neither is left staring at
the other's geometry. `--follow` still opts into tmux's shrink-to-smallest for multi-client sessions.

**Scrollback exists only when the client renders fewer rows than the frame the agent draws — so the web
client renders fewer on purpose.** Measured by replaying one captured stream into two terminals: 42×136
accumulated `baseY` 0, the same bytes in 42×12 accumulated 2000. That asymmetry is the entire reason
`code-mirror attach` scrolls back indefinitely: the desktop window is shorter than the session, so every
repaint overflows into that terminal's scrollback. Claude Code never scrolls content off by itself —
twelve conversation turns in an 80×24 session still left `historyLines` at 0.

So `layout()` sizes the browser's xterm to the *visible* rows while the session stays taller
(`HISTORY_FACTOR`). Matching the PTY exactly looks obviously correct and is precisely what leaves
nothing to scroll. Columns must still match, or wrapping lands in the wrong place.

**Vertical dragging drives `term.scrollLines()` directly rather than scrolling an element.** xterm holds
the history correctly but does not reliably size its viewport's scroll area to match, so the browser
sees nothing scrollable and a swipe does nothing. The stage keeps `touch-action: pan-x` so horizontal
panning stays native while the vertical gesture reaches us.

**There is no authentication by default.** This is a decision, not an oversight: the daemon is on
loopback and reached over SSH. An optional `--token` exists for binding beyond loopback. Do not add
token gates, login screens, or auth prompts to the default path.

**Semantic events must never be scraped from the ANSI stream.** They come from Claude Code's JSONL
transcript and from hooks. Parsing the TUI's rendered output is brittle by construction — the layout
changes between releases, the transcript's shape does not.

**A derived state must say how it was derived.** `EventLog.state()` returns `source: 'hook' | 'transcript'`
and marks transcript-derived idleness with `inferred: true`, because without hooks "idle" is a guess from
silence rather than an observation. The CLI and the web strip both surface that distinction. Do not
collapse it into a bare status string — presenting a heuristic as a fact is exactly the failure mode the
event layer exists to avoid. When the transcript never turns up, the feed emits `unavailable` and the
session reports it, rather than reporting a confident `idle`.

**Read-only is enforced server-side.** `role=viewer` is read off the attach URL and checked in
`Session.refusalFor()`; a client cannot promote itself by editing its own UI. The same method enforces
the exclusive-input lock, which is released when its holder disconnects — a lock that outlived its owner
would strand the session with nobody able to type.

**Notifications fire on the transition into `awaiting-input`, never on the state itself.** `Session`
emits `state` only when the status actually changes, and `Registry` re-emits it. Repeating a hook must
not re-notify: a phone that buzzes twice for one question is a phone that gets muted. `Session` knows
nothing about how notifications are delivered — keep the push wiring in `src/server.js`.

**Push subscriptions are persisted to `~/.code-mirror/push-subscriptions.json`.** A phone subscribes
once, not once per daemon lifetime; the autostart task means the daemon restarts more often than the
phone reopens the page. `sw.js` must stay served from the root path or its scope will not cover the app,
and push needs a secure context — over an SSH tunnel the page is localhost, which qualifies, but a bare
LAN IP over http does not.

**An agent session gets its history from a grid taller than the screen, not from scrollback.**

Measured: `historyLines` (the headless screen's `baseY`) stays at 0 for a Claude Code session even after
120 lines of output, while `cmd.exe` on the same PTY accumulates normally. The stream explains why —
Claude Code redraws its whole frame each time (13 frames of 24 rows produced 315 line feeds, 310
`ESC[K`, and 15 absolute cursor moves), so content is rewritten inside the frame and never pushed past
the top. ConPTY only forwards what the application draws, so the scrolled-off lines a desktop console
would keep never reach us at all. `useConptyDll` does not change this.

Confirmed with a conversation rather than one long reply — Claude Code collapses long output, so a
single big answer never overflows the frame and proves nothing. Five separate turns in a 24-row session
still left `historyLines` at 0.

The fix is therefore not a scrolling mechanism but geometry: `viewportGrid()` sizes the session
`HISTORY_FACTOR`× taller than the visible rows, so earlier output stays inside the grid where it can
simply be scrolled to. Width still matches the screen, so nothing pans sideways. The factor is
overridable with `?history=N` because the agent repaints every row it owns — a taller terminal costs
proportionally more bytes per frame, which matters on a phone link.

This means two different things can hold history, and both must work: a shell keeps it in xterm's
scrollback (`baseY > 0`), an agent keeps it in the off-screen part of the grid (`stage.scrollHeight >
clientHeight`). The `⇞`/`⇟` buttons move whichever exists. The activity log remains the record of the
conversation itself, which is why `TEXT_LIMIT` keeps whole prompts and replies.

**Following the cursor must read the scroll position synchronously.** A flag maintained from the stage's
`scroll` event is delivered a frame late, and an agent repaint arriving in between drags the reader back
down — which is exactly the "I scrolled up and it jumped back" failure.

**Transcript discovery never gives up.** Claude Code writes the transcript on the first real prompt, not
at startup, so a session that is started and picked up from a phone an hour later has no transcript for
as long as nobody types. A discovery timeout left the activity feed permanently dead for exactly that
case. Polling slows to `LAZY_POLL_MS` after a minute and emits `unavailable` after `DISCOVERY_GRACE_MS`,
but keeps looking, and emits `available` to retract the warning if the file turns up.

**Transcript discovery matches on birth time, not modification time.** A Claude Code session the user
started themselves lives in the same project directory and is written to constantly, so by mtime it
always looks freshest. `BIRTHTIME_TOLERANCE_MS` is deliberately small: a session records its start before
spawning, so its own transcript is always created afterwards. A module-level `claimed` set stops two
sessions in one directory from latching onto the same file.

**Agent adapters belong to the event layer, not the terminal layer.** The PTY layer is already
agent-agnostic — it is just `argv`. Adding an adapter abstraction below the event layer would be an
empty one.

**The daemon declares the terminal's capabilities instead of forwarding what it inherited**
(`colourEnv()` in `src/session.js`). Every client is xterm.js, which does truecolor, but an agent left
to probe its environment gets this wrong in both directions: the logon task supplies no terminal
environment, and a daemon started from a piped shell inherits `NO_COLOR=1`. Either way the agent renders
in a single colour — and a menu's selected row is marked with background colour 16, so the selection is
drawn but invisible, which reads as "I cannot tell which item is selected". An inherited `NO_COLOR`
describes where the *daemon's* output goes, not the PTY it creates, so it is dropped; a per-session
`env` override still wins.

**The terminal background is deliberately not near-black** (`web/app.js` theme). Background colour 16 is
`#000000`, so against a near-black background the highlighted row looks identical to the others even
once colour is working.

**Claude Code's session-nesting env markers are stripped before spawning** (`NESTING_MARKERS` in
`src/session.js`). If the daemon was itself launched from inside a Claude Code session it inherits
`CLAUDE_CODE_CHILD_SESSION`, and the agent then disables transcript writing — which would silently
starve the Phase 2 event layer, since that reads the JSONL transcript. Real configuration
(`ANTHROPIC_*`, model overrides) is deliberately left alone.

## Windows specifics

The transcript directory name replaces **every non-alphanumeric character** with a dash, not just path
separators: `C:\Users\ada.lovelace\proj` becomes `C--Users-ada-lovelace-proj`. Getting this wrong points
the feed at a directory that does not exist and fails silently as a permanently `idle` session.
`CLAUDE_CONFIG_DIR` is honoured, which is also how the tests redirect it.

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

`web/keys.js` is deliberately a separate UMD file so the key encoding can be unit-tested in Node rather
than eyeballed in a browser. It is where modifier chords are built: `Ctrl+Left` is `\x1b[1;5D`, a
different sequence from `\x1b[D`, not an escape-prefixed version of it. Multi-character input is passed
through untouched — a chunk longer than one character is a paste or an IME commit, and control-ing its
first byte would corrupt it.

The web UI has two view modes. `fit` scales the whole grid into the viewport by adjusting the **font
size**, not by CSS-scaling — scaling up a canvas-rendered terminal blurs it, and the viewport is usually
larger than the session on desktop. `read` keeps a legible font and lets `#stage` scroll natively.

**Phones default to `read`, and panning is native scrolling, not a transform.** Fitting a wide session
into a portrait screen produces a letterboxed strip of unreadable text with nothing to scroll — the grid
is entirely visible, just too small to use. Hand-rolled drag-panning was removed because it fought the
browser for the gesture and lost momentum, bounce and two-axis panning; `overflow: auto` on the stage
gives all three for free, and xterm's own viewport keeps handling scrollback underneath it.

**`setsize` reshapes the session; `resize` only reports a client's geometry.** The `size` button is the
honest answer to "it does not fill my phone" — it makes the PTY the size of the phone, and
`refusalFor()` blocks read-only clients from it. It happens automatically in exactly one case: read mode
(which by definition means the view cannot show the session without panning) with **no other client
attached**, where there is nobody for the reflow to disturb. With another viewer present it stays a
suggestion.

**Tap-to-move is off by default.** It works by sending arrow keys, and in an agent TUI the arrows are
usually driving something — a slash-command menu, prompt history, the mode picker. A stray tap then
moves the selection rather than the cursor, which reads as the session ignoring what you type. The UI waits for the server's `resized`
frame before reporting success, so an older daemon or a refusal cannot be announced as a resize.

The key bar is a single scrollable row ordered by how often an agent session needs each key, not
alphabetically or by keyboard layout. `⌨` exists because tap-to-move suppresses xterm's mousedown, and
raising the soft keyboard otherwise depends on that handler.

**Layout is driven by `visualViewport`, not by document flow.** The on-screen keyboard does not resize
the window, it shrinks the visual viewport, so the body is `position: fixed` and its height comes from
`visualViewport.height` with a `translateY` for `offsetTop`. Reverting to normal flow puts the terminal
and the key bar underneath the keyboard.

**Predictive typing is switched off on xterm's helper textarea** (`disablePrediction()`). A phone
keyboard holds keystrokes in its own composition buffer and commits them only on a space, so the
terminal receives nothing until then — the letters sit in the suggestion bar while xterm paints an
in-progress composition over whatever is below the cursor. `inputmode=url` is the attribute Gboard
actually respects. Intercepting the composition events instead means fighting xterm for the same
textarea, and getting that half-right sends every character twice.

**Tap-to-move must suppress xterm's own mouse handling, not defer to it.** Agent TUIs turn mouse
reporting on (Claude Code reports `activeProtocol: "ANY"`), so a tap is swallowed as a mouse event the
application does not act on and the cursor never moves. `suppressNativeMouse()` stops the event in the
capture phase and calls `term.focus()` by hand, because xterm focuses its textarea from the same handler
and without it a tap would never raise the soft keyboard. `cursorPath()` refuses taps more than five rows
from the cursor: a run of up-arrows in a prompt with history recalls the previous command and discards
the draft.

The activity strip is hidden entirely when a session has no adapter. A plain shell has nothing being
observed, so reporting an inferred state for it would be inventing information.

Tests that measure byte counts must call `settle()` first: a marker string shows up in the echo of the
typed characters before the command has run, so a naive `waitFor` returns mid-command and the trailing
output arrives later, looking like interference.
