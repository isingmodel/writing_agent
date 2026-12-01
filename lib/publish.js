// Started with cwd set to the selected manuscript's parent. Use relative leaf names throughout
// so renaming an ancestor cannot redirect the final rename or cleanup into another directory.
import { randomUUID } from 'node:crypto';
import { link, lstat, open, realpath, rename, stat, unlink } from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import { basename, join } from 'node:path';
import { acquireLock } from './locks.js';
import { assertContained, readWorkspaceBytes, digest } from './manuscript.js';

async function publish({ root, name, dev, ino, version, data, limit, create }) {
  if (basename(name) !== name || ['.', '..', '.git'].includes(name.toLowerCase())) throw new Error('잘못된 원고 이름');
  const dir = await stat('.', { bigint: true });
  assertContained(root, await realpath('.'));
  if (String(dir.dev) !== dev || String(dir.ino) !== ino) throw new Error('작업 폴더가 변경되었습니다.');
  const key = [dev, ino, name.normalize('NFC').toLowerCase()].join(':');
  const lock = acquireLock(join(tmpdir(), 'writing-agent-edits-' + userInfo().uid), key,
    '다른 세션에서 원고를 수정 중입니다. 다시 읽어주세요.', 3000);
  try {
    const mode = create ? 0o666 : (await lstat(name)).mode & 0o777;
    const temp = '.writer-' + randomUUID();
    const handle = await open(temp, 'wx', mode);
    try {
      await handle.writeFile(Buffer.from(data, 'base64'));
      if (!create) await handle.chmod(mode);
      if (!create && digest(await readWorkspaceBytes(root, name, limit)) !== version) {
        throw new Error('승인 대기 중 원고가 변경되었습니다. 다시 읽어주세요.');
      }
      if (create) await link(temp, name);
      else await rename(temp, name);
    } finally {
      await handle.close();
      await unlink(temp).catch(e => { if (e.code !== 'ENOENT') throw e; });
    }
  } finally { lock.close(); }
}

try {
  const parts = [];
  for await (const bytes of process.stdin) parts.push(bytes);
  await publish(JSON.parse(Buffer.concat(parts).toString('utf8')));
} catch (e) {
  process.stdout.write(e.message);
  process.exitCode = 1;
}
