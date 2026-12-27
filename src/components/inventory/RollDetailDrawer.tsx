import { useWorkspaceTabActive } from '../../lib/workspace/tabContext';
import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  AlertTriangle,
  ExternalLink,
  HelpCircle,
  History,
  Loader2,
  MoveRight,
  Pencil,
  PowerOff,
  Printer,
  Scale,
  Ruler,
  ToggleLeft,
  X,
  Lock,
} from 'lucide-react';
import { CopyBarcodeButton } from './CopyBarcodeButton';
import {
  getFabricRollMovements,
  type FabricRollDto,
  type InventoryMovementDto,
  type RollStatus,
} from '../../lib/api/fabricRollsApi';
import { resolveRollSaleUnit, type SaleUnit } from '../../lib/saleUnit';
import { rollColorSwatch } from '../../lib/colorDisplay';
import {
  displayImportedColorCode,
  displayImportedColorName,
  displayInventoryMaterialCode,
} from '../../lib/importDisplay';
import { isRollInDraftSalesInvoice } from '../../lib/inventory/rollAvailability';
import { fmtDateTime } from '../../lib/dateFormat';
import { StageBadge } from '../common/StageBadge';
import { rollMovementTypeLabelAr } from '../common/NumberExplainModal';

export interface RollDisplayStatusMeta {
  key: 'AVAILABLE' | 'RESERVED' | 'AT_EXTERNAL_JOB' | 'INSPECTION' | 'DAMAGED' | 'SOLD' | 'TRANSFERRED' | 'INACTIVE';
  label: string;
  className: string;
}

/**
 * تحديد ما إذا كان التوب متاحاً فعلياً للبيع في العرض الافتراضي:
 * - حالته AVAILABLE (يستبعد RESERVED، المصنعية، التالف، المباع، المنقول، المعطّل)
 * - ليس عليه حجز نشط في inventory_roll_reservations
 * - ليس معلّقاً بفحص الجودة (inspection_hold_ref)
 * - كمية البيع موجبة (> 0)
 */
export function isRollStrictlyAvailableForSale(roll: FabricRollDto): boolean {
  if (roll.status !== 'AVAILABLE') return false;
  if (roll.has_active_reservation) return false;
  if (roll.inspection_hold_ref && String(roll.inspection_hold_ref).trim() !== '') return false;
  const isWeight = roll.entry_basis === 'WEIGHT';
  const primaryVal = isWeight
    ? parseFloat(roll.actual_weight_kg ?? roll.calculated_weight_kg ?? roll.length_m ?? '0')
    : parseFloat(roll.length_m ?? '0');
  return Number.isFinite(primaryVal) && primaryVal > 1e-6;
}

export interface UnifiedReservedCount {
  /** إجمالي الأتواب المعروضة بشارة «محجوز» (غير المعلّقة بفحص الجودة). */
  total: number;
  /** أتواب بحالة fabric_rolls.status = 'RESERVED'. */
  byStatus: number;
  /** أتواب بحالة AVAILABLE لكن لها حجز نشط في inventory_roll_reservations. */
  byActiveReservationOnly: number;
}

/**
 * مصدر موحّد لعداد «محجوز» يطابق تماماً شارة الصف في الجدول وفلتر الحالة الدقيقة:
 * يستبعد الأتواب المعلّقة بفحص الجودة (تظهر كـ«فحص جودة»)، ويجمع:
 * - الأتواب بحالة RESERVED
 * - الأتواب ذات حجز نشط في inventory_roll_reservations حتى لو بقيت بحالة AVAILABLE.
 */
export function countReservedRollsUnified(rolls: FabricRollDto[]): UnifiedReservedCount {
  let byStatus = 0;
  let byActiveReservationOnly = 0;
  for (const r of rolls) {
    if (r.inspection_hold_ref && String(r.inspection_hold_ref).trim() !== '') continue;
    if (r.status === 'RESERVED') {
      byStatus += 1;
    } else if (r.has_active_reservation) {
      byActiveReservationOnly += 1;
    }
  }
  return { total: byStatus + byActiveReservationOnly, byStatus, byActiveReservationOnly };
}

