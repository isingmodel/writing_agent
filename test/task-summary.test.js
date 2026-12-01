import test from 'node:test';
import assert from 'node:assert/strict';
import { commandRows, commandHelp, resolveCommand } from '../lib/commands.js';
import { taskSummary } from '../lib/task-summary.js';

test('help and picker expose exactly the same canonical commands and accept hidden aliases', () => {
  const names = commandRows.map(([name]) => name);
  assert.deepEqual(commandHelp.split('\n').filter(s => s.startsWith('  /')).map(s => s.trim().split(' ')[0]), names);
  assert.equal(new Set(names).size, names.length);
  for (const name of names) assert.equal(resolveCommand(name), name);
  for (const [alias, name] of [['/compress','/compact'], ['/exit','/quit']]) {
    assert.equal(resolveCommand(alias), name);
    assert.ok(!names.includes(alias));
  }
  assert.ok(names.includes('/open'));
  assert.equal(resolveCommand('/Users/alex/a.md'), undefined);
});

test('turn receipt counts successful reads, records actual edits and distinguishes failures and unconfirmed calls', () => {
  const turn = { status: 'done', items: [], compactions: 1, toolNames: { mcp_a: '편집/용어 조회' } };
  let id = 0;
  function action(name, args, value) {
    const call_id = String(++id);
    turn.items.push({ type: 'function_call', call_id, name, arguments: JSON.stringify(args) });
    if (value !== undefined) turn.items.push({ type: 'function_call_output', call_id, output: JSON.stringify(value) });
  }
  action('read_file', {path: '원고.md'}, {text: '비공개 원문'});
  action('read_file', {path: '원고.md'}, {text: '다음 부분'});
  action('edit_file', {path: '원고.md'}, {saved: '원고.md'});
  action('write_file', {path: '승인.docx'}, {saved:'승인.docx'});
  action('write_file', {path: '거절.docx'}, {error:'승인되지 않았습니다.'});
  action('run_command', {program:'wc',args:['--secret']}, {code:1,output:'출력'});
  action('mcp_a', {}, {isError:false,text:'제외할 결과'});
  action('write_file', {path:'미확인.md'}, undefined);
  turn.items.push({type:'web_search_call',status:'completed'});
  const summary = taskSummary(turn);
  assert.match(summary, /파일 읽기 · 원고.md ×2/);
  assert.match(summary, /파일 수정 · 원고.md/);
  assert.match(summary, /파일 생성 · 승인.docx/);
  assert.match(summary, /실패 · 파일 생성 · 거절.docx.*명령 실행 · wc \(종료 코드 1\)/);
  assert.match(summary, /결과 미확인/);
  assert.match(summary, /문맥 압축 · 1회/);
  assert.match(summary, /웹 검색 · 1회/);
  assert.match(summary, /편집\/용어 조회/);
  assert.doesNotMatch(summary, /비공개 원문|--secret|제외할 결과|작업 완료/);
  assert.match(taskSummary({ ...turn, status:'interrupted' }), /^작업 중단/);
  assert.match(taskSummary({ status:'done',items:[] }), /^작업 완료 · 대화에 답변/);
});
