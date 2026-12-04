import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { Terminal } from '../lib/terminal.js';
import { ownedTail } from '../lib/inline-viewport.js';
import { columnsOf } from '../lib/terminal-surface.js';
import { Store, fresh } from '../lib/store.js';
import { DEFAULT_URL } from '../lib/api.js';

function richTerminal(t, fullscreen = false) {
  const oldTerm = process.env.TERM;
  process.env.TERM = 'xterm-256color';
  t.after(() => { if (oldTerm === undefined) delete process.env.TERM; else process.env.TERM = oldTerm; });
  const input = new PassThrough(), output = new PassThrough();
  input.isTTY = output.isTTY = true;
  Object.assign(output, { columns: 80, rows: 22 });
  const packets = [];
  output.on('data', data => packets.push(data.toString()));
  const tty = new Terminal(() => false, input, output, { fullscreen });
  t.after(() => tty.rl.close());
  tty.active = () => {};
  tty.footer = () => '모델 상태';
  return { tty, input, output, packets, surface: tty.surface };
}

test('streamed Korean paragraphs reflow across resizes without changing spaces or emphasis', t => {
  const { tty, surface, output } = richTerminal(t, true);
  tty.replaceDraft('입력 중', 2);
  const source = '그 복잡성이 *필요한지 판별하는 실험*을 설계했다는 데 있습니다.  새 내용을 많이 추가하기보다 그 판단이 첫 두 쪽에서 보이게 하는 것이, 이번 과제에 가장 효과적인 수정입니다.';
  for (const [i, char] of [...source].entries()) {
    surface.delta(char, 'answer');
    if (i === 13 || i === 41 || i === 61) {
      output.columns = i === 41 ? 67 : 28;
      output.emit('resize');
    } else if (i % 7 === 0) surface.render();
  }
  surface.delta('\r', 'answer');
  surface.delta('\n  다음 문단  그대로\n```py\nprint("*값*")\n```\n\\*별표\\*', 'answer');
  output.emit('resize'); // A real newline can be waiting for the next frame.
  surface.flush();
  const expected = ['  ' + source.replaceAll('*', ''), '    다음 문단  그대로', '  ```py', '  print("*값*")', '  ```', '  *별표*'];
  assert.deepEqual(surface.history.map(stripVTControlCharacters), expected);
  output.columns = 108;
  output.emit('resize');
  assert.deepEqual(surface.history.map(stripVTControlCharacters), expected);
  assert.equal(tty.rl.line, '입력 중');
  assert.equal(tty.rl.cursor, 2);
});

