import React, { useEffect, useState } from 'react';
import * as XLSX from 'xlsx';
import { Loader2 } from 'lucide-react';
import {
  approveLeaveBatch, importLeaveBalances, listLeaveBatches, previewLeaveImport, rollbackLeaveBatch,
  type LeaveBatch, type LeaveImportPreview,
} from '../../lib/api/payrollApi';
import { LeaveCarryForwardSection } from './LeaveCarryForwardSection';
import { usePermissions } from '../../hooks/usePermissions';
import { todayYmd } from '../../lib/businessDate';

const STATUS_AR: Record<string, string> = { VALID: 'سليم', DISCREPANCY: 'فرق حسابي', CONFLICT: 'مستورد سابقاً', UNMATCHED: 'موظف غير مطابَق' };
const STATUS_CLS: Record<string, string> = { VALID: 'text-emerald-700', DISCREPANCY: 'text-amber-700', CONFLICT: 'text-rose-700', UNMATCHED: 'text-rose-700' };
const BATCH_AR: Record<string, string> = { PENDING: 'بانتظار الاعتماد', APPROVED: 'معتمدة', ROLLED_BACK: 'متراجَع عنها' };
const today = () => todayYmd();

/** استيراد أرصدة الإجازات من Excel: معاينة ← استيراد (بانتظار الاعتماد) ← اعتماد/تراجع. لا يمسّ الرواتب ولا الحضور. */
export const LeaveImportModal: React.FC<{ onClose: () => void; onChanged: () => void }> = ({ onClose, onChanged }) => {
  const { has } = usePermissions();
  const [year, setYear] = useState(new Date().getFullYear());
  const [through, setThrough] = useState(today());
  const [aoa, setAoa] = useState<unknown[][] | null>(null);
  const [fileName, setFileName] = useState('');
  const [preview, setPreview] = useState<LeaveImportPreview | null>(null);
  const [accept, setAccept] = useState<Set<number>>(new Set());
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [batches, setBatches] = useState<LeaveBatch[]>([]);
  const [apDate, setApDate] = useState(today());

  const loadBatches = () => { void listLeaveBatches().then((r) => setBatches(r.data)).catch(() => undefined); };
  useEffect(loadBatches, []);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true); setMsg(null);
    try { await fn(); } catch (e) { setMsg(e instanceof Error ? e.message : 'تعذّر التنفيذ'); } finally { setBusy(false); }
  };

  const onFile = async (f: File | undefined) => {
    if (!f) return;
    setPreview(null); setAccept(new Set());
    const wb = XLSX.read(await f.arrayBuffer(), { type: 'array' });
    const sheet = wb.Sheets[wb.SheetNames[0]!]!;
    setAoa(XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '' }) as unknown[][]);
    setFileName(f.name);
  };

  const doPreview = () => run(async () => { const r = await previewLeaveImport({ year, historyThrough: through, aoa: aoa! }); setPreview(r.data); });
  const doImport = () => run(async () => {
    const r = await importLeaveBalances({ year, historyThrough: through, aoa: aoa!, fileName, acceptDiscrepancyRows: [...accept] });
    setMsg(`تم الاستيراد: ${r.data.imported} موظف (بانتظار الاعتماد) — تخطّي ${r.data.skipped}`);
    setPreview(null); setAoa(null); loadBatches(); onChanged();
  });

  return (
    <div className="fixed inset-0 z-[1400] flex items-center justify-center bg-slate-950/55 p-4" dir="rtl">
      <div className="max-h-[92vh] w-full max-w-5xl overflow-y-auto rounded-xl bg-white shadow-2xl">
        <div className="flex items-center justify-between border-b px-5 py-4">
          <h3 className="text-base font-black text-slate-900">استيراد أرصدة الإجازات</h3>
          <button type="button" onClick={onClose} className="rounded-lg p-2 text-slate-400 hover:bg-slate-100">✕</button>
        </div>
        <div className="space-y-4 p-5 text-sm">
          {has('leave_balances.create') && (
            <div className="space-y-3 rounded-lg border border-slate-200 p-3">
              <div className="flex flex-wrap items-end gap-3">
                <label className="block"><span className="block text-xs font-bold text-slate-600">السنة</span>
                  <input type="number" value={year} onChange={(e) => setYear(Number(e.target.value) || year)} className="w-24 rounded border px-2 py-1.5" dir="ltr" /></label>
                <label className="block"><span className="block text-xs font-bold text-slate-600">الحركات المستوردة تغطّي حتى تاريخ</span>
                  <input type="date" value={through} onChange={(e) => { setThrough(e.target.value); setPreview(null); }} className="rounded border px-2 py-1.5" dir="ltr" /></label>
                <input type="file" accept=".xlsx,.xls" onChange={(e) => void onFile(e.target.files?.[0])} className="text-xs" />
                <button type="button" disabled={!aoa || busy} onClick={() => void doPreview()} className="rounded bg-indigo-600 px-3 py-1.5 text-xs font-bold text-white disabled:opacity-50">معاينة</button>
              </div>
              <p className="text-xs text-slate-500">الإجازات المسجّلة بالحضور بعد هذا التاريخ فقط تُخصم من الرصيد المستورد؛ ما قبله مغطّى بالحركات المستوردة (لا خصم مزدوج). الاستيراد لا يؤثر على الرواتب أو الصناديق أو القيود أو الحضور.</p>
            </div>
          )}
          {busy && <Loader2 className="h-4 w-4 animate-spin text-slate-400" />}
          {msg && <p className="text-sm font-bold text-indigo-700">{msg}</p>}
          {preview && (
            <div className="space-y-2">
              <p className="font-bold">
                الإجمالي {preview.summary.total} — سليم {preview.summary.valid} — فرق حسابي {preview.summary.discrepancy} — مستورد سابقاً {preview.summary.conflict} — غير مطابَق {preview.summary.unmatched}
              </p>
              <div className="max-h-[45vh] overflow-auto rounded border">
                <table className="w-full text-xs">
                  <thead className="sticky top-0 bg-slate-50"><tr>
                    <th className="p-2 text-right">الكود</th><th className="p-2 text-right">الاسم (ملف / نظام)</th><th className="p-2 text-right">مرحَّل</th><th className="p-2 text-right">استحقاق</th><th className="p-2 text-right">النهائي بالملف</th><th className="p-2 text-right">الحالة</th><th className="p-2 text-right">ملاحظات</th><th className="p-2" />
                  </tr></thead>
                  <tbody>
                    {preview.rows.filter((r) => r.status !== 'VALID' || r.warnings.some((w) => !w.startsWith('اختلاف القسم'))).concat(preview.rows.filter((r) => r.status === 'VALID' && !r.warnings.some((w) => !w.startsWith('اختلاف القسم')))).map((r) => (
                      <tr key={r.row.rowNo} className="border-t">
                        <td className="p-2 font-mono">{r.row.code}</td>
                        <td className="p-2">{r.row.name}{r.employeeName && r.employeeName !== r.row.name ? <span className="text-slate-400"> / {r.employeeName}</span> : null}</td>
                        <td className="p-2">{r.row.carried}</td><td className="p-2">{r.row.entAnnual + r.row.entCasual}</td><td className="p-2">{r.row.final ?? '—'}</td>
                        <td className={`p-2 font-bold ${STATUS_CLS[r.status]}`}>{STATUS_AR[r.status]}</td>
                        <td className="p-2 text-slate-600">{[...r.issues, ...r.warnings.filter((w) => !w.startsWith('اختلاف القسم'))].join(' ؛ ')}</td>
                        <td className="p-2">{r.status === 'DISCREPANCY' && (
                          <label className="flex items-center gap-1"><input type="checkbox" checked={accept.has(r.row.rowNo)} onChange={(e) => setAccept((s) => { const n = new Set(s); if (e.target.checked) n.add(r.row.rowNo); else n.delete(r.row.rowNo); return n; })} />استيراد كما هو</label>)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p className="text-xs text-slate-500">صفوف «فرق حسابي» لا تُستورد إلا بتأشير صريح، وتُستورد بقيم الملف كما هي دون أي تصحيح تلقائي.</p>
              <button type="button" disabled={busy || preview.summary.valid + accept.size === 0} onClick={() => void doImport()} className="rounded bg-emerald-600 px-4 py-2 text-sm font-bold text-white disabled:opacity-50">
                استيراد {preview.summary.valid + accept.size} موظف
              </button>
            </div>
          )}
          {has('leave_balances.create') && <LeaveCarryForwardSection onDone={() => { loadBatches(); onChanged(); }} />}
          <div className="space-y-2">
            <h4 className="font-black text-slate-800">دفعات الاستيراد والترحيل</h4>
            <table className="w-full text-xs">
              <thead className="bg-slate-50"><tr><th className="p-2 text-right">السنة</th><th className="p-2 text-right">الملف</th><th className="p-2 text-right">تغطية حتى</th><th className="p-2 text-right">الصفوف</th><th className="p-2 text-right">الحالة</th><th className="p-2 text-right">اعتماد</th><th className="p-2" /></tr></thead>
              <tbody>
                {batches.map((b) => (
                  <tr key={b.id} className="border-t">
                    <td className="p-2">{b.year}</td><td className="p-2">{b.file_name ?? '—'}</td><td className="p-2" dir="ltr">{b.history_through?.slice(0, 10)}</td>
                    <td className="p-2">{b.rows_imported}/{b.rows_total}</td><td className="p-2 font-bold">{BATCH_AR[b.status]}</td>
                    <td className="p-2" dir="ltr">{b.approval_date?.slice(0, 10) ?? '—'}{b.approved_by ? ` (${b.approved_by})` : ''}</td>
                    <td className="space-x-1 space-x-reverse p-2">
                      {b.status === 'PENDING' && has('leave_balances.approve') && (<>
                        <input type="date" value={apDate} onChange={(e) => setApDate(e.target.value)} className="rounded border px-1 py-0.5" dir="ltr" />
                        <button type="button" disabled={busy} onClick={() => void run(async () => { await approveLeaveBatch(b.id, apDate); loadBatches(); onChanged(); })} className="rounded bg-emerald-600 px-2 py-1 font-bold text-white">اعتماد</button></>)}
                      {b.status !== 'ROLLED_BACK' && has('leave_balances.delete') && (
                        <button type="button" disabled={busy} onClick={() => { const reason = window.prompt('سبب التراجع عن الدفعة؟'); if (reason && reason.trim().length >= 3) void run(async () => { await rollbackLeaveBatch(b.id, reason.trim()); loadBatches(); onChanged(); }); }} className="rounded border border-rose-300 px-2 py-1 font-bold text-rose-700">تراجع</button>)}
                    </td>
                  </tr>
                ))}
                {batches.length === 0 && <tr><td colSpan={7} className="p-3 text-center text-slate-400">لا دفعات بعد</td></tr>}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  );
};
