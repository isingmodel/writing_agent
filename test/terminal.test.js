import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { Terminal } from '../lib/terminal.js';
import { Store, fresh } from '../lib/store.js';
import { DEFAULT_URL } from '../lib/api.js';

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
    const child = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(setup), cli, ...args],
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
      cli, 'exec', '--resume', id, ...args, '작업'], { cwd:root, env:{...process.env, WRITER_HOME:root, FAIL:fail} });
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
