import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowLeft, Loader2, Plus } from 'lucide-react';
import { listIntakeOperations, type IntakeOperationListRow } from '../../lib/api/intakeOperationsApi';
import { useToast } from '../../components/NonBlockingToast';

const ACTION_LABEL: Record<string, string> = {
  STOCK: 'مخزون',
  RETURN: 'مرتجع',
  PURCHASE: 'شراء',
  PROCESSING: 'مصنعية',
};

const STATUS_STYLE: Record<string, { label: string; cls: string }> = {
  DRAFT: { label: 'غير منتهية', cls: 'border-amber-200 bg-amber-50 text-amber-800' },
  COMPLETED: { label: 'منتهية', cls: 'border-emerald-200 bg-emerald-50 text-emerald-800' },
  VOID: { label: 'ملغاة', cls: 'border-[#E5E3EB] bg-[#F8F8FA] text-slate-500' },
};

function resultLabel(r: IntakeOperationListRow): string {
  if (r.result_return_invoice_id) return 'مسودة مرتجع';
  if (r.result_sales_invoice_id) return 'مسودة بيع';
  if (r.result_dispatch_slip_id) return 'إرسالية';
  if (r.result_external_job_id) return 'مهمة مصنعية';
  return '—';
}

/** سجل عمليات الإدخال (IN): المرجع الرسمي الوحيد بدل مسودات المتصفح. */
export const IntakeOperationsList: React.FC = () => {
  const { showToast } = useToast();
  const [scope, setScope] = useState<'pending' | 'all'>('pending');
  const [rows, setRows] = useState<IntakeOperationListRow[]>([]);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setRows(await listIntakeOperations(scope));
    } catch {
      showToast({ type: 'error', message: 'تعذّر تحميل عمليات الإدخال' });
    } finally {
      setLoading(false);
    }
  }, [scope, showToast]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className="mx-auto max-w-6xl space-y-4 p-3 sm:p-5" dir="rtl" data-testid="intake-operations-list">
      <div className="flex flex-wrap items-start justify-between gap-3 md:flex-nowrap">
        <div className="min-w-0 max-w-xl">
          <h1 className="text-xl font-black text-[#242333]">سجل عمليات الإدخال (IN)</h1>
          <p className="mt-1 text-xs sm:text-sm text-slate-500">
            العمليات غير المنتهية هي أتواب دخلت المخزن دون مستند نهائي. افتح العملية لإكمال المراجعة وتحويلها لمسودة يراجعها المحاسب.
          </p>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <div className="inline-flex rounded-lg border border-[#E5E3EB] bg-white p-0.5">
            <button
              type="button"
              onClick={() => setScope('pending')}
              className={`rounded-md px-3 py-1.5 text-xs font-bold transition ${
                scope === 'pending'
                  ? 'bg-[#54349A]/10 text-[#54349A]'
                  : 'text-slate-600 hover:text-[#242333]'
              }`}
            >
              غير المنتهية
            </button>
            <button
              type="button"
              onClick={() => setScope('all')}
              className={`rounded-md px-3 py-1.5 text-xs font-bold transition ${
                scope === 'all'
                  ? 'bg-[#54349A]/10 text-[#54349A]'
                  : 'text-slate-600 hover:text-[#242333]'
              }`}
            >
              الكل (آخر 200)
            </button>
          </div>

          <Link
            to="/purchases/intake-operations/new"
            className="inline-flex items-center gap-1.5 rounded-lg bg-[#54349A] px-3.5 py-2 text-xs sm:text-sm font-bold text-white shadow-xs transition hover:bg-[#462983]"
          >
            <Plus className="h-4 w-4" />
            <span>عملية إدخال جديدة</span>
          </Link>
        </div>
      </div>

      {loading ? (
        <div className="flex items-center gap-2 rounded-xl border border-[#E5E3EB] bg-white p-6 text-sm text-slate-500">
          <Loader2 className="h-4 w-4 animate-spin text-[#54349A]" /> جارٍ التحميل…
        </div>
      ) : rows.length === 0 ? (
        <div className="rounded-xl border border-[#E5E3EB] bg-white p-8 text-center">
          <p className="text-sm font-bold text-[#242333]">
            {scope === 'pending' ? 'لا توجد عمليات إدخال غير منتهية.' : 'لا توجد عمليات إدخال مسجّلة.'}
          </p>
          <p className="mt-1 text-xs text-slate-500">
            ابدأ من بوابة الإدخال الموحدة IN لإضافة أتواب جديدة بمستودع وجهة محددين.
          </p>
        </div>
      ) : (
        <>
          {/* Desktop dense table */}
          <div className="hidden md:block overflow-x-auto rounded-xl border border-[#E5E3EB] bg-white shadow-xs">
            <table className="w-full text-sm tabular-nums">
              <thead className="border-b border-[#E5E3EB] bg-[#F8F8FA] text-[11px] font-bold text-slate-500">
                <tr>
                  <th className="px-3 py-2.5 text-start">رقم العملية</th>
                  <th className="px-3 py-2.5 text-start">النوع</th>
                  <th className="px-3 py-2.5 text-start">المستودع</th>
                  <th className="px-3 py-2.5 text-start">الجهة</th>
                  <th className="px-3 py-2.5 text-start">المنشئ</th>
                  <th className="px-3 py-2.5 text-start">التاريخ</th>
                  <th className="px-3 py-2.5 text-start">الأتواب</th>
                  <th className="px-3 py-2.5 text-start">الحالة</th>
                  <th className="px-3 py-2.5 text-start">المستند الناتج</th>
                  <th className="px-3 py-2.5" />
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E5E3EB]/70">
                {rows.map((r) => {
                  const st = STATUS_STYLE[r.status] ?? {
                    label: r.status,
                    cls: 'border-[#E5E3EB] bg-[#F8F8FA] text-slate-600',
                  };
                  return (
                    <tr
                      key={r.id}
                      className="hover:bg-[#F8F8FA]/70 transition"
                      data-testid={`intake-op-${r.order_no}`}
                    >
                      <td className="px-3 py-2 font-mono font-bold text-[#242333]">
                        <bdi dir="ltr">{r.order_no}</bdi>
                      </td>
                      <td className="px-3 py-2 text-[#242333] font-medium">
                        {ACTION_LABEL[r.action_type] ?? r.action_type}
                      </td>
                      <td className="px-3 py-2 text-slate-700">{r.warehouse_name ?? '—'}</td>
                      <td className="px-3 py-2 text-slate-700">{r.party_name ?? '—'}</td>
                      <td className="px-3 py-2 text-slate-600">{r.created_by_name ?? '—'}</td>
                      <td className="px-3 py-2 font-mono text-xs text-slate-600">
                        <bdi dir="ltr">{(r.movement_date ?? r.created_at).slice(0, 10)}</bdi>
                      </td>
                      <td className="px-3 py-2 font-bold text-[#242333]">
                        <bdi dir="ltr">{r.rolls_count}</bdi>
                      </td>
                      <td className="px-3 py-2">
                        <span className={`inline-flex items-center rounded-md border px-2 py-0.5 text-[11px] font-bold ${st.cls}`}>
                          {st.label}
                        </span>
                      </td>
                      <td className="px-3 py-2 text-slate-600">{resultLabel(r)}</td>
                      <td className="px-3 py-2 text-end">
                        {r.status === 'DRAFT' && r.rolls_count > 0 && (
                          <Link
                            to={`/purchases/intake-operations/${r.id}`}
                            className="inline-flex items-center gap-1 rounded-lg border border-[#E5E3EB] bg-white px-2.5 py-1 text-xs font-bold text-[#54349A] hover:border-[#54349A]/50 hover:bg-[#54349A]/[0.04] transition"
                            data-testid={`intake-op-open-${r.order_no}`}
                          >
                            <span>مراجعة وإنهاء</span>
                            <ArrowLeft className="h-3.5 w-3.5" />
                          </Link>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* Mobile compact cards (390×844 RTL, zero horizontal scroll) */}
          <div className="space-y-2.5 md:hidden">
            {rows.map((r) => {
              const st = STATUS_STYLE[r.status] ?? {
                label: r.status,
                cls: 'border-[#E5E3EB] bg-[#F8F8FA] text-slate-600',
              };
              return (
                <div
                  key={r.id}
                  className="rounded-xl border border-[#E5E3EB] bg-white p-3.5 shadow-xs space-y-2"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-sm font-black text-[#242333]">
                      <bdi dir="ltr">{r.order_no}</bdi>
                    </span>
                    <span className={`inline-flex items-center rounded-md border px-2 py-0.5 text-[11px] font-bold ${st.cls}`}>
                      {st.label}
                    </span>
                  </div>
                  <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-xs text-slate-600">
                    <div>
                      <span className="text-slate-400">النوع: </span>
                      <span className="font-semibold text-[#242333]">{ACTION_LABEL[r.action_type] ?? r.action_type}</span>
                    </div>
                    <div className="tabular-nums">
                      <span className="text-slate-400">الأتواب: </span>
                      <span className="font-bold text-[#242333]"><bdi dir="ltr">{r.rolls_count}</bdi></span>
                    </div>
                    <div className="col-span-2 truncate">
                      <span className="text-slate-400">الجهة: </span>
                      <span className="font-medium text-[#242333]">{r.party_name ?? '—'}</span>
                    </div>
                    <div className="truncate">
                      <span className="text-slate-400">المستودع: </span>
                      <span className="text-[#242333]">{r.warehouse_name ?? '—'}</span>
                    </div>
                    <div className="font-mono text-[11px]">
                      <bdi dir="ltr">{(r.movement_date ?? r.created_at).slice(0, 10)}</bdi>
                    </div>
                  </div>
                  {r.status === 'DRAFT' && r.rolls_count > 0 && (
                    <div className="pt-1">
                      <Link
                        to={`/purchases/intake-operations/${r.id}`}
                        className="inline-flex w-full items-center justify-center gap-1 rounded-lg border border-[#E5E3EB] bg-[#F8F8FA] px-3 py-1.5 text-xs font-bold text-[#54349A]"
                      >
                        <span>مراجعة وإنهاء</span>
                        <ArrowLeft className="h-3.5 w-3.5" />
                      </Link>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
};
