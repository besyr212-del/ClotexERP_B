import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { apiFetch } from '../../lib/api/client';
import { serverErrorText } from '../../lib/serverTextTr';

type Conflict = { line?: number; barcode?: string; kind?: 'TREE' | 'STOCK'; itemId?: string; colorName?: string; colorCode?: string; treeCodes?: string; otherName?: string; otherCode?: string } | null;
type Detail = { message: string; conflict: Conflict; method: string; path: string; body: string | null };

/** نافذة عامة لخيارات معالجة تعارض التصنيف عند الإدخال (كل المسارات): المدخلات تبقى في الشاشة دائماً.
 *  1) تصحيح البيانات/اختيار التصنيف المعتمد  2) درجة جديدة (بصلاحية التصنيف)  3) حفظ العملية كمسودة للمراجعة. */
export function EntryConflictDialog() {
  const { t } = useTranslation('common');
  const [d, setD] = useState<Detail | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [reason, setReason] = useState('');
  const [note, setNote] = useState('');

  useEffect(() => {
    const h = (e: Event) => { setD((e as CustomEvent<Detail>).detail); setMsg(null); setReason(''); setNote(''); };
    window.addEventListener('clotex:classification-conflict', h);
    return () => window.removeEventListener('clotex:classification-conflict', h);
  }, []);
  if (!d) return null;
  const c = d.conflict;
  const canShade = (c?.kind === 'TREE' || c?.kind === 'STOCK') && !!c.itemId && !!c.colorName && !!c.colorCode;
  const canDraft = d.method !== 'GET' && (d.body == null || d.body.trim().startsWith('{') || d.body.trim().startsWith('['));

  const run = async (fn: () => Promise<string>) => {
    setBusy(true); setMsg(null);
    try { setMsg({ ok: true, text: await fn() }); } catch (e) { setMsg({ ok: false, text: e instanceof Error ? e.message : t('entryConflict.failed') }); } finally { setBusy(false); }
  };
  const addShade = () => run(async () => {
    // تعارض مع مخزون قائم: الحارس يشترط تسجيل الكودين معاً كدرجتين معتمدتين لنفس اللون
    const codes = [c!.colorCode!, ...(c!.kind === 'STOCK' && c!.otherCode ? [c!.otherCode] : [])];
    for (const colorCode of codes) {
      await apiFetch('/api/entry-conflicts/shade', { method: 'POST', body: JSON.stringify({ itemId: c!.itemId, colorName: c!.colorName, colorCode, reason }) });
    }
    return t('entryConflict.shadeDone');
  });
  const saveDraft = () => run(async () => {
    await apiFetch('/api/entry-conflicts/drafts', { method: 'POST', body: JSON.stringify({
      method: d.method, path: d.path, body: d.body ? JSON.parse(d.body) : null, message: d.message, conflict: d.conflict, note: note || undefined }) });
    return t('entryConflict.draftDone');
  });

  const vars = { color: c?.colorName, code: c?.colorCode, otherName: c?.otherName, otherCode: c?.otherCode, treeCodes: c?.treeCodes, interpolation: { escapeValue: false } };
  const options = [
    { key: 'fix', title: t('entryConflict.fixTitle'), body: (
      <>
        <p className="text-slate-600">{t('entryConflict.fixHint')}</p>
        <button type="button" className="mt-1 min-h-10 rounded border px-3 py-1" onClick={() => setD(null)}>{t('entryConflict.fixButton')}</button>
      </>
    ) },
    ...(canShade ? [{ key: 'shade', title: t('entryConflict.shadeTitle'), body: (
      <>
        <p className="text-slate-600">{t('entryConflict.shadeHint')}</p>
        <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder={t('entryConflict.shadeReason')} aria-label={t('entryConflict.shadeReason')} className="mt-1 w-full rounded border px-2 py-1" />
        <button type="button" disabled={busy || reason.trim().length < 3} className="mt-1 min-h-10 rounded bg-blue-600 px-3 py-1 text-white disabled:opacity-40" onClick={() => void addShade()}>{t('entryConflict.shadeButton')}</button>
      </>
    ) }] : []),
    ...(canDraft ? [{ key: 'draft', title: t('entryConflict.draftTitle'), body: (
      <>
        <p className="text-slate-600">{t('entryConflict.draftHint')}</p>
        <input value={note} onChange={(e) => setNote(e.target.value)} placeholder={t('entryConflict.draftNote')} aria-label={t('entryConflict.draftNote')} className="mt-1 w-full rounded border px-2 py-1" />
        <button type="button" disabled={busy} className="mt-1 min-h-10 rounded bg-amber-600 px-3 py-1 text-white disabled:opacity-40" onClick={() => void saveDraft()}>{t('entryConflict.draftButton')}</button>
      </>
    ) }] : []),
  ];

  return (
    <div className="fixed inset-0 z-[1200] flex items-center justify-center bg-black/40 p-3" role="dialog" aria-modal="true" aria-label={t('entryConflict.title')} data-testid="entry-conflict-dialog">
      <div className="max-h-[92vh] w-full max-w-lg overflow-y-auto rounded-xl bg-white p-4 text-start shadow-xl">
        <h3 className="mb-2 text-lg font-bold text-red-700">{t('entryConflict.title')}</h3>
        {c?.line != null && (
          <p data-testid="entry-conflict-roll" className="mb-2 flex flex-wrap gap-x-3 text-base font-bold">
            <span>{t('entryConflict.roll', { line: c.line })}</span>
            {c.barcode && <span>{t('entryConflict.barcode')}: <bdi dir="ltr">{c.barcode}</bdi></span>}
            {(c.colorName || c.colorCode) && <span>{t('entryConflict.color')}: <bdi>{c.colorName}</bdi> <bdi dir="ltr">{c.colorCode}</bdi></span>}
          </p>
        )}
        <p className="mb-3 rounded bg-red-50 p-2 text-sm text-red-900">{serverErrorText(d.message)}</p>
        {c?.kind === 'STOCK' && <p className="mb-3 text-sm">{t('entryConflict.stock', vars)}</p>}
        {c?.kind === 'TREE' && c.treeCodes && <p className="mb-3 text-sm">{t('entryConflict.tree', vars)}</p>}
        <p className="mb-3 text-xs text-slate-500">{t('entryConflict.kept')}</p>
        <div className="space-y-3 text-sm">
          {options.map((o, i) => <section key={o.key} className="rounded border p-2"><b>{i + 1}) {o.title}</b>{o.body}</section>)}
        </div>
        {msg && <p role="status" className={`mt-3 rounded p-2 text-sm ${msg.ok ? 'bg-emerald-50 text-emerald-900' : 'bg-red-50 text-red-900'}`}>{msg.text}</p>}
        <div className="mt-3 text-end"><button type="button" className="min-h-10 rounded border px-3 py-1 text-sm" onClick={() => setD(null)}>{t('entryConflict.close')}</button></div>
      </div>
    </div>
  );
}
