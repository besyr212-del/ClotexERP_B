import { useTranslation } from 'react-i18next';
import type { ServiceInvoiceDetail } from '../../lib/api/partyStatementsApi';
import { formatMoney2 } from '../../lib/statements/moneyRound';

const UNIT_KEYS: Record<string, string> = { METER: 'move.meter', KG: 'move.kg', ROLL: 'svc.rollUnit' };

/** أزرار فاتورة المصنعية داخل حركة كشف المورد. التعديل مالي، فلا يظهر مع إخفاء المبالغ. */
export const ServiceInvoiceActions = ({ invoice, open, hidden, onToggle, onEdit }: { invoice: ServiceInvoiceDetail; open: boolean; hidden: boolean; onToggle: () => void; onEdit: () => void }) => {
  const { t } = useTranslation('statements');
  return (
    <div className="mt-1 flex flex-wrap items-center gap-1.5 font-sans">
      <button type="button" data-testid="statement-expand-svc" aria-expanded={open} onClick={onToggle} className="min-h-9 rounded bg-indigo-50 px-2 text-xs font-bold text-indigo-700 hover:bg-indigo-100">{t(open ? 'svc.hide' : 'svc.show')}</button>
      {!hidden && <button type="button" data-testid="statement-edit-svc" onClick={onEdit} className="min-h-9 rounded bg-amber-50 px-2 text-xs font-bold text-amber-800 hover:bg-amber-100">{t('svc.edit')}</button>}
      {(invoice.revisionNo ?? 0) > 0 && <span data-testid="statement-svc-revised" className="rounded bg-amber-100 px-1.5 py-1 text-xs font-bold text-amber-800">{t('svc.revised', { count: invoice.revisionNo })}</span>}
    </div>
  );
};

/** بنود فاتورة المصنعية: جدول على الكمبيوتر، وبطاقات على الموبايل. */
export const ServiceInvoiceDetails = ({ invoice, hidden }: { invoice: ServiceInvoiceDetail; hidden: boolean }) => {
  const { t } = useTranslation('statements');
  const unit = (code: string | null | undefined) => (code && UNIT_KEYS[code] ? t(UNIT_KEYS[code]) : '');
  const money = (value: number) => <bdi dir="ltr">{formatMoney2(value)} {invoice.currency}</bdi>;
  return (
    <div data-testid="statement-svc-details" className="text-xs text-slate-700">
      <div className="mb-2 flex flex-wrap gap-x-4 gap-y-1">
        <span>{t('svc.invoice')}: <b><bdi dir="ltr">{invoice.invoiceNo}</bdi></b></span>
        <span>{t('svc.ref')}: <b><bdi dir="ltr">{invoice.supplierInvoiceNo}</bdi></b></span>
        {invoice.entryNo && <span>{t('svc.entry')}: <bdi dir="ltr">{invoice.entryNo}</bdi></span>}
        <span>{t('svc.date')}: <bdi dir="ltr">{invoice.supplierInvoiceDate}</bdi></span>
        {!hidden && (
          <>
            <span>{t('svc.sum')}: {money(invoice.subtotal)}</span>
            {invoice.discountAmount > 0 && <span>{t('svc.discount')}: {money(invoice.discountAmount)}</span>}
            {invoice.taxAmount > 0 && <span>{t('svc.tax')}: {money(invoice.taxAmount)}</span>}
            <span>{t('svc.netDue')}: <b>{money(invoice.total)}</b></span>
            {(invoice.revisionNo ?? 0) > 0 && (
              <span className="basis-full font-bold text-amber-800">
                {t('svc.current', {
                  total: formatMoney2(invoice.total),
                  list: (invoice.adjustments ?? []).map((a) => `${a.entryNo ?? ''} ${a.amount > 0 ? '+' : ''}${formatMoney2(a.amount)}`).join(' · '),
                })}
              </span>
            )}
          </>
        )}
      </div>
      <div className="space-y-2 md:hidden">
        {invoice.lines.map((l) => (
          <div key={l.lineId} className="space-y-0.5 rounded border border-slate-200 bg-slate-50 p-2">
            <div className="font-bold">{l.service} — {l.fabricName ?? '—'}</div>
            <div className="text-slate-600"><bdi dir="ltr">{l.jobNo}</bdi>{l.dyePaperNo ? ` · ${l.dyePaperNo}` : ''} · {l.designCode || l.internalCode || '—'} · {l.colors || '—'}</div>
            <div>{t('move.rolls', { count: l.rolls })} · <bdi dir="ltr">{l.qty.toLocaleString('en-US')}</bdi> {unit(l.pricingUnit)}{!hidden && <> × <bdi dir="ltr">{formatMoney2(l.unitPrice)}</bdi> = <b>{money(l.total)}</b></>}</div>
          </div>
        ))}
      </div>
      <div className="hidden overflow-x-auto md:block">
        <table className="w-full border border-slate-200 bg-white text-start">
          <thead className="bg-slate-100"><tr className="[&>th]:px-2 [&>th]:py-1.5 [&>th]:text-start">
            <th>{t('svc.receipt')}</th><th>{t('svc.fabric')}</th><th>{t('svc.design')}</th><th>{t('svc.color')}</th>
            <th>{t('svc.service')}</th><th>{t('svc.rollsCol')}</th><th>{t('svc.qty')}</th>
            {!hidden && <><th>{t('svc.price')}</th><th>{t('svc.sum')}</th></>}
          </tr></thead>
          <tbody className="divide-y divide-slate-100">
            {invoice.lines.map((l) => (
              <tr key={l.lineId} className="[&>td]:px-2 [&>td]:py-1.5">
                <td className="font-mono">{l.jobNo}{l.dyePaperNo ? ` · ${l.dyePaperNo}` : ''}</td>
                <td>{l.fabricName ?? '—'}</td>
                <td className="font-mono">{l.designCode || l.internalCode || '—'}</td>
                <td>{l.colors || '—'}{l.colorCodes ? ` (${l.colorCodes})` : ''}</td>
                <td className="font-bold">{l.service}</td>
                <td>{l.rolls}</td>
                <td><bdi dir="ltr">{l.qty.toLocaleString('en-US')}</bdi> {unit(l.pricingUnit)}</td>
                {!hidden && <><td><bdi dir="ltr">{formatMoney2(l.unitPrice)}</bdi></td><td>{money(l.total)}</td></>}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
};
