import React, { useEffect, useState } from 'react';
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

interface ModalProps {
  open: boolean;
  action: BulkRollStatusAction;
  rollIds: string[];
  onClose: () => void;
  onExcludeBlocked: (eligibleIds: string[]) => void;
  onCompleted: (result: { updatedCount: number; referenceNo: string; action: BulkRollStatusAction }) => void;
}

const fmtQty = (m: number, kg: number) => {
  const parts: string[] = [];
  if (m > 0) parts.push(`${m.toFixed(2)} م`);
  if (kg > 0) parts.push(`${kg.toFixed(2)} كجم`);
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
          setPreviewErr(e instanceof Error ? e.message : 'تعذّر فحص أهلية الأتواب');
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
      setSubmitErr(err instanceof Error ? err.message : 'تعذّر تنفيذ العملية الجماعية — لم يُعدَّل أي توب');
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
      dir="rtl"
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
                {isDeactivate ? 'تعطيل الأتواب المحددة (تعطيل ناعم)' : 'إعادة تفعيل الأتواب المحددة'}
              </h3>
              <p className="text-[11px] text-slate-600 truncate">
                {isDeactivate
                  ? 'عملية ذرية بالكامل — لن يُعدَّل أي توب عند وجود تعارض'
                  : 'يُتحقّق من خلو الأتواب من أي تعارض قبل إعادة إتاحتها للمخزون'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            className="p-1.5 rounded-lg text-slate-500 hover:bg-white/80 disabled:opacity-40"
            aria-label="إغلاق"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <form onSubmit={handleConfirm} className="flex-1 overflow-y-auto p-4 sm:p-5 space-y-4">
          {loadingPreview && (
            <div className="py-10 text-center text-sm text-slate-500 flex items-center justify-center gap-2">
              <Loader2 className="w-5 h-5 animate-spin text-indigo-600" />
              جارٍ فحص الحركات والروابط المالية والتشغيلية للأتواب المحددة...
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
                  <div className="text-[11px] font-bold text-slate-500">الأتواب المحددة</div>
                  <div className="text-lg font-black text-slate-900" data-testid="bulk-modal-count">
                    {preview.summary.requestedCount}
                  </div>
                </div>
                <div className="rounded-xl border border-emerald-200 bg-emerald-50/70 p-3">
                  <div className="text-[11px] font-bold text-emerald-700">مؤهلة للتنفيذ</div>
                  <div className="text-lg font-black text-emerald-900" data-testid="bulk-modal-eligible">
                    {preview.summary.eligibleCount}
                  </div>
                </div>
                <div className="rounded-xl border border-indigo-200 bg-indigo-50/60 p-3">
                  <div className="text-[11px] font-bold text-indigo-700">إجمالي الأمتار</div>
                  <div className="text-lg font-black text-indigo-900" data-testid="bulk-modal-meters">
                    {preview.summary.totalMeters.toFixed(2)} م
                  </div>
                </div>
                <div className="rounded-xl border border-violet-200 bg-violet-50/60 p-3">
                  <div className="text-[11px] font-bold text-violet-700">إجمالي الكيلوات (أتواب الكيلو)</div>
                  <div className="text-lg font-black text-violet-900" data-testid="bulk-modal-kg">
                    {soldByKg.toFixed(2)} كجم
                  </div>
                  {meterRollsWeight > 0 && (
                    <div className="text-[11px] font-bold text-violet-700" data-testid="bulk-modal-meter-weight">وزن أتواب المتر: {meterRollsWeight.toFixed(2)} كجم</div>
                  )}
                </div>
              </div>

              {/* تنبيه حفظ البيانات وعدم المساس بالمحاسبة */}
              <div className="rounded-xl border border-sky-200 bg-sky-50/80 px-3.5 py-2.5 text-xs text-sky-950 space-y-1">
                {isDeactivate ? (
                  <>
                    <p className="font-bold">
                      تُحفظ تعريفات الخامات والألوان والباركودات وسجل الاستيراد الافتتاحي بالكامل دون حذف نهائي ودون أي قيود محاسبية.
                    </p>
                    {preview.summary.openingImportCount > 0 && (
                      <p>
                        عدد الأتواب المرتبطة باستيراد افتتاحي (مسموح تعطيلها مع حفظ تاريخها): <b>{preview.summary.openingImportCount}</b> توب.
                      </p>
                    )}
                  </>
                ) : (
                  <p className="font-bold">
                    تُعاد الأتواب إلى حالة «متاح» داخل مستودعاتها الأصلية مع تسجيل العملية والسبب في سجل الحركات وسجل التدقيق دون أي قيود محاسبية.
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
                        لا يمكن تنفيذ الدفعة بالكامل: {blockedRolls.length} توب غير مؤهل
                        {preview.missingIds.length > 0 ? ` · ${preview.missingIds.length} غير موجود` : ''}
                        {preview.unauthorizedCount > 0 ? ` · ${preview.unauthorizedCount} خارج مستودعاتك` : ''}
                      </span>
                    </div>
                    {eligibleIds.length > 0 && (
                      <button
                        type="button"
                        onClick={() => onExcludeBlocked(eligibleIds)}
                        className="rounded-lg border border-rose-300 bg-white px-2.5 py-1 text-xs font-bold text-rose-800 hover:bg-rose-100 transition whitespace-nowrap"
                        data-testid="btn-exclude-blocked"
                      >
                        استبعاد الممنوعة ({blockedRolls.length}) والإبقاء على المؤهلة ({eligibleIds.length})
                      </button>
                    )}
                  </div>
                  {blockedRolls.length > 0 && (
                    <div className="max-h-44 overflow-y-auto space-y-1.5 pr-1">
                      {blockedRolls.map((r) => (
                        <div key={r.id} className="rounded-lg border border-rose-200 bg-white px-2.5 py-1.5 text-xs flex flex-col sm:flex-row sm:items-center sm:justify-between gap-1">
                          <div className="font-bold text-slate-900 min-w-0">
                            <span className="font-mono text-rose-800">{r.barcode}</span>
                            <span className="mx-1.5 text-slate-300">|</span>
                            <span>{r.itemName}</span>
                            {r.itemCode ? <span className="font-mono text-slate-500 mr-1">({r.itemCode})</span> : null}
                          </div>
                          <div className="text-rose-700 font-semibold break-words">
                            {r.blockingReasons.join(' · ')}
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
                  <span>قائمة الأتواب المشمولة ({preview.rolls.length})</span>
                  {preview.canExecuteAll && (
                    <span className="inline-flex items-center gap-1 text-emerald-700">
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      جميع الأتواب مؤهلة للتنفيذ
                    </span>
                  )}
                </div>
                <div className="max-h-48 overflow-auto">
                  <table className="w-full text-xs">
                    <thead className="bg-slate-50/80 text-slate-500 sticky top-0">
                      <tr>
                        <th className="py-2 px-2.5 text-right font-bold">الباركود</th>
                        <th className="py-2 px-2.5 text-right font-bold">الخامة</th>
                        <th className="py-2 px-2.5 text-right font-bold">المستودع</th>
                        <th className="py-2 px-2.5 text-right font-bold">الكمية</th>
                        <th className="py-2 px-2.5 text-right font-bold">الحالة</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {preview.rolls.map((r) => (
                        <tr key={r.id} className={r.eligible ? 'bg-white' : 'bg-rose-50/50'}>
                          <td className="py-1.5 px-2.5 font-mono font-bold text-slate-800 whitespace-nowrap">{r.barcode}</td>
                          <td className="py-1.5 px-2.5 text-slate-800">
                            {r.itemName}
                            {r.itemCode ? <span className="font-mono text-[11px] text-slate-500 mr-1">({r.itemCode})</span> : null}
                          </td>
                          <td className="py-1.5 px-2.5 text-slate-600 whitespace-nowrap">{r.warehouseName}</td>
                          <td className="py-1.5 px-2.5 font-mono text-slate-700 whitespace-nowrap">{fmtQty(r.lengthM, r.weightKg)}</td>
                          <td className="py-1.5 px-2.5 whitespace-nowrap">
                            {r.eligible ? (
                              <span className="inline-flex items-center gap-1 rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-bold text-emerald-800">
                                مؤهل
                                {r.hasOpeningImportHistory && isDeactivate ? ' (افتتاحي)' : ''}
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1 rounded-full bg-rose-100 px-2 py-0.5 text-[10px] font-bold text-rose-800">
                                ممنوع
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
                  سبب {isDeactivate ? 'التعطيل' : 'إعادة التفعيل'} <span className="text-rose-600">*</span>
                </label>
                <textarea
                  id="bulk-roll-status-reason"
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  rows={2}
                  maxLength={500}
                  placeholder={isDeactivate ? 'مثال: تصحيح الرصيد الافتتاحي بعد الجرد الفعلي' : 'مثال: إعادة تفعيل أتواب عُطّلت بالخطأ بعد مراجعة الجرد'}
                  className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"
                  required
                />
                <div className="flex items-center justify-between text-[11px] text-slate-500">
                  <span>{trimmedReason.length < 3 ? 'أدخل سبباً واضحاً (3 أحرف على الأقل).' : 'سيُحفظ السبب في سجل الحركات وسجل العمليات.'}</span>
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
              إلغاء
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
                ? `يتعذّر التنفيذ (${preview.summary.blockedCount} ممنوع)`
                : isDeactivate
                  ? `تأكيد تعطيل (${preview?.summary.eligibleCount ?? 0}) توب`
                  : `تأكيد إعادة تفعيل (${preview?.summary.eligibleCount ?? 0}) توب`}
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
        if (!cancelled) setErr(e instanceof Error ? e.message : 'تعذّر تحميل سجل العمليات');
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
      dir="rtl"
      data-testid="bulk-roll-status-audit-modal"
    >
      <div className="w-full max-w-3xl max-h-[88vh] rounded-2xl bg-white shadow-2xl flex flex-col overflow-hidden">
        <div className="px-4 sm:px-5 py-3.5 border-b border-slate-200 bg-slate-50 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <History className="w-5 h-5 text-indigo-600" />
            <h3 className="text-sm sm:text-base font-black text-slate-900">سجل عمليات التعطيل وإعادة التفعيل الجماعية</h3>
          </div>
          <button type="button" onClick={onClose} className="p-1.5 rounded-lg text-slate-500 hover:bg-white">
            <X className="w-5 h-5" />
          </button>
        </div>
        <div className="flex-1 overflow-y-auto p-4 space-y-2.5">
          {loading && (
            <div className="py-10 text-center text-sm text-slate-500 flex items-center justify-center gap-2">
              <Loader2 className="w-4 h-4 animate-spin" />
              جارٍ تحميل السجل...
            </div>
          )}
          {!loading && err && (
            <div className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2.5 text-sm font-bold text-rose-800">{err}</div>
          )}
          {!loading && !err && rows.length === 0 && (
            <div className="py-10 text-center text-sm text-slate-500">لا توجد عمليات جماعية مسجّلة حتى الآن.</div>
          )}
          {!loading && !err && rows.map((entry) => {
            const isDeact = entry.action === 'ROLLS_BULK_DEACTIVATED';
            return (
              <div key={entry.id} className="rounded-xl border border-slate-200 bg-white p-3 space-y-1.5 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className={`rounded-full border px-2 py-0.5 font-bold ${isDeact ? 'bg-rose-100 text-rose-800 border-rose-200' : 'bg-emerald-100 text-emerald-800 border-emerald-200'}`}>
                      {isDeact ? 'تعطيل جماعي' : 'إعادة تفعيل جماعية'}
                    </span>
                    {entry.referenceNo && <span className="font-mono text-slate-500">{entry.referenceNo}</span>}
                    <span className="font-bold text-slate-900">{entry.rollCount} توب · {fmtQty(entry.totalMeters, entry.totalKg)}</span>
                  </div>
                  <span className="text-slate-500">{fmtDateTime(new Date(entry.createdAt))}</span>
                </div>
                <div className="text-slate-800">
                  <span className="font-bold text-slate-600">السبب: </span>
                  {entry.reason}
                </div>
                <div className="text-slate-600 flex flex-wrap gap-x-3 gap-y-0.5">
                  <span>المستخدم: <b className="text-slate-800">{entry.fullName || entry.username}</b></span>
                  {entry.itemSummary.length > 0 && <span>الخامات: {entry.itemSummary.join('، ')}</span>}
                </div>
                {entry.barcodes.length > 0 && (
                  <div className="font-mono text-[11px] text-slate-500 break-words">
                    الباركودات: {entry.barcodes.slice(0, 30).join(', ')}{entry.barcodes.length > 30 ? ` ... (+${entry.barcodes.length - 30})` : ''}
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
