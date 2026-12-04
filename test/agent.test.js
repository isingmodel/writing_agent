import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, symlink, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Agent, instructions } from '../lib/agent.js';
import { Workspace, transcript } from '../lib/tools.js';
import { Store, fresh } from '../lib/store.js';
import { endpoint, respond } from '../lib/api.js';
import { Extensions } from '../lib/mcp.js';

const model = 'fixture-writer';
const signal = new AbortController().signal;
const msg = text => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
const call = (name, args, id) => ({ type: 'function_call', call_id: id, name, arguments: JSON.stringify(args) });
async function fixture(t, settings = {}) {
  const folder = await realpath(await mkdtemp(join(tmpdir(), 'writer-test-')));
  const root = join(folder, 'manuscripts');
  await mkdir(root);
  const store = new Store(root, join(folder, 'data'));
  t.after(() => store.close());
  const state = store.create(fresh({ model, ...settings }));
  const agent = new Agent({ url: endpoint(), workspace: new Workspace(root), guidance: await instructions(root),
    extensions: new Extensions(), permission: 'ask', confirm: async () => false, store, notice: () => {} });
  return { state, agent, store, root, folder };
}
function backend(t, fn) {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const body = JSON.parse(init.body);
    requests.push(body);
    assert.equal(body.store, false);
    assert.equal(body.stream, true);
    assert.equal(body.previous_response_id, undefined);
    const output = await fn(body, requests.length);
    if (output instanceof Response) return output;
    return Response.json({ status: 'completed', output, usage: { total_tokens: 120 } });
  });
  return requests;
}

test('streaming accepts SSE labeled JSON, split UTF-8 and CRLF events; truncated stream fails', async t => {
  const text = '원고예요.';
  const response = { output: [], status: 'completed' };
  const sse = 'event: response.output_text.delta\r\ndata: ' + JSON.stringify({ type: 'response.output_text.delta', delta: text })
    + '\r\n\r\ndata: ' + JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: msg(text) })
    + '\r\n\r\ndata: ' + JSON.stringify({ type: 'response.completed', response }) + '\r\n\r\n';
  let truncated = false;
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
    start(c) {
      for (const byte of Buffer.from(truncated ? sse.split('\r\n\r\n')[0] + '\n\n' : sse)) c.enqueue(Uint8Array.of(byte));
      c.close();
    }
  }), { headers: { 'Content-Type': 'application/json' } }));
  const deltas = [];
  const result = await respond(endpoint(), {}, signal, s => deltas.push(s));
  assert.deepEqual(result.output, [msg(text)]);
  assert.deepEqual(deltas, [text]);
  truncated = true;
  await assert.rejects(respond(endpoint(), {}, signal), /완료된 응답/);
});

test('automatic compaction, resume, exact text recovery and fork independence', async t => {
  const { state, agent, store } = await fixture(t, { limit: 1000, effort: 'high' });
  const original = '서술자의 첫 문장. '.repeat(350);
  const requests = backend(t, (body, n) => {
    assert.equal(body.model, model);
    assert.equal(body.reasoning.effort, 'high');
    if (body.instructions.startsWith('Create a concise handoff')) return [msg('Turn 1. 원문은 read_turn(1)에 있다.')];
    if (n === 1) return [msg(original)];
    if (!body.input.some(i => i.type === 'function_call_output')) return [call('read_turn', { turn: 1 }, 'a')];
    const result = body.input.find(i => i.call_id === 'a' && i.type === 'function_call_output');
    assert.ok(JSON.parse(result.output).text.endsWith(original));
    assert.ok(body.input.some(i => i.role === 'user' && i.content === '첫 문장 복원'));
    return [msg('서술자의 첫 문장.')];
  });
  await agent.turn(state, '초고', signal, () => {});
  await agent.turn(state, '첫 문장 복원', signal, () => {});
  assert.ok(requests.some(r => r.instructions.startsWith('Create a concise handoff')));
  assert.ok(state.covered > 0);
  assert.equal(transcript(store.open(state.id).turns[0]), original);
  const fork = store.create({ ...structuredClone(state), id: 'test-fork' });
  fork.settings.mode = 'critique';
  store.save(fork);
  assert.equal(store.open(state.id).settings.mode, 'auto');
});

test('failed manual compaction leaves current checkpoint and original draft intact', async t => {
  const { state, agent } = await fixture(t);
  backend(t, (_body, n) => n === 1 ? [msg('그날의 파도')] : new Response('provider unavailable', { status: 503 }));
  await agent.turn(state, '제목', signal, () => {});
  await assert.rejects(agent.compact(state, signal), /503/);
  assert.equal(state.covered, 0);
  assert.equal(state.summary, '');
  assert.equal(transcript(state.turns[0]), '그날의 파도');
});

