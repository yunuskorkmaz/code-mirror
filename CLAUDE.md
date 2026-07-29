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
node bin/code-mirror.js hooks                   # print the hook config
node bin/code-mirror.js hooks --install         # merge it into ~/.claude/settings.json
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

**PTY output is coalesced into one frame per 8ms window, and the screen is written from that flush —
not on arrival.** ConPTY hands output over in tiny pieces: measured on `dir /s C:\Windows\System32`, a
100×30 session produced **9,050 chunks a second averaging 55 bytes** and a 40×30 one — a phone —
produced **15,553 a second averaging 38 bytes**. One WebSocket frame each meant fifteen thousand socket
messages, `onmessage` callbacks and `term.write()` calls a second on a device running all of it in one
JavaScript thread. With `COALESCE_MS` the same floods measured **110 and 125 frames a second** at
unchanged throughput — an 80–120× cut in messages for 8ms of latency.

The window is **leading-edge**: the first chunk after a quiet period goes out immediately, so an echoed
keystroke is never delayed and only a program already flooding pays anything. Batching from the first
byte would tax exactly the interactive case this exists to protect.

`Session.flush()` writes the screen *and* sends to clients in one step, and that pairing is load-bearing.
Feeding `@xterm/headless` on arrival instead would put the same bytes in both a joining client's snapshot
and the queue behind it, and it would render them twice. For the same reason `attach()` flushes before
adding the client — everything produced before that client existed belongs in its snapshot — and
`resize()` flushes before reshaping, because output drawn for the old grid has to land while the screen
is still that shape. `kill()` drops the timer; the exit path flushes first, so a program's last words are
not raced off the wire.

This is also the answer to "would a native Android client be faster": the cost was never rendering, it
was fifteen thousand messages a second, and no renderer makes those cheap. Fixing it once in the daemon
fixes it for every client there will ever be.

**Frames above 1KB are compressed; smaller ones are not.** `perMessageDeflate` with `threshold: 1024`.
Measured on the same flood: 1,966KB in 455 coalesced frames became 404KB with per-frame contexts (21%)
and 301KB with context takeover (15%), for 32ms of CPU across four seconds. On a LAN that buys nothing —
the bytes were never the problem, the frame count was — but this project exists to be reached over an SSH
tunnel or a mobile connection, where it is the difference between a screenful arriving now and
eventually. The threshold is what keeps it honest: an echoed keystroke is a few bytes, and compressing it
would add a deflate round-trip to the one path where latency is felt directly.

**`attachClient` registers its `message` handler synchronously, before awaiting the snapshot.** `ws`
drops messages that arrive with no listener attached, so a client typing the instant its socket opens
would lose those keystrokes — which is precisely what a reconnecting phone does. For the same reason the
client is attached to the session and the snapshot requested in one synchronous step, with live output
queued until the snapshot has been sent. Reordering any of this reintroduces silent input loss that
surfaces only as flaky tests.

**The session decides its own size; clients only report their geometry.** The default policy is
`latest` — tmux's `window-size latest`. Attaching, typing and reporting a window size all count as
using the session, and it wears the shape of whoever did that last: pick up the phone and it becomes
phone-shaped, type on the desktop and it comes back. `smallest` (the old `--follow`) is tmux's
shrink-to-fit-everyone, and `pinned` keeps one geometry whoever attaches.

The split matters. Clients send `resize` meaning "this is the grid I want when I am the one being
used"; `Session.#applySize()` decides what to do with it. The earlier design put half the policy in
`attach.js` and half in `web/app.js`, and two clients each claiming the session when alone would take
turns reshaping the PTY forever.

**A client must report its geometry only when its own window changes — never when the session
changes.** `reportGrid()` is called from `applyViewport()` and `setMode()`, deliberately *not* from
`layout()`. Layout runs on every `resized` frame, so reporting from there makes any reshape provoke
the client into demanding its own shape back, and two clients ping-pong the PTY between them. Fit
mode also picks its font by iterating to within a couple of percent, so the grid it derives wobbles a
row or two between repaints — hence the tolerance before re-reporting.

