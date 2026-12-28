import { useEffect, useState } from 'react';
import { Loader2, Search } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { inspReport, trackRollApi, type InspReport, type InspReportRow } from '../../lib/api/stockCutInspectionApi';
import { fmtDate, fmtDateTime } from '../../lib/dateFormat';
import { barcodeOf } from './inspectionUi';
import { DateInput } from '../common/DateInput';
import { MixedQty, Qty } from '../inventory/Qty';
import { CARD, H3, messageOf, PRIMARY, SECONDARY } from '../inventory/screenUi';
import { entryFieldClass, entryLabelClass } from '../invoices/SalesEntryLayout';
import { useToast } from '../NonBlockingToast';

const Stat = ({ label, children }: { label: string; children: React.ReactNode }) => <div className="min-w-0 rounded-xl bg-[#F8F8FA] p-3"><dt className="text-[13px] font-bold text-[#68657A]">{label}</dt><dd className="flex flex-wrap text-lg font-extrabold text-[#242333]">{children}</dd></div>;

const Group = ({ title, rows, prefix }: { title: string; rows: InspReportRow[]; prefix?: string }) => {
  const { t } = useTranslation('inspection');
  return (
    <div className="min-w-0">
      <h4 className="font-bold text-[#242333]">{title}</h4>
      {!rows.length && <p className="py-2 text-sm text-[#68657A]">{t('reports.none')}</p>}
      <ul className="divide-y divide-[#E5E3EB] text-sm">{rows.map((r) => <li key={r.code ?? r.name} className="flex items-baseline justify-between gap-3 py-2"><span className="min-w-0 break-words"><bdi>{prefix && r.code ? t(`${prefix}_${r.code}`, { defaultValue: r.name }) : r.name}</bdi> <span className="text-[#68657A]">({r.rolls})</span></span><strong className="shrink-0"><MixedQty meters={r.meters} kg={r.kg} /></strong></li>)}</ul>
    </div>
  );
};

