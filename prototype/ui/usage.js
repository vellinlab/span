export function quotaWindow(minutes) {
  if (!Number.isFinite(minutes) || minutes <= 0) return '';
  if (minutes % 1440 === 0) return ` · ${minutes / 1440} 天`;
  if (minutes % 60 === 0) return ` · ${minutes / 60} 小时`;
  return ` · ${minutes} 分钟`;
}

export function remainingQuota(used) {
  return Math.round(Math.max(0, Math.min(100, 100 - used)) * 100) / 100;
}
