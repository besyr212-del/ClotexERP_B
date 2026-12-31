import i18n from '../../i18n/config';
import {
  buildRollsReportModel,
  linesOfItem,
  netAvailable,
  type QtyUnit,
  type RollsReportKind,
  type RollsReportModel,
  type Totals,
} from '../inventory/rollsReportModel';
import type { FabricRollDto } from '../api/fabricRollsApi';
import { documentFooterStyles, renderDocumentFooterHtml } from './renderDocumentFooter';

/**
 * كشف جرد أتواب الأقمشة (شاشة المخزون ← أتواب الأقمشة): أربعة أنواع، A4 عمودي/أفقي، بلغة الواجهة.
 * نفس هوية الكشف الحالي (الشعار، الخط الذهبي، ألوان العناوين)، مع تكرار رؤوس الجدول وعدم قطع الصفوف.
 */
export type RollsReportOrientation = 'portrait' | 'landscape';

export interface RollsReportFilters {
  printedAt: Date;
  /** المستودعات المختارة أو «كل المستودعات» */
  warehouses: string;
  /** الكل / صيفي / شتوي */
  season: string;
  /** الكل أو الأنماط المختارة */
  patterns: string;
  lot?: string;
  /** نطاق العرض */
  scope: string;
  /** المرحلة / الحالة / بلا تكلفة عند تطبيقها */
  extra?: Array<[string, string]>;
  search?: string;
  color?: string;
  materialCode?: string;
}

export const reportText = (key: string, vars?: Record<string, unknown>): string => i18n.t(key, { ns: 'rollsReport', ...vars });
const t = reportText;
export const rollsReportTitle = (kind: RollsReportKind): string => t(`doc.${kind}`);

const NAVY = '#4C3890';
const FONT = "Tahoma, Arial, 'Segoe UI', 'Arabic Typesetting', sans-serif";
const SUBTOTAL = '#f1edfa';
const ITEM_TOTAL = '#e2d9f5';
const GRAND = '#cfc2ee';
const CELL_LINE = '#e3dcf1';
const RESERVED_BG = '#fff0b8';
const unitLabel = (u: QtyUnit): string => t(`unit.${u}`);

const esc = (s: unknown): string =>
  String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#039;');

