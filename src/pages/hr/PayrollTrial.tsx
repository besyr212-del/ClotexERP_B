import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, Loader2, Upload } from 'lucide-react';
import { useEgyptRules } from '../../hooks/useEgyptRules';
import { usePermissions } from '../../hooks/usePermissions';
import { useToast } from '../../components/NonBlockingToast';
import { parsePayrollWorkbook, type PayrollExcelRow } from '../../lib/hrPayrollExcelParser';
import {
  closeTrialMonth, compareTrialMonth, getTrialMonth, isTrialMonth, saveTrialNote, type ComparePart, type CompareResult, type CompareRow, type TrialItem, type TrialMonth,
} from '../../lib/api/egyptPayrollApi';
import { fmtDate } from '../../lib/dateFormat';

const PART: Record<ComparePart, string> = {
  absence: 'الغياب والجزاء ونصف الأجر', late: 'التأخير والإذن', overtime: 'الإضافي', transport: 'بدل الانتقال', advances: 'السلف', insurance: 'التأمينات', tax: 'الضريبة', rounding: 'فرق التقريب', other: 'بنود أخرى',
};
const money = (n: number) => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const same = (n: number) => Math.abs(n) < 0.005;
const Money = ({ n, tone = '' }: { n: number; tone?: string }) => <span dir="ltr" className={`font-mono ${tone}`}>{money(n)}</span>;
const btnCls = 'inline-flex min-h-10 items-center gap-2 rounded-lg bg-indigo-600 px-4 text-sm font-bold text-white hover:bg-indigo-700 disabled:opacity-60';

function Note({ row, canEdit, onSave }: { row: CompareRow; canEdit: boolean; onSave: (reason: string, understood: boolean) => Promise<void> }) {
  const [reason, setReason] = useState(row.note?.reason ?? '');
  const [busy, setBusy] = useState(false);
  const save = async (understood: boolean) => { setBusy(true); try { await onSave(reason.trim(), understood); } finally { setBusy(false); } };
  return (
    <div className="space-y-2">
      {row.note?.stale && <p className="text-xs font-bold text-amber-700">تغيّر الفرق بعد كتابة هذا السبب. راجعه.</p>}
      <div className="flex flex-wrap items-center gap-2">
        <input value={reason} maxLength={500} disabled={!canEdit} onChange={(e) => setReason(e.target.value)} placeholder="سبب الفرق" aria-label={`سبب فرق ${row.fullName}`} className="min-h-10 min-w-52 flex-1 rounded-lg border border-slate-200 px-3 text-sm" />
        {canEdit && <button type="button" disabled={busy} onClick={() => void save(false)} className="min-h-10 rounded-lg border border-slate-200 px-3 text-xs font-bold text-slate-700 disabled:opacity-60">حفظ السبب</button>}
        {canEdit && <button type="button" disabled={busy || !reason.trim()} onClick={() => void save(true)} className="min-h-10 rounded-lg border border-emerald-200 bg-emerald-50 px-3 text-xs font-bold text-emerald-800 disabled:opacity-60">الفرق مفهوم</button>}
      </div>
    </div>
  );
}

