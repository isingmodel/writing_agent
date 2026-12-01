#!/usr/bin/env node
import { parseArgs, stripVTControlCharacters } from 'node:util';
import { realpath, writeFile, readFile } from 'node:fs/promises';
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
import { copy, editDraft, exportChat, turnOutput, workspaceFiles } from '../lib/session-view.js';
import { goalStatus } from '../lib/goals.js';
import { assertContained } from '../lib/manuscript.js';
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
  --last                마지막 활성 세션 이어쓰기
  -o, --output-last-message FILE   최종 답변을 파일에 저장
  --json                exec 결과를 JSON으로 출력
  --jsonl               exec 진행과 결과를 JSON Lines로 출력
  --no-alt-screen       스크롤백이 있는 터미널에서 실행
  --fullscreen          별도 전체 화면에서 실행
  -V, --version         Writer 버전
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
    fullscreen: { type:'boolean' }, 'no-alt-screen': { type:'boolean' },
    version: { type: 'boolean', short: 'V' }, jsonl: { type: 'boolean' }, cd: { type: 'string' },
    help: { type: 'boolean', short: 'h' }, cwd: { type: 'string', short: 'C' }, model: { type: 'string', short: 'm' },
    effort: { type: 'string' }, mode: { type: 'string' }, permission: { type: 'string' }, resume: { type: 'string' },
    'base-url': { type: 'string' }, 'compact-at': { type: 'string' }, 'no-auto-compact': { type: 'boolean' },
    'auto-edit': { type: 'boolean' }, 'no-start': { type: 'boolean' }, search: { type: 'boolean' }, 'mcp-config': { type: 'string' },
    last: { type: 'boolean' }, 'output-last-message': { type: 'string', short: 'o' },
    commands: { type: 'boolean' }, 'allow-mcp': { type: 'boolean' }, json: { type: 'boolean' },
  } });
  if (opts.help) return print(usage);
  if (opts.version) return print('writer ' + JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version);
  if (opts.fullscreen && opts['no-alt-screen']) throw new Error('전체 화면 옵션은 하나만 지정하세요.');
  if (opts.json && opts.jsonl) throw new Error('--json과 --jsonl 중 하나를 선택하세요.');
  const known = ['chat', 'exec', 'resume', 'fork', 'sessions', 'models', 'login', 'proxy'];
  const entry = positionals[0];
  if (entry === 'e') positionals[0] = 'exec';
  const cmd = known.includes(positionals[0]) ? positionals.shift() : 'chat';
  if (cmd === 'login') return oauth(['login']);
  if (cmd === 'proxy') {
    const action = one(positionals[0] ?? 'start', ['start', 'status', 'stop']);
    return oauth(action === 'start' ? ['--detach', '--host', '127.0.0.1'] : [action]);
  }
  const root = await realpath(opts.cwd ?? opts.cd ?? '.');
  if (cmd === 'sessions') {
    const store = new Store(root);
    try { print(sessionRows(store)); } finally { store.close(); }
    return;
  }
  const url = endpoint(opts['base-url'] ?? process.env.WRITER_BASE_URL ?? DEFAULT_URL);
  const discover = signal => models(url, !opts['no-start'], signal);
  if (cmd === 'models') return print((await discover()).join('\n'));
  const interactive = cmd !== 'exec';
  if (opts.jsonl && interactive) throw new Error('--jsonl은 writer exec에서 사용할 수 있습니다.');
  if (opts.commands && !interactive) throw new Error('--commands는 실행 승인용 대화형 터미널이 필요합니다.');
  if (interactive && (!process.stdin.isTTY || !process.stdout.isTTY)) throw new Error('대화형 모드는 터미널이 필요합니다. 파이프에서는 writer exec - 를 사용하세요.');
  if (cmd === 'exec' && positionals[0] === 'resume') {
    positionals.shift();
    opts.resume = opts.last ? 'last' : positionals.shift();
    if (!opts.resume) throw new Error('writer exec resume에 세션 ID 또는 --last를 지정하세요.');
  }
  const browsing = ['resume', 'fork'].includes(cmd);
  const id = browsing ? (opts.last ? 'last' : positionals.shift()) : opts.resume ?? (opts.last ? 'last' : undefined);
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
  const sigint = () => { if (!interrupt(false)) terminal?.rl.close(); };
  const sigterm = () => { process.exitCode = 143; interrupt(true); terminal?.rl.close(); };
  process.on('SIGINT', sigint);
  process.on('SIGTERM', sigterm);
  try {
    const guidance = await instructions(root);
    await extensions.connect(opts['mcp-config'] && resolve(opts['mcp-config']), root);
    const previous = store.defaultsFor(DEFAULT_URL, true);
    const preferences = url === DEFAULT_URL ? previous : store.defaultsFor(url);
    const savedEffort = model => store.preference(url, 'effort:' + model);
    const permission = permissionFlag ?? store.preference(workspaceScope, 'permission') ?? 'ask';
    if (interactive) {
      const fullscreen = opts.fullscreen || (!opts['no-alt-screen'] && store.preference('terminal', 'layout') === 'fullscreen');
      terminal = new Terminal(interrupt, process.stdin, process.stderr, { fullscreen });
    }
    const presetScope = 'presets:' + root;
    const picker = (title, current) => terminal.choose(title, [...store.list().filter(row => row.id !== current),
      ...store.list(true).filter(row => row.id !== current).map(row => ({ ...row, title: '[보관] ' + (row.title || '(제목 없음)') }))]
      .map(row => [row.id, row.title || '(제목 없음)']), null, { search: true, preview: key => {
        const saved = store.snapshot(key);
        const last = saved.turns.at(-1);
        return last ? last.prompt.slice(0, 800) + '\n\n' + turnOutput(last).slice(0, 1200) : '빈 세션';
      } });
    const selectedId = id ?? (browsing ? await picker(cmd === 'fork' ? '복사할 세션' : '이어쓸 세션') : undefined);
    if (browsing && !selectedId && store.list().length + store.list(true).length) return;
    function fork(source) {
      const state = structuredClone(source);
      for (const turn of state.turns) if (turn.status === 'running') turn.status = 'interrupted';
      return store.create({ ...state, id: randomUUID(), archived: false, sideOf: undefined });
    }
    let state = selectedId ? cmd === 'fork' ? fork(store.snapshot(selectedId))
      : store.open(selectedId, { temporarySettings: !interactive && Boolean(opts.model || Object.keys(settings).length) })
      : store.create(fresh(preferences));
    if (interactive && state.archived) state.archived = false;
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
    const confirm = async description => {
      if (!terminal) return false;
      err(description);
      return (await terminal.line('허용할까요? [y/N] ', true))?.trim().toLowerCase() === 'y';
    };
    const emit = event => { if (opts.jsonl) print(JSON.stringify(event)); };
    let commentaryOpen = false;
    const endCommentary = () => { if (commentaryOpen) process.stderr.write('\n'); commentaryOpen = false; };
    const notice = text => { endCommentary(); err(text); emit({ type: 'progress', text }); };
    const agent = new Agent({ url, store, countInput: inputCounter(url), streaming: interactive && !opts.json && !opts.jsonl, workspace: new Workspace(root), guidance,
      extensions, commands: Boolean(opts.commands), search: Boolean(opts.search), permission, allowMcp: Boolean(opts['allow-mcp']), confirm, notice });
    const steering = [];
    const latest = () => state.turns.findLast(item => item.status === 'done' && turnOutput(item));
    const viewChat = () => terminal.view('대화 · ' + (state.name || 'Writer'), exportChat(state));
    const copyLatest = async () => {
      const last = latest();
      if (!last) throw new Error('복사할 답변이 없습니다.');
      await copy(turnOutput(last));
      err('답변을 복사했습니다.');
    };
    const mention = async () => {
      const paths = await workspaceFiles(root);
      if (terminal.mentionCancelled) return;
      const chosen = await terminal.choose('파일 찾기', paths.map(file => [file, '']), null, { search: true });
      if (chosen) {
        const at = terminal.rl.cursor;
        const reference = '@' + JSON.stringify(chosen) + ' ';
        terminal.replaceDraft(terminal.rl.line.slice(0, at) + reference + terminal.rl.line.slice(at), at + reference.length);
      }
    };
    if (terminal) {
      terminal.mention = mention;
      terminal.editPrevious = async () => {
        const previous = state.turns.at(-1);
        if (!previous) return;
        const choice = await terminal.choose('이전 요청을 편집할까요?', [['fork', '이전 요청 직전에서 분기']]);
        if (!choice) return;
        state = fork({ ...state, turns: state.turns.slice(0, -1), covered: 0, summary: '', tokenAnchor: null, compactAttempt: null, usage: null });
        agent.workspace = new Workspace(root);
        terminal.replaceDraft(previous.prompt);
      };
      terminal.shortcuts = {
        o: copyLatest,
        pageup: viewChat,
        g: async () => terminal.replaceDraft(await editDraft(terminal.rl.line, root, terminal)),
        r: async () => {
          const history = [...new Set([...(terminal.drafts ?? []), ...state.turns.map(item => item.prompt).reverse()])];
          const draft = await terminal.choose('입력 기록 검색', history.map(text => [text, '']), null, { search: true });
          if (draft) terminal.replaceDraft(draft);
        },
      };
    }
    const turn = async (prompt, { fromComposer = false, open = false, plan = state.planMode, readOnly = false } = {}) => {
      const turnIndex = state.turns.length;
      const permissionBefore = agent.permission;
      controller = new AbortController();
      try {
        const selection = await fileInput(prompt, root, { required: open });
        const typo = fromComposer && !selection && commandSpelling(prompt);
        if (typo) throw new Error(typo + ' 명령을 찾을 수 없습니다. /help에서 명령을 보거나 /open 파일경로를 입력하세요.');
        if (selection) {
          state.attachedFile = selection.path;
          store.save(state);
          if (!selection.request) {
            if (opts.json || opts.jsonl) print(JSON.stringify({ ...(opts.jsonl ? {type:'file.selected'} : {}), session: state.id, file: selection.path }));
            else print('선택한 파일 · ' + selection.path + '\n이 파일에 대한 요청을 입력하세요.');
            return;
          }
          prompt = selection.request;
        }
        if (state.attachedFile && !prompt.endsWith('\n\n[선택한 파일] ' + JSON.stringify(state.attachedFile))) prompt += '\n\n[선택한 파일] ' + JSON.stringify(state.attachedFile);
        if (plan || readOnly) agent.permission = 'read-only';
        if (plan) {
          prompt += '\n\n[Plan mode] Inspect as needed and propose a concrete plan. Do not modify files or execute external tools.';
        }
        if (terminal) terminal.active = text => { steering.push(text); err('현재 작업에 지시 추가'); };
        await selectModel(controller.signal);
        emit({ type: 'turn.started', session: state.id });
        const output = await agent.turn(state, prompt, controller.signal, (delta, phase) => {
          if (phase === 'commentary') {
            process.stderr.write(stripVTControlCharacters(delta));
            commentaryOpen = true;
            emit({ type: 'commentary.delta', text: delta });
          } else {
            endCommentary();
            if (interactive && !opts.json && !opts.jsonl) process.stdout.write(stripVTControlCharacters(delta));
          }
        }, () => steering.splice(0));
        if (opts['output-last-message']) await writeFile(resolve(root, opts['output-last-message']), output + '\n');
        if (opts.jsonl) emit({ type: 'turn.completed', session: state.id, model: state.settings.model, text: output, usage: state.usage });
        else if (opts.json) print(JSON.stringify({ session: state.id, model: state.settings.model, text: output, usage: state.usage }));
        else if (interactive) process.stdout.write('\n');
        else print(output);
      } catch (error) {
        emit({ type: 'turn.failed', session: state.id, message: error.message });
        throw error;
      } finally {
        endCommentary();
        controller = null;
        agent.permission = permissionBefore;
        if (terminal) terminal.active = null;
        if (steering.length) terminal?.queue.unshift(...steering.splice(0));
        const finished = state.turns[turnIndex];
        if (finished) {
          const summary = taskSummary(finished);
          err(summary);
          emit({ type: 'turn.summary', status: finished.status, text: summary });
        }
      }
    };
    async function runGoal() {
      const goal = state.goal;
      if (!goal || state.planMode) throw new Error(state.planMode ? '목표를 실행하려면 /plan off를 입력하세요.' : '설정된 목표가 없습니다.');
      goal.status = 'active';
      try {
        for (let pass = 0; pass < 4 && goal.status === 'active'; pass++) {
          const previous = goal.evidence;
          agent.goal = goal;
          await turn('저장된 작업 목표를 진행하세요. 작업을 검증한 후 update_goal_progress로 진행 상황을 기록하세요.\n\n' +
            goal.objective + (previous ? '\n\n이전 진행 상황:\n' + previous : ''));
          if (goal.status === 'active' && goal.evidence === previous) break;
          if (terminal.followups.length || terminal.queue.length) break;
        }
      } catch (error) {
        goal.status = 'paused';
        throw error;
      } finally {
        agent.goal = null;
        if (goal.status === 'active') goal.status = 'paused';
        store.save(state);
        print(goalStatus(goal));
      }
    }
    if (!interactive) return await turn(first);
    err('Writing Agent · ' + root + '\n' + (requestedModel || state.settings.model || '자동 모델') + ' · ' + state.settings.effort + ' · ' + permission + ' · / 명령 선택');
    if (requestedModel && !first) {
      controller = new AbortController();
      try { await selectModel(controller.signal); } catch (error) { err(error.message); }
      finally { controller = null; }
    }
    if (browsing && selectedId) {
      print(state.name || state.id);
      for (const previous of state.turns.slice(-3)) print(previous.prompt + '\n\n' + transcript(previous));
    }
    if (first) {
      try { await turn(first); } catch (error) { err(error.message); }
    }
    let displayStatus = store.preference('terminal', 'statusline') ?? true;
    while (!terminal.closed) {
      if (displayStatus && process.stderr.isTTY && !terminal.queue.length && !terminal.followups.length) {
        const count = agent.context(state).count.toLocaleString();
        err([state.settings.model || '자동 모델', state.settings.effort, state.planMode ? '계획' : agent.permission,
          count + ' 입력 토큰', state.name].filter(Boolean).join('  ·  '));
      }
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
          case '/pwd': print(root); break;
          case '/statusline':
            displayStatus = arg ? one(arg, ['on', 'off']) === 'on' : !displayStatus;
            store.setPreferences('terminal', { statusline: displayStatus });
            print('상태줄 · ' + (displayStatus ? 'on' : 'off'));
            break;
          case '/recap': await turn('현재 대화의 편집 결정, 저장한 파일, 미해결 사항과 다음 작업을 간결히 정리해 주세요.', { plan: false, readOnly: true }); break;
          case '/tui': {
            const current = store.preference('terminal', 'layout') ?? 'inline';
            const layout = arg ? one(arg, ['inline', 'fullscreen']) : await terminal.choose('다음 실행의 화면',
              [['inline', '터미널 스크롤백 유지'], ['fullscreen', '전체 화면']], current);
            if (layout) { store.setPreferences('terminal', { layout }); print('다음 실행 화면 · ' + layout); }
            break;
          }
          case '/goal':
            if (!arg || arg === 'status') print(goalStatus(state.goal));
            else if (arg === 'pause' || arg === 'clear') {
              if (arg === 'clear') delete state.goal;
              else if (state.goal) state.goal.status = 'paused';
              print(goalStatus(state.goal));
            } else {
              if (arg !== 'resume') state.goal = { objective: arg, status: 'paused' };
              if (arg === 'resume' && state.goal?.status === 'complete') print(goalStatus(state.goal));
              else await runGoal();
            }
            break;
          case '/help': print(commandHelp); break;
          case '/mention':
            terminal.mentionCancelled = false;
            if (arg) await turn(line.trimStart().slice(spelling.length).trimStart(), { open: true });
            else await mention();
            break;
          case '/plan':
            state.planMode = arg !== 'off';
            if (arg && !['on', 'off'].includes(arg)) await turn(arg);
            else print(state.planMode ? '계획 모드 · 읽기 전용' : '편집 모드');
            break;
          case '/presets': {
            const [action, name] = args;
            if (action === 'save' && name && args.length > 2) {
              const prompt = line.trimStart().match(/^\S+\s+save\s+\S+\s+([\s\S]+)$/)?.[1];
              store.setPreferences(presetScope, { [name]: prompt });
              print('저장 · ' + name);
            } else if (action === 'remove' && name && args.length === 2) {
              if (!store.removePreference(presetScope, name)) throw new Error('저장된 요청을 찾을 수 없습니다.');
              print('삭제 · ' + name);
            } else if (!action || (action === 'run' && name && args.length === 2)) {
              const presets = store.preferences(presetScope);
              if (!presets.length) { print('저장된 요청이 없습니다. /presets save 이름 요청'); break; }
              const selected = name || await terminal.choose('저장된 요청', presets, null, { search: true });
              if (!selected) break;
              const prompt = presets.find(([key]) => key === selected)?.[1];
              if (!prompt) throw new Error('저장된 요청을 찾을 수 없습니다.');
              await turn(prompt);
            } else throw new Error('사용법: /presets [save 이름 요청|run 이름|remove 이름]');
            break;
          }
          case '/review': {
            const request = '편집 검토만 수행하세요. 전체 품질에 영향을 주는 사항부터, 근거 구절·영향·권장 변경을 짧게 제시하세요.';
            if (arg) {
              let selected;
              try { selected = await fileInput(arg, root, { required: true }); }
              catch (e) {
                if (!e.message.startsWith('파일을 찾을 수 없습니다:') ||
                    /^(?:["'`])?(?:[./~\\]|file:\/\/|[A-Za-z]:[\\/])|\.[a-z0-9]{1,8}(?:["'`]|\s|$)/i.test(arg)) throw e;
              }
              if (selected) {
                state.attachedFile = selected.path;
                await turn(request + ' ' + selected.request, { plan: false, readOnly: true });
                break;
              }
            }
            await turn(request + ' ' + arg, { plan: false, readOnly: true });
            break;
          }
          case '/init':
            await turn('이 폴더의 대표 원고를 살펴보고 편집 범위와 문체를 담은 짧은 STYLE.md를 만들어 주세요. 이미 있는 STYLE.md 또는 AGENTS.md의 내용을 먼저 확인하고 파일이 있으면 교체하지 말고 보완 제안만 답변으로 주세요.');
            break;
          case '/copy': {
            if (!arg) {
              const recent = state.turns.map((item, index) => [item, index + 1]).filter(([item]) => item.status === 'done' && turnOutput(item)).reverse();
              const rows = recent.flatMap(([item, index]) => {
                const text = turnOutput(item);
                const blocks = Array.from(text.matchAll(/^```[^\n]*\n([\s\S]*?)^```/gm), match => match[1]);
                return [[String(index), text], ...blocks.map((block, i) => [index + '.' + (i + 1), block])];
              });
              const id = await terminal.choose('복사할 답변 또는 코드 블록', rows, null, { search: true });
              if (id) { await copy(rows.find(row => row[0] === id)[1]); print('클립보드에 복사했습니다.'); }
              break;
            }
            const item = state.turns[Number(arg) - 1];
            if (!item || !turnOutput(item)) throw new Error('복사할 답변이 없습니다.');
            await copy(turnOutput(item)); print('답변을 복사했습니다.'); break;
          }
          case '/export': {
            const value = line.trimStart().slice(spelling.length).trim().replace(/^(["'])(.*)\1$/, '$2');
            if (!value) throw new Error('사용법: /export 파일경로');
            if (agent.permission === 'read-only' || state.planMode) throw new Error('읽기 전용 세션입니다.');
            const path = resolve(root, value);
            assertContained(root, await realpath(resolve(path, '..')));
            if (agent.permission !== 'auto-edit' && !await confirm('대화 내보내기 · ' + path)) break;
            await writeFile(path, exportChat(state), { flag: 'wx' });
            print(path); break;
          }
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
            next_context: agent.context(state), plan: Boolean(state.planMode), goal: state.goal, last_usage: state.usage, permission: agent.permission, search: agent.search }, null, 2)); break;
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
          case '/transcript': await viewChat(); break;
          case '/history': print(state.turns.map((t, i) => `${i + 1}. [${t.status}] ${t.prompt.replace(/\s+/g, ' ').slice(0, 80)}`).join('\n')); break;
          case '/show': {
            const t = state.turns[Number(arg) - 1]; if (!t) throw new Error('/show 턴번호');
            if (t.status === 'interrupted') print('[중단된 턴]');
            print(t.prompt + '\n\n' + transcript(t));
            print(taskSummary(t)); break;
          }
          case '/diff': print(state.turns.flatMap(t => t.patches).join('\n') || '이 세션에서 수정한 파일이 없습니다.'); break;
          case '/sessions': print(sessionRows(store)); break;
          case '/rename': {
            const name = arg || (await terminal.line('세션 이름 › ', true))?.trim();
            if (name) { state.name = name; print(name); }
            break;
          }
          case '/archive':
            state.archived = true;
            store.save(state);
            // Fall through to a clean session.
          case '/clear':
          case '/new': {
            state = store.create({ ...fresh(store.defaultsFor(url)), name: command === '/new' ? arg || undefined : undefined });
            requestedModel = undefined; agent.workspace = new Workspace(root);
            if (command === '/clear' && process.stderr.isTTY) process.stderr.write('\x1b[2J\x1b[H');
            print(state.name || state.id); break;
          }
          case '/fork': state = fork(state); agent.workspace = new Workspace(root); print(state.id); break;
          case '/side': {
            if (state.sideOf) {
              if (arg) throw new Error('보조 대화에서는 /side로 원래 대화에 돌아갈 수 있습니다.');
              state = store.open(state.sideOf);
            } else {
              const source = structuredClone(state);
              state = store.create({ ...source, id: randomUUID(), archived: false, sideOf: source.id,
                name: (source.name || 'Writer') + ' · 보조 대화', goal: undefined });
            }
            requestedModel = undefined;
            agent.workspace = new Workspace(root);
            print(state.name || state.id);
            if (arg) await turn(arg);
            break;
          }
          case '/resume': {
            const target = arg === 'last' ? store.list().find(row => row.id !== state.id)?.id
              : arg || await picker('이어쓸 세션', state.id);
            if (arg === 'last' && !target) throw new Error('이어서 쓸 다른 세션이 없습니다.');
            if (!target) break;
            state = store.open(target); state.archived = false; requestedModel = undefined; agent.workspace = new Workspace(root);
            print(state.name || state.id);
            const last = state.turns.at(-1);
            if (last) print(last.prompt + '\n\n' + transcript(last));
            break;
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
    process.off('SIGTERM', sigterm);
    store.close();
    await extensions.close();
  }
}
main().catch(e => { err(e.message); process.exitCode ||= 1; });
