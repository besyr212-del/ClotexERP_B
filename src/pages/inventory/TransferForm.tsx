import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, ArrowRight, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useToast } from '../../components/NonBlockingToast';
import { BulkBarcodeModal } from '../../components/inventory/BulkBarcodeModal';
import { createRollScan, RollBrowseButton, RollColorsSection, unavailableReason, useUnitLabels, type PickedRoll } from '../../components/inventory/RollEntry';
import { TransferStockSheet, useTransferPick } from '../../components/inventory/TransferParts';
import {
  entryFieldClass,
  entryLabelClass,
  EntrySection,
  SalesGroupSummary,
  SalesRollList,
  SalesScanBox,
  SalesTotalsBar,
} from '../../components/invoices/SalesEntryLayout';
import { ApiRequestError } from '../../lib/api/client';
import { withStageConfirm } from '../../lib/api/fabricClassificationApi';
import { bulkLookupRolls, type FabricRollDto } from '../../lib/api/fabricRollsApi';
import { createInventoryTransfer } from '../../lib/api/inventoryTransfersApi';
import { listLocations, listWarehouses, type ApiWarehouse, type ApiWarehouseLocation } from '../../lib/api/warehousesApi';
import type { BulkRules } from '../../lib/bulkBarcode';
import { calculateFabricInvoiceSummary } from '../../lib/fabricInvoiceSummary';
import { transferTotals } from '../../lib/inventory/transferSelection';
import { setLauncherDock } from '../../lib/launcherDock';
import { useUnsavedChanges } from '../../lib/smartBack';
import { useScanQueue } from '../../lib/useScanQueue';

const LIST_PATH = '/inventory/transfers';
const CARD = 'rounded-xl border border-[#E5E3EB] bg-white p-3.5';

type Line = PickedRoll & { roll: FabricRollDto };

const useLocations = (warehouseId: string) => {
  const [locations, setLocations] = useState<ApiWarehouseLocation[]>([]);
  useEffect(() => {
    setLocations([]);
    if (!warehouseId) return undefined;
    let live = true;
    void listLocations(warehouseId).then((list) => { if (live) setLocations(list); }).catch(() => undefined);
    return () => { live = false; };
  }, [warehouseId]);
  return locations;
};

