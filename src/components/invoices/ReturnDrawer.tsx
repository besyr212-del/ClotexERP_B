import { useEffect, useState } from 'react';
import { CheckCircle2, Loader2, MessageCircle, Pencil, Printer, Send } from 'lucide-react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import i18n from '../../i18n/config';
import { getReturn, type ReturnInvoiceDetail } from '../../lib/api/returnsApi';
import { sendTelegramDocument } from '../../lib/api/telegramApi';
import { fmtDateTime } from '../../lib/dateFormat';
import { arDocumentStatus } from '../../lib/i18n/arTerminology';
import { labelReturnType, labelSettlement, mapReturnToPrintableInvoice, originalInvoiceLabel, returnDocumentTitle } from '../../lib/invoices/returnDocument';
import { useStatementView } from '../../lib/invoices/useStatementView';
import { renderInvoiceStatementA4Html } from '../../lib/printing/renderInvoiceStatementA4';
import type { Invoice } from '../../types';
import { RowActionsMenu, type RowActionItem } from '../common/RowActionsMenu';
import { SideDrawer } from '../common/SideDrawer';
import { useToast } from '../NonBlockingToast';
import { A4PreviewModal } from '../printing/A4PreviewModal';
import { formatMoney, StatementMaterials, StatementRolls } from './StatementView';

const BTN = 'inline-flex min-h-11 flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-[9px] px-3 text-sm font-bold transition disabled:opacity-50';

