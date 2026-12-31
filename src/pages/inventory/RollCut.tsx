import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FileText, ListPlus, Loader2, Printer, Scissors, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useToast } from '../../components/NonBlockingToast';
import { SmartPartySearch } from '../../components/SmartPartySearch';
import { CancelCutSheet } from '../../components/inventory/CancelCutSheet';
import { createRollScan, fmtQty as num, pickedFromStock, RollBrowseButton, RollBrowseSheet, unavailableReason, useUnitLabels } from '../../components/inventory/RollEntry';
import { CARD, H3, messageOf, PRIMARY, SECONDARY } from '../../components/inventory/screenUi';
import { entryFieldClass, entryLabelClass, EntrySection, SalesLineSheet, SalesScanBox } from '../../components/invoices/SalesEntryLayout';
import { DeliveryLocationField } from '../../components/parties/DeliveryLocationField';
import { useCurrencyWithBranchDefault } from '../../hooks/useDefaultCurrency';
import { usePermissions } from '../../hooks/usePermissions';
import { canSeePath } from '../../lib/permissionNav';
import { listCashboxes, type CashboxDto } from '../../lib/api/cashboxesApi';
import { listCustomers, type ApiCustomer } from '../../lib/api/customersApi';
import { listExchangeRates, type ExchangeRateDto } from '../../lib/api/exchangeRatesApi';
import type { FabricRollDto } from '../../lib/api/fabricRollsApi';
import { previewCutLabels, type RollLabelPreviewDto, type LabelTemplateDto } from '../../lib/api/labelsApi';
import {
  cutAndSellRoll,
  cutAndSellBatch,
  listRollCuts,
  priceRollCut,
  type RollCutLogItem,
  type RollCutResult,
} from '../../lib/api/rollCutApi';
import { fmtDateTime } from '../../lib/dateFormat';
import { displayItemCode } from '../../lib/importDisplay';
import { printRollLabels, repeatRollLabel } from '../../lib/printing/printRollLabels';
import { useScanQueue } from '../../lib/useScanQueue';

const isKg = (roll: Pick<FabricRollDto, 'entry_basis'>) => roll.entry_basis === 'WEIGHT';
const round2 = (n: number) => Math.round(n * 100) / 100;
const round3 = (n: number) => Math.round(n * 1000) / 1000;

const CopiesField = ({ label, value, onChange }: { label: string; value: number; onChange: (n: number) => void }) => (
  <label className="flex items-center justify-between gap-3 text-sm font-bold text-[#68657A]">{label}
    <input type="number" inputMode="numeric" min={0} max={99} value={value} onChange={(e) => onChange(Number(e.target.value))} dir="ltr" className={`${entryFieldClass()} !w-20 text-center`} />
  </label>
);

