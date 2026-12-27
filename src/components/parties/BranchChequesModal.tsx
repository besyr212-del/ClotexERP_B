import { useWorkspaceTabActive } from '../../lib/workspace/tabContext';
import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ExternalLink, Filter, Loader2, X } from 'lucide-react';
import type { AuthUser } from '../../lib/api/authApi';
import {
  listFilteredCustomerCheques,
  type BranchChequesResult,
  type SideFilter,
} from '../../lib/api/partyBalancesApi';
import { fmtDate } from '../../lib/dateFormat';
import { nf } from '../../lib/partyBalancesReportModel';
import { canAccessRoute, canViewModule } from '../../lib/permissionNav';

export type ChequeKpiBucket = 'any' | 'endorsed' | 'overdue' | 'returned';

const BUCKET_TITLES: Record<ChequeKpiBucket, string> = {
  any: 'الشيكات غير المحصلة (قيد التحصيل + المظهّرة)',
  endorsed: 'الشيكات المظهّرة للموردين',
  overdue: 'الشيكات المتأخرة عن الاستحقاق',
  returned: 'الشيكات المرتجعة',
};

const STATUS_BADGE: Record<string, { label: string; cls: string }> = {
  RECEIVED: { label: 'في الحفظة', cls: 'bg-amber-50 text-amber-800 border-amber-200' },
  DEPOSITED: { label: 'مودع بالبنك', cls: 'bg-indigo-50 text-indigo-800 border-indigo-200' },
  PAID_OUT: { label: 'مظهّر لمورد', cls: 'bg-purple-50 text-[#4C3890] border-purple-200' },
  RETURNED: { label: 'مرتجع', cls: 'bg-rose-50 text-rose-800 border-rose-200' },
};

export interface BranchChequesModalProps {
  open: boolean;
  bucket: ChequeKpiBucket | null;
  filters: {
    search?: string;
    currency?: string;
    side?: SideFilter;
    onlyWithBalance?: boolean;
    onlyAlerts?: boolean;
    salesRepId?: string;
  };
  me: AuthUser | null;
  onClose: () => void;
  onFilterTableByCheque?: (bucket: ChequeKpiBucket) => void;
}