test('transport bursts and typing patch only changed rows and leave the composer visible', t => {
  const { tty, input, surface, packets } = richTerminal(t);
  tty.replaceDraft('보충 요청');
  surface.delta('시작', 'commentary');
  surface.render();
  packets.length = 0;
  for (const char of '가나다라마바사') { surface.working(''); surface.delta(char, 'commentary'); }
  surface.render();
  assert.equal(packets.length, 1);
  assert.doesNotMatch(packets[0], /보충 요청|모델 상태|\x1b\[J/);
  assert.match(packets[0], /^\x1b\[\?2026h.*가나다라마바사.*\x1b\[\?2026l$/s);
  packets.length = 0;
  input.write('!');
  assert.equal(tty.rl.line, '보충 요청!');
  assert.doesNotMatch(packets.join(''), /모델 상태|가나다라마바사|\x1b\[J/);
  packets.length = 0;
  surface.delta('최종', 'answer');
  assert.equal(packets.length, 1);
  assert.match(packets[0], /최종[\s\S]*보충 요청!/);
  packets.length = 0;
  surface.flush();
  assert.equal(packets.length, 1);
  assert.match(packets[0], /최종[\s\S]*보충 요청!/);
});

test('transcript width changes keep Korean, graphemes, and the selected reading position', async t => {
  const { tty, input, output } = richTerminal(t);
  const source = '한글  e\u0301 👩‍💻 '.repeat(120) + '마침';
  const popup = tty.view('대화', source);
  input.write('\x1b[5~');
  const anchor = Number(tty.choice.rows[tty.choice.index][0]);
  assert.ok(anchor > 0);
  for (const width of [28, 105, 31]) {
    output.columns = width;
    output.emit('resize');
    const { rows, index } = tty.choice;
    assert.equal(rows.map(([, text]) => text).join(''), source);
    assert.ok(rows.every(([, text]) => columnsOf(text) <= width - 3));
    assert.ok(Number(rows[index][0]) <= anchor && (index === rows.length - 1 || Number(rows[index + 1][0]) > anchor));
    assert.ok(rows.every(([, text]) => !/^[\u0301\u200d]|\u200d$/u.test(text)));
  }
  tty.key(null, { name: 'escape' });
  await popup;
});

test('inline resize anchors only visible app content, even when the terminal clipped the footer', () => {
  const history = ['  앞에서 시작한 긴 문장', '  보존할  원고'];
  const dock = ['  첫 문단입니다', '▸ 입력 중', '  모델 상태'];
  assert.deepEqual(ownedTail(['긴 문장', '  보존할', '  원고', '  첫 문단', '입니다', '▸ 입력 중', ''], dock, history), { top: 1, first: 1 });
  assert.equal(ownedTail(['셸 기록', '다른 프로그램'], dock, history), undefined);
});

test('slash suggestions accept arrows, exact commands, Tab and ordinary arguments', async t => {
  const input = new PassThrough(), output = new PassThrough();
  let screen = '';
  output.on('data', d => { screen += d; });
  const tty = new Terminal(() => false, input, output);
  t.after(() => tty.rl.close());
  let reply = tty.line('writer › ', false, true);
  input.write('/mo');
  assert.match(screen, /명령 선택/);
  input.write('\x1b[B\r');
  assert.equal(await reply, '/mode');
  reply = tty.line('writer › ', false, true);
  input.write('/mode\r');
  assert.equal(await reply, '/mode');
  reply = tty.line('writer › ', false, true);
  input.write('/eff\thigh\r');
  assert.equal(await reply, '/effort high');
  reply = tty.line('… ');
  input.write('/mo\r');
  assert.equal(await reply, '/mo');
});

test('picker starts at saved value, selects with arrows, and cancels without submitting text', async t => {
  const input = new PassThrough(), output = new PassThrough();
  output.resume();
  const tty = new Terminal(() => false, input, output);
  t.after(() => tty.rl.close());
  const rows = [['low', ''], ['medium', ''], ['high', '']];
  let picked = tty.choose('추론 강도', rows, 'medium');
  input.write('\x1b[B\r');
  assert.equal(await picked, 'high');
  picked = tty.choose('추론 강도', rows, 'high');
  input.write('\x1b[A\x1b');
  assert.equal(await picked, null);
  const next = tty.line('writer › ', false, true);
  input.write('다음 문장\r');
  assert.equal(await next, '다음 문장');
});

test('upgrade recovers legacy choices once, keeps per-model effort and isolates proxy defaults', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'writer-pref-'));
  const store = new Store(dir, dir);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  store.create(fresh({ model: 'a', effort: 'low' }));
  const second = store.create(fresh({ model: 'b', effort: 'high' }));
  assert.equal(store.defaultsFor(DEFAULT_URL, true).model, 'b');
  assert.equal(store.preference(DEFAULT_URL, 'effort:a'), 'low');
  store.remember(second, DEFAULT_URL, { model: 'b', effort: 'medium' });
  store.create(fresh({ model: 'another', effort: 'ultra' }));
  assert.equal(store.defaultsFor(DEFAULT_URL, true).effort, 'medium');
  assert.equal(store.preference(DEFAULT_URL, 'effort:b'), 'medium');
  assert.deepEqual(store.defaultsFor('http://localhost:4321/v1'), {});
});

test('installed CLI workflow persists choices across launches and scopes auto-edit to the selected folder', async t => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'writer-ux-')));
  t.after(() => rm(home, { recursive: true, force: true }));
  const a = join(home, 'a'), b = join(home, 'b');
  await mkdir(a); await mkdir(b);
  const cli = fileURLToPath(new URL('../bin/writer.js', import.meta.url));
  const setup = `process.stdin.isTTY=true;process.stdout.isTTY=true;
    globalThis.fetch=async()=>Response.json({data:[{id:'first'},{id:'second'}]});`;
  const env = { ...process.env, WRITER_HOME: home };
  async function run(cwd, args, lines) {
    const child = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(setup), cli, '--no-start', ...args],
      { cwd, env, stdio: 'pipe' });
    let out = '', err = '', sent = false;
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => {
      err += d;
      if (!sent && err.includes('writer › ')) { sent = true; child.stdin.write(lines + '\n/quit\n'); }
    });
    const timer = setTimeout(() => child.kill(), 8000);
    try { const [code] = await once(child, 'close'); assert.equal(code, 0, err); }
    finally { clearTimeout(timer); }
    return out;
  }
  const status = text => JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
  const original = status(await run(a, ['-m', 'second', '--effort', 'high', '--auto-edit'], '/status'));
  assert.equal(original.model, 'second');
  assert.equal(original.permission, 'auto-edit');
  await run(a, [], '/model first\n/effort low\n/mode edit');
  const other = status(await run(b, [], '/status'));
  assert.deepEqual([other.model, other.effort, other.mode, other.permission], ['first', 'low', 'edit', 'ask']);
  const resumed = status(await run(a, ['resume', original.session], '/status'));
  assert.deepEqual([resumed.model, resumed.effort, resumed.permission], ['second', 'high', 'auto-edit']);
  const switched = status(await run(a, [], '/model second\n/status'));
  assert.equal(switched.effort, 'high');
  await run(a, [], '/permissions ask');
  assert.equal(status(await run(a, [], '/status')).permission, 'ask');
});

