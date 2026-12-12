import { useCallback, useEffect, useState } from 'react';
import { DocLink } from './DocLink';
import { FileSpreadsheet, Printer } from 'lucide-react';
import { fetchAccountStatement, type AccountStatement } from '../../lib/api/accountsApi';
import { exportRowsToXlsx, fmtMoney, printTable } from '../../lib/accountsExport';

export const STMT_HEAD = ['التاريخ', 'النوع', 'رقم المستند', 'البيان', 'الحساب', 'مدين', 'دائن', 'الرصيد', 'العملة'];
export const stmtRows = (s: AccountStatement) => s.rows.map((r) => [r.date?.slice(0, 10), r.typeLabel, r.documentNo || r.entryNo, r.description, r.accountLabel, r.debit, r.credit, r.balance, r.currency] as Array<string | number | null>);

/** عرض كشف حساب: ملخص لكل عملة (افتتاحي/مدين/دائن/ختامي) + الجدول. */
export function StatementView({ stmt, maxH = 'max-h-[60vh]' }: { stmt: AccountStatement; maxH?: string }) {
  const ccys = Array.from(new Set([...Object.keys(stmt.opening), ...Object.keys(stmt.totals), ...Object.keys(stmt.closing)]));
  return (
    <div className="space-y-2" data-testid="statement-view">
      <div className="grid gap-2" style={{ gridTemplateColumns: 'repeat(auto-fit,minmax(210px,1fr))' }}>
        {ccys.map((c) => (
          <div key={c} className="border rounded-lg p-2 text-xs bg-slate-50" dir="ltr">
            <div className="font-bold text-sm">{c}</div>
            <div>رصيد افتتاحي: {fmtMoney(stmt.opening[c] ?? 0)}</div><div>حركات مدينة: {fmtMoney(stmt.totals[c]?.debit ?? 0)}</div>
            <div>حركات دائنة: {fmtMoney(stmt.totals[c]?.credit ?? 0)}</div><div className="font-bold">رصيد ختامي: {fmtMoney(stmt.closing[c] ?? 0)}</div>
          </div>
        ))}
      </div>
      <div className={`overflow-auto ${maxH}`}>
        <table className="w-full text-xs">
          <thead className="sticky top-0"><tr className="bg-slate-100">{STMT_HEAD.map((h) => <th key={h} className="p-1.5 text-right">{h}</th>)}</tr></thead>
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
  );
}

/** نافذة كشف حساب كاملة بفلاتر وطباعة/Excel لأي حساب (مثل حساب عهدة شخص). */
export function AccountStatementModal({ accountId, title, onClose }: { accountId: string; title: string; onClose: () => void }) {
  const [f, setF] = useState({ dateFrom: '', dateTo: '', currency: '', sourceType: '', search: '' });
  const [stmt, setStmt] = useState<AccountStatement | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(() => { fetchAccountStatement(accountId, f).then((s) => { setStmt(s); setErr(null); }).catch((e) => setErr(e instanceof Error ? e.message : 'تعذّر التحميل')); }, [accountId, f]);
  useEffect(() => { load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [accountId]);
  return (
    <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-[60] p-4" role="dialog" aria-modal="true" data-testid="statement-modal">
      <div className="bg-white rounded-xl w-full max-w-5xl max-h-[92vh] overflow-auto p-5 space-y-3" dir="rtl">
        <div className="flex items-center justify-between"><h3 className="font-bold text-lg">كشف حساب — {title}</h3><button type="button" onClick={onClose} className="px-2 py-1 bg-slate-100 rounded-lg">إغلاق</button></div>
        <div className="grid grid-cols-2 md:grid-cols-4 gap-2 text-sm">
          <input type="date" value={f.dateFrom} onChange={(e) => setF({ ...f, dateFrom: e.target.value })} className="p-2 border rounded-lg" aria-label="من" />
          <input type="date" value={f.dateTo} onChange={(e) => setF({ ...f, dateTo: e.target.value })} className="p-2 border rounded-lg" aria-label="إلى" />
          <input placeholder="العملة" value={f.currency} onChange={(e) => setF({ ...f, currency: e.target.value.toUpperCase() })} className="p-2 border rounded-lg" />
          <button type="button" onClick={load} className="px-3 py-2 bg-indigo-600 text-white rounded-lg">عرض</button>
        </div>
        {stmt && <div className="flex gap-2">
          <button type="button" onClick={() => printTable('كشف حساب', title, STMT_HEAD, stmtRows(stmt))} className="px-3 py-1.5 bg-slate-100 border rounded-lg text-sm flex items-center gap-1"><Printer size={14} />طباعة / PDF</button>
          <button type="button" onClick={() => exportRowsToXlsx(`statement-${stmt.account.code}`, 'كشف حساب', STMT_HEAD, stmtRows(stmt))} className="px-3 py-1.5 bg-slate-100 border rounded-lg text-sm flex items-center gap-1"><FileSpreadsheet size={14} />Excel</button>
        </div>}
        {err && <p className="text-rose-600 text-sm">{err}</p>}
        {stmt && <StatementView stmt={stmt} maxH="max-h-[55vh]" />}
      </div>
    </div>
  );
}
