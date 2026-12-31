import { SmartPartySearch } from '../../components/SmartPartySearch';
import { useLiveRefresh } from '../../lib/liveSync';
import { useBranchPricingCurrency } from '../../hooks/useDefaultCurrency';
import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { CheckSquare, ChevronDown, ChevronUp, FileDown, FileSpreadsheet, Info, MoreHorizontal, Plus, Printer, RotateCcw, Search, X, XCircle } from 'lucide-react';
import {
  BASIS_LABEL, changeBillingService, createDirectInvoice, getServiceInvoiceDetail, listCatalogServices, createInvoices, excludeBilling, getOpeningBalance, listBilling, listBillingRolls, listInvoices, listSupplierServicesApi, priceBilling, putToothCounts, UNIT_LABEL, voidInvoice,
  type BillingLine, type BillingRoll, type CatalogService, type PricingUnit, type ServiceInvoice, type ServiceInvoiceDetail, type SoldCostPolicy, type SupplierServiceLink,
} from '../../lib/api/externalMfgApi';
import { fetchMe, type AuthUser } from '../../lib/api/authApi';
import { canMatrix } from '../../lib/api/checkImagesApi';
import { ExternalBillingAddServiceModal } from '../../components/purchases/ExternalBillingAddServiceModal';
import { ServiceInvoiceEditModal } from '../../components/statements/ServiceInvoiceEditModal';
import { SUPPORTED_CURRENCIES } from '../../lib/currency';
import { DateInput } from '../../components/common/DateInput';
import { dueTotals, excelBillingDocs, getBillingOrientation, pdfBillingDocs, printBillingDocs, setBillingOrientation, type BillingExportDoc, type BillingExportMode, type BillingOrientation } from '../../lib/externalBillingExport';
import { useScreenState } from '../../lib/navState';
import { todayYmd, toYmd } from '../../lib/businessDate';
import { distinctInvoiceNo, maySameInvoice, postedInvoiceWithNo } from '../../lib/supplierInvoiceNo';

const nf = (n: unknown, d = 2) => (n == null ? '—' : Number(n).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }));
const STATUS: Record<string, { t: string; c: string }> = { PENDING: { t: 'بانتظار التسعير', c: 'bg-amber-100 text-amber-800 border border-amber-200' }, PRICED: { t: 'مسعّر', c: 'bg-sky-100 text-sky-800 border border-sky-200' }, INVOICED: { t: 'مفوتر', c: 'bg-emerald-100 text-emerald-800 border border-emerald-200' }, EXCLUDED: { t: 'مستبعد', c: 'bg-slate-200 text-slate-700 border border-slate-300' } };
const LEGACY_STATUS: Record<string, string> = { UNBILLED: 'غير مفوترة', PARTIAL: 'مفوترة جزئياً', FULL: 'مفوترة بالكامل', UNKNOWN: 'غير معروفة' };
/** اختلاف يستدعي مراجعة المحاسب: الخدمة المعتمدة ≠ المسجّلة عند الاستلام، أو المسجّلة عند الإرسال (إن عُرفت) ≠ عند الاستلام. */
const hasDiff = (l: BillingLine) => !!l.approved_service_id || (!!l.sent_service_name && !!l.received_service_name && l.sent_service_name !== l.received_service_name);
interface Edit { price: string; cur: string; qty: string; reason: string; save: boolean }

/** مركز تسعير وفوترة المصنعية الخارجية: الاستلامات المخزنية المعتمدة غير المفوترة، تسعير كل خدمة بشكل مستقل، ثم الفوترة (XI...). */
/** تاريخ فاتورة المورد المقترح: أحدث تاريخ استلام للبنود، ولا يتجاوز اليوم. */
function receiptDateOf(ls: BillingLine[]): string {
  const latest = ls.map((l) => l.receipt_date || toYmd(l.received_at || l.sent_date)).filter(Boolean).sort().at(-1);
  const today = todayYmd();
  return latest && latest < today ? latest : today;
}

/** تنبيه قبل الاعتماد: الرقم مستعمل في فاتورة مرحّلة لهذا المورد، مع رقم مميّز جاهز إن كانت هذه دفعة أخرى. */
const UsedNumberNotice = ({ invoices, supplierId, no, totals, onUse }: { invoices: ServiceInvoice[]; supplierId: string; no: string; totals: Array<[string, number]>; onUse: (no: string) => void }) => {
  const currencies = totals.map(([c]) => c);
  const used = postedInvoiceWithNo(invoices, supplierId, no, currencies);
  if (!used) return null;
  const maySame = maySameInvoice(used, totals);
  const next = distinctInvoiceNo(invoices, supplierId, no, currencies);
  return <div role="status" data-testid="used-invoice-no" className="space-y-2 rounded-lg border border-amber-300 bg-amber-50 p-2 text-xs font-bold text-amber-900">
    <p>الرقم «{no.trim()}» مستعمل في الفاتورة <span className="font-mono">{used.invoice_no}</span>{used.supplier_invoice_date ? ` بتاريخ ${used.supplier_invoice_date.slice(0, 10)}` : ''} بمبلغ {nf(used.total)} {used.currency_code}.</p>
    {maySame
      ? <p>راجع أنها ليست الفاتورة نفسها: {used.source === 'DIRECT' ? 'الموجودة فاتورة مستقلة غير مربوطة باستلام' : 'الإجمالي هو نفسه'}. إن كانت دفعة أخرى فعلاً فاكتب رقمها بنفسك.</p>
      : <>
        <p className="font-normal">إذا كانت هذه دفعة أخرى فاكتب رقم إذنها، أو إذا جاءت على الورقة نفسها فاستعمل رقماً مميّزاً:</p>
        <button type="button" className="rounded border border-amber-400 bg-white px-2 py-1 font-bold" onClick={() => onUse(next)}>استعمل <bdi className="font-mono">{next}</bdi></button>
      </>}
  </div>;
};