export function getRollDisplayStatusMeta(
  roll: FabricRollDto,
  statusLabels: Record<RollStatus, string>,
): RollDisplayStatusMeta {
  if (roll.inspection_hold_ref && String(roll.inspection_hold_ref).trim() !== '') {
    return {
      key: 'INSPECTION',
      label: 'فحص جودة',
      className: 'bg-orange-50 text-orange-800 border-orange-200',
    };
  }
  if (roll.status === 'RESERVED' || roll.has_active_reservation) {
    return {
      key: 'RESERVED',
      label: statusLabels.RESERVED || 'محجوز',
      className: 'bg-violet-50 text-[#54349A] border-[#D9CEF0]',
    };
  }
  switch (roll.status) {
    case 'AVAILABLE':
      return {
        key: 'AVAILABLE',
        label: statusLabels.AVAILABLE || 'متاح',
        className: 'bg-emerald-50 text-emerald-700 border-emerald-200',
      };
    case 'AT_EXTERNAL_JOB':
      return {
        key: 'AT_EXTERNAL_JOB',
        label: statusLabels.AT_EXTERNAL_JOB || 'مصنعية',
        className: 'bg-sky-50 text-sky-800 border-sky-200',
      };
    case 'DAMAGED':
      return {
        key: 'DAMAGED',
        label: statusLabels.DAMAGED || 'تالف',
        className: 'bg-rose-50 text-rose-700 border-rose-200',
      };
    case 'SOLD':
      return {
        key: 'SOLD',
        label: statusLabels.SOLD || 'مباع',
        className: 'bg-slate-100 text-slate-700 border-slate-200',
      };
    case 'TRANSFERRED':
      return {
        key: 'TRANSFERRED',
        label: statusLabels.TRANSFERRED || 'منقول',
        className: 'bg-cyan-50 text-cyan-800 border-cyan-200',
      };
    default:
      return {
        key: 'INACTIVE',
        label: statusLabels.INACTIVE || 'غير نشط',
        className: 'bg-slate-100 text-slate-500 border-slate-200',
      };
  }
}

export interface RollLockedUnitInfo {
  unit: SaleUnit | null;
  unitLabel: string;
  unitShort: string;
  qty: number | null;
  qtyFormatted: string;
  actualWeightKg: number | null;
  calculatedWeightKg: number | null;
  displayWeightKg: number | null;
  weightIsEstimated: boolean;
  gsm: number | null;
  widthCm: number | null;
  warning: string | null;
  blocked: boolean;
}

/**
 * تثبيت وحدة البيع لكل خامة ودسان (إما متر أو كيلو) باستخدام `resolveRollSaleUnit`
 * مع إبقاء الوزن الفعلي وGSM مستقلين تماماً عن وحدة البيع.
 */
export function getRollLockedUnitInfo(roll: FabricRollDto): RollLockedUnitInfo {
  const res = resolveRollSaleUnit({
    itemUnit: roll.item_unit,
    entryBasis: roll.entry_basis,
    lengthM: roll.length_m,
    actualWeightKg: roll.actual_weight_kg,
    calculatedWeightKg: roll.calculated_weight_kg,
  });

  const toNum = (v: unknown): number | null => {
    if (v == null || String(v).trim() === '') return null;
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : null;
  };

  const actualWeightKg = toNum(roll.actual_weight_kg);
  const calculatedWeightKg = toNum(roll.calculated_weight_kg);
  const displayWeightKg = actualWeightKg ?? calculatedWeightKg;
  const weightIsEstimated = actualWeightKg === null && calculatedWeightKg !== null;
  const gsm = toNum(roll.gsm);
  const widthCm = toNum(roll.width_cm);

  const unitLabel = res.unit === 'kg' ? 'كيلو' : res.unit === 'meter' ? 'متر' : 'غير محددة';
  const unitShort = res.unit === 'kg' ? 'كغ' : res.unit === 'meter' ? 'م' : '—';

  return {
    unit: res.unit,
    unitLabel,
    unitShort,
    qty: res.quantity,
    qtyFormatted: res.quantity != null ? res.quantity.toFixed(2) : '—',
    actualWeightKg,
    calculatedWeightKg,
    displayWeightKg,
    weightIsEstimated,
    gsm,
    widthCm,
    warning: res.warning,
    blocked: res.blocked,
  };
}

