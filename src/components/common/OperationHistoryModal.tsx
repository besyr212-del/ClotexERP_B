import { useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { fmtDateTime } from '../../lib/dateFormat';
import { SalesLineSheet } from '../invoices/SalesEntryLayout';

export interface OperationHistoryEntry {
  id: string; at: string; label: string; userName: string | null; reason: string | null; summary: string;
  changes: Array<{ label: string; before: string; after: string }>;
}

/** سجل عمليات مستند: مرتّب زمنياً، للقراءة فقط، بقيم سابقة/جديدة مفهومة (لا JSON). قابل لإعادة الاستخدام لأي مستند. */
export function OperationHistoryModal({ title, load, onClose }: { title: string; load: () => Promise<OperationHistoryEntry[]>; onClose: () => void }) {
  const { t } = useTranslation('common');
  const [rows, setRows] = useState<OperationHistoryEntry[] | null>(null);
  const [err, setErr] = useState('');
  useEffect(() => { void load().then(setRows).catch((e) => setErr(e instanceof Error ? e.message : t('history.failed'))); // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <SalesLineSheet title={title} testId="operation-history" onClose={onClose} doneLabel={t('history.close')}>
      {err && <p role="alert" className="rounded-lg bg-rose-50 p-3 text-sm font-bold text-rose-700">{err}</p>}
      {!rows && !err && <Loader2 className="mx-auto my-8 h-6 w-6 animate-spin text-[#54349A]" />}
      {rows?.length === 0 && <p className="py-6 text-center text-sm font-semibold text-[#68657A]">{t('history.empty')}</p>}
      <ol className="divide-y divide-[#E5E3EB]">
        {rows?.map((h) => (
          <li key={h.id} className="space-y-1 py-2.5 text-sm first:pt-0">
            <p className="font-bold text-[#242333]"><bdi>{h.label}</bdi></p>
            <p className="text-[#68657A]"><bdi dir="ltr">{fmtDateTime(new Date(h.at))}</bdi> · <bdi>{h.userName ?? t('history.system')}</bdi></p>
            {h.summary && <p className="break-words"><bdi>{h.summary}</bdi></p>}
            {h.reason && <p className="break-words font-bold text-amber-800">{t('history.reason')} <bdi>{h.reason}</bdi></p>}
            {h.changes.map((c, i) => (
              <p key={i} className="break-words rounded-lg bg-[#F8F8FA] px-3 py-2"><bdi className="block font-bold">{c.label}</bdi>{t('history.before')} <bdi>{c.before}</bdi> · {t('history.after')} <bdi className="font-bold">{c.after}</bdi></p>
            ))}
          </li>
        ))}
      </ol>
    </SalesLineSheet>
  );
}
