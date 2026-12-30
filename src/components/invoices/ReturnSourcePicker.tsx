import { useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { listEligiblePurchaseInvoices, listEligibleSalesInvoices, type CutPieceScanHint, type ReturnType } from '../../lib/api/returnsApi';
import { SideDrawer } from '../common/SideDrawer';
import { entryFieldClass } from './SalesEntryLayout';
import { formatMoney } from './StatementView';

export interface ReturnSourceInvoice { id: string; no: string; date: string; partyId: string; partyName: string; amount: number; currency: string }

const LIMIT = 50;

/** الفواتير المؤكدة القابلة للإرجاع، بالبحث برقم الفاتورة أو بباركود توب منها. */
export const findReturnSources = async (type: ReturnType, search: string, partyId: string): Promise<{ rows: ReturnSourceInvoice[]; total: number; cutPieceHint?: CutPieceScanHint }> => {
  const query = { search: search.trim() || undefined, pageSize: LIMIT };
  if (type === 'SALES_RETURN') {
    const { data, total, cut_piece_hint } = await listEligibleSalesInvoices({ ...query, customerId: partyId || undefined });
    return {
      total,
      rows: data.map((r) => ({ id: r.id, no: r.invoice_no, date: r.invoice_date, partyId: r.customer_id, partyName: r.customer_name ?? '', amount: Number(r.total_amount) || 0, currency: r.currency_code })),
      ...(cut_piece_hint ? { cutPieceHint: cut_piece_hint } : {}),
    };
  }
  const { data, total } = await listEligiblePurchaseInvoices({ ...query, supplierId: partyId || undefined });
  return { total, rows: data.map((r) => ({ id: r.id, no: r.invoice_no, date: r.invoice_date, partyId: r.supplier_id, partyName: r.supplier_name ?? '', amount: Number(r.total_amount) || 0, currency: r.currency_code })) };
};

export const ReturnSourcePicker = ({ type, partyId, currentId, showMoney, onPick, onClose }: {
  type: ReturnType;
  partyId: string;
  currentId: string;
  showMoney: boolean;
  onPick: (invoice: ReturnSourceInvoice) => void;
  onClose: () => void;
}) => {
  const { t } = useTranslation('returns');
  const [search, setSearch] = useState('');
  const [found, setFound] = useState<{ rows: ReturnSourceInvoice[]; total: number; cutPieceHint?: CutPieceScanHint } | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    const timer = window.setTimeout(() => {
      void findReturnSources(type, search, partyId)
        .then((result) => { if (live) { setFound(result); setFailed(false); } })
        .catch(() => { if (live) setFailed(true); });
    }, 250);
    return () => { live = false; window.clearTimeout(timer); };
  }, [type, search, partyId]);

  return (
    <SideDrawer title={t(type === 'SALES_RETURN' ? 'form.pickSales' : 'form.pickPurchase')} closeLabel={t('view.close')} testId="return-source-drawer" onClose={onClose}>
      <input data-autofocus type="search" className={entryFieldClass()} placeholder={t('form.pickPlaceholder')} aria-label={t('form.pickPlaceholder')} value={search} onChange={(e) => setSearch(e.target.value)} />
      {failed ? <p className="py-6 text-sm font-bold text-rose-700">{t('errors.loadFailedGeneric')}</p>
        : !found ? <p className="flex items-center gap-2 py-6 text-sm text-[#68657A]"><Loader2 className="h-4 w-4 animate-spin" /> {t('table.loading')}</p>
          : found.rows.length === 0 ? (
            found.cutPieceHint
              ? <p data-testid="return-source-cut-hint" className="mt-3 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm font-bold text-amber-900">{t('form.scanOriginalCutRoll', { original: found.cutPieceHint.original_barcode, cut: found.cutPieceHint.cut_barcodes.join(' / ') })}</p>
              : <p className="py-6 text-sm font-semibold text-[#68657A]">{t('form.pickEmpty')}</p>
          )
            : (
              <ul className="mt-2 divide-y divide-[#E5E3EB]">
                {found.rows.map((row) => (
                  <li key={row.id}>
                    <button type="button" data-testid="return-source-row" aria-current={row.id === currentId || undefined} onClick={() => onPick(row)} className={`grid w-full grid-cols-[minmax(0,1fr)_auto] gap-x-3 rounded-lg px-2 py-2.5 text-start hover:bg-[#F8F8FA] ${row.id === currentId ? 'bg-[#F1EDFA]' : ''}`}>
                      <span className="min-w-0 break-words font-bold text-[#242333]"><bdi>{row.partyName || '—'}</bdi></span>
                      {showMoney ? <bdi dir="ltr" className="whitespace-nowrap font-bold tabular-nums">{formatMoney(row.amount, row.currency)}</bdi> : <span />}
                      <span className="text-sm text-[#68657A]"><bdi dir="ltr" className="font-bold text-[#54349A]">{row.no}</bdi> · <bdi dir="ltr">{row.date.slice(0, 10)}</bdi></span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
      {found && found.total > found.rows.length && <p className="py-2 text-sm text-[#68657A]">{t('form.pickMore', { n: found.rows.length, total: found.total })}</p>}
    </SideDrawer>
  );
};
