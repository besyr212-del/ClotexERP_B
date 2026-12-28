import type { ReactNode } from 'react';
import { Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { InspLine } from '../../lib/api/stockCutInspectionApi';
import { displayItemCode } from '../../lib/importDisplay';
import { normalizeScannedPayload, parseRollIdentityQrPayload } from '../../lib/rollScan';
import { Qty } from '../inventory/Qty';

export type Ask = (label: string, def?: string, multi?: boolean) => Promise<string | null>;

const TONE: Record<string, string> = {
  SENT: 'bg-amber-100 text-amber-800', RECEIVED: 'bg-sky-100 text-sky-800', IN_PROGRESS: 'bg-sky-100 text-sky-800', SUBMITTED: 'bg-amber-100 text-amber-800',
  INSPECTED: 'bg-[#F1EDFA] text-[#54349A]', IN_RECEIPT: 'bg-[#F1EDFA] text-[#54349A]', RETURNED: 'bg-emerald-100 text-emerald-800', CLOSED: 'bg-emerald-100 text-emerald-800',
  APPROVED: 'bg-emerald-100 text-emerald-800', VOID: 'bg-rose-100 text-rose-800', CANCELLED: 'bg-rose-100 text-rose-800',
};

/** `RETURNED` للتوب عودة للمخزون، وللإيصال إعادة للتصحيح. */
export const StatusBadge = ({ status, kind = 'dispatch' }: { status: string; kind?: 'dispatch' | 'line' | 'receipt' }) => {
  const { t } = useTranslation('inspection');
  const back = kind === 'receipt' && status === 'RETURNED';
  return <span className={`inline-block whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-bold ${back ? 'bg-rose-100 text-rose-800' : TONE[status] ?? 'bg-[#EEEDF2] text-[#68657A]'}`}>{t(back ? 'status_RECEIPT_RETURNED' : `status_${status}`, { defaultValue: status })}</span>;
};

export const LineTitle = ({ line }: { line: Pick<InspLine, 'item_name' | 'item_code' | 'color_name' | 'color_code' | 'barcode' | 'lot_no'> }) => (
  <span className="min-w-0 flex-1 break-words">
    <bdi className="font-bold text-[#242333]">{line.item_name} <bdi dir="ltr">{displayItemCode(line.item_code)}</bdi></bdi>
    <span className="block text-sm text-[#68657A]"><bdi>{line.color_name || line.color_code}</bdi> · <bdi dir="ltr">{line.barcode}</bdi>{line.lot_no && <> · <bdi dir="ltr">{line.lot_no}</bdi></>}</span>
  </span>
);

/** نتيجة التوب المسجّلة: النتيجة، المعيب ونسبته ونوعه، والقطع إن قُسّم. */
export const LineResult = ({ line }: { line: InspLine }) => {
  const { t } = useTranslation('inspection');
  if (!line.result_code) return null;
  return (
    <div className="text-sm text-[#68657A]">
      <p className="break-words">
        <span className="font-bold text-[#242333]">{t(`result_${line.result_code}`, { defaultValue: line.result_code })}</span>
        {Number(line.defect_length_m) > 0 && <> · {t('defect')} <Qty value={line.defect_length_m} unit={line.unit} /> (<bdi dir="ltr">{line.defect_pct}%</bdi>)</>}
        {line.defect_type_name && <> · <bdi>{line.defect_type_name}</bdi></>}
        {Number(line.variance_m) > 0 && <span className="font-bold text-amber-800"> · {t('variance')} <Qty value={line.variance_m} unit={line.unit} /></span>}
      </p>
      {line.pieces.length > 1 && (
        <ul className="mt-1 divide-y divide-[#E5E3EB] rounded-lg bg-[#F8F8FA] px-3">
          {line.pieces.map((p) => <li key={p.id} className="flex justify-between gap-3 py-1.5"><span><bdi dir="ltr" className="font-bold text-[#242333]">{p.barcode}</bdi> · {t(p.kind === 'GOOD' ? 'good' : 'defect')}</span><Qty value={p.length_m} unit={line.unit} /></li>)}
        </ul>
      )}
    </div>
  );
};

/** حالة قائمة: خطأ أو تحميل أو فارغة، وإلا محتواها. */
export const ListState = ({ rows, error, empty, children }: { rows: unknown[] | null; error?: string; empty: string; children: ReactNode }) => (
  <>
    {error && <p role="alert" className="m-3.5 rounded-lg bg-rose-50 p-3 text-sm font-bold text-rose-700">{error}</p>}
    {!rows && !error && <Loader2 className="mx-auto my-10 h-6 w-6 animate-spin text-[#54349A]" />}
    {rows?.length === 0 && <p className="py-10 text-center text-sm font-semibold text-[#68657A]">{empty}</p>}
    {rows && rows.length > 0 && children}
  </>
);

/** باركود التوب من قراءة خام: نص أو QR التوب. فارغ إن لم يُفهم. */
export const barcodeOf = (rawValue: string) => {
  const raw = normalizeScannedPayload(rawValue);
  const qr = parseRollIdentityQrPayload(raw);
  if (qr) return qr.barcode ?? '';
  return raw.includes('|') ? '' : raw;
};
