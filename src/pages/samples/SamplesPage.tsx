import { usePromptDialog } from '../../components/common/PromptDialog';
import { useLiveRefresh, useLiveRefreshUnlessEditing } from '../../lib/liveSync';
import { ColorsTable } from '../../components/common/ColorsTable';
import { SmartPartySearch } from '../../components/SmartPartySearch';
import React, { useCallback, useEffect, useState } from 'react';
import { DateInput } from '../../components/common/DateInput';
import { parseDmy } from '../../lib/dateInputFormat';
import { fmtDate, fmtDateTime } from '../../lib/dateFormat';
import { tx, lazyLabels } from '../../lib/orders/orderI18n';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { FlaskConical, Plus, Search, X } from 'lucide-react';
import { SAMPLE_DOC_LABELS, emailShareUrl, printSampleDocument, sampleShareText, whatsappShareUrl, type SampleDoc } from '../../lib/samples/samplePrint';
import { useToast } from '../../components/NonBlockingToast';
import { SAMPLE_XLSX_LABELS, downloadSampleXlsx, type SampleXlsxDoc } from '../../lib/api/sampleWorkApi';
import { usePermissions } from '../../hooks/usePermissions';
import { compressOrderLineImage } from '../../lib/compressOrderLineImage';
import { listOrderMetadataOptions } from '../../lib/api/customerOrdersApi';
import { listCustomers, type ApiCustomer } from '../../lib/api/customersApi';
import {
  PURPOSE_LABELS, SOURCE_LABELS, STAGE_LABELS, STATUS_LABELS, changeSampleStatus, convertSampleToOrder, createSampleBranch, createSampleTask, getMyTasks, getSampleReport, setSampleBranchStatus, setSampleCustomCode, setSampleTaskState, TASK_STAGE_LABELS, TASK_STATE_LABELS, type MyTask, type SampleReport, createSample, reopenSample, submitSample, createSampleVersion, decideSampleVersion,
  getSample, listSamples, moveSampleCustody, addSampleContact, rescheduleSampleFollowUp, type SampleContact, updateSampleVersion, type SampleColor, type SampleDetail, type SampleRow,
} from '../../lib/api/samplesApi';
import { todayYmd } from '../../lib/businessDate';

const inputCls = 'w-full rounded-lg border border-slate-300 px-2 py-1.5 text-sm';
const msg = (e: unknown) => (e instanceof Error ? e.message : 'تعذر التنفيذ');
const STATUS_TONE: Record<string, string> = {
  APPROVED: 'bg-emerald-100 text-emerald-800', CONVERTED: 'bg-indigo-100 text-indigo-800', REJECTED: 'bg-rose-100 text-rose-800',
  REVISION_REQUESTED: 'bg-amber-100 text-amber-800', NO_RESPONSE: 'bg-amber-100 text-amber-800', ARCHIVED: 'bg-slate-200 text-slate-600',
};

export const SamplesPage: React.FC = () => {
  const { showToast } = useToast();
  const { has } = usePermissions();
  const [params, setParams] = useSearchParams();
  const [rows, setRows] = useState<SampleRow[]>([]);
  const [total, setTotal] = useState(0);
  const [q, setQ] = useState(params.get('q') ?? '');
  const [status, setStatus] = useState(params.get('status') ?? '');
  const [openOnly, setOpenOnly] = useState(params.get('open') === '1');
  const [overdueOnly, setOverdueOnly] = useState(params.get('late') === '1');
  const [creating, setCreating] = useState(false);
  const [openId, setOpenId] = useState<string | null>(params.get('id'));
  const canManage = has('customers.manage');

  const load = useCallback(async () => {
    try { const d = await listSamples({ q: q.trim(), status, openOnly, overdueFollowUp: overdueOnly }); setRows(d.rows); setTotal(d.total); }
    catch (e) { showToast({ type: 'error', message: msg(e) }); }
  }, [q, status, openOnly, overdueOnly, showToast]);
  useLiveRefresh(['samples', 'orders', 'production'], () => void load());
  useEffect(() => { const h = setTimeout(() => void load(), 200); return () => clearTimeout(h); }, [load]);
  // المحافظة على الفلاتر عند الرجوع
  useEffect(() => {
    const n = new URLSearchParams();
    if (q) n.set('q', q); if (status) n.set('status', status); if (openOnly) n.set('open', '1'); if (overdueOnly) n.set('late', '1'); if (openId) n.set('id', openId);
    setParams(n, { replace: true });
  }, [q, status, openOnly, overdueOnly, openId, setParams]);

  const [panel, setPanel] = useState<'tasks' | 'report' | null>(null);
  return (
    <div className="space-y-4" dir="rtl" data-testid="samples-page">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="flex items-center gap-2 text-2xl font-bold text-slate-900"><FlaskConical className="h-7 w-7 text-indigo-600" />{tx('العينات والتطوير')}</h2>
        <div className="flex gap-2"><button type="button" data-testid="samples-export-btn" onClick={() => exportRows(rows)} className="rounded-lg border px-3 py-2 text-sm">{tx('تصدير Excel')}</button><button type="button" data-testid="my-tasks-btn" onClick={() => setPanel('tasks')} className="rounded-lg border px-3 py-2 text-sm">{tx('مهامي')}</button><button type="button" data-testid="samples-report-btn" onClick={() => setPanel('report')} className="rounded-lg border px-3 py-2 text-sm">{tx('التقارير')}</button></div>
        {canManage && <button type="button" data-testid="new-sample-btn" onClick={() => setCreating(true)} className="flex items-center gap-2 rounded-lg bg-indigo-600 px-4 py-2 font-bold text-white shadow-sm hover:bg-indigo-700"><Plus className="h-4 w-4" />{tx('عينة جديدة')}</button>}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative"><Search className="pointer-events-none absolute right-2 top-2.5 h-4 w-4 text-slate-400" />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={tx('رقم/باركود، عميل، خامة، لون، تركيبة، مكان الحفظ…')} className="w-80 rounded-lg border border-slate-300 py-2 pr-8 pl-2 text-sm" /></div>
        <select value={status} onChange={(e) => setStatus(e.target.value)} className="rounded-lg border border-slate-300 px-2 py-2 text-sm">
          <option value="">{tx('كل الحالات')}</option>{Object.entries(STATUS_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
        <label className="flex items-center gap-1 text-sm"><input type="checkbox" checked={openOnly} onChange={(e) => setOpenOnly(e.target.checked)} />{tx('المفتوحة فقط')}</label>
        <label className="flex items-center gap-1 text-sm text-rose-700"><input type="checkbox" data-testid="sample-overdue-filter" checked={overdueOnly} onChange={(e) => setOverdueOnly(e.target.checked)} />{tx('متأخرة المتابعة')}</label>
        <span className="text-xs text-slate-500">{total} {tx('عينة')}</span>
      </div>
      <div className="overflow-auto rounded-xl border border-slate-200 bg-white">
        <table className="w-full min-w-[900px] text-sm">
          <thead className="bg-slate-50 text-xs text-slate-600"><tr>{[tx('الرقم'), tx('العميل / المصدر'), tx('الخامة'), tx('الأغراض'), tx('الحالة'), tx('الإصدار'), tx('المسؤول'), tx('الإنجاز المتوقع'), tx('المكان'), ''].map((h) => <th key={h} className="px-2 py-2 text-right">{h}</th>)}</tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id} className="cursor-pointer border-t border-slate-100 hover:bg-slate-50" onClick={() => setOpenId(r.id)} data-testid={`sample-row-${r.sample_no}`}>
                <td className="px-2 py-1.5 font-mono font-bold"><button type="button" className="cursor-pointer font-mono font-bold text-indigo-700 hover:underline" onClick={(e) => { e.stopPropagation(); setOpenId(r.id); }}>{r.sample_no}</button><div className="text-[10px] text-slate-400">{r.barcode}</div>{r.follow_up_overdue && <div className="mt-0.5 rounded bg-rose-100 px-1 text-[10px] font-bold text-rose-700">{tx('متابعة متأخرة')} {fmtDate(r.follow_up_date)}</div>}</td>
                <td className="px-2 py-1.5">{r.party_name ?? '—'}<div className="text-[10px] text-slate-400">{SOURCE_LABELS[r.source_kind]}</div></td>
                <td className="px-2 py-1.5">{r.material_name || '—'}</td>
                <td className="px-2 py-1.5 text-xs">{r.purposes.map((p) => PURPOSE_LABELS[p]).join('، ') || '—'}</td>
                <td className="px-2 py-1.5"><span className={`rounded-full px-2 py-0.5 text-xs font-bold ${STATUS_TONE[r.status] ?? 'bg-sky-100 text-sky-800'}`}>{STATUS_LABELS[r.status]}</span></td>
                <td className="px-2 py-1.5">V{r.current_version}{r.approved_version ? <span className="mr-1 text-xs text-emerald-700">{tx('(معتمد V')}{r.approved_version})</span> : null}</td>
                <td className="px-2 py-1.5">{r.follow_up_name ?? '—'}</td>
                <td className="px-2 py-1.5">{r.expected_date?fmtDate(r.expected_date):'—'}</td>
                <td className="px-2 py-1.5">{r.storage_location ?? '—'}</td>
                <td className="px-2 py-1.5"><button type="button" className="cursor-pointer rounded px-2 py-1 font-bold text-indigo-700 hover:bg-indigo-50" onClick={(e) => { e.stopPropagation(); setOpenId(r.id); }}>{tx('فتح')}</button></td>
              </tr>
            ))}
            {!rows.length && <tr><td colSpan={10} className="px-3 py-8 text-center text-slate-400">{tx('لا توجد عينات')}</td></tr>}
          </tbody>
        </table>
      </div>
      {panel === 'tasks' && <MyTasksDialog onClose={() => setPanel(null)} onOpen={(id) => { setPanel(null); setOpenId(id); }} />}
      {panel === 'report' && <ReportDialog onClose={() => setPanel(null)} />}
      {creating && <CreateDialog onClose={() => setCreating(false)} onCreated={(id) => { setCreating(false); setOpenId(id); void load(); }} />}
      {openId && <DetailDrawer id={openId} canManage={canManage} canEditFile={canManage || has('samples.tech_approve')} onClose={() => { setOpenId(null); void load(); }} />}
    </div>
  );
};

