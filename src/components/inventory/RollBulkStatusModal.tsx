import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import {
  AlertTriangle,
  CheckCircle2,
  History,
  Loader2,
  PowerOff,
  RotateCcw,
  ShieldAlert,
  X,
} from 'lucide-react';
import {
  applyBulkRollStatus,
  listBulkRollStatusAudit,
  previewBulkRollStatus,
  type BulkRollStatusAction,
  type BulkRollStatusAuditEntry,
  type BulkRollStatusPreviewResult,
} from '../../lib/api/fabricRollsApi';
import { fmtDateTime } from '../../lib/dateFormat';
import { rollReasonText } from '../../lib/serverTextTr';

interface ModalProps {
  open: boolean;
  action: BulkRollStatusAction;
  rollIds: string[];
  onClose: () => void;
  onExcludeBlocked: (eligibleIds: string[]) => void;
  onCompleted: (result: { updatedCount: number; referenceNo: string; action: BulkRollStatusAction }) => void;
}

const fmtQty = (t: TFunction<'inventory'>, m: number, kg: number) => {
  const parts: string[] = [];
  if (m > 0) parts.push(t('main.suggestionMeters', { value: m.toFixed(2) }));
  if (kg > 0) parts.push(t('main.suggestionKg', { value: kg.toFixed(2) }));
  return parts.join(' · ') || '0';
};

