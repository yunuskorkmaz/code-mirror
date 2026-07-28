'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

const POLL_MS = 400;
/** How long to keep looking for the transcript before giving up on this session. */
const DISCOVERY_TIMEOUT_MS = 60_000;
/**
 * The session records its start time before spawning, so its own transcript is
 * always created afterwards. This tolerance only absorbs timestamp granularity —
 * making it generous would let a pre-existing transcript qualify as ours.
 */
const BIRTHTIME_TOLERANCE_MS = 250;

/**
 * Claude Code writes its transcript to ~/.claude/projects/<encoded cwd>/<session>.jsonl.
 *
 * The encoding replaces every non-alphanumeric character with a dash — not just
 * path separators. `C:\Users\ada.lovelace\proj` becomes
 * `C--Users-ada-lovelace-proj`, so a dot in a username collapses too.
 */
function projectDir(cwd) {
  // Honour Claude Code's own override so a relocated config directory keeps
  // working (and so tests can point this at a temp tree).
  const base = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  return path.join(base, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
}

/**
 * Transcripts already claimed by a running feed. Two sessions in the same
 * directory must not latch onto the same file — and neither must latch onto the
 * transcript of a Claude Code session the user started themselves.
 */
const claimed = new Set();

const isClaude = (command) => /claude(\.exe)?$/i.test(command || '');

/** Collapse a tool's input into something a phone-sized status line can carry. */
function describeTool(name, input = {}) {
  switch (name) {
    case 'Bash':
    case 'PowerShell':
      return input.description || String(input.command || '').split('\n')[0].slice(0, 80);
    case 'Read':
    case 'Edit':
    case 'Write':
    case 'NotebookEdit':
      return input.file_path ? path.basename(input.file_path) : '';
    case 'Grep':
      return input.pattern ? `/${input.pattern}/` : '';
    case 'Glob':
      return input.pattern || '';
    case 'Task':
    case 'Agent':
      return input.description || '';
    case 'WebFetch':
    case 'WebSearch':
      return input.url || input.query || '';
    default:
      return '';
  }
}

/**
 * Map one transcript entry to a mirror event, or null when it carries nothing a
 * viewer would care about.
 *
 * Deriving events here — from structured JSON — rather than from the rendered
 * ANSI stream is the whole point: the TUI's layout changes between releases,
 * the transcript's shape does not.
 */
function mapEntry(entry) {
  const at = entry.timestamp ? Date.parse(entry.timestamp) : Date.now();
  const base = { at, uuid: entry.uuid };

  if (entry.type === 'user') {
    const content = entry.message?.content;
    if (typeof content === 'string') {
      if (entry.isMeta) return null;
      return { ...base, kind: 'prompt', text: content.slice(0, 400) };
    }
    if (Array.isArray(content)) {
      const result = content.find((c) => c.type === 'tool_result');
      if (result) {
        return {
          ...base,
          kind: entry.toolDenialKind ? 'tool-denied' : 'tool-done',
          toolUseId: result.tool_use_id,
          ok: !result.is_error && !entry.toolDenialKind,
          denial: entry.toolDenialKind || null,
        };
      }
    }
    return null;
  }

  if (entry.type === 'assistant') {
    const content = entry.message?.content;
    if (!Array.isArray(content)) return null;
    const use = content.find((c) => c.type === 'tool_use');
    if (use) {
      return {
        ...base,
        kind: 'tool-start',
        toolUseId: use.id,
        tool: use.name,
        detail: describeTool(use.name, use.input),
      };
    }
    const text = content.find((c) => c.type === 'text' && c.text?.trim());
    if (text) return { ...base, kind: 'message', text: text.text.trim().slice(0, 400) };
    return null;
  }

  return null;
}

/**
 * Tails the transcript belonging to one mirrored session and emits mapped
 * events. The file does not exist at spawn time and its name is the agent's own
 * session id, so it is discovered by looking for the newest transcript in the
 * project directory that appeared after we started the process.
 */
class ClaudeCodeFeed extends EventEmitter {
  constructor({ cwd, startedAt }) {
    super();
    this.dir = projectDir(cwd);
    this.startedAt = startedAt;
    this.file = null;
    this.offset = 0;
    this.remainder = '';
    this.stopped = false;
    this.timer = setInterval(() => this.#poll(), POLL_MS);
    // Polling beats fs.watch here: the directory may not exist yet, and watch
    // semantics on Windows differ enough to be worth avoiding.
    this.timer.unref?.();
  }

  #discover() {
    if (Date.now() - this.startedAt > DISCOVERY_TIMEOUT_MS) {
      // Say so rather than going quiet: a viewer should know the activity feed
      // is unavailable instead of reading "idle" as fact.
      this.emit('unavailable', `no transcript appeared in ${this.dir}`);
      this.stop();
      return;
    }
    let names;
    try { names = fs.readdirSync(this.dir); } catch { return; }

    let best = null;
    for (const name of names) {
      if (!name.endsWith('.jsonl')) continue;
      const full = path.join(this.dir, name);
      if (claimed.has(full)) continue;
      let stat;
      try { stat = fs.statSync(full); } catch { continue; }
      // Match on *creation* time, not modification: a long-running session the
      // user started themselves is written to constantly and would otherwise
      // always look like the freshest candidate.
      if (stat.birthtimeMs < this.startedAt - BIRTHTIME_TOLERANCE_MS) continue;
      // Among genuine candidates take the earliest — it is the one this spawn created.
      if (!best || stat.birthtimeMs < best.birthtimeMs) best = { full, birthtimeMs: stat.birthtimeMs };
    }
    if (!best) return;

    claimed.add(best.full);
    this.file = best.full;
    this.offset = 0;
    this.emit('transcript', this.file);
  }

  #poll() {
    if (this.stopped) return;
    if (!this.file) { this.#discover(); if (!this.file) return; }

    let stat;
    try { stat = fs.statSync(this.file); } catch { return; }
    if (stat.size === this.offset) return;
    // A rewritten (shorter) file means we latched onto the wrong one; restart.
    if (stat.size < this.offset) { this.offset = 0; this.remainder = ''; }

    let chunk;
    try {
      const fd = fs.openSync(this.file, 'r');
      const length = stat.size - this.offset;
      const buffer = Buffer.alloc(length);
      fs.readSync(fd, buffer, 0, length, this.offset);
      fs.closeSync(fd);
      chunk = buffer.toString('utf8');
    } catch { return; }
    this.offset = stat.size;

    const lines = (this.remainder + chunk).split('\n');
    // The final element is whatever follows the last newline: an incomplete
    // record if the agent is mid-write.
    this.remainder = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.trim()) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      const event = mapEntry(entry);
      if (event) this.emit('event', event);
    }
  }

  stop() {
    this.stopped = true;
    if (this.file) claimed.delete(this.file);
    clearInterval(this.timer);
  }
}

module.exports = {
  id: 'claude-code',
  matches: isClaude,
  createFeed: (opts) => new ClaudeCodeFeed(opts),
  projectDir,
  mapEntry,
  describeTool,
  ClaudeCodeFeed,
};
