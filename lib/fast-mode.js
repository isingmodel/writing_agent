import { respond } from './api.js';
import { CODEX_PROVIDER } from './codex.js';
import { isFastTier } from './model-catalog.js';

export function serviceTiers(provider, requested, tier, sent = requested) {
  const reported = tier ?? null;
  // ChatGPT routing can honor a Fast request while reporting "default".
  const unconfirmed = provider === CODEX_PROVIDER && isFastTier(sent) && !isFastTier(reported);
  return { requested: requested ?? null, ...(sent !== requested ? { sent } : {}), reported, effective: unconfirmed ? null : reported };
}

export function tierLabel({ requested, sent, reported, effective }) {
  const raw = reported ? '서버 보고값 ' + reported : '서버 미보고';
  if (sent === 'default' && isFastTier(requested)) return 'Fast 거절 · Standard 재요청 (' + raw + ')';
  if (isFastTier(effective)) return 'Fast (' + effective + ')';
  if (effective === 'default') return 'Standard (default)';
  return isFastTier(requested) && !effective ? 'Fast 요청 · 적용 미확인 (' + raw + ')' : raw;
}

export function canRequestFast(model) {
  return Boolean(model && (model.fast || model.fastSource === 'unreported'));
}

export function requestTier(model, enabled, explicitStandard = false) {
  if (enabled && canRequestFast(model)) return model.fastTier ?? 'priority';
  return explicitStandard || model?.fast ? 'default' : undefined;
}

const sources = {
  catalog: '현재 연결의 모델 카탈로그',
  codex_snapshot: 'Codex 모델 참고 목록 (프록시는 모델 ID만 제공)',
  unreported: '지원 정보가 제공되지 않음',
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
  const report = { ...fastInfo(model), ...serviceTiers(url), result: 'unsupported' };
  if (!canRequestFast(model)) return report;
  report.requested = model.fastTier ?? 'priority';
  const body = { model: model.id, service_tier: report.requested,
    instructions: 'Reply with OK only.', input: [{ role: 'user', content: 'OK' }] };
  try {
    const response = await respond(url, body, signal);
    Object.assign(report, serviceTiers(url, report.requested, response.service_tier));
    if (isFastTier(report.effective)) report.result = 'applied';
    else if (report.effective === 'default') report.result = 'standard';
    else if (report.effective) report.result = 'other_tier';
    else report.result = report.reported ? 'unconfirmed' : 'unreported';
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
  if (report.result === 'rejected') lines.push('결과 · 서버가 Fast 요청을 거절했습니다.' + (report.http_status ? ' HTTP ' + report.http_status : ''));
  else lines.push((report.effective ? '적용 등급 · ' : '결과 · ') + tierLabel(report));
  return lines.join('\n');
}
