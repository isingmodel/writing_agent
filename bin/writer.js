#!/usr/bin/env node
import { parseArgs, stripVTControlCharacters } from 'node:util';
import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { DEFAULT_URL, endpoint, models, oauth } from '../lib/api.js';
import { Store, fresh } from '../lib/store.js';
import { Agent, efforts, instructions, modes } from '../lib/agent.js';
import { Workspace, transcript } from '../lib/tools.js';
import { Extensions } from '../lib/mcp.js';

const usage = `writer [chat|exec|resume|fork|sessions|models|login|proxy] [options] [prompt]
  writer                                대화형 글쓰기
  writer exec "요청"                    한 번 실행 (writer exec - 는 표준입력)
  writer resume [ID|last]                세션 이어쓰기
  writer fork [ID|last]                  독립 사본으로 이어쓰기
  writer models | sessions               모델 또는 현재 폴더의 세션 목록
  writer login | proxy [start|stop|status]  openai-oauth 로그인 및 프록시 관리

  -C, --cwd DIR         원고 작업 폴더
  -m, --model ID        프록시에서 발견한 텍스트 모델
  --effort LEVEL        none|minimal|low|medium|high|xhigh|max|ultra (모델별 지원)
  --mode MODE           auto|draft|edit|critique|outline
  --compact-at TOKENS   자동 압축 기준 (기본 24000, 최소 1000)
  --no-auto-compact     자동 압축 끄기
  --permission MODE     ask|read-only|auto-edit (기본 ask)
  --search              모델의 웹 검색 도구 사용
  --commands            대화형 모드에서 외부 프로그램 사용 (실행마다 승인)
  --mcp-config FILE     명시한 JSON 설정의 stdio MCP 서버에 연결
  --allow-mcp           연결된 MCP 도구 실행 사전 승인
  --resume ID|last      exec 또는 chat에서 기존 세션 사용
  --json                exec 결과를 JSON으로 출력
  --no-start            프록시 자동 시작 끄기
  --base-url URL        로컬 프록시 주소 (기본 http://127.0.0.1:10531/v1)
  -h, --help            도움말`;
const commands = `/model [ID]  /effort [LEVEL]  /mode [MODE]  /status
/compact 또는 /compress  /auto [on|off|토큰수]
/history  /show 턴번호  /diff  /sessions  /resume ID|last  /fork  /new
/permissions [ask|read-only|auto-edit]  /search [on|off]  /mcp
/paste (여러 줄 입력 후 /end)  /help  /quit  Ctrl+C (생성 중단)`;
const permissions = ['ask', 'read-only', 'auto-edit'];
function one(value, choices) {
  if (!choices.includes(value)) throw new Error(`선택 가능: ${choices.join(', ')}`);
  return value;
}
function limit(value) {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 1000) throw new Error('압축 기준은 1000 이상의 정수입니다.');
  return n;
}
const err = value => process.stderr.write(stripVTControlCharacters(String(value)) + '\n');
const print = value => process.stdout.write(stripVTControlCharacters(String(value)) + '\n');
const sessionRows = store => store.list().map(r => r.id + '  ' + (r.title || '(새 세션)')).join('\n') || '저장된 세션이 없습니다.';

class Terminal {
  constructor(interrupt) {
    this.queue = [];
    this.rl = createInterface({ input: process.stdin, output: process.stderr, terminal: true });
    this.rl.on('line', line => this.deliver(line));
    this.rl.on('close', () => { this.closed = true; this.deliver(null); interrupt(true); });
    this.rl.on('SIGINT', () => { if (!interrupt(false)) this.rl.close(); });
  }
  deliver(line) {
    if (this.waiting) { const done = this.waiting; this.waiting = null; done(line); }
    else this.queue.push(line);
  }
  async line(prompt, freshInput = false) {
    if (freshInput) this.queue.length = 0;
    this.rl.setPrompt(prompt);
    this.rl.prompt();
    if (this.queue.length) return this.queue.shift();
    if (this.closed) return null;
    return new Promise(done => { this.waiting = done; });
  }
}

