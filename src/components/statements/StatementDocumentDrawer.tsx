import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { Columns2 } from 'lucide-react';
import { splitView } from '../../lib/workspace/splitView';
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
    <SideDrawer title={<bdi dir="ltr">{source.documentNo}</bdi>} closeLabel={t('share.close')} testId="statement-document-drawer" footer={!amountsHidden && splitView.canOpenBeside() && (
      <button type="button" data-testid="statement-document-beside" onClick={() => { splitView.openBeside(sourceType === 'VOUCHER' ? `/bonds/records/${sourceId}` : `/invoices/statement/${sourceId}`); onClose(); }} className="inline-flex min-h-11 items-center gap-2 rounded-[9px] border border-[#E5E3EB] bg-white px-4 text-sm font-bold text-[#54349A] hover:bg-[#F1EDFA]">
        <Columns2 className="h-4 w-4" /> {t('actions.beside')}
      </button>
    )} widthClass="max-w-4xl" onClose={onClose}>
      {sourceType === 'VOUCHER'
        ? <BondDetails voucherId={sourceId} onClose={onClose} />
        : <InvoiceStatement invoiceId={sourceId} onClose={onClose} startWithoutAmounts={amountsHidden} />}
    </SideDrawer>
  );
};
