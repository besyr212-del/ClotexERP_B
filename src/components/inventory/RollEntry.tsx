import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { PackageSearch, Plus } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { listFabricRolls, type FabricRollDto } from '../../lib/api/fabricRollsApi';
import { displayInventoryMaterialCode } from '../../lib/importDisplay';
import { fetchRollForScan, isCartelaBarcode, normalizeScannedPayload, parseRollIdentityQrPayload, playWarningBeep } from '../../lib/rollScan';
import { resolveRollSaleUnit } from '../../lib/saleUnit';
import type { ScanOutcome } from '../../lib/useScanQueue';
import { EntrySection, entryFieldClass, SalesLineSheet } from '../invoices/SalesEntryLayout';

/** أدوات الشاشات التي تجمع أتواباً موجودة بالمخزون (الحجز وإرسال المصنعية): قراءة المسح، الاختيار من المخزون، وتفصيل الألوان. */

export interface PickedRoll {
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
  /** فارغ لأتواب المستند المحفوظة قبل التعديل: الخادم لا يعيد فحص مستودعها. */
  warehouseId: string;
}

/** `sale`: وحدة بيع الخامة (الحجز). `entry`: الوحدة التي أُدخل بها التوب، وهي ما يحاسب عليه الخادم في المصنعية. */
export type QuantityBasis = 'sale' | 'entry';

/** حالات لها نص في `rollEntry`؛ غيرها يظهر «غير متاح». */
const STATUS_REASONS = ['SOLD', 'INACTIVE', 'DAMAGED', 'TRANSFERRED', 'AT_EXTERNAL_JOB', 'RESERVED'];

/** سبب عدم توفر توب حالته ليست «متاح» أو محجوز للفحص. `t` من نصوص `rollEntry`. */
export const unavailableReason = (roll: FabricRollDto, t: (key: string, options?: Record<string, unknown>) => string): string => {
  if (roll.quality_hold) return t('qualityHold');
  if (roll.reservation_no) return t('reservedBy', { no: roll.reservation_no });
  return STATUS_REASONS.includes(roll.status) ? t(`status_${roll.status}`) : t('unavailable');
};

let rollKey = 0;
export const nextRollKey = () => ++rollKey;
export const fmtQty = (n: number) => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const quantityOf = (r: FabricRollDto, basis: QuantityBasis): Pick<PickedRoll, 'unit' | 'quantity'> => {
  if (basis === 'entry') return { unit: r.entry_basis === 'WEIGHT' ? 'kg' : 'meter', quantity: Number(r.length_m) || 0 };
  const sale = resolveRollSaleUnit({
    itemUnit: r.item_unit, entryBasis: r.entry_basis, lengthM: r.length_m, actualWeightKg: r.actual_weight_kg, calculatedWeightKg: r.calculated_weight_kg,
  });
  return { unit: sale.unit ?? 'meter', quantity: sale.unit === 'kg' ? sale.quantity ?? 0 : Number(r.length_m) || 0 };
};

export const pickedFromStock = (r: FabricRollDto, basis: QuantityBasis = 'sale'): PickedRoll => ({
  key: nextRollKey(), id: r.id, barcode: r.barcode, name: r.item_name ?? '', code: displayInventoryMaterialCode(r), color: r.color_name_ar ?? '', colorCode: r.color_code ?? '',
  lot: r.lot_no ?? r.batch_no ?? '', ...quantityOf(r, basis), weightKg: Number(r.actual_weight_kg ?? r.calculated_weight_kg) || 0, warehouseId: r.warehouse_id,
});

/** يحوّل قراءة الماسح إلى توب مضاف أو سبب رفض واضح. الشروط الخاصة بكل شاشة تأتي من `refusal`. */
export const createRollScan = ({ t, units, blocked, duplicate, has, refusal, add }: {
  /** نصوص `invoices` المشتركة مع شاشة البيع. */
  t: (key: string, options?: Record<string, unknown>) => string;
  units: readonly [string, string];
  /** سبب يمنع المسح الآن (أثناء الحفظ)، أو نص فارغ. */
  blocked: (barcode: string) => string;
  duplicate: (barcode: string) => string;
  has: (rollId: string) => boolean;
  refusal: (roll: FabricRollDto) => string;
  add: (roll: FabricRollDto) => PickedRoll;
}) => async (rawValue: string): Promise<ScanOutcome> => {
  const raw = normalizeScannedPayload(rawValue);
  if (!raw) return { ok: false, message: '' };
  const refuse = (message: string): ScanOutcome => {
    playWarningBeep();
    return { ok: false, message };
  };
  const qr = parseRollIdentityQrPayload(raw);
  const barcode = qr ? qr.barcode || qr.rollId : raw;
  const blockedReason = blocked(barcode);
  if (blockedReason) return refuse(blockedReason);
  if (isCartelaBarcode(barcode)) return refuse(t('entry.scanCartela', { barcode }));
  if (!qr && raw.includes('|')) return refuse(t('entry.scanUnsupported'));
  let roll = await fetchRollForScan(qr ? '' : raw, qr?.rollId);
  if (!roll && qr?.barcode) roll = await fetchRollForScan(qr.barcode);
  if (roll === 'ambiguous') return refuse(t('entry.scanAmbiguous', { barcode }));
  if (!roll) return refuse(t('entry.scanNotFound', { barcode }));
  if (has(roll.id)) return refuse(duplicate(barcode));
  const reason = refusal(roll);
  if (reason) return refuse(t('entry.scanRejected', { barcode, reason }));
  const added = add(roll);
  return {
    ok: true,
    meters: added.unit === 'meter' ? added.quantity : 0,
    message: t('entry.scanAdded', { barcode, name: [added.name, added.code].filter(Boolean).join(' '), qty: fmtQty(added.quantity), unit: units[added.unit === 'kg' ? 1 : 0] }),
  };
};

