import { link, lstat, readdir, readFile, realpath, rename, unlink, writeFile, stat } from 'node:fs/promises';
import { resolve, relative, dirname, sep, isAbsolute, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createTwoFilesPatch } from 'diff';

export function tool(name, description, properties, required = Object.keys(properties)) {
  return { type: 'function', name, description, parameters: { type: 'object', properties, required, additionalProperties: false } };
}
const str = description => ({ type: 'string', description });
const num = description => ({ type: 'integer', description });
export const definitions = [
  tool('list_files', 'List one workspace directory. Use "." for the root.', { path: str('Directory path') }),
  tool('read_file', 'Read manuscript text; offset and length count UTF-16 code units. Page long files.', { path: str('File path'), offset: num('Default 0'), length: num('Maximum 24000') }, ['path']),
  tool('write_file', 'Create a new file in an existing directory. For existing files use edit_file.', { path: str('New file'), text: str('Full text') }),
  tool('edit_file', 'Replace exactly one unique literal passage. Read the current file first.', { path: str('Existing file'), before: str('Unique original passage'), after: str('Replacement') }),
  tool('read_turn', 'Recover an original user request and verbatim assistant prose, even after compaction. Page long drafts.', { turn: num('One-based turn'), offset: num('Default 0'), length: num('Maximum 24000') }, ['turn']),
];

export function transcript(turn) {
  return turn.items.filter(i => i.type === 'message' && i.role === 'assistant')
    .flatMap(i => i.content.map(p => p.text ?? p.refusal ?? '')).join('\n');
}
function page(text, offset = 0, length = 16000) {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 1) throw new Error('잘못된 범위');
  const end = Math.min(text.length, offset + Math.min(length, 24000));
  return { text: text.slice(offset, end), total: text.length, next_offset: end < text.length ? end : null };
}
async function workspacePath(root, input) {
  if (!input || isAbsolute(input) || input.includes('\0')) throw new Error('작업 폴더 기준 상대 경로를 사용하세요.');
  const full = resolve(root, input);
  const rel = relative(root, full);
  if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) throw new Error('작업 폴더 밖 경로');
  let current = root;
  for (const part of rel.split(sep).filter(Boolean)) {
    if (part === '.git') throw new Error('.git 내부 경로');
    current = join(current, part);
    try { if ((await lstat(current)).isSymbolicLink()) throw new Error('심볼릭 링크 경로'); }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
  return full;
}
async function readText(path) {
  const info = await stat(path);
  if (!info.isFile() || info.size > 4 * 1024 * 1024) throw new Error('4 MiB 이하의 텍스트 파일만 열 수 있습니다.');
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await readFile(path));
}

export class Workspace {
  constructor(root) { this.root = root; this.seen = new Map(); }
  async run(name, args, context) {
    const { state, permission, confirm, signal } = context;
    if (name === 'read_turn') {
      const t = state.turns[args.turn - 1];
      if (!t) throw new Error('없는 턴 번호');
      return page(t.prompt + '\n\n' + transcript(t), args.offset, args.length);
    }
    const file = await workspacePath(this.root, args.path);
    if (name === 'list_files') {
      const entries = await readdir(file, { withFileTypes: true });
      return entries.filter(e => !e.name.startsWith('.') && e.name !== 'node_modules').slice(0, 500)
        .map(e => e.name + (e.isDirectory() ? '/' : ''));
    }
    if (name === 'read_file') {
      const text = await readText(file);
      this.seen.set(file, text);
      return page(text, args.offset, args.length);
    }
    if (!['edit_file', 'write_file'].includes(name)) throw new Error('알 수 없는 도구');
    if (permission === 'read-only') throw new Error('읽기 전용 세션입니다.');
    const create = name === 'write_file';
    const before = create ? '' : await readText(file);
    let after = args.text;
    if (!create) {
      if (this.seen.get(file) !== before) throw new Error('원고를 다시 읽은 뒤 수정하세요.');
      const start = before.indexOf(args.before);
      if (typeof args.before !== 'string' || !args.before || start < 0 || before.indexOf(args.before, start + 1) !== -1) {
        throw new Error('수정할 원문이 정확히 한 곳과 일치해야 합니다.');
      }
      if (typeof args.after !== 'string') throw new Error('수정할 텍스트가 필요합니다.');
      after = before.slice(0, start) + args.after + before.slice(start + args.before.length);
    }
    if (typeof after !== 'string' || Buffer.byteLength(after) > 4 * 1024 * 1024) throw new Error('잘못된 원고 크기');
    const patch = createTwoFilesPatch(args.path, args.path, before, after);
    if (permission !== 'auto-edit' && !await confirm(patch)) throw new Error('파일 수정이 승인되지 않았습니다.');
    signal.throwIfAborted();
    await workspacePath(this.root, args.path);
    const temp = join(await realpath(dirname(file)), '.writer-' + randomUUID());
    try {
      const mode = create ? 0o666 : (await stat(file)).mode & 0o777;
      await writeFile(temp, after, { mode, flag: 'wx' });
      if (create) await link(temp, file); // Publish the complete manuscript only if the name is still free.
      else {
        if (await readText(file) !== before) throw new Error('승인 대기 중 원고가 변경되었습니다. 다시 읽어주세요.');
        await rename(temp, file);
      }
    } finally { await unlink(temp).catch(e => { if (e.code !== 'ENOENT') throw e; }); }
    this.seen.set(file, after);
    state.turns.at(-1).patches.push(patch);
    return { saved: args.path };
  }
}
