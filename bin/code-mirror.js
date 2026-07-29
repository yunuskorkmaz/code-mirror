#!/usr/bin/env node
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const config = require('../src/config');
const { attach } = require('../src/attach');

const TASK_NAME = 'code-mirror-daemon';

const USAGE = `code-mirror — mirror a live Claude Code session to other devices

  code-mirror start [--host H] [--port N] [--token T]   start the broker in the background
      Listens on every interface, so phones and reverse proxies (KeenDNS,
      Tailscale) reach it without further setup. There is no authentication:
      whatever sits in front of the port is what keeps other people out.
      --host 127.0.0.1 restricts it to this machine; --token adds a secret.
  code-mirror daemon [--host H] [--port N] [--token T]  run the broker in the foreground
  code-mirror new [opts] [-- <cmd> [args...]]           start a mirrored session
  code-mirror ls                                        list sessions
  code-mirror attach <id|name>                          mirror a session into this terminal
  code-mirror kill <id|name>                            terminate a session
  code-mirror web                                       print the browser URL
  code-mirror stop                                      stop the daemon and its sessions
  code-mirror autostart [--remove]                      start the daemon at Windows logon
  code-mirror resize <id|name> [<cols>x<rows>] [--policy p]  reshape a session, or change how it sizes itself
  code-mirror events <id|name>                          recent activity and current state
  code-mirror hooks [--install]                          print the Claude Code hook config, or merge it in

new options
  --name <s>        friendly handle (default: s-<id>)
  --cwd <path>      working directory (default: current directory)
  --size <CxR>      starting terminal size (default: 120x32)
  --policy <p>      latest (default) | smallest | pinned — see below
  --follow          old name for --policy smallest
  --pin             old behaviour: --policy pinned
  --attach          attach this terminal immediately after creating

size policies
  latest    the session takes the shape of whichever client is being used —
            attach on a phone and it becomes phone-shaped, type on the desktop
            and it comes back. This is tmux's "window-size latest".
  smallest  tmux's default: small enough for every attached client at once.
  pinned    one fixed geometry, whoever attaches. "code-mirror resize" and the
            web UI's "size" button both switch a session to this.

attach options
  --detach-key <k>  e.g. ctrl-] (default: ctrl-\\)
  --read-only       watch without being able to type
  --keep-size       report no geometry, so no policy ever follows this window

  An attached terminal reports its window exactly. Whether the session takes
  that shape is the session's decision, not this client's.

notifications
  code-mirror notify --test                             push a test notification to subscribers

environment
  CODE_MIRROR_HOME   state directory (default: ~/.code-mirror)
  CODE_MIRROR_HOST   daemon host for client commands
  CODE_MIRROR_PORT   daemon port for client commands
  CODE_MIRROR_CLAUDE explicit path to the claude executable
`;

/** Minimal parser: flags, --key value, and a `--` terminator for the child command. */
function parseArgs(argv) {
  const flags = {};
  const positionals = [];
  const passthrough = [];
  let afterDoubleDash = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (afterDoubleDash) { passthrough.push(arg); continue; }
    if (arg === '--') { afterDoubleDash = true; continue; }
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) flags[key] = true;
      else { flags[key] = next; i++; }
      continue;
    }
    positionals.push(arg);
  }
  return { flags, positionals, passthrough };
}

function die(message) {
  process.stderr.write(`code-mirror: ${message}\n`);
  process.exit(1);
}

/**
 * Locate the claude executable. The npm global shim on Windows is a .ps1, which
 * CreateProcess cannot run, so also probe the package's real .exe next to it.
 */