**Naming a geometry pins the session.** `code-mirror resize`, the web `size` button and the `setsize`
frame all switch the policy to `pinned`, because holding a size someone typed and following whoever
types are contradictory instructions. tmux's `resize-window` does the same thing to `window-size`.
A read-only client never reshapes anything under any policy, and neither does one that reported no
geometry (`attach --keep-size`).

**A client must render every row the session has. Never fewer.** An agent finishes each frame by moving
the cursor back into its input box at an absolute row — `ESC[38;9H` for a 40-row session. A client with
32 rows does not have row 38, so the move is clamped to the bottom and the caret sits on the hint line
*below* the box: you type in one place and watch the cursor blink in another. `test/geometry.test.js`
pins this down, including the broken case, so the mistake cannot be made twice.

This reverses an earlier invariant, which held that rendering fewer rows was how scrollback got filled.
It is not. Measured on the same synthetic agent frame, a 40-row terminal and a 32-row one both ended
with `baseY` at 0 — a frame drawn with absolute positioning and `ESC[K` never pushes anything past the
top, whatever height it is drawn into. The shorter client bought no history at all and cost the cursor.
(The original measurement replayed a stream *captured at 136 rows* into a 12-row terminal, which does
scroll — but a live agent redraws for the size the PTY reports, so that case never happens.)

So `layout()` calls `term.resize(session.cols, session.rows)` in both modes, and `attach` reports its
window exactly. Every client is the size of the session; the session is the size of a screen.

**`scrollHistory()` moves whichever place holds the history.** There are two and, for any given program,
only one has anything in it: a shell pushes output into xterm's scrollback (`baseY > 0`), an agent keeps
it in the off-screen part of the grid (`stage.scrollHeight > clientHeight`). Drag, wheel and the `⇞`/`⇟`
buttons all go through that one function — they used to disagree, with the gesture handlers driving
`term.scrollLines()` alone and doing nothing at all in an agent session. The stage keeps
`touch-action: pan-x` so horizontal panning stays native while the vertical gesture reaches us.

**The daemon listens on every interface and has no authentication.** `DEFAULT_BIND` is `0.0.0.0`, and
no token is generated. This is a decision, not an oversight, and it is not the safe default: anything
that can reach the port gets a shell on this machine.

It is bound this way because every device this project exists for — a phone, a tablet, a laptop across
the room — arrives over the network, and requiring a flag to make the product work is a bad trade.
The access control that matters is the one in *front* of the port: a router that does not forward it, a
KeenDNS or Tailscale hostname with its own login, a VPN. `--host 127.0.0.1` restricts it to this
machine and `--token` adds a shared secret, for anyone who would rather not rely on that.

`DEFAULT_HOST` (`127.0.0.1`) is separate and means something else: where *clients* look. A bind address
is a set of interfaces, and `0.0.0.0` is not somewhere anything can connect to — `endpoint()` maps it
back to loopback for that reason.

Do not reintroduce login screens or auth prompts. A token, when one is set, travels as a query
parameter and is remembered in `localStorage`, because an installed PWA launches at `start_url` with no
query string and would otherwise 401 forever; a 401 clears it and says so.

The app shell (`/`, `/app.js`, `/sw.js`, the manifest, the icon, `/vendor/*`) answers before the auth
check. A manifest fetch carries no token, and a page that will not load cannot ask for one; everything
that touches a session — `/api/*` and `/attach` — is behind it.

**A reverse proxy in front of this must forward WebSocket upgrades.** Binary frames are the whole fast
path, and the client derives `wss:` from `location.protocol`, so an HTTPS proxy needs no client change —
but a proxy that only forwards plain HTTP leaves the page loading forever with no error worth reading.

**A client must never report a grid measured from a zero-sized viewport.** A minimised window, a
backgrounded tab and a hidden stage all measure zero, which rounds to the 40×10 minimum — and under
`latest` that client is still the one that spoke most recently, so it would collapse the session for
everyone else attached to it. `viewportGrid()` returns null instead, and `reportGrid()` says nothing.

**Semantic events must never be scraped from the ANSI stream.** They come from Claude Code's JSONL
transcript and from hooks. Parsing the TUI's rendered output is brittle by construction — the layout
changes between releases, the transcript's shape does not.

