import React, { useCallback, useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  advanceAction, disburseAdvance, listAdvances, reverseAdvanceDisbursement, type AdvanceRequestDto,
} from '../../lib/api/payrollApi';
import { cancelTrialAdvance } from '../../lib/api/egyptPayrollApi';
import { listCashboxes, type CashboxDto } from '../../lib/api/cashboxesApi';
import { payrollBoxes, payrollRateNeeded } from '../../lib/hr/payrollBoxes';
import { useDefaultCurrency } from '../../hooks/useDefaultCurrency';
import { usePermissions } from '../../hooks/usePermissions';
import { useToast } from '../NonBlockingToast';

const STATUS_CLS: Record<string, string> = {
  REQUESTED: 'bg-slate-100 text-slate-700',
  REVIEWED: 'bg-sky-100 text-sky-800',
  APPROVED: 'bg-amber-100 text-amber-800',
  DISBURSED: 'bg-emerald-100 text-emerald-800',
  CANCELLED: 'bg-rose-100 text-rose-700',
};
const STATUS_KEYS = ['REQUESTED', 'REVIEWED', 'APPROVED', 'DISBURSED', 'CANCELLED'] as const;

/** طلبات السلف: طلب ← مراجعة ← اعتماد ← صرف (مع إلغاء الصرف لصاحب صلاحية الصرف). كل زر يظهر لصاحب صلاحيته فقط، والخادم يفرضها أيضاً. */
export const AdvancesPanel: React.FC<{ onChanged?: () => void }> = ({ onChanged }) => {
  const { t, i18n } = useTranslation('salaries');
  const { has } = usePermissions();
  const { showToast } = useToast();
  const branchCurrency = useDefaultCurrency();
  const [rows, setRows] = useState<AdvanceRequestDto[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [status, setStatus] = useState('');
  const [disbFor, setDisbFor] = useState<AdvanceRequestDto | null>(null);
  const [boxes, setBoxes] = useState<CashboxDto[]>([]);
  const [cashboxId, setCashboxId] = useState('');
  const [rate, setRate] = useState('');
  const [revFor, setRevFor] = useState<AdvanceRequestDto | null>(null);
  const [revReason, setRevReason] = useState('');

  const rateNeeded = Boolean(disbFor) && payrollRateNeeded(disbFor!.currency_code, [boxes.find((b) => b.id === cashboxId)], branchCurrency.defaultCurrency);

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
  const cancelTrial = async (a: AdvanceRequestDto) => {
    if (!window.confirm(`إلغاء سلفة التجربة ${a.advance_no} لـ ${a.full_name}؟`)) return;
    setBusyId(a.id);
    try { await cancelTrialAdvance(a.id); await load(); onChanged?.(); }
    catch (e) { showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذّر الإلغاء' }); }
    finally { setBusyId(null); }
  };
  const openDisburse = async (a: AdvanceRequestDto) => {
    setDisbFor(a);
    setCashboxId('');
    setRate('');
    try { setBoxes(payrollBoxes((await listCashboxes({ active: true })).data).cash); } catch { setBoxes([]); }
  };
  const doDisburse = async () => {
    if (!disbFor) return;
    setBusyId(disbFor.id);
    try {
      await disburseAdvance(disbFor.id, { cashboxId, ...(rateNeeded && Number(rate) > 0 ? { exchangeRateToUsd: Number(rate) } : {}) });
      showToast({ type: 'success', message: t('advancesPanel.disburseModal.success') });
      setDisbFor(null);
      await load();
      onChanged?.();
    } catch (e) { showToast({ type: 'error', message: e instanceof Error ? e.message : t('advancesPanel.disburseModal.failed') }); }
    finally { setBusyId(null); }
  };
  const openReverse = (a: AdvanceRequestDto) => {
    setRevFor(a);
    setRevReason('');
  };
  const doReverse = async () => {
    if (!revFor) return;
    const trimmed = revReason.trim();
    if (trimmed.length < 3) return;
    setBusyId(revFor.id);
    try {
      await reverseAdvanceDisbursement(revFor.id, trimmed);
      showToast({ type: 'success', message: t('advancesPanel.reverseModal.success') });
      setRevFor(null);
      setRevReason('');
      await load();
      onChanged?.();
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : t('advancesPanel.reverseModal.failed') });
    } finally {
      setBusyId(null);
    }
  };

  if (!has('advances.view')) return null;
  const dir = i18n.language === 'tr' ? 'ltr' : 'rtl';
  return (
    <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm" data-testid="advances-panel">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-bold text-slate-900">{t('advancesPanel.title')}</h3>
        <select value={status} onChange={(e) => setStatus(e.target.value)} className="rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs">
          <option value="">{t('advancesPanel.allStatuses')}</option>
          {STATUS_KEYS.map((k) => <option key={k} value={k}>{t(`advancesPanel.status.${k}`)}</option>)}
        </select>
      </div>
      {loading ? <Loader2 className="h-4 w-4 animate-spin text-slate-400" /> : rows.length === 0 ? (
        <p className="text-sm text-slate-400">{t('advancesPanel.empty')}</p>
      ) : (
        <ul className="space-y-2">
          {rows.map((a) => {
            const cls = STATUS_CLS[a.status] ?? 'bg-slate-100 text-slate-700';
            const stLabel = t(`advancesPanel.status.${a.status}`, { defaultValue: a.status });
            const early = a.status === 'REQUESTED' || a.status === 'REVIEWED';
            return (
              <li key={a.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-100 px-3 py-2 text-sm">
                <div>
                  <span className="font-bold text-slate-800">{a.full_name}</span>
                  <span className="text-xs text-slate-500">
                    {' — '}{a.advance_no}{' — '}{Number(a.amount).toLocaleString()} {a.currency_code}
                    {a.installment_count ? ` — ${t('advancesPanel.installmentsCount', { count: a.installment_count })}` : ''}
                  </span>
                  <span className={`ms-2 rounded px-2 py-0.5 text-[11px] font-bold ${cls}`}>{stLabel}</span>
                  {a.is_trial && <span className="ms-1 rounded bg-violet-100 px-2 py-0.5 text-[11px] font-bold text-violet-800">تجريبية، بلا صندوق</span>}
                  <div className="text-[11px] text-slate-400">
                    {t('advancesPanel.requestedBy', { name: a.requested_by ?? '—' })}
                    {a.reviewed_by ? ` · ${t('advancesPanel.reviewedBy', { name: a.reviewed_by })}` : ''}
                    {a.approved_by ? ` · ${t('advancesPanel.approvedBy', { name: a.approved_by })}` : ''}
                    {a.disbursed_by ? ` · ${t('advancesPanel.disbursedBy', { name: a.disbursed_by })}` : ''}
                  </div>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {a.status === 'REQUESTED' && has('advances.review') && (
                    <button type="button" disabled={busyId === a.id} onClick={() => void act(a, 'review')} className="rounded-lg border border-sky-200 bg-sky-50 px-2.5 py-1 text-xs font-bold text-sky-800 disabled:opacity-60">{t('advancesPanel.actions.review')}</button>
                  )}
                  {early && has('advances.approve') && (
                    <button type="button" disabled={busyId === a.id} onClick={() => void act(a, 'approve')} className="rounded-lg bg-emerald-600 px-2.5 py-1 text-xs font-bold text-white disabled:opacity-60">{t('advancesPanel.actions.approve')}</button>
                  )}
                  {a.status === 'APPROVED' && has('advances.disburse') && (
                    <button type="button" disabled={busyId === a.id} onClick={() => void openDisburse(a)} className="rounded-lg bg-indigo-600 px-2.5 py-1 text-xs font-bold text-white disabled:opacity-60">{t('advancesPanel.actions.disburse')}</button>
                  )}
                  {a.is_trial && a.status === 'DISBURSED' && has('advances.edit') && (
                    <button type="button" disabled={busyId === a.id} onClick={() => void cancelTrial(a)} className="rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1 text-xs font-bold text-rose-700 disabled:opacity-60">إلغاء سلفة التجربة</button>
                  )}
                  {!a.is_trial && a.status === 'DISBURSED' && has('advances.disburse') && (
                    <button
                      type="button"
                      disabled={busyId === a.id}
                      onClick={() => openReverse(a)}
                      data-testid={`btn-reverse-advance-${a.id}`}
                      className="rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1 text-xs font-bold text-rose-700 hover:bg-rose-100 disabled:opacity-60"
                    >
                      {t('advancesPanel.actions.reverseDisbursement')}
                    </button>
                  )}
                  {early && has('advances.edit') && (
                    <button type="button" disabled={busyId === a.id} onClick={() => void act(a, 'cancel')} className="rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1 text-xs font-bold text-rose-700 disabled:opacity-60">{t('advancesPanel.actions.cancelRequest')}</button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {disbFor && (
        <div className="fixed inset-0 z-[1300] flex items-center justify-center bg-slate-950/55 p-4" dir={dir}>
          <div className="w-full max-w-sm space-y-3 rounded-xl bg-white p-5 shadow-2xl">
            <h4 className="font-black text-slate-900">
              {t('advancesPanel.disburseModal.title', {
                no: disbFor.advance_no,
                amount: Number(disbFor.amount).toLocaleString(),
                currency: disbFor.currency_code,
              })}
            </h4>
            <select value={cashboxId} onChange={(e) => setCashboxId(e.target.value)} className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm">
              <option value="">{t('advancesPanel.disburseModal.cashboxPlaceholder')}</option>
              {boxes.map((b) => <option key={b.id} value={b.id}>{b.name} ({b.currency_code}) — {Number(b.current_balance).toLocaleString()}</option>)}
            </select>
            {rateNeeded && (
              <input
                type="number"
                min="0"
                value={rate}
                onChange={(e) => setRate(e.target.value)}
                placeholder={t('advancesPanel.disburseModal.ratePlaceholder', { currency: disbFor.currency_code })}
                className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm"
                dir="ltr"
              />
            )}
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setDisbFor(null)} className="rounded-lg border border-slate-200 px-3 py-2 text-sm font-bold text-slate-600">{t('advancesPanel.disburseModal.cancel')}</button>
              <button type="button" disabled={!cashboxId || busyId === disbFor.id} onClick={() => void doDisburse()} className="rounded-lg bg-indigo-600 px-3 py-2 text-sm font-bold text-white disabled:opacity-50">{t('advancesPanel.disburseModal.confirm')}</button>
            </div>
          </div>
        </div>
      )}
      {revFor && (
        <div className="fixed inset-0 z-[1300] flex items-center justify-center bg-slate-950/55 p-4" dir={dir} data-testid="reverse-advance-modal">
          <div className="w-full max-w-md space-y-3 rounded-xl bg-white p-5 shadow-2xl">
            <h4 className="font-black text-slate-900">
              {t('advancesPanel.reverseModal.title', {
                no: revFor.advance_no,
                amount: Number(revFor.amount).toLocaleString(),
                currency: revFor.currency_code,
              })}
            </h4>
            <p className="text-xs leading-relaxed text-slate-600">{t('advancesPanel.reverseModal.hint')}</p>
            <div className="space-y-1">
              <label className="block text-xs font-bold text-slate-700">{t('advancesPanel.reverseModal.reasonLabel')}</label>
              <textarea
                rows={3}
                value={revReason}
                onChange={(e) => setRevReason(e.target.value)}
                placeholder={t('advancesPanel.reverseModal.reasonPlaceholder')}
                disabled={busyId === revFor.id}
                data-testid="reverse-advance-reason"
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-rose-500 focus:outline-none"
              />
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                disabled={busyId === revFor.id}
                onClick={() => { setRevFor(null); setRevReason(''); }}
                className="rounded-lg border border-slate-200 px-3 py-2 text-sm font-bold text-slate-600 disabled:opacity-50"
              >
                {t('advancesPanel.reverseModal.cancel')}
              </button>
              <button
                type="button"
                disabled={revReason.trim().length < 3 || busyId === revFor.id}
                onClick={() => void doReverse()}
                data-testid="btn-confirm-reverse-advance"
                className="rounded-lg bg-rose-600 px-3 py-2 text-sm font-bold text-white hover:bg-rose-700 disabled:opacity-50"
              >
                {t('advancesPanel.reverseModal.confirm')}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
};
