import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';

function fixtureToken(exp) {
  const encode = object => Buffer.from(JSON.stringify(object)).toString('base64url');
  return [encode({ alg: 'none' }), encode({ sub: 'fixture', exp,
    'https://api.openai.com/auth': { chatgpt_account_id: 'fixture-account', chatgpt_plan_type: 'plus' },
  }), 'fixture-signature'].join('.');
}

test('Codex Fast stays selected across tool calls and reports an ambiguous completion separately from a refusal', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'writer-codex-fast-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const token = fixtureToken(Math.floor(Date.now() / 1000) + 86400);
  await writeFile(join(dir, 'config.toml'), 'cli_auth_credentials_store = "file"\n');
  await writeFile(join(dir, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', last_refresh: new Date(),
    tokens: { id_token: token, access_token: token, refresh_token: 'fixture', account_id: 'fixture-account' },
  }), { mode: 0o600 });
  await writeFile(join(dir, 'draft.txt'), 'fixture draft');
  const upstream = `
    import assert from 'node:assert/strict';
    let requests = 0;
    globalThis.fetch = async (url, init) => {
      const hint = new Headers(init.headers).get('x-codex-routing-hint');
      if (new URL(url).pathname.endsWith('/models')) {
        assert.equal(hint, null);
        return Response.json({ models: [{ slug: 'editor', service_tiers: [{id: 'priority', name: 'Fast'}] }] });
      }
      assert.equal(new URL(url).pathname, '/backend-api/codex/responses');
      const body = JSON.parse(init.body);
      const refuse = process.env.TEST_FAST_CASE === 'refusal';
      const standard = refuse && requests > 0;
      assert.equal(body.service_tier, standard ? 'default' : 'priority');
      assert.equal(hint, standard ? 'model=editor' : 'model=editor;tier=priority');
      requests++;
      if (refuse && requests === 1) {
        return Response.json({error:{code:'unsupported_service_tier'}}, {status:403});
      }
      const complete = output => Response.json({status:'completed', service_tier:'default', output});
      if (!body.tools) return complete([]);
      if (!standard && requests === 1) return complete([{type:'function_call', call_id:'read', name:'read_file',
        arguments:JSON.stringify({path:'draft.txt'})}]);
      if (!standard) assert.match(body.input.find(i => i.type === 'function_call_output').output, /fixture draft/);
      return complete([{type:'message',role:'assistant',content:[{type:'output_text',text:'done'}]}]);
    };
  `;
  const cli = fileURLToPath(new URL('../bin/writer.js', import.meta.url));
  const run = (scenario, ...args) => {
    const env = { ...process.env, CODEX_HOME: dir, WRITER_HOME: join(dir, 'writer'), TEST_FAST_CASE: scenario };
    for (const key of ['WRITER_BASE_URL', 'OPENAI_API_KEY', 'CODEX_ACCESS_TOKEN', 'CODEX_API_KEY']) delete env[key];
    return promisify(execFile)(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(upstream), cli, ...args],
      { cwd: dir, env, timeout: 10000 });
  };
  const tiers = { requested:'priority', reported:'default', effective:null };
  const read = await run('read', 'exec', '--fast', '--json', 'Read the draft.');
  assert.equal(JSON.parse(read.stdout).text, 'done');
  assert.deepEqual(JSON.parse(read.stdout).service_tier, tiers);
  const fallback = await run('refusal', 'exec', '--fast', '--jsonl', 'Edit the sentence.');
  const completed = fallback.stdout.trim().split('\n').map(line => JSON.parse(line)).find(event => event.type === 'turn.completed');
  assert.deepEqual(completed.service_tier, { ...tiers, sent:'default', effective:'default' });
  await assert.rejects(run('probe', 'fast', 'check', '-m', 'editor', '--json'), error => {
    assert.equal(error.code, 2);
    const report = JSON.parse(error.stdout);
    assert.deepEqual([report.requested, report.reported, report.effective, report.result], ['priority','default',null,'unconfirmed']);
    return true;
  });
});

