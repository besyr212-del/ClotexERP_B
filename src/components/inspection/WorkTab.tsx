import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowRight, Check, ClipboardList, FileText, History, Loader2, PackageCheck, Printer, Undo2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { usePermissions } from '../../hooks/usePermissions';
import * as A from '../../lib/api/stockCutInspectionApi';
import { fmtDate } from '../../lib/dateFormat';
import { openDocumentPrintWindow } from '../../lib/printing/documentPrint';
import { renderInspectionReceiptHtml } from '../../lib/printing/renderStockInspectionDocs';
import { playWarningBeep } from '../../lib/rollScan';
import { useScanQueue } from '../../lib/useScanQueue';
import { OperationHistoryModal } from '../common/OperationHistoryModal';
import { RowActionsMenu } from '../common/RowActionsMenu';
import { MixedQty, Qty } from '../inventory/Qty';
import { CARD, H3, ICON_BUTTON, messageOf, PRIMARY, SECONDARY } from '../inventory/screenUi';
import { SalesLineSheet, SalesScanBox } from '../invoices/SalesEntryLayout';
import { useToast } from '../NonBlockingToast';
import { DispatchList, ReceiptList, useDispatchList } from './InspectionLists';
import { barcodeOf, LineResult, LineTitle, StatusBadge, type Ask } from './inspectionUi';
import { ResultSheet } from './ResultSheet';
import { StickerPrintButton } from './StickerPrintButton';

