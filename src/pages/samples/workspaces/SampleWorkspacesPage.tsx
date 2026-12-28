import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useLiveRefresh, useLiveRefreshUnlessEditing } from '../../../lib/liveSync';
import { useNavigate, useParams } from 'react-router-dom';
import { Bell, X } from 'lucide-react';
import { tx } from '../../../lib/orders/orderI18n';
import { fmtDate } from '../../../lib/dateFormat';
import { useToast } from '../../../components/NonBlockingToast';
import { usePromptDialog } from '../../../components/common/PromptDialog';
import { usePermissions } from '../../../hooks/usePermissions';
import { STATUS_LABELS } from '../../../lib/api/samplesApi';
import { SampleLibrary, SampleReports } from './SampleLibraryReports';
import { TechOrderRequests } from './TechOrderRequests';
import {
  DECISION_LABELS, PRIORITY_AR, STAGE_AR, TASK_STATE_AR, approveStudyApi, completeTaskApi, getAccess, getInbox, getKpiRows, getOverview, getWhereabouts, type WhereaboutsRow, getQueue, listDecisionsApi, listStudiesApi, markNoticeRead,
  previewPricing, recordDecisionApi, repriceStudyApi, returnToTechApi, saveStudyApi, type Decision, type Kpi, type KpiRow, type Notice, type QueueRow, type QueueWs, type Study, type WorkspaceKey,
} from '../../../lib/api/sampleWorkApi';
import { todayYmd } from '../../../lib/businessDate';