function resolveClaude() {
  if (process.env.CODE_MIRROR_CLAUDE) return { command: process.env.CODE_MIRROR_CLAUDE, args: [] };
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const nested = path.join('node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
  for (const dir of dirs) {
    for (const name of ['claude.exe', nested]) {
      const candidate = path.join(dir, name);
      if (fs.existsSync(candidate)) return { command: candidate, args: [] };
    }
  }
  for (const dir of dirs) {
    for (const name of ['claude.cmd', 'claude.bat']) {
      const candidate = path.join(dir, name);
      // CreateProcess cannot execute a batch file directly; route it through cmd.exe.
      if (fs.existsSync(candidate)) return { command: process.env.COMSPEC || 'cmd.exe', args: ['/c', candidate] };
    }
  }
  die('could not find the claude executable — set CODE_MIRROR_CLAUDE to its full path');
}

async function api(method, route, body) {
  const { host, port } = config.endpoint();
  const token = config.localToken();
  const res = await fetch(`http://${host}:${port}${route}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

async function daemonAlive() {
  try { await api('GET', '/api/health'); return true; } catch { return false; }
}

/**
 * Start the broker detached so the caller's terminal is not held hostage by it.
 * Returns whether it had to be started, so `start` can tell you which happened.
 */
async function ensureDaemon(flags = {}) {
  if (await daemonAlive()) return false;
  const args = [__filename, 'daemon'];
  // Passed through rather than dropped: starting on another port and then being
  // told the daemon is unreachable is a confusing way to learn the flag was
  // ignored.
  for (const key of ['host', 'port', 'token']) {
    if (typeof flags[key] === 'string') args.push(`--${key}`, flags[key]);
  }
  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 150));
    if (await daemonAlive()) return true;
  }
  die('daemon did not come up — run `code-mirror daemon` to see why');
  return false;
}

/**
 * Bring the broker up without creating a session.
 *
 * `new` has always started one on demand, which made the web UI something you
 * could only reach *after* deciding what to run — and the web UI is where you go
 * to decide that. Until this is a service, this is how it comes up.
 */
async function cmdStart(flags) {
  const started = await ensureDaemon(flags);
  process.stdout.write(started ? 'daemon started\n' : 'daemon already running\n');
  process.stdout.write('\n');
  cmdWeb();
  process.stdout.write('\nstop it with: code-mirror stop\n');
}

const SIZE_POLICIES = ['latest', 'smallest', 'pinned'];

/** `--policy`, with the two older spellings still understood. */
function sizePolicyFrom(flags) {
  if (typeof flags.policy === 'string') {
    if (!SIZE_POLICIES.includes(flags.policy)) die(`unknown --policy ${flags.policy} (${SIZE_POLICIES.join(', ')})`);
    return flags.policy;
  }
  if (flags.follow) return 'smallest';
  if (flags.pin) return 'pinned';
  return 'latest';
}

function parseSize(spec) {
  if (!spec || spec === true) return { cols: 120, rows: 32 };
  const m = /^(\d+)x(\d+)$/i.exec(String(spec));
  if (!m) die(`bad --size ${spec} (expected e.g. 120x32)`);
  return { cols: Number(m[1]), rows: Number(m[2]) };
}

function webUrl(host) {
  const endpoint = config.endpoint();
  const token = config.localToken();
  return `http://${host || endpoint.host}:${endpoint.port}/${token ? `?token=${token}` : ''}`;
}

/**
 * Print every address the UI is actually reachable on. "Which URL do I type on
 * my phone" is the first question a second device raises, and the answer is not
 * the loopback address the daemon reports.
 */
function cmdWeb() {
  const info = config.readDaemonInfo();
  const endpoint = config.endpoint();
  const bound = info?.host || config.DEFAULT_BIND;
  const loopback = isLoopback(bound);
  const everything = bound === '0.0.0.0' || bound === '::';

  if (loopback) {
    process.stdout.write(`this machine:  ${webUrl(bound)}\n`);
    process.stdout.write('\nOther devices cannot reach a loopback-only daemon.\n');
    // The real port, not the default one: a tunnel command that quietly points
    // somewhere else is worse than no tunnel command.
    process.stdout.write(`Tunnel to it:  ssh -L ${endpoint.port}:localhost:${endpoint.port} <user>@<this-host>\n`);
    process.stdout.write('or restart it bound to your LAN address (see `code-mirror daemon --host`).\n');
    return;
  }

  // Bound to one specific interface, loopback included, is not listening
  // anywhere else — do not offer 127.0.0.1 as if it worked.
  const addresses = everything
    ? ['127.0.0.1', ...Object.values(os.networkInterfaces()).flat()
      .filter((n) => n && n.family === 'IPv4' && !n.internal).map((n) => n.address)]
    : [bound];
  for (const address of addresses) process.stdout.write(`${webUrl(address)}\n`);
  if (!everything) {
    process.stdout.write(`\nBound to this address only — http://localhost:${endpoint.port} will not answer.\n`);
  }

  const token = config.localToken();
  process.stdout.write('\nBehind a reverse proxy (KeenDNS, Cloudflare, Tailscale), your hostname reaches the same');
  process.stdout.write(`\ndaemon: https://<your-host>/${token ? `?token=${token}` : ''}\n`);
  // Worth saying every time: it is the one proxy setting that fails silently.
  // The page loads from cache or plain HTTP and then simply never connects.
  process.stdout.write('The proxy must forward WebSocket upgrades, or the page loads and never connects.\n');
  if (!token) {
    process.stdout.write('\nThere is no token: anyone who can reach this port gets a shell on this machine.\n');
  }
}

const isLoopback = (host) => host === '127.0.0.1' || host === 'localhost' || host === '::1';

async function cmdDaemon(flags) {
  const { startServer } = require('../src/server');
  const host = flags.host || config.DEFAULT_BIND;
  const port = Number(flags.port || config.DEFAULT_PORT);
  // No token unless one is asked for. Reaching this port is the permission;
  // keeping the wrong people off it belongs to the router, the tunnel or the
  // VPN in front, not to a query parameter.
  const token = typeof flags.token === 'string' ? flags.token : null;

  const { registry } = await startServer({ host, port, defaultCommand: resolveClaude(), token });
  process.stdout.write(`code-mirror daemon on http://${host}:${port} (pid ${process.pid})\n`);
  if (!isLoopback(host) && !token) {
    process.stdout.write('listening on every interface with no token — anyone who can reach this port gets a shell\n');
  }

  const shutdown = () => {
    registry.killAll();
    config.clearDaemonInfo();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

async function cmdNew(flags, passthrough) {
  await ensureDaemon();
  const { cols, rows } = parseSize(flags.size);
  const body = {
    name: typeof flags.name === 'string' ? flags.name : undefined,
    cwd: typeof flags.cwd === 'string' ? path.resolve(flags.cwd) : process.cwd(),
    cols,
    rows,
    sizePolicy: sizePolicyFrom(flags),
  };
  if (passthrough.length) { body.command = passthrough[0]; body.args = passthrough.slice(1); }
  const { session } = await api('POST', '/api/sessions', body);
  process.stdout.write(`session ${session.name} (${session.id}) in ${session.cwd}\n`);
  if (flags.attach) { attach({ id: session.id, detachKey: flags['detach-key'] }); return; }
  process.stdout.write(`attach:  code-mirror attach ${session.name}\n`);
  process.stdout.write(`browser: ${webUrl()}\n`);
}

async function cmdLs() {
  const { sessions } = await api('GET', '/api/sessions');
  if (!sessions.length) { process.stdout.write('no sessions\n'); return; }
  const rows = sessions.map((s) => [
    s.id,
    s.name,
    s.exited ? `exited(${s.exited.exitCode})` : 'running',
    `${s.clients} client${s.clients === 1 ? '' : 's'}`,
    `${s.cols}x${s.rows} ${s.sizePolicy || 'pinned'}`,
    s.cwd,
  ]);
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
  for (const row of rows) {
    process.stdout.write(`${row.map((cell, i) => cell.padEnd(widths[i])).join('  ').trimEnd()}\n`);
  }
}

/**
 * Without this the "uninterrupted" promise breaks on the first reboot: the
 * daemon owns every PTY, so it has to come back on its own. This is the Windows
 * stand-in for tmux surviving a logout.
 */
function cmdAutostart(flags) {
  if (process.platform !== 'win32') die('autostart is Windows-only');
  if (flags.remove) {
    execFileSync('schtasks', ['/Delete', '/TN', TASK_NAME, '/F'], { stdio: 'inherit' });
    process.stdout.write('autostart removed\n');
    return;
  }
  const command = `"${process.execPath}" "${__filename}" daemon`;
  execFileSync('schtasks', ['/Create', '/TN', TASK_NAME, '/TR', command, '/SC', 'ONLOGON', '/RL', 'LIMITED', '/F'], { stdio: 'inherit' });
  process.stdout.write(`autostart installed as scheduled task "${TASK_NAME}"\n`);
  process.stdout.write('remove it with: code-mirror autostart --remove\n');
}

/**
 * Reshape a session from the command line, or change how it decides its own
 * shape. Naming a geometry pins it — following whoever types and holding a size
 * someone typed are contradictory instructions — so `--policy latest` is how a
 * session is handed back to its clients afterwards.
 */
async function cmdResize(name, spec, flags) {
  const explicitPolicy = typeof flags.policy === 'string' ? sizePolicyFrom(flags) : null;
  const body = explicitPolicy && !spec
    ? { sizePolicy: explicitPolicy }
    : {
      ...(explicitPolicy ? { sizePolicy: explicitPolicy } : {}),
      ...(spec
        ? parseSize(spec)
        // Match `attach`: exactly this window, so an agent's absolute cursor
        // moves land on rows this terminal actually has.
        : { cols: process.stdout.columns || 120, rows: Math.max(10, process.stdout.rows || 32) }),
    };
  const { session } = await api('POST', `/api/sessions/${encodeURIComponent(name)}/size`, body);
  process.stdout.write(`${session.name} is now ${session.cols}x${session.rows} (${session.sizePolicy})\n`);
}

async function cmdEvents(name) {
  const { events, state } = await api('GET', `/api/sessions/${encodeURIComponent(name)}/events`);
  const detail = [state.tool, state.detail].filter(Boolean).join(' ');
  const qualifier = state.source === 'hook' ? '' : state.inferred ? ' (inferred from silence)' : '';
  process.stdout.write(`state: ${state.status}${detail ? ` — ${detail}` : ''}${qualifier}\n`);
  if (state.message) process.stdout.write(`       ${state.message}\n`);
  process.stdout.write('\n');
  for (const e of events.slice(-25)) {
    const time = new Date(e.at).toTimeString().slice(0, 8);
    const summary = e.kind === 'tool-start' ? `${e.tool} ${e.detail || ''}`.trim()
      : e.kind === 'tool-done' ? (e.ok ? 'ok' : 'error')
        : e.kind === 'tool-denied' ? `denied (${e.denial})`
          : e.kind === 'hook' ? e.name
            : (e.text || '').replace(/\s+/g, ' ').slice(0, 90);
    process.stdout.write(`${time}  ${e.kind.padEnd(11)} ${summary}\n`);
  }
}

/**
 * Printed rather than installed: this edits the user's own Claude Code settings,
 * which is their call to make. Without it everything still works — the status
 * line just falls back to inferring idleness from silence.
 */
/**
 * The hook config, printed — or merged into the user's settings with `--install`.
 *
 * Hooks are the one thing the transcript cannot express: that the agent is
 * blocked waiting for a human. They are also the only way to observe an agent
 * this daemon did not spawn — one running inside a psmux session, say — because
 * the hook comes from the agent itself and is matched to a session by its cwd,
 * with no reference to the process tree.
 *
 * Printing was the only option for a long time, on the theory that a tool should
 * not edit a config file it does not own. But a feature that requires hand-
 * editing JSON is a feature most people never turn on, so `--install` merges
 * instead: existing hooks of other kinds are kept, and an entry pointing at this
 * daemon is not added twice.
 */
function cmdHooks(flags) {
  const { host, port } = config.endpoint();
  const command = `curl -s -m 2 -X POST http://${host}:${port}/api/hook -H "content-type: application/json" --data-binary @-`;
  const entry = { hooks: [{ type: 'command', command }] };
  const EVENTS = ['Notification', 'Stop'];

  if (!flags.install) {
    const printed = {};
    for (const event of EVENTS) printed[event] = [entry];
    process.stdout.write('Add to ~/.claude/settings.json so code-mirror can tell when the agent is waiting on you:\n\n');
    process.stdout.write(`${JSON.stringify({ hooks: printed }, null, 2)}\n\n`);
    process.stdout.write('Notification fires when Claude needs an answer; Stop fires when a turn finishes.\n');
    process.stdout.write('The hook payload is forwarded verbatim and matched to a session by its cwd.\n');
    process.stdout.write('Run `code-mirror hooks --install` to merge this into your settings.\n');
    return;
  }

  const dir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  const file = path.join(dir, 'settings.json');
  let settings = {};
  if (fs.existsSync(file)) {
    try {
      settings = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      // Overwriting a file that failed to parse would throw away settings the
      // user cannot get back. Refuse and say where to look.
      die(`could not parse ${file}: ${err.message}`);
    }
  }

  settings.hooks = settings.hooks || {};
  let added = 0;
  for (const event of EVENTS) {
    const list = Array.isArray(settings.hooks[event]) ? settings.hooks[event] : [];
    // Matched on the command string: re-running this after changing the port
    // adds the new one and leaves the stale entry, which is visible and
    // harmless, where silently rewriting someone else's hook would not be.
    const already = list.some((group) => (group?.hooks || []).some((h) => h?.command === command));
    if (already) continue;
    list.push(entry);
    settings.hooks[event] = list;
    added++;
  }

  if (!added) {
    process.stdout.write(`already installed in ${file}\n`);
    return;
  }
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(settings, null, 2)}\n`);
  process.stdout.write(`installed ${added} hook${added === 1 ? '' : 's'} in ${file}\n`);
  process.stdout.write('Claude Code picks these up on its next start.\n');
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const { flags, positionals, passthrough } = parseArgs(rest);

  switch (command) {
    case 'start': return cmdStart(flags);
    case 'daemon': return cmdDaemon(flags);
    case 'new': return cmdNew(flags, passthrough);
    case 'ls': return cmdLs();
    case 'attach': {
      if (!positionals[0]) die('attach needs a session id or name');
      if (!(await daemonAlive())) die('daemon is not running');
      const { sessions } = await api('GET', '/api/sessions');
      const target = sessions.find((s) => s.id === positionals[0] || s.name === positionals[0]);
      if (!target) die(`no such session: ${positionals[0]}`);
      return attach({
        id: target.id,
        detachKey: flags['detach-key'],
        readOnly: Boolean(flags['read-only']),
        keepSize: Boolean(flags['keep-size']),
      });
    }
    case 'kill': {
      if (!positionals[0]) die('kill needs a session id or name');
      await api('DELETE', `/api/sessions/${encodeURIComponent(positionals[0])}`);
      process.stdout.write(`killed ${positionals[0]}\n`);
      return;
    }
    case 'resize': {
      if (!positionals[0]) die('resize needs a session id or name');
      return cmdResize(positionals[0], positionals[1], flags);
    }
    case 'events': {
      if (!positionals[0]) die('events needs a session id or name');
      return cmdEvents(positionals[0]);
    }
    case 'hooks': return cmdHooks(flags);
    case 'notify': {
      if (!flags.test) die('notify currently only supports --test');
      const result = await api('POST', '/api/push/test');
      process.stdout.write(`sent to ${result.sent} device${result.sent === 1 ? '' : 's'}`);
      process.stdout.write(result.pruned ? `, pruned ${result.pruned} dead\n` : '\n');
      if (!result.sent) process.stdout.write('open the web UI and press "notify" on the device you want alerted\n');
      return;
    }
    case 'web': return cmdWeb();
    case 'autostart': return cmdAutostart(flags);
    case 'stop': {
      const info = config.readDaemonInfo();
      if (!info?.pid) die('daemon is not running');
      try { process.kill(info.pid); } catch { /* already dead */ }
      config.clearDaemonInfo();
      process.stdout.write('daemon stopped (sessions terminated)\n');
      return;
    }
    case undefined:
    case '-h':
    case '--help':
    case 'help': process.stdout.write(USAGE); return;
    default: die(`unknown command: ${command}\n\n${USAGE}`);
  }
}

main().catch((err) => die(err.message));
