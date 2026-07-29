'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { Terminal } = require('@xterm/headless');

/**
 * Why a client must render every row the session has.
 *
 * An agent draws its whole frame each time and finishes by moving the cursor
 * back into its input box with an absolute position. A client whose terminal is
 * shorter than the session does not have that row, so the move is clamped to the
 * bottom and the caret appears below the box the user is typing into.
 *
 * These are unit tests over a synthetic frame rather than a live agent: the
 * behaviour under test belongs to the terminal, and a real session cannot assert
 * on where its own cursor ended up.
 */

const COLS = 80;
const SESSION_ROWS = 40;
/** What the web client used to render: the visible rows, not the session's. */
const SHORTER_ROWS = 32;

const INPUT_ROW = SESSION_ROWS - 2;
const HINT_ROW = SESSION_ROWS;
const INPUT_TEXT = '> asdad';
const HINT_TEXT = 'auto mode on (shift+tab to cycle)';

/** A Claude-Code-shaped frame: conversation, input box at the bottom, hint under it. */
function agentFrame() {
  let out = '\x1b[H\x1b[2J';
  for (let row = 1; row <= SESSION_ROWS; row++) {
    out += `\x1b[${row};1H\x1b[K`;
    if (row === INPUT_ROW) out += INPUT_TEXT;
    else if (row === INPUT_ROW + 1) out += '-'.repeat(COLS - 1);
    else if (row === HINT_ROW) out += `  ${HINT_TEXT}`;
    else out += `line ${row}`;
  }
  // Back into the input box, where the user is typing.
  return `${out}\x1b[${INPUT_ROW};${INPUT_TEXT.length + 1}H`;
}

function render(rows) {
  const term = new Terminal({ cols: COLS, rows, scrollback: 2000, allowProposedApi: true });
  term.write(agentFrame());
  return new Promise((resolve) => term.write('', () => {
    const buffer = term.buffer.active;
    const atCursor = buffer.getLine(buffer.cursorY + buffer.baseY)?.translateToString(true) || '';
    const result = { atCursor, historyLines: buffer.baseY };
    term.dispose();
    resolve(result);
  }));
}

test('a client as tall as the session puts the cursor where the user is typing', async () => {
  const { atCursor } = await render(SESSION_ROWS);
  assert.match(atCursor, /^> asdad/, 'the cursor left the input line');
});

test('a shorter client misplaces the cursor below the input box', async () => {
  // Not a wish — a demonstration of why `layout()` renders `session.rows` and
  // why `attach` reports its window exactly. Repeat either mistake and this is
  // what the user sees: typing in one place, caret in another.
  const { atCursor } = await render(SHORTER_ROWS);
  assert.match(atCursor, new RegExp(HINT_TEXT.replace(/[()+]/g, '\\$&')),
    'the clamp this test exists to document has changed shape');
});

test('rendering fewer rows buys no scrollback from an agent frame', async () => {
  // The original justification for a shorter client was that repaints would
  // overflow into scrollback. They do not: a frame drawn with absolute
  // positioning and ESC[K never pushes anything past the top, so both terminals
  // accumulate nothing and the shorter one is pure cost.
  const tall = await render(SESSION_ROWS);
  const short = await render(SHORTER_ROWS);
  assert.strictEqual(tall.historyLines, 0);
  assert.strictEqual(short.historyLines, 0, 'a short client did accumulate history — re-read the geometry decision');
});

test('a shell scrolls content off whatever height the client renders', async () => {
  // The other half of the rule: history for a line-oriented program lands in
  // xterm's scrollback on its own, so nothing has to be given up to get it.
  const term = new Terminal({ cols: COLS, rows: SESSION_ROWS, scrollback: 2000, allowProposedApi: true });
  for (let i = 0; i < 120; i++) term.write(`line ${i}\r\n`);
  await new Promise((resolve) => term.write('', resolve));
  assert.ok(term.buffer.active.baseY > 0, 'a shell stopped accumulating scrollback');
  term.dispose();
});
