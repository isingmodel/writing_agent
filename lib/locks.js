import { createHash } from 'node:crypto';
import { mkdirSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from './sqlite.js';

// A dedicated SQLite transaction is an OS-owned lock. Closing the connection or
// terminating the process releases it. Keep the small file so all owners lock the same inode.
export function acquireLock(directory, key, busyMessage, timeout = 0) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const info = lstatSync(directory);
  if (!info.isDirectory() || (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077)))) {
    throw new Error('잠금 폴더의 소유권 또는 접근 권한을 확인하세요.');
  }
  const name = createHash('sha256').update(key).digest('hex') + '.sqlite';
  const db = new DatabaseSync(join(directory, name));
  try {
    db.exec(`PRAGMA busy_timeout=${timeout}; BEGIN IMMEDIATE`);
    return db;
  } catch (error) {
    db.close();
    if (error.errcode === 5 || error.errcode === 6) {
      throw Object.assign(new Error(busyMessage, { cause: error }), { code: 'WRITER_LOCK_BUSY' });
    }
    throw error;
  }
}
