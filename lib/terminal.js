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

// Readline owns ordinary editing and history. Route keys to the popup first so arrow keys,
// Enter and Escape never leak into the manuscript or an approval response.
export class Terminal {
  constructor(interrupt, input = process.stdin, output = process.stderr) {
    this.input = input;
    this.output = output;
    this.queue = [];
    this.rl = createInterface({ input: new PassThrough(), output, terminal: true });
    this.rl.on('line', line => this.deliver(this.literalLine ?? line));
    this.rl.on('SIGINT', () => { if (!interrupt(false)) this.rl.close(); });
    const raw = input.isRaw;
    const bracketed = input.isTTY && output.isTTY;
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
    this.composing = false;
    this.suggestions = null;
    if (this.waiting) { const done = this.waiting; this.waiting = null; done(line); }
    else this.queue.push(line);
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
    if (this.queue.length) { this.composing = false; return this.queue.shift(); }
    if (this.closed) return null;
    return new Promise(done => { this.waiting = done; });
  }
  choose(title, rows, current) {
    if (this.closed) return Promise.resolve(null);
    return new Promise(done => {
      this.choice = { title, rows, current, index: Math.max(0, rows.findIndex(([id]) => id === current)), done };
      this.draw();
    });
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
    const count = Math.min(menu.rows.length, 8, Math.max(1, (this.output.rows || 24) - 5));
    const start = Math.max(0, Math.min(menu.index - Math.floor(count / 2), menu.rows.length - count));
    const lines = [menu.title, ...menu.rows.slice(start, start + count).map(([id, hint], i) =>
      `${start + i === menu.index ? '›' : ' '} ${id}${id === menu.current ? ' ✓' : ''}  ${hint || ''}`),
    `↑↓ 이동  Enter 선택  Esc 닫기  ${menu.index + 1}/${menu.rows.length}`];
    const cols = this.output.columns || 80;
    this.anchor = this.choice ? 0 : this.rl.getCursorPos().cols;
    const highlighted = menu.index - start + 1;
    const color = this.output.isTTY && process.env.TERM !== 'dumb' && !('NO_COLOR' in process.env);
    const rendered = lines.map((line, i) => {
      const text = fit(line, Math.max(1, cols - 1));
      return '\r\n' + (color && i === highlighted ? '\x1b[7m' + text + '\x1b[0m' : text);
    });
    this.output.write(rendered.join('') +
      `\x1b[${lines.length}A\r` + (this.anchor ? `\x1b[${this.anchor}C` : ''));
    this.drawn = true;
  }
  key(str, key) {
    if (!key) return;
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
      if (key.name === 'escape' || (this.choice && key.ctrl && key.name === 'c')) {
        this.suggestions = null;
        this.finishChoice(null);
        return;
      }
      const moves = { up: -1, down: 1, pageup: -8, pagedown: 8 };
      if (Object.hasOwn(moves, key.name)) {
        menu.index = Math.max(0, Math.min(menu.rows.length - 1, menu.index + moves[key.name]));
        this.draw();
        return;
      }
      const enter = key.name === 'return' || key.name === 'enter';
      if (enter || (this.suggestions && key.name === 'tab')) {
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
        this.draw();
        return;
      }
    }
    // Readline can encode multiline history differently from the editor's text.
    if (['enter', 'return'].includes(key.name) && this.rl.line.includes('\n')) this.literalLine = this.rl.line;
    try { this.rl.write(str, key); } finally { this.literalLine = undefined; }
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