export const useUnitLabels = () => {
  const { t } = useTranslation('invoices');
  return [t('entry.unitMeterShort'), t('entry.unitKgShort')] as const;
};

export const RollBrowseButton = ({ disabled, onClick }: { disabled: boolean; onClick: () => void }) => {
  const { t } = useTranslation('rollEntry');
  return (
    <button type="button" data-testid="roll-browse-open" disabled={disabled} onClick={onClick} className="inline-flex min-h-10 items-center gap-1.5 rounded-lg bg-[#F1EDFA] px-3 text-sm font-bold text-[#54349A] hover:bg-[#E4DCF5]">
      <PackageSearch className="h-4 w-4" /> {t('browse')}
    </button>
  );
};

const BROWSE_SIZE = 25;

/** اختيار الأتواب المتاحة من المخزون بالبحث، لمن لا يملك الباركود. */
export const RollBrowseSheet = ({ query, onQuery, itemId, warehouseId, basis, isPicked, onPick, onClose, filter }: {
  query: string;
  onQuery: (value: string) => void;
  itemId?: string;
  warehouseId?: string;
  basis?: QuantityBasis;
  isPicked: (rollId: string) => boolean;
  onPick: (roll: FabricRollDto) => void;
  onClose: () => void;
  /** شريط فلتر جاهز تحت حقل البحث (مثل خامة الكارتيلة). */
  filter?: ReactNode;
}) => {
  const { t } = useTranslation('rollEntry');
  const units = useUnitLabels();
  const [found, setFound] = useState<FabricRollDto[] | null>(null);
  useEffect(() => {
    let live = true;
    const timer = window.setTimeout(() => {
      void listFabricRolls({ search: query || undefined, itemId: itemId || undefined, status: 'AVAILABLE', warehouseId: warehouseId || undefined, pageSize: BROWSE_SIZE })
        .then((r) => { if (live) setFound(r.data); })
        .catch(() => { if (live) setFound([]); });
    }, 300);
    return () => { live = false; window.clearTimeout(timer); };
  }, [query, itemId, warehouseId]);

  return (
    <SalesLineSheet title={t('browseTitle')} testId="roll-browse" onClose={onClose}>
      <input data-autofocus className={entryFieldClass()} placeholder={t('browsePlaceholder')} value={query} onChange={(e) => onQuery(e.target.value)} />
      {filter}
      <ul className="mt-2 divide-y divide-[#E5E3EB]">
        {(found ?? []).map((stock) => {
          const { unit, quantity } = quantityOf(stock, basis ?? 'sale');
          const lot = stock.lot_no ?? stock.batch_no;
          return (
            <li key={stock.id}>
              <button type="button" data-testid="roll-browse-item" disabled={isPicked(stock.id)} onClick={() => onPick(stock)} className="flex w-full items-center gap-3 py-2.5 text-start disabled:opacity-40">
                <span className="min-w-0 flex-1">
                  <span className="block break-words font-bold text-[#242333]"><bdi>{stock.item_name} <bdi dir="ltr">{displayInventoryMaterialCode(stock)}</bdi></bdi></span>
                  <span className="block break-words text-sm text-[#68657A]"><bdi>{stock.color_name_ar}</bdi> <bdi dir="ltr">{stock.color_code}</bdi>{lot && <> · {t('lot')} <bdi dir="ltr">{lot}</bdi></>}</span>
                  <span className="block text-sm text-[#68657A]"><bdi dir="ltr">{stock.barcode}</bdi></span>
                </span>
                <span className="shrink-0 whitespace-nowrap text-lg font-extrabold"><bdi dir="ltr">{fmtQty(quantity)}</bdi> {units[unit === 'kg' ? 1 : 0]}</span>
                <Plus className="h-5 w-5 shrink-0 text-[#54349A]" />
              </button>
            </li>
          );
        })}
      </ul>
      {found?.length === 0 && <p className="py-4 text-sm font-semibold text-[#68657A]">{t('browseEmpty')}</p>}
      {found?.length === BROWSE_SIZE && <p className="py-2 text-sm text-[#68657A]">{t('browseMore', { n: BROWSE_SIZE })}</p>}
    </SalesLineSheet>
  );
};

export const RollColorsSection = ({ rolls }: { rolls: PickedRoll[] }) => {
  const { t } = useTranslation('rollEntry');
  const units = useUnitLabels();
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
  if (!colors.length) return null;
  return (
    <EntrySection boxed testId="roll-colors" title={t('colorsTitle', { n: colors.length })} hasValue={false}>
      <ul className="divide-y divide-[#E5E3EB]">
        {colors.map((c) => (
          <li key={c.key} className="flex items-baseline justify-between gap-3 py-1.5 text-sm">
            <span className="min-w-0 break-words"><bdi className="font-bold">{c.color || '—'} <bdi dir="ltr">{c.colorCode}</bdi></bdi><span className="block text-[#68657A]"><bdi>{c.material}</bdi></span></span>
            <span className="shrink-0 whitespace-nowrap text-end font-bold"><bdi dir="ltr">{fmtQty(c.quantity)}</bdi> {units[c.unit === 'kg' ? 1 : 0]}<span className="block font-normal text-[#68657A]">{t('rollsN', { n: c.rolls })}</span></span>
          </li>
        ))}
      </ul>
    </EntrySection>
  );
};