test('agent completes read-edit cycle and records exact patch; a denied edit is reported to the model', async t => {
  const { state, agent, root } = await fixture(t);
  const path = 'scene.txt';
  await writeFile(join(root, path), '누구나 누구나 안다.\n');
  let allow = false;
  agent.confirm = async patch => { assert.match(patch, /-누구나 누구나/); return allow; };
  const responses = [
    [call('read_file', { path }, 'read')], [call('edit_file', { path, before: '누구나 누구나', after: '누구나' }, 'deny')],
    [msg('제안만 드렸습니다.')], [call('edit_file', { path, before: '누구나 누구나', after: '누구나' }, 'accept')], [msg('저장했습니다.')],
  ];
  const requests = backend(t, (_b, n) => responses[n - 1]);
  await agent.turn(state, '한 곳만 수정', signal, () => {});
  assert.match(requests[2].input.at(-1).output, /승인되지/);
  assert.equal(await readFile(join(root, path), 'utf8'), '누구나 누구나 안다.\n');
  allow = true;
  await agent.turn(state, '수정 적용', signal, () => {});
  assert.equal(await readFile(join(root, path), 'utf8'), '누구나 안다.\n');
  assert.match(state.turns[1].patches[0], /\+누구나 안다/);
});

test('workspace boundaries, read-only access, unique matches, concurrent external edits', async t => {
  const { state, agent, folder, root } = await fixture(t);
  const ctx = { state, signal, permission: 'auto-edit' };
  const run = (name, args) => agent.workspace.run(name, args, ctx);
  await symlink(folder, join(root, 'outside'));
  for (const path of ['../other', 'outside/file']) await assert.rejects(run('read_file', { path }));
  await writeFile(join(root, 'a'), 'xx');
  await run('read_file', { path: 'a' });
  await assert.rejects(run('edit_file', { path: 'a', before: 'x', after: 'y' }), /한 곳/);
  ctx.permission = 'read-only';
  await assert.rejects(run('write_file', { path: 'b', text: 'new' }), /읽기 전용/);
  ctx.permission = 'ask';
  ctx.confirm = async () => { await writeFile(join(root, 'a'), 'author edit'); return true; };
  await assert.rejects(run('edit_file', { path: 'a', before: 'xx', after: 'y' }), /변경/);
  assert.equal(await readFile(join(root, 'a'), 'utf8'), 'author edit');
});

test('concurrent sessions cannot acquire an in-use manuscript conversation', async t => {
  const { state, store, folder, root } = await fixture(t);
  const second = new Store(root, join(folder, 'data'));
  t.after(() => second.close());
  assert.throws(() => second.open(state.id), /사용하고/);
  store.release();
  assert.equal(second.open(state.id).id, state.id);
});

test('configured stdio MCP tool can be listed and called only with approval', async t => {
  const { folder, root } = await fixture(t);
  const script = new URL('../fixtures/mcp-server.mjs', import.meta.url).pathname;
  const config = join(folder, 'mcp.json');
  await writeFile(config, JSON.stringify({ mcpServers: { editorial: { command: process.execPath, args: [script] } } }));
  const ext = new Extensions();
  try {
    await ext.connect(config, root);
    const entry = [...ext.tools.values()][0];
    assert.equal(entry.name, 'house_style');
    const ctx = { permission: 'ask', signal, confirm: async () => false };
    await assert.rejects(ext.call(entry, {}, ctx), /미승인/);
    ctx.confirm = async () => true;
    assert.match((await ext.call(entry, {}, ctx)).text, /해요체/);
  } finally { await ext.close(); }
});

test('external command requires distinct approval and passes arguments literally in the workspace', async t => {
  const { root } = await fixture(t);
  const { runCommand } = await import('../lib/command.js');
  const ctx = { permission: 'auto-edit', signal, confirm: async () => false };
  const input = { program: process.execPath, args: ['-e', 'console.log(process.cwd());console.log(process.argv[1])', '$(whoami)'] };
  await assert.rejects(runCommand(root, input, ctx), /미승인/);
  ctx.confirm = async () => true;
  const result = await runCommand(root, input, ctx);
  assert.equal(result.code, 0);
  assert.equal(result.output.trim(), root + '\n$(whoami)');
});

test('project style guidance uses local files and skips symlinks', async t => {
  const { folder, root } = await fixture(t);
  await writeFile(join(folder, 'other'), 'OUTSIDE_PROSE');
  await symlink(join(folder, 'other'), join(root, 'AGENTS.md'));
  await writeFile(join(root, 'STYLE.md'), '이 책은 해요체를 써요.');
  const guidance = await instructions(root);
  assert.match(guidance, /이 책은 해요체를 써요/);
  assert.doesNotMatch(guidance, /OUTSIDE_PROSE/);
});

test('interrupted stream keeps visible prose for resume and exact turn recovery', async t => {
  const { state, agent, store } = await fixture(t);
  const event = JSON.stringify({ type: 'response.output_text.delta', delta: '비가 그치면' });
  backend(t, () => new Response('data: ' + event + '\n\n'));
  const seen = [];
  await assert.rejects(agent.turn(state, '첫 문장', signal, text => seen.push(text)), /완료된 응답/);
  const restored = store.snapshot(state.id);
  assert.equal(restored.turns[0].status, 'interrupted');
  assert.equal(transcript(restored.turns[0]), seen.join(''));
  const original = await agent.workspace.run('read_turn', { turn: 1 }, { state: restored });
  assert.equal(original.text, '첫 문장\n\n비가 그치면');
  assert.equal(restored.turns[0].items.length, 0);
});

