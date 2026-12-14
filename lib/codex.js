import { AsyncLocalStorage } from 'node:async_hooks';
import { once } from 'node:events';
import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { acquireLock } from './locks.js';
import { createInterface } from 'node:readline';
import spawn from 'cross-spawn';
import writer from '../package.json' with { type: 'json' };
import { createOpenAIOAuthTransport, deriveAccountId, deriveChatGptAccountIsFedRamp, parseJwtClaims } from '@openai-oauth/core';

export const CODEX_PROVIDER = 'codex';
const windows = process.platform === 'win32';
const authError = () => new Error('Codex 인증을 확인할 수 없습니다. writer login으로 ChatGPT에 로그인하세요.');

// Resolve one executable for the version, login and app-server. Never implicitly
// search the manuscript directory, even on Windows. cross-spawn handles npm .cmd shims.
export function findCodex() {
  const names = windows ? ['codex.exe', 'codex.cmd', 'codex.bat'] : ['codex'];
  for (const entry of (process.env.PATH || '').split(delimiter)) {
    const dir = windows ? entry.replace(/^"(.+)"$/, '$1') : entry;
    if (!isAbsolute(dir)) continue;
    for (const name of names) {
      const path = join(dir, name);
      try {
        if (!statSync(path, { throwIfNoEntry: false })?.isFile()) continue;
        accessSync(path, constants.X_OK);
        return path;
      } catch { /* Try the next PATH entry. */ }
    }
  }
}

// Resolve lazily so offline commands and proxy connections work without Codex.
let client;
async function getClient(signal) {
  signal?.throwIfAborted();
  if (client) return client;
  const cli = findCodex();
  if (!cli) throw new Error('PATH에서 Codex CLI를 찾을 수 없습니다. npm install --global @openai/codex 실행 후 codex --version으로 확인하세요.');
  const timeout = AbortSignal.timeout(5000);
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let output = '';
  try {
    const child = spawn(cli, ['--version'], {
      stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, signal: deadline, killSignal: 'SIGKILL',
    });
    child.stdout.setEncoding('utf8').on('data', chunk => { if (output.length < 4096) output += chunk; });
    const [code] = await once(child, 'close');
    if (code !== 0) output = '';
  } catch {
    signal?.throwIfAborted();
    output = '';
  }
  const version = output.match(/^(?:codex(?:-cli)?\s+)?(\d+\.\d+\.\d+)\b/im)?.[1];
  if (!version) throw new Error('Codex CLI 버전을 확인할 수 없습니다. codex --version 실행 결과와 PATH를 확인하세요.');
  const [major, minor] = version.split('.').map(Number);
  if (major === 0 && minor < 173) {
    throw new Error(`Codex CLI ${version}은 지원하지 않습니다. 0.173.0 이상으로 업데이트하세요.`);
  }
  return client ??= { cli, version, transport: createTransport(cli, version) };
}

export async function codexLogin(statusOnly) {
  const { cli } = await getClient();
  if (statusOnly) {
    await readSession(cli);
    process.stderr.write('Logged in using ChatGPT\n');
    return;
  }
  const child = spawn(cli, ['login'], { stdio: 'inherit' });
  const [code] = await once(child, 'close');
  process.exitCode = code ?? 1;
}

// Each app-server has its own refresh state. Serialize access across Writer
// processes that share a Codex store, including those using different WRITER_HOMEs.
async function readSession(cli, signal) {
  const timeout = AbortSignal.timeout(30000);
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const codexHome = process.env.CODEX_HOME || join(homedir(), '.codex');
  let lock;
  try {
    while (!lock) {
      deadline.throwIfAborted();
      try { lock = acquireLock(join(codexHome, 'writer-auth-locks'), 'session', 'Codex 인증을 사용 중입니다.'); }
      catch (error) {
        if (error.code !== 'WRITER_LOCK_BUSY') throw error;
        await delay(80, undefined, { signal: deadline });
      }
    }
    return await requestSession(cli, deadline);
  } catch {
    signal?.throwIfAborted();
    throw authError();
  } finally { lock?.close(); }
}

// The system Codex app-server reads the configured credential store and handles
// refresh. Its private stdio carries a bearer token and must never reach the terminal.
function requestSession(cli, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(cli, ['app-server', '--stdio'], {
      stdio: ['pipe', 'pipe', 'ignore'], detached: !windows, windowsHide: true,
    });
    const lines = createInterface({ input: child.stdout });
    let session, escalation, stopping = false;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      child.stdin.destroy();
      if (!child.pid) return;
      // An npm installation may keep a launcher between Writer and native Codex.
      if (windows) {
        const killer = spawn('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true });
        killer.on('error', () => child.kill());
      } else {
        const killGroup = sig => { try { process.kill(-child.pid, sig); } catch { /* already exited */ } };
        killGroup('SIGTERM');
        escalation = setTimeout(() => killGroup('SIGKILL'), 750);
      }
    };
    signal.addEventListener('abort', stop, { once: true });
    const send = (id, method, params) => child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
    child.stdin.on('error', stop);
    // Node emits 'close' after 'error'. Hold the lock until the pipes have closed.
    child.on('error', stop);
    child.once('close', code => {
      clearTimeout(escalation);
      signal.removeEventListener('abort', stop);
      lines.close();
      if (signal.aborted) reject(signal.reason);
      else if (!stopping && code === 0 && session) resolve(session);
      else reject(authError());
    });
    lines.on('line', line => {
      try {
        const { id, result, error } = JSON.parse(line);
        if (error) { stop(); return; }
        if (id === 1) {
          // Codex refreshes expired tokens automatically. Forcing refresh here
          // would rotate credentials on every model request.
          send(2, 'getAuthStatus', { includeToken: true, refreshToken: false });
        } else if (id === 2) {
          const accessToken = result?.authToken;
          const accountId = result?.authMethod === 'chatgpt' && deriveAccountId(accessToken);
          const expiresAt = parseJwtClaims(accessToken)?.exp;
          if (accountId && !(typeof expiresAt === 'number' && expiresAt * 1000 <= Date.now())) {
            session = { accessToken, accountId, isFedRamp: deriveChatGptAccountIsFedRamp(accessToken) };
          }
          child.stdin.end();
        }
      } catch { stop(); }
    });
    send(1, 'initialize', { clientInfo: { name: 'writer', version: writer.version } });
  });
}

// The transport invokes its auth callback without the caller's signal.
const requestSignal = new AsyncLocalStorage();
function createTransport(cli, version) {
  return createOpenAIOAuthTransport({
    auth: () => readSession(cli, requestSignal.getStore()), codexVersion: version, responsesState: false,
    fetch: (url, init) => {
      // The transport may fetch model metadata while preparing a response.
      const caller = requestSignal.getStore();
      const signal = init?.signal ?? (caller ? AbortSignal.any([caller, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000));
      return fetch(url, { ...init, redirect: 'error', signal });
    },
  });
}

export async function codexRequest(path, init) {
  const { transport, version } = await getClient(init.signal);
  // An explicit client_version requests the full catalog, including capabilities.
  if (path === '/models') path += '?client_version=' + encodeURIComponent(version);
  return requestSignal.run(init.signal, () => transport.request(path, init));
}

export function codexModels(signal) {
  return codexRequest('/models', { signal });
}
