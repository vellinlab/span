const windows = {
  five_hour: { windowMinutes: 300 },
  seven_day: { windowMinutes: 10080 },
  seven_day_sonnet: { label: 'Claude Code · Sonnet', windowMinutes: 10080, scope: 'specific' },
  seven_day_opus: { label: 'Claude Code · Opus', windowMinutes: 10080, scope: 'specific' },
  overage: { label: 'Claude Code · 额外用量', scope: 'specific' },
};

function normalizeWindow(id, value) {
  if (!Number.isFinite(value?.utilization) || value.utilization < 0) return [];
  const { label = 'Claude Code', ...fields } = Object.hasOwn(windows, id) ? windows[id] : {};
  return [{ id, label, ...fields, used: value.utilization * 100,
    resetsAt: Number.isFinite(value.resetsAt) ? value.resetsAt : undefined }];
}

export function claudeAccountLimits(info) {
  if (!info) return [];
  const reported = Object.entries(info.unifiedWindows ?? {}).flatMap(([id, window]) => normalizeWindow(id, window));
  const active = typeof info.rateLimitType === 'string' && info.rateLimitType
    ? info.rateLimitType : info.isUsingOverage ? 'overage' : 'active';
  if (reported.some(limit => limit.id === active) || (active === 'active' && reported.length)) return reported;
  return [...reported, ...normalizeWindow(active, info)];
}
