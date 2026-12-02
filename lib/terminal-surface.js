import { Writable } from 'node:stream';
import { stripVTControlCharacters } from 'node:util';
import stringWidth from 'string-width';

const segmenter = new Intl.Segmenter();
const clean = value => stripVTControlCharacters(String(value)).replace(/[\x00-\x1f\x7f]/g, ' ');
const safeText = value => stripVTControlCharacters(String(value)).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
const fenceMarker = line => /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
const ansi = { dim: '2', bold: '1', accent: '38;5;115', inverse: '7', warning: '33', added: '32', removed: '31' };

export function columnsOf(text) { return stringWidth(text); }
export function crop(text, width) {
  let output = '', used = 0;
  for (const { segment } of segmenter.segment(clean(text))) {
    const size = columnsOf(segment);
    if (used + size > width) break;
    output += segment;
    used += size;
  }
  return output;
}

function draftLayout(text, cursor, width) {
  const lines = [''];
  let col = 0, cursorRow = 0, cursorCol = 0;
  for (const { segment, index } of segmenter.segment(text)) {
    const value = clean(segment);
    const size = columnsOf(value);
    if (segment !== '\n' && col + size > width) { lines.push(''); col = 0; }
    if (index <= cursor) { cursorRow = lines.length - 1; cursorCol = col; }
    if (segment === '\n') { lines.push(''); col = 0; }
    else { lines[lines.length - 1] += value; col += size; }
  }
  if (cursor >= text.length) { cursorRow = lines.length - 1; cursorCol = col; }
  return { lines, cursorRow, cursorCol };
}

