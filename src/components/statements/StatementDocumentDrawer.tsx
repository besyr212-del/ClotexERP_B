import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { SideDrawer } from '../common/SideDrawer';
import { ReturnDrawer } from '../invoices/ReturnDrawer';
import { BondDetails } from '../../pages/BondDetails';
import { InvoiceStatement } from '../../pages/invoices/InvoiceStatement';

export interface StatementSource { sourceType?: string; sourceId?: string; documentNo: string }

const INVOICES = new Set(['SALES_INVOICE', 'PURCHASE_INVOICE']);
/** السند كله مبالغ، فلا يُفتح والمبالغ مخفية. */
export const canOpenStatementSource = ({ sourceType = '', sourceId }: { sourceType?: string; sourceId?: string }, amountsHidden: boolean) =>
  Boolean(sourceId) && (INVOICES.has(sourceType) || sourceType === 'RETURN_INVOICE' || (sourceType === 'VOUCHER' && !amountsHidden));

/** مستند الحركة فوق الكشف: يُغلق فيبقى الكشف على فلاتره ومكانه. */
export const StatementDocumentDrawer = ({ source, amountsHidden, onClose }: { source: StatementSource; amountsHidden: boolean; onClose: () => void }) => {
  const { t } = useTranslation('statements');
  const navigate = useNavigate();
  const { sourceType = '', sourceId = '' } = source;
  if (sourceType === 'RETURN_INVOICE') {
    const toReturns = () => navigate(`/invoices/returns?open=${sourceId}`);
    return <ReturnDrawer returnId={sourceId} showMoney={!amountsHidden} busy={false} onClose={onClose} onConfirm={toReturns} onRevise={toReturns} />;
  }
  if (!canOpenStatementSource(source, amountsHidden)) return null;
  return (
    <SideDrawer title={<bdi dir="ltr">{source.documentNo}</bdi>} closeLabel={t('share.close')} testId="statement-document-drawer" widthClass="max-w-4xl" onClose={onClose}>
      {sourceType === 'VOUCHER'
        ? <BondDetails voucherId={sourceId} onClose={onClose} />
        : <InvoiceStatement invoiceId={sourceId} onClose={onClose} startWithoutAmounts={amountsHidden} />}
    </SideDrawer>
  );
};
