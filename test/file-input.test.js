import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { fileInput } from '../lib/file-input.js';
import { Workspace } from '../lib/tools.js';

async function setup(t) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'writer-path-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'workspace'), dir = join(base, 'Sample Folder');
  await mkdir(root); await mkdir(dir);
  const path = join(dir, 'sample-draft.md');
  await writeFile(path, '원고 첫 문장');
  return { base, root, path, dir };
}

test('pasted, quoted, and shell-escaped paths retain spaces and the optional request', async t => {
  const { root, path } = await setup(t);
  assert.deepEqual(await fileInput(path, root), { path, request: '' });
  for (const name of [path, '"' + path + '"', path.replaceAll(' ', '\\ ')]) {
    assert.deepEqual(await fileInput(name + ' 세 줄로 요약해줘', root), { path, request: '세 줄로 요약해줘' });
  }
  assert.equal(await fileInput('/unknown-command', root), null);
  await assert.rejects(fileInput(path + '.missing', root), /파일을 찾을 수 없습니다/);
});

test('external selection is limited to the exact file and respects folder permissions', async t => {
  const { root, path, dir } = await setup(t);
  const workspace = new Workspace(root);
  const ctx = { state: { attachedFile: path, turns: [{ patches: [] }] }, signal: new AbortController().signal,
    permission: 'auto-edit', confirm: async () => false };
  assert.equal((await workspace.run('read_file', { path }, ctx)).text, '원고 첫 문장');
  for (const [name, args] of [['list_files', { path: dir }], ['read_file', { path: join(dir, 'other.md') }],
    ['write_file', { path: join(dir, 'other.md'), text: 'test' }]]) {
    await assert.rejects(workspace.run(name, args, ctx), /작업 폴더 밖/);
  }
  const change = { path, before: '첫', after: '마지막' };
  await assert.rejects(workspace.run('edit_file', change, ctx), /승인/);
  ctx.confirm = async () => true;
  await workspace.run('edit_file', change, ctx);
  assert.equal(await readFile(path, 'utf8'), '원고 마지막 문장');
  delete ctx.state.attachedFile;
  await assert.rejects(workspace.run('read_file', { path }, ctx), /작업 폴더 밖/);
  const local = join(root, 'note.md');
  await writeFile(local, '기록');
  assert.equal((await workspace.run('read_file', { path: local }, ctx)).text, '기록');
});

test('chat accepts a pasted absolute path offline, resumes it and reads it on the next request', async t => {
  const { root, base, path } = await setup(t);
  const cli = fileURLToPath(new URL('../bin/writer.js', import.meta.url));
  const env = { ...process.env, WRITER_HOME: join(base, 'state') };
  const tty = "process.stdin.isTTY=true;process.stdout.isTTY=true;globalThis.fetch=()=>{throw Error('unexpected network')}";
  const child = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(tty), cli, '--no-start'], { cwd: root, env });
  let logs = '', out = '', sent = false;
  child.stdout.on('data', chunk => { out += chunk; });
  child.stderr.on('data', chunk => {
    logs += chunk;
    if (!sent && logs.includes('writer › ')) { sent = true; child.stdin.write(path + '\n/status\n/quit\n'); }
  });
  const timer = setTimeout(() => child.kill(), 5000);
  try { assert.equal((await once(child, 'close'))[0], 0, logs); } finally { clearTimeout(timer); }
  assert.ok(out.includes('선택한 파일 · ' + path));
  assert.doesNotMatch(logs, /알 수 없는 명령|연결 실패/);
  const backend = `globalThis.fetch=async (url,init)=>{
    if(url.endsWith('/models')) return Response.json({data:[{id:'local'}]});
    const input=JSON.parse(init.body).input;
    if(!JSON.stringify(input).includes('sample-draft.md')) throw Error('missing file reference');
    const result=input.find(i=>i.type==='function_call_output');
    const output=result?[{type:'message',role:'assistant',content:[{type:'output_text',text:JSON.parse(result.output).text}]}]:
      [{type:'function_call',name:'read_file',arguments:JSON.stringify({path:${JSON.stringify(path)}}),call_id:'r'}];
    return Response.json({status:'completed',output});
  }`;
  for (const args of [['--resume', 'last', '첫 문장을 읽어줘'], [path + ' 첫 문장을 읽어줘']]) {
    const run = await promisify(execFile)(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(backend),
      cli, 'exec', '--no-start', '--json', ...args], { cwd: root, env });
    assert.equal(JSON.parse(run.stdout).text, '원고 첫 문장');
    assert.ok(run.stderr.includes('• 탐색\n  └ 읽기 · ' + path));
    assert.match(run.stderr, /작업 완료/);
  }
  const stream = await promisify(execFile)(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(backend),
    cli, 'exec', '--no-start', '--jsonl', path + ' 첫 문장을 읽어줘'], { cwd: root, env });
  const events = stream.stdout.trim().split('\n').map(line => JSON.parse(line));
  const tools = events.filter(event => event.tool).map(event => event.tool);
  assert.deepEqual(tools, ['start', 'done'].map(phase => ({ id: 'r', name: 'read_file', phase, target: path })));
  assert.equal(events.at(-1).tool_calls, 1);
  assert.doesNotMatch(stream.stderr, /파일 읽기 · .* · (시작|완료)/);

});

test('file-like input never falls through to unknown-command handling, including a missing spaced path', async t => {
  const { root, path } = await setup(t);
  const { commandSpelling } = await import('../lib/file-input.js');
  const { pathToFileURL } = await import('node:url');
  for (const line of [path, '/missing folder/Proposal/sample.md', '/sample/note.md를 요약해줘']) {
    assert.equal(commandSpelling(line), null);
  }
  await assert.rejects(fileInput('/missing folder/Proposal/sample.md', root), /파일을 찾을 수 없습니다/);
  for (const line of [path + '를 요약해줘', '`' + path + '` 요약해줘', pathToFileURL(path).href + ' 요약해줘']) {
    assert.deepEqual(await fileInput(line, root), {path, request:'요약해줘'});
  }
  await writeFile(join(root, '두  단어.md'), '원고');
  assert.deepEqual(await fileInput('두  단어.md', root, { required: true }), {path:join(root, '두  단어.md'), request:''});
  await assert.rejects(fileInput('', root, { required: true }), /사용법/);
});

test('missing workspace output with a request reaches the agent, and URI prose may contain percent signs', async t => {
  const {root,path} = await setup(t);
  const { pathToFileURL } = await import('node:url');
  assert.equal(await fileInput('./new-report.md 새로 만들어 줘', root), null);
  await assert.rejects(fileInput('./new-report.md', root), /파일을 찾을/);
  await assert.rejects(fileInput('./new-report.md 새로 만들어 줘', root, { required:true }), /파일을 찾을/);
  await assert.rejects(fileInput('../new-report.md 새로 만들어 줘', root), /파일을 찾을/);
  assert.deepEqual(await fileInput(pathToFileURL(path).href + ' 20% 줄여줘', root), {path,request:'20% 줄여줘'});
});
