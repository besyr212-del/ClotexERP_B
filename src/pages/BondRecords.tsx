import React, { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowDownRight,
  ArrowUpRight,
  ChevronLeft,
  ChevronRight,
  Filter,
  Loader2,
  Printer,
  Search,
  X,
} from 'lucide-react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { DateInput } from '../components/common/DateInput';
import { useToast } from '../components/NonBlockingToast';
import { TelegramSendButton } from '../components/telegram/TelegramSendButton';
import { BTN_PLAIN, BTN_PRIMARY, BTN_SOFT, CARD, FIELD, LABEL, LINK, Money, Tag } from '../components/treasury/treasuryUi';
import { VoucherPrintModal } from '../components/VoucherPrintModal';
import { usePermissions } from '../hooks/usePermissions';
import { listCashboxes, type CashboxDto } from '../lib/api/cashboxesApi';
import { ApiRequestError } from '../lib/api/client';
import { listVouchers, type VoucherRow, type VoucherStatus, type VoucherType } from '../lib/api/vouchersApi';
import { fmtDate } from '../lib/dateFormat';
import { useLiveRefresh } from '../lib/liveSync';
import { cashboxNameText } from '../lib/serverTextTr';
import { sendTelegramVoucherFromRow } from '../lib/telegramVoucher';
import { VOUCHER_PURPOSES, voucherPurposeAr, type VoucherPurpose } from '../lib/voucherPurpose';
import type { PayMethod } from '../lib/vouchers/paymentMeans';
import {
  canVoucherAction,
  payMethodLabel,
  voucherAccountsSummary,
  voucherPaymentMethodLabel,
} from '../lib/vouchers/voucherMethodDisplay';

type TypeFilter = '' | VoucherType;
type StatusFilter = '' | VoucherStatus;
type PurposeFilter = '' | VoucherPurpose;
type PartyFilter = '' | 'CUSTOMER' | 'SUPPLIER' | 'PARTNER' | 'EMPLOYEE' | 'GL_ACCOUNT' | 'OTHER';
type MethodFilter = '' | PayMethod;

const PAY_METHOD_OPTIONS: PayMethod[] = ['CASH', 'BANK', 'INSTAPAY', 'WALLET', 'CHECK'];
const PAGE_SIZE = 50;

