import * as XLSX from 'xlsx';

/** تصدير جدول إلى Excel (ورقة واحدة، اتجاه من اليمين لليسار). */
export function exportRowsToXlsx(
  fileName: string,
  sheetName: string,
  header: string[],
  rows: Array<Array<string | number | null>>,
  metaRows?: Array<[string, string | number | null]>,
) {
  const top: Array<Array<string | number | null>> = metaRows && metaRows.length
    ? [...metaRows.map(([k, v]) => [k, v ?? '']), []]
    : [];
  const ws = XLSX.utils.aoa_to_sheet([...top, header, ...rows]);
  ws['!cols'] = header.map((h) => ({ wch: Math.max(14, h.length + 5) }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, sheetName.slice(0, 31));
  wb.Workbook = { Views: [{ RTL: true }] };
  XLSX.writeFile(wb, fileName.endsWith('.xlsx') ? fileName : `${fileName}.xlsx`);
}

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] as string));

/** طباعة بهوية CLOTEX (واجهة الطباعة في المتصفح؛ «حفظ كـ PDF» من نافذة الطباعة نفسها). */
export function printTable(title: string, subtitle: string, header: string[], rows: Array<Array<string | number | null>>, footer?: string) {
  const w = window.open('', '_blank', 'width=1000,height=800');
  if (!w) return;
  w.document.write(`<!doctype html><html dir="rtl" lang="ar"><head><meta charset="utf-8"><title>${esc(title)}</title><style>
    body{font-family:Tahoma,Arial,sans-serif;margin:24px;color:#0f172a} .brand{display:flex;justify-content:space-between;align-items:center;border-bottom:3px solid #4f46e5;padding-bottom:8px;margin-bottom:12px}
    .brand b{font-size:22px;letter-spacing:2px;color:#4f46e5} h1{font-size:18px;margin:0} .sub{color:#475569;font-size:12px;margin:4px 0 12px}
    table{width:100%;border-collapse:collapse;font-size:12px} th{background:#eef2ff;text-align:right;padding:6px;border:1px solid #cbd5e1} td{padding:5px 6px;border:1px solid #e2e8f0}
    td.n{text-align:left;direction:ltr;font-variant-numeric:tabular-nums} .foot{margin-top:12px;font-size:12px;color:#334155} @media print{button{display:none}}</style></head><body>
    <div class="brand"><div><h1>${esc(title)}</h1><div class="sub">${esc(subtitle)}</div></div><b>CLOTEX</b></div>
    <table><thead><tr>${header.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>
    ${rows.map((r) => `<tr>${r.map((c) => `<td class="${typeof c === 'number' ? 'n' : ''}">${esc(typeof c === 'number' ? c.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : c)}</td>`).join('')}</tr>`).join('')}
    </tbody></table>${footer ? `<div class="foot">${esc(footer)}</div>` : ''}<script>window.onload=()=>setTimeout(()=>window.print(),300)</script></body></html>`);
  w.document.close();
}

export const fmtMoney = (n: number | string | null | undefined) => Number(n ?? 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
