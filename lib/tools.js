import { lstat, readdir, realpath, stat } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { assertContained, readWorkspaceBytes, decodeText, digest, fileLimit } from './manuscript.js';
import { createDocx, openDocx, docxLimit } from './docx.js';
import { answerText } from './api.js';
import { resolve, relative, dirname, sep, isAbsolute, join, basename, extname } from 'node:path';
import { structuredPatch, formatPatch } from 'diff';

export function tool(name, description, properties, required = Object.keys(properties)) {
  return { type: 'function', name, description, parameters: { type: 'object', properties, required, additionalProperties: false } };
}
const str = description => ({ type: 'string', description });
const num = description => ({ type: 'integer', description });
export const definitions = [
  tool('list_files', 'List one workspace directory. Use "." for the root.', { path: str('Directory path') }),
  tool('read_file', 'Read UTF-8 text/source (including .py) or Word .docx body paragraphs and table cells; offset and length count UTF-16 code units. Page long files.', { path: str('File path'), offset: num('Default 0'), length: num('Maximum 24000') }, ['path']),
  tool('write_file', 'Create UTF-8 text/source (including .py) or a real Word .docx in an existing directory. For .docx, each line of plain text becomes a paragraph. For existing files use edit_file.', { path: str('New file'), text: str('Full text') }),
  tool('edit_file', 'Replace exactly one unique literal passage. Read the current file first. In .docx select text within one body or table-cell paragraph; replacement line breaks become soft breaks.', { path: str('Existing file'), before: str('Unique original passage'), after: str('Replacement') }),
  tool('read_turn', 'Recover an original user request and verbatim assistant prose, even after compaction. Use query to locate exact quotes, record IDs or keywords in a long draft; use offset for more matches or to read a page.', { turn: num('One-based turn'), query: str('Optional literal search string'), offset: num('Default 0'), length: num('Maximum 24000') }, ['turn']),
];