/** معاينة المرتجع مع مشاركته وطباعته، دون مغادرة القائمة. */
export const ReturnDrawer = ({ returnId, showMoney: canPrice, busy, onClose, onConfirm, onRevise }: {
  returnId: string;
  showMoney: boolean;
  busy: boolean;
  onClose: () => void;
  onConfirm: (id: string) => void;
  onRevise: (id: string) => void;
}) => {
  const { t } = useTranslation('returns');
  const { showToast } = useToast();
  const [detail, setDetail] = useState<ReturnInvoiceDetail | null>(null);
  const [document, setDocument] = useState<Invoice | null>(null);
  const [failed, setFailed] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [telegramBusy, setTelegramBusy] = useState(false);
  const { summary, rowsByGroup } = useStatementView(document);

  useEffect(() => {
    let live = true;
    void getReturn(returnId)
      .then(({ data }) => { if (live) { setDetail(data); setDocument(mapReturnToPrintableInvoice(data)); } })
      .catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [returnId]);

  const showMoney = canPrice && !detail?.money_hidden;
  const isSales = detail?.return_type === 'SALES_RETURN';
  const partyName = detail?.customer_name || detail?.supplier_name || t('labels.returnPartyFallback');
  const currency = detail?.currency_code || 'USD';
  const amount = (value: string | number | null | undefined) => formatMoney(Number(value) || 0, currency);

  const buildHtml = () => {
    if (!detail || !document) return '';
    const reason = detail.reason?.trim();
    return renderInvoiceStatementA4Html({
      invoice: document,
      partyName,
      title: returnDocumentTitle(detail.return_type),
      subtitle: t('labels.printSubtitle', { reference: originalInvoiceLabel(detail), reasonSuffix: reason ? t('labels.printSubtitleReasonSuffix', { reason }) : '' }),
      invoiceTypeLabel: labelReturnType(detail.return_type),
      partyLabel: isSales ? t('labels.customerName') : t('labels.supplierName'),
      isDraft: detail.status === 'DRAFT',
      draftLabel: t('labels.draftUnconfirmed'),
      hideFinancialColumns: !showMoney,
    });
  };

  const messageLines = (partyKey: string) => {
    if (!detail) return [];
    const tw = (key: string, options: Record<string, unknown>) => i18n.t(`whatsapp.${key}`, { ns: 'terminology', ...options });
    return [
      returnDocumentTitle(detail.return_type),
      tw('returnNoLabel', { no: detail.return_no }),
      tw('dateLabel', { date: detail.return_date }),
      tw(partyKey, { party: partyName }),
      tw('invoiceRefLabel', { ref: originalInvoiceLabel(detail) }),
      showMoney ? tw('totalLabel', { amount: Number(detail.total_amount || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }), currency }) : '',
      detail.reason ? tw('reasonLabel', { reason: detail.reason }) : '',
    ].filter(Boolean);
  };

  const sendTelegram = async () => {
    if (!detail) return;
    const partyId = (isSales ? detail.customer_id : detail.supplier_id) || null;
    const title = returnDocumentTitle(detail.return_type);
    setTelegramBusy(true);
    try {
      await sendTelegramDocument({
        documentType: 'INVOICE',
        partyType: isSales ? 'customer' : 'supplier',
        partyId,
        targetType: isSales ? 'CUSTOMER' : 'SUPPLIER',
        targetId: partyId,
        message: [...messageLines(isSales ? 'customerLabel' : 'supplierLabel'), i18n.t('whatsapp.returnPdfAttached', { ns: 'terminology' })].join('\n'),
        pdfHtml: buildHtml(),
        fileName: `${`${title}_${detail.return_no}`.replace(/[\\/:*?"<>|]+/g, '_')}.pdf`,
        caption: `${title} PDF`,
        eventType: 'RETURN_INVOICE',
      });
      showToast({ type: 'success', message: t('toast.telegramSent') });
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : t('errors.sendTelegramFailed') });
    } finally {
      setTelegramBusy(false);
    }
  };

  const shareItems: RowActionItem[] = detail ? [
    { key: 'print', label: t('view.print'), icon: Printer, testId: 'return-print', onClick: () => setPreviewOpen(true) },
    { key: 'whatsapp', label: t('detail.shareWhatsApp'), icon: MessageCircle, onClick: () => { window.open(`https://wa.me/?text=${encodeURIComponent(messageLines('partyLabel').join('\n'))}`, '_blank', 'noopener,noreferrer'); } },
    ...(detail.status !== 'CANCELLED' ? [{ key: 'telegram', label: t('detail.telegramLabel'), icon: Send, disabled: telegramBusy, onClick: () => void sendTelegram() }] : []),
  ] : [];

  if (previewOpen && detail) {
    return (
      <A4PreviewModal
        open
        title={returnDocumentTitle(detail.return_type)}
        html={buildHtml()}
        pageSize="A4"
        fixedPageLayout
        defaultFileName={`${returnDocumentTitle(detail.return_type)}_${detail.return_no}`}
        onClose={() => setPreviewOpen(false)}
      />
    );
  }

  const facts: Array<[string, string]> = detail ? [
    [t('detail.settlement'), labelSettlement(detail.settlement_type || 'CREDIT_BALANCE')],
    ...(detail.reason ? [[t('detail.returnReason'), detail.reason] as [string, string]] : []),
    ...(detail.notes ? [[t('formModal.notesLabel'), detail.notes] as [string, string]] : []),
    ...(detail.posted_at ? [[t('view.confirmedAt'), fmtDateTime(new Date(detail.posted_at))] as [string, string]] : []),
    ...(detail.gl_journal ? [[t('detail.glEntry'), detail.gl_journal.entry_no] as [string, string]] : []),
    ...(detail.cancelled_at ? [[t('view.cancelledAt'), [fmtDateTime(new Date(detail.cancelled_at)), detail.cancellation_reason].filter(Boolean).join(' — ')] as [string, string]] : []),
  ] : [];
  const originalId = detail?.original_sales_invoice_id || detail?.original_purchase_invoice_id;

  return (
    <SideDrawer
      title={detail?.return_no ?? t('table.loading')}
      closeLabel={t('view.close')}
      testId="return-drawer"
      widthClass="max-w-xl"
      onClose={onClose}
      footer={detail && detail.status !== 'CANCELLED' && (detail.status === 'DRAFT' ? (
        <>
          <button type="button" disabled={busy} data-testid="return-confirm" onClick={() => onConfirm(returnId)} className={`${BTN} bg-[#54349A] text-white hover:bg-[#462A84]`}><CheckCircle2 className="h-4 w-4" /> {t('view.confirm')}</button>
          <Link to={`/invoices/returns/${returnId}/edit`} className={`${BTN} border border-[#E5E3EB] text-[#242333] hover:bg-[#F8F8FA]`}><Pencil className="h-4 w-4" /> {t('revise.button')}</Link>
        </>
      ) : showMoney && (
        <button type="button" disabled={busy} data-testid="return-revise" onClick={() => onRevise(returnId)} className={`${BTN} border border-[#E5E3EB] text-[#242333] hover:bg-[#F8F8FA]`}><Pencil className="h-4 w-4" /> {t('revise.button')}</button>
      ))}
    >
      {!detail || !document ? (
        <p className={`flex items-center gap-2 text-sm font-bold ${failed ? 'text-rose-700' : 'text-[#68657A]'}`}>{failed ? t('errors.loadFailedGeneric') : <><Loader2 className="h-4 w-4 animate-spin" /> {t('table.loading')}</>}</p>
      ) : (
        <div className="space-y-3.5">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="break-words text-xl font-extrabold text-[#242333]"><bdi>{partyName}</bdi></p>
              <p className="text-sm text-[#68657A]">{labelReturnType(detail.return_type)} · <bdi dir="ltr">{detail.return_date.slice(0, 10)}</bdi> · <b className="text-[#242333]">{arDocumentStatus(detail.status)}</b></p>
              <p className="text-sm text-[#68657A]">{t('view.fromInvoice')} {originalId
                ? <Link to={`/invoices/statement/${originalId}`} className="font-bold text-[#54349A] hover:underline"><bdi dir="ltr">{originalInvoiceLabel(detail)}</bdi></Link>
                : <bdi dir="ltr">{originalInvoiceLabel(detail)}</bdi>}</p>
            </div>
            <RowActionsMenu label={t('view.share')} ariaLabel={t('view.share')} items={shareItems} testId="return-share" />
          </div>
          <section className="rounded-xl border border-[#E5E3EB] p-3.5" data-testid="return-amounts">
            {showMoney && (
              <div className="mb-2 border-b border-[#E5E3EB] pb-2">
                <span className="block text-[13px] font-bold text-[#68657A]">{t('view.total')}</span>
                <strong className="text-[28px] font-extrabold leading-tight text-[#54349A]"><bdi dir="ltr" className="tabular-nums">{amount(detail.total_amount)}</bdi></strong>
                {Number(detail.discount_total) > 0 && <span className="block text-sm text-[#68657A]">{t('formModal.discountLabel')} <bdi dir="ltr">−{amount(detail.discount_total)}</bdi></span>}
                {Number(detail.tax_total) > 0 && <span className="block text-sm text-[#68657A]">{t('formModal.taxLabel')} <bdi dir="ltr">+{amount(detail.tax_total)}</bdi></span>}
              </div>
            )}
            <dl className="space-y-1 text-sm">
              {facts.map(([label, value]) => (
                <div key={label} className="flex justify-between gap-3"><dt className="shrink-0 text-[#68657A]">{label}</dt><dd className="min-w-0 break-words text-end font-bold text-[#242333]"><bdi>{value}</bdi></dd></div>
              ))}
            </dl>
          </section>
          <StatementMaterials summary={summary} currency={currency} showAmounts={showMoney} unknownWeightLabel="—" />
          <StatementRolls groups={rowsByGroup} currency={currency} showAmounts={showMoney} noteOf={(line) => line.note ?? ''} cardsOnly />
        </div>
      )}
    </SideDrawer>
  );
};
