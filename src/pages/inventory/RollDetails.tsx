import { SmartPartySearch } from '../../components/SmartPartySearch';
import React, { useState, useEffect, useCallback } from 'react';
import { RollPrintHistory } from './StickerPrintLog';
import { fmtDate } from '../../lib/dateFormat';
import { useTranslation } from 'react-i18next';
import {
  ArrowRight, RefreshCw, Pencil, MoveRight, ToggleLeft, Printer,
  Save, X, Package,
} from 'lucide-react';
import { useNavigate, useParams } from 'react-router-dom';
import {
  getFabricRoll,
  updateFabricRoll,
  updateFabricRollStatus,
  completeMissingRollFields,
  moveFabricRoll,
  type FabricRollDto,
  type InventoryMovementDto,
  type RollStatus,
} from '../../lib/api/fabricRollsApi';
import { listWarehouses, listLocations, type ApiWarehouse, type ApiWarehouseLocation } from '../../lib/api/warehousesApi';
import { listSuppliers, type ApiSupplier } from '../../lib/api/suppliersApi';
import { displayImportedColorCode, displayImportedColorName, displayItemCode } from '../../lib/importDisplay';
import i18n from '../../i18n/config';
import { usePermissions } from '../../hooks/usePermissions';

// ─── Status helpers ───────────────────────────────────────────────────────────

