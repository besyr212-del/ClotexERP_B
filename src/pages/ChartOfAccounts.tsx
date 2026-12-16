import type React from 'react';
import { useLiveRefresh } from '../lib/liveSync';
import { DocLink } from '../components/accounts/DocLink';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronLeft, FileSpreadsheet, History, Maximize2, Plus, Printer, Search, Sparkles } from 'lucide-react';
import { useToast } from '../components/NonBlockingToast';
import { AuditTrailModal } from '../components/accounts/AuditTrailModal';
import { ReasonDialog } from '../components/accounts/ReasonDialog';
import {
  accountTypeLabel, createGlAccount, deleteGlAccount, fetchAccountStatement, fetchAccountTree, seedOperatingAccounts, setGlAccountActive, updateGlAccount,
  type AccountNode, type AccountStatement, type GlAccountType,
} from '../lib/api/accountsApi';
import { exportRowsToXlsx, fmtMoney, printTable } from '../lib/accountsExport';

const errMsg = (e: unknown) => (e instanceof Error ? e.message : 'حدث خطأ');
const DEBIT_NATURE: GlAccountType[] = ['ASSET', 'EXPENSE'];
/** رصيد بطبيعة الحساب: موجب = الجانب الطبيعي. نعرضه مع كلمة مدين/دائن صريحة. */
const sideOf = (type: GlAccountType, balance: number) => ((balance >= 0) === DEBIT_NATURE.includes(type) ? 'مدين' : 'دائن');
const balanceChips = (n: AccountNode) => Object.entries(n.byCurrency ?? {}).filter(([, v]) => Math.abs(v.balance) > 0.004).map(([c, v]) => ({ c, text: `${fmtMoney(Math.abs(v.balance))} ${c} ${sideOf(n.type, v.balance)}` }));
const roleLabel = (n: AccountNode) => (n.systemKey ? 'حساب نظام' : n.role ? 'حساب عهدة' : null);

