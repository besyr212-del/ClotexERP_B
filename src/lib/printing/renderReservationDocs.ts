import { BRAND } from '../../branding';
import { rollDisplayRowsFromReservation } from '../rolls/rollDisplay';
import { renderInvoiceStatementA4Html } from './renderInvoiceStatementA4';
import type { Invoice, InvoiceItem } from '../../types';
import { generateQrSvg } from './qrGenerator';
import { STATUS_LABEL, type ReservationDetail, type ReservationRow, type ReservationSummary } from '../api/stockReservationsApi';

/**
 * مستندات حجوزات البضاعة بالهوية البصرية الحالية. لا أسعار ولا مبالغ في أي منها
 * (الحجز لا يحمل أسعاراً أصلاً؛ والإرسالية لا تُعامل كإذن تسليم أو فاتورة).
 */
const esc = (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#039;');
const n2 = (n: number) => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const dt = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString('en-GB', { hour12: false }).replace(',', '') : '—');
const dmy = (iso: string | null | undefined) => (iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : '—');

export type Orientation = 'portrait' | 'landscape';

function shell(title: string, body: string, orientation: Orientation, branch?: string) {
  return `<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="UTF-8" /><title>${esc(title)}</title><style>
  @page { size: A4 ${orientation}; margin: 8mm 10mm; }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { font-family: Tahoma, Arial, sans-serif; color: #111; background: #fff; direction: rtl; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  .doc { page-break-after: always; } .doc:last-child { page-break-after: auto; }
  .brand { text-align: center; padding-bottom: 3mm; border-bottom: 0.4mm solid #333; margin-bottom: 3mm; }
  .brand img { height: 20mm; object-fit: contain; }
  .doc-title { text-align: center; font-size: 14pt; font-weight: 700; margin: 1mm 0 2mm; }
  .sub { text-align: center; font-size: 9.5pt; color: #444; margin-bottom: 3mm; }
  .meta { display: grid; grid-template-columns: repeat(3, 1fr); gap: 1.5mm 4mm; font-size: 9.5pt; margin-bottom: 3mm; }
  .meta b { color: #4C3890; }
  table { width: 100%; border-collapse: collapse; font-size: 9pt; margin-bottom: 3mm; }
  thead { display: table-header-group } tr { break-inside: avoid; page-break-inside: avoid }
  thead th { background: #4C3890; color: #fff; padding: 1.6mm; text-align: right; }
  td { border: 0.2mm solid #ccc; padding: 1.4mm; }
  table.compact { font-size: 7pt; } table.compact td, table.compact th { padding: 0.9mm; word-break: break-word; }
  .c { text-align: center; } .n { text-align: left; font-family: monospace; direction: ltr; }
  tr.grp td { background: #f0edf9; font-weight: 700; } tr.sub td { background: #f2f2f2; font-weight: 700; } tr.tot td { background: #e6e1f5; font-weight: 700; }
  .note { font-size: 9pt; color: #444; margin: 1.5mm 0; } .warn { border: 0.3mm dashed #b00020; color: #b00020; text-align: center; padding: 1.5mm; font-size: 9pt; margin-bottom: 3mm; }
  .sign { display: flex; justify-content: space-between; margin-top: 10mm; font-size: 9.5pt; } .sign div { width: 30%; border-top: 0.3mm solid #333; padding-top: 1.5mm; text-align: center; }
  .foot { text-align: center; font-size: 8pt; color: #666; margin-top: 4mm; }
  </style></head><body>${body}</body></html>`.replace('</body>', `<!-- ${esc(branch ?? '')} --></body>`);
}
const brand = () => `<div class="brand"><img src="${BRAND.logoInline}" alt="${esc(BRAND.name)}" /></div>`;