function Items({ title, hint, rows, picked, onPick }: { title: string; hint?: string; rows: TrialItem[]; picked?: Set<string>; onPick?: (id: string) => void }) {
  if (!rows.length) return null;
  return (
    <div>
      <h4 className="text-sm font-black text-slate-800">{title} ({rows.length})، <Money n={rows.reduce((s, r) => s + r.amount, 0)} /></h4>
      {hint && <p className="text-xs text-slate-500">{hint}</p>}
      <ul className="mt-1 max-h-48 divide-y divide-slate-100 overflow-y-auto rounded-lg border border-slate-200 text-sm">
        {rows.map((r) => {
          const id = r.id ?? r.advance_id;
          const text = <>{r.full_name} <span className="text-xs text-slate-500">{r.advance_no}{r.installment_no ? `، قسط ${r.installment_no}` : ''}{r.due ? `، ${r.due % 100}/${Math.floor(r.due / 100)}` : ''}</span></>;
          return (
            <li key={id} className="flex items-center justify-between gap-2 px-3 py-2">
              {onPick ? <label className="flex items-center gap-2"><input type="checkbox" checked={picked?.has(id) ?? false} onChange={() => onPick(id)} className="h-4 w-4 accent-indigo-600" /><span>{text}</span></label> : <span>{text}</span>}
              <Money n={r.amount} />
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** C-106: شهر تجريبي، الإكسل مقابل كلوتكس لكل موظف، ثم «الشهر دُفع من الإكسل». لا صندوق ولا قيد من هذه الصفحة. */
export function PayrollTrial() {
  const { rules } = useEgyptRules();
  const { has } = usePermissions();
  const { showToast } = useToast();
  const fileRef = useRef<HTMLInputElement>(null);
  const [period, setPeriod] = useState('');
  const [files, setFiles] = useState<Array<{ name: string; rows: PayrollExcelRow[] }>>([]);
  const [result, setResult] = useState<CompareResult | null>(null);
  const [status, setStatus] = useState<TrialMonth | null>(null);
  const [filter, setFilter] = useState<'unexplained' | 'all'>('unexplained');
  const [open, setOpen] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [closing, setClosing] = useState(false);
  const [overdue, setOverdue] = useState<Set<string>>(new Set());
  const [instant, setInstant] = useState<Set<string>>(new Set());
  const [year, month] = period.split('-').map(Number);
  const fail = (e: unknown, fallback: string) => showToast({ type: 'error', message: e instanceof Error ? e.message : fallback });

  useEffect(() => { if (rules?.trialFrom) setPeriod((p) => p || rules.trialFrom!.slice(0, 7)); }, [rules]);
  const trial = Boolean(year && month && isTrialMonth(rules, year, month));
  const loadStatus = useCallback(async () => {
    setStatus(null); setOverdue(new Set()); setInstant(new Set()); setClosing(false);
    if (!trial) return;
    try { setStatus((await getTrialMonth(year!, month!)).data); } catch { setStatus(null); }
  }, [trial, year, month]);
  useEffect(() => { void loadStatus(); }, [loadStatus]);
  useEffect(() => { setFiles([]); setResult(null); setOpen(null); }, [period]);

  const compare = async (list: typeof files) => {
    const rows = list.flatMap((f) => f.rows).map((r) => ({ employeeCode: r.employeeCode, fullName: r.fullName, paymentMethod: r.paidVia ?? r.paymentMethod, finalNet: r.finalNet, comprehensiveWage: r.comprehensiveWage, rawDetail: r.rawDetail }));
    if (!rows.length) { setResult(null); return; }
    setResult((await compareTrialMonth(year!, month!, rows)).data);
  };
  const onFiles = async (chosen: FileList | null) => {
    if (!chosen?.length) return;
    setBusy(true);
    try {
      const added = [];
      for (const f of Array.from(chosen)) added.push({ name: f.name, rows: (await parsePayrollWorkbook(f)).rows });
      const next = [...files.filter((f) => !added.some((a) => a.name === f.name)), ...added];
      await compare(next);
      setFiles(next);
    } catch (e) { fail(e, 'تعذّرت قراءة الملف'); } finally { setBusy(false); if (fileRef.current) fileRef.current.value = ''; }
  };
  const note = async (r: CompareRow, reason: string, understood: boolean) => {
    try { await saveTrialNote({ year: year!, month: month!, employeeId: r.employeeId, difference: r.difference, reason: reason || null, understood }); await compare(files); }
    catch (e) { fail(e, 'تعذّر الحفظ'); }
  };
  const close = async () => {
    setBusy(true);
    try {
      const r = await closeTrialMonth({ year: year!, month: month!, overdueInstallmentIds: [...overdue], instantAdvanceIds: [...instant] });
      showToast({ type: 'success', message: `أُقفل الشهر. سُددت سلف بقيمة ${money(r.data.total)} بلا قيد ولا حركة صندوق` });
      await loadStatus();
    } catch (e) { fail(e, 'تعذّر القفل'); } finally { setBusy(false); }
  };
  const toggle = (set: React.Dispatch<React.SetStateAction<Set<string>>>) => (id: string) => set((p) => { const n = new Set(p); if (!n.delete(id)) n.add(id); return n; });
  const rows = useMemo(() => (result?.rows ?? []).filter((r) => filter === 'all' || !(same(r.difference) || (r.note?.understood && r.note.reason))), [result, filter]);

  if (!rules?.trialFrom) return <div className="p-6"><h1 className="text-2xl font-bold text-slate-900">مقارنة الإكسل وكلوتكس</h1><p className="mt-2 text-sm text-slate-500">لا فترة تجريبية محددة لهذا الفرع. تُحدد من صفحة الرواتب.</p></div>;
  return (
    <div className="space-y-5 p-4 sm:p-6" dir="rtl" data-testid="payroll-trial">
      <div>
        <h1 className="text-2xl font-bold text-slate-900">مقارنة الإكسل وكلوتكس</h1>
        <p className="text-sm text-slate-500">رواتب هذه الأشهر تُدفع من الإكسل. كلوتكس يحسبها للمقارنة فقط.</p>
      </div>
      <div className="flex flex-wrap items-end gap-3 rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
        <label className="block text-xs font-bold text-slate-600">الشهر<input type="month" dir="ltr" min={rules.trialFrom.slice(0, 7)} max={rules.trialTo?.slice(0, 7)} value={period} onChange={(e) => setPeriod(e.target.value)} className="mt-1 block min-h-10 rounded-lg border border-slate-200 px-3 text-sm" /></label>
        {has('payroll.manage') && (
          <>
            <input ref={fileRef} type="file" accept=".xlsx,.xls" multiple className="hidden" onChange={(e) => void onFiles(e.target.files)} />
            <button type="button" disabled={busy || !trial} onClick={() => fileRef.current?.click()} className={btnCls}>{busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Upload className="h-4 w-4" />}رفع ملف الرواتب</button>
          </>
        )}
        {files.length > 0 && <p className="text-xs text-slate-500">{files.map((f) => `${f.name} (${f.rows.length})`).join('، ')}</p>}
        {!trial && period && <p className="text-xs font-bold text-amber-700">هذا الشهر خارج الفترة التجريبية.</p>}
      </div>

      {result && (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
            {([['متطابق', String(result.counters.matching)], ['فرق مفهوم', String(result.counters.understood)], ['فرق بلا سبب', String(result.counters.unexplained)], ['الإكسل: بنك', money(result.totals.bank)], ['الإكسل: نقد', money(result.totals.cash)]] as const).map(([k, v]) => (
              <div key={k} className="rounded-xl border border-slate-200 bg-white p-3"><div className="text-xs font-bold text-slate-500">{k}</div><div dir="ltr" className="mt-1 text-end text-xl font-black text-slate-900">{v}</div></div>
            ))}
          </div>
          <p className="text-sm text-slate-600">صافي الإكسل <Money n={result.totals.excelNet} />، وصافي كلوتكس <Money n={result.totals.clotexNet} /></p>
          {result.unmatched.length > 0 && (
            <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
              <b>أكواد في الإكسل بلا موظف مطابق، أو مكررة ({result.unmatched.length}):</b> {result.unmatched.map((u) => `${u.fullName} (${u.employeeCode})`).join('، ')}
            </div>
          )}
          <div className="rounded-xl border border-slate-200 bg-white shadow-sm">
            <div className="flex gap-2 border-b border-slate-200 p-3">
              {([['unexplained', 'بلا سبب'], ['all', 'كل الموظفين']] as const).map(([k, l]) => <button key={k} type="button" aria-pressed={filter === k} onClick={() => setFilter(k)} className={`min-h-9 rounded-lg px-3 text-xs font-bold ${filter === k ? 'bg-slate-900 text-white' : 'border border-slate-200 text-slate-700'}`}>{l}</button>)}
            </div>
            {rows.length === 0 ? <p className="p-4 text-sm text-slate-500">{filter === 'all' ? 'لا موظفين.' : 'لا فروق بلا سبب.'}</p> : (
              <ul className="divide-y divide-slate-100">
                {rows.map((r) => (
                  <li key={r.employeeId} className="p-3 text-sm">
                    <button type="button" aria-expanded={open === r.employeeId} onClick={() => setOpen(open === r.employeeId ? null : r.employeeId)} className="grid w-full grid-cols-3 items-center gap-2 text-start sm:grid-cols-5">
                      <span className="col-span-3 font-bold text-slate-900 sm:col-span-2">{r.fullName} <span dir="ltr" className="text-xs font-normal text-slate-500">{r.employeeCode}</span>{r.pendingDecisions > 0 && <span className="ms-2 rounded bg-amber-100 px-1.5 text-xs text-amber-900">{r.pendingDecisions} يوم بده قرار</span>}{r.note?.understood && <span className="ms-2 rounded bg-emerald-100 px-1.5 text-xs text-emerald-800">مفهوم</span>}</span>
                      <span className="text-xs text-slate-500">إكسل<br /><Money n={r.excelNet} tone="text-sm text-slate-900" /></span>
                      <span className="text-xs text-slate-500">كلوتكس<br /><Money n={r.clotexNet} tone="text-sm text-slate-900" /></span>
                      <span className="flex items-center justify-between text-xs text-slate-500"><span>الفرق<br /><Money n={r.difference} tone={`text-sm font-black ${same(r.difference) ? 'text-emerald-700' : 'text-rose-700'}`} /></span>{open === r.employeeId ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}</span>
                    </button>
                    {open === r.employeeId && (
                      <div className="mt-3 space-y-3">
                        <div className="overflow-x-auto"><table className="w-full text-xs">
                          <thead className="text-slate-500"><tr><th className="p-1.5 text-start">البند</th><th className="p-1.5 text-end">إكسل</th><th className="p-1.5 text-end">كلوتكس</th><th className="p-1.5 text-end">الفرق</th></tr></thead>
                          <tbody>
                            {!same(r.wageDifference) && <tr className="border-t border-slate-100"><td className="p-1.5">الأجر الشامل</td><td /><td /><td className="p-1.5 text-end"><Money n={r.wageDifference} /></td></tr>}
                            {r.breakdown.map((b) => (
                              <tr key={b.part} className="border-t border-slate-100"><td className="p-1.5">{PART[b.part]}{b.columns.length > 0 && <span className="block text-slate-400">{b.columns.join('، ')}</span>}</td><td className="p-1.5 text-end">{b.excel == null ? 'غير موجود' : <Money n={b.excel} />}</td><td className="p-1.5 text-end"><Money n={b.clotex} /></td><td className="p-1.5 text-end">{b.difference == null ? '—' : <Money n={b.difference} />}</td></tr>
                            ))}
                            {!same(r.unexplained) && <tr className="border-t border-slate-100 font-bold text-rose-700"><td className="p-1.5">فرق لم يُعرف بنده</td><td /><td /><td className="p-1.5 text-end"><Money n={r.unexplained} /></td></tr>}
                          </tbody>
                        </table></div>
                        {!same(r.difference) && <Note key={`${r.employeeId}-${r.note?.reason ?? ''}`} row={r} canEdit={has('payroll.manage')} onSave={(reason, u) => note(r, reason, u)} />}
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </>
      )}

      {status && (
        <section className="space-y-3 rounded-xl border border-slate-200 bg-white p-4 shadow-sm" data-testid="trial-close">
          <h2 className="font-black text-slate-900">الشهر دُفع من الإكسل</h2>
          {status.closed ? <p className="text-sm font-bold text-emerald-700">مقفل في {fmtDate(status.closed.closed_at)}{status.closed.closed_by ? ` بيد ${status.closed.closed_by}` : ''}.</p> : (
            <>
              <p className="text-sm text-slate-600">بعد دفع الرواتب من الإكسل: أقساط هذا الشهر تصير مسددة، بلا قيد ولا حركة صندوق. يُعمل مرة واحدة للشهر.</p>
              <Items title="أقساط هذا الشهر، تُسدد كلها" rows={status.installments} />
              <Items title="أقساط أقدم" hint="علّم ما خصمه الإكسل هذا الشهر فقط." rows={status.overdue} picked={overdue} onPick={toggle(setOverdue)} />
              <Items title="سلف بلا أقساط" hint="علّم ما خصمه الإكسل هذا الشهر فقط." rows={status.instant} picked={instant} onPick={toggle(setInstant)} />
              <Items title="سلف صُرفت من كلوتكس بسند" hint="لا يغيّرها القفل. راجعها مع المحاسب." rows={status.disbursedFromClotex} />
              {has('payroll.approve') && (closing
                ? <div className="flex flex-wrap items-center gap-2 rounded-lg bg-amber-50 p-3 text-sm font-bold text-amber-900">لا يمكن التراجع عن القفل. متأكد؟
                    <button type="button" disabled={busy} onClick={() => void close()} className="min-h-10 rounded-lg bg-amber-600 px-4 text-white disabled:opacity-60">نعم، الشهر دُفع</button>
                    <button type="button" disabled={busy} onClick={() => setClosing(false)} className="min-h-10 rounded-lg border border-slate-200 bg-white px-4 text-slate-700">رجوع</button></div>
                : <button type="button" disabled={busy} onClick={() => setClosing(true)} className={btnCls}>الشهر دُفع من الإكسل</button>)}
            </>
          )}
        </section>
      )}
    </div>
  );
}
