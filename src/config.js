'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { timingSafeEqual } = require('crypto');

/** Runtime state lives outside the repo: the daemon serves any cwd, not just this one. */
const STATE_DIR = process.env.CODE_MIRROR_HOME || path.join(os.homedir(), '.code-mirror');
const DAEMON_FILE = path.join(STATE_DIR, 'daemon.json');

const DEFAULT_PORT = 4577;

/**
 * Where clients look for the daemon. Distinct from where the daemon *binds*:
 * a bind address is a set of interfaces to listen on, and `0.0.0.0` is not
 * somewhere anything can connect to.
 */
const DEFAULT_HOST = '127.0.0.1';

/**
 * Where the daemon listens by default: every interface.
 *
 * This is a deliberate choice and it is not the safe one. The daemon spawns
 * shells and has no authentication, so anything that can reach the port has this
 * machine. It is bound this way because the devices that need it — a phone, a
 * tablet, a laptop across the room — arrive over the network, and the access
 * control that matters is the one in front of it: a router that does not forward
 * the port, a KeenDNS or Tailscale hostname with its own login, a VPN.
 *
 * `--host 127.0.0.1` puts it back on loopback, and `--token` adds a shared
 * secret for anyone who would rather not rely on the network.
 */
const DEFAULT_BIND = '0.0.0.0';

function ensureStateDir() {
  fs.mkdirSync(STATE_DIR, { recursive: true });
}

function writeDaemonInfo(info) {
  ensureStateDir();
  fs.writeFileSync(DAEMON_FILE, JSON.stringify(info, null, 2), { mode: 0o600 });
}

function readDaemonInfo() {
  try {
    return JSON.parse(fs.readFileSync(DAEMON_FILE, 'utf8'));
  } catch {
    return null;
  }
}

function clearDaemonInfo() {
  try { fs.unlinkSync(DAEMON_FILE); } catch { /* already gone */ }
}

/** Where the CLI should look for the daemon; env wins so a tunnel can be pointed at. */
function endpoint() {
  const info = readDaemonInfo();
  let host = process.env.CODE_MIRROR_HOST || info?.host || DEFAULT_HOST;
  // A daemon bound to every interface records 0.0.0.0, which is a bind address
  // and not somewhere a client can connect to on Windows. Local commands should
  // go to loopback, which that bind necessarily covers.
  if (host === '0.0.0.0' || host === '::') host = DEFAULT_HOST;
  return { host, port: Number(process.env.CODE_MIRROR_PORT || info?.port || DEFAULT_PORT) };
}

/**
 * There is no authentication by default. The daemon listens on loopback and
 * remote devices arrive through an SSH tunnel, so reaching the port already
 * implies an account on the machine. A token only exists for the case where the
 * daemon is deliberately bound beyond loopback; local clients then pick it up
 * from daemon.json without the user ever handling it.
 */
function localToken() {
  return process.env.CODE_MIRROR_TOKEN || readDaemonInfo()?.token || null;
}

/** Constant-time compare so a configured token cannot be recovered by timing the 401s. */
function makeAuthorizer(token) {
  if (!token) return () => true;
  const expected = Buffer.from(token);
  return (candidate) => {
    const actual = Buffer.from(String(candidate || ''));
    if (expected.length !== actual.length) return false;
    return timingSafeEqual(expected, actual);
  };
}

module.exports = {
  STATE_DIR,
  DAEMON_FILE,
  DEFAULT_PORT,
  DEFAULT_HOST,
  DEFAULT_BIND,
  ensureStateDir,
  writeDaemonInfo,
  readDaemonInfo,
  clearDaemonInfo,
  endpoint,
  localToken,
  makeAuthorizer,
};
