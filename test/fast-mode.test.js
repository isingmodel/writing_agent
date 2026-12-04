import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { checkFast, fastInfo, requestTier, serviceTiers, tierLabel } from '../lib/fast-mode.js';
import { CODEX_PROVIDER } from '../lib/codex.js';
import { modelMetadata } from '../lib/model-catalog.js';

const url = 'http://127.0.0.1:10531/v1';
const signal = new AbortController().signal;

test('status interprets saved Codex tiers, including sessions predating the last sent tier', () => {
  const old = serviceTiers(CODEX_PROVIDER, 'priority', 'default');
  assert.equal(tierLabel(old), 'Fast 요청 · 적용 미확인 (서버 보고값 default)');
  assert.match(tierLabel(serviceTiers(CODEX_PROVIDER, 'priority', null, 'default')), /Fast 거절 · Standard 재요청/);
  assert.equal(tierLabel(serviceTiers(url, 'priority', 'default')), 'Standard (default)');
});

test('Fast capability keeps live negatives, legacy labels, snapshots and unknown metadata distinct', () => {
  const known = { id: 'gpt-6.2-sol', owned_by: 'codex-oauth' };
  assert.deepEqual(fastInfo(modelMetadata(known)), { model: known.id, supported: true, source: 'codex_snapshot', wire_tier: 'priority' });
  for (const entry of [
    { ...known, service_tiers: [], additional_speed_tiers: ['fast'] },
    { ...known, additional_speed_tiers: [] },
    { ...known, service_tiers: [{ id: 'ultrafast' }] },
    { ...known, capabilities: { fast: false } },
  ]) {
    const model = modelMetadata(entry);
    assert.equal(fastInfo(model).supported, false);
    assert.equal(model.fastSource, 'catalog');
    assert.equal(requestTier(model, true), undefined);
  }
  const provider = modelMetadata({ id: 'custom', service_tiers: ['fast'] });
  assert.equal(requestTier(provider, true), 'fast');
  assert.equal(requestTier(modelMetadata({ id: 'custom', additional_speed_tiers: ['fast'] }), true), 'priority');
  const unknown = modelMetadata({ id: 'custom' });
  assert.equal(fastInfo(unknown).supported, null);
  assert.equal(requestTier(unknown, false), undefined);
  assert.equal(requestTier(unknown, false, true), 'default');
  assert.equal(requestTier(unknown, true), 'priority');
});

test('explicit Fast check measures only the final reported tier with one synthetic request', async t => {
  const wire = [], responses = ['priority', 'fast', 'default', null, 'flex'];
  t.mock.method(globalThis, 'fetch', async (target, init) => {
    assert.equal(target, url + '/responses');
    assert.equal(new Headers(init.headers).has('x-codex-routing-hint'), false);
    const body = JSON.parse(init.body);
    wire.push(body);
    const data = [{ type: 'response.created', response: { service_tier: 'priority' } },
      { type: 'response.completed', response: { status: 'completed', output: [], service_tier: responses.shift() } }];
    return new Response(data.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join(''));
  });
  const model = modelMetadata({ id: 'fixture', service_tiers: ['fast'] });
  for (const expected of ['applied', 'applied', 'standard', 'unreported', 'other_tier']) {
    assert.equal((await checkFast(url, model, signal)).result, expected);
  }
  const unsupported = await checkFast(url, modelMetadata({ id:'another', service_tiers:[] }), signal);
  assert.equal(unsupported.result, 'unsupported');
  assert.equal(unsupported.requested, null);
  assert.equal(wire.length, 5);
  for (const body of wire) {
    assert.equal(body.service_tier, 'fast');
    assert.deepEqual(body.input, [{role:'user',content:'OK'}]);
    assert.equal(body.tools, undefined);
    assert.equal(body.store, false);
  }
});

test('a Fast check distinguishes tier refusals from errors without retrying Standard', async t => {
  const model = modelMetadata({ id: 'fixture' });
  const responses = [
    Response.json({ detail: 'Unsupported service_tier: fast' }, { status:400 }),
    Response.json({ status:'failed', error:{ code:'unsupported_service_tier' }, output:[] }),
    Response.json({ error:{ message:'Login required' } }, { status:401 }),
  ];
  const stub = t.mock.method(globalThis, 'fetch', async () => responses.shift());
  for (let i=0; i<2; i++) assert.equal((await checkFast(url, model, signal)).result, 'rejected');
  await assert.rejects(checkFast(url, model, signal), /401/);
  assert.equal(stub.mock.callCount(), 3);
});

