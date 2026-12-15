import { useMemo, useState } from 'react';
import { ExportExcelButton } from '../../components/common/ExportExcelButton';
import { exportHtmlToExcel } from '../../lib/excelExport';
import { Download, Printer, Settings2, X } from 'lucide-react';
import type { FabricRollDto } from '../../lib/api/fabricRollsApi';
import {
  buildRollsReportFileName,
  renderInventoryRollsReportHtml,
  ROLLS_REPORT_TITLES,
  type RollsReportFilters,
  type RollsReportKind,
  type RollsReportOrientation,
} from '../../lib/printing/renderInventoryRollsReport';
import { loadRollsReportSettings, saveRollsReportSettings, type RollsReportSettings } from '../../lib/printing/inventoryRollsReportSettings';
import { openDocumentPrintWindow } from '../../lib/printing/documentPrint';
import { downloadPrintPdf } from '../../lib/api/documentPdfApi';
import { BRAND } from '../../branding';

const KIND_LABEL: Record<RollsReportKind, string> = { detail: 'تفصيلي', summary: 'إجمالي' };
const ORIENT_LABEL: Record<RollsReportOrientation, string> = { portrait: 'عمودي', landscape: 'أفقي' };

/**
 * «طباعة وتصدير PDF» لكشف جرد الأتواب: تفتح المعاينة مباشرة بآخر إعدادات محفوظة (نوع الكشف + اتجاه الورقة)،
 * والمعاينة والطباعة وملف PDF كلها من نفس HTML المولَّد مرة واحدة (فتتطابق).
 */
