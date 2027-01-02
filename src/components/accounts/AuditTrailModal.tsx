import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { X } from 'lucide-react';
import { apiFetch } from '../../lib/api/client';
import {
  getAuditUiStrings,
  translateAuditAction,
  translateAuditChangePair,
  translateAuditField,
  translateAuditNote,
  translateAuditSummary,
} from '../../lib/auditTrailI18n';
import { serverErrorText } from '../../lib/serverTextTr';

export interface AuditEntry {
  id: string;
  at: string;
  action?: string;
  label: string;
  userId?: string | null;
  userName: string | null;
  reason: string | null;
  summary: string;
  changes: Array<{
    field?: string;
    label: string;
    before: string;
    after: string;
    raw?: { before: unknown; after: unknown };
  }>;
}

/**
 * C-081: سجل العمليات لأي مستند بلغة الواجهة الفعّالة (العربية أو التركية):
 * من فعل ماذا ومتى، مع القيم السابقة والجديدة وسبب الإلغاء، ودعم السندات القديمة («غير مسجّل» / «Kayıtsız»).
 */
export function AuditTrailModal({ title, path, onClose }: { title: string; path: string; onClose: () => void }) {
  const { i18n } = useTranslation();
  const activeLng = i18n.language || 'ar';
  const isTr = activeLng.toLowerCase().startsWith('tr');
  const ui = getAuditUiStrings(activeLng);

  const [rows, setRows] = useState<AuditEntry[] | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    setRows(null);
    setNote(null);
    setErr(null);
    apiFetch<{ ok: boolean; data: AuditEntry[]; meta?: { note?: string } }>(path)
      .then((r) => {
        setRows(r.data);
        setNote(r.meta?.note ?? null);
      })
      .catch((e) => setErr(e instanceof Error ? serverErrorText(e.message) : ui.loadFailed));
  }, [path, ui.loadFailed]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);

  const displayNote = translateAuditNote(note, activeLng);

  return (
    <div
      className="fixed inset-0 z-[1300] flex items-center justify-center bg-slate-950/45 p-3 sm:p-4"
      role="dialog"
      aria-modal="true"
      data-testid="audit-modal"
      onClick={onClose}
    >
      <div
        className="max-h-[88dvh] w-full max-w-2xl space-y-3 overflow-y-auto rounded-xl border border-[#E5E3EB] bg-white p-4 text-[#242333] shadow-2xl sm:p-5"
        dir={isTr ? 'ltr' : 'rtl'}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-3 border-b border-[#E5E3EB] pb-2.5">
          <h3 className="min-w-0 break-words text-lg font-bold text-[#242333]">{ui.modalTitle(title)}</h3>
          <button
            type="button"
            onClick={onClose}
            data-testid="audit-modal-close"
            aria-label={ui.close}
            className="inline-flex min-h-9 shrink-0 items-center gap-1 rounded-lg border border-[#E5E3EB] bg-[#F8F8FA] px-3 py-1.5 text-xs font-bold text-[#242333] hover:border-[#54349A]"
          >
            <X className="h-4 w-4" />
            <span>{ui.close}</span>
          </button>
        </div>

        {err && <p className="text-sm font-semibold text-rose-600">{err}</p>}
        {displayNote && (
          <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs font-medium text-amber-800" data-testid="audit-legacy-note">
            {displayNote}
          </p>
        )}
        {!rows && !err && <p className="text-sm text-[#68657A]">{ui.loading}</p>}
        {rows && rows.length === 0 && <p className="text-sm text-[#68657A]">{ui.empty}</p>}

        {rows?.map((a) => {
          const actionText = translateAuditAction(a.action, a.label, activeLng);
          const summaryText = translateAuditSummary(a.summary, activeLng);
          const dateText = new Date(a.at).toLocaleString(isTr ? 'tr-TR' : 'ar-EG-u-nu-latn', {
            dateStyle: 'short',
            timeStyle: 'short',
          });
          return (
            <div
              key={a.id}
              className="space-y-1.5 rounded-lg border border-[#E5E3EB] bg-[#FBFAFD] p-3 text-sm"
              data-testid="audit-entry-row"
            >
              <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                  <b className="text-[#54349A]">{actionText}</b>
                  <span className="text-xs font-medium text-[#4C495E]">
                    {ui.byPrefix}{' '}
                    <b className="font-semibold text-[#242333]">{a.userName ?? ui.unregisteredUser}</b>
                  </span>
                </div>
                <span className="text-xs font-medium text-[#68657A]" dir="ltr">
                  {dateText}
                </span>
              </div>

              {summaryText && <div className="text-xs text-[#68657A]">{summaryText}</div>}
              {a.reason && (
                <div className="rounded-md bg-rose-50/70 px-2.5 py-1.5 text-xs text-[#242333]" data-testid="audit-entry-reason">
                  <b>{ui.reasonLabel}</b> {a.reason}
                </div>
              )}

              {a.changes.length > 0 && (
                <div className="overflow-x-auto pt-1">
                  <table className="w-full border-collapse text-xs">
                    <thead>
                      <tr className="bg-[#F1EDFA]/60 text-[#54349A]">
                        <th className="p-1.5 text-start font-bold">{ui.colField}</th>
                        <th className="p-1.5 text-start font-bold">{ui.colBefore}</th>
                        <th className="p-1.5 text-start font-bold">{ui.colAfter}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {a.changes.map((c, idx) => {
                        const fieldText = translateAuditField(c.field, c.label, activeLng);
                        const pair = translateAuditChangePair(c, activeLng);
                        return (
                          <tr key={`${c.field ?? idx}`} className="border-t border-[#E5E3EB] bg-white align-top">
                            <td className="p-1.5 font-semibold text-[#242333]">{fieldText}</td>
                            <td className="whitespace-pre-line p-1.5 text-rose-700" data-testid="audit-change-before">
                              {pair.before}
                            </td>
                            <td className="whitespace-pre-line p-1.5 text-emerald-700" data-testid="audit-change-after">
                              {pair.after}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
