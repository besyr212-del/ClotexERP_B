import { useMemo, useRef, useState } from 'react';
import { Camera, ClipboardCopy, Trash2, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { ApiRequestError } from '../../lib/api/client';
import { bulkLookupRolls, type FabricRollDto } from '../../lib/api/fabricRollsApi';
import { classifyBulk, groupBulkRolls, parseBarcodeList, rollQty, rollUnitOf, type BulkRow, type BulkRules } from '../../lib/bulkBarcode';
import { displayItemCode } from '../../lib/importDisplay';
import { BarcodeScannerModal, primeScannerAudio } from '../common/BarcodeScanner';
import { entryFieldClass, SalesLineSheet } from '../invoices/SalesEntryLayout';
import { fmtQty, useUnitLabels } from './RollEntry';

interface Props {
  open: boolean;
  onClose: () => void;
  title: string;
  /** قواعد الصلاحية/التكرار الخاصة بالمستند (نفس قواعد الإدخال الفردي). */
  rules: BulkRules;
  /** تُستدعى بالأتواب الصالحة فقط بعد إعادة التحقق منها قبل الإضافة مباشرة. تعيد عدد ما أُضيف فعلاً إن كانت الشاشة قد ترفض بعضها. */
  onAdd: (rolls: FabricRollDto[]) => number | void;
  /** شرط لازم قبل التحقق (مثل اختيار المستودع). */
  precondition?: { ok: boolean; message: string };
}

const SMALL = 'inline-flex min-h-10 items-center gap-1.5 rounded-[9px] border border-[#E5E3EB] bg-white px-3 text-sm font-bold text-[#54349A] hover:bg-[#F8F8FA]';

/** إدخال الباركودات بالجملة: لصق/تفريغ قارئ → فرز وتحقق (طلب واحد) → مراجعة → إضافة الصالح فقط، بزر أساسي واحد يتبع الخطوة. */
export function BulkBarcodeModal({ open, onClose, title, rules, onAdd, precondition }: Props) {
  const { t } = useTranslation('rollEntry');
  const [meter, kg] = useUnitLabels();
  const [text, setText] = useState('');
  const [verifiedText, setVerifiedText] = useState('');
  const [rows, setRows] = useState<BulkRow[]>([]);
  const [busy, setBusy] = useState<'verify' | 'add' | null>(null);
  const [message, setMessage] = useState('');
  const [added, setAdded] = useState(false);
  const addingRef = useRef(false);
  const [camOpen, setCamOpen] = useState(false);
  const camQueue = useRef<Promise<void>>(Promise.resolve());
  const camCodes = useRef(new Set<string>());
  const rowsRef = useRef<BulkRow[]>([]);
  rowsRef.current = rows;

  const parsed = useMemo(() => parseBarcodeList(text), [text]);
  const okRows = useMemo(() => rows.filter((r) => r.status === 'OK' && r.roll), [rows]);
  const { groups } = useMemo(() => groupBulkRolls(okRows.map((r) => r.roll as FabricRollDto)), [okRows]);
  const refused = rows.filter((r) => r.status !== 'OK');

  if (!open) return null;

  const reasonOf = (r: BulkRow) => (r.status === 'REJECTED' || r.status === 'OK' ? r.reason : t(`bulk.${r.status}`, { n: r.extra }));
  const qtyOf = (roll: FabricRollDto) => `${fmtQty(rollQty(roll))} ${rollUnitOf(roll) === 'kg' ? kg : meter}`;

  const verify = async (list: ReturnType<typeof parseBarcodeList>): Promise<BulkRow[] | null> => {
    if (precondition && !precondition.ok) { setMessage(precondition.message); return null; }
    if (!list.unique.length) { setMessage(t('bulk.empty')); return null; }
    try {
      return classifyBulk(list, await bulkLookupRolls(list.unique), rules);
    } catch (e) {
      setMessage(e instanceof ApiRequestError ? e.message : t('bulk.verifyFailed'));
      return null;
    }
  };

  /** قراءة من الكاميرا: تحقق فوري من الباركود وإضافته للقائمة دون إغلاق الكاميرا؛ التكرار/غير الصالح يُنبَّه عليه ولا يوقف القراءة. */
  const onCamera = (code: string): Promise<{ ok: boolean; message?: string; meters?: number }> => {
    const job = camQueue.current.then(async (): Promise<{ ok: boolean; message?: string; meters?: number }> => {
      const barcode = code.trim();
      if (!barcode) return { ok: false, message: t('bulk.empty') };
      if (rowsRef.current.some((r) => r.barcode === barcode && r.status !== 'DUPLICATE')) return { ok: false, message: t('bulk.inList') };
      const row = (await verify(parseBarcodeList(barcode)))?.find((x) => x.status !== 'DUPLICATE');
      if (!row) return { ok: false, message: t('bulk.verifyFailed') };
      camCodes.current.add(row.barcode);
      rowsRef.current = [...rowsRef.current, row];
      setRows((prev) => [...prev, row]);
      setMessage('');
      return row.status === 'OK' ? { ok: true, meters: row.roll && rollUnitOf(row.roll) === 'm' ? rollQty(row.roll) : 0 } : { ok: false, message: reasonOf(row) };
    });
    camQueue.current = job.then(() => undefined, () => undefined);
    return job;
  };

  const onVerify = async () => {
    setBusy('verify'); setMessage('');
    const next = await verify(parsed);
    if (next) {
      setRows((prev) => [...next, ...prev.filter((r) => camCodes.current.has(r.barcode) && !next.some((x) => x.barcode === r.barcode))]);
      setVerifiedText(text);
    }
    setBusy(null);
  };

  const clearAll = () => { setText(''); setVerifiedText(''); setRows([]); setMessage(''); setAdded(false); camCodes.current.clear(); };
  const finish = () => { clearAll(); onClose(); };

  const onAddValid = async () => {
    if (addingRef.current || !okRows.length) return;
    addingRef.current = true; setBusy('add'); setMessage('');
    try {
      // إعادة تحقق فورية من توفر الأتواب قبل الإضافة (منع التزامن/التغيّر منذ الفرز)
      const fresh = await verify(parseBarcodeList(okRows.map((r) => r.barcode).join('\n')));
      if (!fresh) return;
      const stillOk = fresh.filter((r) => r.status === 'OK' && r.roll);
      const reported = stillOk.length ? onAdd(stillOk.map((r) => r.roll as FabricRollDto)) : 0;
      const count = typeof reported === 'number' ? reported : stillOk.length;
      const screenRefused = stillOk.length - count;
      const dropped = okRows.length - stillOk.length;
      const keep = [...refused, ...fresh.filter((r) => r.status !== 'OK' && r.status !== 'DUPLICATE')];
      if (!keep.length && !screenRefused) { finish(); return; }
      setRows(keep);
      if (count > 0) { setText(''); setVerifiedText(''); setAdded(true); }
      setMessage([t('bulk.added', { n: count }), screenRefused > 0 && t('bulk.screenRefused', { n: screenRefused }), dropped > 0 && t('bulk.dropped', { n: dropped })].filter(Boolean).join(' · '));
    } finally {
      addingRef.current = false; setBusy(null);
    }
  };

  const copyRefused = async () => {
    const list = [...new Set(refused.map((r) => r.barcode))];
    try { await navigator.clipboard.writeText(list.join('\n')); setMessage(t('bulk.copied', { n: list.length })); }
    catch { setMessage(t('bulk.copyFailed')); }
  };
  const removeRow = (key: string) => setRows((prev) => prev.filter((r) => r.key !== key));

  // خطوة واحدة واضحة في كل لحظة: تحقق، ثم أضف، ثم ارجع
  const mustVerify = parsed.unique.length > 0 && text !== verifiedText;
  const step = mustVerify ? 'verify' : okRows.length ? 'add' : added ? 'done' : 'verify';
  const label = busy === 'verify' ? t('bulk.verifying') : step === 'add' ? t('bulk.add', { n: okRows.length }) : t(`bulk.${step}`);
  const extra = parsed.total - parsed.unique.length;

  return (
    <SalesLineSheet title={title} testId="bulk-barcodes" onClose={onClose} doneLabel={label} doneDisabled={busy !== null || (step === 'verify' && !mustVerify)}
      onDone={() => { if (step === 'verify') void onVerify(); else if (step === 'add') void onAddValid(); else finish(); }}>
      <div className="space-y-3">
        <textarea data-autofocus dir="ltr" rows={rows.length ? 3 : 6} data-testid="bulk-text" aria-label={title} placeholder={t('bulk.placeholder')} className={entryFieldClass()} value={text} onChange={(e) => setText(e.target.value)} />
        <div className="flex flex-wrap items-center gap-2 text-sm font-bold text-[#68657A]">
          <button type="button" onClick={() => { primeScannerAudio(); setCamOpen(true); }} data-testid="bulk-camera" className={SMALL}><Camera className="h-4 w-4" /> {t('bulk.camera')}</button>
          {(text || rows.length > 0) && <button type="button" onClick={clearAll} className={SMALL}><Trash2 className="h-4 w-4" /> {t('bulk.clear')}</button>}
          {parsed.total > 0 && <span className="ms-auto">{t('bulk.count', { n: parsed.unique.length })}{extra > 0 && <span className="text-amber-700"> · {t('bulk.repeated', { n: extra })}</span>}</span>}
        </div>
        {message && <p role="status" className="rounded-lg bg-[#F1EDFA] px-3 py-2 text-sm font-bold text-[#54349A]">{message}</p>}

        {refused.length > 0 && (
          <section data-testid="bulk-refused" className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2">
            <div className="flex items-center justify-between gap-2">
              <h4 className="font-bold text-rose-800">{t('bulk.refused', { n: refused.length })}</h4>
              <button type="button" onClick={() => void copyRefused()} className="inline-flex min-h-9 items-center gap-1.5 text-sm font-bold text-rose-800 underline"><ClipboardCopy className="h-4 w-4" /> {t('bulk.copy')}</button>
            </div>
            <ul className="max-h-48 divide-y divide-rose-200 overflow-auto text-sm">
              {refused.map((r) => <li key={r.key} className="flex flex-wrap gap-x-2 py-1.5"><bdi dir="ltr" className="font-bold text-[#242333]">{r.barcode}</bdi><span className="text-rose-800">{reasonOf(r)}</span></li>)}
            </ul>
          </section>
        )}

        {okRows.length > 0 && (
          <section data-testid="bulk-valid">
            <h4 className="mb-1 font-bold text-emerald-800">{t('bulk.valid', { n: okRows.length })}</h4>
            <ul className="divide-y divide-[#E5E3EB] rounded-xl border border-[#E5E3EB] text-sm">
              {groups.map((g) => (
                <li key={g.key} className="flex items-center gap-3 px-3 py-2">
                  <span className="min-w-0 flex-1 break-words font-bold text-[#242333]"><bdi>{g.material} <bdi dir="ltr">{displayItemCode(g.materialCode)}</bdi></bdi><span className="block font-semibold text-[#68657A]"><bdi>{g.colour}</bdi> · {t('rollsN', { n: g.rolls })}</span></span>
                  <span className="shrink-0 text-base font-extrabold text-[#242333]"><bdi dir="ltr">{fmtQty(g.unit === 'kg' ? g.kg : g.meters)}</bdi> {g.unit === 'kg' ? kg : meter}</span>
                </li>
              ))}
            </ul>
            <details className="mt-2">
              <summary className="min-h-9 cursor-pointer text-sm font-bold text-[#54349A]">{t('bulk.validRolls')}</summary>
              <ul className="max-h-56 divide-y divide-[#E5E3EB] overflow-auto text-sm">
                {okRows.map((r) => (
                  <li key={r.key} className="flex items-center gap-2 py-1">
                    <span className="min-w-0 flex-1"><bdi dir="ltr" className="font-bold">{r.barcode}</bdi> <bdi className="text-[#68657A]">{r.roll?.color_name_ar ?? r.roll?.color_name_tr}</bdi>{r.reason && <span className="block text-amber-800">{r.reason}</span>}</span>
                    <bdi className="shrink-0 font-bold">{qtyOf(r.roll as FabricRollDto)}</bdi>
                    <button type="button" onClick={() => removeRow(r.key)} aria-label={`${t('bulk.remove')} ${r.barcode}`} className="inline-flex h-10 w-10 items-center justify-center rounded-lg text-[#68657A] hover:bg-[#F8F8FA]"><X className="h-4 w-4" /></button>
                  </li>
                ))}
              </ul>
            </details>
          </section>
        )}
      </div>
      <BarcodeScannerModal open={camOpen} onClose={() => setCamOpen(false)} onDetect={onCamera} mode="batch" title={t('bulk.cameraTitle')} />
    </SalesLineSheet>
  );
}