function exportRows(rows: SampleRow[]) {
  const head = [tx('الرقم'), tx('العميل / المصدر'), tx('الخامة'), tx('الحالة'), tx('الإصدار'), tx('مسؤول المتابعة'), tx('موعد المتابعة'), tx('الإنجاز المتوقع'), tx('مكان العينة')];
  const esc = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const body = rows.map((r) => [r.sample_no, r.party_name, r.material_name, STATUS_LABELS[r.status], `V${r.current_version}`, r.follow_up_name, r.follow_up_date ? fmtDate(r.follow_up_date) : '', r.expected_date ? fmtDate(r.expected_date) : '', r.storage_location].map(esc).join(','));
  const blob = new Blob(['\ufeff' + [head.map(esc).join(','), ...body].join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `samples-${todayYmd()}.csv`; a.click(); URL.revokeObjectURL(a.href);
}

const Modal: React.FC<{ title: string; onClose: () => void; wide?: boolean; children: React.ReactNode }> = ({ title, onClose, wide, children }) => (
  <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" dir="rtl">
    <div className={`max-h-[92vh] w-full overflow-auto rounded-2xl bg-white p-5 shadow-xl ${wide ? 'max-w-4xl' : 'max-w-xl'}`}>
      <div className="mb-3 flex items-center justify-between"><h3 className="text-lg font-bold">{title}</h3><button type="button" onClick={onClose}><X className="h-5 w-5" /></button></div>
      {children}
    </div>
  </div>
);

const CreateDialog: React.FC<{ onClose: () => void; onCreated: (id: string) => void }> = ({ onClose, onCreated }) => {
  const { showToast } = useToast();
  const [customers, setCustomers] = useState<ApiCustomer[]>([]);
  const [source, setSource] = useState('CUSTOMER_PHYSICAL');
  const [customerId, setCustomerId] = useState('');
  const [prospect, setProspect] = useState('');
  const [material, setMaterial] = useState('');
  const [purposes, setPurposes] = useState<string[]>([]);
  const [desc, setDesc] = useState('');
  const [expected, setExpected] = useState('');
  const [location, setLocation] = useState('');
  const [mustReturn, setMustReturn] = useState(false);
  const [colors, setColors] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { void listCustomers({ pageSize: 500 }).then((r) => setCustomers(r.data)).catch(() => undefined); }, []);
  const save = async (draft = false) => {
    setBusy(true);
    try {
      const cols: SampleColor[] = colors.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => { const [name, code, qty] = l.split(/[\t,;]/).map((x) => x.trim()); return { name: name ?? '', code: code || undefined, qty: qty ? Number(qty) : undefined }; });
      const r = await createSample({
        sourceKind: source, customerId: customerId || null, prospectName: prospect.trim() || null, purposes, materialName: material.trim(), description: desc.trim() || null,
        expectedDate: expected || null, storageLocation: location.trim() || null, mustReturn, colors: cols, draft,
      });
      showToast({ type: 'success', message: `${tx(draft ? 'حُفظت مسودة العينة' : 'تم تسجيل العينة')} ${r.sampleNo}` });
      onCreated(r.id);
    } catch (e) { showToast({ type: 'error', message: msg(e) }); } finally { setBusy(false); }
  };
  return (
    <Modal title={tx('تسجيل عينة')} onClose={onClose}>
      <div className="space-y-3 text-sm">
        <label className="block">{tx('المصدر')}<select className={inputCls} value={source} onChange={(e) => setSource(e.target.value)}>{Object.entries(SOURCE_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
        <div className="grid grid-cols-2 gap-2">
          <label>{tx('العميل')}<SmartPartySearch options={customers} selectedId={customerId} onSelect={(id: string) => { setCustomerId(id); }} placeholder={tx('— عميل محتمل / داخلي —')} className="min-w-[180px]" /></label>
          <label>{tx('اسم العميل المحتمل')}<input className={inputCls} value={prospect} disabled={!!customerId} onChange={(e) => setProspect(e.target.value)} /></label>
        </div>
        <label className="block">{tx('اسم الخامة المبدئي')}<input className={inputCls} value={material} onChange={(e) => setMaterial(e.target.value)} /></label>
        <fieldset className="rounded-lg border p-2"><legend className="px-1 text-xs text-slate-500">{tx('الأغراض (تحدد المراحل الإلزامية)')}</legend>
          <div className="grid grid-cols-2 gap-1">{Object.entries(PURPOSE_LABELS).map(([k, v]) => (
            <label key={k} className="flex items-center gap-1"><input type="checkbox" checked={purposes.includes(k)} onChange={(e) => setPurposes((p) => (e.target.checked ? [...p, k] : p.filter((x) => x !== k)))} />{v}</label>))}</div></fieldset>
        <div className="block">الألوان والكميات (اختياري)<ColorsTable value={colors} onChange={setColors} /></div>
        <div className="grid grid-cols-2 gap-2">
          <label>{tx('الإنجاز المتوقع')}<DateInput className={inputCls} value={expected} onChange={(e) => setExpected(e.target.value)} /></label>
          <label>{tx('مكان حفظ العينة')}<input className={inputCls} value={location} onChange={(e) => setLocation(e.target.value)} /></label>
        </div>
        <label className="block">{tx('الوصف والملاحظات')}<textarea rows={2} className={inputCls} value={desc} onChange={(e) => setDesc(e.target.value)} /></label>
        <label className="flex items-center gap-2"><input type="checkbox" checked={mustReturn} onChange={(e) => setMustReturn(e.target.checked)} />{tx('يجب إعادة العينة للعميل')}</label>
        <div className="flex justify-end gap-2"><button type="button" onClick={onClose} className="rounded-lg border px-4 py-2">{tx('إلغاء')}</button>
          <button type="button" disabled={busy} data-testid="create-sample-draft" onClick={() => void save(true)} className="rounded-lg border px-4 py-2 disabled:opacity-50">{tx('حفظ كمسودة')}</button>
          <button type="button" disabled={busy} data-testid="create-sample-confirm" onClick={() => void save(false)} className="rounded-lg bg-indigo-600 px-4 py-2 font-medium text-white disabled:opacity-50">{tx('تسجيل وإرسال')}</button></div>
      </div>
    </Modal>
  );
};

const EVENT_LABELS: Record<string, string> = lazyLabels({
  CREATED: 'تسجيل العينة', UPDATED: 'تعديل بيانات العينة', STATUS: 'نقل بين المراحل', VERSION_CREATED: 'إنشاء إصدار جديد', VERSION_UPDATED: 'تعديل إصدار',
  DECISION: 'قرار على الإصدار', CUSTODY: 'نقل العهدة', RETURNED_TO_CUSTOMER: 'إعادة للعميل', CONVERTED: 'تحويل إلى طلبية', REOPENED: 'إعادة فتح العينة المعتمدة',
});

type YarnRow = { yarn: string; countSystem: string; count: string; density: string; color: string; composition: string; pct: string; plies: string; form: string; colorCode: string; perRepeat: string; notes: string };
const COUNT_SYSTEMS = ['Ne', 'Nm', 'DENIER', 'TEX', 'DTEX'];
const emptyYarn = (): YarnRow => ({ yarn: '', countSystem: 'Ne', count: '', density: '', color: '', composition: '', pct: '', plies: '', form: 'SINGLE', colorCode: '', perRepeat: '', notes: '' });
const S = (x: unknown) => (x === undefined || x === null ? '' : String(x));
const toYarnRows = (v: unknown): YarnRow[] => (Array.isArray(v) ? v.map((r: Record<string, unknown>) => ({ yarn: S(r.yarn), countSystem: S(r.countSystem) || 'Ne', count: S(r.count), density: S(r.density), color: S(r.color), composition: S(r.composition),
  pct: S(r.pct), plies: S(r.plies), form: S(r.form) || 'SINGLE', colorCode: S(r.colorCode), perRepeat: S(r.perRepeat), notes: S(r.notes) })) : []);
const fromYarnRows = (rows: YarnRow[]) => rows.filter((r) => r.yarn.trim() || r.count.trim()).map((r) => ({ yarn: r.yarn.trim(), countSystem: r.countSystem, count: Number(r.count), density: r.density.trim() || undefined, color: r.color.trim() || undefined,
  composition: r.composition.trim() || undefined, pct: r.pct.trim() ? Number(r.pct) : undefined, plies: r.plies.trim() ? Number(r.plies) : undefined, form: r.form, colorCode: r.colorCode.trim() || undefined,
  perRepeat: r.perRepeat.trim() ? Number(r.perRepeat) : undefined, notes: r.notes.trim() || undefined }));
const pctSum = (rows: YarnRow[]) => rows.reduce((a, r) => a + (Number(r.pct) > 0 ? Number(r.pct) : 0), 0);

/** جدول خيوط متعدد الصفوف (سدى/لحمة): إضافة وحذف وإعادة ترتيب؛ نظام نمرة معلن لكل صف؛ بلا ربط بمخزون الخيوط. */
const YarnTable: React.FC<{ title: string; densityLabel: string; perRepeatLabel: string; rows: YarnRow[]; disabled: boolean; onChange: (r: YarnRow[]) => void; testId: string }> = ({ title, densityLabel, perRepeatLabel, rows, disabled, onChange, testId }) => {
  const sum = pctSum(rows);
  const move = (i: number, d: number) => { const j = i + d; if (j < 0 || j >= rows.length) return; const c = [...rows]; [c[i], c[j]] = [c[j], c[i]]; onChange(c); };
  return (
    <fieldset className="rounded-lg border p-2" data-testid={testId}><legend className="px-1 text-xs font-bold text-slate-600">{title}</legend>
      <div className="space-y-2">{rows.map((r, i) => {
        const set = (patch: Partial<YarnRow>) => onChange(rows.map((x, j) => (j === i ? { ...x, ...patch } : x)));
        const bad = r.pct !== '' && (Number(r.pct) < 0 || Number(r.pct) > 100);
        return (
          <div key={i} className="grid grid-cols-6 gap-1 rounded border border-slate-100 bg-slate-50 p-1 text-xs" data-testid={`${testId}-row`}>
            <label className="col-span-2">{tx('نوع الخيط')}<input disabled={disabled} className={inputCls} value={r.yarn} onChange={(e) => set({ yarn: e.target.value })} /></label>
            <label>{tx('التركيبة')}<input disabled={disabled} className={inputCls} placeholder="قطن" value={r.composition} onChange={(e) => set({ composition: e.target.value })} /></label>
            <label>{tx('النسبة %')}<input disabled={disabled} type="number" min="0" max="100" className={`${inputCls} ${bad ? 'border-rose-500' : ''}`} value={r.pct} onChange={(e) => set({ pct: e.target.value })} /></label>
            <label>{tx('نظام النمرة')}<select disabled={disabled} className={inputCls} value={r.countSystem} onChange={(e) => set({ countSystem: e.target.value })}>{COUNT_SYSTEMS.map((c) => <option key={c} value={c}>{c === 'DTEX' ? 'dTex' : c === 'DENIER' ? 'Denier' : c}</option>)}</select></label>
            <label>{tx('النمرة')}<input disabled={disabled} type="number" min="0" step="any" className={inputCls} value={r.count} onChange={(e) => set({ count: e.target.value })} /></label>
            <label>{tx('عدد الطيات')}<input disabled={disabled} type="number" min="1" step="1" className={inputCls} value={r.plies} onChange={(e) => set({ plies: e.target.value })} /></label>
            <label>{tx('مفرد / نهائي')}<select disabled={disabled} className={inputCls} value={r.form} onChange={(e) => set({ form: e.target.value })}><option value="SINGLE">{tx('نمرة مفردة')}</option><option value="FINAL">{tx('نمرة نهائية')}</option></select></label>
            <label>{perRepeatLabel}<input disabled={disabled} type="number" min="0" className={inputCls} value={r.perRepeat} onChange={(e) => set({ perRepeat: e.target.value })} /></label>
            <label>{tx('لون / كود')}<input disabled={disabled} className={inputCls} value={r.color} onChange={(e) => set({ color: e.target.value })} /></label>
            <label>{densityLabel}<input disabled={disabled} className={inputCls} value={r.density} onChange={(e) => set({ density: e.target.value })} /></label>
            <label className="col-span-2">{tx('ملاحظات')}<input disabled={disabled} className={inputCls} value={r.notes} onChange={(e) => set({ notes: e.target.value })} /></label>
            {!disabled && <div className="col-span-6 flex gap-3 text-xs"><button type="button" onClick={() => move(i, -1)}>▲</button><button type="button" onClick={() => move(i, 1)}>▼</button>
              <button type="button" className="text-rose-600" onClick={() => onChange(rows.filter((_, j) => j !== i))}>{tx('حذف الصف')}</button></div>}
          </div>);
      })}</div>
      {rows.length > 0 && <div className={`mt-1 text-xs ${sum > 100.0001 ? 'text-rose-600' : 'text-slate-500'}`}>{tx('مجموع النسب')}: {sum}%</div>}
      {!disabled && <button type="button" className="mt-1 text-xs text-indigo-700" onClick={() => onChange([...rows, emptyYarn()])}>{tx('+ إضافة خيط')}</button>}
    </fieldset>
  );
};

const BranchesPanel: React.FC<{ d: SampleDetail; canManage: boolean; act: Act; id: string }> = ({ d, canManage, act, id }) => {
  const [name, setName] = useState(''); const [colors, setColors] = useState(''); const [code, setCode] = useState(d.sample.custom_code ?? '');
  const parse = () => colors.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => { const [n, c, q] = l.split(/[\t,;]/).map((x) => x.trim()); return { name: n ?? '', code: c || undefined, qty: q ? Number(q) : undefined }; });
  return (
    <div className="space-y-3 text-sm" data-testid="branches-panel">
      <div className="text-xs text-slate-500">{tx('التفرع اختلاف مرجعي من نفس العينة (لون/تركيبة) دون إصدار جديد؛ يُرمَّز تلقائياً.')}</div>
      {canManage && <div className="flex items-end gap-2"><label className="flex-1">{tx('رمز مخصص للعينة (اختياري)')}<input className={inputCls} value={code} onChange={(e) => setCode(e.target.value)} /></label>
        <button type="button" className="rounded-lg border px-3 py-1.5" onClick={() => void act(() => setSampleCustomCode(id, code.trim() || null), tx('حُفظ الرمز'))}>{tx('حفظ الرمز')}</button></div>}
      <table className="w-full"><thead><tr className="text-xs text-slate-500"><th className="text-start">{tx('الرمز')}</th><th className="text-start">{tx('الاسم')}</th><th className="text-start">{tx('الألوان')}</th><th className="text-start">{tx('الحالة')}</th><th /></tr></thead>
        <tbody>{d.branches.map((b) => (<tr key={b.id} className="border-t"><td className="font-mono">{b.code}</td><td>{b.name}</td><td>{b.colors.map((c) => c.name || c.code).join('، ') || '—'}</td>
          <td>{b.status === 'APPROVED' ? tx('معتمد') : b.status === 'DROPPED' ? tx('مُسقَط') : tx('نشط')}</td>
          <td>{canManage && b.status === 'ACTIVE' && <><button type="button" className="text-emerald-700" onClick={() => void act(() => setSampleBranchStatus(id, b.id, 'APPROVED'), tx('اعتُمد التفرع'))}>{tx('اعتماد')}</button> · <button type="button" className="text-rose-700" onClick={() => void act(() => setSampleBranchStatus(id, b.id, 'DROPPED'), tx('أُسقط التفرع'))}>{tx('إسقاط')}</button></>}</td></tr>))}
          {!d.branches.length && <tr><td colSpan={5} className="py-4 text-center text-slate-400">{tx('لا تفرعات')}</td></tr>}</tbody></table>
      {canManage && <div className="rounded-lg bg-slate-50 p-2"><input className={inputCls} placeholder={tx('اسم التفرع')} value={name} onChange={(e) => setName(e.target.value)} data-testid="branch-name" />
        <div className="mt-1"><ColorsTable value={colors} onChange={setColors} /></div>
        <button type="button" data-testid="branch-add" className="mt-1 rounded-lg bg-indigo-600 px-3 py-1.5 text-white" onClick={() => void act(async () => { await createSampleBranch(id, { name, colors: parse() }); setName(''); setColors(''); }, tx('أُضيف التفرع'))}>{tx('إضافة تفرع')}</button></div>}
    </div>
  );
};

const TasksPanel: React.FC<{ d: SampleDetail; canManage: boolean; act: Act; id: string }> = ({ d, canManage, act, id }) => {
  const { ask, dialog } = usePromptDialog();
  const [stage, setStage] = useState('COSTING'); const [title, setTitle] = useState(''); const [assignee, setAssignee] = useState(''); const [due, setDue] = useState('');
  const [users, setUsers] = useState<Array<{ id: string; name: string }>>([]);
  useEffect(() => { void listOrderMetadataOptions().then((o) => setUsers(o.users.filter((u) => u.isActive))).catch(() => undefined); }, []);
  const setState = async (t: { id: string }, state: string) => {
    let note: string | undefined;
    if (['ON_HOLD', 'NEEDS_REVISION', 'NOT_REQUIRED'].includes(state)) { note = await ask(tx('اكتب السبب')) ?? undefined; if (!note?.trim()) return; }
    void act(() => setSampleTaskState(id, t.id, state, note), tx('تم تحديث المهمة'));
  };
  return (
    <div className="space-y-3 text-sm" data-testid="tasks-panel">
      {dialog}
      <div className="text-xs text-slate-500">{tx('إنجاز المهمة لا ينقل العينة بين المراحل؛ النقل من تبويب دورة العمل.')}</div>
      <table className="w-full"><thead><tr className="text-xs text-slate-500"><th className="text-start">{tx('المرحلة')}</th><th className="text-start">{tx('المسؤول')}</th><th className="text-start">{tx('الموعد')}</th><th className="text-start">{tx('الحالة')}</th><th /></tr></thead>
        <tbody>{d.tasks.map((t) => (<tr key={t.id} className="border-t"><td>{TASK_STAGE_LABELS[t.stage]}<div className="text-[10px] text-slate-400">{t.title}</div></td><td>{t.assignee_name ?? '—'}</td><td>{t.due_date ? fmtDate(t.due_date) : '—'}</td>
          <td>{TASK_STATE_LABELS[t.state]}{t.note ? <div className="text-[10px] text-slate-500">{t.note}</div> : null}</td>
          <td className="space-x-1 space-x-reverse text-xs">{['IN_PROGRESS', 'COMPLETED', 'NEEDS_REVISION', 'ON_HOLD', 'NOT_REQUIRED'].filter((x) => x !== t.state).map((x) => (
            <button key={x} type="button" className="rounded border px-1.5 py-0.5" data-testid={`task-${x}`} onClick={() => setState(t, x)}>{TASK_STATE_LABELS[x]}</button>))}</td></tr>))}
          {!d.tasks.length && <tr><td colSpan={5} className="py-4 text-center text-slate-400">{tx('لا مهام')}</td></tr>}</tbody></table>
      {canManage && <div className="grid grid-cols-4 gap-2 rounded-lg bg-slate-50 p-2">
        <select className={inputCls} value={stage} onChange={(e) => setStage(e.target.value)}>{Object.entries(TASK_STAGE_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
        <select className={inputCls} value={assignee} onChange={(e) => setAssignee(e.target.value)}><option value="">{tx('— المسؤول —')}</option>{users.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}</select>
        <DateInput className={inputCls} value={due} onChange={(e) => setDue(e.target.value)} />
        <button type="button" data-testid="task-add" className="rounded-lg bg-indigo-600 px-3 py-1.5 text-white" onClick={() => void act(async () => { await createSampleTask(id, { stage, title: title || undefined, assigneeUserId: assignee || null, dueDate: due || null }); setTitle(''); }, tx('أُسندت المهمة'))}>{tx('إسناد مهمة')}</button>
      </div>}
    </div>
  );
};

const MyTasksDialog: React.FC<{ onClose: () => void; onOpen: (sampleId: string) => void }> = ({ onClose, onOpen }) => {
  const [rows, setRows] = useState<MyTask[]>([]);
  useEffect(() => { void getMyTasks().then(setRows).catch(() => undefined); }, []);
  return (
    <Modal wide title={tx('مهامي')} onClose={onClose}>
      <table className="w-full text-sm" data-testid="my-tasks-table"><tbody>{rows.map((t) => (
        <tr key={t.id} className="cursor-pointer border-t hover:bg-slate-50" onClick={() => onOpen(t.sample_id)}>
          <td className="font-mono">{t.sample_no}</td><td>{t.party_name ?? '—'}</td><td>{TASK_STAGE_LABELS[t.stage]}</td><td>{TASK_STATE_LABELS[t.state]}</td>
          <td className={t.overdue ? 'font-bold text-rose-700' : ''}>{t.due_date ? fmtDate(t.due_date) : '—'}</td></tr>))}
        {!rows.length && <tr><td className="py-6 text-center text-slate-400">{tx('لا مهام مفتوحة')}</td></tr>}</tbody></table>
    </Modal>
  );
};

const ReportDialog: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const [r, setR] = useState<SampleReport | null>(null);
  useEffect(() => { void getSampleReport().then(setR).catch(() => undefined); }, []);
  const k = r?.kpi ?? {};
  const kpis: Array<[string, unknown]> = [[tx('إجمالي العينات'), k.total], [tx('مفتوحة'), k.open_count], [tx('متابعة متأخرة'), k.overdue_followup], [tx('معتمدة'), k.approved_count],
    [tx('معتمدة لم تُحوَّل'), k.approved_not_converted], [tx('محوّلة'), k.converted_count], [tx('نسبة التحويل %'), k.conversionRate], [tx('متوسط أيام حتى الاعتماد'), k.avgDaysToApproval ?? '—'], [tx('مهام متأخرة'), r?.overdueTasks]];
  return (
    <Modal wide title={tx('تقارير العينات')} onClose={onClose}>
      <div className="grid grid-cols-3 gap-2" data-testid="samples-report">{kpis.map(([l, v]) => (<div key={l} className="rounded-lg bg-slate-50 p-2"><div className="text-xs text-slate-500">{l}</div><div className="text-xl font-bold">{String(v ?? 0)}</div></div>))}</div>
      <h4 className="mb-1 mt-3 text-sm font-bold">{tx('حسب الحالة')}</h4>
      <div className="flex flex-wrap gap-2 text-xs">{(r?.byStatus ?? []).map((x) => <span key={x.status} className="rounded-full bg-slate-100 px-2 py-1">{STATUS_LABELS[x.status]}: <b>{x.n}</b></span>)}</div>
    </Modal>
  );
};

const BASIC_SPEC_COUNT = 13;
const SPEC_FIELDS: Array<[string, string]> = [
  ['fabric_type', 'نوع الخامة'], ['composition', 'التركيبة ونسبها'], ['warp_yarn', 'خيوط السدى'], ['weft_yarn', 'خيوط اللحمة'], ['yarn_counts', 'نمر الخيوط'],
  ['weave', 'نوع الحياكة'], ['density', 'كثافة السدى واللحمة'], ['width_raw', 'العرض الخام'], ['width_final', 'العرض النهائي'], ['gsm', 'الوزن GSM'],
  ['finishing', 'نوع التجهيز والتحضير'], ['pattern', 'الخطوط والكارو وأبعادها'], ['tech_notes', 'ملاحظات فنية'],
  // الملف الفني الموسّع (كلها اختيارية؛ المطلوب منها يُشتق من غرض العينة)
  ['reed_no', 'نمرة المشط (TARAK NO)'], ['reed_width', 'عرض المشط (TARAK ENİ) سم'], ['ends_per_dent', 'عدد الخيوط في السن'], ['warp_density', 'كثافة السدى (خيط/سم)'], ['warp_ends', 'إجمالي خيوط السدى'], ['selvedge', 'عدد خيوط الحاشية'],
  ['weft_density', 'كثافة اللحمة (ضربة/سم) ATKI SIKLIĞI'], ['pick_length', 'طول اللحمة ATKI BOYU'], ['gsm_raw', 'الوزن الخام GSM'], ['weight_raw_m', 'وزن المتر الخام (غ)'], ['weight_final_m', 'وزن المتر النهائي (غ)'],
  ['shrink_warp', 'الانكماش المتوقع — طولي %'], ['shrink_weft', 'الانكماش المتوقع — عرضي %'], ['target_values', 'القيم المستهدفة'], ['theoretical_values', 'القيم النظرية'], ['measured_values', 'القيم المقاسة فعلياً'],
  ['warp_report', 'راپور السدى (ÇÖZGÜ RAPORU)'], ['weft_report', 'راپور اللحمة (ATKI RAPORU)'],
];

const DetailDrawer: React.FC<{ id: string; canManage: boolean; canEditFile: boolean; onClose: () => void }> = ({ id, canManage, canEditFile, onClose }) => {
  const { showToast } = useToast();
  const navigate = useNavigate();
  const [d, setD] = useState<SampleDetail | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [tab, setTab] = useState<'overview' | 'file' | 'branches' | 'tasks' | 'flow' | 'contacts' | 'custody' | 'history'>('overview');
  const reload = useCallback(async () => { try { setLoadError(null); setD(await getSample(id)); } catch (e) { const m = msg(e); setLoadError(m); showToast({ type: 'error', message: m }); } }, [id, showToast]);
  const holdLive = useLiveRefreshUnlessEditing(['samples', 'orders', 'production'], () => void reload());
  useEffect(() => { void reload(); }, [reload]);
  const act = async (fn: () => Promise<unknown>, ok: string) => { try { await fn(); showToast({ type: 'success', message: ok }); await reload(); } catch (e) { showToast({ type: 'error', message: msg(e) }); } };
  if (loadError) return <Modal title={tx('تعذر تحميل العينة')} onClose={onClose}><div className="text-sm text-rose-600">{loadError}</div></Modal>;
  if (!d) return <Modal title={tx('العينة')} onClose={onClose}><div className="text-sm text-slate-500">{tx('جارٍ التحميل…')}</div></Modal>;
  const s = d.sample;
  const versions = Array.isArray(d.versions) ? d.versions : [];
  const orders = Array.isArray(d.orders) ? d.orders : [];
  const cur = versions.length > 0 ? versions[versions.length - 1] : undefined;
  const closed = ['CONVERTED', 'ARCHIVED'].includes(s.status);
  const editable = canEditFile && !closed && cur?.customer_decision === 'PENDING';
  return (
    <Modal wide title={`${s.sample_no} — ${s.material_name || 'عينة'} · ${STATUS_LABELS[s.status] ?? s.status}`} onClose={onClose}>
      <div className="mb-3 flex flex-wrap items-center gap-2 text-xs text-slate-500">
        <span className="font-mono">{s.barcode}</span><span>{s.party_name ?? '—'}</span><span>{SOURCE_LABELS[s.source_kind] ?? s.source_kind}</span>
        <select data-testid="sample-print" className="rounded border px-1 py-0.5" value="" onChange={(e) => { if (e.target.value) void printSampleDocument(d, e.target.value as SampleDoc); }}>
          <option value="">{tx('طباعة…')}</option>{(Object.keys(SAMPLE_DOC_LABELS) as SampleDoc[]).map((k) => <option key={k} value={k}>{SAMPLE_DOC_LABELS[k]}</option>)}</select>
        <select data-testid="sample-xlsx" className="rounded border px-1 py-0.5" value="" onChange={(e) => { const k = e.target.value as SampleXlsxDoc; if (k) void downloadSampleXlsx(id, k).catch((er) => showToast({ type: 'error', message: msg(er) })); }}>
          <option value="">{tx('تصدير Excel…')}</option>{(Object.keys(SAMPLE_XLSX_LABELS) as SampleXlsxDoc[]).map((k) => <option key={k} value={k}>{tx(SAMPLE_XLSX_LABELS[k])}</option>)}</select>
        <select data-testid="sample-share" className="rounded border px-1 py-0.5" value="" onChange={(e) => {
          const t = sampleShareText(d);
          if (e.target.value === 'wa') window.open(whatsappShareUrl(t), '_blank', 'noopener');
          else if (e.target.value === 'mail') window.location.href = emailShareUrl(`${tx('عينة')} ${s.sample_no}`, t);
        }}><option value="">{tx('مشاركة…')}</option><option value="wa">{tx('واتساب')}</option><option value="mail">{tx('بريد إلكتروني')}</option></select>
        {orders.map((o) => <button key={o.id} type="button" className="text-indigo-700 underline" onClick={() => navigate(`/orders?order=${o.id}`)}>طلبية {o.order_no}</button>)}
      </div>
      <div className="mb-3 flex gap-2 border-b">{([['overview', tx('نظرة عامة')], ['file', tx('الملف الفني والإصدارات')], ['branches', tx('التفرعات')], ['tasks', tx('المهام')], ['flow', tx('دورة العمل')], ['contacts', tx('التواصل والمتابعة')], ['custody', tx('العهدة والمكان')], ['history', tx('السجل')]] as const).map(([k, l]) => (
        <button key={k} type="button" onClick={() => setTab(k)} className={`px-3 py-2 text-sm font-bold ${tab === k ? 'border-b-2 border-indigo-600 text-indigo-700' : 'text-slate-500'}`}>{l}</button>))}</div>
      {tab === 'overview' && (
        <div className="grid gap-2 text-sm md:grid-cols-2" data-testid="sample-overview">
          {([
            [tx('الحالة'), STATUS_LABELS[s.status]], [tx('العميل'), s.party_name ?? '—'], [tx('الخامة'), s.material_name || '—'],
            [tx('الأغراض'), (s.purposes ?? []).map((p: string) => PURPOSE_LABELS[p] ?? p).join('، ') || '—'],
            [tx('الإصدار الحالي'), cur ? `V${cur.version_no}` : '—'], [tx('الإصدار المعتمد'), versions.find((v) => v.id === s.approved_version_id) ? `V${versions.find((v) => v.id === s.approved_version_id)!.version_no}` : '—'],
            [tx('عدد الألوان'), String((cur?.colors ?? []).length)], [tx('مسؤول المتابعة'), s.follow_up_name ?? '—'],
            [tx('موعد المتابعة'), s.follow_up_date ? fmtDate(s.follow_up_date) : '—'], [tx('الإنجاز المتوقع'), s.expected_date ? fmtDate(s.expected_date) : '—'],
            [tx('مكان العينة'), s.storage_location || '—'], [tx('الحائز الحالي'), s.holder_name ?? s.holder_department ?? '—'],
            [tx('المراحل المطلوبة'), (s.required_stages ?? []).length ? (s.required_stages ?? []).map((x: string) => `${STAGE_LABELS[x] ?? x}${(s.done_stages ?? []).includes(x) ? ' ✓' : ''}`).join('، ') : '—'],
            [tx('الطلبيات المرتبطة'), orders.length ? orders.map((o) => o.order_no).join('، ') : '—'],
          ] as Array<[string, string]>).map(([k, v]) => (<div key={k} className="rounded-lg bg-slate-50 p-2"><div className="text-xs text-slate-500">{k}</div><div className="font-bold">{v}</div></div>))}
          {s.description && <div className="rounded-lg bg-slate-50 p-2 md:col-span-2"><div className="text-xs text-slate-500">{tx('الوصف والملاحظات')}</div>{s.description}</div>}
        </div>)}
      {tab === 'file' && <div onClickCapture={(e) => { if (editable && (e.target as Element).closest('button')) holdLive(); }}><VersionPanel d={d} editable={editable} act={act} id={id} /></div>}
      {tab === 'branches' && <BranchesPanel d={d} canManage={canManage && !closed} act={act} id={id} />}
      {tab === 'tasks' && <TasksPanel d={d} canManage={canManage && !closed} act={act} id={id} />}
      {tab === 'flow' && <FlowPanel d={d} canManage={canManage} closed={closed} act={act} id={id} onOrder={(oid) => navigate(`/orders?order=${oid}`)} />}
      {tab === 'contacts' && <ContactsPanel d={d} canManage={canManage} closed={closed} act={act} id={id} />}
      {tab === 'custody' && <CustodyPanel d={d} canManage={canManage} act={act} id={id} />}
      {tab === 'history' && (
        <ul className="space-y-1 text-sm">{d.events.map((e) => (
          <li key={e.id} className="rounded border border-slate-200 p-2"><b>{EVENT_LABELS[e.event_type] ?? e.event_type}</b>{e.to_status ? ` : ${STATUS_LABELS[e.from_status ?? ''] ?? e.from_status ?? ''} ← ${STATUS_LABELS[e.to_status]}` : ''}
            {e.note ? ` — ${e.note}` : ''}<div className="text-xs text-slate-500">{fmtDateTime(new Date(e.created_at))} · {e.user_name ?? '—'}</div></li>))}</ul>)}
    </Modal>
  );
};

type Act = (fn: () => Promise<unknown>, ok: string) => Promise<void>;

const VersionPanel: React.FC<{ d: SampleDetail; editable: boolean; act: Act; id: string }> = ({ d, editable, act, id }) => {
  const { ask, dialog } = usePromptDialog();
  const [vno, setVno] = useState(d.versions.length);
  const v = d.versions.find((x) => x.version_no === vno) ?? d.versions[d.versions.length - 1];
  const isCurrent = v.version_no === d.versions.length;
  const canEdit = editable && isCurrent;
  const [spec, setSpec] = useState<Record<string, string>>({});
  const [warp, setWarp] = useState<YarnRow[]>([]); const [weft, setWeft] = useState<YarnRow[]>([]);
  const [atts, setAtts] = useState<Array<{ url: string; name?: string; kind?: 'IMAGE' | 'DRAWING' }>>([]);
  const [fin, setFin] = useState<Array<{ service: string; notes: string }>>([]);
  const [colors, setColors] = useState('');
  const [qa, setQa] = useState('');
  const [qaNotes, setQaNotes] = useState('');
  const [cost, setCost] = useState(''); const [price, setPrice] = useState(''); const [cur, setCur] = useState('USD');
  useEffect(() => {
    setSpec(Object.fromEntries(SPEC_FIELDS.map(([k]) => [k, String(v.spec[k] ?? '')])));
    setWarp(toYarnRows(v.spec.warp)); setWeft(toYarnRows(v.spec.weft));
    setAtts(v.attachments ?? []);
    setFin(Array.isArray(v.spec.finishing_services) ? (v.spec.finishing_services as Array<Record<string, unknown>>).map((r) => ({ service: String(r.service ?? ''), notes: String(r.notes ?? '') })) : []);
    setColors(v.colors.map((c) => [c.name, c.code ?? '', c.qty ?? ''].join(', ')).join('\n'));
    setQa(v.qa_result ?? ''); setQaNotes(v.qa_notes ?? '');
    setCost(v.cost_amount ?? ''); setPrice(v.price_amount ?? ''); setCur(v.cost_currency ?? v.price_currency ?? 'USD');
  }, [v.id, v.spec, v.colors, v.qa_result, v.qa_notes, v.cost_amount, v.price_amount, v.cost_currency, v.price_currency]);
  const save = () => act(() => updateSampleVersion(id, v.id, {
    spec: { ...Object.fromEntries(Object.entries(spec).filter(([, x]) => x !== '')), warp: fromYarnRows(warp), weft: fromYarnRows(weft), finishing_services: fin.filter((r) => r.service.trim()).map((r) => ({ service: r.service.trim(), notes: r.notes.trim() || undefined })) },
    colors: colors.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => { const [name, code, qty] = l.split(/[\t,;]/).map((x) => x.trim()); return { name: name ?? '', code: code || undefined, qty: qty ? Number(qty) : undefined }; }),
    attachments: atts, qaResult: qa || null, qaNotes: qaNotes || null,
    ...(d.canSeeCost && cost !== '' ? { costAmount: Number(cost), costCurrency: cur } : {}), ...(d.canSeePrice && price !== '' ? { priceAmount: Number(price), priceCurrency: cur } : {}),
  }), 'تم حفظ الإصدار');
  return (
    <div className="space-y-3 text-sm">
      {dialog}
      <div className="flex flex-wrap items-center gap-2">
        {d.versions.map((x) => <button key={x.id} type="button" onClick={() => setVno(x.version_no)} className={`rounded-full border px-3 py-1 text-xs font-bold ${x.version_no === v.version_no ? 'border-indigo-600 bg-indigo-50 text-indigo-700' : 'text-slate-600'}`}>
          V{x.version_no}{d.sample.approved_version_id === x.id ? tx(' ✓ معتمد') : ''}{x.customer_decision === 'REJECTED' ? ' ✗' : ''}</button>)}
        {editable && <button type="button" data-testid="new-version-btn" className="mr-auto rounded-lg border border-indigo-300 px-3 py-1 text-xs text-indigo-700" onClick={async () => {
          const r = await ask(tx('سبب التعديل المطلوب (إصدار جديد)')); if (r?.trim()) void act(() => createSampleVersion(id, r.trim()), tx('تم إنشاء إصدار جديد')); }}>{tx('+ إصدار جديد')}</button>}
      </div>
      {v.reason && <div className="rounded bg-amber-50 p-2 text-xs">{tx('سبب هذا الإصدار:')} {v.reason}</div>}
      {!isCurrent && <div className="rounded bg-slate-100 p-2 text-xs">{tx('إصدار سابق للقراءة فقط.')}</div>}
      <div className="grid grid-cols-2 gap-2">{SPEC_FIELDS.slice(0, BASIC_SPEC_COUNT).map(([k, l]) => (
        <label key={k}>{l}<input disabled={!canEdit} className={inputCls} value={spec[k] ?? ''} onChange={(e) => setSpec((p) => ({ ...p, [k]: e.target.value }))} /></label>))}</div>
      <details className="rounded-lg border p-2" data-testid="extended-tech" open={SPEC_FIELDS.slice(BASIC_SPEC_COUNT).some(([k]) => (spec[k] ?? '') !== '')}>
        <summary className="cursor-pointer text-xs font-bold text-slate-600">{tx('الملف الفني الموسّع (المشط، الكثافة، الانكماش، القيم المستهدفة والمقاسة، الراپورات) — اختياري')}</summary>
        <div className="mt-2 grid grid-cols-2 gap-2">{SPEC_FIELDS.slice(BASIC_SPEC_COUNT).map(([k, l]) => (
          <label key={k}>{l}{k.endsWith('_report') || k.endsWith('_values') ? <textarea disabled={!canEdit} rows={2} className={inputCls} value={spec[k] ?? ''} onChange={(e) => setSpec((p) => ({ ...p, [k]: e.target.value }))} />
            : <input disabled={!canEdit} className={inputCls} value={spec[k] ?? ''} onChange={(e) => setSpec((p) => ({ ...p, [k]: e.target.value }))} />}</label>))}</div>
      </details>
      <div className="grid gap-2 md:grid-cols-2">
        <YarnTable testId="warp-table" title={tx('السدى (WARP / ÇÖZGÜ)')} densityLabel={tx('عدد الخيوط/كثافة')} perRepeatLabel={tx('عدد الخيوط في الراپور')} rows={warp} disabled={!canEdit} onChange={setWarp} />
        <YarnTable testId="weft-table" title={tx('اللحمة (WEFT / ATKI)')} densityLabel={tx('الكثافة (بيكات)')} perRepeatLabel={tx('عدد الضربات في الراپور')} rows={weft} disabled={!canEdit} onChange={setWeft} />
      </div>
      <fieldset className="rounded-lg border p-2" data-testid="finishing-services"><legend className="px-1 text-xs font-bold text-slate-600">{tx('خدمات التجهيز')}</legend>
        {fin.map((r, i) => (<div key={i} className="mb-1 flex gap-2">
          <input disabled={!canEdit} className={inputCls} placeholder={tx('الخدمة (صباغة، تحضير، كاليندر…)')} value={r.service} onChange={(e) => setFin((p) => p.map((x, j) => (j === i ? { ...x, service: e.target.value } : x)))} />
          <input disabled={!canEdit} className={inputCls} placeholder={tx('ملاحظات')} value={r.notes} onChange={(e) => setFin((p) => p.map((x, j) => (j === i ? { ...x, notes: e.target.value } : x)))} />
          {canEdit && <button type="button" className="text-rose-600" onClick={() => setFin((p) => p.filter((_, j) => j !== i))}>✕</button>}</div>))}
        {canEdit && <button type="button" className="text-xs text-indigo-700" onClick={() => setFin((p) => [...p, { service: '', notes: '' }])}>{tx('+ إضافة خدمة')}</button>}
      </fieldset>
      <fieldset className="rounded-lg border p-2" data-testid="sample-attachments"><legend className="px-1 text-xs font-bold text-slate-600">{tx('الصور والرسومات')}</legend>
        <div className="flex flex-wrap gap-2">{atts.map((a, i) => (<div key={i} className="relative">
          <img src={a.url} alt={a.name ?? ''} className="h-20 w-20 rounded border object-cover" /><div className="text-center text-[10px] text-slate-500">{a.kind === 'DRAWING' ? tx('رسم') : tx('صورة')}</div>
          {canEdit && <button type="button" className="absolute -top-1 -right-1 rounded-full bg-rose-600 px-1 text-xs text-white" onClick={() => setAtts((p) => p.filter((_, j) => j !== i))}>✕</button>}</div>))}</div>
        {canEdit && atts.length < 20 && (['IMAGE', 'DRAWING'] as const).map((kind) => (
          <label key={kind} className="mt-1 ms-2 inline-block cursor-pointer text-xs text-indigo-700">{kind === 'IMAGE' ? tx('+ صورة') : tx('+ رسم/مخطط')}
            <input type="file" accept="image/*" className="hidden" data-testid={`attach-${kind}`} onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (!f) return;
              void compressOrderLineImage(f).then((r) => setAtts((p) => [...p, { url: r.dataUrl, name: f.name, kind }])).catch(() => window.alert(tx('تعذر قراءة الصورة'))); }} /></label>))}
      </fieldset>
      <div className="block">الألوان والكميات<ColorsTable disabled={!canEdit} value={colors} onChange={setColors} /></div>
      <div className="grid grid-cols-3 gap-2">
        <label>{tx('نتيجة الفحص')}<select disabled={!canEdit} className={inputCls} value={qa} onChange={(e) => setQa(e.target.value)}><option value="">—</option><option value="PASS">{tx('ناجح')}</option><option value="CONDITIONAL">{tx('بشرط')}</option><option value="FAIL">{tx('راسب')}</option></select></label>
        <label className="col-span-2">{tx('ملاحظات الفحص')}<input disabled={!canEdit} className={inputCls} value={qaNotes} onChange={(e) => setQaNotes(e.target.value)} /></label>
        {d.canSeeCost && <label>{tx('التكلفة')}<input disabled={!canEdit} type="number" className={inputCls} value={cost} onChange={(e) => setCost(e.target.value)} /></label>}
        {d.canSeePrice && <label>{tx('سعر البيع')}<input disabled={!canEdit} type="number" className={inputCls} value={price} onChange={(e) => setPrice(e.target.value)} /></label>}
        {d.canSeeMargin && v.margin_pct !== undefined && <div className="rounded bg-emerald-50 p-2 text-xs" data-testid="margin-box">{tx('هامش الربح')}: <b>{v.margin_amount}</b> ({v.margin_pct}%)</div>}
        {(d.canSeeCost || d.canSeePrice) && <label>{tx('العملة')}<input disabled={!canEdit} className={inputCls} value={cur} onChange={(e) => setCur(e.target.value.toUpperCase())} /></label>}
      </div>
      {v.customer_decision !== 'PENDING' && <div className="rounded bg-slate-50 p-2 text-xs">{tx('القرار')}: {v.customer_decision}{v.decision_note ? ` — ${v.decision_note}` : ''}</div>}
      {canEdit && <div className="flex justify-end"><button type="button" data-testid="save-version-btn" onClick={() => void save()} className="rounded-lg bg-indigo-600 px-4 py-2 font-medium text-white">{tx('حفظ الإصدار')}</button></div>}
    </div>
  );
};