export const BranchChequesModal: React.FC<BranchChequesModalProps> = ({
  open,
  bucket,
  filters,
  me,
  onClose,
  onFilterTableByCheque,
}) => {
  const [result, setResult] = useState<BranchChequesResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open || !bucket) return;
    let active = true;
    setLoading(true);
    setError('');
    void listFilteredCustomerCheques({
      bucket,
      search: filters.search,
      currency: filters.currency,
      side: filters.side,
      onlyWithBalance: filters.onlyWithBalance,
      onlyAlerts: filters.onlyAlerts,
      salesRepId: filters.salesRepId,
    })
      .then((res) => {
        if (active) setResult(res);
      })
      .catch((e) => {
        if (active) setError(e instanceof Error ? e.message : 'تعذر تحميل تفاصيل الشيكات');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [
    open,
    bucket,
    filters.search,
    filters.currency,
    filters.side,
    filters.onlyWithBalance,
    filters.onlyAlerts,
    filters.salesRepId,
  ]);

  const tabActive = useWorkspaceTabActive();
  useEffect(() => {
    if (!open) return;
    if (!tabActive) return undefined;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [open, onClose, tabActive]);

  if (!open || !bucket) return null;

  const canStatement = canAccessRoute(me, '/customers/statement');
  const canVoucher = canViewModule(me, 'treasury.vouchers') || canAccessRoute(me, '/bonds');
  const canVault = canAccessRoute(me, '/treasury/checks-vault');

  return (
    <div
      className="fixed inset-0 z-[1200] flex items-center justify-center bg-slate-950/55 p-2.5 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label={BUCKET_TITLES[bucket]}
      data-testid="branch-cheques-modal"
      dir="rtl"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="flex max-h-[90vh] w-full max-w-5xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-[#f6f3fc] px-4 py-3">
          <div>
            <h3 className="text-base font-black text-[#4C3890] sm:text-lg">{BUCKET_TITLES[bucket]}</h3>
            <p className="text-[11px] text-slate-600">
              الشيكات والأطراف المطابقة للمؤشر والفلاتر الحالية للفرع
            </p>
          </div>
          <div className="flex items-center gap-2">
            {onFilterTableByCheque && (
              <button
                type="button"
                data-testid="branch-cheques-apply-filter-btn"
                onClick={() => {
                  onFilterTableByCheque(bucket);
                  onClose();
                }}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[#4C3890]/30 bg-white px-3 py-1.5 text-xs font-bold text-[#4C3890] hover:bg-[#4C3890] hover:text-white"
              >
                <Filter className="h-3.5 w-3.5" />
                تصفية الجدول بهذه الشيكات
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label="إغلاق"
              className="rounded-lg p-1.5 text-slate-500 hover:bg-white hover:text-slate-800"
            >
              <X className="h-5 w-5" />
            </button>
          </div>
        </div>

        <div className="flex-1 space-y-3 overflow-y-auto p-3 sm:p-4">
          {result && result.totalsByCurrency.length > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              {result.totalsByCurrency.map((t) => (
                <div
                  key={t.currency}
                  className="inline-flex items-center gap-2 rounded-xl border border-[#4C3890]/20 bg-[#f6f3fc] px-3 py-1.5 text-xs"
                >
                  <span className="rounded bg-[#4C3890] px-1.5 py-0.5 font-mono text-[10px] font-bold text-white">
                    {t.currency}
                  </span>
                  <span className="font-bold text-slate-700">{t.count} شيك</span>
                  <span className="font-mono font-black text-[#4C3890] tabular-nums">{nf(t.amount)}</span>
                </div>
              ))}
            </div>
          )}

          {loading ? (
            <div className="flex items-center justify-center gap-2 py-12 text-sm text-slate-500">
              <Loader2 className="h-5 w-5 animate-spin text-[#4C3890]" />
              جارٍ تحميل تفاصيل الشيكات…
            </div>
          ) : error ? (
            <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs font-bold text-rose-800">
              {error}
            </div>
          ) : !result || result.rows.length === 0 ? (
            <div className="rounded-xl border border-dashed border-slate-200 py-10 text-center text-sm text-slate-400">
              لا توجد شيكات مطابقة ضمن الفلاتر الحالية.
            </div>
          ) : (
            <>
              {/* Desktop table */}
              <div className="hidden overflow-x-auto rounded-xl border border-slate-200 md:block">
                <table className="w-full border-collapse text-right text-xs">
                  <thead className="sticky top-0 z-10 bg-[#4C3890] text-white">
                    <tr>
                      <th className="px-3 py-2.5 font-bold">العميل</th>
                      <th className="px-3 py-2.5 font-bold">رقم الشيك</th>
                      <th className="px-3 py-2.5 font-bold">البنك</th>
                      <th className="px-3 py-2.5 text-left font-bold">المبلغ</th>
                      <th className="px-3 py-2.5 font-bold">العملة</th>
                      <th className="px-3 py-2.5 font-bold">الاستحقاق</th>
                      <th className="px-3 py-2.5 font-bold">الحالة</th>
                      <th className="px-3 py-2.5 font-bold">السندات / التظهير</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {result.rows.map((r) => {
                      const badge = STATUS_BADGE[r.status] ?? {
                        label: r.status,
                        cls: 'bg-slate-100 text-slate-700 border-slate-200',
                      };
                      return (
                        <tr key={r.checkId} className="hover:bg-slate-50/80">
                          <td className="px-3 py-2 font-bold text-slate-900">
                            {canStatement ? (
                              <Link
                                to={`/customers/statement?customerId=${r.customerId}`}
                                onClick={onClose}
                                className="text-[#4C3890] hover:underline"
                              >
                                {r.customerName}
                              </Link>
                            ) : (
                              r.customerName
                            )}
                            {r.customerCode && (
                              <span className="mr-1.5 font-mono text-[10px] font-normal text-slate-400">
                                {r.customerCode}
                              </span>
                            )}
                          </td>
                          <td className="px-3 py-2 font-mono font-semibold">
                            {canVault ? (
                              <Link
                                to={`/treasury/checks-vault?check=${encodeURIComponent(r.checkNo)}`}
                                onClick={onClose}
                                className="inline-flex items-center gap-1 text-indigo-700 hover:underline"
                              >
                                {r.checkNo}
                                <ExternalLink className="h-3 w-3 opacity-60" />
                              </Link>
                            ) : (
                              r.checkNo
                            )}
                          </td>
                          <td className="px-3 py-2 text-slate-700">{r.bankName || '—'}</td>
                          <td className="px-3 py-2 text-left font-mono font-black text-slate-900 tabular-nums">
                            {nf(r.amount)}
                          </td>
                          <td className="px-3 py-2 font-mono text-[11px] font-bold text-slate-600">
                            {r.currency}
                          </td>
                          <td className="px-3 py-2 font-mono text-[11px] text-slate-700">
                            {fmtDate(r.dueDate)}
                            {r.overdue && (
                              <span className="mr-1.5 rounded bg-rose-100 px-1.5 py-0.5 font-sans text-[10px] font-bold text-rose-700">
                                متأخر
                              </span>
                            )}
                            {r.dueToday && !r.overdue && (
                              <span className="mr-1.5 rounded bg-amber-100 px-1.5 py-0.5 font-sans text-[10px] font-bold text-amber-800">
                                اليوم
                              </span>
                            )}
                          </td>
                          <td className="px-3 py-2">
                            <span className={`inline-block rounded-full border px-2 py-0.5 text-[10px] font-bold ${badge.cls}`}>
                              {badge.label}
                            </span>
                          </td>
                          <td className="px-3 py-2 text-[11px] text-slate-600">
                            <div className="flex flex-wrap items-center gap-1.5">
                              {r.receiptVoucherNo && (
                                canVoucher && r.receiptVoucherId ? (
                                  <Link
                                    to={`/bonds/records/${r.receiptVoucherId}`}
                                    onClick={onClose}
                                    className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-indigo-700 hover:underline"
                                  >
                                    قبض {r.receiptVoucherNo}
                                  </Link>
                                ) : (
                                  <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono">
                                    قبض {r.receiptVoucherNo}
                                  </span>
                                )
                              )}
                              {r.endorsedTo && (
                                <span className="text-purple-800">
                                  → {r.endorsedTo}
                                  {r.paymentVoucherNo && (
                                    canVoucher && r.paymentVoucherId ? (
                                      <Link
                                        to={`/bonds/records/${r.paymentVoucherId}`}
                                        onClick={onClose}
                                        className="mr-1 font-mono text-indigo-700 hover:underline"
                                      >
                                        ({r.paymentVoucherNo})
                                      </Link>
                                    ) : (
                                      <span className="mr-1 font-mono">({r.paymentVoucherNo})</span>
                                    )
                                  )}
                                </span>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {/* Mobile cards */}
              <div className="space-y-2 md:hidden">
                {result.rows.map((r) => {
                  const badge = STATUS_BADGE[r.status] ?? {
                    label: r.status,
                    cls: 'bg-slate-100 text-slate-700 border-slate-200',
                  };
                  return (
                    <div
                      key={r.checkId}
                      className="rounded-xl border border-slate-200 bg-white p-3 text-xs shadow-xs"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="font-bold text-slate-900">
                            {canStatement ? (
                              <Link
                                to={`/customers/statement?customerId=${r.customerId}`}
                                onClick={onClose}
                                className="text-[#4C3890] hover:underline"
                              >
                                {r.customerName}
                              </Link>
                            ) : (
                              r.customerName
                            )}
                          </div>
                          <div className="mt-0.5 font-mono text-[11px] text-slate-500">
                            شيك #{r.checkNo} {r.bankName ? `· ${r.bankName}` : ''}
                          </div>
                        </div>
                        <span className={`shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-bold ${badge.cls}`}>
                          {badge.label}
                        </span>
                      </div>
                      <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-2">
                        <span className="font-mono text-sm font-black text-slate-900 tabular-nums">
                          {nf(r.amount)} {r.currency}
                        </span>
                        <span className="font-mono text-[11px] text-slate-600">
                          استحقاق: {fmtDate(r.dueDate)}
                          {r.overdue && <span className="mr-1 font-sans font-bold text-rose-700">(متأخر)</span>}
                        </span>
                      </div>
                      {r.endorsedTo && (
                        <div className="mt-1 text-[11px] text-purple-800">مظهّر إلى: {r.endorsedTo}</div>
                      )}
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
