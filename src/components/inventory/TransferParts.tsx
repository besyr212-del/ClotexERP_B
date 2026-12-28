import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { FabricRollDto } from '../../lib/api/fabricRollsApi';
import { listEligibleTransferRolls } from '../../lib/api/inventoryTransfersApi';
import { displayInventoryMaterialCode } from '../../lib/importDisplay';
import { groupTransferRolls, loadAllTransferRolls } from '../../lib/inventory/transferSelection';
import { matchRank } from '../../lib/searchNormalize';
import { entryFieldClass, SalesLineSheet } from '../invoices/SalesEntryLayout';
import { fmtQty, pickedFromStock, useUnitLabels, type PickedRoll } from './RollEntry';

/** أجزاء مشتركة بين طلب المناقلة ومراجعتها. */

export const useTransferPick = () => {
  const { i18n } = useTranslation();
  const turkish = i18n.language.startsWith('tr');
  return useMemo(() => (r: FabricRollDto): PickedRoll => ({
    ...pickedFromStock(r),
    color: (turkish ? r.color_name_tr || r.color_name_ar : r.color_name_ar || r.color_name_tr) ?? '',
  }), [turkish]);
};

/** «٣ أتواب · ١٥٠٫٠٠ م + ٢٠٫٠٠ كغ»: المتر والكيلو لا يُجمعان معاً. */
export const TransferAmount = ({ rolls }: { rolls: PickedRoll[] }) => {
  const { t } = useTranslation('transfers');
  const [meter, kg] = useUnitLabels();
  const sum = (unit: PickedRoll['unit']) => rolls.reduce((total, r) => total + (r.unit === unit ? r.quantity : 0), 0);
  const parts = [
    ...(rolls.some((r) => r.unit === 'meter') ? [[fmtQty(sum('meter')), meter]] : []),
    ...(rolls.some((r) => r.unit === 'kg') ? [[fmtQty(sum('kg')), kg]] : []),
  ];
  return (
    <span className="whitespace-nowrap">
      {t('rollsN', { n: rolls.length })}
      {parts.map(([value, unit], i) => <span key={unit}>{i ? ' + ' : ' · '}<bdi dir="ltr">{value}</bdi> {unit}</span>)}
    </span>
  );
};

const Check = ({ state, label, testId, onChange }: { state: 'all' | 'some' | 'none'; label: string; testId: string; onChange: (checked: boolean) => void }) => {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => { if (ref.current) ref.current.indeterminate = state === 'some'; }, [state]);
  return (
    <label className="flex h-11 w-9 shrink-0 cursor-pointer items-center justify-center">
      <input ref={ref} type="checkbox" data-testid={testId} aria-label={label} checked={state === 'all'} onChange={(e) => onChange(e.target.checked)} className="h-5 w-5 accent-[#54349A]" />
    </label>
  );
};

const MAX_ROLLS_SHOWN = 200;

