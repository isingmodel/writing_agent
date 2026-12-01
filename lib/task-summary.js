import { answerText } from './api.js';
import { stripVTControlCharacters } from 'node:util';

// Derive the receipt from completed tool results in the saved turn. Model prose and
// proposed tool calls alone do not establish that a change reached disk.
function parsed(value) {
  try { return JSON.parse(value); } catch { return null; }
}
const toolLabels = {
  list_files: '폴더 조회', read_file: '파일 읽기', write_file: '파일 생성', edit_file: '파일 수정',
  run_command: '명령 실행', read_turn: '원문 조회', update_goal_progress: '목표 진행 기록',
};
function safeLabel(value) {
  return stripVTControlCharacters(String(value)).replace(/[\x00-\x1f\x7f]/g, ' ');
}

export function taskSummary(turn) {
  const calls = new Map();
  const rows = new Map();
  function record(action, detail = '') {
    const items = rows.get(action) ?? new Map();
    const label = safeLabel(detail);
    items.set(label, (items.get(label) ?? 0) + 1);
    rows.set(action, items);
  }
  for (const item of turn.items) {
    if (item.type === 'function_call') {
      calls.set(item.call_id, item);
      continue;
    }
    if (item.type === 'web_search_call') {
      const action = item.status === 'completed' ? '웹 검색' : item.status === 'failed' ? '웹 검색 실패' : '웹 검색 결과 미확인';
      record(action);
      continue;
    }
    if (item.type !== 'function_call_output') continue;
    const call = calls.get(item.call_id);
    if (!call) continue;
    calls.delete(item.call_id);
    const args = parsed(call.arguments) ?? {};
    const result = parsed(item.output);
    const label = toolLabels[call.name] ?? turn.toolNames?.[call.name] ?? call.name;
    const target = args.path ?? (call.name === 'run_command' ? args.program : call.name === 'read_turn' ? '턴 ' + args.turn : '');
    const operation = [label, target].filter(Boolean).join(' · ');
    if (result === null) record('결과 미확인', operation);
    else if (result.error) record('실패', operation + ' (' + result.error + ')');
    else if (result.isError) record('실패', operation);
    else if (call.name === 'run_command' && result.code !== 0) {
      record('실패', operation + ' (' + (result.signal ?? '종료 코드 ' + result.code) + ')');
    } else if (call.name === 'edit_file' || call.name === 'write_file') {
      if (result.saved) record(label, result.saved);
      else record('결과 미확인', operation);
    } else record(label, target);
  }
  for (const call of calls.values()) {
    const args = parsed(call.arguments) ?? {};
    record('결과 미확인', [toolLabels[call.name] ?? call.name, args.path ?? args.program].filter(Boolean).join(' · '));
  }
  if (turn.compactions) record('문맥 압축', turn.compactions + '회');
  let header = turn.status === 'done' ? '작업 완료' : '작업 중단';
  if (turn.status === 'done' && (rows.has('실패') || rows.has('웹 검색 실패'))) header = '작업 종료 · 실패한 항목 있음';
  if (!rows.size) {
    if (turn.status !== 'done') return header;
    const mode = { draft: '초고', edit: '퇴고', outline: '개요', critique: '합평' }[turn.mode];
    const answer = answerText(turn.items.filter(item => item.type === 'message' && item.phase !== 'commentary'));
    const length = [...answer].length;
    return header + ' · ' + (mode ? mode + ' 모드 답변' : '대화에 답변 작성') + (length ? ' · ' + length + '자' : '');
  }
  const lines = [header];
  for (const [action, items] of rows) {
    const details = [...items].map(([name, count]) => name ? name + (count > 1 ? ' ×' + count : '') : count + '회');
    lines.push('  ' + action + ' · ' + details.join(', '));
  }
  return lines.join('\n');
}