test('fast list is passive and fast check exit codes reflect verified processing', async t => {
  const root = await mkdtemp(join(tmpdir(), 'writer-fast-check-'));
  t.after(() => rm(root, {recursive:true,force:true}));
  const cli = fileURLToPath(new URL('../bin/writer.js', import.meta.url));
  const home = join(root, 'state');
  const setup = `globalThis.fetch=async(url,init)=>{
    if(url.endsWith('/models')) return Response.json({data:[{id:'yes',service_tiers:['priority']},{id:'no',service_tiers:[]}]});
    if(process.env.EFFECTIVE==='never') throw Error('unexpected inference');
    const b=JSON.parse(init.body);
    if(b.service_tier!=='priority'||b.input[0].content!=='OK')throw Error('wrong probe');
    if(process.env.EFFECTIVE==='401')return new Response('Login required',{status:401});
    return Response.json({status:'completed',output:[],service_tier:process.env.EFFECTIVE});
  }`;
  async function run(args, effective) {
    const cmd = ['--import', 'data:text/javascript,' + encodeURIComponent(setup), cli, 'fast', ...args, '--json', '--no-start'];
    try {
      return { code:0, ...await promisify(execFile)(process.execPath, cmd, {cwd:root,env:{...process.env, WRITER_HOME:home, EFFECTIVE:effective}}) };
    } catch (e) { return e; }
  }
  const list = await run(['list'], 'never');
  assert.equal(list.code, 0, list.stderr);
  assert.deepEqual(JSON.parse(list.stdout).map(m=>m.supported), [true,false]);
  for (const [model, effective, code, result] of [
    ['yes','priority',0,'applied'], ['yes','default',2,'standard'], ['no','never',2,'unsupported'],
  ]) {
    const out = await run(['check','-m',model], effective);
    assert.equal(out.code, code, out.stderr);
    assert.equal(JSON.parse(out.stdout).result, result);
  }
  const error = await run(['check','-m','yes'], '401');
  assert.equal(error.code, 1);
  assert.match(error.stderr, /401/);
  await assert.rejects(stat(home), {code:'ENOENT'});
});

test('interactive /fast check runs once without using the selected manuscript or changing preferences', async t => {
  const { spawn } = await import('node:child_process');
  const { once } = await import('node:events');
  const { Store, fresh } = await import('../lib/store.js');
  const { realpath } = await import('node:fs/promises');
  const root = await realpath(await mkdtemp(join(tmpdir(), 'writer-fast-session-')));
  const store = new Store(root, root);
  t.after(async () => { store.close(); await rm(root, {recursive:true,force:true}); });
  const initial = store.create(fresh({model:'fixture', fast:true}));
  initial.attachedFile = join(root,'private-manuscript.txt');
  initial.turns.push({prompt:'unpublished manuscript',items:[],status:'done',patches:[]});
  store.save(initial);
  store.release();
  const setup = `process.stdin.isTTY=true;process.stdout.isTTY=true;
    let calls=0;
    globalThis.fetch=async(url,init)=>{
      if(url.endsWith('/models')) return Response.json({data:[{id:'fixture',service_tiers:['priority']}]});
      const b=JSON.parse(init.body);
      if(++calls>1 || b.tools || JSON.stringify(b).includes('manuscript'))throw Error('unexpected request');
      return Response.json({status:'completed',output:[],service_tier:'default'});
    }`;
  const cli = fileURLToPath(new URL('../bin/writer.js', import.meta.url));
  const child = spawn(process.execPath, ['--import','data:text/javascript,' + encodeURIComponent(setup),
    cli,'resume',initial.id,'--no-start'], {cwd:root,env:{...process.env,WRITER_HOME:root}});
  let stdout = '', stderr = '', sent = false;
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => {
    stderr += chunk;
    if (!sent && stderr.includes('writer ›')) { sent=true; child.stdin.write('/fast check\n/fast status\n/quit\n'); }
  });
  const timer = setTimeout(() => child.kill(), 6000);
  try { assert.equal((await once(child,'close'))[0], 0, stderr); }
  finally { clearTimeout(timer); }
  assert.match(stdout, /적용 등급 · Standard \(default\)/);
  assert.match(stdout, /Fast 요청 설정 · on/);
  assert.doesNotMatch(stderr, /unexpected request/);
  const saved=store.snapshot(initial.id);
  assert.deepEqual(saved.turns,initial.turns);
  assert.deepEqual(saved.settings,initial.settings);
});
