import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { X, CheckCircle2, RotateCcw } from 'lucide-react';
import { useToast } from '../NonBlockingToast';
import {
  approveStockReconcile, fetchReconcileActions, fetchReconcileRolls, fetchStockReconcile, resolveStockReconcile, undoStockReconcile,
  type ReconcileAction, type ReconcileActionLog, type ReconcileResolveResult, type ReconcileResult, type ReconcileRoll, type ReconcileRow, type ReconcileStatus, type ReviewState,
} from '../../lib/api/cartelaApi';

export const STATUS_META: Record<ReconcileStatus, { icon: string; label: string; cls: string }> = {
  MATCHED: { icon: '🟢', label: 'متطابق', cls: 'bg-emerald-100 text-emerald-800' },
  TREE_STOCK_NOT_IN_CARTELA: { icon: '🟡', label: 'بالشجرة والمخزون وغير مضاف للكارتيلة', cls: 'bg-yellow-100 text-yellow-800' },
  STOCK_NOT_IN_TREE: { icon: '🟠', label: 'بالمخزون وغير معرّف بالشجرة', cls: 'bg-orange-100 text-orange-800' },
  DIFFERS: { icon: '🔴', label: 'اختلاف كود/اسم بين المصادر', cls: 'bg-red-100 text-red-800' },
  TREE_NO_STOCK: { icon: '🔵', label: 'بالشجرة دون رصيد', cls: 'bg-sky-100 text-sky-800' },
  CARTELA_NOT_IN_TREE: { icon: '🟣', label: 'بالكارتيلة وغير مرتبط بالشجرة', cls: 'bg-purple-100 text-purple-800' },
};
export const REVIEW_META: Record<ReviewState, { label: string; cls: string }> = {
  NOT_REVIEWED: { label: 'لم تُراجع', cls: 'bg-slate-100 text-slate-600' },
  NEEDS_RECONCILE: { label: 'تحتاج مطابقة', cls: 'bg-amber-200 text-amber-900' },
  PARTIAL: { label: 'مراجعة جزئية', cls: 'bg-sky-100 text-sky-800' },
  APPROVED: { label: 'مطابقة ومعتمدة', cls: 'bg-emerald-100 text-emerald-800' },
  NEW_DIFFERENCES: { label: 'اختلافات جديدة بعد الاعتماد', cls: 'bg-red-200 text-red-900' },
};
const ACTION_LABEL: Record<ReconcileAction, string> = {
  ADOPT_TREE: 'اعتماد تصنيف الشجرة', ADOPT_STOCK: 'اعتماد تصنيف المخزون', ADD_SHADE: 'إضافة درجة لونية جديدة', MERGE_INTO: 'دمج في اللون الصحيح وتعطيل الخاطئ', CARTELA_ONLY: 'إضافة للكارتيلة فقط', DEFER: 'تأجيل المراجعة',
};
const num = (n: number) => Number(n).toLocaleString('en', { maximumFractionDigits: 3 });
const qtyText = (r: ReconcileRow) => r.qty.rolls ? `${r.qty.rolls} توب` : '—';
const newKey = () => (globalThis.crypto?.randomUUID?.() ?? `k-${Date.now()}-${Math.random().toString(36).slice(2)}`);