/** طلب مناقلة: من/إلى، ثم الأتواب بالمسح أو من المخزون، ثم حفظ مسودة تُراجَع وتؤكَّد من السجل. */
export const TransferForm = () => {
  const { t } = useTranslation('transfers');
  const { t: tEntry } = useTranslation('invoices');
  const { t: tRolls } = useTranslation('rollEntry');
  const { showToast } = useToast();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const units = useUnitLabels();
  const pick = useTransferPick();

  const [warehouses, setWarehouses] = useState<ApiWarehouse[]>([]);
  const [from, setFrom] = useState({ warehouseId: '', locationId: '' });
  const [to, setTo] = useState({ warehouseId: '', locationId: '' });
  const fromLocations = useLocations(from.warehouseId);
  const toLocations = useLocations(to.warehouseId);
  const [notes, setNotes] = useState('');
  const [lines, setLines] = useState<Line[]>([]);
  const [latestKey, setLatestKey] = useState<number | null>(null);
  /** أتواب جاءت مع الرابط ولم تُضف، مع سبب كل منها. */
  const [skipped, setSkipped] = useState<Array<{ barcode: string; reason: string }>>([]);
  const [bulkOpen, setBulkOpen] = useState(false);
  const [stockOpen, setStockOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const scanRef = useRef<HTMLInputElement | null>(null);
  /** أحدث نسخة فوراً: المسح التالي في الطابور يفحص المصدر والتكرار قبل إعادة الرسم. */
  const linesRef = useRef(lines);
  const fromRef = useRef(from);
  const savingRef = useRef(false);
  /** إعادة المحاولة بعد انقطاع تحمل المعرّف نفسه، فلا يُنشئ الخادم مناقلتين. */
  const pendingRequest = useRef<{ signature: string; key: string } | null>(null);

  const applyLines = (next: Line[]) => { linesRef.current = next; setLines(next); };
  const applyFrom = (next: typeof from) => {
    fromRef.current = next;
    setFrom(next);
    setTo((dest) => (dest.warehouseId && dest.warehouseId === next.warehouseId ? { warehouseId: '', locationId: '' } : dest));
  };

  useUnsavedChanges(!saving && (lines.length > 0 || Boolean(notes.trim())));

  /** سبب رفض التوب، أو نص فارغ إن كان صالحاً. الخادم يعيد الفحص نفسه عند الحفظ والتأكيد. */
  const refusal = (roll: FabricRollDto): string => {
    if (roll.status !== 'AVAILABLE' || roll.quality_hold) return unavailableReason(roll, tRolls);
    if (!(Number(roll.length_m) > 0)) return t('refusal.noQuantity');
    const { warehouseId, locationId } = fromRef.current;
    if (warehouseId ? roll.warehouse_id !== warehouseId : !warehouses.some((w) => w.id === roll.warehouse_id)) return tRolls('otherWarehouse', { name: roll.warehouse_name ?? '' });
    if (locationId && roll.location_id !== locationId) return roll.location_name ? t('refusal.otherLocation', { name: roll.location_name }) : t('refusal.noLocation');
    return '';
  };
  const has = (rollId: string) => linesRef.current.some((r) => r.id === rollId);

  /** أول توب يُمسح قبل اختيار المصدر يحدد مستودعه. */
  const addRolls = (list: FabricRollDto[]) => {
    const next = list.filter((r) => !has(r.id)).map((r) => ({ ...pick(r), roll: r }));
    if (!next.length) return;
    if (!fromRef.current.warehouseId) applyFrom({ warehouseId: next[0].warehouseId, locationId: '' });
    applyLines([...linesRef.current, ...next]);
    setLatestKey(next[next.length - 1].key);
  };

  const processScan = createRollScan({
    t: tEntry,
    units,
    blocked: (barcode) => (savingRef.current ? t('scanWhileSaving', { barcode }) : ''),
    duplicate: (barcode) => t('scanDuplicate', { barcode }),
    has,
    refusal,
    add: (roll) => {
      addRolls([roll]);
      return linesRef.current[linesRef.current.length - 1];
    },
  });
  const scan = useScanQueue(processScan, (raw) => tEntry('entry.scanConnection', { barcode: raw }));
  const bulkRules: BulkRules = { reject: (roll) => refusal(roll) || null, alreadyInDocument: (roll) => has(roll.id) };

  useEffect(() => { void listWarehouses({ status: 'active' }).then(setWarehouses).catch(() => showToast({ type: 'error', message: t('errors.loadWarehouses') })); }, [showToast, t]);

  // أتواب محددة من شاشة المخزون: أول توب صالح يحدد المصدر، وما لا ينطبق يُذكر سببه
  const prefillDone = useRef(false);
  const barcodesParam = params.get('barcodes') ?? '';
  useEffect(() => {
    if (prefillDone.current || !warehouses.length) return;
    const barcodes = [...new Set(barcodesParam.split(',').map((s) => s.trim()).filter(Boolean))];
    if (!barcodes.length) return;
    prefillDone.current = true;
    void bulkLookupRolls(barcodes).then((found) => {
      const byBarcode = new Map(found.map((r) => [r.barcode, r]));
      const refused: typeof skipped = [];
      for (const barcode of barcodes) {
        const roll = byBarcode.get(barcode);
        const reason = roll ? refusal(roll) : t('refusal.notFound');
        if (reason) refused.push({ barcode, reason });
        else addRolls([roll!]);
      }
      setSkipped(refused);
    }).catch(() => showToast({ type: 'error', message: t('errors.prefill') }));
    // تُملأ مرة واحدة عند فتح الرابط
  }, [warehouses, barcodesParam]);

  const misplaced = lines.filter((line) => refusal(line.roll));
  const rows = lines.map((r, index) => ({
    id: r.key, position: index + 1, barcode: r.barcode, materialName: r.name, designCode: r.code, colorName: r.color, colorCode: r.colorCode, unit: r.unit,
    quantity: r.quantity, weightKg: r.weightKg, total: 0, error: refusal(r.roll), awaitingRoll: false,
  }));
  const summary = useMemo(() => calculateFabricInvoiceSummary(lines.map((r) => ({
    unit: r.unit, materialName: r.name, designCode: r.code, colorCode: r.colorCode, colorName: r.color, quantity: r.quantity, weightKg: r.weightKg,
  }))), [lines]);
  const weights = useMemo(() => transferTotals(lines.map((l) => l.roll)), [lines]);

  const save = async (review: boolean) => {
    if (savingRef.current) return;
    const fail = (key: string) => showToast({ type: 'error', message: t(key) });
    if (!from.warehouseId || !to.warehouseId) { fail('errors.chooseSourceAndDestination'); return; }
    if (!linesRef.current.length) { fail('errors.addAtLeastOneRoll'); return; }
    if (misplaced.length) { fail('errors.fixMisplaced'); return; }
    const payload = {
      fromWarehouseId: from.warehouseId, fromLocationId: from.locationId || null, toWarehouseId: to.warehouseId, toLocationId: to.locationId || null,
      notes: notes.trim() || null,
      lines: [...linesRef.current].sort((a, b) => a.id.localeCompare(b.id)).map((r) => ({ fabricRollId: r.id, quantity: 1 })),
    };
    const signature = JSON.stringify(payload);
    if (pendingRequest.current?.signature !== signature) pendingRequest.current = { signature, key: crypto.randomUUID() };
    const clientRequestId = pendingRequest.current.key;
    savingRef.current = true;
    setSaving(true);
    try {
      const { data } = await withStageConfirm((confirmStageMismatch) => createInventoryTransfer({ ...payload, clientRequestId, confirmStageMismatch }));
      if (!review) showToast({ type: 'success', message: t('savedDraft', { no: data.transfer_no }) });
      navigate(review ? `${LIST_PATH}?open=${data.id}` : LIST_PATH, { replace: true });
    } catch (e) {
      showToast({ type: 'error', message: e instanceof ApiRequestError ? e.message : t('errors.createFailed') });
      savingRef.current = false;
      setSaving(false);
    }
  };

  const side = (value: typeof from, onChange: (next: typeof from) => void, options: ApiWarehouse[], locations: ApiWarehouseLocation[], kind: 'source' | 'destination') => (
    <div className="grid min-w-0 flex-1 gap-2 sm:grid-cols-2">
      <label className={locations.length ? '' : 'sm:col-span-2'}><span className={entryLabelClass}>{t(`form.${kind}`)}</span>
        <select data-testid={`transfer-${kind}`} className={entryFieldClass()} value={value.warehouseId} disabled={saving} onChange={(e) => onChange({ warehouseId: e.target.value, locationId: '' })}>
          <option value="">{t('form.choose')}</option>
          {options.map((w) => <option key={w.id} value={w.id}>{w.code ? `${w.name} (${w.code})` : w.name}</option>)}
        </select>
      </label>
      {locations.length > 0 && (
        <label><span className={entryLabelClass}>{t('form.location')}</span>
          <select data-testid={`transfer-${kind}-location`} className={entryFieldClass()} value={value.locationId} disabled={saving} onChange={(e) => onChange({ ...value, locationId: e.target.value })}>
            <option value="">{t(kind === 'source' ? 'form.allLocations' : 'form.noLocation')}</option>
            {locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
          </select>
        </label>
      )}
    </div>
  );

  return (
    <div className="mx-auto flex min-h-[calc(100dvh-62px-var(--ws-strip,0px))] w-full max-w-7xl flex-col">
      <BulkBarcodeModal open={bulkOpen} onClose={() => setBulkOpen(false)} title={t('bulkTitle')} rules={bulkRules} onAdd={addRolls}
        precondition={{ ok: Boolean(from.warehouseId), message: t('errors.chooseSourceFirst') }} />
      {stockOpen && (
        <TransferStockSheet
          warehouseId={from.warehouseId}
          locationId={from.locationId}
          isPicked={(id) => lines.some((r) => r.id === id)}
          onAdd={addRolls}
          onRemove={(ids) => { const gone = new Set(ids); applyLines(linesRef.current.filter((r) => !gone.has(r.id))); }}
          onClose={() => setStockOpen(false)}
        />
      )}

      <div data-nav-skip="" className="space-y-3.5 pb-20 md:pb-6">
        <div className="flex w-full min-w-0 items-center gap-3">
          <button type="button" onClick={() => navigate(-1)} aria-label={t('back')} className="shrink-0 rounded-[9px] border border-[#E5E3EB] bg-white p-2.5 text-[#68657A] transition hover:bg-[#F8F8FA]">
            <ArrowRight className="h-5 w-5 ltr:rotate-180" />
          </button>
          <h2 className="min-w-0 text-xl font-bold leading-tight text-[#242333] sm:text-2xl">{t('titleNew')}</h2>
          <div ref={setLauncherDock} className="ms-auto flex shrink-0 items-center gap-2 empty:hidden print:hidden" />
        </div>

        <section className={`${CARD} flex flex-col gap-2 lg:flex-row lg:items-end lg:gap-3`}>
          {side(from, applyFrom, warehouses, fromLocations, 'source')}
          <ArrowDown className="mx-auto h-5 w-5 shrink-0 text-[#54349A] lg:mb-3 lg:rotate-90 lg:ltr:-rotate-90" aria-hidden />
          {side(to, setTo, warehouses.filter((w) => w.id !== from.warehouseId), toLocations, 'destination')}
        </section>

        {skipped.length > 0 && (
          <section data-testid="transfer-skipped" className="flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 p-3.5 text-sm text-amber-900">
            <div className="min-w-0 flex-1">
              <h3 className="font-bold">{t('skippedTitle', { n: skipped.length })}</h3>
              <ul className="mt-1 max-h-32 overflow-auto">{skipped.map((s) => <li key={s.barcode}><bdi dir="ltr">{s.barcode}</bdi>: {s.reason}</li>)}</ul>
            </div>
            <button type="button" aria-label={t('close')} onClick={() => setSkipped([])} className="flex h-9 w-9 shrink-0 items-center justify-center"><X className="h-4 w-4" /></button>
          </section>
        )}

        <div className="flex flex-col gap-3.5 lg:grid lg:grid-cols-[minmax(0,1fr)_360px] lg:items-start">
          <div className="contents lg:sticky lg:top-[calc(106px+var(--ws-strip,0px))] lg:flex lg:max-h-[calc(100dvh-106px-var(--ws-strip,0px)-var(--page-bottom-bar,0px)-58px)] lg:min-w-0 lg:flex-col lg:gap-3.5">
            <SalesScanBox inputRef={scanRef} onScan={scan.enqueue} pending={scan.pending} stockLoading={false} disabled={saving} onBulk={() => setBulkOpen(true)} />
            {misplaced.length > 0 && (
              <div data-testid="transfer-misplaced" className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2 text-sm font-bold text-rose-800">
                {t('misplaced', { n: misplaced.length })}
                <button type="button" onClick={() => { const gone = new Set(misplaced.map((r) => r.key)); applyLines(linesRef.current.filter((r) => !gone.has(r.key))); }} className="min-h-10 underline underline-offset-4">{t('removeMisplaced')}</button>
              </div>
            )}
            <SalesRollList
              rows={rows}
              latestId={latestKey}
              showPrices={false}
              onRemove={(key) => applyLines(linesRef.current.filter((r) => r.key !== key))}
              action={<RollBrowseButton disabled={saving || !from.warehouseId} onClick={() => setStockOpen(true)} />}
            />
          </div>
          <div className="min-w-0 space-y-3.5">
            <SalesGroupSummary summary={summary} currency="" showPrices={false} />
            {(weights.unknownWeight > 0 || weights.estimatedWeight > 0) && (
              <p data-testid="transfer-weight-note" className="rounded-xl bg-amber-50 px-3.5 py-2.5 text-sm font-semibold text-amber-900">
                {[weights.unknownWeight > 0 ? t('weightUnknown', { n: weights.unknownWeight }) : '', weights.estimatedWeight > 0 ? t('weightEstimated', { n: weights.estimatedWeight }) : ''].filter(Boolean).join(' · ')}
              </p>
            )}
            <RollColorsSection rolls={lines} />
            <EntrySection boxed testId="transfer-notes" title={t('form.notes')} hasValue={Boolean(notes.trim())}>
              <textarea aria-label={t('form.notes')} className={entryFieldClass()} rows={2} value={notes} disabled={saving} onChange={(e) => setNotes(e.target.value)} />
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
        primaryLabel={t('saveReview')}
        onPrimary={() => void save(true)}
        onDraft={() => void save(false)}
        disabled={saving}
        busyLabel={saving ? tEntry('entry.saving') : scan.pending > 0 ? tEntry('entry.waitScan') : ''}
      />
    </div>
  );
};
