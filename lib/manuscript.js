import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';

export const fileLimit = 4 * 1024 * 1024;
export function assertContained(root, canonical) {
  const rel = relative(root, canonical);
  if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)
      || rel.split(sep).some(part => part.toLowerCase() === '.git')) throw new Error('작업 폴더 밖 또는 보호된 경로');
}

export async function readWorkspaceBytes(root, path, limit = fileLimit) {
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > limit) throw new Error('지원하는 크기의 일반 파일이 필요합니다.');
    const canonical = await realpath(path);
    assertContained(root, canonical);
    const current = await lstat(path);
    if (current.dev !== info.dev || current.ino !== info.ino) throw new Error('파일 경로가 변경되었습니다.');
    const bytes = Buffer.alloc(info.size + 1);
    let n = 0;
    while (n < bytes.length) {
      const { bytesRead } = await handle.read(bytes, n, bytes.length - n, null);
      if (!bytesRead) break;
      n += bytesRead;
    }
    const end = await handle.stat();
    if (n !== info.size || end.ctimeMs !== info.ctimeMs) throw new Error('읽는 중 파일이 변경되었습니다.');
    assertContained(root, await realpath(path));
    return bytes.subarray(0, n);
  } finally { await handle.close(); }
}

export const digest = bytes => createHash('sha256').update(bytes).digest('hex');
export const decodeText = bytes => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);

export async function readWorkspaceText(root, path, limit = fileLimit) {
  return decodeText(await readWorkspaceBytes(root, path, limit));
}
