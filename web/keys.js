'use strict';

/**
 * Turns a key plus modifier state into the bytes a terminal expects.
 *
 * A phone's soft keyboard has no Ctrl, Alt, Escape or arrows, so the on-screen
 * bar has to synthesise them — including combinations, which is where naive
 * implementations fall down: Ctrl+Left is not "the left-arrow sequence with
 * something prepended", it is a different sequence entirely.
 *
 * Lives in its own file so the encoding can be tested in Node instead of only
 * being eyeballed in a browser.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CodeMirrorKeys = api;
}(typeof self !== 'undefined' ? self : this, () => {
  /** CSI-final-letter keys: arrows plus Home/End. */
  const CURSOR = { up: 'A', down: 'B', right: 'C', left: 'D', end: 'F', home: 'H' };

  /** CSI-number-tilde keys. */
  const TILDE = { insert: 2, delete: 3, pageup: 5, pagedown: 6, f5: 15, f6: 17, f7: 18, f8: 19, f9: 20, f10: 21, f11: 23, f12: 24 };

  /** F1–F4 are SS3 sequences when unmodified and CSI when modified. */
  const SS3 = { f1: 'P', f2: 'Q', f3: 'R', f4: 'S' };

  /**
   * xterm's modifier encoding: a bitfield offset by one, so "no modifiers" is 1
   * and the parameter is omitted entirely.
   */
  function modifierParam(mods = {}) {
    return 1 + (mods.shift ? 1 : 0) + (mods.alt ? 2 : 0) + (mods.ctrl ? 4 : 0);
  }

  function encodeSpecial(name, mods = {}) {
    const key = String(name).toLowerCase();
    const m = modifierParam(mods);

    if (CURSOR[key]) return m === 1 ? `\x1b[${CURSOR[key]}` : `\x1b[1;${m}${CURSOR[key]}`;
    if (TILDE[key] !== undefined) return m === 1 ? `\x1b[${TILDE[key]}~` : `\x1b[${TILDE[key]};${m}~`;
    if (SS3[key]) return m === 1 ? `\x1bO${SS3[key]}` : `\x1b[1;${m}${SS3[key]}`;

    switch (key) {
      case 'escape': return '\x1b';
      // Shift+Tab has its own sequence rather than a modifier parameter.
      case 'tab': return mods.shift ? '\x1b[Z' : encodeChar('\t', { ...mods, shift: false });
      case 'enter': return encodeChar('\r', mods);
      // The newline-without-submitting chord: meta+Enter, which is what agent
      // TUIs accept when a phone cannot produce Shift+Enter.
      case 'newline': return '\x1b\r';
      case 'backspace': return mods.ctrl ? '\x17' : '\x7f';
      case 'space': return encodeChar(' ', mods);
      default: return '';
    }
  }

  /**
   * Apply modifiers to ordinary typed input. Only single characters are
   * transformed: a multi-character chunk is a paste or an IME commit, and
   * control-ing the first byte of one would corrupt it.
   */
  function encodeChar(text, mods = {}) {
    if (typeof text !== 'string' || text.length === 0) return '';
    if (!mods.ctrl && !mods.alt) return text;
    if (text.length !== 1) return text;

    let out = text;
    if (mods.ctrl) {
      const code = out.toUpperCase().charCodeAt(0);
      if (code >= 64 && code <= 95) out = String.fromCharCode(code - 64);
      else if (out === ' ') out = '\x00';
      else if (out === '?') out = '\x7f';
      // Anything else has no control form; pass it through unchanged rather
      // than inventing a byte.
    }
    if (mods.alt) out = `\x1b${out}`;
    return out;
  }

  /**
   * Arrow keys needed to walk the cursor from one cell to another.
   *
   * Terminals do not let a client place the cursor directly — the application
   * owns it. Tapping is therefore translated into the arrow presses a user
   * would otherwise make by hand, which is what makes "tap to move the cursor"
   * work in a line editor.
   */
  function cursorPath(from, to, { max = 400, allowVertical = true, maxVertical = 5 } = {}) {
    const rowDelta = allowVertical ? to.row - from.row : 0;
    // In a prompt that keeps history, an up-arrow past the top of the input is
    // not a cursor move — it recalls the previous command and discards the
    // draft. Refuse a tap far from the cursor rather than risk that.
    if (Math.abs(rowDelta) > maxVertical) return '';
    const colDelta = to.col - from.col;
    const steps = Math.abs(rowDelta) + Math.abs(colDelta);
    if (steps === 0 || steps > max) return '';

    // Vertical first: moving rows can change the column the terminal reports,
    // so the horizontal correction has to be applied afterwards.
    const vertical = encodeSpecial(rowDelta > 0 ? 'down' : 'up').repeat(Math.abs(rowDelta));
    const horizontal = encodeSpecial(colDelta > 0 ? 'right' : 'left').repeat(Math.abs(colDelta));
    return vertical + horizontal;
  }

  return { modifierParam, encodeSpecial, encodeChar, cursorPath, CURSOR, TILDE, SS3 };
}));
