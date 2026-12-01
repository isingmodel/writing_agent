// Model metadata fallback for openai-oauth 2.0, which returns identifiers only.
// The supported tier and effort levels were checked against Codex CLI 0.172.
const fallback = {
  'gpt-6.2-sol': ['GPT-6.2 Sol', '일상적인 집필과 편집', 'low', 'ultra'],
  'gpt-6.2-astra': ['GPT-6.2 Astra', '복잡한 원고와 전문 검토', 'low', 'ultra'],
  'gpt-6.1-terra': ['GPT-6.1 Terra', '시각 자료를 포함한 작업', 'low', 'ultra'],
  'gpt-6.1-sol': ['GPT-6.1 Sol', '다양한 글쓰기와 교정', 'low', 'ultra'],
  'gpt-6-astra': ['GPT-6 Astra', '긴 문서와 복합적인 편집', 'low', 'ultra'],
  'gpt-6-sol': ['GPT-6 Sol', '일반 작성과 문서 작업', 'medium', 'ultra'],
  'gpt-6-luna': ['GPT-6 Luna', '빠른 응답과 단순 작업', 'medium', 'max'],
  'gpt-5.6-sol': ['GPT-5.6 Sol', '일상적인 문서 작업', 'low', 'ultra'],
  'gpt-5.6-terra': ['GPT-5.6 Terra', '도구를 사용하는 문서 작업', 'medium', 'ultra'],
  'gpt-5.6-luna': ['GPT-5.6 Luna', '간단한 문서 작업', 'medium', 'max'],
  'gpt-5.5': ['GPT-5.5', '이전 세대 모델', 'medium', 'xhigh'],
};
export const effortLevels = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

export const isFastTier = tier => tier === 'priority' || tier === 'fast';

// Prefer the service identifier advertised by the provider. Codex's legacy
// speed label "fast" is a UI name; its Responses wire value is "priority".
function fastCapability(entry, snapshot) {
  const tiers = entry.service_tiers ?? entry.capabilities?.service_tiers;
  if (Array.isArray(tiers)) {
    const ids = tiers.map(tier => typeof tier === 'string' ? tier : tier?.id);
    return { tier: ids.includes('priority') ? 'priority' : ids.find(isFastTier) ?? null, source: 'catalog' };
  }
  if (typeof entry.capabilities?.fast === 'boolean') {
    return { tier: entry.capabilities.fast ? 'priority' : null, source: 'catalog' };
  }
  if (Array.isArray(entry.additional_speed_tiers)) {
    return { tier: entry.additional_speed_tiers.some(isFastTier) ? 'priority' : null, source: 'catalog' };
  }
  return snapshot ? { tier: 'priority', source: 'codex_snapshot' } : { tier: null, source: 'unreported' };
}

export function modelMetadata(entry) {
  const { id } = entry;
  const found = entry.owned_by === 'codex-oauth' && Object.hasOwn(fallback, id) ? fallback[id] : null;
  const capability = fastCapability(entry, found);
  const supported = entry.supported_reasoning_levels ?? entry.capabilities?.reasoning_efforts;
  const levels = Array.isArray(supported) ? supported.map(item => typeof item === 'string' ? item : item?.effort)
    .filter(item => effortLevels.includes(item)) : null;
  const last = found && effortLevels.indexOf(found[3]);
  const available = levels?.length ? [...new Set(levels)] : found ? effortLevels.slice(2, last + 1) : effortLevels;
  const preferred = entry.default_reasoning_level || found?.[2] || 'medium';
  const defaultEffort = available.includes(preferred) ? preferred : available[0];
  return { id, name: entry.display_name || found?.[0] || id, description: entry.description || found?.[1] || '',
    fast: Boolean(capability.tier), fastTier: capability.tier, fastSource: capability.source,
    levels: available, defaultEffort };
}
