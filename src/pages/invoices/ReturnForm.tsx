import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowRight, Check, FileSearch, ListPlus, Plus } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { DateInput } from '../../components/common/DateInput';
import { BranchCurrencyUnknownNotice } from '../../components/common/BranchCurrencyUnknownNotice';
import { ReturnSourcePicker, findReturnSources } from '../../components/invoices/ReturnSourcePicker';
import {
  EntrySection,
  entryFieldClass,
  entryLabelClass,
  SalesGroupSummary,
  SalesLineSheet,
  SalesRollList,
  SalesScanBox,
  SalesTotalsBar,
} from '../../components/invoices/SalesEntryLayout';
import { formatNumber } from '../../components/invoices/StatementView';
import { setLauncherDock } from '../../lib/launcherDock';
import { useToast } from '../../components/NonBlockingToast';
import { SmartPartySearch } from '../../components/SmartPartySearch';
import { PartyStatementButton } from '../../components/workspace/PartyStatementPanel';
import { useDefaultCurrency } from '../../hooks/useDefaultCurrency';
import { fetchMe } from '../../lib/api/authApi';
import { ApiRequestError } from '../../lib/api/client';
import { listCustomers, type ApiCustomer } from '../../lib/api/customersApi';
import { listExchangeRates, type ExchangeRateDto, type SupportedCurrencyCode } from '../../lib/api/exchangeRatesApi';
import {
  confirmReturn,
  createReturn,
  deleteReturn,
  getReturn,
  getSourceInvoiceForReturn,
  updateReturn,
  type ReturnInvoiceDetail,
  type ReturnType,
  type SourceInvoiceForReturn,
  type SourceInvoiceLineForReturn,
} from '../../lib/api/returnsApi';
import { listSuppliers, type ApiSupplier } from '../../lib/api/suppliersApi';
import { todayYmd } from '../../lib/businessDate';
import { getCurrencyName, normalizeExchangeRate, SUPPORTED_CURRENCIES } from '../../lib/currency';
import { calculateFabricInvoiceSummary } from '../../lib/fabricInvoiceSummary';
import { displayImportedColorCode, displayImportedColorName, displayInventoryMaterialCode, displayItemCode } from '../../lib/importDisplay';
import { labelSettlement } from '../../lib/invoices/returnDocument';
import {
  availableOf,
  itemProblem,
  metersOf,
  quantityOf,
  returnLines,
  returnTotals,
  unitOfLine,
  weightOf,
  type ReturnItem,
  type ReturnUnit,
  type SourceAmounts,
} from '../../lib/invoices/returnDraft';
import { canSeeReturnMoneyUser } from '../../lib/priceAccess';
import { normalizeReturnCurrency, resolveBranchDefaultReturnCurrency, resolveDraftReturnCurrency, resolveLinkedReturnCurrency, resolveRateForCurrency } from '../../lib/returnInvoiceCurrency';
import { fetchRollForScan, isCartelaBarcode, normalizeScannedPayload, parseRollIdentityQrPayload, playWarningBeep } from '../../lib/rollScan';
import { useUnsavedChanges } from '../../lib/smartBack';
import { useScanQueue, type ScanOutcome } from '../../lib/useScanQueue';

const LIST_PATH = '/invoices/returns';
const CARD = 'rounded-xl border border-[#E5E3EB] bg-white p-3.5';
const LINK_BTN = 'inline-flex min-h-10 items-center gap-1.5 rounded-lg bg-[#F1EDFA] px-3 text-sm font-bold text-[#54349A] hover:bg-[#E4DCF5] disabled:opacity-50';

const errMsg = (e: unknown, fallback: string) => (e instanceof ApiRequestError || e instanceof Error ? e.message : fallback);
let itemKey = 0;
/** سبب عدم إرجاع التوب للمورّد الآن. */
const blockedKey = (status: string) => (status === 'RESERVED' ? 'form.blockedReserved' : status === 'AT_EXTERNAL_JOB' ? 'form.blockedExternal' : status === 'SOLD' ? 'form.blockedSold' : 'form.blockedOther');
const nextKey = () => ++itemKey;

interface Source { id: string; no: string; partyId: string; amounts: SourceAmounts; currency: { currency_code?: string; exchange_rate_to_usd?: string | number }; lines: SourceInvoiceLineForReturn[] }

const toSource = (type: ReturnType, id: string, { header, lines }: SourceInvoiceForReturn): Source => {
  const h = header as Record<string, string | number | null | undefined>;
  return {
    id,
    no: String(h.invoice_no ?? ''),
    partyId: String((type === 'SALES_RETURN' ? h.customer_id : h.supplier_id) ?? ''),
    amounts: { subtotal: Number(h.subtotal) || 0, discountTotal: Number(h.discount_total) || 0, taxTotal: Number(h.tax_total) || 0 },
    currency: { currency_code: h.currency_code ? String(h.currency_code) : undefined, exchange_rate_to_usd: h.exchange_rate_to_usd ?? undefined },
    lines,
  };
};
const loadSource = async (type: ReturnType, id: string, excludeReturnId?: string | null) =>
  toSource(type, id, (await getSourceInvoiceForReturn(type === 'SALES_RETURN' ? 'sales' : 'purchase', id, excludeReturnId)).data);

const fromSourceLine = (line: SourceInvoiceLineForReturn, quantity: number): ReturnItem => ({
  key: nextKey(), source: line, description: line.description, name: line.item_name ?? line.description, code: displayItemCode(line.internal_code, line.supplier_code) || '',
  color: displayImportedColorName(line.color_name_ar) || '', barcode: line.barcode ?? '', unit: unitOfLine(line.unit), quantity: String(quantity),
  unitPrice: String(line.unit_price), reason: '', rollRef: line.fabric_roll_id ?? '',
});

