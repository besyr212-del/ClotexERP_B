import React, { useCallback, useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import {
  advanceAction, disburseAdvance, listAdvances, type AdvanceRequestDto,
} from '../../lib/api/payrollApi';
import { listCashboxes, type CashboxDto } from '../../lib/api/cashboxesApi';
import { payrollRateNeeded } from '../../lib/hr/payrollBoxes';
import { usePermissions } from '../../hooks/usePermissions';
import { useToast } from '../NonBlockingToast';

const STATUS_LABEL: Record<string, { label: string; cls: string }> = {
  REQUESTED: { label: 'طلب جديد', cls: 'bg-slate-100 text-slate-700' },
  REVIEWED: { label: 'تمت المراجعة', cls: 'bg-sky-100 text-sky-800' },
  APPROVED: { label: 'معتمدة — بانتظار الصرف', cls: 'bg-amber-100 text-amber-800' },
  DISBURSED: { label: 'مصروفة', cls: 'bg-emerald-100 text-emerald-800' },
  CANCELLED: { label: 'ملغاة', cls: 'bg-rose-100 text-rose-700' },
};

/** طلبات السلف: طلب ← مراجعة ← اعتماد ← صرف. كل زر يظهر لصاحب صلاحيته فقط، والخادم يفرضها أيضاً. */
export const AdvancesPanel: React.FC<{ onChanged?: () => void }> = ({ onChanged }) => {
  const { has } = usePermissions();
  const { showToast } = useToast();
  const [rows, setRows] = useState<AdvanceRequestDto[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [status, setStatus] = useState('');
  const [disbFor, setDisbFor] = useState<AdvanceRequestDto | null>(null);
  const [boxes, setBoxes] = useState<CashboxDto[]>([]);
  const [cashboxId, setCashboxId] = useState('');
  const [rate, setRate] = useState('');

  const rateNeeded = Boolean(disbFor) && payrollRateNeeded(disbFor!.currency_code, [boxes.find((b) => b.id === cashboxId)]);

  const load = useCallback(async () => {
    setLoading(true);
    try { setRows((await listAdvances(status || undefined)).data); }
    catch { setRows([]); }
    finally { setLoading(false); }
  }, [status]);
  useEffect(() => { void load(); }, [load]);

  const act = async (a: AdvanceRequestDto, action: 'review' | 'approve' | 'cancel') => {
    setBusyId(a.id);
    try { await advanceAction(a.id, action); await load(); onChanged?.(); }
    catch (e) { showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذّر تنفيذ الإجراء' }); }
    finally { setBusyId(null); }
  };
  const openDisburse = async (a: AdvanceRequestDto) => {
    setDisbFor(a);
    setCashboxId('');
    setRate('');
    try { setBoxes((await listCashboxes({ active: true })).data.filter((b) => b.account_kind !== 'BANK')); } catch { setBoxes([]); }
  };
  const doDisburse = async () => {
    if (!disbFor) return;
    setBusyId(disbFor.id);
    try {
      await disburseAdvance(disbFor.id, { cashboxId, ...(rateNeeded && Number(rate) > 0 ? { exchangeRateToUsd: Number(rate) } : {}) });
      showToast({ type: 'success', message: 'تم صرف السلفة' });
      setDisbFor(null);
      await load();
      onChanged?.();
    } catch (e) { showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذّر الصرف' }); }
    finally { setBusyId(null); }
  };

  if (!has('advances.view')) return null;
  return (
    <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-bold text-slate-900">طلبات السلف</h3>
        <select value={status} onChange={(e) => setStatus(e.target.value)} className="rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs">
          <option value="">كل الحالات</option>
          {Object.entries(STATUS_LABEL).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
        </select>
      </div>
      {loading ? <Loader2 className="h-4 w-4 animate-spin text-slate-400" /> : rows.length === 0 ? (
        <p className="text-sm text-slate-400">لا طلبات سلف.</p>
      ) : (
        <ul className="space-y-2">
          {rows.map((a) => {
            const st = STATUS_LABEL[a.status] ?? { label: a.status, cls: 'bg-slate-100 text-slate-700' };
            const early = a.status === 'REQUESTED' || a.status === 'REVIEWED';
            return (
              <li key={a.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-100 px-3 py-2 text-sm">
                <div>
                  <span className="font-bold text-slate-800">{a.full_name}</span>
                  <span className="text-xs text-slate-500"> — {a.advance_no} — {Number(a.amount).toLocaleString()} {a.currency_code}{a.installment_count ? ` — ${a.installment_count} قسط` : ''}</span>
                  <span className={`ms-2 rounded px-2 py-0.5 text-[11px] font-bold ${st.cls}`}>{st.label}</span>
                  <div className="text-[11px] text-slate-400">
                    طلبها {a.requested_by ?? '—'}{a.reviewed_by ? ` · راجعها ${a.reviewed_by}` : ''}{a.approved_by ? ` · اعتمدها ${a.approved_by}` : ''}{a.disbursed_by ? ` · صرفها ${a.disbursed_by}` : ''}
                  </div>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {a.status === 'REQUESTED' && has('advances.review') && (
                    <button type="button" disabled={busyId === a.id} onClick={() => void act(a, 'review')} className="rounded-lg border border-sky-200 bg-sky-50 px-2.5 py-1 text-xs font-bold text-sky-800 disabled:opacity-60">مراجعة</button>
                  )}
                  {early && has('advances.approve') && (
                    <button type="button" disabled={busyId === a.id} onClick={() => void act(a, 'approve')} className="rounded-lg bg-emerald-600 px-2.5 py-1 text-xs font-bold text-white disabled:opacity-60">اعتماد</button>
                  )}
                  {a.status === 'APPROVED' && has('advances.disburse') && (
                    <button type="button" disabled={busyId === a.id} onClick={() => void openDisburse(a)} className="rounded-lg bg-indigo-600 px-2.5 py-1 text-xs font-bold text-white disabled:opacity-60">صرف</button>
                  )}
                  {early && has('advances.edit') && (
                    <button type="button" disabled={busyId === a.id} onClick={() => void act(a, 'cancel')} className="rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1 text-xs font-bold text-rose-700 disabled:opacity-60">إلغاء الطلب</button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {disbFor && (
        <div className="fixed inset-0 z-[1300] flex items-center justify-center bg-slate-950/55 p-4" dir="rtl">
          <div className="w-full max-w-sm space-y-3 rounded-xl bg-white p-5 shadow-2xl">
            <h4 className="font-black text-slate-900">صرف السلفة {disbFor.advance_no} — {Number(disbFor.amount).toLocaleString()} {disbFor.currency_code}</h4>
            <select value={cashboxId} onChange={(e) => setCashboxId(e.target.value)} className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm">
              <option value="">— الصندوق —</option>
              {boxes.map((b) => <option key={b.id} value={b.id}>{b.name} ({b.currency_code}) — {Number(b.current_balance).toLocaleString()}</option>)}
            </select>
            {rateNeeded && (
              <input type="number" min="0" value={rate} onChange={(e) => setRate(e.target.value)} placeholder={`سعر صرف ${disbFor.currency_code} مقابل الدولار`} className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm" dir="ltr" />
            )}
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setDisbFor(null)} className="rounded-lg border border-slate-200 px-3 py-2 text-sm font-bold text-slate-600">إلغاء</button>
              <button type="button" disabled={!cashboxId || busyId === disbFor.id} onClick={() => void doDisburse()} className="rounded-lg bg-indigo-600 px-3 py-2 text-sm font-bold text-white disabled:opacity-50">تأكيد الصرف</button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
};
