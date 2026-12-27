import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, ArrowRight, PackageSearch, Plus } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useToast } from '../../components/NonBlockingToast';
import { SmartPartySearch } from '../../components/SmartPartySearch';
import { DateInput } from '../../components/common/DateInput';
import { BulkBarcodeModal } from '../../components/inventory/BulkBarcodeModal';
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
import { DeliveryLocationField } from '../../components/parties/DeliveryLocationField';
import { ApiRequestError } from '../../lib/api/client';
import { listCustomers, type ApiCustomer } from '../../lib/api/customersApi';
import { listFabricRolls, type FabricRollDto } from '../../lib/api/fabricRollsApi';
import {
  changeRolls,
  createReservation,
  getReservation,
  linkOrder,
  orderSummary,
  searchOrders,
  updateReservation,
  type OrderSummary,
  type ReservationDetail,
} from '../../lib/api/stockReservationsApi';
import { listWarehouses, type ApiWarehouse } from '../../lib/api/warehousesApi';
import { ROLL_STATUS_REASON, type BulkRules } from '../../lib/bulkBarcode';
import { fmtDate } from '../../lib/dateFormat';
import { calculateFabricInvoiceSummary } from '../../lib/fabricInvoiceSummary';
import { displayInventoryMaterialCode } from '../../lib/importDisplay';
import { setLauncherDock } from '../../lib/launcherDock';
import { fetchRollForScan, isCartelaBarcode, normalizeScannedPayload, parseRollIdentityQrPayload, playWarningBeep } from '../../lib/rollScan';
import { resolveRollSaleUnit } from '../../lib/saleUnit';
import { useUnsavedChanges } from '../../lib/smartBack';
import { useScanQueue, type ScanOutcome } from '../../lib/useScanQueue';

const LIST_PATH = '/inventory/reservations';
/** حالات يعدّلها المخزن؛ غيرها يعود أولاً من المحاسبة (نفس شرط الخادم). */
const EDITABLE = ['DRAFT', 'RESERVED', 'RETURNED', 'PARTIALLY_SOLD'];
/** حد الأتواب في طلب الحفظ الواحد على الخادم. */
const MAX_NEW_ROLLS = 500;
const BROWSE_SIZE = 25;
const CARD = 'rounded-xl border border-[#E5E3EB] bg-white p-3.5';

interface PickedRoll {
  /** رقم ثابت للسطر على الشاشة، لا يُحفظ. */
  key: number;
  id: string;
  barcode: string;
  name: string;
  code: string;
  color: string;
  colorCode: string;
  lot: string;
  unit: 'meter' | 'kg';
  quantity: number;
  weightKg: number;
  /** فارغ لأتواب الحجز الأصلية: الخادم لا يعيد فحص مستودعها. */
  warehouseId: string;
}

let rollKey = 0;
const errMsg = (e: unknown, fallback: string) => (e instanceof ApiRequestError || e instanceof Error ? e.message : fallback);
const fmt = (n: number) => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const unitOfQuantity = (q: { meters: number; kg: number }, meter: string, kg: string) =>
  [q.meters || !q.kg ? `${fmt(q.meters)} ${meter}` : '', q.kg ? `${fmt(q.kg)} ${kg}` : ''].filter(Boolean).join(' + ');

const fromStock = (r: FabricRollDto): PickedRoll => {
  const sale = resolveRollSaleUnit({
    itemUnit: r.item_unit, entryBasis: r.entry_basis, lengthM: r.length_m, actualWeightKg: r.actual_weight_kg, calculatedWeightKg: r.calculated_weight_kg,
  });
  return {
    key: ++rollKey, id: r.id, barcode: r.barcode, name: r.item_name ?? '', code: displayInventoryMaterialCode(r), color: r.color_name_ar ?? '', colorCode: r.color_code ?? '',
    lot: r.lot_no ?? r.batch_no ?? '', unit: sale.unit ?? 'meter', quantity: sale.unit === 'kg' ? sale.quantity ?? 0 : Number(r.length_m) || 0,
    weightKg: Number(r.actual_weight_kg ?? r.calculated_weight_kg) || 0, warehouseId: r.warehouse_id,
  };
};