/** نافذة «مطابقة مع المخزون»: جدول مقارنة الشجرة/المخزون/الكارتيلة + معالجة كل لون بقرار صريح (معاينة ثم تنفيذ، قابل للتراجع). */
export function CartelaStockReconcileModal({ cartelaId, onClose, onChanged }: { cartelaId: string; onClose: () => void; onChanged: () => void }) {
  const { showToast } = useToast();
  const [data, setData] = useState<ReconcileResult | null>(null);
  const [perm, setPerm] = useState({ move: false, edit: false, undo: false, merge: false });
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [filter, setFilter] = useState<'ALL' | ReconcileStatus>('ALL');
  const [open, setOpen] = useState<string | null>(null);
  const [rolls, setRolls] = useState<ReconcileRoll[] | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [action, setAction] = useState<ReconcileAction | null>(null);
  const [target, setTarget] = useState<string>('');
  const [reason, setReason] = useState('');
  const [note, setNote] = useState('');
  const [preview, setPreview] = useState<ReconcileResolveResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [history, setHistory] = useState<ReconcileActionLog[]>([]);

  const load = useCallback(async () => {
    setErr('');
    try {
      const r = await fetchStockReconcile(cartelaId);
      setData(r.data); setPerm(r.permissions);
      setHistory(await fetchReconcileActions(cartelaId).catch(() => []));
    } catch (e) { setErr(e instanceof Error ? e.message : 'تعذّر جلب المطابقة'); } finally { setLoading(false); }
  }, [cartelaId]);
  useEffect(() => { void load(); }, [load]);

  const row = useMemo(() => data?.rows.find((r) => r.key === open) ?? null, [data, open]);
  const rows = useMemo(() => (data?.rows ?? []).filter((r) => filter === 'ALL' || r.status === filter), [data, filter]);
  const targetOptions = useMemo(() => (data?.rows ?? []).filter((r) => r.treeCodeCategoryId).sort((a, b) => Number(b.colorName === row?.colorName) - Number(a.colorName === row?.colorName)), [data, row]);

  const openRow = async (r: ReconcileRow) => {
    setOpen(r.key); setAction(null); setPreview(null); setPicked(new Set()); setReason(''); setNote(''); setRolls(null);
    setTarget(r.suggestedTargetCodeCategoryId ?? data?.rows.find((x) => x.treeCodeCategoryId && x.colorName === r.colorName && x.key !== r.key)?.treeCodeCategoryId ?? '');
    if (r.stockColorIds.length) { try { setRolls(await fetchReconcileRolls(cartelaId, r.key)); } catch { setRolls([]); } }
  };
  const body = (previewFlag: boolean, key: string) => ({
    action: action!, rowKey: row!.key, targetCodeCategoryId: action === 'ADOPT_TREE' || action === 'MERGE_INTO' ? target || null : null,
    rollIds: picked.size ? [...picked] : undefined, reason: reason.trim(), note: note.trim() || null, requestKey: key, preview: previewFlag,
  });
  const [reqKey, setReqKey] = useState(newKey());
  const doPreview = async () => {
    if (!row || !action) return;
    setBusy(true); setPreview(null);
    try { setPreview(await resolveStockReconcile(cartelaId, body(true, reqKey))); }
    catch (e) { showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذّرت المعاينة' }); }
    finally { setBusy(false); }
  };
  const doApply = async () => {
    if (!row || !action) return;
    setBusy(true);
    try {
      await resolveStockReconcile(cartelaId, body(false, reqKey));
      showToast({ type: 'success', message: 'تم تنفيذ القرار وتسجيله (قابل للتراجع من سجل الإجراءات)' });
      setAction(null); setPreview(null); setOpen(null); setReqKey(newKey()); onChanged(); await load();
    } catch (e) { showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذّر التنفيذ' }); }
    finally { setBusy(false); }
  };
  const undo = async (id: string) => {
    if (!window.confirm('التراجع عن هذا الإجراء؟')) return;
    try { await undoStockReconcile(cartelaId, id); showToast({ type: 'success', message: 'تم التراجع' }); onChanged(); await load(); }
    catch (e) { showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذّر التراجع' }); }
  };
  const approve = async () => {
    setBusy(true);
    try { setData(await approveStockReconcile(cartelaId)); showToast({ type: 'success', message: 'اعتُمدت مطابقة الكارتيلة' }); onChanged(); await load(); }
    catch (e) { showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذّر الاعتماد' }); }
    finally { setBusy(false); }
  };
  const allowedForUser = (a: ReconcileAction) => a === 'ADOPT_TREE' ? perm.move : a === 'ADOPT_STOCK' ? perm.edit : a === 'ADD_SHADE' ? perm.move && perm.edit : a === 'MERGE_INTO' ? perm.move && perm.merge : true;
  const needsReason = reason.trim().length >= 3;

  return (
    <div className="fixed inset-0 z-[1200] flex items-stretch justify-center bg-black/50 p-0 md:items-center md:p-4" role="dialog" aria-modal="true" data-testid="stock-reconcile-modal">
      <div className="flex h-full w-full max-w-6xl flex-col bg-white md:h-auto md:max-h-[94vh] md:rounded-xl" dir="rtl">
        <div className="flex items-center justify-between gap-2 border-b border-slate-200 p-3">
          <div>
            <h3 className="text-base font-bold text-slate-900">مطابقة مع المخزون — كارتيلة {data?.serialNo ?? ''}</h3>
            <p className="text-xs text-slate-500">{data ? `${data.material} / ${data.dsan}` : ''}{data && !data.treeMatched ? ' — لا تطابق مؤكد بشجرة التصنيفات' : ''}</p>
          </div>
          <div className="flex items-center gap-2">
            {data && <span className={`rounded-full px-2.5 py-1 text-xs font-bold ${REVIEW_META[data.review.state].cls}`} data-testid="reconcile-state">{REVIEW_META[data.review.state].label}{data.remaining ? ` · ${data.remaining} متبقٍ` : ''}</span>}
            <button type="button" onClick={onClose} aria-label="إغلاق" className="rounded-lg p-1.5 hover:bg-slate-100"><X className="h-5 w-5" /></button>
          </div>
        </div>
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
          {loading && <p className="text-sm text-slate-500">جارٍ التحميل…</p>}
          {err && <p className="rounded bg-red-50 p-2 text-sm text-red-700">{err}</p>}
          {data && (
            <>
              <div className="flex flex-wrap gap-1.5 text-xs" data-testid="reconcile-legend">
                <button type="button" onClick={() => setFilter('ALL')} className={`rounded-full px-2.5 py-1 font-bold ${filter === 'ALL' ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-700'}`}>الكل ({data.rows.length})</button>
                {(Object.keys(STATUS_META) as ReconcileStatus[]).map((s) => (
                  <button key={s} type="button" onClick={() => setFilter(filter === s ? 'ALL' : s)} className={`rounded-full px-2.5 py-1 font-bold ${STATUS_META[s].cls} ${filter === s ? 'ring-2 ring-slate-900' : ''}`}>{STATUS_META[s].icon} {STATUS_META[s].label} ({data.counts[s]})</button>
                ))}
              </div>
              <p className="text-xs text-slate-600">إجمالي المخزون المقارَن: {data.totals.rolls} توب — {num(data.totals.meters)} م — {num(data.totals.kg)} كغ (لا تتغير بأي معالجة)</p>
              <div className="hidden overflow-x-auto md:block">
                <table className="w-full text-sm" data-testid="reconcile-table">
                  <thead className="bg-slate-50 text-xs text-slate-600"><tr>
                    <th className="p-2 text-right">اللون</th><th className="p-2">الشجرة</th><th className="p-2">المخزون</th><th className="p-2">الكارتيلة</th>
                    <th className="p-2">الأتواب</th><th className="p-2">أمتار</th><th className="p-2">كغ</th><th className="p-2">متاح/محجوز</th><th className="p-2 text-right">الحالة</th><th className="p-2 text-right">الإجراء المقترح</th>
                  </tr></thead>
                  <tbody>
                    {rows.map((r) => (
                      <tr key={r.key} className={`cursor-pointer border-t hover:bg-slate-50 ${open === r.key ? 'bg-indigo-50' : ''}`} onClick={() => void openRow(r)} data-testid="reconcile-row">
                        <td className="p-2 font-bold">{r.colorName}</td>
                        <td className="p-2 text-center font-mono" dir="ltr">{r.treeCode ?? '—'}</td>
                        <td className="p-2 text-center font-mono" dir="ltr">{r.stockCode ?? '—'}</td>
                        <td className="p-2 text-center font-mono" dir="ltr">{r.cartelaCode ?? '—'}</td>
                        <td className="p-2 text-center">{qtyText(r)}</td>
                        <td className="p-2 text-center">{r.qty.meters ? num(r.qty.meters) : '—'}</td>
                        <td className="p-2 text-center">{r.qty.kg ? num(r.qty.kg) : '—'}</td>
                        <td className="p-2 text-center text-xs">{r.qty.rolls ? `${r.qty.availableRolls} / ${r.qty.reservedRolls}` : '—'}</td>
                        <td className="p-2"><span className={`rounded-full px-2 py-0.5 text-xs font-bold ${STATUS_META[r.status].cls}`}>{STATUS_META[r.status].icon} {STATUS_META[r.status].label}</span>{r.deferredNote !== null && <span className="mr-1 text-[11px] text-slate-500">⏸ {r.deferredNote || 'مؤجّل'}</span>}</td>
                        <td className="p-2 text-xs text-slate-600">{r.suggestedAction}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <ul className="space-y-2 md:hidden" data-testid="reconcile-cards">
                {rows.map((r) => (
                  <li key={r.key} className={`rounded-lg border p-2 text-sm ${open === r.key ? 'border-indigo-400 bg-indigo-50' : 'border-slate-200'}`} onClick={() => void openRow(r)}>
                    <div className="flex items-center justify-between"><b>{r.colorName}</b><span className={`rounded-full px-2 py-0.5 text-[11px] font-bold ${STATUS_META[r.status].cls}`}>{STATUS_META[r.status].icon} {STATUS_META[r.status].label}</span></div>
                    <div className="mt-1 grid grid-cols-3 gap-1 text-center text-xs"><span>شجرة <b dir="ltr">{r.treeCode ?? '—'}</b></span><span>مخزون <b dir="ltr">{r.stockCode ?? '—'}</b></span><span>كارتيلة <b dir="ltr">{r.cartelaCode ?? '—'}</b></span></div>
                    <div className="mt-1 text-xs text-slate-600">{qtyText(r)}{r.qty.meters ? ` · ${num(r.qty.meters)} م` : ''}{r.qty.kg ? ` · ${num(r.qty.kg)} كغ` : ''}{r.qty.rolls ? ` · متاح ${r.qty.availableRolls} / محجوز ${r.qty.reservedRolls}` : ''}</div>
                    <div className="mt-1 text-[11px] text-slate-500">{r.suggestedAction}</div>
                  </li>
                ))}
              </ul>

              {row && (
                <div className="space-y-2 rounded-lg border border-indigo-200 bg-indigo-50/40 p-3" data-testid="reconcile-detail">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <b>{row.colorName} — {STATUS_META[row.status].icon} {STATUS_META[row.status].label}</b>
                    <button type="button" className="text-xs text-slate-500" onClick={() => setOpen(null)}>إخفاء</button>
                  </div>
                  {row.blockedReason && <p className="rounded border border-amber-300 bg-amber-50 p-2 text-xs font-bold text-amber-900" data-testid="reconcile-blocked">⚠ {row.blockedReason}{row.suggestedTargetCodeCategoryId && row.stockColorIds.length > 0 ? ' — الحل: نقل أتواب هذا اللون إلى اللون الموجود بالكارتيلة (يُحدَّد تلقائياً أدناه).' : ''}</p>}
                  {row.related.length > 0 && <p className="text-xs text-slate-700">أكواد/أسماء مقابلة: {row.related.map((x) => `${x.source === 'TREE' ? 'الشجرة' : x.source === 'STOCK' ? 'المخزون' : 'الكارتيلة'}: ${x.name} ${x.code}`).join('، ')}</p>}
                  {rolls && rolls.length > 0 && (
                    <details open={rolls.length <= 12} className="rounded border border-slate-200 bg-white p-2 text-xs">
                      <summary className="cursor-pointer font-bold">أتواب اللون بالمخزون ({rolls.length}) — حدّد أتواباً بعينها لمعالجتها منفردة{picked.size ? ` (محدد ${picked.size})` : ''}</summary>
                      <div className="mt-1 max-h-48 overflow-y-auto">
                        {rolls.map((x) => (
                          <label key={x.id} className="flex items-center gap-2 py-0.5">
                            <input type="checkbox" checked={picked.has(x.id)} onChange={() => setPicked((p) => { const n = new Set(p); if (n.has(x.id)) n.delete(x.id); else n.add(x.id); return n; })} />
                            <span className="font-mono" dir="ltr">{x.barcode}</span><span>{num(x.qty)} {x.entry_basis === 'WEIGHT' ? 'كغ' : 'م'}</span><span className="text-slate-500">{x.status === 'RESERVED' ? 'محجوز' : 'متاح'}</span><span className="text-slate-400">{x.warehouse ?? ''}</span>
                          </label>
                        ))}
                      </div>
                    </details>
                  )}
                  <div className="flex flex-wrap gap-1.5">
                    {row.allowedActions.map((a) => (
                      <button key={a} type="button" disabled={!allowedForUser(a)} title={allowedForUser(a) ? '' : 'يتطلب صلاحية إدارة التصنيفات'} onClick={() => { setAction(a); setPreview(null); setReqKey(newKey()); }}
                        className={`rounded-lg px-3 py-1.5 text-xs font-bold disabled:opacity-40 ${action === a ? 'bg-indigo-600 text-white' : 'border border-indigo-300 bg-white text-indigo-800'}`} data-testid={`act-${a}`}>{a === 'ADOPT_TREE' && row.blockedReason ? 'نقل الأتواب إلى اللون الموجود بالكارتيلة' : ACTION_LABEL[a]}</button>
                    ))}
                    {row.allowedActions.length === 0 && <span className="text-xs text-slate-500">لا إجراء مطلوب لهذا اللون.</span>}
                  </div>
                  {action && (
                    <div className="space-y-2 rounded border border-slate-200 bg-white p-2 text-sm">
                      {(action === 'ADOPT_TREE' || action === 'MERGE_INTO') && (
                        <label className="flex flex-col text-xs font-bold">{action === 'MERGE_INTO' ? 'اللون الصحيح الذي يُدمج فيه (تنتقل إليه الأتواب ويبقى وحده بسطر واحد)' : 'لون الشجرة المعتمد (ترتبط به الأتواب)'}
                          <select value={target} onChange={(e) => { setTarget(e.target.value); setPreview(null); }} className="mt-1 rounded border border-slate-300 p-1 text-sm font-normal" data-testid="reconcile-target">
                            <option value="">— اختر —</option>
                            {targetOptions.map((r) => <option key={r.treeCodeCategoryId!} value={r.treeCodeCategoryId!}>{r.treeName} — {r.treeCode}</option>)}
                          </select>
                        </label>
                      )}
                      {action === 'DEFER' && <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="ملاحظة للعودة إليها لاحقاً" className="w-full rounded border border-slate-300 p-1.5 text-sm" data-testid="reconcile-note" />}
                      <input value={reason} onChange={(e) => { setReason(e.target.value); }} placeholder="سبب القرار (مطلوب — مثلاً: راجعنا البضاعة بالمستودع)" className="w-full rounded border border-slate-300 p-1.5 text-sm" data-testid="reconcile-reason" />
                      <div className="flex flex-wrap gap-2">
                        {action !== 'DEFER' && action !== 'CARTELA_ONLY' && <button type="button" disabled={busy || !needsReason || ((action === 'ADOPT_TREE' || action === 'MERGE_INTO') && !target)} onClick={() => void doPreview()} className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-bold disabled:opacity-40" data-testid="reconcile-preview">معاينة قبل التنفيذ</button>}
                        <button type="button" disabled={busy || !needsReason || ((action === 'ADOPT_TREE' || action === 'MERGE_INTO') && !target) || (action !== 'DEFER' && action !== 'CARTELA_ONLY' && !preview)} onClick={() => void doApply()} className="rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-bold text-white disabled:opacity-40" data-testid="reconcile-apply">{busy ? 'جارٍ…' : 'تنفيذ القرار'}</button>
                      </div>
                      {preview && (
                        <div className="rounded bg-slate-50 p-2 text-xs" data-testid="reconcile-preview-box">
                          <div className="font-bold">المعاينة (لم يُنفَّذ شيء بعد)</div>
                          {preview.summary.before && preview.summary.after && <div>قبل: {String((preview.summary.before as any).color?.name ?? (preview.summary.before as any).name ?? '')} {String((preview.summary.before as any).color?.code ?? (preview.summary.before as any).code ?? '')} ← بعد: {String((preview.summary.after as any).color?.name ?? (preview.summary.after as any).name ?? '')} {String((preview.summary.after as any).color?.code ?? (preview.summary.after as any).code ?? '')}</div>}
                          {preview.summary.rolls !== undefined && <div>الأتواب المتأثرة: {String((preview.summary as any).rolls)}</div>}
                          {(preview.summary.before as any)?.rolls !== undefined && <div>الأتواب: {String((preview.summary.before as any).rolls)} — {num(Number((preview.summary.before as any).meters))} م — {num(Number((preview.summary.before as any).kg))} كغ (الإجماليات بعد التنفيذ مطابقة)</div>}
                          {preview.summary.affectedCartelaColors !== undefined && <div>ألوان كارتيلات متأثرة: {String(preview.summary.affectedCartelaColors)} — ألوان رئيسية: {String(preview.summary.affectedMasterColors)}</div>}
                          {Array.isArray(preview.summary.barcodes) && <div className="text-slate-600" dir="ltr">{(preview.summary.barcodes as string[]).slice(0, 12).join(' · ')}{(preview.summary.barcodes as string[]).length > 12 ? ' …' : ''}</div>}
                          {(preview.summary as any).merge && <div className={(preview.summary as any).merge.willDeactivate ? 'mt-1 text-emerald-800' : 'mt-1 text-amber-800'}>{(preview.summary as any).merge.willDeactivate ? `بعد الدمج يُعطَّل التعريف الخاطئ (${(preview.summary as any).merge.nodes} عقدة بالشجرة، ${(preview.summary as any).merge.variants} تعريف خامة-لون) ويبقى اللون بسطر واحد.` : `لن يُعطَّل التعريف الخاطئ: ${((preview.summary as any).merge.blockers as string[]).join('؛ ') || 'دمج جزئي'}`}</div>}
                          {preview.warnings.map((w) => <div key={w} className="mt-1 text-amber-800">⚠ {w}</div>)}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-2">
                <div className="text-xs text-slate-600">{data.review.reviewedBy ? `آخر مراجعة: ${data.review.reviewedBy}${data.review.reviewedAt ? ' — ' + new Date(data.review.reviewedAt).toLocaleString('en-GB') : ''}` : 'لم تُراجع بعد'}{data.review.state === 'NEW_DIFFERENCES' && data.review.newKeys.length ? ` — ${data.review.newKeys.length} لون جديد بالمخزون بعد الاعتماد` : ''}</div>
                <button type="button" disabled={busy || data.remaining > 0 || !perm.edit} onClick={() => void approve()} className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-bold text-white disabled:opacity-40" title={data.remaining > 0 ? 'عالج الاختلافات المتبقية أولاً' : perm.edit ? '' : 'يتطلب صلاحية إدارة التصنيفات'} data-testid="reconcile-approve"><CheckCircle2 className="h-4 w-4" /> اعتماد المطابقة</button>
              </div>
              {history.length > 0 && (
                <details className="rounded border border-slate-200 p-2 text-xs">
                  <summary className="cursor-pointer font-bold">سجل الإجراءات ({history.length})</summary>
                  <ul className="mt-1 space-y-1">
                    {history.map((h) => (
                      <li key={h.id} className="flex flex-wrap items-center gap-2">
                        <span>{new Date(h.created_at).toLocaleString('en-GB')}</span><b>{ACTION_LABEL[h.action as ReconcileAction] ?? h.action}</b><span>{h.color_key}</span><span className="text-slate-500">{h.user_name ?? ''}</span><span className="text-slate-500">{h.reason ?? ''}</span>
                        <span className={h.status === 'UNDONE' || h.status === 'CLEARED' ? 'text-slate-400' : 'text-emerald-700'}>{h.status === 'UNDONE' ? 'مُتراجَع عنه' : h.status === 'CLEARED' ? 'أُلغي' : h.status === 'DEFERRED' ? 'مؤجّل' : 'نُفّذ'}</span>
                        {(h.status === 'APPLIED' || h.status === 'DEFERRED') && perm.undo && <button type="button" onClick={() => void undo(h.id)} className="inline-flex items-center gap-1 text-red-700"><RotateCcw className="h-3 w-3" />تراجع</button>}
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
