import { useState } from 'react';
import { ExportExcelButton } from '../common/ExportExcelButton';
import { exportHtmlToExcel } from '../../lib/excelExport';
import { exportPrintHtmlToPdf, openDocumentPrintWindow } from '../../lib/printing/documentPrint';

/** معاينة المستند كما سيُطبع (نفس HTML الطباعة) مع طباعة وتصدير PDF. */
export const IntakeSlipPreviewModal = ({ html, title, onClose }: { html: string; title: string; onClose: () => void }) => {
  const [busy, setBusy] = useState(false); const [err, setErr] = useState('');
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" dir="rtl">
      <div className="flex h-[92vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl bg-white shadow-xl">
        <div className="flex flex-wrap items-center gap-2 border-b p-3">
          <h3 className="font-black">معاينة — {title}</h3>
          <span className="flex-1" />
          <button type="button" className="rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-bold text-white" onClick={() => { if (!openDocumentPrintWindow(html, title)) setErr('تعذّر فتح نافذة الطباعة (حاجب النوافذ)'); }}>طباعة</button>
          <button type="button" disabled={busy} className="rounded-lg bg-rose-700 px-3 py-1.5 text-xs font-bold text-white disabled:opacity-50"
            onClick={() => { setBusy(true); setErr(''); void exportPrintHtmlToPdf(html, title).catch((e) => setErr(e instanceof Error ? e.message : 'تعذّر تصدير PDF')).finally(() => setBusy(false)); }}>{busy ? 'جارٍ التصدير…' : 'تصدير PDF'}</button>
          <ExportExcelButton className="inline-flex items-center gap-1 rounded-lg border border-emerald-600 bg-white px-3 py-1.5 text-xs font-bold text-emerald-700" onExport={() => exportHtmlToExcel(html, title, title)} onError={setErr} />
          <button type="button" className="rounded-lg border px-3 py-1.5 text-xs" onClick={onClose}>إغلاق</button>
        </div>
        {err && <div role="alert" className="bg-rose-50 p-2 text-xs font-bold text-rose-700">{err}</div>}
        <iframe title={`معاينة ${title}`} srcDoc={html} className="w-full flex-1 bg-slate-100" sandbox="allow-same-origin" />
      </div>
    </div>
  );
};
