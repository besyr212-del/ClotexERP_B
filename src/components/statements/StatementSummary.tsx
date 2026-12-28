import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown } from 'lucide-react';
import type { PartyStatementRow, PendingCheck } from '../../lib/api/partyStatementsApi';
import type { CurrencyStrip } from '../../lib/statements/currencySummary';
import { lastPaymentOf, type StatementPayment } from '../../lib/statements/lastPayment';
import { formatMoney2 } from '../../lib/statements/moneyRound';
import { pendingCheckStatusLabel } from '../../lib/statements/pendingChecksSummary';
import { statementTypeLabel } from '../../lib/statements/rowLabel';
import { ReturnedPaymentNote, type StatementKind } from './StatementParts';

export interface StatementBalanceCard {
  currency: string;
  /** موقّع كالخادم: العميل موجب = لنا، والمورد موجب = علينا. */
  closing: number;
  lastPayment?: StatementPayment | null;
  returnedPayment?: StatementPayment | null;
}

/** «لنا» أو «علينا» من إشارة رصيد الكشف. */
const sideKey = (kind: StatementKind, closing: number) => (Math.abs(closing) < 0.005 ? null : (closing > 0) === (kind === 'customer') ? 'sum.ours' : 'sum.theirs');

const BalanceLine = ({ kind, currency, closing }: { kind: StatementKind; currency: string; closing: number }) => {
  const { t } = useTranslation('statements');
  const side = sideKey(kind, closing);
  return (
    <div className="whitespace-nowrap">
      <bdi dir="ltr" className="text-[22px] font-bold tabular-nums text-[#242333]">{formatMoney2(Math.abs(closing))} <span className="text-sm font-normal text-[#68657A]">{currency}</span></bdi>{' '}
      {side && <span className="text-sm font-bold text-[#54349A]">{t(side)}</span>}
    </div>
  );
};

const LastPaymentLine = ({ last, returned, currency }: { last?: StatementPayment | null; returned?: StatementPayment | null; currency: string }) => {
  const { t } = useTranslation('statements');
  return (
    <div className="text-[13px] text-[#68657A]" data-testid={`strip-last-payment-${currency}`}>
      {t('sum.lastPayment')}: {last
        ? <><bdi dir="ltr" className="font-bold text-[#242333]">{formatMoney2(last.amount)} {currency}</bdi> · <bdi dir="ltr">{last.date}</bdi> · <bdi dir="ltr">{last.documentNo}</bdi></>
        : '—'}
      <ReturnedPaymentNote payment={returned ?? null} />
    </div>
  );
};

/** شيكات خُصمت من الرصيد ولم تُحصَّل: سطر واحد، وتفصيلها عند الطلب. */
const PendingChecks = ({ kind, strip, checks }: { kind: StatementKind; strip: CurrencyStrip; checks: PendingCheck[] }) => {
  const { t } = useTranslation('statements');
  const side = sideKey(kind, strip.expectedBalance);
  return (
    <details className="group mt-1.5 rounded-lg border border-amber-200 bg-amber-50 text-[13px] text-amber-900" data-testid="pending-checks">
      <summary className="flex min-h-9 cursor-pointer list-none flex-wrap items-center gap-x-3 px-3 py-1.5">
        <span>{t('chk.pending')}: <bdi dir="ltr" className="font-bold">{formatMoney2(strip.pendingChecksTotal)} {strip.currency}</bdi></span>
        {Math.abs(strip.expectedBalance - strip.closingBalance) >= 0.005 && <span>{t('chk.exposure')}: <bdi dir="ltr" className="font-bold">{formatMoney2(Math.abs(strip.expectedBalance))} {strip.currency}</bdi> {side && t(side)}</span>}
        <ChevronDown className="ms-auto h-4 w-4 transition group-open:rotate-180" />
      </summary>
      <ul className="divide-y divide-amber-200 border-t border-amber-200">
        {checks.map((c) => (
          <li key={c.checkId || c.checkNo} className="flex flex-wrap gap-x-3 px-3 py-1.5">
            <bdi dir="ltr" className="font-bold">{c.checkNo}</bdi><bdi>{c.bankName}</bdi>
            <span>{t('chk.due')} <bdi dir="ltr">{c.dueDate}</bdi></span>
            <span>{t('chk.voucher')} <bdi dir="ltr">{c.voucherNo}</bdi></span>
            <span>{statementTypeLabel(pendingCheckStatusLabel(c.status))}</span>
            <bdi dir="ltr" className="ms-auto font-bold">{formatMoney2(c.amount)} {c.currency}</bdi>
          </li>
        ))}
      </ul>
    </details>
  );
};

const CARD = 'min-w-0 rounded-xl border border-[#E5E3EB] bg-white px-3.5 py-2.5';

/**
 * رأس الكشف: رصيد كل عملة بقيمتها الأصلية مع آخر دفعة بها، بلا جمع بين العملات.
 * مجاميع المدين والدائن موجودة تحت جدول الحركات، فلا تتكرر هنا إلا مع تعدد العملات (الجدول وقتها موحّد بعملة واحدة).
 */
