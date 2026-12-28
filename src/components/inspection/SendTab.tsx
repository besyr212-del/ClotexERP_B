import { useState } from 'react';
import { Ban, FileText, History, Loader2, Printer, Send, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { usePermissions } from '../../hooks/usePermissions';
import {
  getInspDispatch, inspDispatchHistory, logInspDispatchPrint, newRequestKey, sendToInspection, voidInspDispatch,
  type InspDispatch, type InspDispatchRow, type InspEnums,
} from '../../lib/api/stockCutInspectionApi';
import { todayYmd } from '../../lib/businessDate';
import { fmtDate } from '../../lib/dateFormat';
import { openDocumentPrintWindow } from '../../lib/printing/documentPrint';
import { renderInspectionSendHtml } from '../../lib/printing/renderStockInspectionDocs';
import { DateInput } from '../common/DateInput';
import { OperationHistoryModal } from '../common/OperationHistoryModal';
import { RowActionsMenu } from '../common/RowActionsMenu';
import { MixedQty, Qty } from '../inventory/Qty';
import { CARD, H3, ICON_BUTTON, messageOf, PRIMARY, SECONDARY } from '../inventory/screenUi';
import { useRollBasket } from '../inventory/useRollBasket';
import { entryFieldClass, entryLabelClass, EntrySection, SalesLineSheet } from '../invoices/SalesEntryLayout';
import { useToast } from '../NonBlockingToast';
import { DispatchList, useDispatchList } from './InspectionLists';
import { LineTitle, StatusBadge, type Ask } from './inspectionUi';
import { StickerPrintButton } from './StickerPrintButton';

/** حدّ الخادم لإرسالية واحدة. */
const MAX_ROLLS = 300;

/** إرسال أتواب متاحة إلى الفحص وقائمة الإرساليات. */
export const SendTab = ({ ask, enums }: { ask: Ask; enums: InspEnums | null }) => {
  const { t } = useTranslation('inspection');
  const { showToast } = useToast();
  const { has } = usePermissions();
  const [busy, setBusy] = useState(false);
  const basket = useRollBasket({ busy, max: MAX_ROLLS, bulkTitle: t('send.bulkTitle') });
  const { rolls } = basket;
  const [date, setDate] = useState(todayYmd());
  const [reason, setReason] = useState('');
  const [notes, setNotes] = useState('');
  const [key, setKey] = useState(newRequestKey);
  const list = useDispatchList('inspection-send');
  const [open, setOpen] = useState<InspDispatch | null>(null);
  const [history, setHistory] = useState<InspDispatchRow | null>(null);
  const totals = rolls.reduce((sum, r) => { sum[r.entry_basis === 'WEIGHT' ? 1 : 0] += Number(r.length_m) || 0; return sum; }, [0, 0]);

  const show = async (id: string) => { try { setOpen(await getInspDispatch(id)); } catch (e) { showToast({ type: 'error', message: messageOf(e, t('loadFailed')) }); } };
  const send = async () => {
    if (!rolls.length || busy || basket.pending) return;
    setBusy(true);
    try {
      const r = await sendToInspection({ rolls: rolls.map((x) => x.id), movementDate: date, reason: reason.trim() || undefined, notes: notes.trim() || undefined, requestKey: key });
      showToast({ type: 'success', message: t('send.done', { no: r.dispatchNo }) });
      basket.clear();
      setReason(''); setNotes(''); setKey(newRequestKey());
      void list.load();
      await show(r.id);
    } catch (e) {
      showToast({ type: 'error', message: messageOf(e, t('failed')) });
    } finally {
      setBusy(false);
    }
  };
  const voidIt = async (row: InspDispatchRow) => {
    const why = await ask(t('send.voidAsk', { no: row.dispatch_no }));
    if (!why) return;
    try { await voidInspDispatch(row.id, why); showToast({ type: 'success', message: t('send.voided') }); void list.load(); } catch (e) { showToast({ type: 'error', message: messageOf(e, t('failed')) }); }
  };
  const print = (d: InspDispatch) => {
    openDocumentPrintWindow(renderInspectionSendHtml(d, enums?.sources ?? {}), t('send.printTitle', { no: d.dispatch_no }));
    void logInspDispatchPrint(d.id).catch(() => undefined);
  };

  return (
    <div className="space-y-3.5">
      {has('inspection.send.create') && (
        <>
          {basket.scanBox}
          {!rolls.length
            ? <section className={`${CARD} flex flex-wrap items-center justify-between gap-3 text-sm font-semibold text-[#68657A]`}>{t('send.scanFirst')} {basket.browseButton}</section>
            : (
              <section className={`${CARD} space-y-3`} data-testid="inspection-send-form">
                <div className="flex items-center justify-between gap-3"><h3 className={H3}>{t('rollsN', { n: rolls.length })} · <MixedQty meters={totals[0]} kg={totals[1]} /></h3>{basket.browseButton}</div>
                <ul className="max-h-96 divide-y divide-[#E5E3EB] overflow-auto">
                  {rolls.map((r) => (
                    <li key={r.id} className="flex items-center gap-2 py-2">
                      <LineTitle line={{ item_name: r.item_name ?? '', item_code: r.internal_code ?? null, color_name: r.color_name_ar ?? null, color_code: r.color_code ?? null, barcode: r.barcode, lot_no: r.lot_no ?? null }} />
                      <strong className="shrink-0"><Qty value={Number(r.length_m)} unit={r.entry_basis === 'WEIGHT' ? 'kg' : 'meter'} /></strong>
                      <button type="button" aria-label={t('remove')} title={t('remove')} disabled={busy} onClick={() => basket.remove(r.id)} className={ICON_BUTTON}><Trash2 className="h-4 w-4" /></button>
                    </li>
                  ))}
                </ul>
                <EntrySection testId="inspection-send-details" title={t('send.details')} hint={fmtDate(date)} hasValue={Boolean(reason || notes)}>
                  <div className="grid gap-3.5 sm:grid-cols-3">
                    <label className="block"><span className={entryLabelClass}>{t('date')}</span><DateInput value={date} max={todayYmd()} onChange={(e) => setDate(e.target.value)} className={entryFieldClass()} /></label>
                    <label className="block"><span className={entryLabelClass}>{t('reason')}</span><input value={reason} maxLength={300} onChange={(e) => setReason(e.target.value)} className={entryFieldClass()} /></label>
                    <label className="block"><span className={entryLabelClass}>{t('notes')}</span><input value={notes} maxLength={1000} onChange={(e) => setNotes(e.target.value)} className={entryFieldClass()} /></label>
                  </div>
                </EntrySection>
                <button type="button" data-testid="inspection-send" disabled={busy || basket.pending > 0} onClick={() => void send()} className={`${PRIMARY} !min-h-12 w-full`}>{busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />} {t('send.submit', { n: rolls.length })}</button>
              </section>
            )}
        </>
      )}

      <DispatchList list={list} title={t('send.listTitle')} onOpen={(r) => void show(r.id)} actions={(r) => (
        <RowActionsMenu testId="inspection-dispatch-actions" ariaLabel={t('actionsOf', { no: r.dispatch_no })} items={[
          { key: 'open', label: t('details'), icon: FileText, onClick: () => void show(r.id) },
          { key: 'history', label: t('history'), icon: History, onClick: () => setHistory(r) },
          ...(r.status === 'SENT' && has('inspection.send.delete') ? [{ key: 'void', label: t('send.void'), icon: Ban, danger: true, onClick: () => void voidIt(r) }] : []),
        ]} />
      )} />

      {open && (
        <SalesLineSheet title={`${open.dispatch_no} · ${fmtDate(open.movement_date)}`} testId="inspection-dispatch-detail" doneLabel={t('close')} onClose={() => setOpen(null)}>
          <div className="space-y-3">
            <p className="flex items-center justify-between gap-2 text-sm font-bold"><StatusBadge status={open.status} /><span>{t('rollsN', { n: open.totals.rolls })} · <MixedQty meters={open.totals.lengthSentM} kg={open.totals.kgSent} /></span></p>
            {(open.reason || open.notes) && <p className="break-words text-sm text-[#68657A]"><bdi>{[open.reason, open.notes].filter(Boolean).join(' · ')}</bdi></p>}
            <div className="flex flex-col gap-2 sm:flex-row"><button type="button" className={`${SECONDARY} flex-1`} onClick={() => print(open)}><Printer className="h-4 w-4" /> {t('printDispatch')}</button><StickerPrintButton className="flex-1" rollIds={open.lines.map((l) => l.roll_id)} /></div>
            <ul className="divide-y divide-[#E5E3EB]">
              {open.lines.map((l) => <li key={l.id} className="flex items-center gap-3 py-2"><LineTitle line={l} /><span className="shrink-0 space-y-1 text-end"><strong className="block"><Qty value={l.length_sent_m} unit={l.unit} /></strong><StatusBadge kind="line" status={l.line_status} /></span></li>)}
            </ul>
          </div>
        </SalesLineSheet>
      )}
      {history && <OperationHistoryModal title={t('historyOf', { no: history.dispatch_no })} load={() => inspDispatchHistory(history.id)} onClose={() => setHistory(null)} />}
    </div>
  );
};
