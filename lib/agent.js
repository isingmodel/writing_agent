import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { respond, answerText } from './api.js';
import { definitions } from './tools.js';
import { readWorkspaceText } from './manuscript.js';
import { commandTool, runCommand } from './command.js';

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
const estimate = value => Math.ceil(Buffer.byteLength(JSON.stringify(value)) / 3);
function groups(state) {
  return state.turns.flatMap((turn, i) => {
    const entries = [{ turn: i + 1, items: [message('user', turn.prompt)] }];
    for (const item of turn.items) {
      if (item.type === 'function_call_output') entries.at(-1).items.push(item);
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
  return 'Turn ' + group.turn + '\n' + JSON.stringify(group.items.filter(i => i.type !== 'reasoning'));
}

export class Agent {
  constructor(options) { Object.assign(this, options); }
  get tools() {
    const specs = [...definitions, ...[...this.extensions.tools.values()].map(t => t.definition)];
    if (this.commands) specs.push(commandTool);
    if (this.search) specs.push({ type: 'web_search' });
    return specs;
  }
  base(state) { return { model: state.settings.model, reasoning: { effort: state.settings.effort } }; }
  async compact(state, signal, keep = 0) {
    const history = groups(state);
    const end = history.length - keep;
    if (state.covered >= end) return false;
    const parts = history.slice(state.covered, end).map(summaryMaterial);
    // Keep each summarization request bounded even for a single long manuscript.
    let size = Math.max(3000, Math.min(36000, state.settings.limit * 2));
    const text = Array.from(parts.join('\n'));
    let summary = state.summary;
    for (let from = 0; from < text.length;) {
      const end = Math.min(text.length, from + size);
      let result;
      try {
        result = await respond(this.url, { ...this.base(state), instructions: summarizer,
          input: [message('user', 'Prior handoff:\n' + summary + '\n\nAdditional material:\n' + text.slice(from, end).join(''))],
        }, signal);
      } catch (error) {
        if (!error.contextOverflow || end - from <= 512) throw error;
        size = Math.max(512, Math.floor((end - from) / 2));
        continue;
      }
      summary = answerText(result.output).trim();
      if (!summary) throw new Error('압축 요약이 비어 있습니다. 원래 문맥을 유지합니다.');
      from = end;
    }
    state.summary = summary;
    state.covered = end;
    state.usage = null;
    this.store.save(state);
    this.notice(`문맥 압축 완료 · 원문은 /show 및 read_turn으로 열 수 있습니다.`);
    return true;
  }
  async turn(state, prompt, signal, onText) {
    const turn = { prompt, items: [], patches: [], status: 'running' };
    state.turns.push(turn);
    this.store.save(state);
    const toolContext = { state, signal, permission: this.permission, confirm: this.confirm, allowMcp: this.allowMcp };
    try {
      for (let step = 0; step < 32; step++) {
        signal.throwIfAborted();
        const makeBody = () => {
          const history = groups(state);
          const tail = history.slice(state.covered);
          const input = memory(state);
          // Keep the active brief verbatim even if a long tool loop was compacted mid-turn.
          const currentStart = history.findIndex(group => group.turn === state.turns.length);
          if (state.covered > currentStart) input.push(message('user', prompt));
          input.push(...tail.flatMap(group => group.items));
          return { ...this.base(state), instructions: this.guidance + '\n\n' + modes[state.settings.mode],
            tools: this.tools, input };
        };
        let body = makeBody();
        const used = state.usage;
        if (state.settings.auto && Math.max(estimate(body), used?.total_tokens ?? 0) >= state.settings.limit
            && await this.compact(state, signal, 1)) body = makeBody();
        let partial = '';
        const receive = delta => { partial += delta; onText(delta); };
        let result;
        try { result = await respond(this.url, body, signal, receive); }
        catch (e) {
          if (partial) turn.partial = partial;
          // An overflow can come from the very last parallel tool batch. Compact the entire
          // batch, including every call and result; makeBody restores the author's active brief.
          if (partial || !e.contextOverflow || !state.settings.auto) throw e;
          if (!await this.compact(state, signal, step === 0 ? 1 : 0)) throw e;
          const retry = makeBody();
          if (estimate(retry) >= estimate(body)) throw e;
          try { result = await respond(this.url, retry, signal, receive); }
          catch (retryError) { if (partial) turn.partial = partial; throw retryError; }
        }
        const usage = result.usage;
        state.usage = usage ? {
          input_tokens: usage.input_tokens, output_tokens: usage.output_tokens, total_tokens: usage.total_tokens,
          cached_tokens: usage.input_tokens_details?.cached_tokens,
        } : null;
        // Stateless replay: retain encrypted reasoning and actual tool arguments/results, never item_reference.
        const output = result.output.filter(i => i.type !== 'reasoning' || i.encrypted_content);
        turn.items.push(...output);
        const calls = output.filter(i => i.type === 'function_call');
        if (!calls.length) {
          if (!answerText(output).trim()) throw new Error('모델이 원고나 도구 호출을 반환하지 않았습니다.');
          turn.status = 'done';
          const finalMessages = output.filter(item => item.type === 'message' && item.phase !== 'commentary');
          return answerText(finalMessages.length ? finalMessages : output);
        }
        // Persist an explicit unknown outcome before invoking tools, including on unexpected process exit.
        const pending = calls.map(call => ({ type: 'function_call_output', call_id: call.call_id,
          output: 'Execution interrupted. Inspect current state before retrying.' }));
        turn.items.push(...pending);
        this.store.save(state);
        for (const [i, call] of calls.entries()) {
          signal.throwIfAborted();
          try {
            const args = JSON.parse(call.arguments);
            const extension = this.extensions.tools.get(call.name);
            this.notice('도구 · ' + (extension ? extension.server + '/' + extension.name : call.name));
            let value;
            if (extension) value = await this.extensions.call(extension, args, toolContext);
            else if (call.name.startsWith('mcp_')) throw new Error('이전 또는 연결 해제된 MCP 도구입니다. 현재 도구 목록에서 다시 선택하세요.');
            else if (this.commands && call.name === 'run_command') value = await runCommand(this.workspace.root, args, toolContext);
            else value = await this.workspace.run(call.name, args, toolContext);
            pending[i].output = JSON.stringify(value);
          } catch (e) { pending[i].output = JSON.stringify({ error: e.message }); }
          this.store.save(state);
        }
      }
      throw new Error('한 턴의 도구 호출 한도에 도달했습니다. /diff로 확인하고 이어서 요청하세요.');
    } finally {
      if (turn.status === 'running') turn.status = 'interrupted';
      this.store.save(state);
    }
  }
}
