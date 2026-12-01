import { lstat, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

// Only a single slash word can be a command typo. A nested path (also one
// containing spaces), extension, or URI belongs to the file error handler.
export function commandSpelling(line) {
  const input = line.trim();
  if (/[/.]/.test(input.slice(1))) return null;
  return input.match(/^\/[a-z][\w-]*(?=\s|$)/i)?.[0] ?? null;
}

export async function fileInput(line, root, { required = false } = {}) {
  const input = line.trim();
  if (!input && required) throw new Error('사용법: /open 파일경로 [요청]');
  const quoted = ['"', "'", '`'].includes(input[0]);
  const value = quoted ? input.slice(1) : input;
  if (!required && !isAbsolute(value) && !/^(?:~|\.{1,2})[\\/]/.test(value) && !value.startsWith('file://')) return null;
  const end = quoted ? value.indexOf(input[0]) : -1;
  if (quoted && end < 0) throw new Error('파일 경로의 닫는 따옴표를 확인하세요.');
  const prefix = quoted ? value.slice(0, end) : value.split(/[\r\n]/, 1)[0].slice(0, 4096);
  const ends = quoted ? [] : Array.from(prefix.matchAll(/[ \t]+/g), match => match.index);
  // A file URI uses percent escapes for spaces. Never decode the accompanying prose.
  if (!quoted && value.startsWith('file://') && ends.length) ends.splice(1);
  else ends.push(prefix.length);
  for (const size of ends.reverse()) {
    const token = quoted ? prefix : prefix.slice(0, size).replace(/\\([ \t])/g, '$1');
    const request = value.slice(quoted ? end + 1 : size).trim();
    const names = [token];
    // Accept "원고.md를 요약해줘", giving a real filename ending in 를 precedence.
    if (!quoted && request && /\.[\w-]+[을를]$/u.test(token)) names.push(token.slice(0, -1));
    for (const name of names) {
      const path = name.startsWith('file://') ? fileURLToPath(name)
        : name.startsWith('~/') ? resolve(homedir(), name.slice(2)) : resolve(root, name);
      let info;
      try { info = await lstat(path); } catch (e) {
        if (['ENOENT', 'ENOTDIR', 'ENAMETOOLONG'].includes(e.code)) continue;
        throw e;
      }
      if (info.isSymbolicLink()) throw new Error('심볼릭 링크 대신 원본 파일 경로를 입력하세요.');
      if (!info.isFile()) {
        if (quoted || size === value.length) throw new Error('파일 경로를 입력하세요: ' + path);
        continue;
      }
      const canonical = await realpath(path);
      if ([path, canonical].some(p => p.split(sep).some(part => part.toLowerCase() === '.git'))) throw new Error('.git 내부 경로');
      return { path: canonical, request };
    }
  }
  if (!required && !quoted && commandSpelling(input)) return null;
  // A missing file may be the requested output. Keep the normal workspace tools
  // available without treating the new path as an external file attachment.
  const split = quoted ? end + 1 : value.search(/\s/);
  if (!required && split > 0 && value.slice(split).trim()) {
    const name = quoted ? prefix : value.slice(0, split);
    const path = name.startsWith('file://') ? fileURLToPath(name) : name.startsWith('~/') ? resolve(homedir(), name.slice(2)) : resolve(root, name);
    const rel = relative(root, path);
    if (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)) return null;
  }
  throw new Error('파일을 찾을 수 없습니다: ' + prefix);
}