/** ملخص الفحص بين تاريخين، وتتبّع توب بباركوده. */
export const ReportsTab = () => {
  const { t } = useTranslation('inspection');
  const { showToast } = useToast();
  const [q, setQ] = useState({ from: '', to: '' });
  const [report, setReport] = useState<InspReport | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [code, setCode] = useState('');
  const [track, setTrack] = useState<Awaited<ReturnType<typeof trackRollApi>> | null>(null);
  const run = async () => {
    setBusy(true);
    try { setReport(await inspReport(q)); setError(''); } catch (e) { setError(messageOf(e, t('loadFailed'))); } finally { setBusy(false); }
  };
  useEffect(() => { void run(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, []);
  const follow = async () => {
    const barcode = barcodeOf(code);
    if (!barcode) return;
    try { setTrack(await trackRollApi(barcode)); } catch (e) { setTrack(null); showToast({ type: 'error', message: messageOf(e, t('loadFailed')) }); }
  };
  const x = report?.totals ?? {};
  const pair = (key: string) => <MixedQty meters={x[`${key}_meters`] ?? 0} kg={x[`${key}_kg`]} />;
  return (
    <div className="space-y-3.5">
      <section className={`${CARD} space-y-3.5`} data-testid="inspection-report">
        <div className="grid grid-cols-2 items-end gap-3 sm:flex">
          <label className="block"><span className={entryLabelClass}>{t('reports.from')}</span><DateInput value={q.from} onChange={(e) => setQ({ ...q, from: e.target.value })} className={entryFieldClass()} /></label>
          <label className="block"><span className={entryLabelClass}>{t('reports.to')}</span><DateInput value={q.to} onChange={(e) => setQ({ ...q, to: e.target.value })} className={entryFieldClass()} /></label>
          <button type="button" disabled={busy} onClick={() => void run()} className={`${PRIMARY} col-span-2`}>{busy && <Loader2 className="h-4 w-4 animate-spin" />} {t('reports.show')}</button>
        </div>
        {error && <p role="alert" className="rounded-lg bg-rose-50 p-3 text-sm font-bold text-rose-700">{error}</p>}
        {report && (
          <>
            <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              <Stat label={t('reports.sentRolls')}>{x.rolls_sent}</Stat>
              <Stat label={t('reports.inspected')}>{x.rolls_inspected}</Stat>
              <Stat label={t('reports.notReturned')}>{x.rolls_not_returned}</Stat>
              <Stat label={t('reports.pendingReceipts')}>{x.receipts_pending_approval}</Stat>
              <Stat label={t('reports.sentMeters')}><Qty value={x.meters_sent} /></Stat>
              <Stat label={t('reports.sentWeight')}><Qty value={x.kg_sent} unit="kg" /></Stat>
              <Stat label={t('good')}>{pair('good')}</Stat>
              <Stat label={t('defect')}>{pair('defect')}</Stat>
              <Stat label={t('reports.defectPct')}><bdi dir="ltr">{x.defect_pct}%</bdi>{x.defect_pct_kg > 0 && <span>&nbsp;· <bdi dir="ltr">{x.defect_pct_kg}%</bdi> {t('reports.ofKg')}</span>}</Stat>
              <Stat label={t('variance')}>{pair('variance')}</Stat>
              <Stat label={t('fate_SECOND_GRADE')}>{pair('second_grade')}</Stat>
              <Stat label={t('fate_REWORK')}>{pair('rework')}</Stat>
              <Stat label={t('reports.pendingDecision')}>{x.defective_pending_decision}</Stat>
            </dl>
            <div className="grid gap-4 sm:grid-cols-3"><Group title={t('reports.byDefect')} rows={report.byDefect} /><Group title={t('reports.byResponsible')} rows={report.byResponsible} prefix="responsible" /><Group title={t('reports.bySource')} rows={report.bySource} prefix="source" /></div>
          </>
        )}
      </section>
      <section className={`${CARD} space-y-3`} data-testid="inspection-track">
        <h3 className={H3}>{t('reports.track')}</h3>
        <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); void follow(); }}><input type="search" enterKeyHint="search" dir="ltr" aria-label={t('reports.barcode')} placeholder={t('reports.barcode')} value={code} onChange={(e) => setCode(e.target.value)} className={`${entryFieldClass()} sm:!w-80`} /><button type="submit" className={SECONDARY}><Search className="h-4 w-4" /> {t('reports.follow')}</button></form>
        {track && (
          <div className="space-y-2 text-sm">
            <p className="flex items-baseline justify-between gap-3 text-base"><bdi className="min-w-0 break-words font-bold text-[#242333]">{track.roll.item_name} {track.roll.color_name}</bdi><strong><Qty value={track.roll.len} unit={track.roll.unit} /></strong></p>
            <p className="text-[#68657A]"><bdi dir="ltr" className="font-bold">{track.roll.barcode}</bdi> · <span className="font-bold text-[#54349A]">{t(`state_${track.state}`, { defaultValue: track.stateLabel })}</span>{track.roll.warehouse_name && <> · <bdi>{track.roll.warehouse_name}</bdi></>}</p>
            {track.inspections.map((i, k) => <p key={k}>{t('reports.inspection')} <bdi dir="ltr">{i.dispatch_no}{i.receipt_no ? ` / ${i.receipt_no}` : ''}</bdi> · {t(`status_${i.line_status}`, { defaultValue: i.line_status })}{i.result_code && <> · {t(`result_${i.result_code}`, { defaultValue: i.result_code })}</>}</p>)}
            {track.stockCuts.map((s, k) => <p key={k}>{t('reports.stockCut')} <bdi dir="ltr">{s.dispatch_no}</bdi></p>)}
            <ul className="divide-y divide-[#E5E3EB] rounded-xl border border-[#E5E3EB] px-3">
              {track.movements.map((m, i) => (
                <li key={i} className="flex items-start justify-between gap-3 py-2"><span className="min-w-0 break-words"><bdi>{m.notes || m.movement_type}</bdi><span className="block text-[#68657A]"><bdi dir="ltr" title={fmtDate(m.created_at)}>{fmtDateTime(new Date(m.created_at))}</bdi>{m.reference_no && <> · <bdi dir="ltr">{m.reference_no}</bdi></>}</span></span>{m.delta !== 0 && m.delta !== null && <strong className="shrink-0"><Qty value={m.delta} unit={track.roll.unit} /></strong>}</li>
              ))}
            </ul>
          </div>
        )}
      </section>
    </div>
  );
};