test('approval ignores earlier unsubmitted text and an in-flight paste', async t => {
  const input = new PassThrough(), output = new PassThrough();
  output.resume();
  const tty = new Terminal(() => false, input, output);
  t.after(() => tty.rl.close());
  input.write('y');
  let answer = tty.line('승인? ', true);
  input.write('\r');
  assert.equal(await answer, '');
  input.write('\x1b[200~y');
  answer = tty.line('승인? ', true);
  input.write('es\x1b[201~\r');
  assert.equal(await answer, '');
});

test('bracketed paste keeps multiline text in the composer until Enter', async t => {
  const input = new PassThrough(), output = new PassThrough();
  output.resume();
  const tty = new Terminal(() => false, input, output);
  t.after(() => tty.rl.close());
  const answer = tty.line('writer › ', false, true);
  input.write('\x1b[200~첫 단락\n/quit\n마지막 문장\x1b[201~');
  assert.equal(tty.rl.line, '첫 단락\n/quit\n마지막 문장');
  assert.equal(tty.queue.length, 0);
  input.write('\r');
  assert.equal(await answer, '첫 단락\n/quit\n마지막 문장');
});

test('Shift+Enter inserts at the caret and plain Enter sends the whole draft', async t => {
  const { tty, input } = richTerminal(t);
  const answer = tty.line('writer › ', false, true);
  input.write('/mo');
  assert.ok(tty.suggestions);
  input.write('\x1b[13;2u다음줄');
  assert.equal(tty.suggestions, null);
  input.write('\x1b[D'); // Move before the final character.
  input.write('\x1b[27;2;');
  input.write('13~');
  assert.equal(tty.rl.line, '/mo\n다음\n줄');
  assert.equal(tty.rl.cursor, '/mo\n다음\n'.length);
  input.write('\r');
  assert.equal(await answer, '/mo\n다음\n줄');

  const steered = [];
  tty.active = line => steered.push(line);
  input.write('하나\x1b[13;2:1u\x1b[13;2:3u둘');
  assert.deepEqual(steered, []);
  input.write('\r');
  assert.deepEqual(steered, ['하나\n둘']);
});

test('vertical arrows edit wrapped Korean drafts without losing text or the preferred column', async t => {
  const { tty, input, output } = richTerminal(t);
  output.columns = 11; // Eight cells per draft row after the prompt and right margin.
  const answer = tty.line('writer › ', false, true);
  const first = '가나다라마바사아자차카타';
  input.write('\x1b[200~' + first + '\n끝\x1b[201~x\x1b[DY');
  const end = tty.rl.cursor;
  input.write('\x1b[A');
  assert.equal(tty.rl.cursor, 9);
  input.write('\x1b[A');
  assert.equal(tty.rl.cursor, 5);
  input.write('\x1b[B\x1b[B');
  assert.equal(tty.rl.cursor, end);
  output.columns = 80;
  output.emit('resize');
  input.write('\x1b[A');
  assert.equal(tty.rl.cursor, 1);
  input.write('\x1b[B\r');
  assert.equal(await answer, first + '\n끝Yx');
});

