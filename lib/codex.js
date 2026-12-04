import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { acquireLock } from './locks.js';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import codex from '@openai/codex/package.json' with { type: 'json' };
import writer from '../package.json' with { type: 'json' };
import { createOpenAIOAuthTransport, deriveAccountId, deriveChatGptAccountIsFedRamp, parseJwtClaims } from '@openai-oauth/core';

export const CODEX_PROVIDER = 'codex';
const cli = fileURLToPath(import.meta.resolve('@openai/codex/bin/codex.js'));
const authError = () => new Error('Codex 인증을 확인할 수 없습니다. writer login으로 ChatGPT에 로그인하세요.');

export async function codexLogin(statusOnly) {
  if (statusOnly) {
    await readSession();
    process.stderr.write('Logged in using ChatGPT\n');
    return;
  }
  const child = spawn(process.execPath, [cli, 'login'], { stdio: 'inherit' });
  const [code] = await once(child, 'close');
  process.exitCode = code ?? 1;
}

// Each app-server has its own refresh state. Serialize access across Writer
// processes that share a Codex store, including those using different WRITER_HOMEs.
async function readSession(signal) {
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
    return await requestSession(deadline);
  } catch {
    signal?.throwIfAborted();
    throw authError();
  } finally { lock?.close(); }
}

// The bundled Codex app-server reads the configured credential store and handles
// refresh. Its private stdio carries a bearer token and must never reach the terminal.
function requestSession(signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const windows = process.platform === 'win32';
    const child = spawn(process.execPath, [cli, 'app-server', '--stdio'], {
      stdio: ['pipe', 'pipe', 'ignore'], detached: !windows, windowsHide: true,
    });
    const lines = createInterface({ input: child.stdout });
    let session, escalation, stopping = false;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      child.stdin.destroy();
      if (!child.pid) return;
      // Older Node versions keep a JS launcher between Writer and native Codex.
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
const transport = createOpenAIOAuthTransport({
  auth: () => readSession(requestSignal.getStore()), codexVersion: codex.version, responsesState: false,
  fetch: (url, init) => {
    // The transport may fetch model metadata while preparing a response.
    const caller = requestSignal.getStore();
    const signal = init?.signal ?? (caller ? AbortSignal.any([caller, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000));
    return fetch(url, { ...init, redirect: 'error', signal });
  },
});

export function codexRequest(path, init) {
  return requestSignal.run(init.signal, () => transport.request(path, init));
}

export function codexModels(signal) {
  return codexRequest('/models?client_version=' + encodeURIComponent(codex.version), { signal });
}
