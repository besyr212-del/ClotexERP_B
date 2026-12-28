/**
 * منظومة الوقت: تاريخ «اليوم» بتوقيت العمل لا بتوقيت UTC (بعد التاسعة مساءً بتوقيت دمشق كان اليوم يُحسب بالأمس).
 * المنطقة الزمنية من BUSINESS_TIMEZONE (الافتراضي Asia/Damascus).
 */
export const BUSINESS_TZ = process.env.BUSINESS_TIMEZONE?.trim() || 'Asia/Damascus';

/** تاريخ الحركة المدخل: لا يكون في المستقبل (يُرمى خطأ VALIDATION). */
export function assertMovementDateNotFuture(d: string | null | undefined): void {
  if (d && d > todayYmd()) throw Object.assign(new Error('تاريخ الحركة لا يكون في المستقبل'), { code: 'VALIDATION' });
}

/** تاريخ اليوم بمنطقة زمنية محددة (منطقة الفرع)؛ منطقة غير صالحة/فارغة ← المنطقة الافتراضية للنظام. */
export function todayYmdInZone(zone: string | null | undefined, now: Date = new Date()): string {
  const z = zone?.trim();
  if (!z) return todayYmd(now);
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: z, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  } catch {
    return todayYmd(now);
  }
}

export function todayYmd(now: Date = new Date()): string {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: BUSINESS_TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

/** الأيام المتبقية حتى تاريخ YYYY-MM-DD (سالب = متأخر) بحسب تاريخ اليوم بتوقيت العمل. */
export function daysUntilYmd(ymd: string, now: Date = new Date()): number {
  const a = Date.parse(`${String(ymd).slice(0, 10)}T00:00:00Z`);
  const b = Date.parse(`${todayYmd(now)}T00:00:00Z`);
  return Math.round((a - b) / 86400000);
}

/** بداية يوم العمل (00:00 بتوقيت العمل) كلحظة مطلقة، لحدود الفترات على أعمدة timestamptz. */
export function businessDayStart(ymd: string): Date {
  const utc = Date.parse(`${ymd}T00:00:00Z`);
  const offsetAt = (t: number) => {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: BUSINESS_TZ, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' })
      .formatToParts(new Date(t)).map((x) => [x.type, Number(x.value)]));
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - t;
  };
  try {
    return new Date(utc - offsetAt(utc - offsetAt(utc)));
  } catch {
    return new Date(utc);                                                 // منطقة زمنية غير صالحة: كما في todayYmd
  }
}
