import { DatabaseSync } from './sqlite.js';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { acquireLock } from './locks.js';
import { homedir } from 'node:os';

const title = state => state.name || (state.turns[0]?.prompt ?? '').replace(/\s+/g, ' ').slice(0, 64);
export const DEFAULT_COMPACT_LIMIT = 200000;
const defaults = { model: '', fast: false, effort: 'medium', mode: 'auto', auto: true, limit: DEFAULT_COMPACT_LIMIT };
const previousCompactLimits = [24000, 150000];
// Older snapshots stored the number alone, including when it came from the default.
function limitSettings(limit, mode, version) {
  const inherited = mode === 'default' || limit == null || (!mode && limit === previousCompactLimits[version]);
  return { limit: inherited ? DEFAULT_COMPACT_LIMIT : limit, limitMode: inherited ? 'default' : 'custom' };
}

function decodeLimit(value) {
  return typeof value === 'number' ? limitSettings(value, undefined, 0)
    : limitSettings(value.tokens, value.mode, value.version);
}

function presetValue(name, value) {
  // Version 1 also tagged a text preset whose user-chosen name was "limit".
  return name === 'limit' && value?.version === 1 && typeof value.tokens === 'string' ? value.tokens : value;
}

export function fresh(settings = {}) {
  return { id: randomUUID(), compactDefaultsVersion: 2,
    settings: { ...defaults, ...settings, ...limitSettings(settings.limit, settings.limitMode, 2) },
    turns: [], summary: '', covered: 0, usage: null };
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
      );
      CREATE TABLE IF NOT EXISTS preferences (
        scope TEXT NOT NULL, name TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(scope,name)
      );`);
  }
  storedPreference(scope, name) {
    const row = this.db.prepare('SELECT value FROM preferences WHERE scope=? AND name=?').get(scope, name);
    return row && JSON.parse(row.value);
  }
  preference(scope, name) {
    const value = this.storedPreference(scope, name);
    if (scope.startsWith('presets:')) return presetValue(name, value);
    return name === 'limit' && value !== undefined ? decodeLimit(value).limit : value;
  }
  setPreferences(scope, values) {
    const set = this.db.prepare('INSERT INTO preferences VALUES (?,?,?) ON CONFLICT(scope,name) DO UPDATE SET value=excluded.value');
    const rawPreset = scope.startsWith('presets:');
    for (const [name, value] of Object.entries(values)) {
      if (!rawPreset && name === 'limitMode') continue;
      const saved = !rawPreset && name === 'limit' ? { tokens: value, version: 2, mode: values.limitMode ?? 'custom' } : value;
      set.run(scope, name, JSON.stringify(saved));
    }
  }
  preferences(scope) {
    return this.db.prepare('SELECT name,value FROM preferences WHERE scope=? ORDER BY name').all(scope)
      .map(row => [row.name, scope.startsWith('presets:') ? presetValue(row.name, JSON.parse(row.value)) : JSON.parse(row.value)]);
  }
  removePreference(scope, name) {
    return this.db.prepare('DELETE FROM preferences WHERE scope=? AND name=?').run(scope, name).changes > 0;
  }
  defaultsFor(scope, migrateLegacy = false) {
    if (migrateLegacy && !this.preference(scope, 'initialized')) {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        if (!this.preference(scope, 'initialized')) {
          // Old snapshots did not record a provider. Import those choices for the default proxy only.
          const previous = this.db.prepare(`SELECT json_extract(body,'$.settings') AS settings,
              json_extract(body,'$.compactDefaultsVersion') AS version
            FROM sessions WHERE json_extract(body,'$.settings.model') <> '' ORDER BY updated DESC,rowid DESC`).iterate();
          let latest = true;
          const seen = new Set();
          for (const row of previous) {
            const s = JSON.parse(row.settings);
            if (latest) {
              const inherited = { ...s, ...limitSettings(s.limit, s.limitMode, row.version ?? 0) };
              this.setPreferences(scope, inherited);
              latest = false;
            }
            if (!seen.has(s.model)) {
              this.setPreferences(scope, { ['effort:' + s.model]: s.effort });
              seen.add(s.model);
            }
          }
          this.setPreferences(scope, { initialized: true });
        }
        this.db.exec('COMMIT');
      } catch (e) { this.db.exec('ROLLBACK'); throw e; }
    }
    const result = {};
    for (const name of Object.keys(defaults)) {
      const value = this.storedPreference(scope, name);
      if (value === undefined) continue;
      if (name === 'limit') Object.assign(result, decodeLimit(value));
      else result[name] = value;
    }
    return result;
  }
  remember(state, scope, changes) {
    if (Object.hasOwn(changes, 'limit')) changes = { limitMode: 'custom', ...changes };
    const next = { ...state, settings: { ...state.settings, ...changes } };
    const values = { ...changes };
    if (Object.hasOwn(changes, 'effort') && next.settings.model) {
      values['effort:' + next.settings.model] = next.settings.effort;
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.save(next);
      this.setPreferences(scope, values);
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
    state.settings = next.settings;
  }
  list(archived = false) {
    return this.db.prepare(`SELECT id,title,updated FROM sessions
      WHERE root=? AND COALESCE(json_extract(body,'$.archived'),0)=? ORDER BY updated DESC,rowid DESC`)
      .all(this.root, Number(archived));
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
    const matches = prefix === 'last' ? this.list().slice(0, 1)
      : [...this.list(), ...this.list(true)].filter(row => row.id.startsWith(prefix));
    if (matches.length !== 1) throw new Error('세션이 없거나 ID가 모호합니다. writer sessions에서 확인하세요.');
    return matches[0].id;
  }
  snapshot(prefix) {
    const state = JSON.parse(this.db.prepare('SELECT body FROM sessions WHERE id=?').get(this.resolveId(prefix)).body);
    const version = state.compactDefaultsVersion ?? 0;
    Object.assign(state.settings, limitSettings(state.settings.limit, version < 2 ? undefined : state.settings.limitMode, version));
    state.compactDefaultsVersion = 2;
    return state;
  }
  open(prefix, { temporarySettings = false } = {}) {
    const id = this.resolveId(prefix);
    if (this.active === id) return this.snapshot(id);
    const opened = this.claim(id, () => {
      const state = this.snapshot(id);
      for (const turn of state.turns) {
        if (turn.status === 'running') turn.status = 'interrupted';
      }
      this.db.prepare('UPDATE sessions SET owner=? WHERE id=?').run(process.pid, id);
      return state;
    });
    if (temporarySettings) this.storedSettings = { ...opened.settings };
    return opened;
  }
  save(state) {
    if (state.id !== this.active) throw new Error('세션 저장 충돌');
    const persisted = this.storedSettings ? { ...state, settings: this.storedSettings } : state;
    const result = this.db.prepare('UPDATE sessions SET updated=?,title=?,body=? WHERE id=? AND owner=?')
      .run(Date.now(), title(state), JSON.stringify(persisted), state.id, process.pid);
    if (result.changes !== 1) throw new Error('세션 저장 충돌');
  }
  release() {
    if (this.active) this.db.prepare('UPDATE sessions SET owner=NULL WHERE id=? AND owner=?').run(this.active, process.pid);
    this.lock?.close();
    this.lock = null;
    this.storedSettings = null;
    this.active = null;
  }
  close() { this.release(); this.db.close(); }
}
