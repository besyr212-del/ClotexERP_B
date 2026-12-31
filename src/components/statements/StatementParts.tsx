import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, Eye, EyeOff, FileSpreadsheet, MoreHorizontal, Printer, Send } from 'lucide-react';
import type { AccountStatementDisplayRow } from '../../lib/customerStatementInvoiceDetails';
import { balanceSideLabel } from '../../lib/statements/balanceSide';
import { formatMoney2 } from '../../lib/statements/moneyRound';
import { splitTypeLabel, statementTypeLabel } from '../../lib/statements/rowLabel';
import { RowActionsMenu, type RowActionItem } from '../common/RowActionsMenu';

export type StatementKind = 'customer' | 'supplier';

/** رأس الكشف: إجراء أساسي واحد، ثم «مشاركة وطباعة» للكشف المفتوح نفسه، ثم المزيد. */
export const StatementHeader = ({ kind, title, partyName, partyDetail, ready, hidden, onToggleAmounts, onPrint, onExcel, onShare, primary, more }: {
  kind: StatementKind;
  title: string;
  partyName?: string;
  /** هاتف الطرف وعنوانه، تحت الاسم. */
  partyDetail?: string | null;
  /** كشف محمَّل يمكن طباعته ومشاركته. */
  ready: boolean;
  hidden: boolean;
  onToggleAmounts: () => void;
  onPrint: () => void;
  onExcel: () => void;
  onShare: () => void;
  primary: { label: string; icon: ReactNode; onClick: () => void; testId: string };
  more: RowActionItem[];
}) => {
  const { t } = useTranslation('statements');
  const amounts: RowActionItem = { key: 'amounts', label: t(hidden ? 'actions.showAmounts' : 'actions.hideAmounts'), icon: hidden ? Eye : EyeOff, onClick: onToggleAmounts, testId: `${kind}-statement-amounts` };
  return (
    <div className="flex flex-wrap items-center gap-3">
      <div className="min-w-0 flex-1 basis-60">
        <h2 className="text-xl font-bold leading-tight text-[#242333] sm:text-2xl">{title}</h2>
        {partyName && <p className="mt-0.5 break-words text-base font-bold text-[#54349A]"><bdi>{partyName}</bdi></p>}
        {partyName && partyDetail && <p className="break-words text-[13px] text-[#68657A]"><bdi>{partyDetail}</bdi></p>}
      </div>
      <div className="flex w-full items-center gap-2 sm:w-auto">
        <button type="button" data-testid={primary.testId} onClick={primary.onClick} className="inline-flex min-h-11 flex-1 items-center justify-center gap-2 whitespace-nowrap rounded-[9px] bg-[#54349A] px-4 text-sm font-bold text-white transition hover:bg-[#462A84] sm:flex-none">
          {primary.icon} {primary.label}
        </button>
        <RowActionsMenu
          secondary
          testId={`${kind}-statement-share`}
          ariaLabel={t('actions.shareMenu')}
          label={<><Printer className="h-4 w-4" /> {t('actions.shareMenu')} <ChevronDown className="h-4 w-4" /></>}
          header={<span className={hidden ? 'font-bold text-amber-800' : ''}>{t(hidden ? 'actions.withoutAmounts' : 'actions.withAmounts')}</span>}
          items={[
            { key: 'print', label: t('actions.print'), icon: Printer, disabled: !ready, onClick: onPrint, testId: `${kind}-statement-print` },
            { key: 'excel', label: t('actions.excel'), icon: FileSpreadsheet, disabled: !ready, onClick: onExcel, testId: `${kind}-statement-excel` },
            { key: 'send', label: t('actions.send'), icon: Send, disabled: !ready, onClick: onShare, testId: `${kind}-statement-send` },
            amounts,
          ]}
        />
        <RowActionsMenu secondary testId={`${kind}-statement-more`} ariaLabel={t('actions.more')} label={<MoreHorizontal className="h-4 w-4" />} items={more} />
      </div>
    </div>
  );
};

export const AmountsHiddenNote = ({ onShow }: { onShow: () => void }) => {
  const { t } = useTranslation('statements');
  return (
    <div data-testid="statement-amounts-hidden" className="flex flex-wrap items-center gap-2 border-b border-amber-300 bg-amber-50 px-4 py-2 text-sm font-bold text-amber-900">
      <EyeOff className="h-4 w-4 shrink-0" />
      <span className="min-w-0 flex-1">{t('actions.hiddenNote')}</span>
      <button type="button" onClick={onShow} className="min-h-9 shrink-0 underline underline-offset-4">{t('actions.showAmounts')}</button>
    </div>
  );
};

/** كمية بنود الفاتورة: لا تحمل أي مبلغ، فتبقى ظاهرة مع إخفاء المبالغ. */
export const MovementQuantity = ({ row }: { row: AccountStatementDisplayRow }) => {
  const { t } = useTranslation('statements');
  if (!row.fabric) return <>—</>;
  const { rollsCount, quantityLabel, totalQuantity, unit } = row.fabric;
  return (
    <>
      {rollsCount > 0 && <>{t('move.rolls', { count: rollsCount })} · </>}
      {quantityLabel ? statementTypeLabel(quantityLabel) : <span className="whitespace-nowrap"><bdi dir="ltr">{totalQuantity.toLocaleString('en-US', { maximumFractionDigits: 3 })}</bdi> {t(unit === 'kg' ? 'move.kg' : 'move.meter')}</span>}
    </>
  );
};

