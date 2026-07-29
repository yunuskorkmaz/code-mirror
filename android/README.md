# The Android client

A native terminal — a real VT emulator drawing to a Canvas, not a WebView.

## What it is made of

| Module | Origin |
|---|---|
| `terminal-emulator` | Termux, **Apache 2.0** — VT parser, screen buffer, scrollback. `JNI.java` and the NDK build dropped; `TerminalSession` rewritten. |
| `terminal-view` | Termux, **Apache 2.0**, unmodified — renderer, gestures, IME, text selection. |
| `app` | This project — daemon protocol, session picker, key bar. |

The Termux app itself is GPLv3, but these two libraries descend from jackpal's
Terminal Emulator for Android and carry Apache 2.0 (see `LICENSE.md` in each
module). That is what makes vendoring them possible.

Only one upstream file changed. `TerminalSession` normally forks a process and
owns the master side of a pty through JNI; here the pty belongs to a code-mirror
daemon on another machine and everything reaches it over a WebSocket. The
network sits behind a `Transport` interface, so the emulator module still knows
nothing about sockets or JSON — it is handed bytes and hands bytes back. The
class kept its name and package, which is why `terminal-view` needed no edits at
all.

## Why native, and why not sooner

Not for speed. Measured before any of this existed: ConPTY produced **9,050
chunks a second averaging 55 bytes** on a 100×30 session and **15,553 a second
averaging 38 bytes** on a phone-sized one, each sent as its own WebSocket frame.
Coalescing them in the daemon cut that to **110 and 125 frames a second** at
unchanged throughput. Rendering was never the bottleneck, and a native renderer
would not have found one.

It is for the keyboard. `shouldEnforceCharBasedInput()` makes the view present
itself to the IME as a password field, which is the one thing every keyboard
treats as "no composition, no suggestions, no learning". A phone keyboard
otherwise buffers keystrokes until a space — type "yor" into the browser client
and nothing arrives, then all of it at once. The web client's
`disablePrediction()` *asks* for this; here it is imposed, and Termux has been
proving the approach on real devices for years.

## Shape

Not the web client's, on purpose. The same things happen — attach, start,
resize, end — but a phone is not a page.

- **Two screens.** The session list is where the app opens and where it returns;
  the terminal is somewhere you go. Opening straight into a terminal gives no way
  to see what is running and leaves a dead one on screen when a session exits, so
  `onSessionFinished` goes home.
- **Sheets, not a drawer.** Servers, session settings, the font, starting a
  session, ending one — all bottom sheets. They open under the thumb, dismiss
  with a flick, and do not ask which edge to swipe from. `Sheet.java` is the
  whole mechanism: rows, chips, fields, one primary button.
- **Themes.** Light, dark, or the system's, in `Theme.java`. The terminal is
  themed with it — `TerminalColors.COLOR_SCHEME` gets a foreground and background
  matching the palette, because a dark terminal dropped into a light page reads
  as a hole in the page. Only those two: the sixteen indexed colours are what
  programs ask for by name, and overriding them would be deciding this app knows
  better than the program what red means.
- **Several servers.** A daemon serves one machine, and the same machine has more
  than one address — `127.0.0.1` over `adb reverse`, a LAN address over Wi-Fi.
  `Servers.java` keeps them; the old single-address setting migrates itself.
- **Key bar: two rows of eight**, JuiceSSH's shape. A scrolling strip hides its
  own ends. The arrows form a real cross — ↑ directly above ↓ — so the bar is
  something to reach for rather than read.

## Protocol

Same two frame kinds as the web client: **binary frames are raw pty bytes** in
both directions, **text frames are JSON control messages**.

- The first thing a joining client receives is a **snapshot** — one ANSI blob
  that reconstructs the exact screen, serialized from the daemon's own headless
  terminal. It arrives as ordinary binary data, so the emulator just replays it.
  Output that beats the first layout pass is held in `TerminalSession.mPending`,
  because the emulator does not exist until the view has measured itself.
- `resize` **reports** this client's geometry; it does not command. The daemon
  owns the size policy because it is mirroring one terminal to several clients.
- `resized` is the answer, and it wins over the view's own measurement
  (`applyRemoteSize`). Render every row the session has, never fewer: an agent
  ends each frame by moving the cursor to an absolute row, and an emulator
  shorter than the session clamps that move onto the wrong line.
- Closing the socket **leaves** the session; it does not end it. Terminating is
  `DELETE /api/sessions/<id>`.

## Building

No Android Studio:

```powershell
$env:JAVA_HOME  = 'C:\Program Files\Java\jdk-21'      # AGP rejects JDK 25
$env:ANDROID_HOME = "$env:LOCALAPPDATA\Android\Sdk"
& "$env:LOCALAPPDATA\Gradle\gradle-9.6.1\bin\gradle.bat" assembleDebug --no-daemon
```

`app/build/outputs/apk/debug/app-debug.apk`, ~6 MB.

Toolchain: JDK 21, AGP 9.3.1, Gradle 9.6.1, compileSdk 36, minSdk 26.
`sdkmanager` needs `SKIP_JDK_VERSION_CHECK=1` — it misreads JDK 21 as older than
17. `local.properties` names this machine's SDK path and is git-ignored.

## Installing

```powershell
adb pair <phone-ip>:<pairing-port>     # Developer options → Wireless debugging
adb connect <phone-ip>:<port>
adb install -r app\build\outputs\apk\debug\app-debug.apk
```

Or copy the APK to the phone and open it.

On first launch it asks for the daemon's address and an optional token, and
remembers both. There is deliberately no discovery: the daemon binds every
interface with no authentication, so a phone that connected to whatever answered
on the network would be a worse idea than typing an address once.

## Not done yet

- **Foreground service**, so the connection survives the screen going off.
- **FCM**, because web push needs a secure context and a bare LAN IP over http is
  not one. The daemon's push wiring stays; only the transport changes.
- **Starting a session** from the phone (`POST /api/sessions`, `/api/defaults`,
  the psmux attach list). The web client can; this cannot yet.
- The activity feed (`event` control frames) is received and ignored.
- Nothing here has run on a real phone yet.
