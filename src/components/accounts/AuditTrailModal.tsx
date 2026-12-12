import { useEffect, useState } from 'react';
import { apiFetch } from '../../lib/api/client';

export interface AuditEntry {
  id: string; at: string; action: string; label: string; userId: string | null; userName: string | null; reason: string | null; summary: string;
  changes: Array<{ field: string; label: string; before: string; after: string }>;
}

/** سجل العمليات لأي مستند: من فعل ماذا ومتى، مع القيم السابقة والجديدة والسبب — بالعربية بالكامل. */
export function AuditTrailModal({ title, path, onClose }: { title: string; path: string; onClose: () => void }) {
  const [rows, setRows] = useState<AuditEntry[] | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    apiFetch<{ ok: boolean; data: AuditEntry[]; meta?: { note?: string } }>(path).then((r) => { setRows(r.data); setNote(r.meta?.note ?? null); }).catch((e) => setErr(e instanceof Error ? e.message : 'تعذّر تحميل السجل'));
  }, [path]);
  return (
    <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-[60] p-4" role="dialog" aria-modal="true" data-testid="audit-modal">
      <div className="bg-white rounded-xl w-full max-w-2xl max-h-[85vh] overflow-auto p-5 space-y-3 shadow-xl" dir="rtl">
        <div className="flex items-center justify-between"><h3 className="font-bold text-lg">سجل العمليات — {title}</h3><button type="button" onClick={onClose} className="px-2 py-1 bg-slate-100 rounded-lg">إغلاق</button></div>
        {err && <p className="text-rose-600 text-sm">{err}</p>}
        {note && <p className="text-xs text-amber-700">{note}</p>}
        {!rows && !err && <p className="text-slate-500 text-sm">جارٍ التحميل…</p>}
        {rows && rows.length === 0 && <p className="text-slate-500 text-sm">لا توجد عمليات مسجّلة.</p>}
        {rows?.map((a) => (
          <div key={a.id} className="border border-slate-200 rounded-lg p-3 text-sm space-y-1">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1"><b>{a.label}</b>
              <span className="text-slate-600">بواسطة: {a.userName ?? 'غير مسجّل'}</span>
              <span className="text-slate-500 text-xs" dir="ltr">{new Date(a.at).toLocaleString('ar-EG-u-nu-latn', { dateStyle: 'short', timeStyle: 'short' })}</span></div>
            {a.summary && <div className="text-xs text-slate-600">{a.summary}</div>}
            {a.reason && <div className="text-xs"><b>السبب:</b> {a.reason}</div>}
            {a.changes.length > 0 && (
              <table className="w-full text-xs mt-1"><thead><tr className="bg-slate-50"><th className="p-1 text-right">الحقل</th><th className="p-1 text-right">القيمة السابقة</th><th className="p-1 text-right">القيمة الجديدة</th></tr></thead>
                <tbody>{a.changes.map((c) => <tr key={c.field} className="border-t"><td className="p-1">{c.label}</td><td className="p-1 text-rose-700">{c.before}</td><td className="p-1 text-emerald-700">{c.after}</td></tr>)}</tbody></table>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
