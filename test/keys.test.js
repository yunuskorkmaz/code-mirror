'use strict';

const test = require('node:test');
const assert = require('node:assert');

const keys = require('../web/keys');

test('unmodified special keys use their plain sequences', () => {
  assert.strictEqual(keys.encodeSpecial('up'), '\x1b[A');
  assert.strictEqual(keys.encodeSpecial('left'), '\x1b[D');
  assert.strictEqual(keys.encodeSpecial('home'), '\x1b[H');
  assert.strictEqual(keys.encodeSpecial('pageup'), '\x1b[5~');
  assert.strictEqual(keys.encodeSpecial('f1'), '\x1bOP');
  assert.strictEqual(keys.encodeSpecial('f5'), '\x1b[15~');
  assert.strictEqual(keys.encodeSpecial('escape'), '\x1b');
  assert.strictEqual(keys.encodeSpecial('tab'), '\t');
  assert.strictEqual(keys.encodeSpecial('backspace'), '\x7f');
});

test('modifiers change the sequence rather than prefixing it', () => {
  // The classic mistake is emitting ESC + the plain arrow sequence.
  assert.strictEqual(keys.encodeSpecial('left', { ctrl: true }), '\x1b[1;5D');
  assert.strictEqual(keys.encodeSpecial('right', { alt: true }), '\x1b[1;3C');
  assert.strictEqual(keys.encodeSpecial('up', { shift: true }), '\x1b[1;2A');
  assert.strictEqual(keys.encodeSpecial('down', { ctrl: true, shift: true }), '\x1b[1;6B');
  assert.strictEqual(keys.encodeSpecial('pagedown', { ctrl: true }), '\x1b[6;5~');
  assert.strictEqual(keys.encodeSpecial('f1', { ctrl: true }), '\x1b[1;5P');

  assert.strictEqual(keys.modifierParam({}), 1);
  assert.strictEqual(keys.modifierParam({ ctrl: true, alt: true, shift: true }), 8);
});

test('Shift+Tab and Ctrl+Backspace have their own sequences', () => {
  assert.strictEqual(keys.encodeSpecial('tab', { shift: true }), '\x1b[Z');
  assert.strictEqual(keys.encodeSpecial('backspace', { ctrl: true }), '\x17');
});

test('newline is meta+Enter, distinct from Enter', () => {
  assert.strictEqual(keys.encodeSpecial('enter'), '\r');
  assert.strictEqual(keys.encodeSpecial('newline'), '\x1b\r');
});

test('control and meta are applied to typed characters', () => {
  assert.strictEqual(keys.encodeChar('a', { ctrl: true }), '\x01');
  assert.strictEqual(keys.encodeChar('C', { ctrl: true }), '\x03');
  assert.strictEqual(keys.encodeChar(' ', { ctrl: true }), '\x00');
  assert.strictEqual(keys.encodeChar('a', { alt: true }), '\x1ba');
  assert.strictEqual(keys.encodeChar('a', {}), 'a');

  // A character with no control form passes through instead of being mangled.
  assert.strictEqual(keys.encodeChar('ş', { ctrl: true }), 'ş');

  // Pasted text and IME commits arrive as multi-character chunks and must not
  // be reinterpreted as a chord.
  assert.strictEqual(keys.encodeChar('hello', { ctrl: true }), 'hello');
});

test('tapping is translated into the arrow presses a user would make', () => {
  const from = { row: 5, col: 10 };
  assert.strictEqual(keys.cursorPath(from, { row: 5, col: 13 }), '\x1b[C'.repeat(3));
  assert.strictEqual(keys.cursorPath(from, { row: 5, col: 8 }), '\x1b[D'.repeat(2));
  assert.strictEqual(keys.cursorPath(from, from), '');

  // Vertical first, then horizontal: changing row can move the reported column.
  assert.strictEqual(keys.cursorPath(from, { row: 7, col: 11 }), `${'\x1b[B'.repeat(2)}\x1b[C`);

  // Vertical movement is suppressible, because in a prompt that keeps history
  // an up-arrow is not a cursor move.
  assert.strictEqual(keys.cursorPath(from, { row: 2, col: 10 }, { allowVertical: false }), '');

  // A tap far above the cursor would send a run of up-arrows, which in a prompt
  // with history recalls the previous command and discards the draft. Refused.
  assert.strictEqual(keys.cursorPath(from, { row: 25, col: 10 }), '');
  assert.strictEqual(keys.cursorPath({ row: 20, col: 0 }, { row: 3, col: 0 }), '');

  // A wild tap must not fire hundreds of keypresses at the agent.
  assert.strictEqual(keys.cursorPath({ row: 0, col: 0 }, { row: 2, col: 900 }), '');
});
