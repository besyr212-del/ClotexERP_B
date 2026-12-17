/**
 * الراحة الأسبوعية (فرع مصر: الجمعة). الأيام بصيغة JS/Postgres: 0 الأحد … 5 الجمعة … 6 السبت.
 * employeeDay: NULL = افتراضي الفرع، -1 = لا راحة ثابتة، 0..6 = يوم الموظف.
 * يوم الراحة بلا حضور: ليس غياباً ولا يُخصم من رصيد الإجازات؛ والحضور فيه يبقى عمل يوم راحة بسياسة الأوفرتايم المعتمدة (ot_holiday*).
 * لا يُعدّل أي سجل حضور أو مسير سابق: يُطبَّق عند القراءة/الحساب فقط.
 */
export function resolveRestDay(employeeDay: number | null | undefined, branchDefault: number | null | undefined): number | null {
  if (employeeDay === -1) return null;
  if (employeeDay != null) return employeeDay;
  return branchDefault ?? null;
}
export function isWeeklyRestDate(ymd: string, restDay: number | null): boolean {
  if (restDay == null) return false;
  return new Date(`${ymd.slice(0, 10)}T00:00:00Z`).getUTCDay() === restDay;
}
/** عدد الأيام المحتسبة من إجازة [from..to] بعد استثناء يوم الراحة الأسبوعية. */
export function countLeaveDaysExcludingRest(from: string, to: string, restDay: number | null): number {
  let n = 0;
  const end = new Date(`${to.slice(0, 10)}T00:00:00Z`).getTime();
  for (let t = new Date(`${from.slice(0, 10)}T00:00:00Z`).getTime(); t <= end; t += 86400000) {
    if (restDay == null || new Date(t).getUTCDay() !== restDay) n++;
  }
  return n;
}
/** مقطع SQL لـ «هذا اليوم راحة أسبوعية للموظف» (e = payroll_employees، dateExpr = تعبير التاريخ). */
export const sqlIsWeeklyRest = (dateExpr: string, e = 'e') =>
  `(${e}.weekly_rest_day IS DISTINCT FROM -1 AND EXTRACT(DOW FROM ${dateExpr})::int = COALESCE(${e}.weekly_rest_day, (SELECT hs.default_weekly_rest_day FROM hr_settings hs WHERE hs.company_id = ${e}.company_id)))`;
