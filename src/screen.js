'use strict';

const { Terminal } = require('@xterm/headless');
const { SerializeAddon } = require('@xterm/addon-serialize');

const SCROLLBACK_LINES = 2000;

/**
 * The authoritative screen for a session.
 *
 * Every byte the PTY produces is replayed into a headless xterm, so the daemon
 * always knows what the terminal *looks like* — not merely what bytes went past.
 * A client joining mid-render then gets one serialized blob that reconstructs
 * the exact screen, instead of a raw byte replay that would land it in the
 * middle of a half-drawn TUI frame.
 */
class Screen {
  constructor(cols, rows) {
    this.term = new Terminal({
      cols,
      rows,
      scrollback: SCROLLBACK_LINES,
      allowProposedApi: true,
    });
    this.serializer = new SerializeAddon();
    this.term.loadAddon(this.serializer);
  }

  write(data) {
    this.term.write(data);
  }

  resize(cols, rows) {
    this.term.resize(cols, rows);
  }

  /** How many lines have scrolled off the top — i.e. how much history exists. */
  get historyLines() {
    return this.term.buffer.active.baseY;
  }

  /**
   * xterm parses writes on an internal queue, so serializing synchronously can
   * catch a partially applied frame. A zero-length write is queued behind
   * everything already pending and its callback marks the parser as drained.
   */
  snapshot() {
    return new Promise((resolve) => {
      this.term.write('', () => resolve(this.serializer.serialize({ scrollback: SCROLLBACK_LINES })));
    });
  }

  dispose() {
    this.term.dispose();
  }
}

module.exports = { Screen, SCROLLBACK_LINES };
