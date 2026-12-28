import React, { useEffect, useState } from 'react';
import { Download, Loader2, Printer, X } from 'lucide-react';
import { fetchRegisterData, type RegisterScope } from '../../lib/api/customersApi';
import {
  REGISTER_COLUMNS, loadRegisterPrintSettings, registerNeedsFinance, sanitizeRegisterSettings, saveRegisterPrintSettings,
  type RegisterColumnId, type RegisterPrintSettings,
} from '../../lib/customers/customerRegisterPrint';
import { renderCustomersRegisterA4Html } from '../../lib/printing/renderCustomersRegisterA4';
import { exportPrintHtmlToPdf } from '../../lib/printing/documentPrint';
import { A4PreviewModal } from '../printing/A4PreviewModal';
import { useToast } from '../NonBlockingToast';
import { todayYmd } from '../../lib/businessDate';

export interface RegisterPrintFilters { search?: string; status?: string; salesRepId?: string; categoryIds?: string[]; debtor?: boolean }

/**
 * طباعة/تصدير سجل العملاء: النطاق (الكل / نتيجة التصفية / المحدّدون — لا الصفحة الظاهرة فقط)، الأعمدة، الاتجاه.
 * آخر إعدادات تُحفظ لكل مستخدم. الأرصدة مخفية افتراضياً ولا تظهر خياراتها لغير المخوَّل (والخادم يرفضها أيضاً).
 */
