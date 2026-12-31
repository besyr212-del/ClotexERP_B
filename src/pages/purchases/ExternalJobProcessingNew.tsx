import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowRight, Settings } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useToast } from '../../components/NonBlockingToast';
import { SmartPartySearch } from '../../components/SmartPartySearch';
import { BulkBarcodeModal } from '../../components/inventory/BulkBarcodeModal';
import { createRollScan, pickedFromStock, RollBrowseButton, RollBrowseSheet, RollColorsSection, unavailableReason, useUnitLabels, type PickedRoll } from '../../components/inventory/RollEntry';
import {
  EntrySection,
  entryFieldClass,
  entryLabelClass,
  SalesGroupSummary,
  SalesRollList,
  SalesScanBox,
  SalesTotalsBar,
} from '../../components/invoices/SalesEntryLayout';
import { ExternalBulkOrderLink, type BulkLinkRef } from '../../components/purchases/ExternalBulkOrderLink';
import { ExternalOrderLinePicker } from '../../components/purchases/ExternalOrderLinePicker';
import { ExternalReworkPanel } from '../../components/purchases/ExternalReworkPanel';
import { PreparationTypesModal } from '../../components/purchases/PreparationTypesModal';
import { SupplierServicesPicker, pickerValid, servicesPayload, type PickerValue } from '../../components/purchases/SupplierServicesPicker';
import { pickList, useFreshPickLists } from '../../lib/pickLists';
import { ApiRequestError } from '../../lib/api/client';
import { createProcessingExternalJob, listPreparationTypes, type ExternalLineReference, type PreparationType } from '../../lib/api/externalJobsApi';
import type { JobMeta, ReworkKind } from '../../lib/api/externalMfgApi';
import type { FabricRollDto } from '../../lib/api/fabricRollsApi';
import { listPartyLocations, type PartyLocation } from '../../lib/api/partyMetaApi';
import { listSuppliers, type ApiSupplier } from '../../lib/api/suppliersApi';
import { listWarehouses, type ApiWarehouse } from '../../lib/api/warehousesApi';
import type { BulkRules } from '../../lib/bulkBarcode';
import { calculateFabricInvoiceSummary } from '../../lib/fabricInvoiceSummary';
import { setLauncherDock } from '../../lib/launcherDock';
import { useUnsavedChanges } from '../../lib/smartBack';
import { useScanQueue } from '../../lib/useScanQueue';

const CARD = 'rounded-xl border border-[#E5E3EB] bg-white p-3.5';
const NO_SERVICES: PickerValue = { services: [], dueDate: '' };

interface SentRoll extends PickedRoll { stock: FabricRollDto }
const toSent = (stock: FabricRollDto): SentRoll => ({ ...pickedFromStock(stock, 'entry'), stock });

