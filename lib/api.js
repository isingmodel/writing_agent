import { isFastTier, modelMetadata } from './model-catalog.js';
import { CODEX_PROVIDER, codexModels, codexRequest } from './codex.js';
import { spawn } from 'node:child_process';

export const DEFAULT_URL = 'http://127.0.0.1:10531/v1';

export function endpoint(value = DEFAULT_URL) {
  const url = new URL(value);
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
      || url.username || url.password || url.search || url.hash) {
    throw new Error('프록시 주소는 로컬 HTTP 주소여야 합니다.');
  }
  return url.href.replace(/\/$/u, '');
}

export function oauth(args, logOnly = false, signal) {
  // On Windows npx is a .cmd shim. All arguments here are application constants.
  const windows = process.platform === 'win32';
  return new Promise((resolve, reject) => {
    const child = spawn(windows ? 'npx.cmd' : 'npx', ['--yes', 'openai-oauth@2.0.0', ...args], {
      signal, shell: windows, stdio: ['inherit', logOnly ? 2 : 1, 2],
    });
    child.once('error', reject);
    child.once('exit', (code) => code === 0 ? resolve() : reject(new Error('openai-oauth 실행 실패. writer login으로 인증을 확인하세요.')));
  });
}

function isTierRefusal(error, detail = error?.message ?? '') {
  return error?.param === 'service_tier' ||
    /^(?:invalid|unsupported|unavailable)_service_tier$|^service_tier_(?:unavailable|not_supported|not_allowed|not_available|not_eligible|not_enabled)$/i.test(error?.code ?? '') ||
    /(?:fast|priority|service_tier|service tier).*(?:unsupported|unavailable|not supported|not enabled|not available|not eligible|not allowed)|(?:unsupported|not supported|invalid).*service_tier/i.test(detail);
}

