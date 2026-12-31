import { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronDown, FileText, Loader2, Pencil, Tags } from 'lucide-react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { getSalesInvoice } from '../../lib/api/salesInvoicesApi';
import { displayStoredInvoiceNo, mapSalesInvoiceDetailToInvoice } from '../../lib/invoiceDbMappers';
import { useStatementView } from '../../lib/invoices/useStatementView';
import { useLiveRefresh } from '../../lib/liveSync';
import { arDocumentStatus } from '../../lib/i18n/arTerminology';
import type { Invoice } from '../../types';
import { usePermissions } from '../../hooks/usePermissions';
import { invoiceVoucherPath } from '../../lib/vouchers/invoiceVoucher';
import { SideDrawer } from '../common/SideDrawer';
import { InvoiceVoucherLink } from '../vouchers/InvoiceVoucherLink';
import { SalesInvoicePricingPanel } from '../sales/SalesInvoicePricingPanel';
import { StatementFinancialCard, StatementMaterials, StatementRolls } from './StatementView';

export type SalesDrawerMode = 'preview' | 'pricing' | 'auto';

const BTN = 'inline-flex min-h-11 flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-[9px] px-3 text-sm font-bold transition';
const PRIMARY = `${BTN} bg-[#54349A] text-white hover:bg-[#462A84]`;
const SECONDARY = `${BTN} border border-[#E5E3EB] bg-white text-[#242333] hover:bg-[#F8F8FA]`;

/** معاينة فاتورة بيع من القائمة، أو تسعير مسودتها، دون مغادرة القائمة. `auto` يفتح التسعير للمسودة والمعاينة لغيرها. */
export const SalesInvoiceDrawer = ({ invoiceId, initialMode, showMoney, canEdit, onClose, onChanged, onConfirm }: {
  invoiceId: string;
  initialMode: SalesDrawerMode;
  showMoney: boolean;
  canEdit: boolean;
  onClose: () => void;
  onChanged: () => void;
  onConfirm: (id: string, cashboxId?: string | null) => Promise<void>;
}) => {
  const { t } = useTranslation('salesList');
  const [invoice, setInvoice] = useState<Invoice | null>(null);
  const [failed, setFailed] = useState(false);
  const [mode, setMode] = useState(initialMode);
  const [showRolls, setShowRolls] = useState(false);
  const unsavedPrices = useRef(false);
  const { user } = usePermissions();
  const { summary, financialTotals, rowsByGroup } = useStatementView(invoice);

  const load = useCallback(async () => {
    try {
      const res = await getSalesInvoice(invoiceId);
      setInvoice(mapSalesInvoiceDetailToInvoice(res.data));
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, [invoiceId]);
  useEffect(() => { void load(); }, [load]);
  useLiveRefresh(['sales', 'pricing', 'reservations', 'inventory'], load);

  const isDraft = invoice?.documentStatus === 'DRAFT';
  const canPrice = isDraft && showMoney;
  const pricing = canPrice && mode !== 'preview';
  const invoiceNo = invoice ? displayStoredInvoiceNo(invoice.invoiceNumber) : '';
  const currency = invoice?.currency || 'USD';

  const close = () => {
    if (pricing && unsavedPrices.current && !window.confirm(t('preview.discard'))) return;
    onClose();
  };

  const footer = invoice && !pricing && (
    <>
      {canPrice && <button type="button" data-testid="drawer-pricing" onClick={() => setMode('pricing')} className={PRIMARY}><Tags className="h-4 w-4" /> {t('action.pricing')}</button>}
      <Link to={`/invoices/statement/${invoiceId}`} data-testid="drawer-statement" className={canPrice ? SECONDARY : PRIMARY}><FileText className="h-4 w-4" /> {t(isDraft ? 'action.draftStatement' : 'action.statement')}</Link>
      {showMoney && invoice.documentStatus === 'CONFIRMED' && Number(invoice.remainingAmount) > 0.005 && <InvoiceVoucherLink to={invoiceVoucherPath(user, 'customer', { partyId: invoice.partyId, invoiceNo: invoice.invoiceNumber, currency: invoice.currency })} side="customer" className={SECONDARY} />}
      {canEdit && invoice.documentStatus !== 'VOIDED' && <Link to={`/invoices/sales/${invoiceId}/edit`} className={SECONDARY}><Pencil className="h-4 w-4" /> {t('action.edit')}</Link>}
    </>
  );

  return (
    <SideDrawer
      title={pricing ? t('preview.pricingTitle', { no: invoiceNo }) : invoiceNo || t('loading')}
      closeLabel={t('preview.close')}
      testId="sales-drawer"
      widthClass={pricing ? 'max-w-5xl' : 'max-w-xl'}
      dismissOnBackdrop={!pricing}
      footer={footer}
      onClose={close}
    >
      {!invoice ? (
        failed
          ? <p className="flex items-center justify-between gap-3 rounded-xl border border-rose-200 bg-rose-50 p-3 text-sm font-bold text-rose-700">{t('preview.failed')} <button type="button" onClick={() => void load()} className="min-h-11 underline underline-offset-4">{t('retry')}</button></p>
          : <p className="flex items-center gap-2 text-sm text-[#68657A]"><Loader2 className="h-4 w-4 animate-spin" /> {t('loading')}</p>
      ) : pricing ? (
        <div className="-m-4" onInput={() => { unsavedPrices.current = true; }}>
          <SalesInvoicePricingPanel
            invoiceId={invoiceId}
            canConfirm
            onChanged={() => { unsavedPrices.current = false; onChanged(); }}
            onConfirm={async (id, cashboxId) => { await onConfirm(id, cashboxId); onClose(); }}
          />
        </div>
      ) : (
        <div className="space-y-3.5">
          <div>
            <p className="break-words text-xl font-extrabold text-[#242333]"><bdi>{invoice.partyDisplayName || '—'}</bdi></p>
            <p className="text-sm text-[#68657A]"><bdi dir="ltr">{invoice.date.slice(0, 10)}</bdi>{invoice.warehouse && <> · <bdi>{invoice.warehouse}</bdi></>} · <b className="text-[#242333]">{arDocumentStatus(invoice.documentStatus)}</b></p>
          </div>
          {showMoney && financialTotals && (
            <StatementFinancialCard
              invoice={invoice}
              currency={currency}
              paymentCode={invoice.paymentStatus ?? invoice.status}
              amounts={{ ...financialTotals, totalUsd: invoice.totalAmountUsd, paidUsd: invoice.paidAmountUsd, remainingUsd: invoice.remainingAmountUsd, exchangeRateToUsd: invoice.exchangeRateToUsd ?? 0 }}
            />
          )}
          <StatementMaterials summary={summary} currency={currency} showAmounts={showMoney} shownTotal={showMoney ? financialTotals?.total : undefined} />
          {invoice.notes?.trim() && <p className="whitespace-pre-line break-words rounded-xl border border-[#E5E3EB] p-3.5 text-sm text-[#242333]">{invoice.notes.trim()}</p>}
          {showRolls
            ? <StatementRolls groups={rowsByGroup} currency={currency} showAmounts={showMoney} noteOf={(line) => line.note ?? ''} cardsOnly />
            : invoice.items.length > 0 && <button type="button" data-testid="drawer-show-rolls" onClick={() => setShowRolls(true)} className={`${SECONDARY} w-full`}>{t('preview.showRolls', { n: invoice.items.length })} <ChevronDown className="h-4 w-4" /></button>}
        </div>
      )}
    </SideDrawer>
  );
};