export const BondRecords = () => {
  const { t, i18n } = useTranslation('bondRecords');
  const isRtl = (i18n.language || 'ar').startsWith('ar');
  const navigate = useNavigate();
  const { user } = usePermissions();
  /** من زر «بحث عن سند» في شاشة السند: ‎?type= فتُفتح على نوعه والمؤشر في خانة البحث. */
  const typeParam = useSearchParams()[0].get('type');
  const { showToast } = useToast();

  const [bonds, setBonds] = useState<VoucherRow[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [cashboxes, setCashboxes] = useState<CashboxDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [telegramBusyId, setTelegramBusyId] = useState<string | null>(null);
  const [printVoucher, setPrintVoucher] = useState<VoucherRow | null>(null);

  const [searchTerm, setSearchTerm] = useState('');
  const [searchDebounced, setSearchDebounced] = useState('');
  const [typeFilter, setTypeFilter] = useState<TypeFilter>(() =>
    typeParam === 'RECEIPT' || typeParam === 'PAYMENT' ? typeParam : '',
  );
  const [methodFilter, setMethodFilter] = useState<MethodFilter>('');
  const [cashboxFilter, setCashboxFilter] = useState('');
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('');
  const [purposeFilter, setPurposeFilter] = useState<PurposeFilter>('');
  const [partyFilter, setPartyFilter] = useState<PartyFilter>('');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');

  const canPrint = canVoucherAction(user, 'print');

  useEffect(() => {
    listCashboxes({ active: true })
      .then((r) => setCashboxes(r.data ?? []))
      .catch(() => setCashboxes([]));
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      const next = searchTerm.trim();
      setSearchDebounced((prev) => {
        if (prev !== next) setPage(1);
        return next;
      });
    }, 300);
    return () => window.clearTimeout(timer);
  }, [searchTerm]);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await listVouchers({
        page,
        pageSize: PAGE_SIZE,
        search: searchDebounced || undefined,
        type: typeFilter || undefined,
        paymentMethod: methodFilter || undefined,
        cashboxId: cashboxFilter || undefined,
        status: statusFilter || undefined,
        partyType: partyFilter || undefined,
        purpose: purposeFilter || undefined,
        dateFrom: dateFrom || undefined,
        dateTo: dateTo || undefined,
      });
      setBonds(res.data);
      setTotal(res.total ?? res.data.length);
    } catch (e) {
      setError(e instanceof ApiRequestError ? e.message : t('error.loadFailed'));
    } finally {
      setLoading(false);
    }
  }, [
    page,
    searchDebounced,
    typeFilter,
    methodFilter,
    cashboxFilter,
    statusFilter,
    purposeFilter,
    partyFilter,
    dateFrom,
    dateTo,
    t,
  ]);

  useLiveRefresh(['treasury', 'accounts', 'customers', 'suppliers'], () => void load());

  useEffect(() => {
    void load();
  }, [load]);

  const clearAdvanced = () => {
    setStatusFilter('');
    setPurposeFilter('');
    setPartyFilter('');
    setDateFrom('');
    setDateTo('');
    setPage(1);
  };

  const activeAdvancedCount = [statusFilter, purposeFilter, partyFilter, dateFrom, dateTo].filter(Boolean).length;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  const typeLabel = (type: string) => (type === 'RECEIPT' ? t('type.receipt') : t('type.payment'));
  const statusLabel = (status: string) => {
    if (status === 'DRAFT') return t('status.draft');
    if (status === 'CONFIRMED') return t('status.confirmed');
    if (status === 'CANCELLED') return t('status.cancelled');
    return status;
  };

  const handleSendTelegram = async (bond: VoucherRow) => {
    setTelegramBusyId(bond.id);
    try {
      await sendTelegramVoucherFromRow(bond);
      showToast({ type: 'success', message: t('toast.telegramSent') });
    } catch (e) {
      showToast({
        type: 'error',
        message: e instanceof Error ? e.message : t('toast.telegramError'),
      });
    } finally {
      setTelegramBusyId(null);
    }
  };

  return (
    <div className="mx-auto max-w-7xl space-y-5 pb-24 text-[#242333]" data-testid="bond-records-root">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-2xl font-extrabold text-[#242333]">{t('title')}</h2>
          <p className="mt-1 text-sm text-[#68657A]">{t('subtitle')}</p>
        </div>
        <div
          className="rounded-lg border border-[#DDD3F1] bg-[#F1EDFA] px-3.5 py-1.5 text-sm font-bold text-[#54349A]"
          data-testid="bond-records-total"
        >
          {t('pagination.totalCount', { count: total })}
        </div>
      </div>

      {error && (
        <div role="alert" className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm font-semibold text-rose-800">
          {error}
        </div>
      )}

      <div className={`${CARD} overflow-hidden`}>
        {/* شريط البحث والفلاتر الأساسية */}
        <div className="border-b border-[#E5E3EB] bg-[#F8F8FA] p-3.5 sm:p-4">
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-12">
            <div className="relative sm:col-span-2 lg:col-span-4">
              <Search className="pointer-events-none absolute start-3 top-3.5 h-5 w-5 text-[#68657A]" />
              <input
                type="text"
                autoFocus={Boolean(typeParam)}
                data-testid="bond-records-search"
                placeholder={t('filters.searchPlaceholder')}
                value={searchTerm}
                onChange={(event) => setSearchTerm(event.target.value)}
                className={`${FIELD} ps-10`}
              />
            </div>

            <div className="lg:col-span-2">
              <select
                value={typeFilter}
                data-testid="bond-records-type-filter"
                onChange={(e) => {
                  setTypeFilter(e.target.value as TypeFilter);
                  setPage(1);
                }}
                className={FIELD}
                aria-label={t('filters.typeFilterTitle')}
              >
                <option value="">{t('filters.allBonds')}</option>
                <option value="RECEIPT">{t('filters.receiptOnly')}</option>
                <option value="PAYMENT">{t('filters.paymentOnly')}</option>
              </select>
            </div>

            <div className="lg:col-span-2">
              <select
                value={methodFilter}
                data-testid="bond-records-method-filter"
                onChange={(e) => {
                  setMethodFilter(e.target.value as MethodFilter);
                  setPage(1);
                }}
                className={FIELD}
                aria-label={t('filters.paymentMethodLabel')}
              >
                <option value="">{t('filters.allMethods')}</option>
                {PAY_METHOD_OPTIONS.map((m) => (
                  <option key={m} value={m}>
                    {payMethodLabel(m)}
                  </option>
                ))}
              </select>
            </div>

            <div className="lg:col-span-2">
              <select
                value={cashboxFilter}
                data-testid="bond-records-cashbox-filter"
                onChange={(e) => {
                  setCashboxFilter(e.target.value);
                  setPage(1);
                }}
                className={FIELD}
                aria-label={t('filters.cashboxLabel')}
              >
                <option value="">{t('filters.allCashboxes')}</option>
                {cashboxes.map((cb) => (
                  <option key={cb.id} value={cb.id}>
                    {cashboxNameText(cb.name)} ({cb.currency_code})
                  </option>
                ))}
              </select>
            </div>

            <div className="sm:col-span-2 lg:col-span-2">
              <button
                type="button"
                data-testid="bond-records-advanced-toggle"
                onClick={() => setShowAdvanced((v) => !v)}
                className={`w-full ${showAdvanced || activeAdvancedCount > 0 ? BTN_PRIMARY : BTN_SOFT}`}
              >
                <Filter className="h-4 w-4 shrink-0" />
                <span className="truncate">{t('filters.advancedFilter')}</span>
                {activeAdvancedCount > 0 ? (
                  <span className="rounded-full bg-white/25 px-1.5 py-0.5 text-xs font-extrabold">{activeAdvancedCount}</span>
                ) : null}
              </button>
            </div>
          </div>
        </div>

        {showAdvanced ? (
          <div className="grid grid-cols-1 gap-3 border-b border-[#E5E3EB] bg-white px-4 py-3.5 sm:grid-cols-2 lg:grid-cols-5">
            <div>
              <label className={LABEL}>{t('filters.statusLabel')}</label>
              <select
                value={statusFilter}
                data-testid="bond-records-status-filter"
                onChange={(e) => {
                  setStatusFilter(e.target.value as StatusFilter);
                  setPage(1);
                }}
                className={FIELD}
              >
                <option value="">{t('filters.all')}</option>
                <option value="CONFIRMED">{t('status.confirmed')}</option>
                <option value="DRAFT">{t('status.draft')}</option>
                <option value="CANCELLED">{t('status.cancelled')}</option>
              </select>
            </div>
            <div>
              <label className={LABEL}>{t('filters.purposeLabel')}</label>
              <select
                value={purposeFilter}
                onChange={(e) => {
                  setPurposeFilter(e.target.value as PurposeFilter);
                  setPage(1);
                }}
                className={FIELD}
              >
                <option value="">{t('filters.all')}</option>
                {VOUCHER_PURPOSES.map((p) => (
                  <option key={p} value={p}>
                    {voucherPurposeAr(p)}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className={LABEL}>{t('filters.partyTypeLabel')}</label>
              <select
                value={partyFilter}
                onChange={(e) => {
                  setPartyFilter(e.target.value as PartyFilter);
                  setPage(1);
                }}
                className={FIELD}
              >
                <option value="">{t('filters.all')}</option>
                <option value="CUSTOMER">{t('filters.partyCustomer')}</option>
                <option value="SUPPLIER">{t('filters.partySupplier')}</option>
                <option value="PARTNER">{t('filters.partyPartner')}</option>
                <option value="EMPLOYEE">{t('filters.partyEmployee')}</option>
                <option value="GL_ACCOUNT">{t('filters.partyGlAccount')}</option>
                <option value="OTHER">{t('filters.partyOther')}</option>
              </select>
            </div>
            <div>
              <label className={LABEL}>{t('filters.dateFrom')}</label>
              <DateInput
                value={dateFrom}
                onChange={(e) => {
                  setDateFrom(e.target.value);
                  setPage(1);
                }}
                className={FIELD}
              />
            </div>
            <div>
              <label className={LABEL}>{t('filters.dateTo')}</label>
              <DateInput
                value={dateTo}
                onChange={(e) => {
                  setDateTo(e.target.value);
                  setPage(1);
                }}
                className={FIELD}
              />
            </div>
            <div className="flex justify-end sm:col-span-2 lg:col-span-5">
              <button
                type="button"
                onClick={clearAdvanced}
                disabled={activeAdvancedCount === 0}
                className="inline-flex items-center gap-1.5 px-2 py-1 text-sm font-semibold text-[#68657A] hover:text-rose-700 disabled:opacity-40"
              >
                <X className="h-4 w-4" />
                {t('filters.clearAdvanced')}
              </button>
            </div>
          </div>
        ) : null}

        {/* عرض الكمبيوتر والتابلت: جدول موحّد */}
        <div className="hidden overflow-x-auto md:block" data-testid="bond-records-desktop-table">
          <table className="w-full text-start text-sm">
            <thead className="border-b border-[#E5E3EB] bg-[#F8F8FA] text-xs font-bold text-[#68657A]">
              <tr>
                <th className="px-4 py-3 text-start">{t('table.voucherNo')}</th>
                <th className="px-4 py-3 text-start">{t('table.type')}</th>
                <th className="px-4 py-3 text-start">{t('table.date')}</th>
                <th className="px-4 py-3 text-start">{t('table.party')}</th>
                <th className="px-4 py-3 text-start">{t('table.paymentMethod')}</th>
                <th className="px-4 py-3 text-start">{t('table.cashbox')}</th>
                <th className="px-4 py-3 text-end">{t('table.amount')}</th>
                <th className="px-4 py-3 text-start">{t('table.status')}</th>
                <th className="px-4 py-3 text-start">{t('table.actions')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#E5E3EB]">
              {loading ? (
                <tr>
                  <td colSpan={9} className="px-6 py-12 text-center text-[#68657A]">
                    <Loader2 className="me-2 inline h-5 w-5 animate-spin text-[#54349A]" />
                    {t('table.loading')}
                  </td>
                </tr>
              ) : bonds.length === 0 ? (
                <tr>
                  <td colSpan={9} className="px-6 py-12 text-center text-[#68657A]">
                    {t('table.noResults')}
                  </td>
                </tr>
              ) : (
                bonds.map((bond) => {
                  const methodText = voucherPaymentMethodLabel(bond);
                  const accountsText = voucherAccountsSummary(bond) || '—';
                  return (
                    <tr key={bond.id} className="bg-white transition-colors hover:bg-[#FBFAFD]" data-testid="bond-records-row">
                      <td className="px-4 py-3.5 font-mono font-bold">
                        <button
                          type="button"
                          onClick={() => navigate(`/bonds/records/${bond.id}`)}
                          className={LINK}
                          title={t('table.openBond')}
                        >
                          <bdi dir="ltr">{bond.voucher_no}</bdi>
                        </button>
                      </td>
                      <td className="px-4 py-3.5">
                        <span
                          className={`inline-flex items-center gap-1 font-bold ${
                            bond.voucher_type === 'RECEIPT' ? 'text-[#12613C]' : 'text-[#9F1C28]'
                          }`}
                        >
                          {bond.voucher_type === 'RECEIPT' ? (
                            <ArrowDownRight className="h-4 w-4 shrink-0" />
                          ) : (
                            <ArrowUpRight className="h-4 w-4 shrink-0" />
                          )}
                          {typeLabel(bond.voucher_type)}
                        </span>
                      </td>
                      <td className="whitespace-nowrap px-4 py-3.5 font-medium text-[#68657A]">
                        <bdi dir="ltr">{fmtDate(bond.voucher_date)}</bdi>
                      </td>
                      <td className="max-w-[200px] truncate px-4 py-3.5 font-bold text-[#242333]" title={[bond.party_name, voucherPurposeAr(bond.purpose), bond.description].filter(Boolean).join(' · ')}>
                        {bond.party_name || '—'}
                        {(bond.purpose || bond.description) && (
                          <span className="block truncate text-xs font-medium text-[#68657A]" data-testid="bond-row-note">
                            {[bond.purpose ? voucherPurposeAr(bond.purpose) : '', bond.description].filter(Boolean).join(' · ')}
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-3.5" data-testid="bond-row-method">
                        <Tag kind="BANK">{methodText}</Tag>
                      </td>
                      <td
                        className="max-w-[180px] truncate px-4 py-3.5 font-medium text-[#4C495E]"
                        title={accountsText}
                        data-testid="bond-row-accounts"
                      >
                        {accountsText}
                      </td>
                      <td
                        className={`whitespace-nowrap px-4 py-3.5 text-end text-base font-extrabold ${
                          bond.voucher_type === 'RECEIPT' ? 'text-[#12613C]' : 'text-[#9F1C28]'
                        }`}
                        data-testid="bond-row-amount"
                      >
                        <Money value={bond.amount} currency={bond.currency_code} />
                      </td>
                      <td className="px-4 py-3.5">
                        <Tag kind={bond.status}>{statusLabel(bond.status)}</Tag>
                      </td>
                      <td className="px-4 py-3.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          {canPrint && bond.status !== 'DRAFT' && (
                            <button
                              type="button"
                              onClick={() => setPrintVoucher(bond)}
                              className="inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-[#E5E3EB] bg-white px-2.5 py-1.5 text-xs font-bold text-[#242333] hover:border-[#54349A]"
                              title={t('table.printBond')}
                            >
                              <Printer className="h-3.5 w-3.5 text-[#54349A]" />
                              <span>{t('table.print')}</span>
                            </button>
                          )}
                          {canPrint && bond.status === 'CONFIRMED' ? (
                            <TelegramSendButton
                              size="compact"
                              label={t('table.telegram')}
                              busy={telegramBusyId === bond.id}
                              onClick={() => void handleSendTelegram(bond)}
                            />
                          ) : null}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {/* عرض الجوال (390×844): بطاقات بلا أي تمرير أفقي */}
        <div className="space-y-3 p-3 md:hidden" data-testid="bond-records-mobile-cards">
          {loading ? (
            <div className="py-10 text-center text-sm text-[#68657A]">
              <Loader2 className="me-2 inline h-5 w-5 animate-spin text-[#54349A]" />
              {t('table.loading')}
            </div>
          ) : bonds.length === 0 ? (
            <div className="py-10 text-center text-sm text-[#68657A]">{t('table.noResults')}</div>
          ) : (
            bonds.map((bond) => {
              const methodText = voucherPaymentMethodLabel(bond);
              const accountsText = voucherAccountsSummary(bond) || '—';
              return (
                <div
                  key={bond.id}
                  className="space-y-2.5 rounded-xl border border-[#E5E3EB] bg-white p-3.5 shadow-sm"
                  data-testid="bond-records-card"
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => navigate(`/bonds/records/${bond.id}`)}
                          className={`font-mono text-base ${LINK}`}
                        >
                          <bdi dir="ltr">{bond.voucher_no}</bdi>
                        </button>
                        <Tag kind={bond.voucher_type === 'RECEIPT' ? 'CASH' : 'RETURNED'}>
                          {typeLabel(bond.voucher_type)}
                        </Tag>
                        <Tag kind={bond.status}>{statusLabel(bond.status)}</Tag>
                      </div>
                      <div className="text-xs font-semibold text-[#68657A]">
                        <bdi dir="ltr">{fmtDate(bond.voucher_date)}</bdi>
                      </div>
                    </div>
                    <div
                      className={`text-end text-lg font-extrabold ${
                        bond.voucher_type === 'RECEIPT' ? 'text-[#12613C]' : 'text-[#9F1C28]'
                      }`}
                    >
                      <Money value={bond.amount} currency={bond.currency_code} />
                    </div>
                  </div>

                  {bond.party_name?.trim() ? (
                    <div className="break-words text-sm font-bold text-[#242333]">{bond.party_name}</div>
                  ) : null}
                  {(bond.purpose || bond.description) && (
                    <div className="line-clamp-2 break-words text-xs font-medium text-[#68657A]">
                      {[bond.purpose ? voucherPurposeAr(bond.purpose) : '', bond.description].filter(Boolean).join(' · ')}
                    </div>
                  )}

                  <div className="flex flex-wrap items-center gap-1.5 text-xs">
                    <Tag kind="BANK">{methodText}</Tag>
                    {accountsText !== '—' && (
                      <span className="rounded-md bg-[#F8F8FA] px-2 py-0.5 font-semibold text-[#4C495E]">
                        {accountsText}
                      </span>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#E5E3EB] pt-2.5">
                    <button
                      type="button"
                      onClick={() => navigate(`/bonds/records/${bond.id}`)}
                      className="inline-flex min-h-10 items-center rounded-lg bg-[#F1EDFA] px-3 py-1.5 text-xs font-bold text-[#54349A]"
                    >
                      {t('table.openBond')}
                    </button>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {canPrint && bond.status !== 'DRAFT' && (
                        <button
                          type="button"
                          onClick={() => setPrintVoucher(bond)}
                          className="inline-flex min-h-10 items-center gap-1 rounded-lg border border-[#E5E3EB] bg-white px-2.5 py-1.5 text-xs font-bold text-[#242333]"
                        >
                          <Printer className="h-3.5 w-3.5 text-[#54349A]" />
                          <span>{t('table.print')}</span>
                        </button>
                      )}
                      {canPrint && bond.status === 'CONFIRMED' ? (
                        <TelegramSendButton
                          size="compact"
                          label={t('table.telegram')}
                          busy={telegramBusyId === bond.id}
                          onClick={() => void handleSendTelegram(bond)}
                        />
                      ) : null}
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* شريط الصفحات والعدد الكلي */}
        <div
          className="flex flex-wrap items-center justify-between gap-3 border-t border-[#E5E3EB] bg-[#F8F8FA] px-4 py-3"
          data-testid="bond-records-pagination"
        >
          <span className="text-xs font-bold text-[#68657A]">
            {t('pagination.pageIndicator', { page, totalPages })} · {t('pagination.totalCount', { count: total })}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              data-testid="bond-records-prev-page"
              disabled={page <= 1 || loading}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              className={`${BTN_PLAIN} min-h-10 px-3 text-xs`}
            >
              {isRtl ? <ChevronRight className="h-4 w-4" /> : <ChevronLeft className="h-4 w-4" />}
              <span>{t('pagination.prev')}</span>
            </button>
            <button
              type="button"
              data-testid="bond-records-next-page"
              disabled={page >= totalPages || loading}
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              className={`${BTN_PLAIN} min-h-10 px-3 text-xs`}
            >
              <span>{t('pagination.next')}</span>
              {isRtl ? <ChevronLeft className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
            </button>
          </div>
        </div>
      </div>

      <VoucherPrintModal
        isOpen={Boolean(printVoucher)}
        voucher={printVoucher}
        onClose={() => setPrintVoucher(null)}
      />
    </div>
  );
};
