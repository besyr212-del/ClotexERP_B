import { SmartPartySearch } from '../../components/SmartPartySearch';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { fmtDateTime } from '../../lib/dateFormat';
import { Link, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { ListPlus, Loader2, Printer, Scissors, Search, Trash2 } from 'lucide-react';
import { listFabricRolls, type FabricRollDto } from '../../lib/api/fabricRollsApi';
import { listCustomers, type ApiCustomer } from '../../lib/api/customersApi';
import { listCashboxes, type CashboxDto } from '../../lib/api/cashboxesApi';
import { listExchangeRates, type ExchangeRateDto } from '../../lib/api/exchangeRatesApi';
import {
  cutAndSellRoll,
  cutAndSellBatch,
  listRollCuts,
  priceRollCut,
  type RollCutLogItem,
  type RollCutResult,
} from '../../lib/api/rollCutApi';
import { previewCutLabels, type RollLabelPreviewDto, type LabelTemplateDto } from '../../lib/api/labelsApi';
import { printRollLabels, repeatRollLabel } from '../../lib/printing/printRollLabels';
import { useToast } from '../../components/NonBlockingToast';
import { useCurrencyWithBranchDefault } from '../../hooks/useDefaultCurrency';
import { usePermissions } from '../../hooks/usePermissions';
import { DeliveryLocationField } from '../../components/parties/DeliveryLocationField';

const num = (n: number) => n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export const RollCut: React.FC = () => {
  const { t } = useTranslation('rollCut');
  const { showToast } = useToast();
  const nav = useNavigate();
  const scanRef = useRef<HTMLInputElement>(null);
  // التسعير صلاحية (invoices.price): من لا يملكها يحفظ القص فقط وتبقى الفاتورة معلّقة للمحاسب. الخادم يفرض ذلك أيضاً.
  const { has } = usePermissions();
  const canPrice = has('invoices.price');
  const [deferPricing, setDeferPricing] = useState(false);
  const priceNow = canPrice && !deferPricing;
  const [pricingId, setPricingId] = useState<string | null>(null);
  const [pricingValue, setPricingValue] = useState('');

  const [scan, setScan] = useState('');
  const [looking, setLooking] = useState(false);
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

  const [result, setResult] = useState<RollCutResult | null>(null);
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
    scanRef.current?.focus();
  }, []);

  const refreshLog = useCallback(async (search?: string) => {
    try {
      setLog(await listRollCuts({ search, limit: 100 }));
    } catch {
      /* السجل غير حرِج */
    }
  }, []);

  const currentLength = roll ? Number(roll.length_m) : 0;
  const cutNum = Number(cutLength);
  const remaining = useMemo(() => {
    if (!roll || !Number.isFinite(cutNum) || cutNum <= 0) return null;
    return Math.round((currentLength - cutNum) * 100) / 100;
  }, [roll, cutNum, currentLength]);

  const lineTotal = useMemo(() => {
    const p = Number(unitPrice);
    if (!Number.isFinite(cutNum) || !Number.isFinite(p)) return 0;
    return Math.round(cutNum * p * 100) / 100;
  }, [cutNum, unitPrice]);

  const resetForm = () => {
    setRoll(null);
    setScan('');
    setCutLength('');
    setUnitPrice('');
    setPaidAmount('');
    setNotes('');
    setResult(null);
    setLabels(null);
    scanRef.current?.focus();
  };

  const lookup = async () => {
    const code = scan.trim();
    if (!code) return;
    setLooking(true);
    setRoll(null);
    setResult(null);
    setLabels(null);
    try {
      const res = await listFabricRolls({ barcode: code, pageSize: 10 });
      const exact = res.data.find((r) => r.barcode === code) ?? res.data[0] ?? null;
      if (!exact) {
        showToast({ type: 'warning', message: t('notFound') });
        return;
      }
      if (exact.status !== 'AVAILABLE' && exact.status !== 'RESERVED') {
        showToast({ type: 'warning', message: t('notAvailable') });
      }
      setRoll(exact);
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : t('lookupFailed') });
    } finally {
      setLooking(false);
    }
  };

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
        ...((roll as { entry_basis?: string }).entry_basis === 'WEIGHT' ? { unit: 'kg' as const } : {}),
        customerId,
        ...(priceNow ? { unitPrice: Number(unitPrice) } : { deferPricing: true }),
        currencyCode: currency,
        paidAmount: priceNow && paidAmount ? Number(paidAmount) : 0,
        cashboxId: priceNow ? cashboxId || null : null,
        notes: notes || null,
      });
      setResult(res);
      showToast({ type: 'success', message: res.invoice ? t('cutDone', { invoice: res.invoice.invoiceNo }) : t('cutSavedPending') });
      void refreshLog(logSearch);
      await loadLabels(res.originalRoll.id, res.cutPiece.id);
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : t('cutFailed') });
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
    setRoll(null);
    setScan('');
    setCutLength('');
    setUnitPrice('');
    scanRef.current?.focus();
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
      showToast({ type: 'success', message: `أُنشئت الإرسالية ${out.dispatch.dispatchNo} (${out.results.length} قصة) — سعّرها من داخلها.` });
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
      showToast({ type: 'error', message: e instanceof Error ? e.message : t('cutFailed') });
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
      showToast({ type: 'error', message: e instanceof Error ? e.message : t('printFailed') });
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
      showToast({ type: 'error', message: e instanceof Error ? e.message : t('printFailed') });
    } finally {
      setBatchPrinting(null);
    }
  };

  const submitPricing = async (item: RollCutLogItem) => {
    const p = Number(pricingValue);
    if (!(p > 0)) return;
    try {
      const r = await priceRollCut(item.id, { unitPrice: p, currencyCode: currency });
      showToast({ type: 'success', message: t('priced', { invoice: r.invoice.invoiceNo }) });
      setPricingId(null);
      setPricingValue('');
      void refreshLog(logSearch);
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : t('cutFailed') });
    }
  };

  const reprint = async (item: RollCutLogItem) => {
    await loadLabels(item.original_roll_id, item.cut_piece_roll_id);
    setResult({
      pricingStatus: item.pricing_status,
      invoice: item.sales_invoice_id && item.sales_invoice_no ? { id: item.sales_invoice_id, invoiceNo: item.sales_invoice_no } : null,
      originalRoll: { id: item.original_roll_id, barcode: item.original_barcode, remainingLengthM: Number(item.original_length_after_m) },
      cutPiece: { id: item.cut_piece_roll_id, barcode: item.cut_barcode, lengthM: Number(item.cut_length_m) },
      cutLogId: item.id,
    });
    setRoll(null);
    showToast({ type: 'success', message: t('reprintReady') });
  };

  return (
    <div className="p-6 space-y-6" dir="rtl">
      <div className="flex items-center gap-3">
        <div className="w-11 h-11 rounded-xl bg-violet-100 flex items-center justify-center text-violet-700">
          <Scissors className="w-6 h-6" />
        </div>
        <div>
          <h1 className="text-2xl font-bold text-slate-900">{t('title')}</h1>
          <p className="text-sm text-slate-500">{t('subtitle')}</p>
        </div>
      </div>

      <section className="bg-white rounded-xl border border-slate-200 shadow-sm p-5 space-y-4">
        <div className="flex gap-2">
          <input
            ref={scanRef}
            value={scan}
            onChange={(e) => setScan(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && void lookup()}
            placeholder={t('scanPlaceholder')}
            className="flex-1 rounded-lg border border-slate-300 px-3 py-2.5 text-sm font-mono"
            dir="ltr"
          />
          <button
            type="button"
            onClick={() => void lookup()}
            disabled={looking}
            className="inline-flex items-center gap-2 rounded-lg bg-slate-900 px-4 py-2.5 text-sm font-bold text-white hover:bg-black disabled:opacity-50"
          >
            {looking ? <Loader2 className="w-4 h-4 animate-spin" /> : <Search className="w-4 h-4" />}
            {t('lookup')}
          </button>
        </div>

        {roll && (() => {
          const isKgRoll = (roll as { entry_basis?: string }).entry_basis === 'WEIGHT';
          const uLabel = isKgRoll ? 'كغ' : 'م';
          return (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="rounded-lg border border-slate-200 bg-slate-50 p-4 space-y-1 text-sm">
              {isKgRoll && <div className="rounded bg-amber-50 px-2 py-1 text-xs font-bold text-amber-800">توب مُدخل بالكيلو — القص والسعر بالكيلوغرام</div>}
              <div className="flex justify-between"><span className="text-slate-500">{t('barcode')}</span><b className="font-mono" dir="ltr">{roll.barcode}</b></div>
              <div className="flex justify-between"><span className="text-slate-500">{t('item')}</span><b>{roll.item_name || '—'}</b></div>
              <div className="flex justify-between"><span className="text-slate-500">{t('color')}</span><b>{roll.color_name_ar || roll.color_code || '—'}</b></div>
              <div className="flex justify-between"><span className="text-slate-500">{t('warehouse')}</span><b>{roll.warehouse_name || '—'}</b></div>
              <div className="flex justify-between"><span className="text-slate-500">{isKgRoll ? 'الوزن المتاح (كغ)' : t('currentLength')}</span><b className="text-indigo-700">{num(currentLength)} {uLabel}</b></div>
              <div className="flex justify-between"><span className="text-slate-500">{t('status')}</span><b>{roll.status}</b></div>
            </div>

            <div className="space-y-3">
              <label className="block">
                <span className="text-xs font-bold text-slate-600">{isKgRoll ? 'كمية القص (كغ)' : t('cutLength')}</span>
                <input type="number" min={0} step={0.01} value={cutLength} onChange={(e) => setCutLength(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" dir="ltr" />
                {remaining !== null && (
                  <span className={`mt-1 block text-xs font-bold ${remaining < 0 ? 'text-rose-600' : 'text-emerald-700'}`}>
                    {remaining < 0 ? (isKgRoll ? 'الوزن المطلوب يتجاوز المتاح' : t('exceedsLength')) : (isKgRoll ? `المتبقي بعد القص: ${num(remaining)} كغ` : t('remainingAfter', { value: num(remaining) }))}
                  </span>
                )}
              </label>
              <div className="grid grid-cols-2 gap-3">
                <label className="block">
                  <span className="text-xs font-bold text-slate-600">{t('customer')}</span>
                  <SmartPartySearch options={customers} selectedId={customerId} onSelect={(id: string) => { setCustomerId(id); }} placeholder={"—"} className="min-w-[180px]" />
                </label>
                {priceNow && (<>
                <label className="block">
                  <span className="text-xs font-bold text-slate-600">{isKgRoll ? 'سعر الكيلو' : t('unitPrice')}</span>
                  <input type="number" min={0} step={0.01} value={unitPrice} onChange={(e) => setUnitPrice(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" dir="ltr" />
                </label>
                </>)}
                <label className="block">
                  <span className="text-xs font-bold text-slate-600">{t('currency')}</span>
                  <select value={currency} onChange={(e) => setCurrency(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-slate-300 px-2 py-2 text-sm">
                    <option value="USD">USD</option>
                    {rates.filter((r) => r.currency_code !== 'USD' && r.is_active).map((r) => (
                      <option key={r.currency_code} value={r.currency_code}>{r.currency_code}</option>
                    ))}
                  </select>
                </label>
                {priceNow && (<>
                <label className="block">
                  <span className="text-xs font-bold text-slate-600">{t('paidAmount')}</span>
                  <input type="number" min={0} step={0.01} value={paidAmount} onChange={(e) => setPaidAmount(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" dir="ltr" />
                </label>
                <label className="block col-span-2">
                  <span className="text-xs font-bold text-slate-600">{t('cashbox')}</span>
                  <select value={cashboxId} onChange={(e) => setCashboxId(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-slate-300 px-2 py-2 text-sm">
                    <option value="">{t('noCashbox')}</option>
                    {cashboxes.map((c) => <option key={c.id} value={c.id}>{c.name} ({c.currency_code})</option>)}
                  </select>
                </label>
                </>)}
              </div>
              {canPrice && (
                <label className="flex items-center gap-2 text-xs font-bold text-slate-600">
                  <input type="checkbox" checked={deferPricing} onChange={(e) => setDeferPricing(e.target.checked)} />
                  {t('deferPricing')}
                </label>
              )}
              {priceNow ? (
                <div className="flex items-center justify-between rounded-lg bg-indigo-50 px-3 py-2 text-sm">
                  <span className="font-bold text-slate-700">{t('invoiceTotal')}</span>
                  <b className="text-indigo-700">{num(lineTotal)} {currency}</b>
                </div>
              ) : (
                <div className="rounded-lg bg-amber-50 px-3 py-2 text-xs font-bold text-amber-800">{t('pendingNotice')}</div>
              )}
              <button type="button" onClick={() => void submit()} disabled={!canSubmit}
                className="w-full inline-flex items-center justify-center gap-2 rounded-lg bg-violet-600 px-4 py-2.5 text-sm font-bold text-white hover:bg-violet-700 disabled:opacity-50">
                {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Scissors className="w-4 h-4" />}
                {priceNow ? t('cutAndSell') : t('cutSave')}
              </button>
              <button type="button" onClick={addToBatch} disabled={!canAddToBatch}
                className="w-full inline-flex items-center justify-center gap-2 rounded-lg border border-violet-300 bg-white px-4 py-2.5 text-sm font-bold text-violet-700 hover:bg-violet-50 disabled:opacity-50">
                <ListPlus className="w-4 h-4" />
                إضافة إلى إرسالية قص هذا الزبون (خامة أخرى)
              </button>
              {!batchOwnerOk && <p className="text-xs font-bold text-rose-700">القائمة الحالية لزبون/عملة مختلفين — نفّذها أو أفرغها أولاً.</p>}
            </div>
          </div>
          );
        })()}
      </section>

      {batch.length > 0 && (
        <section className="bg-white rounded-xl border border-violet-200 shadow-sm p-5 space-y-3">
          <h2 className="font-bold text-slate-900">إرسالية قص جديدة ({batch.length}) — {customers.find((c) => c.id === batchOwner?.customerId)?.name ?? '—'}</h2>
          <div className="overflow-x-auto rounded-lg border">
            <table className="min-w-full text-sm">
              <thead className="bg-slate-50 text-xs text-slate-600">
                <tr><th className="p-2 text-right">الباركود</th><th className="p-2 text-right">الخامة</th><th className="p-2 text-right">اللون</th><th className="p-2 text-right">طول القص (م)</th><th className="p-2" /></tr>
              </thead>
              <tbody>
                {batch.map((b, i) => (
                  <tr key={`${b.roll.id}-${i}`} className="border-t">
                    <td className="p-2 font-mono" dir="ltr">{b.roll.barcode}</td>
                    <td className="p-2">{b.roll.item_name ?? '—'}</td>
                    <td className="p-2">{b.roll.color_name_ar ?? b.roll.color_code ?? '—'}</td>
                    <td className="p-2 font-mono">{num(b.cutLengthM)}</td>
                    <td className="p-2"><button type="button" aria-label="إزالة" onClick={() => setBatch((prev) => prev.filter((_, j) => j !== i))} className="rounded border p-1 hover:bg-slate-50"><Trash2 className="h-4 w-4" /></button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {batchOwner && <DeliveryLocationField customerId={batchOwner.customerId} value={batchLocationId} onChange={setBatchLocationId} autoPrimary testId="cut-new-location" className="max-w-sm" />}
          <p className="text-xs text-slate-500">تُنشأ إرسالية واحدة بكل القصات (إن فشلت قصة تُلغى كلها) ويُخصم المخزون الآن، ثم تُسعَّر من داخل الإرسالية بفاتورة بيع واحدة (سعر لكل خامة ولون)، ويبقى سجل القص بلا تسعير.</p>
          <button type="button" onClick={() => void submitBatch()} disabled={batchSaving || !batchOwner}
            className="inline-flex items-center gap-2 rounded-lg bg-violet-600 px-5 py-2.5 text-sm font-bold text-white hover:bg-violet-700 disabled:opacity-50">
            {batchSaving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Scissors className="w-4 h-4" />}
            إنشاء إرسالية القص ({batch.length})
          </button>
        </section>
      )}

      {batchDone && (
        <section className="bg-white rounded-xl border border-emerald-200 shadow-sm p-5 space-y-3">
          <h2 className="font-bold text-slate-900">تم القص الجماعي — الإرسالية {batchDone.dispatchNo}</h2>
          <p className="text-sm text-slate-600">القطع المقصوصة: {batchDone.cuts.length}، الأثواب المتبقية: {batchDone.remaining.length}</p>
          <div className="flex flex-wrap gap-4 text-xs font-bold text-slate-600">
            <label>نسخ لكل قطعة مقصوصة
              <input type="number" min={0} max={99} value={batchCutCopies} onChange={(e) => setBatchCutCopies(Number(e.target.value))}
                className="mt-1 block w-24 rounded-lg border border-slate-300 px-2 py-1.5 text-sm" dir="ltr" />
            </label>
            <label>نسخ لكل ثوب متبقٍّ
              <input type="number" min={0} max={99} value={batchRemainingCopies} onChange={(e) => setBatchRemainingCopies(Number(e.target.value))}
                className="mt-1 block w-24 rounded-lg border border-slate-300 px-2 py-1.5 text-sm" dir="ltr" />
            </label>
          </div>
          <div className="flex flex-wrap gap-2">
            <button type="button" onClick={() => void printBatch('cuts')} disabled={batchPrinting !== null || !batchDone.cuts.length}
              className="inline-flex items-center gap-2 rounded-lg bg-slate-900 px-4 py-2.5 text-sm font-bold text-white hover:bg-black disabled:opacity-50">
              {batchPrinting === 'cuts' ? <Loader2 className="w-4 h-4 animate-spin" /> : <Printer className="w-4 h-4" />}
              طباعة ستيكرات القطع المقصوصة ({batchDone.cuts.length})
            </button>
            <button type="button" onClick={() => void printBatch('remaining')} disabled={batchPrinting !== null || !batchDone.remaining.length}
              className="inline-flex items-center gap-2 rounded-lg border border-slate-300 px-4 py-2.5 text-sm font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-50">
              {batchPrinting === 'remaining' ? <Loader2 className="w-4 h-4 animate-spin" /> : <Printer className="w-4 h-4" />}
              طباعة ستيكرات الأثواب المتبقية ({batchDone.remaining.length})
            </button>
            <button type="button" onClick={() => nav(`/inventory/cut-dispatches/${batchDone.dispatchId}`)}
              className="inline-flex items-center gap-2 rounded-lg border border-emerald-300 bg-emerald-50 px-4 py-2.5 text-sm font-bold text-emerald-800 hover:bg-emerald-100">
              فتح الإرسالية للتسعير
            </button>
            <button type="button" onClick={() => setBatchDone(null)}
              className="rounded-lg border border-slate-300 px-4 py-2.5 text-sm font-bold text-slate-600 hover:bg-slate-50">إغلاق</button>
          </div>
        </section>
      )}

      {result && (
        <section className="bg-white rounded-xl border border-emerald-200 shadow-sm p-5 space-y-4">
          <h2 className="font-bold text-slate-900">{result.invoice ? t('resultTitle', { invoice: result.invoice.invoiceNo }) : t('resultPendingTitle')}</h2>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="rounded-lg border border-violet-200 bg-violet-50 p-4">
              <p className="text-xs font-bold text-violet-700">{t('cutPiece')}</p>
              <p className="font-mono font-bold text-lg" dir="ltr">{result.cutPiece.barcode}</p>
              <p className="text-sm text-slate-600">{num(result.cutPiece.lengthM)} {(result as { unit?: string }).unit === 'kg' || (roll as { entry_basis?: string } | null)?.entry_basis === 'WEIGHT' ? 'كغ' : 'م'}</p>
              <label className="mt-2 block text-xs font-bold text-slate-600">{t('copies')}
                <input type="number" min={0} max={99} value={cutCopies} onChange={(e) => setCutCopies(Number(e.target.value))}
                  className="mt-1 w-24 rounded-lg border border-slate-300 px-2 py-1.5 text-sm" dir="ltr" />
              </label>
            </div>
            <div className="rounded-lg border border-slate-200 bg-slate-50 p-4">
              <p className="text-xs font-bold text-slate-500">{t('remainingRoll')}</p>
              <p className="font-mono font-bold text-lg" dir="ltr">{result.originalRoll.barcode}</p>
              <p className="text-sm text-slate-600">{num(result.originalRoll.remainingLengthM)} {(result as { unit?: string }).unit === 'kg' || (roll as { entry_basis?: string } | null)?.entry_basis === 'WEIGHT' ? 'كغ' : 'م'}</p>
              {result.originalRoll.remainingLengthM > 0 ? (
                <label className="mt-2 block text-xs font-bold text-slate-600">{t('copies')}
                  <input type="number" min={0} max={99} value={remainingCopies} onChange={(e) => setRemainingCopies(Number(e.target.value))}
                    className="mt-1 w-24 rounded-lg border border-slate-300 px-2 py-1.5 text-sm" dir="ltr" />
                </label>
              ) : (
                <p className="mt-2 text-xs text-slate-400">{t('rollFullySold')}</p>
              )}
            </div>
          </div>
          <div className="flex gap-2">
            <button type="button" onClick={() => void doPrint()} disabled={printing || !labels}
              className="inline-flex items-center gap-2 rounded-lg bg-slate-900 px-4 py-2.5 text-sm font-bold text-white hover:bg-black disabled:opacity-50">
              {printing ? <Loader2 className="w-4 h-4 animate-spin" /> : <Printer className="w-4 h-4" />}
              {t('printStickers')}
            </button>
            <button type="button" onClick={resetForm}
              className="inline-flex items-center gap-2 rounded-lg border border-slate-300 px-4 py-2.5 text-sm font-bold text-slate-700 hover:bg-slate-50">
              {t('newCut')}
            </button>
          </div>
        </section>
      )}

      <section className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
        <div className="p-4 border-b border-slate-100 flex items-center justify-between gap-3">
          <h3 className="font-bold text-slate-900">{t('logTitle')}</h3>
          <div className="flex gap-2">
            <input value={logSearch} onChange={(e) => setLogSearch(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && void refreshLog(logSearch)}
              placeholder={t('logSearchPlaceholder')} className="rounded-lg border border-slate-300 px-3 py-2 text-sm max-w-xs" />
            <button type="button" onClick={() => void refreshLog(logSearch)}
              className="rounded-lg border border-slate-200 px-3 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50">{t('refresh')}</button>
          </div>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-slate-50 text-slate-600">
              <tr>
                <th className="p-3 text-right font-bold">{t('colInvoice')}</th>
                <th className="p-3 text-right font-bold">العميل</th>
                <th className="p-3 text-right font-bold">{t('colItem')}</th>
                <th className="p-3 text-right font-bold">{t('colOriginal')}</th>
                <th className="p-3 text-right font-bold">{t('colCut')}</th>
                <th className="p-3 text-right font-bold">{t('colCutLen')}</th>
                <th className="p-3 text-right font-bold">{t('colRemaining')}</th>
                <th className="p-3 text-right font-bold">{t('colDate')}</th>
                <th className="p-3 text-right font-bold">{t('colActions')}</th>
              </tr>
            </thead>
            <tbody>
              {log.length === 0 && (
                <tr><td colSpan={9} className="p-6 text-center text-slate-500">{t('logEmpty')}</td></tr>
              )}
              {log.map((item) => (
                <tr key={item.id} className="border-t border-slate-100 hover:bg-slate-50/70">
                  <td className="p-3 font-mono font-bold" dir="ltr">{item.sales_invoice_no ?? <span className="rounded bg-amber-100 px-2 py-0.5 text-xs font-sans text-amber-800">{t('pendingBadge')}</span>}</td>
                  <td className="p-3 font-bold">{item.customer_name || '—'}{item.dispatch_id && item.dispatch_no ? <Link to={`/inventory/cut-dispatches/${item.dispatch_id}`} className="mt-0.5 block font-mono text-xs font-normal text-violet-700 underline" dir="ltr">{item.dispatch_no}</Link> : null}</td>
                  <td className="p-3">{item.item_name || '—'}</td>
                  <td className="p-3 font-mono" dir="ltr">{item.original_barcode}</td>
                  <td className="p-3 font-mono text-violet-700" dir="ltr">{item.cut_barcode}</td>
                  <td className="p-3">{num(Number(item.cut_length_m))} {(item as { unit?: string; entry_basis?: string }).unit === 'kg' || (item as { entry_basis?: string }).entry_basis === 'WEIGHT' ? 'كغ' : 'م'}</td>
                  <td className="p-3">{num(Number(item.original_length_after_m))} {(item as { unit?: string; entry_basis?: string }).unit === 'kg' || (item as { entry_basis?: string }).entry_basis === 'WEIGHT' ? 'كغ' : 'م'}</td>
                  <td className="p-3 text-xs text-slate-500">{fmtDateTime(new Date(item.created_at))}</td>
                  <td className="p-3">
                    <button type="button" onClick={() => void reprint(item)}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-bold text-slate-700 hover:bg-white">
                      <Printer className="w-3.5 h-3.5" />{t('reprint')}
                    </button>
                    {item.pricing_status === 'PENDING' && canPrice && !item.dispatch_id && (
                      pricingId === item.id ? (
                        <span className="ms-2 inline-flex items-center gap-1">
                          <input type="number" min={0} step={0.01} value={pricingValue} onChange={(e) => setPricingValue(e.target.value)}
                            placeholder={`${t('unitPrice')} (${currency})`} className="w-28 rounded-lg border border-slate-300 px-2 py-1 text-xs" dir="ltr" />
                          <button type="button" onClick={() => void submitPricing(item)} className="rounded-lg bg-emerald-600 px-2.5 py-1.5 text-xs font-bold text-white">{t('confirmPrice')}</button>
                        </span>
                      ) : (
                        <button type="button" onClick={() => { setPricingId(item.id); setPricingValue(''); }}
                          className="ms-2 rounded-lg bg-amber-500 px-2.5 py-1.5 text-xs font-bold text-white">{t('priceNow')}</button>
                      )
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
};