const ConvertDialog: React.FC<{ d: SampleDetail; id: string; onClose: () => void; onOrder: (id: string) => void }> = ({ d, id, onClose, onOrder }) => {
  const { showToast } = useToast();
  const approved = d.versions.find((v) => v.id === d.sample.approved_version_id) ?? d.versions[d.versions.length - 1];
  const colors = (approved.colors ?? []) as SampleColor[];
  const [qty, setQty] = useState<string[]>(colors.map((c) => (c.qty ? String(c.qty) : '')));
  const [delivery, setDelivery] = useState('');
  const [partial, setPartial] = useState(false);
  const [notes, setNotes] = useState('');
  const [busy, setBusy] = useState(false);
  const [key] = useState(() => (typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `k${Date.now()}${Math.random().toString(36).slice(2)}`));
  const total = qty.reduce((a, x) => a + (Number(x) > 0 ? Number(x) : 0), 0);
  const go = async () => {
    if (busy) return;
    const items = qty.map((x, colorIndex) => ({ colorIndex, qty: Number(x) })).filter((x) => x.qty > 0);
    if (!items.length) { showToast({ type: 'error', message: tx('حدد كمية واحدة على الأقل') }); return; }
    setBusy(true);
    try {
      const r = await convertSampleToOrder(id, { items, expectedDate: delivery || null, partial, notes: notes.trim() || null, idempotencyKey: key });
      showToast({ type: 'success', message: `${tx(r.duplicate ? 'الطلبية أُنشئت سابقاً' : 'أُنشئت طلبية (مسودة) من العينة')} ${r.orderNo}` });
      onClose(); onOrder(r.orderId);
    } catch (e) { showToast({ type: 'error', message: msg(e) }); setBusy(false); }
  };
  return (
    <Modal title={`${tx('تحويل إلى طلبية')} — V${approved.version_no}`} onClose={onClose}>
      <div className="space-y-3 text-sm">
        <div className="text-xs text-slate-500">{tx('العميل')}: {d.sample.party_name} · {tx('الإصدار المعتمد')} V{approved.version_no}</div>
        {colors.length === 0 ? <div className="text-amber-700">{tx('لا ألوان في الإصدار المعتمد')}</div> : (
          <table className="w-full"><thead><tr className="text-xs text-slate-500"><th className="text-start">{tx('اللون')}</th><th className="text-start">{tx('الكمية (متر)')}</th></tr></thead>
            <tbody>{colors.map((c, i) => (<tr key={i}><td>{c.name} {c.code ? `(${c.code})` : ''}</td>
              <td><input type="number" min="0" className={inputCls} data-testid={`convert-qty-${i}`} value={qty[i]} onChange={(e) => setQty((p) => p.map((x, j) => (j === i ? e.target.value : x)))} /></td></tr>))}</tbody></table>)}
        <div className="font-bold">{tx('الإجمالي قبل التوزيع')}: {total}</div>
        <label className="block">{tx('موعد التسليم')}<DateInput className={inputCls} value={delivery} onChange={(e) => setDelivery(e.target.value)} /></label>
        <label className="flex items-center gap-2"><input type="checkbox" checked={partial} onChange={(e) => setPartial(e.target.checked)} />{tx('تنفيذ جزئي من الكمية المتاحة')}</label>
        <label className="block">{tx('ملاحظات')}<textarea rows={2} className={inputCls} value={notes} onChange={(e) => setNotes(e.target.value)} /></label>
        <div className="flex justify-end gap-2"><button type="button" onClick={onClose} className="rounded-lg border px-4 py-2">{tx('إلغاء')}</button>
          <button type="button" disabled={busy} data-testid="convert-confirm" onClick={() => void go()} className="rounded-lg bg-indigo-600 px-4 py-2 font-medium text-white disabled:opacity-50">{tx('إنشاء الطلبية (مسودة)')}</button></div>
      </div>
    </Modal>
  );
};