test('large parallel tool results can be compacted on provider overflow', async t => {
  const { state, agent, root } = await fixture(t, { limit: 100000 });
  const text = '물결'.repeat(900);
  await writeFile(join(root, 'draft'), text);
  const prompt = '두 부분을 읽고 합평해 줘.';
  let overflow = 0;
  const requests = backend(t, (body, n) => {
    if (n === 1) return [call('read_file', { path: 'draft', length: 900 }, 'first'),
      call('read_file', { path: 'draft', offset: 900 }, 'second')];
    if (body.instructions.startsWith('Create a concise handoff')) {
      assert.match(body.input[0].content, /first/);
      assert.match(body.input[0].content, /second/);
      return [msg('1번 턴의 두 문단은 물결을 묘사한다.')];
    }
    if (body.input.some(i => i.type === 'function_call_output')) {
      overflow++;
      return Response.json({ error: { code: 'context_length_exceeded' } }, { status: 400 });
    }
    assert.ok(body.input.some(i => i.role === 'user' && i.content === prompt));
    assert.ok(body.input.every(i => i.type !== 'function_call'));
    return [msg('리듬이 두 문단을 잇는다.')];
  });
  assert.equal(await agent.turn(state, prompt, signal, () => {}), '리듬이 두 문단을 잇는다.');
  assert.equal(overflow, 1);
  assert.equal(requests.length, 4);
});

test('archived prose retains the exact content-part boundaries of displayed prose', () => {
  const item = msg('서');
  item.content.push({ type: 'output_text', text: '울' });
  assert.equal(transcript({ items: [item, msg('다음 문장')] }), '서울\n다음 문장');
});

test('two sessions cannot silently publish conflicting edits to the same manuscript', async t => {
  const { state, root } = await fixture(t);
  const path = 'scene.txt';
  await writeFile(join(root, path), '첫 문장');
  state.turns.push({ patches: [] });
  const writers = [new Workspace(root), new Workspace(root)];
  let ready = 0;
  let release;
  const bothReady = new Promise(r => { release = r; });
  const context = { state, signal, permission: 'ask', confirm: async () => {
    if (++ready === 2) release();
    await bothReady;
    return true;
  } };
  await Promise.all(writers.map(w => w.run('read_file', { path }, context)));
  const edits = await Promise.allSettled(writers.map((w, i) => w.run('edit_file', {
    path, before: '첫 문장', after: '개정 ' + i,
  }, context)));
  const winner = edits.findIndex(r => r.status === 'fulfilled');
  assert.notEqual(winner, -1, edits.map(r => r.reason?.message).join(' / '));
  assert.equal(edits[1 - winner].status, 'rejected');
  assert.equal(await readFile(join(root, path), 'utf8'), '개정 ' + winner);
  assert.equal(state.turns[0].patches.length, 1);
});

test('reserved metadata path handling is independent of filesystem case sensitivity', async t => {
  const { state, agent } = await fixture(t);
  await assert.rejects(agent.workspace.run('read_file', { path: '.GiT/config' }, { state, signal }), /\.git/);
});

test('session can be recovered despite a stale PID that belongs to another live process', async t => {
  const { root, folder, store, state } = await fixture(t);
  store.release();
  store.db.prepare('UPDATE sessions SET owner=? WHERE id=?').run(process.pid, state.id);
  const reopened = new Store(root, join(folder, 'data'));
  try { assert.equal(reopened.open(state.id).id, state.id); } finally { reopened.close(); }
});

test('MCP identifiers survive server reordering and stay distinct for identical tool names', async t => {
  const { root, folder } = await fixture(t);
  const config = join(folder, 'mcp.json');
  const script = new URL('../fixtures/mcp-server.mjs', import.meta.url).pathname;
  const entry = { command: process.execPath, args: [script] };
  async function discover(names) {
    await writeFile(config, JSON.stringify({ mcpServers: Object.fromEntries(names.map(n => [n, entry])) }));
    const ext = new Extensions();
    try {
      await ext.connect(config, root);
      return Object.fromEntries([...ext.tools].map(([id, item]) => [item.server, id]));
    } finally { await ext.close(); }
  }
  const first = await discover(['자료', '교정']);
  assert.deepEqual(await discover(['교정', '자료']), first);
  assert.notEqual(first['자료'], first['교정']);
});

test('offline CLI can resume a retired model, recover from an initial request error, and show its manuscript', async t => {
  const { state, store, root, folder } = await fixture(t);
  state.turns.push({ prompt: '첫 원고', items: [msg('기록해 둔 문장')], status: 'done', patches: [] });
  store.save(state);
  store.release();

  const { spawn } = await import('node:child_process');
  const { once } = await import('node:events');
  // Exercise the real command entry point with terminal streams and an unavailable proxy.
  const setup = `process.stdin.isTTY=true; process.stdout.isTTY=true;
    globalThis.fetch=async()=>{process.stderr.write('MODEL_REQUEST\\n');throw new Error('offline')}`;
  const cli = new URL('../bin/writer.js', import.meta.url).pathname;
  async function run(initialPrompt) {
    const child = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(setup),
      cli, 'resume', 'last', '-C', root, '--no-start', ...(initialPrompt ? [initialPrompt] : [])],
      { env: { ...process.env, WRITER_HOME: join(folder, 'data') }, stdio: 'pipe' });
    const timer = setTimeout(() => child.kill(), 8000);
    let out = '', logs = '', sent = false;
    child.stdout.on('data', part => { out += part; });
    child.stderr.on('data', part => {
      logs += part;
      if (!sent && logs.includes('writer ›')) { sent = true; child.stdin.write('/show 1\n/quit\n'); }
    });
    try {
      const [code] = await once(child, 'close');
      assert.equal(code, 0, logs);
      assert.match(out, /기록해 둔 문장/);
      return logs;
    } finally { clearTimeout(timer); }
  }
  assert.doesNotMatch(await run(), /MODEL_REQUEST/);
  assert.match(await run('새 문장을 써 줘'), /모델 목록 연결 실패/);
});

