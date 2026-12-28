import { BRAND } from '../../branding';
import { fmtDateTime } from '../dateFormat';
import type { CutDispatchDetail } from '../api/rollCutApi';
import { documentFooterStyles, renderDocumentFooterHtml } from './renderDocumentFooter';
import { renderRollTableBlockHtml } from './rollTableBlock';
import { rollRowsFromCutDispatch } from '../rolls/rollRowAdapters';

const esc = (s: unknown): string => String(s ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const nf = (v: number): string => v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export interface CutDispatchGroup {
  key: string;
  itemId: string;
  colorId: string | null;
  material: string;
  materialCode: string;
  colour: string;
  colourCode: string;
  /** المتر والكيلو من الخامة واللون نفسيهما مجموعتان، لكل منهما سعر. */
  unit: 'meter' | 'kg';
  rolls: number;
  meters: number;
  /** كمية أتواب الوزن، لا تُجمع مع الأمتار. */
  kg: number;
  unitPrice: number | null;
}

/** سعر وحدة القصة من مجموعتها، أو null قبل التسعير. */
export const dispatchLinePrice = (d: CutDispatchDetail, l: Pick<CutDispatchDetail['lines'][number], 'itemId' | 'colorId' | 'unit'>): number | null =>
  d.groupPrices.find((p) => p.itemId === l.itemId && (p.colorId ?? '') === (l.colorId ?? '') && p.unit === (l.unit === 'kg' ? 'kg' : 'meter'))?.unitPrice ?? null;

/** تجميع قصات الإرسالية بحسب الخامة + اللون + الوحدة (كمجموعات فاتورة البيع) مع السعر إن وُجد. */
export function groupDispatchLines(d: CutDispatchDetail): CutDispatchGroup[] {
  const map = new Map<string, CutDispatchGroup>();
  for (const l of d.lines) {
    const unit = l.unit === 'kg' ? 'kg' : 'meter';
    const key = `${l.itemId}|${l.colorId ?? ''}|${unit}`;
    const g = map.get(key) ?? {
      key, unit, itemId: l.itemId, colorId: l.colorId, material: l.itemName ?? '', materialCode: l.materialCode ?? '',
      colour: l.colorName ?? '', colourCode: l.colorCode ?? '', rolls: 0, meters: 0, kg: 0,
      unitPrice: dispatchLinePrice(d, l),
    };
    g.rolls += 1;
    if (l.unit === 'kg') g.kg += l.cutLengthM; else g.meters += l.cutLengthM;
    map.set(key, g);
  }
  return [...map.values()].sort((a, b) => a.material.localeCompare(b.material, 'ar') || a.colour.localeCompare(b.colour, 'ar'));
}

/** مبلغ المجموعة: كميتها بوحدتها × سعر الوحدة. */
export const groupAmount = (g: CutDispatchGroup, unitPrice: number) => (g.meters + g.kg) * unitPrice;

/** إرسالية قص A4: الخامات المقصوصة لنفس الزبون بتفاصيل كل قطعة، ومجموعاتها وأسعارها بعد التسعير. */
export function renderCutDispatchA4Html(d: CutDispatchDetail, opts: { locationQrSvg?: string } = {}): string {
  const loc = d.deliveryLocation;
  const locBlock = loc?.url ? `<div data-testid="print-location" style="margin-top:8px;border:1px solid #999;border-radius:6px;padding:6px 10px;font-size:11px;display:flex;align-items:center;gap:12px;break-inside:avoid"><div style="flex:1"><b>موقع التسليم:</b> ${esc(loc.name)}<div dir="ltr" style="text-align:right;font-size:9px;color:#444;word-break:break-all">${esc(loc.url)}</div></div>${opts.locationQrSvg ? `<div data-testid="print-location-qr" style="width:90px;height:90px">${opts.locationQrSvg}</div>` : ''}</div>` : '';
  const color = BRAND.primaryColor;
  const groups = groupDispatchLines(d);
  const priced = d.status === 'PRICED';
  const totM = groups.reduce((a, g) => a + g.meters, 0);
  const totKg = groups.reduce((a, g) => a + g.kg, 0);
  const totAmount = groups.reduce((a, g) => a + groupAmount(g, g.unitPrice ?? 0), 0);
  const qty = (m: number, k: number) => [m || !k ? `${nf(m)} m` : '', k ? `${nf(k)} kg` : ''].filter(Boolean).join(' + ');
  const rows = d.lines.map((l, i) => `<tr><td>${i + 1}</td><td class="mono">${esc(l.cutBarcode)}</td><td class="mono">${esc(l.originalBarcode)}</td><td>${esc(l.itemName)}</td><td class="mono">${esc(l.materialCode)}</td><td>${esc(l.colorName)}</td><td class="mono">${esc(l.colorCode)}</td><td class="mono">${esc(l.lotNo)}</td><td class="mono">${nf(l.cutLengthM)}</td></tr>`).join('');
  const groupRows = groups.map((g) => `<tr><td>${esc(g.material)}</td><td class="mono">${esc(g.materialCode)}</td><td>${esc(g.colour)}</td><td class="mono">${esc(g.colourCode)}</td><td class="mono">${g.rolls}</td><td class="mono">${qty(g.meters, g.kg)}</td>${priced ? `<td class="mono">${g.unitPrice != null ? nf(g.unitPrice) : ''}</td><td class="mono">${g.unitPrice != null ? nf(groupAmount(g, g.unitPrice)) : ''}</td>` : ''}</tr>`).join('');
  const rollRows = rollRowsFromCutDispatch(d.lines);
  const originalByPiece = new Map(d.lines.map((l) => [l.cutPieceRollId || l.cutId, l.originalBarcode]));
  const when = fmtDateTime(new Date(d.createdAt));
  return `<!DOCTYPE html><html dir="rtl" lang="ar"><head><meta charset="UTF-8"><title>إرسالية قص ${esc(d.dispatchNo)}</title>
<style>
*{margin:0;padding:0;box-sizing:border-box}
@page{size:A4 portrait;margin:0}
html,body{width:210mm;font-family:'Segoe UI','Noto Sans Arabic',Arial,sans-serif;color:#1f1f1f;background:#fff;-webkit-print-color-adjust:exact;print-color-adjust:exact}
.page{width:210mm;min-height:295mm;display:flex;flex-direction:column;padding:8mm 10mm 6mm}
.body{flex:1 1 auto}
.head{display:flex;justify-content:space-between;align-items:center;border-bottom:1.5px solid ${BRAND.accentColor ?? '#B89854'};padding-bottom:6px;margin-bottom:8px}
.title{font-size:24px;font-weight:900;color:${color}}
.sub{font-size:12px;margin-top:3px}
.logo{height:87px;width:auto;object-fit:contain}
.meta{display:grid;grid-template-columns:repeat(3,1fr);gap:4px 12px;font-size:12px;margin:8px 0 10px}
.meta b{color:${color}}
h3{font-size:13px;font-weight:900;color:${color};margin:12px 0 5px}
table{width:100%;border-collapse:collapse;font-size:10.5px}
th{background:${color};color:#fff;padding:6px 4px;font-weight:900;text-align:center}
td{padding:4.5px 4px;border-bottom:1px solid #ece7f6;text-align:center}
tr:nth-child(even) td{background:#f7f4fc}
.mono{font-family:Consolas,monospace;direction:ltr}
.tot{margin-top:10px;border:1px solid ${color};background:#f1edfa;color:${color};font-weight:900;font-size:14px;padding:8px 12px;display:flex;justify-content:space-between}
.sign{display:flex;gap:16px;margin-top:20px}.sign div{flex:1;border:1px solid #ddd5ee;padding:8px 10px 24px;font-size:11px;font-weight:900;color:${color}}
${documentFooterStyles(color, BRAND.accentColor ?? '#B89854')}
/* A4 flow: header repeats, rows/blocks never split across pages */thead{display:table-header-group}tr,.signature,.signatures,.sign,.sig,.totals,.summary-box{break-inside:avoid;page-break-inside:avoid}h1,h2,h3,.section-title{break-after:avoid;page-break-after:avoid}
/* A4 print margins: every page keeps the same margin (not only the first) */@page{margin:8mm 10mm}@media print{html,body{width:auto!important;max-width:none!important;min-height:0!important;height:auto!important}.page{width:auto!important;min-height:0!important;height:auto!important;padding:0!important;margin:0!important}}
</style></head><body><div class="page"><div class="body">
<div class="head"><div><div class="title">إرسالية قص</div><div class="sub mono" style="text-align:right">${esc(d.dispatchNo)}</div></div><img class="logo" src="${BRAND.logoInline}" alt="${esc(BRAND.name)}"/></div>
<div class="meta"><div><b>الزبون:</b> ${esc(d.customerName) || '—'}</div><div><b>التاريخ:</b> ${esc(when)}</div><div><b>المستودع:</b> ${esc(d.warehouseName) || '—'}</div><div><b>المُدخِل:</b> ${esc(d.createdBy) || '—'}</div><div><b>عدد القصات:</b> ${d.lines.length}</div><div><b>فاتورة البيع:</b> ${esc(d.salesInvoiceNo) || (priced ? '—' : 'بانتظار التسعير')}</div></div>
<h3>تفاصيل القصات</h3>
${renderRollTableBlockHtml(rollRows, { lang: 'ar', extraColumns: [{ label: 'باركود الأصل', cell: (r) => originalByPiece.get(r.rollId) ?? '' }] })}
<h3>المجموعات${priced ? ` والتسعير (${esc(d.currencyCode)})` : ''}</h3>
<table><thead><tr><th>الخامة</th><th>كودها</th><th>اللون</th><th>كود اللون</th><th>القصات</th><th>الكمية</th>${priced ? '<th>سعر الوحدة</th><th>الإجمالي</th>' : ''}</tr></thead><tbody>${groupRows}</tbody></table>
<div class="tot"><span>الإجمالي — ${d.lines.length} قصة</span><span class="mono">${qty(totM, totKg)}${priced ? ` &nbsp;|&nbsp; ${nf(totAmount)} ${esc(d.currencyCode)}` : ''}</span></div>
${d.notes ? `<p style="margin-top:8px;font-size:11px"><b>ملاحظات:</b> ${esc(d.notes)}</p>` : ''}
${locBlock}
<div class="sign"><div>أمين المستودع</div><div>المستلم</div></div>
</div>${renderDocumentFooterHtml('invoice')}</div></body></html>`;
}
