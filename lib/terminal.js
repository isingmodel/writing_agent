import { createInterface, emitKeypressEvents } from 'node:readline';
import { PassThrough } from 'node:stream';
import { stripVTControlCharacters } from 'node:util';
import stringWidth from 'string-width';

import { commandRows } from './commands.js';

const clean = text => stripVTControlCharacters(text).replace(/[\x00-\x1f\x7f]/g, ' ');
function fit(text, width) {
  let result = '', used = 0;
  for (const char of clean(text)) {
    const size = stringWidth(char);
    if (used + size > width) break;
    result += char;
    used += size;
  }
  return result;
}

function wrap(text, width) {
  const lines = [];
  for (const line of text.split('\n')) {
    let pending = '', used = 0;
    for (const char of clean(line)) {
      const size = stringWidth(char);
      if (used && used + size > width) { lines.push(pending); pending = ''; used = 0; }
      pending += char;
      used += size;
    }
    lines.push(pending);
  }
  return lines;
}

// Readline owns ordinary editing and history. Route keys to the popup first so arrow keys,
// Enter and Escape never leak into the manuscript or an approval response.
export class Terminal {
  constructor(interrupt, input = process.stdin, output = process.stderr, { fullscreen = false } = {}) {
    this.input = input;
    this.output = output;
    this.queue = [];
    this.followups = [];
    this.rl = createInterface({ input: new PassThrough(), output, terminal: true });
    this.rl.on('line', line => {
      const text = this.literalLine ?? line;
      if (this.composing && text.trim()) {
        this.drafts = [text, ...(this.drafts ?? []).filter(item => item !== text)].slice(0, 100);
      }
      this.deliver(text);
    });
    this.rl.on('SIGINT', () => { if (!interrupt(false)) this.rl.close(); });
    const raw = input.isRaw;
    const bracketed = input.isTTY && output.isTTY;
    if (fullscreen && bracketed) output.write('\x1b[?1049h');
    if (bracketed) output.write('\x1b[?2004h');
    const onKey = (str, key) => this.key(str, key);
    const onEnd = () => this.rl.close();
    const resize = () => { this.erase(); this.draw(); };
    this.rl.once('close', () => {
      this.erase();
      this.finishChoice(null);
      this.closed = true;
      input.off('keypress', onKey);
      input.off('end', onEnd);
      output.off('resize', resize);
      if (bracketed) output.write('\x1b[?2004l');
      if (fullscreen && bracketed) output.write('\x1b[?1049l');
      input.setRawMode?.(Boolean(raw));
      input.pause();
      this.deliver(null);
      interrupt(true);
    });
    input.setRawMode?.(true);
    emitKeypressEvents(input);
    input.on('keypress', onKey);
    input.once('end', onEnd);
    output.on('resize', resize);
    input.resume();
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
    this.rl.line = text;
    this.rl.cursor = cursor;
    this.rl.prompt(true);
  }
  async suspend(action) {
    this.erase();
    this.input.pause();
    const raw = this.input.isRaw;
    this.input.setRawMode?.(false);
    try { return await action(); }
    finally {
      this.input.setRawMode?.(Boolean(raw));
      this.input.resume();
      this.rl.prompt(true);
    }
  }
  async line(prompt, freshInput = false, composing = false) {
    if (freshInput) {
      this.queue.length = 0;
      this.rl.line = '';
      this.rl.cursor = 0;
      if (this.paste !== undefined) this.paste = null; // Discard until the original paste ends.
    }
    this.composing = composing;
    this.rl.setPrompt(prompt);
    this.rl.prompt();
    if (composing && !this.queue.length) this.refreshMenu();
    if (composing && this.followups.length) { this.composing = false; return this.followups.shift(); }
    if (this.queue.length) { this.composing = false; return this.queue.shift(); }
    if (this.closed) return null;
    return new Promise(done => { this.waiting = done; });
  }
  choose(title, rows, current, options = {}) {
    if (this.closed || !rows.length) return Promise.resolve(null);
    return new Promise(done => {
      this.choice = { title, rows, current, index: Math.max(0, rows.findIndex(([id]) => id === current)), done, ...options, allRows: rows, query: '' };
      if (options.search && this.mentionQuery) this.menuSearch({ name: 'text' }, this.mentionQuery, this.choice);
      this.draw();
    });
  }
  view(title, text) {
    const rows = wrap(text, Math.max(8, (this.output.columns || 80) - 4)).map((line, i) => [String(i), line]);
    return this.choose(title, rows, String(rows.length - 1), { viewer: true });
  }
  finishChoice(id) {
    const menu = this.choice;
    this.choice = null;
    menu?.done(id);
  }
  erase() {
    if (!this.drawn) return;
    this.output.write('\r\x1b[1B\x1b[J\x1b[1A\r' + (this.anchor ? `\x1b[${this.anchor}C` : ''));
    this.drawn = false;
  }
  draw() {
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
      const text = fit(line, Math.max(1, cols - 1));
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
    Promise.resolve().then(action).catch(error => this.output.write('\r\n' + clean(error.message) + '\r\n')).finally(() => {
      this.shortcut = false;
      if (!this.closed) this.rl.prompt(true);
    });
  }
  key(str, key) {
    if (!key) return;
    if (this.shortcut && !this.choice) {
      if (this.mentionQuery !== undefined) {
        if (key.name === 'backspace') this.mentionQuery = Array.from(this.mentionQuery).slice(0, -1).join('');
        else if (key.name === 'escape') this.mentionCancelled = true;
        else if (!key.ctrl && !key.meta && str && !/[\x00-\x1f]/.test(str)) this.mentionQuery += str;
      }
      return;
    }
    if (key.name === 'paste-start') {
      this.erase();
      this.suggestions = null;
      this.paste = this.choice ? null : '';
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
    this.erase();
    if (menu) {
      if (this.choice && key.ctrl && key.name === 't' && menu.preview && menu.rows.length) {
        const preview = menu.preview(menu.rows[menu.index][0]);
        this.output.write('\r\n' + stripVTControlCharacters(preview) + '\r\n');
        this.rl.prompt(true);
        this.draw();
        return;
      }
      if (key.name === 'escape' || (this.choice && key.ctrl && key.name === 'c')) {
        this.suggestions = null;
        this.finishChoice(null);
        return;
      }
      const moves = { up: -1, down: 1, pageup: -8, pagedown: 8 };
      if (Object.hasOwn(moves, key.name)) {
        if (!menu.rows.length) { this.draw(); return; }
        menu.index = Math.max(0, Math.min(menu.rows.length - 1, menu.index + moves[key.name]));
        this.draw();
        return;
      }
      const enter = key.name === 'return' || key.name === 'enter';
      if (enter || (this.suggestions && key.name === 'tab')) {
        if (!menu.rows.length) { this.draw(); return; }
        const id = menu.rows[menu.index][0];
        if (this.choice) { this.finishChoice(id); return; }
        this.suggestions = null;
        if (!enter || this.rl.line !== id) {
          this.rl.line = enter ? id : id + ' ';
          this.rl.cursor = this.rl.line.length;
          this.rl.prompt(true);
        }
        if (enter) this.rl.write(null, { name: 'return' });
        return;
      }
      if (this.choice) {
        if (key.ctrl && key.name === 'd') { this.rl.close(); return; }
        this.menuSearch(key, str, menu);
        this.draw();
        return;
      }
    }
    const enter = ['enter', 'return'].includes(key.name);
    if (this.composing && ((enter && (key.meta || key.shift)) || key.sequence === '\x1b[13;2u')) {
      const at = this.rl.cursor;
      this.replaceDraft(this.rl.line.slice(0, at) + '\n' + this.rl.line.slice(at), at + 1);
      return;
    }
    if (this.composing && !this.rl.line && key.name === 'escape' && (!key.meta || key.sequence === '\x1b\x1b') && this.editPrevious) {
      const now = Date.now();
      if (key.sequence === '\x1b\x1b' || (this.lastEscape && now - this.lastEscape < 1200)) {
        this.lastEscape = 0;
        this.runShortcut(this.editPrevious);
      } else this.lastEscape = now;
      return;
    }
    this.lastEscape = 0;
    const shortcut = this.composing && (key.ctrl || key.name === 'pageup') && this.shortcuts?.[key.name];
    if (shortcut) { this.runShortcut(shortcut); return; }
    if (this.composing && str === '@' && (!this.rl.cursor || /\s/.test(this.rl.line[this.rl.cursor - 1])) && this.mention) {
      this.mentionQuery = '';
      this.mentionCancelled = false;
      this.runShortcut(async () => {
        try { await this.mention(); } finally { this.mentionQuery = undefined; }
      });
      return;
    }
    if (this.active && key.name === 'tab' && this.rl.line.trim()) {
      this.queuedFollowup = true;
      try { this.writeKey(null, { name: 'return' }); } finally { this.queuedFollowup = false; }
      this.output.write('다음 요청 예약\r\n');
      return;
    }
    this.writeKey(str, key);
    this.refreshMenu();
  }
  writeKey(str, key) {
    // Readline can encode multiline history differently from the editor's text.
    if (['enter', 'return'].includes(key.name) && this.rl.line.includes('\n')) this.literalLine = this.rl.line;
    try { this.rl.write(str, key); } finally { this.literalLine = undefined; }
  }
  refreshMenu() {
    this.suggestions = null;
    if (this.composing && /^\/[a-z-]*$/.test(this.rl.line)) {
      const rows = commandRows.filter(([id]) => id.startsWith(this.rl.line));
      if (rows.length) {
        const exact = rows.findIndex(([id]) => id === this.rl.line);
        this.suggestions = { title: '명령 선택', rows, index: Math.max(0, exact) };
      }
    }
    this.draw();
  }
}
