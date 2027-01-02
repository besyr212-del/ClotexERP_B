import React, { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2, Plus, Trash2 } from 'lucide-react';
import {
  savePayrollLineItems,
  listDueInstallments,
  type DueInstallmentDto,
  type PayrollLineItemKind,
  type PayrollRunLineDto,
} from '../../lib/api/payrollApi';
import { getMonthlyStatusEffects, getMonthDetail } from '../../lib/api/attendanceApi';
import { useToast } from '../NonBlockingToast';

const ADDITION_KINDS: PayrollLineItemKind[] = [
  'OVERTIME',
  'BONUS',
  'TRANSPORT',
  'ANNUAL_INCREASE',
  'SALARY_ADJUSTMENT',
  'SETTLEMENT_ADD',
];
const DEDUCTION_KINDS: PayrollLineItemKind[] = ['PURCHASE_DEDUCTION', 'SETTLEMENT_DEDUCT'];
const NOTE_REQUIRED = new Set<PayrollLineItemKind>(['SALARY_ADJUSTMENT', 'SETTLEMENT_ADD', 'SETTLEMENT_DEDUCT']);

type Row = { key: string; kind: PayrollLineItemKind; amount: string; note: string; installmentId?: string | null };

const isAddition = (k: PayrollLineItemKind) => ADDITION_KINDS.includes(k) || k === 'ATTENDANCE_OVERTIME';
const money = (n: number) => n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
let seq = 0;
const nextKey = () => `r${++seq}`;

const ATTENDANCE_KINDS: PayrollLineItemKind[] = ['ATTENDANCE_ABSENCE_DEDUCTION', 'ATTENDANCE_HALF_PAY_DEDUCTION'];
const ATTENDANCE_OT_KIND: PayrollLineItemKind = 'ATTENDANCE_OVERTIME';

type Props = {
  runId: string;
  /** شهر/سنة المسير — لجلب أثر الحضور لنفس الفترة. */
  periodMonth: number;
  periodYear: number;
  line: PayrollRunLineDto;
  /** C-105: الخادم يحسب الحضور والسلف والتقريب؛ هنا يُضاف ما عداها فقط. */
  serverComputed?: boolean;
  onClose: () => void;
  /** يُستدعى بعد حفظ ناجح ليعيد الأب تحميل المسير. */
  onSaved: () => void;
};

/**
 * TASK 011 (بشير): تفصيل بنود راتب موظف داخل مسير مسودة. المبالغ الجديدة تُضاف/تُخصم
 * فوق المستورد؛ والخادم يطرح أثر البنود القديمة قبل إضافة الجديدة فلا تكرار احتساب.
 */
