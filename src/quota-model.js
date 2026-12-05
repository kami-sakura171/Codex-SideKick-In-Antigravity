export function quotaWindows(snapshot) {
  return ['primary', 'secondary'].flatMap((key) => {
    const window = snapshot?.[key];
    if (!window || typeof window.usedPercent !== 'number' || !Number.isFinite(window.usedPercent)) return [];
    const mins = window.windowDurationMins;
    const label = Number.isFinite(mins) && mins > 0
      ? (mins % 1440 === 0 ? `${mins / 1440} 天窗口` : mins % 60 === 0 ? `${mins / 60} 小时窗口` : `${mins} 分钟窗口`)
      : (key === 'primary' ? '主窗口' : '次窗口');
    const used = Math.max(0, Math.min(100, window.usedPercent));
    // RPC timestamps are Unix seconds. A passed reset does not prove quota recovery.
    const resetMs = typeof window.resetsAt === 'number' ? window.resetsAt * 1000 : NaN;
    const resetLabel = Number.isFinite(resetMs) && Number.isFinite(new Date(resetMs).getTime())
      ? `重置时间 ${new Date(resetMs).toLocaleString('zh-CN')}` : '重置时间未知';
    return [{ key, label, used, remaining: 100 - used, resetLabel }];
  });
}
