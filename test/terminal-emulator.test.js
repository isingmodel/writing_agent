import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import xterm from '@xterm/headless';
import { Terminal } from '../lib/terminal.js';

// Read native logical lines. Empty cells from wrapping a wide glyph are
// different from actual spaces in the manuscript.
function screenLines(buffer) {
  const lines = [];
  for (let i = 0; i < buffer.length; i++) {
    const row = buffer.getLine(i);
    let text = '';
    for (let col = 0; col < row.length; col++) text += row.getCell(col).getChars();
    if (row.isWrapped && lines.length) lines[lines.length - 1] += text;
    else lines.push(text);
  }
  return lines;
}

test('native inline reflow keeps shell history, a streamed manuscript and the editing caret', async t => {
  const oldTerm = process.env.TERM, oldTmux = process.env.TMUX;
  process.env.TERM = 'xterm-256color';
  delete process.env.TMUX;
  const em = new xterm.Terminal({ cols: 107, rows: 25, allowProposedApi: true });
  const settle = () => new Promise(resolve => em.write('', resolve));
  const input = new PassThrough(), output = new PassThrough();
  input.isTTY = output.isTTY = true;
  Object.assign(output, { columns: em.cols, rows: em.rows });
  output.on('data', data => em.write(data));
  em.write('셸에서 먼저 출력한 줄\r\n');
  const tty = new Terminal(() => false, input, output);
  t.after(async () => {
    tty.rl.close();
    await settle();
    em.dispose();
    if (oldTerm === undefined) delete process.env.TERM; else process.env.TERM = oldTerm;
    if (oldTmux !== undefined) process.env.TMUX = oldTmux;
  });
  tty.active = () => {};
  tty.footer = () => '작업 중입니다 · model medium · 개발 폴더 상태';
  tty.replaceDraft('현재 입력');
  const records = Array.from({ length: 12 }, (_, i) => `기록-${i + 1} 긴 문단과  겹공백을 보존하는지 살펴봅니다. 완료.`);
  tty.surface.delta(records.join('\n') + '\n', 'answer');
  tty.surface.flush();
  const source = '그 복잡성이 *필요한지 판별하는 실험*을 설계했다는 데 있습니다.  새 내용을 많이 추가하기보다 그 판단이 첫 두 쪽에서 보이게 하는 것이, 이번 과제에 가장 효과적인 수정입니다.';
  let start = 0;
  for (const [end, cols, rows] of [[31, 29, 13], [54, 72, 18], [74, 36, 16], [source.length, 107, 25]]) {
    tty.surface.delta(source.slice(start, end), 'answer');
    start = end;
    tty.surface.render();
    if (end === 54) input.write('!');
    await settle();
    em.resize(cols, rows);
    Object.assign(output, { columns: cols, rows });
    output.emit('resize');
    await settle();
  }
  tty.surface.flush();
  await settle();
  const lines = screenLines(em.buffer.active);
  assert.equal(lines[0], '셸에서 먼저 출력한 줄');
  assert.deepEqual(lines.slice(1, 1 + records.length), records.map(text => '  ' + text));
  assert.deepEqual(lines.filter(text => text.includes('그 복잡성이')), ['  ' + source.replaceAll('*', '')]);
  assert.equal(lines.filter(text => text.includes('현재 입력!')).length, 1);
  const buffer = em.buffer.active;
  assert.match(buffer.getLine(buffer.baseY + buffer.cursorY).translateToString(true), /^▸ 현재 입력!/);
  assert.equal(buffer.cursorX, 12);
});