// The real terminal owns the transcript. Readline edits in a silent sink so the dock
// can be repainted atomically without the cursor jumping into streamed output.
export class TerminalSurface {
  constructor(output, owner) {
    this.output = output;
    this.owner = owner;
    this.sink = new Writable({ write(_data, _encoding, done) { done(); } });
    this.sink.isTTY = true;
    Object.defineProperties(this.sink, {
      columns: { get: () => this.output.columns || 80 },
      rows: { get: () => this.output.rows || 24 },
    });
    this.color = process.env.TERM !== 'dumb' && !Object.hasOwn(process.env, 'NO_COLOR');
    this.frame = 0;
    this.history = [];
  }
  paint(text, style) { return this.color ? '\x1b[' + ansi[style] + 'm' + text + '\x1b[0m' : text; }
  erase() {
    if (!this.visible) return;
    this.output.write('\r' + (this.cursorRow ? `\x1b[${this.cursorRow}A` : '') + '\x1b[J');
    this.visible = false;
  }
  suspend() {
    this.erase();
    this.deferred = [];
  }
  resume() {
    const deferred = this.deferred;
    this.deferred = null;
    if (this.owner.closed) return;
    this.resize();
    for (const apply of deferred ?? []) apply();
    this.render();
  }
  clear() {
    this.flush();
    this.history.length = 0;
    this.visible = false;
    this.output.write('\x1b[2J\x1b[H');
  }
  resize() {
    if (this.deferred) return;
    // A physical resize can move the hardware cursor before the new dimensions
    // arrive. Relative erase alone can leave old menu rows in the scrollback.
    this.visible = false;
    this.render(true);
  }
  render(reset = false) {
    if (this.deferred) return;
    this.erase();
    const { owner } = this;
    if (owner.closed || !(owner.waiting || owner.choice || owner.active)) return;
    const width = Math.max(12, this.sink.columns - 1);
    const maxRows = Math.max(4, this.sink.rows - 2);
    const modal = owner.choice;
    const menu = modal || owner.suggestions;
    const footer = owner.footer?.() || '';
    const rows = [];
    if (!modal && owner.active && maxRows >= 8) {
      for (const item of this.toolRows ?? []) rows.push(this.paint('  ' + crop(item.text, width - 2), item.style));
    }
    if (this.pending) {
      const lead = this.pendingKind === 'commentary' ? '  • ' : '  ';
      for (const line of draftLayout(this.pending, 0, width - 4).lines) rows.push(lead + this.markdown(line, Boolean(this.fence || fenceMarker(line))));
    }
    const dock = owner.active ? this.activity : '';
    if (dock && !modal) {
      const label = `${'⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏'[this.frame % 10]} ${dock} (${Math.floor((Date.now() - this.started) / 1000)}초 · Esc 중단)`;
      rows.push(this.paint('  ' + crop(label, width - 2), 'accent'), '');
    }
    const primary = owner.composing || (owner.active && !owner.waiting);
    const prefix = primary ? '▸ ' : owner.promptText || '▸ ';
    const indent = Math.min(columnsOf(prefix), width - 5);
    const editor = draftLayout(owner.rl.line, owner.rl.cursor, width - indent);
    const editorLimit = Math.min(7, Math.max(1, maxRows - rows.length - 4));
    const draftStart = Math.max(0, Math.min(editor.cursorRow - editorLimit + 1, editor.lines.length - editorLimit));
    const shown = editor.lines.slice(draftStart, draftStart + editorLimit);

    if (menu) {
      const previewRows = menu.previewOpen && menu.rows.length ? menu.preview(menu.rows[menu.index][0]).split('\n').filter(Boolean).slice(0, 3) : [];
      const room = Math.max(1, maxRows - rows.length - (modal ? 6 : shown.length + 3) - (previewRows.length ? previewRows.length + 1 : 0));
      const size = Math.min(menu.rows.length, room, menu.viewer ? 22 : 8);
      const start = Math.max(0, Math.min(menu.index - Math.floor(size / 2), menu.rows.length - size));
      if (modal) {
        rows.push('', this.paint('  ' + crop(menu.title + (menu.search ? '   ' + (menu.query || '검색어 입력') : ''), width - 2), 'bold'), '');
      }
      const items = menu.rows.slice(start, start + size);
      const labels = items.map(([id, , text], index) =>
        (modal && !menu.viewer && !menu.search ? start + index + 1 + '. ' : '') + (text || id) + (id === menu.current ? ' (현재)' : ''));
      const maxLabel = Math.min(Math.floor(width * 0.58), Math.max(0, ...labels.map(columnsOf)));
      items.forEach(([, hint], index) => {
        if (menu.viewer) { rows.push('  ' + crop(hint, width - 2)); return; }
        const selected = start + index === menu.index;
        const label = crop(labels[index], maxLabel);
        const gap = ' '.repeat(Math.max(2, maxLabel - columnsOf(label) + 2));
        const rest = crop(hint || '', Math.max(0, width - 2 - columnsOf(label) - gap.length));
        const row = (selected ? '▸ ' : '  ') + label + gap + rest;
        rows.push(selected && modal ? this.paint(row.padEnd(row.length + Math.max(0, width - columnsOf(row))), 'inverse')
          : (selected ? this.paint('▸ ' + label, 'accent') : '  ' + label) + gap + this.paint(rest, 'dim'));
      });
      if (!items.length) rows.push(this.paint('  일치하는 항목 없음', 'dim'));
      if (modal) {
        if (previewRows.length) {
          rows.push('');
          for (const line of previewRows) rows.push(this.paint('  ' + crop(line, width - 2), 'dim'));
        }
        if (menu.rows.length > size) rows.push(this.paint(`  ↑↓  ${menu.index + 1}/${menu.rows.length}`, 'dim'));
        rows.push('', this.paint('  ' + crop(menu.viewer ? '↑↓ / PgUp PgDn 이동  ·  Esc 닫기' :
          'Enter 선택  ·  Esc 뒤로' + (menu.preview ? '  ·  Ctrl+T 미리보기' : '') + (menu.sessionChoice ? '  ·  s 이 세션만' : ''), width - 2), 'dim'));
      }
    }
    let cursorRow = rows.length - 1, cursorCol = 0;
    if (!modal) {
      cursorRow = rows.length + editor.cursorRow - draftStart;
      cursorCol = Math.min(width, editor.cursorCol + indent);
      for (let i = 0; i < shown.length; i++) {
        const lead = i === 0 ? this.paint(crop(prefix, indent), 'accent') : ' '.repeat(indent);
        rows.push(lead + (!owner.rl.line && primary ? this.paint(crop(owner.active ? '보충 지시를 입력하세요' : '어떤 글을 함께 작업할까요?', width - indent), 'dim') : shown[i]));
      }
      if (footer && (owner.composing || owner.active)) rows.push(this.paint('  ' + crop(footer, width - 2), 'dim'));
      if (owner.hints && primary) rows.push(this.paint('  ' + crop(owner.active ? 'Enter 보충 지시  ·  Tab 다음 요청 예약' : '/ 명령  ·  @ 파일  ·  ? 키 안내', width - 2), 'dim'));
    }
    if (reset) {
      const availableRows = Math.max(0, maxRows - rows.length);
      const visible = [];
      for (let i = this.history.length - 1; i >= 0 && visible.length < availableRows; i--) {
        const [line, style, literal] = this.history[i];
        const wrapped = draftLayout(line, 0, width).lines;
        for (let j = wrapped.length - 1; j >= 0 && visible.length < availableRows; j--) {
          visible.unshift(style ? this.paint(wrapped[j], style) : this.markdown(wrapped[j], literal));
        }
      }
      this.output.write('\x1b[2J\x1b[H' + (visible.length ? visible.join('\r\n') + '\r\n' : ''));
    }
    const up = rows.length - 1 - Math.max(0, cursorRow);
    this.output.write((modal ? '\x1b[?25l' : '\x1b[?25h') + rows.join('\r\n') + (up ? `\x1b[${up}A` : '') + '\r' +
      (cursorCol ? `\x1b[${cursorCol}C` : ''));
    this.visible = true;
    this.cursorRow = Math.max(0, cursorRow);
  }
  remember(line, style, literal = true) {
    this.history.push([line, style, literal]);
    if (this.history.length > 1600) this.history.splice(0, 200);
  }
  write(text, style) {
    if (this.deferred) { this.deferred.push(() => this.write(text, style)); return; }
    this.flush();
    this.erase();
    const indentation = style ? '  ' : '';
    const lines = safeText(text).replace(/\r\n?/g, '\n').split('\n');
    for (const line of lines) this.remember(indentation + line, style);
    this.output.write(lines.map(line => indentation + (style ? this.paint(line, style) : line)).join('\r\n') + '\r\n');
    this.render();
  }
  toolBlock(rows) {
    if (this.deferred) { this.deferred.push(() => this.toolBlock(rows)); return; }
    this.flush();
    this.erase();
    const width = Math.max(8, this.sink.columns - 3);
    for (const row of [...rows, {text:'', style:'dim'}]) {
      const text = '  ' + (columnsOf(row.text) > width ? crop(row.text, width - 1) + '…' : row.text);
      this.remember(text, row.style);
      this.output.write(this.paint(text, row.style) + '\r\n');
    }
    this.render();
  }
  markdown(line, literal = false) {
    if (!this.color || literal) return line;
    if (/^ {0,3}#{1,6} /.test(line)) return this.paint(line.replace(/^( {0,3})#+ +/, '$1'), 'bold');
    return line.replace(/\*\*([^*]+)\*\*/g, (_match, label) => this.paint(label, 'bold'))
      .replace(/`([^`]+)`/g, (_match, label) => this.paint(label, 'accent'));
  }
  delta(text, kind) {
    if (this.deferred) { this.deferred.push(() => this.delta(text, kind)); return; }
    if (this.pendingKind && this.pendingKind !== kind) this.flush();
    this.erase();
    this.pendingKind = kind;
    let combined = (this.pending ?? '') + (this.carriage ? '\r' : '') + safeText(text);
    this.carriage = combined.endsWith('\r');
    if (this.carriage) combined = combined.slice(0, -1);
    const lines = combined.replace(/\r\n?/g, '\n').split('\n');
    this.pending = lines.pop();
    const width = Math.max(8, this.sink.columns - 6);
    if (columnsOf(this.pending) > width * 3) {
      const wrapped = draftLayout(this.pending, 0, width).lines;
      this.pending = wrapped.pop();
      lines.push(...wrapped);
    }
    if (lines.length) this.writeResponse(lines, kind);
    this.render();
  }
  writeResponse(lines, kind) {
    for (const line of lines) {
      const label = !this.responseStarted && kind === 'commentary' ? this.paint('  • ', 'accent') : '  ';
      const marker = fenceMarker(line);
      const literal = Boolean(this.fence || marker);
      if (marker && !this.fence) this.fence = marker[1];
      else if (marker && marker[1].startsWith(this.fence) && !marker[2].trim()) this.fence = null;
      this.remember(!this.responseStarted && kind === 'commentary' ? '  • ' + line : '  ' + line, undefined, literal);
      this.output.write(label + this.markdown(line, literal) + '\r\n');
      this.responseStarted = true;
    }
  }
  flush() {
    if (this.deferred) { this.deferred.push(() => this.flush()); return; }
    if (!this.pendingKind) return;
    this.erase();
    if (this.pending) this.writeResponse([this.pending], this.pendingKind);
    this.pending = '';
    this.carriage = false;
    this.fence = null;
    this.pendingKind = null;
    this.responseStarted = false;
  }
  working(label) {
    this.activity = label;
    if (!label) {
      clearInterval(this.ticker);
      this.ticker = null;
    } else if (!this.ticker) {
      this.started = Date.now();
      this.ticker = setInterval(() => { this.frame++; this.render(); }, 140);
      this.ticker.unref();
    }
    this.render();
  }
  close() {
    this.deferred = null;
    this.flush();
    this.erase();
    clearInterval(this.ticker);
    this.output.write('\x1b[?25h');
  }
}