/** اختيار من المستودع المصدر: خامة كاملة، أو لون كامل، أو توب بعينه، مع بحث واحد بينها كلها. */
export const TransferStockSheet = ({ warehouseId, locationId, isPicked, onAdd, onRemove, onClose }: {
  warehouseId: string;
  locationId: string;
  isPicked: (rollId: string) => boolean;
  onAdd: (rolls: FabricRollDto[]) => void;
  onRemove: (rollIds: string[]) => void;
  onClose: () => void;
}) => {
  const { t } = useTranslation('transfers');
  const pick = useTransferPick();
  const [rows, setRows] = useState<FabricRollDto[] | null>(null);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set());

  useEffect(() => {
    let live = true;
    loadAllTransferRolls((page) => listEligibleTransferRolls({ warehouseId, locationId: locationId || undefined, page, pageSize: 500 }), warehouseId, locationId, () => !live)
      .then((all) => { if (live) setRows(all); })
      .catch((e) => { if (live) setError(e instanceof Error ? e.message : t('errors.loadStock')); });
    return () => { live = false; };
  }, [warehouseId, locationId, t]);

  const items = useMemo(() => {
    const found = (rows ?? []).filter((r) => matchRank(query, [r.item_name, displayInventoryMaterialCode(r), r.color_name_ar, r.color_name_tr, r.color_code, r.lot_no, r.batch_no, r.barcode]) !== null);
    const byItem = new Map<string, FabricRollDto[][]>();
    for (const colour of groupTransferRolls(found)) byItem.set(colour[0].item_id, [...(byItem.get(colour[0].item_id) ?? []), colour]);
    return [...byItem.values()]
      .map((colours) => ({ id: colours[0][0].item_id, rolls: colours.flat(), colours: colours.sort((a, b) => pick(a[0]).color.localeCompare(pick(b[0]).color)) }))
      .sort((a, b) => (a.rolls[0].item_name ?? '').localeCompare(b.rolls[0].item_name ?? '') || displayInventoryMaterialCode(a.rolls[0]).localeCompare(displayInventoryMaterialCode(b.rolls[0])));
  }, [rows, query, pick]);
  const shown = items.flatMap((item) => item.rolls);

  const stateOf = (rolls: FabricRollDto[]) => {
    const picked = rolls.filter((r) => isPicked(r.id)).length;
    return picked === 0 ? 'none' : picked === rolls.length ? 'all' : 'some';
  };
  const change = (rolls: FabricRollDto[]) => (checked: boolean) => (checked ? onAdd(rolls) : onRemove(rolls.map((r) => r.id)));
  const toggle = (key: string) => setOpened((prev) => {
    const next = new Set(prev);
    if (!next.delete(key)) next.add(key);
    return next;
  });
  const isOpen = (key: string, only: boolean) => opened.has(key) !== only;

  return (
    <SalesLineSheet title={t('stock.title')} testId="transfer-stock" onClose={onClose}>
      <input data-autofocus data-testid="transfer-stock-search" className={entryFieldClass()} placeholder={t('stock.placeholder')} value={query} onChange={(e) => setQuery(e.target.value)} />
      {error && <p role="alert" className="py-4 text-sm font-bold text-rose-700">{error}</p>}
      {!rows && !error && <p role="status" className="flex items-center gap-2 py-6 text-sm font-semibold text-[#68657A]"><Loader2 className="h-4 w-4 animate-spin" /> {t('stock.loading')}</p>}
      {rows && shown.length === 0 && <p className="py-6 text-sm font-semibold text-[#68657A]">{t(rows.length ? 'stock.noMatch' : 'stock.empty')}</p>}
      {shown.length > 0 && (
        <div className="mt-2 flex items-center gap-1.5 rounded-lg bg-[#F8F8FA] pe-3 text-sm">
          <Check state={stateOf(shown)} testId="transfer-stock-all" label={t(query.trim() ? 'stock.selectMatches' : 'stock.selectAll')} onChange={change(shown)} />
          <span className="min-w-0 flex-1 font-bold text-[#242333]">{t(query.trim() ? 'stock.selectMatches' : 'stock.selectAll')}</span>
          <span className="shrink-0 text-[#68657A]"><TransferAmount rolls={shown.map(pick)} /></span>
        </div>
      )}
      <ul className="divide-y divide-[#E5E3EB]">
        {items.map((item) => {
          const name = [item.rolls[0].item_name, displayInventoryMaterialCode(item.rolls[0])].filter(Boolean).join(' ');
          // خامة وحيدة أو لون وحيد يُفتح تلقائياً، والضغط يطويه
          const itemOpen = isOpen(item.id, items.length === 1);
          return (
            <li key={item.id} data-testid="transfer-stock-item">
              <div className="flex items-center gap-1.5">
                <Check state={stateOf(item.rolls)} testId="transfer-stock-item-check" label={name} onChange={change(item.rolls)} />
                <button type="button" data-testid="transfer-stock-item-open" aria-expanded={itemOpen} onClick={() => toggle(item.id)} className="flex min-h-12 min-w-0 flex-1 items-center gap-2 py-1.5 text-start">
                  <span className="min-w-0 flex-1">
                    <span className="block break-words font-bold text-[#242333]"><bdi>{item.rolls[0].item_name} <bdi dir="ltr">{displayInventoryMaterialCode(item.rolls[0])}</bdi></bdi></span>
                    <span className="block text-sm text-[#68657A]"><TransferAmount rolls={item.rolls.map(pick)} /></span>
                  </span>
                  <ChevronDown className={`h-5 w-5 shrink-0 text-[#54349A] transition-transform ${itemOpen ? 'rotate-180' : ''}`} />
                </button>
              </div>
              {itemOpen && (
                <ul className="mb-2 ms-4 border-s-2 border-[#E5E3EB] ps-1">
                  {item.colours.map((rolls) => {
                    const first = pick(rolls[0]);
                    const key = `${item.id}:${rolls[0].color_id}`;
                    const colourOpen = isOpen(key, items.length === 1 && item.colours.length === 1);
                    return (
                      <li key={key} data-testid="transfer-stock-colour">
                        <div className="flex items-center gap-1.5">
                          <Check state={stateOf(rolls)} testId="transfer-stock-colour-check" label={`${name} ${first.color || first.colorCode || t('noColor')}`} onChange={change(rolls)} />
                          <button type="button" data-testid="transfer-stock-colour-open" aria-expanded={colourOpen} onClick={() => toggle(key)} className="flex min-h-11 min-w-0 flex-1 flex-wrap items-center justify-between gap-x-3 py-1 text-start text-sm">
                            <span className="min-w-0 break-words font-bold text-[#242333]"><bdi>{first.color || t('noColor')}</bdi> <bdi dir="ltr" className="font-normal text-[#68657A]">{first.colorCode}</bdi></span>
                            <span className="ms-auto text-[#68657A]"><TransferAmount rolls={rolls.map(pick)} /></span>
                          </button>
                        </div>
                        {colourOpen && (
                          <ul className="mb-1 ms-4 border-s-2 border-[#E5E3EB] ps-1 text-sm">
                            {rolls.slice(0, MAX_ROLLS_SHOWN).map((r) => {
                              const roll = pick(r);
                              return (
                                <li key={r.id}>
                                  <label className="flex min-h-11 cursor-pointer items-center gap-2 ps-2">
                                    <input type="checkbox" data-testid="transfer-stock-roll" checked={isPicked(r.id)} onChange={(e) => change([r])(e.target.checked)} className="h-5 w-5 shrink-0 accent-[#54349A]" />
                                    <span className="min-w-0 flex-1 break-words"><bdi dir="ltr" className="font-semibold">{r.barcode}</bdi>
                                      <span className="block text-xs text-[#68657A]">{[roll.lot && `${t('lot')} ${roll.lot}`, r.location_name].filter(Boolean).join(' · ')}</span>
                                    </span>
                                    <TransferQuantity roll={roll} />
                                  </label>
                                </li>
                              );
                            })}
                            {rolls.length > MAX_ROLLS_SHOWN && <li className="py-1.5 ps-2 text-[#68657A]">{t('stock.moreRolls', { n: MAX_ROLLS_SHOWN })}</li>}
                          </ul>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </li>
          );
        })}
      </ul>
    </SalesLineSheet>
  );
};

export const TransferQuantity = ({ roll }: { roll: PickedRoll }) => {
  const [meter, kg] = useUnitLabels();
  return (
    <span className="shrink-0 whitespace-nowrap text-end">
      <span className="font-extrabold"><bdi dir="ltr">{fmtQty(roll.quantity)}</bdi> {roll.unit === 'kg' ? kg : meter}</span>
      {roll.unit === 'meter' && roll.weightKg > 0 && <span className="block text-xs text-[#68657A]"><bdi dir="ltr">{fmtQty(roll.weightKg)}</bdi> {kg}</span>}
    </span>
  );
};
