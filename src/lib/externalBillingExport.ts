import * as XLSX from 'xlsx';
import { exportPdfFromHtmlString } from './pdfExport';
import { UNIT_LABEL, type BillingLine, type BillingRoll } from './api/externalMfgApi';

/** طباعة/تصدير مستندات المصنعيات (استلام + خدمات): للقراءة فقط، لا يغيّر حالة أي مستند. */
export type BillingExportMode = 'DETAILED' | 'SUMMARY';
export interface BillingExportDoc { key: string; lines: BillingLine[]; rolls?: BillingRoll[] }

const esc = (v: unknown) => String(v ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
const nf = (n: unknown, d = 2) => (n == null || n === '' ? '' : Number(n).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }));

export const pricingStatusOf = (ls: BillingLine[]) => {
  const live = ls.filter((l) => l.status !== 'EXCLUDED');
  if (!live.length) return 'ملغاة';
  if (live.every((l) => l.status === 'PENDING')) return 'بانتظار التسعير';
  return live.some((l) => l.status === 'PENDING') ? 'مسعّرة جزئياً' : 'مسعّرة';
};
export const billingStatusOf = (ls: BillingLine[]) => {
  const live = ls.filter((l) => l.status !== 'EXCLUDED');
  if (!live.length) return 'ملغاة';
  if (live.every((l) => l.status === 'INVOICED')) return 'مفوترة';
  return live.some((l) => l.status === 'INVOICED') ? 'مفوترة جزئياً' : 'غير مفوترة';
};
/** مجاميع المستحق لكل عملة: الخدمات الملغاة مستبعدة، وغير المسعّر لا يدخل. */
export const dueTotals = (ls: BillingLine[]) => {
  const m = new Map<string, number>();
  for (const l of ls) if (l.status !== 'EXCLUDED' && l.total != null && l.currency_code) m.set(l.currency_code, (m.get(l.currency_code) ?? 0) + Number(l.total));
  return [...m.entries()];
};
const svcName = (l: BillingLine) => l.billed_service_name ?? l.service_name;
const stText = (l: BillingLine) => (l.status === 'EXCLUDED' ? 'ملغاة' : l.status === 'INVOICED' ? 'مفوترة' : l.status === 'PRICED' ? 'مسعّرة' : 'بانتظار التسعير');
const head = (ls: BillingLine[]) => ls[0];

const COLS = ['المورد', 'رقم المصنعية', 'مستند الاستلام', 'ورقة المورد', 'التاريخ', 'الخامة', 'كود الدسان', 'الخدمة', 'المستلم', 'المقبول', 'المعيب', 'المستحق (كمية)', 'وحدة التسعير', 'سعر الوحدة', 'الإجمالي', 'العملة', 'حالة البند', 'رقم الفاتورة', 'سبب الإلغاء'];
const lineCells = (l: BillingLine): Array<string | number> => [l.supplier_name, l.job_no, l.receipt_no ?? '', l.supplier_paper_no ?? '', (l.received_at ?? l.sent_date ?? '').slice(0, 10), l.item_name ?? '', l.item_design_code || l.item_code || '', svcName(l),
  l.received_qty, l.accepted_qty, l.defective_qty, l.billable_qty, UNIT_LABEL[l.pricing_unit], l.unit_price ?? '', l.status === 'EXCLUDED' ? '' : (l.total ?? ''), l.currency_code ?? '', stText(l), l.invoice_no ?? '', l.exclude_note ?? ''];