export function RollsReportModal({ rolls, filters, onClose }: {
  rolls: FabricRollDto[];
  filters: Omit<RollsReportFilters, 'printedAt'>;
  onClose: () => void;
}) {
  const [settings, setSettings] = useState<RollsReportSettings>(() => loadRollsReportSettings());
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  // وقت الطباعة يُثبَّت عند فتح النافذة: المعاينة والطباعة وPDF بنفس التاريخ والوقت
  const [printedAt] = useState(() => new Date());

  const update = (patch: Partial<RollsReportSettings>) => setSettings((cur) => {
    const next = { ...cur, ...patch };
    saveRollsReportSettings(next);
    return next;
  });

  const html = useMemo(
    () => renderInventoryRollsReportHtml({ rolls, kind: settings.kind, orientation: settings.orientation, filters: { ...filters, printedAt }, brand: { name: BRAND.name, logoSrc: BRAND.logoInline, tagline: BRAND.taglineDocs } }),
    [rolls, settings.kind, settings.orientation, filters, printedAt],
  );

  const printNow = () => {
    setMsg('');
    if (!openDocumentPrintWindow(html, ROLLS_REPORT_TITLES[settings.kind])) setMsg('منع المتصفح نافذة الطباعة: اسمح بالنوافذ المنبثقة');
  };
  const downloadPdf = async () => {
    setBusy(true); setMsg('');
    try { await downloadPrintPdf(html, buildRollsReportFileName(settings.kind, printedAt)); setMsg('تم تجهيز ملف PDF'); }
    catch (e) { setMsg(e instanceof Error ? e.message : 'تعذر تنزيل PDF'); }
    finally { setBusy(false); }
  };

  const landscape = settings.orientation === 'landscape';
  const seg = (active: boolean) => `flex-1 px-3 py-1.5 text-xs font-bold ${active ? 'bg-slate-800 text-white' : 'bg-white text-slate-700'}`;

  return (
    <div className="fixed inset-0 z-[210] flex items-center justify-center bg-black/40 p-3" role="dialog" aria-modal="true" dir="rtl" onClick={onClose} data-testid="rolls-report-modal">
      <div className="flex max-h-[96vh] w-full max-w-6xl flex-col overflow-hidden rounded-2xl bg-white shadow-2xl" onClick={(e) => e.stopPropagation()}>
        <div className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-3">
          <div>
            <b className="text-lg">طباعة وتصدير PDF — كشف جرد الأتواب</b>
            <p className="text-xs text-slate-500" data-testid="rolls-report-summary">
              {rolls.length.toLocaleString('en')} توب (كامل النتائج المفلترة) · كشف {KIND_LABEL[settings.kind]} · ورق {ORIENT_LABEL[settings.orientation]}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" disabled={busy || rolls.length === 0} onClick={printNow} data-testid="rolls-report-print"
              className="inline-flex items-center gap-1.5 rounded-xl bg-slate-900 px-4 py-2 text-sm font-black text-white disabled:opacity-50"><Printer className="h-4 w-4" />طباعة مباشرة</button>
            <button type="button" disabled={busy || rolls.length === 0} onClick={() => void downloadPdf()} data-testid="rolls-report-pdf"
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-4 py-2 text-sm font-black text-slate-800 disabled:opacity-50"><Download className="h-4 w-4" />تنزيل PDF</button>
            <ExportExcelButton disabled={busy || rolls.length === 0} className="inline-flex items-center gap-1.5 rounded-xl border border-emerald-600 bg-white px-4 py-2 text-sm font-black text-emerald-700 disabled:opacity-50" onExport={() => exportHtmlToExcel(html, buildRollsReportFileName(settings.kind, printedAt), ROLLS_REPORT_TITLES[settings.kind])} onError={setMsg} />
            <button type="button" onClick={() => setEditing((v) => !v)} aria-expanded={editing} data-testid="rolls-report-edit"
              className={`inline-flex items-center gap-1.5 rounded-xl border px-4 py-2 text-sm font-black ${editing ? 'border-indigo-500 bg-indigo-50 text-indigo-800' : 'border-slate-300 bg-white text-slate-800'}`}><Settings2 className="h-4 w-4" />تعديل إعدادات الطباعة</button>
            <button type="button" onClick={onClose} className="rounded-lg border p-2" aria-label="إغلاق"><X className="h-4 w-4" /></button>
          </div>
        </div>

        {editing && (
          <div className="flex flex-wrap items-center gap-x-6 gap-y-2 border-b bg-slate-50 px-4 py-3 text-xs font-bold text-slate-700" data-testid="rolls-report-settings">
            <div className="flex items-center gap-2">نوع الكشف
              <div className="flex overflow-hidden rounded-lg border" role="group" aria-label="نوع الكشف">
                <button type="button" className={seg(settings.kind === 'detail')} onClick={() => update({ kind: 'detail' })} data-testid="kind-detail">تفصيلي (كل توب بسطر)</button>
                <button type="button" className={seg(settings.kind === 'summary')} onClick={() => update({ kind: 'summary' })} data-testid="kind-summary">إجمالي (حسب الخامة واللون)</button>
              </div></div>
            <div className="flex items-center gap-2">اتجاه الورقة A4
              <div className="flex overflow-hidden rounded-lg border" role="group" aria-label="اتجاه الورقة">
                <button type="button" className={seg(settings.orientation === 'portrait')} onClick={() => update({ orientation: 'portrait' })} data-testid="orient-portrait">عمودي</button>
                <button type="button" className={seg(settings.orientation === 'landscape')} onClick={() => update({ orientation: 'landscape' })} data-testid="orient-landscape">أفقي</button>
              </div></div>
            <span className="font-normal text-slate-500">تُحفظ تلقائياً وتُستعاد عند الضغط على الزر مجدداً.</span>
          </div>
        )}

        <div className="min-h-0 flex-1 overflow-auto bg-slate-200 p-3">
          <iframe title="معاينة كشف جرد الأتواب" srcDoc={html} sandbox="" data-testid="rolls-report-preview"
            className="mx-auto block border-0 bg-white shadow"
            style={{ width: `${landscape ? 297 : 210}mm`, maxWidth: '100%', height: '75vh' }} />
        </div>
        {msg && <p role="status" className="border-t bg-amber-50 px-4 py-2 text-sm font-bold text-amber-900">{msg}</p>}
      </div>
    </div>
  );
}
