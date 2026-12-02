import test from 'node:test';
import assert from 'node:assert/strict';
import { structuredPatch } from 'diff';
import { ToolActivity } from '../lib/tool-activity.js';

function fixture(showDiff=true) {
  const blocks=[], previews=[];
  const activity=new ToolActivity({showDiff, working:()=>{}, commit:rows=>blocks.push(rows),
    preview:rows=>previews.push(rows)});
  function call(name,target,patch) {
    const event={name,target,label:name+' · '+target};
    activity.event({...event,phase:'start'});
    activity.event({...event,phase:'done',patch});
  }
  return {activity,call,blocks,previews};
}

test('consecutive reads form a bounded exploration block, writes show their actual diff, verification stays ordered', () => {
  const {activity,call,blocks}=fixture();
  for (const path of ['a','b','a','c','d','e']) call('read_file',path);
  assert.equal(blocks.length,0);
  call('edit_file','draft.md',structuredPatch('draft.md','draft.md','title\nold\n','title\nnew\n'));
  call('read_file','draft.md');
  activity.flush();
  assert.deepEqual(blocks[0].map(row=>row.text),['• 탐색','  └ 읽기 · a ×2, b, c, d, 외 1개']);
  assert.deepEqual(blocks[1].map(row=>row.text),['• 수정 · draft.md (+1 -1)','    2 - old','    2 + new']);
  assert.deepEqual(blocks[2].map(row=>row.text),['• 탐색','  └ 읽기 · draft.md']);
  activity.flush();
  assert.equal(blocks.length,3);
});

test('failures remain visible immediately; redaction of file content from plain stderr and bounded rich diffs', () => {
  const {activity,call,blocks}=fixture(false);
  call('write_file','new',structuredPatch('new','new','','secret draft'));
  activity.event({phase:'failed',name:'edit_file',target:'no',label:'파일 수정 · no',error:'승인 거절'});
  assert.equal(blocks.length,2);
  assert.doesNotMatch(JSON.stringify(blocks),/secret draft/);
  assert.match(blocks[1][0].text,/실패.*승인 거절/);
  const rich=fixture();
  rich.call('write_file','long',structuredPatch('long','long','',Array(16).fill('sample').join('\n')));
  rich.activity.flush();
  assert.equal(rich.blocks[0].filter(row=>row.style==='added').length,6);
  assert.match(rich.blocks[0].at(-1).text,/\/diff/);
});
