#!/usr/bin/env node
import { parseArgs, stripVTControlCharacters } from 'node:util';
import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { commandSpelling, fileInput } from '../lib/file-input.js';
import { commandHelp, resolveCommand } from '../lib/commands.js';
import { taskSummary } from '../lib/task-summary.js';
import { Terminal } from '../lib/terminal.js';
import { randomUUID } from 'node:crypto';
import { DEFAULT_URL, endpoint, models, oauth, inputCounter } from '../lib/api.js';
import { Store, fresh, DEFAULT_COMPACT_LIMIT } from '../lib/store.js';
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
  --compact-at TOKENS   자동 압축 기준 (기본 ${DEFAULT_COMPACT_LIMIT}, 최소 1000)
  --no-auto-compact     자동 압축 끄기
  --permission MODE     ask|read-only|auto-edit (폴더별 선택, 처음은 ask)
  --auto-edit           이 작업 폴더에서 파일 수정을 자동 허용
  --search              모델의 웹 검색 도구 사용
  --commands            대화형 모드에서 외부 프로그램 사용 (실행마다 승인)
  --mcp-config FILE     명시한 JSON 설정의 stdio MCP 서버에 연결
  --allow-mcp           연결된 MCP 도구 실행 사전 승인
  --resume ID|last      exec 또는 chat에서 기존 세션 사용
  --json                exec 결과를 JSON으로 출력
  --no-start            프록시 자동 시작 끄기
  --base-url URL        로컬 프록시 주소 (기본 http://127.0.0.1:10531/v1)
  -h, --help            도움말`;
const permissionRows = [['ask', '수정할 때마다 확인'], ['auto-edit', '자동 허용 · 파일 수정'], ['read-only', '읽기 전용']];
const permissions = permissionRows.map(([id]) => id);
const modeRows = [['auto', '요청에 맞게 선택'], ['draft', '초고'], ['edit', '퇴고'], ['critique', '합평'], ['outline', '개요']];
const effortLabels = { none: '추론 끄기', minimal: '최소', low: '낮음', medium: '중간', high: '높음', xhigh: '매우 높음', max: '최대', ultra: '최고' };
const effortRows = efforts.map(id => [id, effortLabels[id]]);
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

async function main() {
  const { values: opts, positionals } = parseArgs({ allowPositionals: true, options: {
    help: { type: 'boolean', short: 'h' }, cwd: { type: 'string', short: 'C' }, model: { type: 'string', short: 'm' },
    effort: { type: 'string' }, mode: { type: 'string' }, permission: { type: 'string' }, resume: { type: 'string' },
    'base-url': { type: 'string' }, 'compact-at': { type: 'string' }, 'no-auto-compact': { type: 'boolean' },
    'auto-edit': { type: 'boolean' }, 'no-start': { type: 'boolean' }, search: { type: 'boolean' }, 'mcp-config': { type: 'string' },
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
  if (opts['auto-edit'] && opts.permission && opts.permission !== 'auto-edit') {
    throw new Error('--auto-edit와 다른 --permission 값을 함께 지정할 수 없습니다.');
  }
  const permissionFlag = opts['auto-edit'] ? 'auto-edit' : opts.permission && one(opts.permission, permissions);
  const workspaceScope = 'workspace:' + root;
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
    const previous = store.defaultsFor(DEFAULT_URL, true);
    const preferences = url === DEFAULT_URL ? previous : store.defaultsFor(url);
    const savedEffort = model => store.preference(url, 'effort:' + model);
    const permission = permissionFlag ?? store.preference(workspaceScope, 'permission') ?? 'ask';
    let state;
    if (cmd === 'fork') {
      const copy = store.snapshot(id);
      for (const turn of copy.turns) if (turn.status === 'running') turn.status = 'interrupted';
      state = store.create({ ...copy, id: randomUUID() });
    } else state = id ? store.open(id, { temporarySettings: !interactive && Boolean(opts.model || Object.keys(settings).length) }) : store.create(fresh(preferences));
    // Hold model-specific overrides until discovery confirms the model is available.
    if (requestedModel) delete settings.effort;
    if (settings.effort && state.settings.model) settings.model = state.settings.model;
    if (interactive && Object.keys(settings).length) store.remember(state, url, settings);
    else { Object.assign(state.settings, settings); store.save(state); }
    if (permissionFlag && interactive) store.setPreferences(workspaceScope, { permission: permissionFlag });
    let available;
    const selectModel = async signal => {
      if (!available) { err('사용 가능한 모델 확인 중…'); available = await discover(signal); }
      const selected = requestedModel || state.settings.model || available[0];
      if (!available.includes(selected)) throw new Error(`모델 ${selected}을 사용할 수 없습니다. /model 또는 -m 으로 선택하세요: ${available.join(', ')}`);
      if (requestedModel || !state.settings.model) {
        let effort = state.settings.effort;
        if (requestedModel) {
          const previous = selected === state.settings.model ? effort : savedEffort(selected);
          effort = opts.effort ?? previous ?? effort;
        }
        if (interactive) store.remember(state, url, { model: selected, effort });
        else { Object.assign(state.settings, { model: selected, effort }); store.save(state); }
      }
      requestedModel = undefined;
    };
    if (interactive) terminal = new Terminal(interrupt);
    const confirm = async description => {
      if (!terminal) return false;
      err(description);
      return (await terminal.line('허용할까요? [y/N] ', true))?.trim().toLowerCase() === 'y';
    };
    let commentaryOpen = false;
    const endCommentary = () => { if (commentaryOpen) process.stderr.write('\n'); commentaryOpen = false; };
    const notice = text => { endCommentary(); err(text); };
    const agent = new Agent({ url, store, countInput: inputCounter(url), streaming: interactive && !opts.json, workspace: new Workspace(root), guidance,
      extensions, commands: Boolean(opts.commands), search: Boolean(opts.search), permission, allowMcp: Boolean(opts['allow-mcp']), confirm, notice });
    const turn = async (prompt, { fromComposer = false, open = false } = {}) => {
      const turnIndex = state.turns.length;
      controller = new AbortController();
      try {
        const selection = await fileInput(prompt, root, { required: open });
        const typo = fromComposer && !selection && commandSpelling(prompt);
        if (typo) throw new Error(typo + ' 명령을 찾을 수 없습니다. /help에서 명령을 보거나 /open 파일경로를 입력하세요.');
        if (selection) {
          state.attachedFile = selection.path;
          store.save(state);
          if (!selection.request) {
            if (opts.json) print(JSON.stringify({ session: state.id, file: selection.path }));
            else print('선택한 파일 · ' + selection.path + '\n이 파일에 대한 요청을 입력하세요.');
            return;
          }
          prompt = selection.request;
        }
        if (state.attachedFile) prompt += '\n\n[선택한 파일] ' + JSON.stringify(state.attachedFile);
        await selectModel(controller.signal);
        const output = await agent.turn(state, prompt, controller.signal, (delta, phase) => {
          if (phase === 'commentary') {
            process.stderr.write(stripVTControlCharacters(delta));
            commentaryOpen = true;
          } else {
            endCommentary();
            if (interactive && !opts.json) process.stdout.write(stripVTControlCharacters(delta));
          }
        });
        if (opts.json) print(JSON.stringify({ session: state.id, model: state.settings.model, text: output, usage: state.usage }));
        else if (interactive) process.stdout.write('\n');
        else print(output);
      } finally {
        endCommentary();
        controller = null;
        const finished = state.turns[turnIndex];
        if (finished) err(taskSummary(finished));
      }
    };
    if (!interactive) return await turn(first);
    err('Writing Agent · ' + root + '\n' + (requestedModel || state.settings.model || '자동 모델') + ' · ' + state.settings.effort + ' · ' + permission + ' · / 명령 선택');
    if (requestedModel && !first) {
      controller = new AbortController();
      try { await selectModel(controller.signal); } catch (error) { err(error.message); }
      finally { controller = null; }
    }
    if (first) {
      try { await turn(first); } catch (error) { err(error.message); }
    }
    while (!terminal.closed) {
      const line = await terminal.line('writer › ', false, true);
      if (line === null) break;
      if (!line.trim()) continue;
      try {
        const [spelling, ...args] = line.trim().split(/\s+/);
        const multiline = line.trim().includes('\n');
        const command = !multiline && resolveCommand(spelling);
        if (!command) {
          await turn(line, { fromComposer: !multiline });
          continue;
        }
        const arg = args.join(' ');
        const s = state.settings;
        switch (command) {
          case '/quit': return;
          case '/help': print(commandHelp); break;
          case '/open': await turn(line.trimStart().slice(spelling.length).trimStart(), { open: true }); break;
          case '/model': {
            controller = new AbortController();
            err('모델 목록 조회 중…');
            try { available = await discover(controller.signal); } finally { controller = null; }
            const current = requestedModel || s.model || available[0];
            const model = arg ? one(arg, available) : await terminal.choose('모델 선택',
              available.map(id => [id, '']), current);
            if (!model) break;
            const previousEffort = model === current ? s.effort : savedEffort(model) ?? s.effort;
            const effort = arg ? previousEffort : await terminal.choose(model + ' · 추론 강도 선택', effortRows, previousEffort);
            if (!effort) break;
            store.remember(state, url, { model, effort });
            requestedModel = undefined;
            print(model + ' · ' + effort); break;
          }
          case '/effort': {
            const effort = arg ? one(arg, efforts) : await terminal.choose('추론 강도 선택', effortRows, s.effort);
            if (!effort) break;
            if (requestedModel) {
              controller = new AbortController();
              try { await selectModel(controller.signal); } finally { controller = null; }
            }
            store.remember(state, url, s.model ? { model: s.model, effort } : { effort });
            print('추론 강도 · ' + effort); break;
          }
          case '/mode': {
            const mode = arg ? one(arg, Object.keys(modes)) : await terminal.choose('글쓰기 방식 선택', modeRows, s.mode);
            if (mode) { store.remember(state, url, { mode }); print('글쓰기 방식 · ' + mode); }
            break;
          }
          case '/status': print(JSON.stringify({ session: state.id, ...s, file: state.attachedFile, turns: state.turns.length,
            next_context: agent.context(state), last_usage: state.usage, permission: agent.permission, search: agent.search }, null, 2)); break;
          case '/compact':
            controller = new AbortController();
            try { await selectModel(controller.signal); if (!await agent.compact(state, controller.signal)) print('현재 문맥을 유지합니다.'); }
            finally { controller = null; } break;
          case '/auto':
            if (arg === 'on' || arg === 'off') store.remember(state, url, { auto: arg === 'on' });
            else if (arg) store.remember(state, url, { limit: arg === 'default' ? DEFAULT_COMPACT_LIMIT : limit(arg), auto: true });
            print(`자동 압축 ${state.settings.auto ? 'on' : 'off'} · ${state.settings.limit} 토큰`); break;
          case '/auto-edit':
          case '/permissions': {
            const value = command === '/auto-edit' ? 'auto-edit' : arg;
            const chosen = value ? one(value, permissions) : await terminal.choose('파일 수정 권한 · 이 작업 폴더', permissionRows, agent.permission);
            if (chosen) {
              store.setPreferences(workspaceScope, { permission: chosen });
              agent.permission = chosen;
              print('파일 수정 권한 · ' + chosen);
            }
            break;
          }
          case '/search': if (arg) agent.search = one(arg, ['on', 'off']) === 'on'; print(agent.search ? 'on' : 'off'); break;
          case '/mcp': print([...extensions.tools.values()].map(t => t.server + '/' + t.name).join('\n') || '연결된 MCP 도구가 없습니다.'); break;
          case '/history': print(state.turns.map((t, i) => `${i + 1}. [${t.status}] ${t.prompt.replace(/\s+/g, ' ').slice(0, 80)}`).join('\n')); break;
          case '/show': {
            const t = state.turns[Number(arg) - 1]; if (!t) throw new Error('/show 턴번호');
            if (t.status === 'interrupted') print('[중단된 턴]');
            print(t.prompt + '\n\n' + transcript(t));
            print(taskSummary(t)); break;
          }
          case '/diff': print(state.turns.flatMap(t => t.patches).join('\n') || '이 세션에서 수정한 파일이 없습니다.'); break;
          case '/sessions': print(sessionRows(store)); break;
          case '/new': state = store.create(fresh(store.defaultsFor(url))); requestedModel = undefined; agent.workspace = new Workspace(root); print(state.id); break;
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