const inputCls = 'w-full rounded-lg border border-slate-300 px-2 py-1.5 text-sm';
const msg = (e: unknown) => (e instanceof Error ? e.message : 'تعذر التنفيذ');
const num = (v: string) => (v.trim() === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const f2 = (n: number | null | undefined) => (n === null || n === undefined || !Number.isFinite(n) ? '—' : (Math.round(n * 100) / 100).toLocaleString('en-US', { maximumFractionDigits: 2 }));

const Modal: React.FC<{ title: string; onClose: () => void; wide?: boolean; children: React.ReactNode }> = ({ title, onClose, wide, children }) => (
  <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/40 p-2 sm:p-6" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
    <div className={`w-full ${wide ? 'max-w-4xl' : 'max-w-lg'} rounded-2xl bg-white p-4 shadow-xl`} role="dialog">
      <div className="mb-3 flex items-center justify-between"><h3 className="text-base font-bold">{title}</h3><button type="button" onClick={onClose} aria-label="close"><X size={18} /></button></div>
      {children}
    </div>
  </div>
);

/** نافذة صغيرة لسبب/ملاحظة قبل إجراء (إنهاء، إرجاع…). الزر يُعطَّل أثناء التنفيذ لمنع الضغط المزدوج. */
const NoteDialog: React.FC<{ title: string; label: string; required?: boolean; confirm: string; onClose: () => void; onSubmit: (note: string) => Promise<void> }> = ({ title, label, required, confirm, onClose, onSubmit }) => {
  const [note, setNote] = useState(''); const [busy, setBusy] = useState(false);
  return (
    <Modal title={title} onClose={onClose}>
      <label className="block text-sm">{label}<textarea data-testid="note-input" rows={3} className={inputCls} value={note} onChange={(e) => setNote(e.target.value)} /></label>
      <div className="mt-3 flex justify-end gap-2">
        <button type="button" className="rounded-lg border px-3 py-1.5" onClick={onClose}>{tx('إلغاء')}</button>
        <button type="button" data-testid="note-confirm" disabled={busy || (required && !note.trim())} className="rounded-lg bg-indigo-600 px-4 py-1.5 text-white disabled:opacity-50"
          onClick={async () => { if (busy) return; setBusy(true); try { await onSubmit(note); } finally { setBusy(false); } }}>{confirm}</button>
      </div>
    </Modal>
  );
};

const Badge: React.FC<{ children: React.ReactNode; tone?: 'red' | 'amber' | 'green' | 'slate' }> = ({ children, tone = 'slate' }) => (
  <span className={`rounded-full px-2 py-0.5 text-xs ${tone === 'red' ? 'bg-rose-100 text-rose-700' : tone === 'amber' ? 'bg-amber-100 text-amber-800' : tone === 'green' ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-100 text-slate-600'}`}>{children}</span>
);

/* ───────── التكلفة والتسعير ───────── */
const CostingDialog: React.FC<{ row: QueueRow; onClose: () => void; onDone: () => void }> = ({ row, onClose, onDone }) => {
  const { showToast } = useToast();
  const { ask, dialog } = usePromptDialog();
  const [studies, setStudies] = useState<Study[]>([]);
  const [cur, setCur] = useState<Study | null>(null);
  const [cost, setCost] = useState(''); const [costCur, setCostCur] = useState('USD'); const [sellCur, setSellCur] = useState('USD'); const [fx, setFx] = useState('');
  const [basis, setBasis] = useState<'RAW' | 'FINISHED'>('FINISHED'); const [method, setMethod] = useState<'MARKUP' | 'MARGIN' | 'MANUAL'>('MARKUP');
  const [markup, setMarkup] = useState(''); const [margin, setMargin] = useState(''); const [manual, setManual] = useState(''); const [notes, setNotes] = useState('');
  const [below, setBelow] = useState(false); const [busy, setBusy] = useState(false); const [ret, setRet] = useState(false); const [showHist, setShowHist] = useState(false);
  const fill = (s: Study | null) => {
    setCur(s);
    setCost(s?.costAmount ?? ''); setCostCur(s?.costCurrency ?? 'USD'); setSellCur(s?.sellCurrency ?? s?.costCurrency ?? 'USD'); setFx(s?.fxRate ?? ''); setBasis(s?.costBasis ?? 'FINISHED'); setMethod(s?.method ?? 'MARKUP');
    setMarkup(s?.markupPct ?? ''); setMargin(s?.marginPct ?? ''); setManual(s?.method === 'MANUAL' ? s.sellPrice ?? '' : ''); setNotes(s?.notes ?? ''); setBelow(false);
  };
  const load = useCallback(async () => {
    try { const l = await listStudiesApi(row.sampleId); setStudies(l); fill(l.find((x) => x.state === 'DRAFT') ?? l[0] ?? null); } catch (e) { showToast({ type: 'error', message: msg(e) }); }
  }, [row.sampleId, showToast]);
  useLiveRefreshUnlessEditing(['samples', 'orders', 'production'], () => void load());
  useEffect(() => { void load(); }, [load]);
  const approved = cur?.state === 'APPROVED';
  const prev = useMemo(() => previewPricing({ cost: num(cost), costCur, sellCur, fx: num(fx), method, markup: num(markup), margin: num(margin), manual: num(manual) }), [cost, costCur, sellCur, fx, method, markup, margin, manual]);
  const body = () => ({ costBasis: basis, costAmount: num(cost), costCurrency: costCur, sellCurrency: sellCur, fxRate: costCur.toUpperCase() !== sellCur.toUpperCase() ? num(fx) : null, method, markupPct: method === 'MARKUP' ? num(markup) : null, marginPct: method === 'MARGIN' ? num(margin) : null, sellPrice: method === 'MANUAL' ? num(manual) : null, notes: notes.trim() || null });
  const run = async (fn: () => Promise<unknown>, ok: string, close = false) => {
    if (busy) return; setBusy(true);
    try { await fn(); showToast({ type: 'success', message: ok }); if (close) { onDone(); onClose(); } else { await load(); } } catch (e) { showToast({ type: 'error', message: msg(e) }); } finally { setBusy(false); }
  };
  const noPrev = 'error' in prev;
  return (
    <Modal wide title={`${tx('التكلفة والتسعير')} — ${row.sampleNo} · ${row.materialName || ''}`} onClose={onClose}>
      <div className="space-y-3 text-sm" data-testid="costing-dialog">
        {dialog}
        <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500"><span>{row.customer ?? '—'}</span>{cur && <Badge tone={cur.state === 'APPROVED' ? 'green' : cur.state === 'RETURNED' ? 'red' : 'amber'}>{cur.state === 'APPROVED' ? tx('معتمدة') : cur.state === 'RETURNED' ? tx('مُرجعة') : tx('مسودة')} #{cur.studyNo}</Badge>}
          {cur?.repriceReason && <span>{tx('سبب إعادة التسعير')}: {cur.repriceReason}</span>}</div>
        {cur?.returnNote && <div className="rounded bg-rose-50 p-2 text-xs">{tx('سبب الإرجاع السابق')}: {cur.returnNote}</div>}
        <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
          <label>{tx('أساس التكلفة')}<select disabled={approved} className={inputCls} value={basis} onChange={(e) => setBasis(e.target.value as 'RAW' | 'FINISHED')}><option value="FINISHED">{tx('قماش نهائي')}</option><option value="RAW">{tx('قماش خام')}</option></select></label>
          <label>{tx('التكلفة / متر')}<input data-testid="cost-amount" disabled={approved} type="number" min="0" step="any" className={inputCls} value={cost} onChange={(e) => setCost(e.target.value)} /></label>
          <label>{tx('عملة التكلفة')}<input disabled={approved} className={inputCls} value={costCur} onChange={(e) => setCostCur(e.target.value.toUpperCase())} /></label>
          <label>{tx('عملة البيع')}<input disabled={approved} className={inputCls} value={sellCur} onChange={(e) => setSellCur(e.target.value.toUpperCase())} /></label>
          {costCur.trim().toUpperCase() !== sellCur.trim().toUpperCase() && <label className="col-span-2">{tx('سعر الصرف (وحدات عملة البيع لكل وحدة تكلفة)')}<input data-testid="fx-rate" disabled={approved} type="number" min="0" step="any" className={inputCls} value={fx} onChange={(e) => setFx(e.target.value)} /></label>}
        </div>
        <div className="rounded-lg border p-2">
          <div className="mb-2 flex flex-wrap gap-3 text-xs">{([['MARKUP', 'نسبة ربح على التكلفة (Markup)'], ['MARGIN', 'هامش من سعر البيع (Margin)'], ['MANUAL', 'سعر يدوي']] as const).map(([k, l]) => (
            <label key={k} className="flex items-center gap-1"><input type="radio" disabled={approved} checked={method === k} onChange={() => setMethod(k)} data-testid={`method-${k}`} />{tx(l)}</label>))}</div>
          <div className="grid grid-cols-3 gap-2">
            {method === 'MARKUP' && <label>{tx('نسبة الربح %')}<input data-testid="markup-pct" disabled={approved} type="number" step="any" className={inputCls} value={markup} onChange={(e) => setMarkup(e.target.value)} /></label>}
            {method === 'MARGIN' && <label>{tx('الهامش %')}<input data-testid="margin-pct" disabled={approved} type="number" step="any" className={inputCls} value={margin} onChange={(e) => setMargin(e.target.value)} /></label>}
            {method === 'MANUAL' && <label>{tx('سعر البيع / متر')}<input data-testid="manual-price" disabled={approved} type="number" min="0" step="any" className={inputCls} value={manual} onChange={(e) => setManual(e.target.value)} /></label>}
            <div className="col-span-2 grid grid-cols-4 gap-2 text-center text-xs" data-testid="price-preview">
              {noPrev ? <div className="col-span-4 rounded bg-slate-50 p-2 text-slate-500">{tx(prev.error)}</div> : (<>
                <div className="rounded bg-indigo-50 p-2"><div className="text-slate-500">{tx('سعر البيع')}</div><b data-testid="preview-sell"><bdi dir="ltr">{f2(prev.sell)} {sellCur}</bdi></b></div>
                <div className="rounded bg-slate-50 p-2"><div className="text-slate-500">{tx('الربح')}</div><b><bdi dir="ltr">{f2(prev.profit)}</bdi></b></div>
                <div className="rounded bg-slate-50 p-2"><div className="text-slate-500">Markup</div><b><bdi dir="ltr">{f2(prev.markup)}%</bdi></b></div>
                <div className="rounded bg-slate-50 p-2"><div className="text-slate-500">Margin</div><b><bdi dir="ltr">{f2(prev.margin)}%</bdi></b></div>
              </>)}
            </div>
          </div>
          {!noPrev && prev.belowCost && <div className="mt-2 rounded bg-amber-50 p-2 text-xs text-amber-800" data-testid="below-cost-warning">{tx('تنبيه: سعر البيع أقل من التكلفة.')}
            {!approved && <label className="ms-2"><input type="checkbox" checked={below} onChange={(e) => setBelow(e.target.checked)} data-testid="below-cost-confirm" /> {tx('أؤكد الاعتماد رغم ذلك')}</label>}</div>}
        </div>
        <label className="block">{tx('ملاحظات')}<input disabled={approved} className={inputCls} value={notes} onChange={(e) => setNotes(e.target.value)} /></label>
        <div className="flex flex-wrap justify-between gap-2">
          <div className="flex gap-2">
            {!approved && <button type="button" data-testid="study-save" disabled={busy} className="rounded-lg border px-3 py-1.5" onClick={() => void run(async () => { await saveStudyApi(row.sampleId, body(), cur?.id); }, tx('حُفظت المسودة'))}>{tx('حفظ مسودة')}</button>}
            {!approved && <button type="button" data-testid="study-return" disabled={busy} className="rounded-lg border border-rose-300 px-3 py-1.5 text-rose-700" onClick={() => setRet(true)}>{tx('إرجاع للمكتب الفني')}</button>}
            {approved && <button type="button" data-testid="study-reprice" disabled={busy} className="rounded-lg border px-3 py-1.5" onClick={async () => { const r = await ask(tx('سبب إعادة التسعير')); if (r?.trim()) void run(() => repriceStudyApi(row.sampleId, cur!.id, r.trim()), tx('بدأت دراسة تسعير جديدة')); }}>{tx('إعادة تسعير')}</button>}
            {studies.length > 1 && <button type="button" className="text-xs text-indigo-700" onClick={() => setShowHist((x) => !x)}>{tx('السجل والمقارنة')} ({studies.length})</button>}
          </div>
          {!approved && <button type="button" data-testid="study-approve" disabled={busy || noPrev || (!noPrev && prev.belowCost && !below)} className="rounded-lg bg-emerald-600 px-4 py-1.5 font-medium text-white disabled:opacity-50"
            onClick={() => void run(async () => { await approveStudyApi(row.sampleId, cur?.id ?? (await saveStudyApi(row.sampleId, body())).id, { ...body(), belowCostConfirmed: below }); }, tx('اعتُمدت التكلفة والسعر وأُرسلت للمبيعات'), true)}>{tx('اعتماد التكلفة وسعر البيع وإرسالهما')}</button>}
        </div>
        {showHist && <table className="w-full text-xs" data-testid="study-history"><thead><tr className="text-slate-500"><th className="text-start">#</th><th className="text-start">{tx('الحالة')}</th><th className="text-start">{tx('التكلفة')}</th><th className="text-start">{tx('سعر البيع')}</th><th className="text-start">{tx('الهامش')}</th><th className="text-start">{tx('التاريخ')}</th></tr></thead>
          <tbody>{studies.map((s) => <tr key={s.id} className="border-t"><td>{s.studyNo}</td><td>{s.state === 'APPROVED' ? tx('معتمدة') : s.state === 'RETURNED' ? tx('مُرجعة') : tx('مسودة')}</td><td>{s.costAmount ?? '—'} {s.costCurrency}</td><td>{s.sellPrice ?? '—'} {s.sellCurrency}</td><td>{s.effectiveMarginPct != null ? `${f2(Number(s.effectiveMarginPct))}%` : '—'}</td><td>{fmtDate(s.approvedAt ?? s.createdAt)}</td></tr>)}</tbody></table>}
      </div>
      {ret && <NoteDialog title={tx('إرجاع للمكتب الفني')} label={tx('سبب الإرجاع (إلزامي)')} required confirm={tx('إرجاع')} onClose={() => setRet(false)}
        onSubmit={async (n) => { try { await returnToTechApi(row.sampleId, n.trim(), 'COSTING'); showToast({ type: 'success', message: tx('أُرجعت العينة للمكتب الفني') }); onDone(); onClose(); } catch (e) { showToast({ type: 'error', message: msg(e) }); } }} />}
    </Modal>
  );
};

/* ───────── قرار العميل ───────── */
const DecisionDialog: React.FC<{ row: QueueRow; onClose: () => void; onDone: () => void }> = ({ row, onClose, onDone }) => {
  const { showToast } = useToast();
  const [list, setList] = useState<Decision[]>([]); const [d, setD] = useState('SENT'); const [note, setNote] = useState(''); const [next, setNext] = useState(''); const [busy, setBusy] = useState(false);
  const load = useCallback(() => { void listDecisionsApi(row.sampleId).then(setList).catch(() => undefined); }, [row.sampleId]);
  useEffect(load, [load]);
  return (
    <Modal wide title={`${tx('قرار العميل')} — ${row.sampleNo}`} onClose={onClose}>
      <div className="space-y-3 text-sm" data-testid="decision-dialog">
        <div className="grid grid-cols-3 gap-2">
          <label>{tx('القرار')}<select data-testid="decision-kind" className={inputCls} value={d} onChange={(e) => setD(e.target.value)}>{Object.entries(DECISION_LABELS).map(([k, l]) => <option key={k} value={k}>{tx(l)}</option>)}</select></label>
          <label>{tx('المتابعة القادمة')}<input type="date" className={inputCls} value={next} onChange={(e) => setNext(e.target.value)} /></label>
          <label>{tx('ملاحظات')}<input className={inputCls} value={note} onChange={(e) => setNote(e.target.value)} /></label>
        </div>
        <div className="text-xs text-slate-500">{tx('عدم الرد لا يعني الرفض، وتسجيل القرار لا ينشئ طلبية تلقائياً.')}</div>
        <div className="flex justify-end"><button type="button" data-testid="decision-save" disabled={busy} className="rounded-lg bg-indigo-600 px-4 py-1.5 text-white disabled:opacity-50"
          onClick={async () => { if (busy) return; setBusy(true); try { const r = await recordDecisionApi(row.sampleId, { decision: d, note: note.trim() || null, nextFollowUp: next || null }); showToast({ type: 'success', message: r.duplicate ? tx('القرار مسجل سابقاً') : tx('سُجّل القرار') }); setNote(''); load(); onDone(); } catch (e) { showToast({ type: 'error', message: msg(e) }); } finally { setBusy(false); } }}>{tx('تسجيل القرار')}</button></div>
        <table className="w-full text-xs"><thead><tr className="text-slate-500"><th className="text-start">{tx('القرار')}</th><th className="text-start">{tx('ملاحظة')}</th><th className="text-start">{tx('المتابعة')}</th><th className="text-start">{tx('بواسطة')}</th><th className="text-start">{tx('التاريخ')}</th></tr></thead>
          <tbody>{list.map((x) => <tr key={x.id} className="border-t"><td>{tx(DECISION_LABELS[x.decision] ?? x.decision)}</td><td>{x.note ?? ''}</td><td>{x.nextFollowUp ? fmtDate(x.nextFollowUp) : '—'}</td><td>{x.userName ?? '—'}</td><td>{fmtDate(x.createdAt)}</td></tr>)}
            {!list.length && <tr><td colSpan={5} className="py-3 text-center text-slate-400">{tx('لا قرارات مسجلة')}</td></tr>}</tbody></table>
      </div>
    </Modal>
  );
};

/* ───────── طابور مساحة ───────── */
/** إنهاء التجربة: النتيجة إلزامية؛ «تحتاج تعديلاً» تُعيد العينة للمكتب الفني، وغيرها تُرسل للقسم التالي. لا تُنشأ حركات إنتاج أو مخزون. */
const TrialDialog: React.FC<{ row: QueueRow; onClose: () => void; onDone: () => void }> = ({ row, onClose, onDone }) => {
  const { showToast } = useToast();
  const [result, setResult] = useState<'SUCCESS' | 'NEEDS_CHANGES' | 'FAILED' | ''>(''); const [note, setNote] = useState('');
  const [startedAt, setStartedAt] = useState(''); const [actualDate, setActualDate] = useState(todayYmd());
  const [qty, setQty] = useState(''); const [unit, setUnit] = useState('m'); const [spec, setSpec] = useState(''); const [busy, setBusy] = useState(false);
  const needNote = result !== '' && result !== 'SUCCESS';
  const submit = async () => {
    if (busy || !result) return; setBusy(true);
    try {
      const r = await completeTaskApi(row.sampleId, row.taskId, note, { result, startedAt: startedAt || null, actualDate: actualDate || null, actualQty: num(qty), actualUnit: qty.trim() ? unit : null, actualSpecNote: spec.trim() || null });
      showToast({ type: 'success', message: r.duplicate ? tx('أُنهيت سابقاً') : r.returnedToTech ? tx('أُعيدت للمكتب الفني للتعديل') : r.next.length ? `${tx('أُنهيت وأُرسلت إلى')}: ${r.next.map((x) => tx(STAGE_AR[x.stage] ?? x.stage)).join('، ')}` : tx('أُنهيت التجربة') });
      onDone(); onClose();
    } catch (e) { showToast({ type: 'error', message: msg(e) }); } finally { setBusy(false); }
  };
  return (
    <Modal title={`${tx('إنهاء التجربة')} — ${row.sampleNo}`} onClose={onClose}>
      <div className="grid gap-2 sm:grid-cols-2">
        <label className="text-sm sm:col-span-2">{tx('نتيجة التجربة (إلزامي)')}
          <select data-testid="trial-result" className={inputCls} value={result} onChange={(e) => setResult(e.target.value as typeof result)}>
            <option value="">—</option><option value="SUCCESS">{tx('ناجحة')}</option><option value="NEEDS_CHANGES">{tx('تحتاج تعديلاً (تعود للمكتب الفني)')}</option><option value="FAILED">{tx('غير ناجحة')}</option></select></label>
        <label className="text-sm">{tx('تاريخ بدء التجربة')}<input type="date" className={inputCls} value={startedAt} onChange={(e) => setStartedAt(e.target.value)} /></label>
        <label className="text-sm">{tx('تاريخ الإنجاز الفعلي')}<input type="date" className={inputCls} value={actualDate} onChange={(e) => setActualDate(e.target.value)} /></label>
        <label className="text-sm">{tx('الكمية المنفذة (اختياري)')}<input className={inputCls} value={qty} onChange={(e) => setQty(e.target.value)} /></label>
        <label className="text-sm">{tx('الوحدة')}<select className={inputCls} value={unit} onChange={(e) => setUnit(e.target.value)}><option value="m">{tx('متر')}</option><option value="kg">{tx('كيلو')}</option><option value="yd">{tx('ياردة')}</option></select></label>
        <label className="text-sm sm:col-span-2">{tx('المواصفات الفعلية الناتجة / التعديلات أثناء التنفيذ')}<textarea rows={2} className={inputCls} value={spec} onChange={(e) => setSpec(e.target.value)} /></label>
        <label className="text-sm sm:col-span-2">{needNote ? tx('ملاحظات التنفيذ (إلزامي)') : tx('ملاحظات التنفيذ')}<textarea data-testid="note-input" rows={3} className={inputCls} value={note} onChange={(e) => setNote(e.target.value)} /></label>
      </div>
      <div className="mt-3 flex justify-end gap-2"><button type="button" className="rounded-lg border px-3 py-1.5" onClick={onClose}>{tx('إلغاء')}</button>
        <button type="button" data-testid="note-confirm" disabled={busy || !result || (needNote && !note.trim())} className="rounded-lg bg-indigo-600 px-4 py-1.5 text-white disabled:opacity-50" onClick={() => void submit()}>{tx('إنهاء وإرسال')}</button></div>
    </Modal>
  );
};

const QueueView: React.FC<{ ws: QueueWs; canAct: boolean }> = ({ ws, canAct }) => {
  const { showToast } = useToast();
  const navigate = useNavigate();
  const [rows, setRows] = useState<QueueRow[]>([]); const [q, setQ] = useState(''); const [state, setState] = useState(''); const [overdue, setOverdue] = useState(false); const [mine, setMine] = useState(false); const [priority, setPriority] = useState('');
  const [dlg, setDlg] = useState<{ kind: 'complete' | 'return' | 'cost' | 'decision'; row: QueueRow } | null>(null);
  const load = useCallback(async () => {
    try { setRows(await getQueue(ws, { q: q.trim(), state, overdue, mine, priority })); } catch (e) { showToast({ type: 'error', message: msg(e) }); }
  }, [ws, q, state, overdue, mine, priority, showToast]);
  useLiveRefresh(['samples', 'orders', 'production'], () => void load());
  useEffect(() => { const h = setTimeout(() => void load(), 200); return () => clearTimeout(h); }, [load]);
  const primary = ws === 'tech' ? tx('إنهاء وإرسال للقسم التالي') : ws === 'execution' ? tx('إنهاء التجربة وإرسال') : null;
  return (
    <div className="space-y-3" data-testid={`queue-${ws}`}>
      <div className="flex flex-wrap items-end gap-2 text-sm">
        <input className={`${inputCls} max-w-xs`} placeholder={tx('بحث: رقم، خامة، رمز، عميل')} value={q} onChange={(e) => setQ(e.target.value)} data-testid="queue-search" />
        <select className={`${inputCls} max-w-[11rem]`} value={state} onChange={(e) => setState(e.target.value)}><option value="">{tx('كل الحالات المفتوحة')}</option>{Object.entries(TASK_STATE_AR).filter(([k]) => k !== 'NOT_REQUIRED').map(([k, l]) => <option key={k} value={k}>{tx(l)}</option>)}</select>
        <select className={`${inputCls} max-w-[9rem]`} value={priority} onChange={(e) => setPriority(e.target.value)}><option value="">{tx('كل الأولويات')}</option>{Object.entries(PRIORITY_AR).map(([k, l]) => <option key={k} value={k}>{tx(l)}</option>)}</select>
        <label className="flex items-center gap-1"><input type="checkbox" checked={overdue} onChange={(e) => setOverdue(e.target.checked)} />{tx('المتأخرة')}</label>
        <label className="flex items-center gap-1"><input type="checkbox" checked={mine} onChange={(e) => setMine(e.target.checked)} />{tx('مهامي')}</label>
      </div>
      <div className="overflow-x-auto rounded-xl border bg-white"><table className="w-full text-sm">
        <thead><tr className="bg-slate-50 text-xs text-slate-500"><th className="p-2 text-start">{tx('العينة')}</th><th className="text-start">{tx('الخامة')}</th><th className="text-start">{tx('العميل')}</th><th className="text-start">{tx('الحالة')}</th><th className="text-start">{tx('الأولوية')}</th><th className="text-start">{tx('الموعد')}</th><th className="text-start">{tx('المسؤول')}</th><th /></tr></thead>
        <tbody>{rows.map((r) => (
          <tr key={r.taskId} className="border-t" data-testid={`queue-row-${r.sampleNo}`}>
            <td className="p-2"><button type="button" className="font-mono text-indigo-700 underline" onClick={() => navigate(`/samples?id=${r.sampleId}`)}>{r.sampleNo}</button>{r.customCode ? <span className="ms-1 text-xs text-slate-400">{r.customCode}</span> : null}</td>
            <td>{r.materialName}</td><td>{r.customer ?? '—'}</td>
            <td><Badge tone={r.state === 'NEEDS_REVISION' ? 'red' : r.state === 'ON_HOLD' ? 'amber' : 'slate'}>{tx(TASK_STATE_AR[r.state] ?? r.state)}</Badge>{r.returnReason && <div className="text-[11px] text-rose-600">{r.returnReason}</div>}</td>
            <td><Badge tone={r.priority === 'URGENT' ? 'red' : r.priority === 'HIGH' ? 'amber' : 'slate'}>{tx(PRIORITY_AR[r.priority] ?? r.priority)}</Badge></td>
            <td className={r.overdue ? 'font-bold text-rose-600' : ''}>{r.dueDate ? fmtDate(r.dueDate) : '—'}</td><td>{r.assigneeName ?? '—'}</td>
            <td className="space-x-2 space-x-reverse whitespace-nowrap p-2 text-xs">
              {canAct && primary && <button type="button" data-testid={`finish-${r.sampleNo}`} className="rounded bg-indigo-600 px-2 py-1 text-white" onClick={() => setDlg({ kind: 'complete', row: r })}>{primary}</button>}
              {canAct && ws === 'execution' && <button type="button" className="rounded border border-rose-300 px-2 py-1 text-rose-700" onClick={() => setDlg({ kind: 'return', row: r })}>{tx('إرجاع')}</button>}
              {canAct && ws === 'costing' && <button type="button" data-testid={`price-${r.sampleNo}`} className="rounded bg-emerald-600 px-2 py-1 text-white" onClick={() => setDlg({ kind: 'cost', row: r })}>{tx('تكلفة وتسعير')}</button>}
              {ws === 'murash' && <button type="button" data-testid={`decide-${r.sampleNo}`} className="rounded bg-indigo-600 px-2 py-1 text-white" onClick={() => setDlg({ kind: 'decision', row: r })}>{tx('قرار العميل')}</button>}
            </td></tr>))}
          {!rows.length && <tr><td colSpan={8} className="py-8 text-center text-slate-400">{tx('لا عناصر')}</td></tr>}</tbody></table></div>
      {dlg?.kind === 'complete' && ws === 'execution' && <TrialDialog row={dlg.row} onClose={() => setDlg(null)} onDone={() => void load()} />}
      {dlg?.kind === 'complete' && ws !== 'execution' && <NoteDialog title={`${tx('إنهاء')} — ${dlg.row.sampleNo}`} label={tx('ملاحظة (اختيارية)')} confirm={tx('إنهاء وإرسال')} onClose={() => setDlg(null)}
        onSubmit={async (n) => { try { const r = await completeTaskApi(dlg.row.sampleId, dlg.row.taskId, n); showToast({ type: 'success', message: r.duplicate ? tx('أُنهيت سابقاً') : r.next.length ? `${tx('أُنهيت وأُرسلت إلى')}: ${r.next.map((x) => tx(STAGE_AR[x.stage] ?? x.stage)).join('، ')}` : tx('أُنهيت الدراسة') }); setDlg(null); void load(); } catch (e) { showToast({ type: 'error', message: msg(e) }); } }} />}
      {dlg?.kind === 'return' && <NoteDialog title={`${tx('إرجاع للمكتب الفني')} — ${dlg.row.sampleNo}`} label={tx('سبب الإرجاع (إلزامي)')} required confirm={tx('إرجاع')} onClose={() => setDlg(null)}
        onSubmit={async (n) => { try { await returnToTechApi(dlg.row.sampleId, n.trim(), 'TRIAL'); showToast({ type: 'success', message: tx('أُرجعت للمكتب الفني') }); setDlg(null); void load(); } catch (e) { showToast({ type: 'error', message: msg(e) }); } }} />}
      {dlg?.kind === 'cost' && <CostingDialog row={dlg.row} onClose={() => setDlg(null)} onDone={() => void load()} />}
      {dlg?.kind === 'decision' && <DecisionDialog row={dlg.row} onClose={() => setDlg(null)} onDone={() => void load()} />}
    </div>
  );
};

/* ───────── نظرة عامة بمؤشرات قابلة للتفصيل ───────── */
/** «أين العينة الآن»: المرحلة والمسؤول وحامل العهدة والمكان ومنذ كم يوم. */
const Whereabouts: React.FC = () => {
  const { showToast } = useToast(); const navigate = useNavigate();
  const [rows, setRows] = useState<WhereaboutsRow[]>([]); const [q, setQ] = useState('');
  useEffect(() => { const t = window.setTimeout(() => { void getWhereabouts(q.trim() || undefined).then(setRows).catch((e) => showToast({ type: 'error', message: msg(e) })); }, 250); return () => window.clearTimeout(t); }, [q, showToast]);
  return (
    <div className="mt-4 rounded-xl border bg-white p-3" data-testid="whereabouts">
      <div className="mb-2 flex items-center gap-2"><b>{tx('أين العينة الآن')}</b><input className="mr-auto w-56 rounded-lg border px-2 py-1 text-sm" placeholder={tx('بحث: رقم، خامة، عميل، مكان')} value={q} onChange={(e) => setQ(e.target.value)} /></div>
      <div className="overflow-auto"><table className="w-full text-sm"><thead><tr className="text-xs text-slate-500">
        {['العينة', 'الخامة', 'العميل', 'المرحلة الحالية', 'المسؤول', 'العهدة', 'المكان', 'منذ'].map((h) => <th key={h} className="px-2 py-1 text-start">{tx(h)}</th>)}</tr></thead>
        <tbody>{rows.map((r) => (
          <tr key={r.sampleId} className="cursor-pointer border-t hover:bg-slate-50" onClick={() => navigate(`/samples?id=${r.sampleId}`)}>
            <td className="px-2 py-1 font-mono">{r.sampleNo}</td><td className="px-2 py-1">{r.materialName}</td><td className="px-2 py-1">{r.customer ?? '—'}</td>
            <td className="px-2 py-1">{r.stage ? tx(STAGE_AR[r.stage] ?? r.stage) : tx(STATUS_LABELS[r.status] ?? r.status)}{r.taskState ? <span className="mr-1 text-[10px] text-slate-400">({tx(TASK_STATE_AR[r.taskState] ?? r.taskState)})</span> : null}</td>
            <td className="px-2 py-1">{r.assigneeName ?? '—'}</td><td className="px-2 py-1">{[r.holderName, r.holderDepartment].filter(Boolean).join(' / ') || '—'}</td>
            <td className="px-2 py-1">{r.location ?? '—'}</td><td className={`px-2 py-1 ${r.daysSince > 7 ? 'font-bold text-amber-700' : ''}`}>{r.daysSince} {tx('يوم')}</td></tr>))}
          {!rows.length && <tr><td colSpan={8} className="py-6 text-center text-slate-400">{tx('لا عينات مفتوحة')}</td></tr>}</tbody></table></div>
    </div>
  );
};

const Overview: React.FC = () => {
  const { showToast } = useToast(); const navigate = useNavigate();
  const [kpis, setKpis] = useState<Kpi[]>([]); const [drill, setDrill] = useState<{ k: Kpi; rows: KpiRow[] } | null>(null);
  useEffect(() => { void getOverview().then((o) => setKpis(o.kpis)).catch((e) => showToast({ type: 'error', message: msg(e) })); }, [showToast]);
  return (
    <div data-testid="overview">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">{kpis.map((k) => (
        <button key={k.key} type="button" data-testid={`kpi-${k.key}`} className="rounded-xl border bg-white p-3 text-start hover:border-indigo-400" onClick={async () => { try { setDrill({ k, rows: await getKpiRows(k.key) }); } catch (e) { showToast({ type: 'error', message: msg(e) }); } }}>
          <div className="text-xs text-slate-500">{tx(k.label)}</div><div className="text-2xl font-bold">{k.count}</div></button>))}</div>
      <Whereabouts />
      {drill && <Modal wide title={`${tx(drill.k.label)} (${drill.rows.length})`} onClose={() => setDrill(null)}>
        <table className="w-full text-sm" data-testid="kpi-detail"><thead><tr className="text-xs text-slate-500"><th className="text-start">{tx('العينة')}</th><th className="text-start">{tx('الخامة')}</th><th className="text-start">{tx('العميل')}</th><th className="text-start">{tx('المرحلة / الحالة')}</th><th className="text-start">{tx('الموعد')}</th><th className="text-start">{tx('المسؤول')}</th></tr></thead>
          <tbody>{drill.rows.map((r, i) => <tr key={i} className="cursor-pointer border-t hover:bg-slate-50" onClick={() => navigate(`/samples?id=${r.sampleId}`)}>
            <td className="font-mono">{r.sampleNo}</td><td>{r.materialName}</td><td>{r.customer ?? '—'}</td><td>{r.stage ? tx(STAGE_AR[r.stage] ?? r.stage) : tx(STATUS_LABELS[r.status ?? ''] ?? r.status ?? '')}</td>
            <td className={r.overdue ? 'font-bold text-rose-600' : ''}>{r.dueDate ? fmtDate(r.dueDate) : '—'}</td><td>{r.assigneeName ?? '—'}</td></tr>)}
            {!drill.rows.length && <tr><td colSpan={6} className="py-6 text-center text-slate-400">{tx('لا عناصر')}</td></tr>}</tbody></table></Modal>}
    </div>
  );
};

