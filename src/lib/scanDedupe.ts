/** يمنع تكرار القراءة نفسها خلال نافذة زمنية (يُصدَّر للاختبار). */
export function createScanDeduper(windowMs: number, now: () => number = Date.now) {
  const seen = new Map<string, number>();
  return (code: string): boolean => {
    const t = now();
    const last = seen.get(code);
    if (last !== undefined && t - last < windowMs) { seen.set(code, t); return false; }
    seen.set(code, t);
    return true;
  };
}