test('smaller model context windows can summarize a long manuscript in smaller chunks', async t => {
  const { state, agent } = await fixture(t);
  const text = 'a'.repeat(3000) + '원고 끝';
  state.turns.push({ prompt: '원고', items: [msg(text)], patches: [], status: 'done' });
  let overflows = 0;
  const read = [];
  backend(t, body => {
    const source = body.input[0].content.split('Additional material:\n')[1];
    if (source.length > 1200) {
      overflows++;
      return new Response('context_length_exceeded', { status: 400 });
    }
    read.push(source);
    return [msg('짧은 요약')];
  });
  assert.ok(await agent.compact(state, signal));
  assert.ok(overflows > 0);
  assert.ok(read.join('').includes(text));
});

test('publication rejects a replaced parent directory and leaves the original document in place', async t => {
  const { root, state, agent } = await fixture(t);
  const { rename } = await import('node:fs/promises');
  const parent = join(root, 'drafts');
  await mkdir(parent);
  await writeFile(join(parent, 'a'), '원본');
  const ctx = { state, signal, permission: 'ask', confirm: async () => {
    await rename(parent, join(root, 'archived'));
    await mkdir(parent);
    await writeFile(join(parent, 'a'), '원본');
    return true;
  } };
  await agent.workspace.run('read_file', { path: 'drafts/a' }, ctx);
  await assert.rejects(agent.workspace.run('edit_file', { path: 'drafts/a', before: '원본', after: '수정' }, ctx), /폴더가 변경/);
  assert.equal(await readFile(join(parent, 'a'), 'utf8'), '원본');
  assert.equal(await readFile(join(root, 'archived/a'), 'utf8'), '원본');
});

test('200000 default upgrades old snapshots and saved defaults while honoring explicit limits', async t => {
  const { state, store } = await fixture(t);
  const scope = 'http://test';
  const insert = store.db.prepare('INSERT OR REPLACE INTO preferences VALUES (?,?,?)');
  for (const [version, saved, expected] of [[0, 24000, 200000], [0, 19000, 19000],
    [1, 150000, 200000], [1, 24000, 24000], [1, 180000, 180000]]) {
    insert.run(scope, 'limit', JSON.stringify(version ? { tokens: saved, version } : saved));
    assert.equal(store.defaultsFor(scope).limit, expected);
    const legacy = { ...state, compactDefaultsVersion: version || undefined, settings: { ...state.settings, limit: saved, auto: false } };
    delete legacy.settings.limitMode;
    store.db.prepare('UPDATE sessions SET body=? WHERE id=?').run(JSON.stringify(legacy), state.id);
    assert.equal(store.snapshot(state.id).settings.limit, expected);
    assert.equal(store.snapshot(state.id).settings.auto, false);
  }
  assert.equal(fresh().settings.limit, 200000);
  for (const limit of [24000, 150000, 200000]) {
    store.remember(state, scope, { limit, auto: false });
    assert.deepEqual(store.defaultsFor(scope), { limit, limitMode: 'custom', auto: false });
    assert.equal(store.snapshot(state.id).settings.limit, limit);
  }
  store.remember(state, scope, { limit: 200000, limitMode: 'default', auto: true });
  store.release();
  assert.equal(store.open(state.id).settings.limitMode, 'default');
  assert.deepEqual(store.defaultsFor(scope), { limit: 200000, limitMode: 'default', auto: true });
});

test('text presets retain arbitrary names across compaction settings migrations', async t => {
  const { store } = await fixture(t);
  const scope = 'presets:/writing';
  store.db.prepare('INSERT INTO preferences VALUES (?,?,?)').run(scope, 'limit', JSON.stringify({ version: 1, tokens: '기존 지시' }));
  assert.deepEqual(store.preferences(scope), [['limit', '기존 지시']]);
  store.setPreferences(scope, { limit: '요약 지시', limitMode: '퇴고 지시' });
  assert.equal(store.preference(scope, 'limit'), '요약 지시');
  assert.deepEqual(store.preferences(scope), [['limit', '요약 지시'], ['limitMode', '퇴고 지시']]);
});

