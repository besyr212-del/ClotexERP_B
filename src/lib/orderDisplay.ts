/** عرض رقم الطلبية — أرقام فقط (يدعم التنسيق القديم CO0000123). */
export function displayCustomerOrderNumber(orderNo: string): string {
  const trimmed = String(orderNo ?? '').trim();
  const legacy = trimmed.match(/^CO0*(\d+)$/i);
  if (legacy) return legacy[1];
  return trimmed;
}

/** رقم النقشة / DESIGN NO — لا نكرّر اسم الخامة */
export function orderLineDesignNo(line: {
  materialName?: string;
  rollNo?: string;
  dsamNumber?: string;
}): string {
  const name = (line.materialName || '').trim().toLowerCase();
  const roll = (line.rollNo || '').trim();
  const dsam = (line.dsamNumber || '').trim();
  if (roll && roll.toLowerCase() !== name) return roll;
  if (dsam && dsam.toLowerCase() !== name) return dsam;
  if (/^\d+([./]\d+)?$/.test(roll)) return roll;
  if (/^\d+([./]\d+)?$/.test(dsam)) return dsam;
  if (roll.toLowerCase() === name || dsam.toLowerCase() === name) return '—';
  return roll || dsam || '—';
}

/** عرض اللون في الطباعة — الاسم + كود اللون */
export function orderLineColorLabel(line: { colorCode?: string; colorName?: string }): string {
  const code = (line.colorCode || '').trim();
  const name = (line.colorName || '').trim();
  if (name && code) return `${name} · ${code}`;
  return name || code || '—';
}

type OrderQuantityLine = { length: number; unitType?: string | null };

/** مجموع كميات الأوردر: المتر والكيلو منفصلان دائماً (اليارد يُحوَّل إلى متر). */
export function orderQuantityTotals(lines: OrderQuantityLine[]): { meters: number; kg: number } {
  const r2 = (n: number) => Math.round(n * 100) / 100;
  const sum = (kg: boolean) => r2(lines.filter((l) => (l.unitType === 'kg') === kg).reduce((s, l) => s + l.length * (l.unitType === 'yard' ? 0.9144 : 1), 0));
  return { meters: sum(false), kg: sum(true) };
}

/** «6.00 م + 4.00 كغ»؛ لا تظهر وحدة غير موجودة. */
export function formatOrderQuantity(q: { meters: number; kg: number }, meterLabel: string, kgLabel: string): string {
  const parts = [q.meters > 0 || !(q.kg > 0) ? `${q.meters.toFixed(2)} ${meterLabel}` : '', q.kg > 0 ? `${q.kg.toFixed(2)} ${kgLabel}` : ''];
  return parts.filter(Boolean).join(' + ');
}
