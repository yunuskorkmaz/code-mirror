'use strict';

const DEFAULT_LIMIT = 200;
/** Quiet for this long with nothing pending and the agent is very likely done. */
const IDLE_AFTER_MS = 20_000;

/**
 * Structured activity for one session, plus the derived "what is the agent
 * doing right now" state that the UI shows.
 *
 * Two feeds land here. The transcript feed is always available and describes
 * what *happened* — prompts, tool calls, results. Hooks are optional and
 * describe what the agent is *waiting for*, which the transcript cannot express:
 * a permission prompt leaves no record until it is answered. Every state
 * therefore carries the source it was derived from, so the UI never presents a
 * heuristic as a fact.
 */
class EventLog {
  constructor(limit = DEFAULT_LIMIT) {
    this.limit = limit;
    this.events = [];
    this.pending = null;
    this.lastPrompt = null;
    this.lastActivityAt = Date.now();
    this.hookState = null;
  }

  push(event) {
    this.events.push(event);
    if (this.events.length > this.limit) this.events.shift();
    this.lastActivityAt = event.at || Date.now();

    switch (event.kind) {
      case 'prompt':
        this.lastPrompt = event.text;
        this.pending = null;
        // A new prompt supersedes whatever the agent was previously waiting on.
        this.hookState = null;
        break;
      case 'tool-start':
        this.pending = { toolUseId: event.toolUseId, tool: event.tool, detail: event.detail, at: event.at };
        this.hookState = null;
        break;
      case 'tool-done':
      case 'tool-denied':
        if (!event.toolUseId || this.pending?.toolUseId === event.toolUseId) this.pending = null;
        this.hookState = null;
        break;
      case 'message':
        this.hookState = null;
        break;
      default:
        break;
    }
    return event;
  }

  /** Hooks are authoritative about waiting states; the transcript cannot see them. */
  applyHook(hook) {
    const at = hook.at || Date.now();
    this.lastActivityAt = at;
    if (hook.name === 'Stop' || hook.name === 'SubagentStop') this.hookState = { status: 'idle', at };
    else if (hook.name === 'Notification') this.hookState = { status: 'awaiting-input', at, message: hook.message || null };
    else return null;
    return this.push({ kind: 'hook', at, name: hook.name, message: hook.message || null });
  }

  state(now = Date.now()) {
    if (this.hookState) {
      return {
        status: this.hookState.status,
        source: 'hook',
        message: this.hookState.message || null,
        tool: null,
        detail: null,
        since: this.hookState.at,
      };
    }
    if (this.pending) {
      return {
        status: 'working',
        source: 'transcript',
        message: null,
        tool: this.pending.tool,
        detail: this.pending.detail || null,
        since: this.pending.at,
        // Long-running tools are normal, so this is reported rather than
        // interpreted — a viewer decides whether 90s of Bash is worth a look.
        elapsedMs: now - this.pending.at,
      };
    }
    const quiet = now - this.lastActivityAt;
    return {
      status: quiet > IDLE_AFTER_MS ? 'idle' : 'working',
      source: 'transcript',
      message: null,
      tool: null,
      detail: null,
      since: this.lastActivityAt,
      // Without hooks installed, "idle" is inferred from silence, not observed.
      inferred: true,
    };
  }

  recent(n = 50) {
    return this.events.slice(-n);
  }
}

module.exports = { EventLog, IDLE_AFTER_MS };
