import React, { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowDown, ArrowUp, Check, Pin, PinOff, RotateCcw, Search, Trash2, X } from 'lucide-react';
import { navText } from '../navigation/navText';
import { canAccessRoute } from '../../lib/permissionNav';
import { FILTER_PRESETS, SCREEN_CATALOG, iconOf, pathOnly, type CatalogEntry, type QuickItem } from '../../lib/quickAccessCatalog';
import type { AuthUser } from '../../lib/api/authApi';
import { ConfirmDialog } from '../common/ClotexModal';

/** مفتاح الترتيب والعرض: المثبّتة أولاً ثم بحسب الترتيب اليدوي. */
export const labelOf = (t: (k: string) => string, i: Pick<QuickItem, 'label' | 'labelKey'>, lang: string): string => (i.label?.trim() ? navText(i.label, lang) : i.labelKey ? t(i.labelKey) : '—');

/**
 * تخصيص الوصول السريع: بحث في كل الشاشات والاختصارات المرتبطة بالفلاتر، ثم ترتيب/تثبيت/تجميع/إعادة تسمية/حذف.
 * يعرض فقط الشاشات المسموحة للمستخدم؛ الحفظ في حسابه على الخادم.
 */
export const QuickAccessCustomizeModal: React.FC<{
  user: AuthUser | null;
  initial: QuickItem[];
  onClose: () => void;
  onSave: (items: QuickItem[]) => Promise<void>;
  onReset: () => Promise<void>;
}> = ({ user, initial, onClose, onSave, onReset }) => {
  const { t, i18n } = useTranslation(['dashboard', 'common', 'nav']);
  const lang = i18n.language;
  const tt = (k: string) => t(k) as string;
  // «اختصاراتي» تعرض ما يملك المستخدم صلاحيته فقط (الافتراضي القديم قد يحوي شاشات ممنوعة عنه، وتُسقط عند الحفظ).
  const [list, setList] = useState<QuickItem[]>(() => initial.filter((i) => canAccessRoute(user, pathOnly(i.path))));
  const [tab, setTab] = useState<'catalog' | 'mine'>('catalog');
  const [confirmReset, setConfirmReset] = useState(false);
  const [q, setQ] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const catalog = useMemo(() => {
    const all: CatalogEntry[] = [...FILTER_PRESETS, ...SCREEN_CATALOG].filter((c) => canAccessRoute(user, pathOnly(c.path)));
    const needle = q.trim().toLowerCase();
    return all.filter((c) => !needle || `${navText(c.label ?? '', lang)} ${c.labelKey ? tt(c.labelKey) : ''} ${tt(c.section.startsWith('nav:') ? c.section : c.section)} ${c.path}`.toLowerCase().includes(needle));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q, user, t, lang]);
  const sections = useMemo(() => {
    const m = new Map<string, CatalogEntry[]>();
    for (const c of catalog) m.set(c.section, [...(m.get(c.section) ?? []), c]);
    return [...m.entries()];
  }, [catalog]);
  const has = (path: string) => list.some((i) => i.path === path);
  const toggle = (c: CatalogEntry) => setList((p) => (has(c.path) ? p.filter((i) => i.path !== c.path) : [...p, { labelKey: c.labelKey ?? null, label: c.label ?? null, path: c.path, icon: c.icon, pinned: false }]));
  const move = (i: number, d: -1 | 1) => setList((p) => { const j = i + d; if (j < 0 || j >= p.length) return p; const n = [...p]; [n[i], n[j]] = [n[j], n[i]]; return n; });
  const patch = (i: number, v: Partial<QuickItem>) => setList((p) => p.map((x, k) => (k === i ? { ...x, ...v } : x)));
  const run = async (fn: () => Promise<void>) => { setBusy(true); setErr(''); try { await fn(); onClose(); } catch (e) { setErr(e instanceof Error ? e.message : t('qa.saveFailed')); } finally { setBusy(false); } };
  const sectionTitle = (s: string) => (s === 'filters' ? t('nav:shell.quickFilters') : tt(s));

  return (
    <div className="fixed inset-0 z-[1200] flex items-end justify-center bg-slate-950/50 backdrop-blur-sm sm:items-center sm:p-4" data-testid="qa-modal">
      <div className="flex h-[94dvh] w-full max-w-5xl flex-col overflow-hidden rounded-t-3xl bg-white shadow-2xl sm:h-auto sm:max-h-[92vh] sm:rounded-2xl">
        <div className="flex items-center justify-between border-b border-slate-100 px-4 py-3" style={{ background: 'linear-gradient(120deg, #1d0e45 0%, #2e1856 60%, #5b34a3 100%)' }}>
          <h3 className="text-base font-black text-white sm:text-lg">{t('customizeTitle')}</h3>
          <button type="button" onClick={onClose} aria-label={t('qa.close')} className="rounded-lg p-1.5 text-white/70 hover:bg-white/10 hover:text-white"><X className="h-6 w-6" /></button>
        </div>
        <div className="grid grid-cols-2 gap-1 border-b border-slate-100 bg-slate-50 p-1.5 md:hidden" role="tablist">
          <button type="button" role="tab" aria-selected={tab === 'catalog'} data-testid="qa-tab-catalog" onClick={() => setTab('catalog')} className={`rounded-lg py-2.5 text-sm font-black ${tab === 'catalog' ? 'bg-white text-indigo-700 shadow-sm' : 'text-slate-500'}`}>{t('qa.add')}</button>
          <button type="button" role="tab" aria-selected={tab === 'mine'} data-testid="qa-tab-mine" onClick={() => setTab('mine')} className={`rounded-lg py-2.5 text-sm font-black ${tab === 'mine' ? 'bg-white text-indigo-700 shadow-sm' : 'text-slate-500'}`}>{t('qa.mine')} ({list.length})</button>
        </div>
        <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 overflow-y-auto overflow-x-hidden p-3 md:grid-cols-2">
          <section className={`${tab === 'catalog' ? 'flex' : 'hidden'} min-h-0 min-w-0 flex-col rounded-xl border border-slate-200 md:flex`}>
            <div className="border-b p-2">
              <div className="relative">
                <Search className="pointer-events-none absolute end-3 top-2.5 h-4 w-4 text-slate-400" />
                <input data-testid="qa-search" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('nav:shell.searchPlaceholder')} className="w-full rounded-lg border border-slate-300 py-2 pe-9 ps-3 text-sm" />
              </div>
            </div>
            <div className="max-h-[60dvh] space-y-2 overflow-y-auto p-2 md:max-h-[60vh]">
              {sections.length === 0 && <p className="p-3 text-center text-sm text-slate-500">{t('nav:shell.searchEmpty')}</p>}
              {sections.map(([sec, entries]) => (
                <div key={sec}>
                  <p className="mb-1 text-xs font-black text-slate-500">{sectionTitle(sec)}</p>
                  <div className="grid gap-1.5 sm:grid-cols-2">
                    {entries.map((c) => {
                      const on = has(c.path); const Icon = iconOf(c.icon);
                      return (
                        <button key={c.path} type="button" data-testid="qa-catalog-item" onClick={() => toggle(c)}
                          className={`flex items-center justify-between gap-2 rounded-lg border p-3 text-start text-sm transition sm:p-2 ${on ? 'border-indigo-300 bg-indigo-50 text-indigo-800' : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'}`}>
                          <span className="flex min-w-0 items-center gap-2 font-bold"><Icon className="h-4 w-4 shrink-0" /><span className="truncate">{labelOf(tt, c, lang)}</span></span>
                          {on && <Check className="h-4 w-4 shrink-0 text-indigo-600" />}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          </section>
          <section className={`${tab === 'mine' ? 'flex' : 'hidden'} min-h-0 min-w-0 flex-col rounded-xl border border-slate-200 md:flex`}>
            <div className="hidden border-b p-2 text-sm font-black text-slate-700 md:block">{t('qa.mine')} ({list.length})</div>
            <div className="max-h-[60dvh] space-y-1.5 overflow-y-auto p-2 md:max-h-[60vh]" data-testid="qa-mine">
              {list.length === 0 && <p className="p-3 text-center text-sm text-slate-500">{t('qa.empty')}</p>}
              {list.map((it, i) => {
                const Icon = iconOf(it.icon);
                return (
                  <div key={`${it.path}-${i}`} className="rounded-lg border border-slate-200 bg-white p-2" data-testid="qa-mine-item">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Icon className="h-4 w-4 shrink-0 text-indigo-600" />
                      {it.label !== undefined && it.label !== null || !it.labelKey
                        ? <input value={navText(it.label ?? '', lang)} onChange={(e) => patch(i, { label: e.target.value })} className="min-w-[8rem] flex-1 rounded border border-slate-200 px-2 py-1 text-sm font-bold" aria-label={t('qa.name')} />
                        : <span className="min-w-0 flex-1 truncate text-sm font-bold">{tt(it.labelKey!)}</span>}
                      <button type="button" aria-label={t('qa.up')} disabled={i === 0} onClick={() => move(i, -1)} className="rounded border p-1.5 disabled:opacity-30 sm:p-1"><ArrowUp className="h-4 w-4" /></button>
                      <button type="button" aria-label={t('qa.down')} disabled={i === list.length - 1} onClick={() => move(i, 1)} className="rounded border p-1.5 disabled:opacity-30 sm:p-1"><ArrowDown className="h-4 w-4" /></button>
                      <button type="button" aria-label={t(it.pinned ? 'nav:shell.unpin' : 'nav:shell.pin')} data-testid="qa-pin" onClick={() => patch(i, { pinned: !it.pinned })} className={`rounded border p-1.5 sm:p-1 ${it.pinned ? 'border-amber-300 bg-amber-50 text-amber-700' : ''}`}>{it.pinned ? <Pin className="h-4 w-4" /> : <PinOff className="h-4 w-4" />}</button>
                      <button type="button" aria-label={t('qa.remove')} onClick={() => setList((p) => p.filter((_, k) => k !== i))} className="rounded border p-1.5 text-rose-600 sm:p-1"><Trash2 className="h-4 w-4" /></button>
                    </div>
                    <div className="mt-1 flex items-center gap-1.5 text-xs text-slate-500">
                      <input value={it.group ?? ''} onChange={(e) => patch(i, { group: e.target.value })} maxLength={60} placeholder={t('qa.group')} data-testid="qa-group" className="w-32 shrink-0 rounded border border-slate-200 px-2 py-1" />
                      <span dir="ltr" className="truncate">{it.path}</span>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        </div>
        {err && <p className="mx-3 mb-1 rounded bg-rose-50 p-2 text-sm font-bold text-rose-700">{err}</p>}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 bg-slate-50 p-3">
          <button type="button" disabled={busy} data-testid="qa-reset" onClick={() => setConfirmReset(true)}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm font-bold text-slate-700 hover:bg-slate-50"><RotateCcw className="h-4 w-4" />{t('nav:shell.reset')}</button>
          <div className="flex gap-2">
            <button type="button" onClick={onClose} className="rounded-xl px-4 py-2 text-sm font-bold text-slate-600 hover:bg-white">{t('cancel', { ns: 'common' })}</button>
            <button type="button" disabled={busy} data-testid="qa-save" onClick={() => void run(() => onSave(list.map((x) => ({ ...x, group: x.group?.trim() || null, label: x.label?.trim() || x.label || null }))))} className="rounded-xl bg-indigo-600 px-5 py-2 text-sm font-black text-white hover:bg-indigo-700 disabled:opacity-60">{t('save', { ns: 'common' })}</button>
          </div>
        </div>
      </div>
      {confirmReset && (
        <ConfirmDialog title={t('qa.resetTitle')} message={t('qa.resetMessage')} confirmLabel={t('qa.resetConfirm')} danger busy={busy}
          onCancel={() => setConfirmReset(false)} onConfirm={() => { setConfirmReset(false); void run(onReset); }} />
      )}
    </div>
  );
};
