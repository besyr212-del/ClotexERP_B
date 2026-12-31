import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowDown, ArrowUp, Barcode, CornerDownLeft, MoreHorizontal, Pencil, Trash2 } from 'lucide-react';
import type { ApiCategory } from '../../lib/api/fabricCategoriesApi';
import { groupRolls } from '../../lib/inventory/rollGroups';
import { buildCanonicalSerialMap, summarizeDraftRolls } from '../../lib/inventory/createItemRollOrder';
import { RollGroupList } from './RollGroupList';
import { StageBadge } from '../common/StageBadge';
import { EntrySection, Num, UnitBadge } from '../invoices/SalesEntryLayout';

/** سطر توب محفوظ محلياً بالقائمة، لم يُرسَل للخادم بعد — قابل للتعديل/الحذف قبل "حفظ كل الأتواب". */
export type DraftRoll = {
  localId: string;
  catL1Id: string;
  catL2Id: string;
  catL3Id: string;
  catL4Id: string;
  name: string;
  barcode: string;
  lotNumber: string;
  lengthType: 'meter' | 'yard';
  length: number;
  rollWidth: number;
  widthUnit: 'inch' | 'cm';
  weightMultiplier: number;
  weight: number;
  /** أُدخل بالوزن: الطول مشتق وليس فعلياً. */
  byWeight?: boolean;
  costPrice: number;
  sellingPrice: number;
  imageUrl: string;
  warehouseId: string;
  /** عملية إدخال خامة بإجراء "مخزون" فقط — هذا التوب محدَّد للبيع فوراً
   * (فاتورة بيع واحدة لعميل واحد عند الحفظ النهائي)، وليس لإرسالية المخزون. */
  forSale: boolean;
  /** استلام مصنعية خارجية فقط. */
  receipt?: { itemId: string; colorName: string; colorCode: string; defective: boolean; defectReason: 'DYE_HOUSE' | 'INTERNAL_KNITTING' | 'OTHER'; responsibleParty: string; notes: string };
};

export function findCategoryById(tree: ApiCategory[], id: string): ApiCategory | null {
  for (const n of tree) {
    if (n.id === id) return n;
    if (n.children?.length) {
      const inner = findCategoryById(n.children, id);
      if (inner) return inner;
    }
  }
  return null;
}

const fmt = (value: number) => value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

type SortMode = 'newest' | 'insertOrder' | 'material' | 'color';
const SORT_LABELS: Record<SortMode, string> = {
  newest: 'draftList.sortNewest',
  insertOrder: 'draftList.sortDefault',
  material: 'draftList.sortByMaterial',
  color: 'draftList.sortByColor',
};
const ICON_BTN = 'inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-lg transition disabled:opacity-30 lg:h-8 lg:w-8';

