import { useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { FabricRollDto } from '../../lib/api/fabricRollsApi';
import { useScanQueue } from '../../lib/useScanQueue';
import { SalesScanBox } from '../invoices/SalesEntryLayout';
import { BulkBarcodeModal } from './BulkBarcodeModal';
import { createRollScan, pickedFromStock, RollBrowseButton, RollBrowseSheet, unavailableReason, useUnitLabels } from './RollEntry';

/** قائمة أتواب متاحة لعملية مخزنية (قص مخزني، إرسال للفحص): مسح أو لصق دفعة أو اختيار من المخزون، بسبب رفض واضح. */
export const useRollBasket = ({ busy, max, bulkTitle }: { busy: boolean; max: number; bulkTitle: string }) => {
  const { t } = useTranslation('rollEntry');
  const { t: tEntry } = useTranslation('invoices');
  const units = useUnitLabels();
  const scanRef = useRef<HTMLInputElement>(null);
  const [rolls, setRolls] = useState<FabricRollDto[]>([]);
  // المسح المتتابع يقرأ القائمة قبل إعادة الرسم
  const rollsRef = useRef(rolls);
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const [bulkOpen, setBulkOpen] = useState(false);
  const [browseOpen, setBrowseOpen] = useState(false);
  const [browseQuery, setBrowseQuery] = useState('');

  const apply = (next: FabricRollDto[]) => { rollsRef.current = next; setRolls(next); };
  const has = (id: string) => rollsRef.current.some((r) => r.id === id);
  const add = (list: FabricRollDto[]) => {
    const fresh = list.filter((r) => !has(r.id)).slice(0, Math.max(0, max - rollsRef.current.length));
    if (fresh.length) apply([...rollsRef.current, ...fresh]);
    return fresh.length;
  };
  const refusal = (roll: FabricRollDto) => {
    if (roll.status !== 'AVAILABLE' || roll.quality_hold) return unavailableReason(roll, t);
    return rollsRef.current.length >= max ? t('basket.max', { n: max }) : '';
  };

  const scan = useScanQueue(createRollScan({
    t: tEntry,
    units,
    blocked: (barcode) => (busyRef.current ? t('basket.saving', { barcode }) : ''),
    duplicate: (barcode) => t('basket.duplicate', { barcode }),
    has,
    refusal,
    add: (roll) => { add([roll]); return pickedFromStock(roll, 'entry'); },
  }), (raw) => tEntry('entry.scanConnection', { barcode: raw }));

  const scanBox: ReactNode = (
    <>
      <SalesScanBox inputRef={scanRef} onScan={scan.enqueue} pending={scan.pending} stockLoading={false} disabled={busy} onBulk={() => setBulkOpen(true)} />
      <BulkBarcodeModal open={bulkOpen} onClose={() => setBulkOpen(false)} title={bulkTitle} onAdd={add}
        rules={{ reject: (roll) => refusal(roll) || null, alreadyInDocument: (roll) => has(roll.id) }} />
      {browseOpen && (
        <RollBrowseSheet query={browseQuery} onQuery={setBrowseQuery} basis="entry" isPicked={(id) => rolls.some((r) => r.id === id)} onPick={(roll) => { if (!refusal(roll)) add([roll]); }} onClose={() => setBrowseOpen(false)} />
      )}
    </>
  );
  return {
    rolls,
    scanBox,
    /** قراءات لم تُعالَج بعد: لا يُحفظ المستند قبلها. */
    pending: scan.pending,
    browseButton: <RollBrowseButton disabled={busy} onClick={() => setBrowseOpen(true)} />,
    remove: (id: string) => apply(rollsRef.current.filter((r) => r.id !== id)),
    clear: () => { apply([]); scanRef.current?.focus(); },
  };
};
