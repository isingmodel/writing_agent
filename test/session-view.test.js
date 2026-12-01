import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../lib/store.js';
import { exportChat, turnOutput } from '../lib/session-view.js';
import { goalProgress, goalStatus } from '../lib/goals.js';

test('session names and archive state survive copies and local selection', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(),'writer-archive-')));
  const store = new Store(root,root);
  t.after(async () => { store.close(); await rm(root,{recursive:true,force:true}); });
  const state = store.create();
  state.name = '겨울호';
  state.archived = true;
  store.save(state);
  const other = store.create();
  assert.equal(store.resolveId('last'), other.id);
  assert.deepEqual(store.list(true).map(row => row.title), ['겨울호']);
  assert.equal(store.open(state.id).archived, true);
});

test('clipboard uses the final steered answer while Markdown retains the conversation order', () => {
  const msg = text => ({ type:'message',role:'assistant',content:[{type:'output_text',text}] });
  const turn = {status:'done',prompt:'초고 요청',items:[msg('이전 원고'),{role:'user',content:'지시 수정'},msg('최종 원고')]};
  assert.equal(turnOutput(turn),'최종 원고');
  assert.match(exportChat({name:'제목',turns:[turn]}), /초고 요청[\s\S]+이전 원고[\s\S]+지시 수정[\s\S]+최종 원고/);
});

test('goal state records evidence for continue and completion', () => {
  const goal = { objective:'원고 다듬기', status:'active' };
  assert.equal(goalProgress(goal,{status:'continue',evidence:'  초고 작성  '}).evidence,'초고 작성');
  assert.throws(() => goalProgress(goal,{status:'complete',evidence:' '}), /근거/);
  assert.equal(goalProgress(goal,{status:'complete',evidence:'초고와 개정본 대조'}).status,'complete');
  assert.match(goalStatus(goal),/완료 · 원고 다듬기/);
});