export function buildBillingHtml(docs: BillingExportDoc[], mode: BillingExportMode): string {
  const sections = docs.map((d) => {
    const h = head(d.lines);
    const tot = dueTotals(d.lines);
    const lineRows = d.lines.map((l) => `<tr class="${l.status === 'EXCLUDED' ? 'x' : ''}"><td>${esc(l.item_name)}<br><small>${esc(l.item_design_code || l.item_code)}</small></td><td>${esc(svcName(l))}</td>`
      + `<td class="n">${nf(l.received_qty, 1)}</td><td class="n">${nf(l.accepted_qty, 1)}</td><td class="n">${nf(l.defective_qty, 1)}</td><td class="n">${nf(l.billable_qty, 1)}</td><td>${esc(UNIT_LABEL[l.pricing_unit])}</td>`
      + `<td class="n">${nf(l.unit_price, 4)}</td><td class="n">${l.status === 'EXCLUDED' ? '' : nf(l.total)}</td><td>${esc(l.currency_code)}</td><td>${esc(stText(l))}${l.status === 'EXCLUDED' ? `<br><small>${esc(l.exclude_note)}</small>` : ''}${l.invoice_no ? `<br><small>${esc(l.invoice_no)}</small>` : ''}</td></tr>`).join('');
    let rollsHtml = '';
    if (mode === 'DETAILED') {
      const byItem = new Map<string, BillingRoll[]>();
      for (const r of d.rolls ?? []) (byItem.get(r.item_id ?? '') ?? byItem.set(r.item_id ?? '', []).get(r.item_id ?? '')!).push(r);
      const names = new Map(d.lines.map((l) => [l.fabric_item_id ?? '', l.item_name ?? '']));
      rollsHtml = [...byItem.entries()].map(([id, rs]) => `<h4>أتواب: ${esc(names.get(id) ?? '')} (${rs.length})</h4><table><thead><tr><th>اللون</th><th>كود اللون</th><th>الباركود</th><th>الباركود الأصلي</th><th>الأمتار</th><th>الوزن كغ</th><th>معيب</th></tr></thead><tbody>`
        + rs.map((r) => `<tr><td>${esc(r.color_name)}</td><td>${esc(r.color_code)}</td><td dir="ltr">${esc(r.barcode)}</td><td dir="ltr">${esc(r.original_barcode)}</td><td class="n">${nf(r.length_m, 2)}</td><td class="n">${nf(r.weight_kg, 2)}</td><td>${r.defective ? 'نعم' : ''}</td></tr>`).join('')
        + `<tr class="t"><td colspan="4">الإجمالي</td><td class="n">${nf(rs.reduce((a, r) => a + r.length_m, 0), 2)}</td><td class="n">${nf(rs.reduce((a, r) => a + (r.weight_kg ?? 0), 0), 2)}</td><td></td></tr></tbody></table>`).join('');
    }
    return `<section><h3>${esc(h.supplier_name)} — مصنعية ${esc(h.job_no)}</h3>`
      + `<p>مستند الاستلام: <b>${esc(h.receipt_no ?? '—')}</b> · ورقة المورد: <b>${esc(h.supplier_paper_no ?? '—')}</b> · التاريخ: <b>${esc((h.received_at ?? h.sent_date ?? '').slice(0, 10) || '—')}</b> · التسعير: <b>${esc(pricingStatusOf(d.lines))}</b> · الفوترة: <b>${esc(billingStatusOf(d.lines))}</b></p>`
      + `<table><thead><tr><th>الخامة / كود الدسان</th><th>الخدمة</th><th>المستلم</th><th>المقبول</th><th>المعيب</th><th>المستحق</th><th>الوحدة</th><th>السعر</th><th>الإجمالي</th><th>العملة</th><th>الحالة</th></tr></thead><tbody>${lineRows}`
      + `${tot.map(([c, v]) => `<tr class="t"><td colspan="8">الإجمالي النهائي المستحق للمورد (بدون الخدمات الملغاة)</td><td class="n">${nf(v)}</td><td colspan="2">${esc(c)}</td></tr>`).join('')}</tbody></table>${rollsHtml}</section>`;
  }).join('');
  const all = new Map<string, number>();
  for (const d of docs) for (const [c, v] of dueTotals(d.lines)) all.set(c, (all.get(c) ?? 0) + v);
  const grand = docs.length > 1 ? `<h3>إجمالي المستندات (${docs.length})</h3>${[...all.entries()].map(([c, v]) => `<p><b>${nf(v)} ${esc(c)}</b></p>`).join('')}` : '';
  return `<div dir="rtl"><style>body,div{font:12px Tahoma,Arial}table{width:100%;border-collapse:collapse;margin:6px 0}th,td{border:1px solid #888;padding:3px 5px;text-align:right}th{background:#eee}.n{text-align:left;direction:ltr}tr.x td{color:#999;text-decoration:line-through}tr.t td{font-weight:bold;background:#f5f5f5}section{page-break-inside:avoid;margin-bottom:14px}small{color:#666}@page{size:A4 landscape;margin:10mm}</style>`
    + `<h2>${mode === 'DETAILED' ? 'مستندات المصنعيات — تفصيلي' : 'مستندات المصنعيات — مختصر'} — ${new Date().toISOString().slice(0, 10)}</h2>${sections}${grand}</div>`;
}

