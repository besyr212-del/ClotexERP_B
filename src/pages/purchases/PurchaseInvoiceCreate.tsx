import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link, useNavigate } from 'react-router-dom';
import { ArrowRight, Loader2, Plus, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { pickList, useFreshPickLists } from '../../lib/pickLists';
import { fetchMe, type AuthUser } from '../../lib/api/authApi';
import { ApiRequestError } from '../../lib/api/client';
import { getSupplierStatementByCurrency } from '../../lib/api/partyStatementsApi';
import { canPriceUser } from '../../lib/priceAccess';
import {
  buildPartyPreviousBalanceView,
  extractBalancesByCurrency,
  partyBalanceToneColorClass,
} from '../../lib/invoices/partyPreviousBalance';
import { listSuppliers, type ApiSupplier } from '../../lib/api/suppliersApi';
import { listWarehouses, type ApiWarehouse } from '../../lib/api/warehousesApi';
import { listCashboxes, type CashboxDto } from '../../lib/api/cashboxesApi';
import { createPurchaseInvoice, type PurchaseInvoiceCreatePayload } from '../../lib/api/purchaseInvoicesApi';
import { createCatalogItem, createOperatingWarehouse, listCatalog, listOperatingWarehouses, type CatalogItem, type CatalogKind, type CatalogUnit, type OperatingWarehouse } from '../../lib/api/purchaseCatalogApi';
import { useCurrencyWithBranchDefault, useDefaultCurrency } from '../../hooks/useDefaultCurrency';
import { isNativeEgpRateIgnored } from '../../lib/nativeLedgerUi';
import { useToast } from '../../components/NonBlockingToast';
import { SmartPartySearch } from '../../components/SmartPartySearch';
import { DateInput } from '../../components/common/DateInput';
import { BranchCurrencyUnknownNotice } from '../../components/common/BranchCurrencyUnknownNotice';
import { todayYmd } from '../../lib/businessDate';

type Kind = CatalogKind;
type Unit = CatalogUnit;
const KIND: Record<Kind, string> = { FABRIC: 'قماش', YARN: 'خيط', OTHER: 'مواد أخرى' };
const KIND_TR: Record<Kind, string> = { FABRIC: 'Kumaş', YARN: 'İplik', OTHER: 'Diğer Malzemeler' };
/** وحدات القياس المناسبة لكل نوع مادة. */
const UNITS: Record<Kind, Unit[]> = { FABRIC: ['meter', 'yard', 'kg'], YARN: ['kg', 'package'], OTHER: ['piece', 'package', 'kg', 'meter'] };
const VALID_UNITS: readonly Unit[] = ['meter', 'yard', 'kg', 'package', 'piece'];
const UNIT_LABEL: Record<Unit, string> = { meter: 'متر', yard: 'ياردة', kg: 'كيلوغرام', package: 'طرد', piece: 'قطعة' };
const UNIT_LABEL_TR: Record<Unit, string> = { meter: 'Metre', yard: 'Yarda', kg: 'Kilogram', package: 'Paket', piece: 'Adet' };
const CURRENCIES = ['USD', 'EGP', 'TRY', 'SYP'] as const;

/** يضمن أن وحدة السطر دائماً ضمن القيم المعتمدة ولا تبقى فارغة '' أو undefined أبداً (N-0249). */
export function normalizePurchaseUnit(raw: unknown, kind: Kind = 'FABRIC'): Unit {
  const s = String(raw ?? '').trim().toLowerCase();
  if ((VALID_UNITS as readonly string[]).includes(s)) return s as Unit;
  const fallback = UNITS[kind]?.[0] ?? 'meter';
  return (VALID_UNITS as readonly string[]).includes(fallback) ? fallback : 'meter';
}

interface Line { catalogItemId: string; whName: string; opWhId: string; kind: Kind; unit: Unit; name: string; designCode: string; colorName: string; colorCode: string; widthCm: string; gsm: string; qty: string; price: string; warehouseId: string }
const fromCatalog = (c: CatalogItem): Line => ({ catalogItemId: c.id, whName: c.operatingWarehouseName ?? '', opWhId: c.operatingWarehouseId ?? '', kind: c.materialKind, unit: normalizePurchaseUnit(c.defaultUnit, c.materialKind), name: c.name, designCode: c.designCode ?? '', colorName: c.colorName ?? '', colorCode: c.colorCode ?? '', widthCm: c.widthCm ? String(c.widthCm) : '', gsm: c.gsm ? String(c.gsm) : '', qty: '', price: '', warehouseId: '' });
const r2 = (n: number) => Math.round(n * 100) / 100;
const nf = (n: number) => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const inp = 'w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm focus:border-indigo-400 focus:outline-none focus:ring-2 focus:ring-indigo-100';

/** فاتورة شراء (للمحاسب): بنود بوحدات المتر/الكيلو/الطرد/القطعة، وإجماليات تلقائية، واستلام عبر المخزن بلا أي مخزون أو قيد مكرر. */
export function PurchaseInvoiceCreate() {
  const { t: tCommon, i18n } = useTranslation('common');
  const { t: tInv } = useTranslation('invoices');
  const isTr = i18n.language === 'tr';
  const K = isTr ? KIND_TR : KIND;
  const UL = isTr ? UNIT_LABEL_TR : UNIT_LABEL;
  const nav = useNavigate();
  const { showToast } = useToast();
  const [suppliers, setSuppliers] = useState<ApiSupplier[]>([]), [warehouses, setWarehouses] = useState<ApiWarehouse[]>([]), [cashboxes, setCashboxes] = useState<CashboxDto[]>([]);
  const [supplierId, setSupplierId] = useState(''), [supplierInvoiceNo, setSupplierInvoiceNo] = useState(''), [date, setDate] = useState(todayYmd());
  const { defaultCurrency: branchDefaultCurrency, loaded: branchLoaded, loading: branchLoading, epoch: branchEpoch, retry: retryBranchCurrency } = useDefaultCurrency();
  const [currency, setCurrencyRaw] = useCurrencyWithBranchDefault<string>(CURRENCIES);
  const setCurrency = (v: string) => {
    const next = String(v || '').trim().toUpperCase();
    setCurrencyRaw((CURRENCIES as readonly string[]).includes(next) ? next : branchDefaultCurrency);
  };
  const [manualRate, setManualRate] = useState(false), [rate, setRate] = useState('');
  const nativeEgpRateIgnored = isNativeEgpRateIgnored(branchDefaultCurrency, currency);
  const effectiveManualRate = !nativeEgpRateIgnored && manualRate;
  const [warehouseId, setWarehouseId] = useState(''), [notes, setNotes] = useState(''), [viaWarehouse] = useState(false);
  const [lines, setLines] = useState<Line[]>([]);
  const [catalog, setCatalog] = useState<CatalogItem[]>([]), [opWhs, setOpWhs] = useState<OperatingWarehouse[]>([]), [newItem, setNewItem] = useState(false);
  const [payMethod, setPayMethod] = useState<'CASH' | 'CREDIT'>('CREDIT'), [opWhDefault, setOpWhDefault] = useState('');
  const [discount, setDiscount] = useState(''), [tax, setTax] = useState(''), [cashboxId, setCashboxId] = useState('');
  const [busy, setBusy] = useState(false), [err, setErr] = useState('');
  const [permUser, setPermUser] = useState<AuthUser | null>(null);
  useEffect(() => {
    let live = true;
    void fetchMe()
      .then((u) => { if (live) setPermUser(u); })
      .catch(() => { if (live) setPermUser(null); });
    return () => { live = false; };
  }, [branchEpoch]);
  const canPostInvoice = canPriceUser(permUser, 'purchases.invoices');
  const [supplierBalanceState, setSupplierBalanceState] = useState<{
    key: string;
    balances: Record<string, number> | null;
    failed: boolean;
    forbidden?: boolean;
  }>({ key: '', balances: null, failed: false });
  const balanceTargetKey = `supplier:${supplierId}:${date}`;
  useEffect(() => {
    if (!canPostInvoice || !supplierId) return;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(supplierId)) {
      setSupplierBalanceState({ key: balanceTargetKey, balances: null, failed: true });
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const res = await getSupplierStatementByCurrency(supplierId, { period: 'full', toDate: date });
        if (!cancelled) {
          setSupplierBalanceState({
            key: balanceTargetKey,
            balances: extractBalancesByCurrency(res.data.byCurrency),
            failed: false,
            forbidden: false,
          });
        }
      } catch (error) {
        if (!cancelled) {
          const isForbidden = error instanceof ApiRequestError && error.statusCode === 403;
          setSupplierBalanceState({
            key: balanceTargetKey,
            balances: null,
            failed: !isForbidden,
            forbidden: isForbidden,
          });
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [canPostInvoice, supplierId, date, balanceTargetKey]);
  const isSupplierBalanceReady = supplierBalanceState.key === balanceTargetKey;
  const supplierBalanceView = isSupplierBalanceReady
    ? buildPartyPreviousBalanceView({
        side: 'supplier',
        invoiceCurrency: currency,
        balancesByCurrency: supplierBalanceState.balances,
        zeroBalanceLabel: tInv('party.zeroBalance'),
      })
    : null;

  useEffect(() => {
    void listSuppliers({ pageSize: 500 }).then((r) => setSuppliers(r.data)).catch(() => undefined);
    void listWarehouses({}).then(setWarehouses).catch(() => undefined);
    void listCatalog().then(setCatalog).catch(() => undefined);
    void listOperatingWarehouses().then(setOpWhs).catch(() => undefined);
    void listCashboxes({ active: true }).then((r) => setCashboxes(r.data.filter((c) => c.account_kind !== 'CHECKS'))).catch(() => undefined);
  }, []);
  useFreshPickLists(['treasury', 'inventory', 'suppliers'], [
    pickList({ rows: suppliers, load: async () => (await listSuppliers({ pageSize: 500 })).data, apply: setSuppliers, selected: [supplierId] }),
    pickList({ rows: warehouses, load: () => listWarehouses({}), apply: setWarehouses, selected: [warehouseId] }),
    pickList({ rows: cashboxes, load: async () => (await listCashboxes({ active: true })).data.filter((c) => c.account_kind !== 'CHECKS'), apply: setCashboxes, selected: [cashboxId] }),
  ]);

  const lineTotal = (l: Line) => r2((Number(l.qty) || 0) * (Number(l.price) || 0));
  const subtotal = useMemo(() => r2(lines.reduce((a, l) => a + lineTotal(l), 0)), [lines]);
  const discountN = Math.max(0, Number(discount) || 0), taxN = Math.max(0, Number(tax) || 0);
  const total = r2(Math.max(0, subtotal - discountN) + taxN);
  const paidN = payMethod === 'CASH' ? total : 0;
  const remaining = r2(Math.max(0, total - paidN));
  const set = (i: number, patch: Partial<Line>) => setLines((ls) => ls.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  const cashboxesForCcy = cashboxes.filter((c) => c.currency_code === currency);

  const save = async (confirm: boolean) => {
    if (!branchLoaded) return;
    setErr('');
    try {
      const validationErr = validatePurchaseInvoiceCreateForm(
        {
          supplierId,
          supplierInvoiceNo,
          lines,
          opWhDefault,
          hasOperatingWarehouses: opWhs.length > 0,
          discountN,
          subtotal,
          payMethod,
          total,
          confirm,
          cashboxId,
          currency,
          effectiveManualRate,
          rate,
        },
        tInv,
      );
      if (validationErr) throw new Error(validationErr);
      const valid = lines;
      const noConversion = nativeEgpRateIgnored || (currency !== 'USD' && !effectiveManualRate);
      const rateN = Number(rate);
      setBusy(true);
      const payload: PurchaseInvoiceCreatePayload = {
        invoiceNo: '-', supplierId, supplierInvoiceNo: supplierInvoiceNo.trim(), invoiceDate: date, warehouseId: warehouseId || null, currencyCode: currency,
        ...(currency !== 'USD' && effectiveManualRate ? { exchangeRateToUsd: rateN } : {}), convertToUsd: !noConversion, notes: notes.trim() || null,
        subtotal, discountTotal: discountN, taxTotal: taxN, totalAmount: total, paidAmount: paidN, remainingAmount: remaining, receiveViaWarehouse: viaWarehouse, paymentMethod: payMethod,
        lines: valid.map((l) => {
          const unit = normalizePurchaseUnit(l.unit, l.kind);
          return {
            description: l.name.trim(), quantity: Number(l.qty), unit: unit as 'meter', unitPrice: Number(l.price), lineDiscount: 0, lineTax: 0, lineTotal: lineTotal(l),
            catalogItemId: l.catalogItemId, warehouseId: l.warehouseId || null, commodityType: l.kind === 'FABRIC' ? 'FABRIC' : 'YARN',
            metadata: { operatingWarehouseId: l.kind === 'OTHER' ? (l.opWhId || opWhDefault || undefined) : undefined, materialKind: l.kind, materialName: l.name.trim(), designCode: l.designCode || undefined, colorName: l.colorName || undefined, colorCode: l.colorCode || undefined, widthCm: Number(l.widthCm) || undefined, gsm: Number(l.gsm) || undefined },
            // نوع المادة يُحفظ على السطر نفسه (يميّز القماش بالكيلو عن الخيط)
            ...({ materialKind: l.kind } as object),
          };
        }),
        ...({ confirm, cashboxId: confirm && payMethod === 'CASH' ? cashboxId : null } as object),
      } as PurchaseInvoiceCreatePayload;
      const res = await createPurchaseInvoice(payload);
      const isConfirmed = res.data.documentStatus === 'CONFIRMED';
      showToast({
        type: 'success',
        message: isConfirmed
          ? tInv('purchaseCreate.toast.savedAndConfirmed', { no: res.data.invoiceNo })
          : tInv('purchaseCreate.toast.draftSavedPendingPricing', { no: res.data.invoiceNo }),
      });
      nav('/invoices/purchases');
    } catch (e) { setErr(e instanceof Error ? e.message : tInv('purchaseCreate.err.saveFailed')); } finally { setBusy(false); }
  };

  const addFromCatalog = (id: string) => {
    const c = catalog.find((x) => x.id === id);
    if (!c) return;
    if (lines.some((l) => l.catalogItemId === c.id)) { setErr(tInv('purchaseCreate.err.duplicateCatalogLine')); return; }
    setErr(''); setLines((ls) => [...ls, fromCatalog(c)]);
  };
  const byKind = (k: Kind) => catalog.filter((c) => c.materialKind === k);

  return <div className="mx-auto max-w-5xl space-y-4" dir={isTr ? 'ltr' : 'rtl'}>
    <div className="flex items-center justify-between gap-3">
      <div><h1 className="text-2xl font-black text-slate-900">{isTr ? 'Yeni Alış Faturası' : 'فاتورة شراء جديدة'}</h1><p className="text-sm text-slate-500">{isTr ? 'Referans listesinden kalemleri, tedarikçi ve ödeme bilgilerini seçin.' : 'اختر البنود من القائمة المرجعية ثم بيانات المورد والدفع؛ عند الاعتماد تدخل المواد التشغيلية مستودعها التشغيلي مباشرةً وتُسجَّل مستلمة.'}</p></div>
      <Link to="/purchases/receiving" className="inline-flex items-center gap-1 rounded-xl border bg-white px-3 py-2 text-sm font-bold text-slate-700"><ArrowRight className="h-4 w-4" />{isTr ? 'Mal Kabul' : 'استلام المشتريات'}</Link>
    </div>

    <BranchCurrencyUnknownNotice visible={!branchLoaded} loading={branchLoading} onRetry={retryBranchCurrency} />

    <section className="space-y-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
      <div className="flex flex-wrap items-center justify-between gap-2"><b className="text-lg text-slate-900">{isTr ? '1 · Kalemler' : '1 · البنود'}</b>
        <button type="button" onClick={() => setNewItem(true)} className="inline-flex items-center gap-1 rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-1.5 text-xs font-bold text-indigo-700"><Plus className="h-3.5 w-3.5" />{isTr ? 'Referans Listesine Yeni Kalem Ekle' : 'إضافة بند جديد للقائمة المرجعية'}</button></div>
      <label className="block text-xs font-bold text-slate-600">{isTr ? 'Listeden kalem ekle' : 'أضف بنداً من القائمة (مرجع ثابت لا يتكرر)'}
        <select value="" onChange={(e) => addFromCatalog(e.target.value)} className={`${inp} mt-1 font-normal`}>
          <option value="">{isTr ? '— Eklemek için kalem seçin —' : '— اختر بنداً لإضافته —'}</option>
          {(Object.keys(KIND) as Kind[]).map((k) => byKind(k).length > 0 && <optgroup key={k} label={K[k]}>{byKind(k).map((c) => <option key={c.id} value={c.id} disabled={lines.some((l) => l.catalogItemId === c.id)}>{c.name}{c.designCode ? ` · ${c.designCode}` : ''}{c.colorName ? ` · ${c.colorName}` : ''}{c.colorCode ? ` (${c.colorCode})` : ''}</option>)}</optgroup>)}
        </select></label>
      {!catalog.length && <p className="rounded-lg bg-amber-50 p-2 text-xs text-amber-800">{isTr ? 'Liste boş — yeni kalem ekleyin.' : 'القائمة فارغة — أضف أول بند بزر «إضافة بند جديد للقائمة المرجعية».'}</p>}
      {lines.map((l, i) => <div key={l.catalogItemId} className="space-y-2 rounded-xl border border-slate-200 bg-slate-50/60 p-3">
        <div className="flex items-center justify-between gap-2"><div className="min-w-0"><span className="rounded-full bg-white px-2.5 py-0.5 text-xs font-black text-indigo-700 ring-1 ring-indigo-100">{i + 1} · {K[l.kind]}</span>
          <b className="mr-2 text-sm text-slate-900">{l.name}</b><span className="text-xs text-slate-500" dir="ltr">{[l.designCode, l.colorName, l.colorCode, l.widthCm && `${l.widthCm}cm`, l.gsm && `${l.gsm}gsm`].filter(Boolean).join(' · ')}</span>
          </div>
          <button type="button" aria-label={isTr ? 'Kalemi sil' : 'حذف البند'} onClick={() => setLines(lines.filter((_, j) => j !== i))} className="rounded-lg border bg-white p-1.5 text-rose-600"><Trash2 className="h-4 w-4" /></button></div>
        {l.kind === 'FABRIC' && l.unit === 'kg' && (!l.widthCm || !l.gsm) && <div className="grid gap-2 sm:grid-cols-2">
          <label htmlFor={`pi-line-width-${l.catalogItemId}`} className="text-xs font-bold text-slate-600">{isTr ? 'En (cm) *' : 'عرض التوب (سم) *'}<input key={`pi-line-width-${l.catalogItemId}`} id={`pi-line-width-${l.catalogItemId}`} name={`piLineWidth_${i}`} type="number" autoComplete="off" min="0" value={l.widthCm} onChange={(e) => set(i, { widthCm: e.target.value })} className={`${inp} mt-1 font-normal`} dir="ltr" /></label>
          <label htmlFor={`pi-line-gsm-${l.catalogItemId}`} className="text-xs font-bold text-slate-600">{isTr ? 'Gramaj gsm *' : 'الوزن النوعي gsm *'}<input key={`pi-line-gsm-${l.catalogItemId}`} id={`pi-line-gsm-${l.catalogItemId}`} name={`piLineGsm_${i}`} type="number" autoComplete="off" min="0" value={l.gsm} onChange={(e) => set(i, { gsm: e.target.value })} className={`${inp} mt-1 font-normal`} dir="ltr" /></label></div>}
        <div className="grid gap-2 sm:grid-cols-5">
          <label htmlFor={`pi-line-unit-${l.catalogItemId}`} className="text-xs font-bold text-slate-600">{isTr ? 'Birim' : 'وحدة القياس'}<select key={`pi-line-unit-${l.catalogItemId}`} id={`pi-line-unit-${l.catalogItemId}`} name={`piLineUnit_${i}`} value={normalizePurchaseUnit(l.unit, l.kind)} onChange={(e) => set(i, { unit: normalizePurchaseUnit(e.target.value, l.kind) })} className={`${inp} mt-1 font-normal`}>{UNITS[l.kind].map((u) => <option key={u} value={u}>{UL[u]}</option>)}</select></label>
          <label htmlFor={`pi-line-qty-${l.catalogItemId}`} className="text-xs font-bold text-slate-600">{isTr ? 'Miktar' : 'الكمية'}<input key={`pi-line-qty-${l.catalogItemId}`} id={`pi-line-qty-${l.catalogItemId}`} name={`piLineQty_${i}`} type="number" autoComplete="off" min="0" step="0.001" value={l.qty} onChange={(e) => set(i, { qty: e.target.value })} className={`${inp} mt-1 font-normal`} dir="ltr" /></label>
          <label htmlFor={`pi-line-price-${l.catalogItemId}`} className="text-xs font-bold text-slate-600">{l.unit === 'kg' ? (isTr ? 'Kg Fiyatı' : 'سعر الكيلو') : (isTr ? 'Birim Fiyat' : 'سعر الوحدة')} ({currency})<input key={`pi-line-price-${l.catalogItemId}`} id={`pi-line-price-${l.catalogItemId}`} name={`piLinePrice_${i}`} type="number" autoComplete="off" min="0" step="0.0001" value={l.price} onChange={(e) => set(i, { price: e.target.value })} className={`${inp} mt-1 font-normal`} dir="ltr" /></label>
          {l.kind === 'OTHER' ? <label className="text-xs font-bold text-slate-600">{isTr ? 'İşletme Deposu' : 'المستودع التشغيلي'}<select value={l.opWhId} onChange={(e) => set(i, { opWhId: e.target.value })} className={`${inp} mt-1 font-normal`}><option value="">{opWhDefault ? (isTr ? '— Fatura varsayılanı —' : '— افتراضي الفاتورة —') : (isTr ? '— Seçin —' : '— اختر —')}</option>{opWhs.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}</select></label>
            : <label className="text-xs font-bold text-slate-600">{isTr ? 'Depo' : 'المخزن'}<select value={l.warehouseId} onChange={(e) => set(i, { warehouseId: e.target.value })} className={`${inp} mt-1 font-normal`}><option value="">{isTr ? '— Varsayılan —' : '— الافتراضي —'}</option>{warehouses.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}</select></label>}
          <div className="text-xs font-bold text-slate-600">{isTr ? 'Satır Toplamı' : 'إجمالي البند'}<div className="mt-1 rounded-lg bg-white px-3 py-2 text-sm font-black text-slate-900 ring-1 ring-slate-200" dir="ltr">{nf(lineTotal(l))} {currency}</div></div>
        </div>
        {l.unit === 'kg' && <p className="text-xs font-bold text-emerald-700">{isTr ? 'Dikkat: Fiyat kilogram başına olup metre başına değildir.' : 'انتبه: السعر هنا للكيلوغرام الواحد وليس للمتر.'}</p>}
      </div>)}
    </section>

    <section className="grid gap-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm sm:grid-cols-2 lg:grid-cols-4">
      <b className="text-lg text-slate-900 sm:col-span-2 lg:col-span-4">{isTr ? '2 · Fatura Bilgileri' : '2 · بيانات الفاتورة'}</b>
      <div className="text-xs font-bold text-slate-600">
        {isTr ? 'Tedarikçi' : 'المورد'}
        <div className="mt-1 font-normal" data-testid="purchase-create-supplier-picker">
          <SmartPartySearch options={suppliers} selectedId={supplierId} onSelect={setSupplierId} placeholder={isTr ? 'Tedarikçi adı, kodu veya telefonu…' : 'ابحث باسم المورد أو رقمه أو هاتفه…'} className={inp} />
        </div>
        {supplierId && canPostInvoice && !(isSupplierBalanceReady && supplierBalanceState.forbidden) ? (
          <div data-testid="purchase-create-supplier-balance" className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5">
            {!isSupplierBalanceReady ? (
              <p data-testid="purchase-create-supplier-balance-loading" className="text-xs font-bold font-mono px-0.5 text-slate-500">
                {tInv('party.loadingBalance')}
              </p>
            ) : supplierBalanceState.failed || !supplierBalanceView ? (
              <p data-testid="purchase-create-supplier-balance-unavailable" className="text-xs font-bold font-mono px-0.5 text-amber-600" role="status">
                {tInv('party.balanceUnavailable')}
              </p>
            ) : (
              <div data-testid="purchase-create-supplier-balance-ready" className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs font-bold font-mono px-0.5">
                <span data-testid="purchase-create-supplier-balance-primary" className={partyBalanceToneColorClass(supplierBalanceView.primary.tone)}>
                  {tInv('party.previousBalance', {
                    amount: supplierBalanceView.primary.formattedAmount,
                    status: supplierBalanceView.primary.statusText,
                  })}
                </span>
                {supplierBalanceView.otherNonZero.map((other) => (
                  <span
                    key={other.currency}
                    data-testid={`purchase-create-supplier-balance-other-${other.currency}`}
                    className={partyBalanceToneColorClass(other.tone)}
                  >
                    · <bdi dir="ltr">{other.formattedAmount}</bdi> ({other.statusText})
                  </span>
                ))}
              </div>
            )}
          </div>
        ) : null}
      </div>
      <label className="text-xs font-bold text-slate-600">{isTr ? 'Tedarikçi Fatura No' : 'رقم فاتورة المورد'}<input data-testid="purchase-create-supplier-inv-no" value={supplierInvoiceNo} onChange={(e) => setSupplierInvoiceNo(e.target.value)} className={`${inp} mt-1 font-normal`} dir="ltr" /></label>
      <label className="text-xs font-bold text-slate-600">{isTr ? 'Fatura Tarihi' : 'تاريخ الفاتورة'}<DateInput value={date} onChange={(e) => setDate(e.target.value)} className={`${inp} mt-1 font-normal`} /></label>
      <label htmlFor="pi-header-currency" className="text-xs font-bold text-slate-600">{isTr ? 'Para Birimi' : 'العملة'}<select id="pi-header-currency" name="piHeaderCurrency" autoComplete="off" disabled={!branchLoaded} value={currency} onChange={(e) => setCurrency(e.target.value)} className={`${inp} mt-1 font-normal disabled:bg-slate-100`}>{CURRENCIES.map((c) => <option key={c}>{c}</option>)}</select></label>
      <label className="text-xs font-bold text-slate-600">{isTr ? 'Varsayılan Depo' : 'المخزن الافتراضي'}<select value={warehouseId} onChange={(e) => setWarehouseId(e.target.value)} className={`${inp} mt-1 font-normal`}><option value="">{isTr ? '— Kaleme göre —' : '— حسب البند —'}</option>{warehouses.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}</select></label>
      {lines.some((l) => l.kind === 'OTHER') && <label className="text-xs font-bold text-slate-600">{isTr ? 'Varsayılan İşletme Deposu' : 'المستودع التشغيلي الافتراضي (للمواد الأخرى)'}<select value={opWhDefault} onChange={(e) => setOpWhDefault(e.target.value)} className={`${inp} mt-1 font-normal`}><option value="">{isTr ? '— Kaleme göre —' : '— حسب البند —'}</option>{opWhs.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}</select>{!opWhs.length && <span className="mt-1 block font-normal text-amber-700">{isTr ? 'Henüz işletme deposu yok.' : 'لا مستودعات تشغيلية بعد — أنشئ من «المستودعات التشغيلية».'}</span>}</label>}
      {branchLoaded && currency !== 'USD' && (nativeEgpRateIgnored ? (
        <div data-testid="purchase-create-native-egp-rate-notice" className="self-end rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-normal text-slate-600 sm:col-span-2">
          {tCommon('rate.nativeEgpNotice')}
        </div>
      ) : (
        <div className="text-xs font-bold text-slate-600"><label className="flex items-center gap-2"><input type="checkbox" checked={manualRate} onChange={(e) => setManualRate(e.target.checked)} />{isTr ? 'USD karşılığı (manuel kur)' : 'معادل بالدولار (سعر صرف يدوي)'}</label>{manualRate ? <input type="number" min="0" step="0.0001" value={rate} onChange={(e) => setRate(e.target.value)} placeholder={`${currency} / 1 USD`} className={`${inp} mt-1 font-normal`} dir="ltr" /> : <p className="mt-1 font-normal text-slate-500">{isTr ? `Fatura yalnızca ${currency} olarak kaydedilir.` : `مطفأ: تُسجَّل الفاتورة بعملتها ${currency} فقط.`}</p>}</div>
      ))}
          </section>

    <section className="grid gap-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm lg:grid-cols-2">
      <div className="space-y-3">
        <b className="text-lg text-slate-900">{isTr ? '3 · Ödeme Yöntemi' : '3 · طريقة الدفع'}</b>
        <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label={isTr ? 'Ödeme Yöntemi' : 'طريقة الدفع'}>
          {([['CASH', isTr ? 'Nakit' : 'نقدي', isTr ? 'Tamamı kasadan ödenir' : 'يُدفع كامل الإجمالي الآن من صندوق'], ['CREDIT', isTr ? 'Vadeli' : 'آجل', isTr ? 'Tedarikçiye borç kaydedilir' : 'يُسجَّل المبلغ ذمّة على المورد']] as const).map(([v, label, hint]) =>
            <button key={v} type="button" role="radio" aria-checked={payMethod === v} onClick={() => setPayMethod(v)} className={`rounded-xl border-2 p-3 ${isTr ? 'text-left' : 'text-right'} ${payMethod === v ? (v === 'CASH' ? 'border-emerald-500 bg-emerald-50' : 'border-amber-500 bg-amber-50') : 'border-slate-200 bg-white'}`}><b className="block text-base">{label}</b><span className="text-xs text-slate-600">{hint}</span></button>)}
        </div>
        {payMethod === 'CASH' && <label className="block text-xs font-bold text-slate-600">{isTr ? 'Kasa' : 'الصندوق'} ({currency})<select value={cashboxId} onChange={(e) => setCashboxId(e.target.value)} className={`${inp} mt-1 font-normal`}><option value="">{isTr ? '— Kasa seçin —' : '— اختر الصندوق —'}</option>{cashboxesForCcy.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></label>}
        <label className="block text-xs font-bold text-slate-600">{isTr ? 'Notlar' : 'ملاحظات'}<textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={2} className={`${inp} mt-1 font-normal`} /></label>
      </div>
      <div className="space-y-2 rounded-xl bg-slate-50 p-3 text-sm">
        <div className="flex justify-between"><span className="text-slate-600">{isTr ? 'Ara Toplam' : 'مجموع البنود'}</span><b dir="ltr">{nf(subtotal)} {currency}</b></div>
        <label htmlFor="pi-header-discount" className="flex items-center justify-between gap-2"><span className="text-slate-600">{isTr ? 'İndirim' : 'الخصم'}</span><input id="pi-header-discount" name="piHeaderDiscount" type="number" autoComplete="off" min="0" step="0.01" value={discount} onChange={(e) => setDiscount(e.target.value)} className={`${inp} w-32 font-normal`} dir="ltr" /></label>
        <label htmlFor="pi-header-tax" className="flex items-center justify-between gap-2"><span className="text-slate-600">{isTr ? 'Vergi' : 'الضريبة'}</span><input id="pi-header-tax" name="piHeaderTax" type="number" autoComplete="off" min="0" step="0.01" value={tax} onChange={(e) => setTax(e.target.value)} className={`${inp} w-32 font-normal`} dir="ltr" /></label>
        <div className="flex justify-between border-t pt-2 text-base"><span className="font-black">{isTr ? 'Fatura Toplamı' : 'إجمالي الفاتورة'}</span><b className="text-indigo-700" dir="ltr">{nf(total)} {currency}</b></div>
        <div className="flex justify-between text-xs text-slate-500"><span>{payMethod === 'CASH' ? (isTr ? 'Nakit Ödenen' : 'المدفوع نقداً') : (isTr ? 'Kalan Borç (Vadeli)' : 'المتبقي على المورد (آجل)')}</span><span dir="ltr">{nf(payMethod === 'CASH' ? paidN : remaining)} {currency}</span></div>
      </div>
    </section>

    {err && <p role="alert" className="rounded-lg bg-rose-50 p-3 text-sm font-bold text-rose-700">{err}</p>}
    <p className="text-xs text-slate-500">{isTr ? 'Kaydettikten sonra fatura Alış Faturaları listesinde görünür.' : 'بعد الحفظ تظهر الفاتورة في «فواتير الشراء» حيث تراجعها وتطبع كشفها.'}</p>
    <div className="flex flex-wrap justify-end gap-2 pb-24">
      <button type="button" data-testid="purchase-save-draft" disabled={busy || !branchLoaded} onClick={() => void save(false)} className="rounded-xl border bg-white px-5 py-2.5 text-sm font-bold text-slate-700 disabled:opacity-50">{isTr ? 'Taslak Kaydet' : 'حفظ كمسودة'}</button>
      <button type="button" data-testid="purchase-save-confirm" disabled={busy || !branchLoaded} onClick={() => void save(true)} className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-5 py-2.5 text-sm font-bold text-white hover:bg-indigo-700 disabled:opacity-50">{busy && <Loader2 className="h-4 w-4 animate-spin" />}{isTr ? 'Kaydet ve Onayla' : 'حفظ واعتماد'}</button>
    </div>
    {newItem && <NewCatalogItemDialog key="new-catalog-item-dialog" opWhs={opWhs} onClose={() => setNewItem(false)} onCreated={(c) => { setCatalog((cs) => [...cs, c]); setLines((ls) => [...ls, fromCatalog(c)]); setNewItem(false); }} onWhCreated={(w) => setOpWhs((x) => [...x, w])} />}
  </div>;
}

export function validatePurchaseInvoiceCreateForm(
  params: {
    supplierId: string;
    supplierInvoiceNo: string;
    lines: ReadonlyArray<Pick<Line, 'kind' | 'unit' | 'name' | 'qty' | 'price' | 'opWhId' | 'widthCm' | 'gsm'>>;
    opWhDefault: string;
    hasOperatingWarehouses: boolean;
    discountN: number;
    subtotal: number;
    payMethod: 'CASH' | 'CREDIT';
    total: number;
    confirm: boolean;
    cashboxId: string;
    currency: string;
    effectiveManualRate: boolean;
    rate: string;
  },
  tInv: (key: string, opts?: Record<string, unknown>) => string,
): string | null {
  const {
    supplierId,
    supplierInvoiceNo,
    lines,
    opWhDefault,
    hasOperatingWarehouses,
    discountN,
    subtotal,
    payMethod,
    total,
    confirm,
    cashboxId,
    currency,
    effectiveManualRate,
    rate,
  } = params;
  if (!supplierId) return tInv('purchaseCreate.err.selectSupplier');
  if (!supplierInvoiceNo.trim()) return tInv('purchaseCreate.err.enterSupplierInvoiceNo');
  if (!lines.length) return tInv('purchaseCreate.err.addAtLeastOneLine');
  for (const [i, l] of lines.entries()) {
    const n = i + 1;
    const unit = normalizePurchaseUnit(l.unit, l.kind);
    if (!l.name.trim()) return tInv('purchaseCreate.err.lineNameRequired', { n });
    if (!(VALID_UNITS as readonly string[]).includes(unit)) return tInv('purchaseCreate.err.lineInvalidUnit', { n });
    if (!(Number(l.qty) > 0)) return tInv('purchaseCreate.err.lineQtyRequired', { n });
    if (!(Number(l.price) >= 0) || l.price === '') return tInv('purchaseCreate.err.lineUnitPriceRequired', { n });
    if (l.kind === 'OTHER' && !(l.opWhId || opWhDefault) && hasOperatingWarehouses) {
      return tInv('purchaseCreate.err.lineSelectOpWarehouse', { n });
    }
    if (l.kind === 'FABRIC' && unit === 'kg' && !(Number(l.widthCm) > 0 && Number(l.gsm) > 0)) {
      return tInv('purchaseCreate.err.lineFabricKgNeedsWidthAndGsm', { n });
    }
  }
  if (discountN > subtotal) return tInv('purchaseCreate.err.discountExceedsSubtotal');
  if (payMethod === 'CASH' && !(total > 0)) return tInv('purchaseCreate.err.cashRequiresPositiveTotal');
  if (confirm && payMethod === 'CASH' && !cashboxId) return tInv('purchaseCreate.err.selectCashbox');
  if (currency !== 'USD' && effectiveManualRate && !(Number(rate) > 0)) {
    return tInv('purchaseCreate.err.enterManualRate');
  }
  return null;
}

/** إضافة بند إلى القائمة المرجعية (يُمنع التكرار بالاسم/الكود/اللون). المواد الأخرى تُربط بمستودع تشغيلي. */
export function NewCatalogItemDialog({ opWhs, onClose, onCreated, onWhCreated, initialKind = 'FABRIC' }: { opWhs: OperatingWarehouse[]; onClose: () => void; onCreated: (c: CatalogItem) => void; onWhCreated: (w: OperatingWarehouse) => void; initialKind?: Kind }) {
  const { t: tInv, i18n } = useTranslation('invoices');
  const isTr = i18n.language === 'tr';
  const K = isTr ? KIND_TR : KIND;
  const UL = isTr ? UNIT_LABEL_TR : UNIT_LABEL;
  const [kind, setKind] = useState<Kind>(initialKind), [unit, setUnit] = useState<Unit>(UNITS[initialKind][0]), [name, setName] = useState('');
  const [designCode, setDesignCode] = useState(''), [colorName, setColorName] = useState(''), [colorCode, setColorCode] = useState(''), [widthCm, setWidthCm] = useState(''), [gsm, setGsm] = useState('');
  const [opWh, setOpWh] = useState(''), [newWh, setNewWh] = useState(''), [busy, setBusy] = useState(false), [err, setErr] = useState('');
  const pickKind = (k: Kind) => { setKind(k); setUnit(UNITS[k][0]); };
  const addWh = async () => {
    if (!newWh.trim()) return;
    try { const w = await createOperatingWarehouse({ name: newWh.trim() }); onWhCreated({ id: w.id, name: w.name, notes: null, isActive: true, items: 0 }); setOpWh(w.id); setNewWh(''); }
    catch (e) { setErr(e instanceof Error ? e.message : tInv('purchaseCreate.catalogDialog.createWarehouseFailed')); }
  };
  const save = async () => {
    setErr(''); setBusy(true);
    try {
      const c = await createCatalogItem({ materialKind: kind, name: name.trim(), defaultUnit: normalizePurchaseUnit(unit, kind), designCode: designCode.trim() || null, colorName: colorName.trim() || null, colorCode: colorCode.trim() || null, widthCm: Number(widthCm) || null, gsm: Number(gsm) || null, operatingWarehouseId: kind === 'OTHER' ? opWh || null : null });
      onCreated(c);
    } catch (e) { setErr(e instanceof Error ? e.message : tInv('purchaseCreate.err.saveFailed')); } finally { setBusy(false); }
  };
  const dialogNode = (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-3" dir={isTr ? 'ltr' : 'rtl'} onClick={onClose}>
      <form
        autoComplete="off"
        onSubmit={(e) => { e.preventDefault(); if (!busy && name.trim()) void save(); }}
        className="max-h-[92vh] w-full max-w-xl space-y-3 overflow-y-auto rounded-2xl bg-white p-4 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <b className="text-lg">{tInv('purchaseCreate.catalogDialog.title')}</b>
        <div className="grid gap-2 sm:grid-cols-2">
          <label className="text-xs font-bold text-slate-600">{tInv('purchaseCreate.catalogDialog.materialKind')}<select value={kind} onChange={(e) => pickKind(e.target.value as Kind)} className={`${inp} mt-1 font-normal`}>{(Object.keys(KIND) as Kind[]).map((k) => <option key={k} value={k}>{K[k]}</option>)}</select></label>
          <label className="text-xs font-bold text-slate-600">{tInv('purchaseCreate.catalogDialog.defaultUnit')}<select value={normalizePurchaseUnit(unit, kind)} onChange={(e) => setUnit(normalizePurchaseUnit(e.target.value, kind))} className={`${inp} mt-1 font-normal`}>{UNITS[kind].map((u) => <option key={u} value={u}>{UL[u]}</option>)}</select></label>
          <label className="text-xs font-bold text-slate-600 sm:col-span-2">{tInv('purchaseCreate.catalogDialog.name')}<input value={name} onChange={(e) => setName(e.target.value)} className={`${inp} mt-1 font-normal`} autoFocus /></label>
          {kind !== 'OTHER' && <>
            <label className="text-xs font-bold text-slate-600">{tInv('purchaseCreate.catalogDialog.designCode')}<input value={designCode} onChange={(e) => setDesignCode(e.target.value)} className={`${inp} mt-1 font-normal`} dir="ltr" /></label>
            <label className="text-xs font-bold text-slate-600">{tInv('purchaseCreate.catalogDialog.colorName')}<input value={colorName} onChange={(e) => setColorName(e.target.value)} className={`${inp} mt-1 font-normal`} /></label>
            <label className="text-xs font-bold text-slate-600">{tInv('purchaseCreate.catalogDialog.colorCode')}<input value={colorCode} onChange={(e) => setColorCode(e.target.value)} className={`${inp} mt-1 font-normal`} dir="ltr" /></label></>}
          {kind === 'FABRIC' && <>
            <label htmlFor="catalog-width-cm" className="text-xs font-bold text-slate-600">{tInv('purchaseCreate.catalogDialog.widthCm')}<input key="catalog-width-cm" id="catalog-width-cm" name="catalogWidthCm" type="number" autoComplete="off" min="0" value={widthCm} onChange={(e) => setWidthCm(e.target.value)} className={`${inp} mt-1 font-normal`} dir="ltr" /></label>
            <label htmlFor="catalog-gsm" className="text-xs font-bold text-slate-600">{tInv('purchaseCreate.catalogDialog.gsm')}<input key="catalog-gsm" id="catalog-gsm" name="catalogGsm" type="number" autoComplete="off" min="0" value={gsm} onChange={(e) => setGsm(e.target.value)} className={`${inp} mt-1 font-normal`} dir="ltr" /></label></>}
        </div>
        {kind === 'OTHER' && <div className="space-y-2 rounded-xl bg-slate-50 p-3">
          <label className="block text-xs font-bold text-slate-600">{tInv('purchaseCreate.catalogDialog.opWarehouseLabel')}<select value={opWh} onChange={(e) => setOpWh(e.target.value)} className={`${inp} mt-1 font-normal`}><option value="">{tInv('purchaseCreate.catalogDialog.noWarehouseOption')}</option>{opWhs.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}</select></label>
          <div className="flex gap-2"><input value={newWh} onChange={(e) => setNewWh(e.target.value)} placeholder={tInv('purchaseCreate.catalogDialog.newWarehousePlaceholder')} className={`${inp} font-normal`} /><button type="button" onClick={() => void addWh()} className="shrink-0 rounded-lg border bg-white px-3 text-xs font-bold">{tInv('purchaseCreate.catalogDialog.createBtn')}</button></div></div>}
        {err && <p role="alert" className="rounded-lg bg-rose-50 p-2 text-sm font-bold text-rose-700">{err}</p>}
        <div className="flex justify-end gap-2"><button type="button" onClick={onClose} className="rounded-xl border px-4 py-2 text-sm font-bold">{tInv('purchaseCreate.catalogDialog.cancelBtn')}</button><button type="submit" disabled={busy || !name.trim()} className="rounded-xl bg-indigo-600 px-4 py-2 text-sm font-bold text-white disabled:opacity-50">{busy ? '...' : tInv('purchaseCreate.catalogDialog.saveAndAddBtn')}</button></div>
      </form>
    </div>
  );
  return typeof document !== 'undefined' ? createPortal(dialogNode, document.body) : dialogNode;
}
