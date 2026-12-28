import React, { useEffect, useId, useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, Eye, Layers, Loader2, Palette, Plus, ScanLine, ShieldAlert, X } from 'lucide-react';
import {
  addBillingServiceApi,
  excludeBilling,
  getBillingDocumentContextApi,
  previewAddedBillingServiceApi,
  UNIT_LABEL,
  type AddBillingServicePayload,
  type AddServicePreviewResult,
  type BillingDocumentContext,
  type DocContextRoll,
  type DuplicateMatch,
  type PricingUnit,
  type ServiceScopeType,
  type SoldCostPolicy,
} from '../../lib/api/externalMfgApi';
import { ApiRequestError } from '../../lib/api/client';
import { SUPPORTED_CURRENCIES } from '../../lib/currency';
import { DateInput } from '../common/DateInput';
import { useBranchPricingCurrency } from '../../hooks/useDefaultCurrency';
import { todayYmd, toYmd } from '../../lib/businessDate';

const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;
const r3 = (n: number) => Math.round((Number(n) || 0) * 1000) / 1000;
const nf = (n: unknown, d = 2) => (n == null || !Number.isFinite(Number(n)) ? '—' : Number(n).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }));

const STATUS_LABEL: Record<string, string> = {
  PENDING: 'بانتظار التسعير',
  PRICED: 'مسعّر غير مفوتر',
  INVOICED: 'مفوتر',
  EXCLUDED: 'مستبعد / ملغى',
};
const ROLL_STATUS_LABEL: Record<string, string> = {
  AVAILABLE: 'متاح',
  RESERVED: 'محجوز',
  DAMAGED: 'معيب',
  SOLD: 'مباع',
  INACTIVE: 'مشطوب',
};
const REASON_LABEL: Record<string, string> = {
  SOLD: 'مباع بالكامل',
  PARTIAL_SOLD: 'مباع جزئياً',
  WRITTEN_OFF: 'مشطوب',
  NO_BASE_COST: 'بلا تكلفة أساس',
  NO_RATE: 'بلا سعر صرف',
};

type Props = {
  open: boolean;
  jobId: string | null;
  batchId?: string | null;
  onClose: () => void;
  onDone: (msg: string, createdInvoiceId?: string) => void;
};

/**
 * نافذة «+ إضافة خدمة» داخل مستند «مصنعيات بانتظار التسعير والفوترة».
 * تتيح اختيار خدمة المورد/الدليل/خدمة يدوية، وتحديد النطاق بدقة (المستند/خامة/ألوان/أتواب بالباركود)،
 * ووحدة التسعير، ومعالجة التكرار المقصود، ومعاينة الأثر المالي والمخزني (GL وتكلفة كل توب قبل/بعد)
 * قبل التنفيذ — مع دعم الفاتورة التكميلية والتسوية على فاتورة معتمدة قائمة.
 */