test('plain editor crosses empty and grapheme-filled lines and still searches single-line history', async t => {
  const input = new PassThrough(), output = new PassThrough();
  input.isTTY = output.isTTY = true;
  output.columns = 12;
  output.resume();
  const tty = new Terminal(() => false, input, output, { rich: false });
  t.after(() => tty.rl.close());
  for (const item of ['earlier entry', 'other']) {
    const submitted = tty.line('> ', false, true);
    input.write(item + '\r');
    assert.equal(await submitted, item);
  }
  const answer = tty.line('> ', false, true);
  input.write('ear\x1b[A');
  assert.equal(tty.rl.line, 'earlier entry');
  const first = '길다'.repeat(20) + '👩‍💻e\u0301';
  const draft = first + '\n\n' + '가'.repeat(40) + 'x';
  tty.replaceDraft(draft);
  input.write('\x1b[A\x1b[A');
  assert.equal(tty.rl.cursor, first.indexOf('👩‍💻'));
  input.write('\x1b[B\x1b[B');
  assert.equal(tty.rl.cursor, tty.rl.line.length);
  input.write('\r');
  assert.equal(await answer, draft);
});

test('extended keyboard mode restores on editor handoff and keeps modal and editing shortcuts', async t => {
  const { tty, input, packets } = richTerminal(t);
  const modeChanges = () => packets.filter(packet => ['\x1b[>1u', '\x1b[<u'].includes(packet));
  const menu = tty.choose('선택', [['항목', '']]);
  input.write('\x1b[13;2u');
  assert.ok(tty.choice);
  input.write('\x1b[27u'); // Escape in disambiguation mode.
  assert.equal(await menu, null);
  tty.replaceDraft('원고');
  input.write('\x1b[97;5u'); // Ctrl+A moves to the start of the draft.
  assert.equal(tty.rl.cursor, 0);
  await tty.suspend(() => assert.deepEqual(modeChanges(), ['\x1b[>1u', '\x1b[<u']));
  tty.rl.close();
  assert.deepEqual(modeChanges(), ['\x1b[>1u', '\x1b[<u', '\x1b[>1u', '\x1b[<u']);
});

test('modified chords do not confirm approvals or leave partial key reports in a draft', async t => {
  const { tty, input } = richTerminal(t);
  const approval = tty.choose('승인', [['no', ''], ['yes', '']], 'yes', { blocking: true, hotkeys: { y: 'yes' } });
  for (const report of ['\x1b[121;9u', '\x1b[13;5u', '\x1b[13;3u', '\x1b[13;2u']) {
    input.write(report);
    assert.ok(tty.choice);
  }
  input.write('y');
  assert.equal(await approval, 'yes');
  input.write('원고\x1b[97:65;5u'); // An unrequested alternate-key report.
  assert.equal(tty.rl.line, '원고');
});

test('Num Lock preserves navigation and keypad Enter edits and submits the draft', async t => {
  const { tty, input } = richTerminal(t);
  const answer = tty.line('writer › ', false, true);
  input.write('가나다\x1b[1;129D'); // Left with Num Lock on.
  assert.equal(tty.rl.cursor, 2);
  input.write('\x1b[57417u\x1b[57414;130u'); // Keypad Left, then Shift+keypad Enter.
  assert.equal(tty.rl.line, '가\n나다');
  input.write('\x1b[3;129~\x1b[57414u'); // Delete, then keypad Enter.
  assert.equal(await answer, '가\n다');
});