/** قيمة الحركة بعملتها الأصلية، وتحتها كمية الفاتورة وسعرها. */
export const MovementAmount = ({ row, currency }: { row: AccountStatementDisplayRow; currency: string }) => {
  const { t } = useTranslation('statements');
  const own = (row.currency || currency).toUpperCase();
  if (row.fabric && !row.fabric.moneyHidden) {
    return (
      <>
        <bdi dir="ltr" className="whitespace-nowrap">{formatMoney2(row.fabric.totalAmount)} {own}</bdi>
        <span className="block text-xs text-slate-600">
          <MovementQuantity row={row} />{!row.fabric.quantityLabel && <> × <bdi dir="ltr">{formatMoney2(row.fabric.unitPrice)}</bdi></>}
        </span>
      </>
    );
  }
  const isDebit = row.debit > 0;
  const value = isDebit ? row.debit : row.credit;
  if (!(value > 0)) return <>—</>;
  const original = Number(isDebit ? row.debitOriginal : row.creditOriginal);
  return (
    <>
      <bdi dir="ltr" className="whitespace-nowrap">{formatMoney2(value)} {currency}</bdi>
      {own !== currency.toUpperCase() && original > 0 && <span className="block text-xs text-slate-600">{t('move.original')} <bdi dir="ltr">{formatMoney2(original)} {own}</bdi></span>}
      {row.fabric && <span className="block text-xs text-slate-600"><MovementQuantity row={row} /></span>}
    </>
  );
};

/** الرصيد بقيمته وجهته بالكلمات، فلا يُقرأ «سالب» في الجدول و«مدين لنا» في الملخص. */
export const BalanceWithSide = ({ kind, value }: { kind: StatementKind; value: number }) => (
  <span className="whitespace-nowrap"><bdi dir="ltr">{formatMoney2(Math.abs(value))}</bdi> <span className="font-sans text-xs font-semibold text-slate-600">{balanceSideLabel(kind, value)}</span></span>
);

/** الحركات على الموبايل: بطاقة لكل حركة بدل جدول يُسحب أفقياً. */
export const MovementCards = ({ kind, rows, currency, hidden, emptyLabel, numberAction, extra }: {
  kind: StatementKind;
  rows: AccountStatementDisplayRow[];
  currency: string;
  hidden: boolean;
  emptyLabel: string;
  numberAction: (row: AccountStatementDisplayRow) => (() => void) | null;
  extra?: (row: AccountStatementDisplayRow, index: number) => ReactNode;
}) => {
  const { t } = useTranslation('statements');
  return (
    <div className="divide-y divide-slate-100 bg-white md:hidden" data-testid="stmt-mobile-cards">
      {!rows.length && <div className="px-4 py-8 text-center text-sm text-slate-500">{emptyLabel}</div>}
      {rows.map((row, index) => {
        const detail = movementDetail(row, hidden);
        return (
          <div key={`${index}-${row.documentNo}`} className="space-y-1.5 p-3">
            <div className="flex items-start justify-between gap-2 text-sm">
              <span className="min-w-0 break-words font-bold text-slate-800">{splitTypeLabel(row.typeLabel, hidden).type}</span>
              <bdi dir="ltr" className="shrink-0 text-xs text-slate-500">{row.date}</bdi>
            </div>
            <div className="break-all font-mono text-sm">
              {numberAction(row)
                ? <button type="button" className="min-h-9 text-start font-bold text-indigo-700 underline" onClick={numberAction(row)!}><bdi dir="ltr">{row.documentNo}</bdi></button>
                : <bdi dir="ltr">{row.documentNo}</bdi>}
            </div>
            {detail && <div className="break-words text-xs text-slate-600">{detail}</div>}
            {row.fabric && <div className="text-xs font-bold text-slate-700"><MovementQuantity row={row} /></div>}
            {!hidden && (
              <div className="grid grid-cols-3 gap-2 text-center text-xs">
                <div className="rounded bg-blue-50 p-1.5"><div className="text-slate-500">{t('move.debit', { currency })}</div><div className="font-semibold tabular-nums text-blue-700">{row.debit > 0 ? formatMoney2(row.debit) : '—'}</div></div>
                <div className="rounded bg-emerald-50 p-1.5"><div className="text-slate-500">{t('move.credit', { currency })}</div><div className="font-semibold tabular-nums text-emerald-700">{row.credit > 0 ? formatMoney2(row.credit) : '—'}</div></div>
                <div className="rounded bg-slate-100 p-1.5"><div className="text-slate-500">{t('move.balance', { currency })}</div><div className="font-semibold tabular-nums text-slate-900 [&>span]:whitespace-normal"><BalanceWithSide kind={kind} value={row.balance} /></div></div>
              </div>
            )}
            {extra?.(row, index)}
          </div>
        );
      })}
    </div>
  );
};

/** بيان الحركة: اسم الخامة، أو تفصيل الشيكات والحسم (نص حر قد يحمل مبلغاً، فلا يظهر مع إخفاء المبالغ). */
export const movementDetail = (row: AccountStatementDisplayRow, hidden: boolean): string =>
  row.fabric?.fabricName || (hidden ? '' : statementTypeLabel(row.detailText ?? '')) || splitTypeLabel(row.typeLabel, hidden).cheque;

/** تنبيه مستقل: أحدث دفعة ارتجع شيكها، فلم تُحسب «آخر دفعة». */
export const ReturnedPaymentNote = ({ payment }: { payment: { date: string; amount: number; documentNo: string } | null }) => {
  const { t } = useTranslation('statements');
  if (!payment) return null;
  return <p data-testid="returned-payment" className="mt-1 text-xs font-bold text-rose-700">{t('move.returnedPayment')} <bdi dir="ltr">{formatMoney2(payment.amount)}</bdi> · <bdi dir="ltr">{payment.documentNo}</bdi></p>;
};
