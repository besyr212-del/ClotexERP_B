import { useDateSort, sortByDate } from '../../lib/useDateSort';
import { DateSortToggle } from '../../components/common/DateSortToggle';
import { distributeQty } from '../../lib/distributeQty';
import { Link, useSearchParams } from 'react-router-dom';
import { DateInput } from '../../components/common/DateInput';
import React, { useEffect, useRef, useState } from 'react';
import { useLiveRefresh } from '../../lib/liveSync';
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
import { slipSourceLabel } from '../../lib/inventory/slipSource';
import { SalesLineSheet, entryFieldClass, entryLabelClass } from '../../components/invoices/SalesEntryLayout';
import { fmtQty, useUnitLabels } from '../../components/inventory/RollEntry';
import { CARD } from '../../components/inventory/screenUi';

const SMALL_BUTTON = 'min-h-9 rounded-lg border border-[#E5E3EB] bg-white px-3 text-[13px] font-bold text-[#54349A]';
const LINK_BUTTON = 'min-h-11 text-[13px] font-bold text-[#54349A]';

const SLIP_TYPES: ApiIntakeDispatchSlip['slip_type'][] = ['PURCHASE', 'STOCK', 'EXTERNAL', 'ITEM_CREATION', 'RETURN'];
const canEditSlip = (slip: ApiIntakeDispatchSlip) => slip.slip_type !== 'RETURN' && slip.operation_status !== 'VOID';
type SlipTypeFilter = '' | ApiIntakeDispatchSlip['slip_type'];