const manualItem = (patch: Partial<ReturnItem> = {}): ReturnItem => ({
  key: nextKey(), source: null, description: '', name: '', code: '', color: '', barcode: '', unit: 'meter', quantity: '', unitPrice: '', reason: '', rollRef: '', ...patch,
});

const fromDraft = (draft: ReturnInvoiceDetail, source: Source | null): ReturnItem[] => draft.lines.map((line) => {
  const sourceLine = source?.lines.find((s) => s.id === (line.original_sales_invoice_line_id || line.original_purchase_invoice_line_id));
  const saved = { quantity: String(Number(line.quantity) || 0), reason: line.return_reason ?? '', rollRef: line.fabric_roll_id ?? '', barcode: line.roll_barcode ?? '' };
  if (sourceLine) {
    const item = fromSourceLine(sourceLine, 0);
    return { ...item, ...saved, rollRef: saved.rollRef || item.rollRef, barcode: saved.barcode || item.barcode };
  }
  return {
    ...saved, key: nextKey(), source: null, description: line.description, name: line.item_name || line.description,
    code: displayItemCode(line.item_internal_code, line.item_supplier_code) || '', color: [displayImportedColorName(line.color_name), displayImportedColorCode(line.color_code)].filter(Boolean).join(' '),
    unit: unitOfLine(line.unit), unitPrice: String(Number(line.unit_price) || 0),
  };
});

interface Loaded {
  showMoneyOf: Record<ReturnType, boolean>;
  customers: ApiCustomer[];
  suppliers: ApiSupplier[];
  rates: ExchangeRateDto[];
  draft: ReturnInvoiceDetail | null;
  /** نسخة من مرتجع أُلغي للتعديل: تُحفظ مستنداً جديداً. */
  copy: boolean;
  source: Source | null;
}

