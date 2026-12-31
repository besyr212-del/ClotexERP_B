import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, Plus } from 'lucide-react';
import { editIntakeDispatchSlip, getIntakeDispatchSlip, type ApiIntakeDispatchSlip, type ApiIntakeDispatchSlipLine } from '../../lib/api/intakeDispatchSlipsApi';
import { listSuppliers, type ApiSupplier } from '../../lib/api/suppliersApi';
import { SmartPartySearch } from '../SmartPartySearch';
import { DateInput } from '../common/DateInput';
import { EditRequestBar } from '../EditRequestBar';
import { usePermissions } from '../../hooks/usePermissions';
import { listWarehouses, type ApiWarehouse } from '../../lib/api/warehousesApi';
import { listFabricItems, type ApiFabricItem } from '../../lib/api/fabricItemsApi';
import { listFabricColors, type ApiFabricColor } from '../../lib/api/fabricColorsApi';
import { SlipAddRollsEntry, type SlipNewRoll } from './SlipAddRollsEntry';
import { PrintRollsBar } from './PrintRollsBar';
import { todayYmd } from '../../lib/businessDate';
import { OverReceiptConfirmModal } from '../purchases/OverReceiptConfirmModal';
import { entryFieldClass, entryLabelClass, SalesLineSheet } from '../invoices/SalesEntryLayout';
import { SECONDARY } from './screenUi';
import { fmtQty, useUnitLabels } from './RollEntry';
import type { OverReceiptConfirmation, OverReceiptDetails } from '../../lib/externalOverReceiptPolicy';