const fromReservation = (r: ReservationDetail['rolls'][number]): PickedRoll => {
  const byWeight = r.entryBasis === 'WEIGHT';
  const kg = byWeight || Boolean(r.soldByKg);
  return {
    key: ++rollKey, id: r.rollId, barcode: r.barcode, name: r.materialName ?? '', code: r.dsam ?? '', color: r.colorName ?? '', colorCode: r.colorCode ?? '',
    lot: r.lot ?? '', unit: kg ? 'kg' : 'meter', quantity: Number(kg ? r.weightKg ?? (byWeight ? r.lengthM : 0) : r.lengthM) || 0,
    weightKg: Number(r.weightKg) || 0, warehouseId: '',
  };
};

interface Preset { customerId?: string; orderId?: string; rollSearch?: string; itemId?: string; colorCode?: string }

const Form = ({ detail, preset, customers, warehouses }: {
  detail: ReservationDetail | null;
  preset: Preset;
  customers: ApiCustomer[];
  warehouses: ApiWarehouse[];
}) => {
  const { t } = useTranslation('reservationForm');
  const { t: tEntry } = useTranslation('invoices');
  const { showToast } = useToast();
  const navigate = useNavigate();
  const h = detail?.header;
  const locked = Boolean(h?.invoiceId);
  const units = [tEntry('entry.unitMeterShort'), tEntry('entry.unitKgShort')] as const;

  const [customerId, setCustomerId] = useState(h?.customerId ?? preset.customerId ?? '');
  const [orderId, setOrderId] = useState<string | null>(h?.orderId ?? preset.orderId ?? null);
  const [orderQuery, setOrderQuery] = useState('');
  const [orderOptions, setOrderOptions] = useState<Array<{ id: string; orderNo: string; customerName: string }>>([]);
  const [order, setOrder] = useState<OrderSummary | null>(null);
  const [warehouseId, setWarehouseId] = useState(h?.warehouseId ?? '');
  const [expiresOn, setExpiresOn] = useState(h?.expiresOn ?? '');
  const [externalRef, setExternalRef] = useState(h?.externalRef ?? '');
  const [locationId, setLocationId] = useState<string | null>(h?.deliveryLocationId ?? null);
  const [notes, setNotes] = useState(h?.notes ?? '');
  const [allowOver, setAllowOver] = useState(false);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  /** ما صار محفوظاً على الخادم فعلاً: حفظ التعديل عدة طلبات، فإعادة المحاولة بعد رفض أحدها لا تكرر ما نجح قبله. */
  const savedRef = useRef({ orderId: h?.orderId ?? null, rollIds: (detail?.rolls ?? []).filter((r) => !r.removed && !r.sold).map((r) => r.rollId) });

  const [rolls, setRolls] = useState<PickedRoll[]>(() => (detail?.rolls ?? []).filter((r) => !r.removed && !r.sold).map(fromReservation));
  const [original] = useState(() => new Map(rolls.map((r) => [r.id, r])));
  /** أحدث نسخة فوراً: المسح التالي في الطابور يفحص التكرار قبل إعادة الرسم. */
  const rollsRef = useRef(rolls);
  const applyRolls = (next: PickedRoll[]) => { rollsRef.current = next; setRolls(next); };
  const [latestKey, setLatestKey] = useState<number | null>(null);

  const [bulkOpen, setBulkOpen] = useState(false);
  const [browseOpen, setBrowseOpen] = useState(Boolean(preset.itemId || preset.rollSearch));
  const [browseQuery, setBrowseQuery] = useState(preset.colorCode || preset.rollSearch || '');
  const [browseItemId, setBrowseItemId] = useState(preset.itemId);
  const [found, setFound] = useState<FabricRollDto[] | null>(null);
  const scanRef = useRef<HTMLInputElement | null>(null);

  const addedIds = rolls.filter((r) => !original.has(r.id)).map((r) => r.id);
  const removedIds = [...original.keys()].filter((id) => !rolls.some((r) => r.id === id));
  const headerChanged = Boolean(h) && (
    customerId !== h!.customerId || orderId !== (h!.orderId ?? null) || warehouseId !== (h!.warehouseId ?? '') || expiresOn !== (h!.expiresOn ?? '')
    || externalRef !== (h!.externalRef ?? '') || locationId !== (h!.deliveryLocationId ?? null) || notes !== (h!.notes ?? '')
  );
  useUnsavedChanges(!saving && (addedIds.length > 0 || removedIds.length > 0 || headerChanged || (!h && Boolean(notes.trim() || externalRef.trim()))));

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void searchOrders(orderQuery, customerId || undefined).then(setOrderOptions).catch(() => setOrderOptions([]));
    }, 250);
    return () => window.clearTimeout(timer);
  }, [orderQuery, customerId]);
  useEffect(() => {
    let live = true;
    setOrder(null);
    if (orderId) void orderSummary(orderId).then((s) => { if (live) setOrder(s); }).catch(() => undefined);
    return () => { live = false; };
  }, [orderId]);
  useEffect(() => {
    if (!customerId && order) setCustomerId(order.order.customer_id);
  }, [customerId, order]);

  useEffect(() => {
    if (!browseOpen) return undefined;
    let live = true;
    const timer = window.setTimeout(() => {
      void listFabricRolls({ search: browseQuery || undefined, itemId: browseItemId || undefined, onlyAvailable: true, warehouseId: warehouseId || undefined, pageSize: BROWSE_SIZE })
        .then((r) => { if (live) setFound(r.data); })
        .catch(() => { if (live) setFound([]); });
    }, 300);
    return () => { live = false; window.clearTimeout(timer); };
  }, [browseOpen, browseQuery, browseItemId, warehouseId]);

  /** سبب رفض التوب، أو نص فارغ إن كان صالحاً. الخادم يعيد الفحص نفسه عند الحفظ. */
  const refusal = (roll: FabricRollDto): string => {
    if (original.has(roll.id)) return '';
    if (roll.status !== 'AVAILABLE') {
      return roll.reservation_no ? t('reservedBy', { no: roll.reservation_no }) : ROLL_STATUS_REASON[String(roll.status)] ?? t('unavailable');
    }
    if (warehouseId && roll.warehouse_id !== warehouseId) return t('otherWarehouse', { name: roll.warehouse_name ?? '' });
    if (rollsRef.current.filter((r) => !original.has(r.id)).length >= MAX_NEW_ROLLS) return t('tooMany', { n: MAX_NEW_ROLLS });
    return '';
  };
  const has = (rollId: string) => rollsRef.current.some((r) => r.id === rollId);

  const addRolls = (list: FabricRollDto[]) => {
    // توب أزيل ثم أُعيد يرجع بسطره الأصلي، فلا يُحسب جديداً
    const next = list.filter((r) => !has(r.id)).map((r) => original.get(r.id) ?? fromStock(r));
    if (!next.length) return;
    applyRolls([...rollsRef.current, ...next]);
    setLatestKey(next[next.length - 1].key);
  };

  const processScan = async (rawValue: string): Promise<ScanOutcome> => {
    const raw = normalizeScannedPayload(rawValue);
    if (!raw) return { ok: false, message: '' };
    const refuse = (message: string): ScanOutcome => {
      playWarningBeep();
      return { ok: false, message };
    };
    const qr = parseRollIdentityQrPayload(raw);
    const barcode = qr ? qr.barcode || qr.rollId : raw;
    if (savingRef.current) return refuse(t('scanWhileSaving', { barcode }));
    if (isCartelaBarcode(barcode)) return refuse(tEntry('entry.scanCartela', { barcode }));
    if (!qr && raw.includes('|')) return refuse(tEntry('entry.scanUnsupported'));
    let roll = await fetchRollForScan(qr ? '' : raw, qr?.rollId);
    if (!roll && qr?.barcode) roll = await fetchRollForScan(qr.barcode);
    if (roll === 'ambiguous') return refuse(tEntry('entry.scanAmbiguous', { barcode }));
    if (!roll) return refuse(tEntry('entry.scanNotFound', { barcode }));
    if (has(roll.id)) return refuse(t('scanDuplicate', { barcode }));
    const reason = refusal(roll);
    if (reason) return refuse(tEntry('entry.scanRejected', { barcode, reason }));
    addRolls([roll]);
    const added = rollsRef.current[rollsRef.current.length - 1];
    return {
      ok: true,
      meters: added.unit === 'meter' ? added.quantity : 0,
      message: tEntry('entry.scanAdded', { barcode, name: [added.name, added.code].filter(Boolean).join(' '), qty: fmt(added.quantity), unit: units[added.unit === 'kg' ? 1 : 0] }),
    };
  };
  const scan = useScanQueue(processScan, (raw) => tEntry('entry.scanConnection', { barcode: raw }));

  const bulkRules: BulkRules = { reject: (roll) => refusal(roll) || null, alreadyInDocument: (roll) => has(roll.id) };

  const removeRoll = (key: number) => applyRolls(rollsRef.current.filter((r) => r.key !== key));

  const wrongWarehouse = (r: PickedRoll) => Boolean(warehouseId && r.warehouseId && !original.has(r.id) && r.warehouseId !== warehouseId);
  const rows = rolls.map((r, index) => ({
    id: r.key, position: index + 1, barcode: r.barcode, materialName: r.name, designCode: r.code, colorName: r.color, colorCode: r.colorCode, unit: r.unit,
    quantity: r.quantity, weightKg: r.weightKg, total: 0, error: wrongWarehouse(r) ? t('otherWarehouse', { name: warehouses.find((w) => w.id === r.warehouseId)?.name ?? '' }) : '', awaitingRoll: false,
  }));
  const summary = useMemo(() => calculateFabricInvoiceSummary(rolls.map((r) => ({
    unit: r.unit, materialName: r.name, designCode: r.code, colorCode: r.colorCode, colorName: r.color, quantity: r.quantity, weightKg: r.weightKg,
  }))), [rolls]);
  const colors = useMemo(() => {
    const groups = new Map<string, { key: string; material: string; color: string; colorCode: string; unit: 'meter' | 'kg'; rolls: number; quantity: number }>();
    for (const r of rolls) {
      const key = [r.name, r.code, r.color, r.colorCode, r.unit].join('|');
      const group = groups.get(key) ?? { key, material: [r.name, r.code].filter(Boolean).join(' '), color: r.color, colorCode: r.colorCode, unit: r.unit, rolls: 0, quantity: 0 };
      group.rolls += 1;
      group.quantity += r.quantity;
      groups.set(key, group);
    }
    return [...groups.values()];
  }, [rolls]);

  /** ما يبقى من الأوردر بعد أتواب هذه الشاشة: المحجوز على الخادم يشمل أتواب هذا الحجز الأصلية إن كان مرتبطاً به. */
  const orderLeft = useMemo(() => {
    if (!order) return null;
    const sum = (list: PickedRoll[], unit: 'meter' | 'kg') => list.reduce((total, r) => total + (r.unit === unit ? r.quantity : 0), 0);
    const counted = h?.orderId === order.order.id && h?.status !== 'CANCELLED' ? [...original.values()] : [];
    const left = (key: 'meters' | 'kg', unit: 'meter' | 'kg') => order.ordered[key] - order.reserved[key] - order.sold[key] + sum(counted, unit) - sum(rolls, unit);
    const tolerance = (key: 'meters' | 'kg') => order.allowed[key] - order.ordered[key];
    const meters = left('meters', 'meter');
    const kg = left('kg', 'kg');
    return { meters, kg, refused: meters + tolerance('meters') < -0.0005 || kg + tolerance('kg') < -0.0005 };
  }, [order, rolls, original, h?.orderId, h?.status]);
  const overOrder = Boolean(orderLeft && (orderLeft.meters < -0.0005 || orderLeft.kg < -0.0005));

  const save = async (confirm: boolean) => {
    if (savingRef.current) return;
    if (!customerId) { showToast({ type: 'error', message: t('customerRequired') }); return; }
    if (confirm && rollsRef.current.length === 0 && !detail) { showToast({ type: 'error', message: t('rollsRequired') }); return; }
    if (rollsRef.current.some(wrongWarehouse)) { showToast({ type: 'error', message: t('fixWarehouse') }); return; }
    // يُفحص هنا قبل أول طلب: تعديل الحجز عدة طلبات، والرفض في منتصفها يترك تعديلاً ناقصاً.
    // حجز متجاوز ومعتمد سابقاً يبقى قابلاً للتعديل ما دام التعديل لا يضيف أتواباً ولا يغيّر الأوردر (نفس شرط الخادم)
    const touchesOrder = !detail || orderId !== savedRef.current.orderId || rollsRef.current.some((r) => !savedRef.current.rollIds.includes(r.id));
    if (orderLeft?.refused && !allowOver && touchesOrder) { showToast({ type: 'error', message: t('overOrderBlocked') }); return; }
    savingRef.current = true;
    setSaving(true);
    const header = { externalRef: externalRef || null, deliveryLocationId: locationId, notes: notes || null, expiresOn: expiresOn || null, warehouseId: warehouseId || null };
    try {
      let id: string;
      if (!detail) {
        const created = await createReservation({ ...header, customerId, customerOrderId: orderId, rollIds: rollsRef.current.map((r) => r.id), confirm, allowOverOrder: allowOver });
        id = created.id;
        showToast({ type: 'success', message: [t(confirm ? 'savedReserved' : 'savedDraft', { no: created.reservationNo }), created.overOrder ? t('overOrderSaved') : ''].filter(Boolean).join(' — ') });
      } else {
        id = detail.header.id;
        if (orderId === null && savedRef.current.orderId !== null) {
          // الفك أولاً: الخادم يرفض تغيير العميل ما دام الحجز مرتبطاً بأوردر العميل السابق
          await linkOrder(id, null, allowOver);
          savedRef.current.orderId = null;
        }
        await updateReservation(id, { ...header, ...(customerId !== h!.customerId ? { customerId } : {}), ...(confirm && h!.status === 'DRAFT' ? { confirm: true } : {}) });
        const saved = savedRef.current;
        const ids = rollsRef.current.map((r) => r.id);
        const syncRolls = async (target: string[]) => {
          const add = target.filter((rollId) => !saved.rollIds.includes(rollId));
          const remove = saved.rollIds.filter((rollId) => !target.includes(rollId));
          if (!add.length && !remove.length) return;
          await changeRolls(id, { add, remove, allowOverOrder: allowOver });
          saved.rollIds = target;
        };
        if (orderId !== saved.orderId) {
          // المُزال يُحرَّر قبل الربط كي لا يُحسب على كمية الأوردر الجديد
          await syncRolls(saved.rollIds.filter((rollId) => ids.includes(rollId)));
          await linkOrder(id, orderId, allowOver);
          saved.orderId = orderId;
        }
        await syncRolls(ids);
        showToast({ type: 'success', message: t('savedEdit') });
      }
      navigate(`${LIST_PATH}?open=${id}`, { replace: true });
    } catch (e) {
      showToast({ type: 'error', message: errMsg(e, t('failed')) });
      savingRef.current = false;
      setSaving(false);
    }
  };

  const draftable = !detail || h!.status === 'DRAFT';
  const optionsHint = [warehouses.find((w) => w.id === warehouseId)?.name, expiresOn ? `${t('expires')} ${fmtDate(expiresOn)}` : '', externalRef].filter(Boolean).join(' · ');

  return (
    <div className="mx-auto flex min-h-[calc(100dvh-62px)] w-full max-w-7xl flex-col">
      <BulkBarcodeModal open={bulkOpen} onClose={() => setBulkOpen(false)} title={t('bulkTitle')} rules={bulkRules} onAdd={addRolls} />
      {browseOpen && (
        <SalesLineSheet title={t('browseTitle')} testId="reservation-browse" onClose={() => setBrowseOpen(false)}>
          <input data-autofocus className={entryFieldClass()} placeholder={t('browsePlaceholder')} value={browseQuery} onChange={(e) => setBrowseQuery(e.target.value)} />
          {browseItemId && (
            <div data-testid="reservation-prefill-banner" className="mt-2 flex items-center justify-between gap-2 rounded-lg bg-[#F1EDFA] px-3 text-sm text-[#54349A]">
              <span className="min-w-0 break-words">{t('fromCartela')} <bdi dir="ltr" className="font-bold">{preset.rollSearch}</bdi></span>
              <button type="button" onClick={() => setBrowseItemId(undefined)} className="min-h-11 shrink-0 font-bold underline underline-offset-4">{t('allItems')}</button>
            </div>
          )}
          <ul className="mt-2 divide-y divide-[#E5E3EB]">
            {(found ?? []).map((stock) => {
              const roll = fromStock(stock);
              const picked = rolls.some((r) => r.id === stock.id);
              return (
                <li key={stock.id}>
                  <button type="button" data-testid="reservation-browse-roll" disabled={picked} onClick={() => addRolls([stock])} className="flex w-full items-center gap-3 py-2.5 text-start disabled:opacity-40">
                    <span className="min-w-0 flex-1">
                      <span className="block break-words font-bold text-[#242333]"><bdi>{roll.name} <bdi dir="ltr">{roll.code}</bdi></bdi></span>
                      <span className="block break-words text-sm text-[#68657A]"><bdi>{roll.color}</bdi> <bdi dir="ltr">{roll.colorCode}</bdi>{roll.lot && <> · {t('lot')} <bdi dir="ltr">{roll.lot}</bdi></>}</span>
                      <span className="block text-sm text-[#68657A]"><bdi dir="ltr">{roll.barcode}</bdi></span>
                    </span>
                    <span className="shrink-0 whitespace-nowrap text-lg font-extrabold"><bdi dir="ltr">{fmt(roll.quantity)}</bdi> {units[roll.unit === 'kg' ? 1 : 0]}</span>
                    <Plus className="h-5 w-5 shrink-0 text-[#54349A]" />
                  </button>
                </li>
              );
            })}
          </ul>
          {found?.length === 0 && <p className="py-4 text-sm font-semibold text-[#68657A]">{t('browseEmpty')}</p>}
          {found?.length === BROWSE_SIZE && <p className="py-2 text-sm text-[#68657A]">{t('browseMore', { n: BROWSE_SIZE })}</p>}
        </SalesLineSheet>
      )}

      <div data-nav-skip="" className="space-y-3.5 pb-20 md:pb-6">
        <div className="flex w-full min-w-0 items-center gap-3">
          <button type="button" onClick={() => navigate(-1)} aria-label={t('back')} className="shrink-0 rounded-[9px] border border-[#E5E3EB] bg-white p-2.5 text-[#68657A] transition hover:bg-[#F8F8FA]">
            <ArrowRight className="h-5 w-5 ltr:rotate-180" />
          </button>
          <h2 className="min-w-0 text-xl font-bold leading-tight text-[#242333] sm:text-2xl">{h ? t('titleEdit', { no: h.reservationNo }) : t('titleNew')}</h2>
          <div ref={setLauncherDock} className="ms-auto flex shrink-0 items-center gap-2 empty:hidden print:hidden" />
        </div>

        <section className={`${CARD} grid gap-3 sm:grid-cols-2`}>
          <div>
            <span className={entryLabelClass}>{t('customer')}</span>
            <SmartPartySearch
              options={customers}
              selectedId={customerId}
              onSelect={(id) => { setCustomerId(id); setOrderId(null); if (id && window.matchMedia('(pointer: fine)').matches) window.setTimeout(() => scanRef.current?.focus(), 0); }}
              placeholder={t('customerPlaceholder')}
              disabled={locked || Boolean(orderId && order)}
            />
          </div>
          <div>
            <span className={entryLabelClass}>{t('order')}</span>
            <div className="grid grid-cols-2 gap-2">
              <input className={entryFieldClass()} aria-label={t('orderSearch')} placeholder={t('orderSearch')} value={orderQuery} disabled={locked} onChange={(e) => setOrderQuery(e.target.value)} />
              <select className={entryFieldClass()} aria-label={t('order')} data-testid="reservation-order" value={orderId ?? ''} disabled={locked} onChange={(e) => setOrderId(e.target.value || null)}>
                <option value="">{t('noOrder')}</option>
                {orderId && !orderOptions.some((o) => o.id === orderId) && <option value={orderId}>{order?.order.order_no ?? h?.orderNo ?? ''}</option>}
                {orderOptions.map((o) => <option key={o.id} value={o.id}>{o.orderNo} — {o.customerName}</option>)}
              </select>
            </div>
          </div>
        </section>

        <div className="flex flex-col gap-3.5 lg:grid lg:grid-cols-[minmax(0,1fr)_360px] lg:items-start">
          <div className="contents lg:sticky lg:top-[106px] lg:flex lg:max-h-[calc(100dvh-106px-var(--page-bottom-bar,0px)-58px)] lg:min-w-0 lg:flex-col lg:gap-3.5">
            <SalesScanBox inputRef={scanRef} onScan={scan.enqueue} pending={scan.pending} stockLoading={false} disabled={saving} onBulk={() => setBulkOpen(true)} />
            <SalesRollList
              rows={rows}
              latestId={latestKey}
              showPrices={false}
              onRemove={removeRoll}
              action={(
                <button type="button" data-testid="reservation-browse-open" disabled={saving} onClick={() => setBrowseOpen(true)} className="inline-flex min-h-10 items-center gap-1.5 rounded-lg bg-[#F1EDFA] px-3 text-sm font-bold text-[#54349A] hover:bg-[#E4DCF5]">
                  <PackageSearch className="h-4 w-4" /> {t('browse')}
                </button>
              )}
            />
          </div>
          <div className="min-w-0 space-y-3.5">
            {order && orderLeft && (
              <section data-testid="reservation-order-summary" className={`rounded-xl border p-3.5 ${overOrder ? 'border-rose-300 bg-rose-50' : 'border-[#E5E3EB] bg-white'}`}>
                <h3 className="mb-2 break-words text-[17px] font-bold text-[#242333]">{t('orderTitle', { no: order.order.order_no })}</h3>
                <dl className="space-y-1 text-sm">
                  {([['ordered', order.ordered], ['reserved', order.reserved], ['sold', order.sold]] as const).map(([key, value]) => (
                    <div key={key} className="flex justify-between gap-3"><dt className="text-[#68657A]">{t(`order_${key}`)}</dt><dd className="font-bold"><bdi>{unitOfQuantity(value, ...units)}</bdi></dd></div>
                  ))}
                  <div className="flex justify-between gap-3 border-t border-[#E5E3EB] pt-1.5 text-base">
                    <dt className="font-bold text-[#242333]">{t(overOrder ? 'order_over' : 'order_left')}</dt>
                    <dd data-testid="reservation-order-left" className={`font-extrabold ${overOrder ? 'text-rose-700' : 'text-[#54349A]'}`}>
                      <bdi>{overOrder
                        ? unitOfQuantity({ meters: Math.max(0, -orderLeft.meters), kg: Math.max(0, -orderLeft.kg) }, ...units)
                        : unitOfQuantity(orderLeft, ...units)}</bdi>
                    </dd>
                  </div>
                </dl>
                <ul className="mt-2 space-y-0.5 border-t border-[#E5E3EB] pt-2 text-sm text-[#68657A]">
                  {order.lines.map((l) => (
                    <li key={l.id} className="flex justify-between gap-3">
                      <span className="min-w-0 break-words"><bdi>{l.material_name} <bdi dir="ltr">{l.dsam_number}</bdi> {l.color_name || l.color_code}</bdi></span>
                      <span className="shrink-0 whitespace-nowrap"><bdi dir="ltr">{fmt(l.qty)}</bdi> {l.unit_type === 'kg' ? units[1] : l.unit_type === 'yard' ? t('yard') : units[0]}</span>
                    </li>
                  ))}
                </ul>
                {(overOrder || allowOver) && (
                  <label className="mt-2 flex min-h-11 items-center gap-2 border-t border-rose-200 text-sm font-bold text-rose-800">
                    <input type="checkbox" className="h-5 w-5 shrink-0" checked={allowOver} onChange={(e) => setAllowOver(e.target.checked)} />
                    <AlertTriangle className="h-4 w-4 shrink-0" /> {t('allowOver')}
                  </label>
                )}
              </section>
            )}

            <SalesGroupSummary summary={summary} currency="" showPrices={false} />
            {colors.length > 0 && (
              <EntrySection boxed testId="reservation-colors" title={t('colorsTitle', { n: colors.length })} hasValue={false}>
                <ul className="divide-y divide-[#E5E3EB]">
                  {colors.map((c) => (
                    <li key={c.key} className="flex items-baseline justify-between gap-3 py-1.5 text-sm">
                      <span className="min-w-0 break-words"><bdi className="font-bold">{c.color || '—'} <bdi dir="ltr">{c.colorCode}</bdi></bdi><span className="block text-[#68657A]"><bdi>{c.material}</bdi></span></span>
                      <span className="shrink-0 whitespace-nowrap text-end font-bold"><bdi dir="ltr">{fmt(c.quantity)}</bdi> {units[c.unit === 'kg' ? 1 : 0]}<span className="block font-normal text-[#68657A]">{t('rollsN', { n: c.rolls })}</span></span>
                    </li>
                  ))}
                </ul>
              </EntrySection>
            )}

            {(addedIds.length > 0 || removedIds.length > 0) && h && (
              <p data-testid="reservation-changes" className="rounded-xl bg-[#F1EDFA] px-3.5 py-2.5 text-sm font-bold text-[#54349A]">{t('changes', { added: addedIds.length, removed: removedIds.length })}</p>
            )}

            <EntrySection boxed testId="reservation-options" title={t('options')} hint={optionsHint} hasValue={Boolean(notes.trim())}>
              <label className="block"><span className={entryLabelClass}>{t('warehouse')}</span>
                <select data-testid="reservation-warehouse" className={entryFieldClass()} value={warehouseId} onChange={(e) => setWarehouseId(e.target.value)}>
                  <option value="">{t('allWarehouses')}</option>
                  {warehouses.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
                </select>
              </label>
              <div><span className={entryLabelClass}>{t('expires')}</span><DateInput className={entryFieldClass()} value={expiresOn} onChange={(e) => setExpiresOn(e.target.value)} /></div>
              <label className="block"><span className={entryLabelClass}>{t('externalRef')}</span>
                <input className={entryFieldClass()} value={externalRef} maxLength={120} onChange={(e) => setExternalRef(e.target.value)} />
              </label>
              <DeliveryLocationField customerId={customerId} value={locationId} onChange={setLocationId} autoPrimary={!detail} snapshot={h ? { name: h.deliveryLocationName ?? null, url: h.deliveryLocationUrl ?? null } : null} testId="res-delivery-location" />
              <label className="block"><span className={entryLabelClass}>{t('notes')}</span>
                <textarea className={entryFieldClass()} rows={2} maxLength={1000} value={notes} onChange={(e) => setNotes(e.target.value)} />
              </label>
            </EntrySection>
          </div>
        </div>
      </div>

      <SalesTotalsBar
        rollCount={summary.totals.rollCount}
        meters={summary.totals.totalMeters}
        kilos={summary.totals.soldKg}
        total={0}
        remaining={null}
        currency=""
        showPrices={false}
        primaryLabel={t(draftable ? 'saveReserve' : 'saveEdit')}
        onPrimary={() => void save(true)}
        onDraft={draftable ? () => void save(false) : undefined}
        disabled={saving}
        busyLabel={saving ? tEntry('entry.saving') : scan.pending > 0 ? tEntry('entry.waitScan') : ''}
      />
    </div>
  );
};