const fmt = (n: number): string => {
  const v = Number.isFinite(n) ? n : 0;
  return v.toLocaleString('en', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
};

const pad = (n: number) => String(n).padStart(2, '0');
export const formatReportDateTime = (d: Date): string =>
  `${pad(d.getDate())}-${pad(d.getMonth() + 1)}-${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;

/** نص كمية الإجمالي بحسب الوحدة (م/كغ منفصلتان) */
function unitText(totals: Totals, pick: (u: Totals['m']) => number, lineBreak = false): string {
  const parts: string[] = [];
  if (totals.m.rolls > 0) parts.push(`<span class="nw"><span class="n">${fmt(pick(totals.m))}</span> ${unitLabel('m')}</span>`);
  if (totals.kg.rolls > 0) parts.push(`<span class="nw"><span class="n">${fmt(pick(totals.kg))}</span> ${unitLabel('kg')}</span>`);
  return parts.join(lineBreak ? '<br>' : ' + ') || '—';
}
const reservedOf = (totals: Totals) => totals.m.reserved + totals.kg.reserved;

export function renderInventoryRollsReportHtml(opts: {
  rolls: FabricRollDto[];
  /** نموذج جاهز من الصفوف نفسها، كي لا يُحسب مرتين */
  model?: RollsReportModel;
  kind: RollsReportKind;
  orientation: RollsReportOrientation;
  filters: RollsReportFilters;
  /** الهوية البصرية (تُمرَّر من الواجهة: BRAND) — مستقلة عن Vite لتُختبر بـ tsx */
  brand: { name: string; logoSrc: string; tagline: string };
  /** نطاق «المتاح للبيع»: عمودا المحجوز والمتاح يختفيان إن كانا مكررين */
  availableOnly?: boolean;
  /** الطباعة من المتصفح ترقّم الصفحات عبر @page، أما PDF الخادم فيضيف ترقيمه بنفسه */
  browserPrint?: boolean;
}): string {
  const { kind, filters } = opts;
  const landscape = opts.orientation === 'landscape';
  const pageW = landscape ? 297 : 210;
  const pageH = landscape ? 210 : 297;
  const model = opts.model ?? buildRollsReportModel(opts.rolls ?? []);
  const lang = i18n.language?.startsWith('tr') ? 'tr' : 'ar';
  const end = lang === 'tr' ? 'right' : 'left';
  const lots = model.hasLots;
  const anyReserved = reservedOf(model.grand) > 1e-6;
  const title = rollsReportTitle(kind);
  const word = t('rollWord');
  const units: Record<QtyUnit, string> = { m: unitLabel('m'), kg: unitLabel('kg') };

  /* ───────── الكشف التفصيلي ───────── */
  const detailCols = lots ? 8 : 7;
  let serial = 0;
  const detailBody = model.items.map((item) => {
    const colorsHtml = item.colors.map((color) => {
      const rowsHtml = color.rolls.map((p, idx) => {
        serial += 1;
        const partial = p.reserved > 1e-6 && p.reserved < p.qty - 1e-6;
        const qtyCell = `<span class="nw"><span class="n">${fmt(p.qty)}</span> <span class="u">${units[p.unit]}</span></span>`
          + (partial ? ` <span class="rs">(${t('reservedShort')} ${fmt(p.reserved)} ${units[p.unit]})</span>` : '');
        const reserved = p.reserved > 1e-6;
        return `<tr class="line${reserved ? ' reserved' : ''}${idx === color.rolls.length - 1 ? ' last' : ''}">
          <td class="t">${esc(item.name)}</td>
          <td class="c mono">${esc(item.code || '—')}</td>
          <td class="c mono">${esc(color.code)}</td>
          <td class="c">${esc(color.name)}</td>
          <td class="q">${qtyCell}</td>
          <td class="c num">${serial}</td>
          <td class="c mono">${esc(p.barcode || '—')}</td>
          ${lots ? `<td class="c mono">${esc(p.lot || '—')}</td>` : ''}
        </tr>`;
      }).join('');
      const colorLabel = color.code && color.code !== '—' ? `${color.name} (${color.code})` : color.name;
      const res = reservedOf(color.totals) > 1e-6 ? ` <span class="sep">—</span> ${t('ofReserved')}: ${unitText(color.totals, (u) => u.reserved)}` : '';
      return `${rowsHtml}<tr class="sub color-total"><td colspan="${detailCols}">${t('colorTotal')} ${esc(colorLabel)}: <b>${color.totals.rolls.toLocaleString('en')} ${word}</b> <span class="sep">—</span> <b>${unitText(color.totals, (u) => u.qty)}</b>${res}</td></tr>`;
    }).join('');
    const itemLabel = item.code ? `${item.name} (${item.code})` : item.name;
    const res = reservedOf(item.totals) > 1e-6 ? ` <span class="sep">—</span> ${t('ofReserved')}: ${unitText(item.totals, (u) => u.reserved)}` : '';
    return `${colorsHtml}<tr class="sub item-total"><td colspan="${detailCols}">${t('itemTotal')} ${esc(itemLabel)}: <b>${item.totals.rolls.toLocaleString('en')} ${word}</b> <span class="sep">—</span> <b>${unitText(item.totals, (u) => u.qty)}</b>${res}</td></tr>`;
  }).join('');
  const grandRes = anyReserved ? ` <span class="sep">—</span> ${t('ofReserved')}: ${unitText(model.grand, (u) => u.reserved)}` : '';
  const detailGrand = `<tr class="sub grand-total"><td colspan="${detailCols}">${t('grandTotal')}: <b>${model.rollsCount.toLocaleString('en')} ${word}</b> <span class="sep">—</span> <b>${unitText(model.grand, (u) => u.qty)}</b>${grandRes}</td></tr>`;
  const detailW = lots ? [22, 11, 9, 15, 18, 4, 12, 9] : [24, 12, 10, 16, 21, 4, 13];
  const detailHead = `<colgroup>${detailW.map((w) => `<col style="width:${w}%">`).join('')}</colgroup>
    <thead><tr>${['item', 'pattern', 'colorCode', 'color', 'remaining', 'serial', 'barcode', ...(lots ? ['lotNo'] : [])].map((c) => `<th>${t(`col.${c}`)}</th>`).join('')}</tr></thead>`;

  /* ───────── الكشوف المجمّعة: حسب الخامة، أو اللون، أو اللون واللوط ───────── */
  const withColor = kind !== 'item';
  const withLot = kind === 'colorLot';
  const unavailable = model.grand.m.unavailable + model.grand.kg.unavailable;
  // في «المتاح للبيع» يكون المحجوز صفراً والمتاح تكراراً للكمية، فيذهب عرضهما للكمية
  const withNet = !(opts.availableOnly && !anyReserved && unavailable <= 1e-6);
  const keyCols = 2 + (withColor ? 2 : 0) + (withLot ? 1 : 0);
  const qty = (n: number, unit: QtyUnit, cls = 'q') => `<td class="${cls}"><span class="nw"><span class="n">${fmt(n)}</span> <span class="u">${units[unit]}</span></span></td>`;
  const totalRow = (cls: string, label: string, totals: Totals) => `<tr class="sub ${cls}">
      <td colspan="${keyCols}">${label}</td>
      <td class="c num">${totals.rolls.toLocaleString('en')}</td>
      <td class="q">${unitText(totals, (u) => u.qty, true)}</td>
      ${withNet ? `<td class="q">${unitText(totals, (u) => u.reserved, true)}</td><td class="q strong">${unitText(totals, (u) => netAvailable(u), true)}</td>` : ''}
    </tr>`;
  const groupedBody = kind === 'detail' ? '' : model.items.map((item) => {
    const rowsHtml = linesOfItem(item, kind).map((l) => `<tr class="line">
      <td class="t">${esc(l.itemName)}</td>
      <td class="c mono">${esc(l.itemCode || '—')}</td>
      ${withColor ? `<td class="c">${esc(l.colorName)}</td><td class="c mono">${esc(l.colorCode)}</td>` : ''}
      ${withLot ? `<td class="c mono">${esc(l.lot || '—')}</td>` : ''}
      <td class="c num">${l.rolls.toLocaleString('en')}</td>
      ${qty(l.qty, l.unit)}
      ${withNet ? qty(l.reserved, l.unit) + qty(l.net, l.unit, 'q strong') : ''}
    </tr>`).join('');
    if (!withColor) return rowsHtml;
    const itemLabel = item.code ? `${item.name} (${item.code})` : item.name;
    return `${rowsHtml}${totalRow('item-total', `${t('itemTotal')} ${esc(itemLabel)}`, item.totals)}`;
  }).join('');
  const unavailableNote = unavailable > 1e-6
    ? ` <span class="rs">(${t('ofUnavailable')}: ${unitText(model.grand, (u) => u.unavailable)})</span>` : '';
  const groupedGrand = totalRow('grand-total', `${t('grandTotal')}${unavailableNote}`, model.grand);
  const groupedCols: Array<[string, number]> = [
    ['item', 24], ['itemCode', 12],
    ...(withColor ? [['color', 16], ['colorCode', 10]] as Array<[string, number]> : []),
    ...(withLot ? [['lot', 10]] as Array<[string, number]> : []),
    ['rolls', 8], ['qty', 12],
    ...(withNet ? [['reserved', 12], ['net', 12]] as Array<[string, number]> : []),
  ];
  const widthSum = groupedCols.reduce((a, [, w]) => a + w, 0);
  const groupedHead = `<colgroup>${groupedCols.map(([, w]) => `<col style="width:${((w / widthSum) * 100).toFixed(2)}%">`).join('')}</colgroup>
    <thead><tr>${groupedCols.map(([c]) => `<th>${t(`col.${c}`)}</th>`).join('')}</tr></thead>`;

  /* ───────── الترويسة: الفلاتر المختارة ───────── */
  const metaItems: Array<[string, string]> = [
    [t('printedAt'), formatReportDateTime(filters.printedAt)],
    [t('warehouses'), filters.warehouses || t('allWarehouses')],
    [t('f.season'), filters.season || t('all')],
    [t('f.pattern'), filters.patterns || t('all')],
    ...(filters.lot ? [[t('col.lot'), filters.lot] as [string, string]] : []),
    [t('scopeLabel'), filters.scope || '—'],
    ...(filters.search ? [[t('f.search'), filters.search] as [string, string]] : []),
    ...(filters.color ? [[t('f.color'), filters.color] as [string, string]] : []),
    ...(filters.materialCode ? [[t('col.itemCode'), filters.materialCode] as [string, string]] : []),
    ...(filters.extra ?? []),
  ];
  const metaRow = (k: string, v: string) => `<div class="mi"><span class="mk">${esc(k)}:</span> <span class="mv">${v}</span></div>`;
  const metaHtml = metaItems.map(([k, v]) => metaRow(k, esc(v))).join('')
    + metaRow(t('totalRolls'), `${model.rollsCount.toLocaleString('en')} — ${unitText(model.grand, (u) => u.qty)}`);

  const table = kind === 'detail'
    ? `<table class="data">${detailHead}<tbody>${detailBody}${detailGrand}</tbody></table>`
    : `<table class="data">${groupedHead}<tbody>${groupedBody}${groupedGrand}</tbody></table>`;
  const empty = model.rollsCount === 0 ? '<p class="empty">' + esc(t('empty')) + '</p>' : '';
  const legend = kind === 'detail' && anyReserved ? `<div class="legend"><span class="swatch"></span> ${t('legend')}</div>` : '';

  return `<!DOCTYPE html>
<html lang="${lang}" dir="${lang === 'tr' ? 'ltr' : 'rtl'}" data-clotex-doc="inventory-rolls-report" data-report-kind="${kind}" data-page-label="${esc(t('page'))}" data-of-label="${esc(t('pageOf'))}">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${esc(title)}</title>
<style>
  @page { size: A4 ${landscape ? 'landscape' : 'portrait'}; margin: 8mm 8mm 12mm;${opts.browserPrint ? ` @bottom-${end} { content: "${t('page')} " counter(page) " ${t('pageOf')} " counter(pages); font: 9px Tahoma, Arial; color: #475569; }` : ''} }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { font-family: ${FONT}; color: #111; background: #fff; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  body { width: ${pageW}mm; margin: 0 auto; }
  .page { padding: 6mm 8mm 4mm; min-height: ${pageH}mm; display: flex; flex-direction: column; }
  .page-body { flex: 1 1 auto; }
  .head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 3px; }
  .head h1 { font-size: 19px; font-weight: 900; color: ${NAVY}; line-height: 1.2; }
  .brand { display: flex; align-items: center; gap: 8px; direction: ltr; }
  .brand img { height: 64px; width: auto; object-fit: contain; }
  .brand span { font-size: 9px; color: ${NAVY}; }
  .gold { height: 1.5px; background: #B89854; margin: 0 0 5px; }
  .meta { display: flex; flex-wrap: wrap; gap: 2px 18px; margin-bottom: 5px; padding: 3px 4px; border: 1px solid ${CELL_LINE}; border-radius: 3px; font-size: 10px; line-height: 1.5; }
  .mk { color: ${NAVY}; font-weight: 900; }
  .mv { font-weight: 600; }
  .legend { font-size: 10px; font-weight: 700; margin: 0 0 4px; color: #444; }
  .swatch { display: inline-block; width: 22px; height: 10px; background: ${RESERVED_BG}; border: 1px solid #d9c36a; vertical-align: middle; margin-inline-end: 4px; }
  table.data { width: 100%; border-collapse: collapse; table-layout: fixed; border: 1px solid ${CELL_LINE}; }
  table.data thead { display: table-header-group; }
  table.data thead th { background: ${NAVY}; color: #fff; font-size: ${landscape ? 10.5 : 9.5}px; font-weight: 900; padding: 4px 3px; text-align: center; overflow-wrap: anywhere; border-inline-end: 1px solid rgba(255,255,255,.22); line-height: 1.2; }
  table.data tbody td { padding: 2px 4px; font-size: ${landscape ? 10 : 9}px; font-weight: 700; line-height: 1.2; border-bottom: 1px solid ${CELL_LINE}; border-inline-end: 1px solid ${CELL_LINE}; vertical-align: middle; }
  tr { break-inside: avoid; page-break-inside: avoid; }
  .t { text-align: start; overflow-wrap: anywhere; }
  .c { text-align: center; overflow-wrap: anywhere; }
  .q { text-align: center; }
  .nw { white-space: nowrap; }
  .strong { font-weight: 900; }
  .num, .mono, .n { font-family: Consolas, "Courier New", monospace; direction: ltr; unicode-bidi: embed; }
  .u { font-size: 8.5px; color: #555; }
  .rs { font-size: 8.5px; font-weight: 700; color: #8a5a00; }
  tr.reserved td { background: ${RESERVED_BG}; }
  tr.sub td { font-weight: 700; color: ${NAVY}; text-align: center; padding: 2px 6px; font-size: ${landscape ? 10 : 8.8}px; }
  tr.color-total td { background: ${SUBTOTAL}; }
  tr.item-total td { background: ${ITEM_TOTAL}; font-weight: 900; }
  tr.grand-total td { background: ${GRAND}; font-weight: 900; font-size: ${landscape ? 11 : 9.8}px; border-top: 2px solid ${NAVY}; }
  tr.sub .sep { margin: 0 5px; color: #737d8a; }
  tr.line.last { break-after: avoid-page; page-break-after: avoid; }
  tr.sub { break-before: avoid-page; page-break-before: avoid; }
  .empty { text-align: center; padding: 20px; font-weight: 700; color: #555; }
  ${documentFooterStyles(NAVY)}
  @media print { html, body { width: auto; } .page { min-height: 0; padding: 0; } }
</style>
</head>
<body>
  <div class="page" data-clotex-doc="inventory-rolls-report">
    <div class="page-body">
      <div class="head">
        <h1>${esc(title)}</h1>
        <div class="brand"><img src="${opts.brand.logoSrc}" alt="${esc(opts.brand.name)}" /><span>${esc(opts.brand.tagline)}</span></div>
      </div>
      <div class="gold"></div>
      <div class="meta">${metaHtml}</div>
      ${legend}
      ${table}
      ${empty}
    </div>
    ${renderDocumentFooterHtml('invoice', false, lang === 'ar' ? { slogan: 'كل متر محسوب.. وكل تفصيلة تفرق' } : undefined)}
  </div>
</body>
</html>`;
}

export function buildRollsReportFileName(kind: RollsReportKind, date = new Date()): string {
  const d = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  return `${t(`file.${kind}`)}_${d}`;
}