test('Ctrl+Z releases keyboard mode and fg restores the input TTY', { skip: process.platform === 'win32' }, t => {
  const { tty, input, packets } = richTerminal(t);
  const rawMode = t.mock.fn();
  input.setRawMode = rawMode;
  const stop = t.mock.method(process, 'kill', () => true);
  input.write('\x1b[122;5u');
  assert.ok(packets.includes('\x1b[<u'));
  assert.deepEqual(stop.mock.calls[0].arguments, [process.pid, 'SIGTSTP']);
  packets.length = 0;
  process.emit('SIGCONT');
  assert.ok(packets.includes('\x1b[>1u'));
  assert.deepEqual(rawMode.mock.calls.map(call => call.arguments[0]), [false, true]);
});

test('resumed exec overrides stay out of stored checkpoints, including on failure', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'writer-oneshot-')));
  const store = new Store(root, root);
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  const original = store.create(fresh({ model: 'a', effort: 'high' }));
  store.release();
  store.setPreferences(DEFAULT_URL, { initialized: true, 'effort:a': 'low' });
  const cli = fileURLToPath(new URL('../bin/writer.js', import.meta.url));
  const setup = `globalThis.fetch=async(url,init)=>{
    if(url.endsWith('/models'))return Response.json({data:[{id:'a'},{id:'b'}]});
    const r=JSON.parse(init.body);if(process.env.FAIL)return new Response('offline',{status:503});
    return Response.json({status:'completed',output:[{type:'message',role:'assistant',content:[{type:'output_text',text:r.model+'/'+r.reasoning.effort}]}]});
  }`;
  async function exec(id, args, fail = '') {
    const child = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(setup),
      cli, 'exec', '--no-start', '--resume', id, ...args, '작업'], { cwd:root, env:{...process.env, WRITER_HOME:root, FAIL:fail} });
    let stdout = '';
    child.stdout.on('data', d => { stdout += d; }); child.stderr.resume();
    assert.equal((await once(child, 'close'))[0], fail ? 1 : 0);
    return stdout.trim();
  }
  const flags = ['-m','b','--effort','low','--mode','edit','--no-auto-compact','--compact-at','3000'];
  assert.equal(await exec(original.id, flags), 'b/low');
  assert.deepEqual(store.snapshot(original.id).settings, original.settings);
  await exec(original.id, flags, 'yes');
  assert.deepEqual(store.snapshot(original.id).settings, original.settings);
  assert.equal(store.snapshot(original.id).turns.at(-1).status, 'interrupted');
  const unbound = store.create(fresh());
  store.release();
  assert.equal(await exec(unbound.id, ['--effort','high']), 'a/high');
});

test('Tab saves a literal multiline follow-up through a later approval', async t => {
  const input = new PassThrough(), output = new PassThrough();
  output.resume();
  const tty = new Terminal(() => false, input, output);
  t.after(() => tty.rl.close());
  tty.active = () => assert.fail('Tab steered the active request');
  input.write('\x1b[200~first\nsecond\x1b[201~\t');
  const approval = tty.line('승인? ', true);
  input.write('n\r');
  assert.equal(await approval, 'n');
  assert.equal(await tty.line('writer › ', false, true), 'first\nsecond');
});

test('quick file query and double Escape reach their shortcuts', async t => {
  const input = new PassThrough(), output = new PassThrough();
  output.resume();
  const tty = new Terminal(() => false, input, output);
  t.after(() => tty.rl.close());
  let open, edited;
  const ready = new Promise(done => { open = done; });
  const edit = new Promise(done => { edited = done; });
  tty.mention = async () => {
    await ready;
    assert.equal(await tty.choose('파일 찾기', [['notes.md',''],['doc.md','']], null, {search:true}), 'doc.md');
  };
  tty.editPrevious = edited;
  tty.line('writer › ', false, true);
  input.write('@doc');
  open();
  await new Promise(done => setImmediate(done));
  assert.equal(tty.choice.query, 'doc');
  input.write('\r');
  await new Promise(done => setImmediate(done));
  tty.key(null, {name:'escape',meta:true,sequence:'\x1b\x1b'});
  await edit;
});