**A hook can give a session a feed it could never have discovered** (`Session#adoptTranscript`). The
common case is `psmux attach`: the session runs a multiplexer, so `matches(command)` says no and there
is no adapter — but the agent inside that pane still fires hooks, and a hook payload carries
`transcript_path`. One arrives, the session starts tailing that file, and from then on it has the whole
event feed rather than the two states a hook can express.

Discovery could not have found it, and that is deliberate rather than a gap: discovery matches on birth
time so a session the user started themselves is never mistaken for this one's, and an agent that was
already running fails exactly that test. Being told the path sidesteps the question. This is also why
the hook endpoint matches on `cwd` — the hook comes from the agent, with no reference to the process
tree, so being three layers inside a multiplexer changes nothing.

Because the adapter can appear after `hello`, `#publish` sends the current `adapter` alongside every
`event` frame. A client that decided there was nothing to observe would otherwise never find out that
there is.

`code-mirror hooks --install` merges the config into `~/.claude/settings.json`, keeping other hooks and
refusing to add its own twice. Printing was the only option for a long time on the theory that a tool
should not edit a config it does not own, but a feature that needs hand-edited JSON is a feature nobody
turns on — and without hooks none of the above happens.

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

**Whether an agent session has any terminal history is decided by Claude Code's `tui` setting, not by
anything here.**

`tui: fullscreen` draws to the **alternate screen**, which has no scrollback by construction. That is
the whole explanation for `historyLines` staying at 0, and it is not a statement about how Claude Code
paints. Measured on a headless terminal fed 200 lines: on the main screen `baseY` reached 177 and
`serialize()` produced 5892 bytes including the earliest line; with `ESC[?1049h` first, `baseY` was 0
and the snapshot was 708 bytes with no history in it. Replayed into a fresh terminal the way a joining
client does, the main-screen snapshot leaves the client at `baseY` 37 and able to scroll; the
alternate-screen one leaves it at 0. Nothing in between is broken — the pipeline carries whatever
history exists.

With `"tui": "default"` in `~/.claude/settings.json`, the conversation goes to the main screen, scrolls
off the top normally, and every part of this project handles it without special cases. This is also why
the same session scrolls back in psmux: those panes report `alternate_on 0`, and one had accumulated
1704 lines. psmux is doing nothing clever; it has an agent that is not on the alternate screen.

Note the earlier explanation in this file — "Claude Code redraws its whole frame, so nothing is pushed
past the top" — described the symptom. 13 frames of 24 rows did produce 315 line feeds and 310 `ESC[K`,
but a repainting program on the *main* screen still fills scrollback. The alternate screen is what
empties it. Believing the frame-repaint story is what produced the `HISTORY_FACTOR` detour below.

There was an attempt to fix this with geometry: `viewportGrid()` made the session `HISTORY_FACTOR`×
taller than the screen, so earlier output would stay inside the grid and could be scrolled to. It works
and it is not worth it, so **`HISTORY_FACTOR` now defaults to 1**. The agent pins its input box to the
bottom of the *session*, so any overshoot puts the prompt below the fold: the screen fills with
conversation and the thing you type into is somewhere further down. A quarter-screen of recoverable
history is a bad trade for not being able to see the prompt, and since the agent repaints every row it
owns, those rows cost bytes on every frame — felt exactly on the phone the history was for.

`?history=N` still asks for the taller grid. When one is in use `layout()` parks the stage at the bottom
whenever the grid changes, so the prompt is where it belongs and the extra rows are something to scroll
*up* into.

So two different things can hold history: xterm's scrollback (`baseY > 0`) for anything on the main
screen, and the off-screen part of the grid (`stage.scrollHeight > clientHeight`) when `?history=N`
asked for one. `scrollHistory()` moves whichever exists, and `noHistoryReason()` says *why* when
neither does — "no history yet" is a lie on the alternate screen, where waiting will never produce any.
The activity log is the actual record of the conversation, which is why `TEXT_LIMIT` keeps whole
prompts and replies.

`body.read #stage` is `overflow: auto` on both axes. It was `overflow-y: hidden` while `layout()`
rendered only the visible rows — that pairing is what produced the misplaced cursor described above, and
reintroducing either half brings it back.