const FlowPanel: React.FC<{ d: SampleDetail; canManage: boolean; closed: boolean; act: Act; id: string; onOrder: (id: string) => void }> = ({ d, canManage, closed, act, id, onOrder }) => {
  const { ask, dialog } = usePromptDialog();
  const s = d.sample; const cur = d.versions[d.versions.length - 1];
  const move = (status: string, extra: { note?: string; skip?: string[]; followUpDate?: string | null } = {}) => act(() => changeSampleStatus(id, { status, ...extra }), 'تم نقل العينة');
  const [convertOpen, setConvertOpen] = useState(false);
  const missing = s.required_stages.filter((x: string) => !s.done_stages.includes(x) && !s.skipped_stages.includes(x));
  return (
    <div className="space-y-3 text-sm">
      {dialog}
      <div className="flex flex-wrap gap-1">{s.required_stages.length ? s.required_stages.map((x: string) => (
        <span key={x} className={`rounded-full px-2 py-0.5 text-xs font-bold ${s.done_stages.includes(x) ? 'bg-emerald-100 text-emerald-800' : s.skipped_stages.includes(x) ? 'bg-slate-200 text-slate-600' : 'bg-amber-100 text-amber-800'}`}>
          {STAGE_LABELS[x]} {s.done_stages.includes(x) ? '✓' : s.skipped_stages.includes(x) ? tx('(متخطاة)') : tx('(مطلوبة)')}</span>)) : <span className="text-slate-500">{tx('لا مراحل إلزامية — حدّد الأغراض لاشتقاقها.')}</span>}</div>
      {canManage && s.status === 'DRAFT' && (
        <button type="button" data-testid="submit-sample" className="rounded-lg bg-indigo-600 px-4 py-2 text-white" onClick={() => void act(() => submitSample(id), tx('سُجّلت العينة وأُرسلت'))}>{tx('تسجيل وإرسال')}</button>)}
      {canManage && ['APPROVED', 'CONVERTED'].includes(s.status) && (
        <div className="rounded-lg bg-slate-50 p-2 text-xs text-slate-600">{tx('العينة معتمدة: لا يمكن تغيير مرحلتها. للتعديل أنشئ إصداراً جديداً (V2) من تبويب الملف الفني، أو أعد الفتح بسبب وصلاحية.')}
          <button type="button" data-testid="reopen-btn" className="ms-2 text-amber-700 underline" onClick={async () => { const why = await ask(tx('سبب إعادة فتح العينة المعتمدة')); if (why?.trim()) void act(() => reopenSample(id, why.trim()), tx('أُعيد فتح العينة')); }}>{tx('إعادة فتح…')}</button></div>)}
      {canManage && !closed && !['DRAFT', 'APPROVED'].includes(s.status) && (
        <div className="space-y-2">
          <div className="flex flex-wrap gap-2">{['TECH_REVIEW', 'COSTING', 'QUOTED', 'TRIAL', 'QC', 'AWAITING_DECISION', 'NO_RESPONSE', 'ARCHIVED'].filter((x) => x !== s.status).map((x) => (
            <button key={x} type="button" className="rounded-lg border px-3 py-1.5 hover:bg-slate-50" data-testid={`move-${x}`} onClick={async () => {
              if (x === 'NO_RESPONSE') { const dt = await ask(tx('موعد المتابعة (يوم/شهر/سنة)')); const iso = dt ? parseDmy(dt) : null; if (dt && !iso) window.alert(tx('تاريخ غير صالح')); else if (iso) void move(x, { followUpDate: iso }); } else void move(x);
            }}>{STATUS_LABELS[x]}</button>))}</div>
          {missing.length > 0 && <button type="button" className="text-xs text-amber-700 underline" onClick={async () => {
            const why = await ask(`${tx('تخطي المراحل الإلزامية')} (${missing.map((m: string) => STAGE_LABELS[m]).join('، ')}) — ${tx('اكتب السبب')}`);
            if (why?.trim()) void move('AWAITING_DECISION', { skip: missing, note: why.trim() }); }}>{tx('تخطي المراحل الإلزامية المتبقية بسبب مسجّل…')}</button>}
          {cur.customer_decision === 'PENDING' && (
            <div className="flex flex-wrap gap-2 rounded-lg bg-slate-50 p-2">
              <span className="self-center text-xs text-slate-500">{tx('قرار الإصدار V')}{cur.version_no}:</span>
              <button type="button" data-testid="decide-approve" className="rounded-lg bg-emerald-600 px-3 py-1.5 text-white" onClick={() => void act(() => decideSampleVersion(id, cur.id, { decision: 'APPROVED' }), tx('تم الاعتماد'))}>{tx('اعتماد')}</button>
              <button type="button" className="rounded-lg bg-amber-500 px-3 py-1.5 text-white" onClick={async () => { const n = await ask(tx('التعديلات المطلوبة')); if (n?.trim()) void act(() => decideSampleVersion(id, cur.id, { decision: 'REVISION', note: n.trim() }), tx('سُجّل طلب التعديل')); }}>{tx('طلب تعديل')}</button>
              <button type="button" className="rounded-lg bg-rose-600 px-3 py-1.5 text-white" onClick={async () => { const n = await ask(tx('سبب الرفض')); if (n?.trim()) void act(() => decideSampleVersion(id, cur.id, { decision: 'REJECTED', note: n.trim() }), tx('سُجّل الرفض')); }}>{tx('رفض')}</button>
            </div>)}
        </div>)}
      {canManage && ['APPROVED', 'CONVERTED'].includes(s.status) && s.customer_id && (
        <button type="button" data-testid="convert-btn" className="rounded-lg bg-indigo-600 px-4 py-2 text-white" onClick={() => setConvertOpen(true)}>
          إنشاء طلبية من العينة المعتمدة (مسودة)</button>)}
      {['APPROVED'].includes(s.status) && !s.customer_id && <div className="text-xs text-amber-700">{tx('لا يمكن التحويل: العينة لعميل محتمل غير مسجّل — سجّله كعميل ثم اربطه بالعينة.')}</div>}
      {convertOpen && <ConvertDialog d={d} id={id} onClose={() => setConvertOpen(false)} onOrder={onOrder} />}
      <p className="text-xs text-slate-500">{tx('الاعتماد الفني لا يعني موافقة العميل على الشراء؛ الطلبية تُنشأ كمسودة وتُرسل للمرش بعد إضافة الكميات والمواعيد.')}</p>
    </div>
  );
};