test('real terminal chrome shows a composer below popups and handles contextual shortcuts', async t => {
  const old = process.env.TERM;
  process.env.TERM = 'xterm-256color';
  t.after(() => { if (old === undefined) delete process.env.TERM; else process.env.TERM = old; });
  const input = new PassThrough(), output = new PassThrough();
  input.isTTY = output.isTTY = true;
  output.columns = 55;
  output.rows = 20;
  let screen = '';
  output.on('data', value => { screen += value; });
  const tty = new Terminal(() => false, input, output);
  t.after(() => tty.rl.close());
  tty.footer = () => 'Model · Low · /workspace';
  const fired = [];
  tty.keyHelp = () => fired.push('help');
  tty.cycleEffort = n => fired.push(n);
  tty.togglePlan = () => fired.push('plan');
  tty.cancel = () => fired.push('cancel');
  const pending = tty.line('writer › ', false, true);
  input.write('/mo');
  assert.match(screen, /모델과 추론 강도 선택[\s\S]*\/mo[\s\S]*Model · Low/);
  tty.replaceDraft('');
  tty.suggestions = null;
  input.write('?');
  await new Promise(resolve => setImmediate(resolve));
  input.write('\x1b.');
  await new Promise(resolve => setImmediate(resolve));
  input.write('\x1b[Z');
  input.write('한 문장\n두 문장');
  assert.equal(tty.rl.line, '한 문장\n두 문장');
  input.write('\r');
  assert.equal(await pending, '한 문장\n두 문장');
  tty.active = () => {};
  tty.key(undefined, { name:'escape', sequence:'\x1b' });
  assert.deepEqual(fired, ['help',1,'plan','cancel']);
});

test('approval preempts a busy keyboard picker without locking input or wiping the draft', async t => {
  const old = process.env.TERM;
  process.env.TERM = 'xterm-256color';
  t.after(() => { if (old === undefined) delete process.env.TERM; else process.env.TERM = old; });
  const input = new PassThrough(), output = new PassThrough();
  input.isTTY = output.isTTY = true;
  output.resume();
  const tty = new Terminal(() => false, input, output);
  t.after(() => tty.rl.close());
  tty.active = () => {};
  tty.mention = () => tty.choose('Files', [['draft.md', '']]);
  tty.replaceDraft('follow-up ');
  input.write('@');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(tty.choice.title, 'Files');
  let interruptions = 0;
  tty.cancel = () => interruptions++;
  let approval = tty.choose('Approval', [['yes', ''], ['no', '']], 'no', { blocking: true, hotkeys: { y: 'yes' } });
  assert.equal(await tty.choose('Late file query', [['draft.md', '']]), null);
  input.write('y');
  assert.equal(await approval, 'yes');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(tty.shortcut, false);
  assert.equal(tty.rl.line, 'follow-up ');
  approval = tty.choose('Approval', [['yes', ''], ['no', '']], 'no', { blocking: true });
  input.write('\x03');
  assert.equal(await approval, null);
  assert.equal(interruptions, 1);
  input.write('new text');
  assert.equal(tty.rl.line, 'follow-up new text');
});

