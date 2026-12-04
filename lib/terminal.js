import { createInterface, emitKeypressEvents } from 'node:readline';
import { PassThrough } from 'node:stream';
import { stripVTControlCharacters } from 'node:util';
import stringWidth from 'string-width';

import { crop, draftLayout, draftRowOffset, TerminalSurface } from './terminal-surface.js';
import { keyboardInput } from './terminal-keys.js';
import { commandRows } from './commands.js';

const clean = text => stripVTControlCharacters(text).replace(/[\x00-\x1f\x7f]/g, ' ');
const graphemes = new Intl.Segmenter();

// Row IDs are offsets into the displayed transcript, stable across widths.
function transcriptRows(text, width) {
  const rows = [];
  let offset = 0;
  for (const line of text.split('\n')) {
    let pending = '', used = 0, start = offset;
    for (const { segment, index } of graphemes.segment(line)) {
      const size = stringWidth(segment);
      if (used && used + size > width) {
        rows.push([String(start), pending]);
        start = offset + index;
        pending = '';
        used = 0;
      }
      pending += segment;
      used += size;
    }
    rows.push([String(start), pending]);
    offset += line.length + 1;
  }
  return rows;
}

// Readline owns ordinary editing and history. Route keys to the popup first so arrow keys,
// Enter and Escape never leak into the manuscript or an approval response.
export class Terminal {
  constructor(interrupt, input = process.stdin, output = process.stderr, { fullscreen = false, rich = true } = {}) {
    this.input = input;
    this.output = output;
    this.queue = [];
    this.followups = [];
    this.hints = true;
    this.surface = rich && input.isTTY && output.isTTY && process.env.TERM !== 'dumb' ? new TerminalSurface(output, this, { fullscreen }) : null;
    this.rl = createInterface({ input: new PassThrough(), output: this.surface?.sink ?? output, terminal: true });
    this.rl.on('line', line => {
      const text = this.literalLine ?? line;
      if (this.composing && text.trim()) {
        this.drafts = [text, ...(this.drafts ?? []).filter(item => item !== text)].slice(0, 100);
      }
      this.deliver(text);
    });
    this.rl.on('SIGINT', () => { if (!interrupt(false)) this.rl.close(); });
    this.rl.on('SIGCONT', () => {
      // Readline owns a PassThrough. Restore raw mode on the actual TTY.
      input.setRawMode?.(true);
      this.setKeyboardMode(true);
    });
    const raw = input.isRaw;
    const bracketed = input.isTTY && output.isTTY;
    if (fullscreen && bracketed) output.write('\x1b[?1049h');
    if (bracketed) output.write('\x1b[?2004h');
    const onKey = keyboardInput(this);
    const onEnd = () => this.rl.close();
    const resize = () => {
      this.preferredColumn = undefined;
      if (this.choice?.viewer) this.reflowViewer(this.choice);
      if (this.surface) this.surface.resize();
      else { this.erase(); this.draw(); }
    };
    this.rl.once('close', () => {
      this.closed = true;
      if (this.surface) this.surface.close();
      else this.erase();
      this.finishChoice(null);
      input.off('keypress', onKey);
      input.off('end', onEnd);
      output.off('resize', resize);
      this.setKeyboardMode(false);
      if (bracketed) output.write('\x1b[?2004l');
      if (fullscreen && bracketed) output.write('\x1b[?1049l');
      input.setRawMode?.(Boolean(raw));
      input.pause();
      this.deliver(null);
      interrupt(true);
    });
    input.setRawMode?.(true);
    this.setKeyboardMode(true);
    emitKeypressEvents(input, this.surface ? { escapeCodeTimeout: 40 } : undefined);
    input.on('keypress', onKey);
    input.once('end', onEnd);
    output.on('resize', resize);
    input.resume();
  }
  setKeyboardMode(enabled) {
    if (!this.input.isTTY || !this.output.isTTY || process.env.TERM === 'dumb' ||
        Boolean(this.extendedKeyboard) === enabled) return;
    // Push Kitty's disambiguation flag, then restore the caller's mode on exit.
    this.output.write(enabled ? '\x1b[>1u' : '\x1b[<u');
    this.extendedKeyboard = enabled;
  }
  deliver(line) {
    if (this.queuedFollowup) { this.followups.push(line); return; }
    if (this.active && !this.waiting && line && !this.queuedFollowup &&
        !/^\/[a-z-]+(?:\s|$)/i.test(line.trim())) {
      this.active(line);
      return;
    }
    this.composing = false;
    this.suggestions = null;
    if (this.waiting) { const done = this.waiting; this.waiting = null; done(line); }
    else this.queue.push(line);
  }
  replaceDraft(text, cursor = text.length) {
    this.preferredColumn = undefined;
    this.rl.line = text;
    this.rl.cursor = cursor;
    this.rl.prompt(true);
    this.draw();
  }
  async suspend(action) {
    this.erase();
    this.input.pause();
    this.surface?.suspend();
    this.setKeyboardMode(false);
    const raw = this.input.isRaw;
    this.input.setRawMode?.(false);
    try { return await action(); }
    finally {
      if (!this.closed) {
        this.input.setRawMode?.(Boolean(raw));
        this.setKeyboardMode(true);
        this.input.resume();
        this.surface?.resume();
        this.rl.prompt(true);
        this.draw();
      }
    }
  }
  async line(prompt, freshInput = false, composing = false) {
    this.preferredColumn = undefined;
    if (freshInput) {
      this.queue.length = 0;
      this.rl.line = '';
      this.rl.cursor = 0;
      if (this.paste !== undefined) this.paste = null; // Discard until the original paste ends.
    }
    this.composing = composing;
    this.promptText = prompt;
    this.rl.setPrompt(prompt);
    this.rl.prompt();
    if (composing && !this.queue.length) this.refreshMenu();
    if (composing && this.followups.length) { this.composing = false; return this.followups.shift(); }
    if (this.queue.length) { this.composing = false; return this.queue.shift(); }
    if (this.closed) return null;
    return new Promise(done => { this.waiting = done; this.draw(); });
  }
  choose(title, rows, current, options = {}) {
    if (this.closed || !rows.length || this.choice?.blocking) return Promise.resolve(null);
    if (this.choice) {
      this.erase();
      this.finishChoice(null);
    }
    if (options.blocking) {
      this.mentionCancelled = true;
      this.suggestions = null;
      if (this.paste !== undefined) this.paste = null;
    }
    return new Promise(done => {
      this.choice = { title, rows, current, index: Math.max(0, rows.findIndex(([id]) => id === current)), done, ...options, allRows: rows, query: '' };
      if (options.search && this.mentionQuery) this.menuSearch({ name: 'text' }, this.mentionQuery, this.choice);
      this.draw();
    });
  }
  view(title, text) {
    const source = stripVTControlCharacters(text).replace(/\r\n?/g, '\n').replace(/[\x00-\x09\x0b-\x1f\x7f]/g, ' ');
    const width = Math.max(1, (this.output.columns || 80) - 3);
    const rows = transcriptRows(source, width);
    return this.choose(title, rows, rows.at(-1)[0], { viewer: { source, width, anchor: null } });
  }
  reflowViewer(menu) {
    const width = Math.max(1, (this.output.columns || 80) - 3);
    const viewer = menu.viewer;
    if (viewer.width === width) return;
    viewer.width = width;
    menu.rows = menu.allRows = transcriptRows(viewer.source, width);
    menu.index = viewer.anchor === null ? menu.rows.length - 1 :
      menu.rows.findLastIndex(([offset]) => Number(offset) <= viewer.anchor);
  }
  finishChoice(id) {
    const menu = this.choice;
    this.choice = null;
    menu?.done(id);
    if (this.surface && !this.closed) this.draw();
  }
  erase() {
    if (this.surface) { this.surface.erase(); return; }
    if (!this.drawn) return;
    this.output.write('\r\x1b[1B\x1b[J\x1b[1A\r' + (this.anchor ? `\x1b[${this.anchor}C` : ''));
    this.drawn = false;
  }
  draw() {
    if (this.surface) { this.surface.render(); return; }
    const menu = this.choice || this.suggestions;
    if (!menu) return;
    const count = Math.min(menu.rows.length, menu.viewer ? 20 : 8, Math.max(1, (this.output.rows || 24) - 5));
    const start = Math.max(0, Math.min(menu.index - Math.floor(count / 2), menu.rows.length - count));
    const lines = [menu.title + (menu.search ? ' · 검색 ' + menu.query : ''), ...menu.rows.slice(start, start + count).map(([id, hint], i) =>
      menu.viewer ? '  ' + hint : `${start + i === menu.index ? '›' : ' '} ${id}${id === menu.current ? ' ✓' : ''}  ${hint || ''}`),
    `↑↓ 이동  ${menu.viewer ? 'PgUp/PgDn 스크롤' : 'Enter 선택'}  Esc 닫기${menu.preview ? '  Ctrl+T 미리보기' : ''}  ${menu.rows.length ? menu.index + 1 : 0}/${menu.rows.length}`];
    const cols = this.output.columns || 80;
    this.anchor = this.choice ? 0 : this.rl.getCursorPos().cols;
    const highlighted = menu.index - start + 1;
    const color = !menu.viewer && this.output.isTTY && process.env.TERM !== 'dumb' && !('NO_COLOR' in process.env);
    const rendered = lines.map((line, i) => {
      const text = crop(line, Math.max(1, cols - 1));
      return '\r\n' + (color && i === highlighted ? '\x1b[7m' + text + '\x1b[0m' : text);
    });
    this.output.write(rendered.join('') +
      `\x1b[${lines.length}A\r` + (this.anchor ? `\x1b[${this.anchor}C` : ''));
    this.drawn = true;
  }
  menuSearch(key, str, menu) {
    if (!menu.search) return false;
    if (key.name === 'backspace') menu.query = Array.from(menu.query).slice(0, -1).join('');
    else if (!key.meta && !key.ctrl && str && !/[\x00-\x1f]/.test(str)) menu.query += str;
    else return false;
    const query = menu.query.toLowerCase();
    menu.rows = menu.allRows.filter(row => row.join(' ').toLowerCase().includes(query));
    menu.index = 0;
    return true;
  }
  runShortcut(action) {
    this.shortcut = true;
    Promise.resolve().then(action).catch(error => {
      if (this.surface) this.surface.write(clean(error.message), 'warning');
      else this.output.write('\r\n' + clean(error.message) + '\r\n');
    }).finally(() => {
      this.shortcut = false;
      if (!this.closed) { this.rl.prompt(true); this.draw(); }
    });
  }
  key(str, key) {
    if (!key) return;
    const vertical = !key.ctrl && !key.meta && (key.name === 'up' || key.name === 'down');
    if (!vertical) this.preferredColumn = undefined;
    if (this.shortcut && !this.choice) {
      if (this.mentionQuery !== undefined) {
        if (key.name === 'backspace') this.mentionQuery = Array.from(this.mentionQuery).slice(0, -1).join('');
        else if (key.name === 'escape') this.mentionCancelled = true;
        else if (!key.ctrl && !key.meta && str && !/[\x00-\x1f]/.test(str)) this.mentionQuery += str;
      }
      return;
    }
    if (key.name === 'paste-start') {
      if (!this.surface) this.erase();
      this.suggestions = null;
      this.paste = this.choice ? null : '';
      if (this.surface) this.draw();
      return;
    }
    if (key.name === 'paste-end') {
      if (typeof this.paste === 'string') {
        const value = stripVTControlCharacters(this.paste).replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
        const at = this.rl.cursor;
        this.rl.line = this.rl.line.slice(0, at) + value + this.rl.line.slice(at);
        this.rl.cursor = at + value.length;
        this.rl.prompt(true);
      }
      this.paste = undefined;
      this.draw();
      return;
    }
    if (this.paste !== undefined) {
      if (this.paste !== null) this.paste += key.sequence ?? str ?? '';
      return;
    }
    const menu = this.choice || this.suggestions;
    if (!this.surface) this.erase();
    const editing = this.composing || (this.active && !this.waiting);
    const enter = key.name === 'enter' || key.name === 'return';
    const newline = (enter && (key.shift || key.meta)) || (key.ctrl && key.name === 'j') ||
      (this.input.isTTY && this.output.isTTY && key.sequence === '\n');
    if (editing && !this.choice && newline) {
      this.suggestions = null;
      const at = this.rl.cursor;
      this.replaceDraft(this.rl.line.slice(0, at) + '\n' + this.rl.line.slice(at), at + 1);
      return;
    }
    if (enter && (key.shift || key.meta || key.ctrl)) { this.draw(); return; }
    if (menu) {
      if (this.choice?.sessionChoice && str === 's' && menu.rows[menu.index]?.[0] !== 'more') {
        this.finishChoice('session:' + menu.rows[menu.index][0]);
        return;
      }
      if (this.choice?.hotkeys && str && Object.hasOwn(menu.hotkeys, str.toLowerCase())) {
        this.finishChoice(menu.hotkeys[str.toLowerCase()]);
        return;
      }
      if (this.choice && key.ctrl && key.name === 't' && menu.preview && menu.rows.length) {
        if (this.surface) menu.previewOpen = !menu.previewOpen;
        else this.output.write('\r\n' + stripVTControlCharacters(menu.preview(menu.rows[menu.index][0])) + '\r\n');
        this.rl.prompt(true);
        this.draw();
        return;
      }
      if (key.name === 'escape' || (this.choice && key.ctrl && key.name === 'c')) {
        const abort = this.choice?.blocking && key.ctrl && key.name === 'c';
        this.suggestions = null;
        this.finishChoice(null);
        if (abort) this.cancel?.();
        return;
      }
      const moves = { up: -1, down: 1, pageup: -8, pagedown: 8 };
      if (Object.hasOwn(moves, key.name)) {
        if (!menu.rows.length) { this.draw(); return; }
        menu.index = Math.max(0, Math.min(menu.rows.length - 1, menu.index + moves[key.name]));
        if (menu.viewer) menu.viewer.anchor = menu.index === menu.rows.length - 1 ? null : Number(menu.rows[menu.index][0]);
        this.draw();
        return;
      }
      if (this.choice?.numbered && /^[1-9]$/.test(str ?? '')) {
        const row = menu.rows[Number(str) - 1];
        if (row) { this.finishChoice(row[0]); return; }
      }
      if (enter || (this.suggestions && key.name === 'tab')) {
        if (!menu.rows.length) { this.draw(); return; }
        const id = menu.rows[menu.index][0];
        if (this.choice) { this.finishChoice(id); return; }
        this.suggestions = null;
        const wasExact = this.rl.line === id;
        if (!enter || this.rl.line !== id) {
          this.rl.line = enter ? id : id + ' ';
          this.rl.cursor = this.rl.line.length;
          this.rl.prompt(true);
        }
        if (enter) this.rl.write(null, { name: 'return' });
        else if (this.active && wasExact) this.queueDraft();
        if (this.surface) this.draw();
        return;
      }
      if (this.choice) {
        if (key.ctrl && key.name === 'd') { this.rl.close(); return; }
        this.menuSearch(key, str, menu);
        this.draw();
        return;
      }
    }
    if (this.active && !this.waiting && key.name === 'escape') {
      this.cancel?.();
      this.draw();
      return;
    }
    if (editing && key.name === 'tab' && key.shift && this.togglePlan) {
      this.togglePlan();
      return;
    }
    if (this.composing && !this.rl.line && key.name === 'escape' && (!key.meta || ['\x1b', '\x1b\x1b'].includes(key.sequence)) && this.editPrevious) {
      const now = Date.now();
      if (key.sequence === '\x1b\x1b' || (this.lastEscape && now - this.lastEscape < 1200)) {
        this.lastEscape = 0;
        this.runShortcut(this.editPrevious);
      } else this.lastEscape = now;
      return;
    }
    this.lastEscape = 0;
    const shortcut = editing && (key.ctrl || key.name === 'pageup') && this.shortcuts?.[key.name];
    if (shortcut) { this.runShortcut(shortcut); return; }
    if (editing && str === '@' && (!this.rl.cursor || /\s/.test(this.rl.line[this.rl.cursor - 1])) && this.mention) {
      this.mentionQuery = '';
      this.mentionCancelled = false;
      this.runShortcut(async () => {
        try { await this.mention(); } finally { this.mentionQuery = undefined; }
      });
      return;
    }
    if (editing && key.meta && [',', '.'].includes(key.sequence?.at(-1)) && this.cycleEffort) {
      this.runShortcut(() => this.cycleEffort(key.sequence.endsWith('.') ? 1 : -1));
      return;
    }
    if (editing && str === '?' && !this.rl.line && this.keyHelp) {
      this.runShortcut(this.keyHelp);
      return;
    }
    if (this.active && !this.waiting && key.name === 'tab' && this.rl.line.trim()) { this.queueDraft(); return; }
    if (vertical) this.moveVertical(str, key);
    else this.writeKey(str, key);
    this.refreshMenu();
  }
  moveVertical(str, key) {
    const { rl } = this;
    // The rich editor owns its wrapping. In plain mode navigate logical lines.
    const layout = this.surface?.editorLayout() ?? draftLayout(rl.line, rl.cursor, Infinity);
    const up = key.name === 'up';
    const row = layout.cursorRow + (up ? -1 : 1);
    if (row >= 0 && row < layout.starts.length) {
      this.preferredColumn ??= layout.cursorCol;
      rl.cursor = draftRowOffset(rl.line, layout.starts, row, this.preferredColumn);
      rl.prompt(true);
      return;
    }
    this.preferredColumn = undefined;
    // Node 26's Up indexes newline-delimited text by the wrapped screen row.
    // Use history directly at a multiline boundary; keep native prefix search
    // for ordinary single-line input.
    if (rl.line.includes('\n') || (up && rl.getCursorPos().rows > 0)) {
      rl.write(null, { name: up ? 'p' : 'n', ctrl: true });
    } else {
      rl.write(str, key);
    }
  }
  queueDraft() {
    this.queuedFollowup = true;
    try { this.writeKey(null, { name: 'return' }); } finally { this.queuedFollowup = false; }
    if (this.surface) this.surface.write('다음 요청을 예약했습니다.', 'dim');
    else this.output.write('다음 요청 예약\r\n');
  }
  writeKey(str, key) {
    // Readline suspends the process for Ctrl+Z and emits SIGCONT on return.
    if (process.platform !== 'win32' && key.ctrl && !key.shift && key.name === 'z') {
      this.setKeyboardMode(false);
      this.input.setRawMode?.(false);
    }
    // Readline can encode multiline history differently from the editor's text.
    if (['enter', 'return'].includes(key.name) && this.rl.line.includes('\n')) this.literalLine = this.rl.line;
    try { this.rl.write(str, key); } finally { this.literalLine = undefined; }
  }
  refreshMenu() {
    this.suggestions = null;
    if ((this.composing || this.active && !this.waiting) && /^\/[a-z-]*$/.test(this.rl.line)) {
      const rows = commandRows.filter(([id]) => id.startsWith(this.rl.line) && (this.commandAllowed?.(id) ?? true));
      if (rows.length) {
        const exact = rows.findIndex(([id]) => id === this.rl.line);
        this.suggestions = { title: '명령 선택', rows, index: Math.max(0, exact) };
      }
    }
    this.draw();
  }
}
