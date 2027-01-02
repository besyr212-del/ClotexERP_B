import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2, Lock, X } from 'lucide-react';
import { getMonthDetail, type MonthDetailDto } from '../../lib/api/attendanceApi';

const money = (n: number) => n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const LEAVE_LABEL: Record<string, string> = {
  ANNUAL: 'سنوية (س)', CASUAL: 'عارضة (ع)', SICK: 'مرضية (م)', MARRIAGE: 'زواج (ز)', PERMITTED_ABSENCE: 'غياب بإذن (ج)', COMP_LEAVE: 'إجازة بدل', MISSION_LEAVE: 'إجازة مأمورية',
};

function Row({ k, v, strong }: { k: string; v: React.ReactNode; strong?: boolean }) {
  return (
    <tr className="border-t border-slate-100">
      <td className="p-2 text-slate-600">{k}</td>
      <td className={`p-2 text-end ${strong ? 'font-black text-slate-900' : 'font-bold text-slate-800'}`}>{v}</td>
    </tr>
  );
}

/** كشف الانتظام الشهري المفصّل لموظف: الأجر الساري، الحضور، الإضافي، الإجازات والرصيد، الغياب والجزاء، والصافي. يعرض اللقطة المجمّدة إن اعتُمد الشهر. */
export const MonthDetailModal: React.FC<{ employeeId: string; year: number; month: number; onClose: () => void }> = ({ employeeId, year, month, onClose }) => {
  const { t } = useTranslation('hrAttendance');
  const [res, setRes] = useState<Awaited<ReturnType<typeof getMonthDetail>>['data'] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    void getMonthDetail(employeeId, year, month).then((r) => setRes(r.data)).catch((e) => setErr(e instanceof Error ? e.message : 'تعذّر التحميل'));
  }, [employeeId, year, month]);
  const d: MonthDetailDto | null = res?.detail ?? null;
  const cur = d?.currency ?? '';

  return (
    <div className="fixed inset-0 z-[1300] flex items-center justify-center bg-slate-950/55 p-4">
      <div className="max-h-[90vh] w-full max-w-3xl overflow-y-auto rounded-xl bg-white shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
          <h3 className="text-base font-black text-slate-900">كشف {month}/{year}{d ? ` — ${d.fullName} (${d.employeeCode})` : ''}</h3>
          <button type="button" onClick={onClose} className="rounded-lg p-2 text-slate-400 hover:bg-slate-100"><X className="h-5 w-5" /></button>
        </div>
        <div className="space-y-4 p-5 text-sm">
          {err && <div className="rounded-lg bg-rose-50 p-3 font-bold text-rose-700">{err}</div>}
          {!d && !err && <Loader2 className="h-5 w-5 animate-spin" />}
          {res && d && (
            <>
              {res.frozen ? (
                <div className="flex items-center gap-2 rounded-lg bg-emerald-50 p-3 text-xs font-bold text-emerald-800"><Lock className="h-4 w-4" />كشف معتمد ومجمّد — اعتمده {res.approvedBy ?? '—'} في {res.approvedAt?.slice(0, 16).replace('T', ' ')}{res.reviewedBy ? ` — راجعه ${res.reviewedBy}` : ''}</div>
              ) : (
                <div className="rounded-lg bg-amber-50 p-3 text-xs font-bold text-amber-800">كشف حيّ (غير معتمد بعد){res.reviewedBy ? ` — راجعه ${res.reviewedBy} في ${res.reviewedAt?.slice(0, 16).replace('T', ' ')}` : ' — لم تتم مراجعته'}</div>
              )}
              {d.wage.allowancesSource && d.wage.allowancesSource !== 'RECORD' && (
                <div className="rounded-lg bg-amber-50 p-3 text-xs font-bold text-amber-800">{t(`allowancesSource.${d.wage.allowancesSource}`)}</div>
              )}
              {d.egypt && d.egypt.shiftDecisions.length + d.egypt.transport.unconfirmedSinglePunch.length > 0 && (
                <div className="rounded-lg bg-amber-50 p-3 text-xs font-bold text-amber-800">في هذا الشهر {d.egypt.shiftDecisions.length + d.egypt.transport.unconfirmedSinglePunch.length} يوم بده قرار من صفحة الحضور، ولم يُحسب فيها التأخير أو بدل الانتقال.</div>
              )}
              <table className="w-full">
                <tbody>
                  <Row k="مدة الخدمة في الشهر" v={`${d.service.serviceDays} من ${d.service.daysInMonth} يوم${d.service.fullMonth ? '' : ' (شهر جزئي)'}`} />
                  <Row k="الأجر الأساسي" v={`${money(d.wage.basic)} ${cur}`} />
                  <Row k="الأجر الشامل الساري" v={`${money(d.wage.effectiveComprehensive)} ${cur}`} strong />
                  {!d.service.fullMonth && <Row k="الشامل عن مدة الخدمة" v={`${money(d.wage.proratedComprehensive)} ${cur}`} />}
                  <Row k="بدل الانتقال" v={money(d.wage.transport)} />
                  <Row k="البدلات الأخرى" v={money(d.wage.other)} />
                  <Row k="حافز الانتظام" v={money(d.wage.regularity)} />
                  <Row k="حافز الجودة" v={money(d.wage.quality)} />
                  <Row k="أيام الحضور / إجمالي الساعات" v={`${d.attendance.daysPresent} / ${d.attendance.totalHours}`} />
                  <Row k="التأخير / الإذن (دقيقة)" v={`${d.attendance.lateMinutes} / ${d.attendance.permissionMinutes}`} />
                  <Row k="الإضافي (نهاري / ليلي / عطلة×1 / عطلة×2 ساعة)" v={`${d.overtime.hours.day} / ${d.overtime.hours.night} / ${d.overtime.hours.holiday1} / ${d.overtime.hours.holiday2}`} />
                  <Row k={`قيمة الإضافي (ساعة اليوم ${d.overtime.workdayHours})`} v={`${money(d.overtime.totalAmount)} ${cur}`} />
                  <Row k="رصيد الإجازة قبل الشهر" v={d.leaveBalance.remainingBefore ?? '—'} />
                  <Row k="رصيد الإجازة بعد الشهر" v={d.leaveBalance.remainingAfter ?? '—'} />
                  <Row k="غياب بدون إذن (مرات)" v={`${d.absence.unauthorizedDays}${d.absence.dates.length ? ` — ${d.absence.dates.join('، ')}` : ''}`} />
                  <Row k="خصم أجر أيام الغياب" v={`${money(d.absence.wageDeduction)} ${cur}`} />
                  <Row k="الجزاءات" v={`${money(d.absence.penaltyDeduction)} ${cur}`} />
                  <Row k={`خصم نصف الأجر (${d.halfPay.days} يوم)`} v={`${money(d.halfPay.deduction)} ${cur}`} />
                  {d.egypt && <Row k={`خصم التأخير (${d.egypt.late.countedMinutes} دقيقة بعد سماح ${d.egypt.late.graceMinutes})`} v={`${money(d.egypt.late.deduction)} ${cur}`} />}
                  {d.egypt && <Row k={d.egypt.permission.freeMinutes ? `خصم الإذن (المستخدم ${d.egypt.permission.usedMinutes ?? 0}، بلا خصم ${d.egypt.permission.freeMinutes}، المخصوم ${d.egypt.permission.countedMinutes} دقيقة)` : `خصم الإذن (${d.egypt.permission.countedMinutes} دقيقة)`} v={`${money(d.egypt.permission.deduction)} ${cur}`} />}
                  <Row k="إجمالي الخصومات" v={`${money(d.totals.totalDeductions)} ${cur}`} strong />
                  <Row k="الأجر الشامل المتبقي بعد الخصومات" v={`${money(d.totals.remainingComprehensive)} ${cur}`} strong />
                  {d.egypt && d.egypt.transport.amount > 0 && <Row k={`بدل الانتقال لليوم (${d.egypt.transport.days} يوم)`} v={`${money(d.egypt.transport.amount)} ${cur}`} />}
                  {d.egypt && d.egypt.socialInsurance > 0 && <Row k="التأمينات الاجتماعية" v={`${money(d.egypt.socialInsurance)} ${cur}`} />}
                  {d.egypt && d.egypt.incomeTax > 0 && <Row k="ضريبة الدخل" v={`${money(d.egypt.incomeTax)} ${cur}`} />}
                  <Row k={d.egypt ? 'صافي الاستحقاق قبل السلف والتقريب' : 'صافي الاستحقاق (المتبقي + الإضافي)'} v={`${money(d.totals.netEntitlement)} ${cur}`} strong />
                </tbody>
              </table>
              <div>
                <h4 className="mb-1 font-black text-slate-800">الإجازات خلال الشهر</h4>
                {d.leaves.length === 0 ? (
                  <p className="text-xs text-slate-500">لا إجازات.</p>
                ) : (
                  <ul className="space-y-1 text-xs">
                    {d.leaves.map((l) => (
                      <li key={`${l.date}-${l.code}`} className="rounded border border-slate-200 p-2">
                        <b>{l.date}</b> — {LEAVE_LABEL[l.code] ?? l.code}{l.reason ? ` — السبب: ${l.reason}` : ''}{l.approvedBy ? ` — وافق: ${l.approvedBy} (${l.approvedOn ?? ''})` : ''}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              <p className="text-xs text-slate-500">{d.moneyComputed ? 'الغياب «غ» لا يُخصم من رصيد الإجازات؛ يُخصم أجر اليوم + الجزاء المتدرّج (يبدأ العدّ من جديد كل شهر ميلادي).' : 'راتب أسبوعي: لا قاعدة أجر يوم، فتُعرض العدّادات دون مبالغ.'}</p>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
