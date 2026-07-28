---
name: run-mirror
description: Launch the code-mirror daemon and verify a mirrored session end-to-end on Windows. Use when asked to run, start, demo, or manually verify code-mirror, or to confirm that a change to the PTY/session/WebSocket layer actually works in the real app rather than only in tests.
---

# Running and verifying code-mirror

The daemon owns ConPTYs, so it must run as a real long-lived process — never inspect it by spawning a
one-off `node -e` that exits. node-pty keeps the event loop alive; a foreground daemon will not return.

## Start the daemon

Run it in the background so the session stays alive across tool calls:

```powershell
node bin/code-mirror.js daemon
```

Use the PowerShell tool with `run_in_background: true`. Read its output file to confirm
`code-mirror daemon on http://127.0.0.1:4577`.

If the port is already taken, a daemon is probably already up — check with
`node bin/code-mirror.js ls` before starting another. To clear a stale one:
`node bin/code-mirror.js stop`.

## Verify the mirror without a browser

The property worth checking is that two independent clients share one PTY, in both directions. Drive it
over the API rather than by eyeballing the web UI:

1. `node bin/code-mirror.js new --name smoke -- cmd.exe` — a shell echoes input back, which is enough
   to prove the round trip. Use `cmd.exe` rather than `claude` for smoke tests; a real agent session
   burns tokens and its TUI output is hard to assert on.
2. Open two WebSocket clients to `ws://127.0.0.1:4577/attach?id=<id>`, send a marker line on one, and
   assert the other receives it. `test/mirror.test.js` already does exactly this — prefer extending it
   over writing throwaway scripts.
3. `node bin/code-mirror.js ls` should show `2 clients`.
4. `node bin/code-mirror.js kill smoke` when done.

## Verify the browser view

Only when the change touches `web/`. Open `node bin/code-mirror.js web`'s URL with the
claude-in-chrome tools. Three things are worth confirming visually because they have no test coverage:
the terminal is scaled to fit rather than reflowed, the mobile key bar sends real escape sequences, and
the activity strip stays hidden for a session with no adapter. Do not leave a `claude` session running
in a tab.

**Never press "notify" on the user's behalf.** It requests a browser notification permission and
subscribes their device to push — a permission change that is theirs to make. To check the push wiring,
register the service worker directly instead, which needs no permission:

```js
const reg = await navigator.serviceWorker.register('/sw.js');
await navigator.serviceWorker.ready;
```

The rest of the push path is covered by `test/control.test.js` and by `GET /api/push/key`.

## Cleanup

`node bin/code-mirror.js stop` terminates the daemon and every session it owns. Always run it before
finishing — orphaned daemons hold port 4577 and confuse the next session.