// ─────────────── قائمة الحجوزات (تقرير جدولي) ───────────────
/** أعمدة قائمة الحجوزات القابلة للاختيار (رقم الحجز والعميل ثابتان دائماً). */
export const LIST_COLUMNS = [
  { key: 'order', label: 'الأوردر' }, { key: 'date', label: 'التاريخ' }, { key: 'user', label: 'الموظف' },
  { key: 'warehouse', label: 'المستودع' }, { key: 'materials', label: 'الخامات' }, { key: 'rolls', label: 'الأتواب' },
  { key: 'meters', label: 'الأمتار' }, { key: 'kg', label: 'الكيلو' }, { key: 'age', label: 'العمر (يوم)' },
  { key: 'expiry', label: 'الانتهاء' }, { key: 'status', label: 'الحالة' }, { key: 'invoice', label: 'فاتورة البيع' },
] as const;
export type ListColKey = (typeof LIST_COLUMNS)[number]['key'];
export const ALL_LIST_COLS: ListColKey[] = LIST_COLUMNS.map((c) => c.key);

export function renderReservationsListHtml(items: ReservationRow[], summary: ReservationSummary, note: string, orientation: Orientation = 'landscape', branch?: string, cols: ListColKey[] = ALL_LIST_COLS): string {
  // الطولي: خط أصغر فقط — لا تُحذف أعمدة قسراً؛ المستخدم يختار الأعمدة.
  const compact = orientation === 'portrait';
  const on = new Set<string>(cols);
  const colDefs: Array<{ key: string; head: string; cell: (r: ReservationRow, i: number) => string }> = [
    { key: 'idx', head: '#', cell: (_r, i) => `<td class="c">${i + 1}</td>` },
    { key: 'no', head: 'رقم الحجز', cell: (r) => `<td>${esc(r.no)}${r.kind !== 'RESERVATION' ? ' <small>(قديم)</small>' : ''}</td>` },
    { key: 'customer', head: 'العميل', cell: (r) => `<td>${esc(r.customerName)}</td>` },
    { key: 'order', head: 'الأوردر', cell: (r) => `<td>${esc(r.orderNo ?? '—')}</td>` },
    { key: 'date', head: 'التاريخ', cell: (r) => `<td class="c">${esc(dt(r.createdAt))}</td>` },
    { key: 'user', head: 'الموظف', cell: (r) => `<td>${esc(r.userName ?? '—')}</td>` },
    { key: 'warehouse', head: 'المستودع', cell: (r) => `<td>${esc(r.warehouseNames ?? '—')}</td>` },
    { key: 'materials', head: 'الخامات', cell: (r) => `<td class="c">${r.materials}</td>` },
    { key: 'rolls', head: 'الأتواب', cell: (r) => `<td class="c">${r.rolls}</td>` },
    { key: 'meters', head: 'الأمتار', cell: (r) => `<td class="n">${n2(r.meters)}</td>` },
    { key: 'kg', head: 'الكيلو', cell: (r) => `<td class="n">${n2(r.kg)}</td>` },
    { key: 'age', head: 'العمر (يوم)', cell: (r) => `<td class="c">${r.ageDays}</td>` },
    { key: 'expiry', head: 'الانتهاء', cell: (r) => `<td class="c">${esc(dmy(r.expiresOn))}</td>` },
    { key: 'status', head: 'الحالة', cell: (r) => `<td>${esc(STATUS_LABEL[r.status] ?? r.status)}${r.overdue ? ' ⚠' : ''}</td>` },
    { key: 'invoice', head: 'فاتورة البيع', cell: (r) => `<td>${esc(r.invoiceNo ?? '—')}</td>` },
  ].filter((c) => ['idx', 'no', 'customer'].includes(c.key) || on.has(c.key));
  const rows = items.map((r, i) => `<tr>${colDefs.map((c) => c.cell(r, i)).join('')}</tr>`).join('');
  const tot = items.reduce((a, r) => ({ rolls: a.rolls + r.rolls, m: a.m + r.meters, kg: a.kg + r.kg }), { rolls: 0, m: 0, kg: 0 });
  const totals: Record<string, string> = { rolls: `<td class="c">${tot.rolls}</td>`, meters: `<td class="n">${n2(tot.m)}</td>`, kg: `<td class="n">${n2(tot.kg)}</td>` };
  const label = `الإجمالي العام — ${items.length} حجز / ${summary.customers} عميل`;
  let totRow = ''; let pending = 0; let labelDone = false;
  for (const c of colDefs) {
    if (totals[c.key]) { if (!labelDone) { totRow += `<td colspan="${pending}">${label}</td>`; labelDone = true; } else if (pending) totRow += `<td colspan="${pending}"></td>`; pending = 0; totRow += totals[c.key]; } else pending++;
  }
  if (!labelDone) totRow = `<td colspan="${colDefs.length}">${label}</td>`; else if (pending) totRow += `<td colspan="${pending}"></td>`;
  return shell('قائمة حجوزات البضاعة', `<div class="doc">${brand()}<div class="doc-title">قائمة حجوزات البضاعة</div>
    <div class="sub">${branch ? `${esc(branch)} — ` : ''}${esc(note)} — ${esc(dt(new Date().toISOString()))}</div>
    <table class="list${compact ? ' compact' : ''}"><thead><tr>${colDefs.map((c) => `<th>${c.head}</th>`).join('')}</tr></thead>
    <tbody>${rows || `<tr><td colspan="${colDefs.length}" class="c">لا حجوزات</td></tr>`}
    <tr class="tot">${totRow}</tr></tbody></table></div>`, orientation, branch);
}