const OUTCOME_LABELS: Record<string, string> = lazyLabels({ APPROVED: 'موافقة', REJECTED: 'رفض', REVISION: 'طلب تعديل', NO_RESPONSE: 'لا رد', INQUIRY: 'استفسار', OTHER: 'أخرى' });
const CHANNEL_LABELS: Record<string, string> = lazyLabels({ PHONE: 'هاتف', WHATSAPP: 'واتساب', VISIT: 'زيارة', EMAIL: 'بريد', OTHER: 'أخرى' });

const ContactsPanel: React.FC<{ d: SampleDetail; canManage: boolean; closed: boolean; act: Act; id: string }> = ({ d, canManage, closed, act, id }) => {
  const s = d.sample;
  const today = todayYmd();
  const [on, setOn] = useState(today); const [channel, setChannel] = useState('PHONE'); const [outcome, setOutcome] = useState('NO_RESPONSE');
  const [note, setNote] = useState(''); const [next, setNext] = useState(''); const [ver, setVer] = useState('');
  const [rs, setRs] = useState(''); const [why, setWhy] = useState('');
  const overdue = Boolean(s.follow_up_date) && String(s.follow_up_date).slice(0, 10) < today && !closed;
  return (
    <div className="space-y-3 text-sm" data-testid="contacts-panel">
      <div className={`rounded-lg p-2 ${overdue ? 'bg-rose-50 text-rose-800' : 'bg-slate-50'}`}>
        {tx('موعد المتابعة القادم:')} <b>{s.follow_up_date ? fmtDate(s.follow_up_date) : '—'}</b>{overdue && <span className="mr-2 font-bold">{tx('(متأخر)')}</span>}
        {' · '}{tx('المسؤول:')} <b>{s.follow_up_name ?? '—'}</b>
        {s.converted_order_no && <span className="mr-2">{tx('· الطلبية الناتجة:')} <b>{s.converted_order_no}</b></span>}
      </div>
      {canManage && !closed && (
        <div className="space-y-2 rounded-lg border border-slate-200 p-2">
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <label>{tx('تاريخ التواصل')}<DateInput className={inputCls} value={on} max={today} onChange={(e) => setOn(e.target.value)} /></label>
            <label>{tx('الوسيلة')}<select className={inputCls} value={channel} onChange={(e) => setChannel(e.target.value)}>{Object.entries(CHANNEL_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
            <label>{tx('النتيجة')}<select data-testid="contact-outcome" className={inputCls} value={outcome} onChange={(e) => setOutcome(e.target.value)}>{Object.entries(OUTCOME_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
            <label>{tx('موعد المتابعة القادم')}<DateInput className={inputCls} value={next} min={on} onChange={(e) => setNext(e.target.value)} /></label>
          </div>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            <label className="sm:col-span-2">{tx('ملاحظات')}<input className={inputCls} value={note} onChange={(e) => setNote(e.target.value)} /></label>
            <label>{tx('عرض السعر / الإصدار')}<select className={inputCls} value={ver} onChange={(e) => setVer(e.target.value)}><option value="">{tx('— بدون —')}</option>{d.versions.map((v) => <option key={v.id} value={v.id}>V{v.version_no}</option>)}</select></label>
          </div>
          <button type="button" data-testid="contact-save" className="rounded-lg bg-indigo-600 px-3 py-1.5 text-white"
            onClick={() => void act(async () => { await addSampleContact(id, { contactedOn: on, channel, outcome, note: note.trim() || null, nextFollowUpDate: next || null, versionId: ver || null }); setNote(''); setNext(''); }, tx('سُجّل التواصل'))}>{tx('تسجيل تواصل')}</button>
          <div className="flex flex-wrap items-end gap-2 border-t pt-2">
            <label>{tx('إعادة جدولة المتابعة إلى')}<DateInput className={inputCls} value={rs} onChange={(e) => setRs(e.target.value)} /></label>
            <label className="flex-1">{tx('السبب (إلزامي)')}<input className={inputCls} value={why} onChange={(e) => setWhy(e.target.value)} /></label>
            <button type="button" data-testid="contact-reschedule" disabled={!rs || !why.trim()} className="rounded-lg border px-3 py-1.5 disabled:opacity-50"
              onClick={() => void act(async () => { await rescheduleSampleFollowUp(id, { nextFollowUpDate: rs, reason: why.trim() }); setRs(''); setWhy(''); }, tx('أُعيدت جدولة المتابعة'))}>{tx('إعادة جدولة')}</button>
          </div>
        </div>)}
      <ul className="space-y-1">{d.contacts.map((c: SampleContact) => (
        <li key={c.id} className={`rounded border p-2 ${c.kind === 'RESCHEDULE' ? 'border-amber-200 bg-amber-50' : 'border-slate-200'}`}>
          {c.kind === 'RESCHEDULE'
            ? <span><b>{tx('إعادة جدولة')}</b> {c.previousFollowUpDate ? fmtDate(c.previousFollowUpDate) : '—'} ← {fmtDate(c.nextFollowUpDate)}</span>
            : <span><b>{OUTCOME_LABELS[c.outcome ?? ''] ?? c.outcome}</b> · {fmtDate(c.contactedOn)}{c.channel ? ` · ${CHANNEL_LABELS[c.channel] ?? c.channel}` : ''}{c.versionNo ? ` · ${tx('عرض/إصدار')} V${c.versionNo}` : ''}{c.nextFollowUpDate ? ` · ${tx('المتابعة القادمة')} ${fmtDate(c.nextFollowUpDate)}` : ''}</span>}
          {c.note && <div className="text-slate-700">{c.note}</div>}
          <div className="text-xs text-slate-500">{c.contactUserName ?? ''} · {fmtDateTime(new Date(c.createdAt))}</div>
        </li>))}
        {d.contacts.length === 0 && <li className="text-slate-500">{tx('لا يوجد تواصل مسجّل بعد.')}</li>}</ul>
    </div>
  );
};

const CustodyPanel: React.FC<{ d: SampleDetail; canManage: boolean; act: Act; id: string }> = ({ d, canManage, act, id }) => {
  const s = d.sample;
  const [dept, setDept] = useState(''); const [loc, setLoc] = useState(''); const [note, setNote] = useState('');
  return (
    <div className="space-y-3 text-sm">
      <div className="rounded-lg bg-slate-50 p-2">{tx('المكان الحالي:')} <b>{s.storage_location ?? '—'}</b> {tx('· القسم/المستلم:')} <b>{s.holder_department ?? s.holder_name ?? '—'}</b>
        {s.must_return && <span className="mr-2 rounded bg-amber-100 px-2 text-xs">{tx('مطلوب إعادتها —')} {s.return_status === 'RETURNED' ? tx('أُعيدت') : tx('لم تُعد بعد')}</span>}</div>
      {canManage && (
        <div className="grid grid-cols-3 gap-2">
          <label>{tx('القسم المستلم')}<input className={inputCls} value={dept} onChange={(e) => setDept(e.target.value)} /></label>
          <label>{tx('المكان')}<input className={inputCls} value={loc} onChange={(e) => setLoc(e.target.value)} /></label>
          <label>{tx('ملاحظة')}<input className={inputCls} value={note} onChange={(e) => setNote(e.target.value)} /></label>
          <div className="col-span-3 flex gap-2">
            <button type="button" className="rounded-lg bg-indigo-600 px-3 py-1.5 text-white" onClick={() => void act(() => moveSampleCustody(id, { toDepartment: dept || null, toLocation: loc || null, note: note || null }), tx('سُجّل نقل العينة'))}>{tx('تسجيل انتقال')}</button>
            {s.must_return && s.return_status !== 'RETURNED' && <button type="button" className="rounded-lg border px-3 py-1.5" onClick={() => void act(() => moveSampleCustody(id, { returned: true, note: note || null }), tx('سُجّلت إعادتها للعميل'))}>{tx('تمت إعادتها للعميل')}</button>}
          </div>
        </div>)}
      <ul className="space-y-1">{d.custody.map((m) => <li key={m.id} className="rounded border p-2">{m.to_department ?? ''} {m.to_location ?? ''} {m.note ?? ''}<div className="text-xs text-slate-500">{fmtDateTime(new Date(m.created_at))}</div></li>)}</ul>
    </div>
  );
};