export const RollBulkStatusModal: React.FC<ModalProps> = ({
  open,
  action,
  rollIds,
  onClose,
  onExcludeBlocked,
  onCompleted,
}) => {
  const { t } = useTranslation('inventory');
  const [preview, setPreview] = useState<BulkRollStatusPreviewResult | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [previewErr, setPreviewErr] = useState('');
  const [reason, setReason] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [submitErr, setSubmitErr] = useState('');

  const isDeactivate = action === 'DEACTIVATE';
  const idsKey = rollIds.join(',');

  useEffect(() => {
    if (!open || rollIds.length === 0) return;
    let cancelled = false;
    setLoadingPreview(true);
    setPreviewErr('');
    setSubmitErr('');
    previewBulkRollStatus(rollIds, action)
      .then((res) => {
        if (!cancelled) setPreview(res);
      })
      .catch((e: unknown) => {
        if (!cancelled) {
          setPreview(null);
          setPreviewErr(e instanceof Error ? e.message : t('bulk.checkFailed'));
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingPreview(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, action, idsKey]);

  useEffect(() => {
    if (!open) setReason('');
  }, [open]);

  if (!open) return null;

  const trimmedReason = reason.trim();
  const canConfirm = Boolean(
    preview
    && preview.canExecuteAll
    && preview.summary.eligibleCount > 0
    && trimmedReason.length >= 3
    && !loadingPreview
    && !submitting,
  );

  const handleConfirm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canConfirm) return;
    setSubmitting(true);
    setSubmitErr('');
    try {
      const res = await applyBulkRollStatus(rollIds, action, trimmedReason);
      onCompleted({
        updatedCount: res.updatedCount,
        referenceNo: res.referenceNo,
        action: res.action,
      });
    } catch (err: unknown) {
      setSubmitErr(err instanceof Error ? err.message : t('bulk.applyFailed'));
    } finally {
      setSubmitting(false);
    }
  };

  const blockedRolls = preview?.rolls.filter((r) => !r.eligible) ?? [];
  const soldByKg = preview?.rolls.filter((r) => r.entryBasis === 'WEIGHT').reduce((n, r) => n + r.weightKg, 0) ?? 0;
  const meterRollsWeight = preview?.rolls.filter((r) => r.entryBasis !== 'WEIGHT').reduce((n, r) => n + r.weightKg, 0) ?? 0;
  const eligibleIds = preview?.rolls.filter((r) => r.eligible).map((r) => r.id) ?? [];

  return (
    <div
      className="fixed inset-0 z-[1250] flex items-center justify-center bg-slate-900/50 p-3 sm:p-4"
      data-testid="bulk-roll-status-modal"
    >
      <div className="w-full max-w-3xl max-h-[92vh] rounded-2xl bg-white shadow-2xl flex flex-col overflow-hidden">
        <div className={`px-4 sm:px-5 py-3.5 border-b flex items-center justify-between gap-2 ${isDeactivate ? 'bg-rose-50 border-rose-200' : 'bg-emerald-50 border-emerald-200'}`}>
          <div className="flex items-center gap-2 min-w-0">
            <div className={`w-8 h-8 rounded-lg flex items-center justify-center shrink-0 ${isDeactivate ? 'bg-rose-100 text-rose-700' : 'bg-emerald-100 text-emerald-700'}`}>
              {isDeactivate ? <PowerOff className="w-4 h-4" /> : <RotateCcw className="w-4 h-4" />}
            </div>
            <div className="min-w-0">
              <h3 className="text-sm sm:text-base font-black text-slate-900 truncate">
                {isDeactivate ? t('bulk.offTitle') : t('bulk.onTitle')}
              </h3>
              <p className="text-[11px] text-slate-600 truncate">
                {isDeactivate
                  ? t('bulk.offHint')
                  : t('bulk.onHint')}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            className="p-1.5 rounded-lg text-slate-500 hover:bg-white/80 disabled:opacity-40"
            aria-label={t('common.close')}
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <form onSubmit={handleConfirm} className="flex-1 overflow-y-auto p-4 sm:p-5 space-y-4">
          {loadingPreview && (
            <div className="py-10 text-center text-sm text-slate-500 flex items-center justify-center gap-2">
              <Loader2 className="w-5 h-5 animate-spin text-indigo-600" />
              {t('bulk.checking')}
            </div>
          )}

          {!loadingPreview && previewErr && (
            <div className="rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-3 text-sm font-bold text-rose-800 flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{previewErr}</span>
            </div>
          )}

          {!loadingPreview && preview && (
            <>
              {/* ملخص العدد والأمتار والأوزان */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                <div className="rounded-xl border border-slate-200 bg-slate-50 p-3">
                  <div className="text-[11px] font-bold text-slate-500">{t('bulk.selected')}</div>
                  <div className="text-lg font-black text-slate-900" data-testid="bulk-modal-count">
                    {preview.summary.requestedCount}
                  </div>
                </div>
                <div className="rounded-xl border border-emerald-200 bg-emerald-50/70 p-3">
                  <div className="text-[11px] font-bold text-emerald-700">{t('bulk.eligible')}</div>
                  <div className="text-lg font-black text-emerald-900" data-testid="bulk-modal-eligible">
                    {preview.summary.eligibleCount}
                  </div>
                </div>
                <div className="rounded-xl border border-indigo-200 bg-indigo-50/60 p-3">
                  <div className="text-[11px] font-bold text-indigo-700">{t('bulk.meters')}</div>
                  <div className="text-lg font-black text-indigo-900" data-testid="bulk-modal-meters">
                    {preview.summary.totalMeters.toFixed(2)}{t('main.metersUnitSuffix')}
                  </div>
                </div>
                <div className="rounded-xl border border-violet-200 bg-violet-50/60 p-3">
                  <div className="text-[11px] font-bold text-violet-700">{t('bulk.kg')}</div>
                  <div className="text-lg font-black text-violet-900" data-testid="bulk-modal-kg">
                    {soldByKg.toFixed(2)}{t('main.kgUnitSuffix')}
                  </div>
                  {meterRollsWeight > 0 && (
                    <div className="text-[11px] font-bold text-violet-700" data-testid="bulk-modal-meter-weight">{t('bulk.meterWeight')} {meterRollsWeight.toFixed(2)}{t('main.kgUnitSuffix')}</div>
                  )}
                </div>
              </div>

              {/* تنبيه حفظ البيانات وعدم المساس بالمحاسبة */}
              <div className="rounded-xl border border-sky-200 bg-sky-50/80 px-3.5 py-2.5 text-xs text-sky-950 space-y-1">
                {isDeactivate ? (
                  <>
                    <p className="font-bold">
                      {t('bulk.offKeeps')}
                    </p>
                    {preview.summary.openingImportCount > 0 && (
                      <p>
                        {t('bulk.opening')} <b>{preview.summary.openingImportCount}</b>
                      </p>
                    )}
                  </>
                ) : (
                  <p className="font-bold">
                    {t('bulk.onKeeps')}
                  </p>
                )}
              </div>

              {/* عرض الأتواب الممنوعة وأسباب المنع */}
              {(blockedRolls.length > 0 || preview.missingIds.length > 0 || preview.unauthorizedCount > 0) && (
                <div
                  className="rounded-xl border border-rose-300 bg-rose-50 px-3.5 py-3 space-y-2"
                  data-testid="bulk-modal-blocked-alert"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 text-xs sm:text-sm font-black text-rose-900">
                      <ShieldAlert className="w-4 h-4 shrink-0 text-rose-700" />
                      <span>
                        {t('bulk.blocked', { n: blockedRolls.length })}
                        {preview.missingIds.length > 0 ? ` · ${t('bulk.missing', { n: preview.missingIds.length })}` : ''}
                        {preview.unauthorizedCount > 0 ? ` · ${t('bulk.outside', { n: preview.unauthorizedCount })}` : ''}
                      </span>
                    </div>
                    {eligibleIds.length > 0 && (
                      <button
                        type="button"
                        onClick={() => onExcludeBlocked(eligibleIds)}
                        className="rounded-lg border border-rose-300 bg-white px-2.5 py-1 text-xs font-bold text-rose-800 hover:bg-rose-100 transition whitespace-nowrap"
                        data-testid="btn-exclude-blocked"
                      >
                        {t('bulk.exclude', { a: blockedRolls.length, b: eligibleIds.length })}
                      </button>
                    )}
                  </div>
                  {blockedRolls.length > 0 && (
                    <div className="max-h-44 overflow-y-auto space-y-1.5 pe-1">
                      {blockedRolls.map((r) => (
                        <div key={r.id} className="rounded-lg border border-rose-200 bg-white px-2.5 py-1.5 text-xs flex flex-col sm:flex-row sm:items-center sm:justify-between gap-1">
                          <div className="font-bold text-slate-900 min-w-0">
                            <span className="font-mono text-rose-800">{r.barcode}</span>
                            <span className="mx-1.5 text-slate-300">|</span>
                            <span>{r.itemName}</span>
                            {r.itemCode ? <span className="font-mono text-slate-500 ms-1">({r.itemCode})</span> : null}
                          </div>
                          <div className="text-rose-700 font-semibold break-words">
                            {r.blockingReasons.map(rollReasonText).join(' · ')}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* معاينة مختصرة للأتواب */}
              <div className="rounded-xl border border-slate-200 overflow-hidden">
                <div className="bg-slate-50 px-3 py-2 text-xs font-bold text-slate-700 border-b border-slate-200 flex items-center justify-between">
                  <span>{t('bulk.list', { n: preview.rolls.length })}</span>
                  {preview.canExecuteAll && (
                    <span className="inline-flex items-center gap-1 text-emerald-700">
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      {t('bulk.allEligible')}
                    </span>
                  )}
                </div>
                <div className="max-h-48 overflow-auto">
                  <table className="w-full text-xs">
                    <thead className="bg-slate-50/80 text-slate-500 sticky top-0">
                      <tr>
                        <th className="py-2 px-2.5 text-start font-bold">{t('main.colBarcode')}</th>
                        <th className="py-2 px-2.5 text-start font-bold">{t('bulk.material')}</th>
                        <th className="py-2 px-2.5 text-start font-bold">{t('main.colWarehouse')}</th>
                        <th className="py-2 px-2.5 text-start font-bold">{t('bulk.qty')}</th>
                        <th className="py-2 px-2.5 text-start font-bold">{t('rolls.colStatus')}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {preview.rolls.map((r) => (
                        <tr key={r.id} className={r.eligible ? 'bg-white' : 'bg-rose-50/50'}>
                          <td className="py-1.5 px-2.5 font-mono font-bold text-slate-800 whitespace-nowrap">{r.barcode}</td>
                          <td className="py-1.5 px-2.5 text-slate-800">
                            {r.itemName}
                            {r.itemCode ? <span className="font-mono text-[11px] text-slate-500 ms-1">({r.itemCode})</span> : null}
                          </td>
                          <td className="py-1.5 px-2.5 text-slate-600 whitespace-nowrap">{r.warehouseName}</td>
                          <td className="py-1.5 px-2.5 font-mono text-slate-700 whitespace-nowrap">{fmtQty(t, r.lengthM, r.weightKg)}</td>
                          <td className="py-1.5 px-2.5 whitespace-nowrap">
                            {r.eligible ? (
                              <span className="inline-flex items-center gap-1 rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-bold text-emerald-800">
                                {t('bulk.ok')}
                                {r.hasOpeningImportHistory && isDeactivate ? ` (${t('bulk.openingTag')})` : ''}
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1 rounded-full bg-rose-100 px-2 py-0.5 text-[10px] font-bold text-rose-800">
                                {t('bulk.no')}
                              </span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* سبب إلزامي */}
              <div className="space-y-1.5">
                <label htmlFor="bulk-roll-status-reason" className="block text-xs font-black text-slate-800">
                  {t(isDeactivate ? 'bulk.offReason' : 'bulk.onReason')} <span className="text-rose-600">*</span>
                </label>
                <textarea
                  id="bulk-roll-status-reason"
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  rows={2}
                  maxLength={500}
                  placeholder={isDeactivate ? t('bulk.offExample') : t('bulk.onExample')}
                  className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"
                  required
                />
                <div className="flex items-center justify-between text-[11px] text-slate-500">
                  <span>{trimmedReason.length < 3 ? t('bulk.reasonShort') : t('bulk.reasonKept')}</span>
                  <span>{trimmedReason.length}/500</span>
                </div>
              </div>

              {submitErr && (
                <div className="rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs sm:text-sm font-bold text-rose-800">
                  {submitErr}
                </div>
              )}
            </>
          )}

          <div className="pt-2 border-t border-slate-100 flex flex-wrap items-center justify-end gap-2">
            <button
              type="button"
              onClick={onClose}
              disabled={submitting}
              className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-40"
            >
              {t('main.cancelButton')}
            </button>
            <button
              type="submit"
              disabled={!canConfirm}
              data-testid="btn-confirm-bulk-status"
              className={`inline-flex items-center gap-2 rounded-lg px-4 py-2 text-sm font-bold text-white transition disabled:opacity-45 disabled:cursor-not-allowed ${
                isDeactivate ? 'bg-rose-600 hover:bg-rose-700' : 'bg-emerald-600 hover:bg-emerald-700'
              }`}
            >
              {submitting && <Loader2 className="w-4 h-4 animate-spin" />}
              {preview && !preview.canExecuteAll && preview.summary.blockedCount > 0
                ? t('bulk.cannot', { n: preview.summary.blockedCount })
                : isDeactivate
                  ? t('bulk.offConfirm', { n: preview?.summary.eligibleCount ?? 0 })
                  : t('bulk.onConfirm', { n: preview?.summary.eligibleCount ?? 0 })}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};

interface AuditModalProps {
  open: boolean;
  onClose: () => void;
}

export const RollBulkStatusAuditModal: React.FC<AuditModalProps> = ({ open, onClose }) => {
  const { t } = useTranslation('inventory');
  const [rows, setRows] = useState<BulkRollStatusAuditEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState('');

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    setErr('');
    listBulkRollStatusAudit(50)
      .then((res) => {
        if (!cancelled) setRows(res);
      })
      .catch((e: unknown) => {
        if (!cancelled) setErr(e instanceof Error ? e.message : t('audit.failed'));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-[1260] flex items-center justify-center bg-slate-900/50 p-3 sm:p-4"
      data-testid="bulk-roll-status-audit-modal"
    >
      <div className="w-full max-w-3xl max-h-[88vh] rounded-2xl bg-white shadow-2xl flex flex-col overflow-hidden">
        <div className="px-4 sm:px-5 py-3.5 border-b border-slate-200 bg-slate-50 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <History className="w-5 h-5 text-indigo-600" />
            <h3 className="text-sm sm:text-base font-black text-slate-900">{t('audit.title')}</h3>
          </div>
          <button type="button" onClick={onClose} className="p-1.5 rounded-lg text-slate-500 hover:bg-white">
            <X className="w-5 h-5" />
          </button>
        </div>
        <div className="flex-1 overflow-y-auto p-4 space-y-2.5">
          {loading && (
            <div className="py-10 text-center text-sm text-slate-500 flex items-center justify-center gap-2">
              <Loader2 className="w-4 h-4 animate-spin" />
              {t('audit.loading')}
            </div>
          )}
          {!loading && err && (
            <div className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2.5 text-sm font-bold text-rose-800">{err}</div>
          )}
          {!loading && !err && rows.length === 0 && (
            <div className="py-10 text-center text-sm text-slate-500">{t('audit.empty')}</div>
          )}
          {!loading && !err && rows.map((entry) => {
            const isDeact = entry.action === 'ROLLS_BULK_DEACTIVATED';
            return (
              <div key={entry.id} className="rounded-xl border border-slate-200 bg-white p-3 space-y-1.5 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className={`rounded-full border px-2 py-0.5 font-bold ${isDeact ? 'bg-rose-100 text-rose-800 border-rose-200' : 'bg-emerald-100 text-emerald-800 border-emerald-200'}`}>
                      {isDeact ? t('audit.off') : t('audit.on')}
                    </span>
                    {entry.referenceNo && <span className="font-mono text-slate-500">{entry.referenceNo}</span>}
                    <span className="font-bold text-slate-900">{t('main.suggestionRolls', { count: entry.rollCount })} · {fmtQty(t, entry.totalMeters, entry.totalKg)}</span>
                  </div>
                  <span className="text-slate-500">{fmtDateTime(new Date(entry.createdAt))}</span>
                </div>
                <div className="text-slate-800">
                  <span className="font-bold text-slate-600">{t('audit.reason')} </span>
                  {entry.reason}
                </div>
                <div className="text-slate-600 flex flex-wrap gap-x-3 gap-y-0.5">
                  <span>{t('audit.user')} <b className="text-slate-800">{entry.fullName || entry.username}</b></span>
                  {entry.itemSummary.length > 0 && <span>{t('audit.materials')} {entry.itemSummary.join(', ')}</span>}
                </div>
                {entry.barcodes.length > 0 && (
                  <div className="font-mono text-[11px] text-slate-500 break-words">
                    {t('audit.barcodes')} {entry.barcodes.slice(0, 30).join(', ')}{entry.barcodes.length > 30 ? ` ... (+${entry.barcodes.length - 30})` : ''}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
};
