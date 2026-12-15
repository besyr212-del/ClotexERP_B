import * as XLSX from 'xlsx';
import { exportPrintHtmlToPdf, openDocumentPrintWindow } from './printing/documentPrint';
import { BRAND } from '../branding';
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

export type BillingOrientation = 'portrait' | 'landscape';
const ORI_KEY = 'externalBillingPrintOrientation';
/** آخر اتجاه صفحة مختار (يُحفظ محلياً) — الافتراضي أفقي لكثرة الأعمدة. */
export const getBillingOrientation = (): BillingOrientation => {
  try { return localStorage.getItem(ORI_KEY) === 'portrait' ? 'portrait' : 'landscape'; } catch { return 'landscape'; }
};
export const setBillingOrientation = (o: BillingOrientation) => { try { localStorage.setItem(ORI_KEY, o); } catch { /* ignore */ } };

/** قالب موحّد للطباعة وPDF بهوية مستندات CLOTEX (لوغو + ترويسة + بطاقة بيانات + إجماليات مظللة). */
export function buildBillingHtml(docs: BillingExportDoc[], mode: BillingExportMode, orientation: BillingOrientation = getBillingOrientation()): string {
  const land = orientation === 'landscape';
  const sections = docs.map((d) => {
    const h = head(d.lines);
    const tot = dueTotals(d.lines);
    const live = d.lines.filter((l) => l.status !== 'EXCLUDED');
    const invNos = [...new Set(live.map((l) => l.invoice_no).filter(Boolean))].join('، ');
    const lineRows = d.lines.map((l, i) => `<tr class="${l.status === 'EXCLUDED' ? 'x' : ''}"><td class="c">${i + 1}</td><td><b>${esc(l.item_name)}</b><div class="code">دسان: ${esc(l.item_design_code || l.item_code || '—')}</div></td><td>${esc(svcName(l))}</td>`
      + `<td class="n">${nf(l.received_qty, 1)}</td><td class="n">${nf(l.accepted_qty, 1)}</td><td class="n">${nf(l.defective_qty, 1)}</td><td class="n"><b>${nf(l.billable_qty, 1)}</b></td><td class="c">${esc(UNIT_LABEL[l.pricing_unit])}</td>`
      + `<td class="n">${nf(l.unit_price, 4)}</td><td class="n"><b>${l.status === 'EXCLUDED' ? '' : nf(l.total)}</b></td><td class="c">${esc(l.currency_code)}</td><td class="c">${esc(stText(l))}${l.status === 'EXCLUDED' ? `<div class="code">${esc(l.exclude_note)}</div>` : ''}${l.invoice_no ? `<div class="code">${esc(l.invoice_no)}</div>` : ''}</td></tr>`).join('');
    let rollsHtml = '';
    if (mode === 'DETAILED') {
      const byItem = new Map<string, BillingRoll[]>();
      for (const r of d.rolls ?? []) (byItem.get(r.item_id ?? '') ?? byItem.set(r.item_id ?? '', []).get(r.item_id ?? '')!).push(r);
      const names = new Map(d.lines.map((l) => [l.fabric_item_id ?? '', l.item_name ?? '']));
      rollsHtml = [...byItem.entries()].map(([id, rs]) => `<h4>أتواب: ${esc(names.get(id) ?? '')} (${rs.length})</h4><table><thead><tr><th>اللون</th><th>كود اللون</th><th>الباركود</th><th>الباركود الأصلي</th><th>الأمتار</th><th>الوزن كغ</th><th>معيب</th></tr></thead><tbody>`
        + rs.map((r) => `<tr><td>${esc(r.color_name)}</td><td class="c">${esc(r.color_code)}</td><td dir="ltr" class="c">${esc(r.barcode)}</td><td dir="ltr" class="c">${esc(r.original_barcode)}</td><td class="n">${nf(r.length_m, 2)}</td><td class="n">${nf(r.weight_kg, 2)}</td><td class="c">${r.defective ? 'نعم' : ''}</td></tr>`).join('')
        + `<tr class="sum"><td colspan="4">الإجمالي</td><td class="n">${nf(rs.reduce((a, r) => a + r.length_m, 0), 2)}</td><td class="n">${nf(rs.reduce((a, r) => a + (r.weight_kg ?? 0), 0), 2)}</td><td></td></tr></tbody></table>`).join('');
    }
    const meta: Array<[string, string]> = [
      ['المورد', h.supplier_name ?? '—'], ['رقم المصنعية', h.job_no ?? '—'], ['مستند الاستلام', h.receipt_no ?? '—'],
      ['ورقة المورد', h.supplier_paper_no ?? '—'], ['التاريخ', (h.received_at ?? h.sent_date ?? '').slice(0, 10) || '—'],
      ['حالة التسعير', pricingStatusOf(d.lines)], ['حالة الفوترة', billingStatusOf(d.lines)], ['فاتورة الخدمات', invNos || '—'],
    ];
    const metaHtml = meta.map(([k, v]) => `<div class="row"><span class="lbl">${k}:</span><span class="val">${esc(v)}</span></div>`).join('');
    const totHtml = tot.length
      ? tot.map(([c, v]) => `<div class="net"><span>صافي المستحق للمورد (بدون الخدمات الملغاة)</span><b dir="ltr">${nf(v)} ${esc(c)}</b></div>`).join('')
      : '<div class="net muted"><span>صافي المستحق للمورد</span><b>— (غير مسعّر)</b></div>';
    return `<section class="doc"><div class="meta">${metaHtml}</div>`
      + `<table><thead><tr><th style="width:4%">#</th><th>الخامة / كود الدسان</th><th>الخدمة</th><th>المستلم</th><th>المقبول</th><th>المعيب</th><th>المستحق</th><th>الوحدة</th><th>سعر الوحدة</th><th>الإجمالي</th><th>العملة</th><th>الحالة</th></tr></thead><tbody>${lineRows}</tbody></table>`
      + `<div class="totals">${totHtml}</div>${rollsHtml}</section>`;
  }).join('');
  const all = new Map<string, number>();
  for (const d of docs) for (const [c, v] of dueTotals(d.lines)) all.set(c, (all.get(c) ?? 0) + v);
  const grand = docs.length > 1 ? `<div class="totals grand"><div class="gh">إجمالي المستندات (${docs.length})</div>${[...all.entries()].map(([c, v]) => `<div class="net"><span>الإجمالي المستحق</span><b dir="ltr">${nf(v)} ${esc(c)}</b></div>`).join('')}</div>` : '';
  const modeTitle = mode === 'DETAILED' ? 'تفصيلي بالأتواب' : 'مختصر';
  return `<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="UTF-8"><title>مستندات المصنعيات</title><style>
  @page { size: A4 ${orientation}; margin: 8mm 10mm; }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { font-family: Tahoma, Arial, sans-serif; color: #111; background: #fff; direction: rtl; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  .brand { text-align: center; padding-bottom: 3mm; border-bottom: 0.4mm solid #333; margin-bottom: 3mm; }
  .brand img { height: ${land ? 16 : 20}mm; object-fit: contain; }
  .doc-title { text-align: center; font-size: 14pt; font-weight: 700; margin: 1mm 0 1mm; }
  .doc-sub { text-align: center; font-size: 9pt; color: #555; margin-bottom: 3mm; }
  section.doc { margin-bottom: 6mm; }
  .meta { display: grid; grid-template-columns: repeat(${land ? 4 : 2}, 1fr); gap: 1.5mm 5mm; margin-bottom: 3mm; font-size: 9.5pt; background: #f7f5fc; border: 0.2mm solid #d9d3ee; border-radius: 1.5mm; padding: 2.5mm 3mm; }
  .meta .row { display: flex; gap: 1.5mm; } .meta .lbl { color: #555; font-weight: 700; white-space: nowrap; } .meta .val { font-weight: 700; word-break: break-word; }
  table { width: 100%; border-collapse: collapse; font-size: ${land ? 9.5 : 8.5}pt; margin-bottom: 2mm; }
  thead { display: table-header-group; } tr { break-inside: avoid; page-break-inside: avoid; }
  thead th { background: #4C3890; color: #fff; padding: 2mm 1.5mm; text-align: center; }
  td { border: 0.2mm solid #ccc; padding: 1.6mm 1.5mm; vertical-align: top; }
  tbody tr:nth-child(even) td { background: #fafafa; }
  .c { text-align: center; } .n { text-align: left; direction: ltr; font-family: monospace; }
  .code { font-size: 8pt; color: #666; font-family: monospace; }
  tr.x td { color: #999; text-decoration: line-through; } tr.x td .code { text-decoration: none; }
  tr.sum td { background: #f2f2f2; font-weight: 700; }
  h4 { font-size: 10pt; margin: 3mm 0 1mm; color: #4C3890; }
  .totals { margin-top: 2mm; break-inside: avoid; }
  .net { display: flex; justify-content: space-between; align-items: center; background: #4C3890; color: #fff; padding: 2.5mm 4mm; border-radius: 1.5mm; font-size: 12pt; margin-top: 1.5mm; }
  .net b { font-size: 13pt; } .net.muted { background: #eee; color: #555; }
  .grand .gh { font-weight: 700; font-size: 11pt; margin-bottom: 1mm; }
  .grand .net { background: #B89854; }
  </style></head><body>
  <div class="brand"><img src="${BRAND.logoInline}" alt="${esc(BRAND.name)}" /></div>
  <div class="doc-title">مستند تسعير وفوترة المصنعيات</div>
  <div class="doc-sub">${modeTitle} — ${new Date().toISOString().slice(0, 10)}</div>
  ${sections}${grand}</body></html>`;
}

export function printBillingDocs(docs: BillingExportDoc[], mode: BillingExportMode, orientation: BillingOrientation = getBillingOrientation()): boolean {
  return openDocumentPrintWindow(buildBillingHtml(docs, mode, orientation), 'مستندات المصنعيات');
}
export const pdfBillingDocs = (docs: BillingExportDoc[], mode: BillingExportMode, orientation: BillingOrientation = getBillingOrientation()) =>
  exportPrintHtmlToPdf(buildBillingHtml(docs, mode, orientation), 'external-billing', { orientation, containerWidth: orientation === 'landscape' ? '297mm' : '210mm', pageMarginMm: 8 });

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