**Following the cursor is a flag set in `scrollHistory()`, not a test for "is the view at the bottom".**
Those are the same question only when the cursor is at the bottom of the grid — true for an agent, whose
input box is pinned there, and false for a shell, whose prompt walks down the grid as output arrives.
With the old test, a session taller than the window meant pressing Enter moved the cursor out of sight
and nothing followed it: you press Enter several times before anything appears, and the top of the
terminal looks unreachable. `followingCursor` is maintained in the one place every deliberate scroll
passes through, so it is accurate when read. It must not be driven from the stage's `scroll` event: that
is delivered a frame late, and an agent repaint arriving in between drags the reader back down — exactly
the "I scrolled up and it jumped back" failure.

For the same reason a freshly rendered grid scrolls to the **cursor**, not to the bottom. Parking at the
bottom is right for an agent and wrong for a shell, which prints its banner and first prompt at the top:
you would open a shell and see a screen of blank rows.

**The reading font is the user's setting, and fit mode may never grow past it.** `readFont` is persisted
per device in `localStorage`, because eyesight, screen density and how far away a phone is held are not
measurable from here. It is not only cosmetic: `viewportGrid()` derives the grid from the cell size, so
a larger font asks the session for fewer columns — which is why changing it re-reports the grid.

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

**Session-nesting env markers are stripped before spawning** (`NESTING_MARKERS` in `src/session.js`).
Two families, same failure.

If the daemon was launched from inside a Claude Code session it inherits `CLAUDE_CODE_CHILD_SESSION`,
and the agent then disables transcript writing — silently starving the event layer, which reads the
JSONL transcript.

If it was launched from inside tmux or psmux it inherits `TMUX`, `TMUX_PANE`, `PSMUX_SESSION` and
`PSMUX_TARGET_SESSION` (measured inside a pane), and every session it spawns then believes it is running
inside that multiplexer: `psmux attach` refuses with "sessions should be nested with care, unset
PSMUX_SESSION to force", and the prefix key becomes ambiguous between two layers that are not actually
stacked. A code-mirror session is a peer of the multiplexer, not a pane inside it.

Real configuration (`ANTHROPIC_*`, model overrides, `PSMUX_NO_PASSTHROUGH`) is deliberately left alone —
only the "you are inside one of these" markers go.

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

## The Android client

`android/` is a second client, not a port of the first. It talks the same protocol — binary frames are
pty bytes, text frames are JSON control messages — and holds the same invariants: the emulator is built
at the *session's* grid so a snapshot is never replayed into the wrong width, `resize` reports and
`resized` decides, and closing the socket leaves the session rather than ending it. `android/README.md`
records the rest.

It exists for one reason, and it is not speed. Rendering was never the bottleneck — the daemon's
coalescing was, and that is fixed for every client at once. It exists because
`shouldEnforceCharBasedInput()` lets a native view present itself to the IME as a password field, which
every keyboard treats as "no composition, no suggestions". The web client can only *ask* for that, and
Gboard honours the request halfway: keystrokes sit in the suggestion bar until a space, which is the
"I type and nothing appears, then it all appears" report.

The terminal itself is Termux's `terminal-emulator` and `terminal-view`, vendored (Apache 2.0 — the
Termux *app* is GPLv3, but those two libraries descend from jackpal's Terminal Emulator for Android).
Only `TerminalSession` was rewritten, to put a WebSocket where the pty was; `terminal-view` is
untouched apart from two marked fixes. **Do not write a terminal emulator here.**

**Termux's emulator did not implement `?1003h`, and that is why scrolling inside an agent worked in the
browser and not on Android.** The DECSET handler recognised 1003 and then mapped it to no internal bit,
so `isMouseTrackingActive()` stayed false and the wheel was never reported. psmux asks for exactly
`?1003h` — measured — and xterm.js implements it, so the same session scrolled in one client and did
nothing in the other.

Diagnosed by instrumenting `doScroll`, which prints `tracking`, `sgr`, `altBuffer`, `topRow` and
`transcript` on every gesture. The first reading — `tracking=false sgr=false transcript=4` — ruled out
the SGR theory outright: nothing was asking for the mouse, and there was no scrollback of ours to move
either, because an agent repaints its frame rather than printing. The second, after forcing the mode —
`sgr=true tracking=false` — proved the write itself worked and only 1003 was being dropped. **Keep that
instrumentation.** Three different mechanisms produce an identical "nothing happens", and they are not
distinguishable by looking.