test('usage calibration uses input only, counts changes, and ignores encrypted transport bytes', async () => {
  const { measure } = await import('../lib/tokens.js');
  const state = { covered: 0 };
  const body = { model: 'test', instructions: 'write', tools: [], input: [{ role: 'user', content: '원고' }] };
  const original = measure(body, state);
  state.tokenAnchor = { covered: 0, model: body.model, local: original.local, actual: 700 };
  state.usage = { input_tokens: 700, total_tokens: 49000, cached_tokens: 600 };
  assert.equal(measure(body, state).count, 700);
  body.input.push({ type: 'reasoning', encrypted_content: 'a'.repeat(120000) });
  const before = measure(body, state);
  assert.ok(before.count < 750);
  body.input.push({ role: 'user', content: '새 메모 '.repeat(25) });
  const after = measure(body, state);
  assert.equal(after.count, before.count + after.local - before.local);
  assert.ok(after.count > before.count);
  assert.equal(measure({ ...body, model: 'another' }, state).count, after.local);
});

test('preflight counts can suppress false compaction and unsupported routes are queried once', async t => {
  const { agent, state } = await fixture(t, { limit: 1200 });
  const prompt = '한국어 원고 '.repeat(500);
  let checks = 0;
  agent.countInput = async () => { checks++; return 1100; };
  const requests = backend(t, () => [msg('완성')]);
  assert.equal(await agent.turn(state, prompt, signal, () => {}), '완성');
  assert.equal(checks, 1);
  assert.equal(requests.length, 1);
  assert.equal(state.covered, 0);
  t.mock.restoreAll();
  const { inputCounter } = await import('../lib/api.js');
  let hits = 0;
  t.mock.method(globalThis, 'fetch', async () => { hits++; return new Response('', { status: 404 }); });
  const count = inputCounter(endpoint());
  assert.equal(await count({}, signal), null);
  assert.equal(await count({}, signal), null);
  assert.equal(hits, 1);
});

test('a bigger summary cannot replace the active checkpoint, or trigger a second identical summary', async t => {
  const { agent, state } = await fixture(t, { limit: 1000 });
  const original = 'source paragraph '.repeat(1300);
  state.turns.push({ prompt: original, items: [], status: 'running', patches: [] });
  const requests = backend(t, () => [msg(original.repeat(2))]);
  assert.equal(await agent.compact(state, signal, 'auto'), false);
  const calls = requests.length;
  assert.ok(calls > 0);
  assert.equal(state.covered, 0);
  assert.equal(state.summary, '');
  assert.equal(await agent.compact(state, signal, 'auto'), false);
  assert.equal(requests.length, calls);
});

test('long active manuscripts stay recoverable without full reinsertion, and file receipts survive', async t => {
  const { agent, state } = await fixture(t, { limit: 2000 });
  const source = '인용 [125] “갈대가 흔들렸다.”';
  const original = '요청: 원고 교정\n' + '중간 원고 '.repeat(1100) + source + '\n' + '뒷부분 '.repeat(800);
  state.turns.push({ prompt: original, items: [call('read_file', {path:'handoff.md'}, 'done'),
    {type:'function_call_output', call_id:'done', output:'승인본은 release.md'}], status:'running', patches:[] });
  backend(t, () => [msg('요청은 교정. 인용은 원본 1번 턴에서 확인한다.')]);
  const before = agent.context(state);
  assert.ok(await agent.compact(state, signal, 'overflow', before));
  const body = agent.body(state);
  assert.ok(agent.context(state).count < before.count);
  assert.ok(!JSON.stringify(body.input).includes(original.slice(50, 3000)));
  assert.match(JSON.stringify(body.input), /release.md/);
  const found = await agent.workspace.run('read_turn', {turn:1,query:'[125]'}, {state});
  assert.ok(found.matches[0].text.includes(source));
  assert.equal(state.turns[0].prompt, original);
});

test('default auto compaction crosses 200k input tokens, independent of UTF-8 byte length', async t => {
  const { state, agent, store } = await fixture(t);
  const calls = backend(t, body => body.instructions.startsWith('Create a concise handoff')
    ? [msg('원문은 1번 턴에 보관되어 있다.')] : [msg('완료')]);
  let measured = 199999;
  agent.countInput = async body => body.input.some(item => item.content?.length > 10000) ? measured : 1200;
  await agent.turn(state, ' sample'.repeat(195000), signal, () => {});
  assert.equal(state.covered, 0);
  assert.equal(calls.length, 1);
  const next = store.create(fresh({ model }));
  measured = 200000;
  await agent.turn(next, ' sample'.repeat(201000), signal, () => {});
  assert.ok(next.covered > 0);
  assert.ok(calls.at(-1).input.every(i => String(i.content).length < 10000));
});

test('progress identifies the file, signals completion, and keeps commentary separate from the answer', async t => {
  const { agent, state, root } = await fixture(t);
  const notices = [], text = [];
  agent.notice = line => notices.push(line);
  await writeFile(join(root, 'notes.md'), '원문');
  backend(t, (_body, n) => n === 1 ? [{ ...msg('자료를 확인합니다.'), phase: 'commentary' },
    call('read_file', { path: 'notes.md' }, 'read')] : [{ ...msg('완료'), phase: 'final_answer' }]);
  const result = await agent.turn(state, '원고 확인', signal, (delta, phase) => text.push([delta, phase]));
  assert.equal(result, '완료');
  assert.deepEqual(text, [['자료를 확인합니다.', 'commentary'], ['완료', 'final_answer']]);
  assert.ok(notices.some(line => line.includes('notes.md · 시작')));
  assert.ok(notices.some(line => line.includes('notes.md · 완료 · 2자')));
  assert.ok(notices.some(line => line.includes('모델 응답 대기')));
});

