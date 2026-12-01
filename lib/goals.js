import { tool } from './tools.js';
export const goalTool = tool('update_goal_progress', 'Record progress against the active writing objective. Use complete only after checking every requested deliverable. Use continue with the next concrete task, or blocked with what input is required.', {
  status: { type: 'string', enum: ['continue', 'complete', 'blocked'] },
  evidence: { type: 'string', description: 'Completed work and what remains, or the blocker' },
});

export function goalProgress(goal, { status, evidence }) {
  if (!['continue', 'complete', 'blocked'].includes(status) || typeof evidence !== 'string' || !evidence.trim()) {
    throw new Error('목표 상태와 구체적인 진행 근거가 필요합니다.');
  }
  goal.status = status === 'continue' ? 'active' : status;
  goal.evidence = evidence.trim();
  return { status: goal.status, evidence: goal.evidence };
}

export function goalStatus(goal) {
  if (!goal) return '설정된 목표가 없습니다. /goal 목표를 입력하세요.';
  const label = { active: '진행 중', paused: '일시 정지', blocked: '대기', complete: '완료' }[goal.status];
  return [label + ' · ' + goal.objective, goal.evidence].filter(Boolean).join('\n');
}
