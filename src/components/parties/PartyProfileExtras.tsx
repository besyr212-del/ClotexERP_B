import React, { useCallback, useEffect, useState } from 'react';
import { ExternalLink, Loader2, Paperclip, Plus, StickyNote, Trash2, History } from 'lucide-react';
import {
  addPartyAttachment, addPartyNote, getPartyProfileExtras, removePartyAttachment,
  type PartyKindPath, type PartyProfileExtras as Extras,
} from '../../lib/api/partyMetaApi';

type Tab = 'notes' | 'files' | 'log';
const TYPE_LABEL: Record<string, string> = {
  CREATED: 'إنشاء', UPDATED: 'تعديل', ACTIVATED: 'تفعيل', DEACTIVATED: 'إيقاف', NOTE: 'ملاحظة', LOCATION_ADDED: 'موقع', LOCATION_UPDATED: 'موقع', LOCATION_REMOVED: 'موقع',
  ATTACHMENT_ADDED: 'مرفق', ATTACHMENT_REMOVED: 'مرفق',
};
const dt = (s: string) => { const d = new Date(s); return Number.isNaN(d.getTime()) ? s : `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };

/**
 * ملاحظات ومرفقات وسجل تعديلات ملف العميل/المورد (مكوّن واحد للاثنين). الأقسام مغلقة افتراضياً؛ السجل المالي لا يصل
 * أصلاً من الخادم لغير المخوّل، والكتابة لمن يملك «تعديل» الوحدة فقط (يفرضها الخادم).
 */
export const PartyProfileExtras: React.FC<{ kind: PartyKindPath; partyId: string }> = ({ kind, partyId }) => {
  const [open, setOpen] = useState<Tab | null>(null);
  const [data, setData] = useState<Extras | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const [att, setAtt] = useState({ title: '', url: '' });

  const load = useCallback(async () => {
    try { setData(await getPartyProfileExtras(kind, partyId)); setErr(null); } catch (e) { setErr(e instanceof Error ? e.message : 'تعذّر التحميل'); }
  }, [kind, partyId]);
  useEffect(() => { setData(null); setOpen(null); void load(); }, [load]);

  const run = async (fn: () => Promise<unknown>) => { setBusy(true); setErr(null); try { await fn(); await load(); } catch (e) { setErr(e instanceof Error ? e.message : 'تعذّر الحفظ'); } finally { setBusy(false); } };
  const notes = (data?.history ?? []).filter((h) => h.activity_type === 'NOTE');
  const tabs: Array<{ id: Tab; label: string; icon: React.ReactNode; n: number }> = [
    { id: 'notes', label: 'الملاحظات', icon: <StickyNote className="h-4 w-4" />, n: notes.length },
    { id: 'files', label: 'المرفقات', icon: <Paperclip className="h-4 w-4" />, n: data?.attachments.length ?? 0 },
    { id: 'log', label: 'سجل التعديلات', icon: <History className="h-4 w-4" />, n: (data?.history ?? []).filter((h) => h.activity_type !== 'NOTE').length },
  ];

  return (
    <div className="rounded-xl border border-slate-200" data-testid="party-extras">
      <div className="grid grid-cols-3 gap-px overflow-hidden rounded-t-xl bg-slate-200">
        {tabs.map((t) => (
          <button key={t.id} type="button" onClick={() => setOpen(open === t.id ? null : t.id)} data-testid={`party-extras-tab-${t.id}`}
            className={`flex items-center justify-center gap-1.5 px-2 py-2.5 text-xs font-bold ${open === t.id ? 'bg-indigo-600 text-white' : 'bg-white text-slate-700 hover:bg-slate-50'}`}>
            {t.icon}<span>{t.label}</span><span className={`rounded-full px-1.5 text-[10px] ${open === t.id ? 'bg-white/25' : 'bg-slate-100'}`}>{t.n}</span>
          </button>
        ))}
      </div>
      {!data && !err && <div className="p-3 text-center"><Loader2 className="inline h-4 w-4 animate-spin text-slate-400" /></div>}
      {err && <p className="m-3 rounded-lg bg-rose-50 p-2 text-xs text-rose-700">{err}</p>}
      {data && open === 'notes' && (
        <div className="space-y-2 p-3" data-testid="party-extras-notes">
          {data.canWrite && (
            <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); const t = note.trim(); if (!t) return; void run(async () => { await addPartyNote(kind, partyId, t); setNote(''); }); }}>
              <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={2} maxLength={2000} placeholder="أضف ملاحظة…" data-testid="party-note-text" className="min-w-0 flex-1 rounded-lg border border-slate-300 px-3 py-1.5 text-sm" />
              <button type="submit" disabled={busy || !note.trim()} data-testid="party-note-add" className="self-end rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-bold text-white disabled:opacity-40">حفظ</button>
            </form>
          )}
          {notes.length === 0 ? <p className="text-xs text-slate-400">لا ملاحظات مسجَّلة.</p> : notes.map((n) => (
            <div key={n.id} className="rounded-lg bg-amber-50/60 p-2 text-sm">
              <p className="whitespace-pre-wrap">{n.description}</p>
              <p className="mt-1 text-[10px] text-slate-500">{n.by_user ?? '—'} · {dt(n.created_at)}</p>
            </div>
          ))}
        </div>
      )}
      {data && open === 'files' && (
        <div className="space-y-2 p-3" data-testid="party-extras-files">
          {data.canWrite && (
            <form className="grid gap-2 sm:grid-cols-[1fr_1.5fr_auto]" onSubmit={(e) => { e.preventDefault(); if (!att.title.trim() || !att.url.trim()) return; void run(async () => { await addPartyAttachment(kind, partyId, { title: att.title.trim(), url: att.url.trim() }); setAtt({ title: '', url: '' }); }); }}>
              <input value={att.title} onChange={(e) => setAtt({ ...att, title: e.target.value })} placeholder="اسم المرفق" maxLength={150} data-testid="party-att-title" className="rounded-lg border border-slate-300 px-3 py-1.5 text-sm" />
              <input value={att.url} onChange={(e) => setAtt({ ...att, url: e.target.value })} placeholder="رابط https://…" dir="ltr" data-testid="party-att-url" className="rounded-lg border border-slate-300 px-3 py-1.5 text-sm" />
              <button type="submit" disabled={busy || !att.title.trim() || !att.url.trim()} data-testid="party-att-add" className="inline-flex items-center justify-center gap-1 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-bold text-white disabled:opacity-40"><Plus className="h-4 w-4" />إضافة</button>
            </form>
          )}
          {data.attachments.length === 0 ? <p className="text-xs text-slate-400">لا مرفقات.</p> : data.attachments.map((a) => (
            <div key={a.id} className="flex items-center gap-2 rounded-lg border border-slate-200 p-2 text-sm">
              <a href={a.url} target="_blank" rel="noopener noreferrer" className="flex min-w-0 flex-1 items-center gap-1.5 font-bold text-indigo-700 hover:underline"><ExternalLink className="h-4 w-4 shrink-0" /><span className="truncate">{a.title}</span></a>
              <span className="hidden text-[10px] text-slate-500 sm:inline">{a.by_user ?? '—'} · {dt(a.created_at)}</span>
              {data.canWrite && <button type="button" disabled={busy} title="إزالة" onClick={() => { if (window.confirm(`إزالة المرفق «${a.title}»؟`)) void run(() => removePartyAttachment(kind, partyId, a.id)); }} className="rounded-lg p-1.5 text-rose-600 hover:bg-rose-50"><Trash2 className="h-4 w-4" /></button>}
            </div>
          ))}
        </div>
      )}
      {data && open === 'log' && (
        <div className="max-h-72 space-y-1 overflow-auto p-3" data-testid="party-extras-log">
          {(data.history.filter((h) => h.activity_type !== 'NOTE')).length === 0 ? <p className="text-xs text-slate-400">لا سجل بعد.</p> : data.history.filter((h) => h.activity_type !== 'NOTE').map((h) => (
            <div key={h.id} className="rounded-lg border border-slate-100 p-2 text-xs">
              <div className="flex items-center justify-between gap-2"><span className="rounded bg-slate-100 px-1.5 py-0.5 font-bold text-slate-600">{TYPE_LABEL[h.activity_type] ?? h.activity_type}</span><span className="text-[10px] text-slate-500">{h.by_user ?? '—'} · {dt(h.created_at)}</span></div>
              <p className="mt-1 break-words text-slate-700">{h.description}{data.canSeeFinance && h.amount != null ? ` — ${h.amount} ${h.currency_code ?? ''}` : ''}</p>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