test('per-item streaming fills missing final text and suffixes once, with the correct phase', async t => {
  const notes = {...msg('진행 중'), phase:'commentary'}, final = {...msg('최종 원고'), phase:'final_answer'};
  for (const hasFinalDelta of [true,false]) {
    const events = [
      {type:'response.output_item.added',output_index:0,item:notes},
      {type:'response.output_text.delta',output_index:0,content_index:0,delta:'진행 중'},
      {type:'response.output_item.done',output_index:0,item:notes},
      {type:'response.output_item.added',output_index:1,item:final},
      ...(hasFinalDelta ? [{type:'response.output_text.delta',output_index:1,content_index:0,delta:'최종 '}] : []),
      {type:'response.output_item.done',output_index:1,item:final},
      {type:'response.completed',response:{status:'completed',output:[notes,final]}},
    ];
    const mock=t.mock.method(globalThis,'fetch',async()=>new Response(events.map(e=>'data: '+JSON.stringify(e)+'\n\n').join('')));
    const visible = {commentary:'', final_answer:''};
    await respond(endpoint(),{},signal,(text,phase)=>{visible[phase]+=text;});
    assert.deepEqual(visible,{commentary:'진행 중',final_answer:'최종 원고'});
    mock.mock.restore();
  }
});

test('a saved handoff can be re-compacted when the resumed model has a smaller context window', async t => {
  const {state,agent}=await fixture(t);
  state.turns.push({prompt:'long draft',items:[msg('old response')],status:'done',patches:[]});
  state.covered=2;
  state.summary='accepted manuscript '.repeat(700);
  const requests=backend(t,body=>{
    if (JSON.stringify(body.input).length>4500) return new Response('context_length_exceeded',{status:400});
    if (body.instructions.startsWith('Create a concise handoff')) return [msg('Approved draft. Original in turn 1.')];
    assert.ok(body.input.some(i=>i.content==='계속'));
    return [msg('완료')];
  });
  assert.equal(await agent.turn(state,'계속',signal,()=>{}),'완료');
  assert.ok(state.summary.length<1000);
  assert.ok(requests.length < 24);
});

test('a silent model request resumes heartbeat messages after streamed commentary', async t => {
  const {agent} = await fixture(t);
  t.mock.timers.enable({apis:['Date','setInterval']});
  const notices=[];
  agent.notice=line=>notices.push(line);
  let finish, started;
  const visible = new Promise(done=>{started=done;});
  const encoder = new TextEncoder();
  t.mock.method(globalThis,'fetch',async()=>new Response(new ReadableStream({
    start(controller) {
      const send=e=>controller.enqueue(encoder.encode('data: '+JSON.stringify(e)+'\n\n'));
      send({type:'response.output_item.added',output_index:0,item:{phase:'commentary'}});
      send({type:'response.output_text.delta',output_index:0,delta:'확인 중'});
      finish=()=>{send({type:'response.completed',response:{status:'completed',output:[]}}); controller.close();};
    }
  })));
  const work=agent.request({},signal,'waiting',()=>started());
  await visible;
  t.mock.timers.tick(10000);
  assert.match(notices.at(-1),/경과 10초/);
  finish();await work;
  const count=notices.length;t.mock.timers.tick(20000);assert.equal(notices.length,count);
});

test('steering skips outstanding writes and sends matched tool results to the next request', async t => {
  const {state,agent,root} = await fixture(t);
  agent.permission = 'auto-edit';
  const queue = [];
  const requests = backend(t, (_body, index) => {
    if (index === 1) {
      queue.push('저장하지 말고 대화에만 써 주세요.');
      return [call('write_file', {path:'draft.md',text:'초안'}, 'stale')];
    }
    return [msg('대화 전용 초안')];
  });
  assert.equal(await agent.turn(state, '초안을 파일에 써 줘', signal, () => {}, () => queue.splice(0)), '대화 전용 초안');
  await assert.rejects(readFile(join(root,'draft.md')), {code:'ENOENT'});
  assert.match(requests[1].input.find(item => item.call_id === 'stale' && item.type === 'function_call_output').output, /Skipped/);
  assert.equal(requests[1].input.at(-1).content, '저장하지 말고 대화에만 써 주세요.');
  const steering = '저장하지 말고 대화에만 써 주세요.';
  const page = await agent.workspace.run('read_turn', { turn: 1 }, { state });
  assert.ok(page.text.includes('[보충 지시]\n' + steering + '\n대화 전용 초안'));
  const search = await agent.workspace.run('read_turn', { turn: 1, query: steering }, { state });
  assert.equal(search.matches[0].offset, page.text.indexOf(steering));
});

test('commentary alone cannot complete a turn', async t => {
  const { agent, state, store } = await fixture(t);
  backend(t, () => [{ ...msg('검토 중'), phase: 'commentary' }]);
  await assert.rejects(agent.turn(state, '검토해 주세요', signal, () => {}), /최종 답변/);
  assert.equal(store.snapshot(state.id).turns[0].status, 'interrupted');
});