/* ───────── صندوق الإشعارات ───────── */
const Inbox: React.FC<{ onChanged: () => void }> = ({ onChanged }) => {
  const { showToast } = useToast(); const navigate = useNavigate();
  const [items, setItems] = useState<Notice[]>([]); const [unreadOnly, setUnreadOnly] = useState(false);
  const load = useCallback(async () => { try { const r = await getInbox(unreadOnly); setItems(r.items); onChanged(); } catch (e) { showToast({ type: 'error', message: msg(e) }); } }, [unreadOnly, showToast, onChanged]);
  useLiveRefresh(['samples', 'orders', 'production'], () => void load());
  useEffect(() => { void load(); }, [load]);
  return (
    <div className="space-y-2" data-testid="sample-inbox">
      <label className="flex items-center gap-1 text-sm"><input type="checkbox" checked={unreadOnly} onChange={(e) => setUnreadOnly(e.target.checked)} />{tx('غير المقروءة فقط')}</label>
      {items.map((n) => (
        <div key={n.id} className={`flex items-center justify-between gap-2 rounded-lg border p-2 text-sm ${n.readAt ? 'bg-white' : 'bg-indigo-50'}`} data-testid="notice-row">
          <button type="button" className="flex-1 text-start" onClick={async () => { try { if (!n.readAt) await markNoticeRead(n.id, true); } catch { /* ignore */ } navigate(n.payload.href); }}>
            <div className="font-bold">{n.payload.title}</div><div className="text-xs text-slate-500">{n.payload.detail} · {fmtDate(n.createdAt)}</div></button>
          <button type="button" className="text-xs text-slate-500 underline" onClick={async () => { await markNoticeRead(n.id, !n.readAt).catch(() => undefined); void load(); }}>{n.readAt ? tx('غير مقروء') : tx('تمت القراءة')}</button>
        </div>))}
      {!items.length && <div className="py-8 text-center text-slate-400">{tx('لا إشعارات')}</div>}
    </div>
  );
};