/** تعديل إرسالية قبل الترحيل: المورد (مع بحث) وأطوال/أوزان الأتواب. بعد الترحيل أو الإلغاء لا تعديل (الإلغاء وعكس الأثر فقط). */
export const IntakeSlipEditModal = ({ slip, onClose, onSaved }: { slip: ApiIntakeDispatchSlip; onClose: () => void; onSaved: () => void }) => {
  const { t } = useTranslation('intakeOperations');
  const units = useUnitLabels();
  const [lines, setLines] = useState<ApiIntakeDispatchSlipLine[]>([]); const [vals, setVals] = useState<Record<string, string>>({});
  const [suppliers, setSuppliers] = useState<ApiSupplier[]>([]); const [sid, setSid] = useState(slip.supplier_id ?? ''); const [movementDate, setMovementDate] = useState((slip.movement_date ?? slip.created_at).slice(0, 10));
  const [dateError, setDateError] = useState('');
  const [reason, setReason] = useState(''); const [err, setErr] = useState(''); const [busy, setBusy] = useState(false);
  const [overReceiptPrompt, setOverReceiptPrompt] = useState<{ details: OverReceiptDetails; errorMessage?: string } | null>(null);
  useEffect(() => {
    void getIntakeDispatchSlip(slip.id).then((r) => setLines(r.lines)).catch((e) => setErr(e instanceof Error ? e.message : t('slipEdit.loadFailed')));
    void listSuppliers({ status: 'active', pageSize: 500 }).then((r) => setSuppliers(r.data)).catch(() => undefined);
    void listWarehouses({ status: 'active' }).then(setWarehouses).catch(() => undefined);
    void listFabricItems({ status: 'active', pageSize: 2000 }).then((r) => setItems(r.data)).catch(() => undefined);
    void listFabricColors({ status: 'active', pageSize: 2000 }).then((r) => setColors(r.data)).catch(() => undefined);
  }, [slip.id]);
  const [warehouses, setWarehouses] = useState<ApiWarehouse[]>([]); const [items, setItems] = useState<ApiFabricItem[]>([]); const [colors, setColors] = useState<ApiFabricColor[]>([]);
  const [whId, setWhId] = useState(slip.warehouse_id ?? '');
  const [itemSel, setItemSel] = useState<Record<string, string>>({}); const [colorSel, setColorSel] = useState<Record<string, string>>({});
  const [removeIds, setRemoveIds] = useState<Set<string>>(new Set());
  const [newRolls, setNewRolls] = useState<SlipNewRoll[]>([]);
  const [addOpen, setAddOpen] = useState(false);
  const [printIds, setPrintIds] = useState<string[] | null>(null);
  const posted = Boolean(slip.purchase_invoice_id);
  const { user, has } = usePermissions();
  // بعد الترحيل: تاريخ وبيانات أتواب فقط، بصلاحية الاعتماد أو بإذن تعديل معتمد من المسؤول
  const canDirectPosted = has('inventory.rolls.approve');
  const [postedAllowed, setPostedAllowed] = useState(false);
  const extBatch = slip.slip_type === 'EXTERNAL' && !!slip.return_batch_id && !posted;
  const limited = (slip.slip_type === 'EXTERNAL' && !extBatch) || posted;
  const byW = (l: ApiIntakeDispatchSlipLine) => l.entry_basis === 'WEIGHT';
  const cur = (l: ApiIntakeDispatchSlipLine) => (byW(l) ? Number(l.weight_kg) : Number(l.length_m));
  const [attrs, setAttrs] = useState<Record<string, { w?: string; g?: string; lot?: string; kg?: string }>>({});
  const setAttr = (id: string, k: 'w' | 'g' | 'lot' | 'kg', v: string) => setAttrs((p) => ({ ...p, [id]: { ...p[id], [k]: v } }));
  const attrPayload = (l: ApiIntakeDispatchSlipLine) => {
    const a = attrs[l.id]; const o: { widthCm?: number; gsm?: number; lotNo?: string; actualWeightKg?: number } = {};
    if (a?.w !== undefined && a.w !== '' && Math.abs(Number(a.w) - Number(l.width_cm ?? NaN)) > 0.0004 ) o.widthCm = Number(a.w);
    if (a?.g !== undefined && a.g !== '' && Math.abs(Number(a.g) - Number(l.gsm ?? NaN)) > 0.0004) o.gsm = Number(a.g);
    if (!byW(l) && a?.kg !== undefined && Number(a.kg) > 0 && Math.abs(Number(a.kg) - Number(l.actual_weight_kg ?? 0)) > 0.0004) o.actualWeightKg = Number(a.kg);
    if (a?.lot !== undefined && a.lot.trim() !== '' && a.lot.trim() !== (l.lot_no ?? '')) o.lotNo = a.lot.trim();
    return o;
  };
  const lengthChanged = lines.filter((l) => vals[l.id] !== undefined && vals[l.id] !== '' && Math.abs(Number(vals[l.id]) - cur(l)) > 0.0004);
  const itemChanged = (l: ApiIntakeDispatchSlipLine) => itemSel[l.id] !== undefined && itemSel[l.id] !== '' && itemSel[l.id] !== (l.item_id ?? '');
  const colorChanged = (l: ApiIntakeDispatchSlipLine) => colorSel[l.id] !== undefined && colorSel[l.id] !== (l.color_id ?? '');
  const changedIds = new Set<string>([...lengthChanged.map((l) => l.id), ...lines.filter((l) => Object.keys(attrPayload(l)).length > 0 || itemChanged(l) || colorChanged(l)).map((l) => l.id)].filter((id) => !removeIds.has(id)));
  const changed = lines.filter((l) => changedIds.has(l.id));
  const supplierChanged = (sid || null) !== (slip.supplier_id ?? null);
  const dateChanged = movementDate !== (slip.movement_date ?? slip.created_at).slice(0, 10);
  const whChanged = !!whId && whId !== (slip.warehouse_id ?? '');
  const validNew = newRolls;
  const anyChange = changed.length > 0 || supplierChanged || dateChanged || whChanged || removeIds.size > 0 || validNew.length > 0;
  const save = async (excessConfirm?: OverReceiptConfirmation) => {
    if (dateError || (movementDate && movementDate > todayYmd())) {
      setErr(dateError || t('slipEdit.futureDate'));
      return;
    }
    setErr(''); setBusy(true);
    try {
      const res = await editIntakeDispatchSlip(slip.id, {
        ...(supplierChanged ? { supplierId: sid || null } : {}),
        ...(dateChanged ? { movementDate } : {}),
        ...(whChanged ? { warehouseId: whId } : {}),
        ...(removeIds.size ? { removeLineIds: [...removeIds] } : {}),
        ...(validNew.length ? { addRolls: validNew.map((n) => ({ itemId: n.itemId, colorId: n.colorId || null, variantId: n.variantId, ...(n.basis === 'WEIGHT' ? { weightKg: n.qty } : { lengthM: n.qty }), ...(n.widthCm ? { widthCm: n.widthCm } : {}), ...(n.gsm ? { gsm: n.gsm } : {}), ...(n.lotNo ? { lotNo: n.lotNo } : {}), ...(n.notes ? { notes: n.notes } : {}) })) } : {}),
        rolls: changed.map((l) => ({ lineId: l.id, ...attrPayload(l), ...(itemChanged(l) ? { itemId: itemSel[l.id] } : {}), ...(colorChanged(l) ? { colorId: colorSel[l.id] || null } : {}), ...(lengthChanged.includes(l) ? (byW(l) ? { weightKg: Number(vals[l.id]) } : { lengthM: Number(vals[l.id]) }) : {}) })),
        reason: reason.trim(),
        ...(excessConfirm ? { excess: excessConfirm } : {}),
      });
      setOverReceiptPrompt(null);
      const added = res.changes.map((c) => /^إضافة (\S+)$/.exec(c)?.[1]).filter((x): x is string => !!x);
      if (added.length) {
        // الأتواب المضافة تُطبع ستيكراتها بعد الحفظ مباشرة (يبقى النموذج مفتوحاً حتى الإغلاق)
        const fresh = await getIntakeDispatchSlip(slip.id).catch(() => null);
        const ids = (fresh?.lines ?? []).filter((l) => added.includes(l.barcode)).map((l) => l.fabric_roll_id);
        if (ids.length) { setPrintIds(ids); setNewRolls([]); return; }
      }
      onSaved();
    } catch (e) {
      const errObj = e as { message?: string; body?: { code?: string; overReceipt?: OverReceiptDetails } };
      const body = errObj.body;
      if ((body?.code === 'OVER_RECEIPT' || body?.code === 'OVER_RECEIPT_MISMATCH' || body?.code === 'FORBIDDEN') && body.overReceipt) {
        setOverReceiptPrompt({
          details: body.overReceipt,
          errorMessage: body.code === 'OVER_RECEIPT' ? undefined : errObj.message,
        });
      } else {
        setOverReceiptPrompt(null);
        setErr(e instanceof Error ? e.message : t('slipEdit.saveFailed'));
      }
    } finally { setBusy(false); }
  };
  const itemOptions = useMemo(() => items.map((i) => ({ id: i.id, label: `${i.name} ${i.internal_code}` })), [items]);
  const [openLine, setOpenLine] = useState('');
  const canSave = !busy && !dateError && reason.trim().length >= 3 && anyChange && (!posted || canDirectPosted || postedAllowed);
  const editable = !limited && !extBatch;
  const close = () => { if (printIds) onSaved(); else if (!anyChange || window.confirm(t('slipEdit.discard'))) onClose(); };
  const unitOf = (l: ApiIntakeDispatchSlipLine) => units[byW(l) ? 1 : 0];

  return (<>
    <SalesLineSheet
      testId="slip-edit"
      title={`${t('slipEdit.title')} ${slip.slip_no}`}
      onClose={close}
      onDone={() => (printIds ? onSaved() : void save())}
      doneLabel={printIds ? t('slipEdit.close') : busy ? t('slipEdit.saving') : t('slipEdit.save')}
      doneDisabled={!printIds && !canSave}
    >
      {printIds ? (
        <div className="space-y-3">
          <p role="status" className="font-bold text-emerald-700">{t('slipEdit.saved')}</p>
          <PrintRollsBar rollIds={printIds} title={t('slipEdit.addedRolls')} />
        </div>
      ) : (
        <div className="space-y-4">
          {posted && <EditRequestBar entityType="INTAKE_SLIP" entityId={slip.id} direct={canDirectPosted} onAllowed={setPostedAllowed} />}
          {limited && <p className="text-sm text-[#68657A]">{t('slipEdit.limited')}</p>}
          {editable && slip.slip_type !== 'ITEM_CREATION' && (
            <div>
              <span className={entryLabelClass}>{t('supplierLabel')}</span>
              <SmartPartySearch options={suppliers} selectedId={sid} onSelect={(id) => { if (id || slip.slip_type !== 'PURCHASE') setSid(id); }} placeholder={t('supplierSearchPlaceholder')} />
            </div>
          )}
          <div className="grid gap-3 sm:grid-cols-2">
            {editable && (
              <label className="block">
                <span className={entryLabelClass}>{t('warehouseLabel')}</span>
                <select className={entryFieldClass()} value={whId} onChange={(e) => setWhId(e.target.value)}>
                  {warehouses.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
                </select>
              </label>
            )}
            <label className="block">
              <span className={entryLabelClass}>{t('slipEdit.date')}</span>
              <DateInput
                className={entryFieldClass(Boolean(dateError))}
                value={movementDate}
                max={todayYmd()}
                onChange={(e) => setMovementDate(e.target.value)}
                onValidityChange={(info) => setDateError(info.reason === 'above_max' ? t('slipEdit.futureDate') : info.invalid ? t('slipEdit.badDate') : '')}
              />
              {dateError && <p className="mt-1 text-xs font-bold text-rose-700" role="alert" data-testid="slip-date-error">{dateError}</p>}
            </label>
          </div>

          <section>
            <h4 className="font-bold text-[#242333]">{t('slipEdit.rolls')} <span className="tabular-nums text-[#68657A]">{lines.length}</span></h4>
            <ul className="mt-1.5 divide-y divide-[#E5E3EB] rounded-xl border border-[#E5E3EB]">
              {lines.map((l) => {
                const open = openLine === l.id;
                const removed = removeIds.has(l.id);
                const edited = changedIds.has(l.id);
                return (
                  <li key={l.id} data-testid="slip-edit-line">
                    <button type="button" aria-expanded={open} onClick={() => setOpenLine(open ? '' : l.id)} className="flex min-h-12 w-full items-center gap-3 px-3.5 py-2 text-start hover:bg-[#F8F8FA]">
                      <span className={`min-w-0 flex-1 ${removed ? 'line-through opacity-50' : ''}`}>
                        <bdi dir="ltr" className="font-bold text-[#242333]">{l.barcode}</bdi>
                        <span className="block truncate text-xs text-[#68657A]"><bdi>{l.item_name}</bdi>{l.color_name_ar && <> · <bdi>{l.color_name_ar}</bdi></>}</span>
                      </span>
                      <span className={`whitespace-nowrap font-bold tabular-nums ${removed ? 'line-through opacity-50' : ''}`}><bdi dir="ltr">{fmtQty(lengthChanged.includes(l) ? Number(vals[l.id]) : cur(l))}</bdi> {unitOf(l)}</span>
                      {(removed || edited) && <span className={`text-xs font-bold ${removed ? 'text-rose-700' : 'text-[#54349A]'}`}>{t(removed ? 'slipEdit.removed' : 'slipEdit.edited')}</span>}
                      <ChevronDown className={`h-4 w-4 shrink-0 text-[#68657A] transition-transform ${open ? 'rotate-180' : ''}`} />
                    </button>
                    {open && (
                      <div className="grid grid-cols-2 gap-3 bg-[#F8F8FA] px-3.5 pb-3.5 pt-2">
                        {!limited && (
                          <label className="col-span-2 block">
                            <span className={entryLabelClass}>{t(byW(l) ? 'slipEdit.weight' : 'slipEdit.length')} ({unitOf(l)})</span>
                            <input type="number" inputMode="decimal" min="0" step="any" dir="ltr" disabled={removed} data-testid="slip-edit-qty" className={`${entryFieldClass()} text-end`} value={vals[l.id] ?? String(cur(l))} onChange={(e) => setVals({ ...vals, [l.id]: e.target.value })} />
                          </label>
                        )}
                        {editable && !byW(l) && (
                          <label className="col-span-2 block">
                            <span className={entryLabelClass}>{t('slipEdit.actualWeight')} ({units[1]})</span>
                            <input type="number" inputMode="decimal" min="0" step="any" dir="ltr" disabled={removed} data-testid="slip-edit-actual-weight" className={`${entryFieldClass()} text-end`} value={attrs[l.id]?.kg ?? (l.actual_weight_kg != null ? String(Number(l.actual_weight_kg)) : '')} onChange={(e) => setAttr(l.id, 'kg', e.target.value)} />
                          </label>
                        )}
                        {editable && (<>
                          <label className="block">
                            <span className={entryLabelClass}>{t('slipEdit.item')}</span>
                            <select className={entryFieldClass()} disabled={removed} value={itemSel[l.id] ?? l.item_id ?? ''} onChange={(e) => setItemSel({ ...itemSel, [l.id]: e.target.value })}>
                              {!items.some((i) => i.id === (l.item_id ?? '')) && <option value={l.item_id ?? ''}>{l.item_name}</option>}
                              {itemOptions.map((i) => <option key={i.id} value={i.id}>{i.label}</option>)}
                            </select>
                          </label>
                          <label className="block">
                            <span className={entryLabelClass}>{t('slipEdit.color')}</span>
                            <select className={entryFieldClass()} disabled={removed} value={colorSel[l.id] ?? l.color_id ?? ''} onChange={(e) => setColorSel({ ...colorSel, [l.id]: e.target.value })}>
                              <option value="">{t('slipEdit.noColor')}</option>
                              {l.color_id && !colors.some((c) => c.id === l.color_id) && <option value={l.color_id}>{l.color_name_ar}</option>}
                              {colors.map((c) => <option key={c.id} value={c.id}>{c.name_ar} {c.color_code}</option>)}
                            </select>
                          </label>
                        </>)}
                        <label className="block">
                          <span className={entryLabelClass}>{t('slipEdit.width')}</span>
                          <input type="number" inputMode="decimal" min="0" step="any" dir="ltr" disabled={removed} className={`${entryFieldClass()} text-end`} value={attrs[l.id]?.w ?? l.width_cm ?? ''} onChange={(e) => setAttr(l.id, 'w', e.target.value)} />
                        </label>
                        <label className="block">
                          <span className={entryLabelClass}>GSM</span>
                          <input type="number" inputMode="decimal" min="0" step="any" dir="ltr" disabled={removed} className={`${entryFieldClass()} text-end`} value={attrs[l.id]?.g ?? l.gsm ?? ''} onChange={(e) => setAttr(l.id, 'g', e.target.value)} />
                        </label>
                        <label className="block">
                          <span className={entryLabelClass}>{t('slipEdit.lot')}</span>
                          <input dir="ltr" disabled={removed} className={entryFieldClass()} value={attrs[l.id]?.lot ?? l.lot_no ?? ''} onChange={(e) => setAttr(l.id, 'lot', e.target.value)} />
                        </label>
                        {!limited && (
                          <button type="button" data-testid="slip-edit-remove" onClick={() => setRemoveIds((prev) => { const n = new Set(prev); if (!n.delete(l.id)) n.add(l.id); return n; })} className={`min-h-11 self-end rounded-[9px] border px-3 text-sm font-bold ${removed ? 'border-[#E5E3EB] bg-white text-[#54349A]' : 'border-rose-200 bg-white text-rose-700 hover:bg-rose-50'}`}>
                            {t(removed ? 'slipEdit.undoRemove' : 'slipEdit.remove')}
                          </button>
                        )}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          </section>

          {!limited && (addOpen || newRolls.length > 0
            ? <SlipAddRollsEntry stage={warehouses.find((w) => w.id === whId)?.fabric_stage === 'RAW' ? 'RAW' : 'FINISHED'} warehouseId={whId || null} rolls={newRolls} onChange={setNewRolls} />
            : <button type="button" data-testid="slip-edit-add" onClick={() => setAddOpen(true)} className={SECONDARY}><Plus className="h-4 w-4" /> {t('slipEdit.add')}</button>)}

          <label className="block">
            <span className={entryLabelClass}>{t('slipEdit.reason')}</span>
            <textarea data-testid="slip-edit-reason" className={entryFieldClass()} rows={2} value={reason} onChange={(e) => setReason(e.target.value)} />
          </label>
          {err && <p role="alert" className="text-sm font-bold text-rose-700">{err}</p>}
        </div>
      )}
    </SalesLineSheet>
    {overReceiptPrompt && (
      <OverReceiptConfirmModal
        details={overReceiptPrompt.details}
        userRole={user?.role}
        busy={busy}
        errorMessage={overReceiptPrompt.errorMessage}
        onConfirm={(confirmation) => void save(confirmation)}
        onCancel={() => setOverReceiptPrompt(null)}
      />
    )}
  </>);
};