const STATUS_LABELS: Record<RollStatus, string> = {
  get AVAILABLE() { return i18n.t('rollStatus.available', { ns: 'inventory' }); },
  get RESERVED() { return i18n.t('rollStatus.reserved', { ns: 'inventory' }); },
  get SOLD() { return i18n.t('rollStatus.sold', { ns: 'inventory' }); },
  get DAMAGED() { return i18n.t('rollStatus.damaged', { ns: 'inventory' }); },
  get TRANSFERRED() { return i18n.t('rollStatus.transferred', { ns: 'inventory' }); },
  get INACTIVE() { return i18n.t('rollStatus.inactive', { ns: 'inventory' }); },
  get AT_EXTERNAL_JOB() { return i18n.t('rollStatus.atExternalJob', { ns: 'inventory' }); },
};
const STATUS_COLORS: Record<RollStatus, string> = {
  AVAILABLE:   'bg-emerald-100 text-emerald-800 border-emerald-200',
  RESERVED:    'bg-amber-100 text-amber-800 border-amber-200',
  SOLD:        'bg-slate-100 text-slate-600 border-slate-200',
  DAMAGED:     'bg-rose-100 text-rose-700 border-rose-200',
  TRANSFERRED: 'bg-blue-100 text-blue-700 border-blue-200',
  INACTIVE:    'bg-slate-100 text-slate-400 border-slate-200',
  AT_EXTERNAL_JOB: 'bg-violet-100 text-violet-700 border-violet-200',
};
const StatusBadge = ({ status }: { status: RollStatus }) => (
  <span className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-bold border ${STATUS_COLORS[status] ?? ''}`}>
    {STATUS_LABELS[status] ?? status}
  </span>
);

const getMovementTypeLabels = (): Record<string, string> => ({
  OPENING:              i18n.t('movementTypes.opening', { ns: 'rollDetails' }),
  PURCHASE_RECEIPT:     i18n.t('movementTypes.purchaseReceipt', { ns: 'rollDetails' }),
  MANUAL_CREATE:        i18n.t('movementTypes.manualCreate', { ns: 'rollDetails' }),
  TRANSFER_OUT:         i18n.t('movementTypes.transferOut', { ns: 'rollDetails' }),
  TRANSFER_IN:          i18n.t('movementTypes.transferIn', { ns: 'rollDetails' }),
  RESERVE:              i18n.t('movementTypes.reserve', { ns: 'rollDetails' }),
  RELEASE_RESERVATION:  i18n.t('movementTypes.releaseReservation', { ns: 'rollDetails' }),
  SALE:                 i18n.t('movementTypes.sale', { ns: 'rollDetails' }),
  RETURN:               i18n.t('movementTypes.return', { ns: 'rollDetails' }),
  ADJUSTMENT:           i18n.t('movementTypes.adjustment', { ns: 'rollDetails' }),
  DAMAGE:               i18n.t('movementTypes.damage', { ns: 'rollDetails' }),
  STATUS_CHANGE:        i18n.t('movementTypes.statusChange', { ns: 'rollDetails' }),
});

// ─── Data row ─────────────────────────────────────────────────────────────────

const DataRow = ({ label, value }: { label: string; value?: React.ReactNode }) => (
  <div className="flex flex-col sm:flex-row sm:items-start gap-1 py-2.5 border-b border-slate-100 last:border-0">
    <span className="text-sm text-slate-500 sm:w-44 shrink-0 font-medium">{label}</span>
    <span className="text-sm text-slate-900 font-medium">{value ?? <span className="text-slate-300">—</span>}</span>
  </div>
);

// ─── Edit modal ────────────────────────────────────────────────────────────────

interface EditModalProps {
  roll: FabricRollDto;
  suppliers: ApiSupplier[];
  warehouses: ApiWarehouse[];
  onClose: () => void;
  onSaved: () => void;
}
const EditModal = ({ roll, suppliers, warehouses, onClose, onSaved }: EditModalProps) => {
  const { t } = useTranslation('rollDetails');
  const [locations, setLocations] = useState<ApiWarehouseLocation[]>([]);
  const [supplierId, setSupplierId] = useState(roll.supplier_id ?? '');
  const [locationId, setLocationId] = useState(roll.location_id ?? '');
  const [lengthM, setLengthM] = useState(roll.length_m);
  const [widthCm, setWidthCm] = useState(roll.width_cm ?? '');
  const [gsm, setGsm] = useState(roll.gsm ?? '');
  const [actualWeightKg, setActualWeightKg] = useState(roll.actual_weight_kg ?? '');
  const [unitCost, setUnitCost] = useState(roll.unit_cost ?? '');
  const [batchNo, setBatchNo] = useState(roll.batch_no ?? '');
  const [lotNo, setLotNo] = useState(roll.lot_no ?? '');
  const [containerNo, setContainerNo] = useState(roll.container_no ?? '');
  const [supplierRollRef, setSupplierRollRef] = useState(roll.supplier_roll_ref ?? '');
  const [notes, setNotes] = useState(roll.notes ?? '');
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');

  useEffect(() => {
    if (roll.warehouse_id) {
      listLocations(roll.warehouse_id).then(setLocations).catch(() => setLocations([]));
    }
  }, [roll.warehouse_id]);

  const handleSave = async () => {
    setSaving(true); setErr('');
    try {
      await updateFabricRoll(roll.id, {
        supplierId: supplierId || null,
        locationId: locationId || null,
        lengthM: parseFloat(lengthM) || undefined,
        widthCm: widthCm ? parseFloat(String(widthCm)) : null,
        gsm: gsm ? parseFloat(String(gsm)) : null,
        actualWeightKg: actualWeightKg ? parseFloat(String(actualWeightKg)) : null,
        unitCost: unitCost ? parseFloat(String(unitCost)) : null,
        batchNo: batchNo || null,
        ...((lotNo.trim() !== (roll.lot_no ?? '').trim()) ? { lotNo: lotNo.trim() || null } : {}),
        containerNo: containerNo || null,
        supplierRollRef: supplierRollRef || null,
        notes: notes || null,
      });
      onSaved();
    } catch (e: unknown) {
      setErr((e as { message?: string }).message ?? t('editModal.genericError'));
    } finally {
      setSaving(false);
    }
  };

  const inputCls = 'w-full rounded-xl border border-slate-300 bg-white px-3 py-2.5 text-sm shadow-sm focus:border-indigo-500 focus:outline-none focus:ring-4 focus:ring-indigo-500/10';
  const primaryInputCls = 'w-full rounded-xl border bg-white px-3 py-4 text-center font-mono text-3xl font-black shadow-sm focus:outline-none focus:ring-4';
  const displayValue = (value?: React.ReactNode) => value || <span className="text-slate-400">—</span>;

  return (
    <div className="fixed inset-0 bg-black/40 flex items-start justify-center z-50 p-4 overflow-y-auto" dir="rtl">
      <div className="bg-slate-50 rounded-2xl shadow-2xl w-full max-w-5xl my-6 overflow-hidden">
        <div className="p-6 border-b border-slate-200 bg-white flex items-start justify-between gap-4">
          <div className="flex items-start gap-3">
            <div className="mt-1 rounded-2xl bg-indigo-50 p-3 text-indigo-600">
              <Package className="w-6 h-6" />
            </div>
            <div>
          <h3 className="font-bold text-slate-900">{t('editModal.title')}</h3>
              <p className="mt-1 text-sm text-slate-500">{t('editModal.subtitle')}</p>
            </div>
          </div>
          <button onClick={onClose} className="p-2 rounded-xl text-slate-500 hover:bg-slate-100 hover:text-slate-800"><X className="w-5 h-5" /></button>
        </div>
        <div className="p-6 space-y-5 max-h-[72vh] overflow-y-auto">
          <div className="grid gap-3 rounded-2xl border border-indigo-100 bg-indigo-50/70 p-4 sm:grid-cols-2 lg:grid-cols-4">
            <div>
              <div className="text-xs font-bold text-indigo-500">{t('editModal.barcodeLabel')}</div>
              <div className="mt-1 font-mono text-sm font-black text-slate-900" dir="ltr">{roll.barcode}</div>
            </div>
            <div>
              <div className="text-xs font-bold text-indigo-500">{t('editModal.materialLabel')}</div>
              <div className="mt-1 text-sm font-black text-slate-900">{displayValue(roll.item_name)}</div>
            </div>
            <div>
              <div className="text-xs font-bold text-indigo-500">{t('editModal.materialCodeLabel')}</div>
              <div className="mt-1 font-mono text-sm font-black text-slate-900" dir="ltr">{displayValue(roll.internal_code ?? roll.supplier_code_item)}</div>
            </div>
            <div>
              <div className="text-xs font-bold text-indigo-500">{t('editModal.colorLabel')}</div>
              <div className="mt-1 text-sm font-black text-slate-900">{displayValue(roll.color_name_ar ?? roll.color_code)}</div>
            </div>
          </div>

          <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
            <h4 className="mb-4 text-base font-black text-slate-900">{t('editModal.basicMeasurementsTitle')}</h4>
            <div className="grid gap-4 md:grid-cols-4">
          <div className="space-y-1">
            <label className="text-sm font-bold text-slate-700">{t('editModal.supplierLabel')}</label>
            <SmartPartySearch options={suppliers} selectedId={supplierId} onSelect={(id: string) => { setSupplierId(id); }} placeholder={t('editModal.noneOption')} className="min-w-[180px]" />
          </div>
          <div className="space-y-1">
            <label className="text-sm font-bold text-slate-700">{t('editModal.locationLabel')}</label>
            <select value={locationId} onChange={e => setLocationId(e.target.value)} className={inputCls}>
              <option value="">{t('editModal.noneOption')}</option>
              {locations.map(l => <option key={l.id} value={l.id}>{l.name}</option>)}
            </select>
          </div>
          <div className="space-y-1">
            <label className="text-sm font-bold text-slate-700">{t('editModal.lengthLabel')}</label>
            <input type="number" value={lengthM} onChange={e => setLengthM(e.target.value)} step="0.001" className={`${primaryInputCls} border-indigo-300 text-indigo-700 focus:border-indigo-500 focus:ring-indigo-500/10`} dir="ltr" autoFocus />
          </div>
          <div className="space-y-1">
            <label className="text-sm font-bold text-slate-700">{t('editModal.widthLabel')}</label>
            <input type="number" value={widthCm} onChange={e => setWidthCm(e.target.value)} step="0.1" className={inputCls} dir="ltr" />
          </div>
          <div className="space-y-1">
            <label className="text-sm font-bold text-slate-700">{t('editModal.gsmLabel')}</label>
            <input type="number" value={gsm} onChange={e => setGsm(e.target.value)} className={inputCls} dir="ltr" />
          </div>
          <div className="space-y-1">
            <label className="text-sm font-bold text-slate-700">{t('editModal.actualWeightLabel')}</label>
            <input type="number" value={actualWeightKg} onChange={e => setActualWeightKg(e.target.value)} step="0.001" className={`${primaryInputCls} border-emerald-300 text-emerald-700 focus:border-emerald-500 focus:ring-emerald-500/10`} dir="ltr" />
          </div>
          <div className="space-y-1">
            <label className="text-sm font-bold text-slate-700">{t('editModal.unitCostLabel')}</label>
            <input type="number" value={unitCost} onChange={e => setUnitCost(e.target.value)} step="0.0001" className={inputCls} dir="ltr" />
          </div>
          <label className="block text-sm font-bold text-slate-700">{t('editModal.lotNoLabel')}<input value={lotNo} maxLength={120} onChange={(e) => setLotNo(e.target.value)} className={`mt-1 ${inputCls}`} /></label>
          <div className="space-y-1">
            <label className="text-sm font-bold text-slate-700">{t('editModal.batchNoLabel')}</label>
            <input type="text" value={batchNo} onChange={e => setBatchNo(e.target.value)} className={inputCls} />
          </div>
          <div className="space-y-1">
            <label className="text-sm font-bold text-slate-700">{t('editModal.containerNoLabel')}</label>
            <input type="text" value={containerNo} onChange={e => setContainerNo(e.target.value)} className={inputCls} />
          </div>
          <div className="space-y-1">
            <label className="text-sm font-bold text-slate-700">{t('editModal.supplierRollRefLabel')}</label>
            <input type="text" value={supplierRollRef} onChange={e => setSupplierRollRef(e.target.value)} className={inputCls} dir="ltr" />
          </div>
          <div className="col-span-2 space-y-1">
            <label className="text-sm font-bold text-slate-700">{t('editModal.notesLabel')}</label>
            <textarea value={notes} onChange={e => setNotes(e.target.value)} rows={2} className={`${inputCls} resize-none`} />
          </div>
            </div>
          </div>
          {err && <p className="rounded-xl border border-rose-200 bg-rose-50 p-3 text-rose-700 text-sm font-bold">{err}</p>}
        </div>
        <div className="p-5 border-t border-slate-200 bg-white flex flex-col-reverse sm:flex-row justify-end gap-3">
          <button onClick={onClose} className="px-4 py-2 border border-slate-200 rounded-lg text-slate-700 hover:bg-slate-50 text-sm">{t('editModal.cancel')}</button>
          <button onClick={handleSave} disabled={saving} className="px-6 py-2.5 bg-indigo-600 text-white rounded-xl hover:bg-indigo-700 font-black text-sm disabled:opacity-50 flex items-center justify-center gap-2 shadow-sm">
            <Save className="w-4 h-4" />
            {saving ? t('editModal.saving') : t('editModal.save')}
          </button>
        </div>
      </div>
    </div>
  );
};

// ─── Move modal ───────────────────────────────────────────────────────────────

interface MoveModalProps {
  roll: FabricRollDto;
  warehouses: ApiWarehouse[];
  onClose: () => void;
  onSaved: () => void;
}
const MoveModal = ({ roll, warehouses, onClose, onSaved }: MoveModalProps) => {
  const { t } = useTranslation('rollDetails');
  const [toWarehouseId, setToWarehouseId] = useState(roll.warehouse_id);
  const [toLocationId, setToLocationId] = useState('');
  const [locations, setLocations] = useState<ApiWarehouseLocation[]>([]);
  const [moveNotes, setMoveNotes] = useState('');
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');

  useEffect(() => {
    if (toWarehouseId) listLocations(toWarehouseId).then(setLocations).catch(() => setLocations([]));
    setToLocationId('');
  }, [toWarehouseId]);

  const handleMove = async () => {
    setSaving(true); setErr('');
    try {
      await moveFabricRoll(roll.id, { toWarehouseId, toLocationId: toLocationId || null, notes: moveNotes || undefined });
      onSaved();
    } catch (e: unknown) {
      setErr((e as { message?: string }).message ?? t('editModal.genericError'));
    } finally {
      setSaving(false);
    }
  };

  const inputCls = 'w-full p-2.5 border border-slate-300 rounded-lg focus:ring-2 focus:ring-indigo-500 text-sm';

  return (
    <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4" dir="rtl">
      <div className="bg-white rounded-xl shadow-xl w-full max-w-md">
        <div className="p-5 border-b border-slate-200 flex items-center justify-between">
          <h3 className="font-bold text-slate-900">{t('moveModal.title')}</h3>
          <button onClick={onClose} className="p-1 rounded hover:bg-slate-100"><X className="w-5 h-5" /></button>
        </div>
        <div className="p-5 space-y-4">
          <div className="bg-slate-50 rounded-lg p-3 text-sm text-slate-600">
            {t('moveModal.fromLabel')} <strong>{roll.warehouse_name}</strong> {roll.location_name ? `← ${roll.location_name}` : ''}
          </div>
          <div className="space-y-1">
            <label className="text-sm font-bold text-slate-700">{t('moveModal.targetWarehouseLabel')}</label>
            <select value={toWarehouseId} onChange={e => setToWarehouseId(e.target.value)} className={inputCls}>
              {warehouses.map(w => <option key={w.id} value={w.id}>{w.name}</option>)}
            </select>
          </div>
          <div className="space-y-1">
            <label className="text-sm font-bold text-slate-700">{t('moveModal.targetLocationLabel')}</label>
            <select value={toLocationId} onChange={e => setToLocationId(e.target.value)} className={inputCls}>
              <option value="">{t('moveModal.noLocationOption')}</option>
              {locations.map(l => <option key={l.id} value={l.id}>{l.name}</option>)}
            </select>
          </div>
          <div className="space-y-1">
            <label className="text-sm font-bold text-slate-700">{t('moveModal.notesLabel')}</label>
            <textarea value={moveNotes} onChange={e => setMoveNotes(e.target.value)} rows={2} className={`${inputCls} resize-none`} />
          </div>
          {err && <p className="text-rose-600 text-sm font-bold">{err}</p>}
        </div>
        <div className="p-5 border-t border-slate-200 flex justify-end gap-3">
          <button onClick={onClose} className="px-4 py-2 border border-slate-200 rounded-lg text-slate-700 hover:bg-slate-50 text-sm">{t('moveModal.cancel')}</button>
          <button onClick={handleMove} disabled={saving} className="px-5 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 font-bold text-sm disabled:opacity-50 flex items-center gap-2">
            <MoveRight className="w-4 h-4" />
            {saving ? t('moveModal.moving') : t('moveModal.moveButton')}
          </button>
        </div>
      </div>
    </div>
  );
};

// ─── Status modal ─────────────────────────────────────────────────────────────

interface StatusModalProps {
  roll: FabricRollDto;
  onClose: () => void;
  onSaved: () => void;
}
const NetWeightModal = ({ roll, onClose, onSaved }: { roll: FabricRollDto; onClose: () => void; onSaved: () => void }) => {
  const { t } = useTranslation('rollDetails');
  const [w, setW] = useState('');
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');
  const save = async () => {
    const n = parseFloat(w);
    if (!(n > 0)) { setErr(t('netWeight.invalid')); return; }
    setSaving(true); setErr('');
    try { await completeMissingRollFields(roll.id, { weightKg: n }); onSaved(); }
    catch (e: unknown) { setErr((e as { message?: string }).message ?? t('editModal.genericError')); }
    finally { setSaving(false); }
  };
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4" onClick={onClose}>
      <div className="w-full max-w-sm rounded-2xl bg-white p-5 shadow-xl space-y-3" onClick={e => e.stopPropagation()}>
        <h3 className="font-bold text-slate-800">{t('netWeight.title')}</h3>
        <p className="text-xs text-slate-500">{t('netWeight.hint')}</p>
        <input autoFocus type="number" step="0.001" min="0" value={w} onChange={e => setW(e.target.value)} dir="ltr" data-testid="net-weight-input"
          className="w-full rounded-xl border border-emerald-300 px-3 py-3 text-center font-mono text-2xl font-black focus:outline-none" />
        {err && <p className="text-sm text-red-600">{err}</p>}
        <div className="flex gap-2 justify-end">
          <button onClick={onClose} className="px-3 py-2 rounded-lg border border-slate-200 text-sm">{t('netWeight.cancel')}</button>
          <button onClick={save} disabled={saving} data-testid="net-weight-save" className="px-4 py-2 rounded-lg bg-emerald-600 text-white text-sm font-bold disabled:opacity-50">{t('netWeight.save')}</button>
        </div>
      </div>
    </div>
  );
};

const StatusModal = ({ roll, onClose, onSaved }: StatusModalProps) => {
  const { t } = useTranslation('rollDetails');
  const [status, setStatus] = useState<RollStatus>(roll.status);
  const [notes, setNotes] = useState('');
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');
  const ALL_STATUSES: RollStatus[] = ['AVAILABLE','RESERVED','SOLD','DAMAGED','TRANSFERRED','INACTIVE'];

  const handleSave = async () => {
    setSaving(true); setErr('');
    try {
      await updateFabricRollStatus(roll.id, status, notes);
      onSaved();
    } catch (e: unknown) {
      setErr((e as { message?: string }).message ?? t('editModal.genericError'));
    } finally {
      setSaving(false);
    }
  };

  const inputCls = 'w-full p-2.5 border border-slate-300 rounded-lg focus:ring-2 focus:ring-indigo-500 text-sm';

  return (
    <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4" dir="rtl">
      <div className="bg-white rounded-xl shadow-xl w-full max-w-md">
        <div className="p-5 border-b border-slate-200">
          <h3 className="font-bold text-slate-900">{t('statusModal.title')}</h3>
        </div>
        <div className="p-5 space-y-4">
          <div className="space-y-1">
            <label className="text-sm font-bold text-slate-700">{t('statusModal.newStatusLabel')}</label>
            <select value={status} onChange={e => setStatus(e.target.value as RollStatus)} className={inputCls}>
              {ALL_STATUSES.map(s => <option key={s} value={s}>{STATUS_LABELS[s]}</option>)}
            </select>
          </div>
          <div className="space-y-1">
            <label className="text-sm font-bold text-slate-700">{t('statusModal.notesLabel')}</label>
            <textarea value={notes} onChange={e => setNotes(e.target.value)} rows={2} className={`${inputCls} resize-none`} />
          </div>
          {err && <p className="text-rose-600 text-sm font-bold">{err}</p>}
        </div>
        <div className="p-5 border-t border-slate-200 flex justify-end gap-3">
          <button onClick={onClose} className="px-4 py-2 border border-slate-200 rounded-lg text-slate-700 hover:bg-slate-50 text-sm">{t('statusModal.cancel')}</button>
          <button onClick={handleSave} disabled={saving} className="px-5 py-2 bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 font-bold text-sm disabled:opacity-50">
            {saving ? t('statusModal.saving') : t('statusModal.save')}
          </button>
        </div>
      </div>
    </div>
  );
};

// ─── Main RollDetails page ────────────────────────────────────────────────────

export const RollDetails = () => {
  const { t } = useTranslation('rollDetails');
  const { user, has } = usePermissions();
  const isViewer = user?.role === 'viewer';
  const canEditRolls = Boolean(user) && !isViewer && (user?.role === 'admin' || user?.permMode !== 'CUSTOM' || has('inventory.rolls.edit'));
  const canSeeCost = Boolean(user) && !isViewer && (
    user?.role === 'admin'
    || (user?.permMode !== 'CUSTOM' && (user?.role === 'accountant' || user?.role === 'manager'))
    || has('accounting.journal.view')
    || has('treasury.cashboxes.view')
    || has('purchases.invoices.price')
    || has('purchases.invoices.approve')
    || has('inventory.cost.view')
  );
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();

  const [roll, setRoll] = useState<(FabricRollDto & { movements: InventoryMovementDto[] }) | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [warehouses, setWarehouses] = useState<ApiWarehouse[]>([]);
  const [suppliers, setSuppliers] = useState<ApiSupplier[]>([]);
  const [showEdit, setShowEdit] = useState(false);
  const [showNetWeight, setShowNetWeight] = useState(false);
  const [showMove, setShowMove] = useState(false);
  const [showStatus, setShowStatus] = useState(false);
  const [rollTab, setRollTab] = useState<'movements' | 'print'>('movements');

  const loadRoll = useCallback(async () => {
    if (!id) return;
    setLoading(true); setError('');
    try {
      const data = await getFabricRoll(id);
      setRoll(data);
    } catch {
      setError(t('page.loadFailed'));
    } finally {
      setLoading(false);
    }
  }, [id, t]);

  useEffect(() => {
    loadRoll();
    Promise.all([
      listWarehouses(),
      listSuppliers({ pageSize: 200 }),
    ]).then(([whs, sRes]) => {
      setWarehouses(whs);
      setSuppliers(sRes.data);
    }).catch(() => {});
  }, [loadRoll]);

  const handleSaved = () => {
    setShowEdit(false); setShowMove(false); setShowStatus(false);
    loadRoll();
  };

  const dateLocale = i18n.language === 'ar' ? 'ar-u-ca-gregory-nu-latn' : 'tr-TR';

  if (loading) {
    return (
      <div className="flex items-center justify-center h-64" dir="rtl">
        <div className="text-center text-slate-400">
          <RefreshCw className="w-8 h-8 animate-spin mx-auto mb-2" />
          <p>{t('page.loading')}</p>
        </div>
      </div>
    );
  }

  if (error || !roll) {
    return (
      <div className="max-w-xl mx-auto py-12 text-center" dir="rtl">
        <Package className="w-12 h-12 text-slate-300 mx-auto mb-3" />
        <p className="text-slate-600 font-bold mb-4">{error || t('page.rollNotFound')}</p>
        <button onClick={() => navigate('/inventory')} className="text-indigo-600 hover:underline text-sm">
          {t('page.backToInventory')}
        </button>
      </div>
    );
  }

  const movementTypeLabels = getMovementTypeLabels();

  return (
    <div className="max-w-5xl mx-auto space-y-6" dir="rtl">
      {/* Header */}
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div className="flex items-center gap-4">
          <button onClick={() => navigate('/inventory')} className="p-2 bg-white border border-slate-200 rounded-lg text-slate-600 hover:bg-slate-50 transition">
            <ArrowRight className="w-5 h-5" />
          </button>
          <div>
            <h2 className="text-2xl font-bold text-slate-900">{t('page.title')}</h2>
            <p className="font-mono text-slate-500 mt-0.5">{roll.barcode}</p>
          </div>
        </div>
        <div className="flex gap-2 flex-wrap">
          {canEditRolls && (
            <button onClick={() => setShowEdit(true)} className="flex items-center gap-2 px-3 py-2 bg-white border border-slate-200 rounded-lg text-slate-700 hover:bg-slate-50 transition text-sm font-medium">
              <Pencil className="w-4 h-4" /> {t('page.editButton')}
            </button>
          )}
          {canEditRolls && roll.entry_basis !== 'WEIGHT' && !(parseFloat(String(roll.actual_weight_kg ?? '')) > 0) && roll.status !== 'SOLD' && roll.status !== 'INACTIVE' && (
            <button onClick={() => setShowNetWeight(true)} data-testid="net-weight-open" className="flex items-center gap-2 px-3 py-2 bg-emerald-50 border border-emerald-200 rounded-lg text-emerald-700 hover:bg-emerald-100 transition text-sm font-medium">
              <Save className="w-4 h-4" /> {t('netWeight.button')}
            </button>
          )}
          {canEditRolls && (
            <button onClick={() => setShowMove(true)} className="flex items-center gap-2 px-3 py-2 bg-blue-50 border border-blue-200 rounded-lg text-blue-700 hover:bg-blue-100 transition text-sm font-medium">
              <MoveRight className="w-4 h-4" /> {t('page.moveButton')}
            </button>
          )}
          {canEditRolls && (
            <button onClick={() => setShowStatus(true)} className="flex items-center gap-2 px-3 py-2 bg-amber-50 border border-amber-200 rounded-lg text-amber-700 hover:bg-amber-100 transition text-sm font-medium">
              <ToggleLeft className="w-4 h-4" /> {t('page.changeStatusButton')}
            </button>
          )}
          <button
            onClick={() => navigate(`/inventory/labels?rollId=${roll.id}`)}
            className="flex items-center gap-2 px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-slate-600 hover:bg-slate-100 transition text-sm font-medium"
          >
            <Printer className="w-4 h-4" /> {t('page.printLabelButton')}
          </button>
          {canEditRolls && (
            <button onClick={() => navigate(`/inventory/roll-unit?barcode=${encodeURIComponent(roll.barcode)}`)} className="flex items-center gap-2 px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-slate-600 hover:bg-slate-100 transition text-sm font-medium">تغيير وحدة التوب (متر/كيلو)</button>
          )}
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Roll Info */}
        <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-5">
          <h3 className="font-bold text-slate-800 mb-3 pb-2 border-b border-slate-100">{t('page.rollInfoTitle')}</h3>
          <DataRow label={t('page.barcodeLabel')} value={<span className="font-mono bg-slate-100 px-2 py-0.5 rounded">{roll.barcode}</span>} />
          <DataRow label={t('page.rollNoLabel')} value={roll.roll_no} />
          <DataRow label={t('page.statusLabel')} value={<StatusBadge status={roll.status} />} />
          <DataRow label={t('page.materialLabel')} value={roll.item_name} />
          <DataRow label={t('page.internalCodeLabel')} value={<span className="font-mono">{displayItemCode(roll.internal_code, roll.supplier_code_item)}</span>} />
          <DataRow label={t('page.colorLabel')} value={
            <div className="flex items-center gap-2">
              {roll.hex_color && roll.color_name_ar && (
                <span className="w-4 h-4 rounded-full border border-slate-200" style={{ backgroundColor: roll.hex_color }} />
              )}
              <span>{displayImportedColorName(roll.color_name_ar ?? roll.color_name_tr)}</span>
              {roll.color_code && roll.color_code.trim() !== '0' && (
                <span className="font-mono text-slate-500">({displayImportedColorCode(roll.color_code)})</span>
              )}
            </div>
          } />
          <DataRow label={t('page.colorCodeLabel')} value={
            <span className="font-mono">{displayImportedColorCode(roll.color_code)}</span>
          } />
          <DataRow label={t('page.variantLabel')} value={roll.variant_code} />
          <DataRow label={t('page.supplierLabel')} value={roll.supplier_name} />
        </div>

        {/* Dimensions & Location */}
        <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-5">
          <h3 className="font-bold text-slate-800 mb-3 pb-2 border-b border-slate-100">{t('page.dimensionsLocationTitle')}</h3>
          <DataRow
            label={t('page.lengthLabel')}
            value={roll.entry_basis === 'WEIGHT' ? '—' : `${parseFloat(roll.length_m).toFixed(3)} ${t('page.meterAbbrev')}`}
          />
          <DataRow label={t('page.widthLabel')} value={roll.width_cm ? `${parseFloat(roll.width_cm).toFixed(1)} ${t('page.cmAbbrev')}` : undefined} />
          <DataRow label={t('page.gsmLabel')} value={roll.gsm ? parseFloat(roll.gsm).toFixed(0) : undefined} />
          <DataRow label={t('page.calculatedWeightLabel')} value={roll.calculated_weight_kg ? `${parseFloat(roll.calculated_weight_kg).toFixed(3)} ${t('page.kgAbbrev')}` : undefined} />
          <DataRow label={t('page.actualWeightLabel')} value={roll.actual_weight_kg ? `${parseFloat(roll.actual_weight_kg).toFixed(3)} ${t('page.kgAbbrev')}` : undefined} />
          <DataRow label={t('page.warehouseLabel')} value={roll.warehouse_name} />
          <DataRow label={t('page.locationLabel')} value={roll.location_name} />
          {canSeeCost && (
            <DataRow label={t('page.unitCostLabel')} value={roll.unit_cost ? `${parseFloat(roll.unit_cost).toFixed(4)} ${roll.currency_code ?? ''}` : undefined} />
          )}
        </div>

        {/* References */}
        <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-5">
          <h3 className="font-bold text-slate-800 mb-3 pb-2 border-b border-slate-100">{t('page.purchaseRefsTitle')}</h3>
          <DataRow label={t('page.lotNoLabel', { defaultValue: 'اللوط' })} value={roll.lot_no} />
          <DataRow label={t('page.batchNoLabel')} value={roll.batch_no} />
          <DataRow label={t('page.containerNoLabel')} value={roll.container_no} />
          <DataRow label={t('page.purchaseInvoiceLabel')} value={roll.purchase_invoice_no} />
          <DataRow label={t('page.supplierRollRefLabel')} value={<span className="font-mono">{roll.supplier_roll_ref}</span>} />
          <DataRow label={t('page.notesLabel')} value={roll.notes} />
          <DataRow label={t('page.addedDateLabel')} value={fmtDate(new Date(roll.created_at))} />
          <DataRow label={t('page.lastUpdatedLabel')} value={fmtDate(new Date(roll.updated_at))} />
        </div>
      </div>

      <div className="flex gap-1" role="tablist">
        <button type="button" role="tab" onClick={() => setRollTab('movements')} className={`rounded-t-lg px-4 py-1.5 text-sm font-bold ${rollTab === 'movements' ? 'bg-white border border-b-0 border-slate-200 text-slate-900' : 'text-slate-500'}`}>الحركات</button>
        <button type="button" role="tab" data-testid="tab-print-log" onClick={() => setRollTab('print')} className={`rounded-t-lg px-4 py-1.5 text-sm font-bold ${rollTab === 'print' ? 'bg-white border border-b-0 border-slate-200 text-slate-900' : 'text-slate-500'}`}>سجل الطباعة</button>
      </div>
      {rollTab === 'print' && <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden"><RollPrintHistory rollId={roll.id} /></div>}
      {/* Movement history */}
      {rollTab === 'movements' && <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
        <div className="p-5 border-b border-slate-200">
          <h3 className="font-bold text-slate-800">{t('page.movementHistoryTitle')}</h3>
          <p className="text-sm text-slate-500 mt-0.5">{t('page.movementsCount', { count: roll.movements.length })}</p>
        </div>
        {roll.movements.length === 0 ? (
          <p className="text-center text-slate-400 py-8 text-sm">{t('page.noMovements')}</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="bg-slate-50 border-b border-slate-200">
                  <th className="text-right py-3 px-4 font-bold text-slate-600 whitespace-nowrap">{t('page.colDate')}</th>
                  <th className="text-right py-3 px-4 font-bold text-slate-600">{t('page.colMovementType')}</th>
                  <th className="text-right py-3 px-4 font-bold text-slate-600">{t('page.colFrom')}</th>
                  <th className="text-right py-3 px-4 font-bold text-slate-600">{t('page.colTo')}</th>
                  <th className="text-right py-3 px-4 font-bold text-slate-600">{t('page.colOldStatus')}</th>
                  <th className="text-right py-3 px-4 font-bold text-slate-600">{t('page.colNewStatus')}</th>
                  <th className="text-right py-3 px-4 font-bold text-slate-600">{t('page.colReference')}</th>
                  <th className="text-right py-3 px-4 font-bold text-slate-600">{t('page.colNotes')}</th>
                </tr>
              </thead>
              <tbody>
                {roll.movements.map(m => (
                  <tr key={m.id} className="border-b border-slate-100 hover:bg-slate-50/50 transition">
                    <td className="py-3 px-4 whitespace-nowrap text-xs text-slate-500">
                      {fmtDate(new Date(m.created_at))}
                    </td>
                    <td className="py-3 px-4">
                      <span className="bg-slate-100 text-slate-700 px-2 py-0.5 rounded text-xs font-medium">
                        {movementTypeLabels[m.movement_type] ?? m.movement_type}
                      </span>
                    </td>
                    <td className="py-3 px-4 text-slate-600 text-xs">
                      {m.from_warehouse_name ? `${m.from_warehouse_name}${m.from_location_name ? ` / ${m.from_location_name}` : ''}` : '—'}
                    </td>
                    <td className="py-3 px-4 text-slate-600 text-xs">
                      {m.to_warehouse_name ? `${m.to_warehouse_name}${m.to_location_name ? ` / ${m.to_location_name}` : ''}` : '—'}
                    </td>
                    <td className="py-3 px-4">
                      {m.old_status ? <StatusBadge status={m.old_status as RollStatus} /> : '—'}
                    </td>
                    <td className="py-3 px-4">
                      {m.new_status ? <StatusBadge status={m.new_status as RollStatus} /> : '—'}
                    </td>
                    <td className="py-3 px-4 text-xs text-slate-500 font-mono">{m.reference_no ?? '—'}</td>
                    <td className="py-3 px-4 text-xs text-slate-500">{m.notes ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>}

      {showEdit && <EditModal roll={roll} suppliers={suppliers} warehouses={warehouses} onClose={() => setShowEdit(false)} onSaved={handleSaved} />}
      {showNetWeight && <NetWeightModal roll={roll} onClose={() => setShowNetWeight(false)} onSaved={() => { setShowNetWeight(false); handleSaved(); }} />}
      {showMove && <MoveModal roll={roll} warehouses={warehouses} onClose={() => setShowMove(false)} onSaved={handleSaved} />}
      {showStatus && <StatusModal roll={roll} onClose={() => setShowStatus(false)} onSaved={handleSaved} />}
    </div>
  );
};