export const ExternalBilling = () => {
  const branch = useBranchPricingCurrency();
  const [params] = useSearchParams();
  const statusParamRaw = String(params.get('status') ?? '').trim().toUpperCase();
  const validStatusParam = ['PENDING', 'PRICED', 'INVOICED', 'EXCLUDED'].includes(statusParamRaw) ? statusParamRaw : '';
  const [lines, setLines] = useState<BillingLine[]>([]), [invoices, setInvoices] = useState<ServiceInvoice[]>([]);
  const [status, setStatus] = useState(validStatusParam), [search, setSearch] = useState(''), [supplierId, setSupplierId] = useState('');
  const [edit, setEdit] = useState<Record<string, Edit>>({}), [sel, setSel] = useState<Set<string>>(new Set());
  const [inv, setInv] = useState({ no: '', date: '', notes: '', attachments: '', ack: false, ackOpening: false });
  const [, setOpening] = useState<Array<{ currency: string; balance: number }>>([]);
  const [tooth, setTooth] = useState<Record<string, string>>({});
  const [tab, setTab] = useScreenState<'lines' | 'invoices' | 'direct'>('tab', 'lines'), [err, setErr] = useState(''), [ok, setOk] = useState(''), [busy, setBusy] = useState(false);
  useEffect(() => {
    if (validStatusParam) {
      setStatus(validStatusParam);
      setTab('lines');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [validStatusParam]);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [showInfo, setShowInfo] = useState(false);
  const [openMenuKey, setOpenMenuKey] = useState<string | null>(null);
  const [catalog, setCatalog] = useState<CatalogService[]>([]);
  const [svcEdit, setSvcEdit] = useState<{ line: BillingLine; serviceId: string; reason: string } | null>(null);
  const [openInv, setOpenInv] = useState<string | null>(null), [invDetail, setInvDetail] = useState<ServiceInvoiceDetail | null>(null);
  // إلغاء الخدمة/اعتماد وترحيل/تفاصيل الأتواب/التصدير
  const [currentUser, setCurrentUser] = useState<AuthUser | null>(null);
  useEffect(() => { void fetchMe().then(setCurrentUser).catch(() => setCurrentUser(null)); }, []);
  const canAddSvc = canMatrix(currentUser, 'external.billing', 'edit');
  const canReviseInv = canMatrix(currentUser, 'external.invoice_edit', 'edit');
  const [addSvcDlg, setAddSvcDlg] = useState<{ jobId: string; batchId: string | null } | null>(null);
  const [editInvId, setEditInvId] = useState<string | null>(null);
  const [cancelDlg, setCancelDlg] = useState<{ line: BillingLine; reason: string } | null>(null);
  const [approveDlg, setApproveDlg] = useState<{ key: string; no: string; date: string; notes: string; dType: 'FIXED' | 'PERCENT'; dVal: string; tType: 'FIXED' | 'PERCENT'; tVal: string; soldPolicy: SoldCostPolicy; ack: boolean; ackOpening: boolean; needUnknown?: string; needOpening?: string } | null>(null);
  const [created, setCreated] = useState<Array<{ id: string; invoiceNo: string; total: number; currency: string }>>([]);
  const [docSel, setDocSel] = useState<Set<string>>(new Set()), [expMode, setExpMode] = useState<BillingExportMode>('SUMMARY'), [ori, setOri] = useState<BillingOrientation>(() => getBillingOrientation());
  const [rollsByDoc, setRollsByDoc] = useState<Record<string, BillingRoll[]>>({}), [rollsOpen, setRollsOpen] = useState<Set<string>>(new Set());
  useEffect(() => { void listCatalogServices().then((r) => setCatalog(r.filter((c) => c.is_active))).catch(() => setCatalog([])); }, []);
  useEffect(() => {
    if (!openMenuKey) return;
    const onDocClick = (e: MouseEvent) => {
      if (!(e.target as HTMLElement | null)?.closest?.('[data-menu-container]')) setOpenMenuKey(null);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpenMenuKey(null); };
    document.addEventListener('click', onDocClick);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('click', onDocClick); document.removeEventListener('keydown', onKey); };
  }, [openMenuKey]);
  const load = useCallback(async () => {
    setErr('');
    try { setLines(await listBilling({ status, search, supplierId })); setInvoices(await listInvoices(supplierId || undefined)); } catch (e) { setErr(e instanceof Error ? e.message : 'تعذّر التحميل'); }
  }, [status, search, supplierId]);
  useLiveRefresh(['external', 'suppliers', 'accounts', 'pricing'], () => void load());
  useEffect(() => { const t = setTimeout(() => void load(), 250); return () => clearTimeout(t); }, [load]);

  // تجميع على مستوى مستند الاستلام (دفعة الاستلام)؛ لا تُدمج مستندات استلام مستقلة لمجرد تبعيتها لإرسالية واحدة.
  const docKey = (l: BillingLine) => l.batch_id ?? `job:${l.job_id}`;
  const groups = useMemo(() => {
    const m = new Map<string, BillingLine[]>();
    for (const l of lines) (m.get(docKey(l)) ?? m.set(docKey(l), []).get(docKey(l))!).push(l);
    return [...m.entries()].map(([key, ls]) => {
      const f = ls[0];
      const st = new Set(ls.map((x) => x.status));
      const pricing = ls.every((x) => x.status === 'PENDING') ? 'بانتظار التسعير' : ls.some((x) => x.status === 'PENDING') ? 'مسعّرة جزئياً' : 'مسعّرة';
      const billing = ls.every((x) => x.status === 'INVOICED') ? 'مفوترة' : ls.some((x) => x.status === 'INVOICED') ? 'مفوترة جزئياً' : ls.every((x) => x.status === 'EXCLUDED') ? 'مستبعدة' : 'غير مفوترة';
      return { key, ls, f, pricing: st.has('PENDING') || st.has('PRICED') || st.has('INVOICED') ? pricing : 'مستبعدة', billing, materials: new Set(ls.map((x) => x.fabric_item_id ?? x.item_name ?? '')).size, diffs: ls.filter((x) => hasDiff(x)).length };
    });
  }, [lines]);
  // الوصول من إشعار: ?job=&batch= يفتح مستند الاستلام مباشرة
  const jobParam = params.get('job'), batchParam = params.get('batch');
  useEffect(() => {
    if (!jobParam || !lines.length) return;
    // دفعة محددة، أو (بلا دفعة) كل مستندات الاستلام التابعة لهذه المصنعية
    const keys = new Set(lines.filter((l) => (batchParam ? l.batch_id === batchParam : l.job_id === jobParam)).map(docKey));
    if (keys.size) setOpen((o) => new Set([...o, ...keys]));
  }, [jobParam, batchParam, lines]);
  const toggleDoc = (k: string) => setOpen((o) => { const n = new Set(o); if (n.has(k)) n.delete(k); else n.add(k); return n; });
  const toggleInvoice = async (id: string) => {
    if (openInv === id) { setOpenInv(null); setInvDetail(null); return; }
    setOpenInv(id); setInvDetail(null);
    try { setInvDetail(await getServiceInvoiceDetail(id)); } catch (e) { setErr(e instanceof Error ? e.message : 'تعذّر تحميل الفاتورة'); }
  };
  const priceGroup = (ls: BillingLine[]) => act(() => priceBilling(ls.filter((l) => l.status === 'PENDING' || l.status === 'PRICED').map((l) => { const e = ed(l); const q = Number(e.qty); return { id: l.id, unitPrice: Number(e.price), currencyCode: e.cur, ...(q !== l.billable_qty ? { billableQty: q, overrideReason: e.reason } : {}), saveAsSupplierPrice: e.save }; })), 'تم تسعير بنود المستند');
  const saveServiceChange = () => svcEdit && act(async () => { await changeBillingService({ lineId: svcEdit.line.id, serviceId: svcEdit.serviceId, reason: svcEdit.reason.trim() }); setSvcEdit(null); }, 'اعتُمدت الخدمة المصححة وحُدِّث السعر المقترح — أعد تسعير البند. لم يتغير المخزون.');
  const suppliers = useMemo(() => [...new Map(lines.map((l) => [l.supplier_id, l.supplier_name])).entries()], [lines]);
  const ed = (l: BillingLine): Edit => edit[l.id] ?? { price: l.unit_price != null ? String(l.unit_price) : l.suggested_price != null ? String(l.suggested_price) : '', cur: branch.locked ? branch.currency : (l.currency_code ?? l.suggested_currency ?? branch.currency), qty: String(l.billable_qty), reason: l.override_reason ?? '', save: false };
  const setE = (l: BillingLine, p: Partial<Edit>) => setEdit((e) => ({ ...e, [l.id]: { ...ed(l), ...p } }));
  const act = async (fn: () => Promise<unknown>, msg: string) => { setBusy(true); setErr(''); setOk(''); try { await fn(); if (msg) setOk(msg); setEdit({}); await load(); window.dispatchEvent(new Event('clotex:pricing-queue-changed')); } catch (e) { setErr(e instanceof Error ? e.message : 'تعذّر التنفيذ'); } finally { setBusy(false); } };
  const priceable = lines.filter((l) => l.status === 'PENDING' || l.status === 'PRICED');
  const priceSel = () => act(() => priceBilling(priceable.filter((l) => sel.has(l.id)).map((l) => { const e = ed(l); const q = Number(e.qty); return { id: l.id, unitPrice: Number(e.price), currencyCode: e.cur, ...(q !== l.billable_qty ? { billableQty: q, overrideReason: e.reason } : {}), saveAsSupplierPrice: e.save }; })), 'تم تسعير البنود المحددة');
  const selected = lines.filter((l) => sel.has(l.id));
  const invoicable = selected.filter((l) => l.status === 'PRICED');
  const totals = useMemo(() => { const m = new Map<string, number>(); for (const l of invoicable) m.set(l.currency_code!, (m.get(l.currency_code!) ?? 0) + Number(l.total)); return [...m]; }, [invoicable]);
  // تاريخ الفاتورة المقترح = أحدث تاريخ استلام للبنود المحددة، لا يوم التسعير.
  const invDate = inv.date || receiptDateOf(invoicable);
  const oneSupplier = new Set(invoicable.map((l) => l.supplier_id)).size === 1;
  const unknownLegacy = invoicable.some((l) => l.legacy_billing_status === 'UNKNOWN');
  const hasLegacy = invoicable.some((l) => l.job_kind === 'LEGACY_RECEIPT');
  const invSupplier = invoicable[0]?.supplier_id;
  useEffect(() => { setOpening([]); if (hasLegacy && invSupplier) void getOpeningBalance(invSupplier).then(setOpening).catch(() => setOpening([])); }, [hasLegacy, invSupplier]);
  const toggle = (id: string) => setSel((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const createInv = () => act(async () => { const r = await createInvoices({ supplierId: invoicable[0].supplier_id, supplierInvoiceNo: inv.no, supplierInvoiceDate: invDate, lineIds: invoicable.map((l) => l.id), notes: inv.notes || undefined, attachments: inv.attachments.split('\n').map((x) => x.trim()).filter(Boolean), acknowledgeUnknownBilling: inv.ack, acknowledgeOpeningBalance: inv.ackOpening }); setSel(new Set()); setInv({ no: '', date: '', notes: '', attachments: '', ack: false, ackOpening: false }); setOk(`أُنشئت ${r.length} فاتورة: ${r.map((x) => `${x.invoiceNo} (${nf(x.total)} ${x.currency}) — محمَّل على تكلفة الأتواب ${nf(x.capitalized)} والباقي مصروف ${nf(x.expensed)}`).join(' · ')}`); }, '');

  const fetchRolls = async (g: { key: string; f: BillingLine }) => {
    if (rollsByDoc[g.key]) return rollsByDoc[g.key];
    const r = await listBillingRolls(g.f.job_id, g.f.batch_id ?? null); setRollsByDoc((m) => ({ ...m, [g.key]: r })); return r;
  };
  const toggleRolls = async (g: { key: string; f: BillingLine }) => {
    if (rollsOpen.has(g.key)) { setRollsOpen((o) => { const n = new Set(o); n.delete(g.key); return n; }); return; }
    try { await fetchRolls(g); setRollsOpen((o) => new Set(o).add(g.key)); } catch (e) { setErr(e instanceof Error ? e.message : 'تعذّر تحميل الأتواب'); }
  };
  const runExport = async (kind: 'print' | 'pdf' | 'excel', gs: typeof groups) => {
    if (!gs.length) { setErr('حدّد مستنداً واحداً على الأقل للتصدير'); return; }
    setBusy(true); setErr('');
    try {
      const docs: BillingExportDoc[] = [];
      for (const g of gs) docs.push({ key: g.key, lines: g.ls, rolls: expMode === 'DETAILED' ? await fetchRolls(g) : undefined });
      if (kind === 'print') { if (!printBillingDocs(docs, expMode, ori)) setErr('اسمح بالنوافذ المنبثقة للطباعة'); }
      else if (kind === 'pdf') await pdfBillingDocs(docs, expMode, ori);
      else excelBillingDocs(docs, expMode);
    } catch (e) { setErr(e instanceof Error ? e.message : 'تعذّر التصدير'); } finally { setBusy(false); }
  };
  const exportTargets = docSel.size > 0 ? groups.filter((x) => docSel.has(x.key)) : groups;
  const exportBtns = (gs: typeof groups) => (
    <div className="inline-flex flex-wrap items-center gap-1.5" data-testid="billing-export">
      {docSel.size > 0 && (
        <span className="inline-flex items-center gap-1 rounded-full bg-indigo-50 px-2 py-1 text-[11px] font-bold text-indigo-700 border border-indigo-200">
          {docSel.size} محدد
          <button type="button" aria-label="مسح تحديد التصدير" onClick={() => setDocSel(new Set())} className="text-indigo-500 hover:text-indigo-900"><X className="h-3 w-3" /></button>
        </span>
      )}
      <select aria-label="نوع التقرير" className="h-8 rounded-lg border border-slate-200 bg-slate-50 px-2 text-xs font-medium text-slate-700 focus:border-indigo-400 focus:outline-none" value={expMode} onChange={(e) => setExpMode(e.target.value as BillingExportMode)}>
        <option value="SUMMARY">مختصر</option>
        <option value="DETAILED">تفصيلي (بالأتواب)</option>
      </select>
      <select aria-label="اتجاه الصفحة" className="h-8 rounded-lg border border-slate-200 bg-slate-50 px-2 text-xs font-medium text-slate-700 focus:border-indigo-400 focus:outline-none" value={ori} onChange={(e) => { const o = e.target.value as BillingOrientation; setOri(o); setBillingOrientation(o); }}>
        <option value="landscape">أفقي</option>
        <option value="portrait">عامودي</option>
      </select>
      <button type="button" disabled={busy || !gs.length} title="طباعة" className="inline-flex h-8 items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 text-xs font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-40" onClick={() => void runExport('print', gs)}>
        <Printer className="h-3.5 w-3.5" /><span>طباعة</span>
      </button>
      <button type="button" disabled={busy || !gs.length} title="تصدير PDF" className="inline-flex h-8 items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 text-xs font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-40" onClick={() => void runExport('pdf', gs)}>
        <FileDown className="h-3.5 w-3.5 text-rose-600" /><span>PDF</span>
      </button>
      <button type="button" disabled={busy || !gs.length} title="تصدير Excel" className="inline-flex h-8 items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 text-xs font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-40" onClick={() => void runExport('excel', gs)}>
        <FileSpreadsheet className="h-3.5 w-3.5 text-emerald-600" /><span>Excel</span>
      </button>
    </div>
  );
  const approvable = (g: { ls: BillingLine[] }) => g.ls.filter((l) => l.status === 'PENDING' || l.status === 'PRICED');
  const approveTotals = (g: { ls: BillingLine[] }) => { const m = new Map<string, number>(); for (const l of approvable(g)) { const e = ed(l); const t = Number(e.qty) * Number(e.price); if (Number.isFinite(t)) m.set(e.cur, (m.get(e.cur) ?? 0) + t); } return [...m]; };
  const approveBlock = (g: { ls: BillingLine[] }) => { const ls = approvable(g); if (!ls.length) return 'لا توجد بنود قابلة للاعتماد'; if (ls.some((l) => { const e = ed(l); return e.price === '' || !(Number(e.price) >= 0) || !(Number(e.qty) >= 0); })) return 'أكمل أسعار كل البنود أو ألغِ الخدمة الخاطئة'; return ''; };
  const approveDoc = () => approveDlg && (async () => {
    const g = groups.find((x) => x.key === approveDlg.key); if (!g) return;
    const ls = approvable(g);
    await act(async () => {
      await priceBilling(ls.map((l) => { const e = ed(l); const q = Number(e.qty); return { id: l.id, unitPrice: Number(e.price), currencyCode: e.cur, ...(q !== l.billable_qty ? { billableQty: q, overrideReason: e.reason } : {}), saveAsSupplierPrice: e.save }; }));
      let r: Awaited<ReturnType<typeof createInvoices>>;
      try { r = await createInvoices({ supplierId: g.f.supplier_id, supplierInvoiceNo: approveDlg.no.trim(), supplierInvoiceDate: approveDlg.date, lineIds: ls.map((l) => l.id), notes: approveDlg.notes || undefined, soldPolicy: approveDlg.soldPolicy, ...(Number(approveDlg.dVal) > 0 ? { discount: { type: approveDlg.dType, value: Number(approveDlg.dVal) } } : {}), ...(Number(approveDlg.tVal) > 0 ? { tax: { type: approveDlg.tType, value: Number(approveDlg.tVal) } } : {}), acknowledgeUnknownBilling: approveDlg.ack, acknowledgeOpeningBalance: approveDlg.ackOpening }); } catch (ex) {
        const m = ex instanceof Error ? ex.message : '';
        const parts = m.split(' | ');
        const pu = parts.find((x) => x.includes('غير معروفة')), po = parts.find((x) => x.includes('رصيد افتتاحي'));
        if (pu || po) { setApproveDlg((d) => (d ? { ...d, needUnknown: pu, needOpening: po === pu ? undefined : po } : d)); throw new Error('يلزم تأكيد المراجعة أدناه ثم أعد الاعتماد (يُحفظ التأكيد على المستند ولا يُطلب ثانية)'); }
        throw ex;
      }
      setCreated(r.map((x) => ({ id: x.id, invoiceNo: x.invoiceNo, total: x.total, currency: x.currency }))); setApproveDlg(null);
    }, 'اعتُمد التسعير ورُحِّل المستحق إلى فاتورة المورد وكشف حسابه');
  })();
  const openCreated = (id: string) => { setCreated([]); setTab('invoices'); void toggleInvoice(id); };
  const docActionBar = (g: (typeof groups)[number]) => {
    const due = dueTotals(g.ls);
    const priceableDoc = approvable(g);
    const blocked = approveBlock(g);
    const rolls = rollsByDoc[g.key];
    const allDocSelected = priceableDoc.length > 0 && priceableDoc.every((l) => sel.has(l.id));
    const menuOpen = openMenuKey === g.key;
    return (
      <div className="space-y-2 border-t border-slate-200 bg-slate-50/70 p-3 text-xs rounded-b-xl" data-testid="doc-action-bar">
        <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex flex-wrap items-center gap-2">
            <span className="rounded-lg bg-white border border-slate-200 px-2.5 py-1.5 font-bold text-slate-700">
              المستحق المعتمد: <b className="font-mono text-slate-900">{due.length ? due.map(([c, v]) => `${nf(v)} ${c}`).join(' + ') : '—'}</b>
            </span>
            {priceableDoc.length > 0 && (
              <span className="rounded-lg bg-indigo-50 border border-indigo-200 px-2.5 py-1.5 font-bold text-indigo-900">
                بعد التسعير الحالي: <b className="font-mono">{approveTotals(g).map(([c, v]) => `${nf(v)} ${c}`).join(' + ') || '—'}</b>
              </span>
            )}
            {blocked && priceableDoc.length > 0 && (
              <span className="text-[11px] text-amber-700 font-medium">{blocked}</span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={busy || !priceableDoc.length}
              data-testid="doc-save-pricing-btn"
              className="flex-1 sm:flex-none rounded-lg border border-indigo-300 bg-white px-3.5 py-2 text-xs font-black text-indigo-700 hover:bg-indigo-50 disabled:opacity-40"
              onClick={() => void priceGroup(g.ls)}
            >
              حفظ التسعير
            </button>
            <button
              type="button"
              disabled={busy || !!blocked}
              data-testid="doc-approve-invoice-btn"
              title={blocked || 'تسعير كل البنود ثم إنشاء فاتورة المورد وترحيلها لكشف الحساب'}
              className="flex-1 sm:flex-none rounded-lg bg-emerald-600 px-4 py-2 text-xs font-black text-white shadow-xs hover:bg-emerald-700 disabled:opacity-40"
              onClick={() => { setErr(''); setApproveDlg({ key: g.key, no: g.f.supplier_paper_no ?? '', date: receiptDateOf(priceableDoc), notes: '', dType: 'PERCENT', dVal: '', tType: 'PERCENT', tVal: '', soldPolicy: 'EXPENSE', ack: false, ackOpening: false }); }}
            >
              اعتماد وترحيل إلى فاتورة (XI)
            </button>
            <div className="relative" data-menu-container>
              <button
                type="button"
                data-testid="doc-more-actions-btn"
                aria-expanded={menuOpen}
                className={`inline-flex items-center gap-1 rounded-lg border px-3 py-2 text-xs font-bold transition ${menuOpen ? 'border-indigo-400 bg-indigo-50 text-indigo-800' : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'}`}
                onClick={() => setOpenMenuKey(menuOpen ? null : g.key)}
              >
                <MoreHorizontal className="h-3.5 w-3.5" />
                <span>خيارات إضافية</span>
                <ChevronDown className="h-3 w-3" />
              </button>
              {menuOpen && (
                <div
                  role="menu"
                  data-testid="doc-more-actions-menu"
                  className="absolute left-0 sm:left-0 bottom-full mb-1.5 z-30 min-w-[230px] rounded-xl border border-slate-200 bg-white p-1.5 shadow-xl"
                >
                  {canAddSvc && (
                    <button
                      type="button"
                      role="menuitem"
                      disabled={busy}
                      data-testid="doc-add-service-btn"
                      className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-right text-xs font-bold text-indigo-800 hover:bg-indigo-50 disabled:opacity-40"
                      onClick={() => { setOpenMenuKey(null); setAddSvcDlg({ jobId: g.f.job_id, batchId: g.f.batch_id ?? null }); }}
                    >
                      <Plus className="h-3.5 w-3.5" />
                      <span>إضافة خدمة</span>
                    </button>
                  )}
                  <button
                    type="button"
                    role="menuitem"
                    data-testid="doc-toggle-rolls-btn"
                    className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-right text-xs font-bold text-slate-700 hover:bg-slate-50"
                    onClick={() => { setOpenMenuKey(null); void toggleRolls(g); }}
                  >
                    {rollsOpen.has(g.key) ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
                    <span>{rollsOpen.has(g.key) ? 'إخفاء تفاصيل الأتواب والألوان' : 'تفاصيل الأتواب والألوان'}</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    data-testid="doc-select-all-btn"
                    className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-right text-xs font-bold text-slate-700 hover:bg-slate-50"
                    onClick={() => {
                      setOpenMenuKey(null);
                      setSel((x) => {
                        const n = new Set(x);
                        if (allDocSelected) g.ls.forEach((l) => n.delete(l.id));
                        else priceableDoc.forEach((l) => n.add(l.id));
                        return n;
                      });
                    }}
                  >
                    <CheckSquare className="h-3.5 w-3.5 text-indigo-600" />
                    <span>{allDocSelected ? 'إلغاء تحديد بنود المستند' : 'تحديد كل بنود المستند للفوترة'}</span>
                  </button>
                  {priceableDoc.length > 0 && (
                    <button
                      type="button"
                      role="menuitem"
                      disabled={busy}
                      data-testid="doc-exclude-legacy-btn"
                      className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-right text-xs font-bold text-rose-700 hover:bg-rose-50 disabled:opacity-40 border-t border-slate-100 mt-1 pt-2"
                      onClick={() => {
                        setOpenMenuKey(null);
                        const note = window.prompt('سبب الاستبعاد (مفوتر سابقاً بالبرنامج القديم مثلاً):');
                        if (note?.trim()) void act(() => excludeBilling(priceableDoc.map((l) => l.id), true, note.trim()), 'تم استبعاد البنود (مفوتر سابقاً)');
                      }}
                    >
                      <XCircle className="h-3.5 w-3.5" />
                      <span>استبعاد مفوتر سابقاً</span>
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
        {rollsOpen.has(g.key) && rolls && (
          <div className="overflow-auto rounded-lg border border-slate-200 bg-white" data-testid="doc-rolls">
            {(() => {
              const names = new Map(g.ls.map((l) => [l.fabric_item_id ?? '', l]));
              const by = new Map<string, BillingRoll[]>();
              for (const r of rolls) (by.get(r.item_id ?? '') ?? by.set(r.item_id ?? '', []).get(r.item_id ?? '')!).push(r);
              return [...by.entries()].map(([id, rs]) => {
                const l = names.get(id);
                return (
                  <div key={id} className="border-b last:border-b-0">
                    <div className="bg-slate-50 px-3 py-1.5 font-bold">
                      {l?.item_name ?? '—'} <span className="font-mono text-slate-500">دسان {l?.item_design_code || l?.item_code || '—'}</span> — {rs.length} توب · {nf(rs.reduce((a, r) => a + r.length_m, 0), 2)} م · {nf(rs.reduce((a, r) => a + (r.weight_kg ?? 0), 0), 2)} كغ
                    </div>
                    <table className="w-full">
                      <thead>
                        <tr className="text-slate-500">
                          <th className="p-1.5 text-right">اللون</th>
                          <th className="p-1.5 text-right">كود اللون</th>
                          <th className="p-1.5 text-right">الباركود</th>
                          <th className="p-1.5 text-right">الأمتار</th>
                          <th className="p-1.5 text-right">الوزن</th>
                          <th className="p-1.5" />
                        </tr>
                      </thead>
                      <tbody>
                        {rs.map((r) => (
                          <tr key={r.id} className="border-t">
                            <td className="p-1.5">{r.color_name ?? '—'}</td>
                            <td className="p-1.5 font-mono">{r.color_code ?? '—'}</td>
                            <td className="p-1.5 font-mono" dir="ltr">{r.barcode}</td>
                            <td className="p-1.5 font-mono">{nf(r.length_m, 2)}</td>
                            <td className="p-1.5 font-mono">{r.weight_kg != null ? nf(r.weight_kg, 2) : '—'}</td>
                            <td className="p-1.5">{r.defective ? <span className="rounded bg-rose-100 px-1 text-rose-700">معيب</span> : ''}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                );
              });
            })()}
            {!rolls.length && <div className="p-3 text-slate-500">لا أتواب مسجلة لهذا المستند.</div>}
          </div>
        )}
      </div>
    );
  };

  const rowOf = (l: BillingLine) => { const e = ed(l); const editable = l.status === 'PENDING' || l.status === 'PRICED'; const total = Number(e.qty) * Number(e.price); const diff = hasDiff(l); const ccyMismatch = editable && !branch.locked && e.cur !== branch.currency;
    return <tr key={l.id} data-testid="billing-line" className={`border-t border-slate-100 align-top transition ${l.status === 'EXCLUDED' ? 'opacity-60 bg-slate-50' : ''} ${diff ? 'bg-amber-50/70' : 'hover:bg-slate-50/60'} ${sel.has(l.id) ? 'bg-indigo-50/40' : ''}`}>
      <td className="p-2 text-center"><input type="checkbox" aria-label={`تحديد ${l.service_name}`} checked={sel.has(l.id)} onChange={() => toggle(l.id)} className="h-4 w-4 rounded border-slate-300 text-indigo-600" /></td>
      <td className="p-2"><b>{l.item_name ?? (l.origin === 'BILLING_ADDED' ? (l.scope_type === 'DOC' ? 'كامل المستند' : l.scope_type === 'COLOR' ? 'متعدد الخامات (حسب اللون)' : 'متعدد الخامات') : '—')}</b>{l.item_name ? <div className="mt-0.5 inline-block rounded bg-slate-100 px-1.5 font-mono text-[11px] font-bold text-slate-700" title="كود الدسان">دسان {l.item_design_code || l.item_code || '—'}</div> : null}</td>
      <td className="p-2">{l.sent_service_name ?? <span className="text-[10px] text-slate-500">{l.origin === 'BILLING_ADDED' ? 'أُضيفت بعد الاستلام' : l.sent_unknown_legacy ? 'غير معروف — برنامج قديم' : 'أُضيفت عند الاستلام'}</span>}</td>
      <td className="p-2">{l.origin === 'BILLING_ADDED'
        ? <div className="space-y-0.5 text-[10px]">
            <span className="inline-block rounded bg-indigo-100 px-1.5 py-0.5 font-bold text-indigo-800">مضافة بالفوترة</span>
            {l.is_manual_service && <span className="ms-1 inline-block rounded bg-slate-200 px-1 font-bold text-slate-700">يدوية</span>}
            {l.duplicate_confirmed && <span className="ms-1 inline-block rounded bg-amber-100 px-1 font-bold text-amber-800">تكرار مؤكَّد</span>}
            <div className="text-slate-600">{l.scope_type === 'DOC' ? 'كامل المستند' : l.scope_type === 'ITEM' ? 'خامة محددة' : l.scope_type === 'COLOR' ? `ألوان: ${l.selected_colors ?? '—'}` : `${l.roll_count_selected ?? 0} توب محدد`}{l.roll_count_selected ? ` (${l.roll_count_selected} توب)` : ''}</div>
            {l.selected_barcodes && <details className="text-[9px] text-slate-500"><summary className="cursor-pointer font-bold">الباركودات</summary><div className="font-mono" dir="ltr">{l.selected_barcodes}</div></details>}
            {l.added_reason && <div className="text-slate-500">السبب: {l.added_reason}</div>}
          </div>
        : (l.received_service_name ?? l.service_name)}</td>
      <td className="p-2"><b className={l.approved_service_id ? 'text-amber-800' : ''}>{l.billed_service_name ?? l.service_name}</b>{l.approved_service_id && <div className="text-[10px] text-amber-700" title={`${l.service_changed_by_name ?? ''} ${l.service_changed_at?.slice(0, 10) ?? ''}`}>مُصحَّحة محاسبياً: {l.service_change_reason}</div>}
        {editable && <button type="button" className="mt-1 block rounded border border-slate-200 bg-white px-1.5 py-0.5 text-[10px] font-bold text-indigo-700 hover:bg-indigo-50" onClick={() => setSvcEdit({ line: l, serviceId: '', reason: '' })}>تغيير الخدمة</button>}
        {diff && <div className="mt-1 rounded bg-amber-200 px-1 text-[10px] font-bold text-amber-900">اختلاف — راجع</div>}</td>
      <td className="p-2 text-center font-mono">{l.sent_qty != null ? nf(l.sent_qty, 1) : '—'}</td><td className="p-2 text-center font-mono">{nf(l.received_qty, 1)}</td><td className="p-2 text-center font-mono">{nf(l.accepted_qty, 1)}</td><td className="p-2 text-center font-mono text-rose-700">{nf(l.defective_qty, 1)}</td>
      <td className="p-2 text-center">{UNIT_LABEL[l.pricing_unit]}<div className="text-[10px] text-slate-500">{BASIS_LABEL[l.billing_basis]}</div></td>
      <td className="p-1.5">{editable ? <><input type="number" min="0" step="0.001" aria-label="الكمية المستحقة" className="w-20 rounded-lg border border-slate-200 p-1.5 font-mono" value={e.qty} onChange={(ev) => setE(l, { qty: ev.target.value })} />{Number(e.qty) !== l.billable_qty && <input placeholder="سبب الاختلاف (مطلوب)" className="mt-1 w-full rounded border border-amber-400 p-1" value={e.reason} onChange={(ev) => setE(l, { reason: ev.target.value })} />}</> : <span className="font-mono">{nf(l.billable_qty, 1)}</span>}</td>
      <td className="p-1.5 text-center font-mono">{l.suggested_price != null ? `${nf(l.suggested_price, 4)} ${l.suggested_currency ?? branch.currency}` : <span className="text-slate-400">{l.tooth_unit_price != null ? 'أدخل عدد السن' : 'لا سعر بالدليل'}</span>}
        {l.last_price && (
          <details className="mt-1 font-sans text-[10px]" data-testid="last-price">
            <summary className="cursor-pointer list-none">
              {editable && <button type="button" className={`rounded-full border px-2 py-0.5 font-bold ${l.last_price.sameItem ? 'border-indigo-300 bg-indigo-50 text-indigo-800' : 'border-amber-300 bg-amber-50 text-amber-800'}`} onClick={(e) => { e.preventDefault(); setE(l, { price: String(l.last_price!.price), cur: branch.locked ? branch.currency : l.last_price!.currency }); }}>آخر سعر {nf(l.last_price.price, 4)} {l.last_price.currency}{l.last_price.sameItem ? '' : ' *'}</button>} <span className="text-slate-500">▾</span>
            </summary>
            <div className="mt-1 rounded border bg-slate-50 p-1 text-slate-700">التاريخ: {l.last_price.date} · الفاتورة: {l.last_price.invoiceNo ?? '—'} · الخامة: {l.last_price.itemName ?? '—'} · الوحدة: {UNIT_LABEL[l.pricing_unit]}{l.last_price.sameItem ? '' : ' (خامة مختلفة، نفس الخدمة والمورد)'}</div>
          </details>
        )}
        {l.tooth_unit_price != null && l.fabric_item_id && (
          <div className="mt-1 rounded bg-indigo-50 p-1 font-sans text-[10px] text-indigo-900">
            سعر السن {nf(l.tooth_unit_price, 4)} × عدد السن
            {editable && (
              <div className="mt-1 flex items-center justify-center gap-1">
                <input type="number" min="0" step="0.01" aria-label="عدد السن" className="w-16 rounded border p-0.5 font-mono" value={tooth[l.id] ?? (l.tooth_count != null ? String(l.tooth_count) : '')} onChange={(ev) => setTooth((t) => ({ ...t, [l.id]: ev.target.value }))} />
                <button type="button" className="rounded border bg-white px-1 font-bold" onClick={() => void act(async () => { await putToothCounts(l.job_id, [{ fabricItemId: l.fabric_item_id as string, toothCount: Number(tooth[l.id] ?? l.tooth_count) || null }]); setTooth((t) => { const n = { ...t }; delete n[l.id]; return n; }); }, 'حُدِّث عدد السن وسعر المتر المقترح')}>حفظ</button>
              </div>
            )}
          </div>
        )}</td>
      <td className="p-1.5">{editable ? <><input type="number" min="0" step="0.0001" aria-label="السعر الفعلي" className="w-20 rounded-lg border border-slate-200 p-1.5 font-mono" value={e.price} onChange={(ev) => setE(l, { price: ev.target.value })} /><label className="mt-1 flex items-center gap-1 text-[10px] text-slate-600"><input type="checkbox" checked={e.save} onChange={(ev) => setE(l, { save: ev.target.checked })} />حفظه كسعر المورد</label></> : <span className="font-mono">{nf(l.unit_price, 4)}</span>}</td>
      <td className="p-1.5">{editable ? <div className="min-w-[78px]"><select aria-label="العملة" disabled={branch.locked} className={`w-full rounded-lg border p-1.5 font-mono text-xs font-bold ${ccyMismatch ? 'border-amber-400 bg-amber-50 text-amber-900' : branch.locked ? 'border-emerald-200 bg-emerald-50 text-emerald-900' : 'border-slate-200 bg-white text-slate-800'}`} value={e.cur} onChange={(ev) => setE(l, { cur: ev.target.value })}>{SUPPORTED_CURRENCIES.filter((c) => !branch.locked || c.code === branch.currency).map((c) => <option key={c.code}>{c.code}</option>)}</select>{ccyMismatch && <div data-testid="currency-mismatch-badge" className="mt-1 rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-bold text-amber-800 whitespace-nowrap">⚠️ مخالفة ({branch.currency})</div>}</div> : <span className="font-mono font-bold">{l.currency_code ?? branch.currency}</span>}</td>
      <td className="p-2 text-center font-mono font-bold text-slate-900">{editable ? (Number.isFinite(total) ? nf(total) : '—') : nf(l.total)}</td>
      <td className="p-2 text-[10px] text-slate-600">{l.override_reason && <div className="text-amber-700">كمية معدّلة: {l.override_reason}</div>}{l.exclude_note}{l.job_kind === 'LEGACY_RECEIPT' && <div>فوترة سابقة: <b className={l.legacy_billing_status === 'UNKNOWN' ? 'text-rose-700' : ''}>{LEGACY_STATUS[l.legacy_billing_status ?? ''] ?? '—'}</b></div>}</td>
      <td className="p-2 text-center"><span className={`inline-block rounded-full px-2 py-0.5 text-[10px] font-bold whitespace-nowrap ${STATUS[l.status].c}`}>{STATUS[l.status].t}</span>{l.invoice_no && <div className="mt-0.5 font-mono text-[10px] font-bold text-emerald-700">{l.invoice_no}</div>}
        {editable && <button type="button" disabled={busy} className="mt-1 block w-full rounded border border-rose-200 bg-rose-50 px-1.5 py-0.5 text-[10px] font-bold text-rose-700 hover:bg-rose-100" onClick={() => setCancelDlg({ line: l, reason: '' })}>إلغاء الخدمة</button>}
        {l.status === 'EXCLUDED' && <button type="button" disabled={busy} className="mt-1 block w-full rounded border bg-white px-1.5 py-0.5 text-[10px] font-bold text-indigo-700 hover:bg-indigo-50" onClick={() => void act(() => excludeBilling([l.id], false, ''), 'أُعيدت الخدمة للتسعير')}>استعادة الخدمة</button>}</td>
    </tr>; };

  const mobileCardOf = (l: BillingLine) => {
    const e = ed(l);
    const editable = l.status === 'PENDING' || l.status === 'PRICED';
    const total = Number(e.qty) * Number(e.price);
    const diff = hasDiff(l);
    const ccyMismatch = editable && !branch.locked && e.cur !== branch.currency;
    return (
      <div
        key={l.id}
        data-testid="billing-mobile-card"
        className={`space-y-2.5 p-3 text-xs transition ${l.status === 'EXCLUDED' ? 'opacity-60 bg-slate-50' : ''} ${diff ? 'bg-amber-50/70' : ''} ${sel.has(l.id) ? 'bg-indigo-50/40' : ''}`}
      >
        <div className="flex items-start justify-between gap-2">
          <div className="flex min-w-0 items-start gap-2">
            <input
              type="checkbox"
              aria-label={`تحديد ${l.service_name}`}
              checked={sel.has(l.id)}
              onChange={() => toggle(l.id)}
              className="mt-0.5 h-4 w-4 shrink-0 rounded border-slate-300 text-indigo-600"
            />
            <div className="min-w-0">
              <b className="block break-words text-slate-900">
                {l.item_name ?? (l.origin === 'BILLING_ADDED' ? (l.scope_type === 'DOC' ? 'كامل المستند' : l.scope_type === 'COLOR' ? 'متعدد الخامات (حسب اللون)' : 'متعدد الخامات') : '—')}
              </b>
              {l.item_name && (
                <span className="mt-0.5 inline-block rounded bg-slate-100 px-1.5 font-mono text-[10px] font-bold text-slate-700" title="كود الدسان">
                  دسان {l.item_design_code || l.item_code || '—'}
                </span>
              )}
            </div>
          </div>
          <div className="shrink-0 text-left">
            <span className={`inline-block rounded-full px-2 py-0.5 text-[10px] font-bold whitespace-nowrap ${STATUS[l.status].c}`}>{STATUS[l.status].t}</span>
            {l.invoice_no && <div className="mt-0.5 font-mono text-[10px] font-bold text-emerald-700">{l.invoice_no}</div>}
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-1.5 rounded-lg bg-slate-50 px-2.5 py-1.5 text-[11px]">
          <span>
            <span className="text-slate-500">الخدمة: </span>
            <b className={l.approved_service_id ? 'text-amber-800' : 'text-slate-900'}>{l.billed_service_name ?? l.service_name}</b>
            {diff && <span className="ms-1.5 rounded bg-amber-200 px-1 text-[10px] font-bold text-amber-900">اختلاف — راجع</span>}
          </span>
          {l.suggested_price != null && (
            <span className="font-mono text-[10px] font-semibold text-indigo-700">
              مقترح: {nf(l.suggested_price, 4)} {l.suggested_currency ?? branch.currency}
            </span>
          )}
        </div>

        <div className="grid grid-cols-2 gap-2">
          <div>
            <label className="mb-1 block text-[10px] font-bold text-slate-500">الكمية ({UNIT_LABEL[l.pricing_unit]})</label>
            {editable ? (
              <input
                type="number"
                min="0"
                step="0.001"
                aria-label="الكمية المستحقة"
                className="h-9 w-full rounded-lg border border-slate-200 bg-white px-2.5 font-mono text-xs font-bold"
                value={e.qty}
                onChange={(ev) => setE(l, { qty: ev.target.value })}
              />
            ) : (
              <div className="flex h-9 items-center rounded-lg border border-slate-100 bg-slate-50 px-2.5 font-mono text-xs font-bold text-slate-800">
                {nf(l.billable_qty, 1)}
              </div>
            )}
          </div>
          <div>
            <label className="mb-1 block text-[10px] font-bold text-slate-500">سعر الوحدة</label>
            {editable ? (
              <input
                type="number"
                min="0"
                step="0.0001"
                aria-label="السعر الفعلي"
                placeholder="0.00"
                className="h-9 w-full rounded-lg border border-indigo-300 bg-white px-2.5 font-mono text-xs font-bold focus:border-indigo-500 focus:outline-none"
                value={e.price}
                onChange={(ev) => setE(l, { price: ev.target.value })}
              />
            ) : (
              <div className="flex h-9 items-center rounded-lg border border-slate-100 bg-slate-50 px-2.5 font-mono text-xs font-bold text-slate-800">
                {nf(l.unit_price, 4)}
              </div>
            )}
          </div>
          <div>
            <label className="mb-1 block text-[10px] font-bold text-slate-500">العملة</label>
            {editable ? (
              <>
                <select
                  aria-label="العملة"
                  disabled={branch.locked}
                  className={`h-9 w-full rounded-lg border px-2 font-mono text-xs font-bold ${ccyMismatch ? 'border-amber-400 bg-amber-50 text-amber-900' : branch.locked ? 'border-emerald-200 bg-emerald-50 text-emerald-900' : 'border-slate-200 bg-white text-slate-800'}`}
                  value={e.cur}
                  onChange={(ev) => setE(l, { cur: ev.target.value })}
                >
                  {SUPPORTED_CURRENCIES.filter((c) => !branch.locked || c.code === branch.currency).map((c) => <option key={c.code}>{c.code}</option>)}
                </select>
                {ccyMismatch && (
                  <div data-testid="currency-mismatch-badge" className="mt-1 rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-bold text-amber-800">
                    ⚠️ مخالفة ({branch.currency})
                  </div>
                )}
              </>
            ) : (
              <div className="flex h-9 items-center rounded-lg border border-slate-100 bg-slate-50 px-2.5 font-mono text-xs font-bold text-slate-800">
                {l.currency_code ?? branch.currency}
              </div>
            )}
          </div>
          <div>
            <label className="mb-1 block text-[10px] font-bold text-slate-500">الإجمالي</label>
            <div className="flex h-9 items-center justify-between rounded-lg border border-emerald-200 bg-emerald-50/70 px-2.5 font-mono text-xs font-black text-emerald-950">
              <span>{editable ? (Number.isFinite(total) ? nf(total) : '—') : nf(l.total)}</span>
              <span className="text-[10px] font-bold text-emerald-700">{editable ? e.cur : (l.currency_code ?? branch.currency)}</span>
            </div>
          </div>
          {editable && Number(e.qty) !== l.billable_qty && (
            <div className="col-span-2">
              <input
                placeholder="سبب الاختلاف (مطلوب)"
                className="w-full rounded-lg border border-amber-400 bg-white px-2.5 py-1.5 text-[11px]"
                value={e.reason}
                onChange={(ev) => setE(l, { reason: ev.target.value })}
              />
            </div>
          )}
          {l.tooth_unit_price != null && l.fabric_item_id && (
            <div className="col-span-2 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-indigo-50 px-2.5 py-1.5 text-[10px] text-indigo-900">
              <span>سعر السن {nf(l.tooth_unit_price, 4)} × عدد السن</span>
              {editable && (
                <div className="flex items-center gap-1">
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    aria-label="عدد السن"
                    className="w-16 rounded border bg-white px-1.5 py-0.5 font-mono"
                    value={tooth[l.id] ?? (l.tooth_count != null ? String(l.tooth_count) : '')}
                    onChange={(ev) => setTooth((t) => ({ ...t, [l.id]: ev.target.value }))}
                  />
                  <button
                    type="button"
                    className="rounded border bg-white px-2 py-0.5 font-bold"
                    onClick={() => void act(async () => { await putToothCounts(l.job_id, [{ fabricItemId: l.fabric_item_id as string, toothCount: Number(tooth[l.id] ?? l.tooth_count) || null }]); setTooth((t) => { const n = { ...t }; delete n[l.id]; return n; }); }, 'حُدِّث عدد السن وسعر المتر المقترح')}
                  >
                    حفظ
                  </button>
                </div>
              )}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5 text-[11px]">
          <div className="flex flex-wrap items-center gap-2">
            {editable && (
              <label className="flex items-center gap-1.5 text-slate-600">
                <input type="checkbox" checked={e.save} onChange={(ev) => setE(l, { save: ev.target.checked })} />
                حفظه كسعر المورد
              </label>
            )}
            {editable && l.last_price && (
              <button
                type="button"
                className={`rounded-full border px-2 py-0.5 text-[10px] font-bold ${l.last_price.sameItem ? 'border-indigo-300 bg-indigo-50 text-indigo-800' : 'border-amber-300 bg-amber-50 text-amber-800'}`}
                onClick={() => setE(l, { price: String(l.last_price!.price), cur: branch.locked ? branch.currency : l.last_price!.currency })}
              >
                آخر سعر {nf(l.last_price.price, 4)} {l.last_price.currency}
              </button>
            )}
          </div>
          <div className="flex items-center gap-1.5">
            {editable && (
              <>
                <button
                  type="button"
                  className="rounded border border-slate-200 bg-white px-2 py-1 text-[10px] font-bold text-indigo-700 hover:bg-indigo-50"
                  onClick={() => setSvcEdit({ line: l, serviceId: '', reason: '' })}
                >
                  تغيير الخدمة
                </button>
                <button
                  type="button"
                  disabled={busy}
                  className="rounded border border-rose-200 bg-rose-50 px-2 py-1 text-[10px] font-bold text-rose-700 hover:bg-rose-100"
                  onClick={() => setCancelDlg({ line: l, reason: '' })}
                >
                  إلغاء الخدمة
                </button>
              </>
            )}
            {l.status === 'EXCLUDED' && (
              <button
                type="button"
                disabled={busy}
                className="rounded border bg-white px-2 py-1 text-[10px] font-bold text-indigo-700 hover:bg-indigo-50"
                onClick={() => void act(() => excludeBilling([l.id], false, ''), 'أُعيدت الخدمة للتسعير')}
              >
                استعادة الخدمة
              </button>
            )}
          </div>
        </div>
      </div>
    );
  };

  return <div className="mx-auto max-w-[1440px] space-y-3 pb-24 max-md:pl-8" dir="rtl">
    <header className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
      <div className="flex flex-wrap items-center gap-2">
        <h1 className="text-xl sm:text-2xl font-black text-slate-900">مركز تسعير وفوترة المصنعية الخارجية</h1>
        <span
          data-testid="branch-currency-pill"
          className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-bold border ${branch.locked ? 'border-emerald-200 bg-emerald-50 text-emerald-800' : 'border-indigo-200 bg-indigo-50 text-indigo-800'}`}
        >
          عملة الفرع: <b className="font-mono">{branch.currency}</b>{branch.locked ? ' (مقفلة)' : ''}
        </span>
        <button
          type="button"
          data-testid="billing-info-toggle"
          aria-label="معلومات التسعير والفوترة"
          aria-expanded={showInfo}
          onClick={() => setShowInfo((v) => !v)}
          className={`inline-flex h-7 w-7 items-center justify-center rounded-full border transition ${showInfo ? 'border-indigo-400 bg-indigo-50 text-indigo-700' : 'border-slate-200 bg-white text-slate-500 hover:bg-slate-50 hover:text-indigo-600'}`}
          title="تعليمات التسعير والفوترة"
        >
          <Info className="h-4 w-4" />
        </button>
      </div>
      <div className="flex flex-wrap gap-1 rounded-xl border border-slate-200 bg-slate-100/80 p-1">
        {([['lines', 'بنود الخدمات'], ['invoices', 'فواتير الخدمات (XI)'], ['direct', 'فاتورة مستقلة']] as const).map(([k, l]) => (
          <button
            key={k}
            type="button"
            onClick={() => setTab(k)}
            className={`rounded-lg px-3 py-1.5 text-xs font-black transition ${tab === k ? 'bg-indigo-600 text-white shadow-xs' : 'text-slate-600 hover:bg-white/80 hover:text-slate-900'}`}
          >
            {l}
          </button>
        ))}
      </div>
    </header>
    {showInfo && (
      <div data-testid="billing-info-box" className="flex items-start justify-between gap-2 rounded-xl border border-indigo-200 bg-indigo-50/70 px-3 py-2 text-xs text-indigo-950">
        <p>تظهر هنا الخدمات المنفذة بعد اعتماد الاستلام المخزني بكمياتها الفعلية دون إعادة إدخال. عدم اكتمال التسعير لا يمنع الاستلام المخزني، وتعديل الكمية المستحقة يتطلب سبباً ولا يغيّر الكمية المخزنية. عملة التسعير الافتراضية تتبع الفرع النشط (مصر: EGP مقفلة · سوريا وتركيا: USD).</p>
        <button type="button" aria-label="إغلاق المعلومة" onClick={() => setShowInfo(false)} className="text-indigo-500 hover:text-indigo-900"><X className="h-4 w-4" /></button>
      </div>
    )}
    {err && <div role="alert" className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-sm font-bold text-rose-700">{err}</div>}
    {ok && <div role="status" className="rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm font-bold text-emerald-700">{ok}</div>}

    {tab === 'lines' && <>
      <div data-testid="unified-billing-toolbar" className="flex flex-col gap-2 rounded-xl border border-slate-200 bg-white p-2.5 shadow-xs lg:flex-row lg:flex-wrap lg:items-center">
        <div className="flex min-w-0 flex-1 basis-[30rem] flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
          <div className="relative min-w-[min(100%,14rem)] flex-1">
            <Search className="pointer-events-none absolute right-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
            <input className="h-9 w-full rounded-lg border border-slate-200 bg-slate-50/60 pr-8 pl-2.5 text-xs focus:border-indigo-400 focus:bg-white focus:outline-none" placeholder="بحث: DS... / مصنعية / مورد / ورقة / خامة" value={search} onChange={(e) => setSearch(e.target.value)} />
          </div>
          <SmartPartySearch options={suppliers.map(([id, n]) => ({ id: String(id), name: String(n ?? '') }))} selectedId={supplierId} onSelect={(id: string) => { setSupplierId(id); }} placeholder="كل الموردين" className="w-full sm:w-52" />
          <select className="h-9 rounded-lg border border-slate-200 bg-slate-50/60 px-2.5 text-xs font-medium text-slate-700 focus:border-indigo-400 focus:bg-white focus:outline-none" aria-label="الحالة" value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="">كل الحالات</option>
            <option value="PENDING">بانتظار التسعير</option>
            <option value="PRICED">مسعّر غير مفوتر</option>
            <option value="INVOICED">مفوتر</option>
            <option value="EXCLUDED">مستبعد</option>
          </select>
          <span
            data-testid="billing-docs-count"
            className={`inline-flex h-9 shrink-0 items-center rounded-lg border px-2.5 text-xs font-bold tabular-nums whitespace-nowrap ${
              status === 'PENDING'
                ? 'border-amber-200 bg-amber-50 text-amber-900'
                : status === 'PRICED'
                  ? 'border-[#D9CEF0] bg-[#F4F1FA] text-[#54349A]'
                  : 'border-slate-200 bg-slate-50 text-slate-700'
            }`}
          >
            {groups.length} مستند
          </span>
        </div>
        <div className="hidden h-6 w-px bg-slate-200 lg:block" />
        <div className="flex flex-wrap items-center justify-between gap-2 lg:justify-end">
          {exportBtns(exportTargets)}
        </div>
      </div>

      <div className="space-y-3" data-testid="billing-docs">
        {groups.map((g) => {
          const isOpen = open.has(g.key);
          const legacy = g.f.job_kind === 'LEGACY_RECEIPT';
          const priceable2 = g.ls.filter((l) => l.status === 'PENDING' || l.status === 'PRICED');
          return (
            <div key={g.key} data-testid="billing-doc" className={`rounded-xl border bg-white shadow-xs transition ${g.diffs ? 'border-amber-400' : isOpen ? 'border-indigo-300' : 'border-slate-200'}`}>
              <div className={`grid grid-cols-2 gap-x-3 gap-y-2 p-3 text-xs md:grid-cols-[1.15fr_1fr_1.35fr_0.9fr_0.95fr_auto_auto_auto] md:items-center ${isOpen ? 'bg-indigo-50/30 rounded-t-xl' : 'rounded-xl hover:bg-slate-50/60'}`}>
                <div className="col-span-1 flex items-start gap-2">
                  <input type="checkbox" aria-label="تحديد المستند للطباعة والتصدير" className="mt-1 h-4 w-4 rounded border-slate-300 text-indigo-600" checked={docSel.has(g.key)} onChange={() => setDocSel((x) => { const n = new Set(x); if (n.has(g.key)) n.delete(g.key); else n.add(g.key); return n; })} />
                  <div className="min-w-0">
                    <div className="text-[10px] text-slate-500">مرجع المصنعية</div>
                    <div className="flex flex-wrap items-center gap-1">
                      <Link className="font-mono font-black text-indigo-700 hover:underline" to={`/purchases/external-jobs/${g.f.job_id}`}>{g.f.job_no}</Link>
                      {legacy && <span title="مرجع أرشيفي للتتبع فقط — ليس إرسالية تشغيلية" className="rounded bg-slate-200 px-1.5 py-0.5 text-[10px] font-bold text-slate-700">أرشيفي</span>}
                    </div>
                  </div>
                </div>
                <div className="col-span-1">
                  <div className="text-[10px] text-slate-500">مستند الاستلام</div>
                  <b className="font-mono text-slate-800">{g.f.receipt_no ?? '—'}</b>
                </div>
                <div className="col-span-2 md:col-span-1">
                  <div className="text-[10px] text-slate-500">المورد / ورقة المورد</div>
                  <span className="font-bold text-slate-900">{g.f.supplier_name}</span>
                  {g.f.supplier_paper_no && <span className="ms-1.5 rounded bg-slate-100 px-1 font-mono text-[10px] text-slate-600">{g.f.supplier_paper_no}</span>}
                </div>
                <div className="col-span-1">
                  <div className="text-[10px] text-slate-500">التاريخ</div>
                  <span className="font-mono text-slate-700">{(g.f.receipt_date ?? g.f.received_at)?.slice(0, 10) ?? '—'}</span>
                </div>
                <div className="col-span-1">
                  <div className="text-[10px] text-slate-500">الخامات / الخدمات</div>
                  <span className="whitespace-nowrap font-bold text-slate-800">{g.materials} خامة · {g.ls.length} خدمة</span>
                  {g.diffs > 0 && <div className="mt-0.5 inline-block rounded bg-amber-100 px-1.5 text-[10px] font-bold text-amber-800">{g.diffs} اختلاف</div>}
                </div>
                <div className="col-span-2 flex flex-wrap items-center gap-1.5 md:col-span-1 md:justify-center">
                  <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold whitespace-nowrap ${g.pricing === 'بانتظار التسعير' ? 'bg-amber-100 text-amber-800 border border-amber-200' : 'bg-sky-100 text-sky-800 border border-sky-200'}`}>{g.pricing}</span>
                </div>
                <div className="hidden md:flex md:justify-center">
                  <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold whitespace-nowrap ${g.billing === 'مفوترة' ? 'bg-emerald-100 text-emerald-800 border border-emerald-200' : 'bg-slate-100 text-slate-700 border border-slate-200'}`}>{g.billing}</span>
                </div>
                <div className="col-span-2 flex items-center justify-end gap-2 md:col-span-1">
                  <span className={`md:hidden rounded-full px-2 py-0.5 text-[10px] font-bold whitespace-nowrap ${g.billing === 'مفوترة' ? 'bg-emerald-100 text-emerald-800 border border-emerald-200' : 'bg-slate-100 text-slate-700 border border-slate-200'}`}>{g.billing}</span>
                  <button
                    type="button"
                    data-testid="doc-toggle-btn"
                    className={`inline-flex items-center gap-1 rounded-lg border px-3 py-1.5 text-xs font-bold transition ${isOpen ? 'border-indigo-300 bg-white text-indigo-700' : 'border-slate-200 bg-slate-50 text-slate-700 hover:bg-indigo-50 hover:border-indigo-300 hover:text-indigo-700'}`}
                    onClick={() => toggleDoc(g.key)}
                  >
                    <span>{isOpen ? 'طي' : priceable2.length ? 'فتح للتسعير' : 'معاينة'}</span>
                    {isOpen ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
                  </button>
                </div>
              </div>
              {isOpen && (
                <div className="border-t border-slate-200">
                  {expMode === 'SUMMARY' && (
                    <div className="divide-y divide-slate-200 md:hidden" data-testid="billing-mobile-cards">
                      {g.ls.map((l) => mobileCardOf(l))}
                    </div>
                  )}
                  <div className={expMode === 'SUMMARY' ? 'hidden md:block overflow-x-auto' : 'overflow-x-auto'}>
                    <table className="w-full min-w-[1180px] text-[11px]">
                      <thead className="bg-slate-50 text-slate-600">
                        <tr>
                          <th className="p-1.5 w-8" />
                          <th className="p-1.5 text-right">الخامة / كود الدسان</th>
                          <th className="p-1.5 text-right">عند الإرسال</th>
                          <th className="p-1.5 text-right">عند الاستلام</th>
                          <th className="p-1.5 text-right">المعتمدة</th>
                          <th className="p-1.5">مرسل</th>
                          <th className="p-1.5">مستلم</th>
                          <th className="p-1.5">مقبول</th>
                          <th className="p-1.5">معيب</th>
                          <th className="p-1.5">الوحدة</th>
                          <th className="p-1.5">الكمية المستحقة</th>
                          <th className="p-1.5">المقترح</th>
                          <th className="p-1.5">سعر الوحدة</th>
                          <th className="p-1.5">العملة</th>
                          <th className="p-1.5">الإجمالي</th>
                          <th className="p-1.5 text-right">ملاحظات</th>
                          <th className="p-1.5">الحالة</th>
                        </tr>
                      </thead>
                      <tbody>{g.ls.map((l) => rowOf(l))}</tbody>
                    </table>
                  </div>
                  {docActionBar(g)}
                </div>
              )}
            </div>
          );
        })}
        {!groups.length && <div className="rounded-xl border border-dashed border-slate-300 bg-white p-8 text-center text-sm text-slate-500">لا توجد مصنعيات بانتظار التسعير حالياً.</div>}
      </div>

      {sel.size > 0 && (
        <div
          data-testid="sticky-bulk-bar"
          className="fixed right-3 left-12 bottom-3 z-40 mx-auto max-w-[1440px] space-y-2 rounded-2xl border border-indigo-300 bg-white/95 p-3 text-xs shadow-2xl backdrop-blur md:inset-x-3 md:rtl:left-20 md:ltr:right-20"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1.5 rounded-full bg-indigo-600 px-3 py-1 text-xs font-black text-white">
                <CheckSquare className="h-3.5 w-3.5" />
                {sel.size} بند محدد
              </span>
              <button type="button" disabled={busy || !priceable.some((l) => sel.has(l.id))} onClick={() => void priceSel()} className="rounded-lg border border-indigo-300 bg-indigo-50 px-3 py-1.5 font-black text-indigo-800 hover:bg-indigo-100 disabled:opacity-40">
                حفظ تسعير المحدد
              </button>
              <button type="button" disabled={busy} onClick={() => { const note = window.prompt('سبب الاستبعاد (مفوتر سابقاً بالبرنامج القديم مثلاً):'); if (note?.trim()) void act(() => excludeBilling([...sel], true, note.trim()), 'تم الاستبعاد'); }} className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 font-bold text-slate-700 hover:bg-slate-50">
                استبعاد
              </button>
              {selected.some((l) => l.status === 'EXCLUDED') && (
                <button type="button" disabled={busy} onClick={() => void act(() => excludeBilling([...sel], false, ''), 'أُعيدت للانتظار')} className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 font-bold text-slate-700 hover:bg-slate-50">
                  <RotateCcw className="h-3 w-3" />إعادة للانتظار
                </button>
              )}
            </div>
            <button type="button" onClick={() => setSel(new Set())} className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 font-bold text-slate-600 hover:bg-slate-100">
              <X className="h-3.5 w-3.5" />إلغاء التحديد
            </button>
          </div>
          {invoicable.length > 0 && oneSupplier && <UsedNumberNotice invoices={invoices} supplierId={invoicable[0].supplier_id} no={inv.no} totals={totals} onUse={(no) => setInv({ ...inv, no })} />}
          {invoicable.length > 0 && (
            <div className="flex flex-wrap items-center gap-2 border-t border-slate-200 pt-2">
              <b className="text-slate-800">فاتورة جماعية ({invoicable.length} بند مسعّر):</b>
              <input className="h-8 w-40 rounded-lg border border-slate-200 px-2 text-xs" placeholder="رقم فاتورة المورد *" value={inv.no} onChange={(e) => setInv({ ...inv, no: e.target.value })} />
              <DateInput className="h-8 rounded-lg border border-slate-200 px-2 text-xs" value={invDate} aria-label="تاريخ فاتورة المورد" onChange={(e) => setInv({ ...inv, date: e.target.value })} />
              <details className="text-[11px] text-slate-600">
                <summary className="cursor-pointer font-bold text-indigo-700">ملاحظات ومرفقات</summary>
                <div className="mt-1.5 flex flex-wrap gap-2">
                  <input className="h-8 min-w-44 rounded-lg border border-slate-200 px-2 text-xs" placeholder="ملاحظات" value={inv.notes} onChange={(e) => setInv({ ...inv, notes: e.target.value })} />
                  <input className="h-8 min-w-48 rounded-lg border border-slate-200 px-2 text-xs" placeholder="روابط المرفقات (سطر لكل رابط)" value={inv.attachments} onChange={(e) => setInv({ ...inv, attachments: e.target.value })} />
                </div>
              </details>
              {/(غير معروفة|رصيد افتتاحي|مفوتر سابقاً)/.test(err) && (
                <label className="flex items-center gap-1 text-[11px] font-bold text-rose-700">
                  <input type="checkbox" checked={inv.ack} onChange={(e) => setInv({ ...inv, ack: e.target.checked, ackOpening: e.target.checked })} />أؤكد المراجعة
                </label>
              )}
              <span className="ms-auto font-mono text-xs font-black text-emerald-800">
                الإجمالي: {totals.map(([c, v]) => `${nf(v)} ${c}`).join(' + ')}
              </span>
              <button
                type="button"
                disabled={busy || !oneSupplier || !inv.no.trim()}
                onClick={() => void createInv()}
                className="rounded-lg bg-emerald-600 px-4 py-1.5 text-xs font-black text-white shadow-xs hover:bg-emerald-700 disabled:opacity-40"
              >
                إنشاء فاتورة جماعية (XI)
              </button>
              {!oneSupplier && <span className="w-full text-[11px] font-bold text-rose-700">اختر بنوداً لمورد واحد فقط لإنشاء الفاتورة.</span>}
            </div>
          )}
        </div>
      )}
    </>}

    {svcEdit && <div role="dialog" aria-modal="true" aria-label="تغيير الخدمة محاسبياً" className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"><div className="w-full max-w-md space-y-3 rounded-xl bg-white p-4 text-sm shadow-xl">
      <h3 className="text-base font-black">تغيير الخدمة المعتمدة محاسبياً</h3>
      <p className="text-xs text-slate-600">الخدمة المسجّلة عند الاستلام: <b>{svcEdit.line.received_service_name ?? svcEdit.line.service_name}</b> · المعتمدة حالياً: <b>{svcEdit.line.billed_service_name ?? svcEdit.line.service_name}</b>. لن تتغير الكمية المخزنية ولا بيانات الإرسال أو الاستلام، ويعود البند «بانتظار التسعير» بسعر مقترح للخدمة الجديدة.</p>
      <select aria-label="الخدمة الصحيحة" className="w-full rounded border p-2" value={svcEdit.serviceId} onChange={(e) => setSvcEdit({ ...svcEdit, serviceId: e.target.value })}><option value="">— اختر الخدمة من دليل الخدمات —</option>{catalog.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select>
      <textarea aria-label="سبب التعديل" className="w-full rounded border p-2" rows={2} placeholder="سبب التعديل (مطلوب) — مثلاً: فاتورة المصبغة تثبت أنها صباغة" value={svcEdit.reason} onChange={(e) => setSvcEdit({ ...svcEdit, reason: e.target.value })} />
      <div className="flex gap-2"><button type="button" disabled={busy || !svcEdit.serviceId || svcEdit.reason.trim().length < 3} className="rounded bg-indigo-600 px-4 py-2 font-black text-white disabled:opacity-40" onClick={() => void saveServiceChange()}>اعتماد الخدمة</button><button type="button" className="rounded border px-4 py-2 font-bold" onClick={() => setSvcEdit(null)}>إلغاء</button></div>
    </div></div>}
    {created.length > 0 && <div role="status" className="space-y-1 rounded-lg border border-emerald-300 bg-emerald-50 p-3 text-sm" data-testid="created-invoices"><b className="text-emerald-800">أُنشئت الفاتورة ورُحِّل المستحق إلى كشف حساب المورد:</b>{created.map((c) => <div key={c.id} className="flex items-center gap-2"><span className="font-mono font-bold">{c.invoiceNo}</span><span>{nf(c.total)} {c.currency}</span><button type="button" className="rounded bg-emerald-600 px-2 py-1 text-xs font-black text-white" onClick={() => openCreated(c.id)}>فتح الفاتورة</button></div>)}<button type="button" className="text-xs underline" onClick={() => setCreated([])}>إخفاء</button></div>}
    {cancelDlg && <div role="dialog" aria-modal="true" aria-label="إلغاء الخدمة" className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"><div className="w-full max-w-md space-y-3 rounded-xl bg-white p-4 text-sm shadow-xl">
      <h3 className="text-base font-black">إلغاء الخدمة</h3>
      <p className="text-xs text-slate-600">الخدمة: <b>{cancelDlg.line.billed_service_name ?? cancelDlg.line.service_name}</b> — الخامة: <b>{cancelDlg.line.item_name ?? '—'}</b>. تُستبعد من التسعير والفوترة فقط؛ لا تتأثر الأتواب المستلمة ولا الكميات المخزنية، ويمكن استعادتها قبل الاعتماد.</p>
      <textarea aria-label="سبب الإلغاء" className="w-full rounded border p-2" rows={2} placeholder="سبب الإلغاء (مطلوب) — مثلاً: أضافها موظف المخزن بالخطأ" value={cancelDlg.reason} onChange={(e) => setCancelDlg({ ...cancelDlg, reason: e.target.value })} />
      <div className="flex gap-2"><button type="button" disabled={busy || cancelDlg.reason.trim().length < 3} className="rounded bg-rose-600 px-4 py-2 font-black text-white disabled:opacity-40" onClick={() => void act(async () => { await excludeBilling([cancelDlg.line.id], true, cancelDlg.reason.trim()); setCancelDlg(null); }, 'أُلغيت الخدمة (يمكن استعادتها قبل الاعتماد)')}>تأكيد الإلغاء</button><button type="button" className="rounded border px-4 py-2 font-bold" onClick={() => setCancelDlg(null)}>تراجع</button></div>
    </div></div>}
    {approveDlg && (() => { const g = groups.find((x) => x.key === approveDlg.key); if (!g) return null; const ls = approvable(g); const tot = approveTotals(g); const legacyUnknown = ls.some((l) => l.legacy_billing_status === 'UNKNOWN'); const hasLegacy = ls.some((l) => l.job_kind === 'LEGACY_RECEIPT');
      return <div role="dialog" aria-modal="true" aria-label="اعتماد وترحيل إلى فاتورة" className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"><div className="w-full max-w-lg space-y-3 rounded-xl bg-white p-4 text-sm shadow-xl">
        <h3 className="text-base font-black">اعتماد وترحيل إلى فاتورة</h3>
        <p className="text-xs text-slate-600">المورد: <b>{g.f.supplier_name}</b> · مصنعية <b className="font-mono">{g.f.job_no}</b> · استلام <b className="font-mono">{g.f.receipt_no ?? '—'}</b> · {ls.length} بند (الملغاة مستبعدة)</p>
        <div className="rounded-lg bg-emerald-50 p-2 text-base font-black text-emerald-900" data-testid="approve-total">إجمالي المستحق للمورد: {tot.map(([c, v]) => nf(v) + ' ' + c).join(' + ') || '—'}</div>
        <label className="block space-y-1"><span className="text-xs font-bold text-slate-700">رقم فاتورة المورد *</span><input className="w-full rounded border p-2" aria-label="رقم فاتورة المورد" value={approveDlg.no} onChange={(e) => setApproveDlg({ ...approveDlg, no: e.target.value })} /><span className="block text-xs text-slate-500">مأخوذ من رقم ورقة المصبغة لهذه الدفعة{g.f.supplier_paper_no ? <> (<bdi className="font-mono">{g.f.supplier_paper_no}</bdi>)</> : ''}. كل دفعة مستلمة تُفوتر وحدها برقمها، ولا حاجة لانتظار إغلاق المهمة.</span></label>
        <UsedNumberNotice invoices={invoices} supplierId={g.f.supplier_id} no={approveDlg.no} totals={tot} onUse={(no) => setApproveDlg({ ...approveDlg, no })} />
        <label className="block space-y-1"><span className="text-xs font-bold text-slate-700">تاريخ فاتورة المورد</span><DateInput className="w-full rounded border p-2" value={approveDlg.date} onChange={(e) => setApproveDlg({ ...approveDlg, date: e.target.value })} /><span className="block text-xs text-slate-500">مأخوذ من تاريخ الاستلام، وبه يظهر المستحق في كشف المورد. غيّره إذا كان تاريخ الورقة مختلفاً.</span></label>
        <details data-testid="approve-adjust" className="rounded border p-2"><summary className="cursor-pointer text-xs font-bold text-slate-700">خصم / ضريبة (اختياري)</summary>
          <div className="mt-2 grid grid-cols-[auto_1fr_auto] items-center gap-2 text-xs">
            <span className="font-bold">خصم مكتسب</span>
            <input type="number" min="0" step="any" aria-label="قيمة الخصم" className="rounded border p-1.5" value={approveDlg.dVal} onChange={(e) => setApproveDlg({ ...approveDlg, dVal: e.target.value })} />
            <select aria-label="نوع الخصم" className="rounded border p-1.5" value={approveDlg.dType} onChange={(e) => setApproveDlg({ ...approveDlg, dType: e.target.value as 'FIXED' | 'PERCENT' })}><option value="PERCENT">%</option><option value="FIXED">مبلغ ثابت</option></select>
            <span className="font-bold">ضريبة</span>
            <input type="number" min="0" step="any" aria-label="قيمة الضريبة" className="rounded border p-1.5" value={approveDlg.tVal} onChange={(e) => setApproveDlg({ ...approveDlg, tVal: e.target.value })} />
            <select aria-label="نوع الضريبة" className="rounded border p-1.5" value={approveDlg.tType} onChange={(e) => setApproveDlg({ ...approveDlg, tType: e.target.value as 'FIXED' | 'PERCENT' })}><option value="PERCENT">%</option><option value="FIXED">مبلغ ثابت</option></select>
          </div>
          {(Number(approveDlg.dVal) > 0 || Number(approveDlg.tVal) > 0) && <div className="mt-2 space-y-0.5 text-xs" data-testid="approve-adjust-totals">
            {tot.map(([c, v]) => { const d = Number(approveDlg.dVal) > 0 ? Math.round((approveDlg.dType === 'PERCENT' ? v * Number(approveDlg.dVal) / 100 : Number(approveDlg.dVal)) * 100) / 100 : 0; const a = Math.round((v - d) * 100) / 100; const t = Number(approveDlg.tVal) > 0 ? Math.round((approveDlg.tType === 'PERCENT' ? a * Number(approveDlg.tVal) / 100 : Number(approveDlg.tVal)) * 100) / 100 : 0;
              return <div key={c} className="font-mono">{c}: إجمالي الخدمات {nf(v)} − خصم {nf(d)} = {nf(a)} + ضريبة {nf(t)} = <b>صافي المستحق للمورد {nf(Math.round((a + t) * 100) / 100)}</b></div>; })}
            {tot.length > 1 && (approveDlg.dType === 'FIXED' || approveDlg.tType === 'FIXED') && <div className="font-bold text-rose-700">المبلغ الثابت لا يصح مع أكثر من عملة؛ استعمل النسبة.</div>}
          </div>}
        </details>
        <div className="rounded border bg-slate-50 p-2 text-xs">
          <b className="mb-1 block">سياسة معالجة الجزء المباع من الأتواب:</b>
          <div className="flex flex-wrap gap-3">
            <label className="flex items-center gap-1"><input type="radio" name="appSoldPol" checked={approveDlg.soldPolicy === 'EXPENSE'} onChange={() => setApproveDlg({ ...approveDlg, soldPolicy: 'EXPENSE' })} />مصروف أجرة (EXPENSE)</label>
            <label className="flex items-center gap-1"><input type="radio" name="appSoldPol" checked={approveDlg.soldPolicy === 'COGS'} onChange={() => setApproveDlg({ ...approveDlg, soldPolicy: 'COGS' })} />تكلفة المبيعات (COGS)</label>
          </div>
        </div>
        <input className="w-full rounded border p-2" placeholder="ملاحظات" value={approveDlg.notes} onChange={(e) => setApproveDlg({ ...approveDlg, notes: e.target.value })} />
        {approveDlg.needUnknown && <label className="block rounded border border-rose-300 bg-rose-50 p-2 text-xs font-bold text-rose-700"><div className="mb-1 font-normal">{approveDlg.needUnknown}</div><span className="flex items-center gap-1"><input type="checkbox" checked={approveDlg.ack} onChange={(e) => setApproveDlg({ ...approveDlg, ack: e.target.checked })} />أؤكد مراجعة حالة الفوترة السابقة</span></label>}
        {approveDlg.needOpening && <label className="block rounded border border-rose-300 bg-rose-50 p-2 text-xs font-bold text-rose-700"><div className="mb-1 font-normal">{approveDlg.needOpening}</div><span className="flex items-center gap-1"><input type="checkbox" checked={approveDlg.ackOpening} onChange={(e) => setApproveDlg({ ...approveDlg, ackOpening: e.target.checked })} />أؤكد مراجعة الرصيد الافتتاحي للمورد</span></label>}
        <p className="text-xs text-slate-500">يُسعَّر المستند، ثم تُنشأ فاتورة الخدمات وتُرحَّل إلى ذمة المورد (كشف حسابه) مرتبطة ببنود الاستلام والمصنعية. لا يُفوتر بند مرتين.</p>
        {err && <div role="alert" className="rounded-lg border border-rose-200 bg-rose-50 p-2 text-xs font-bold text-rose-700">{err}</div>}
        <div className="flex gap-2"><button type="button" disabled={busy || !approveDlg.no.trim() || !approveDlg.date || (!!approveDlg.needUnknown && !approveDlg.ack) || (!!approveDlg.needOpening && !approveDlg.ackOpening)} className="rounded bg-emerald-600 px-4 py-2 font-black text-white disabled:opacity-40" onClick={() => void approveDoc()}>اعتماد وترحيل</button><button type="button" className="rounded border px-4 py-2 font-bold" onClick={() => setApproveDlg(null)}>تراجع</button></div>
      </div></div>; })()}
    {tab === 'direct' && <DirectInvoice onDone={(m) => { setOk(m); setTab('invoices'); void load(); }} />}
    {tab === 'invoices' && <div className="cx-table-wrap rounded-xl border bg-white"><table className="w-full text-sm"><thead className="bg-slate-50"><tr><th className="p-2 text-right">الرقم</th><th className="p-2 text-right">المورد</th><th className="p-2">فاتورة المورد</th><th className="p-2">تاريخها</th><th className="p-2">الإجمالي</th><th className="p-2">بنود</th><th className="p-2">الحالة</th><th className="p-2" /></tr></thead>
      <tbody>{invoices.map((i) => <Fragment key={i.id}><tr data-testid="service-invoice-row" className="border-t"><td className="p-2 font-mono font-bold">{i.invoice_no}{i.source === 'DIRECT' && <span className="ms-1 rounded bg-slate-200 px-1 text-[10px]" title={i.unlinked_reason ?? ''}>مستقلة</span>}{i.parent_invoice_no && <span className="ms-1 rounded bg-indigo-100 px-1 text-[10px] font-sans text-indigo-800">تكميلية لـ {i.parent_invoice_no}</span>}{(i.revision_no ?? 0) > 0 && <span className="ms-1 rounded bg-amber-100 px-1 text-[10px] font-sans text-amber-800">معدّلة #{i.revision_no}</span>}</td><td className="p-2">{i.supplier_name}</td><td className="p-2 text-center font-mono">{i.supplier_invoice_no}</td><td className="p-2 text-center">{i.supplier_invoice_date}</td><td className="p-2 text-center font-mono font-bold">{nf(i.total)} {i.currency_code}</td><td className="p-2 text-center">{i.lines}</td><td className="p-2 text-center">{i.status === 'POSTED' ? 'مرحّلة' : <span className="text-rose-700">ملغاة</span>}</td>
        <td className="flex flex-wrap gap-1 p-2"><button type="button" onClick={() => void toggleInvoice(i.id)} className="rounded border px-2 py-1 text-xs font-bold">{openInv === i.id ? 'إخفاء' : 'فتح'}</button>{i.status === 'POSTED' && canReviseInv && <button type="button" disabled={busy} onClick={() => setEditInvId(i.id)} className="rounded border border-amber-300 bg-amber-50 px-2 py-1 text-xs font-bold text-amber-900">تعديل (تسوية)</button>}{i.status === 'POSTED' && <button type="button" disabled={busy} onClick={() => { if (window.confirm('إلغاء الفاتورة؟ يُعكس القيد وتعود بنودها «مسعّرة».')) void act(() => voidInvoice(i.id), 'أُلغيت الفاتورة'); }} className="rounded border px-2 py-1 text-xs font-bold text-rose-700">إلغاء</button>}</td></tr>
        {openInv === i.id && <tr className="border-t bg-slate-50"><td colSpan={8} className="p-3"><InvoiceDetail d={invDetail} /></td></tr>}</Fragment>)}
        {!invoices.length && <tr><td colSpan={8} className="p-6 text-center text-slate-500">لا فواتير.</td></tr>}</tbody></table></div>}
    <ExternalBillingAddServiceModal
      open={Boolean(addSvcDlg)}
      jobId={addSvcDlg?.jobId ?? null}
      batchId={addSvcDlg?.batchId ?? null}
      onClose={() => setAddSvcDlg(null)}
      onDone={(msg, createdInvoiceId) => {
        setOk(msg);
        if (createdInvoiceId) setCreated([{ id: createdInvoiceId, invoiceNo: 'عرض الفاتورة', total: 0, currency: '' }]);
        void load();
        window.dispatchEvent(new Event('clotex:pricing-queue-changed'));
      }}
    />
    <ServiceInvoiceEditModal
      open={Boolean(editInvId)}
      invoiceId={editInvId}
      onClose={() => setEditInvId(null)}
      onSaved={(msg) => { setOk(msg); setEditInvId(null); void load(); if (openInv) void getServiceInvoiceDetail(openInv).then(setInvDetail).catch(() => undefined); }}
    />
  </div>;
};

/** تفاصيل فاتورة خدمات: كل بنودها وخدماتها ومراجع الاستلام، مع طباعة وتصدير CSV. */
function InvoiceDetail({ d }: { d: ServiceInvoiceDetail | null }) {
  if (!d) return <span className="text-xs text-slate-500">جارٍ التحميل…</span>;
  const exportCsv = () => {
    const rows = [['الفاتورة', 'مستند الاستلام', 'مرجع المصنعية', 'الخامة', 'كود الدسان', 'الخدمة عند الاستلام', 'الخدمة المعتمدة', 'الكمية', 'الوحدة', 'السعر', 'العملة', 'الإجمالي'],
      ...d.lines.map((l) => [d.invoice.invoice_no, l.receipt_no ?? '', l.job_no, l.item_name ?? '', l.item_design_code ?? '', l.received_service_name, l.billed_service_name, l.billable_qty, UNIT_LABEL[l.pricing_unit], l.unit_price, l.currency_code, l.total]),
      ...d.direct.map((l) => [d.invoice.invoice_no, '', '', l.description ?? '', '', l.service_name, l.service_name, l.quantity, UNIT_LABEL[l.pricing_unit], l.unit_price, d.invoice.currency_code, l.total]),
      ...(hasAdj ? [[d.invoice.invoice_no, '', '', 'إجمالي الخدمات', '', '', '', '', '', '', d.invoice.currency_code, d.invoice.subtotal ?? d.invoice.total], [d.invoice.invoice_no, '', '', 'خصم مكتسب', '', '', '', '', '', '', d.invoice.currency_code, -(d.invoice.discount_amount ?? 0)], [d.invoice.invoice_no, '', '', 'ضريبة', '', '', '', '', '', '', d.invoice.currency_code, d.invoice.tax_amount ?? 0], [d.invoice.invoice_no, '', '', 'صافي المستحق للمورد', '', '', '', '', '', '', d.invoice.currency_code, d.invoice.total]] : [])];
    const csv = '\ufeff' + rows.map((r) => r.map((c) => `"${String(c).replaceAll('"', '""')}"`).join(',')).join('\n');
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' })); a.download = `${d.invoice.invoice_no}.csv`; a.click(); URL.revokeObjectURL(a.href);
  };
  const hasAdj = Number(d.invoice.discount_amount ?? 0) > 0 || Number(d.invoice.tax_amount ?? 0) > 0;
  const adjLabel = (t?: string | null, v?: number | null) => (t === 'PERCENT' ? ` (${v}%)` : '');
  return <div className="space-y-2 text-xs" data-testid="service-invoice-detail">
    <div className="flex flex-wrap items-center gap-2"><b>فاتورة {d.invoice.invoice_no}</b>{d.invoice.parent_invoice_no && <span className="rounded bg-indigo-100 px-1.5 py-0.5 text-[10px] font-bold text-indigo-800">تكميلية مرتبطة بـ {d.invoice.parent_invoice_no}</span>}<span>مورد: {d.invoice.supplier_name} · فاتورة المورد {d.invoice.supplier_invoice_no} · {d.invoice.supplier_invoice_date}</span>
      <button type="button" className="rounded border bg-white px-2 py-1 font-bold" onClick={() => window.print()}>طباعة</button><button type="button" className="rounded border bg-white px-2 py-1 font-bold" onClick={exportCsv}>تصدير CSV</button></div>
    <table className="w-full min-w-[900px] bg-white"><thead className="bg-slate-100"><tr><th className="p-1 text-right">مستند الاستلام</th><th className="p-1 text-right">مرجع المصنعية</th><th className="p-1 text-right">الخامة</th><th className="p-1 text-right">عند الاستلام</th><th className="p-1 text-right">المعتمدة</th><th className="p-1">الكمية</th><th className="p-1">السعر</th><th className="p-1">الإجمالي</th></tr></thead>
      <tbody>{d.lines.map((l) => <tr key={l.id} className={`border-t ${l.service_changed ? 'bg-amber-50' : ''}`}><td className="p-1 font-mono">{l.receipt_no ?? '—'}</td><td className="p-1 font-mono">{l.job_no}</td><td className="p-1">{l.item_name ?? '—'} <span className="font-mono text-[10px] text-slate-500">{l.item_design_code}</span></td><td className="p-1">{l.origin === 'BILLING_ADDED' ? <span className="rounded bg-indigo-100 px-1 text-[10px] font-bold text-indigo-800">مضافة بعد الاستلام{l.roll_count_selected ? ` (${l.roll_count_selected} توب)` : ''}</span> : (l.received_service_name ?? '—')}{l.selected_barcodes && <div className="mt-0.5 block text-right font-mono text-[9px] text-slate-500" dir="ltr">{l.selected_barcodes}</div>}</td><td className="p-1 font-bold">{l.billed_service_name}{l.service_changed && <span className="ms-1 text-[10px] text-amber-700">(مُصحَّحة: {l.service_change_reason})</span>}</td><td className="p-1 text-center font-mono">{nf(l.billable_qty, 1)} {UNIT_LABEL[l.pricing_unit]}</td><td className="p-1 text-center font-mono">{nf(l.unit_price, 4)} {l.currency_code}</td><td className="p-1 text-center font-mono font-bold">{nf(l.total)}</td></tr>)}
        {d.direct.map((l) => <tr key={l.id} className="border-t"><td className="p-1" colSpan={4}>{l.service_name}{l.description ? ` — ${l.description}` : ''}</td><td className="p-1">{l.service_name}</td><td className="p-1 text-center font-mono">{nf(l.quantity, 1)} {UNIT_LABEL[l.pricing_unit]}</td><td className="p-1 text-center font-mono">{nf(l.unit_price, 4)}</td><td className="p-1 text-center font-mono font-bold">{nf(l.total)}</td></tr>)}</tbody></table>
    {hasAdj && <div className="w-full max-w-sm space-y-0.5 rounded border bg-white p-2 font-mono" data-testid="service-invoice-adjust">
      <div className="flex justify-between"><span>إجمالي الخدمات</span><span>{nf(d.invoice.subtotal ?? d.invoice.total)} {d.invoice.currency_code}</span></div>
      {Number(d.invoice.discount_amount ?? 0) > 0 && <div className="flex justify-between"><span>خصم مكتسب{adjLabel(d.invoice.discount_type, d.invoice.discount_value)}</span><span>− {nf(d.invoice.discount_amount ?? 0)}</span></div>}
      {Number(d.invoice.tax_amount ?? 0) > 0 && <div className="flex justify-between"><span>ضريبة{adjLabel(d.invoice.tax_type, d.invoice.tax_value)}</span><span>+ {nf(d.invoice.tax_amount ?? 0)}</span></div>}
      <div className="flex justify-between border-t pt-0.5 font-black"><span>صافي المستحق للمورد</span><span>{nf(d.invoice.total)} {d.invoice.currency_code}</span></div>
    </div>}
  </div>;
}

/** فاتورة خدمات مصنعية مباشرة من المحاسب بلا إرسالية أو استلام مخزني: لا حركة مخزنية ولا صنف وهمي، مع توثيق سبب عدم الربط. */
function DirectInvoice({ onDone }: { onDone: (msg: string) => void }) {
  const branch = useBranchPricingCurrency();
  const [suppliers, setSuppliers] = useState<Array<{ id: string; name: string }>>([]), [supplierId, setSupplierId] = useState(''), [svcs, setSvcs] = useState<SupplierServiceLink[]>([]);
  const [curTouched, setCurTouched] = useState(false);
  const [f, setF] = useState<{ no: string; date: string; cur: string; reason: string; notes: string; attachments: string }>({ no: '', date: todayYmd(), cur: branch.currency, reason: '', notes: '', attachments: '' });
  const [rows, setRows] = useState([{ serviceId: '', description: '', quantity: '1', unit: 'FIXED' as PricingUnit, price: '' }]), [err, setErr] = useState(''), [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!branch.loaded) return;
    if (branch.locked || !curTouched) setF((prev) => ({ ...prev, cur: branch.currency }));
  }, [branch.loaded, branch.locked, branch.currency, curTouched]);
  useEffect(() => { void import('../../lib/api/suppliersApi').then((m) => m.listSuppliers({ isProcessingParty: true } as never)).then((r) => setSuppliers((r as unknown as { data: Array<{ id: string; name: string }> }).data)).catch(() => setSuppliers([])); }, []);
  useEffect(() => { setSvcs([]); if (supplierId) void listSupplierServicesApi(supplierId, true).then(setSvcs).catch(() => setSvcs([])); }, [supplierId]);
  const activeCur = branch.locked ? branch.currency : f.cur;
  const total = rows.reduce((n, r) => n + (Number(r.quantity) || 0) * (Number(r.price) || 0), 0);
  const valid = supplierId && f.no.trim() && f.reason.trim().length >= 3 && rows.every((r) => r.serviceId && Number(r.quantity) > 0 && r.price !== '' && Number(r.price) >= 0);
  const save = async () => {
    setBusy(true); setErr('');
    try { const r = await createDirectInvoice({ supplierId, supplierInvoiceNo: f.no.trim(), supplierInvoiceDate: f.date, currencyCode: activeCur, unlinkedReason: f.reason.trim(), notes: f.notes.trim() || undefined, attachments: f.attachments.split('\n').map((x) => x.trim()).filter(Boolean), lines: rows.map((r) => ({ serviceId: r.serviceId, description: r.description.trim() || undefined, quantity: Number(r.quantity), pricingUnit: r.unit, unitPrice: Number(r.price) })) }); onDone(`أُنشئت الفاتورة المستقلة ${r.invoiceNo} (${nf(r.total)} ${r.currency}) — بلا حركة مخزنية.`); }
    catch (e) { setErr(e instanceof Error ? e.message : 'تعذّر الحفظ'); setBusy(false); }
  };
  return <div className="space-y-3 rounded-xl border bg-white p-4">
    <p className="text-sm text-slate-600">لتسجيل مستحقات خدمة مصنعية دون إرسالية أو استلام مخزني (لا ينتج عنها أي حركة مخزنية أو صنف). اختر خدمات المورد المرتبطة به، ووثّق سبب عدم الربط. تُمنع فاتورة المورد المكررة بالعملة نفسها.</p>
    <div className="grid gap-2 md:grid-cols-4">
      <SmartPartySearch options={suppliers} selectedId={supplierId} onSelect={(id: string) => { setSupplierId(id); }} placeholder={"— المورد —"} className="min-w-[180px]" />
      <input className="rounded border p-2" placeholder="رقم فاتورة المورد *" value={f.no} onChange={(e) => setF({ ...f, no: e.target.value })} />
      <DateInput className="rounded border p-2" value={f.date} onChange={(e) => setF({ ...f, date: e.target.value })} />
      <div>
        <select className={`w-full rounded border p-2 ${!branch.locked && activeCur !== branch.currency ? 'border-amber-400 bg-amber-50' : ''}`} aria-label="العملة" disabled={branch.locked} value={activeCur} onChange={(e) => { setCurTouched(true); setF({ ...f, cur: e.target.value }); }}>{SUPPORTED_CURRENCIES.filter((c) => !branch.locked || c.code === branch.currency).map((c) => <option key={c.code}>{c.code}</option>)}</select>
        {!branch.locked && activeCur !== branch.currency && (
          <span data-testid="currency-mismatch-badge" className="mt-1 inline-flex items-center gap-1 rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-bold text-amber-800">
            ⚠️ مخالفة لعملة الفرع ({branch.currency})
          </span>
        )}
      </div>
      <input className="rounded border p-2 md:col-span-2" placeholder="سبب عدم الربط بإرسالية/استلام *" value={f.reason} onChange={(e) => setF({ ...f, reason: e.target.value })} />
      <input className="rounded border p-2" placeholder="ملاحظات" value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} />
      <input className="rounded border p-2" placeholder="مرفقات (روابط بفاصلة سطر)" value={f.attachments} onChange={(e) => setF({ ...f, attachments: e.target.value })} />
    </div>
    {supplierId && !svcs.length && <p className="text-sm font-bold text-rose-700">لا خدمات مرتبطة بهذا المورد؛ اربطها من ملف المورد أولاً.</p>}
    {rows.map((r, i) => <div key={i} className="cx-filter-grid rounded bg-slate-50 p-2">
      <select className="rounded border p-2 md:col-span-2" aria-label="الخدمة" value={r.serviceId} onChange={(e) => setRows((a) => a.map((x, j) => (j === i ? { ...x, serviceId: e.target.value } : x)))}><option value="">— الخدمة —</option>{svcs.map((s) => <option key={s.service_id} value={s.service_id}>{s.name}</option>)}</select>
      <input className="rounded border p-2" type="number" min="0" step="0.001" aria-label="الكمية" value={r.quantity} onChange={(e) => setRows((a) => a.map((x, j) => (j === i ? { ...x, quantity: e.target.value } : x)))} />
      <select className="rounded border p-2" aria-label="وحدة التسعير" value={r.unit} onChange={(e) => setRows((a) => a.map((x, j) => (j === i ? { ...x, unit: e.target.value as PricingUnit } : x)))}>{(Object.keys(UNIT_LABEL) as PricingUnit[]).map((u) => <option key={u} value={u}>{UNIT_LABEL[u]}</option>)}</select>
      <input className="rounded border p-2" type="number" min="0" step="0.0001" aria-label="السعر" placeholder="السعر" value={r.price} onChange={(e) => setRows((a) => a.map((x, j) => (j === i ? { ...x, price: e.target.value } : x)))} />
      <button type="button" className="rounded border bg-white p-2 text-xs font-bold text-rose-700" onClick={() => setRows((a) => (a.length > 1 ? a.filter((_, j) => j !== i) : a))}>حذف</button>
    </div>)}
    <div className="flex flex-wrap items-center gap-3"><button type="button" className="text-sm font-bold text-indigo-700" onClick={() => setRows((a) => [...a, { serviceId: '', description: '', quantity: '1', unit: 'FIXED', price: '' }])}>+ إضافة خدمة</button>
      <b className="text-sm">الإجمالي: {nf(total)} {activeCur}</b>
      <button type="button" disabled={!valid || busy} onClick={() => void save()} className="rounded-lg bg-emerald-600 px-4 py-2 text-sm font-black text-white disabled:opacity-50">إنشاء الفاتورة المستقلة</button>{err && <span className="text-sm font-bold text-rose-700">{err}</span>}</div>
  </div>;
}
