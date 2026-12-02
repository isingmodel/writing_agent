import { execFileSync } from 'node:child_process';
import { fstatSync, statSync } from 'node:fs';
import { stripVTControlCharacters } from 'node:util';

// In normal-screen mode the emulator owns scrollback. tmux may reflow the
// text but restore the hardware cursor to an unrelated row on SIGWINCH.
// Read only our own visible pane (never -S - / scrollback). A nonmatching
// viewport is not evidence that it is safe to erase any part of it.
export function tmuxViewport(output) {
  const pane = process.env.TMUX_PANE;
  if (!process.env.TMUX || !/^%\d+$/.test(pane ?? '') || !Number.isInteger(output.fd)) return;
  try {
    const run = args => execFileSync('tmux', args, { encoding: 'utf8', timeout: 250, stdio: ['ignore', 'pipe', 'ignore'] });
    const tty = run(['display-message', '-p', '-t', pane, '#{pane_tty}']).trim();
    if (!tty.startsWith('/dev/') || statSync(tty).rdev !== fstatSync(output.fd).rdev) return;
    return run(['capture-pane', '-p', '-t', pane]).replace(/\n$/, '').split('\n');
  } catch { return; }
}

const comparable = text => stripVTControlCharacters(text).replace(/\s/gu, '');

// Consume whole lines only. A paragraph partly archived by the emulator must
// stay exactly where it is; replaying its prefix would duplicate scrollback.
export function ownedTail(nativeRows, dock, history) {
  if (!nativeRows || !dock?.length) return;
  const rows = nativeRows.map(comparable);
  let at = rows.length;
  while (at && !rows[at - 1]) at--;
  const match = target => {
    let i = at, suffix = '';
    if (!target) return i && rows[i - 1] === '' ? i - 1 : -1;
    while (i && suffix.length < target.length) {
      suffix = rows[--i] + suffix;
      if (!target.endsWith(suffix)) return -1;
    }
    return suffix === target ? i : -1;
  };
  const dockRows = dock.map(comparable);
  const expected = dockRows.join('');
  let dockStart = match(expected);
  if (dockStart < 0) {
    // Height reduction can discard the status/footer before SIGWINCH. Locate
    // the longest visible prefix, down to one complete identifying dock row.
    const firstRow = dockRows.find(Boolean);
    let tail = '';
    for (let i = at - 1; i >= 0 && tail.length <= expected.length; i--) {
      tail = rows[i] + tail;
      if (rows[i] && firstRow && tail.length >= firstRow.length && expected.startsWith(tail)) dockStart = i;
    }
    // A dock taller than the new pane can also have its beginning off-screen.
    const visible = rows.slice(0, at).join('');
    if (dockStart < 0 && visible && expected.includes(visible) &&
        dockRows.some(row => row && visible.includes(row))) {
      return { top: 0, first: history.length };
    }
  }
  if (dockStart < 0) return;
  at = dockStart;
  let first = history.length;
  while (first) {
    const start = match(comparable(history[first - 1]));
    if (start < 0) break;
    at = start;
    first--;
  }
  return { top: at, first };
}
