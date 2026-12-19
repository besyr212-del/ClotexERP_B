import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Loader2 } from 'lucide-react';
import { listIntakeOperations, type IntakeOperationListRow } from '../../lib/api/intakeOperationsApi';
import { useToast } from '../../components/NonBlockingToast';

const ACTION_LABEL: Record<string, string> = { STOCK: 'إدخال مخزون', RETURN: 'مرتجع', PURCHASE: 'شراء', PROCESSING: 'مصنعية' };
const STATUS_LABEL: Record<string, string> = { DRAFT: 'غير منتهية', COMPLETED: 'منتهية', VOID: 'ملغاة' };

function resultLabel(r: IntakeOperationListRow): string {
  if (r.result_return_invoice_id) return 'مسودة مرتجع';
  if (r.result_sales_invoice_id) return 'مسودة بيع';
  if (r.result_dispatch_slip_id) return 'إرسالية';
  if (r.result_external_job_id) return 'مهمة مصنعية';
  return '—';
}

/** عمليات الإدخال: غير المنتهية (أتواب أُدخلت دون مستند) للفتح والإنهاء، أو الكل للمراجعة. */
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

  useEffect(() => { void load(); }, [load]);

  return (
    <div className="space-y-4" data-testid="intake-operations-list">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-black text-[var(--text-heading)]">عمليات الإدخال</h1>
          <p className="text-sm text-[var(--text-muted)]">
            العمليات غير المنتهية هي أتواب دخلت المخزن دون مستند (إرسالية أو مسودة مرتجع). افتح العملية واضغط «إنهاء العملية» لتُحفظ كمسودة يراجعها المحاسب.
          </p>
        </div>
        <div className="flex gap-2">
          <button type="button" onClick={() => setScope('pending')} className={`rounded-lg px-3 py-1.5 text-sm font-bold ${scope === 'pending' ? 'bg-indigo-600 text-white' : 'bg-slate-100 text-slate-700'}`}>غير المنتهية</button>
          <button type="button" onClick={() => setScope('all')} className={`rounded-lg px-3 py-1.5 text-sm font-bold ${scope === 'all' ? 'bg-indigo-600 text-white' : 'bg-slate-100 text-slate-700'}`}>الكل (آخر 200)</button>
          <Link to="/purchases/intake-operations/new" className="rounded-lg bg-emerald-600 px-3 py-1.5 text-sm font-bold text-white hover:bg-emerald-700">عملية جديدة</Link>
        </div>
      </div>

      {loading ? (
        <div className="flex items-center gap-2 p-6 text-sm text-slate-500"><Loader2 className="h-4 w-4 animate-spin" /> جارٍ التحميل…</div>
      ) : rows.length === 0 ? (
        <p className="rounded-xl border border-slate-200 bg-white p-6 text-center text-sm text-slate-500">
          {scope === 'pending' ? 'لا توجد عمليات إدخال غير منتهية.' : 'لا توجد عمليات إدخال.'}
        </p>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
          <table className="w-full text-sm">
            <thead className="bg-slate-50 text-xs font-black text-slate-600">
              <tr>
                <th className="px-3 py-2 text-start">رقم العملية</th>
                <th className="px-3 py-2 text-start">النوع</th>
                <th className="px-3 py-2 text-start">المستودع</th>
                <th className="px-3 py-2 text-start">العميل / المورد</th>
                <th className="px-3 py-2 text-start">المنشئ</th>
                <th className="px-3 py-2 text-start">التاريخ</th>
                <th className="px-3 py-2 text-start">الأتواب</th>
                <th className="px-3 py-2 text-start">الحالة</th>
                <th className="px-3 py-2 text-start">المستند الناتج</th>
                <th className="px-3 py-2" />
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id} className="border-t border-slate-100" data-testid={`intake-op-${r.order_no}`}>
                  <td className="px-3 py-2 font-mono font-bold">{r.order_no}</td>
                  <td className="px-3 py-2">{ACTION_LABEL[r.action_type] ?? r.action_type}</td>
                  <td className="px-3 py-2">{r.warehouse_name ?? '—'}</td>
                  <td className="px-3 py-2">{r.party_name ?? '—'}</td>
                  <td className="px-3 py-2">{r.created_by_name ?? '—'}</td>
                  <td className="px-3 py-2">{(r.movement_date ?? r.created_at).slice(0, 10)}</td>
                  <td className="px-3 py-2 font-bold">{r.rolls_count}</td>
                  <td className="px-3 py-2"><span className={r.status === 'DRAFT' ? 'font-bold text-amber-700' : 'text-slate-600'}>{STATUS_LABEL[r.status] ?? r.status}</span></td>
                  <td className="px-3 py-2">{resultLabel(r)}</td>
                  <td className="px-3 py-2 text-end">
                    {r.status === 'DRAFT' && r.rolls_count > 0 && (
                      <Link to={`/inventory/create?intakeOperationId=${r.id}`} className="rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-black text-white hover:bg-indigo-700" data-testid={`intake-op-open-${r.order_no}`}>
                        فتح وإنهاء
                      </Link>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};
