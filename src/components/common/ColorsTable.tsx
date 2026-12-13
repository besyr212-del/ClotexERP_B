import React, { useEffect, useState } from 'react';

type Row = { name: string; code: string; qty: string };
const clean = (x: string) => x.replace(/[\t,;\n]/g, ' ');
const serialize = (rows: Row[]) => rows.filter((r) => r.name.trim() || r.code.trim() || r.qty.trim()).map((r) => [clean(r.name).trim(), clean(r.code).trim(), clean(r.qty).trim()].join(', ')).join('\n');
const parse = (v: string): Row[] => v.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => { const [name, code, qty] = l.split(/[\t,;]/).map((x) => x.trim()); return { name: name ?? '', code: code ?? '', qty: qty ?? '' }; });

/** جدول ألوان وكميات (اللون، الكود، الكمية) بدل النص الحر. القيمة تبقى بصيغة سطر لكل لون «اسم, كود, كمية» لتتوافق مع بقية الشاشة. */
export const ColorsTable: React.FC<{ value: string; onChange: (v: string) => void; disabled?: boolean; unit?: string; testId?: string }> = ({ value, onChange, disabled, unit = 'م', testId }) => {
  const [rows, setRows] = useState<Row[]>(() => parse(value));
  useEffect(() => { if (value !== serialize(rows)) setRows(parse(value)); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [value]);
  const apply = (next: Row[]) => { setRows(next); onChange(serialize(next)); };
  const set = (i: number, patch: Partial<Row>) => apply(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const total = rows.reduce((a, r) => a + (Number(r.qty) > 0 ? Number(r.qty) : 0), 0);
  const cell = 'w-full rounded border border-slate-300 px-2 py-1 text-sm';
  return (
    <div className="rounded-lg border border-slate-200" data-testid={testId ?? 'colors-table'}>
      <table className="w-full text-sm">
        <thead className="bg-slate-50 text-xs text-slate-600"><tr><th className="px-2 py-1 text-start">اللون</th><th className="px-2 py-1 text-start">الكود</th><th className="px-2 py-1 text-start">الكمية ({unit})</th><th /></tr></thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i} className="border-t border-slate-100">
              <td className="p-1"><input disabled={disabled} className={cell} value={r.name} onChange={(e) => set(i, { name: e.target.value })} /></td>
              <td className="p-1"><input disabled={disabled} className={cell} value={r.code} onChange={(e) => set(i, { code: e.target.value })} /></td>
              <td className="p-1"><input disabled={disabled} type="number" min="0" className={cell} value={r.qty} onChange={(e) => set(i, { qty: e.target.value })} /></td>
              <td className="p-1 text-center">{!disabled && <button type="button" title="حذف السطر" className="text-rose-600" onClick={() => apply(rows.filter((_, j) => j !== i))}>✕</button>}</td>
            </tr>
          ))}
          {!rows.length && <tr><td colSpan={4} className="px-2 py-3 text-center text-xs text-slate-400">لا ألوان بعد</td></tr>}
        </tbody>
        <tfoot><tr className="border-t bg-slate-50 text-xs"><td className="px-2 py-1" colSpan={2}>{!disabled && <button type="button" data-testid="colors-add" className="font-bold text-indigo-700" onClick={() => setRows([...rows, { name: '', code: '', qty: '' }])}>+ إضافة لون</button>}</td><td className="px-2 py-1 font-bold" colSpan={2}>الإجمالي: {Math.round(total * 100) / 100}</td></tr></tfoot>
      </table>
    </div>
  );
};
