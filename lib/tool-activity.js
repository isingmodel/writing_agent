import { stripVTControlCharacters } from 'node:util';

const safe = value => stripVTControlCharacters(String(value)).replace(/[\x00-\x1f\x7f]/g, ' ');
const explore = new Set(['read_file', 'list_files', 'read_turn', 'web_search']);
const writes = new Set(['edit_file', 'write_file']);

function category(name) {
  if (explore.has(name)) return '탐색';
  if (writes.has(name)) return '파일 변경';
  return '도구 실행';
}
function changedLines(patch) {
  let added = 0, removed = 0;
  const preview = [];
  for (const hunk of patch.hunks) {
    let old = hunk.oldStart, next = hunk.newStart;
    for (const line of hunk.lines) {
      if (line.startsWith('+')) {
        added++;
        if (preview.length < 6) preview.push({ text: `    ${next} + ${safe(line.length > 181 ? line.slice(1, 181) + '…' : line.slice(1))}`, style: 'added' });
        next++;
      } else if (line.startsWith('-')) {
        removed++;
        if (preview.length < 6) preview.push({ text: `    ${old} - ${safe(line.length > 181 ? line.slice(1, 181) + '…' : line.slice(1))}`, style: 'removed' });
        old++;
      } else if (line.startsWith(' ')) { old++; next++; }
    }
  }
  return { added, removed, preview };
}

// Keep consecutive operations together across model requests. A phase is committed
// once when the type of work changes, the assistant speaks, or the turn ends.
export class ToolActivity {
  constructor({ commit, preview, working, showDiff = false }) {
    Object.assign(this, { commit, preview, working, showDiff });
  }
  event(event) {
    const { name, target, phase, label, patch } = event;
    const group = category(name);
    if (phase === 'start') {
      if (this.group && this.group !== group) this.flush();
      this.working(label);
      return;
    }
    if (phase === 'failed' || phase === 'unknown') {
      this.flush();
      const outcome = phase === 'failed' ? '실패' : '결과 미확인';
      this.commit([{ text: '• ' + outcome + ' · ' + safe(label) + ' · ' + safe(event.error), style: 'warning' }]);
      return;
    }
    if (this.group !== group) {
      this.flush();
      this.group = group;
      this.targets = new Map();
      this.count = this.added = this.removed = 0;
      this.diff = [];
    }
    const detail = safe(target || label);
    this.targets.set(detail, (this.targets.get(detail) ?? 0) + 1);
    this.count++;
    if (patch) {
      const change = changedLines(patch);
      this.added += change.added;
      this.removed += change.removed;
      this.diff.push(...change.preview.slice(0, 6 - this.diff.length));
    }
    this.uniformName = this.count === 1 ? name : this.uniformName === name ? name : null;
    this.lastName = name;
    this.preview(this.rows(false));
  }
  rows(expanded) {
    const entries = [...this.targets];
    const listed = entries.slice(0, 4).map(([target, count]) => target + (count > 1 ? ' ×' + count : ''));
    if (entries.length > 4) listed.push('외 ' + (entries.length - 4) + '개');
    const verb = { read_file: '읽기', list_files: '폴더', read_turn: '원문' }[this.uniformName];
    if (this.group !== '파일 변경') return [
      { text: '• ' + this.group, style: 'bold' }, { text: '  └ ' + (verb ? verb + ' · ' : '') + listed.join(', '), style: 'dim' },
    ];
    const action = this.count === 1 ? this.lastName === 'write_file' ? '생성' : '수정' : '변경';
    const rows = [{ text: `• ${action} · ${listed.join(', ')} (+${this.added} -${this.removed})`, style: 'bold' }];
    if (expanded && this.showDiff && entries.length === 1) {
      rows.push(...this.diff);
      if (this.added + this.removed > this.diff.length) rows.push({ text: '    … /diff로 전체 변경 보기', style: 'dim' });
    }
    return rows;
  }
  flush() {
    if (!this.group) return;
    const rows = this.rows(true);
    this.group = this.diff = null;
    this.preview([]);
    this.commit(rows);
  }
}
