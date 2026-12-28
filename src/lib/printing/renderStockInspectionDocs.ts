import { PRINT_COLOR_EXACT_CSS } from './documentPrint';
import type { InspDispatch, InspReceipt, StockCutDoc } from '../api/stockCutInspectionApi';

const esc = (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const n = (v: unknown, d = 2) => (Number.isFinite(Number(v)) ? Number(v).toFixed(d) : '—');
/** توب الوزن يحمل كيلوه في حقل الطول: يُطبع في خانة الكيلو وحدها. */
const metersCell = (value: number | null, unit?: string) => `<td class="num">${unit === 'kg' || value === null ? '—' : n(value)}</td>`;
const weightCell = (value: number | null) => `<td class="num">${value === null ? '—' : n(value, 3)}</td>`;
const withUnit = (value: number, unit?: string) => (unit === 'kg' ? `${n(value, 3)} kg` : n(value));
const kgText = (label: string, value?: number): Array<[string, string]> => (value ? [[label, n(value, 3)]] : []);
const fmtDate = (d: string) => String(d).slice(0, 10).split('-').reverse().join('/');

function page(title: string, meta: Array<[string, string]>, body: string): string {
  return `<!doctype html><html dir="rtl" lang="ar"><head><meta charset="utf-8"><title>${esc(title)}</title><style>
  ${PRINT_COLOR_EXACT_CSS}
  @page { size: A4; margin: 12mm; } body { font-family: Tahoma, Arial, sans-serif; font-size: 12px; color: #0f172a; }
  h1 { font-size: 18px; margin: 0 0 6px; } .meta { display: grid; grid-template-columns: repeat(3, 1fr); gap: 4px 12px; margin: 8px 0 12px; }
  .meta div { border-bottom: 1px dotted #94a3b8; padding: 2px 0; } .meta b { color: #475569; font-weight: 700; margin-inline-end: 4px; }
  table { width: 100%; border-collapse: collapse; margin-top: 8px; } th, td { border: 1px solid #cbd5e1; padding: 4px 6px; text-align: right; } th { background: #f1f5f9; }
  td.num { direction: ltr; text-align: left; font-variant-numeric: tabular-nums; } .tot { font-weight: 800; background: #f8fafc; } .sign { display:flex; gap:40px; margin-top:28px; } .sign div { flex:1; border-top:1px solid #64748b; padding-top:4px; text-align:center; }
  </style></head><body><h1>${esc(title)}</h1><div class="meta">${meta.map(([k, v]) => `<div><b>${esc(k)}:</b>${esc(v)}</div>`).join('')}</div>${body}
  <div class="sign"><div>أمين المخزن / المسؤول</div><div>المستلم</div></div></body></html>`;
}

export function renderStockCutHtml(d: StockCutDoc): string {
  const rows = d.lines.map((l) => `<tr><td>${esc(l.originalBarcode)}</td><td>${esc(l.itemName ?? '')} ${esc(l.colorName ?? '')}</td>${metersCell(l.lengthBeforeM, l.unit)}${weightCell(l.weightBeforeKg)}
    <td>${esc(l.pieceBarcode)}${l.isOriginal ? ' (الأصلي)' : ''}</td>${metersCell(l.lengthAfterM, l.unit)}${weightCell(l.weightAfterKg)}</tr>`).join('');
  return page(`إرسالية قص مخزني ${d.dispatch_no}`, [['تاريخ الحركة', fmtDate(d.movement_date)], ['الموظف', d.created_by_name ?? '—'], ['السبب', d.reason ?? '—'], ['الملاحظات', d.notes ?? '—'],
    ['أتواب قبل القص', String(d.totals.originalRolls)], ['أتواب بعد القص', String(d.totals.resultRolls)], ['الأمتار قبل', n(d.totals.lengthBeforeM)], ['الأمتار بعد', n(d.totals.lengthAfterM)],
    ...kgText('كيلو أتواب الوزن قبل', d.totals.kgBefore), ...kgText('كيلو أتواب الوزن بعد', d.totals.kgAfter)],
  `<table><thead><tr><th>باركود الأصل</th><th>الخامة / اللون</th><th>الطول قبل (م)</th><th>الوزن قبل (كغ)</th><th>باركود الناتج</th><th>الطول بعد (م)</th><th>الوزن بعد (كغ)</th></tr></thead><tbody>${rows}</tbody></table>`);
}

const lineRows = (lines: InspDispatch['lines'] | InspReceipt['lines'], withResult: boolean) => lines.map((l) => `<tr><td>${esc(l.barcode)}</td><td>${esc(l.item_name)} ${esc(l.item_code ?? '')}</td><td>${esc(l.color_name ?? '—')} ${esc(l.color_code ?? '')}</td>
  <td>${esc(l.lot_no ?? '—')}</td><td class="num">${l.width_cm ?? '—'} / ${l.gsm ?? '—'}</td>${metersCell(l.length_sent_m, l.unit)}${weightCell(l.weight_sent_kg)}
  ${withResult ? `<td class="num">${l.length_after_m === null ? '—' : withUnit(l.length_after_m, l.unit)}</td><td class="num">${withUnit(l.defect_length_m ?? 0, l.unit)} (${l.defect_pct ?? 0}%)</td><td>${esc(l.pieces.map((p) => p.barcode).join('، '))}</td>` : `<td>${esc(l.warehouse_name ?? '—')}</td>`}</tr>`).join('');

export function renderInspectionSendHtml(d: InspDispatch, sourceLabels: Record<string, string>): string {
  const srcs = [...new Set(d.lines.map((l) => `${sourceLabels[l.source_type] ?? l.source_type}${l.source_doc_no ? ` ${l.source_doc_no}` : ''}`))].join('، ');
  return page(`إرسالية إرسال إلى الفحص والجودة ${d.dispatch_no}`, [['تاريخ الحركة', fmtDate(d.movement_date)], ['أرسلها', d.created_by_name ?? '—'], ['سبب الإرسال', d.reason ?? '—'], ['المصدر', srcs || '—'],
    ['عدد الأتواب', String(d.totals.rolls)], ['إجمالي الأمتار', n(d.totals.lengthSentM)], ['إجمالي الوزن (كغ)', n(d.totals.weightSentKg, 3)], ['الملاحظات', d.notes ?? '—']],
  `<table><thead><tr><th>الباركود</th><th>الخامة / الدسان</th><th>اللون / الكود</th><th>اللوط</th><th>العرض / GSM</th><th>الطول (م)</th><th>الوزن (كغ)</th><th>المستودع</th></tr></thead><tbody>${lineRows(d.lines, false)}</tbody></table>`);
}

export function renderInspectionReceiptHtml(d: InspReceipt, results: Record<string, string>): string {
  const body = `<table><thead><tr><th>الباركود الأصلي</th><th>الخامة / الدسان</th><th>اللون / الكود</th><th>اللوط</th><th>العرض / GSM</th><th>قبل (م)</th><th>قبل (كغ)</th><th>صالح بعد</th><th>معيب (الكمية / %)</th><th>باركودات الأجزاء</th></tr></thead><tbody>${lineRows(d.lines, true)}
    <tr class="tot"><td colspan="5">الإجمالي (${d.totals.rolls} توب)</td><td class="num">${n(d.totals.lengthSentM)}</td><td></td><td class="num">${n(d.totals.lengthGoodM)}</td><td class="num">${n(d.totals.defectM)}</td><td>فرق غير مفسَّر: ${n(d.totals.varianceM)}</td></tr></tbody></table>
    ${d.totals.kgSent ? `<p>أتواب الوزن: قبل ${n(d.totals.kgSent, 3)} كغ | صالح ${n(d.totals.kgGood, 3)} كغ | معيب ${n(d.totals.kgDefect, 3)} كغ | فرق غير مفسَّر ${n(d.totals.kgVariance, 3)} كغ</p>` : ''}
    <p>النتائج: ${esc(d.lines.map((l) => `${l.barcode}: ${results[l.result_code ?? ''] ?? '—'}`).join(' | '))}</p>`;
  return page(`إرسالية استلام من الفحص والجودة ${d.receipt_no}`, [['مرجع الإرسال', d.dispatch_no], ['تاريخ الحركة', fmtDate(d.movement_date)], ['مسؤول الفحص', d.created_by_name ?? '—'], ['الحالة', d.statusLabel], ['الملاحظات', d.notes ?? '—'], ['سبب الإعادة', d.return_reason ?? '—']], body);
}
