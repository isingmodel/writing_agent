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