test('editor suspension buffers output and fenced text and /clear survive a redraw', async t => {
  const oldTerm = process.env.TERM, oldColor = process.env.NO_COLOR;
  process.env.TERM = 'xterm-256color';
  delete process.env.NO_COLOR;
  t.after(() => {
    if (oldTerm === undefined) delete process.env.TERM; else process.env.TERM = oldTerm;
    if (oldColor === undefined) delete process.env.NO_COLOR; else process.env.NO_COLOR = oldColor;
  });
  const input = new PassThrough(), output = new PassThrough();
  input.isTTY = output.isTTY = true;
  let outputText = '';
  output.on('data', data => { outputText += data; });
  const tty = new Terminal(() => false, input, output);
  t.after(() => tty.rl.close());
  tty.active = () => {};
  tty.surface.write('before clearing');
  let finish;
  const editing = tty.suspend(() => new Promise(resolve => { finish = resolve; }));
  const before = outputText;
  tty.surface.delta('```py\r', 'answer');
  tty.surface.delta('\n# keep this comment\r\nprint("literal")\n```\n', 'answer');
  tty.surface.write('after code');
  assert.equal(outputText, before);
  finish();
  await editing;
  assert.match(outputText, /```py\r\n  # keep this comment\r\n/);
  tty.surface.clear();
  outputText = '';
  tty.surface.resize();
  assert.doesNotMatch(outputText, /before clearing|after code|keep this comment/);
  tty.replaceDraft('one\ntwo', 3);
  assert.equal(tty.surface.cursorRow, 0);
});

test('CLI refreshes the model picker and validates effort against the active catalog', async t => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'writer-catalog-')));
  t.after(() => rm(home, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL('../bin/writer.js', import.meta.url));
  const fake = `let lists=0;
    globalThis.fetch=async (url,init)=>{
      if(url.endsWith('/models')) {
        const data=[{id:'first',supported_reasoning_levels:['low']}];
        if(++lists>1)data.push({id:'new',supported_reasoning_levels:['high']});
        return Response.json({data});
      }
      const req=JSON.parse(init.body);
      return Response.json({status:'completed',output:[{type:'message',role:'assistant',content:[{type:'output_text',text:req.model+'/'+req.reasoning.effort}]}]});
    };`;
  const env = { ...process.env, WRITER_HOME: home };
  async function run(args, lines) {
    const script = (lines ? 'process.stdin.isTTY=true;process.stdout.isTTY=true;' : '') + fake;
    const child = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(script), cli, '--no-start', ...args],
      { cwd: home, env });
    let stdout = '', stderr = '', sent = false;
    child.stdout.on('data', data => { stdout += data; });
    child.stderr.on('data', data => {
      stderr += data;
      if (lines && !sent && stderr.includes('writer › ')) { sent = true; child.stdin.write(lines + '\n/quit\n'); }
    });
    const timer = setTimeout(() => child.kill(), 5000);
    try { return { code: (await once(child, 'close'))[0], stdout, stderr }; }
    finally { clearTimeout(timer); }
  }
  const catalog = await run([], '/model first\n/model new\n/status');
  assert.equal(catalog.code, 0, catalog.stderr);
  assert.match(catalog.stdout, /first · low\nnew · high/);
  const implicit = await run(['exec', '-m', 'first', '원고']);
  assert.equal(implicit.stdout.trim(), 'first/low');
  const invalid = await run(['exec', '-m', 'first', '--effort', 'ultra', '원고']);
  assert.equal(invalid.code, 1);
  assert.match(invalid.stderr, /선택 가능: low/);
  assert.equal(invalid.stdout, '');
});

test('queued paste lines survive dispatch and a later goal error preserves recorded completion', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'writer-typeahead-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL('../bin/writer.js', import.meta.url));
  const setup = `process.stdin.isTTY = process.stdout.isTTY = true;
    globalThis.fetch = async (url, init) => {
      if (url.endsWith('/models')) return Response.json({ data: [{ id: 'editor' }] });
      const { tools, input } = JSON.parse(init.body);
      if (input.some(item => item.call_id === 'progress')) return new Response('offline', { status: 503 });
      if (!tools.some(tool => tool.name === 'update_goal_progress')) {
        return Response.json({ output: [{ type: 'message', role: 'assistant', content: [{ text: 'ok' }] }] });
      }
      return Response.json({ output: [{ type: 'function_call', name: 'update_goal_progress', call_id: 'progress',
        arguments: JSON.stringify({ status: 'complete', evidence: 'checked' }) }] });
    };`;
  const child = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(setup), cli, '--no-start'],
    { cwd: root, env: { ...process.env, WRITER_HOME: root } });
  let logs = '', sent = false;
  child.stdout.resume();
  child.stderr.on('data', part => {
    logs += part;
    if (!sent && logs.includes('writer › ')) {
      sent = true;
      child.stdin.write('/paste\rfirst\rsecond\r/end\r/goal check manuscript\r/quit\r');
    }
  });
  const timeout = setTimeout(() => child.kill('SIGKILL'), 8000);
  try { assert.equal((await once(child, 'close'))[0], 0, logs); }
  finally { clearTimeout(timeout); }
  const store = new Store(root, root);
  try {
    const state = store.snapshot('last');
    assert.equal(state.turns[0].prompt, 'first\nsecond');
    assert.equal(state.turns.at(-1).status, 'interrupted');
    assert.equal(state.goal.status, 'complete');
    assert.equal(state.goal.evidence, 'checked');
  } finally { store.close(); }
});