function rejectsHostedLimit(reason, detail) {
  return reason?.code === 'unsupported_parameter' && reason.param === 'max_tool_calls'
    || /unsupported parameter:\s*['"]?max_tool_calls\b/i.test(detail);
}

function failedResponse(reason, fallback) {
  const error = new Error(reason?.message || fallback);
  error.code = reason?.code;
  error.contextOverflow = reason?.code === 'context_length_exceeded';
  error.fastUnavailable = isTierRefusal(reason, error.message);
  error.hostedLimitUnsupported = rejectsHostedLimit(reason, error.message);
  return error;
}

async function checked(response, provider) {
  if (!response.ok) {
    const raw = (await response.text()).slice(0, 1600);
    let detail = raw, reason;
    try {
      const json = JSON.parse(raw);
      reason = json.error;
      detail = reason?.message || json.detail || raw;
    } catch {}
    const source = provider === CODEX_PROVIDER ? 'Codex' : 'OAuth 프록시';
    const hint = provider === CODEX_PROVIDER && response.status === 401 ? ' writer login으로 다시 로그인하세요.' : '';
    const error = new Error(`${source} HTTP ${response.status}: ${detail}${hint}`);
    error.hostedLimitUnsupported = [400, 422].includes(response.status) && rejectsHostedLimit(reason, detail);
    error.httpStatus = response.status;
    error.code = reason?.code;
    error.fastUnavailable = [400, 403, 422].includes(response.status) && isTierRefusal(reason, detail);
    error.contextOverflow = /context_length_exceeded|context window|maximum context length/i.test(raw);
    throw error;
  }
  return response;
}

export async function models(url, autoStart, signal) {
  const deadline = () => signal ? AbortSignal.any([signal, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000);
  if (url === CODEX_PROVIDER) {
    const response = await checked(await codexModels(deadline()), url);
    const { models } = await response.json();
    const entries = (Array.isArray(models) ? models : []).filter(entry => typeof entry?.slug === 'string'
      && !/^(gpt-image|dall-e)/i.test(entry.slug) && entry.supported_in_api !== false
      && (entry.visibility === undefined || entry.visibility === 'list'));
    if (!entries.length) throw new Error('Codex에서 사용 가능한 텍스트 모델을 찾을 수 없습니다.');
    return new Map(entries.map(entry => [entry.slug, modelMetadata({ ...entry, id: entry.slug })]));
  }
  const list = () => fetch(url + '/models', { redirect: 'error', signal: deadline() });
  let response;
  try { response = await list(); }
  catch (error) {
    signal?.throwIfAborted();
    if (!autoStart || error.cause?.code !== 'ECONNREFUSED' || url !== DEFAULT_URL) {
      throw new Error(`모델 목록 연결 실패 (${url}). npx openai-oauth 실행 상태를 확인하세요.`, { cause: error });
    }
    await oauth(['--detach', '--host', '127.0.0.1'], true, signal);
    response = await list();
  }
  const body = await (await checked(response)).json();
  const entries = Array.isArray(body.data) ? body.data.filter(entry =>
    typeof entry?.id === 'string' && !/^(gpt-image|dall-e)/i.test(entry.id)) : [];
  if (!entries.length) throw new Error('프록시가 사용 가능한 텍스트 모델을 반환하지 않았습니다.');
  return new Map(entries.map(entry => [entry.id, modelMetadata(entry)]));
}

function request(url, path, init) {
  return url === CODEX_PROVIDER ? codexRequest(path, init) : fetch(url + path, init);
}

// Standard Responses providers may expose preflight counts. Old OAuth proxies
// return 404; remember that per CLI process, and retain offline BPE fallback.
export function inputCounter(url) {
  let supported = true;
  return async (body, signal) => {
    if (!supported) return null;
    try {
      const { service_tier: _tier, max_tool_calls: _toolLimit, ...input } = body;
      const response = await request(url, '/responses/input_tokens', {
        method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input), signal: AbortSignal.any([signal, AbortSignal.timeout(4000)]),
      });
      if (!response.ok) {
        if ([404, 405, 501].includes(response.status)) supported = false;
        await response.body?.cancel();
        return null;
      }
      const { input_tokens } = await response.json();
      return Number.isSafeInteger(input_tokens) && input_tokens > 0 ? input_tokens : null;
    } catch { signal.throwIfAborted(); return null; }
  };
}

async function* events(stream) {
  const decoder = new TextDecoder();
  let buffer = '';
  let data = [];
  for await (const bytes of stream) {
    buffer += decoder.decode(bytes, { stream: true });
    let end;
    while ((end = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, end).replace(/\r$/, '');
      buffer = buffer.slice(end + 1);
      if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
      if (!line && data.length) { yield data.join('\n'); data = []; }
    }
  }
  buffer += decoder.decode();
  if (buffer.startsWith('data:')) data.push(buffer.slice(5).trimStart());
  if (data.length) yield data.join('\n');
}

export function answerText(output) {
  return output.filter(item => item.type === 'message').flatMap(item =>
    item.content.map(part => part.text ?? part.refusal ?? '')).join('');
}

export async function respond(url, body, signal, onText = () => {}) {
  const headers = { 'Content-Type': 'application/json', Accept: 'text/event-stream' };
  if (url === CODEX_PROVIDER && typeof body.model === 'string' && /^[\w.:/-]+$/u.test(body.model)) {
    const tier = isFastTier(body.service_tier) ? ';tier=' + body.service_tier : '';
    headers['x-codex-routing-hint'] = 'model=' + body.model + tier;
  }
  const response = await checked(await request(url, '/responses', {
    method: 'POST', redirect: 'error', headers,
    body: JSON.stringify({ ...body, store: false, stream: true, include: ['reasoning.encrypted_content'] }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(600000)]),
  }), url);
  let result;
  const emitted = new Map();
  const phases = new Map();
  const completedItems = new Map();
  function reconcile(index, item) {
    if (item.type !== 'message') return;
    for (const [part, content] of item.content.entries()) {
      const text = content.text ?? content.refusal ?? '';
      const key = index + ':' + part;
      const sent = emitted.get(key) ?? '';
      if (text && text !== sent) {
        onText(text.startsWith(sent) ? text.slice(sent.length) : '\n' + text, item.phase ?? phases.get(index));
        emitted.set(key, text);
      }
    }
  }
  // Some proxy versions label an SSE body as application/json. Inspect the wire format.
  const chunks = response.body[Symbol.asyncIterator]();
  const first = [];
  let prefix = '';
  while (!prefix.trim()) {
    const part = await chunks.next();
    if (part.done) throw new Error('서버가 빈 응답을 반환했습니다.');
    first.push(part.value);
    prefix += Buffer.from(part.value).toString('utf8');
  }
  async function* bytes() {
    try { yield* first; yield* chunks; }
    finally { await chunks.return?.(); }
  }
  if (prefix.trimStart().startsWith('{')) {
    const parts = [];
    for await (const part of bytes()) parts.push(part);
    result = JSON.parse(Buffer.concat(parts).toString('utf8'));
  } else {
    for await (const raw of events(bytes())) {
      if (raw === '[DONE]') break;
      const event = JSON.parse(raw);
      if (event.type === 'response.output_item.added') phases.set(event.output_index, event.item?.phase);
      if (event.type === 'response.output_text.delta' || event.type === 'response.refusal.delta') {
        const index = event.output_index ?? 0, part = event.content_index ?? 0;
        const key = index + ':' + part;
        emitted.set(key, (emitted.get(key) ?? '') + event.delta);
        onText(event.delta, phases.get(index));
      }
      if (event.type === 'response.output_item.done' && event.item && Number.isInteger(event.output_index)) {
        completedItems.set(event.output_index, event.item);
        reconcile(event.output_index, event.item);
      }
      if (event.type === 'response.completed') { result = event.response; break; }
      if (['error', 'response.failed', 'response.incomplete'].includes(event.type)) {
        const reason = event.response?.error ?? event.error ?? event;
        throw failedResponse(reason, event.response?.incomplete_details?.reason || event.type);
      }
    }
  }
  if (result?.status === 'failed' || result?.status === 'incomplete') {
    throw failedResponse(result.error, result.incomplete_details?.reason || result.status);
  }
  if (result && completedItems.size) {
    // The live gateway may send output_item.done followed by response.completed with output: [].
    for (const [index, item] of (result.output ?? []).entries()) completedItems.set(index, item);
    const ordered = [...completedItems.entries()].sort(([a], [b]) => a - b);
    result.output = ordered.map(([, item]) => item);
    for (const [index, item] of ordered) reconcile(index, item);
  }
  if (!Array.isArray(result?.output) || (result.status && result.status !== 'completed')) {
    throw new Error('완료된 응답을 받기 전에 연결이 종료되었습니다.');
  }
  if (!completedItems.size) for (const [index, item] of result.output.entries()) reconcile(index, item);
  return result;
}