export function transcript(turn) {
  const messages = [];
  for (const item of turn.items) {
    if (item.role === 'user') messages.push('[보충 지시]\n' + item.content);
    else if (item.type === 'message' && item.role === 'assistant') messages.push(answerText([item]));
  }
  if (turn.partial) messages.push(turn.partial);
  return messages.join('\n');
}
function page(text, offset = 0, length = 16000) {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 1) throw new Error('잘못된 범위');
  const end = Math.min(text.length, offset + Math.min(length, 24000));
  return { text: text.slice(offset, end), total: text.length, next_offset: end < text.length ? end : null };
}
async function workspacePath(root, input) {
  if (typeof input !== 'string' || !input || input.includes('\0')) throw new Error('유효한 파일 경로를 입력하세요.');
  const full = resolve(root, input);
  const rel = relative(root, full);
  if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) throw new Error('작업 폴더 밖 경로');
  let current = root;
  for (const part of rel.split(sep).filter(Boolean)) {
    if (part.toLowerCase() === '.git') throw new Error('.git 내부 경로');
    current = join(current, part);
    try { if ((await lstat(current)).isSymbolicLink()) throw new Error('심볼릭 링크 경로'); }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
  return full;
}
export class Workspace {
  constructor(root) { this.root = root; this.seen = new Map(); }
  async run(name, args, context) {
    const { state, permission, confirm, signal } = context;
    if (name === 'read_turn') {
      const t = state.turns[args.turn - 1];
      if (!t) throw new Error('없는 턴 번호');
      const source = t.prompt + '\n\n' + transcript(t);
      if (args.query !== undefined) {
        const { query, offset = 0 } = args;
        if (typeof query !== 'string' || !query.length || query.length > 512
            || !Number.isSafeInteger(offset) || offset < 0) throw new Error('검색어 또는 오프셋을 확인하세요.');
        const matches = [];
        let cursor = offset;
        while (matches.length < 6) {
          const hit = source.indexOf(query, cursor);
          if (hit < 0) break;
          const start = Math.max(0, hit - 512, source.lastIndexOf('\n', Math.max(0, hit - 1)) + 1);
          cursor = hit + query.length;
          matches.push({ offset: hit, text: source.slice(start, cursor + 192) });
        }
        return { matches, next_offset: source.indexOf(query, cursor) < 0 ? null : cursor, total: source.length, status: t.status };
      }
      return { ...page(source, args.offset, args.length), status: t.status };
    }
    // A pasted file grants access to that exact file, never its containing directory.
    const selected = state.attachedFile && typeof args.path === 'string' && isAbsolute(args.path)
      && resolve(args.path) === state.attachedFile;
    const rel = selected ? relative(this.root, state.attachedFile) : '';
    const external = selected && (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel));
    const accessRoot = external && ['read_file', 'edit_file'].includes(name) ? dirname(state.attachedFile) : this.root;
    const file = await workspacePath(accessRoot, args.path);
    if (name === 'list_files') {
      assertContained(this.root, await realpath(file));
      const entries = await readdir(file, { withFileTypes: true });
      assertContained(this.root, await realpath(file));
      return entries.filter(e => !e.name.startsWith('.') && e.name !== 'node_modules').slice(0, 500)
        .map(e => e.name + (e.isDirectory() ? '/' : ''));
    }
    const isDocx = extname(file).toLowerCase() === '.docx';
    const limit = isDocx ? docxLimit : fileLimit;
    const create = name === 'write_file';
    if (!create && name !== 'read_file' && name !== 'edit_file') throw new Error('알 수 없는 도구');
    const targetPermission = external && name === 'edit_file' ? context.folderPermission?.(accessRoot) ?? 'ask' : permission;
    if (name !== 'read_file' && (permission === 'read-only' || targetPermission === 'read-only')) throw new Error('읽기 전용 세션입니다.');
    const original = create ? Buffer.alloc(0) : await readWorkspaceBytes(accessRoot, file, limit);
    const version = digest(original);
    if (name === 'edit_file' && this.seen.get(file) !== version) throw new Error('원고를 다시 읽은 뒤 수정하세요.');
    const doc = isDocx && !create ? await openDocx(original) : null;
    const before = doc ? doc.text : decodeText(original);
    if (name === 'read_file') {
      const result = page(before, args.offset, args.length);
      this.seen.set(file, version);
      return result;
    }
    let after = args.text;
    let start, replacement;
    if (!create) {
      start = before.indexOf(args.before);
      if (typeof args.before !== 'string' || !args.before || start < 0 || before.indexOf(args.before, start + 1) !== -1) {
        throw new Error('수정할 원문이 정확히 한 곳과 일치해야 합니다.');
      }
      if (typeof args.after !== 'string') throw new Error('수정할 텍스트가 필요합니다.');
      replacement = isDocx ? args.after.replace(/\r\n?/g, '\n') : args.after;
      after = before.slice(0, start) + replacement + before.slice(start + args.before.length);
    }
    if (typeof after !== 'string' || Buffer.byteLength(after) > fileLimit) throw new Error('잘못된 원고 크기');
    let output;
    if (doc) output = await doc.replace(start, args.before, replacement);
    else if (isDocx) {
      after = after.replace(/\r\n?/g, '\n');
      output = await createDocx(after);
    } else output = Buffer.from(after);
    const parent = await realpath(dirname(file));
    assertContained(accessRoot, parent);
    const dirInfo = await stat(parent, { bigint: true });
    const change = structuredPatch(args.path, args.path, before, after);
    const patch = formatPatch(change);
    if ((permission !== 'auto-edit' || targetPermission !== 'auto-edit') && !await confirm(patch)) throw new Error('파일 수정이 승인되지 않았습니다.');
    signal.throwIfAborted();
    await workspacePath(accessRoot, args.path);
    // A separate cwd pins the approved directory for the short compare-and-publish operation.
    // Other sessions can still open unrelated manuscripts while this one is being saved.
    await new Promise((done, reject) => {
      const child = execFile(process.execPath, [fileURLToPath(new URL('./publish.js', import.meta.url))],
        { cwd: parent, encoding: 'utf8' }, (error, stdout) => {
          if (error) reject(new Error(stdout.trim() || '원고 저장 실패', { cause: error }));
          else done();
        });
      child.stdin.on('error', reject);
      child.stdin.end(JSON.stringify({ root: accessRoot, name: basename(file),
        dev: String(dirInfo.dev), ino: String(dirInfo.ino), version, data: output.toString('base64'), limit, create }));
    });
    this.seen.set(file, digest(output));
    state.turns.at(-1).patches.push(patch);
    context.onPatch?.(change);
    return { saved: args.path };
  }
}