export const RollCut: React.FC = () => {
  const { t } = useTranslation('rollCut');
  const { t: tEntry } = useTranslation('invoices');
  const { t: tRolls } = useTranslation('rollEntry');
  const units = useUnitLabels();
  const { showToast } = useToast();
  const nav = useNavigate();
  const scanRef = useRef<HTMLInputElement>(null);
  // التسعير صلاحية (invoices.price): من لا يملكها يحفظ القص فقط وتبقى الفاتورة معلّقة للمحاسب. الخادم يفرض ذلك أيضاً.
  const { has, user } = usePermissions();
  const canStockCut = canSeePath(user, '/inventory/stock-cut');
  const canCancelCut = has('inventory.cut_cancel');
  const [cancelling, setCancelling] = useState<RollCutLogItem | null>(null);
  const canPrice = has('invoices.price');
  const [deferPricing, setDeferPricing] = useState(false);
  const priceNow = canPrice && !deferPricing;
  const [pricing, setPricing] = useState<RollCutLogItem | null>(null);
  const [pricingValue, setPricingValue] = useState('');

  const cutRef = useRef<HTMLInputElement>(null);
  const [browseOpen, setBrowseOpen] = useState(false);
  const [browseQuery, setBrowseQuery] = useState('');
  const [roll, setRoll] = useState<FabricRollDto | null>(null);

  const [cutLength, setCutLength] = useState('');
  const [customers, setCustomers] = useState<ApiCustomer[]>([]);
  const [customerId, setCustomerId] = useState('');
  const [unitPrice, setUnitPrice] = useState('');
  // عملة البيع = العملة الافتراضية للفرع (مصر=الجنيه)، لا عملة تكلفة التوب؛ تُغيَّر يدوياً.
  const [currency, setCurrency] = useCurrencyWithBranchDefault();
  const [rates, setRates] = useState<ExchangeRateDto[]>([]);
  const [cashboxes, setCashboxes] = useState<CashboxDto[]>([]);
  const [cashboxId, setCashboxId] = useState('');
  const [paidAmount, setPaidAmount] = useState('');
  const [notes, setNotes] = useState('');
  const [saving, setSaving] = useState(false);

  const [result, setResult] = useState<(RollCutResult & { unit: 'kg' | 'meter' }) | null>(null);
  const [labels, setLabels] = useState<{ cut: RollLabelPreviewDto; remaining: RollLabelPreviewDto | null; template: LabelTemplateDto | null } | null>(null);
  const [cutCopies, setCutCopies] = useState(1);
  const [remainingCopies, setRemainingCopies] = useState(1);
  const [printing, setPrinting] = useState(false);

  // قص عدة خامات لنفس الزبون: قائمة قصات تُنفَّذ دفعة واحدة (ذرّياً) بنفس محرك القص.
  const [batch, setBatch] = useState<Array<{ roll: FabricRollDto; cutLengthM: number }>>([]);
  const [batchLocationId, setBatchLocationId] = useState<string | null>(null);
  const [batchOwner, setBatchOwner] = useState<{ customerId: string; currency: string } | null>(null);
  const [batchSaving, setBatchSaving] = useState(false);
  // نتيجة آخر قص جماعي: ستيكرات القطع المقصوصة (المطلوبة) منفصلة عن ستيكرات الأثواب المتبقية
  const [batchDone, setBatchDone] = useState<{
    dispatchId: string; dispatchNo: string; template: LabelTemplateDto | null;
    cuts: RollLabelPreviewDto[]; remaining: RollLabelPreviewDto[];
  } | null>(null);
  const [batchPrinting, setBatchPrinting] = useState<'cuts' | 'remaining' | null>(null);
  // عدد النسخ لكل قطعة/ثوب (طلب بشير: عدة نسخ لكل ثوب متبقٍّ)
  const [batchCutCopies, setBatchCutCopies] = useState(1);
  const [batchRemainingCopies, setBatchRemainingCopies] = useState(1);

  const [log, setLog] = useState<RollCutLogItem[]>([]);
  const [logSearch, setLogSearch] = useState('');

  useEffect(() => {
    void (async () => {
      try {
        // كل قائمة مستقلة: عدم صلاحية الصناديق/الأسعار لا يُسقط قائمة العملاء (حساب المخزن يحتاج العملاء فقط).
        const [cust, cb, rt] = await Promise.allSettled([
          listCustomers({ status: 'active', pageSize: 500 }),
          listCashboxes({ active: true }),
          listExchangeRates(),
        ]);
        if (cust.status === 'fulfilled') setCustomers(cust.value.data ?? []);
        if (cb.status === 'fulfilled') setCashboxes(cb.value.data ?? []);
        if (rt.status === 'fulfilled') setRates(rt.value.data ?? []);
      } catch {
        /* القوائم اختيارية — لا تُعطِّل الشاشة */
      }
    })();
    void refreshLog();
  }, []);

  const refreshLog = useCallback(async (search?: string) => {
    try {
      setLog(await listRollCuts({ search, limit: 100 }));
    } catch {
      /* السجل غير حرِج */
    }
  }, []);

  // رابط من قائمة التسعير (?price=<القص>&barcode=<القطعة>): يفتح تسعير هذا القص مباشرة، ثم يُزال من العنوان كي لا يُفتح ثانية
  const [params, setParams] = useSearchParams();
  const linkedCut = params.get('price');
  const linkedBarcode = params.get('barcode') ?? '';
  useEffect(() => {
    if (!linkedCut || !canPrice) return;
    setParams({}, { replace: true });
    void listRollCuts({ search: linkedBarcode, pending: true })
      .then((rows) => {
        const item = rows.find((row) => row.id === linkedCut && !row.dispatch_id);
        if (!item) { showToast({ type: 'warning', message: t('pricingGone') }); return; }
        setPricing(item);
        setPricingValue('');
      })
      .catch((e) => showToast({ type: 'error', message: messageOf(e, t('pricingGone')) }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [linkedCut, linkedBarcode, canPrice]);

  const currentLength = roll ? Number(roll.length_m) : 0;
  const cutNum = Number(cutLength);
  const remaining = useMemo(() => {
    if (!roll || !Number.isFinite(cutNum) || cutNum <= 0) return null;
    return round3(currentLength - cutNum);
  }, [roll, cutNum, currentLength]);

  const lineTotal = useMemo(() => {
    const p = Number(unitPrice);
    if (!Number.isFinite(cutNum) || !Number.isFinite(p)) return 0;
    return round2(cutNum * p);
  }, [cutNum, unitPrice]);

  const selectRoll = (next: FabricRollDto) => {
    if (roll?.id !== next.id) { setCutLength(''); setUnitPrice(''); }
    setRoll(next);
    setResult(null);
    setLabels(null);
  };
  // بعد قراءة التوب الخطوة التالية كميته
  useEffect(() => { if (roll) cutRef.current?.focus(); }, [roll]);

  const clearRoll = () => {
    setRoll(null);
    setCutLength('');
    setUnitPrice('');
    scanRef.current?.focus();
  };

  const processScan = createRollScan({
    t: tEntry,
    units,
    blocked: () => (saving || batchSaving ? t('busy') : ''),
    duplicate: () => '',
    has: () => false,
    refusal: (found) => (found.status === 'AVAILABLE' && !found.quality_hold ? '' : unavailableReason(found, tRolls)),
    add: (found) => { selectRoll(found); return pickedFromStock(found, 'entry'); },
  });
  const scan = useScanQueue(processScan, (raw) => tEntry('entry.scanConnection', { barcode: raw }));

  const canSubmit =
    roll &&
    Number.isFinite(cutNum) && cutNum > 0 && cutNum <= currentLength + 1e-6 &&
    customerId &&
    (!priceNow || Number(unitPrice) > 0) &&
    !saving;

  const submit = async () => {
    if (!roll || !canSubmit) return;
    setSaving(true);
    try {
      const res = await cutAndSellRoll({
        originalRollId: roll.id,
        cutLengthM: cutNum,
        ...(isKg(roll) ? { unit: 'kg' as const } : {}),
        customerId,
        ...(priceNow ? { unitPrice: Number(unitPrice) } : { deferPricing: true }),
        currencyCode: currency,
        paidAmount: priceNow && paidAmount ? Number(paidAmount) : 0,
        cashboxId: priceNow ? cashboxId || null : null,
        notes: notes || null,
      });
      setResult({ ...res, unit: isKg(roll) ? 'kg' : 'meter' });
      // القص تمّ: يُفرَّغ التوب كي لا تُعاد القصة نفسها بضغطة ثانية
      clearRoll();
      setPaidAmount('');
      setNotes('');
      showToast({ type: 'success', message: res.invoice ? t('cutDone', { invoice: res.invoice.invoiceNo }) : t('cutSavedPending') });
      void refreshLog(logSearch);
      await loadLabels(res.originalRoll.id, res.cutPiece.id);
    } catch (e) {
      showToast({ type: 'error', message: messageOf(e, t('cutFailed')) });
    } finally {
      setSaving(false);
    }
  };

  /** مجموع ما قُصّ من التوب نفسه داخل القائمة (لمنع تجاوز طوله بقصتين). */
  const batchCutOf = (rollId: string) => batch.filter((b) => b.roll.id === rollId).reduce((a, b) => a + b.cutLengthM, 0);

  // القائمة لزبون وعملة واحدين: لا تُضاف قصة لزبون/عملة مختلفين عمّا بدأت به القائمة.
  const batchOwnerOk = !batchOwner || !batch.length || (batchOwner.customerId === customerId && batchOwner.currency === currency);
  const canAddToBatch = Boolean(
    roll && customerId && Number.isFinite(cutNum) && cutNum > 0 && !saving && roll.status === 'AVAILABLE' && batchOwnerOk &&
    cutNum + batchCutOf(roll.id) <= currentLength + 1e-6,
  );

  const addToBatch = () => {
    if (!roll || !canAddToBatch) return;
    if (!batch.length) setBatchOwner({ customerId, currency });
    setBatch((prev) => [...prev, { roll, cutLengthM: cutNum }]);
    // نبقي الزبون والعملة والملاحظة، ونفرّغ التوب لقراءة الخامة التالية
    clearRoll();
  };

  const submitBatch = async () => {
    if (!batch.length || !batchOwner || batchSaving) return;
    setBatchSaving(true);
    try {
      const out = await cutAndSellBatch({
        customerId: batchOwner.customerId,
        cuts: batch.map((b) => ({ originalRollId: b.roll.id, cutLengthM: b.cutLengthM })),
        currencyCode: batchOwner.currency,
        notes: notes || null,
        deliveryLocationId: batchLocationId,
      });
      setBatchLocationId(null);
      setBatch([]);
      setBatchOwner(null);
      setNotes('');
      showToast({ type: 'success', message: t('batchCreated', { no: out.dispatch.dispatchNo, n: out.results.length }) });
      void refreshLog(logSearch);
      // الستيكرات: القطع المقصوصة فقط للطباعة المباشرة، والأثواب المتبقية بزر مستقل كما في القص المفرد
      try {
        const previews = await Promise.all(out.results.map((r) => previewCutLabels(r.originalRoll.id, r.cutPiece.id)));
        const cuts: RollLabelPreviewDto[] = [];
        const remainingById = new Map<string, RollLabelPreviewDto>();
        previews.forEach((pv, i) => {
          const c = pv.data.find((x) => x.rollId === out.results[i].cutPiece.id);
          if (c) cuts.push(c);
          const rem = pv.data.find((x) => x.rollId === out.results[i].originalRoll.id);
          if (rem && out.results[i].originalRoll.remainingLengthM > 0) remainingById.set(rem.rollId, rem);
        });
        setBatchDone({ dispatchId: out.dispatch.id, dispatchNo: out.dispatch.dispatchNo, template: previews[0]?.template ?? null, cuts, remaining: [...remainingById.values()] });
      } catch {
        nav(`/inventory/cut-dispatches/${out.dispatch.id}`);
      }
    } catch (e) {
      showToast({ type: 'error', message: messageOf(e, t('cutFailed')) });
    } finally {
      setBatchSaving(false);
    }
  };

  const loadLabels = async (originalRollId: string, cutPieceRollId: string) => {
    try {
      const res = await previewCutLabels(originalRollId, cutPieceRollId);
      const cut = res.data.find((r) => r.rollId === cutPieceRollId);
      const rem = res.data.find((r) => r.rollId === originalRollId) ?? null;
      if (cut) setLabels({ cut, remaining: rem, template: res.template });
    } catch {
      /* الطباعة اختيارية بعد نجاح القص */
    }
  };

  const doPrint = async () => {
    if (!labels) return;
    setPrinting(true);
    try {
      const rolls = [
        ...repeatRollLabel(labels.cut, cutCopies),
        ...(labels.remaining ? repeatRollLabel(labels.remaining, remainingCopies) : []),
      ];
      if (!rolls.length) {
        showToast({ type: 'warning', message: t('chooseCopies') });
        return;
      }
      const r = await printRollLabels(rolls, { log: { source: 'ROLL_CUT' }, template: labels.template });
      showToast({ type: r.ok ? 'success' : 'error', message: r.ok ? t('printSent') : r.error || t('printFailed') });
    } catch (e) {
      showToast({ type: 'error', message: messageOf(e, t('printFailed')) });
    } finally {
      setPrinting(false);
    }
  };

  const printBatch = async (which: 'cuts' | 'remaining') => {
    if (!batchDone) return;
    const list = which === 'cuts' ? batchDone.cuts : batchDone.remaining;
    const copies = Math.max(0, Math.min(99, Math.floor(which === 'cuts' ? batchCutCopies : batchRemainingCopies) || 0));
    if (!list.length) return;
    if (!copies) { showToast({ type: 'warning', message: t('chooseCopies') }); return; }
    setBatchPrinting(which);
    try {
      const r = await printRollLabels(list.flatMap((l) => repeatRollLabel(l, copies)), { log: { source: 'ROLL_CUT' }, template: batchDone.template });
      showToast({ type: r.ok ? 'success' : 'error', message: r.ok ? t('printSent') : r.error || t('printFailed') });
    } catch (e) {
      showToast({ type: 'error', message: messageOf(e, t('printFailed')) });
    } finally {
      setBatchPrinting(null);
    }
  };

  const submitPricing = async () => {
    const p = Number(pricingValue);
    if (!pricing || !(p > 0) || saving) return;
    setSaving(true);
    try {
      const r = await priceRollCut(pricing.id, { unitPrice: p, currencyCode: currency });
      showToast({ type: 'success', message: t('priced', { invoice: r.invoice.invoiceNo }) });
      setPricing(null);
      window.dispatchEvent(new Event('clotex:pricing-queue-changed'));
      void refreshLog(logSearch);
    } catch (e) {
      showToast({ type: 'error', message: messageOf(e, t('cutFailed')) });
    } finally {
      setSaving(false);
    }
  };

  const reprint = async (item: RollCutLogItem) => {
    await loadLabels(item.original_roll_id, item.cut_piece_roll_id);
    const currentPieceLen =
      item.cut_piece_status === 'AVAILABLE' && Number(item.cut_piece_length_m) > 0
        ? Number(item.cut_piece_length_m)
        : Number(item.cut_length_m);
    setResult({
      pricingStatus: item.pricing_status === 'PRICED' ? 'PRICED' : 'PENDING',
      invoice: item.sales_invoice_id && item.sales_invoice_no ? { id: item.sales_invoice_id, invoiceNo: item.sales_invoice_no } : null,
      originalRoll: { id: item.original_roll_id, barcode: item.original_barcode, remainingLengthM: Number(item.original_length_after_m) },
      cutPiece: { id: item.cut_piece_roll_id, barcode: item.cut_barcode, lengthM: currentPieceLen },
      cutLogId: item.id,
      unit: item.unit ?? 'meter',
    });
    setRoll(null);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const unitOf = (unit?: string) => units[unit === 'kg' ? 1 : 0];
  const qty = (value: number, unit?: string) => <span className="whitespace-nowrap"><bdi dir="ltr">{num(value)}</bdi> {unitOf(unit)}</span>;
  const unit = roll && isKg(roll) ? 'kg' : 'meter';
  const inBatch = roll ? batchCutOf(roll.id) : 0;
  const batchTotals = batch.reduce((sum, b) => { sum[isKg(b.roll) ? 1 : 0] += b.cutLengthM; return sum; }, [0, 0]);
  const currencySelect = (
    <label className="block min-w-0">
      <span className={entryLabelClass}>{t('currency')}</span>
      <select value={currency} onChange={(e) => setCurrency(e.target.value)} className={entryFieldClass()}>
        {[...new Set(['USD', currency, ...rates.filter((r) => r.is_active).map((r) => r.currency_code)])].map((code) => <option key={code} value={code}>{code}</option>)}
      </select>
    </label>
  );

  return (
    <div className="mx-auto max-w-5xl space-y-3.5" data-nav-skip="">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 basis-[11rem]">
          <h2 className="text-xl font-bold text-[#242333] sm:text-2xl">{t('title')}</h2>
          <p className="text-sm text-[#68657A]">{t('subtitle')}</p>
        </div>
        <div className="flex flex-wrap justify-end gap-2">
          {canStockCut && <Link to="/inventory/stock-cut" data-testid="open-stock-cut" className={SECONDARY}><Scissors className="h-4 w-4" /> {t('stockCut')}</Link>}
          <Link to="/inventory/cut-dispatches" className={SECONDARY}><FileText className="h-4 w-4" /> {t('dispatches')}</Link>
        </div>
      </div>

      <SalesScanBox inputRef={scanRef} onScan={scan.enqueue} pending={scan.pending} stockLoading={false} disabled={saving || batchSaving} />

      {!roll && !result && !batchDone && (
        <section className={`${CARD} flex flex-wrap items-center justify-between gap-3 text-sm font-semibold text-[#68657A]`}>{t(batch.length ? 'scanNext' : 'scanFirst')} <RollBrowseButton disabled={saving} onClick={() => setBrowseOpen(true)} /></section>
      )}

      {roll && (
        <section className={`${CARD} space-y-3.5`} data-testid="cut-form">
          <div className="flex items-start gap-3">
            <div className="min-w-0 flex-1">
              <h3 className="break-words text-lg font-bold text-[#242333]"><bdi>{roll.item_name} <bdi dir="ltr">{displayItemCode(roll.internal_code, roll.supplier_code_item)}</bdi></bdi></h3>
              <p className="break-words text-sm text-[#68657A]"><bdi>{roll.color_name_ar || roll.color_code}</bdi> · <bdi dir="ltr">{roll.barcode}</bdi> · <bdi>{roll.warehouse_name}</bdi></p>
            </div>
            <div className="shrink-0 text-end"><span className="block text-xs font-bold text-[#68657A]">{t('currentLength')}</span><strong className="text-xl font-extrabold text-[#54349A]" data-testid="cut-available">{qty(currentLength, unit)}</strong></div>
            <button type="button" aria-label={t('changeRoll')} title={t('changeRoll')} onClick={clearRoll} className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-[#68657A] hover:bg-[#F8F8FA]"><Trash2 className="h-4 w-4" /></button>
          </div>

          <div className="grid gap-3.5 sm:grid-cols-2">
            <label className="block">
              <span className={entryLabelClass}>{t('cutQty', { unit: unitOf(unit) })}</span>
              <input ref={cutRef} data-testid="cut-length" type="number" inputMode="decimal" min={0} step="any" value={cutLength} onChange={(e) => setCutLength(e.target.value)} dir="ltr" className={`${entryFieldClass(remaining !== null && remaining - inBatch < 0)} !min-h-14 !text-2xl font-extrabold`} />
              {remaining !== null && (
                <span data-testid="cut-remaining" className={`mt-1 block text-sm font-bold ${remaining - inBatch < 0 ? 'text-rose-700' : 'text-emerald-700'}`}>
                  {remaining - inBatch < 0 ? t('exceedsLength') : <>{t('remainingLabel')} {qty(remaining - inBatch, unit)}</>}
                </span>
              )}
            </label>
            {priceNow && (
              <label className="block">
                <span className={entryLabelClass}>{t('priceOf', { unit: unitOf(unit) })}</span>
                <input data-testid="cut-price" type="number" inputMode="decimal" min={0} step="any" value={unitPrice} onChange={(e) => setUnitPrice(e.target.value)} dir="ltr" className={`${entryFieldClass()} !min-h-14 !text-2xl font-extrabold`} />
                <span className="mt-1 block text-sm font-bold text-[#54349A]">{t('invoiceTotal')} <bdi dir="ltr">{num(lineTotal)} {currency}</bdi></span>
              </label>
            )}
            <div className="min-w-0">
              <span className={entryLabelClass}>{t('customer')}</span>
              <SmartPartySearch options={customers} selectedId={customerId} onSelect={(id: string) => setCustomerId(id)} placeholder={t('customerPlaceholder')} />
            </div>
            {currencySelect}
          </div>

          {canPrice
            ? <label className="flex min-h-10 items-center gap-2 text-sm font-bold text-[#242333]"><input type="checkbox" className="h-5 w-5 accent-[#54349A]" checked={deferPricing} onChange={(e) => setDeferPricing(e.target.checked)} /> {t('deferPricing')}</label>
            : <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm font-semibold text-amber-900">{t('pendingNotice')}</p>}
          <EntrySection testId="cut-extra" title={t(priceNow ? 'paymentAndNotes' : 'notes')} hasValue={Boolean(paidAmount || notes)}>
            <div className="grid gap-3.5 sm:grid-cols-2">
              {priceNow && (
                <>
                  <label className="block"><span className={entryLabelClass}>{t('paidAmount')}</span><input type="number" inputMode="decimal" min={0} step="any" value={paidAmount} onChange={(e) => setPaidAmount(e.target.value)} dir="ltr" className={entryFieldClass()} /></label>
                  <label className="block"><span className={entryLabelClass}>{t('cashbox')}</span>
                    <select value={cashboxId} onChange={(e) => setCashboxId(e.target.value)} className={entryFieldClass()}>
                      <option value="">{t('noCashbox')}</option>
                      {cashboxes.map((c) => <option key={c.id} value={c.id}>{c.name} ({c.currency_code})</option>)}
                    </select>
                  </label>
                </>
              )}
              <label className="block sm:col-span-2"><span className={entryLabelClass}>{t('notes')}</span><input value={notes} onChange={(e) => setNotes(e.target.value)} className={entryFieldClass()} /></label>
            </div>
          </EntrySection>
          {inBatch > 0 && <p className="text-sm font-semibold text-amber-800">{t('inBatch')}</p>}
          {!batchOwnerOk && <p role="alert" className="text-sm font-bold text-rose-700">{t('batchOtherOwner')}</p>}
          <div className="flex flex-col gap-2 sm:flex-row">
            <button type="button" data-testid="cut-submit" onClick={() => void submit()} disabled={!canSubmit || inBatch > 0} className={`${PRIMARY} !min-h-12 flex-1`}>
              {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Scissors className="h-4 w-4" />} {t(priceNow ? 'cutAndSell' : 'cutSave')}
            </button>
            <button type="button" data-testid="cut-to-batch" onClick={addToBatch} disabled={!canAddToBatch} className={`${SECONDARY} !min-h-12 flex-1`}><ListPlus className="h-4 w-4" /> {t('addToBatch')}</button>
          </div>
        </section>
      )}

      {batch.length > 0 && (
        <section className={`${CARD} space-y-3`} data-testid="cut-batch">
          <div>
            <h3 className={H3}>{t('batchTitle', { n: batch.length })}</h3>
            <p className="text-sm text-[#68657A]"><bdi className="font-bold text-[#242333]">{customers.find((c) => c.id === batchOwner?.customerId)?.name}</bdi>{batchTotals.map((sum, i) => (sum > 0 ? <React.Fragment key={i}> · {qty(sum, i ? 'kg' : 'meter')}</React.Fragment> : null))}</p>
          </div>
          <ul className="divide-y divide-[#E5E3EB] rounded-xl border border-[#E5E3EB] text-sm">
            {batch.map((b, i) => (
              <li key={`${b.roll.id}-${i}`} className="flex items-center gap-3 py-1.5 pe-1 ps-3">
                <span className="min-w-0 flex-1 break-words"><bdi className="font-bold text-[#242333]">{b.roll.item_name} <bdi dir="ltr">{displayItemCode(b.roll.internal_code, b.roll.supplier_code_item)}</bdi></bdi><span className="block text-[#68657A]"><bdi>{b.roll.color_name_ar || b.roll.color_code}</bdi> · <bdi dir="ltr">{b.roll.barcode}</bdi></span></span>
                <strong className="shrink-0 text-base text-[#242333]">{qty(b.cutLengthM, isKg(b.roll) ? 'kg' : 'meter')}</strong>
                <button type="button" aria-label={t('remove')} disabled={batchSaving} onClick={() => setBatch((prev) => prev.filter((_, j) => j !== i))} className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-[#68657A] hover:bg-[#F8F8FA]"><Trash2 className="h-4 w-4" /></button>
              </li>
            ))}
          </ul>
          {batchOwner && <DeliveryLocationField customerId={batchOwner.customerId} value={batchLocationId} onChange={setBatchLocationId} autoPrimary testId="cut-new-location" className="max-w-sm" />}
          <button type="button" data-testid="cut-batch-submit" onClick={() => void submitBatch()} disabled={batchSaving || !batchOwner} className={`${PRIMARY} !min-h-12 w-full`}>
            {batchSaving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Scissors className="h-4 w-4" />} {t('batchSubmit', { n: batch.length })}
          </button>
          <p className="text-xs text-[#68657A]">{t('batchHint')}</p>
        </section>
      )}

      {batchDone && (
        <section className={`${CARD} space-y-3 !border-emerald-200`} data-testid="cut-batch-done">
          <h3 className={H3}>{t('batchDone')} <bdi dir="ltr">{batchDone.dispatchNo}</bdi></h3>
          <div className="grid gap-3 sm:grid-cols-2">
            {([['cuts', batchDone.cuts, batchCutCopies, setBatchCutCopies], ['remaining', batchDone.remaining, batchRemainingCopies, setBatchRemainingCopies]] as const).map(([which, list, copies, setCopies]) => (
              <div key={which} className="space-y-2 rounded-xl bg-[#F8F8FA] p-3">
                <p className="font-bold text-[#242333]">{t(`batch_${which}`, { n: list.length })}</p>
                <CopiesField label={t('copies')} value={copies} onChange={setCopies} />
                <button type="button" onClick={() => void printBatch(which)} disabled={batchPrinting !== null || !list.length} className={`${SECONDARY} w-full`}>
                  {batchPrinting === which ? <Loader2 className="h-4 w-4 animate-spin" /> : <Printer className="h-4 w-4" />} {t('printStickers')}
                </button>
              </div>
            ))}
          </div>
          <div className="flex flex-col gap-2 sm:flex-row">
            <button type="button" onClick={() => nav(`/inventory/cut-dispatches/${batchDone.dispatchId}`)} className={`${PRIMARY} flex-1`}>{t('openDispatch')}</button>
            <button type="button" onClick={() => { setBatchDone(null); scanRef.current?.focus(); }} className={`${SECONDARY} flex-1`}>{t('newCut')}</button>
          </div>
        </section>
      )}

      {result && (
        <section className={`${CARD} space-y-3 !border-emerald-200`} data-testid="cut-result">
          <h3 className={H3}>{result.invoice ? t('resultTitle', { invoice: result.invoice.invoiceNo }) : t('resultPendingTitle')}</h3>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-2 rounded-xl bg-[#F1EDFA] p-3">
              <p className="text-sm font-bold text-[#54349A]">{t('cutPiece')}</p>
              <p className="flex justify-between gap-3 text-lg font-extrabold text-[#242333]"><bdi dir="ltr">{result.cutPiece.barcode}</bdi> {qty(result.cutPiece.lengthM, result.unit)}</p>
              <CopiesField label={t('copies')} value={cutCopies} onChange={setCutCopies} />
            </div>
            <div className="space-y-2 rounded-xl bg-[#F8F8FA] p-3">
              <p className="text-sm font-bold text-[#68657A]">{t('remainingRoll')}</p>
              <p className="flex justify-between gap-3 text-lg font-extrabold text-[#242333]"><bdi dir="ltr">{result.originalRoll.barcode}</bdi> {qty(result.originalRoll.remainingLengthM, result.unit)}</p>
              {result.originalRoll.remainingLengthM > 0
                ? <CopiesField label={t('copies')} value={remainingCopies} onChange={setRemainingCopies} />
                : <p className="text-sm text-[#68657A]">{t('rollFullySold')}</p>}
            </div>
          </div>
          <div className="flex flex-col gap-2 sm:flex-row">
            <button type="button" onClick={() => void doPrint()} disabled={printing || !labels} className={`${PRIMARY} flex-1`}>{printing ? <Loader2 className="h-4 w-4 animate-spin" /> : <Printer className="h-4 w-4" />} {t('printStickers')}</button>
            <button type="button" onClick={() => { setResult(null); setLabels(null); clearRoll(); }} className={`${SECONDARY} flex-1`}>{t('newCut')}</button>
          </div>
        </section>
      )}

      <section className={CARD} data-testid="cut-log">
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <h3 className={H3}>{t('logTitle')}</h3>
          <form className="ms-auto w-full sm:w-80" onSubmit={(e) => { e.preventDefault(); void refreshLog(logSearch); }}>
            <input type="search" enterKeyHint="search" aria-label={t('logSearchPlaceholder')} placeholder={t('logSearchPlaceholder')} value={logSearch} onChange={(e) => { setLogSearch(e.target.value); if (!e.target.value) void refreshLog(); }} className={entryFieldClass()} />
          </form>
        </div>
        {log.length === 0 && <p className="py-8 text-center text-sm font-semibold text-[#68657A]">{t('logEmpty')}</p>}
        <ul className="divide-y divide-[#E5E3EB]">
          {log.map((item) => (
            <li key={item.id} data-testid="cut-log-row" className="flex flex-wrap items-center gap-x-4 gap-y-1.5 py-2.5 text-sm">
              <div className="min-w-0 flex-1 basis-56">
                <p className="break-words font-bold text-[#242333]"><bdi>{item.item_name}</bdi></p>
                <p className="text-[#68657A]"><bdi dir="ltr">{item.original_barcode}</bdi> · {t('piece')} <bdi dir="ltr" className="font-bold text-[#54349A]">{item.cut_barcode}</bdi></p>
              </div>
              <div className="min-w-0 basis-40">
                <p className="break-words font-bold text-[#242333]"><bdi>{item.customer_name}</bdi></p>
                <p className="text-xs text-[#68657A]"><bdi dir="ltr">{fmtDateTime(new Date(item.created_at))}</bdi></p>
              </div>
              <div className="ms-auto basis-28 text-end">
                <p className="text-base font-extrabold text-[#242333]">{qty(Number(item.cut_length_m), item.unit)}</p>
                <p className="text-xs text-[#68657A]">{t('remainingLabel')} {qty(Number(item.original_length_after_m), item.unit)}</p>
              </div>
              <div className="flex w-full items-center justify-end gap-2 lg:w-72">
                <span className="me-auto flex min-w-0 flex-wrap items-center gap-1.5">
                  {item.sales_invoice_no
                    ? <Link to={`/invoices/statement/${item.sales_invoice_id}`} className="font-bold text-[#54349A] hover:underline"><bdi dir="ltr">{item.sales_invoice_no}</bdi></Link>
                    : item.pricing_status === 'CANCELLED'
                      ? <span data-testid="cut-log-cancelled-badge" className="rounded-full bg-rose-100 px-2.5 py-0.5 text-xs font-bold text-rose-800">{t('cancelledBadge')}</span>
                      : <span className="rounded-full bg-amber-100 px-2.5 py-0.5 text-xs font-bold text-amber-800">{t('pendingBadge')}</span>}
                  {item.cancel_reason && <span className="basis-full break-words text-xs text-[#68657A]">{t('cancelReason')}: <bdi>{item.cancel_reason}</bdi></span>}
                  {item.piece_lifecycle_status === 'VOIDED' && (
                    <span data-testid="cut-log-voided-badge" className="rounded-full bg-rose-100 px-2.5 py-0.5 text-xs font-bold text-rose-800">{t('voidedBadge')}</span>
                  )}
                  {item.piece_lifecycle_status === 'VOIDED_INVOICE' && (
                    <span data-testid="cut-log-voided-invoice-badge" className="rounded-full bg-rose-100 px-2.5 py-0.5 text-xs font-bold text-rose-800">{t('voidedInvoiceBadge')}</span>
                  )}
                  {item.piece_lifecycle_status === 'FULLY_RETURNED' && (
                    <span data-testid="cut-log-returned-badge" className="rounded-full bg-amber-100 px-2.5 py-0.5 text-xs font-bold text-amber-800">{t('fullyReturnedBadge')}</span>
                  )}
                  {item.piece_lifecycle_status === 'PARTIALLY_RETURNED' && (
                    <span data-testid="cut-log-partial-return-badge" className="rounded-full bg-amber-100 px-2.5 py-0.5 text-xs font-bold text-amber-800">
                      {t('partiallyReturnedBadge', { qty: num(Number(item.returned_qty ?? 0)), unit: unitOf(item.unit) })}
                    </span>
                  )}
                  {item.dispatch_id && item.dispatch_no && <Link to={`/inventory/cut-dispatches/${item.dispatch_id}`} className="basis-full text-xs font-bold text-[#54349A] underline"><bdi dir="ltr">{item.dispatch_no}</bdi></Link>}
                </span>
                {item.pricing_status === 'PENDING' && canPrice && !item.dispatch_id && <button type="button" onClick={() => { setPricing(item); setPricingValue(''); }} className={PRIMARY}>{t('priceNow')}</button>}
                {item.pricing_status === 'PENDING' && canCancelCut && !item.other_warehouse && <button type="button" data-testid="cut-log-cancel" aria-label={t('cancelCut')} title={t('cancelCut')} onClick={() => setCancelling(item)} className={`${SECONDARY} !px-3`}><Trash2 className="h-4 w-4" /></button>}
                <button type="button" aria-label={t('reprint')} title={t('reprint')} onClick={() => void reprint(item)} className={`${SECONDARY} !px-3`}><Printer className="h-4 w-4" /></button>
              </div>
            </li>
          ))}
        </ul>
      </section>

      {browseOpen && <RollBrowseSheet query={browseQuery} onQuery={setBrowseQuery} basis="entry" isPicked={() => false} onPick={(found) => { selectRoll(found); setBrowseOpen(false); }} onClose={() => setBrowseOpen(false)} />}
      {cancelling && <CancelCutSheet cut={{ id: cancelling.id, barcode: cancelling.cut_barcode, originalBarcode: cancelling.original_barcode, quantity: `${num(Number(cancelling.cut_length_m))} ${unitOf(cancelling.unit)}` }} onClose={() => setCancelling(null)} onCancelled={() => void refreshLog(logSearch)} />}
      {pricing && (
        <SalesLineSheet title={t('priceTitle', { barcode: pricing.cut_barcode })} testId="cut-pricing" onClose={() => setPricing(null)} onDone={() => void submitPricing()} doneDisabled={saving || !(Number(pricingValue) > 0)} doneLabel={t('confirmPrice')}>
          <p className="mb-3 text-sm text-[#68657A]"><bdi className="font-bold text-[#242333]">{pricing.item_name}</bdi> · <bdi>{pricing.customer_name}</bdi> · {qty(Number(pricing.cut_length_m), pricing.unit)}</p>
          <div className="grid grid-cols-2 gap-3">
            <label className="block"><span className={entryLabelClass}>{t('priceOf', { unit: unitOf(pricing.unit) })}</span><input data-autofocus type="number" inputMode="decimal" min={0} step="any" dir="ltr" value={pricingValue} onChange={(e) => setPricingValue(e.target.value)} className={entryFieldClass()} /></label>
            {currencySelect}
          </div>
          <p className="mt-3 font-bold text-[#54349A]">{t('invoiceTotal')} <bdi dir="ltr">{num(round2(Number(pricing.cut_length_m) * (Number(pricingValue) || 0)))} {currency}</bdi></p>
        </SalesLineSheet>
      )}
    </div>
  );
};
