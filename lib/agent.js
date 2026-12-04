import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tokens, chunks, halves, itemTokens, measure } from './tokens.js';
import { isFastTier } from './model-catalog.js';
import { CODEX_PROVIDER } from './codex.js';
import { respond, answerText } from './api.js';
import { definitions } from './tools.js';
import { readWorkspaceText } from './manuscript.js';
import { goalProgress, goalTool } from './goals.js';
import { commandTool, runCommand } from './command.js';

export const MAX_TOOL_CALLS = 400;
const budgetError = `한 턴의 도구 호출 한도(${MAX_TOOL_CALLS}회)에 도달했습니다.`;

const writer = await readFile(new URL('../prompts/writer.md', import.meta.url), 'utf8');
const summarizer = await readFile(new URL('../prompts/compact.md', import.meta.url), 'utf8');
export const modes = {
  auto: 'Follow the requested editorial task.',
  draft: 'Draft the manuscript in the requested form and voice.',
  edit: 'Edit within the requested scope and preserve the author’s voice.',
  critique: 'Give grounded editorial feedback before proposing rewrites.',
  outline: 'Develop an outline showing the progression of scenes or arguments.',
};
export const efforts = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

export async function instructions(root) {
  let result = writer;
  for (const file of ['AGENTS.md', 'STYLE.md']) {
    try {
      const path = join(root, file);
      const info = await lstat(path);
      if (!info.isFile()) continue;
      if (info.size > 128 * 1024) throw new Error(file + ' 지침이 128 KiB를 초과합니다.');
      const data = await readWorkspaceText(root, path, 128 * 1024);
      result += '\n\nProject guidance (' + file + '):\n' + data;
    } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
  return result;
}

const message = (role, content) => ({ role, content });

function groups(state) {
  return state.turns.flatMap((turn, i) => {
    const entries = [{ turn: i + 1, items: [message('user', turn.prompt)] }];
    for (const item of turn.items) {
      if (item.role === 'user') entries.push({ turn: i + 1, items: [item] });
      else if (item.type === 'function_call_output') entries.at(-1).items.push(item);
      else if (entries.at(-1).items[0].role === 'user' || entries.at(-1).items.at(-1).type === 'function_call_output') {
        entries.push({ turn: i + 1, items: [item] });
      } else entries.at(-1).items.push(item);
    }
    if (turn.status === 'interrupted') entries.push({ turn: i + 1, items: [
      ...(turn.partial ? [message('assistant', turn.partial)] : []),
      message('developer', 'This turn was interrupted. Consult recorded tool results and current files before repeating any action.'),
    ] });
    return entries;
  });
}
function memory(state) {
  return state.summary ? [message('user', 'Previous conversation notes. Retrieve exact manuscripts with read_turn.\n' + state.summary)] : [];
}
function summaryMaterial(group) {
  const material = group.items.filter(i => i.type !== 'reasoning').map(i =>
    typeof i.content === 'string' ? i.role + ':\n' + i.content : JSON.stringify(i));
  return 'Turn ' + group.turn + '\n' + material.join('\n');
}

function excerpt(text, budget, tail = false) {
  while (tokens(text) > budget) text = halves(text)[tail ? 1 : 0];
  return text;
}
function activeBrief(turn, number, limit) {
  const budget = Math.max(64, Math.min(384, Math.floor(limit / 10)));
  if (tokens(turn.prompt) <= 2 * budget) return turn.prompt;
  return excerpt(turn.prompt, budget) + '\n[… full original: read_turn ' + number + '; use query to locate a record, name or quote …]\n' + excerpt(turn.prompt, budget, true);
}
function receipts(coveredGroups) {
  const files = new Map(), others = [];
  for (const group of coveredGroups) {
    const calls = new Map(group.items.filter(i => i.type === 'function_call').map(i => [i.call_id, i]));
    for (const item of group.items) {
      const call = calls.get(item.call_id);
      if (!call || item.type !== 'function_call_output') continue;
      if (['read_file', 'edit_file', 'write_file'].includes(call.name)) {
        let path;
        try { path = JSON.parse(call.arguments).path; } catch {}
        const key = call.name + ':' + (path ?? call.call_id);
        files.delete(key);
        files.set(key, { call, item });
      } else others.push({ call, item });
    }
  }
  return [...Array.from(files.values()).slice(-4), ...others.slice(-2)].map(({ call, item }) =>
    call.name + ' ' + excerpt(call.arguments, 96) + ' => ' + excerpt(item.output, 192)).join('\n');
}
const fmt = n => n.toLocaleString('en-US');
function toolLabel(name, args) {
  const actions = { read_file: '파일 읽기', edit_file: '파일 수정', write_file: '파일 생성', list_files: '폴더 열기' };
  if (actions[name]) return actions[name] + ' · ' + args.path;
  if (name === 'read_turn') return (args.query ? '원문 검색' : '원문 조회') + ' · 턴 ' + args.turn + ' · 위치 ' + (args.offset ?? 0);
  if (name === 'run_command') return '명령 실행 · ' + args.program;
  return name;
}

export class Agent {
  constructor(options) { Object.assign(this, options); }
  hostedLimitRefusals = new Set();
  get tools() {
    const specs = [...definitions, ...[...this.extensions.tools.values()].map(t => t.definition)];
    if (this.commands) specs.push(commandTool);
    if (this.goal?.status === 'active') specs.push(goalTool);
    if (this.search) specs.push({ type: 'web_search' });
    return specs;
  }
  base(state) {
    return { model: state.settings.model, reasoning: { effort: state.settings.effort },
      ...(this.serviceTier ? { service_tier: this.serviceTier } : {}) };
  }
  body(state, history = groups(state), checkpoint = state) {
    const input = memory(checkpoint);
    const current = state.turns.at(-1);
    if (current?.status === 'running') {
      const start = history.findIndex(g => g.turn === state.turns.length);
      if (checkpoint.covered > start) {
        input.push(message('user', activeBrief(current, state.turns.length, state.settings.limit)));
        const covered = history.slice(start, checkpoint.covered);
        const steers = covered.flatMap(group => group.items.filter(item => item.role === 'user')).slice(1);
        for (const steer of steers.slice(-2)) input.push(message('user', excerpt(steer.content, 512)));
        const completed = receipts(covered);
        if (completed) input.push(message('user', 'These tools already ran for this request. Use the recorded results; re-read only for missing details:\n' + completed));
      }
    }
    input.push(...history.slice(checkpoint.covered).flatMap(g => g.items));
    const tools = this.hostedLimitRefusals.has(state.settings.model) ? this.tools.filter(t => t.type !== 'web_search') : this.tools;
    return { ...this.base(state), instructions: this.guidance + '\n\n' + modes[state.settings.mode], tools, input };
  }
  context(state) { return measure(this.body(state), state); }

  async request(body, signal, label, onText) {
    this.notice(label);
    const start = Date.now();
    let lastVisible = start;
    const timer = setInterval(() => {
      const now = Date.now();
      if (now - lastVisible >= 10000) {
        this.notice(label + ' · 경과 ' + Math.floor((now - start) / 1000) + '초');
        lastVisible = now;
      }
    }, 10000);
    timer.unref();
    let shown = false;
    const receive = (delta, phase) => {
      if (onText && delta) shown = true;
      if (onText && (this.streaming || phase === 'commentary')) lastVisible = Date.now();
      onText?.(delta, phase);
    };
    try {
      let response;
      try {
        response = await respond(this.url, body, signal, receive);
      } catch (error) {
        if (shown || !isFastTier(body.service_tier) || !error.fastUnavailable) throw error;
        this.serviceTier = 'default';
        this.notice('Fast 등급을 사용할 수 없어 Standard로 다시 요청합니다.');
        response = await respond(this.url, { ...body, service_tier: 'default' }, signal, receive);
      }
      if (this.url !== CODEX_PROVIDER && isFastTier(this.serviceTier) && response.service_tier && !isFastTier(response.service_tier)) {
        this.serviceTier = 'default';
        this.notice('Fast 요청의 서버 보고값 · ' + response.service_tier + '. 이후 요청은 Standard로 진행합니다.');
      }
      return response;
    } finally { clearInterval(timer); }
  }

  async compact(state, signal, reason = 'manual', before = this.context(state)) {
    const history = groups(state);
    const limit = state.settings.limit;
    let end = history.length;
    if (reason === 'auto') {
      // Keep recent complete call/result groups together, as far as the token budget permits.
      let remaining = Math.min(6000, Math.floor(limit * 0.35));
      while (end > state.covered) {
        const cost = history[end - 1].items.reduce((n, item) => n + itemTokens(item), 0);
        const latestResult = end === history.length && history[end - 1].items.some(item => item.type === 'function_call_output');
        if (!latestResult && cost > remaining) break;
        remaining -= cost;
        end--;
      }
      const previous = state.compactAttempt;
      if (previous?.count >= limit && previous.limit === limit && previous.model === state.settings.model && previous.end <= end
          && before.count < previous.count + Math.min(4096, Math.ceil(limit / 10))) return false;
    }
    if (end <= state.covered && !(reason === 'overflow' && state.summary)) return false;
    const checkpoint = { covered: end, summary: '' };
    const candidateSize = () => {
      // Once history is replaced, the old server calibration no longer describes this prefix.
      return measure(this.body(state, history, checkpoint), checkpoint).local;
    };
    const minimum = reason === 'auto' ? Math.max(1, Math.min(1024, Math.floor(limit / 20))) : 1;
    if (reason === 'auto' && Math.min(before.local, before.count) - candidateSize() < minimum) return false;

    const turn = state.turns.at(-1);
    const brief = turn?.status === 'running' ? activeBrief(turn, state.turns.length, limit) : '';
    const guidance = summarizer + (brief ? '\nCurrent editorial request (excerpt):\n' + brief : '');
    const additional = history.slice(state.covered, end).map(summaryMaterial).join('\n');
    let material = [state.summary && 'Prior handoff:\n' + state.summary, additional].filter(Boolean).join('\n\n');
    const budget = Math.max(256, Math.min(16000, limit) - tokens(guidance) - 512);
    let summary;
    // Treat the old checkpoint as recoverable source too. A resumed model may
    // have a smaller context window than the one that wrote the previous handoff.
    for (;;) {
      const parts = chunks(material, budget);
      const partials = [];
      summary = '';
      for (let i = 0; i < parts.length;) {
        const part = parts[i];
        if (summary && tokens(summary) + tokens(part) > budget) {
          partials.push(summary);
          summary = '';
        }
        const content = 'Prior handoff:\n' + summary + '\n\nAdditional material:\n' + part;
        try {
          const result = await this.request({ ...this.base(state), instructions: guidance, input: [message('user', content)] },
            signal, `문맥 압축 중 · ${i + 1}/${parts.length} · 입력 ${fmt(before.count)}토큰 (${before.source})`);
          summary = answerText(result.output).trim();
          if (!summary) throw new Error('압축 요약이 비어 있습니다. 원래 문맥을 유지합니다.');
          i++;
        } catch (error) {
          if (!error.contextOverflow) throw error;
          if (summary) { partials.push(summary); summary = ''; continue; }
          if (tokens(part) <= 32) throw error;
          parts.splice(i, 1, ...halves(part));
        }
      }
      if (!partials.length) break;
      const merged = [...partials, summary].join('\n\n');
      if (tokens(merged) >= tokens(material)) {
        state.compactAttempt = { limit, model: state.settings.model, end, count: before.count };
        this.store.save(state);
        this.notice('문맥 압축 생략 · 요약으로 확보되는 공간이 부족합니다.');
        return false;
      }
      material = merged;
    }
    checkpoint.summary = summary;
    const localAfter = candidateSize();
    let after = localAfter;
    if (before.source === 'server' && this.countInput) {
      after = await this.countInput(this.body(state, history, checkpoint), signal) ?? after;
    }
    if (before.count - after < minimum || before.local - localAfter < minimum) {
      state.compactAttempt = { limit, model: state.settings.model, end, count: before.count };
      this.store.save(state);
      this.notice('문맥 압축 생략 · 요약으로 확보되는 공간이 부족합니다.');
      return false;
    }
    if (turn?.status === 'running') turn.compactions = (turn.compactions ?? 0) + 1;
    state.summary = summary;
    state.covered = end;
    state.tokenAnchor = null;
    state.compactAttempt = { limit, model: state.settings.model, end, count: after };
    this.store.save(state);
    this.notice(`문맥 압축 완료 · ${fmt(before.count)} → 약 ${fmt(after)} 입력 토큰 · 원문 /show ${state.turns.length}`);
    return true;
  }
  takeSteering(turn, steering, pending = []) {
    const inputs = steering();
    if (!inputs.length) return false;
    for (const item of pending) item.output = JSON.stringify({ error: 'Skipped because the user updated the request.' });
    for (const text of inputs) turn.items.push(message('user', text));
    this.notice('보충 지시 반영');
    return true;
  }
  async turn(state, prompt, signal, onText, steering = () => []) {
    const requestedTier = this.serviceTier ?? null;
    const turn = { prompt, mode: state.settings.mode, items: [], patches: [], status: 'running' };
    state.turns.push(turn);
    this.store.save(state);
    const toolContext = { state, signal, permission: this.permission, folderPermission: root => this.store.preference('workspace:' + root, 'permission'), confirm: this.confirm, allowMcp: this.allowMcp };
    let used = 0;
    const nextBody = () => {
      const body = this.body(state);
      if (used >= MAX_TOOL_CALLS) {
        body.tools = [];
        body.tool_choice = 'none';
        body.instructions += '\nThe tool budget is exhausted. Give a final answer using recorded results. Identify any unfinished work.';
      } else if (this.search && !this.hostedLimitRefusals.has(state.settings.model)) {
        body.max_tool_calls = MAX_TOOL_CALLS - used;
      } else if (this.search) {
        body.instructions += '\nHosted web search is unavailable on this connection because it cannot enforce the remaining tool budget. Use available sources and disclose any missing research.';
      }
      return body;
    };
    try {
      for (;;) {
        signal.throwIfAborted();
        if (this.takeSteering(turn, steering)) this.store.save(state);
        const finalOnly = used >= MAX_TOOL_CALLS;
        let body = nextBody();
        let size = measure(body, state);
        if (state.settings.auto && size.count >= state.settings.limit * 0.9 && this.countInput) {
          const exact = await this.countInput(body, signal);
          if (exact !== null) size = { ...size, count: exact, source: 'server' };
        }
        if (state.settings.auto && size.count >= state.settings.limit && await this.compact(state, signal, 'auto', size)) {
          body = nextBody();
          size = measure(body, state);
        }
        let partial = '';
        const receive = (delta, phase) => { partial += delta; onText(delta, phase); };
        const request = async () => {
          const label = `모델 응답 대기 · 입력 ${fmt(size.count)}토큰 (${size.source})`;
          try { return await this.request(body, signal, label, receive); }
          catch (error) {
            // A provider that rejects the cap must not receive an uncapped
            // web-search retry. Keep the locally budgeted tools available.
            if (partial || !body.max_tool_calls || !error.hostedLimitUnsupported) throw error;
            this.hostedLimitRefusals.add(state.settings.model);
            this.notice('이 연결은 웹 검색 호출 한도를 지원하지 않습니다. 서버 웹 검색을 제외하고 계속합니다.');
            body = nextBody();
            return this.request(body, signal, label, receive);
          }
        };
        let result;
        try { result = await request(); }
        catch (e) {
          if (partial) turn.partial = partial;
          if (partial || !e.contextOverflow || !state.settings.auto || !await this.compact(state, signal, 'overflow', size)) throw e;
          body = nextBody();
          size = measure(body, state);
          try { result = await request(); }
          catch (retryError) { if (partial) turn.partial = partial; throw retryError; }
        }
        turn.serviceTier = result.service_tier ?? null;
        state.lastServiceTier = { model: body.model, provider: this.url, requested: requestedTier, tier: turn.serviceTier };
        if (this.url === CODEX_PROVIDER) state.lastServiceTier.sent = this.serviceTier ?? null;
        const usage = result.usage;
        state.usage = usage ? {
          input_tokens: usage.input_tokens, output_tokens: usage.output_tokens, total_tokens: usage.total_tokens,
          cached_tokens: usage.input_tokens_details?.cached_tokens,
          service_tier: result.service_tier,
          model: body.model,
        } : null;
        state.tokenAnchor = Number.isSafeInteger(usage?.input_tokens) ? {
          model: body.model, covered: state.covered, local: size.local, actual: usage.input_tokens,
        } : null;
        // Stateless replay: retain encrypted reasoning and actual tool arguments/results, never item_reference.
        const output = result.output.filter(i => i.type !== 'reasoning' || i.encrypted_content);
        turn.items.push(...output);
        const searches = output.filter(item => item.type === 'web_search_call');
        used += searches.length;
        turn.toolCalls = used;
        for (const search of searches) {
          const phase = search.status === 'completed' ? 'done' : search.status === 'failed' ? 'failed' : 'unknown';
          this.notice('웹 검색 · ' + (phase === 'done' ? '완료' : phase === 'failed' ? '실패' : '결과 미확인'), {
            id: search.id, phase, name: 'web_search', label: '웹 검색', target: '웹 검색',
            error: search.status ?? '결과 미확인',
          });
        }
        const calls = output.filter(i => i.type === 'function_call');
        if (!calls.length) {
          if (used > MAX_TOOL_CALLS) throw new Error(budgetError + ' 서버가 보고한 웹 검색이 남은 한도를 초과했습니다.');
          if (this.takeSteering(turn, steering)) { this.store.save(state); continue; }
          const final = answerText(output.filter(item => item.type === 'message' && item.phase !== 'commentary'));
          if (!final.trim()) throw new Error('모델이 최종 답변이나 도구 호출을 반환하지 않았습니다.');
          turn.status = 'done';
          return final;
        }
        // Persist an explicit unknown outcome before invoking tools, including on unexpected process exit.
        const pending = calls.map(call => ({ type: 'function_call_output', call_id: call.call_id,
          output: 'Execution interrupted. Inspect current state before retrying.' }));
        turn.items.push(...pending);
        this.store.save(state);
        if (finalOnly || used > MAX_TOOL_CALLS) {
          for (const skipped of pending) skipped.output = JSON.stringify({ error: budgetError });
          this.store.save(state);
          throw new Error(budgetError);
        }
        for (const [i, call] of calls.entries()) {
          signal.throwIfAborted();
          if (this.takeSteering(turn, steering, pending.slice(i))) { this.store.save(state); break; }
          if (used >= MAX_TOOL_CALLS) {
            for (const skipped of pending.slice(i)) skipped.output = JSON.stringify({ error: budgetError });
            this.store.save(state);
            break;
          }
          used++;
          turn.toolCalls = used;
          let label = call.name, target, completion, description;
          const start = Date.now();
          try {
            const args = JSON.parse(call.arguments);
            const extension = this.extensions.tools.get(call.name);
            label = extension ? extension.server + '/' + extension.name : toolLabel(call.name, args);
            if (extension) (turn.toolNames ??= {})[call.name] = label;
            target = args.path || (call.name === 'run_command' ? args.program : call.name === 'read_turn' ? '턴 ' + args.turn : label);
            this.notice(label + ' · 시작', { id: call.call_id, phase: 'start', name: call.name, label, target });
            let patch;
            let value;
            if (extension) value = await this.extensions.call(extension, args, toolContext);
            else if (call.name.startsWith('mcp_')) throw new Error('이전 또는 연결 해제된 MCP 도구입니다. 현재 도구 목록에서 다시 선택하세요.');
            else if (call.name === goalTool.name && this.goal?.status === 'active') value = goalProgress(this.goal, args);
            else if (this.commands && call.name === 'run_command') value = await runCommand(this.workspace.root, args, toolContext);
            else value = await this.workspace.run(call.name, args, { ...toolContext, onPatch: change => { patch = change; } });
            pending[i].output = JSON.stringify(value);
            const detail = Array.isArray(value?.matches) ? ' · ' + value.matches.length + '건'
              : typeof value?.text === 'string' ? ' · ' + fmt(value.text.length) + '자' : '';
            const failed = value?.isError || (call.name === 'run_command' && value.code !== 0);
            description = label + (failed ? ' · 오류' : ' · 완료') + detail + ' · ' + (Date.now() - start) + 'ms';
            completion = { id: call.call_id, phase: failed ? 'failed' : 'done', name: call.name, label, target, patch,
              error: failed ? (value.signal || (call.name === 'run_command' ? '종료 코드 ' + value.code : '도구 오류')) : undefined };
          } catch (e) {
            pending[i].output = JSON.stringify({ error: e.message });
            description = label + ' · 실패 · ' + e.message;
            completion = { id: call.call_id, phase: 'failed', name: call.name, label, target, error:e.message };
          }
          this.store.save(state);
          this.notice(description, completion);
        }
        if (used === MAX_TOOL_CALLS) this.notice(budgetError + ' 저장된 결과로 답변을 마무리합니다.');
      }
    } finally {
      if (turn.status === 'running') turn.status = 'interrupted';
      this.store.save(state);
    }
  }
}