export const ExternalBillingAddServiceModal: React.FC<Props> = ({ open, jobId, batchId, onClose, onDone }) => {
  const branch = useBranchPricingCurrency();
  const [ctx, setCtx] = useState<BillingDocumentContext | null>(null);
  const radioId = useId();
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  // Service selection
  const [svcSearch, setSvcSearch] = useState('');
  const [serviceMode, setServiceMode] = useState<'PICK' | 'MANUAL'>('PICK');
  const [serviceId, setServiceId] = useState('');
  const [manualName, setManualName] = useState('');
  const [saveToCatalog, setSaveToCatalog] = useState(false);

  // Scope selection
  const [scopeType, setScopeType] = useState<ServiceScopeType>('DOC');
  const [itemIds, setItemIds] = useState<Set<string>>(new Set());
  const [colorIds, setColorIds] = useState<Set<string>>(new Set());
  const [includeNoColor, setIncludeNoColor] = useState(false);
  const [rollIds, setRollIds] = useState<Set<string>>(new Set());
  const [barcodeInput, setBarcodeInput] = useState('');
  const [barcodeErr, setBarcodeErr] = useState('');
  const [rollFilter, setRollFilter] = useState('');

  // Pricing & reason
  const [pricingUnit, setPricingUnit] = useState<PricingUnit>('METER');
  const [qtyOverride, setQtyOverride] = useState<string>('');
  const [overrideReason, setOverrideReason] = useState('');
  const [unitPrice, setUnitPrice] = useState('');
  const [currencyCode, setCurrencyCode] = useState<string>(branch.currency || 'USD');
  const [saveAsSupplierPrice, setSaveAsSupplierPrice] = useState(false);
  const [reason, setReason] = useState('');

  // Duplicate & submission mode
  const [confirmDuplicate, setConfirmDuplicate] = useState(false);
  const [dupWarning, setDupWarning] = useState<DuplicateMatch[]>([]);
  const [mode, setMode] = useState<'PENDING_LINE' | 'SUPPLEMENTAL_INVOICE' | 'REVISE_INVOICE'>('PENDING_LINE');
  const [soldPolicy, setSoldPolicy] = useState<SoldCostPolicy>('EXPENSE');
  const [targetInvoiceId, setTargetInvoiceId] = useState('');
  const [parentInvoiceId, setParentInvoiceId] = useState('');
  const [suppNo, setSuppNo] = useState('');
  const [suppDate, setSuppDate] = useState(() => todayYmd());
  const [ackUnknown, setAckUnknown] = useState(false);
  const [ackOpening, setAckOpening] = useState(false);
  const [preview, setPreview] = useState<AddServicePreviewResult | null>(null);
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());

  useEffect(() => {
    if (!open || !jobId) return;
    setLoading(true); setErr(''); setCtx(null); setPreview(null); setDupWarning([]); setConfirmDuplicate(false);
    setServiceMode('PICK'); setServiceId(''); setManualName(''); setSaveToCatalog(false); setSvcSearch('');
    setScopeType('DOC'); setItemIds(new Set()); setColorIds(new Set()); setIncludeNoColor(false); setRollIds(new Set());
    setBarcodeInput(''); setBarcodeErr(''); setRollFilter('');
    setQtyOverride(''); setOverrideReason(''); setUnitPrice(''); setSaveAsSupplierPrice(false); setReason('');
    setMode('PENDING_LINE'); setSoldPolicy('EXPENSE'); setSuppNo(''); setSuppDate(todayYmd());
    setAckUnknown(false); setAckOpening(false); setRequestId(crypto.randomUUID());
    setCurrencyCode(branch.currency || 'USD');

    void getBillingDocumentContextApi(jobId, batchId ?? null)
      .then((data) => {
        setCtx(data);
        // تاريخ الفاتورة التكميلية المقترح = تاريخ الاستلام.
        setSuppDate(toYmd(data.document.receivedAt) || todayYmd());
        setPricingUnit(data.document.qtyUnit === 'KG' ? 'KG' : 'METER');
        const invs = data.document.postedInvoices;
        if (invs.length) {
          const orig = invs.find((x) => !x.parent_invoice_id) ?? invs[0];
          setTargetInvoiceId(orig.id);
          setParentInvoiceId(orig.id);
        }
        setSuppNo(data.document.supplierPaperNo ? `${data.document.supplierPaperNo}-S` : '');
      })
      .catch((e) => setErr(e instanceof Error ? e.message : 'تعذّر تحميل بيانات المستند'))
      .finally(() => setLoading(false));
  }, [open, jobId, batchId, branch.currency]);

  // Any change to form clears preview and refreshes idempotency requestId (for a genuinely new submission)
  const invalidate = () => {
    setPreview(null);
    setRequestId(crypto.randomUUID());
  };

  const doc = ctx?.document;
  const isKgJob = doc?.qtyUnit === 'KG';
  const postedInvoices = doc?.postedInvoices ?? [];

  // Filter services: supplier's active first, then rest of catalog
  const { supFiltered, catRestFiltered } = useMemo(() => {
    if (!ctx) return { supFiltered: [], catRestFiltered: [] };
    const q = svcSearch.trim().toLowerCase();
    const supIds = new Set(ctx.supplierServices.map((s) => s.id));
    const sup = ctx.supplierServices.filter((s) => !q || s.name.toLowerCase().includes(q));
    const rest = ctx.catalogServices.filter((s) => !supIds.has(s.id) && (!q || s.name.toLowerCase().includes(q) || (s.code ?? '').toLowerCase().includes(q)));
    return { supFiltered: sup, catRestFiltered: rest };
  }, [ctx, svcSearch]);

  // Rolls matching current scope
  const targetRolls = useMemo<DocContextRoll[]>(() => {
    if (!ctx) return [];
    if (scopeType === 'DOC') return ctx.rolls;
    if (scopeType === 'ITEM') return ctx.rolls.filter((r) => itemIds.has(r.item_id));
    if (scopeType === 'COLOR') {
      return ctx.rolls.filter((r) => (r.color_id ? colorIds.has(r.color_id) : includeNoColor));
    }
    return ctx.rolls.filter((r) => rollIds.has(r.id));
  }, [ctx, scopeType, itemIds, colorIds, includeNoColor, rollIds]);

  const qtySummary = useMemo(() => {
    const qtySum = r3(targetRolls.reduce((n, r) => n + r.original_len_m, 0));
    const wtMissing = targetRolls.filter((r) => r.weight_kg == null || r.weight_kg <= 0).length;
    const wtSum = r3(targetRolls.reduce((n, r) => n + (r.weight_kg ?? 0), 0));
    const soldCount = targetRolls.filter((r) => r.status === 'SOLD' || r.status === 'INACTIVE' || (r.original_len_m > 0 && r.current_len_m < r.original_len_m - 0.001)).length;
    let computed: number | null = null;
    if (pricingUnit === 'ROLL') computed = targetRolls.length;
    else if (pricingUnit === 'FIXED') computed = 1;
    else if (pricingUnit === 'METER') computed = isKgJob ? null : qtySum;
    else if (pricingUnit === 'KG') computed = isKgJob ? qtySum : (wtMissing === 0 && targetRolls.length > 0 ? wtSum : null);
    return { qtySum, wtSum, wtMissing, soldCount, computed };
  }, [targetRolls, pricingUnit, isKgJob]);

  const effQty = qtyOverride.trim() !== '' ? Number(qtyOverride) : (qtySummary.computed ?? NaN);
  const qtyDiff = qtyOverride.trim() !== '' && qtySummary.computed != null && Math.abs(Number(qtyOverride) - qtySummary.computed) > 0.0005;
  const effTotal = Number.isFinite(effQty) && unitPrice.trim() !== '' && Number.isFinite(Number(unitPrice)) ? r2(effQty * Number(unitPrice)) : null;

  const filteredRollsForPick = useMemo(() => {
    if (!ctx) return [];
    const q = rollFilter.trim().toLowerCase();
    if (!q) return ctx.rolls;
    return ctx.rolls.filter((r) =>
      r.barcode.toLowerCase().includes(q) ||
      (r.original_barcode ?? '').toLowerCase().includes(q) ||
      r.item_name.toLowerCase().includes(q) ||
      (r.color_name ?? '').toLowerCase().includes(q) ||
      (r.color_code ?? '').toLowerCase().includes(q),
    );
  }, [ctx, rollFilter]);

  // Barcode quick-add handler
  const addBarcodes = () => {
    if (!ctx) return;
    setBarcodeErr('');
    const tokens = barcodeInput.split(/[\s,،;\n]+/).map((x) => x.trim()).filter(Boolean);
    if (!tokens.length) return;
    const missing: string[] = [];
    const next = new Set(rollIds);
    let added = 0;
    for (const tk of tokens) {
      const low = tk.toLowerCase();
      const found = ctx.rolls.find((r) => r.barcode.toLowerCase() === low || (r.original_barcode ?? '').toLowerCase() === low);
      if (found) { next.add(found.id); added++; }
      else missing.push(tk);
    }
    setRollIds(next);
    setBarcodeInput(missing.join(' '));
    if (missing.length) setBarcodeErr(`لم يُعثر على هذه الباركودات في هذا المستند: ${missing.join('، ')}`);
    else if (added > 0) invalidate();
  };

  // Detect live duplicates against ctx.existingLines for immediate user awareness
  const selectedServiceName = serviceMode === 'PICK'
    ? (ctx?.catalogServices.find((s) => s.id === serviceId)?.name ?? ctx?.supplierServices.find((s) => s.id === serviceId)?.name ?? '')
    : manualName.trim();

  const localDupHint = useMemo(() => {
    if (!ctx || (!serviceId && !manualName.trim())) return [];
    const tSet = new Set(targetRolls.map((r) => r.id));
    return ctx.existingLines.filter((l) => {
      const idHit = serviceMode === 'PICK' && serviceId && l.serviceCatalogId === serviceId;
      const nmHit = selectedServiceName && l.serviceName.trim().toLowerCase() === selectedServiceName.toLowerCase();
      return idHit || nmHit;
    }).map((l) => ({
      ...l,
      overlapCount: l.rollIds.filter((rid) => tSet.has(rid)).length,
    }));
  }, [ctx, serviceMode, serviceId, manualName, selectedServiceName, targetRolls]);

  const buildPayload = (): AddBillingServicePayload | null => {
    if (!doc) return null;
    const targetInv = postedInvoices.find((x) => x.id === targetInvoiceId);
    return {
      requestId,
      jobId: doc.jobId,
      batchId: doc.batchId,
      serviceId: serviceMode === 'PICK' ? (serviceId || null) : null,
      manualServiceName: serviceMode === 'MANUAL' ? (manualName.trim() || null) : null,
      saveToCatalog: serviceMode === 'MANUAL' ? saveToCatalog : false,
      scope: {
        type: scopeType,
        ...(scopeType === 'ITEM' ? { itemIds: [...itemIds] } : {}),
        ...(scopeType === 'COLOR' ? { colorIds: [...colorIds], includeNoColor } : {}),
        ...(scopeType === 'ROLLS' ? { rollIds: [...rollIds] } : {}),
      },
      pricingUnit,
      billableQty: qtyOverride.trim() !== '' ? Number(qtyOverride) : (qtySummary.computed ?? null),
      overrideReason: overrideReason.trim() || null,
      unitPrice: unitPrice.trim() !== '' ? Number(unitPrice) : null,
      currencyCode: branch.locked ? branch.currency : currencyCode,
      saveAsSupplierPrice: serviceMode === 'PICK' ? saveAsSupplierPrice : false,
      reason: reason.trim(),
      confirmDuplicate,
      soldPolicy,
      mode,
      ...(mode === 'SUPPLEMENTAL_INVOICE' ? {
        parentInvoiceId: parentInvoiceId || null,
        supplierInvoiceNo: suppNo.trim() || null,
        supplierInvoiceDate: suppDate,
        invoiceNotes: reason.trim(),
        acknowledgeUnknownBilling: ackUnknown,
        acknowledgeOpeningBalance: ackOpening,
      } : {}),
      ...(mode === 'REVISE_INVOICE' && targetInv ? {
        targetInvoiceId: targetInv.id,
        expectedRevision: targetInv.revision_no,
      } : {}),
    };
  };

  const handlePreview = async () => {
    const payload = buildPayload();
    if (!payload) return;
    setErr('');
    if ((serviceMode === 'PICK' && !serviceId) || (serviceMode === 'MANUAL' && manualName.trim().length < 2)) {
      setErr('اختر خدمة من القائمة أو أدخل اسم خدمة يدوية (حرفان على الأقل)');
      return;
    }
    if (!targetRolls.length) {
      setErr('حدّد نطاقاً يشمل توباً واحداً على الأقل');
      return;
    }
    if (reason.trim().length < 3) {
      setErr('سبب إضافة الخدمة مطلوب (3 أحرف على الأقل)');
      return;
    }
    setBusy(true);
    try {
      const p = await previewAddedBillingServiceApi(payload);
      setPreview(p);
      setDupWarning(p.duplicates);
      if (unitPrice.trim() === '' && p.suggestedPrice?.unitPrice != null) {
        setUnitPrice(String(p.suggestedPrice.unitPrice));
        if (!branch.locked) setCurrencyCode(p.suggestedPrice.currencyCode);
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'تعذّرت المعاينة');
    } finally {
      setBusy(false);
    }
  };

  const handleSubmit = async () => {
    const payload = buildPayload();
    if (!payload) return;
    setErr('');
    const needDup = (dupWarning.length > 0 || localDupHint.length > 0);
    if (needDup && !confirmDuplicate) {
      setErr('هذه الخدمة مسجلة مسبقاً على المستند — أكّد التكرار المقصود مع السبب أولاً');
      return;
    }
    if (mode === 'SUPPLEMENTAL_INVOICE' && (!suppNo.trim() || unitPrice.trim() === '')) {
      setErr('أدخل رقم فاتورة المورد وسعر الوحدة لإصدار الفاتورة التكميلية');
      return;
    }
    if (mode === 'REVISE_INVOICE' && (!targetInvoiceId || unitPrice.trim() === '')) {
      setErr('اختر الفاتورة المعتمدة وأدخل سعر الوحدة لإجراء التسوية');
      return;
    }
    setBusy(true);
    try {
      const res = await addBillingServiceApi(payload);
      if (res.mode === 'REVISE_INVOICE' && res.revision) {
        onDone(
          `أُضيفت الخدمة إلى الفاتورة ${res.revision.invoiceNo} بقيد تسوية (${res.revision.entryNo ?? '—'}) — تعديل رقم ${res.revision.revisionNo}. الفرق: ${nf(res.revision.delta)} ${res.revision.currency} (مخزون ${nf(res.revision.gl.inventory)} · مبيعات ${nf(res.revision.gl.cogs)} · مصروف ${nf(res.revision.gl.expense)})`,
          res.revision.invoiceId,
        );
      } else if (res.invoice) {
        onDone(
          `أُنشئت الفاتورة التكميلية ${res.invoice.invoiceNo} (${nf(res.invoice.total)} ${res.invoice.currency}) — محمّل على المخزون ${nf(res.invoice.capitalized)} · مبيعات ${nf(res.invoice.cogs ?? 0)} · مصروف ${nf(res.invoice.expensed)}`,
          res.invoice.id,
        );
      } else if (res.duplicate) {
        onDone('تم منع تكرار الطلب (مُسجَّل مسبقاً بنفس المعرّف).');
      } else {
        onDone(`أُضيفت الخدمة «${res.serviceName}» على ${res.rollCount} توب (${res.status === 'PRICED' ? 'مسعّرة وجاهزة للفوترة' : 'بانتظار التسعير'}) — بلا حركة مخزنية.`);
      }
      onClose();
    } catch (e) {
      if (e instanceof ApiRequestError && e.body?.code === 'DUPLICATE_SERVICE_WARNING') {
        const list = (e.body as unknown as { existingLines?: DuplicateMatch[] }).existingLines ?? [];
        setDupWarning(list);
      }
      setErr(e instanceof Error ? e.message : 'تعذّر حفظ الخدمة');
    } finally {
      setBusy(false);
    }
  };

  const handleRestoreExcluded = async (lineId: string) => {
    setBusy(true); setErr('');
    try {
      await excludeBilling([lineId], false, '');
      onDone('أُعيدت الخدمة الملغاة إلى قائمة التسعير بدلاً من إنشاء بند مكرر.');
      onClose();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'تعذّرت استعادة الخدمة');
    } finally {
      setBusy(false);
    }
  };

  if (!open || !jobId) return null;

  const activeDupList = dupWarning.length > 0 ? dupWarning : [];
  const activeInvObj = postedInvoices.find((i) => i.id === targetInvoiceId);

  return (
    <div role="dialog" aria-modal="true" aria-label="إضافة خدمة بعد الاستلام" data-testid="add-service-modal"
      className="fixed inset-0 z-[70] flex items-end justify-center bg-black/50 p-0 sm:items-center sm:p-4" dir="rtl">
      <div className="flex max-h-[96vh] w-full max-w-5xl flex-col overflow-hidden rounded-t-2xl bg-white shadow-2xl sm:rounded-2xl">
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b bg-slate-50 px-4 py-3">
          <div className="min-w-0">
            <h2 className="flex items-center gap-2 text-base font-black text-slate-900 sm:text-lg">
              <Plus className="h-5 w-5 text-indigo-600" />
              إضافة خدمة بعد الاستلام
            </h2>
            {doc && (
              <p className="mt-0.5 text-xs text-slate-600">
                المورد: <b>{doc.supplierName}</b> · مصنعية <b className="font-mono">{doc.jobNo}</b> · استلام <b className="font-mono">{doc.receiptNo ?? '—'}</b> · وحدة المخزون: <b className="rounded bg-indigo-100 px-1.5 text-indigo-900">{isKgJob ? 'كيلوغرام (KG)' : 'متر (M)'}</b>
              </p>
            )}
          </div>
          <button type="button" onClick={onClose} aria-label="إغلاق نافذة إضافة خدمة بعد الاستلام" className="rounded-lg border bg-white p-1.5 text-slate-600 hover:bg-slate-100"><X className="h-4 w-4" /></button>
        </div>

        {/* Body */}
        <div className="flex-1 space-y-4 overflow-y-auto p-3 text-xs sm:p-4 sm:text-sm">
          {loading && <div className="flex items-center justify-center gap-2 py-12 text-slate-500"><Loader2 className="h-5 w-5 animate-spin" />جارٍ تحميل الأتواب والألوان والفواتير…</div>}
          {err && <div role="alert" data-testid="add-service-error" className="rounded-lg border border-rose-300 bg-rose-50 p-2.5 text-xs font-bold text-rose-800">{err}</div>}

          {!loading && ctx && (
            <>
              <div className="rounded-lg border border-sky-200 bg-sky-50 px-3 py-2 text-[11px] text-sky-900">
                لا ينتج عن هذه العملية أي حركة مخزنية جديدة أو تعديل على كميات الأتواب أو الباركودات أو إرسالية الاستلام المطبوعة. تُربط الخدمة مباشرةً بالأَتواب المحددة فقط.
              </div>

              {/* 1) Service selection */}
              <section className="space-y-2 rounded-xl border p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="font-black text-slate-900">1) اختيار الخدمة</h3>
                  <div className="flex rounded-lg border bg-slate-100 p-0.5 text-xs">
                    <button type="button" onClick={() => { setServiceMode('PICK'); invalidate(); }} className={`rounded-md px-3 py-1 font-bold ${serviceMode === 'PICK' ? 'bg-white text-indigo-700 shadow-sm' : 'text-slate-600'}`}>من القائمة والدليل</button>
                    <button type="button" onClick={() => { setServiceMode('MANUAL'); invalidate(); }} className={`rounded-md px-3 py-1 font-bold ${serviceMode === 'MANUAL' ? 'bg-white text-indigo-700 shadow-sm' : 'text-slate-600'}`}>خدمة يدوية</button>
                  </div>
                </div>

                {serviceMode === 'PICK' ? (
                  <div className="space-y-2">
                    <input className="w-full rounded-lg border p-2 text-xs sm:text-sm" placeholder="ابحث في خدمات المورد وكامل دليل الخدمات…" value={svcSearch} onChange={(e) => setSvcSearch(e.target.value)} />
                    <select aria-label="اختر الخدمة" data-testid="add-svc-select" className="w-full rounded-lg border bg-white p-2 text-xs sm:text-sm"
                      value={serviceId} onChange={(e) => { setServiceId(e.target.value); setDupWarning([]); setConfirmDuplicate(false); invalidate(); }}>
                      <option value="">— اختر الخدمة —</option>
                      {supFiltered.length > 0 && (
                        <optgroup label="خدمات المورد الفعالة (مرتبطة بهذا المورد)">
                          {supFiltered.map((s) => <option key={`s-${s.id}`} value={s.id}>{s.name} — (خدمة المورد)</option>)}
                        </optgroup>
                      )}
                      {catRestFiltered.length > 0 && (
                        <optgroup label="كامل دليل الخدمات (أخرى)">
                          {catRestFiltered.map((s) => <option key={`c-${s.id}`} value={s.id}>{s.name}{s.code ? ` (${s.code})` : ''}</option>)}
                        </optgroup>
                      )}
                    </select>
                  </div>
                ) : (
                  <div className="space-y-2">
                    <input data-testid="add-svc-manual-name" className="w-full rounded-lg border p-2 text-xs sm:text-sm" placeholder="اكتب اسم الخدمة اليدوية (مثلاً: إعادة صباغة خاصة / فتح توب)…"
                      value={manualName} onChange={(e) => { setManualName(e.target.value); setDupWarning([]); setConfirmDuplicate(false); invalidate(); }} />
                    {ctx.permissions.canManageCatalog ? (
                      <label className="flex items-center gap-2 text-xs text-slate-700">
                        <input type="checkbox" checked={saveToCatalog} onChange={(e) => { setSaveToCatalog(e.target.checked); invalidate(); }} />
                        إضافة هذه الخدمة إلى دليل الخدمات العام وربطها بهذا المورد
                      </label>
                    ) : (
                      <p className="text-[11px] text-amber-800">تُسجَّل هذه الخدمة يدوياً على هذا المستند فقط (إضافتها إلى الدليل العام تتطلب صلاحية إدارة دليل الخدمات).</p>
                    )}
                  </div>
                )}
              </section>

              {/* 2) Scope selection */}
              <section className="space-y-2.5 rounded-xl border p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="font-black text-slate-900">2) نطاق تطبيق الخدمة</h3>
                  <span data-testid="add-svc-scope-summary" className="rounded-full bg-indigo-50 px-2.5 py-1 text-[11px] font-bold text-indigo-900">
                    {targetRolls.length} توب · {nf(qtySummary.qtySum, 2)} {isKgJob ? 'كغ' : 'م'}
                    {!isKgJob && qtySummary.wtSum > 0 ? ` · ${nf(qtySummary.wtSum, 2)} كغ` : ''}
                  </span>
                </div>

                <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
                  {([
                    ['DOC', 'كامل المستند', Layers],
                    ['ITEM', 'خامة / دسان', Layers],
                    ['COLOR', 'لون أو ألوان', Palette],
                    ['ROLLS', 'أتواب / باركود', ScanLine],
                  ] as const).map(([k, label, Icon]) => (
                    <button key={k} type="button" data-testid={`scope-btn-${k}`}
                      onClick={() => { setScopeType(k); invalidate(); }}
                      className={`flex items-center justify-center gap-1.5 rounded-lg border px-2 py-2 text-xs font-bold transition ${scopeType === k ? 'border-indigo-600 bg-indigo-600 text-white' : 'bg-white text-slate-700 hover:bg-slate-50'}`}>
                      <Icon className="h-3.5 w-3.5" /> {label}
                    </button>
                  ))}
                </div>

                {scopeType === 'ITEM' && (
                  <div className="grid gap-1.5 sm:grid-cols-2">
                    {ctx.items.map((it) => {
                      const on = itemIds.has(it.itemId);
                      return (
                        <label key={it.itemId} className={`flex cursor-pointer items-center gap-2 rounded-lg border p-2 text-xs ${on ? 'border-indigo-500 bg-indigo-50' : 'bg-white'}`}>
                          <input type="checkbox" checked={on} onChange={() => {
                            const n = new Set(itemIds); if (on) n.delete(it.itemId); else n.add(it.itemId); setItemIds(n); invalidate();
                          }} />
                          <div className="min-w-0 flex-1">
                            <b className="block truncate">{it.itemName}</b>
                            <span className="font-mono text-[10px] text-slate-500">دسان {it.designCode || it.internalCode || '—'} · {it.rollCount} توب · {nf(it.totalQty, 2)} {isKgJob ? 'كغ' : 'م'}</span>
                          </div>
                        </label>
                      );
                    })}
                  </div>
                )}

                {scopeType === 'COLOR' && (
                  <div className="grid gap-1.5 sm:grid-cols-2 lg:grid-cols-3">
                    {ctx.colors.map((c) => {
                      const key = c.colorId ?? '__NO_COLOR__';
                      const on = c.colorId ? colorIds.has(c.colorId) : includeNoColor;
                      return (
                        <label key={key} className={`flex cursor-pointer items-center gap-2 rounded-lg border p-2 text-xs ${on ? 'border-indigo-500 bg-indigo-50' : 'bg-white'}`}>
                          <input type="checkbox" checked={on} onChange={() => {
                            if (c.colorId) { const n = new Set(colorIds); if (on) n.delete(c.colorId); else n.add(c.colorId); setColorIds(n); }
                            else setIncludeNoColor(!on);
                            invalidate();
                          }} />
                          <div className="min-w-0 flex-1">
                            <b className="block truncate">{c.colorName} {c.colorCode ? <span className="font-mono text-slate-500">({c.colorCode})</span> : null}</b>
                            <span className="text-[10px] text-slate-500">{c.rollCount} توب · {nf(c.totalQty, 2)} {isKgJob ? 'كغ' : 'م'}</span>
                          </div>
                        </label>
                      );
                    })}
                  </div>
                )}

                {scopeType === 'ROLLS' && (
                  <div className="space-y-2">
                    <div className="flex flex-col gap-2 sm:flex-row">
                      <input data-testid="add-svc-barcode-input" className="flex-1 rounded-lg border p-2 font-mono text-xs" dir="ltr"
                        placeholder="امسح أو الصق باركودات (مفصولة بمسافة/فاصلة/سطر)…"
                        value={barcodeInput}
                        onChange={(e) => setBarcodeInput(e.target.value)}
                        onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addBarcodes(); } }} />
                      <button type="button" onClick={addBarcodes} className="rounded-lg bg-slate-800 px-3 py-2 text-xs font-bold text-white">إضافة بالباركود</button>
                      <input className="rounded-lg border p-2 text-xs sm:w-48" placeholder="تصفية القائمة…" value={rollFilter} onChange={(e) => setRollFilter(e.target.value)} />
                    </div>
                    {barcodeErr && <div className="rounded bg-rose-50 px-2 py-1 text-[11px] font-bold text-rose-700">{barcodeErr}</div>}
                    <div className="flex gap-2 text-[11px]">
                      <button type="button" className="font-bold text-indigo-700 underline" onClick={() => { setRollIds(new Set(ctx.rolls.map((r) => r.id))); invalidate(); }}>تحديد الكل ({ctx.rolls.length})</button>
                      <button type="button" className="font-bold text-slate-600 underline" onClick={() => { setRollIds(new Set()); invalidate(); }}>مسح التحديد</button>
                    </div>
                    <div className="max-h-56 overflow-auto rounded-lg border">
                      <table className="w-full min-w-[600px] text-xs">
                        <thead className="sticky top-0 bg-slate-100"><tr><th className="p-1.5" /><th className="p-1.5 text-right">الباركود</th><th className="p-1.5 text-right">الخامة</th><th className="p-1.5 text-right">اللون</th><th className="p-1.5">المستلم</th><th className="p-1.5">المتبقي</th><th className="p-1.5">الحالة</th><th className="p-1.5">التكلفة</th></tr></thead>
                        <tbody>
                          {filteredRollsForPick.map((r) => {
                            const on = rollIds.has(r.id);
                            return (
                              <tr key={r.id} className={`cursor-pointer border-t ${on ? 'bg-indigo-50' : 'hover:bg-slate-50'}`}
                                onClick={() => { const n = new Set(rollIds); if (on) n.delete(r.id); else n.add(r.id); setRollIds(n); invalidate(); }}>
                                <td className="p-1.5 text-center"><input type="checkbox" readOnly checked={on} aria-label={`توب ${r.barcode}`} /></td>
                                <td className="p-1.5 font-mono font-bold" dir="ltr">{r.barcode}</td>
                                <td className="p-1.5">{r.item_name}</td>
                                <td className="p-1.5">{r.color_name ?? '—'} {r.color_code ? <span className="font-mono text-[10px] text-slate-500">({r.color_code})</span> : null}</td>
                                <td className="p-1.5 text-center font-mono">{nf(r.original_len_m, 2)} {isKgJob ? 'كغ' : 'م'}{!isKgJob && r.weight_kg != null ? ` / ${nf(r.weight_kg, 2)} كغ` : ''}</td>
                                <td className="p-1.5 text-center font-mono">{nf(r.current_len_m, 2)}</td>
                                <td className="p-1.5 text-center"><span className={`rounded px-1.5 py-0.5 text-[10px] font-bold ${r.status === 'SOLD' ? 'bg-amber-100 text-amber-800' : r.status === 'AVAILABLE' ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-200 text-slate-700'}`}>{ROLL_STATUS_LABEL[r.status] ?? r.status}</span></td>
                                <td className="p-1.5 text-center font-mono">{r.unit_cost != null ? `${nf(r.unit_cost, 4)} ${r.currency_code ?? ''}` : '—'}</td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}

                {qtySummary.soldCount > 0 && (
                  <div className="flex items-center gap-1.5 rounded-lg bg-amber-50 px-2.5 py-1.5 text-[11px] font-bold text-amber-900">
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                    يوجد {qtySummary.soldCount} توب مباع أو مستهلك جزئياً ضمن النطاق؛ ستُحمَّل تكلفة المتبقي على المخزون ويُعالج المباع حسب السياسة المحاسبية المختارة.
                  </div>
                )}
              </section>

              {/* 3) Pricing unit, qty, price, reason */}
              <section className="space-y-2.5 rounded-xl border p-3">
                <h3 className="font-black text-slate-900">3) وحدة التسعير والكمية والسعر</h3>
                <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
                  {(['METER', 'KG', 'ROLL', 'FIXED'] as PricingUnit[]).map((u) => {
                    const dis = isKgJob && u === 'METER';
                    return (
                      <button key={u} type="button" disabled={dis} data-testid={`unit-btn-${u}`}
                        title={dis ? 'المصنعية بوحدة الكيلوغرام — لا تحويل تلقائي إلى متر' : undefined}
                        onClick={() => { setPricingUnit(u); setQtyOverride(''); invalidate(); }}
                        className={`rounded-lg border px-2 py-2 text-xs font-bold ${pricingUnit === u ? 'border-indigo-600 bg-indigo-50 text-indigo-900' : 'bg-white text-slate-700'} disabled:cursor-not-allowed disabled:opacity-40`}>
                        {UNIT_LABEL[u]}
                      </button>
                    );
                  })}
                </div>

                <div className="grid gap-2 sm:grid-cols-4">
                  <div>
                    <label className="mb-1 block text-[11px] font-bold text-slate-600">الكمية المستحقة ({UNIT_LABEL[pricingUnit]})</label>
                    <input type="number" min="0" step="0.001" data-testid="add-svc-qty"
                      className="w-full rounded-lg border p-2 font-mono text-xs"
                      placeholder={qtySummary.computed != null ? String(qtySummary.computed) : 'أدخل يدوياً'}
                      value={qtyOverride !== '' ? qtyOverride : (qtySummary.computed != null ? String(qtySummary.computed) : '')}
                      onChange={(e) => { setQtyOverride(e.target.value); invalidate(); }} />
                    <span className="text-[10px] text-slate-500">محسوبة تلقائياً: {qtySummary.computed != null ? `${nf(qtySummary.computed, 3)} ${UNIT_LABEL[pricingUnit]}` : 'تحتاج إدخالاً يدوياً'}</span>
                  </div>
                  <div>
                    <label className="mb-1 block text-[11px] font-bold text-slate-600">سعر الوحدة {mode === 'PENDING_LINE' ? '(اختياري الآن)' : '*'}</label>
                    <input type="number" min="0" step="0.0001" data-testid="add-svc-price"
                      className="w-full rounded-lg border p-2 font-mono text-xs" placeholder="0.0000"
                      value={unitPrice} onChange={(e) => { setUnitPrice(e.target.value); invalidate(); }} />
                    {preview?.suggestedPrice && (
                      <button type="button" className="mt-0.5 text-[10px] font-bold text-indigo-700 underline"
                        onClick={() => { setUnitPrice(String(preview.suggestedPrice!.unitPrice)); if (!branch.locked) setCurrencyCode(preview.suggestedPrice!.currencyCode); invalidate(); }}>
                        المقترح: {nf(preview.suggestedPrice.unitPrice, 4)} {preview.suggestedPrice.currencyCode}
                      </button>
                    )}
                  </div>
                  <div>
                    <label className="mb-1 block text-[11px] font-bold text-slate-600">العملة</label>
                    <select aria-label="العملة" disabled={branch.locked} className="w-full rounded-lg border p-2 text-xs"
                      value={branch.locked ? branch.currency : currencyCode}
                      onChange={(e) => { setCurrencyCode(e.target.value); invalidate(); }}>
                      {SUPPORTED_CURRENCIES.filter((c) => !branch.locked || c.code === branch.currency).map((c) => <option key={c.code}>{c.code}</option>)}
                    </select>
                    {!branch.locked && currencyCode !== branch.currency && (
                      <span data-testid="currency-mismatch-badge" className="mt-1 inline-flex items-center gap-1 rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-bold text-amber-800">
                        ⚠️ مخالفة لعملة الفرع ({branch.currency})
                      </span>
                    )}
                  </div>
                  <div className="flex flex-col justify-center rounded-lg bg-slate-50 p-2 text-center">
                    <span className="text-[10px] text-slate-500">الإجمالي التقديري</span>
                    <b className="font-mono text-sm text-slate-900">{effTotal != null ? `${nf(effTotal)} ${branch.locked ? branch.currency : currencyCode}` : '—'}</b>
                  </div>
                </div>

                {!isKgJob && pricingUnit === 'KG' && qtySummary.wtMissing > 0 && (
                  <p className="rounded bg-amber-50 p-2 text-[11px] font-bold text-amber-900">
                    {qtySummary.wtMissing} من الأتواب المحددة بلا وزن مسجّل؛ أدخل الكمية بالكيلو يدوياً مع السبب (لا تحويل تلقائي من المتر).
                  </p>
                )}

                {(qtyDiff || (qtySummary.computed == null && qtyOverride.trim() !== '')) && (
                  <input className="w-full rounded-lg border border-amber-300 bg-amber-50 p-2 text-xs" placeholder="سبب تعديل الكمية المستحقة عن المحسوبة من الأتواب (إلزامي)…"
                    value={overrideReason} onChange={(e) => { setOverrideReason(e.target.value); invalidate(); }} />
                )}

                {serviceMode === 'PICK' && serviceId && (
                  <label className="flex items-center gap-2 text-xs text-slate-700">
                    <input type="checkbox" checked={saveAsSupplierPrice} onChange={(e) => setSaveAsSupplierPrice(e.target.checked)} />
                    حفظ هذا السعر كسعر افتراضي للمورد
                  </label>
                )}

                <textarea data-testid="add-svc-reason" className="w-full rounded-lg border p-2 text-xs" rows={2}
                  placeholder="سبب إضافة الخدمة (إلزامي — 3 أحرف على الأقل، مثلاً: خدمة نُسيت عند الاستلام / إعادة صباغة لعدم مطابقة الدرجة)…"
                  value={reason} onChange={(e) => setReason(e.target.value)} />
              </section>

              {/* Duplicate warning */}
              {(activeDupList.length > 0 || localDupHint.length > 0) && (
                <section data-testid="dup-service-warning" className="space-y-2 rounded-xl border-2 border-amber-400 bg-amber-50 p-3 text-xs">
                  <div className="flex items-center gap-2 font-black text-amber-900">
                    <ShieldAlert className="h-4 w-4" />
                    تنبيه: هذه الخدمة مسجلة مسبقاً على هذا المستند
                  </div>
                  <div className="space-y-1.5">
                    {(activeDupList.length > 0 ? activeDupList : localDupHint.map((l) => ({ ...l, overlapRollCount: l.overlapCount, overlapBarcodes: [] as string[] }))).map((d) => (
                      <div key={d.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-white p-2">
                        <div>
                          <b>{d.serviceName}</b> · <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-bold">{STATUS_LABEL[d.status] ?? d.status}</span>
                          {d.invoiceNo && <span className="ms-1 font-mono text-[10px] text-emerald-700">({d.invoiceNo})</span>}
                          <div className="mt-0.5 text-[11px] text-slate-600">
                            الكمية: <b className="font-mono">{nf(d.billableQty, 2)} {UNIT_LABEL[d.pricingUnit]}</b> · السعر: <b className="font-mono">{d.unitPrice != null ? `${nf(d.unitPrice, 4)} ${d.currencyCode ?? ''}` : 'غير مسعّر'}</b>
                            {d.total != null ? <> · الإجمالي: <b className="font-mono">{nf(d.total)}</b></> : null}
                            {d.overlapRollCount > 0 && <span className="ms-1 font-bold text-rose-700">· تداخل في {d.overlapRollCount} توب</span>}
                          </div>
                          {d.excludeNote && <div className="text-[10px] text-slate-500">سبب الاستبعاد السابق: {d.excludeNote}</div>}
                        </div>
                        {d.status === 'EXCLUDED' && (
                          <button type="button" disabled={busy} onClick={() => void handleRestoreExcluded(d.id)}
                            className="rounded-lg border border-indigo-300 bg-indigo-50 px-2.5 py-1 text-[11px] font-bold text-indigo-800">
                            استعادة الخدمة الملغاة بدلاً من التكرار
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                  <label className="flex cursor-pointer items-center gap-2 font-bold text-amber-950">
                    <input type="checkbox" data-testid="confirm-dup-checkbox" checked={confirmDuplicate} onChange={(e) => setConfirmDuplicate(e.target.checked)} />
                    أؤكد أن إضافة هذه الخدمة مرة أخرى مقصودة (مثل إعادة صباغة / غسيل ثانٍ) والسبب موثّق أعلاه.
                  </label>
                </section>
              )}

              {/* 4) Handling mode (uninvoiced / supplemental invoice / revise existing invoice) */}
              <section className="space-y-2.5 rounded-xl border p-3">
                <h3 className="font-black text-slate-900">4) طريقة التسجيل والفوترة</h3>
                <div className="grid gap-2 sm:grid-cols-3">
                  <label className={`cursor-pointer rounded-xl border p-2.5 text-xs ${mode === 'PENDING_LINE' ? 'border-indigo-600 bg-indigo-50' : 'bg-white'}`}>
                    <input type="radio" className="me-1.5" name={`${radioId}-addMode`} checked={mode === 'PENDING_LINE'} onChange={() => { setMode('PENDING_LINE'); invalidate(); }} />
                    <b>بند داخل المستند (غير مفوتر)</b>
                    <p className="mt-1 text-[10px] text-slate-600">يُحفظ «بانتظار التسعير» أو «مسعّر» ويُفوتر لاحقاً.</p>
                  </label>

                  <label className={`rounded-xl border p-2.5 text-xs ${!ctx.permissions.canCreateInvoice ? 'cursor-not-allowed opacity-50' : 'cursor-pointer'} ${mode === 'SUPPLEMENTAL_INVOICE' ? 'border-emerald-600 bg-emerald-50' : 'bg-white'}`}>
                    <input type="radio" className="me-1.5" name={`${radioId}-addMode`} disabled={!ctx.permissions.canCreateInvoice}
                      checked={mode === 'SUPPLEMENTAL_INVOICE'} onChange={() => { setMode('SUPPLEMENTAL_INVOICE'); invalidate(); }} />
                    <b>فاتورة تكميلية مستقلة</b>
                    <p className="mt-1 text-[10px] text-slate-600">فاتورة جديدة مرتبطة بالمستند الأصلي وتُحمّل على الأتواب المحددة.{!ctx.permissions.canCreateInvoice ? ' (تتطلب صلاحية إنشاء/اعتماد الفوترة)' : ''}</p>
                  </label>

                  {postedInvoices.length > 0 && (
                    <label className={`rounded-xl border p-2.5 text-xs ${!ctx.permissions.canReviseInvoice ? 'cursor-not-allowed opacity-50' : 'cursor-pointer'} ${mode === 'REVISE_INVOICE' ? 'border-amber-600 bg-amber-50' : 'bg-white'}`}>
                      <input type="radio" className="me-1.5" name={`${radioId}-addMode`} disabled={!ctx.permissions.canReviseInvoice}
                        checked={mode === 'REVISE_INVOICE'} onChange={() => { setMode('REVISE_INVOICE'); setSoldPolicy('COGS'); invalidate(); }} />
                      <b>إضافة لفاتورة معتمدة (تسوية)</b>
                      <p className="mt-1 text-[10px] text-slate-600">يبقى رقم الفاتورة ثابتاً مع قيد تسوية وتحميل الأتواب.{!ctx.permissions.canReviseInvoice ? ' (تتطلب صلاحية تعديل الفاتورة المعتمدة)' : ''}</p>
                    </label>
                  )}
                </div>

                {mode === 'SUPPLEMENTAL_INVOICE' && (
                  <div className="grid gap-2 rounded-lg bg-emerald-50/60 p-2.5 sm:grid-cols-3">
                    <input className="rounded border bg-white p-2 text-xs" placeholder="رقم فاتورة المورد التكميلية *" value={suppNo} onChange={(e) => setSuppNo(e.target.value)} />
                    <DateInput className="rounded border bg-white p-2 text-xs" value={suppDate} onChange={(e) => setSuppDate(e.target.value)} />
                    {postedInvoices.length > 0 ? (
                      <select aria-label="ربط بالفاتورة الأصلية" className="rounded border bg-white p-2 text-xs" value={parentInvoiceId} onChange={(e) => setParentInvoiceId(e.target.value)}>
                        <option value="">بدون ربط بفاتورة سابقة</option>
                        {postedInvoices.map((i) => <option key={i.id} value={i.id}>مرتبطة بـ {i.invoice_no} ({nf(i.total)} {i.currency_code})</option>)}
                      </select>
                    ) : <div />}
                  </div>
                )}

                {mode === 'REVISE_INVOICE' && postedInvoices.length > 0 && (
                  <div className="rounded-lg bg-amber-50/70 p-2.5 text-xs">
                    <label className="mb-1 block font-bold">اختر الفاتورة المعتمدة:</label>
                    <select aria-label="الفاتورة المعتمدة" className="w-full rounded border bg-white p-2 text-xs" value={targetInvoiceId} onChange={(e) => { setTargetInvoiceId(e.target.value); invalidate(); }}>
                      {postedInvoices.map((i) => <option key={i.id} value={i.id}>{i.invoice_no} — فاتورة المورد {i.supplier_invoice_no} · {nf(i.total)} {i.currency_code} (تعديل #{i.revision_no})</option>)}
                    </select>
                    {activeInvObj && <p className="mt-1 text-[10px] text-amber-900">تُحسب التسوية بعملة الفاتورة ({activeInvObj.currency_code}) ويُحفظ سجل تعديل كامل مع بقاء رقمها {activeInvObj.invoice_no}.</p>}
                  </div>
                )}

                {(mode === 'SUPPLEMENTAL_INVOICE' || mode === 'REVISE_INVOICE') && (
                  <div className="space-y-1.5 rounded-lg border bg-slate-50 p-2.5 text-xs">
                    <b className="block">سياسة معالجة الجزء المباع من الأتواب:</b>
                    <div className="flex flex-wrap gap-3">
                      <label className="flex cursor-pointer items-center gap-1.5">
                        <input type="radio" name={`${radioId}-soldPolicy`} checked={soldPolicy === 'EXPENSE'} onChange={() => { setSoldPolicy('EXPENSE'); invalidate(); }} />
                        <span>مصروف أجرة مصنعية (<code>EXPENSE</code>)</span>
                      </label>
                      <label className="flex cursor-pointer items-center gap-1.5">
                        <input type="radio" name={`${radioId}-soldPolicy`} checked={soldPolicy === 'COGS'} onChange={() => { setSoldPolicy('COGS'); invalidate(); }} />
                        <span>تسوية تكلفة المبيعات (<code>COGS</code>)</span>
                      </label>
                    </div>
                  </div>
                )}

                {mode === 'SUPPLEMENTAL_INVOICE' && doc.jobKind === 'LEGACY_RECEIPT' && (doc.legacyBillingStatus === 'UNKNOWN' || doc.legacyBillingStatus === 'PARTIAL' || doc.legacyBillingStatus === 'FULL') && (
                  <div className="space-y-1.5 rounded-lg border border-rose-200 bg-rose-50 p-2.5 text-xs">
                    <p className="font-bold text-rose-800">استلام مرحّل من البرنامج القديم (الحالة: {doc.legacyBillingStatus}) — تحقق من عدم ازدواج المديونية:</p>
                    <label className="flex items-center gap-1.5"><input type="checkbox" checked={ackUnknown} onChange={(e) => setAckUnknown(e.target.checked)} />أؤكد أن هذه الخدمة الإضافية غير محتسبة سابقاً على المورد</label>
                    {ctx.openingBalances.length > 0 && (
                      <label className="flex items-center gap-1.5"><input type="checkbox" checked={ackOpening} onChange={(e) => setAckOpening(e.target.checked)} />أؤكد مراجعة الرصيد الافتتاحي ({ctx.openingBalances.map((b) => `${nf(b.balance)} ${b.currency}`).join('، ')})</label>
                    )}
                  </div>
                )}
              </section>

              {/* 5) Preview panel */}
              {preview && (
                <section data-testid="add-svc-preview" className="space-y-3 rounded-xl border-2 border-indigo-200 bg-indigo-50/40 p-3 text-xs">
                  <div className="flex items-center gap-2 font-black text-indigo-950">
                    <CheckCircle2 className="h-4 w-4 text-emerald-600" />
                    معاينة الأثر المالي والمخزني (لم يُحفظ شيء بعد)
                  </div>

                  {preview.glExpensePolicy && preview.glCogsPolicy && (
                    <div className="grid gap-2 sm:grid-cols-2">
                      {([
                        ['EXPENSE', 'سياسة مصروف الأجرة (EXPENSE)', preview.glExpensePolicy],
                        ['COGS', 'سياسة تكلفة المبيعات (COGS)', preview.glCogsPolicy],
                      ] as const).map(([key, title, g]) => (
                        <div key={key} className={`rounded-lg border p-2 ${soldPolicy === key ? 'border-indigo-500 bg-white ring-1 ring-indigo-300' : 'bg-white/60'}`}>
                          <div className="mb-1 flex items-center justify-between font-bold">
                            <span>{title}</span>
                            {soldPolicy === key && <span className="rounded bg-indigo-600 px-1.5 py-0.5 text-[10px] text-white">المعتمدة</span>}
                          </div>
                          <div className="grid grid-cols-2 gap-1 font-mono text-[11px]">
                            <span>مدين المخزون: <b>{nf(g.inventory)}</b></span>
                            <span>مدين تكلفة المبيعات: <b>{nf(g.cogs)}</b></span>
                            <span>مدين مصروف الأجرة: <b>{nf(g.expense)}</b></span>
                            <span>دائن ذمة المورد: <b>{nf(g.ap)}</b></span>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}

                  {preview.revisionPreview && (
                    <div data-testid="add-svc-rev-preview" className="rounded-lg border border-amber-300 bg-amber-50 p-2.5 text-xs">
                      <b>أثر التسوية على الفاتورة {preview.revisionPreview.invoiceNo}:</b>
                      <div className="mt-1 grid grid-cols-2 gap-1 font-mono sm:grid-cols-4">
                        <span>قبل: {nf(preview.revisionPreview.before.total)} {preview.revisionPreview.currency}</span>
                        <span>بعد: {nf(preview.revisionPreview.after.total)} {preview.revisionPreview.currency}</span>
                        <span>الفرق: <b>{preview.revisionPreview.delta >= 0 ? '+' : ''}{nf(preview.revisionPreview.delta)}</b></span>
                        <span>رصيد المورد: {nf(preview.revisionPreview.balance.before)} ← <b>{nf(preview.revisionPreview.balance.after)}</b></span>
                      </div>
                    </div>
                  )}

                  {preview.rollsPreview.length > 0 && (
                    <div className="max-h-56 overflow-auto rounded-lg border bg-white">
                      <table className="w-full min-w-[720px] text-[11px]">
                        <thead className="sticky top-0 bg-slate-100"><tr><th className="p-1.5 text-right">الباركود</th><th className="p-1.5 text-right">اللون</th><th className="p-1.5">المتبقي/الأصلي</th><th className="p-1.5">المباع %</th><th className="p-1.5">الحصة</th><th className="p-1.5">للمخزون</th><th className="p-1.5">للمباع (COGS/مصروف)</th><th className="p-1.5">تكلفة الوحدة قبل ← بعد</th></tr></thead>
                        <tbody>
                          {preview.rollsPreview.map((r) => (
                            <tr key={r.rollId} className="border-t">
                              <td className="p-1.5 font-mono font-bold" dir="ltr">{r.barcode}</td>
                              <td className="p-1.5">{r.colorName ?? '—'}</td>
                              <td className="p-1.5 text-center font-mono">{nf(r.remainingLenM, 2)} / {nf(r.originalQty, 2)}</td>
                              <td className="p-1.5 text-center font-mono">{nf(r.soldPct, 1)}%{r.reason ? <div className="text-[9px] text-amber-700">{REASON_LABEL[r.reason] ?? r.reason}</div> : null}</td>
                              <td className="p-1.5 text-center font-mono font-bold">{nf(r.share)}</td>
                              <td className="p-1.5 text-center font-mono text-emerald-700">{nf(r.capInv)}</td>
                              <td className="p-1.5 text-center font-mono text-amber-800">{nf(r.cogsInv + r.expInv)}</td>
                              <td className="p-1.5 text-center font-mono">{r.unitCostBefore != null ? nf(r.unitCostBefore, 4) : '—'} ← <b>{r.unitCostAfter != null ? nf(r.unitCostAfter, 4) : '—'}</b> {r.rollCurrency ?? ''}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </section>
              )}
            </>
          )}
        </div>

        {/* Footer */}
        <div className="flex flex-col-reverse gap-2 border-t bg-slate-50 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
          <button type="button" onClick={onClose} className="w-full rounded-lg border bg-white px-4 py-2 text-xs font-bold text-slate-700 sm:w-auto">إلغاء</button>
          <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
            <button type="button" disabled={busy || loading || !ctx} data-testid="add-svc-preview-btn"
              onClick={() => void handlePreview()}
              className="flex items-center gap-1.5 rounded-lg border border-indigo-400 bg-white px-4 py-2 text-xs font-black text-indigo-800 disabled:opacity-40">
              {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Eye className="h-3.5 w-3.5" />}
              معاينة الأثر المالي والمخزني
            </button>
            <button type="button" disabled={busy || loading || !ctx || !targetRolls.length || reason.trim().length < 3}
              data-testid="add-svc-submit-btn"
              onClick={() => void handleSubmit()}
              className="rounded-lg bg-emerald-600 px-4 py-2 text-xs font-black text-white disabled:opacity-40">
              {mode === 'REVISE_INVOICE' ? 'اعتماد الإضافة بقيد تسوية' : mode === 'SUPPLEMENTAL_INVOICE' ? 'إصدار الفاتورة التكميلية' : 'إضافة الخدمة إلى المستند'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
