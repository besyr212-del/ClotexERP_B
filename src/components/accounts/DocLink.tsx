import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { fetchEntrySource, type EntrySource } from '../../lib/api/accountingReportsApi';
import { fmtMoney } from '../../lib/accountsExport';

/** مسار المستند نفسه (لا الشاشة العامة) لأنواع المصادر التي لها شاشة تفتح مستنداً بعينه. */
export function sourceDocPath(sourceType: string, sourceId: string | null | undefined): string | null {
  if (!sourceId) return null;
  switch (sourceType) {
    case 'VOUCHER': case 'VOUCHER_REVERSAL': return `/bonds/records/${sourceId}`;
    case 'SALES_INVOICE': case 'SALES_INVOICE_REVERSAL': return `/invoices/sales/${sourceId}/edit`;
    case 'PURCHASE_INVOICE': case 'PURCHASE_INVOICE_REVERSAL': return `/invoices/purchases/${sourceId}/edit`;
    case 'EXTERNAL_JOB_FEE': case 'EXTERNAL_JOB_FEE_REVERSAL': return `/purchases/external-jobs/${sourceId}`;
    default: return null;
  }
}

/** نافذة عرض مصدر القيد: ملخص المستند الأصلي + سطور القيد + زر فتح الشاشة المرتبطة إن وجدت. */
export function EntrySourceModal({ entryId, onClose }: { entryId: string; onClose: () => void }) {
  const [data, setData] = useState<EntrySource | null>(null);
  const [err, setErr] = useState('');
  const nav = useNavigate();
  useEffect(() => { fetchEntrySource(entryId).then(setData).catch((e) => setErr(e instanceof Error ? e.message : 'تعذر التحميل')); }, [entryId]);
  const s = data?.summary;
  return (
    <div className="fixed inset-0 bg-black/40 z-[70] flex items-center justify-center p-3" dir="rtl" data-testid="entry-source-modal">
      <div className="bg-white rounded-xl max-w-2xl w-full max-h-[90vh] overflow-auto p-4 space-y-3">
        <div className="flex items-center justify-between"><h3 className="font-bold">مصدر القيد</h3><button type="button" onClick={onClose} className="px-2 py-1 border rounded-lg text-sm">إغلاق</button></div>
        {err && <p className="text-rose-700 text-sm">{err}</p>}
        {!data && !err && <p className="text-slate-500 text-sm">جارٍ التحميل…</p>}
        {data && (<>
          <div className="text-sm grid grid-cols-2 gap-1 bg-slate-50 border rounded-lg p-2">
            <div>رقم القيد: <b>{data.entry.entryNo}</b></div><div>التاريخ: {data.entry.date}</div>
            <div>المصدر: {data.entry.sourceType}</div><div>المُنشئ: {data.entry.createdBy ?? '—'}</div>
            <div className="col-span-2">البيان: {data.entry.description}</div>
          </div>
          {s && (
            <div className="text-sm grid grid-cols-2 gap-1 border rounded-lg p-2" data-testid="entry-source-summary">
              <div>رقم المستند: <b>{s.docNo ?? '—'}</b></div><div>التاريخ: {s.date ?? '—'}</div>
              <div>المبلغ: <b dir="ltr">{s.amount == null ? '—' : `${fmtMoney(s.amount)} ${s.currency ?? ''}`}</b></div><div>الحالة: {s.status ?? '—'}</div>
              {s.party && <div className="col-span-2">الطرف: {s.party}</div>}
              {s.description && <div className="col-span-2">{s.description}</div>}
            </div>
          )}
          <table className="w-full text-xs"><thead><tr className="bg-slate-100"><th className="p-1.5 text-right">الحساب</th><th className="p-1.5 text-right">مدين</th><th className="p-1.5 text-right">دائن</th><th className="p-1.5 text-right">العملة</th></tr></thead>
            <tbody>{data.lines.map((l, i) => (<tr key={i} className="border-t"><td className="p-1.5">{l.code} — {l.name}</td><td className="p-1.5" dir="ltr">{l.debit ? fmtMoney(l.debit) : ''}</td><td className="p-1.5" dir="ltr">{l.credit ? fmtMoney(l.credit) : ''}</td><td className="p-1.5">{l.currency}</td></tr>))}</tbody></table>
          {s?.openPath && <button type="button" onClick={() => nav(s.openPath!)} className="px-3 py-1.5 bg-indigo-600 text-white rounded-lg text-sm" data-testid="entry-source-open">فتح الشاشة المرتبطة</button>}
        </>)}
      </div>
    </div>
  );
}

/** رقم المستند: رابط مباشر للمستند نفسه إن أمكن، وإلا يفتح نافذة مصدر القيد (ملخص المستند + القيد). */
export function DocLink({ sourceType, sourceId, entryId, label }: { sourceType: string; sourceId?: string | null; entryId?: string | null; label: string }) {
  const [open, setOpen] = useState(false);
  const to = sourceDocPath(sourceType, sourceId);
  if (to) return <Link to={to} className="text-indigo-700 underline" data-testid="doc-link" title="فتح المستند الأصلي">{label}</Link>;
  if (!entryId) return <>{label}</>;
  return (<>
    <button type="button" onClick={() => setOpen(true)} className="text-indigo-700 underline" data-testid="doc-link-entry" title="عرض مصدر القيد">{label}</button>
    {open && <EntrySourceModal entryId={entryId} onClose={() => setOpen(false)} />}
  </>);
}