test('Fast requests use priority and fall back only on a service-tier refusal', async t => {
  const { agent, state } = await fixture(t);
  agent.serviceTier = 'priority';
  const notices = [];
  agent.notice = value => notices.push(value);
  const requests = backend(t, (body, n) => {
    if (n === 1) return Response.json({error:{param:'service_tier',message:'Priority tier is not available'}},{status:403});
    return Response.json({status:'completed',service_tier:'default',output:[msg('완성')],usage:{input_tokens:300}});
  });
  assert.equal(await agent.turn(state, '다듬어 줘', signal, () => {}), '완성');
  assert.deepEqual(requests.map(body => body.service_tier), ['priority','default']);
  assert.equal(state.usage.service_tier, 'default');
  assert.ok(notices.some(line => /Standard/.test(line)));
});

test('Fast capability prefers live model catalog metadata over the OAuth snapshot', async () => {
  const { modelMetadata } = await import('../lib/model-catalog.js');
  const model = {id:'gpt-6.2-sol',owned_by:'codex-oauth'};
  assert.equal(modelMetadata(model).fast,true);
  assert.equal(modelMetadata({...model,service_tiers:[]}).fast,false);
  assert.equal(modelMetadata({id:'other',capabilities:{service_tiers:[{id:'priority'}]}}).fast,true);
  assert.equal(modelMetadata({id:'gpt-6.2-sol'}).fast,false);
  assert.deepEqual(modelMetadata({...model,supported_reasoning_levels:[{effort:'medium'}]}).levels,['medium']);
});

test('SSE tier rejection during compaction retries Standard and retains tier without usage', async t => {
  const { agent, state } = await fixture(t, { limit: 1000 });
  state.turns.push({ prompt: '긴 원고 ' + '이야기를 이어 쓴다. '.repeat(240), items: [], patches: [], status: 'done' });
  agent.serviceTier = 'priority';
  const requests = backend(t, (body, i) => {
    if (i === 1) return new Response('data: ' + JSON.stringify({type:'response.failed',
      response:{error:{code:'unsupported_service_tier'}}}) + '\n\n', {headers:{'Content-Type':'text/event-stream'}});
    const text = body.instructions.startsWith('Create a concise handoff') ? '원고는 턴 1' : '개정안';
    return Response.json({status:'completed',service_tier:'default',output:[msg(text)]});
  });
  assert.equal(await agent.turn(state, '이어 줘', signal, () => {}), '개정안');
  assert.equal(state.usage, null);
  assert.deepEqual(state.lastServiceTier, {model,provider:endpoint(),requested:'priority',tier:'default'});
  assert.equal(state.turns.at(-1).serviceTier, 'default');
  assert.ok(state.covered > 0);
  assert.equal(requests[0].service_tier, 'priority');
  assert.ok(requests.slice(1).every(body => body.service_tier === 'default'));
});

test('SSE tier refusal after visible output interrupts without replaying the request', async t => {
  const { agent, state } = await fixture(t);
  agent.serviceTier = 'priority';
  const events = [{type:'response.output_text.delta',delta:'초안'}, {type:'response.failed',response:{error:{param:'service_tier',message:'Priority unavailable'}}}];
  const requests = backend(t, () => new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('')));
  await assert.rejects(agent.turn(state, '초안', signal, () => {}), /Priority unavailable/);
  assert.equal(requests.length, 1);
  assert.equal(state.turns[0].partial, '초안');
});

test('a provider advertising fast may report fast or priority without a downgrade; omission clears stale evidence', async t => {
  const {agent,state}=await fixture(t);
  const observations = ['fast','priority',null];
  agent.serviceTier='fast';
  const requests=backend(t, () => Response.json({status:'completed',service_tier:observations.shift(),output:[msg('완료')]}));
  for (const tier of ['fast','priority',null]) {
    await agent.turn(state,'짧은 요청',signal,()=>{});
    assert.equal(state.lastServiceTier.tier,tier);
    assert.equal(state.lastServiceTier.requested,'fast');
    assert.equal(state.turns.at(-1).serviceTier,tier);
  }
  assert.deepEqual(requests.map(r=>r.service_tier), ['fast','fast','fast']);
});