function isRollMissingCostValue(roll: FabricRollDto): boolean {
  if (roll.unit_cost == null || String(roll.unit_cost).trim() === '') return true;
  const n = Number(roll.unit_cost);
  return !Number.isFinite(n) || n <= 0;
}

export interface RollDetailDrawerProps {
  roll: FabricRollDto | null;
  statusLabels: Record<RollStatus, string>;
  canSeeCost: boolean;
  canEdit: boolean;
  defaultCurrency?: string;
  onClose: () => void;
  onExplain: (roll: FabricRollDto) => void;
  onEdit: (roll: FabricRollDto) => void;
  onChangeStatus: (roll: FabricRollDto) => void;
  onMove: (roll: FabricRollDto) => void;
  onPrintLabel: (roll: FabricRollDto) => void;
  onDeactivate: (roll: FabricRollDto) => void;
}

export const RollDetailDrawer: React.FC<RollDetailDrawerProps> = ({
  roll,
  statusLabels,
  canSeeCost,
  canEdit,
  defaultCurrency = '',
  onClose,
  onExplain,
  onEdit,
  onChangeStatus,
  onMove,
  onPrintLabel,
  onDeactivate,
}) => {
  const [movements, setMovements] = useState<InventoryMovementDto[]>([]);
  const [loadingMoves, setLoadingMoves] = useState(false);
  const [movesErr, setMovesErr] = useState('');

  const tabActive = useWorkspaceTabActive();
  useEffect(() => {
    if (!roll) return undefined;
    if (!tabActive) return undefined;
    document.body.dataset.rollDrawerOpen = '1';
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      delete document.body.dataset.rollDrawerOpen;
      window.removeEventListener('keydown', onKey);
    };
  }, [roll, onClose, tabActive]);

  useEffect(() => {
    if (!roll) {
      setMovements([]);
      setMovesErr('');
      setLoadingMoves(false);
      return;
    }
    let cancelled = false;
    setLoadingMoves(true);
    setMovesErr('');
    setMovements([]);
    void getFabricRollMovements(roll.id)
      .then((rows) => { if (!cancelled) setMovements(rows); })
      .catch((e: unknown) => {
        if (!cancelled) setMovesErr((e as { message?: string }).message ?? 'تعذّر تحميل حركات التوب');
      })
      .finally(() => { if (!cancelled) setLoadingMoves(false); });
    return () => { cancelled = true; };
  }, [roll]);

  if (!roll) return null;

  const statusMeta = getRollDisplayStatusMeta(roll, statusLabels);
  const unitInfo = getRollLockedUnitInfo(roll);
  const swatch = rollColorSwatch(roll);
  const colorName = displayImportedColorName(roll.color_name_ar || roll.color_name_tr);
  const colorCode = displayImportedColorCode(roll.color_code);
  const itemCode = displayInventoryMaterialCode(roll);
  const inDraftSale = isRollInDraftSalesInvoice(roll);
  const missingCost = isRollMissingCostValue(roll);
  const unitCostNum = roll.unit_cost != null && String(roll.unit_cost).trim() !== '' ? Number(roll.unit_cost) : null;
  const currency = roll.currency_code || defaultCurrency;
  const estValue = canSeeCost && !missingCost && unitCostNum !== null && unitInfo.qty !== null
    ? unitInfo.qty * unitCostNum
    : null;

  return (
    <div
      className="fixed inset-0 z-[1200] flex justify-end bg-slate-950/35 backdrop-blur-[1px]"
      role="dialog"
      aria-modal="true"
      aria-label={`تفاصيل التوب ${roll.barcode}`}
      onClick={onClose}
      dir="rtl"
    >
      <aside
        data-testid="roll-detail-drawer"
        onClick={(e) => e.stopPropagation()}
        className="flex h-full w-full max-w-md flex-col border-r border-[#E5E3EB] bg-white shadow-2xl"
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-[#E5E3EB] bg-[#F8F8FA] px-4 py-3.5">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="font-mono text-base font-black text-[#242333]" dir="ltr">
                <bdi>{roll.barcode}</bdi>
              </span>
              <CopyBarcodeButton barcode={roll.barcode} className="-my-2 h-10 w-10" />
              <span className={`inline-flex items-center rounded-md border px-2 py-0.5 text-[11px] font-bold ${statusMeta.className}`}>
                {statusMeta.label}
              </span>
              <StageBadge stage={roll.item_fabric_stage} />
            </div>
            <p className="mt-1 truncate text-xs font-medium text-[#5A5670]">
              {roll.item_name ?? '—'}
              {itemCode ? ` · ${itemCode}` : ''}
            </p>
          </div>
          <button
            type="button"
            data-testid="roll-detail-drawer-close"
            onClick={onClose}
            aria-label="إغلاق"
            className="shrink-0 rounded-lg border border-[#E5E3EB] bg-white p-1.5 text-slate-500 transition hover:bg-slate-100 hover:text-[#242333]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 space-y-4 overflow-y-auto px-4 py-4">
          {/* Holds / Reservations / Draft sale banners */}
          {(roll.inspection_hold_ref || roll.reservation_no || inDraftSale) && (
            <div className="space-y-1.5">
              {roll.inspection_hold_ref && (
                <div className="flex items-center gap-2 rounded-lg border border-orange-200 bg-orange-50 px-3 py-2 text-xs font-bold text-orange-900">
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-orange-700" />
                  <span>معلّق بفحص الجودة · مرجع <bdi dir="ltr">{roll.inspection_hold_ref}</bdi></span>
                </div>
              )}
              {roll.reservation_no && (
                <div className="flex items-center gap-2 rounded-lg border border-[#D9CEF0] bg-[#F4F1FA] px-3 py-2 text-xs font-bold text-[#54349A]">
                  <Lock className="h-3.5 w-3.5 shrink-0" />
                  <span>
                    محجوز: <bdi dir="ltr">{roll.reservation_no}</bdi>
                    {roll.reservation_customer_name ? ` — ${roll.reservation_customer_name}` : ''}
                  </span>
                </div>
              )}
              {inDraftSale && (
                <div className="flex items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs font-bold text-amber-900">
                  <span>مرتبط بمسودة فاتورة بيع{roll.draft_sales_invoice_no ? ` (${roll.draft_sales_invoice_no})` : ''}</span>
                  {roll.draft_sales_invoice_id && (
                    <Link
                      to={`/invoices/sales/${roll.draft_sales_invoice_id}/edit`}
                      className="underline hover:text-amber-950"
                    >
                      فتح
                    </Link>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Locked Sale Unit & Independent Measurements */}
          <div className="rounded-xl border border-[#E5E3EB] bg-[#F8F8FA] p-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-xs font-bold text-[#5A5670]">
                {unitInfo.unit === 'kg' ? <Scale className="h-3.5 w-3.5 text-[#54349A]" /> : <Ruler className="h-3.5 w-3.5 text-[#54349A]" />}
                <span>وحدة البيع المثبتة للخامة</span>
              </div>
              <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-bold ${
                unitInfo.unit === 'kg'
                  ? 'bg-amber-100 text-amber-900'
                  : unitInfo.unit === 'meter'
                    ? 'bg-[#EDE9F7] text-[#54349A]'
                    : 'bg-rose-100 text-rose-800'
              }`}>
                {unitInfo.unitLabel}
              </span>
            </div>

            <div className="mt-2 flex items-baseline gap-1.5">
              <span className="text-2xl font-black text-[#242333] tabular-nums">
                <bdi dir="ltr">{unitInfo.qtyFormatted}</bdi>
              </span>
              <span className="text-sm font-bold text-[#5A5670]">{unitInfo.unitShort}</span>
            </div>

            {unitInfo.warning && (
              <p className="mt-1.5 flex items-start gap-1.5 text-[11px] font-bold text-amber-800">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>{unitInfo.warning}</span>
              </p>
            )}

            <div className="mt-3 grid grid-cols-3 gap-2 border-t border-[#E5E3EB] pt-2.5 text-center">
              <div className="rounded-lg bg-white px-2 py-1.5 border border-[#ECEAF2]">
                <p className="text-[10px] font-bold text-[#7A768F]">الوزن الفعلي</p>
                <p className="mt-0.5 text-xs font-black text-[#242333] tabular-nums">
                  {unitInfo.displayWeightKg !== null ? (
                    <>
                      <bdi dir="ltr">{unitInfo.displayWeightKg.toFixed(2)}</bdi> كغ
                    </>
                  ) : '—'}
                </p>
                {unitInfo.weightIsEstimated && (
                  <p className="text-[9px] font-bold text-amber-700">محسوب</p>
                )}
              </div>
              <div className="rounded-lg bg-white px-2 py-1.5 border border-[#ECEAF2]">
                <p className="text-[10px] font-bold text-[#7A768F]">GSM (مستقل)</p>
                <p className="mt-0.5 text-xs font-black text-[#242333] tabular-nums">
                  {unitInfo.gsm !== null ? <bdi dir="ltr">{unitInfo.gsm}</bdi> : '—'}
                </p>
              </div>
              <div className="rounded-lg bg-white px-2 py-1.5 border border-[#ECEAF2]">
                <p className="text-[10px] font-bold text-[#7A768F]">العرض</p>
                <p className="mt-0.5 text-xs font-black text-[#242333] tabular-nums">
                  {unitInfo.widthCm !== null ? (
                    <>
                      <bdi dir="ltr">{unitInfo.widthCm}</bdi> سم
                    </>
                  ) : '—'}
                </p>
              </div>
            </div>

            {roll.entry_basis === 'WEIGHT' && roll.original_weight_kg && (
              <p className="mt-2 text-[11px] text-[#5A5670] tabular-nums">
                الوزن الأصلي عند الإدخال: <bdi dir="ltr">{(parseFloat(roll.original_weight_kg) || 0).toFixed(2)}</bdi> كغ
              </p>
            )}
          </div>

          {/* Identity details */}
          <div className="rounded-xl border border-[#E5E3EB] bg-white divide-y divide-[#F0EEF5] text-xs">
            <div className="flex items-center justify-between gap-2 px-3 py-2">
              <span className="text-[#7A768F]">اللون</span>
              <span className="inline-flex items-center gap-1.5 font-bold text-[#242333]">
                {swatch && <span className="h-3 w-3 rounded-full border border-slate-300" style={{ backgroundColor: swatch }} />}
                <span>{colorName || '—'}</span>
                {colorCode && <span className="font-mono text-[11px] text-[#5A5670]" dir="ltr">({colorCode})</span>}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2 px-3 py-2">
              <span className="text-[#7A768F]">المستودع / الموقع</span>
              <span className="font-bold text-[#242333]">
                {roll.warehouse_name ?? '—'}
                {roll.location_name ? ` · ${roll.location_name}` : ''}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2 px-3 py-2">
              <span className="text-[#7A768F]">اللوط</span>
              <span className="font-mono font-bold text-[#242333]" dir="ltr">{roll.lot_no || '—'}</span>
            </div>
            {roll.batch_no && (
              <div className="flex items-center justify-between gap-2 px-3 py-2">
                <span className="text-[#7A768F]">الدفعة / الباتش</span>
                <span className="font-mono font-bold text-[#242333]" dir="ltr">{roll.batch_no}</span>
              </div>
            )}
            {roll.supplier_name && (
              <div className="flex items-center justify-between gap-2 px-3 py-2">
                <span className="text-[#7A768F]">المورد</span>
                <span className="font-bold text-[#242333]">{roll.supplier_name}</span>
              </div>
            )}
            {roll.notes && (
              <div className="px-3 py-2">
                <p className="text-[#7A768F]">ملاحظات</p>
                <p className="mt-0.5 text-[#242333]">{roll.notes}</p>
              </div>
            )}
          </div>

          {/* Cost Section — strictly gated by canSeeCost */}
          {canSeeCost && (
            <div className="rounded-xl border border-[#E5E3EB] bg-white p-3 text-xs" data-testid="drawer-cost-section">
              <div className="flex items-center justify-between gap-2">
                <span className="font-bold text-[#5A5670]">التكلفة التقديرية</span>
                {missingCost && (
                  <span className="inline-flex items-center gap-1 rounded border border-amber-300 bg-amber-50 px-1.5 py-0.5 text-[10px] font-bold text-amber-900">
                    <AlertTriangle className="h-3 w-3 text-amber-700" />
                    بلا تكلفة
                  </span>
                )}
              </div>
              <div className="mt-2 grid grid-cols-2 gap-2">
                <div className="rounded-lg bg-[#F8F8FA] px-2.5 py-2 border border-[#ECEAF2]">
                  <p className="text-[10px] text-[#7A768F]">تكلفة الوحدة ({unitInfo.unitLabel})</p>
                  <p className="mt-0.5 font-mono text-xs font-black text-[#242333] tabular-nums" dir="ltr">
                    {!missingCost && unitCostNum !== null ? `${unitCostNum.toFixed(4)} ${currency}`.trim() : '—'}
                  </p>
                </div>
                <div className="rounded-lg bg-[#F8F8FA] px-2.5 py-2 border border-[#ECEAF2]">
                  <p className="text-[10px] text-[#7A768F]">القيمة التقديرية</p>
                  <p className="mt-0.5 font-mono text-xs font-black text-[#54349A] tabular-nums" dir="ltr">
                    {estValue !== null ? `${estValue.toFixed(2)} ${currency}`.trim() : '—'}
                  </p>
                </div>
              </div>
            </div>
          )}

          {/* Quick Actions */}
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => onPrintLabel(roll)}
              className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-[#54349A] px-3 py-2 text-xs font-bold text-white transition hover:bg-[#442880]"
            >
              <Printer className="h-3.5 w-3.5" />
              طباعة الملصق
            </button>
            {canEdit ? (
              <button
                type="button"
                onClick={() => onMove(roll)}
                className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-[#E5E3EB] bg-white px-3 py-2 text-xs font-bold text-[#242333] transition hover:bg-[#F8F8FA]"
              >
                <MoveRight className="h-3.5 w-3.5" />
                نقل لمستودع
              </button>
            ) : (
              <button
                type="button"
                onClick={() => onExplain(roll)}
                className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-[#E5E3EB] bg-white px-3 py-2 text-xs font-bold text-[#242333] transition hover:bg-[#F8F8FA]"
              >
                <HelpCircle className="h-3.5 w-3.5" />
                تفسير الرقم
              </button>
            )}
            {canEdit && (
              <>
                <button
                  type="button"
                  onClick={() => onEdit(roll)}
                  className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-[#E5E3EB] bg-white px-3 py-2 text-xs font-bold text-[#242333] transition hover:bg-[#F8F8FA]"
                >
                  <Pencil className="h-3.5 w-3.5" />
                  تعديل
                </button>
                <button
                  type="button"
                  onClick={() => onChangeStatus(roll)}
                  className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-[#E5E3EB] bg-white px-3 py-2 text-xs font-bold text-[#242333] transition hover:bg-[#F8F8FA]"
                >
                  <ToggleLeft className="h-3.5 w-3.5" />
                  تغيير الحالة
                </button>
                <button
                  type="button"
                  onClick={() => onExplain(roll)}
                  className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-[#E5E3EB] bg-white px-3 py-2 text-xs font-bold text-[#242333] transition hover:bg-[#F8F8FA]"
                >
                  <HelpCircle className="h-3.5 w-3.5" />
                  تفسير الرقم
                </button>
                {roll.status !== 'INACTIVE' && (
                  <button
                    type="button"
                    onClick={() => onDeactivate(roll)}
                    className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs font-bold text-rose-700 transition hover:bg-rose-100"
                  >
                    <PowerOff className="h-3.5 w-3.5" />
                    تعطيل التوب
                  </button>
                )}
              </>
            )}
          </div>

          {/* Movements Timeline */}
          <div className="rounded-xl border border-[#E5E3EB] bg-white">
            <div className="flex items-center gap-1.5 border-b border-[#F0EEF5] px-3 py-2 text-xs font-bold text-[#242333]">
              <History className="h-3.5 w-3.5 text-[#54349A]" />
              <span>آخر حركات التوب</span>
            </div>
            <div className="max-h-60 overflow-y-auto px-3 py-2">
              {loadingMoves && (
                <div className="flex items-center justify-center gap-2 py-4 text-xs text-slate-400">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  جاري التحميل...
                </div>
              )}
              {!loadingMoves && movesErr && (
                <p className="py-3 text-center text-xs font-bold text-rose-600">{movesErr}</p>
              )}
              {!loadingMoves && !movesErr && movements.length === 0 && (
                <p className="py-4 text-center text-xs text-slate-400">لا توجد حركات مسجّلة</p>
              )}
              {!loadingMoves && !movesErr && movements.length > 0 && (
                <ul className="divide-y divide-[#F3F1F7]">
                  {movements.slice(0, 12).map((mv) => {
                    const ld = parseFloat(mv.length_delta_m || '0') || 0;
                    const wd = parseFloat(mv.weight_delta_kg || '0') || 0;
                    const showLen = roll.entry_basis !== 'WEIGHT' && Math.abs(ld) > 1e-6;
                    const showWt = Math.abs(wd) > 1e-6;
                    return (
                      <li key={mv.id} className="py-2 text-xs">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-bold text-[#242333]">{rollMovementTypeLabelAr(mv.movement_type)}</span>
                          <span className="inline-flex items-center gap-1.5 text-[11px] font-bold text-[#54349A] tabular-nums">
                            {showLen && (
                              <span><bdi dir="ltr">{ld > 0 ? '+' : ''}{ld.toFixed(2)}</bdi> م</span>
                            )}
                            {showLen && showWt && <span className="text-[#C8C3D9]">·</span>}
                            {showWt && (
                              <span><bdi dir="ltr">{wd > 0 ? '+' : ''}{wd.toFixed(2)}</bdi> كغ</span>
                            )}
                            {!showLen && !showWt && <span>—</span>}
                          </span>
                        </div>
                        <div className="mt-0.5 flex items-center justify-between gap-2 text-[11px] text-[#7A768F]">
                          <span className="font-mono" dir="ltr">{mv.reference_no || '—'}</span>
                          <span>{fmtDateTime(mv.created_at)}</span>
                        </div>
                        {mv.notes && <p className="mt-0.5 text-[11px] text-[#5A5670]">{mv.notes}</p>}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="border-t border-[#E5E3EB] bg-[#F8F8FA] px-4 py-2.5">
          <Link
            to={`/inventory/rolls/${roll.id}`}
            className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-[#E5E3EB] bg-white px-3 py-2 text-xs font-bold text-[#242333] transition hover:bg-slate-50"
          >
            <ExternalLink className="h-3.5 w-3.5" />
            فتح صفحة التوب الكاملة
          </Link>
        </div>
      </aside>
    </div>
  );
};