export function ChartOfAccounts() {
  const { showToast } = useToast();
  const toast = (message: string, type: 'success' | 'error' | 'info' = 'success') => showToast({ message, type });
  const [nodes, setNodes] = useState<AccountNode[]>([]);
  const [loading, setLoading] = useState(true);
  const [q, setQ] = useState('');
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [selId, setSelId] = useState<string | null>(null);
  const [stmt, setStmt] = useState<AccountStatement | null>(null);
  const [filters, setFilters] = useState({ dateFrom: '', dateTo: '', currency: '', sourceType: '', search: '' });
  const [form, setForm] = useState<null | { mode: 'create' | 'edit'; parentId: string | null }>(null);
  const [fv, setFv] = useState({ name: '', code: '', isPosting: true, voucherUsable: false, description: '', accountType: 'ASSET' as GlAccountType, reason: '' });
  const [full, setFull] = useState(false);
  const [audit, setAudit] = useState<AccountNode | null>(null);
  const [dialog, setDialog] = useState<null | { kind: 'active' | 'delete' }>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try { setNodes(await fetchAccountTree()); } catch (e) { toast(errMsg(e), 'error'); } finally { setLoading(false); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useLiveRefresh(['accounts'], () => void load(), 30000);
  useEffect(() => { void load(); }, [load]);

  const children = useMemo(() => {
    const m = new Map<string | null, AccountNode[]>();
    for (const n of nodes) { const k = n.parentId; m.set(k, [...(m.get(k) ?? []), n]); }
    for (const v of m.values()) v.sort((a, b) => a.code.localeCompare(b.code, undefined, { numeric: true }));
    return m;
  }, [nodes]);
  const sel = nodes.find((n) => n.id === selId) ?? null;

  const matches = useMemo(() => {
    const s = q.trim().toLowerCase();
    if (!s) return null;
    const hit = new Set<string>(); const byId = new Map(nodes.map((n) => [n.id, n]));
    for (const n of nodes) {
      if (`${n.code} ${n.name}`.toLowerCase().includes(s)) { let cur: AccountNode | undefined = n; while (cur) { hit.add(cur.id); cur = cur.parentId ? byId.get(cur.parentId) : undefined; } }
    }
    return hit;
  }, [q, nodes]);

  const loadStatement = useCallback(async (id: string, f = filters) => {
    try { setStmt(await fetchAccountStatement(id, f)); } catch (e) { setStmt(null); toast(errMsg(e), 'error'); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filters]);
  useEffect(() => { if (selId) void loadStatement(selId); else setStmt(null); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [selId]);

  const toggle = (id: string) => setOpen((p) => { const n = new Set(p); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const expandAll = () => setOpen(new Set(nodes.filter((n) => n.childCount > 0).map((n) => n.id)));
  const collapseAll = () => setOpen(new Set());

  const renderNode = (n: AccountNode, depth: number): React.ReactNode => {
    if (matches && !matches.has(n.id)) return null;
    const kids = children.get(n.id) ?? [];
    const expanded = matches ? true : open.has(n.id);
    const chips = balanceChips(n);
    return (
      <div key={n.id}>
        <div onClick={() => setSelId(n.id)} data-testid={`acc-row-${n.code}`}
          className={`flex items-center gap-2 py-1.5 pe-2 rounded-lg cursor-pointer text-sm ${selId === n.id ? 'bg-indigo-100' : 'hover:bg-slate-100'} ${n.isActive ? '' : 'opacity-50'}`} style={{ paddingInlineStart: 8 + depth * 16 }}>
          {kids.length > 0 ? (
            <button type="button" onClick={(e) => { e.stopPropagation(); toggle(n.id); }} className="p-0.5" aria-label={expanded ? 'طي' : 'توسيع'}>{expanded ? <ChevronDown size={16} /> : <ChevronLeft size={16} />}</button>
          ) : <span className="w-5" />}
          <span className="font-mono text-xs text-slate-500 shrink-0">{n.code}</span>
          <span className={`truncate ${n.isPosting ? '' : 'font-bold'}`}>{n.name}</span>
          {!n.isPosting && <span className="text-[10px] bg-slate-200 rounded px-1 shrink-0">مجموعة · {n.childCount}</span>}
          {!n.isActive && <span className="text-[10px] bg-rose-100 text-rose-700 rounded px-1 shrink-0">موقوف</span>}
          <span className="ms-auto text-[11px] text-slate-600 tabular-nums text-left shrink-0" dir="ltr">{chips.length ? chips.map((x) => <div key={x.c}>{x.text}</div>) : '—'}</span>
        </div>
        {expanded && kids.map((k) => renderNode(k, depth + 1))}
      </div>
    );
  };

  const openForm = (mode: 'create' | 'edit', parentId: string | null) => {
    if (mode === 'edit' && sel) setFv({ name: sel.name, code: sel.code, isPosting: sel.isPosting, voucherUsable: sel.voucherUsable, description: sel.description ?? '', accountType: sel.type, reason: '' });
    else setFv({ name: '', code: '', isPosting: true, voucherUsable: false, description: '', accountType: sel?.type ?? 'ASSET', reason: '' });
    setForm({ mode, parentId });
  };

  const submit = async () => {
    if (!form) return;
    try {
      if (form.mode === 'create') {
        const r = await createGlAccount({ parentId: form.parentId, code: fv.code.trim() || null, name: fv.name.trim(), accountType: form.parentId ? undefined : fv.accountType, isPosting: fv.isPosting, voucherUsable: fv.isPosting && fv.voucherUsable, description: fv.description || null });
        toast('تم إنشاء الحساب'); setSelId(r.id);
        if (form.parentId) setOpen((p) => new Set(p).add(form.parentId as string));
      } else if (sel) {
        await updateGlAccount(sel.id, { name: fv.name.trim(), code: fv.code.trim(), voucherUsable: fv.voucherUsable, description: fv.description || null, reason: fv.reason.trim() });
        toast('تم حفظ التعديل');
      }
      setForm(null); await load();
    } catch (e) { toast(errMsg(e), 'error'); }
  };

  const stmtRows = () => (stmt?.rows ?? []).map((r) => [r.date?.slice(0, 10), r.typeLabel, r.documentNo || r.entryNo, r.description, r.accountLabel, r.debit, r.credit, r.balance, r.currency] as Array<string | number | null>);
  const stmtHead = ['التاريخ', 'النوع', 'رقم المستند', 'البيان', 'الحساب', 'مدين', 'دائن', 'الرصيد', 'العملة'];
  const stmtSub = () => (stmt ? `${stmt.account.code} — ${stmt.account.name}${stmt.account.isGroup ? ' (مجموعة: يشمل الحسابات الفرعية)' : ''}` : '');
  const ccys = stmt ? Array.from(new Set([...Object.keys(stmt.opening), ...Object.keys(stmt.totals), ...Object.keys(stmt.closing)])) : [];

  const statementBlock = (big?: boolean) => (
    <div className="space-y-2">
      <div className="grid grid-cols-2 md:grid-cols-5 gap-2 text-sm">
        <input type="date" value={filters.dateFrom} onChange={(e) => setFilters({ ...filters, dateFrom: e.target.value })} className="p-2 border rounded-lg" aria-label="من تاريخ" />
        <input type="date" value={filters.dateTo} onChange={(e) => setFilters({ ...filters, dateTo: e.target.value })} className="p-2 border rounded-lg" aria-label="إلى تاريخ" />
        <input placeholder="العملة (USD…)" value={filters.currency} onChange={(e) => setFilters({ ...filters, currency: e.target.value.toUpperCase() })} className="p-2 border rounded-lg" />
        <input placeholder="بحث في البيان/المستند" value={filters.search} onChange={(e) => setFilters({ ...filters, search: e.target.value })} className="p-2 border rounded-lg col-span-2 md:col-span-2" />
      </div>
      <div className="flex flex-wrap gap-2">
        <button type="button" onClick={() => sel && loadStatement(sel.id)} className="px-3 py-1.5 bg-indigo-600 text-white rounded-lg text-sm">عرض</button>
        <button type="button" disabled={!stmt} onClick={() => stmt && printTable('كشف حساب', stmtSub(), stmtHead, stmtRows(), stmt.note ?? undefined)} className="px-3 py-1.5 bg-slate-100 border rounded-lg text-sm flex items-center gap-1"><Printer size={14} />طباعة / PDF</button>
        <button type="button" disabled={!stmt} onClick={() => stmt && exportRowsToXlsx(`statement-${stmt.account.code}`, 'كشف حساب', stmtHead, stmtRows())} className="px-3 py-1.5 bg-slate-100 border rounded-lg text-sm flex items-center gap-1"><FileSpreadsheet size={14} />Excel</button>
        {!big && <button type="button" disabled={!stmt} onClick={() => setFull(true)} className="px-3 py-1.5 bg-slate-100 border rounded-lg text-sm flex items-center gap-1" data-testid="stmt-full"><Maximize2 size={14} />ملء الشاشة</button>}
      </div>
      {stmt && (
        <div data-testid="statement-table" className="space-y-2">
          <div className="grid gap-2" style={{ gridTemplateColumns: 'repeat(auto-fit,minmax(210px,1fr))' }}>
            {ccys.map((c) => (
              <div key={c} className="border rounded-lg p-2 text-xs bg-slate-50" dir="ltr">
                <div className="font-bold text-sm">{c}</div>
                <div>رصيد افتتاحي: {fmtMoney(stmt.opening[c] ?? 0)}</div>
                <div>حركات مدينة: {fmtMoney(stmt.totals[c]?.debit ?? 0)}</div>
                <div>حركات دائنة: {fmtMoney(stmt.totals[c]?.credit ?? 0)}</div>
                <div className="font-bold">رصيد ختامي: {fmtMoney(stmt.closing[c] ?? 0)}</div>
              </div>
            ))}
          </div>
          <div className={`overflow-auto ${big ? 'max-h-[70vh]' : 'max-h-[42vh]'}`}>
            <table className="w-full text-xs">
              <thead className="sticky top-0"><tr className="bg-slate-100">{stmtHead.map((h) => <th key={h} className="p-1.5 text-right">{h}</th>)}</tr></thead>
              <tbody>
                {stmt.rows.map((r, i) => (
                  <tr key={`${r.entryId}-${i}`} className="border-t">
                    <td className="p-1.5 whitespace-nowrap">{r.date?.slice(0, 10)}</td><td className="p-1.5">{r.typeLabel}</td><td className="p-1.5"><DocLink sourceType={r.sourceType} sourceId={r.sourceId} entryId={r.entryId} label={r.documentNo || r.entryNo} /></td><td className="p-1.5">{r.description}</td><td className="p-1.5">{r.accountLabel}</td>
                    <td className="p-1.5 tabular-nums" dir="ltr">{r.debit ? fmtMoney(r.debit) : ''}</td><td className="p-1.5 tabular-nums" dir="ltr">{r.credit ? fmtMoney(r.credit) : ''}</td><td className="p-1.5 tabular-nums" dir="ltr">{fmtMoney(r.balance)}</td><td className="p-1.5">{r.currency}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {stmt.rows.length === 0 && <p className="text-xs text-slate-500 p-2">لا توجد حركات ضمن المرشحات.</p>}
          </div>
          {stmt.note && <p className="text-xs text-amber-700">{stmt.note}</p>}
        </div>
      )}
    </div>
  );

  return (
    <div className="p-4 space-y-3" dir="rtl">
      <div className="flex flex-wrap items-center gap-2">
        <h1 className="text-xl font-bold">شجرة الحسابات</h1>
        <div className="relative">
          <Search size={16} className="absolute top-2.5 start-2 text-slate-400" />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="بحث بالرقم أو الاسم" className="ps-8 p-2 border border-slate-200 rounded-lg bg-white" />
        </div>
        <button type="button" onClick={expandAll} className="px-3 py-2 bg-white border rounded-lg text-sm">توسيع الكل</button>
        <button type="button" onClick={collapseAll} className="px-3 py-2 bg-white border rounded-lg text-sm">طي الكل</button>
        <button type="button" onClick={() => openForm('create', null)} className="px-3 py-2 bg-indigo-600 text-white rounded-lg flex items-center gap-1"><Plus size={16} />حساب رئيسي</button>
        <button type="button" onClick={async () => { try { const r = await seedOperatingAccounts(); toast(r.created.length ? `أُنشئت ${r.created.length} حسابات تشغيلية` : 'الحسابات التشغيلية موجودة مسبقاً', 'info'); await load(); } catch (e) { toast(errMsg(e), 'error'); } }} className="px-3 py-2 bg-slate-100 border rounded-lg flex items-center gap-1"><Sparkles size={16} />تجهيز الحسابات التشغيلية</button>
      </div>

      <div className="grid gap-3 lg:grid-cols-[minmax(320px,2fr)_3fr]">
        <div className="bg-white border rounded-xl p-2 max-h-[80vh] overflow-auto" data-testid="accounts-tree">
          {loading ? <p className="p-4 text-slate-500">جارٍ التحميل…</p> : (children.get(null) ?? []).map((n) => renderNode(n, 0))}
        </div>

        <div className="bg-white border rounded-xl p-4 space-y-3 max-h-[80vh] overflow-auto">
          {!sel ? <p className="text-slate-500">اختر حساباً من الشجرة لعرض تفاصيله وكشفه.</p> : (
            <>
              <div>
                <h2 className="font-bold text-lg">{sel.code} — {sel.name}</h2>
                <div className="flex flex-wrap gap-1.5 mt-1 text-xs">
                  <span className="bg-slate-100 rounded px-2 py-0.5">{accountTypeLabel[sel.type]} · طبيعته {DEBIT_NATURE.includes(sel.type) ? 'مدين' : 'دائن'}</span>
                  <span className="bg-slate-100 rounded px-2 py-0.5">{sel.isPosting ? 'حساب حركة (يقبل الترحيل)' : `حساب مجموعة — ${sel.childCount} حسابات فرعية`}</span>
                  <span className={`rounded px-2 py-0.5 ${sel.isActive ? 'bg-emerald-100 text-emerald-800' : 'bg-rose-100 text-rose-700'}`}>{sel.isActive ? 'فعّال' : 'موقوف'}</span>
                  {sel.voucherUsable && <span className="bg-indigo-100 text-indigo-800 rounded px-2 py-0.5">متاح للسندات</span>}
                  {roleLabel(sel) && <span className="bg-amber-100 text-amber-800 rounded px-2 py-0.5">{roleLabel(sel)}</span>}
                </div>
                {sel.description && <p className="text-sm mt-1">{sel.description}</p>}
                <div className="text-sm mt-2 space-y-0.5 tabular-nums" dir="ltr">{balanceChips(sel).map((x) => <div key={x.c}>{x.text}</div>)}{balanceChips(sel).length === 0 && <span className="text-slate-400">بلا رصيد</span>}</div>
              </div>
              <div className="flex flex-wrap gap-2">
                {!sel.isPosting && <button type="button" onClick={() => openForm('create', sel.id)} className="px-3 py-1.5 bg-indigo-600 text-white rounded-lg text-sm" data-testid="btn-add-child">+ حساب فرعي</button>}
                <button type="button" onClick={() => openForm('edit', sel.parentId)} className="px-3 py-1.5 bg-slate-100 border rounded-lg text-sm">تعديل</button>
                <button type="button" onClick={() => setDialog({ kind: 'active' })} className="px-3 py-1.5 bg-amber-100 border border-amber-200 rounded-lg text-sm">{sel.isActive ? 'إيقاف' : 'إعادة تفعيل'}</button>
                {!sel.hasMovements && sel.childCount === 0 && !sel.systemKey && !sel.role && <button type="button" onClick={() => setDialog({ kind: 'delete' })} className="px-3 py-1.5 bg-rose-100 border border-rose-200 rounded-lg text-sm">حذف</button>}
                <button type="button" onClick={() => setAudit(sel)} className="px-3 py-1.5 bg-slate-100 border rounded-lg text-sm flex items-center gap-1" data-testid="btn-account-audit"><History size={14} />سجل العمليات</button>
              </div>
              <div className="border-t pt-3"><h3 className="font-bold mb-2">كشف الحساب</h3>{statementBlock()}</div>
            </>
          )}
        </div>
      </div>

      {form && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50" role="dialog">
          <div className="bg-white rounded-xl p-5 w-full max-w-md space-y-3">
            <h3 className="font-bold">{form.mode === 'create' ? (form.parentId ? 'حساب فرعي جديد' : 'حساب رئيسي جديد') : 'تعديل الحساب'}</h3>
            <input value={fv.name} onChange={(e) => setFv({ ...fv, name: e.target.value })} placeholder="اسم الحساب" className="w-full p-2.5 border rounded-lg" data-testid="acc-name" />
            <input value={fv.code} onChange={(e) => setFv({ ...fv, code: e.target.value })} placeholder="رقم الحساب (اتركه فارغاً للترقيم التلقائي)" className="w-full p-2.5 border rounded-lg" />
            {form.mode === 'create' && !form.parentId && (
              <select value={fv.accountType} onChange={(e) => setFv({ ...fv, accountType: e.target.value as GlAccountType })} className="w-full p-2.5 border rounded-lg">
                {(Object.keys(accountTypeLabel) as GlAccountType[]).map((t) => <option key={t} value={t}>{accountTypeLabel[t]}</option>)}
              </select>
            )}
            {form.mode === 'create' && <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={fv.isPosting} onChange={(e) => setFv({ ...fv, isPosting: e.target.checked })} />حساب حركة (يقبل الترحيل) — بدونه يكون مجموعة</label>}
            {(form.mode === 'edit' ? sel?.isPosting : fv.isPosting) && <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={fv.voucherUsable} onChange={(e) => setFv({ ...fv, voucherUsable: e.target.checked })} />متاح للاستخدام المباشر في سندات القبض والصرف</label>}
            <textarea value={fv.description} onChange={(e) => setFv({ ...fv, description: e.target.value })} placeholder="وصف (اختياري)" className="w-full p-2.5 border rounded-lg" />
            {form.mode === 'edit' && <input value={fv.reason} onChange={(e) => setFv({ ...fv, reason: e.target.value })} placeholder="سبب التعديل (إلزامي)" className="w-full p-2.5 border rounded-lg" />}
            <div className="flex gap-2 justify-end">
              <button type="button" onClick={() => setForm(null)} className="px-3 py-2 bg-slate-100 rounded-lg">إلغاء</button>
              <button type="button" onClick={submit} className="px-3 py-2 bg-indigo-600 text-white rounded-lg" data-testid="acc-save">حفظ</button>
            </div>
          </div>
        </div>
      )}

      {full && sel && (
        <div className="fixed inset-0 bg-white z-[55] p-4 overflow-auto" dir="rtl" data-testid="stmt-fullscreen">
          <div className="flex items-center justify-between mb-3"><h2 className="font-bold text-lg">كشف حساب — {sel.code} {sel.name}</h2><button type="button" onClick={() => setFull(false)} className="px-3 py-1.5 bg-slate-100 border rounded-lg">إغلاق</button></div>
          {statementBlock(true)}
        </div>
      )}

      {audit && <AuditTrailModal title={`${audit.code} ${audit.name}`} path={`/api/accounts-tree/${audit.id}/audit`} onClose={() => setAudit(null)} />}

      {dialog && sel && dialog.kind === 'active' && (
        <ReasonDialog title={sel.isActive ? `إيقاف الحساب ${sel.code}` : `إعادة تفعيل الحساب ${sel.code}`} message={sel.isActive ? 'يُمنع الإيقاف إن وُجد رصيد أو حسابات فرعية فعّالة.' : undefined} danger={sel.isActive}
          onClose={() => setDialog(null)} onConfirm={async (reason) => { try { await setGlAccountActive(sel.id, !sel.isActive, reason); toast('تم'); setDialog(null); await load(); } catch (e) { toast(errMsg(e), 'error'); } }} />
      )}
      {dialog && sel && dialog.kind === 'delete' && (
        <ReasonDialog title={`حذف الحساب ${sel.code}`} message="الحذف مسموح فقط لحساب بلا حركات ولا حسابات فرعية ولا إعدادات تشغيلية." confirmLabel="حذف"
          onClose={() => setDialog(null)} onConfirm={async (reason) => { try { await deleteGlAccount(sel.id, reason); toast('تم الحذف'); setSelId(null); setDialog(null); await load(); } catch (e) { toast(errMsg(e), 'error'); } }} />
      )}
    </div>
  );
}
