import { Fragment, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { statementRowTintClass, type AccountStatementDisplayRow } from '../../lib/customerStatementInvoiceDetails';
import { unconvertedMovements } from '../../lib/statements/currencySummary';
import { formatMoney2 } from '../../lib/statements/moneyRound';
import { splitTypeLabel } from '../../lib/statements/rowLabel';
import { StickyTable } from '../common/StickyTable';
import { InvoiceVoucherLink } from '../vouchers/InvoiceVoucherLink';
import { canOpenStatementSource, type StatementSource } from './StatementDocumentDrawer';
import { BalanceWithSide, MovementAmount, MovementCards, MovementQuantity, movementDetail, type StatementKind } from './StatementParts';

export interface MovementTable {
  currency: string;
  rows: AccountStatementDisplayRow[];
  openingBalance: number;
  totals: { debit: number; credit: number; closingBalance: number };
}

/**
 * حركات الكشف لكشف العميل وكشف المورد معاً: جدول واحد، أو جدول مستقل لكل عملة برصيده ومجاميعه مع «بدون تحويل».
 */
export const StatementMovements = ({ kind, tables, hidden, loading, error, emptyLabel, controls, onOpen, onEditPrices, rowActions, rowDetails, onNumber, voucherPath }: {
  kind: StatementKind;
  /** جدول لكل عملة. قائمة فارغة: لا كشف بعد. */
  tables: MovementTable[];
  hidden: boolean;
  loading: boolean;
  error: string | null;
  emptyLabel: string;
  controls?: ReactNode;
  onOpen: (source: StatementSource) => void;
  /** غير ممرَّر: لا صلاحية لتعديل الأسعار. */
  onEditPrices?: (invoiceId: string) => void;
  /** أزرار الصف تحت رقم المستند (فواتير المصنعية). */
  rowActions?: (row: AccountStatementDisplayRow) => ReactNode;
  /** تفصيل مفتوح تحت الصف. */
  rowDetails?: (row: AccountStatementDisplayRow) => ReactNode;
  /** ضغطة رقم مستند لا نافذة له (فاتورة المصنعية). null: رقم بلا رابط. */
  onNumber?: (row: AccountStatementDisplayRow) => (() => void) | null;
  /** رابط سند يسدّد فاتورة السطر. null: لا مبلغ مفتوحاً أو لا صلاحية. */
  voucherPath?: (row: AccountStatementDisplayRow) => string | null;
}) => {
  const { t } = useTranslation('statements');
  const split = tables.length > 1;
  const showPrices = Boolean(onEditPrices) && !hidden;
  const invoiceType = kind === 'customer' ? 'SALES_INVOICE' : 'PURCHASE_INVOICE';
  const canOpen = (row: AccountStatementDisplayRow) => canOpenStatementSource(row, hidden);
  /** مرة واحدة لكل فاتورة، ولو توزعت على أكثر من سطر. */
  const priceButton = (rows: AccountStatementDisplayRow[], index: number) => {
    const row = rows[index];
    if (!showPrices || row.sourceType !== invoiceType || !row.sourceId || rows[index - 1]?.sourceId === row.sourceId) return null;
    return <button type="button" onClick={() => onEditPrices!(row.sourceId!)} data-testid="statement-edit-prices" className="min-h-9 whitespace-nowrap rounded-lg bg-amber-50 @max-[60rem]:whitespace-normal px-2.5 text-xs font-bold text-amber-800 hover:bg-amber-100">{t('move.editPrices')}</button>;
  };

  const numberAction = (row: AccountStatementDisplayRow) => (canOpen(row) ? () => onOpen(row) : onNumber?.(row) ?? null);
  /** مرة واحدة لكل فاتورة أيضاً، ولا يظهر والمبالغ مخفية. */
  const voucherLink = (rows: AccountStatementDisplayRow[], index: number) => {
    const row = rows[index];
    if (hidden || row.sourceType !== invoiceType || rows[index - 1]?.sourceId === row.sourceId) return null;
    return <InvoiceVoucherLink to={voucherPath?.(row) ?? null} side={kind} className="mt-1 inline-flex min-h-9 w-fit items-center gap-1.5 whitespace-nowrap rounded-lg bg-[#F1EDFA] px-2.5 font-sans text-xs font-bold text-[#54349A] hover:bg-[#E6DFF6]" />;
  };

  return (
    <div className="bg-white">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-[#E5E3EB] bg-[#F8F8FA] px-3.5 py-2">
        <h3 className="text-[15px] font-bold text-[#242333]">{t('section.movements')}</h3>
        {loading && <span className="text-xs text-[#68657A]">…</span>}
        {controls && <div className="ms-auto flex flex-wrap items-center gap-2 text-[13px] text-[#68657A]">{controls}</div>}
      </div>
      {error && <div className="border-b border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">{error}</div>}
      {!tables.length && !error && <p className="px-4 py-8 text-center text-sm text-[#68657A]">{loading ? '…' : emptyLabel}</p>}
      {tables.map(({ currency, rows, openingBalance, totals }, tableIndex) => {
        const left = split || hidden ? [] : unconvertedMovements(rows);
        return (
          <section key={currency} data-testid={`movements-${currency}`} className={tableIndex ? 'border-t-8 border-[#F1F0F4]' : ''}>
            {split && <h4 className="px-3.5 py-2 text-sm font-bold text-[#54349A]">{t('move.inCurrency', { currency })}</h4>}
            {left.length > 0 && (
              <p data-testid="unconverted-note" className="border-b border-amber-200 bg-amber-50 px-3.5 py-2 text-[13px] text-amber-900">
                {t('move.unconverted', { currency })}{' '}
                {left.map((x, i) => <span key={x.documentNo}>{i > 0 && '، '}<bdi dir="ltr">{x.documentNo}</bdi> (<bdi dir="ltr">{formatMoney2(x.amount)} {x.currency}</bdi>)</span>)}
              </p>
            )}
            <MovementCards
              kind={kind}
              rows={rows}
              currency={currency}
              hidden={hidden}
              emptyLabel={emptyLabel}
              numberAction={numberAction}
              extra={(row, index) => <>{rowActions?.(row)}{rowDetails?.(row)}{priceButton(rows, index)}{voucherLink(rows, index)}</>}
            />
            {/* الخط الأكبر يضيّق المكان المقاس بـrem: حشوة أقل والتفاف بدل التمرير الأفقي */}
            <StickyTable className="@container hidden md:block">
              <table className="w-full text-start text-sm @max-[60rem]:[&_:is(td,th)]:px-1.5!">
                <thead className="text-[13px] text-[#68657A]">
                  <tr className="[&>th]:px-3.5 [&>th]:py-2.5 [&>th]:text-start [&>th]:font-bold">
                    <th>{t('move.date')}</th>
                    <th>{t('move.type')}</th>
                    <th>{t('move.number')}</th>
                    <th>{t('move.detail')}</th>
                    {hidden ? <th>{t('move.quantity')}</th> : (
                      <>
                        <th>{t('move.amount')}</th>
                        <th>{t('move.debit', { currency })}</th>
                        <th>{t('move.credit', { currency })}</th>
                        <th>{t('move.balance', { currency })}</th>
                        {showPrices && <th>{t('move.prices')}</th>}
                      </>
                    )}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {!rows.length && <tr><td colSpan={9} className="px-4 py-8 text-center text-[#68657A]">{emptyLabel}</td></tr>}
                  {rows.map((row, index) => {
                    const tint = statementRowTintClass(row.type);
                    const label = splitTypeLabel(row.typeLabel, hidden).type;
                    const detail = movementDetail(row, hidden) || label;
                    const details = rowDetails?.(row);
                    return (
                      <Fragment key={`${index}-${row.documentNo}-${row.date}`}>
                        <tr className={`[&>td]:px-3.5 [&>td]:py-2.5 ${tint ? `${tint} hover:brightness-95` : 'bg-white hover:bg-slate-50'}`}>
                          <td className="whitespace-nowrap">{row.date}</td>
                          <td>{label}</td>
                          <td className="font-mono text-xs">
                            {numberAction(row)
                              ? <button type="button" onClick={numberAction(row)!} data-testid="statement-doc" className="text-[#54349A] hover:underline" title={t('move.open')}>{row.documentNo}</button>
                              : row.documentNo}
                            {rowActions?.(row)}
                            <div>{voucherLink(rows, index)}</div>
                          </td>
                          <td className="max-w-md whitespace-normal text-xs" title={detail}>{detail}</td>
                          {hidden ? <td><MovementQuantity row={row} /></td> : (
                            <>
                              <td className="tabular-nums"><MovementAmount row={row} currency={currency} /></td>
                              <td className="tabular-nums text-blue-800">{row.debit > 0 ? formatMoney2(row.debit) : '—'}</td>
                              <td className="tabular-nums text-emerald-800">{row.credit > 0 ? formatMoney2(row.credit) : '—'}</td>
                              <td className="font-semibold tabular-nums"><BalanceWithSide kind={kind} value={row.balance} /></td>
                              {showPrices && <td>{priceButton(rows, index)}</td>}
                            </>
                          )}
                        </tr>
                        {details && <tr className="bg-indigo-50/40"><td colSpan={9} className="px-4 py-3">{details}</td></tr>}
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </StickyTable>
            {!hidden && (
              <div className="flex flex-wrap gap-x-5 gap-y-1 border-t border-[#E5E3EB] px-3.5 py-2.5 text-sm text-[#68657A]" data-testid={split ? `statement-totals-${currency}` : 'statement-totals'}>
                <span>{t('move.opening')}: <BalanceWithSide kind={kind} value={openingBalance} /></span>
                <span>{t('move.debit', { currency })}: <bdi dir="ltr">{formatMoney2(totals.debit)}</bdi></span>
                <span>{t('move.credit', { currency })}: <bdi dir="ltr">{formatMoney2(totals.credit)}</bdi></span>
                <span className="font-bold text-[#242333]">{t('move.closing')}: <BalanceWithSide kind={kind} value={totals.closingBalance} /> {currency}</span>
              </div>
            )}
          </section>
        );
      })}
    </div>
  );
};