test('tool budget counts individual attempts across rounds and allows a final answer after call 400', async t => {
  const { agent, state } = await fixture(t, {auto:false});
  const executed = [];
  agent.workspace.run = async (_name, args) => {
    executed.push(args.path);
    if (args.path === 'fail-first') throw new Error('missing');
    return { text:'ok' };
  };
  const requests = backend(t, (body, n) => {
    if (!body.tools.length) {
      assert.equal(body.tool_choice, 'none');
      const results = body.input.filter(i => i.type === 'function_call_output');
      assert.equal(results.length, 402);
      assert.deepEqual(results.slice(-2).map(i=>i.call_id), ['401','402']);
      for (const skipped of results.slice(-2)) assert.match(JSON.parse(skipped.output).error, /400/);
      return [msg('확인한 범위만 정리했습니다.')];
    }
    // Cross the old 32-round barrier, then cross the new per-call limit in a batch.
    if (n <= 33) return [call('read_file', {path:n===1?'fail-first':String(n)}, String(n))];
    return Array.from({length:369}, (_, i) => call('read_file', {path:String(i+34)}, String(i+34)));
  });
  assert.equal(await agent.turn(state, '확인', signal, () => {}), '확인한 범위만 정리했습니다.');
  assert.equal(executed.length, 400);
  assert.equal(executed.at(-1), '400');
  assert.equal(state.turns[0].toolCalls, 400);
  assert.equal(state.turns[0].status, 'done');
  assert.equal(requests.length, 35);
  t.mock.restoreAll();
  backend(t, (_body,n) => n===1 ? [call('read_file',{path:'new-turn'},'next')] : [msg('완료')]);
  await agent.turn(state, '다음 요청', signal, () => {});
  assert.equal(state.turns[1].toolCalls, 1);
  assert.equal(executed.at(-1), 'new-turn');
});

test('after exactly 400 calls a provider ignoring final-only cannot run a 401st tool', async t => {
  const { agent, state } = await fixture(t, {auto:false});
  let count=0;
  agent.workspace.run=async()=>{count++;return {};};
  const requests=backend(t, (_body,n)=> n===1 ? Array.from({length:400},(_,i)=>call('list_files',{path:'.'},String(i)))
    : [call('edit_file',{path:'blocked'},'over')]);
  await assert.rejects(agent.turn(state,'목록',signal,()=>{}), /400/);
  assert.equal(count,400);
  assert.equal(requests.length,2);
  assert.equal(state.turns[0].status,'interrupted');
  assert.match(state.turns[0].items.at(-1).output,/400/);
});

test('provider-managed searches reduce the remaining budget for local and subsequent hosted calls', async t => {
  const { agent, state } = await fixture(t, {auto:false});
  agent.search = true;
  let localCalls = 0;
  agent.workspace.run = async () => { localCalls++; return {}; };
  const requests = backend(t, (body, n) => {
    if (n === 1) {
      assert.equal(body.max_tool_calls, 400);
      return [...Array.from({length:398}, (_, i) => ({type:'web_search_call', status:'completed', id:'s'+i})),
        call('read_file', {path:'one'}, 'first')];
    }
    if (n === 2) {
      assert.equal(body.max_tool_calls, 1);
      return [{type:'web_search_call', status:'completed', id:'last'}, call('write_file',{path:'two'},'blocked')];
    }
    assert.equal(body.tool_choice, 'none');
    return [msg('완료')];
  });
  await agent.turn(state, '검색', signal, () => {});
  assert.equal(localCalls, 1);
  assert.equal(state.turns[0].toolCalls, 400);
  assert.equal(requests.length, 3);
});

test('a proxy refusing the hosted cap is never retried with unlimited web search', async t => {
  const { agent, state } = await fixture(t, {auto:false});
  agent.search = true;
  const requests = backend(t, (body, n) => {
    if (n === 1) return Response.json({detail:'Unsupported parameter: max_tool_calls'},{status:400});
    assert.equal(body.max_tool_calls, undefined);
    assert.ok(!body.tools.some(tool => tool.type === 'web_search'));
    assert.ok(body.tools.some(tool => tool.name === 'read_file'));
    return [msg('로컬 자료로 마무리')];
  });
  await agent.turn(state, '확인', signal, () => {});
  assert.equal(requests.length, 2);
  assert.equal(state.turns[0].toolCalls, 0);
});

test('a display failure after a successful write preserves the actual saved outcome', async t => {
  const { agent, state, root, store } = await fixture(t);
  agent.permission = 'auto-edit';
  agent.notice = (_text, event) => { if (event?.phase === 'done') throw new Error('display interrupted'); };
  backend(t, () => [call('write_file', {path:'verified.md', text:'원고'}, 'write')]);
  await assert.rejects(agent.turn(state, '저장', signal, () => {}), /display interrupted/);
  assert.equal(await readFile(join(root,'verified.md'),'utf8'), '원고');
  const archived = store.snapshot(state.id).turns[0];
  assert.equal(archived.status,'interrupted');
  assert.deepEqual(JSON.parse(archived.items.at(-1).output), { saved:'verified.md' });
});

test('refused approval uses one attempt and steering before dispatch uses none', async t => {
  const { agent, state } = await fixture(t);
  agent.permission = 'ask';
  agent.confirm = async () => false;
  const inputs = [];
  backend(t, (_body, n) => {
    if (n === 1) {
      inputs.push('취소하고 다시 판단');
      return [call('write_file', {path:'skipped',text:'초안'}, 'skip')];
    }
    if (n === 2) return [call('write_file', {path:'denied',text:'초안'}, 'deny')];
    return [msg('요청을 마쳤습니다.')];
  });
  await agent.turn(state,'안내문 작성',signal,()=>{},()=>inputs.splice(0));
  assert.equal(state.turns[0].toolCalls,1);
  const results = state.turns[0].items.filter(item => item.type === 'function_call_output');
  assert.match(results[0].output,/Skipped/);
  assert.match(results[1].output,/승인/);
});
