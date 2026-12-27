import { useDateSort, sortByDate } from '../../lib/useDateSort';
import { DateSortToggle } from '../../components/common/DateSortToggle';
import { Link, useSearchParams } from 'react-router-dom';
import { DateInput } from '../../components/common/DateInput';
import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Ban, CheckCircle2, Eye, FileCheck2, Loader2, Pencil, Printer, Tag } from 'lucide-react';
import { OperationHistoryModal } from '../../components/common/OperationHistoryModal';
import { IntakeSlipEditModal } from '../../components/inventory/IntakeSlipEditModal';
import { SlipStickersModal } from '../../components/inventory/SlipStickersModal';
import { IntakeSlipPreviewModal } from '../../components/inventory/IntakeSlipPreviewModal';
import {
  createPurchaseInvoiceFromDispatchSlip,
  getIntakeDispatchSlip,
  listIntakeDispatchSlips,
  updateIntakeDispatchSlipLinePrices,
  voidIntakeDispatchSlip,
  type ApiIntakeDispatchSlip,
  type SuggestedSlipPrice,
  type SlipLastPrice,
  type ApiIntakeDispatchSlipLine,
} from '../../lib/api/intakeDispatchSlipsApi';
import { getIntakeSlipHistory } from '../../lib/api/intakeDispatchSlipsApi';
import { ApiRequestError } from '../../lib/api/client';
import { useToast } from '../../components/NonBlockingToast';
import { renderIntakeDispatchSlipA4Html } from '../../lib/printing/renderIntakeDispatchSlipA4';
import { openDocumentPrintWindow } from '../../lib/printing/documentPrint';
import i18n from '../../i18n/config';

const SLIP_TYPE_LABEL: Record<ApiIntakeDispatchSlip['slip_type'], string> = {
  PURCHASE: 'شراء',
  STOCK: 'إدخال مخزون',
  EXTERNAL: 'استلام مصنعية خارجية',
  ITEM_CREATION: 'إنشاء مادة جديدة',
  RETURN: 'مرتجع',
};
const canEditSlip = (slip: ApiIntakeDispatchSlip) => slip.slip_type !== 'RETURN' && slip.operation_status !== 'VOID';
type SlipTypeFilter = '' | ApiIntakeDispatchSlip['slip_type'];