export const PayrollLineItemsModal: React.FC<Props> = ({ runId, periodMonth, periodYear, line, serverComputed = false, onClose, onSaved }) => {
  const { t } = useTranslation('salaries');
  const { showToast } = useToast();
  const [rows, setRows] = useState<Row[]>(() =>
    (line.items ?? []).filter((it) => !it.is_auto).map((it) => ({
      key: nextKey(),
      kind: it.kind,
      amount: String(it.amount),
      note: it.note ?? '',
      installmentId: it.installment_id ?? null,
    })),
  );
  const autoItems = (line.items ?? []).filter((it) => it.is_auto);
  const [dueInst, setDueInst] = useState<DueInstallmentDto[] | null>(null);
  const [prorBusy, setProrBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [fetchingAttendance, setFetchingAttendance] = useState(false);
  const [otHours, setOtHours] = useState('');
  const [otKind, setOtKind] = useState<'NORMAL' | 'HOLIDAY'>('NORMAL');
  const [otBusy, setOtBusy] = useState(false);
  const [otAttBusy, setOtAttBusy] = useState(false);

  // إضافي الشهر من ساعات الحضور اليومية المُدخَلة (فئات ورقة الانتظام الأربع) بصيغة الملف.
  // يستبدل بند الإضافي السابق من الحضور ولا يحفظ؛ الحفظ بزر المحاسب.
  const fillOvertimeFromAttendance = async () => {
    if (importedFromExcel && !window.confirm(t('lineItems.overtimeImportedConfirm'))) return;
    setOtAttBusy(true);
    try {
      const res = await getMonthlyStatusEffects(periodYear, periodMonth, line.employee_id);
      const row = res.data.rows[0];
      if (!row || !row.moneyComputed) {
        showToast({ type: 'warning', message: t('lineItems.overtimeWeekly') });
        return;
      }
      const o = row.overtime;
      if (!(o.totalAmount > 0)) {
        showToast({ type: 'warning', message: t('lineItems.overtimeFromAttendanceNone') });
        return;
      }
      const h = o.hours;
      const parts = [
        h.day > 0 ? `نهاري ${h.day}` : '',
        h.night > 0 ? `ليلي ${h.night}` : '',
        h.holiday1 > 0 ? `عطلة×1 ${h.holiday1}` : '',
        h.holiday2 > 0 ? `عطلة×2 ${h.holiday2}` : '',
      ].filter(Boolean);
      setRows((cur) => [
        ...cur.filter((r) => r.kind !== ATTENDANCE_OT_KIND),
        {
          key: nextKey(),
          kind: ATTENDANCE_OT_KIND,
          amount: String(o.totalAmount),
          note: `${parts.join(' + ')} ساعة — أجر الساعة ${o.hourlyRate}`,
        },
      ]);
      showToast({ type: 'success', message: t('lineItems.fromAttendanceDone') });
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : t('lineItems.overtimeFailed') });
    } finally {
      setOtAttBusy(false);
    }
  };

  // الإضافي = الساعات × (الأجر الشامل ÷ 30 ÷ 8) × (1.5 عادي | 2 جمعة/عطلة) — نفس معادلة ملف Excel
  // (server/src/services/hr/overtime.ts). يضيف بنداً قابلاً للتعديل ولا يحفظ.
  const addOvertime = async () => {
    const hours = Number(otHours);
    if (!(hours > 0)) {
      showToast({ type: 'warning', message: t('lineItems.overtimeNeedHours') });
      return;
    }
    if (importedFromExcel && !window.confirm(t('lineItems.overtimeImportedConfirm'))) return;
    setOtBusy(true);
    try {
      const res = await getMonthlyStatusEffects(periodYear, periodMonth, line.employee_id);
      const row = res.data.rows[0];
      if (!row || !row.moneyComputed) {
        showToast({ type: 'warning', message: t('lineItems.overtimeWeekly') });
        return;
      }
      const multiplier = otKind === 'HOLIDAY' ? 2 : 1.5;
      // أجر الساعة = الشامل ÷ 30 ÷ ساعات يوم الموظف (8 صالة / 9 إدارة — من صيغ ملفات المرتبات)
      const hourly = row.comprehensiveWage / 30 / (row.workdayHours || 8);
      const amount = Math.round(hours * multiplier * hourly * 100) / 100;
      setRows((cur) => [
        ...cur,
        {
          key: nextKey(),
          kind: 'OVERTIME',
          amount: String(amount),
          note: `${hours} ساعة × ${multiplier} × أجر الساعة ${Math.round(hourly * 100) / 100}`,
        },
      ]);
      setOtHours('');
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : t('lineItems.overtimeFailed') });
    } finally {
      setOtBusy(false);
    }
  };
  // أقساط السلف المستحقة لهذا الموظف حتى شهر المسير: كل قسط يُربط ببند واحد فلا يُخصم مرتين.
  const loadDue = async () => {
    try {
      const res = await listDueInstallments(runId, line.id);
      setDueInst(res.data);
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذّر تحميل الأقساط' });
    }
  };
  const addInstallment = (d: DueInstallmentDto) => {
    if (rows.some((r) => r.installmentId === d.id)) return;
    setRows((cur) => [...cur, { key: nextKey(), kind: 'ADVANCE_INSTALLMENT', amount: String(Number(d.amount)), installmentId: d.id, note: `قسط ${d.installment_no}/${d.installment_count} — سلفة ${d.advance_no} (${d.due_month}/${d.due_year})` }]);
  };
  // موظف بدأ أو ترك العمل خلال الشهر: يُخصم الفرق بين الشامل والاستحقاق عن مدة الخدمة فقط.
  const fillProration = async () => {
    setProrBusy(true);
    try {
      const res = await getMonthDetail(line.employee_id, periodYear, periodMonth);
      const d = res.data.detail;
      const loss = Math.round((d.wage.effectiveComprehensive - d.wage.proratedComprehensive) * 100) / 100;
      if (!(loss > 0)) {
        showToast({ type: 'warning', message: 'الموظف خدم الشهر كاملاً؛ لا تسوية مطلوبة' });
        return;
      }
      setRows((cur) => [...cur.filter((r) => r.kind !== 'SERVICE_PRORATION_DEDUCTION'), { key: nextKey(), kind: 'SERVICE_PRORATION_DEDUCTION', amount: String(loss), note: `مدة الخدمة ${d.service.serviceDays} من ${d.service.daysInMonth} يوماً (${d.service.from} → ${d.service.to})` }]);
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذّر الحساب' });
    } finally {
      setProrBusy(false);
    }
  };
  const importedFromExcel = Boolean(line.excel_detail && Object.keys(line.excel_detail).length > 0);

  // يعبّئ بندَي الحضور (غياب بدون إذن + نصف أجر) من معاينة الحضور لهذا الموظف والشهر.
  // يستبدل أي بنود حضور سابقة بدل أن يكرّرها، ولا يحفظ شيئاً — الحفظ بزر المحاسب فقط.
  const fillFromAttendance = async () => {
    if (importedFromExcel && !window.confirm(t('lineItems.importedConfirm'))) return;
    setFetchingAttendance(true);
    try {
      const res = await getMonthlyStatusEffects(periodYear, periodMonth, line.employee_id);
      const row = res.data.rows[0];
      if (!row) {
        showToast({ type: 'warning', message: t('lineItems.fromAttendanceNone') });
        return;
      }
      if (!row.moneyComputed) {
        showToast({ type: 'warning', message: t('lineItems.fromAttendanceWeekly') });
        return;
      }
      const s = row.summary;
      const fresh: Row[] = [];
      if (s.absenceDeduction > 0) {
        fresh.push({
          key: nextKey(),
          kind: 'ATTENDANCE_ABSENCE_DEDUCTION',
          amount: String(s.absenceDeduction),
          note: `${s.unauthorizedAbsenceDays} يوم غياب — أجر اليوم ${s.dayWage} — ${s.absenceRule === 'GRADUATED' ? 'متدرّج' : 'يومان ثابتان'}`,
        });
      }
      if (s.halfPayDeduction > 0) {
        fresh.push({
          key: nextKey(),
          kind: 'ATTENDANCE_HALF_PAY_DEDUCTION',
          amount: String(s.halfPayDeduction),
          note: `${s.halfPayDays} يوم بنصف أجر — أجر اليوم ${s.dayWage}`,
        });
      }
      if (!fresh.length) {
        showToast({ type: 'warning', message: t('lineItems.fromAttendanceNone') });
        return;
      }
      setRows((cur) => [...cur.filter((r) => !ATTENDANCE_KINDS.includes(r.kind)), ...fresh]);
      showToast({ type: 'success', message: t('lineItems.fromAttendanceDone') });
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : t('lineItems.fromAttendanceFailed') });
    } finally {
      setFetchingAttendance(false);
    }
  };

  const totals = useMemo(() => {
    let add = 0;
    let ded = 0;
    for (const r of rows) {
      const a = Number(r.amount);
      if (!Number.isFinite(a) || a <= 0) continue;
      if (isAddition(r.kind)) add += a;
      else ded += a;
    }
    for (const it of line.items ?? []) {
      if (!it.is_auto) continue;
      if (isAddition(it.kind)) add += Number(it.amount);
      else ded += Number(it.amount);
    }
    return { add, ded };
  }, [rows, line.items]);

  // الصافي المعروض = الحالي بعد استبدال البنود القديمة بالجديدة (نفس معادلة الخادم).
  const previousTotals = useMemo(() => {
    let add = 0;
    let ded = 0;
    for (const it of line.items ?? []) {
      const a = Number(it.amount);
      if (isAddition(it.kind)) add += a;
      else ded += a;
    }
    return { add, ded };
  }, [line.items]);
  const projectedNet =
    Number(line.net_salary) - previousTotals.add + totals.add + previousTotals.ded - totals.ded;

  const patch = (key: string, p: Partial<Row>) => setRows((cur) => cur.map((r) => (r.key === key ? { ...r, ...p } : r)));
  const add = (kind: PayrollLineItemKind) =>
    setRows((cur) => [...cur, { key: nextKey(), kind, amount: '', note: '' }]);

  const invalid = rows.some(
    (r) => !(Number(r.amount) > 0) || (NOTE_REQUIRED.has(r.kind) && !r.note.trim()),
  );

  const save = async () => {
    if (invalid) return;
    setSaving(true);
    try {
      await savePayrollLineItems(
        runId,
        line.id,
        rows.map((r) => ({ kind: r.kind, amount: Number(r.amount), note: r.note.trim() || null, installmentId: r.installmentId ?? null })),
      );
      showToast({ type: 'success', message: t('lineItems.saved') });
      onSaved();
      onClose();
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : t('lineItems.saveFailed') });
    } finally {
      setSaving(false);
    }
  };

  const inputCls = 'w-full rounded-lg border border-slate-300 px-2.5 py-1.5 text-sm';

  return (
    <div className="fixed inset-0 z-[1300] flex items-center justify-center bg-slate-950/55 p-4" dir="rtl">
      <div className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-xl bg-white shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
          <h3 className="text-base font-black text-slate-900">{t('lineItems.title', { name: line.employee_name })}</h3>
          <button type="button" onClick={onClose} className="rounded-lg p-2 text-slate-400 hover:bg-slate-100">✕</button>
        </div>

        <div className="space-y-4 p-5">
          <p className="text-xs text-slate-500">{t('lineItems.hint')}</p>
          {importedFromExcel && (
            <p className="rounded-lg border border-amber-200 bg-amber-50 p-2 text-xs font-bold text-amber-800">
              {t('lineItems.importedWarning')}
            </p>
          )}
          {serverComputed && (
            <div className="space-y-2 rounded-lg border border-indigo-200 bg-indigo-50/60 p-3 text-xs text-slate-700" data-testid="auto-items">
              <p className="font-bold text-indigo-900">بنود حسبها البرنامج من الحضور والسلف. لا تُعدَّل من هنا، ويُعاد حسابها عند الحفظ.</p>
              {autoItems.length === 0 && <p>لا بنود محسوبة.</p>}
              {autoItems.map((it, i) => (
                <div key={it.id ?? i} className="flex justify-between gap-3"><span>{t(`lineItems.kind.${it.kind}`)}{it.note ? <span className="text-slate-500"> ({it.note})</span> : null}</span><b dir="ltr" className={isAddition(it.kind) ? 'text-emerald-700' : 'text-rose-700'}>{isAddition(it.kind) ? '+' : '-'}{money(Number(it.amount))}</b></div>
              ))}
            </div>
          )}
          {!serverComputed && (<>
          <button
            type="button"
            onClick={() => void fillFromAttendance()}
            disabled={fetchingAttendance}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
          >
            {fetchingAttendance && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            {t('lineItems.fromAttendance')}
          </button>
          <button
            type="button"
            onClick={() => void fillOvertimeFromAttendance()}
            disabled={otAttBusy}
            className="ms-2 inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
          >
            {otAttBusy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            {t('lineItems.overtimeFromAttendance')}
          </button>

          <div className="flex flex-wrap items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 p-2">
            <button type="button" onClick={() => void loadDue()} className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-1.5 text-xs font-bold text-rose-800 hover:bg-rose-100">
              + قسط سلفة مستحق
            </button>
            <button type="button" onClick={() => void fillProration()} disabled={prorBusy} className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-60">
              {prorBusy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}تسوية مدة الخدمة (بدأ/ترك العمل بالشهر)
            </button>
            {dueInst && (
              <div className="w-full space-y-1 text-xs">
                {dueInst.length === 0 && <p className="text-slate-500">لا أقساط مستحقة غير مخصومة لهذا الموظف.</p>}
                {dueInst.map((d) => (
                  <button key={d.id} type="button" onClick={() => addInstallment(d)} disabled={rows.some((r) => r.installmentId === d.id)}
                    className="me-2 rounded border border-slate-300 bg-white px-2 py-1 font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-50">
                    {d.advance_no} — قسط {d.installment_no}/{d.installment_count} — {d.due_month}/{d.due_year} — {Number(d.amount).toLocaleString()}
                  </button>
                ))}
              </div>
            )}
          </div>

          </>)}

          <div className="flex flex-wrap items-end gap-2 rounded-lg border border-slate-200 bg-slate-50 p-2">
            <span className="text-xs font-bold text-slate-700">{t('lineItems.overtimeTitle')}</span>
            <input
              type="number"
              min={0}
              step={0.25}
              value={otHours}
              onChange={(e) => setOtHours(e.target.value)}
              placeholder={t('lineItems.overtimeHours')}
              className="w-28 rounded-lg border border-slate-300 px-2 py-1 text-sm"
              dir="ltr"
            />
            <select
              value={otKind}
              onChange={(e) => setOtKind(e.target.value as 'NORMAL' | 'HOLIDAY')}
              className="rounded-lg border border-slate-300 bg-white px-2 py-1 text-sm"
            >
              <option value="NORMAL">{t('lineItems.overtimeNormal')}</option>
              <option value="HOLIDAY">{t('lineItems.overtimeHoliday')}</option>
            </select>
            <button
              type="button"
              onClick={() => void addOvertime()}
              disabled={otBusy}
              className="inline-flex items-center gap-1 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-1 text-xs font-bold text-emerald-800 hover:bg-emerald-100 disabled:opacity-50"
            >
              {otBusy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              {t('lineItems.overtimeAdd')}
            </button>
          </div>

          <div className="flex flex-wrap gap-2">
            {[...ADDITION_KINDS, ...DEDUCTION_KINDS].map((k) => (
              <button
                key={k}
                type="button"
                onClick={() => add(k)}
                className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1.5 text-xs font-bold ${
                  isAddition(k)
                    ? 'border-emerald-200 bg-emerald-50 text-emerald-800 hover:bg-emerald-100'
                    : 'border-rose-200 bg-rose-50 text-rose-800 hover:bg-rose-100'
                }`}
              >
                <Plus className="h-3.5 w-3.5" />
                {t(`lineItems.kind.${k}`)}
              </button>
            ))}
          </div>

          {rows.length === 0 && <p className="text-sm text-slate-400">{t('lineItems.empty')}</p>}

          <ul className="space-y-2">
            {rows.map((r) => {
              const needsNote = NOTE_REQUIRED.has(r.kind);
              const missingNote = needsNote && !r.note.trim();
              return (
                <li
                  key={r.key}
                  className={`grid grid-cols-12 items-start gap-2 rounded-lg border p-2 ${
                    isAddition(r.kind) ? 'border-emerald-100 bg-emerald-50/40' : 'border-rose-100 bg-rose-50/40'
                  }`}
                >
                  <div className="col-span-12 sm:col-span-3 text-xs font-bold text-slate-700 pt-2">
                    {t(`lineItems.kind.${r.kind}`)}
                    <span className="block text-[10px] font-normal text-slate-400">
                      {isAddition(r.kind) ? t('lineItems.groupAdditions') : t('lineItems.groupDeductions')}
                    </span>
                  </div>
                  <input
                    type="number"
                    min={0}
                    step={0.01}
                    value={r.amount}
                    onChange={(e) => patch(r.key, { amount: e.target.value })}
                    placeholder={t('lineItems.amount')}
                    className={`${inputCls} col-span-5 sm:col-span-3`}
                    dir="ltr"
                  />
                  <div className="col-span-6 sm:col-span-5">
                    <input
                      value={r.note}
                      onChange={(e) => patch(r.key, { note: e.target.value })}
                      placeholder={r.kind === 'SALARY_ADJUSTMENT' ? t('lineItems.notePlaceholder') : t('lineItems.note')}
                      className={`${inputCls} ${missingNote ? 'border-rose-400' : ''}`}
                    />
                    {missingNote && <span className="text-[10px] text-rose-600">{t('lineItems.noteRequired')}</span>}
                  </div>
                  <button
                    type="button"
                    onClick={() => setRows((cur) => cur.filter((x) => x.key !== r.key))}
                    title={t('lineItems.remove')}
                    className="col-span-1 mt-1 rounded-lg p-1.5 text-slate-400 hover:bg-white hover:text-rose-600"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </li>
              );
            })}
          </ul>

          <div className="space-y-1 rounded-lg bg-slate-50 p-3 text-sm">
            <div className="flex justify-between"><span>{t('lineItems.totalAdditions')}</span><b className="text-emerald-700">{money(totals.add)}</b></div>
            <div className="flex justify-between"><span>{t('lineItems.totalDeductions')}</span><b className="text-rose-700">{money(totals.ded)}</b></div>
            <div className="flex justify-between border-t border-slate-200 pt-1"><span className="font-bold">{t('lineItems.net')}</span><b className="text-indigo-700">{money(projectedNet)}</b></div>
          </div>

          <div className="flex justify-end gap-2">
            <button type="button" onClick={onClose} className="rounded-lg border border-slate-300 px-4 py-2 text-sm font-bold text-slate-700 hover:bg-slate-50">
              {t('lineItems.cancel')}
            </button>
            <button
              type="button"
              onClick={() => void save()}
              disabled={saving || invalid}
              className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-4 py-2 text-sm font-bold text-white hover:bg-indigo-700 disabled:opacity-50"
            >
              {saving && <Loader2 className="h-4 w-4 animate-spin" />}
              {t('lineItems.save')}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
