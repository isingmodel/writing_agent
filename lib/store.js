import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { acquireLock } from './locks.js';
import { homedir } from 'node:os';

const title = state => (state.turns[0]?.prompt ?? '').replace(/\s+/g, ' ').slice(0, 64);
const defaults = { model: '', effort: 'medium', mode: 'auto', auto: true, limit: 24000 };
export function fresh(settings = {}) {
  return { id: randomUUID(), settings: { ...defaults, ...settings }, turns: [], summary: '', covered: 0, usage: null };
}

export class Store {
  constructor(root, home = process.env.WRITER_HOME || join(homedir(), '.writing-agent')) {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(home, 'sessions.sqlite'));
    this.root = root;
    this.lockDir = join(home, 'session-locks');
    this.db.exec(`PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY, root TEXT NOT NULL, updated INTEGER NOT NULL,
        title TEXT NOT NULL, owner INTEGER, body TEXT NOT NULL
      );`);
  }
  list() {
    return this.db.prepare('SELECT id,title,updated FROM sessions WHERE root=? ORDER BY updated DESC,rowid DESC').all(this.root);
  }
  create(state = fresh()) {
    return this.claim(state.id, () => {
      this.db.prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?)')
        .run(state.id, this.root, Date.now(), title(state), process.pid, JSON.stringify(state));
      return state;
    });
  }
  claim(id, load) {
    const lock = acquireLock(this.lockDir, id, '다른 CLI에서 이 세션을 사용하고 있습니다.');
    try {
      const state = load();
      this.release();
      this.active = id;
      this.lock = lock;
      return state;
    } catch (error) { lock.close(); throw error; }
  }
  resolveId(prefix) {
    const all = this.list();
    const matches = prefix === 'last' ? all.slice(0, 1) : all.filter(row => row.id.startsWith(prefix));
    if (matches.length !== 1) throw new Error('세션이 없거나 ID가 모호합니다. writer sessions에서 확인하세요.');
    return matches[0].id;
  }
  snapshot(prefix) {
    return JSON.parse(this.db.prepare('SELECT body FROM sessions WHERE id=?').get(this.resolveId(prefix)).body);
  }
  open(prefix) {
    const id = this.resolveId(prefix);
    if (this.active === id) return this.snapshot(id);
    return this.claim(id, () => {
      const state = this.snapshot(id);
      for (const turn of state.turns) {
        if (turn.status === 'running') turn.status = 'interrupted';
      }
      this.db.prepare('UPDATE sessions SET owner=? WHERE id=?').run(process.pid, id);
      return state;
    });
  }
  save(state) {
    if (state.id !== this.active) throw new Error('세션 저장 충돌');
    const result = this.db.prepare('UPDATE sessions SET updated=?,title=?,body=? WHERE id=? AND owner=?')
      .run(Date.now(), title(state), JSON.stringify(state), state.id, process.pid);
    if (result.changes !== 1) throw new Error('세션 저장 충돌');
  }
  release() {
    if (this.active) this.db.prepare('UPDATE sessions SET owner=NULL WHERE id=? AND owner=?').run(this.active, process.pid);
    this.lock?.close();
    this.lock = null;
    this.active = null;
  }
  close() { this.release(); this.db.close(); }
}