1003 is mapped onto button-event tracking rather than given a bit of its own: the difference is motion
reports with no button held, and every gesture in this app arrives as a wheel or a tap.

`forceMouse` (⋯ → scrolling) remains for a TUI whose own request never arrived, the same one-shot case
as the web client's `scrollToApp`. It is not the fix for psmux and should not be needed there.

**Chrome and terminal are themed separately, and the terminal defaults to dark.** Both clients do this.
Every TUI worth mirroring — Claude Code, psmux, anything with a status line — is written for a dark
terminal: dim greys for secondary text, bright primaries for emphasis. On white the greys vanish and
the brights glare, so a light *page* with a dark terminal is the useful combination and a light
terminal is something to opt into. Neither terminal background sits at the end of its range
(`#12181f`, `#fcfcfd`): colour 16 is `#000000` and colour 15 is `#ffffff`, and a menu's selected row
marked with either is invisible against a surface of the same value.

## Conventions

Runtime state (daemon host/port/pid) lives in `~/.code-mirror`, never in the repo — the daemon serves any
working directory, not just this one.

The web UI is dependency-free beyond xterm, which is served straight out of `node_modules` via the
`VENDOR` map in `src/server.js` rather than copied into `web/`.

xterm is on v6 with the **DOM renderer**, and no renderer addon. The API surface used here is unchanged
— `lib/` paths, `scrollLines`, `buffer.active.baseY`, `onCursorMove`, `allowProposedApi` — and the two
removed options (`windowsMode`, `fastScrollModifier`) were never set. The canvas addon is gone in v6;
WebGL is available and **must not be used here**:

**`@xterm/addon-webgl` blanks the screen for content written across a resize.** A client builds its
terminal at 80×24, learns the session's real grid from `hello`, and resizes. Under WebGL the rows
written before that resize are never repainted into the reallocated canvas, so a freshly started shell
shows nothing at all — its banner and prompt are in rows 0–1 — until enough new output arrives to draw
over them. That is the "I press Enter ten times and then it starts appearing" report. `refresh()`,
`clearTextureAtlas()` and a resize round-trip all failed to bring those rows back; the DOM renderer
renders them immediately.

WebGL was added on a **bad measurement** and is recorded here so it is not attempted again. The claim
was that v6's DOM renderer no longer follows `scrollLines()`. It does. The measurement read
`document.querySelectorAll('.xterm-rows > div')[0]` as "the top visible row", which v6 does not
guarantee — the row elements are reused and reordered. Checked against screenshots instead: at the
bottom the top row read `scrollback line 239`, and after `scrollLines(-40)` it read `scrollback line
199`. **Verify renderer behaviour with a screenshot, never with the row elements.**

`web/keys.js` is deliberately a separate UMD file so the key encoding can be unit-tested in Node rather
than eyeballed in a browser. It is where modifier chords are built: `Ctrl+Left` is `\x1b[1;5D`, a
different sequence from `\x1b[D`, not an escape-prefixed version of it. Multi-character input is passed
through untouched — a chunk longer than one character is a paste or an IME commit, and control-ing its
first byte would corrupt it.

The web UI has two view modes. `fit` scales the whole grid into the viewport by adjusting the **font
size**, not by CSS-scaling — scaling up a canvas-rendered terminal blurs it, and the viewport is usually
larger than the session on desktop. `read` keeps a legible font and lets `#stage` scroll natively.

**Fit mode may shrink the font, never grow it past `REFERENCE_FONT`.** Fit means "show the whole grid",
and the loop used to pursue "fill the whole window" as well — the same thing only when the grid's aspect
ratio matches the window's. When it does not, the slack axis drives the font up: a 40×12 session in a
644×1015 stage reached 27.7px, measured, and a narrower window pushed it to the old 40px ceiling, where
the loop stops with the grid *wider* than the stage and the text is both enormous and cut off. That is
the whole explanation for "the text suddenly got huge" — a session sized by a phone, viewed on a
desktop. A small session now renders small and legible in the middle of the window, which is what fitting
it means.