/** الأتواب المُدخلة قبل الحفظ: الأحدث أولاً، والمسلسل ثابت بحسب ترتيب الإدخال مهما تغيّر الفرز. */
export const DraftRollsPanel = ({
  draftRolls,
  categoryApiTree,
  onEdit,
  onDelete,
  onMoveUp,
  onMoveDown,
  onInsertAfter,
  insertAfterLocalId = null,
  editingLocalId = null,
  showForSale = false,
  onToggleForSale,
  onToggleAllForSale,
  onPickForSale,
  conflictBarcodes = [],
  conflictLocalId = null,
  stageHint = null,
}: {
  draftRolls: DraftRoll[];
  categoryApiTree: ApiCategory[];
  onEdit: (localId: string) => void;
  onDelete: (localId: string) => void;
  onMoveUp: (localId: string) => void;
  onMoveDown: (localId: string) => void;
  onInsertAfter: (localId: string) => void;
  insertAfterLocalId?: string | null;
  editingLocalId?: string | null;
  showForSale?: boolean;
  onToggleForSale?: (localId: string) => void;
  onToggleAllForSale?: () => void;
  /** بيع خامة أو لون كامل من الملخص. */
  onPickForSale?: (localIds: string[], on: boolean) => void;
  conflictBarcodes?: string[];
  /** توب خالف لونه التصنيف المعتمد */
  conflictLocalId?: string | null;
  stageHint?: 'RAW' | 'FINISHED' | null;
}) => {
  const { t } = useTranslation('createItem');
  const [sortBy, setSortBy] = useState<SortMode>('newest');
  const [openId, setOpenId] = useState<string | null>(null);

  const names = useMemo(() => {
    const map = new Map<string, { material: string; design: string; color: string; colorCode: string }>();
    for (const d of draftRolls) {
      map.set(d.localId, {
        material: findCategoryById(categoryApiTree, d.catL1Id)?.name ?? d.name,
        design: findCategoryById(categoryApiTree, d.catL2Id)?.code ?? '',
        color: findCategoryById(categoryApiTree, d.catL3Id)?.name ?? '',
        colorCode: findCategoryById(categoryApiTree, d.catL4Id)?.code ?? '',
      });
    }
    return map;
  }, [draftRolls, categoryApiTree]);
  const serials = useMemo(() => buildCanonicalSerialMap(draftRolls), [draftRolls]);
  const rows = useMemo(() => {
    if (sortBy === 'insertOrder') return draftRolls;
    if (sortBy === 'newest') return [...draftRolls].reverse();
    const key = sortBy === 'material' ? 'material' : 'color';
    return [...draftRolls].sort((a, b) => (names.get(a.localId)?.[key] ?? '').localeCompare(names.get(b.localId)?.[key] ?? '', 'ar'));
  }, [draftRolls, sortBy, names]);
  const summary = useMemo(() => summarizeDraftRolls(draftRolls), [draftRolls]);
  const groups = useMemo(() => groupRolls(draftRolls.map((d) => {
    const n = names.get(d.localId);
    return {
      id: d.localId, barcode: d.barcode, material: n?.material ?? '', design: n?.design ?? '', color: n?.color ?? '', colorCode: n?.colorCode ?? '',
      quantity: d.byWeight ? Number(d.weight || d.length) || 0 : (Number(d.length) || 0) * (d.lengthType === 'yard' ? 0.9144 : 1),
      unit: d.byWeight ? 'kg' as const : 'm' as const,
    };
  })), [draftRolls, names]);
  const forSaleIds = useMemo(() => new Set(draftRolls.filter((d) => d.forSale).map((d) => d.localId)), [draftRolls]);
  const gsms = [...new Set(draftRolls.map((d) => Number(d.weightMultiplier)).filter((g) => g > 0))].sort((a, b) => a - b);
  const allForSale = draftRolls.length > 0 && draftRolls.every((d) => d.forSale);

  const move = (localId: string, dir: 'up' | 'down') => {
    // «أعلى» و«أسفل» بحسب ترتيب الإدخال، فيُعرض هو لا فرز آخر
    setSortBy('insertOrder');
    (dir === 'up' ? onMoveUp : onMoveDown)(localId);
  };
  const quantityOf = (d: DraftRoll) => (d.byWeight ? Number(d.weight || d.length || 0) : Number(d.length) || 0);
  const unitOf = (d: DraftRoll) => (d.byWeight ? 'kg' as const : d.lengthType === 'yard' ? 'yard' as const : 'meter' as const);
  const toneOf = (d: DraftRoll) =>
    conflictBarcodes.includes(d.barcode) || conflictLocalId === d.localId ? 'bg-rose-50'
      : editingLocalId === d.localId ? 'bg-amber-50'
        : insertAfterLocalId === d.localId || (sortBy === 'newest' && d === rows[0]) ? 'bg-[#F1EDFA]'
          : d.forSale ? 'bg-emerald-50/50' : '';

  const orderActions = (d: DraftRoll) => {
    const serial = serials.get(d.localId) ?? 1;
    return (
      <>
        <button type="button" disabled={serial <= 1} onClick={() => move(d.localId, 'up')} aria-label={t('entry.moveUp')} title={t('entry.moveUp')} className={`${ICON_BTN} text-[#68657A] hover:bg-[#F1EDFA]`}><ArrowUp className="h-4 w-4" /></button>
        <button type="button" disabled={serial >= draftRolls.length} onClick={() => move(d.localId, 'down')} aria-label={t('entry.moveDown')} title={t('entry.moveDown')} className={`${ICON_BTN} text-[#68657A] hover:bg-[#F1EDFA]`}><ArrowDown className="h-4 w-4" /></button>
        <button
          type="button"
          onClick={() => { setOpenId(null); onInsertAfter(d.localId); }}
          title={t('entry.insertAfter')}
          className="inline-flex h-10 items-center gap-1 rounded-lg px-2 text-[13px] font-bold text-[#54349A] hover:bg-[#F1EDFA] lg:h-8"
        >
          <CornerDownLeft className="h-4 w-4" /> {t('entry.insertAfter')}
        </button>
      </>
    );
  };
  const rowActions = (d: DraftRoll) => (
    <>
      <button type="button" aria-expanded={openId === d.localId} onClick={() => setOpenId((cur) => (cur === d.localId ? null : d.localId))} aria-label={t('entry.moreActions')} title={t('entry.moreActions')} className={`${ICON_BTN} text-[#68657A] hover:bg-[#F1EDFA]`}><MoreHorizontal className="h-4 w-4" /></button>
      <button type="button" data-testid="draft-roll-edit" onClick={() => onEdit(d.localId)} aria-label={`${t('draftList.editTitle')} ${d.barcode}`} title={t('draftList.editTitle')} className={`${ICON_BTN} text-[#54349A] hover:bg-[#F1EDFA]`}><Pencil className="h-4 w-4" /></button>
      <button type="button" data-testid="draft-roll-delete" onClick={() => onDelete(d.localId)} aria-label={`${t('draftList.deleteTitle')} ${d.barcode}`} title={t('draftList.deleteTitle')} className={`${ICON_BTN} text-rose-700 hover:bg-rose-50`}><Trash2 className="h-4 w-4" /></button>
    </>
  );
  const saleBox = (d: DraftRoll) => (
    <input
      type="checkbox"
      checked={d.forSale}
      onChange={() => onToggleForSale?.(d.localId)}
      aria-label={t('draftList.colForSale')}
      title={t('draftList.forSaleTitle', { price: d.sellingPrice })}
      className="h-5 w-5 accent-emerald-600"
    />
  );
  const nameOf = (d: DraftRoll) => {
    const n = names.get(d.localId);
    return <span className="font-bold text-[#242333]"><bdi>{n?.material || '—'}{n?.design && <> <bdi dir="ltr">{n.design}</bdi></>}</bdi></span>;
  };
  const colorOf = (d: DraftRoll) => {
    const n = names.get(d.localId);
    return <>{n?.color ? <bdi>{n.color}</bdi> : '—'}{n?.colorCode && n.colorCode !== n.color && <> <bdi dir="ltr">{n.colorCode}</bdi></>}</>;
  };
  const lotOf = (d: DraftRoll) => (d.lotNumber ? <>{t('draftList.colLot')} <bdi dir="ltr">{d.lotNumber}</bdi></> : null);
  const weightOf = (d: DraftRoll) => (!d.byWeight && Number(d.weight) > 0 ? <><Num>{fmt(Number(d.weight))}</Num> {t('entry.kgShort')}</> : null);
  const warnOf = (d: DraftRoll) =>
    conflictBarcodes.includes(d.barcode) ? <span className="block text-xs font-bold text-rose-700">{t('entry.barcodeTaken')}</span>
      : conflictLocalId === d.localId ? <span data-testid="draft-roll-color-conflict" className="block text-xs font-bold text-rose-700">{t('entry.colorConflict')}</span>
      : d.receipt?.defective ? <span className="block text-xs font-bold text-amber-800">{t('entry.defective')}</span> : null;

  return (
    <section data-testid="draft-rolls-panel" className="@container rounded-xl border border-[#E5E3EB] bg-white p-3.5 @[42rem]:flex @[42rem]:min-h-0 @[42rem]:flex-col">
      <div className="mb-2 flex shrink-0 flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-3">
          <h3 className="text-[17px] font-bold text-[#242333]">{t('draftList.title', { count: draftRolls.length })}</h3>
          {summary.actualKg > 0 && (
            <span data-testid="draft-actual-weight" className="text-[13px] text-[#68657A]">
              {t('entry.actualWeight')} <Num className="font-bold text-[#242333]">{fmt(summary.actualKg)}</Num> {t('entry.kgShort')}
              {gsms.length > 0 && <span className="hidden sm:inline"> · GSM <Num>{gsms.join(' / ')}</Num></span>}
            </span>
          )}
        </div>
        <div className="flex shrink-0 flex-wrap items-center justify-end gap-x-3 gap-y-1">
          {showForSale && draftRolls.length > 0 && (
            <label className="flex min-h-10 cursor-pointer items-center gap-1.5 text-[13px] font-bold text-emerald-800 lg:min-h-8">
              <input type="checkbox" checked={allForSale} onChange={() => onToggleAllForSale?.()} className="h-4 w-4 accent-emerald-600" />
              {t('entry.sellAll')}
            </label>
          )}
          {draftRolls.length > 1 && (
            <select
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as SortMode)}
              aria-label={t('draftList.sortLabel')}
              className="min-h-10 rounded-lg border border-[#E5E3EB] bg-white px-2 text-[13px] font-bold text-[#242333] lg:min-h-8"
            >
              {(Object.keys(SORT_LABELS) as SortMode[]).map((mode) => <option key={mode} value={mode}>{t(SORT_LABELS[mode])}</option>)}
            </select>
          )}
        </div>
      </div>

      {draftRolls.length > 1 && (
        <div className="mb-2 shrink-0 overflow-y-auto border-t border-[#E5E3EB] pt-1">
          <EntrySection testId="draft-rolls-summary" title={t('groups.title')} hasValue>
            <RollGroupList groups={groups} {...(showForSale && onPickForSale ? { picked: forSaleIds, onPick: onPickForSale } : {})} />
          </EntrySection>
        </div>
      )}

      {rows.length === 0 ? (
        <p className="flex items-center gap-2 py-6 text-sm font-semibold text-[#68657A]"><Barcode className="h-5 w-5 shrink-0" /> {t('entry.rollsEmpty')}</p>
      ) : (
        <>
          <ul className="@[42rem]:hidden" data-testid="draft-rolls-mobile-list">
            {rows.map((d) => (
              <li key={d.localId} data-testid="draft-roll-card" data-conflict={conflictBarcodes.includes(d.barcode) ? '1' : undefined} className={`-mx-3.5 border-t border-[#E5E3EB] px-3.5 py-2 ${toneOf(d)}`}>
                <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3">
                  <span className="min-w-0 break-words">{nameOf(d)}</span>
                  <span className="flex items-center justify-end gap-1.5 text-xl font-extrabold leading-tight text-[#242333]"><Num>{fmt(quantityOf(d))}</Num><UnitBadge unit={unitOf(d)} /></span>
                  <span className="min-w-0 break-words text-sm text-[#68657A]">{names.get(d.localId)?.color && colorOf(d)}{names.get(d.localId)?.color && d.lotNumber && ' · '}{lotOf(d)}</span>
                  <span className="text-end text-sm text-[#68657A]">{weightOf(d)}</span>
                  {warnOf(d) && <span className="col-span-2">{warnOf(d)}</span>}
                </div>
                <div className="mt-1 flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
                  <span className="whitespace-nowrap text-sm font-semibold text-[#68657A]"><Num>{serials.get(d.localId)}</Num> · <Num>{d.barcode || '—'}</Num></span>
                  <div className="ms-auto flex shrink-0 items-center gap-1">
                    {showForSale && <label className="flex min-h-10 shrink-0 items-center gap-1.5 px-1 text-[13px] font-bold text-emerald-800">{saleBox(d)}{t('draftList.colForSale')}</label>}
                    {rowActions(d)}
                  </div>
                </div>
                {openId === d.localId && <div className="flex items-center justify-end gap-1">{orderActions(d)}</div>}
              </li>
            ))}
          </ul>

          <div className="hidden overflow-auto @[42rem]:block @[42rem]:min-h-[160px]">
            <table
              className="w-full border-collapse text-start text-sm @max-[54rem]:[&_:is(td,th)]:px-1.5! @max-[54rem]:[&_:is(td,th)]:whitespace-normal"
              data-testid="draft-rolls-table"
            >
              <thead className="sticky top-0 z-10">
                <tr className="bg-[#F8F8FA] text-[13px] text-[#68657A] [&>th]:px-2 [&>th]:py-2 [&>th]:text-start [&>th]:font-bold">
                  <th>{t('draftList.colIndex')}</th>
                  <th>{t('draftList.colBarcode')}</th>
                  <th>{t('draftList.colMaterialName')}</th>
                  <th>{t('draftList.colColor')}</th>
                  <th>{t('entry.quantity')}</th>
                  <th>{t('entry.actualWeight')}</th>
                  {showForSale && <th>{t('draftList.colForSale')}</th>}
                  <th><span className="sr-only">{t('draftList.colActions')}</span></th>
                </tr>
              </thead>
              <tbody>
                {rows.map((d) => (
                  <tr key={d.localId} data-testid="draft-roll-row" data-conflict={conflictBarcodes.includes(d.barcode) ? '1' : undefined} className={`border-t border-[#E5E3EB] [&>td]:px-2 [&>td]:py-1.5 ${toneOf(d)}`}>
                    <td className="text-[#68657A]"><Num>{serials.get(d.localId)}</Num></td>
                    <td className="whitespace-nowrap font-semibold"><Num>{d.barcode || '—'}</Num>{stageHint && <> <StageBadge stage={stageHint} /></>}</td>
                    <td className="min-w-[8rem] break-words">{nameOf(d)}{warnOf(d)}</td>
                    <td className="min-w-[6rem] break-words">{colorOf(d)}{lotOf(d) && <span className="block text-xs text-[#68657A]">{lotOf(d)}</span>}</td>
                    <td className="whitespace-nowrap"><span className="inline-flex items-center gap-1.5 text-lg font-extrabold"><Num>{fmt(quantityOf(d))}</Num><UnitBadge unit={unitOf(d)} /></span></td>
                    <td className="whitespace-nowrap text-[#68657A]">{weightOf(d) ?? '—'}</td>
                    {showForSale && <td>{saleBox(d)}</td>}
                    <td className="whitespace-nowrap text-end">
                      {openId === d.localId && <span className="inline-flex items-center">{orderActions(d)}</span>}
                      <span className="inline-flex items-center">{rowActions(d)}</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </section>
  );
};
