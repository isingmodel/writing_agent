import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../bin/writer.js', import.meta.url));
async function workspace(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'writer-cli-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  return cwd;
}

function run(cwd, prelude, args, onStderr) {
  const child = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(prelude), cli, '--no-start', ...args], {
    cwd, env: { ...process.env, WRITER_HOME: join(cwd, 'state'), TERM: 'xterm-256color' },
  });
  let stdout = '', stderr = '';
  child.stdout.on('data', data => { stdout += data; });
  child.stderr.on('data', data => { stderr += data; onStderr?.(child, stderr); });
  const timer = setTimeout(() => child.kill('SIGKILL'), 10000);
  return once(child, 'close').then(([code]) => ({ code, stdout, stderr })).finally(() => clearTimeout(timer));
}

for (const [signal, phase, expected] of [['SIGINT', 'initialize', 130], ['SIGTERM', 'tools/list', 143]]) {
  test('startup cancellation during MCP ' + phase + ' stops the prompt', { skip: process.platform === 'win32' }, async t => {
    const cwd = await workspace(t);
    const server = `
      import {createInterface} from 'node:readline';
      for await (const line of createInterface({input:process.stdin})) {
        const {id,method,params} = JSON.parse(line);
        if (method === ${JSON.stringify(phase)}) { process.stderr.write('waiting for signal\\n'); continue; }
        if (method === 'initialize') console.log(JSON.stringify({jsonrpc:'2.0', id,
          result:{protocolVersion:params.protocolVersion, capabilities:{tools:{}}, serverInfo:{name:'fixture',version:'1'}}}));
      }`;
    const config = join(cwd, 'mcp.json');
    await writeFile(config, JSON.stringify({mcpServers:{test:{command:process.execPath,args:['--input-type=module','-e',server]}}}));
    let signalled = false;
    const result = await run(cwd, "globalThis.fetch=()=>{throw Error('unexpected model request')}", ['exec', '--mcp-config', config, 'Edit this.'],
      (child, stderr) => {
        if (!signalled && stderr.includes('waiting for signal')) { signalled = true; child.kill(signal); }
      });
    assert.equal(signalled, true, result.stderr);
    assert.equal(result.code, expected, result.stderr);
    assert.doesNotMatch(result.stderr, /unexpected model request|사용 가능한 모델 확인/);
    assert.equal(result.stdout, '');
  });
}

test('review uses the exact spelling of a quoted filename with consecutive spaces', async t => {
  const cwd = await workspace(t);
  for (const name of ['Part  One.md','Part One.md']) await writeFile(join(cwd, name), 'Fixture');
  const backend = `process.stdin.isTTY=true;process.stdout.isTTY=true;
    globalThis.fetch=async(url,init)=>{
      if(url.endsWith('/models')) return Response.json({data:[{id:'fixture'}]});
      const prompt=JSON.parse(init.body).input.at(-1).content;
      return Response.json({status:'completed',output:[{type:'message',role:'assistant',content:[{type:'output_text',text:prompt}]}]});
    }`;
  let sent = false;
  const result = await run(cwd, backend, ['--json'], (child, stderr) => {
    if (!sent && stderr.includes('writer › ')) { sent=true; child.stdin.write('/review "Part  One.md"\n/quit\n'); }
  });
  assert.equal(result.code, 0, result.stderr);
  assert.match(JSON.parse(result.stdout).text, /Part  One\.md/);
});

test('an external SIGINT dismisses a rich approval prompt and returns to the composer', { skip: process.platform === 'win32' }, async t => {
  const cwd = await workspace(t);
  const backend = `process.stdin.isTTY=process.stdout.isTTY=process.stderr.isTTY=true;
    globalThis.fetch=async(url)=>{
      if(url.endsWith('/models')) return Response.json({data:[{id:'fixture'}]});
      return Response.json({status:'completed',output:[{type:'function_call',name:'write_file',call_id:'call1',
        arguments:JSON.stringify({path:'draft.md',text:'Draft'})}]});
    }`;
  let signalled = false, quit = false;
  const result = await run(cwd, backend, ['chat','Write a draft'], (child, stderr) => {
    if (!signalled && stderr.includes('이 작업을 허용할까요?')) { signalled=true; child.kill('SIGINT'); }
    if (signalled && !quit && stderr.includes('사용자가 중단했습니다.')) { quit=true; child.stdin.write('/quit\r'); }
  });
  assert.ok(signalled && quit, result.stderr);
  assert.equal(result.code, 0, result.stderr);
  await assert.rejects(access(join(cwd, 'draft.md')), {code:'ENOENT'});
});
