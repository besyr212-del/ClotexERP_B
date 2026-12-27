import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Loader2, Search, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { InvoiceStatementListItem } from '../../lib/invoiceListHelpers';
import { entryFieldClass } from './SalesEntryLayout';

const PAGE = 50;

/** بحث واختيار فاتورة بيع أو شراء لعرض كشفها. البحث والتحميل في الصفحة المستدعية. */
export const StatementInvoicePicker = ({ rows, loading, search, onSearch, onSubmit, onPick, currentId, showAmount }: {
  rows: InvoiceStatementListItem[];
  loading: boolean;
  search: string;
  onSearch: (value: string) => void;
  onSubmit: (e: React.FormEvent) => void;
  onPick: (id: string) => void;
  currentId: string;
  showAmount: (type: InvoiceStatementListItem['invoiceType']) => boolean;
}) => {
  const { t } = useTranslation('invoiceStatement');
  const [limit, setLimit] = useState(PAGE);
  useEffect(() => setLimit(PAGE), [search]);
  return (
    <div data-testid="statement-picker">
      <form onSubmit={onSubmit} className="flex gap-2">
        <input data-autofocus className={entryFieldClass()} placeholder={t('picker.placeholder')} aria-label={t('picker.placeholder')} value={search} onChange={(e) => onSearch(e.target.value)} />
        <button type="submit" aria-label={t('search.submit')} className="inline-flex min-h-11 w-12 shrink-0 items-center justify-center rounded-[9px] bg-[#54349A] text-white hover:bg-[#462A84]"><Search className="h-5 w-5" /></button>
      </form>
      <p className="mt-2 flex flex-wrap justify-between gap-2 text-xs text-[#68657A]">
        <span data-testid="invoice-statement-limit-hint">{t('picker.limit')}</span>
        <span className="font-bold">{t('allInvoices.resultCount', { count: rows.length })}</span>
      </p>
      {loading ? (
        <p className="flex items-center gap-2 py-6 text-sm text-[#68657A]"><Loader2 className="h-4 w-4 animate-spin" /> {t('allInvoices.loading')}</p>
      ) : rows.length === 0 ? (
        <p className="py-6 text-sm font-semibold text-[#68657A]">{t('allInvoices.noResults')}</p>
      ) : (
        <ul className="mt-2 divide-y divide-[#E5E3EB]">
          {rows.slice(0, limit).map((row) => (
            <li key={row.id}>
              <button
                type="button"
                data-testid="statement-picker-row"
                aria-current={row.id === currentId || undefined}
                onClick={() => onPick(row.id)}
                className={`grid w-full grid-cols-[minmax(0,1fr)_auto] gap-x-3 rounded-lg px-2 py-2.5 text-start hover:bg-[#F8F8FA] ${row.id === currentId ? 'bg-[#F1EDFA]' : ''}`}
              >
                <span className="min-w-0 break-words font-bold text-[#242333]"><bdi>{row.partyName}</bdi></span>
                {showAmount(row.invoiceType) ? <bdi dir="ltr" className="whitespace-nowrap font-bold tabular-nums">{row.totalAmount.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} {row.currencyCode}</bdi> : <span />}
                <span className="text-sm text-[#68657A]"><bdi dir="ltr" className="font-bold text-[#54349A]">{row.invoiceNo || '—'}</bdi> · <bdi dir="ltr">{row.invoiceDate.slice(0, 10) || '—'}</bdi></span>
                <span className={`self-center justify-self-end rounded-md px-2 text-xs font-bold ${row.invoiceType === 'sale' ? 'bg-emerald-50 text-emerald-700' : 'bg-indigo-50 text-indigo-700'}`}>
                  {row.invoiceType === 'sale' ? t('allInvoices.typeSale') : t('allInvoices.typePurchase')}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {!loading && rows.length > limit && (
        <button type="button" onClick={() => setLimit((n) => n + PAGE)} className="mt-2 min-h-11 w-full rounded-[9px] border border-[#E5E3EB] text-sm font-bold text-[#54349A] hover:bg-[#F8F8FA]">
          {t('picker.more', { n: rows.length - limit })}
        </button>
      )}
    </div>
  );
};

export const StatementInvoiceDrawer = ({ onClose, children }: { onClose: () => void; children: React.ReactNode }) => {
  const { t } = useTranslation('invoiceStatement');
  const panelRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // على اللمس لا نفتح لوحة المفاتيح فوق القائمة قبل أن يطلبها المستخدم
    if (window.matchMedia('(pointer: fine)').matches) panelRef.current?.querySelector<HTMLElement>('[data-autofocus]')?.focus();
    else panelRef.current?.focus();
  }, []);
  return createPortal(
    <div className="fixed inset-0 z-[1200] flex bg-slate-950/45" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div
        ref={panelRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={t('picker.title')}
        data-testid="statement-drawer"
        onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); onClose(); } }}
        className="flex h-dvh w-full max-w-md flex-col bg-white shadow-2xl outline-none"
      >
        <div className="flex items-center justify-between border-b border-[#E5E3EB] px-4 py-2.5">
          <h3 className="text-[17px] font-bold text-[#242333]">{t('picker.title')}</h3>
          <button type="button" onClick={onClose} aria-label={t('picker.close')} className="inline-flex h-11 w-11 items-center justify-center rounded-lg text-[#68657A] hover:bg-[#F8F8FA]"><X className="h-5 w-5" /></button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-4">{children}</div>
      </div>
    </div>,
    document.body,
  );
};