export const CustomerRegisterPrintModal: React.FC<{
  open: boolean;
  onClose: () => void;
  userId: string | null;
  canSeeFinance: boolean;
  allTotal: number;
  filteredTotal: number;
  selectedIds: string[];
  filters: RegisterPrintFilters;
  filterLabels: string[];
}> = ({ open, onClose, userId, canSeeFinance, allTotal, filteredTotal, selectedIds, filters, filterLabels }) => {
  const { showToast } = useToast();
  const [settings, setSettings] = useState<RegisterPrintSettings>(() => loadRegisterPrintSettings(userId, canSeeFinance));
  const [scope, setScope] = useState<RegisterScope>('filtered');
  const [busy, setBusy] = useState<'print' | 'export' | null>(null);
  const [preview, setPreview] = useState<{ html: string } | null>(null);

  useEffect(() => {
    if (!open) return;
    setSettings(loadRegisterPrintSettings(userId, canSeeFinance));
    setScope(selectedIds.length ? 'selected' : 'filtered');
  }, [open, userId, canSeeFinance, selectedIds.length]);
  if (!open && !preview) return null;

  const toggleCol = (id: RegisterColumnId) => setSettings((s) => ({
    ...s, columns: s.columns.includes(id) ? s.columns.filter((x) => x !== id) : REGISTER_COLUMNS.map((c) => c.id).filter((x) => x === id || s.columns.includes(x)),
  }));

  const scopeLabel = scope === 'all' ? 'كل العملاء' : scope === 'selected' ? 'العملاء المحدّدون يدوياً' : 'نتيجة التصفية الحالية';

  const run = async (kind: 'print' | 'export') => {
    const clean = sanitizeRegisterSettings(settings, canSeeFinance);
    if (!clean.columns.length) { showToast({ type: 'error', message: 'اختر عموداً واحداً على الأقل' }); return; }
    if (scope === 'selected' && !selectedIds.length) { showToast({ type: 'error', message: 'لم تحدّد أي عميل' }); return; }
    setBusy(kind);
    try {
      saveRegisterPrintSettings(userId, clean);
      const includeFinance = canSeeFinance && registerNeedsFinance(clean);
      const data = await fetchRegisterData(kind, {
        scope, includeFinance,
        ...(scope === 'filtered' ? { filters } : {}),
        ...(scope === 'selected' ? { ids: selectedIds } : {}),
      });
      const html = renderCustomersRegisterA4Html(data, clean, {
        scopeLabel,
        filterLabels: scope === 'filtered' ? filterLabels : [],
      });
      if (kind === 'print') { setPreview({ html }); return; }
      const stamp = todayYmd();
      const name = `سجل_العملاء_${stamp}`;
      if (window.fabricApp?.isElectron === true && typeof window.fabricApp.printToPdf === 'function') {
        const r = await window.fabricApp.printToPdf(html, { pageSize: 'A4', defaultFileName: name, landscape: clean.orientation === 'landscape' });
        showToast(r.ok ? { type: 'success', message: `تم حفظ PDF: ${r.filePath}` } : { type: 'error', message: r.error || 'تم إلغاء حفظ PDF' });
      } else {
        await exportPrintHtmlToPdf(html, name, { orientation: clean.orientation });
        showToast({ type: 'success', message: 'تم تصدير PDF بنجاح' });
      }
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذّر تجهيز السجل' });
    } finally { setBusy(null); }
  };

  const visibleCols = REGISTER_COLUMNS.filter((c) => !c.finance || canSeeFinance);
  return (
    <>
      {open && (
        <div className="fixed inset-0 z-[1200] flex items-center justify-center bg-slate-900/55 p-4" dir="rtl" data-testid="register-print-modal">
          <div className="w-full max-w-lg overflow-hidden rounded-2xl bg-white shadow-2xl">
            <div className="flex items-center justify-between border-b border-slate-200 px-5 py-3">
              <h3 className="text-base font-black text-slate-900">طباعة / تصدير سجل العملاء</h3>
              <button onClick={onClose} className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100"><X className="h-5 w-5" /></button>
            </div>
            <div className="space-y-4 p-5 text-sm">
              <div className="space-y-1.5">
                <p className="font-bold text-slate-700">ماذا يُطبع؟</p>
                <label className="flex items-center gap-2"><input type="radio" checked={scope === 'all'} onChange={() => setScope('all')} /> كل العملاء ({allTotal})</label>
                <label className="flex items-center gap-2"><input type="radio" checked={scope === 'filtered'} onChange={() => setScope('filtered')} /> نتيجة التصفية الحالية ({filteredTotal})</label>
                <label className="flex items-center gap-2"><input type="radio" checked={scope === 'selected'} disabled={!selectedIds.length} onChange={() => setScope('selected')} /> العملاء المحدّدون يدوياً ({selectedIds.length})</label>
              </div>
              <div className="space-y-1.5">
                <p className="font-bold text-slate-700">الأعمدة</p>
                <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
                  {visibleCols.map((c) => (
                    <label key={c.id} className={`flex items-center gap-1.5 rounded-lg border px-2 py-1 text-xs ${c.finance ? 'border-amber-200 bg-amber-50/50' : 'border-slate-200'}`}>
                      <input type="checkbox" checked={settings.columns.includes(c.id)} onChange={() => toggleCol(c.id)} data-testid={`col-${c.id}`} />
                      {c.label}
                    </label>
                  ))}
                </div>
                {canSeeFinance && <p className="text-[11px] text-amber-700">أعمدة الأرصدة (بخلفية صفراء) مخفية افتراضياً وتظهر لكل عملة على حدة.</p>}
              </div>
              <div className="flex items-center gap-4">
                <span className="font-bold text-slate-700">الاتجاه</span>
                <label className="flex items-center gap-1.5"><input type="radio" checked={settings.orientation === 'portrait'} onChange={() => setSettings((s) => ({ ...s, orientation: 'portrait' }))} /> طولي</label>
                <label className="flex items-center gap-1.5"><input type="radio" checked={settings.orientation === 'landscape'} onChange={() => setSettings((s) => ({ ...s, orientation: 'landscape' }))} /> عرضي</label>
              </div>
              <div className="flex justify-end gap-2 border-t border-slate-100 pt-3">
                <button onClick={() => void run('export')} disabled={busy !== null} data-testid="register-export-pdf"
                  className="inline-flex items-center gap-2 rounded-lg border border-slate-300 px-4 py-2 font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-50">
                  {busy === 'export' ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />} تصدير PDF
                </button>
                <button onClick={() => void run('print')} disabled={busy !== null} data-testid="register-print"
                  className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-4 py-2 font-bold text-white hover:bg-indigo-700 disabled:opacity-50">
                  {busy === 'print' ? <Loader2 className="h-4 w-4 animate-spin" /> : <Printer className="h-4 w-4" />} معاينة وطباعة
                </button>
              </div>
              <p className="text-[11px] text-slate-500">تُحفظ آخر إعداداتك (الأعمدة والاتجاه) لحسابك وتُستعاد في المرة القادمة.</p>
            </div>
          </div>
        </div>
      )}
      <A4PreviewModal
        open={Boolean(preview)}
        title="سجل العملاء"
        html={preview?.html ?? ''}
        pageSize="A4"
        orientation={settings.orientation}
        defaultFileName={`سجل_العملاء_${todayYmd()}.pdf`}
        onClose={() => setPreview(null)}
        onPrinted={() => setPreview(null)}
        onExported={() => setPreview(null)}
      />
    </>
  );
};
