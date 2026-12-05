export function normalizeIpListForSettings(value) {
  const items = Array.isArray(value) ? value : [];
  const seen = new Set();
  return items.reduce((acc, item) => {
    const normalized = String(item || '').trim();
    if (!normalized || seen.has(normalized)) {
      return acc;
    }
    seen.add(normalized);
    acc.push(normalized);
    return acc;
  }, []);
}

export function normalizeAssistantWebSettings(value) {
  const source = value && typeof value === 'object' ? value : {};
  const numberOr = (input, fallback) => (Number.isFinite(Number(input)) ? Number(input) : fallback);
  return {
    enabled: Boolean(source.enabled),
    webfetch_enabled: Boolean(source.webfetch_enabled),
    audit_enabled: source.audit_enabled !== false,
    provider: 'exa',
    timeout_seconds: numberOr(source.timeout_seconds, 25),
    max_response_bytes: numberOr(source.max_response_bytes, 256 * 1024),
    per_user_hourly_limit: numberOr(source.per_user_hourly_limit, 30),
    global_hourly_limit: numberOr(source.global_hourly_limit, 200),
    per_user_monthly_limit: numberOr(source.per_user_monthly_limit, 300),
    global_monthly_limit: numberOr(source.global_monthly_limit, 5000),
    estimated_search_cost_usd: numberOr(source.estimated_search_cost_usd, 0.007),
    monthly_budget_usd: numberOr(source.monthly_budget_usd, 50),
    blocked_host_suffixes: normalizeIpListForSettings(source.blocked_host_suffixes).map((item) => item.toLowerCase()),
  };
}

export function normalizeAppSettingsState(data) {
  return {
    transfer_act_reminder_controller_username: String(data?.transfer_act_reminder_controller_username || '').trim().toLowerCase(),
    assistant_web: normalizeAssistantWebSettings(data?.assistant_web),
    admin_login_allowed_ips: normalizeIpListForSettings(data?.admin_login_allowed_ips),
    available_controllers: Array.isArray(data?.available_controllers) ? data.available_controllers : [],
    resolved_controller: data?.resolved_controller || null,
    resolved_controller_source: String(data?.resolved_controller_source || 'none'),
    fallback_used: Boolean(data?.fallback_used),
    warning: String(data?.warning || ''),
  };
}
