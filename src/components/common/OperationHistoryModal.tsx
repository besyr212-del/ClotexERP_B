import { useEffect, useState } from 'react';

export interface OperationHistoryEntry {
  id: string; at: string; label: string; userName: string | null; reason: string | null; summary: string;
  changes: Array<{ label: string; before: string; after: string }>;
}

/** سجل عمليات مستند: مرتّب زمنياً، للقراءة فقط، بقيم سابقة/جديدة مفهومة (لا JSON). قابل لإعادة الاستخدام لأي مستند. */
export function OperationHistoryModal({ title, load, onClose }: { title: string; load: () => Promise<OperationHistoryEntry[]>; onClose: () => void }) {
  const [rows, setRows] = useState<OperationHistoryEntry[] | null>(null);
  const [err, setErr] = useState('');
  useEffect(() => { void load().then(setRows).catch((e) => setErr(e instanceof Error ? e.message : 'تعذّر تحميل السجل')); // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const fmt = (iso: string) => new Date(iso).toLocaleString('ar-EG-u-nu-latn', { dateStyle: 'short', timeStyle: 'short' });
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" dir="rtl">
      <div className="max-h-[90vh] w-full max-w-2xl space-y-3 overflow-auto rounded-2xl bg-white p-5 shadow-xl">
        <h3 className="text-lg font-black">{title}</h3>
        {err && <div role="alert" className="rounded-lg bg-rose-50 p-2 text-sm font-bold text-rose-700">{err}</div>}
        {!rows && !err && <div className="text-sm text-slate-500">جارٍ التحميل…</div>}
        <ol className="space-y-3">
          {rows?.map((h) => (
            <li key={h.id} className="rounded-lg border border-slate-200 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
                <span className="font-black text-slate-900">{h.label}</span>
                <span className="text-xs text-slate-500">{fmt(h.at)} — {h.userName ?? 'النظام'}</span>
              </div>
              {h.summary ? <div className="mt-1 text-xs text-slate-600">{h.summary}</div> : null}
              {h.reason ? <div className="mt-1 text-xs font-bold text-amber-800">السبب: {h.reason}</div> : null}
              {h.changes.length ? (
                <table className="mt-2 w-full text-xs">
                  <thead><tr className="text-right text-slate-500"><th>الحقل</th><th>القيمة السابقة</th><th>القيمة الجديدة</th></tr></thead>
                  <tbody>{h.changes.map((c, i) => <tr key={i} className="border-t"><td className="py-1 font-bold">{c.label}</td><td>{c.before}</td><td>{c.after}</td></tr>)}</tbody>
                </table>
              ) : null}
            </li>
          ))}
        </ol>
        <button type="button" className="rounded-lg border px-4 py-2 text-sm" onClick={onClose}>إغلاق</button>
      </div>
    </div>
  );
}
