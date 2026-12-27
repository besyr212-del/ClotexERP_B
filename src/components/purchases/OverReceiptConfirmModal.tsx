import React, { useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import {
  EXTERNAL_OVER_RECEIPT_WAREHOUSE_MAX_PCT,
  OVER_RECEIPT_REASON_CODES,
  OVER_RECEIPT_REASON_LABELS,
  type OverReceiptConfirmation,
  type OverReceiptDetails,
  type OverReceiptReasonCode,
} from '../../lib/externalOverReceiptPolicy';

export interface OverReceiptConfirmModalProps {
  details: OverReceiptDetails;
  userRole?: string | null;
  busy?: boolean;
  errorMessage?: string | null;
  onConfirm: (confirmation: OverReceiptConfirmation) => void;
  onCancel: () => void;
}

export const OverReceiptConfirmModal: React.FC<OverReceiptConfirmModalProps> = ({
  details,
  userRole,
  busy = false,
  errorMessage = null,
  onConfirm,
  onCancel,
}) => {
  const [reasonCode, setReasonCode] = useState<OverReceiptReasonCode>('STRETCH');
  const [note, setNote] = useState('');
  const unitLabel = details.unit === 'KG' ? 'كغ' : 'م';
  const isPrivileged = userRole === 'admin' || userRole === 'accountant';
  const blockedByRole = details.requiresPrivilegedApproval && !isPrivileged;
  const noteMissing = reasonCode === 'OTHER' && !note.trim();

  return (
    <div
      className="fixed inset-0 z-[240] bg-slate-950/60 backdrop-blur-xs p-4 flex items-center justify-center"
      dir="rtl"
      data-testid="over-receipt-confirm-modal"
    >
      <div className="bg-white w-full max-w-lg rounded-2xl shadow-2xl border border-amber-200 overflow-hidden">
        <div className="px-5 py-4 bg-amber-50 border-b border-amber-200 flex items-start gap-3">
          <AlertTriangle className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" />
          <div>
            <h3 className="text-base font-black text-amber-950">تأكيد استلام بكمية أكبر من المرسلة</h3>
            <p className="text-xs text-amber-800 mt-0.5">
              ستُسجَّل الزيادة كتسوية EXCESS بنفس المعاملة دون تعديل باركود أي توب.
            </p>
          </div>
        </div>

        <div className="p-5 space-y-4 text-sm">
          <div className="grid grid-cols-2 gap-2.5 rounded-xl border border-slate-200 bg-slate-50 p-3 text-center tabular-nums">
            <div className="rounded-lg bg-white p-2 border border-slate-100">
              <div className="text-[11px] text-slate-500">المرسل</div>
              <div className="font-mono font-bold text-slate-900">
                <bdi dir="ltr">{details.sentM.toFixed(3)}</bdi> {unitLabel}
              </div>
            </div>
            <div className="rounded-lg bg-white p-2 border border-slate-100">
              <div className="text-[11px] text-slate-500">المستلم سابقاً</div>
              <div className="font-mono font-bold text-slate-900">
                <bdi dir="ltr">{details.previouslyReceivedM.toFixed(3)}</bdi> {unitLabel}
              </div>
            </div>
            <div className="rounded-lg bg-white p-2 border border-slate-100">
              <div className="text-[11px] text-slate-500">هذه الدفعة</div>
              <div className="font-mono font-bold text-indigo-700">
                <bdi dir="ltr">{details.batchM.toFixed(3)}</bdi> {unitLabel}
              </div>
            </div>
            <div className="rounded-lg bg-amber-50 p-2 border border-amber-200">
              <div className="text-[11px] text-amber-800">الزيادة والنسبة</div>
              <div className="font-mono font-black text-amber-900">
                +<bdi dir="ltr">{details.excessM.toFixed(3)}</bdi> {unitLabel}{' '}
                (<bdi dir="ltr">{details.excessPct.toFixed(2)}%</bdi>)
              </div>
              {details.totalExcessM > details.excessM + 0.0005 && (
                <div className="text-[10px] text-amber-700 mt-0.5">
                  إجمالي زيادة المهمة: <bdi dir="ltr">{details.totalExcessM.toFixed(3)}</bdi> {unitLabel}
                </div>
              )}
            </div>
          </div>

          {blockedByRole && (
            <div
              role="alert"
              className="rounded-xl border border-rose-300 bg-rose-50 px-3.5 py-2.5 text-xs font-bold text-rose-800"
            >
              نسبة الزيادة ({details.excessPct.toFixed(2)}%) تتجاوز الحد المسموح للمستودع (
              {EXTERNAL_OVER_RECEIPT_WAREHOUSE_MAX_PCT}%) — يلزم اعتماد المدير أو المحاسب.
            </div>
          )}

          {errorMessage && (
            <div
              role="alert"
              className="rounded-xl border border-rose-300 bg-rose-50 px-3.5 py-2.5 text-xs font-bold text-rose-800"
            >
              {errorMessage}
            </div>
          )}

          <div className="space-y-1.5">
            <label className="block text-xs font-bold text-slate-700">سبب الزيادة</label>
            <select
              value={reasonCode}
              onChange={(e) => setReasonCode(e.target.value as OverReceiptReasonCode)}
              disabled={busy || blockedByRole}
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-medium"
              data-testid="over-receipt-reason-select"
            >
              {OVER_RECEIPT_REASON_CODES.map((code) => (
                <option key={code} value={code}>
                  {OVER_RECEIPT_REASON_LABELS[code]}
                </option>
              ))}
            </select>
          </div>

          <div className="space-y-1.5">
            <label className="block text-xs font-bold text-slate-700">
              ملاحظة {reasonCode === 'OTHER' ? <span className="text-rose-600">(مطلوبة)</span> : <span className="text-slate-400 font-normal">(اختيارية)</span>}
            </label>
            <textarea
              rows={2}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              disabled={busy || blockedByRole}
              placeholder={reasonCode === 'OTHER' ? 'اكتب سبب الزيادة...' : 'تفاصيل إضافية إن وجدت...'}
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
              data-testid="over-receipt-note-input"
            />
          </div>

          <div className="flex flex-wrap items-center justify-end gap-2 pt-2 border-t border-slate-100">
            <button
              type="button"
              disabled={busy}
              onClick={onCancel}
              className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-40"
              data-testid="over-receipt-cancel-btn"
            >
              إلغاء (الرجوع للقائمة)
            </button>
            <button
              type="button"
              disabled={busy || blockedByRole || noteMissing}
              onClick={() =>
                onConfirm({
                  confirmed: true,
                  amountM: Number(details.excessM.toFixed(3)),
                  reasonCode,
                  note: note.trim() || null,
                })
              }
              className="rounded-lg bg-amber-600 px-4 py-2 text-sm font-bold text-white hover:bg-amber-700 disabled:opacity-40"
              data-testid="over-receipt-confirm-btn"
            >
              {busy ? 'جارٍ الحفظ...' : 'تأكيد الاستلام بالزيادة'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