// ─────────────── مستند حجز (تفصيلي / إجمالي / إرسالية) ───────────────
/**
 * مستندات الحجز تُرسم بقالب فاتورة البيع نفسه (renderInvoiceStatementA4Html): نفس الشعار والخطوط وبطاقات البيانات وجدول الأتواب
 * بنفس ترتيب الأعمدة والترقيم والإجماليات والتذييل. تختلف فقط العناوين والتسميات وغياب الأسعار (hideFinancialColumns).
 * لا منطق عرض مستقل هنا للأتواب — التعريف الموحّد في rolls/rollDisplay.
 */
function reservationAsInvoice(d: ReservationDetail): Invoice {
  const rows = rollDisplayRowsFromReservation(d.rolls);
  const byId = new Map(d.rolls.map((r) => [r.rollId, r]));
  const items: InvoiceItem[] = rows.map((r) => {
    const src = byId.get(r.rollId);
    const weight = src?.entryBasis === 'WEIGHT';
    return {
      fabricId: r.rollId, lineId: r.rollId,
      quantity: weight ? r.kg : r.meters, unitType: weight ? 'kg' : 'meter', unitPrice: 0, total: 0,
      materialName: r.materialName, designCode: r.dsan, colorCode: r.colorCode, colorName: r.colorName,
      barcode: r.barcode, rollNo: r.lot, weightKg: weight ? r.kg : (r.kg || undefined),
    } as InvoiceItem;
  });
  return {
    id: d.header.id, date: d.header.createdAt, type: 'sale', partyId: d.header.customerId, partyDisplayName: d.header.customerName,
    invoiceNumber: d.header.reservationNo, currency: 'USD', warehouse: d.header.warehouseName ?? undefined, notes: d.header.notes ?? undefined,
    totalAmount: 0, paidAmount: 0, remainingAmount: 0, status: 'unpaid', documentStatus: 'CONFIRMED', items,
  } as Invoice;
}

/** QR لموقع التسليم (اختياري عند طباعة الإرسالية): مفتاحه رقم الحجز. لا يحمل سوى رابط الخريطة. */
export async function reservationLocationQrs(details: ReservationDetail[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const d of details) if (d.header.deliveryLocationUrl) out[d.header.id] = await generateQrSvg(d.header.deliveryLocationUrl, { size: 110, margin: 1 });
  return out;
}