export const IntakeDispatchSlips: React.FC = () => {
  const { t } = useTranslation('intakeOperations');
  const { t: tJob } = useTranslation('externalJobs');
  const { showToast } = useToast();
  const [rows, setRows] = useState<ApiIntakeDispatchSlip[]>([]);
  const [loading, setLoading] = useState(true);
  const [openSlipId, setOpenSlipId] = useState<string | null>(null);
  const [lines, setLines] = useState<ApiIntakeDispatchSlipLine[]>([]);
  const [prices, setPrices] = useState<Record<string, string>>({});
  const [lastPrices, setLastPrices] = useState<SlipLastPrice[]>([]);
  // تسعير بالخامة (أساسي) وباللون (اختياري) بدل سعر لكل توب؛ يُحوَّل عند الحفظ إلى سعر لكل سطر.
  const [itemPrice, setItemPrice] = useState<Record<string, string>>({});
  const [colorPrice, setColorPrice] = useState<Record<string, string>>({});
  /** أساس السعر لكل خامة: للمتر أو للكيلو (الخامة المُدخلة بالوزن تُسعَّر بالكيلو). */
  const [basis, setBasis] = useState<Record<string, 'METER' | 'KG'>>({});
  const [colorOpen, setColorOpen] = useState<Record<string, boolean>>({});
  const [qtyOverride, setQtyOverride] = useState<Record<string, string>>({}); // كمية التسعير اليدوية لكل سطر
  const [qtyOpen, setQtyOpen] = useState<Record<string, boolean>>({});
  /** كمية التسعير الإجمالية للخامة بالإدخال اليدوي (متر أو كغ حسب أساس السعر) — توزَّع على الأتواب بنسبة الفعلي */
  const [totalOverride, setTotalOverride] = useState<Record<string, string>>({});
  const [suggested, setSuggested] = useState<SuggestedSlipPrice[]>([]);
  const [detailLoading, setDetailLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [printingId, setPrintingId] = useState<string | null>(null);
  const [editSlip, setEditSlip] = useState<ApiIntakeDispatchSlip | null>(null);
  /** آخر إرسالية عُدّلت من داخل مهمة مصنعية: يظهر معها زر الرجوع إلى المهمة. */
  const [savedFromJob, setSavedFromJob] = useState('');
  const [stickerSlip, setStickerSlip] = useState<ApiIntakeDispatchSlip | null>(null);
  const [historySlip, setHistorySlip] = useState<ApiIntakeDispatchSlip | null>(null);
  const [preview, setPreview] = useState<{ html: string; title: string } | null>(null);
  const [voidingId, setVoidingId] = useState<string | null>(null);
  const [postingId, setPostingId] = useState<string | null>(null);
  const [typeFilter, setTypeFilter] = useState<SlipTypeFilter>('');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [statusFilter, setStatusFilter] = useState<'ALL' | 'ACTIVE' | 'VOID'>('ALL');
  const [search, setSearch] = useState('');
  const [urlParams, setUrlParams] = useSearchParams();
  const printOnLoad = urlParams.get('print');
  const focusSlipId = urlParams.get('slip');
  const jobId = urlParams.get('job');
  // رابط إشعار «طلب إذن تعديل إرسالية»: يعرض الإرسالية المعنية
  useEffect(() => {
    if (!focusSlipId || !rows.length) return;
    const r = rows.find((x) => x.id === focusSlipId);
    if (!r) return;
    setSearch(r.slip_no);
    // رابط «تعديل الإرسالية» من داخل مهمة المصنعية: تُفتح نافذة التعديل مرة واحدة
    if (urlParams.get('edit') === '1') {
      if (canEditSlip(r)) setEditSlip(r);
      setUrlParams((prev) => { const next = new URLSearchParams(prev); next.delete('edit'); return next; }, { replace: true });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusSlipId, rows.length]);

  const [dateSort, setDateSort] = useDateSort('intake-dispatch-slips');
  const filteredRows = rows.filter((r) => {
    if (typeFilter && r.slip_type !== typeFilter) return false;
    const day = (r.movement_date ?? r.created_at).slice(0, 10);
    if (dateFrom && day < dateFrom) return false;
    if (dateTo && day > dateTo) return false;
    const isVoid = r.operation_status === 'VOID';
    if (statusFilter === 'VOID' && !isVoid) return false;
    if (statusFilter === 'ACTIVE' && isVoid) return false;
    const q = search.trim().toLowerCase();
    if (q && ![r.slip_no, r.order_no, r.supplier_name ?? '', r.warehouse_name, SLIP_TYPE_LABEL[r.slip_type]].some((v) => String(v).toLowerCase().includes(q))) return false;
    return true;
  });
  // الترتيب على كامل النتائج المفلترة بتاريخ الحركة الفعلي (وليس تاريخ الإنشاء)
  const visibleRows = sortByDate(filteredRows, dateSort, (r) => (r.movement_date ?? r.created_at)?.slice(0, 10), (r) => r.created_at);

  const load = async () => {
    setLoading(true);
    try {
      setRows(await listIntakeDispatchSlips());
    } catch (e) {
      showToast({ type: 'error', message: e instanceof ApiRequestError ? e.message : t('loadFailed') });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // الوصول بعد «إنشاء مادة جديدة»: تُفتح الإرسالية للطباعة مباشرة.
  useEffect(() => {
    if (printOnLoad) void handlePrint(printOnLoad);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [printOnLoad]);

  const openPricing = async (slipId: string) => {
    setOpenSlipId(slipId);
    setDetailLoading(true);
    try {
      const { lines: ls, suggestedPrices, lastPrices: lastPricesRes } = await getIntakeDispatchSlip(slipId);
      setLines(ls);
      setSuggested(suggestedPrices ?? []);
      setLastPrices(lastPricesRes ?? []);
      setQtyOverride(Object.fromEntries(ls.filter((l) => l.billable_qty != null).map((l) => [l.id, String(Number(l.billable_qty))])));
      setQtyOpen({}); setTotalOverride({});
      setPrices(Object.fromEntries(ls.map((l) => [l.id, l.unit_price ?? ''])));
      // قيمة موحّدة موجودة مسبقاً لكل خامة تُعرض كسعر الخامة
      const seed: Record<string, string> = {};
      for (const g of new Set(ls.map((l) => l.item_name))) {
        const vals = new Set(ls.filter((l) => l.item_name === g).map((l) => l.unit_price ?? ''));
        if (vals.size === 1) seed[g] = [...vals][0];
      }
      setItemPrice(seed); setColorPrice({}); setColorOpen({});
      setBasis(Object.fromEntries([...new Set(ls.map((l) => l.item_name))].map((g) => [g, ls.filter((l) => l.item_name === g).every((l) => (l.unit_price != null ? l.price_basis === 'KG' : l.entry_basis === 'WEIGHT')) ? 'KG' : 'METER'])));
    } catch (e) {
      showToast({ type: 'error', message: e instanceof ApiRequestError ? e.message : t('loadFailed') });
      setOpenSlipId(null);
    } finally {
      setDetailLoading(false);
    }
  };

  const savePrices = async () => {
    if (!openSlipId) return;
    const effective = (l: ApiIntakeDispatchSlipLine) => {
      const c = colorPrice[`${l.item_name}|${l.color_name_ar ?? ''}`];
      if (c !== undefined && c !== '') return c; // سعر اللون يتقدّم على سعر الخامة
      const i = itemPrice[l.item_name];
      if (i !== undefined && i !== '') return i;
      return prices[l.id] ?? '';
    };
    const actualFor = (l: ApiIntakeDispatchSlipLine) => ((basis[l.item_name] ?? 'METER') === 'KG' ? Number(l.weight_kg) || 0 : l.entry_basis === 'WEIGHT' ? 0 : Number(l.length_m) || 0);
    // إجمالي يدوي لخامة ما يوزَّع على أتوابها بنسبة الفعلي (والباقي على آخر توب) ليطابق الإجمالي المكتوب تماماً
    const distributed: Record<string, number> = {};
    for (const g of new Set(lines.map((l) => l.item_name))) {
      const tv = totalOverride[g];
      const gl = lines.filter((l) => l.item_name === g);
      if (tv === undefined || tv === '' || !(Number(tv) >= 0) || gl.some((l) => qtyOverride[l.id] !== undefined && qtyOverride[l.id] !== '')) continue;
      const total = Math.round(Number(tv) * 1000) / 1000;
      const sumActual = gl.reduce((a, l) => a + actualFor(l), 0);
      let used = 0;
      gl.forEach((l, i) => {
        const v = i === gl.length - 1 ? Math.round((total - used) * 1000) / 1000 : Math.round(total * (sumActual > 0 ? actualFor(l) / sumActual : 1 / gl.length) * 1000) / 1000;
        used += v; distributed[l.id] = v;
      });
    }
    const payload = lines
      .filter((l) => effective(l) !== '')
      .map((l) => ({ lineId: l.id, unitPrice: Number(effective(l)) || 0, basis: basis[l.item_name] ?? 'METER',
        billableQty: qtyOverride[l.id] !== undefined && qtyOverride[l.id] !== '' && Number(qtyOverride[l.id]) >= 0 ? Number(qtyOverride[l.id]) : (distributed[l.id] ?? null) }));
    if (payload.length === 0) {
      showToast({ type: 'warning', message: t('enterAtLeastOnePrice') });
      return;
    }
    setSaving(true);
    try {
      await updateIntakeDispatchSlipLinePrices(openSlipId, payload);
      showToast({ type: 'success', message: t('pricesSaved') });
      setOpenSlipId(null);
      await load();
    } catch (e) {
      showToast({ type: 'error', message: e instanceof ApiRequestError ? e.message : t('saveFailed') });
    } finally {
      setSaving(false);
    }
  };

  const handlePreview = async (slipId: string) => {
    setPrintingId(slipId);
    try {
      const { slip, lines: ls } = await getIntakeDispatchSlip(slipId);
      const lang: 'ar' | 'tr' = i18n.language === 'tr' ? 'tr' : 'ar';
      setPreview({ html: renderIntakeDispatchSlipA4Html({ slip, lines: ls, lang }), title: slip.slip_no });
    } catch (e) {
      showToast({ type: 'error', message: e instanceof ApiRequestError ? e.message : t('loadFailed') });
    } finally {
      setPrintingId(null);
    }
  };

  const handlePrint = async (slipId: string) => {
    setPrintingId(slipId);
    try {
      const { slip, lines: ls } = await getIntakeDispatchSlip(slipId);
      const lang: 'ar' | 'tr' = i18n.language === 'tr' ? 'tr' : 'ar';
      const html = renderIntakeDispatchSlipA4Html({ slip, lines: ls, lang });
      const ok = openDocumentPrintWindow(html, slip.slip_no);
      if (!ok) showToast({ type: 'error', message: t('print.popupBlocked') });
    } catch (e) {
      showToast({ type: 'error', message: e instanceof ApiRequestError ? e.message : t('loadFailed') });
    } finally {
      setPrintingId(null);
    }
  };

  const handleVoid = async (row: ApiIntakeDispatchSlip) => {
    if (!window.confirm(t('void.confirm', { slipNo: row.slip_no }))) return;
    setVoidingId(row.id);
    try {
      await voidIntakeDispatchSlip(row.id);
      showToast({ type: 'success', message: t('void.success') });
      await load();
    } catch (e) {
      showToast({ type: 'error', message: e instanceof ApiRequestError ? e.message : t('void.failed') });
    } finally {
      setVoidingId(null);
    }
  };

  const handlePostPurchaseInvoice = async (row: ApiIntakeDispatchSlip) => {
    if (!window.confirm(t('postInvoice.confirm', { slipNo: row.slip_no }))) return;
    setPostingId(row.id);
    try {
      const invoice = await createPurchaseInvoiceFromDispatchSlip(row.id);
      showToast({ type: 'success', message: t('postInvoice.success', { invoiceNo: invoice.invoiceNo }) });
      await load();
    } catch (e) {
      showToast({ type: 'error', message: e instanceof ApiRequestError ? e.message : t('postInvoice.failed') });
    } finally {
      setPostingId(null);
    }
  };

  return (
    <div className="p-4 space-y-4" dir="rtl">
      <div>
        <h2 className="text-lg font-black text-slate-900">{t('dispatchSlipsTitle')}</h2>
        <p className="text-sm text-slate-500">{t('dispatchSlipsSubtitle')}</p>
      </div>

      {savedFromJob && jobId && (
        <div role="status" data-testid="slip-saved-from-job" className="flex flex-wrap items-center gap-3 rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-sm font-bold text-emerald-800">
          <CheckCircle2 className="h-5 w-5 shrink-0" />
          <span className="min-w-0 flex-1">{tJob('lifecycle.slipSaved', { no: savedFromJob })}</span>
          <Link data-testid="slip-back-to-job" to={`/purchases/external-jobs/${jobId}`} className="inline-flex min-h-11 items-center rounded-lg bg-[#54349A] px-4 text-white hover:bg-[#462A84]">{tJob('lifecycle.backToJob')}</Link>
        </div>
      )}

      <div className="flex flex-wrap items-end gap-3 rounded-xl border border-slate-200 bg-white p-3">
        <label className="text-xs font-bold text-slate-600">نوع الحركة
          <select value={typeFilter} onChange={(e) => setTypeFilter(e.target.value as SlipTypeFilter)} className="mt-1 block rounded-lg border border-slate-200 px-3 py-2 text-sm">
            <option value="">كل الحركات</option>
            {(Object.keys(SLIP_TYPE_LABEL) as ApiIntakeDispatchSlip['slip_type'][]).map((k) => <option key={k} value={k}>{SLIP_TYPE_LABEL[k]}</option>)}
          </select>
        </label>
        <label className="text-xs font-bold text-slate-600">من تاريخ
          <DateInput value={dateFrom} onChange={(e) => setDateFrom(e.target.value)} className="mt-1 block w-36 rounded-lg border border-slate-200 px-3 py-2 text-sm" />
        </label>
        <label className="text-xs font-bold text-slate-600">إلى تاريخ
          <DateInput value={dateTo} onChange={(e) => setDateTo(e.target.value)} className="mt-1 block w-36 rounded-lg border border-slate-200 px-3 py-2 text-sm" />
        </label>
        <label className="text-xs font-bold text-slate-600">الحالة
          <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value as 'ALL' | 'ACTIVE' | 'VOID')} className="mt-1 block rounded-lg border border-slate-200 px-3 py-2 text-sm">
            <option value="ALL">الكل</option>
            <option value="ACTIVE">سارية</option>
            <option value="VOID">ملغاة</option>
          </select>
        </label>
        <label className="min-w-[220px] flex-1 text-xs font-bold text-slate-600">بحث
          <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="رقم الإرسالية، الأمر/المهمة، المورد، المستودع…" className="mt-1 block w-full rounded-lg border border-slate-200 px-3 py-2 text-sm" />
        </label>
        <DateSortToggle value={dateSort} onChange={setDateSort} />
        <span className="pb-2 text-xs text-slate-500">{visibleRows.length} من {rows.length}</span>
      </div>

      <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
        <table className="w-full text-sm">
          <thead className="bg-slate-50 text-slate-600">
            <tr>
              <th className="p-3 text-right font-bold">{t('colSlipNo')}</th>
              <th className="p-3 text-right font-bold">{t('colOrderNo')}</th>
              <th className="p-3 text-right font-bold">{t('colSlipType')}</th>
              <th className="p-3 text-right font-bold">{t('colSupplier')}</th>
              <th className="p-3 text-right font-bold">التاريخ</th>
              <th className="p-3 text-right font-bold">{t('colWarehouse')}</th>
              <th className="p-3 text-right font-bold">{t('colPricing')}</th>
              <th className="p-3 text-right font-bold">{t('colStatus')}</th>
              <th className="p-3 text-right font-bold w-56">{t('colActions')}</th>
            </tr>
          </thead>
          <tbody>
            {loading && (
              <tr><td colSpan={9} className="p-6 text-center text-slate-500"><Loader2 className="w-5 h-5 animate-spin inline ml-2" />{t('loading')}</td></tr>
            )}
            {!loading && visibleRows.length === 0 && (
              <tr><td colSpan={9} className="p-6 text-center text-slate-500">{t('noSlipsYet')}</td></tr>
            )}
            {visibleRows.map((row) => {
              const isVoid = row.operation_status === 'VOID';
              const isPosted = Boolean(row.purchase_invoice_id);
              const fullyPriced = row.line_count > 0 && row.priced_line_count === row.line_count;
              return (
              <tr key={row.id} className={`border-t border-slate-100 hover:bg-slate-50/70 ${isVoid ? 'opacity-60' : ''}`}>
                <td className="p-3 font-mono font-bold text-indigo-700" dir="ltr">{row.slip_no}</td>
                <td className="p-3 font-mono text-slate-600" dir="ltr">{row.order_no}</td>
                <td className="p-3">{SLIP_TYPE_LABEL[row.slip_type]}</td>
                <td className="p-3 text-slate-700">{row.supplier_name ?? '—'}</td>
                <td className="p-3 text-xs text-slate-500" dir="ltr">{(row.movement_date ?? row.created_at).slice(0, 10).split('-').reverse().join('/')}</td>
                <td className="p-3 text-slate-700">{row.warehouse_name}</td>
                <td className="p-3 text-slate-600">
                  {row.priced_line_count}/{row.line_count}
                  {isPosted && (
                    <div className="mt-0.5 font-mono text-[11px] font-bold text-emerald-700" dir="ltr">
                      {row.purchase_invoice_no}
                    </div>
                  )}
                </td>
                <td className="p-3">
                  {isPosted ? (
                    <span className="inline-flex items-center rounded-full bg-indigo-100 px-2.5 py-1 text-xs font-bold text-indigo-700">
                      {t('postInvoice.statusBadge')}
                    </span>
                  ) : isVoid ? (
                    <span className="inline-flex items-center rounded-full bg-rose-100 px-2.5 py-1 text-xs font-bold text-rose-700">
                      {t('void.statusBadge')}
                    </span>
                  ) : (
                    <span className="inline-flex items-center rounded-full bg-emerald-100 px-2.5 py-1 text-xs font-bold text-emerald-700">
                      {t('void.statusActive')}
                    </span>
                  )}
                </td>
                <td className="p-3">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => setStickerSlip(row)}
                      className="inline-flex items-center gap-1 rounded-lg border border-indigo-200 bg-indigo-50 px-2.5 py-1.5 text-xs font-bold text-indigo-800 hover:bg-indigo-100"
                    >
                      <Printer className="w-3.5 h-3.5" />
                      طباعة الستيكرات
                    </button>
                    {row.slip_type !== 'RETURN' && <button
                      type="button"
                      disabled={isVoid || isPosted}
                      onClick={() => void openPricing(row.id)}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-bold text-slate-700 hover:bg-white disabled:opacity-40"
                    >
                      <Tag className="w-3.5 h-3.5" />
                      {t('priceButton')}
                    </button>}
                    <button
                      type="button"
                      disabled={printingId === row.id}
                      onClick={() => void handlePreview(row.id)}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-bold text-slate-700 hover:bg-white disabled:opacity-50"
                    >
                      <Eye className="w-3.5 h-3.5" />
                      معاينة / PDF
                    </button>
                    {row.slip_type !== 'RETURN' && <button
                      type="button"
                      onClick={() => setHistorySlip(row)}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-bold text-slate-700 hover:bg-white"
                    >
                      السجل
                    </button>}
                    {canEditSlip(row) && (
                      <button
                        type="button"
                        onClick={() => setEditSlip(row)}
                        className="inline-flex items-center gap-1 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-xs font-bold text-amber-800 hover:bg-amber-100"
                      >
                        <Pencil className="w-3.5 h-3.5" />
                        {isPosted ? 'تعديل بعد الترحيل' : 'تعديل'}
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={printingId === row.id}
                      onClick={() => void handlePrint(row.id)}
                      className="inline-flex items-center gap-1 rounded-lg bg-slate-900 px-2.5 py-1.5 text-xs font-bold text-white hover:bg-black disabled:opacity-50"
                    >
                      {printingId === row.id ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Printer className="w-3.5 h-3.5" />}
                      {t('print.button')}
                    </button>
                    {row.slip_type === 'PURCHASE' && !isVoid && !isPosted && (
                      <button
                        type="button"
                        disabled={!fullyPriced || postingId === row.id}
                        title={!fullyPriced ? t('postInvoice.needsPricingFirst') : undefined}
                        onClick={() => void handlePostPurchaseInvoice(row)}
                        className="inline-flex items-center gap-1 rounded-lg border border-indigo-200 bg-indigo-50 px-2.5 py-1.5 text-xs font-bold text-indigo-700 hover:bg-indigo-100 disabled:opacity-40"
                      >
                        {postingId === row.id ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <FileCheck2 className="w-3.5 h-3.5" />}
                        {t('postInvoice.button')}
                      </button>
                    )}
                    {row.slip_type !== 'RETURN' && !isVoid && !isPosted && (
                      <button
                        type="button"
                        disabled={voidingId === row.id}
                        onClick={() => void handleVoid(row)}
                        className="inline-flex items-center gap-1 rounded-lg border border-rose-200 px-2.5 py-1.5 text-xs font-bold text-rose-700 hover:bg-rose-50 disabled:opacity-50"
                      >
                        {voidingId === row.id ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Ban className="w-3.5 h-3.5" />}
                        {t('void.button')}
                      </button>
                    )}
                  </div>
                </td>
              </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {openSlipId && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" dir="rtl">
          <div className="bg-white rounded-2xl shadow-xl max-w-2xl w-full border border-slate-200 overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-200 bg-indigo-50">
              <h4 className="font-bold text-slate-900">{t('pricingModalTitle')}</h4>
            </div>
            <div className="p-5 max-h-[60vh] overflow-auto">
              {detailLoading ? (
                <div className="text-center text-slate-500 py-6"><Loader2 className="w-5 h-5 animate-spin inline ml-2" />{t('loading')}</div>
              ) : (
                <div className="space-y-3">
                  <p className="text-xs text-slate-500">سعر واحد لكل خامة، وتسعير حسب اللون اختياري عند اختلاف الألوان. سعر الخدمة هو قيمة تحضير/مصنعية المتر (أو الكيلو) وليس قيمة القماش.</p>
                  {suggested.length > 0 && (
                    <div className="rounded-lg border border-indigo-200 bg-indigo-50 p-2 text-xs text-indigo-900">
                      {suggested.map((sg) => (
                        <div key={`${sg.itemName}${sg.pricingUnit}${sg.currency}`} className="flex flex-wrap items-center gap-2 py-0.5">
                          <span><b>{sg.itemName}</b> — سعر المصبغة المقترح ({sg.services.join(' + ')}، {sg.itemSpecific ? 'سعر خاص بالخامة' : 'سعر الخدمة العام'}): <b>{sg.unitPrice} {sg.currency} / {sg.pricingUnit === 'KG' ? 'كغ' : 'متر'}</b></span>
                          <button type="button" className="rounded border border-indigo-300 bg-white px-2 py-0.5 font-bold"
                            onClick={() => { setBasis((p) => ({ ...p, [sg.itemName]: sg.pricingUnit }));
                              setItemPrice((p) => ({ ...p, [sg.itemName]: String(sg.unitPrice) })); }}>تطبيق</button>
                        </div>
                      ))}
                      <button type="button" className="mt-1 rounded border border-indigo-300 bg-white px-2 py-0.5 font-bold"
                        onClick={() => { setBasis((p) => ({ ...p, ...Object.fromEntries(suggested.map((sg) => [sg.itemName, sg.pricingUnit])) }));
                          setItemPrice((p) => ({ ...p, ...Object.fromEntries(suggested.map((sg) => [sg.itemName, String(sg.unitPrice)])) })); }}>تطبيق كل المقترحات</button>
                    </div>
                  )}
                  {[...new Set(lines.map((l) => l.item_name))].map((g) => {
                    const gl = lines.filter((l) => l.item_name === g);
                    const colors = [...new Set(gl.map((l) => l.color_name_ar ?? ''))];
                    const meters = gl.reduce((a, l) => a + (l.entry_basis === 'WEIGHT' ? 0 : Number(l.length_m)), 0);
                    const kgTotal = gl.reduce((a, l) => a + (Number(l.weight_kg) || 0), 0);
                    const b = basis[g] ?? 'METER';
                    const price = Number(itemPrice[g]) || 0;
                    const actualOf = (l: ApiIntakeDispatchSlipLine) => (b === 'KG' ? Number(l.weight_kg) || 0 : l.entry_basis === 'WEIGHT' ? 0 : Number(l.length_m) || 0);
                    const qtyOf = (l: ApiIntakeDispatchSlipLine) => (qtyOverride[l.id] !== undefined && qtyOverride[l.id] !== '' ? Number(qtyOverride[l.id]) || 0 : actualOf(l));
                    const overridden = gl.some((l) => qtyOverride[l.id] !== undefined && qtyOverride[l.id] !== '');
                    const manualTotal = !overridden && totalOverride[g] !== undefined && totalOverride[g] !== '' && Number(totalOverride[g]) >= 0 ? Number(totalOverride[g]) : null;
                    const billTotal = manualTotal ?? gl.reduce((a, l) => a + qtyOf(l), 0);
                    const estimate = price * billTotal;
                    return (
                      <div key={g} className="rounded-xl border border-slate-200 p-3">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div><b>{g}</b> <span className="text-xs text-slate-500">· {gl.length} توب{gl.every((l) => l.entry_basis === 'WEIGHT') ? '' : ` · ${meters.toFixed(2)} م`}{kgTotal > 0 ? ` · ${kgTotal.toFixed(1)} كغ` : ''}</span></div>
                          <div className="flex rounded-lg border border-slate-200 text-xs font-bold" role="group" aria-label="أساس السعر">
                            <button type="button" onClick={() => setBasis((p) => ({ ...p, [g]: 'METER' }))} className={`rounded-r-lg px-3 py-1 ${b === 'METER' ? 'bg-indigo-600 text-white' : 'bg-white text-slate-700'}`}>سعر المتر</button>
                            <button type="button" disabled={kgTotal <= 0} onClick={() => setBasis((p) => ({ ...p, [g]: 'KG' }))} className={`rounded-l-lg px-3 py-1 disabled:opacity-40 ${b === 'KG' ? 'bg-emerald-600 text-white' : 'bg-white text-slate-700'}`}>سعر الكيلو</button>
                          </div>
                          <label className="flex items-center gap-2 text-sm">{b === 'KG' ? 'سعر الكيلو' : 'سعر المتر'}
                            <input type="number" min={0} step="0.01" value={itemPrice[g] ?? ''} onChange={(e) => setItemPrice((p) => ({ ...p, [g]: e.target.value }))} className="w-24 rounded border border-slate-200 px-2 py-1 text-sm font-mono" dir="ltr" />
                          </label>
                        </div>
                        <label className="mt-2 flex flex-wrap items-center gap-2 text-xs font-bold text-slate-700">
                          {b === 'KG' ? 'الوزن المسعّر يدوياً (كغ)' : 'الأمتار المسعّرة يدوياً (م)'}
                          <input type="number" min={0} step="0.01" dir="ltr" disabled={overridden} placeholder={`تلقائي: ${gl.reduce((a, l) => a + actualOf(l), 0).toFixed(2)}`} value={totalOverride[g] ?? ''}
                            onChange={(e) => setTotalOverride((p) => ({ ...p, [g]: e.target.value }))} className="w-32 rounded border border-slate-200 px-2 py-1 font-mono text-sm disabled:bg-slate-100" aria-label={`كمية التسعير اليدوية ${g}`} />
                          <span className="font-normal text-slate-500">{overridden ? 'مُعطَّل: تُستخدم الكميات المحدَّدة لكل توب أدناه' : 'اتركه فارغاً لاستعمال الفعلي؛ يوزَّع الإجمالي على الأتواب بنسبة أطوالها'}</span>
                        </label>
                        <div className="mt-2">
                          <button type="button" className="text-xs font-bold text-indigo-700" onClick={() => setQtyOpen((o) => ({ ...o, [g]: !o[g] }))}>
                            {qtyOpen[g] ? 'إخفاء' : `الكمية المسعّرة لكل توب (${b === 'KG' ? 'كغ' : 'م'}) — الناتج بعد المصنعية، قابل للتعديل${overridden ? ' ●' : ''}`}
                          </button>
                          {qtyOpen[g] && (
                            <div className="mt-2 max-h-52 overflow-auto rounded-lg border border-slate-200">
                              <p className="bg-slate-50 p-2 text-xs text-slate-600">البضاعة تذهب بوزن/طول وتعود بآخر: القيمة الافتراضية هي {b === 'KG' ? 'الوزن' : 'الطول'} الناتج المسجَّل للتوب، ويمكنك كتابة كمية مختلفة للتسعير فقط (لا تغيّر الطول أو الوزن الفعلي للتوب).</p>
                              <table className="w-full text-xs"><thead><tr className="border-b text-right text-slate-500"><th className="p-1">الباركود</th><th>الفعلي</th><th>الكمية المسعّرة</th></tr></thead>
                                <tbody>{gl.map((l) => (
                                  <tr key={l.id} className="border-b">
                                    <td className="p-1 font-mono">{l.barcode}</td><td className="font-mono">{actualOf(l).toFixed(2)}</td>
                                    <td><input type="number" min={0} step="0.01" dir="ltr" placeholder={actualOf(l).toFixed(2)} value={qtyOverride[l.id] ?? ''}
                                      onChange={(e) => setQtyOverride((p) => ({ ...p, [l.id]: e.target.value }))} className="w-24 rounded border border-slate-200 px-1 py-0.5 font-mono" /></td>
                                  </tr>))}</tbody></table>
                            </div>
                          )}
                        </div>
                        {b === 'KG'
                          ? <p className="mt-2 rounded-lg bg-emerald-50 p-2 text-xs font-bold text-emerald-800">انتبه: السعر هنا للكيلوغرام الواحد (وليس للمتر)؛ الإجمالي = السعر × الكمية المسعّرة ({billTotal.toFixed(2)} كغ){price > 0 ? ` ≈ ${estimate.toLocaleString('en', { maximumFractionDigits: 2 })}` : ''}.</p>
                          : kgTotal > 0 && <p className="mt-2 rounded-lg bg-amber-50 p-2 text-xs text-amber-800">السعر للمتر الواحد. إن كانت الخامة مُدخلة بالوزن فاختر «سعر الكيلو».</p>}
                        {lastPrices.filter((lp) => lp.itemName === g).length > 0 && (
                          <details className="mt-2 rounded-lg border border-amber-200 bg-amber-50 p-2 text-xs" data-testid="slip-last-price">
                            <summary className="cursor-pointer font-bold text-amber-900">آخر سعر لنفس المورد ({lastPrices.filter((lp) => lp.itemName === g).length})</summary>
                            <div className="mt-1 space-y-1">
                              {lastPrices.filter((lp) => lp.itemName === g).map((lp) => (
                                <div key={`${lp.colorName ?? ''}|${lp.level}`} className="flex flex-wrap items-center gap-2">
                                  <span>{lp.level === 1 ? `نفس الخامة واللون (${lp.colorName})` : 'نفس الخامة'} — <b className="font-mono">{lp.unitPrice}</b> / {lp.basis === 'KG' ? 'كغ' : 'م'} · إرسالية {lp.slipNo} · {lp.date}</span>
                                  <button type="button" className="rounded border border-amber-300 bg-white px-2 py-0.5 font-bold"
                                    onClick={() => { setBasis((pb) => ({ ...pb, [g]: lp.basis }));
                                      if (lp.level === 1 && lp.colorName) { setColorOpen((o) => ({ ...o, [g]: true })); setColorPrice((cp) => ({ ...cp, [`${g}|${lp.colorName}`]: String(lp.unitPrice) })); }
                                      else setItemPrice((ip) => ({ ...ip, [g]: String(lp.unitPrice) })); }}>تطبيق</button>
                                </div>
                              ))}
                            </div>
                          </details>
                        )}
                        {colors.length > 1 && (
                          <div className="mt-2">
                            <button type="button" className="text-xs font-bold text-indigo-700" onClick={() => setColorOpen((o) => ({ ...o, [g]: !o[g] }))}>{colorOpen[g] ? 'إخفاء' : 'تسعير حسب اللون (اختياري)'}</button>
                            {colorOpen[g] && (
                              <div className="mt-2 grid gap-2 sm:grid-cols-2">
                                {colors.map((c) => (
                                  <label key={c} className="flex items-center justify-between gap-2 rounded bg-slate-50 px-2 py-1 text-sm">{c || 'بلا لون'}
                                    <input type="number" min={0} step="0.01" placeholder={itemPrice[g] ?? ''} value={colorPrice[`${g}|${c}`] ?? ''} onChange={(e) => setColorPrice((p) => ({ ...p, [`${g}|${c}`]: e.target.value }))} className="w-24 rounded border border-slate-200 px-2 py-1 text-sm font-mono" dir="ltr" />
                                  </label>
                                ))}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
            <div className="px-5 py-4 border-t border-slate-200 flex justify-end gap-2 bg-slate-50">
              <button
                type="button"
                onClick={() => setOpenSlipId(null)}
                className="rounded-lg border border-slate-200 px-4 py-2 text-sm font-bold text-slate-700"
              >
                {t('cancel')}
              </button>
              <button
                type="button"
                disabled={saving || detailLoading}
                onClick={() => void savePrices()}
                className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-bold text-white hover:bg-indigo-700 disabled:opacity-50"
              >
                {saving ? t('saving') : t('save')}
              </button>
            </div>
          </div>
        </div>
      )}
    {historySlip && <OperationHistoryModal title={`سجل عمليات الإرسالية ${historySlip.slip_no}`} load={() => getIntakeSlipHistory(historySlip.id)} onClose={() => setHistorySlip(null)} />}
    {stickerSlip && <SlipStickersModal slip={stickerSlip} onClose={() => setStickerSlip(null)} />}
    {editSlip && <IntakeSlipEditModal slip={editSlip} onClose={() => setEditSlip(null)} onSaved={() => { setSavedFromJob(jobId && editSlip.id === focusSlipId ? editSlip.slip_no : ''); setEditSlip(null); void load(); showToast({ type: 'success', message: 'تم حفظ التعديل' }); }} />}
    {preview && <IntakeSlipPreviewModal html={preview.html} title={preview.title} onClose={() => setPreview(null)} />}
    </div>
  );
};

export default IntakeDispatchSlips;