const Form = ({
  showMoneyOf,
  customers,
  suppliers,
  rates,
  draft,
  copy,
  source: initialSource,
  branchCurrency,
  branchCurrencyLoaded,
  branchCurrencyLoading,
  onRetryBranchCurrency,
}: Loaded & {
  branchCurrency: SupportedCurrencyCode;
  branchCurrencyLoaded: boolean;
  branchCurrencyLoading: boolean;
  onRetryBranchCurrency: () => void;
}) => {
  const { t } = useTranslation('returns');
  const { t: tEntry } = useTranslation('invoices');
  const { showToast } = useToast();
  const navigate = useNavigate();
  const editId = draft && !copy ? draft.id : null;
  const branchUnknownBlocksNew = !editId && !draft && !branchCurrencyLoaded;

  const [type, setType] = useState<ReturnType>(draft?.return_type ?? 'SALES_RETURN');
  const showMoney = showMoneyOf[type];
  const [external, setExternal] = useState(Boolean(draft && !initialSource));
  const [externalNo, setExternalNo] = useState(draft && !initialSource ? draft.original_invoice_no ?? '' : '');
  const [partyId, setPartyId] = useState(draft?.customer_id || draft?.supplier_id || initialSource?.partyId || '');
  const [source, setSource] = useState(initialSource);
  const [items, setItems] = useState<ReturnItem[]>(() => (draft ? fromDraft(draft, initialSource) : []));
  const [manual, setManual] = useState<{ discount: string | null; tax: string | null }>(() => {
    if (!draft || draft.money_hidden) return { discount: null, tax: null };
    // المحفوظ إن خالف الحصة التلقائية فقد كتبه المستخدم بيده، فيبقى كما هو
    const auto = returnTotals(fromDraft(draft, initialSource), initialSource?.amounts ?? null, { discount: null, tax: null });
    const typed = (saved: string, computed: number) => (Math.abs((Number(saved) || 0) - computed) > 0.005 ? String(Number(saved) || 0) : null);
    return { discount: typed(draft.discount_total, auto.discount), tax: typed(draft.tax_total, auto.tax) };
  });
  const initialCurrency = draft
    ? resolveDraftReturnCurrency(draft, branchCurrency, rates)
    : initialSource ? resolveLinkedReturnCurrency(initialSource.currency, branchCurrency, rates) : resolveBranchDefaultReturnCurrency(branchCurrency, rates);
  const [currency, setCurrency] = useState<SupportedCurrencyCode>(initialCurrency.currencyCode);
  const [rate, setRate] = useState(initialCurrency.exchangeRateToUsd);
  const currencyTouchedRef = useRef(false);
  useEffect(() => {
    if (!branchCurrencyLoaded || draft || sourceRef.current || currencyTouchedRef.current) return;
    const next = resolveBranchDefaultReturnCurrency(branchCurrency, rates);
    setCurrency(next.currencyCode);
    setRate(next.exchangeRateToUsd);
  }, [branchCurrencyLoaded, branchCurrency, draft, rates]);
  const [returnDate, setReturnDate] = useState(draft?.return_date?.slice(0, 10) || todayYmd());
  const [dateInvalid, setDateInvalid] = useState(false);
  const [reason, setReason] = useState(draft?.reason ?? '');
  const [notes, setNotes] = useState(draft?.notes ?? '');
  const settlement = draft?.settlement_type || 'CREDIT_BALANCE';

  const [dirty, setDirty] = useState(copy);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [latestKey, setLatestKey] = useState<number | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [linesOpen, setLinesOpen] = useState(false);
  const [editKey, setEditKey] = useState<number | null>(null);
  const scanRef = useRef<HTMLInputElement | null>(null);
  useUnsavedChanges(dirty && !saving);

  /** أحدث نسخة فوراً: المسح التالي في الطابور يقرأها قبل إعادة الرسم. */
  const itemsRef = useRef(items);
  const applyItems = (next: ReturnItem[]) => { itemsRef.current = next; setItems(next); setDirty(true); };
  const sourceRef = useRef(source);
  const isSales = type === 'SALES_RETURN';

  const focusScan = () => { if (window.matchMedia('(pointer: fine)').matches) window.setTimeout(() => scanRef.current?.focus(), 0); };
  const applySource = (next: Source | null) => {
    sourceRef.current = next;
    setSource(next);
    setDirty(true);
    if (!next) return;
    setPartyId(next.partyId);
    const linked = resolveLinkedReturnCurrency(next.currency, branchCurrency, rates);
    setCurrency(linked.currencyCode);
    setRate(linked.exchangeRateToUsd);
  };
  const resetAmounts = () => setManual({ discount: null, tax: null });
  const resetCurrency = () => {
    currencyTouchedRef.current = false;
    const branch = resolveBranchDefaultReturnCurrency(branchCurrency, rates);
    setCurrency(branch.currencyCode);
    setRate(branch.exchangeRateToUsd);
  };
  /** تغيير النوع أو الطرف أو الفاتورة يُسقط بنودها، فيُسأل المستخدم أولاً. */
  const clearLines = () => {
    if (itemsRef.current.length > 0 && !window.confirm(t('form.clearConfirm', { n: itemsRef.current.length }))) return false;
    applyItems([]);
    resetAmounts();
    return true;
  };
  const changeType = (next: ReturnType) => {
    if (next === type || !clearLines()) return;
    applySource(null);
    resetCurrency();
    setPartyId('');
    setType(next);
  };
  const changeMode = (toExternal: boolean) => {
    if (toExternal === external || !clearLines()) return;
    applySource(null);
    resetCurrency();
    setExternal(toExternal);
  };
  const changeParty = (id: string) => {
    if (id === partyId) return;
    if (source) {
      if (!clearLines()) return;
      applySource(null);
      resetCurrency();
    }
    setPartyId(id);
    setDirty(true);
    if (id) focusScan();
  };
  const pickSource = async (id: string) => {
    if (id === source?.id) { setPickerOpen(false); return; }
    try {
      const next = await loadSource(type, id, editId);
      if (!clearLines()) return;
      applySource(next);
      setPickerOpen(false);
      setLinesOpen(true);
    } catch (e) {
      showToast({ type: 'error', message: errMsg(e, t(isSales ? 'errors.loadSalesInvoiceFailed' : 'errors.loadPurchaseInvoiceFailed')) });
    }
  };

  const takenOf = (line: SourceInvoiceLineForReturn) => itemsRef.current.find((i) => i.source?.id === line.id);
  const addLines = (lines: SourceInvoiceLineForReturn[]) => {
    const added = lines.filter((l) => !takenOf(l) && availableOf(l) > 0).map((l) => fromSourceLine(l, availableOf(l)));
    if (!added.length) return;
    applyItems([...itemsRef.current, ...added]);
    setLatestKey(added[added.length - 1].key);
  };
  const removeItem = (key: number) => applyItems(itemsRef.current.filter((i) => i.key !== key));
  const patchItem = (key: number, patch: Partial<ReturnItem>) => applyItems(itemsRef.current.map((i) => (i.key === key ? { ...i, ...patch } : i)));
  const addManual = () => {
    const item = manualItem();
    applyItems([...itemsRef.current, item]);
    setEditKey(item.key);
  };
  const closeEditor = () => {
    const item = itemsRef.current.find((i) => i.key === editKey);
    if (item && !item.source && !item.description.trim() && !item.quantity && !item.rollRef) removeItem(item.key);
    setEditKey(null);
  };

  const unitLabel = (unit: ReturnUnit) => tEntry(unit === 'kg' ? 'entry.unitKgShort' : unit === 'yard' ? 'entry.unitYardShort' : 'entry.unitMeterShort');

  const processScan = async (rawValue: string): Promise<ScanOutcome> => {
    const raw = normalizeScannedPayload(rawValue);
    if (!raw) return { ok: false, message: '' };
    const refuse = (message: string): ScanOutcome => { playWarningBeep(); return { ok: false, message }; };
    const added = (item: ReturnItem): ScanOutcome => ({
      ok: true,
      meters: metersOf(item),
      message: tEntry('entry.scanAdded', { barcode: item.barcode, name: [item.name, item.code].filter(Boolean).join(' '), qty: formatNumber(quantityOf(item)), unit: unitLabel(item.unit) }),
    });
    const qr = parseRollIdentityQrPayload(raw);
    const barcode = qr ? qr.barcode || qr.rollId : raw;
    if (savingRef.current) return refuse(t('form.scanWhileSaving', { barcode }));
    if (isCartelaBarcode(barcode)) return refuse(tEntry('entry.scanCartela', { barcode }));
    if (!qr && raw.includes('|')) return refuse(tEntry('entry.scanUnsupported'));

    /** `forbidden`: حساب يملك المرتجعات دون قراءة المخزون. */
    const lookup = async () => {
      try {
        return (await fetchRollForScan(qr ? '' : raw, qr?.rollId)) || (qr?.barcode ? await fetchRollForScan(qr.barcode) : null);
      } catch (e) {
        if (e instanceof ApiRequestError && e.statusCode === 403) return 'forbidden';
        throw e;
      }
    };
    if (external) {
      const roll = await lookup();
      if (roll === 'ambiguous') return refuse(tEntry('entry.scanAmbiguous', { barcode }));
      if (!roll) return refuse(tEntry('entry.scanNotFound', { barcode }));
      if (roll === 'forbidden') {
        // يُضاف بالباركود وحده، والخادم يربطه بالتوب عند الحفظ
        if (itemsRef.current.some((i) => i.barcode === barcode)) return refuse(t('form.scanDuplicate', { barcode }));
        const item = manualItem({ barcode, rollRef: barcode });
        applyItems([...itemsRef.current, item]);
        setLatestKey(item.key);
        return { ok: true, message: t('form.scanNeedsQuantity', { barcode }) };
      }
      if (itemsRef.current.some((i) => i.rollRef === roll.id)) return refuse(t('form.scanDuplicate', { barcode }));
      const name = roll.item_name ?? '';
      const code = displayInventoryMaterialCode(roll);
      const color = [displayImportedColorName(roll.color_name_ar), displayImportedColorCode(roll.color_code)].filter(Boolean).join(' ');
      const inStock = Number(roll.length_m) || 0;
      const item: ReturnItem = {
        key: nextKey(), source: null, description: [name, code, color].filter(Boolean).join(' ') || roll.barcode, name, code, color, barcode: roll.barcode,
        unit: roll.entry_basis === 'WEIGHT' ? 'kg' : 'meter',
        // طول المخزون هو الباقي فيه، لا ما بيع: مرتجع البيع تُكتب كميته بيد المستخدم
        quantity: isSales ? '' : String(inStock || ''), unitPrice: '', reason: '', rollRef: roll.id,
      };
      applyItems([...itemsRef.current, item]);
      setLatestKey(item.key);
      if (isSales && inStock > 0) {
        playWarningBeep();
        return { ok: true, message: t('form.scanStillInStock', { barcode: item.barcode, n: formatNumber(inStock), unit: unitLabel(item.unit) }) };
      }
      return quantityOf(item) > 0 ? added(item) : { ok: true, message: t('form.scanNeedsQuantity', { barcode: item.barcode }) };
    }

    if (!sourceRef.current) {
      const { rows, total, cutPieceHint } = await findReturnSources(type, barcode, partyId);
      if (total === 0) {
        if (cutPieceHint) {
          return refuse(t('form.scanOriginalCutRoll', { original: cutPieceHint.original_barcode, cut: cutPieceHint.cut_barcodes.join(' / ') }));
        }
        return refuse(t('form.scanNoInvoice', { barcode }));
      }
      if (total > 1) return refuse(t('form.scanManyInvoices', { barcode, n: total }));
      applySource(await loadSource(type, rows[0].id, editId));
    }
    const { lines } = sourceRef.current!;
    let matches = lines.filter((l) => (l.barcode && l.barcode.toLowerCase() === barcode.toLowerCase()) || (qr?.rollId && l.fabric_roll_id === qr.rollId));
    if (!matches.length) {
      // مسح باركود التوب الأصلي لسطر قص: نوجّه المستخدم لباركود القطعة المقصوصة ولا نعيد التوب الأصلي
      const directOrig = lines.filter(
        (l) => l.is_roll_cut && ((l.original_barcode && l.original_barcode.toLowerCase() === barcode.toLowerCase()) || (qr?.rollId && l.original_roll_id === qr.rollId)),
      );
      if (directOrig.length) {
        const cutBarcodes = [...new Set(directOrig.map((l) => l.barcode).filter(Boolean))].join(' / ');
        return refuse(t('form.scanOriginalCutRoll', { original: directOrig[0].original_barcode || barcode, cut: cutBarcodes }));
      }
      // قد يكون باركود المورّد أو رقم التوب لا باركود المخزون
      const lookedUpRoll = await lookup();
      if (lookedUpRoll && lookedUpRoll !== 'ambiguous' && lookedUpRoll !== 'forbidden') {
        const rollId = lookedUpRoll.id;
        matches = lines.filter((l) => l.fabric_roll_id === rollId);
        if (!matches.length) {
          const origById = lines.filter((l) => l.is_roll_cut && l.original_roll_id === rollId);
          if (origById.length) {
            const cutBarcodes = [...new Set(origById.map((l) => l.barcode).filter(Boolean))].join(' / ');
            return refuse(t('form.scanOriginalCutRoll', { original: origById[0].original_barcode || barcode, cut: cutBarcodes }));
          }
        }
      }
    }
    if (!matches.length) return refuse(t('form.scanNotInInvoice', { barcode, no: sourceRef.current!.no }));
    const line = matches.find((l) => !takenOf(l) && availableOf(l) > 0);
    const blocked = matches.find((l) => l.blocked_status);
    if (!line && blocked) return refuse(`${barcode}: ${t(blockedKey(blocked.blocked_status!))}`);
    if (!line) return refuse(t(matches.some((l) => takenOf(l)) ? 'form.scanDuplicate' : 'form.scanReturned', { barcode }));
    addLines([line]);
    return added(itemsRef.current[itemsRef.current.length - 1]);
  };
  const scan = useScanQueue(processScan, (raw) => tEntry('entry.scanConnection', { barcode: raw }));

  const totals = returnTotals(items, external ? null : source?.amounts ?? null, manual);
  const problemText = (item: ReturnItem) => {
    const problem = itemProblem(item, items);
    if (!problem) return '';
    return problem === 'available' ? t('form.problemAvailable', { n: formatNumber(availableOf(item.source!)), unit: unitLabel(item.unit) }) : t(problem === 'quantity' ? 'form.problemQuantity' : 'form.problemDescription');
  };
  const rows = items.map((item, index) => ({
    id: item.key, position: index + 1, barcode: item.barcode,
    barcodeNote: item.source?.original_barcode ? t('form.cutFromOriginal', { barcode: item.source.original_barcode }) : undefined,
    materialName: item.name || item.description, designCode: item.code, colorName: item.color, colorCode: '',
    unit: item.unit, quantity: quantityOf(item), weightKg: weightOf(item), total: quantityOf(item) * (Number(item.unitPrice) || 0), error: problemText(item), awaitingRoll: false,
  }));
  const summary = useMemo(() => calculateFabricInvoiceSummary(items.map((item) => ({
    unit: item.unit === 'kg' ? 'kg' : 'meter', materialName: item.name || item.description, designCode: item.code, colorName: item.color,
    quantity: item.unit === 'kg' ? quantityOf(item) : metersOf(item), weightKg: weightOf(item) ?? 0, pricePerMeter: Number(item.unitPrice) || 0,
    lineTotal: quantityOf(item) * (Number(item.unitPrice) || 0),
  }))), [items]);

  const save = async (confirm: boolean) => {
    if (savingRef.current || branchUnknownBlocksNew) return;
    const stop = (message: string) => showToast({ type: 'error', message });
    if (!partyId) return stop(t(isSales ? 'form.needCustomer' : 'form.needSupplier'));
    if (!external && !source) return stop(t('form.needInvoice'));
    if (!items.length) return stop(t('form.needLines'));
    const bad = items.find((i) => itemProblem(i, items));
    if (bad) return stop(`${bad.barcode || bad.name || t('labels.defaultLineDescription')}: ${problemText(bad)}`);
    if (dateInvalid || !returnDate) return stop(t('form.needDate'));
    savingRef.current = true;
    setSaving(true);
    const payload = {
      returnType: type,
      customerId: isSales ? partyId : null,
      supplierId: isSales ? null : partyId,
      originalSalesInvoiceId: isSales ? source?.id ?? null : null,
      originalPurchaseInvoiceId: isSales ? null : source?.id ?? null,
      originalInvoiceNo: external ? externalNo.trim() || null : null,
      currencyCode: currency,
      exchangeRateToUsd: currency === 'USD' ? 1 : normalizeExchangeRate(rate),
      // مرتجع بلا فاتورة يبقى بعملته بلا معادل دولار؛ المرتبط يرث قاعدة فاتورته من الخادم
      convertToUsd: external ? currency === 'USD' : undefined,
      // من لا يرى الأسعار لا يرسل مبالغ: الخادم يُبقي المحفوظ منها ويحسب التلقائي
      discountTotal: showMoney ? totals.discount : undefined,
      taxTotal: showMoney ? totals.tax : undefined,
      notes: notes.trim() || null,
      returnDate,
      reason: reason.trim() || null,
      settlementType: settlement,
      lines: returnLines(items, type, t('labels.defaultLineDescription')),
    };
    try {
      let id = editId;
      if (id) {
        await updateReturn(id, payload);
        if (confirm) await confirmReturn(id);
      } else {
        const createdId = (await createReturn(payload)).data.id;
        id = createdId;
        if (confirm) {
          try {
            await confirmReturn(createdId);
          } catch (e) {
            // رُفض التأكيد: لا تبقى مسودة خلف الشاشة تتكرر عند إعادة المحاولة
            await deleteReturn(createdId).catch(() => undefined);
            throw e;
          }
        }
      }
      showToast({ type: 'success', message: t(editId ? (confirm ? 'toast.updatedAndConfirmed' : 'toast.draftUpdated') : confirm ? 'toast.savedAndConfirmed' : 'toast.draftSaved') });
      navigate(`${LIST_PATH}?open=${id}`, { replace: true });
    } catch (e) {
      showToast({ type: 'error', message: errMsg(e, t('errors.saveFailed')) });
      savingRef.current = false;
      setSaving(false);
    }
  };

  const editing = items.find((i) => i.key === editKey);
  const openLines = source?.lines.filter((l) => availableOf(l) > 0) ?? [];
  const partyLabel = t(isSales ? 'formModal.customerLabel' : 'formModal.supplierLabel');
  const segment = (active: boolean) => `min-h-11 flex-1 rounded-[9px] px-3 text-sm font-bold transition disabled:opacity-60 ${active ? 'bg-[#54349A] text-white' : 'text-[#68657A] hover:text-[#242333]'}`;
  const amountField = (field: 'discount' | 'tax', label: string, whole: number) => (
    <div className="flex items-start justify-between gap-3">
      <label htmlFor={`return-${field}`} className="pt-2.5 text-sm text-[#68657A]">{label}
        {manual[field] == null
          ? whole > 0 && <span className="block text-xs font-bold text-[#54349A]">{t('form.auto')}</span>
          : whole > 0 && <button type="button" onClick={() => { setManual((m) => ({ ...m, [field]: null })); setDirty(true); }} className="block min-h-8 text-xs font-bold text-[#54349A] underline underline-offset-4">{t('form.backToAuto')}</button>}
      </label>
      <input id={`return-${field}`} data-testid={`return-${field}`} dir="ltr" inputMode="decimal" type="number" min="0" step="any" className={`${entryFieldClass()} max-w-32 text-end font-bold`} value={manual[field] ?? String(totals[field])} onChange={(e) => { setManual((m) => ({ ...m, [field]: e.target.value })); setDirty(true); }} />
    </div>
  );

  return (
    <div className="mx-auto flex min-h-[calc(100dvh-62px-var(--ws-strip,0px))] w-full max-w-7xl flex-col">
      {pickerOpen && <ReturnSourcePicker type={type} partyId={source ? '' : partyId} currentId={source?.id ?? ''} showMoney={showMoney} onPick={(invoice) => void pickSource(invoice.id)} onClose={() => setPickerOpen(false)} />}

      {linesOpen && source && (
        <SalesLineSheet title={t('form.linesTitle', { no: source.no })} testId="return-lines-sheet" onClose={() => setLinesOpen(false)}>
          {openLines.length === 0 ? <p className="text-sm font-semibold text-[#68657A]">{t('form.linesNone')}</p> : (
            <button type="button" data-testid="return-lines-all" onClick={() => addLines(openLines)} className={`${LINK_BTN} mb-1 w-full justify-center`}><ListPlus className="h-4 w-4" /> {t('form.linesAll', { n: openLines.length })}</button>
          )}
          <ul className="divide-y divide-[#E5E3EB]">
            {source.lines.map((line) => {
              const taken = takenOf(line);
              const available = availableOf(line);
              const unit = unitLabel(unitOfLine(line.unit));
              return (
                <li key={line.id}>
                  <button type="button" data-testid="return-line" aria-pressed={Boolean(taken)} disabled={available <= 0 && !taken} onClick={() => (taken ? removeItem(taken.key) : addLines([line]))} className="flex w-full items-center gap-3 py-2.5 text-start disabled:opacity-45">
                    <span aria-hidden className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-md border-2 ${taken ? 'border-[#54349A] bg-[#54349A] text-white' : 'border-[#C9C5D6]'}`}>{taken && <Check className="h-4 w-4" />}</span>
                    <span className="min-w-0 flex-1">
                      <span className="block break-words font-bold text-[#242333]"><bdi>{line.item_name || line.description} <bdi dir="ltr">{displayItemCode(line.internal_code, line.supplier_code)}</bdi></bdi></span>
                      <span className="block break-words text-sm text-[#68657A]">
                        <bdi>{displayImportedColorName(line.color_name_ar)}</bdi>
                        {line.barcode && <> · <bdi dir="ltr">{line.barcode}</bdi></>}
                        {line.original_barcode && <> · <bdi>{t('form.cutFromOriginal', { barcode: `\u2066${line.original_barcode}\u2069` })}</bdi></>}
                      </span>
                      {line.returned_meters > 0 && <span className="block text-xs font-bold text-amber-800">{available > 0 ? t('form.partlyReturned') : t('form.fullyReturned')}</span>}
                      {line.blocked_status && <span data-testid="return-line-blocked" className="block text-xs font-bold text-rose-700">{t(blockedKey(line.blocked_status))}</span>}
                    </span>
                    <span className="shrink-0 whitespace-nowrap text-lg font-extrabold"><bdi dir="ltr">{formatNumber(available)}</bdi> {unit}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        </SalesLineSheet>
      )}

      {editing && (
        <SalesLineSheet title={[editing.name, editing.code].filter(Boolean).join(' ') || t('form.manualTitle')} testId="return-item-sheet" onClose={closeEditor} onRemove={() => { removeItem(editing.key); setEditKey(null); }}>
          <div className="space-y-3">
            {editing.source ? (
              <dl className="grid grid-cols-3 gap-2 rounded-[9px] bg-[#F8F8FA] p-2.5 text-sm">
                {([['form.sold', Number(editing.source.quantity)], ['form.returnedBefore', editing.source.returned_meters / (editing.unit === 'yard' ? 0.9144 : 1)], ['form.available', availableOf(editing.source)]] as const).map(([key, value]) => (
                  <div key={key}><dt className="text-xs font-bold text-[#68657A]">{t(key === 'form.sold' && !isSales ? 'form.bought' : key)}</dt><dd className="text-lg font-extrabold"><bdi dir="ltr">{formatNumber(value)}</bdi> <span className="text-sm">{unitLabel(editing.unit)}</span></dd></div>
                ))}
              </dl>
            ) : (
              <label className="block"><span className={entryLabelClass}>{t('unlinkedTable.descriptionLabel')}</span><input data-autofocus={editing.description ? undefined : ''} data-testid="return-item-description" className={entryFieldClass()} value={editing.description} onChange={(e) => patchItem(editing.key, { description: e.target.value, ...(editing.rollRef ? {} : { name: e.target.value }) })} /></label>
            )}
            <div className="grid grid-cols-2 gap-3">
              <label className="block"><span className={entryLabelClass}>{t('lineTable.colReturnQty')} ({unitLabel(editing.unit)})</span><input data-autofocus={editing.source ? '' : undefined} data-testid="return-item-quantity" type="number" min="0" step="any" inputMode="decimal" dir="ltr" className={`${entryFieldClass(Boolean(editing.quantity) && Boolean(itemProblem(editing, items)))} text-end text-lg font-extrabold`} value={editing.quantity} onChange={(e) => patchItem(editing.key, { quantity: e.target.value })} /></label>
              {editing.source ? (
                <div className="flex items-end"><button type="button" onClick={() => patchItem(editing.key, { quantity: String(availableOf(editing.source!)) })} className={`${LINK_BTN} min-h-11 w-full justify-center`}>{t('form.fullQuantity')}</button></div>
              ) : (
                <label className="block"><span className={entryLabelClass}>{t('unlinkedTable.unitLabel')}</span>
                  <select className={entryFieldClass()} value={editing.unit} onChange={(e) => patchItem(editing.key, { unit: e.target.value as ReturnUnit })}>
                    {(['meter', 'kg', 'yard'] as const).map((u) => <option key={u} value={u}>{unitLabel(u)}</option>)}
                  </select>
                </label>
              )}
            </div>
            {itemProblem(editing, items) === 'available' && <p className="text-sm font-bold text-rose-700">{problemText(editing)}</p>}
            {!editing.source && (
              <div className="grid grid-cols-2 gap-3">
                <label className="block"><span className={entryLabelClass}>{t('unlinkedTable.priceLabel')} ({currency})</span><input data-testid="return-item-price" type="number" min="0" step="any" inputMode="decimal" dir="ltr" className={`${entryFieldClass()} text-end`} value={editing.unitPrice} onChange={(e) => patchItem(editing.key, { unitPrice: e.target.value })} /></label>
                <label className="block"><span className={entryLabelClass}>{t('form.rollBarcode')}</span><input dir="ltr" className={`${entryFieldClass()} text-end`} value={editing.barcode} onChange={(e) => patchItem(editing.key, { barcode: e.target.value, rollRef: e.target.value.trim() })} /></label>
              </div>
            )}
            <label className="block"><span className={entryLabelClass}>{t('form.lineReason')}</span><input data-testid="return-item-reason" className={entryFieldClass()} value={editing.reason} onChange={(e) => patchItem(editing.key, { reason: e.target.value })} /></label>
          </div>
        </SalesLineSheet>
      )}

      <div data-nav-skip="" className="space-y-3.5 pb-20 md:pb-6">
        <div className="flex w-full min-w-0 items-center gap-3">
          <button type="button" onClick={() => navigate(-1)} aria-label={t('form.back')} className="shrink-0 rounded-[9px] border border-[#E5E3EB] bg-white p-2.5 text-[#68657A] transition hover:bg-[#F8F8FA]"><ArrowRight className="h-5 w-5 ltr:rotate-180" /></button>
          <h2 className="min-w-0 text-xl font-bold leading-tight text-[#242333] sm:text-2xl">{editId ? <>{t('formModal.editTitle')} <bdi dir="ltr">{draft!.return_no}</bdi></> : t('formModal.newTitle')}</h2>
          <div ref={setLauncherDock} className="ms-auto flex shrink-0 items-center gap-2 empty:hidden print:hidden" />
        </div>
        <BranchCurrencyUnknownNotice
          visible={branchUnknownBlocksNew}
          loading={branchCurrencyLoading}
          onRetry={onRetryBranchCurrency}
        />

        <section className={`${CARD} grid gap-3 lg:grid-cols-3`}>
          <div role="group" aria-label={t('formModal.returnTypeLabel')}>
            <span className={entryLabelClass}>{t('formModal.returnTypeLabel')}</span>
            <div className="flex gap-1 rounded-[11px] bg-[#F4F3F8] p-1">
              {(['SALES_RETURN', 'PURCHASE_RETURN'] as const).map((value) => (
                <button key={value} type="button" data-testid={`return-type-${value}`} aria-pressed={type === value} disabled={saving || Boolean(editId)} onClick={() => changeType(value)} className={segment(type === value)}>{t(value === 'SALES_RETURN' ? 'labels.salesReturn' : 'labels.purchaseReturn')}</button>
              ))}
            </div>
          </div>
          <div>
            <span className={entryLabelClass}>{partyLabel}</span>
            <SmartPartySearch<ApiCustomer | ApiSupplier> options={isSales ? customers : suppliers} selectedId={partyId} onSelect={changeParty} placeholder={t(isSales ? 'formModal.chooseCustomer' : 'formModal.chooseSupplier')} disabled={saving || Boolean(editId)} />
            <PartyStatementButton side={isSales ? 'customer' : 'supplier'} partyId={partyId} name={(isSales ? customers : suppliers).find((x) => x.id === partyId)?.name} />
          </div>
          <div>
            {external ? (
              <label className="block"><span className={entryLabelClass}>{t('formModal.externalInvoiceNoLabel')}</span><input data-testid="return-external-no" className={entryFieldClass()} placeholder={t('formModal.externalInvoiceNoPlaceholder')} value={externalNo} onChange={(e) => { setExternalNo(e.target.value); setDirty(true); }} /></label>
            ) : (
              <>
                <span className={entryLabelClass}>{t('table.colOriginalInvoice')}</span>
                <button type="button" data-testid="return-source-open" disabled={saving || Boolean(editId)} onClick={() => setPickerOpen(true)} className={`${entryFieldClass()} flex items-center justify-between gap-2 text-start font-bold hover:bg-[#F8F8FA] disabled:opacity-60`}>
                  {source ? <bdi dir="ltr" className="min-w-0 truncate">{source.no}</bdi> : <span className="text-[#68657A]">{t('form.chooseInvoice')}</span>}
                  <FileSearch className="h-5 w-5 shrink-0 text-[#54349A]" />
                </button>
              </>
            )}
            {!editId && (
              <button type="button" data-testid="return-mode" disabled={saving} onClick={() => changeMode(!external)} className="mt-1 min-h-9 text-sm font-bold text-[#54349A] underline underline-offset-4">{t(external ? 'form.toLinked' : 'form.toExternal')}</button>
            )}
          </div>
        </section>

        <div className="flex flex-col gap-3.5 lg:grid lg:grid-cols-[minmax(0,1fr)_360px] lg:items-start">
          <div className="contents lg:sticky lg:top-[calc(106px+var(--ws-strip,0px))] lg:flex lg:max-h-[calc(100dvh-106px-var(--ws-strip,0px)-var(--page-bottom-bar,0px)-58px)] lg:min-w-0 lg:flex-col lg:gap-3.5">
            <SalesScanBox inputRef={scanRef} onScan={scan.enqueue} pending={scan.pending} stockLoading={false} disabled={saving} clearRefusalsOnSuccess />
            <SalesRollList
              rows={rows}
              latestId={latestKey}
              showPrices={showMoney}
              onEdit={setEditKey}
              onRemove={removeItem}
              action={external
                ? <button type="button" data-testid="return-add-manual" disabled={saving} onClick={addManual} className={LINK_BTN}><Plus className="h-4 w-4" /> {t('form.addManual')}</button>
                : source && <button type="button" data-testid="return-lines-open" disabled={saving} onClick={() => setLinesOpen(true)} className={LINK_BTN}><ListPlus className="h-4 w-4" /> {t('form.fromInvoice')}</button>}
            />
          </div>
          <div className="min-w-0 space-y-3.5">
            <section className={`${CARD} space-y-3`}>
              <label className="block"><span className={entryLabelClass}>{t('formModal.generalReasonLabel')}</span><textarea data-testid="return-reason" rows={2} className={entryFieldClass()} value={reason} onChange={(e) => { setReason(e.target.value); setDirty(true); }} /></label>
              {showMoney && (
                <div className="space-y-2 border-t border-[#E5E3EB] pt-3" data-testid="return-totals">
                  <div className="flex justify-between gap-3 text-sm"><span className="text-[#68657A]">{t('form.subtotal')}</span><bdi dir="ltr" className="font-bold tabular-nums">{formatNumber(totals.subtotal)}</bdi></div>
                  {amountField('discount', t('formModal.discountLabel'), source?.amounts.discountTotal ?? 0)}
                  {amountField('tax', t('formModal.taxLabel'), source?.amounts.taxTotal ?? 0)}
                  <div className="flex items-baseline justify-between gap-3 border-t border-[#E5E3EB] pt-2"><span className="font-bold">{t('view.total')}</span><strong className="text-xl font-extrabold text-[#54349A]"><bdi dir="ltr" data-testid="return-total" className="tabular-nums">{formatNumber(totals.total)}</bdi> <span className="text-sm">{currency}</span></strong></div>
                </div>
              )}
              <p className="text-sm text-[#68657A]">{t('detail.settlement')}: <b className="text-[#242333]">{labelSettlement(settlement)}</b></p>
            </section>

            <SalesGroupSummary summary={summary} currency={currency} showPrices={showMoney} renderPrice={(group) => <bdi dir="ltr" className="text-lg font-extrabold tabular-nums">{formatNumber(group.pricePerMeter)}</bdi>} />

            <EntrySection boxed testId="return-options" title={t('form.options')} hint={[returnDate, currency].join(' · ')} hasValue={Boolean(notes.trim()) || external}>
              <div><span className={entryLabelClass}>{t('table.colDate')}</span><DateInput className={entryFieldClass(dateInvalid)} value={returnDate} max={todayYmd()} onValidityChange={(v) => setDateInvalid(v.invalid)} onChange={(e) => { setReturnDate(e.target.value); setDirty(true); }} /></div>
              <label className="block"><span className={entryLabelClass}>{t('formModal.currencyLabel')}</span>
                <select data-testid="return-currency" className={entryFieldClass()} value={currency} disabled={!external || branchUnknownBlocksNew} onChange={(e) => { currencyTouchedRef.current = true; const next = e.target.value as SupportedCurrencyCode; setCurrency(next); setRate(resolveRateForCurrency(next, rates, '')); setDirty(true); }}>
                  {SUPPORTED_CURRENCIES.map((c) => <option key={c.code} value={c.code}>{getCurrencyName(c.code)} ({c.code})</option>)}
                </select>
              </label>
              <label className="block"><span className={entryLabelClass}>{t('formModal.notesLabel')}</span><textarea rows={2} className={entryFieldClass()} value={notes} onChange={(e) => { setNotes(e.target.value); setDirty(true); }} /></label>
            </EntrySection>
          </div>
        </div>
      </div>

      <SalesTotalsBar
        rollCount={items.length}
        meters={summary.totals.totalMeters}
        kilos={summary.totals.soldKg}
        total={totals.total}
        remaining={null}
        currency={currency}
        showPrices={showMoney}
        primaryLabel={t('formModal.saveAndConfirm')}
        onPrimary={() => void save(true)}
        onDraft={() => void save(false)}
        disabled={saving || branchUnknownBlocksNew}
        busyLabel={saving ? tEntry('entry.saving') : scan.pending > 0 ? tEntry('entry.waitScan') : ''}
      />
    </div>
  );
};

/** مرتجع جديد أو تعديل مسودة. `?invoice=` يبدأ من فاتورة بيع، و`?copy=` من مرتجع أُلغي للتعديل. */
export const ReturnForm = () => {
  const { t } = useTranslation('returns');
  const { id } = useParams();
  const [params] = useSearchParams();
  const copyId = params.get('copy');
  const invoiceId = params.get('invoice');
  const { defaultCurrency, loaded: currencyLoaded, loading: currencyLoading, retry: retryCurrency } = useDefaultCurrency();
  const [data, setData] = useState<Loaded | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let live = true;
    setData(null);
    setError('');
    void (async () => {
      const [me, customers, suppliers, rates] = await Promise.all([
        fetchMe().catch(() => null),
        listCustomers({ pageSize: 500 }).then((r) => r.data).catch(() => []),
        listSuppliers({ pageSize: 500 }).then((r) => r.data).catch(() => []),
        listExchangeRates().then((r) => r.data).catch(() => []),
      ]);
      const draftId = id ?? copyId;
      const draft = draftId ? (await getReturn(draftId)).data : null;
      if (draft && id && draft.status !== 'DRAFT') throw new Error(t('form.notDraft'));
      const type = draft?.return_type ?? 'SALES_RETURN';
      const sourceId = draft ? draft.original_sales_invoice_id || draft.original_purchase_invoice_id : invoiceId;
      const source = sourceId ? await loadSource(type, sourceId, id) : null;
      // أسعار البنود اليدوية محجوبة عن هذا المستخدم، والحفظ كان سيكتبها صفراً
      if (draft?.money_hidden && !source) throw new Error(t('form.pricesHidden'));
      if (live) setData({ showMoneyOf: { SALES_RETURN: canSeeReturnMoneyUser(me, 'SALES_RETURN'), PURCHASE_RETURN: canSeeReturnMoneyUser(me, 'PURCHASE_RETURN') }, customers, suppliers, rates, draft, copy: !id && Boolean(copyId), source });
    })().catch((e) => { if (live) setError(errMsg(e, t('errors.loadDraftFailed'))); });
    return () => { live = false; };
  }, [id, copyId, invoiceId, t]);

  if (error) return <p role="alert" className="mx-auto mt-16 max-w-md rounded-xl border border-rose-200 bg-rose-50 p-6 text-center font-bold text-rose-800">{error}</p>;
  if (!data) return <div aria-busy="true" className="py-24 text-center text-sm text-[#68657A]">{t('table.loading')}</div>;
  return (
    <Form
      key={id ?? copyId ?? invoiceId ?? 'new'}
      {...data}
      branchCurrency={normalizeReturnCurrency(defaultCurrency, 'USD')}
      branchCurrencyLoaded={currencyLoaded}
      branchCurrencyLoading={currencyLoading}
      onRetryBranchCurrency={retryCurrency}
    />
  );
};
