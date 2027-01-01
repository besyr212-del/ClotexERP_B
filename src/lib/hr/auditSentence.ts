import type { PayrollAuditLogEntry } from '../api/payrollApi';

type T = (key: string, values?: Record<string, unknown>) => string;
const amount = (v: number) => v.toLocaleString('en-US', { maximumFractionDigits: 2 });

/** C-071: سطر التدقيق جملة واحدة يفهمها صاحب المصنع: العملية، الموظف، المستند، ما تغيّر، والسبب. */
export function auditSentence(e: PayrollAuditLogEntry, t: T): string {
  const money = (v: number) => (e.currency ? `${amount(v)} ${e.currency}` : amount(v));
  const p = (key: string, values: Record<string, unknown>) => t(`auditLog.parts.${key}`, values);
  const parts: Array<string | false | null> = [
    e.employeeName ? (e.employeeCode ? `${e.employeeName} (${e.employeeCode})` : e.employeeName) : e.employeeCode,
    e.documentNo && p('document', { no: e.documentNo }),
    e.period && p('period', { period: e.period }),
    e.date && p('date', { date: e.date }),
    e.from && e.to && p('range', { from: e.from, to: e.to }),
    e.statusCode && t(`auditLog.status.${e.statusCode}`),
    e.action === 'ATTENDANCE_STATUS_SET' && !e.statusCode && p('statusCleared', {}),
    e.before != null && e.after != null ? p('change', { before: amount(e.before), after: money(e.after) }) : e.after != null && p('amount', { amount: money(e.after) }),
    e.amount != null && p('amount', { amount: money(e.amount) }),
    e.daysBefore != null && e.daysAfter != null && p('daysChange', { before: e.daysBefore, after: e.daysAfter }),
    e.days != null && p('days', { days: e.days }),
    e.count != null && p('count', { count: e.count }),
    e.effectiveFrom && p('effectiveFrom', { date: e.effectiveFrom }),
    e.missingDays != null && p('missingDays', { days: e.missingDays }),
    e.reason && p('reason', { reason: e.reason }),
    e.exceptionReason && p('exception', { reason: e.exceptionReason }),
  ];
  return [t(`auditLog.actions.${e.action}`), ...parts.filter((x): x is string => Boolean(x))].join(' · ');
}