function locationBlock(d: ReservationDetail, qr?: Record<string, string>): string {
  const h = d.header;
  if (!h.deliveryLocationUrl) return '';
  const svg = qr?.[h.id];
  return `<div style="margin-top:3mm;border:0.3mm solid #999;border-radius:2mm;padding:2mm 3mm;font-size:9.5pt;display:flex;align-items:center;gap:4mm;page-break-inside:avoid" data-testid="print-location"><div style="flex:1"><b>موقع التسليم:</b> ${esc(h.deliveryLocationName ?? '')}<div style="direction:ltr;text-align:right;font-size:8pt;color:#444;word-break:break-all">${esc(h.deliveryLocationUrl)}</div></div>${svg ? `<div data-testid="print-location-qr" style="width:28mm;height:28mm">${svg}</div>` : ''}</div>`;
}

function docHtml(d: ReservationDetail, mode: 'DETAILED' | 'SUMMARY' | 'DISPATCH', qr?: Record<string, string>): string {
  const title = mode === 'DISPATCH' ? 'إرسالية حجز بضاعة' : mode === 'SUMMARY' ? 'مستند حجز بضاعة — إجمالي' : 'مستند حجز بضاعة — تفصيلي';
  const h = d.header;
  const html = renderInvoiceStatementA4Html({
    invoice: reservationAsInvoice(d), partyName: h.customerName, partyLabel: 'العميل', hideFinancialColumns: true,
    title, subtitle: [STATUS_LABEL[h.status], h.orderNo ? `الأوردر ${h.orderNo}` : '', h.externalRef ? `مرجع ${h.externalRef}` : '', h.expiresOn ? `ينتهي ${dmy(h.expiresOn)}` : ''].filter(Boolean).join(' — ') || '—',
    invoiceTypeLabel: mode === 'DISPATCH' ? 'إرسالية حجز بضاعة' : 'حجز بضاعة',
    docLabels: { docNo: 'رقم الحجز', docType: 'نوع المستند', docNoAndDate: 'رقم الحجز والتاريخ', statement: 'الحالة والمرجع', address: 'المستودع', summaryTitle: 'ملخص الأتواب' },
    omitSalesTerms: true,
    notice: h.status === 'CANCELLED'
      ? `مستند ملغى — السبب: ${h.cancelReason ?? '—'} — التاريخ: ${dt(h.cancelledAt)} — بواسطة: ${h.cancelledByName ?? '—'}${h.invoiceNo ? ` — الفاتورة المرتبطة: ${h.invoiceNo}` : ''}`
      : mode === 'DISPATCH' ? 'إرسالية حجز بضاعة — ليست إذن تسليم ولا فاتورة بيع' : undefined,
    signatureLabels: mode === 'DISPATCH' ? ['أمين المستودع', 'المستلم', 'المراجع'] : ['أمين المستودع', 'المراجع'],
    summaryOnly: mode === 'SUMMARY',
    partyAddress: h.warehouseName ?? '—',
  });
  if (mode !== 'DISPATCH') return html;
  const block = locationBlock(d, qr);
  return block ? html.replace(/<\/body>\s*<\/html>\s*$/, `${block}</body></html>`) : html;
}

export function renderReservationDocsHtml(details: ReservationDetail[], mode: 'DETAILED' | 'SUMMARY' | 'DISPATCH', _orientation: Orientation = 'portrait', _branch?: string, qr?: Record<string, string>): string {
  const docs = details.map((d) => docHtml(d, mode, qr));
  if (docs.length === 1) return docs[0];
  // طباعة جماعية: رأس القالب (CSS) مرة واحدة وجسم كل مستند بصفحة جديدة
  const body = (html: string) => /<body>([\s\S]*)<\/body>/.exec(html)?.[1] ?? '';
  const first = docs[0] ?? '';
  const head = first.slice(0, first.indexOf('<body>') + 6);
  return `${head}${docs.map((x, i) => `<div style="${i < docs.length - 1 ? 'break-after:page;page-break-after:always;' : ''}">${body(x)}</div>`).join('')}</body></html>`;
}
