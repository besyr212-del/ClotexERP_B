import React, { useState } from 'react';
import { carryForwardCommit, carryForwardPreview, type CarryForwardRow } from '../../lib/api/payrollApi';

/** ترحيل أرصدة سنة إلى التالية: معاينة ← تعديل ← إنشاء دفعة «بانتظار الاعتماد» (الاعتماد من جدول الدفعات). */
export const LeaveCarryForwardSection: React.FC<{ onDone: () => void }> = ({ onDone }) => {
  const [from, setFrom] = useState(new Date().getFullYear());
  const [rows, setRows] = useState<CarryForwardRow[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const run = async (fn: () => Promise<void>) => { setBusy(true); setMsg(null); try { await fn(); } catch (e) { setMsg(e instanceof Error ? e.message : 'تعذّر التنفيذ'); } finally { setBusy(false); } };
  const upd = (id: string, k: 'carriedAnnual' | 'entitlementAnnual' | 'entitlementCasual', v: string) => setRows((rs) => rs && rs.map((r) => (r.employeeId === id ? { ...r, [k]: Number(v) || 0 } : r)));
  const todo = rows?.filter((r) => !r.exists) ?? [];
  return (
    <div className="space-y-2 rounded-lg border border-slate-200 p-3">
      <h4 className="font-black text-slate-800">ترحيل الأرصدة للسنة الجديدة</h4>
      <div className="flex flex-wrap items-end gap-2 text-xs">
        <label>من سنة<input type="number" value={from} onChange={(e) => { setFrom(Number(e.target.value) || from); setRows(null); }} className="block w-24 rounded border px-2 py-1.5" dir="ltr" /></label>
        <button type="button" disabled={busy} onClick={() => void run(async () => setRows((await carryForwardPreview(from)).data.rows))} className="rounded bg-indigo-600 px-3 py-1.5 font-bold text-white">معاينة الترحيل</button>
        {msg && <span className="font-bold text-rose-600">{msg}</span>}
      </div>
      {rows && (
        <>
          <p className="text-xs text-slate-500">المرحَّل المقترح = المتبقي السنوي (لا يقل عن صفر)، والاستحقاق المقترح من قاعدة الاستحقاق النظامية. عدّل أي قيمة قبل الإنشاء؛ الدفعة تحتاج اعتماداً. من لديه رصيد في {from + 1} يُتخطى.</p>
          <div className="max-h-[35vh] overflow-auto rounded border">
            <table className="w-full text-xs">
              <thead className="sticky top-0 bg-slate-50"><tr><th className="p-2 text-right">الموظف</th><th className="p-2 text-right">متبقي {from}</th><th className="p-2 text-right">مرحَّل</th><th className="p-2 text-right">استحقاق سنوي</th><th className="p-2 text-right">عارضة</th><th className="p-2" /></tr></thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.employeeId} className="border-t">
                    <td className="p-2"><span className="font-mono text-slate-500">{r.code}</span> {r.name}</td>
                    <td className="p-2">{r.remainingPrev}</td>
                    {(['carriedAnnual', 'entitlementAnnual', 'entitlementCasual'] as const).map((k) => (
                      <td key={k} className="p-1"><input type="number" step="0.5" disabled={r.exists} value={r[k]} onChange={(e) => upd(r.employeeId, k, e.target.value)} className="w-20 rounded border px-1 py-0.5 disabled:bg-slate-100" dir="ltr" /></td>))}
                    <td className="p-2 text-slate-500">{r.exists ? 'له رصيد مسبق' : ''}</td>
                  </tr>))}
                {rows.length === 0 && <tr><td colSpan={6} className="p-3 text-center text-slate-400">لا أرصدة معتمدة في هذه السنة</td></tr>}
              </tbody>
            </table>
          </div>
          <button type="button" disabled={busy || todo.length === 0} onClick={() => void run(async () => {
            const overrides = Object.fromEntries(todo.map((r) => [r.employeeId, { carriedAnnual: r.carriedAnnual, entitlementAnnual: r.entitlementAnnual, entitlementCasual: r.entitlementCasual }]));
            const r = await carryForwardCommit(from, overrides); setMsg(`أُنشئت دفعة ترحيل لـ ${r.data.rows} موظف — بانتظار الاعتماد`); setRows(null); onDone();
          })} className="rounded bg-emerald-600 px-4 py-2 text-sm font-bold text-white disabled:opacity-50">إنشاء دفعة الترحيل ({todo.length})</button>
        </>
      )}
    </div>
  );
};
