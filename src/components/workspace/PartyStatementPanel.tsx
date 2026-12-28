import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { ExternalLink, FileText, Loader2 } from 'lucide-react';
import { getCustomerStatementByCurrency, getSupplierStatementByCurrency, type PartyStatementByCurrencyEntry, type PartyStatementRow } from '../../lib/api/partyStatementsApi';
import { ApiRequestError } from '../../lib/api/client';
import { balanceSideLabel } from '../../lib/statements/balanceSide';
import { statementTypeLabel } from '../../lib/statements/rowLabel';
import { routeForSource } from '../../lib/docRoutes';
import { useLiveRefresh } from '../../lib/liveSync';
import { canAccessRoute } from '../../lib/permissionNav';
import { sideWindows } from '../../lib/workspace/sideWindows';
import { useBranchPricingCurrency } from '../../hooks/useDefaultCurrency';
import { usePermissions } from '../../hooks/usePermissions';

export type PartySide = 'customer' | 'supplier';
const statementPath = (side: PartySide) => (side === 'customer' ? '/customers/statement' : '/suppliers/statement');
const PAGE = 60;
const fmt = (n: number) => Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const Money = ({ value, currency, className = '' }: { value: number; currency?: string; className?: string }) => <bdi dir="ltr" className={`whitespace-nowrap tabular-nums ${className}`}>{fmt(value)}{currency && ` ${currency}`}</bdi>;

/** زر يفتح كشف الطرف بجانب الشاشة الحالية دون مغادرتها. */
export const PartyStatementButton = ({ side, partyId, name, className = '' }: { side: PartySide; partyId?: string | null; name?: string | null; className?: string }) => {
  const { t } = useTranslation('workspace');
  const { user } = usePermissions();
  if (!partyId || !user || !canAccessRoute(user, statementPath(side))) return null;
  return (
    <button type="button" data-testid="party-statement-open" onClick={() => sideWindows.openStatement(side, partyId, name ?? '')} className={`inline-flex min-h-8 items-center gap-1 text-[13px] font-bold text-[#54349A] hover:underline ${className}`}>
      <FileText className="h-4 w-4 shrink-0" /> {t('st.open')}
    </button>
  );
};