test('the default writer lets Codex authenticate, refresh and select the account', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'writer-codex-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL('../bin/writer.js', import.meta.url));
  const fresh = fixtureToken(Math.floor(Date.now() / 1000) + 86400);
  let refreshes = 0, refreshMode = 'ok';
  const refresh = createServer(async (req, res) => {
    refreshes++;
    if (refreshMode === 'hold') return;
    if (refreshMode === 'offline') { res.writeHead(503).end('unavailable'); return; }
    // Make concurrent processes overlap before the first credential rotation.
    await delay(250);
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      id_token: fresh, access_token: fresh, refresh_token: 'fixture-rotated',
    }));
  });
  refresh.listen(0, '127.0.0.1');
  await once(refresh, 'listening');
  t.after(() => { refresh.closeAllConnections(); return new Promise(resolve => refresh.close(resolve)); });
  const env = { ...process.env, CODEX_HOME: dir, WRITER_HOME: join(dir, 'writer'),
    CODEX_REFRESH_TOKEN_URL_OVERRIDE: 'http://127.0.0.1:' + refresh.address().port + '/token' };
  for (const name of ['WRITER_BASE_URL', 'OPENAI_API_KEY', 'CODEX_ACCESS_TOKEN', 'CODEX_API_KEY']) delete env[name];
  await writeFile(join(dir, 'config.toml'), 'cli_auth_credentials_store = "file"\n');
  const upstream = `
    import assert from 'node:assert/strict';
    globalThis.fetch = async (url, init) => {
      const route = new URL(url);
      assert.equal(route.origin, 'https://chatgpt.com');
      const headers = new Headers(init.headers);
      assert.equal(headers.get('authorization'), 'Bearer ' + ${JSON.stringify(fresh)});
      assert.equal(headers.get('chatgpt-account-id'), 'fixture-account');
      if (route.pathname === '/backend-api/codex/models') {
        return Response.json({ models: [{ slug: 'editor' }, { slug: 'hidden', visibility: 'hide' }] });
      }
      assert.equal(route.pathname, '/backend-api/codex/responses');
      const body = JSON.parse(init.body);
      assert.equal(body.model, 'editor');
      assert.ok(body.tools.some(tool => tool.name === 'read_file'));
      return Response.json({status:'completed', output:[{type:'message', role:'assistant',
        content:[{type:'output_text', text:'edited'}]}]});
    };
  `;
  const run = (...args) => promisify(execFile)(process.execPath,
    ['--import', 'data:text/javascript,' + encodeURIComponent(upstream), cli, ...args], { cwd: dir, env, timeout: 10000 });
  await assert.rejects(run('models'), error => error.code === 1 && error.stderr.includes('writer login'));
  const authFile = join(dir, 'auth.json');
  await writeFile(authFile, JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'fixture-api-key' }), { mode: 0o600 });
  await assert.rejects(run('login', 'status'), error => error.code === 1 && error.stderr.includes('writer login')
    && !(error.stdout + error.stderr).includes('fixture-api-key'));
  const expired = fixtureToken(1000);
  const saveExpired = () => writeFile(authFile, JSON.stringify({
    auth_mode: 'chatgpt', tokens: { id_token: expired, access_token: expired,
      refresh_token: 'fixture-old-refresh', account_id: 'fixture-account' }, last_refresh: new Date(0).toISOString(),
  }));
  await saveExpired();
  const statuses = await Promise.all(Array.from({ length: 3 }, () => run('login', 'status')));
  for (const status of statuses) {
    assert.match(status.stderr, /^Logged in using ChatGPT$/m);
    assert.doesNotMatch(status.stderr, /fixture-signature|fixture-(?:old-refresh|rotated)/);
    assert.equal(status.stdout, '');
  }
  assert.equal((await run('models')).stdout.trim(), 'editor');
  const edit = await run('exec', 'Edit the sentence.');
  assert.equal(edit.stdout.trim(), 'edited');
  assert.ok(!edit.stderr.includes('fixture-signature'));
  assert.equal(refreshes, 1);
  assert.equal(JSON.parse(await readFile(authFile, 'utf8')).tokens.refresh_token, 'fixture-rotated');

  // Codex can return the expired access token after a temporary refresh failure.
  refreshMode = 'offline';
  await saveExpired();
  await assert.rejects(run('login', 'status'), error => error.code === 1 && error.stderr.includes('writer login')
    && !error.stderr.includes('fixture-signature'));

  // Interrupt while native Codex is waiting for refresh. The launcher and native
  // process both need to close before Writer gives the credential lock to a peer.
  refreshMode = 'hold';
  const requested = once(refresh, 'request', { signal: AbortSignal.timeout(8000) });
  const script = `
    import { codexModels } from ${JSON.stringify(new URL('../lib/codex.js', import.meta.url).href)};
    const controller = new AbortController();
    process.stdin.once('data', () => { controller.abort(new Error('cancelled')); process.stdin.pause(); });
    try { await codexModels(controller.signal); process.exitCode = 1; }
    catch (error) { if (error !== controller.signal.reason) process.exitCode = 1; }
  `;
  const interrupted = promisify(execFile)(process.execPath, ['--input-type=module', '-e', script],
    { cwd: dir, env, timeout: 10000 });
  const [, pendingResponse] = await requested;
  const disconnected = once(pendingResponse, 'close', { signal: AbortSignal.timeout(3000) });
  interrupted.child.stdin.end('stop');
  await Promise.all([interrupted, disconnected]);
  refreshMode = 'ok';
  assert.equal((await run('models')).stdout.trim(), 'editor');
});
