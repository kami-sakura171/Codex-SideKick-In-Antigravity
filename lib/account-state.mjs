// Rolling notifications can describe just one metered bucket and omit metadata.
export function mergeRateLimitSnapshot(previous, incoming) {
  const next = { ...previous };
  for (const [key, value] of Object.entries(incoming || {})) {
    if (value != null || key === 'spendControlReached') next[key] = value;
  }
  return next;
}

export function subscriptionFromClaims(payload, now = Date.now()) {
  const claim = payload?.['https://api.openai.com/auth'];
  if (!claim || typeof claim !== 'object') return null;
  const date = (key) => typeof claim[key] === 'string' && Number.isFinite(Date.parse(claim[key])) ? claim[key] : '';
  const activeUntil = date('chatgpt_subscription_active_until');
  return {
    source: 'local-id-token',
    planType: typeof claim.chatgpt_plan_type === 'string' ? claim.chatgpt_plan_type : '',
    activeStart: date('chatgpt_subscription_active_start'),
    activeUntil,
    lastChecked: date('chatgpt_subscription_last_checked'),
    tokenIssuedAt: Number.isFinite(payload.iat) ? payload.iat : null,
    tokenExpiresAt: Number.isFinite(payload.exp) ? payload.exp : null,
    remainingMs: activeUntil ? Math.max(0, Date.parse(activeUntil) - now) : null,
  };
}
