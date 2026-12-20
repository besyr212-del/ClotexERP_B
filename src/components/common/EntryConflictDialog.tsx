import { useEffect, useState } from 'react';
import { apiFetch } from '../../lib/api/client';

type Conflict = { kind?: 'TREE' | 'STOCK'; itemId?: string; colorName?: string; colorCode?: string; treeCodes?: string; otherName?: string; otherCode?: string } | null;
type Detail = { message: string; conflict: Conflict; method: string; path: string; body: string | null };

/** نافذة عامة لخيارات معالجة تعارض التصنيف عند الإدخال (كل المسارات): المدخلات تبقى في الشاشة دائماً.
 *  1) تصحيح البيانات/اختيار التصنيف المعتمد  2) درجة جديدة (بصلاحية التصنيف)  3) حفظ العملية كمسودة للمراجعة. */
export function EntryConflictDialog() {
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
    try { setMsg({ ok: true, text: await fn() }); } catch (e) { setMsg({ ok: false, text: e instanceof Error ? e.message : 'تعذّر التنفيذ' }); } finally { setBusy(false); }
  };
  const addShade = () => run(async () => {
    // تعارض مع مخزون قائم: الحارس يشترط تسجيل الكودين معاً كدرجتين معتمدتين لنفس اللون
    const codes = [c!.colorCode!, ...(c!.kind === 'STOCK' && c!.otherCode ? [c!.otherCode] : [])];
    for (const colorCode of codes) {
      await apiFetch('/api/entry-conflicts/shade', { method: 'POST', body: JSON.stringify({ itemId: c!.itemId, colorName: c!.colorName, colorCode, reason }) });
    }
    return 'سُجّلت الدرجة الجديدة لهذه الخامة. أعد الضغط على «حفظ» من الشاشة نفسها (مدخلاتك محفوظة).';
  });
  const saveDraft = () => run(async () => {
    await apiFetch('/api/entry-conflicts/drafts', { method: 'POST', body: JSON.stringify({
      method: d.method, path: d.path, body: d.body ? JSON.parse(d.body) : null, message: d.message, conflict: d.conflict, note: note || undefined }) });
    return 'حُفظت العملية كمسودة للمراجعة (إدارة التصنيفات ← مراجعة تعارض الشجرة/المخزون ← مسودات التعارض). لم يُدخَل أي مخزون.';
  });

  return (
    <div className="fixed inset-0 z-[1200] flex items-center justify-center bg-black/40 p-3" role="dialog" aria-modal="true" dir="rtl" data-testid="entry-conflict-dialog">
      <div className="max-h-[92vh] w-full max-w-lg overflow-y-auto rounded-xl bg-white p-4 shadow-xl">
        <h3 className="mb-2 text-lg font-bold text-red-700">تعارض مع التصنيف المعتمد</h3>
        <p className="mb-3 rounded bg-red-50 p-2 text-sm text-red-900">{d.message}</p>
        {c?.kind === 'STOCK' && <p className="mb-3 text-sm">اللون «{c.colorName}» بكود <b>{c.colorCode}</b> يخالف «{c.otherName} / {c.otherCode}» المستخدم فعلاً في هذه الخامة.</p>}
        {c?.kind === 'TREE' && c.treeCodes && <p className="mb-3 text-sm">اللون «{c.colorName}» بكود <b>{c.colorCode}</b> — الكود المعتمد في الشجرة: <b>{c.treeCodes}</b>.</p>}
        <p className="mb-3 text-xs text-slate-500">لم يُحفظ شيء في المخزون، وما أدخلته ما زال في الشاشة. اختر أحد الخيارات:</p>
        <div className="space-y-3 text-sm">
          <section className="rounded border p-2">
            <b>1) اختيار التصنيف المعتمد / تصحيح البيانات</b>
            <p className="text-slate-600">أغلق النافذة وعدّل اللون أو الكود في الشاشة ليطابق الشجرة{c?.kind === 'TREE' ? ` (${c.treeCodes})` : ''}، ثم احفظ.</p>
            <button type="button" className="mt-1 rounded border px-3 py-1" onClick={() => setD(null)}>إغلاق وتصحيح</button>
          </section>
          {canShade && (
            <section className="rounded border p-2">
              <b>2) إضافة درجة جديدة لهذه الخامة</b>
              <p className="text-slate-600">قرار صريح مسجَّل باسمك (يحتاج صلاحية تعديل التصنيف).</p>
              <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="سبب الإضافة (3 أحرف على الأقل)" className="mt-1 w-full rounded border px-2 py-1" />
              <button type="button" disabled={busy || reason.trim().length < 3} className="mt-1 rounded bg-blue-600 px-3 py-1 text-white disabled:opacity-40" onClick={() => void addShade()}>إضافة الدرجة</button>
            </section>
          )}
          {canDraft && (
            <section className="rounded border p-2">
              <b>3) حفظ العملية كمسودة للمراجعة</b>
              <p className="text-slate-600">تُحفظ العملية كما أُدخلت لمراجعتها من المسؤول، دون إدخال أي مخزون.</p>
              <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="ملاحظة للمراجع (اختياري)" className="mt-1 w-full rounded border px-2 py-1" />
              <button type="button" disabled={busy} className="mt-1 rounded bg-amber-600 px-3 py-1 text-white disabled:opacity-40" onClick={() => void saveDraft()}>حفظ كمسودة</button>
            </section>
          )}
        </div>
        {msg && <p className={`mt-3 rounded p-2 text-sm ${msg.ok ? 'bg-emerald-50 text-emerald-900' : 'bg-red-50 text-red-900'}`}>{msg.text}</p>}
        <div className="mt-3 text-left"><button type="button" className="rounded border px-3 py-1 text-sm" onClick={() => setD(null)}>إغلاق</button></div>
      </div>
    </div>
  );
}