export const StatementSummary = ({ kind, strips, entries, loading, error, fallback, converted, separate, tableCurrency, controls }: {
  kind: StatementKind;
  strips: CurrencyStrip[];
  /** حركات كل عملة بقيمها الأصلية: منها آخر دفعة وتفصيل الشيكات. */
  entries: Array<{ currency: string; rows: PartyStatementRow[]; pendingChecks?: PendingCheck[] }>;
  loading: boolean;
  error: string | null;
  /** رصيد الكشف الموحّد، حين لا تصل أرصدة العملات. */
  fallback: StatementBalanceCard | null;
  /** بعد اختيار عملة عرض: رصيد الجدول المحوّل. */
  converted?: StatementBalanceCard | null;
  separate: boolean;
  tableCurrency: string;
  controls: ReactNode;
}) => {
  const { t } = useTranslation('statements');
  const { t: tt } = useTranslation('terminology');
  const k = (key: string, opts?: Record<string, unknown>) => tt(`accountStatement.currencyStrips.${key}`, opts);
  return (
    <div className="space-y-2.5 border-b border-[#E5E3EB] bg-[#F8F8FA] p-3.5" data-testid="currency-strips">
      <div className="grid gap-2.5 sm:grid-cols-[repeat(auto-fit,minmax(280px,1fr))]">
        {strips.map((s) => {
          const own = entries.find((e) => e.currency === s.currency);
          const payments = own ? lastPaymentOf(kind, own.rows) : null;
          return (
            <div key={s.currency} className={CARD} data-testid={`strip-${s.currency}`}>
              <BalanceLine kind={kind} currency={s.currency} closing={s.closingBalance} />
              <LastPaymentLine currency={s.currency} last={payments?.last} returned={payments?.returned} />
              {separate && (
                <div className="flex flex-wrap gap-x-3 text-[13px] text-[#68657A]">
                  {([['opening', s.openingBalance], ['debit', s.debit], ['credit', s.credit]] as const).filter(([key, value]) => key !== 'opening' || Math.abs(value) >= 0.005)
                    .map(([key, value]) => <span key={key}>{k(key)} <bdi dir="ltr" className="font-bold text-[#242333]">{formatMoney2(value)}</bdi></span>)}
                </div>
              )}
              {s.conversion && (
                <div className="text-[13px] text-[#54349A]">
                  {k('rateLine', { amount: formatMoney2(Math.abs(s.closingBalance)), from: s.currency, rate: s.conversion.rate.toLocaleString('en-US', { maximumFractionDigits: 4 }), converted: formatMoney2(Math.abs(s.conversion.converted)), to: s.conversion.toCurrency })}
                </div>
              )}
              {s.missingRate && <div className="text-[13px] text-amber-800">{k('missingRate')}</div>}
              {/* المورد بعملة واحدة: شيكاته مذكورة في بيان الحركة نفسها */}
              {s.pendingChecksTotal > 0 && (kind === 'customer' || strips.length > 1) && <PendingChecks kind={kind} strip={s} checks={own?.pendingChecks ?? []} />}
            </div>
          );
        })}
        {!strips.length && fallback && (
          <div className={CARD}>
            <BalanceLine kind={kind} currency={fallback.currency} closing={fallback.closing} />
            <LastPaymentLine currency={fallback.currency} last={fallback.lastPayment} returned={fallback.returnedPayment} />
          </div>
        )}
        {converted && (
          <div className="min-w-0 rounded-xl border border-[#54349A] bg-[#F1EDFA] px-3.5 py-2.5" data-testid="converted-balance">
            <BalanceLine kind={kind} currency={converted.currency} closing={converted.closing} />
            <div className="text-[13px] text-[#68657A]">{t('sum.converted', { currency: converted.currency })}</div>
          </div>
        )}
      </div>
      {error && <p className="text-sm text-rose-700">{error}</p>}
      <div className="flex flex-wrap items-center gap-2 text-[13px] text-[#68657A]">
        {controls}
        {loading && <span>…</span>}
        {separate && <span>{t('sum.tableCurrency', { currency: tableCurrency })}</span>}
      </div>
    </div>
  );
};

/** قسم مطوي تحت جدول الحركات: عنوانه يحمل مجاميعه، وتفصيله عند الطلب. */
export const StatementSection = ({ title, summary, open, onToggle, testId, children }: {
  title: string; summary?: ReactNode; open: boolean; onToggle: () => void; testId: string; children: ReactNode;
}) => (
  <section className="border-t border-[#E5E3EB] bg-white">
    <button type="button" onClick={onToggle} aria-expanded={open} data-testid={testId} className="flex min-h-12 w-full flex-wrap items-center gap-x-3 gap-y-0.5 px-4 py-2.5 text-start hover:bg-[#F8F8FA]">
      <span className="text-[15px] font-bold text-[#242333]">{title}</span>
      {summary && <span className="text-[13px] text-[#68657A]">{summary}</span>}
      <ChevronDown className={`ms-auto h-4 w-4 shrink-0 text-[#68657A] transition ${open ? 'rotate-180' : ''}`} />
    </button>
    {open && <div className="border-t border-[#E5E3EB]">{children}</div>}
  </section>
);

/** مجاميع الكمية: الأمتار والكيلو منفصلان دائماً. */
export const QuantitiesLine = ({ rolls, meters, kg = 0 }: { rolls: number; meters: number; kg?: number }) => {
  const { t } = useTranslation('statements');
  const number = (value: number) => <bdi dir="ltr">{value.toLocaleString('en-US', { maximumFractionDigits: 3 })}</bdi>;
  return <>{t('move.rolls', { count: rolls })}{meters > 0 && <> · {number(meters)} {t('move.meter')}</>}{kg > 0 && <> · {number(kg)} {t('move.kg')}</>}</>;
};

export const useOpenSections = () => {
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  const toggle = (key: string) => setOpen((prev) => { const next = new Set(prev); if (!next.delete(key)) next.add(key); return next; });
  return [open, toggle] as const;
};