export const IntakeDispatchSlips: React.FC = () => {
  const { t } = useTranslation('intakeOperations');
  const [meterUnit, kgUnit] = useUnitLabels();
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
  const focusedRef = useRef('');
  // رابط إشعار «طلب إذن تعديل إرسالية»: يعرض الإرسالية المعنية
  useEffect(() => {
    if (!focusSlipId || !rows.length || focusedRef.current === focusSlipId) return;
    const r = rows.find((x) => x.id === focusSlipId);
    if (!r) return;
    focusedRef.current = focusSlipId; // مرة واحدة: التحديث التلقائي للقائمة لا يعيد كتابة البحث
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
    if (q && ![r.slip_no, r.order_no, slipSourceLabel(r.order_no, t), r.supplier_name ?? '', r.warehouse_name, t(`slipType.${r.slip_type}`)].some((v) => String(v).toLowerCase().includes(q))) return false;
    return true;
  });
  // الترتيب على كامل النتائج المفلترة بتاريخ الحركة الفعلي (وليس تاريخ الإنشاء)
  const visibleRows = sortByDate(filteredRows, dateSort, (r) => (r.movement_date ?? r.created_at)?.slice(0, 10), (r) => r.created_at);

  const load = async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      setRows(await listIntakeDispatchSlips());
    } catch (e) {
      if (!silent) showToast({ type: 'error', message: e instanceof ApiRequestError ? e.message : t('loadFailed') });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useLiveRefresh(['external', 'inventory', 'purchases', 'sales', 'pricing'], () => void load(true));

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

  // السعر والكمية المحسوبة لكل توب: مصدر واحد للإجمالي المعروض وللحفظ حتى لا يختلفا
  const effectivePrice = (l: ApiIntakeDispatchSlipLine) => {
    const c = colorPrice[`${l.item_name}|${l.color_name_ar ?? ''}`];
    if (c !== undefined && c !== '') return c; // سعر اللون يتقدّم على سعر الخامة
    const i = itemPrice[l.item_name];
    if (i !== undefined && i !== '') return i;
    return prices[l.id] ?? '';
  };
  const actualQty = (l: ApiIntakeDispatchSlipLine) => ((basis[l.item_name] ?? 'METER') === 'KG' ? Number(l.weight_kg) || 0 : l.entry_basis === 'WEIGHT' ? 0 : Number(l.length_m) || 0);
  const hasRollQty = (l: ApiIntakeDispatchSlipLine) => qtyOverride[l.id] !== undefined && qtyOverride[l.id] !== '' && Number(qtyOverride[l.id]) >= 0;
  /** الكمية اليدوية لكل توب من خامة: المكتوبة للتوب، أو إجمالي الخامة موزّعاً بنسبة الفعلي. غيابها يعني الكمية الفعلية. */
  const manualQtyByLine = (item: string): Record<string, number> => {
    const gl = lines.filter((l) => l.item_name === item);
    if (gl.some(hasRollQty)) return Object.fromEntries(gl.filter(hasRollQty).map((l) => [l.id, Number(qtyOverride[l.id])]));
    const tv = totalOverride[item];
    if (tv === undefined || tv === '' || !(Number(tv) >= 0)) return {};
    return distributeQty(Number(tv), gl.map((l) => ({ id: l.id, actual: actualQty(l) })));
  };
  /** توب مُدخل بالوزن لا متر له: التسعير بالمتر يحتاج كمية مكتوبة. */
  const lacksMeters = (l: ApiIntakeDispatchSlipLine, manual: Record<string, number>) => (basis[l.item_name] ?? 'METER') === 'METER' && l.entry_basis === 'WEIGHT' && manual[l.id] === undefined;

  const savePrices = async () => {
    if (!openSlipId) return;
    const manual: Record<string, number> = Object.assign({}, ...[...new Set(lines.map((l) => l.item_name))].map(manualQtyByLine));
    const priced = lines.filter((l) => effectivePrice(l) !== '');
    const payload = priced.map((l) => ({ lineId: l.id, unitPrice: Number(effectivePrice(l)) || 0, basis: basis[l.item_name] ?? 'METER', billableQty: manual[l.id] ?? null }));
    if (payload.length === 0) {
      showToast({ type: 'warning', message: t('enterAtLeastOnePrice') });
      return;
    }
    const unmeasured = priced.find((l) => lacksMeters(l, manual));
    if (unmeasured) {
      showToast({ type: 'warning', message: t('slipPricing.needsMeters', { item: unmeasured.item_name }) });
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
    <div className="p-4 space-y-4">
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

      <div className="cx-filter-grid rounded-xl border border-slate-200 bg-white p-3">
        <label className="text-xs font-bold text-slate-600">{t('colSlipType')}
          <select value={typeFilter} onChange={(e) => setTypeFilter(e.target.value as SlipTypeFilter)} className="mt-1 block w-full rounded-lg border border-slate-200 px-3 py-2 text-sm">
            <option value="">{t('slips.all')}</option>
            {SLIP_TYPES.map((k) => <option key={k} value={k}>{t(`slipType.${k}`)}</option>)}
          </select>
        </label>
        <label className="cx-field-date text-xs font-bold text-slate-600">{t('slips.from')}
          <DateInput value={dateFrom} onChange={(e) => setDateFrom(e.target.value)} className="mt-1 block w-full rounded-lg border border-slate-200 px-3 py-2 text-sm" />
        </label>
        <label className="cx-field-date text-xs font-bold text-slate-600">{t('slips.to')}
          <DateInput value={dateTo} onChange={(e) => setDateTo(e.target.value)} className="mt-1 block w-full rounded-lg border border-slate-200 px-3 py-2 text-sm" />
        </label>
        <label className="text-xs font-bold text-slate-600">{t('colStatus')}
          <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value as 'ALL' | 'ACTIVE' | 'VOID')} className="mt-1 block w-full rounded-lg border border-slate-200 px-3 py-2 text-sm">
            <option value="ALL">{t('slips.all')}</option>
            <option value="ACTIVE">{t('void.statusActive')}</option>
            <option value="VOID">{t('slips.void')}</option>
          </select>
        </label>
        <label className="cx-field-name text-xs font-bold text-slate-600">{t('slips.search')}
          <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder={t('slips.searchHint')} className="mt-1 block w-full rounded-lg border border-slate-200 px-3 py-2 text-sm" />
        </label>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <DateSortToggle value={dateSort} onChange={setDateSort} className="max-w-full" />
          <span className="pb-1 text-xs text-slate-500">{visibleRows.length} / {rows.length}</span>
        </div>
      </div>

      <div className="cx-table-wrap rounded-xl border border-slate-200 bg-white">
        <table className="w-full text-sm">
          <thead className="bg-slate-50 text-slate-600">
            <tr>
              <th className="p-3 text-start font-bold">{t('colSlipNo')}</th>
              <th className="p-3 text-start font-bold">{t('colOrderNo')}</th>
              <th className="p-3 text-start font-bold">{t('colSlipType')}</th>
              <th className="p-3 text-start font-bold">{t('colSupplier')}</th>
              <th className="p-3 text-start font-bold">{t('slips.date')}</th>
              <th className="p-3 text-start font-bold">{t('colWarehouse')}</th>
              <th className="p-3 text-start font-bold">{t('colPricing')}</th>
              <th className="p-3 text-start font-bold">{t('colStatus')}</th>
              <th className="p-3 text-start font-bold w-56">{t('colActions')}</th>
            </tr>
          </thead>
          <tbody>
            {loading && (
              <tr><td colSpan={9} className="p-6 text-center text-slate-500"><Loader2 className="w-5 h-5 animate-spin inline me-2" />{t('loading')}</td></tr>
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
                <td className="p-3 font-mono text-slate-600" ><bdi>{slipSourceLabel(row.order_no, t)}</bdi></td>
                <td className="p-3">{t(`slipType.${row.slip_type}`)}</td>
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
                  <div className="flex min-w-[18rem] flex-wrap md:min-w-[9rem] items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => setStickerSlip(row)}
                      className="inline-flex items-center gap-1 rounded-lg border border-indigo-200 bg-indigo-50 px-2.5 py-1.5 text-xs font-bold text-indigo-800 hover:bg-indigo-100"
                    >
                      <Printer className="w-3.5 h-3.5" />
                      {t('printBar.print')}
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
                      {t('slips.preview')}
                    </button>
                    {row.slip_type !== 'RETURN' && <button
                      type="button"
                      onClick={() => setHistorySlip(row)}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-bold text-slate-700 hover:bg-white"
                    >
                      {t('slips.history')}
                    </button>}
                    {canEditSlip(row) && (
                      <button
                        type="button"
                        onClick={() => setEditSlip(row)}
                        className="inline-flex items-center gap-1 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-xs font-bold text-amber-800 hover:bg-amber-100"
                      >
                        <Pencil className="w-3.5 h-3.5" />
                        {t(isPosted ? 'slips.editPosted' : 'slips.edit')}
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
        <SalesLineSheet
          title={t('pricingModalTitle')}
          testId="slip-pricing"
          onClose={() => setOpenSlipId(null)}
          onDone={() => void savePrices()}
          doneLabel={saving ? t('saving') : t('save')}
          doneDisabled={saving || detailLoading}
        >
          {detailLoading ? (
            <div className="py-6 text-center text-[#68657A]"><Loader2 className="me-2 inline h-5 w-5 animate-spin" />{t('loading')}</div>
          ) : (
            <div className="space-y-3">
              <p className="text-[13px] text-[#68657A]">{t(rows.find((r) => r.id === openSlipId)?.slip_type === 'PURCHASE' ? 'slipPricing.introPurchase' : 'slipPricing.intro')}</p>
              {suggested.length > 0 && (
                <div className="space-y-2 rounded-xl border border-[#E5E3EB] bg-[#F1EDFA] p-3 text-[13px] text-[#242333]">
                  {suggested.map((sg) => (
                    <div key={`${sg.itemName}${sg.pricingUnit}${sg.currency}`} className="flex flex-wrap items-center justify-between gap-2">
                      <span className="min-w-0">
                        <b><bdi>{sg.itemName}</bdi></b> · {t(sg.itemSpecific ? 'slipPricing.suggestedItem' : 'slipPricing.suggestedGeneral')} (<bdi>{sg.services.join(' + ')}</bdi>){' '}
                        <b dir="ltr">{sg.unitPrice} {sg.currency}</b> / {sg.pricingUnit === 'KG' ? kgUnit : meterUnit}
                      </span>
                      <button type="button" className={SMALL_BUTTON}
                        onClick={() => { setBasis((p) => ({ ...p, [sg.itemName]: sg.pricingUnit }));
                          setItemPrice((p) => ({ ...p, [sg.itemName]: String(sg.unitPrice) })); }}>{t('slipPricing.apply')}</button>
                    </div>
                  ))}
                  {suggested.length > 1 && (
                    <button type="button" className={SMALL_BUTTON}
                      onClick={() => { setBasis((p) => ({ ...p, ...Object.fromEntries(suggested.map((sg) => [sg.itemName, sg.pricingUnit])) }));
                        setItemPrice((p) => ({ ...p, ...Object.fromEntries(suggested.map((sg) => [sg.itemName, String(sg.unitPrice)])) })); }}>{t('slipPricing.applyAll')}</button>
                  )}
                </div>
              )}
              {[...new Set(lines.map((l) => l.item_name))].map((g) => {
                const gl = lines.filter((l) => l.item_name === g);
                const colors = [...new Set(gl.map((l) => l.color_name_ar ?? ''))];
                const meters = gl.reduce((a, l) => a + (l.entry_basis === 'WEIGHT' ? 0 : Number(l.length_m)), 0);
                const kgTotal = gl.reduce((a, l) => a + (Number(l.weight_kg) || 0), 0);
                const b = basis[g] ?? 'METER';
                const unit = b === 'KG' ? kgUnit : meterUnit;
                const manual = manualQtyByLine(g);
                const overridden = gl.some(hasRollQty);
                const billTotal = gl.reduce((a, l) => a + (manual[l.id] ?? actualQty(l)), 0);
                const priced = gl.some((l) => Number(effectivePrice(l)) > 0);
                const estimate = gl.reduce((a, l) => a + Math.round((Number(effectivePrice(l)) || 0) * (manual[l.id] ?? actualQty(l)) * 100) / 100, 0);
                const needsMeters = gl.some((l) => lacksMeters(l, manual));
                const previous = lastPrices.filter((lp) => lp.itemName === g);
                return (
                  <section key={g} className={`${CARD} space-y-3`}>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <b className="text-[15px]"><bdi>{g}</bdi></b>
                        <p className="text-[13px] text-[#68657A]">
                          {t('slipPricing.rolls', { count: gl.length })}
                          {gl.every((l) => l.entry_basis === 'WEIGHT') ? null : <> · <span dir="ltr">{fmtQty(meters)}</span> {meterUnit}</>}
                          {kgTotal > 0 && <> · <span dir="ltr">{fmtQty(kgTotal)}</span> {kgUnit}</>}
                        </p>
                      </div>
                      <div className="flex rounded-[9px] bg-[#F8F8FA] p-1 text-[13px] font-bold" role="group" aria-label={t('slipPricing.basis')}>
                        {(['METER', 'KG'] as const).map((k) => (
                          <button key={k} type="button" aria-pressed={b === k} disabled={k === 'KG' && kgTotal <= 0}
                            onClick={() => setBasis((p) => ({ ...p, [g]: k }))}
                            className={`min-h-9 rounded-[7px] px-3 disabled:opacity-40 ${b === k ? 'bg-[#54349A] text-white' : 'text-[#68657A]'}`}>
                            {t(k === 'KG' ? 'slipPricing.perKg' : 'slipPricing.perMeter')}
                          </button>
                        ))}
                      </div>
                    </div>
                    <div className="grid grid-cols-2 gap-3">
                      <label>
                        <span className={entryLabelClass}>{t(b === 'KG' ? 'slipPricing.perKg' : 'slipPricing.perMeter')}</span>
                        <input type="number" inputMode="decimal" min={0} step="0.01" value={itemPrice[g] ?? ''} onChange={(e) => setItemPrice((p) => ({ ...p, [g]: e.target.value }))} className={entryFieldClass()} dir="ltr" />
                      </label>
                      <label>
                        <span className={entryLabelClass}>{t('slipPricing.manualQty')} ({unit})</span>
                        <input type="number" inputMode="decimal" min={0} step="0.01" dir="ltr" disabled={overridden} placeholder={fmtQty(gl.reduce((a, l) => a + actualQty(l), 0))} value={totalOverride[g] ?? ''}
                          onChange={(e) => setTotalOverride((p) => ({ ...p, [g]: e.target.value }))} className={`${entryFieldClass()} disabled:bg-[#F8F8FA]`} />
                      </label>
                    </div>
                    <p className="text-xs text-[#68657A]">{t(overridden ? 'slipPricing.manualQtyOff' : 'slipPricing.manualQtyHint')}</p>
                    <p className="flex flex-wrap items-baseline justify-between gap-2 rounded-[9px] bg-[#F8F8FA] px-3 py-2 text-[13px]">
                      <span className="text-[#68657A]">{t('slipPricing.priced')} <span dir="ltr">{fmtQty(billTotal)}</span> {unit}</span>
                      {priced && <b dir="ltr" className="text-[17px]">{fmtQty(estimate)}</b>}
                    </p>
                    {needsMeters && <p role="status" className="rounded-[9px] bg-amber-50 px-3 py-2 text-[13px] text-amber-900">{t('slipPricing.needsMeters', { item: g })}</p>}
                    {!needsMeters && b === 'METER' && gl.some((l) => l.entry_basis === 'WEIGHT') && <p className="text-xs text-amber-800">{t('slipPricing.meterHint')}</p>}
                    {previous.length > 0 && (
                      <details className="rounded-[9px] border border-[#E5E3EB] p-3 text-[13px]" data-testid="slip-last-price">
                        <summary className="cursor-pointer font-bold">{t('slipPricing.lastPrices')} ({previous.length})</summary>
                        <div className="mt-2 space-y-2">
                          {previous.map((lp) => (
                            <div key={`${lp.colorName ?? ''}|${lp.level}`} className="flex flex-wrap items-center justify-between gap-2">
                              <span>
                                <b dir="ltr">{lp.unitPrice}</b> / {lp.basis === 'KG' ? kgUnit : meterUnit} · {lp.level === 1 ? <bdi>{lp.colorName}</bdi> : t('slipPricing.sameItem')}
                                <span className="block text-xs text-[#68657A]"><bdi>{lp.slipNo}</bdi> · <span dir="ltr">{lp.date}</span></span>
                              </span>
                              <button type="button" className={SMALL_BUTTON}
                                onClick={() => { setBasis((pb) => ({ ...pb, [g]: lp.basis }));
                                  if (lp.level === 1 && lp.colorName) { setColorOpen((o) => ({ ...o, [g]: true })); setColorPrice((cp) => ({ ...cp, [`${g}|${lp.colorName}`]: String(lp.unitPrice) })); }
                                  else setItemPrice((ip) => ({ ...ip, [g]: String(lp.unitPrice) })); }}>{t('slipPricing.apply')}</button>
                            </div>
                          ))}
                        </div>
                      </details>
                    )}
                    <div className="flex flex-wrap gap-x-4">
                      <button type="button" aria-expanded={!!qtyOpen[g]} className={LINK_BUTTON} onClick={() => setQtyOpen((o) => ({ ...o, [g]: !o[g] }))}>
                        {t(qtyOpen[g] ? 'slipPricing.hideRolls' : 'slipPricing.perRoll')}{overridden ? ' ●' : ''}
                      </button>
                      {colors.length > 1 && (
                        <button type="button" aria-expanded={!!colorOpen[g]} className={LINK_BUTTON} onClick={() => setColorOpen((o) => ({ ...o, [g]: !o[g] }))}>
                          {t(colorOpen[g] ? 'slipPricing.hideColors' : 'slipPricing.perColor')}
                        </button>
                      )}
                    </div>
                    {qtyOpen[g] && (
                      <div>
                        <p className="mb-2 text-xs text-[#68657A]">{t('slipPricing.perRollHint')}</p>
                        <div className="max-h-60 divide-y divide-[#E5E3EB] overflow-auto rounded-[9px] border border-[#E5E3EB]">
                          {gl.map((l) => (
                            <label key={l.id} className="flex items-center justify-between gap-3 px-3 py-1.5 text-[13px]">
                              <span><span dir="ltr" className="font-mono">{l.barcode}</span><span className="block text-xs text-[#68657A]">{t('slipPricing.actual')} <span dir="ltr">{fmtQty(actualQty(l))}</span> {unit}</span></span>
                              <input type="number" inputMode="decimal" min={0} step="0.01" dir="ltr" placeholder={fmtQty(actualQty(l))} value={qtyOverride[l.id] ?? ''}
                                onChange={(e) => setQtyOverride((p) => ({ ...p, [l.id]: e.target.value }))} className={`${entryFieldClass()} !w-28`} />
                            </label>
                          ))}
                        </div>
                      </div>
                    )}
                    {colorOpen[g] && colors.length > 1 && (
                      <div className="grid gap-2 sm:grid-cols-2">
                        {colors.map((c) => (
                          <label key={c} className="flex items-center justify-between gap-2 text-[13px]">
                            <bdi>{c || t('slipPricing.noColor')}</bdi>
                            <input type="number" inputMode="decimal" min={0} step="0.01" placeholder={itemPrice[g] ?? ''} value={colorPrice[`${g}|${c}`] ?? ''} onChange={(e) => setColorPrice((p) => ({ ...p, [`${g}|${c}`]: e.target.value }))} className={`${entryFieldClass()} !w-28`} dir="ltr" />
                          </label>
                        ))}
                      </div>
                    )}
                  </section>
                );
              })}
            </div>
          )}
        </SalesLineSheet>
      )}
    {historySlip && <OperationHistoryModal title={`${t('slips.history')} ${historySlip.slip_no}`} load={() => getIntakeSlipHistory(historySlip.id)} onClose={() => setHistorySlip(null)} />}
    {stickerSlip && <SlipStickersModal slip={stickerSlip} onClose={() => setStickerSlip(null)} />}
    {editSlip && <IntakeSlipEditModal slip={editSlip} onClose={() => setEditSlip(null)} onSaved={() => { setSavedFromJob(jobId && editSlip.id === focusSlipId ? editSlip.slip_no : ''); setEditSlip(null); void load(); showToast({ type: 'success', message: t('slips.editSaved') }); }} />}
    {preview && <IntakeSlipPreviewModal html={preview.html} title={preview.title} onClose={() => setPreview(null)} />}
    </div>
  );
};

export default IntakeDispatchSlips;