/** إنشاء حجز أو تعديل أتوابه وبياناته. الرابط يقبل تعبئة مسبقة من الأوردر أو الكارتيلة. */
export const ReservationForm = () => {
  const { t } = useTranslation('reservationForm');
  const { id } = useParams();
  const [params] = useSearchParams();
  const [customers, setCustomers] = useState<ApiCustomer[]>([]);
  const [warehouses, setWarehouses] = useState<ApiWarehouse[]>([]);
  const [detail, setDetail] = useState<ReservationDetail | null>(null);
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    if (!id) return;
    try {
      const next = await getReservation(id);
      if (EDITABLE.includes(next.header.status)) setDetail(next);
      else setError(t('notEditable'));
    } catch (e) {
      setError(errMsg(e, t('failed')));
    }
  }, [id, t]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    void listCustomers({ pageSize: 500 }).then((r) => setCustomers(r.data)).catch(() => undefined);
    void listWarehouses().then(setWarehouses).catch(() => undefined);
  }, []);
  if (error) return <p role="alert" className="mx-auto mt-16 max-w-md rounded-xl border border-rose-200 bg-rose-50 p-6 text-center font-bold text-rose-800">{error}</p>;
  if (id && !detail) return <div aria-busy="true" className="py-24 text-center text-sm text-[#68657A]">{t('loading')}</div>;
  return (
    <Form
      key={id ?? 'new'}
      detail={detail}
      preset={{
        customerId: params.get('customerId') ?? undefined,
        orderId: params.get('orderId') ?? undefined,
        rollSearch: params.get('search') ?? undefined,
        itemId: params.get('itemId') ?? undefined,
        colorCode: params.get('color') ?? undefined,
      }}
      customers={customers}
      warehouses={warehouses}
    />
  );
};
