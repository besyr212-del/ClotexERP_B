import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowDown, ArrowUp, Eye, EyeOff, RotateCcw, X } from 'lucide-react';
import { WIDGET_BY_ID, type WidgetPref } from '../../lib/dashboardWidgets';
import { ConfirmDialog } from '../common/ClotexModal';

const KIND_LABEL: Record<string, string> = { card: 'بطاقة', op: 'مؤشر تشغيلي', panel: 'صندوق' };

/** تخصيص اللوحة: إظهار/إخفاء وترتيب المؤشرات المسموحة للمستخدم فقط (الباقي لا يظهر هنا ولا تصله بياناته). */
export const DashboardCustomizeModal: React.FC<{
  initial: WidgetPref[];
  allowed: (id: string) => boolean;
  onClose: () => void;
  onSave: (w: WidgetPref[]) => Promise<void>;
  onReset: () => Promise<void>;
}> = ({ initial, allowed, onClose, onSave, onReset }) => {
  const { t } = useTranslation(['dashboard', 'common']);
  const [list, setList] = useState<WidgetPref[]>(initial);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [confirmReset, setConfirmReset] = useState(false);
  const shown = list.map((w, i) => ({ w, i })).filter(({ w }) => allowed(w.id));
  const move = (i: number, d: -1 | 1) => setList((p) => {
    // التحريك بين المسموح فقط: نبدّل مع أقرب مسموح في الاتجاه
    let j = i + d; while (j >= 0 && j < p.length && !allowed(p[j].id)) j += d;
    if (j < 0 || j >= p.length) return p;
    const n = [...p]; [n[i], n[j]] = [n[j], n[i]]; return n;
  });
  const run = async (fn: () => Promise<void>) => { setBusy(true); setErr(''); try { await fn(); onClose(); } catch (e) { setErr(e instanceof Error ? e.message : 'تعذّر الحفظ'); } finally { setBusy(false); } };
  return (
    <div className="fixed inset-0 z-[1200] flex items-end justify-center bg-slate-950/50 backdrop-blur-sm sm:items-center sm:p-4" dir="rtl" data-testid="dash-modal">
      <div className="flex max-h-[92dvh] w-full max-w-xl flex-col overflow-hidden rounded-t-3xl bg-white shadow-2xl sm:rounded-2xl">
        <div className="flex items-center justify-between border-b border-slate-100 px-4 py-3" style={{ background: 'linear-gradient(120deg, #1d0e45 0%, #2e1856 60%, #5b34a3 100%)' }}>
          <h3 className="text-base font-black text-white sm:text-lg">تخصيص لوحة التحكم</h3>
          <button type="button" onClick={onClose} aria-label="إغلاق" className="rounded-lg p-1.5 text-white/70 hover:bg-white/10 hover:text-white"><X className="h-6 w-6" /></button>
        </div>
        <div className="space-y-1.5 overflow-y-auto p-3" data-testid="dash-widget-list">
          {shown.map(({ w, i }, k) => {
            const def = WIDGET_BY_ID.get(w.id)!; const Icon = def.icon;
            return (
              <div key={w.id} className={`flex items-center gap-2 rounded-lg border p-2.5 sm:p-2 ${w.visible ? 'border-slate-200 bg-white' : 'border-slate-100 bg-slate-50 opacity-60'}`} data-testid="dash-widget-row">
                <Icon className="h-4 w-4 shrink-0 text-indigo-600" />
                <span className="min-w-0 flex-1 truncate text-sm font-bold">{t(def.labelKey)}</span>
                <span className="hidden text-[10px] text-slate-500 sm:inline">{KIND_LABEL[def.kind]}</span>
                <button type="button" aria-label="للأعلى" disabled={k === 0} onClick={() => move(i, -1)} className="rounded border p-1.5 disabled:opacity-30 sm:p-1"><ArrowUp className="h-4 w-4" /></button>
                <button type="button" aria-label="للأسفل" disabled={k === shown.length - 1} onClick={() => move(i, 1)} className="rounded border p-1.5 disabled:opacity-30 sm:p-1"><ArrowDown className="h-4 w-4" /></button>
                <button type="button" aria-label={w.visible ? 'إخفاء' : 'إظهار'} data-testid="dash-toggle" onClick={() => setList((p) => p.map((x, j) => (j === i ? { ...x, visible: !x.visible } : x)))}
                  className={`rounded border p-1.5 sm:p-1 ${w.visible ? 'border-emerald-300 bg-emerald-50 text-emerald-700' : 'text-slate-500'}`}>{w.visible ? <Eye className="h-4 w-4" /> : <EyeOff className="h-4 w-4" />}</button>
              </div>
            );
          })}
          {shown.length === 0 && <p className="p-3 text-center text-sm text-slate-500">لا مؤشرات متاحة لحسابك.</p>}
        </div>
        {err && <p className="mx-3 mb-1 rounded bg-rose-50 p-2 text-sm font-bold text-rose-700">{err}</p>}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 bg-slate-50 p-3">
          <button type="button" disabled={busy} data-testid="dash-reset" onClick={() => setConfirmReset(true)}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm font-bold text-slate-700 hover:bg-slate-50"><RotateCcw className="h-4 w-4" />استعادة الافتراضي</button>
          <div className="flex gap-2">
            <button type="button" onClick={onClose} className="rounded-xl px-4 py-2 text-sm font-bold text-slate-600 hover:bg-white">{t('cancel', { ns: 'common' })}</button>
            <button type="button" disabled={busy} data-testid="dash-save" onClick={() => void run(() => onSave(list))} className="rounded-xl bg-indigo-600 px-5 py-2 text-sm font-black text-white hover:bg-indigo-700 disabled:opacity-60">{t('save', { ns: 'common' })}</button>
          </div>
        </div>
      </div>
      {confirmReset && (
        <ConfirmDialog title="استعادة لوحة التحكم الافتراضية" message="سيعود ترتيب المؤشرات وإظهارها إلى الافتراضي المناسب لصلاحياتك. هل تريد المتابعة؟" confirmLabel="استعادة" danger busy={busy}
          onCancel={() => setConfirmReset(false)} onConfirm={() => { setConfirmReset(false); void run(onReset); }} />
      )}
    </div>
  );
};