**Phones default to `read`, and panning is native scrolling, not a transform.** Fitting a wide session
into a portrait screen produces a letterboxed strip of unreadable text with nothing to scroll — the grid
is entirely visible, just too small to use. Hand-rolled drag-panning was removed because it fought the
browser for the gesture and lost momentum, bounce and two-axis panning; `overflow: auto` on the stage
gives all three for free, and xterm's own viewport keeps handling scrollback underneath it.

**`setsize` reshapes the session and pins it; `resize` only reports a client's geometry.** The `size`
button is the honest answer to "it does not fill my phone" — it makes the PTY the size of the phone.
`refusalFor()` blocks read-only clients from it, and the UI waits for the server's `resized` frame
before reporting success, so an older daemon or a refusal cannot be announced as a resize.

**Tap-to-move is off by default.** It works by sending arrow keys, and in an agent TUI the arrows are
usually driving something — a slash-command menu, prompt history, the mode picker. A stray tap then
moves the selection rather than the cursor, which reads as the session ignoring what you type.

The key bar is a single scrollable row ordered by how often an agent session needs each key, not
alphabetically or by keyboard layout. `⌨` exists because tap-to-move suppresses xterm's mousedown, and
raising the soft keyboard otherwise depends on that handler.

**Occasional controls live behind `⋯`, not in the header.** A header of nine buttons is a control
panel; the four that get used constantly stay out and the rest — size policy, tap-to-move, redraw,
notifications, lock, terminate — sit in a drawer with the session's actual facts (where it runs, what
it runs, how big it is, who else is watching). Terminating arms in place rather than calling
`confirm()`: a native confirm blocks the page, and one mis-tap on a phone would end a session that has
been running for hours.

**The web UI can start a session, and the daemon tells it where and what.** `GET /api/defaults` returns
its own cwd, the directories sessions already run in, and the runners installed here — the agent plus
whichever shells actually resolve on PATH. A browser has no idea what this machine's paths are called,
and typing a Windows path on a phone keyboard is the difference between a feature and a thing nobody
uses. Until this existed the phone could answer a prompt but never begin anything.

Only runners that exist are listed — an option that errors is worse than an option that was never
offered — and the list is a **menu, not an inventory of the machine**. It is the agent, PowerShell and
psmux. `cmd.exe` and Git Bash were there and were dropped: every entry costs a tap to read past on a
phone, and neither is what anyone starts a mirrored session with. `pwsh.exe` and `powershell.exe` share
one button because they are the same answer to "give me a shell". The command field still takes anything,
typed, which is what keeps the menu from being a restriction.

**psmux sessions are offered as attach targets, read from `psmux ls` on every dialog open.** A detached
multiplexer session is the case this project is most for — it was left running on purpose — and the only
way back into one from a phone was otherwise to type `psmux attach -t work`, flag and name both. The
list is never cached: a stale one offers an attach to a session that has since been killed, which fails
at spawn naming a multiplexer the phone never saw. `ls` exiting non-zero means no psmux server is
running, which is "none" and not an error — reporting it as one would put a red line in the dialog on
most days.

Sessions already `(attached)` are marked rather than hidden, because psmux shrinks a session to its
smallest client: joining one a desktop is watching reshapes the desktop's view too. Doing that
deliberately is a normal thing to want; doing it without being told is not. This works at all only
because `NESTING_MARKERS` strips `PSMUX_SESSION` — otherwise `psmux attach` refuses with "sessions
should be nested with care".

**Killing a `psmux attach` session ends the client, not the multiplexer session.** Measured: with a
mirror session running `psmux attach -t zz-shelltest2`, `Session.kill()` left the psmux session in `ls`
and cleared its `(attached)` flag — no ghost client, no lost session. This is the whole reason attaching
from a phone is safe to offer, and it is why the terminate button relabels itself to **"detach from
psmux"** for those sessions (`isAttachSession()` in `web/app.js`). The DELETE is unchanged; only the
word is. Calling it "terminate" describes what happens to the mirror and implies the opposite of what
happens to the session behind it, and a button nobody dares press is a button that is not there.

The command field renders argv *quoted* (`renderCommand()`). Almost every interesting path on Windows
is under "Program Files", so an unquoted one splits into a command called `C:\Program` with three
arguments, and fails at spawn naming a file nobody asked for.

