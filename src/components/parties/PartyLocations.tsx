import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Check, Copy, ExternalLink, MapPin, Pencil, Plus, Share2, Star, Trash2, X } from 'lucide-react';
import { addPartyLocation, listPartyLocations, updatePartyLocation, type PartyKindPath, type PartyLocation } from '../../lib/api/partyMetaApi';

/**
 * مواقع متعددة لطرف (عميل/مورد) بخانتين فقط: اسم الموقع + رابط Google Maps.
 * أيقونة صغيرة مع العدد؛ القائمة مغلقة افتراضياً، وعند الضغط: فتح/نسخ/مشاركة/تعديل/تحديد رئيسي/إلغاء.
 * لا بيانات مالية هنا إطلاقاً (تُعرض لموظف المخزن أيضاً).
 */
export const PartyLocations: React.FC<{
  kind: PartyKindPath; partyId: string; initialCount?: number; canEdit: boolean; onChanged?: () => void;
}> = ({ kind, partyId, initialCount = 0, canEdit, onChanged }) => {
  const { t } = useTranslation('common');
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<PartyLocation[] | null>(null);
  const [count, setCount] = useState(initialCount);
  const [editing, setEditing] = useState<{ id: string | null; name: string; url: string } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  useEffect(() => {
    if (!open) return;
    const place = () => {
      const r = btnRef.current?.getBoundingClientRect(); if (!r) return;
      const w = Math.min(288, window.innerWidth * 0.85);
      setPos({ top: Math.min(r.bottom + 4, window.innerHeight - 120), left: Math.max(8, Math.min(r.right - w, window.innerWidth - w - 8)) });
    };
    place();
    window.addEventListener('resize', place); window.addEventListener('scroll', place, true);
    return () => { window.removeEventListener('resize', place); window.removeEventListener('scroll', place, true); };
  }, [open]);

  useEffect(() => { setCount(initialCount); }, [initialCount]);

  const load = useCallback(async () => {
    try { const r = await listPartyLocations(kind, partyId); setItems(r); setCount(r.length); } catch (e) { setErr(e instanceof Error ? e.message : t('partyLocations.loadFailed')); }
  }, [kind, partyId, t]);
  useEffect(() => { if (open && items === null) void load(); }, [open, items, load]);

  const run = async (fn: () => Promise<unknown>) => {
    setErr(null);
    try { await fn(); await load(); setEditing(null); onChanged?.(); } catch (e) { setErr(e instanceof Error ? e.message : t('partyLocations.saveFailed')); }
  };
  const copy = async (l: PartyLocation) => {
    try { await navigator.clipboard.writeText(l.maps_url); setCopied(l.id); setTimeout(() => setCopied(null), 1500); } catch { setErr(t('partyLocations.copyFailed')); }
  };
  const share = async (l: PartyLocation) => {
    const text = `${l.name}\n${l.maps_url}`;
    if (typeof navigator.share === 'function') { try { await navigator.share({ title: l.name, text, url: l.maps_url }); return; } catch { /* يرجع للواتساب */ } }
    window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, '_blank', 'noopener,noreferrer');
  };

  if (!canEdit && count === 0 && !open) return <span className="text-slate-300 text-xs">—</span>;

  return (
    <div className="relative inline-block text-start" data-testid="party-locations">
      <button ref={btnRef} type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open}
        className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white min-h-9 px-2.5 text-xs font-bold text-slate-700 hover:bg-slate-50"
        title={t('partyLocations.title')}>
        <MapPin className="h-3.5 w-3.5 text-rose-600" /><span>{count}</span>
      </button>
      {open && pos && createPortal(
        <div style={{ position: 'fixed', top: pos.top, left: pos.left, maxHeight: '70vh', overflowY: 'auto' }} className="z-[1300] w-72 max-w-[85vw] rounded-xl border border-slate-200 bg-white p-2 text-start shadow-xl" data-testid="party-locations-panel">
          {err && <div className="mb-1 rounded bg-rose-50 px-2 py-1 text-[11px] text-rose-700">{err}</div>}
          {items === null ? <div className="p-2 text-xs text-slate-400">{t('partyLocations.loading')}</div> : items.length === 0 ? (
            <div className="p-2 text-xs text-slate-400">{t('partyLocations.empty')}</div>
          ) : (
            <ul className="space-y-1">
              {items.map((l) => (
                <li key={l.id} className="rounded-lg border border-slate-100 p-1.5">
                  <div className="flex items-center gap-1 text-xs font-bold text-slate-800">
                    {l.is_primary && <Star className="h-3 w-3 fill-amber-400 text-amber-500" aria-label={t('partyLocations.primary')} />}
                    <span className="truncate">{l.name}</span>
                  </div>
                  <div className="mt-1 flex flex-wrap gap-1">
                    <a href={l.maps_url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-0.5 rounded bg-indigo-50 px-1.5 py-0.5 text-[11px] text-indigo-700"><ExternalLink className="h-3 w-3" />{t('partyLocations.open')}</a>
                    <button type="button" onClick={() => void copy(l)} className="inline-flex items-center gap-0.5 rounded bg-slate-100 px-1.5 py-0.5 text-[11px] text-slate-700">{copied === l.id ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}{copied === l.id ? t('partyLocations.copied') : t('partyLocations.copy')}</button>
                    <button type="button" onClick={() => void share(l)} className="inline-flex items-center gap-0.5 rounded bg-emerald-50 px-1.5 py-0.5 text-[11px] text-emerald-700"><Share2 className="h-3 w-3" />{t('partyLocations.share')}</button>
                    {canEdit && (
                      <>
                        <button type="button" onClick={() => setEditing({ id: l.id, name: l.name, url: l.maps_url })} className="inline-flex items-center gap-0.5 rounded bg-amber-50 px-1.5 py-0.5 text-[11px] text-amber-800"><Pencil className="h-3 w-3" />{t('partyLocations.edit')}</button>
                        {!l.is_primary && <button type="button" onClick={() => void run(() => updatePartyLocation(kind, partyId, l.id, { isPrimary: true }))} className="inline-flex items-center gap-0.5 rounded bg-amber-50 px-1.5 py-0.5 text-[11px] text-amber-800"><Star className="h-3 w-3" />{t('partyLocations.primaryBtn')}</button>}
                        <button type="button" onClick={() => { if (window.confirm(t('partyLocations.confirm', { name: l.name }))) void run(() => updatePartyLocation(kind, partyId, l.id, { isActive: false })); }} className="inline-flex items-center gap-0.5 rounded bg-rose-50 px-1.5 py-0.5 text-[11px] text-rose-700"><Trash2 className="h-3 w-3" />{t('partyLocations.cancel')}</button>
                      </>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
          {canEdit && (editing ? (
            <div className="mt-2 space-y-1 rounded-lg bg-slate-50 p-2">
              <input value={editing.name} onChange={(e) => setEditing({ ...editing, name: e.target.value })} placeholder={t('partyLocations.namePlaceholder')} className="w-full rounded border border-slate-300 px-2 py-1 text-xs" />
              <input value={editing.url} onChange={(e) => setEditing({ ...editing, url: e.target.value })} placeholder={t('partyLocations.urlPlaceholder')} dir="ltr" className="w-full rounded border border-slate-300 px-2 py-1 text-xs" />
              <div className="flex gap-1">
                <button type="button" className="rounded bg-indigo-600 px-2 py-1 text-xs font-bold text-white"
                  onClick={() => void run(() => editing.id ? updatePartyLocation(kind, partyId, editing.id, { name: editing.name, mapsUrl: editing.url }) : addPartyLocation(kind, partyId, { name: editing.name, mapsUrl: editing.url }))}>{t('partyLocations.save')}</button>
                <button type="button" className="rounded bg-slate-200 px-2 py-1 text-xs" onClick={() => { setEditing(null); setErr(null); }}><X className="h-3 w-3" /></button>
              </div>
            </div>
          ) : (
            <button type="button" onClick={() => setEditing({ id: null, name: '', url: '' })} className="mt-2 inline-flex items-center gap-1 rounded bg-indigo-50 px-2 py-1 text-xs font-bold text-indigo-700"><Plus className="h-3 w-3" />{t('partyLocations.add')}</button>
          ))}
        </div>,
        document.body,
      )}
    </div>
  );
};
