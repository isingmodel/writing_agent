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