**`code-mirror start` brings the daemon up without creating a session.** `new` has always started one on
demand, which made the web UI reachable only *after* deciding what to run — and the web UI is where that
gets decided. A daemon with nothing running is now a normal way to arrive, so the page shows an empty
state offering to start something rather than a status line saying there is nothing to see.

**The service worker is registered on load, not only when notifications are enabled.** It is what makes
the page installable at all, and its network-first shell cache is what makes the installed app open and
say "daemon unreachable" when the laptop is asleep, instead of showing the browser's error page — which
reads as the app itself being broken. It must never cache `/api` or `/attach`: a stale session list is
worse than none, and the whole point of the page is that what it shows is live.

**Layout is driven by `visualViewport`, not by document flow.** The on-screen keyboard does not resize
the window, it shrinks the visual viewport, so the body is `position: fixed` and its height comes from
`visualViewport.height` with a `translateY` for `offsetTop`. Reverting to normal flow puts the terminal
and the key bar underneath the keyboard.

**Predictive typing is switched off on xterm's helper textarea** (`disablePrediction()`). A phone
keyboard holds keystrokes in its own composition buffer and commits them only on a space, so the
terminal receives nothing until then — the letters sit in the suggestion bar while xterm paints an
in-progress composition over whatever is below the cursor. `inputmode=url` is the attribute Gboard
actually respects.

**But the attributes are a request, and Gboard honours them halfway**, which is why
`interceptComposition()` exists. It stops predicting and still opens a composition for each new word;
xterm holds composing text until `compositionend`, so the first letter after every space arrives late or
not at all. Typed into a terminal, "web de bazen ilk harfler" came out as "eb e azen lk arfler" — every
word, its first character.

So the composition events are taken **in the capture phase** and `stopImmediatePropagation()` keeps
xterm's own handlers from ever seeing them. That is the part this file used to warn against: listening
alongside xterm sends every character twice. Taking the events away from it entirely is what makes it
safe — exactly one path sends. Only the *new* part of each composing update goes out, because a keyboard
re-sends the whole word on every keystroke ("y", "yo", "yor") and committing each verbatim types
"yyoyor". The textarea is cleared on `compositionend` or its contents become the next composition's
starting point and the delta arithmetic drifts.

The native Android client has none of this: `shouldEnforceCharBasedInput()` presents the view to the IME
as a password field, and no keyboard composes into one. Web can only ask.

**ConPTY forwards the mouse *tracking* mode and drops the *encoding* one, so the client must set SGR
itself** (`ensureSgr()`). Measured against psmux, which asks for `?1003h` and `?1006h`: the snapshot a
joining client receives contains `?1003h` and no `?1006h` anywhere — and not because `SerializeAddon`
omits it, which was checked separately and it does not. Those bytes never reach the daemon at all.

The consequence is silent and total. The client inherits "report the mouse" without "report it as SGR",
so it answers in the legacy X10 encoding while the application waits for SGR, and scrolling a TUI does
nothing whatsoever. That is the whole reason a direct SSH client scrolls a tmux pane and this did not:
SSH carries the byte stream, this carries a reconstructed screen.

Setting SGR unasked is safe here rather than a guess: X10 cannot encode a column past 223, and these
sessions are routinely wider, so it is not an encoding anything here could be relying on. There is no
mode-change event, so `ensureSgr()` runs on the same tick as the scroll pad and writes only on the
transition — writing it every tick is a repaint a second for something that has not changed.

**`appWantsMouse()` asks the terminal, not the toggle.** A program that is tracking the mouse has
already been handed the gesture by xterm, so moving the view as well counts it twice. `scrollToApp` is a
separate, narrower thing: it forces tracking on for a program whose own request never arrived — a
one-shot TUI whose `?1000h` ConPTY normalised away, unlike psmux which re-emits on every attach. It
stays a toggle for the same reason tap-to-move does: a program that does not want mouse reports gets
`ESC[<64;8;4M` typed into it, which is worse than a scroll that does nothing.

`applyMouseMode()` must never downgrade — writing `?1002h` over a program's `?1003h` turns "any
movement" into "drag only". `sendWheel()` dispatches a real `WheelEvent` on xterm's element rather than
encoding here, because xterm knows which protocol is in force and this file would be guessing.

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