/** كشف حساب مختصر لكل عملة على حدة: الرصيد ثم الحركات من الأحدث، ولمسة على الحركة تفتح مستندها. */
export const PartyStatementPanel = ({ side, partyId, onLeave }: { side: PartySide; partyId: string; onLeave: () => void }) => {
  const { t } = useTranslation('workspace');
  const navigate = useNavigate();
  const { user } = usePermissions();
  const branch = useBranchPricingCurrency();
  const [byPeriod, setByPeriod] = useState(false);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [data, setData] = useState<PartyStatementByCurrencyEntry[] | null>(null);
  const [failed, setFailed] = useState<'' | 'error' | 'denied'>('');
  const [currency, setCurrency] = useState('');
  const [limit, setLimit] = useState(PAGE);
  const request = useRef(0);

  const custom = byPeriod && Boolean(from || to);
  const load = useCallback(async () => {
    const id = ++request.current;
    try {
      const params = custom ? { period: 'custom' as const, fromDate: from || undefined, toDate: to || undefined } : { period: 'full' as const };
      const res = await (side === 'customer' ? getCustomerStatementByCurrency : getSupplierStatementByCurrency)(partyId, params);
      if (id !== request.current) return;
      setData(res.data.byCurrency); setFailed('');
    } catch (e) {
      if (id === request.current) { setData(null); setFailed(e instanceof ApiRequestError && e.statusCode === 403 ? 'denied' : 'error'); }
    }
  }, [side, partyId, custom, from, to]);
  useEffect(() => { setData(null); setLimit(PAGE); void load(); return () => { request.current += 1; }; }, [load]);
  useLiveRefresh(['sales', 'purchases', 'accounts', 'treasury', 'external', side === 'customer' ? 'customers' : 'suppliers'], () => { void load(); });

  const go = (path: string) => { navigate(path); onLeave(); };
  const allowed = (path: string) => !user || canAccessRoute(user, path);
  const pathOf = (row: PartyStatementRow) => {
    const path = row.sourceType === 'RETURN_INVOICE' && row.sourceId ? `/invoices/returns?open=${row.sourceId}` : routeForSource(row.sourceType, row.sourceId);
    return path && allowed(path.split('?')[0]) ? path : null;
  };

  const entry = data?.find((e) => e.currency === currency) ?? data?.find((e) => e.currency === branch.currency) ?? data?.[0];
  const closing = entry?.totals.closingBalance ?? 0;
  const settled = Math.abs(closing) < 0.005;
  /** موجب = على العميل، أو علينا للمورد. */
  const owes = side === 'customer' ? closing > 0 : closing < 0;
  const rows = entry ? [...entry.rows].reverse() : [];
  const checks = entry?.totals.pendingChecksTotal ?? 0;

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="party-statement-panel">
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain bg-[#F8F8FA] p-3">
        <div className="flex flex-wrap items-center gap-2">
          {[false, true].map((v) => <button key={String(v)} type="button" aria-pressed={byPeriod === v} onClick={() => setByPeriod(v)} className={`min-h-9 rounded-lg px-3 text-[13px] font-bold ${byPeriod === v ? 'bg-[#54349A] text-white' : 'border border-[#E5E3EB] bg-white text-[#4C495E]'}`}>{t(v ? 'st.period' : 'st.fullPeriod')}</button>)}
          {byPeriod && ([['st.from', from, setFrom], ['st.to', to, setTo]] as const).map(([label, value, set]) => (
            <label key={label} className="inline-flex items-center gap-1.5 text-[13px] font-semibold text-[#4C495E]">{t(label)}
              <input type="date" value={value} onChange={(e) => set(e.target.value)} className="h-9 rounded-lg border border-[#D5D2DE] bg-white px-2 text-[13px]" />
            </label>
          ))}
        </div>

        {failed === 'denied' && <p role="alert" className="py-12 text-center text-[14px] font-bold text-[#68657A]">{t('st.denied')}</p>}
        {failed === 'error' && <button type="button" onClick={() => { setFailed(''); void load(); }} className="w-full rounded-xl border border-rose-200 bg-rose-50 p-4 text-[14px] font-bold text-rose-800">{t('st.failed')}</button>}
        {!data && !failed && <div aria-busy="true" aria-label={t('st.loading')} className="flex justify-center py-12"><Loader2 className="h-6 w-6 animate-spin text-[#54349A]" /></div>}
        {data && !entry && <p className="py-12 text-center text-[14px] font-bold text-[#68657A]">{t(custom ? 'st.nonePeriod' : 'st.none')}</p>}

        {data && data.length > 1 && (
          <div className="flex gap-1.5">
            {data.map((e) => <button key={e.currency} type="button" aria-pressed={e === entry} onClick={() => { setCurrency(e.currency); setLimit(PAGE); }} className={`min-h-9 rounded-lg px-3.5 text-[13px] font-bold ${e === entry ? 'bg-[#EAE3F6] text-[#54349A]' : 'border border-[#E5E3EB] bg-white text-[#4C495E]'}`}>{e.currency}</button>)}
          </div>
        )}

        {entry && (
          <>
            <section data-testid="party-statement-balance" className="rounded-xl border border-[#E5E3EB] bg-white p-3">
              <p className="text-[13px] font-semibold text-[#68657A]">{t(custom ? 'st.balancePeriod' : 'st.balance')}</p>
              <p className={`text-[24px] font-bold leading-tight ${settled ? 'text-[#242333]' : owes ? 'text-rose-700' : 'text-emerald-700'}`}>
                <Money value={closing} currency={entry.currency} /> <span className="text-[14px]">{t(settled ? 'st.settled' : `st.${side}.${closing > 0 ? 'pos' : 'neg'}`)}</span>
              </p>
              <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 border-t border-[#EFEDF4] pt-2 text-[13px] [&_dd]:font-bold [&_dd]:text-[#242333] [&_dt]:text-[#68657A]">
                <div className="flex justify-between gap-2"><dt>{t('st.debit')}</dt><dd><Money value={entry.totals.debit} /></dd></div>
                <div className="flex justify-between gap-2"><dt>{t('st.credit')}</dt><dd><Money value={entry.totals.credit} /></dd></div>
                {Math.abs(entry.openingBalance) >= 0.005 && <div className="flex justify-between gap-2"><dt>{t('st.opening')}</dt><dd><bdi dir="ltr">{fmt(entry.openingBalance)}</bdi> {balanceSideLabel(side, entry.openingBalance)}</dd></div>}
                {checks > 0 && side !== 'customer' && <div className="flex justify-between gap-2"><dt>{t('st.checks')}</dt><dd className="!text-amber-700"><Money value={checks} /></dd></div>}
              </dl>
              {checks > 0 && side === 'customer' && (
                <dl data-testid="party-statement-checks" className="mt-2 space-y-1 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-2 text-[13px] text-amber-900 [&_dd]:font-bold">
                  <div className="flex justify-between gap-2"><dt>{t('st.checksDeducted')}</dt><dd><Money value={checks} /></dd></div>
                  <div className="flex justify-between gap-2"><dt>{t('st.ifNotCollected')}</dt><dd><Money value={closing + checks} /> {balanceSideLabel(side, closing + checks)}</dd></div>
                </dl>
              )}
            </section>

            {rows.length > 0 ? (
              <ul className="divide-y divide-[#EFEDF4] rounded-xl border border-[#E5E3EB] bg-white" data-testid="party-statement-rows">
                {rows.slice(0, limit).map((row, i) => {
                  const path = pathOf(row);
                  const body = (
                    <>
                      <span className="min-w-0">
                        <span className="block text-[14px] font-bold text-[#242333]">{statementTypeLabel(row.typeLabel)}</span>
                        <span className="block break-words text-[12.5px] text-[#68657A]"><bdi dir="ltr">{row.date.slice(0, 10)}</bdi>{row.documentNo && <> · <bdi dir="ltr" className={path ? 'font-bold text-[#54349A]' : ''}>{row.documentNo}</bdi></>}</span>
                      </span>
                      <span className="shrink-0 text-end">
                        <span className={`block text-[14px] font-bold ${(row.debit > 0) === (side === 'customer') ? 'text-rose-700' : 'text-emerald-700'}`}><span className="text-[12px] font-semibold">{t(row.debit > 0 ? 'st.rowDebit' : 'st.rowCredit')}</span> <Money value={row.debit > 0 ? row.debit : row.credit} /></span>
                        <span className="block text-[12.5px] text-[#68657A]">{t('st.rowBalance')} <bdi dir="ltr" className="tabular-nums">{fmt(row.balance)}</bdi> {balanceSideLabel(side, row.balance)}</span>
                      </span>
                    </>
                  );
                  const cls = 'flex w-full items-center justify-between gap-3 px-3 py-2 text-start';
                  return <li key={`${row.sourceId}-${i}`}>{path ? <button type="button" onClick={() => go(path)} className={`${cls} hover:bg-[#F8F8FA]`}>{body}</button> : <div className={cls}>{body}</div>}</li>;
                })}
              </ul>
            ) : <p className="py-6 text-center text-[14px] font-bold text-[#68657A]">{t(custom ? 'st.nonePeriod' : 'st.none')}</p>}
            {rows.length > limit && <button type="button" onClick={() => setLimit((n) => n + PAGE * 4)} className="min-h-10 w-full rounded-xl border border-[#E5E3EB] bg-white text-[13px] font-bold text-[#54349A]">{t('st.more', { count: rows.length - limit })}</button>}
          </>
        )}
      </div>
      <div className="border-t border-[#E5E3EB] bg-white px-3 pb-[calc(10px+env(safe-area-inset-bottom))] pt-2.5">
        <button type="button" data-testid="party-statement-full" onClick={() => go(`${statementPath(side)}?${side}Id=${partyId}`)} className="inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-[9px] border border-[#D9CEF0] bg-[#F4F1FA] text-sm font-bold text-[#54349A] hover:bg-[#EAE3F6]"><ExternalLink className="h-4 w-4" /> {t('st.full')}</button>
      </div>
    </div>
  );
};