/** شاشة الفاحص: استلام الأتواب بالمسح، تسجيل نتيجة كل توب، ثم إيصال الاستلام من الفحص. */
export const WorkTab = ({ ask, enums }: { ask: Ask; enums: A.InspEnums | null }) => {
  const { t } = useTranslation('inspection');
  const { t: tEntry } = useTranslation('invoices');
  const { showToast } = useToast();
  const { has } = usePermissions();
  const canWork = has('inspection.work.create');
  const list = useDispatchList('inspection-work');
  const [receipts, setReceipts] = useState<A.InspReceiptRow[] | null>(null);
  const [receiptsError, setReceiptsError] = useState('');
  const [dispatch, setDispatch] = useState<A.InspDispatch | null>(null);
  const [types, setTypes] = useState<A.DefectType[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [resultLine, setResultLine] = useState<A.InspLine | null>(null);
  const [receipt, setReceipt] = useState<A.InspReceipt | null>(null);
  const [history, setHistory] = useState<A.InspReceiptRow | null>(null);
  const [busy, setBusy] = useState('');
  const [receiptKey, setReceiptKey] = useState(A.newRequestKey);
  const scanRef = useRef<HTMLInputElement>(null);

  const loadReceipts = useCallback(async () => {
    try { setReceipts(await A.listInspReceipts('', list.dateSort)); setReceiptsError(''); } catch (e) { setReceiptsError(messageOf(e, t('loadFailed'))); }
  }, [list.dateSort, t]);
  useEffect(() => { void loadReceipts(); }, [loadReceipts]);
  useEffect(() => { void A.defectTypes().then(setTypes).catch(() => undefined); }, []);

  const fail = (e: unknown) => showToast({ type: 'error', message: messageOf(e, t('failed')) });
  const openDispatch = async (id: string) => { try { setDispatch(await A.getInspDispatch(id)); setSelected(new Set()); } catch (e) { fail(e); } };
  const refresh = async () => { if (dispatch) setDispatch(await A.getInspDispatch(dispatch.id)); void list.load(); void loadReceipts(); };
  /** ينفّذ عملية واحدة في كل مرة ثم يحدّث الإرسالية. */
  const run = async (key: string, fn: () => Promise<string>) => {
    if (busy) return false;
    setBusy(key);
    try {
      showToast({ type: 'success', message: await fn() });
      await refresh();
      return true;
    } catch (e) {
      fail(e);
      return false;
    } finally {
      setBusy('');
    }
  };

  const scan = useScanQueue(async (raw) => {
    const barcode = barcodeOf(raw);
    if (!dispatch || !barcode) return { ok: false, message: raw.trim() ? tEntry('entry.scanUnsupported') : '' };
    try {
      await A.receiveInsp(dispatch.id, { barcodes: [barcode] });
    } catch (e) {
      playWarningBeep();
      return { ok: false, message: tEntry('entry.scanRejected', { barcode, reason: messageOf(e, t('failed')) }) };
    }
    await refresh().catch(fail);
    return { ok: true, message: t('work.received', { barcode }) };
  }, (raw) => tEntry('entry.scanConnection', { barcode: raw }));

  const record = async (line: A.InspLine, body: A.ResultInput) => {
    const ok = await run(line.id, async () => {
      const r = await A.recordInspResult(line.id, body);
      return [t('work.recorded', { barcode: r.barcode }), r.newBarcodes.length ? t('work.newBarcodes', { list: r.newBarcodes.join('، ') }) : ''].filter(Boolean).join(' · ');
    });
    if (ok) setResultLine(null);
  };
  const reset = async (line: A.InspLine) => {
    const why = await ask(t('work.resetAsk', { barcode: line.barcode }));
    if (!why) return;
    await run(line.id, async () => { await A.resetInspResult(line.id, why); return t('work.resetDone'); });
    setSelected((cur) => new Set([...cur].filter((id) => id !== line.id)));
  };
  const openReceipt = async (id: string) => { try { setReceipt(await A.getInspReceipt(id)); } catch (e) { fail(e); } };
  const makeReceipt = async (lineIds: string[]) => {
    if (!dispatch) return;
    const ok = await run('receipt', async () => {
      const r = await A.createInspReceipt({ dispatchId: dispatch.id, lineIds, requestKey: receiptKey });
      setReceiptKey(A.newRequestKey());
      await openReceipt(r.id);
      return t('work.receiptMade', { no: r.receiptNo });
    });
    if (ok) setSelected(new Set());
  };
  const submit = async (r: A.InspReceipt) => {
    if (await run('submit', async () => { await A.submitInspReceipt(r.id); return t('work.submitted', { no: r.receipt_no }); })) setReceipt(null);
  };
  const printReceipt = (r: A.InspReceipt) => {
    openDocumentPrintWindow(renderInspectionReceiptHtml(r, enums?.results ?? {}), t('work.printTitle', { no: r.receipt_no }));
    void A.logInspReceiptPrint(r.id).catch(() => undefined);
  };

  const inspected = dispatch?.lines.filter((l) => l.line_status === 'INSPECTED') ?? [];
  const awaiting = dispatch?.lines.filter((l) => l.line_status === 'SENT').length ?? 0;
  const chosen = inspected.filter((l) => selected.has(l.id)).map((l) => l.id);
  const canSubmit = receipt && (receipt.status === 'DRAFT' || receipt.status === 'RETURNED') && canWork;

  return (
    <div className="space-y-3.5">
      {!dispatch && (
        <>
          <DispatchList list={list} hideVoid title={t('work.listTitle')} onOpen={(r) => void openDispatch(r.id)} />
          <ReceiptList rows={receipts} error={receiptsError} title={t('work.receiptsTitle')} empty={t('noReceipts')} onOpen={(r) => void openReceipt(r.id)} actions={(r) => (
            <RowActionsMenu ariaLabel={t('actionsOf', { no: r.receipt_no })} items={[
              { key: 'open', label: t('details'), icon: FileText, onClick: () => void openReceipt(r.id) },
              { key: 'history', label: t('history'), icon: History, onClick: () => setHistory(r) },
            ]} />
          )} />
        </>
      )}

      {dispatch && (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" data-testid="inspection-back" aria-label={t('back')} title={t('back')} onClick={() => setDispatch(null)} className={ICON_BUTTON}><ArrowRight className="h-5 w-5 ltr:rotate-180" /></button>
            <div className="min-w-0 flex-1"><h3 className={H3}><bdi dir="ltr">{dispatch.dispatch_no}</bdi> <StatusBadge status={dispatch.status} /></h3><p className="text-sm text-[#68657A]">{t('rollsN', { n: dispatch.totals.rolls })} · <MixedQty meters={dispatch.totals.lengthSentM} kg={dispatch.totals.kgSent} /> · <bdi dir="ltr">{fmtDate(dispatch.movement_date)}</bdi></p></div>
            <StickerPrintButton label={t('allStickers')} rollIds={[...new Set(dispatch.lines.flatMap((l) => [l.roll_id, ...l.pieces.map((p) => p.roll_id)]))]} />
          </div>
          {canWork && awaiting > 0 && (
            <>
              <SalesScanBox inputRef={scanRef} onScan={scan.enqueue} pending={scan.pending} stockLoading={false} disabled={false} />
              <button type="button" data-testid="receive-all" disabled={Boolean(busy)} onClick={() => void run('receive', async () => { const r = await A.receiveInsp(dispatch.id, { all: true }); return t('work.receivedN', { n: r.received }); })} className={`${SECONDARY} w-full`}>{busy === 'receive' ? <Loader2 className="h-4 w-4 animate-spin" /> : <PackageCheck className="h-4 w-4" />} {t('work.receiveAll', { n: awaiting })}</button>
            </>
          )}
          <section className={`${CARD} !p-0`}>
            <ul className="divide-y divide-[#E5E3EB]">
              {dispatch.lines.map((l) => (
                <li key={l.id} data-testid="inspection-line" className="space-y-2 px-3.5 py-3">
                  <div className="flex items-start gap-3">
                    {l.line_status === 'INSPECTED' && canWork && <input type="checkbox" aria-label={t('work.pick', { barcode: l.barcode })} className="mt-0.5 h-5 w-5 shrink-0 accent-[#54349A]" checked={selected.has(l.id)} onChange={(e) => setSelected((cur) => { const next = new Set(cur); if (e.target.checked) next.add(l.id); else next.delete(l.id); return next; })} />}
                    <LineTitle line={l} />
                    <span className="shrink-0 space-y-1 text-end"><strong className="block text-base"><Qty value={l.length_sent_m} unit={l.unit} /></strong><StatusBadge kind="line" status={l.line_status} /></span>
                  </div>
                  <LineResult line={l} />
                  {l.line_status === 'RECEIVED' && canWork && (
                    <div className="flex gap-2">
                      <button type="button" data-testid="line-ok" disabled={Boolean(busy)} onClick={() => void record(l, { resultCode: 'OK' })} className={`${SECONDARY} flex-1 !border-emerald-200 !text-emerald-800`}>{busy === l.id ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />} {t('work.ok')}</button>
                      <button type="button" data-testid="line-result" disabled={Boolean(busy)} onClick={() => setResultLine(l)} className={`${SECONDARY} flex-1`}><ClipboardList className="h-4 w-4" /> {t('work.other')}</button>
                    </div>
                  )}
                  {l.line_status === 'INSPECTED' && has('inspection.work.edit') && <button type="button" data-testid="line-reset" disabled={Boolean(busy)} onClick={() => void reset(l)} className="inline-flex min-h-10 items-center gap-1.5 text-sm font-bold text-[#54349A] disabled:opacity-50"><Undo2 className="h-4 w-4" /> {t('work.reset')}</button>}
                </li>
              ))}
            </ul>
          </section>
          {canWork && inspected.length > 0 && (
            <button type="button" data-testid="make-receipt" disabled={Boolean(busy)} onClick={() => void makeReceipt(chosen.length ? chosen : inspected.map((l) => l.id))} className={`${PRIMARY} !min-h-12 w-full`}>{busy === 'receipt' && <Loader2 className="h-4 w-4 animate-spin" />} {t(chosen.length ? 'work.makeReceipt' : 'work.makeReceiptAll', { n: chosen.length || inspected.length })}</button>
          )}
        </>
      )}

      {resultLine && <ResultSheet key={resultLine.id} line={resultLine} types={types} busy={Boolean(busy)} onSave={(body) => void record(resultLine, body)} onClose={() => setResultLine(null)} />}
      {receipt && (
        <SalesLineSheet title={receipt.receipt_no} testId="inspection-receipt-detail" doneLabel={t(canSubmit ? 'work.submit' : 'close')} doneDisabled={busy === 'submit'} onDone={canSubmit ? () => void submit(receipt) : undefined} onClose={() => setReceipt(null)}>
          <div className="space-y-3">
            <p className="flex items-center justify-between gap-2 text-sm font-bold"><StatusBadge kind="receipt" status={receipt.status} /><span>{t('rollsN', { n: receipt.totals.rolls })} · <bdi dir="ltr">{receipt.dispatch_no}</bdi></span></p>
            {receipt.return_reason && <p className="break-words rounded-lg bg-rose-50 px-3 py-2 text-sm font-bold text-rose-700">{t('returnReason')} <bdi>{receipt.return_reason}</bdi></p>}
            <ReceiptTotals receipt={receipt} />
            <div className="flex flex-col gap-2 sm:flex-row"><button type="button" className={`${SECONDARY} flex-1`} onClick={() => printReceipt(receipt)}><Printer className="h-4 w-4" /> {t('printReceipt')}</button><StickerPrintButton className="flex-1" rollIds={[...new Set(receipt.lines.flatMap((l) => l.pieces.map((p) => p.roll_id)))]} onPrinted={() => A.logInspReceiptPrint(receipt.id)} /></div>
            <ul className="divide-y divide-[#E5E3EB]">{receipt.lines.map((l) => <li key={l.id} className="space-y-1 py-2"><div className="flex items-start gap-3"><LineTitle line={l} /><strong className="shrink-0"><Qty value={l.length_sent_m} unit={l.unit} /></strong></div><LineResult line={l} /></li>)}</ul>
          </div>
        </SalesLineSheet>
      )}
      {history && <OperationHistoryModal title={t('historyOf', { no: history.receipt_no })} load={() => A.inspReceiptHistory(history.id)} onClose={() => setHistory(null)} />}
    </div>
  );
};

/** سليم ومعيب وفرق غير مفسَّر، بالأمتار والكيلو منفصلين. */
export const ReceiptTotals = ({ receipt }: { receipt: A.InspReceipt }) => {
  const { t } = useTranslation('inspection');
  const x = receipt.totals;
  const cells: Array<[string, number, number | undefined, string]> = [['good', x.lengthGoodM, x.kgGood, 'text-emerald-700'], ['defect', x.defectM, x.kgDefect, 'text-rose-700'], ['variance', x.varianceM, x.kgVariance, 'text-[#242333]']];
  return (
    <dl className="grid grid-cols-3 gap-2 rounded-xl bg-[#F8F8FA] p-3 text-sm">
      {cells.map(([key, m, kg, tone]) => <div key={key} className="min-w-0"><dt className="font-bold text-[#68657A]">{t(key)}</dt><dd className={`flex flex-wrap font-extrabold ${tone}`}><MixedQty meters={m} kg={kg} /></dd></div>)}
    </dl>
  );
};