/** إرسال أتواب إلى جهة مصنعية. المستودع ومرحلته (خام/جاهز) يُعرفان من الأتواب نفسها، والخادم يعيد كل الفحوص عند الحفظ. */
export const ExternalJobProcessingNew = () => {
  const { t } = useTranslation('externalJobs');
  const { t: tEntry } = useTranslation('invoices');
  const { t: tRolls } = useTranslation('rollEntry');
  const { showToast } = useToast();
  const navigate = useNavigate();
  const [query] = useSearchParams();
  const units = useUnitLabels();
  const manufacturing = query.get('from') === 'manufacturing';
  /** يصل من صفحة المهمة أو الجودة فقط: إعادة إرسال أتواب راجعة منها. لا يُختار يدوياً من هذه الشاشة. */
  const previousJobId = query.get('previousJobId') ?? '';
  const [reworkKind, setReworkKind] = useState<ReworkKind | ''>(query.get('rework') === '1' ? 'FREE_REDO' : '');
  const [reworkReason, setReworkReason] = useState('');

  const [suppliers, setSuppliers] = useState<ApiSupplier[]>([]);
  const [supplierId, setSupplierId] = useState('');
  const [supplierLocations, setSupplierLocations] = useState<PartyLocation[]>([]);
  const [locationId, setLocationId] = useState('');
  const [prepTypes, setPrepTypes] = useState<PreparationType[]>([]);
  const [preparationTypeId, setPreparationTypeId] = useState('');
  const [prepManageOpen, setPrepManageOpen] = useState(false);
  const [services, setServices] = useState<PickerValue>(NO_SERVICES);
  const [supplierServicesCount, setSupplierServicesCount] = useState(0);
  const [warehouses, setWarehouses] = useState<ApiWarehouse[]>([]);
  /** فارغ = تلقائي: مستودع أول توب مضاف. */
  const [chosenWarehouseId, setChosenWarehouseId] = useState('');
  const [processDescription, setProcessDescription] = useState('');
  const [expectedShrinkage, setExpectedShrinkage] = useState('');
  const [notes, setNotes] = useState('');
  const [sheet, setSheet] = useState({ rawWidthCm: '', finishedWidthCm: '', rawGsm: '', finishedGsm: '' });
  const [references, setReferences] = useState<Record<string, ExternalLineReference>>({});
  const [linkLabels, setLinkLabels] = useState<Record<string, string>>({});
  const [checkedIds, setCheckedIds] = useState<Set<string>>(new Set());
  const [traceabilityOnly, setTraceabilityOnly] = useState(false);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);

  const [rolls, setRolls] = useState<SentRoll[]>([]);
  /** أحدث نسخة فوراً: المسح التالي في الطابور يفحص التكرار والمستودع قبل إعادة الرسم. */
  const rollsRef = useRef(rolls);
  const applyRolls = (next: SentRoll[]) => { rollsRef.current = next; setRolls(next); };
  const [latestKey, setLatestKey] = useState<number | null>(null);
  const [bulkOpen, setBulkOpen] = useState(false);
  const [browseOpen, setBrowseOpen] = useState(false);
  const [browseQuery, setBrowseQuery] = useState('');
  const scanRef = useRef<HTMLInputElement | null>(null);

  useUnsavedChanges(!saving && (rolls.length > 0 || Boolean(notes.trim() || processDescription.trim())));

  const loadPrepTypes = useCallback(() => listPreparationTypes().then((r) => setPrepTypes(r.data)).catch(() => setPrepTypes([])), []);
  useEffect(() => {
    void loadPrepTypes();
    // كل الموردين النشطين، لا جهات التجهيز فقط: الخادم يفحص ذلك عند الحفظ
    void listSuppliers({ status: 'active', pageSize: 500 }).then((r) => setSuppliers(r.data)).catch(() => undefined);
    void listWarehouses({ status: 'active' }).then(setWarehouses).catch(() => undefined);
  }, [loadPrepTypes]);
  // مستودع صُنّف أو مورد أُضيف من تبويب أو جهاز آخر: يُقبل فوراً والأتواب المدخلة كما هي
  useFreshPickLists(['inventory', 'suppliers'], [
    pickList({ rows: warehouses, load: () => listWarehouses({ status: 'active' }), apply: setWarehouses, selected: [chosenWarehouseId, rolls[0]?.warehouseId] }),
    pickList({ rows: suppliers, load: async () => (await listSuppliers({ status: 'active', pageSize: 500 })).data, apply: setSuppliers, selected: [supplierId] }),
  ]);
  useEffect(() => {
    setServices(NO_SERVICES);
    setSupplierServicesCount(0);
    setLocationId('');
    setSupplierLocations([]);
    if (!supplierId) return undefined;
    let live = true;
    void listPartyLocations('suppliers', supplierId).then((list) => {
      if (!live) return;
      setSupplierLocations(list);
      setLocationId(list.find((l) => l.is_primary)?.id ?? '');
    }).catch(() => undefined);
    return () => { live = false; };
  }, [supplierId]);

  const warehouseOf = (id: string) => warehouses.find((w) => w.id === id);
  const warehouseId = chosenWarehouseId || rolls[0]?.warehouseId || '';
  const warehouse = warehouseOf(warehouseId);
  const stageName = (stage: ApiWarehouse['fabric_stage']) => (stage === 'RAW' ? t('processingNew.stageRaw') : stage === 'FINISHED' ? t('processingNew.stageFinished') : '');

  /** سبب رفض التوب بين أتواب `list`، أو نص فارغ إن كان صالحاً. */
  const refusalIn = (list: SentRoll[], roll: FabricRollDto): string => {
    if (roll.quality_hold || (roll.status !== 'AVAILABLE' && !(previousJobId && roll.status === 'DAMAGED'))) {
      return unavailableReason(roll, tRolls);
    }
    const from = chosenWarehouseId || list[0]?.warehouseId;
    if (from && roll.warehouse_id !== from) return tRolls('otherWarehouse', { name: roll.warehouse_name ?? '' });
    if (warehouseOf(roll.warehouse_id)?.fabric_stage === null) return t('send.warehouseUnclassified', { name: roll.warehouse_name ?? '' });
    if (!(Number(roll.length_m) > 0)) return t('send.zeroQuantity');
    if (list.length > 0 && (roll.entry_basis === 'WEIGHT') !== (list[0].unit === 'kg')) return t('send.mixedUnits');
    return '';
  };
  const refusal = (roll: FabricRollDto) => refusalIn(rollsRef.current, roll);
  const has = (rollId: string) => rollsRef.current.some((r) => r.id === rollId);

  /** تُفحص الأتواب واحداً بعد الآخر: أول توب في القائمة يحدد المستودع والوحدة لما بعده. */
  /** يعيد عدد ما أُضيف فعلاً. */
  const addRolls = (list: FabricRollDto[]): number => {
    const before = rollsRef.current.length;
    const next = [...rollsRef.current];
    const refused: string[] = [];
    for (const stock of list) {
      if (next.some((r) => r.id === stock.id)) continue;
      const reason = refusalIn(next, stock);
      if (reason) refused.push(tEntry('entry.scanRejected', { barcode: stock.barcode, reason }));
      else next.push(toSent(stock));
    }
    if (refused.length) showToast({ type: 'error', message: [...refused.slice(0, 3), refused.length > 3 ? t('send.moreRefused', { n: refused.length - 3 }) : ''].filter(Boolean).join(' — ') });
    if (next.length === before) return 0;
    if (before === 0 && next[0].unit === 'kg') {
      // الخدمة اختيرت قبل الأتواب بوحدة المتر، ولا أمتار في أتواب الوزن
      setServices((prev) => ({ ...prev, services: prev.services.map((s) => (s.basis === 'METER' ? { ...s, basis: 'KG' } : s)) }));
    }
    applyRolls(next);
    setLatestKey(next[next.length - 1].key);
    return next.length - before;
  };

  const processScan = createRollScan({
    t: tEntry,
    units,
    blocked: (barcode) => (savingRef.current ? t('send.scanWhileSaving', { barcode }) : ''),
    duplicate: (barcode) => t('processingNew.rollAlreadyAdded', { barcode }),
    has,
    refusal,
    add: (roll) => {
      addRolls([roll]);
      return rollsRef.current[rollsRef.current.length - 1];
    },
  });
  const scan = useScanQueue(processScan, (raw) => tEntry('entry.scanConnection', { barcode: raw }));
  const bulkRules: BulkRules = { reject: (roll) => refusal(roll) || null, alreadyInDocument: (roll) => has(roll.id) };

  const removeRoll = (key: number) => {
    const gone = rollsRef.current.find((r) => r.key === key);
    if (!gone) return;
    applyRolls(rollsRef.current.filter((r) => r.key !== key));
    setCheckedIds((prev) => new Set([...prev].filter((id) => id !== gone.id)));
    setServices((prev) => ({ ...prev, services: prev.services.map((s) => ({ ...s, rollIds: s.rollIds.filter((id) => id !== gone.id) })) }));
  };

  const applyLink = (ids: string[], ref: BulkLinkRef, label: string) => {
    setReferences((prev) => {
      const next = { ...prev };
      for (const id of ids) {
        if (ref === null) delete next[id];
        else next[id] = { rollId: id, customerOrderId: ref.customerOrderId, customerOrderLineId: ref.customerOrderLineId };
      }
      return next;
    });
    setLinkLabels((prev) => {
      const next = { ...prev };
      for (const id of ids) {
        if (label) next[id] = label;
        else delete next[id];
      }
      return next;
    });
  };
  const linkText = (rollId: string) => {
    const ref = references[rollId];
    if (!ref) return t('traceability.inherit');
    if (ref.customerOrderId === null) return t('traceability.stock');
    return linkLabels[rollId] ?? t('traceability.linked');
  };
  const linkedCount = rolls.filter((r) => references[r.id]?.customerOrderId).length;

  const wrongWarehouse = (r: SentRoll) => r.warehouseId !== warehouseId;
  const rows = rolls.map((r, index) => ({
    id: r.key, position: index + 1, barcode: r.barcode, materialName: r.name, designCode: r.code, colorName: r.color, colorCode: r.colorCode, unit: r.unit,
    quantity: r.quantity, weightKg: r.weightKg, total: 0, error: wrongWarehouse(r) ? tRolls('otherWarehouse', { name: r.stock.warehouse_name ?? '' }) : '', awaitingRoll: false,
  }));
  const summary = useMemo(() => calculateFabricInvoiceSummary(rolls.map((r) => ({
    unit: r.unit, materialName: r.name, designCode: r.code, colorCode: r.colorCode, colorName: r.color, quantity: r.quantity, weightKg: r.weightKg,
  }))), [rolls]);
  const stocks = useMemo(() => rolls.map((r) => r.stock), [rolls]);

  /** أول ما ينقص الحفظ، بنص يقول للموظف ماذا يفعل. */
  const missing = (): string => {
    if (!supplierId) return t('send.needSupplier');
    if (!rollsRef.current.length) return t('send.needRolls');
    if (supplierServicesCount > 0 && !services.services.length) return t('send.needService');
    if (!preparationTypeId && !services.services.length) return t('send.needPrepType');
    if (!pickerValid(services)) return t('send.needServiceScope');
    if (rollsRef.current.some(wrongWarehouse)) return t('send.fixWarehouse');
    if (!warehouse?.fabric_stage) return t('send.warehouseUnclassified', { name: warehouse?.name ?? rollsRef.current[0].stock.warehouse_name ?? '' });
    if (reworkKind && !previousJobId) return t('send.reworkNeedsJob');
    if (reworkKind && reworkReason.trim().length < 3) return t('send.needReworkReason');
    return '';
  };

  const save = async (asDraft: boolean) => {
    if (savingRef.current) return;
    const problem = missing();
    if (problem) { showToast({ type: 'error', message: problem }); return; }
    const sheetNumber = (v: string) => (v.trim() === '' ? null : Number(v));
    const sheetValues = { rawWidthCm: sheetNumber(sheet.rawWidthCm), finishedWidthCm: sheetNumber(sheet.finishedWidthCm), rawGsm: sheetNumber(sheet.rawGsm), finishedGsm: sheetNumber(sheet.finishedGsm) };
    if (Object.values(sheetValues).some((v) => v !== null && (!Number.isFinite(v) || v < 0))) { showToast({ type: 'error', message: t('processingNew.sheetInvalid') }); return; }
    const sent = rollsRef.current;
    savingRef.current = true;
    setSaving(true);
    try {
      const res = await createProcessingExternalJob({
        previousJobId: previousJobId || null,
        ...(reworkKind ? { reworkKind, reworkReason: reworkReason.trim() } : {}),
        supplierId,
        ...(locationId ? { locationId } : {}),
        fabricStage: warehouse!.fabric_stage!,
        preparationTypeId: preparationTypeId || undefined,
        services: services.services.length ? servicesPayload(services, stocks) : undefined,
        dueDate: services.dueDate || null,
        sourceWarehouseId: warehouseId,
        processDescription: processDescription.trim() || null,
        expectedShrinkagePercent: expectedShrinkage.trim() === '' ? null : Math.min(100, Math.max(0, Number(expectedShrinkage) || 0)),
        notes: notes.trim() || null,
        rollIds: sent.map((r) => r.id),
        lineReferences: sent.flatMap((r) => (references[r.id] ? [references[r.id]] : [])),
        traceabilityOnly,
        ...(asDraft ? { saveAsDraft: true } : {}),
        ...sheetValues,
      });
      showToast({ type: 'success', message: t(asDraft ? 'processingNew.draftSaved' : 'processingNew.createdSuccess', { jobNo: res.data.jobNo }) });
      navigate(`/purchases/external-jobs/${res.data.id}${manufacturing ? '?from=manufacturing' : ''}`, { replace: true });
    } catch (e) {
      showToast({ type: 'error', message: e instanceof ApiRequestError ? e.message : t('processingNew.createFailed') });
      savingRef.current = false;
      setSaving(false);
    }
  };

  const optionsHint = [supplierLocations.find((l) => l.id === locationId)?.name, processDescription.trim()].filter(Boolean).join(' · ');

  return (
    <div className="mx-auto flex min-h-[calc(100dvh-62px-var(--ws-strip,0px))] w-full max-w-7xl flex-col">
      <BulkBarcodeModal open={bulkOpen} onClose={() => setBulkOpen(false)} title={t('send.bulkTitle')} rules={bulkRules} onAdd={addRolls} />
      {browseOpen && (
        <RollBrowseSheet
          query={browseQuery}
          onQuery={setBrowseQuery}
          warehouseId={warehouseId}
          basis="entry"
          isPicked={(id) => rolls.some((r) => r.id === id)}
          onPick={(roll) => addRolls([roll])}
          onClose={() => setBrowseOpen(false)}
        />
      )}
      {prepManageOpen && <PreparationTypesModal types={prepTypes} onClose={() => setPrepManageOpen(false)} onChanged={() => void loadPrepTypes()} />}

      <div data-nav-skip="" className="space-y-3.5 pb-20 md:pb-6">
        <div className="flex w-full min-w-0 items-center gap-3">
          <button type="button" onClick={() => navigate(-1)} aria-label={t('send.back')} className="shrink-0 rounded-[9px] border border-[#E5E3EB] bg-white p-2.5 text-[#68657A] transition hover:bg-[#F8F8FA]">
            <ArrowRight className="h-5 w-5 ltr:rotate-180" />
          </button>
          <h2 className="min-w-0 text-xl font-bold leading-tight text-[#242333] sm:text-2xl">{t(previousJobId ? 'send.titleResend' : 'send.title')}</h2>
          <div ref={setLauncherDock} className="ms-auto flex shrink-0 items-center gap-2 empty:hidden print:hidden" />
        </div>

        {previousJobId && (
          <ExternalReworkPanel
            previousJobId={previousJobId}
            kind={reworkKind}
            reason={reworkReason}
            onKind={setReworkKind}
            onReason={setReworkReason}
            onAdd={addRolls}
            onJob={(job: JobMeta) => setSupplierId((current) => current || job.supplier_id)}
          />
        )}

        <section className={`${CARD} grid gap-3 sm:grid-cols-2`}>
          <div>
            <span className={entryLabelClass}>{t('processingNew.partyLabel')}</span>
            <SmartPartySearch options={suppliers} selectedId={supplierId} onSelect={setSupplierId} placeholder={t('processingNew.partySearchPlaceholder')} />
          </div>
          <div>
            <div className="flex items-center justify-between">
              <label htmlFor="send-prep-type" className={entryLabelClass}>{t('processingNew.preparationTypeLabel')}</label>
              <button type="button" onClick={() => setPrepManageOpen(true)} aria-label={t('processingNew.managePrepTypes')} title={t('processingNew.managePrepTypes')} className="-my-1 p-1.5 text-[#68657A] hover:text-[#54349A]"><Settings className="h-4 w-4" /></button>
            </div>
            <select id="send-prep-type" className={entryFieldClass()} value={preparationTypeId} onChange={(e) => setPreparationTypeId(e.target.value)}>
              <option value="">{t(supplierServicesCount > 0 ? 'send.prepTypeFromService' : 'processingNew.choosePrepType')}</option>
              {prepTypes.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </div>
        </section>

        <div className="flex flex-col gap-3.5 lg:grid lg:grid-cols-[minmax(0,1fr)_360px] lg:items-start">
          <div className="contents lg:sticky lg:top-[calc(106px+var(--ws-strip,0px))] lg:flex lg:max-h-[calc(100dvh-106px-var(--ws-strip,0px)-var(--page-bottom-bar,0px)-58px)] lg:min-w-0 lg:flex-col lg:gap-3.5">
            <SalesScanBox inputRef={scanRef} onScan={scan.enqueue} pending={scan.pending} stockLoading={false} disabled={saving} onBulk={() => setBulkOpen(true)} />
            <SalesRollList rows={rows} latestId={latestKey} showPrices={false} onRemove={removeRoll} action={<RollBrowseButton disabled={saving} onClick={() => setBrowseOpen(true)} />} />
          </div>
          <div className="min-w-0 space-y-3.5">
            {supplierId && (
              <SupplierServicesPicker supplierId={supplierId} rolls={stocks} value={services} onChange={setServices} onLoaded={setSupplierServicesCount} defaultBasis={rolls[0]?.unit === 'kg' ? 'KG' : 'METER'} />
            )}
            <SalesGroupSummary summary={summary} currency="" showPrices={false} />
            <RollColorsSection rolls={rolls} />

            {rolls.length > 0 && (
              <EntrySection boxed testId="send-order-links" title={t('send.orderLinks')} hint={linkedCount ? t('send.linkedCount', { n: linkedCount, total: rolls.length }) : t('send.notLinked')} hasValue={false}>
                <ExternalBulkOrderLink rolls={stocks} checkedIds={checkedIds} onApply={applyLink} />
                <label className="flex min-h-11 items-center gap-2 text-sm font-bold">
                  <input type="checkbox" className="h-5 w-5 shrink-0" checked={rolls.every((r) => checkedIds.has(r.id))} onChange={(e) => setCheckedIds(e.target.checked ? new Set(rolls.map((r) => r.id)) : new Set())} />
                  {t('traceability.checkAll')}
                </label>
                <ul className="max-h-80 divide-y divide-[#E5E3EB] overflow-y-auto">
                  {rolls.map((r) => (
                    <li key={r.key} className="py-2 text-sm">
                      <label className="flex items-start gap-2">
                        <input
                          type="checkbox"
                          className="mt-0.5 h-5 w-5 shrink-0"
                          checked={checkedIds.has(r.id)}
                          onChange={(e) => setCheckedIds((prev) => { const next = new Set(prev); if (e.target.checked) next.add(r.id); else next.delete(r.id); return next; })}
                        />
                        <span className="min-w-0 break-words"><bdi dir="ltr" className="font-bold">{r.barcode}</bdi> · <bdi>{r.name} {r.color}</bdi><span className="block text-[#54349A]">{linkText(r.id)}</span></span>
                      </label>
                      <details className="ps-7">
                        <summary className="cursor-pointer py-1 text-[#68657A]">{t('traceability.changeOne')}</summary>
                        <ExternalOrderLinePicker rollId={r.id} value={references[r.id]} onChange={(value) => { setReferences((prev) => ({ ...prev, [r.id]: value })); setLinkLabels(({ [r.id]: _label, ...rest }) => rest); }} />
                      </details>
                    </li>
                  ))}
                </ul>
                <label className="flex items-start gap-2 border-t border-[#E5E3EB] pt-3 text-sm font-bold">
                  <input type="checkbox" className="mt-0.5 h-5 w-5 shrink-0" checked={traceabilityOnly} onChange={(e) => setTraceabilityOnly(e.target.checked)} /> {t('traceability.mixedCostMode')}
                </label>
                <p className="text-sm text-[#68657A]">{t('traceability.costNotice')}</p>
              </EntrySection>
            )}

            <EntrySection boxed testId="send-options" title={t('send.options')} hint={optionsHint} hasValue={false}>
              {supplierLocations.length > 0 && (
                <label className="block" data-testid="dispatch-location-field"><span className={entryLabelClass}>{t('send.location')}</span>
                  <select className={entryFieldClass()} value={locationId} onChange={(e) => setLocationId(e.target.value)}>
                    <option value="">{t('send.noLocation')}</option>
                    {supplierLocations.map((l) => <option key={l.id} value={l.id}>{l.name}{l.is_primary ? ` (${t('send.primary')})` : ''}</option>)}
                  </select>
                </label>
              )}
              <label className="block"><span className={entryLabelClass}>{t('processingNew.processDescriptionLabel')}</span>
                <textarea className={entryFieldClass()} rows={2} placeholder={t('processingNew.processDescriptionPlaceholder')} value={processDescription} onChange={(e) => setProcessDescription(e.target.value)} />
              </label>
              <label className="block"><span className={entryLabelClass}>{t('send.shrinkage')}</span>
                <input type="number" min={0} max={100} step="0.01" inputMode="decimal" data-testid="expected-shrinkage" className={entryFieldClass()} value={expectedShrinkage} onChange={(e) => setExpectedShrinkage(e.target.value)} />
                <span className="mt-1 block text-xs text-[#68657A]">{t('send.shrinkageHint')}</span>
              </label>
              <label className="block"><span className={entryLabelClass}>{t('processingNew.notesLabel')}</span>
                <textarea className={entryFieldClass()} rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} />
              </label>
              <fieldset>
                <legend className="mb-1 text-sm font-bold text-[#242333]">{t('processingNew.sheetTitle')}</legend>
                <div className="grid grid-cols-2 gap-3">
                  {([['rawWidthCm', 'rawWidthLabel'], ['finishedWidthCm', 'finishedWidthLabel'], ['rawGsm', 'rawGsmLabel'], ['finishedGsm', 'finishedGsmLabel']] as const).map(([field, label]) => (
                    <label key={field} className="flex flex-col justify-end"><span className={entryLabelClass}>{t(`processingNew.${label}`)}</span>
                      <input type="number" min="0" step="0.01" inputMode="decimal" dir="ltr" className={entryFieldClass()} value={sheet[field]} onChange={(e) => setSheet((prev) => ({ ...prev, [field]: e.target.value }))} />
                    </label>
                  ))}
                </div>
              </fieldset>
            </EntrySection>

            <section className={CARD}>
              <label className="block"><span className={entryLabelClass}>{t('send.fromWarehouse')}</span>
                <select data-testid="send-warehouse" className={entryFieldClass()} value={chosenWarehouseId} onChange={(e) => setChosenWarehouseId(e.target.value)}>
                  <option value="">{warehouse ? t('send.warehouseAuto', { name: warehouse.name }) : t('send.warehouseFromRolls')}</option>
                  {warehouses.map((w) => <option key={w.id} value={w.id}>{[w.name, stageName(w.fabric_stage) || t('send.stageUnclassified')].join(' · ')}</option>)}
                </select>
              </label>
              {warehouse?.fabric_stage && <p data-testid="send-stage" className="mt-1.5 text-sm font-bold text-[#68657A]">{t('processingNew.stageStepTitle')}: <span className="text-[#242333]">{stageName(warehouse.fabric_stage)}</span></p>}
              {warehouse && !warehouse.fabric_stage && <p role="alert" data-testid="send-stage-missing" className="mt-1.5 text-sm font-bold text-[#B42318]">{t('send.warehouseUnclassified', { name: warehouse.name })}</p>}
            </section>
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
        primaryLabel={t('send.save')}
        onPrimary={() => void save(false)}
        // إعادة الإرسال لا تُحفظ مسودة (شرط الخادم)
        onDraft={reworkKind ? undefined : () => void save(true)}
        disabled={saving}
        busyLabel={saving ? tEntry('entry.saving') : scan.pending > 0 ? tEntry('entry.waitScan') : ''}
      />
    </div>
  );
};
