import { respond } from './api.js';
import { isFastTier } from './model-catalog.js';

export function tierLabel(tier) {
  if (isFastTier(tier)) return 'Fast (' + tier + ')';
  if (tier === 'default') return 'Standard (default)';
  return tier ? '서버 보고값 ' + tier : '서버 미보고';
}

export function canRequestFast(model) {
  return Boolean(model && (model.fast || model.fastSource === 'unreported'));
}

export function requestTier(model, enabled, explicitStandard = false) {
  if (enabled && canRequestFast(model)) return model.fastTier ?? 'priority';
  return explicitStandard || model?.fast ? 'default' : undefined;
}

const sources = {
  catalog: '연결된 프록시의 모델 카탈로그',
  codex_snapshot: 'Codex 모델 참고 목록 (프록시는 모델 ID만 제공)',
  unreported: '프록시가 지원 정보를 제공하지 않음',
};

export function capabilityLabel(model) {
  if (!model) return '카탈로그 미조회';
  if (model.fastSource === 'unreported') return sources.unreported;
  return (model.fast ? '지원 · ' : '미지원 · ') + sources[model.fastSource];
}

export function fastInfo(model) {
  return { model: model.id, supported: model.fastSource === 'unreported' ? null : model.fast,
    source: model.fastSource, wire_tier: model.fastTier };
}

// This explicit check sends one synthetic request. Do not fall back or use
// manuscript content, saved turns, or timing as evidence of Fast processing.
export async function checkFast(url, model, signal) {
  const report = { ...fastInfo(model), requested: null, effective: null, result: 'unsupported' };
  if (!canRequestFast(model)) return report;
  report.requested = model.fastTier ?? 'priority';
  const body = { model: model.id, service_tier: report.requested,
    instructions: 'Reply with OK only.', input: [{ role: 'user', content: 'OK' }] };
  try {
    const response = await respond(url, body, signal);
    report.effective = response.service_tier ?? null;
    if (isFastTier(report.effective)) report.result = 'applied';
    else if (report.effective === 'default') report.result = 'standard';
    else report.result = report.effective ? 'other_tier' : 'unreported';
  } catch (error) {
    if (!error.fastUnavailable) throw error;
    report.result = 'rejected';
    if (error.httpStatus) report.http_status = error.httpStatus;
    if (typeof error.code === 'string') report.error_code = error.code;
  }
  return report;
}

export function formatCheck(model, report) {
  const lines = [model.id + ' · Fast 확인', '지원 근거 · ' + capabilityLabel(model)];
  if (report.result === 'unsupported') return [...lines, '이 모델은 카탈로그에서 Fast를 제공하지 않습니다.'].join('\n');
  lines.push('요청 등급 · ' + report.requested);
  lines.push(report.result === 'rejected' ? '결과 · 서버가 Fast 요청을 거절했습니다.' + (report.http_status ? ' HTTP ' + report.http_status : '') : '적용 등급 · ' + tierLabel(report.effective));
  return lines.join('\n');
}
