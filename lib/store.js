import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

const defaults = { model: '', effort: 'medium', mode: 'auto', auto: true, limit: 24000 };
export function fresh(settings = {}) {
  return { id: randomUUID(), settings: { ...defaults, ...settings }, turns: [], summary: '', covered: 0, usage: null };
}

export class Store {
  constructor(root, home = process.env.WRITER_HOME || join(homedir(), '.writing-agent')) {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(home, 'sessions.sqlite'));
    this.root = root;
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
    this.db.prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?)')
      .run(state.id, this.root, Date.now(), '', process.pid, JSON.stringify(state));
    this.release();
    this.active = state.id;
    this.save(state);
    return state;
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
    // Claim in one short transaction. A dead CLI cannot strand a session.
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare('SELECT owner,body FROM sessions WHERE id=?').get(id);
      if (row.owner && id !== this.active) {
        let live = true;
        try { process.kill(row.owner, 0); } catch (e) { if (e.code === 'ESRCH') live = false; }
        if (live) throw new Error('다른 CLI에서 이 세션을 사용하고 있습니다.');
      }
      const state = JSON.parse(row.body);
      if (this.active) this.db.prepare('UPDATE sessions SET owner=NULL WHERE id=? AND owner=?').run(this.active, process.pid);
      this.db.prepare('UPDATE sessions SET owner=? WHERE id=?').run(process.pid, id);
      this.db.exec('COMMIT');
      this.active = id;
      for (const turn of state.turns) {
        if (turn.status === 'running') turn.status = 'interrupted';
      }
      return state;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  save(state) {
    const result = this.db.prepare('UPDATE sessions SET updated=?,title=?,body=? WHERE id=? AND owner=?')
      .run(Date.now(), (state.turns[0]?.prompt ?? '').replace(/\s+/g, ' ').slice(0, 64), JSON.stringify(state), state.id, process.pid);
    if (result.changes !== 1) throw new Error('세션 저장 충돌');
  }
  release() {
    if (this.active) this.db.prepare('UPDATE sessions SET owner=NULL WHERE id=? AND owner=?').run(this.active, process.pid);
    this.active = null;
  }
  close() { this.release(); this.db.close(); }
}
