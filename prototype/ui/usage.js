export function quotaPeriod(minutes) {
  if (!Number.isFinite(minutes) || minutes <= 0) return '';
  if (minutes === 10080) return '每周';
  if (minutes % 1440 === 0) return `${minutes / 1440} 天`;
  if (minutes % 60 === 0) return `${minutes / 60} 小时`;
  return `${minutes} 分钟`;
}

export function quotaWindow(minutes) {
  const period = quotaPeriod(minutes);
  return period ? ` · ${period}` : '';
}

export function remainingQuota(used) {
  return Math.round(Math.max(0, Math.min(100, 100 - used)) * 100) / 100;
}

export function contextWindow(tokens) {
  const used = Number.isFinite(tokens?.contextUsed) && tokens.contextUsed >= 0 ? tokens.contextUsed : undefined;
  const limit = Number.isFinite(tokens?.contextLimit) && tokens.contextLimit > 0 ? tokens.contextLimit : undefined;
  const usedPercent = used !== undefined && limit !== undefined ? 100 * used / limit : undefined;
  return { used, limit, usedPercent };
}

export function mostUsedPlanLimit(limits = []) {
  return limits.reduce((highest, limit) => limit.scope !== 'specific' && (!highest || limit.used > highest.used)
    ? limit : highest, undefined);
}

export function mergeAccountQuota(previous, update) {
  if (!previous || (update.plan && previous.plan !== update.plan)) return update;
  const limits = new Map(previous.limits.map(limit => [limit.id, limit]));
  for (const limit of update.limits) limits.set(limit.id, limit);
  return { plan: update.plan ?? previous.plan, limits: [...limits.values()] };
}