export function printBillingDocs(docs: BillingExportDoc[], mode: BillingExportMode): boolean {
  const w = window.open('', '_blank', 'width=1100,height=800'); if (!w) return false;
  w.document.write(`<!doctype html><html dir="rtl"><head><meta charset="utf-8"><title>مستندات المصنعيات</title></head><body>${buildBillingHtml(docs, mode)}</body></html>`);
  w.document.close(); w.focus(); setTimeout(() => w.print(), 300); return true;
}
export const pdfBillingDocs = (docs: BillingExportDoc[], mode: BillingExportMode) => exportPdfFromHtmlString(buildBillingHtml(docs, mode), 'external-billing', { orientation: 'landscape', containerWidth: '1100px' });

/** Excel: كميات وأسعار كأرقام قابلة للجمع، والباركودات والأكواد نصوص (تحفظ الأصفار البادئة). */
export function excelBillingDocs(docs: BillingExportDoc[], mode: BillingExportMode) {
  const wb = XLSX.utils.book_new();
  const aoa: unknown[][] = [COLS];
  for (const d of docs) for (const l of d.lines) aoa.push(lineCells(l));
  aoa.push([]); aoa.push(['الإجماليات المستحقة (بدون الخدمات الملغاة)']);
  const all = new Map<string, number>();
  for (const d of docs) for (const [c, v] of dueTotals(d.lines)) all.set(c, (all.get(c) ?? 0) + v);
  for (const [c, v] of all) aoa.push(['الإجمالي', '', '', '', '', '', '', '', '', '', '', '', '', '', v, c]);
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  XLSX.utils.book_append_sheet(wb, ws, 'الخدمات');
  if (mode === 'DETAILED') {
    const rolls: unknown[][] = [['رقم المصنعية', 'مستند الاستلام', 'الخامة', 'كود الدسان', 'اللون', 'كود اللون', 'الباركود', 'الباركود الأصلي', 'الأمتار', 'الوزن كغ', 'معيب']];
    for (const d of docs) {
      const names = new Map(d.lines.map((l) => [l.fabric_item_id ?? '', l]));
      for (const r of d.rolls ?? []) {
        const l = names.get(r.item_id ?? '') ?? head(d.lines);
        rolls.push([l.job_no, l.receipt_no ?? '', l.item_name ?? '', l.item_design_code || l.item_code || '', r.color_name ?? '', r.color_code ?? '', String(r.barcode), String(r.original_barcode), r.length_m, r.weight_kg ?? '', r.defective ? 'نعم' : '']);
      }
    }
    const rs = XLSX.utils.aoa_to_sheet(rolls);
    // الباركود/الكود نصوص صريحة (الأصفار البادئة)
    for (const addr of Object.keys(rs)) { if (addr[0] === '!') continue; const c = rs[addr]; if (typeof c.v === 'string') c.t = 's'; }
    XLSX.utils.book_append_sheet(wb, rs, 'الأتواب');
  }
  XLSX.writeFile(wb, `external-billing-${new Date().toISOString().slice(0, 10)}.xlsx`);
}
