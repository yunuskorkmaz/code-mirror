# code-mirror

Start a Claude Code session on your Windows machine, then watch and drive it from anywhere — a browser,
a phone, another terminal over SSH — without the session ever pausing.

The broker owns the terminal, so every client is a peer: what you type on your phone lands in the same
PTY as what you type at your desk. Answering a permission prompt from the couch works.

## Requirements

Windows, Node 20+, and Claude Code on `PATH`.

```powershell
npm install
```

## Use

```powershell
node bin/code-mirror.js new --name work      # starts a mirrored claude session in the current directory
node bin/code-mirror.js attach work          # mirror it into this terminal (Ctrl-\ detaches)
node bin/code-mirror.js web                  # print the browser URL
node bin/code-mirror.js ls                   # sessions, attached clients, sizes
node bin/code-mirror.js kill work
```

`new` starts the broker automatically if it is not already running. Sessions keep running with nobody
attached — closing the browser or losing your phone's connection changes nothing.

## Knowing whether it needs you

Every view carries an activity strip: what the agent is doing, which tool is running, and how long it
has been at it. This is read from Claude Code's own transcript, not scraped off the screen.

```powershell
node bin/code-mirror.js events work
```
```
state: working — Bash npm test

13:48:09  prompt      fix the failing test
13:48:12  tool-start  Read package.json
13:48:13  tool-done   ok
```

One thing the transcript cannot show is a permission prompt, because nothing is written until you answer
it. Installing two hooks closes that gap and turns "waiting for you" from a guess into an observation:

```powershell
node bin/code-mirror.js hooks     # prints the config; you decide whether to add it
```

Without the hooks everything still works — the strip just labels an inferred idle state as inferred
rather than claiming it as fact.

To have the broker come back after a reboot:

```powershell
node bin/code-mirror.js autostart            # registers a logon scheduled task
```

## Reaching it from another device

The broker listens on `127.0.0.1:4577` and has no authentication, because the intended path in is an
SSH tunnel — Windows OpenSSH is enough:

```bash
ssh -L 4577:localhost:4577 you@your-windows-box
```

Then open `http://localhost:4577` on the remote device, or run `code-mirror attach <name>` over the SSH
session itself.

If you would rather expose the port directly, bind wider and set a token:

```powershell
node bin/code-mirror.js daemon --host 0.0.0.0 --token "$(New-Guid)"
```

## The one constraint

A session must be **started through** code-mirror. A `claude` you launched yourself in another terminal
cannot be adopted — Windows offers no reliable way to attach to a ConPTY after the fact. That constraint
is what makes everything else work; see `docs/ARCHITECTURE.md`.

## Options worth knowing

| Flag | Effect |
| --- | --- |
| `--size 120x32` | pinned terminal geometry (default) |
| `--follow` | tmux-style: shrink to the smallest attached client |
| `--cwd <path>` | working directory for the agent |
| `-- <cmd> [args]` | mirror something other than `claude` |

By default a session keeps the size it was created with, and small screens scale the view to fit rather
than reflowing it — so a phone attaching does not rearrange the TUI on your desktop.

## Development

```powershell
npm test
```

Tests spawn real ConPTYs. See `CLAUDE.md` for the invariants worth preserving.
