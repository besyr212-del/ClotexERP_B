import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowRight, Check, Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import * as A from '../../lib/api/stockCutInspectionApi';
import { playWarningBeep } from '../../lib/rollScan';
import { useDateSort } from '../../lib/useDateSort';
import { useScanQueue } from '../../lib/useScanQueue';
import { DateSortToggle } from '../common/DateSortToggle';
import { Qty } from '../inventory/Qty';
import { CARD, H3, ICON_BUTTON, messageOf, PRIMARY, SECONDARY } from '../inventory/screenUi';
import { SalesScanBox } from '../invoices/SalesEntryLayout';
import { useToast } from '../NonBlockingToast';
import { ReceiptList } from './InspectionLists';
import { barcodeOf, LineResult, LineTitle, type Ask } from './inspectionUi';
import { ReceiptTotals } from './WorkTab';

/** اعتماد الجاهز: مطابقة ما وصل فعلياً بالمسح ثم الاعتماد أو الإعادة للتصحيح. */
export const ApproveTab = ({ ask }: { ask: Ask }) => {
  const { t } = useTranslation('inspection');
  const { t: tEntry } = useTranslation('invoices');
  const { showToast } = useToast();
  const [list, setList] = useState<A.InspReceiptRow[] | null>(null);
  const [error, setError] = useState('');
  const [receipt, setReceipt] = useState<A.InspReceipt | null>(null);
  const [verified, setVerified] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState('');
  const [dateSort, setDateSort] = useDateSort('inspection-approve');
  const scanRef = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    try { setList(await A.listApprovalReceipts('SUBMITTED', dateSort)); setError(''); } catch (e) { setError(messageOf(e, t('loadFailed'))); }
  }, [dateSort, t]);
  useEffect(() => { void load(); }, [load]);

  const fail = (e: unknown) => showToast({ type: 'error', message: messageOf(e, t('failed')) });
  const open = async (id: string) => {
    try {
      const r = await A.getInspReceipt(id);
      setReceipt(r);
      setVerified(new Set(r.lines.filter((l) => l.verified_at).map((l) => l.id)));
    } catch (e) { fail(e); }
  };
  const scan = useScanQueue(async (raw) => {
    const barcode = barcodeOf(raw);
    if (!receipt || !barcode) return { ok: false, message: raw.trim() ? tEntry('entry.scanUnsupported') : '' };
    try {
      const r = await A.verifyInspReceipt(receipt.id, [barcode]);
      if (r.verified.length) {
        const code = barcode.toUpperCase();
        const line = receipt.lines.find((l) => l.barcode.toUpperCase() === code || l.pieces.some((p) => p.barcode.toUpperCase() === code));
        if (line) setVerified((cur) => new Set(cur).add(line.id));
        return { ok: true, message: t('approve.matched', { barcode }) };
      }
      playWarningBeep();
      return { ok: false, message: tEntry('entry.scanRejected', { barcode, reason: t('approve.unknown') }) };
    } catch (e) {
      playWarningBeep();
      return { ok: false, message: tEntry('entry.scanRejected', { barcode, reason: messageOf(e, t('failed')) }) };
    }
  }, (raw) => tEntry('entry.scanConnection', { barcode: raw }));

  const act = async (key: string, fn: () => Promise<string>) => {
    if (busy) return;
    setBusy(key);
    try {
      showToast({ type: 'success', message: await fn() });
      setReceipt(null);
      void load();
    } catch (e) { fail(e); } finally { setBusy(''); }
  };
  const giveBack = async () => {
    if (!receipt) return;
    const why = await ask(t('approve.returnAsk'));
    if (why) await act('back', async () => { await A.returnInspReceipt(receipt.id, why); return t('approve.returned'); });
  };
  const approve = (skip: boolean) => receipt && act(skip ? 'skip' : 'approve', async () => {
    const r = await A.approveInspReceipt(receipt.id, { skipVerification: skip });
    return t('approve.done', { good: r.releasedGood, other: r.releasedOther, held: r.held });
  });

  if (!receipt) return <ReceiptList rows={list} error={error} title={t('approve.listTitle')} empty={t('approve.empty')} sort={<DateSortToggle value={dateSort} onChange={setDateSort} />} onOpen={(r) => void open(r.id)} />;
  const left = receipt.lines.length - verified.size;
  return (
    <div className="space-y-3.5">
      <div className="flex items-center gap-2">
        <button type="button" aria-label={t('back')} title={t('back')} onClick={() => setReceipt(null)} className={ICON_BUTTON}><ArrowRight className="h-5 w-5 ltr:rotate-180" /></button>
        <div><h3 className={H3}><bdi dir="ltr">{receipt.receipt_no}</bdi></h3><p className="text-sm text-[#68657A]"><bdi dir="ltr">{receipt.dispatch_no}</bdi>{receipt.created_by_name && <> · <bdi>{receipt.created_by_name}</bdi></>}</p></div>
      </div>
      <SalesScanBox inputRef={scanRef} onScan={scan.enqueue} pending={scan.pending} stockLoading={false} disabled={Boolean(busy)} />
      <section className={`${CARD} space-y-3`} data-testid="approve-detail">
        <ReceiptTotals receipt={receipt} />
        <ul className="divide-y divide-[#E5E3EB]">
          {receipt.lines.map((l) => (
            <li key={l.id} data-testid="approve-line" className="space-y-1 py-2.5">
              <div className="flex items-start gap-3"><LineTitle line={l} />
                <span className="shrink-0 space-y-1 text-end"><strong className="block"><Qty value={l.length_sent_m} unit={l.unit} /></strong>
                  <span className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-bold ${verified.has(l.id) ? 'bg-emerald-100 text-emerald-800' : 'bg-[#EEEDF2] text-[#68657A]'}`}>{verified.has(l.id) && <Check className="h-3.5 w-3.5" />}{t(verified.has(l.id) ? 'approve.ok' : 'approve.notScanned')}</span></span>
              </div>
              <LineResult line={l} />
            </li>
          ))}
        </ul>
        <button type="button" data-testid="approve" disabled={left > 0 || Boolean(busy) || scan.pending > 0} onClick={() => void approve(false)} className={`${PRIMARY} !min-h-12 w-full`}>{busy === 'approve' && <Loader2 className="h-4 w-4 animate-spin" />} {left > 0 ? t('approve.left', { n: left }) : t('approve.submit')}</button>
        <div className="flex flex-col gap-2 sm:flex-row">
          <button type="button" data-testid="approve-return" disabled={Boolean(busy)} onClick={() => void giveBack()} className={`${SECONDARY} flex-1 !text-rose-700`}>{t('approve.return')}</button>
          {left > 0 && <button type="button" data-testid="approve-skip" disabled={Boolean(busy)} onClick={() => void approve(true)} className={`${SECONDARY} flex-1`}>{t('approve.skip')}</button>}
        </div>
      </section>
    </div>
  );
};