async function main() {
  const { values: opts, positionals } = parseArgs({ allowPositionals: true, options: {
    help: { type: 'boolean', short: 'h' }, cwd: { type: 'string', short: 'C' }, model: { type: 'string', short: 'm' },
    effort: { type: 'string' }, mode: { type: 'string' }, permission: { type: 'string' }, resume: { type: 'string' },
    'base-url': { type: 'string' }, 'compact-at': { type: 'string' }, 'no-auto-compact': { type: 'boolean' },
    'no-start': { type: 'boolean' }, search: { type: 'boolean' }, 'mcp-config': { type: 'string' },
    commands: { type: 'boolean' }, 'allow-mcp': { type: 'boolean' }, json: { type: 'boolean' },
  } });
  if (opts.help) return print(usage);
  const known = ['chat', 'exec', 'resume', 'fork', 'sessions', 'models', 'login', 'proxy'];
  const cmd = known.includes(positionals[0]) ? positionals.shift() : 'chat';
  if (cmd === 'login') return oauth(['login']);
  if (cmd === 'proxy') {
    const action = one(positionals[0] ?? 'start', ['start', 'status', 'stop']);
    return oauth(action === 'start' ? ['--detach', '--host', '127.0.0.1'] : [action]);
  }
  const root = await realpath(opts.cwd ?? '.');
  if (cmd === 'sessions') {
    const store = new Store(root);
    try { print(sessionRows(store)); } finally { store.close(); }
    return;
  }
  const url = endpoint(opts['base-url'] ?? process.env.WRITER_BASE_URL ?? DEFAULT_URL);
  const discover = signal => models(url, !opts['no-start'], signal);
  if (cmd === 'models') return print((await discover()).join('\n'));
  const interactive = cmd !== 'exec';
  if (opts.commands && !interactive) throw new Error('--commands는 실행 승인용 대화형 터미널이 필요합니다.');
  if (interactive && (!process.stdin.isTTY || !process.stdout.isTTY)) throw new Error('대화형 모드는 터미널이 필요합니다. 파이프에서는 writer exec - 를 사용하세요.');
  const id = ['resume', 'fork'].includes(cmd) ? positionals.shift() ?? 'last' : opts.resume;
  let first = positionals.join(' ');
  if (!interactive && (!first || first === '-')) {
    if (process.stdin.isTTY) throw new Error('writer exec에 요청을 전달하세요.');
    const chunks = [];
    for await (const bytes of process.stdin) chunks.push(bytes);
    first = Buffer.concat(chunks).toString('utf8');
  }
  if (!interactive && !first.trim()) throw new Error('빈 요청입니다.');
  const settings = {};
  let requestedModel = opts.model;
  if (opts.effort) settings.effort = one(opts.effort, efforts);
  if (opts.mode) settings.mode = one(opts.mode, Object.keys(modes));
  if (opts['compact-at']) settings.limit = limit(opts['compact-at']);
  if (opts['no-auto-compact']) settings.auto = false;
  const permission = one(opts.permission ?? 'ask', permissions);
  const store = new Store(root);
  const extensions = new Extensions();
  let terminal, controller;
  function interrupt(closed) {
    if (!controller) return false;
    controller.abort(new Error('사용자가 중단했습니다.'));
    if (!closed && terminal?.waiting) terminal.deliver(null);
    return true;
  }
  const sigint = () => interrupt(false);
  process.on('SIGINT', sigint);
  try {
    const guidance = await instructions(root);
    await extensions.connect(opts['mcp-config'] && resolve(opts['mcp-config']), root);
    let state;
    if (cmd === 'fork') {
      const copy = store.snapshot(id);
      for (const turn of copy.turns) if (turn.status === 'running') turn.status = 'interrupted';
      state = store.create({ ...copy, id: randomUUID() });
    } else state = id ? store.open(id) : store.create(fresh(settings));
    Object.assign(state.settings, settings);
    store.save(state);
    let available;
    const selectModel = async signal => {
      available ??= await discover(signal);
      const selected = requestedModel || state.settings.model || available[0];
      if (!available.includes(selected)) throw new Error(`모델 ${selected}을 사용할 수 없습니다. /model 또는 -m 으로 선택하세요: ${available.join(', ')}`);
      state.settings.model = selected;
      requestedModel = undefined;
      store.save(state);
    };
    if (interactive) terminal = new Terminal(interrupt);
    const confirm = async description => {
      if (!terminal) return false;
      err(description);
      return (await terminal.line('허용할까요? [y/N] ', true))?.trim().toLowerCase() === 'y';
    };
    const agent = new Agent({ url, store, workspace: new Workspace(root), guidance,
      extensions, commands: Boolean(opts.commands), search: Boolean(opts.search), permission, allowMcp: Boolean(opts['allow-mcp']), confirm, notice: err });
    const turn = async prompt => {
      controller = new AbortController();
      try {
        await selectModel(controller.signal);
        const output = await agent.turn(state, prompt, controller.signal, delta => {
          if (interactive && !opts.json) process.stdout.write(stripVTControlCharacters(delta));
        });
        if (opts.json) print(JSON.stringify({ session: state.id, model: state.settings.model, text: output, usage: state.usage }));
        else if (interactive) process.stdout.write('\n');
        else print(output);
      } finally { controller = null; }
    };
    if (!interactive) return await turn(first);
    err('Writing Agent · ' + root + '\n' + (requestedModel || state.settings.model || '자동 모델') + ' · ' + state.settings.effort + ' · /help');
    if (first) {
      try { await turn(first); } catch (error) { err(error.message); }
    }
    while (!terminal.closed) {
      const line = await terminal.line('writer › ');
      if (line === null) break;
      if (!line.trim()) continue;
      try {
        if (!line.startsWith('/')) { await turn(line); continue; }
        const [command, ...args] = line.trim().split(/\s+/);
        const arg = args.join(' ');
        const s = state.settings;
        switch (command) {
          case '/quit': case '/exit': return;
          case '/help': print(commands); break;
          case '/model': {
            controller = new AbortController();
            try { available = await discover(controller.signal); } finally { controller = null; }
            if (arg) { s.model = one(arg, available); requestedModel = undefined; }
            print((requestedModel || s.model || available[0]) + '\n' + available.join(' · ')); break;
          }
          case '/effort': if (arg) s.effort = one(arg, efforts); print(s.effort + '\n' + efforts.join(' · ')); break;
          case '/mode': if (arg) s.mode = one(arg, Object.keys(modes)); print(s.mode + '\n' + Object.keys(modes).join(' · ')); break;
          case '/status': print(JSON.stringify({ session: state.id, ...s, turns: state.turns.length,
            last_usage: state.usage, permission: agent.permission, search: agent.search }, null, 2)); break;
          case '/compress': case '/compact':
            controller = new AbortController();
            try { await selectModel(controller.signal); if (!await agent.compact(state, controller.signal)) print('압축할 새 내용이 없습니다.'); }
            finally { controller = null; } break;
          case '/auto':
            if (arg === 'on' || arg === 'off') s.auto = arg === 'on';
            else if (arg) { s.limit = limit(arg); s.auto = true; }
            print(`자동 압축 ${s.auto ? 'on' : 'off'} · ${s.limit} 토큰`); break;
          case '/permissions': if (arg) agent.permission = one(arg, permissions); print(agent.permission); break;
          case '/search': if (arg) agent.search = one(arg, ['on', 'off']) === 'on'; print(agent.search ? 'on' : 'off'); break;
          case '/mcp': print([...extensions.tools.values()].map(t => t.server + '/' + t.name).join('\n') || '연결된 MCP 도구가 없습니다.'); break;
          case '/history': print(state.turns.map((t, i) => `${i + 1}. [${t.status}] ${t.prompt.replace(/\s+/g, ' ').slice(0, 80)}`).join('\n')); break;
          case '/show': {
            const t = state.turns[Number(arg) - 1]; if (!t) throw new Error('/show 턴번호');
            if (t.status === 'interrupted') print('[중단된 턴]');
            print(t.prompt + '\n\n' + transcript(t)); break;
          }
          case '/diff': print(state.turns.flatMap(t => t.patches).join('\n') || '이 세션에서 수정한 파일이 없습니다.'); break;
          case '/sessions': print(sessionRows(store)); break;
          case '/new': state = store.create(fresh({ ...s })); agent.workspace = new Workspace(root); print(state.id); break;
          case '/fork': state = store.create({ ...structuredClone(state), id: randomUUID() }); print(state.id); break;
          case '/resume': {
            const target = !arg || arg === 'last' ? store.list().find(row => row.id !== state.id)?.id : arg;
            if (!target) throw new Error('이어서 쓸 다른 세션이 없습니다.');
            state = store.open(target); requestedModel = undefined; agent.workspace = new Workspace(root); print(state.id); break;
          }
          case '/paste': {
            const lines = [];
            let part;
            while ((part = await terminal.line('… ')) !== null && part !== '/end') lines.push(part);
            if (part !== null && lines.join('\n').trim()) await turn(lines.join('\n'));
            break;
          }
          default: throw new Error('알 수 없는 명령입니다. /help로 확인하세요.');
        }
        store.save(state);
      } catch (e) { err(e.message); }
    }
  } finally {
    terminal?.rl.close();
    process.off('SIGINT', sigint);
    store.close();
    await extensions.close();
  }
}
main().catch(e => { err(e.message); process.exitCode = 1; });