const TABS: Array<{ key: string; label: string; ws?: WorkspaceKey }> = [
  { key: 'overview', label: 'نظرة عامة', ws: 'overview' }, { key: 'tech', label: 'المكتب الفني', ws: 'tech' }, { key: 'costing', label: 'التكلفة والتسعير', ws: 'costing' },
  { key: 'execution', label: 'التنفيذ والتطوير', ws: 'execution' }, { key: 'murash', label: 'متابعة المرش', ws: 'murash' }, { key: 'library', label: 'مكتبة العينات', ws: 'library' }, { key: 'reports', label: 'التقارير والربحية', ws: 'reports' }, { key: 'inbox', label: 'الإشعارات' },
];

export const SampleWorkspacesPage: React.FC = () => {
  const { ws } = useParams<{ ws?: string }>(); const navigate = useNavigate(); const { has } = usePermissions();
  const [access, setAccess] = useState<Record<WorkspaceKey, boolean> | null>(null); const [unread, setUnread] = useState(0);
  useEffect(() => { void getAccess().then(setAccess).catch(() => setAccess(null)); }, []);
  const refreshUnread = useCallback(() => { void getInbox(true).then((r) => setUnread(r.unread)).catch(() => undefined); }, []);
  useEffect(refreshUnread, [refreshUnread]);
  const tabs = TABS.filter((t) => !t.ws || access?.[t.ws]);
  const cur = tabs.find((t) => t.key === ws) ?? tabs[0];
  if (!access) return <div className="p-6 text-slate-500">{tx('جارٍ التحميل…')}</div>;
  if (!cur) return <div className="p-6 text-slate-500">{tx('لا تملك صلاحية مساحات العمل')}</div>;
  return (
    <div className="space-y-4 p-3 sm:p-6" data-testid="sample-workspaces">
      <div className="flex items-center justify-between"><h1 className="text-xl font-bold">{tx('مساحات عمل العينات والتطوير')}</h1>
        <div className="flex gap-2"><button type="button" data-testid="open-direct-mfg" className="rounded-lg border px-3 py-1.5 text-sm" onClick={() => navigate('/samples/work/direct')}>{tx('التصنيع المباشر')}</button>
          <button type="button" className="rounded-lg border px-3 py-1.5 text-sm" onClick={() => navigate('/samples')}>{tx('سجل العينات')}</button></div></div>
      <div className="flex flex-wrap gap-1 border-b">{tabs.map((t) => (
        <button key={t.key} type="button" data-testid={`tab-${t.key}`} onClick={() => navigate(`/samples/work/${t.key}`)} className={`px-3 py-2 text-sm font-bold ${cur.key === t.key ? 'border-b-2 border-indigo-600 text-indigo-700' : 'text-slate-500'}`}>
          {tx(t.label)}{t.key === 'inbox' && unread > 0 && <span className="ms-1 rounded-full bg-rose-600 px-1.5 text-xs text-white" data-testid="inbox-unread"><Bell size={10} className="me-0.5 inline" />{unread}</span>}</button>))}</div>
      {cur.key === 'overview' && <Overview />}
      {cur.key === 'tech' && <><TechOrderRequests canAct={has('samples.tech_approve')} />
        <QueueView ws="tech" canAct={has('samples.tech_approve')} /></>}
      {cur.key === 'costing' && <QueueView ws="costing" canAct />}
      {cur.key === 'execution' && <QueueView ws="execution" canAct={has('samples.execute')} />}
      {cur.key === 'murash' && <QueueView ws="murash" canAct />}
      {cur.key === 'library' && <SampleLibrary />}
      {cur.key === 'reports' && <SampleReports />}
      {cur.key === 'inbox' && <Inbox onChanged={refreshUnread} />}
    </div>
  );
};
