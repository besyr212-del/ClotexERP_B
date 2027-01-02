import type { ApiIntakeDispatchSlip, ApiIntakeDispatchSlipLine } from '../api/intakeDispatchSlipsApi';
import { BRAND } from '../../branding';
import i18n from '../../i18n/config';
import { slipSourceLabel } from '../inventory/slipSource';
import { renderRollTableBlockHtml } from './rollTableBlock';
import { rollRowsFromIntakeSlip } from '../rolls/rollRowAdapters';

function escapeHtml(s: unknown): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function formatNum(n: unknown, digits = 2): string {
  const v = Number(n);
  return Number.isFinite(v) ? v.toFixed(digits) : '0.00';
}

/**
 * كشف طباعة إرسالية مخزون/شراء — اتجاه الصفحة ولغتها من معامل `lang`
 * المُمرَّر صراحةً (بنفس نمط renderExternalJobDispatchA4Html)، لا i18n.language
 * الحالي ولا تثبيت ثابت.
 */
export function renderIntakeDispatchSlipA4Html(opts: {
  slip: ApiIntakeDispatchSlip;
  lines: ApiIntakeDispatchSlipLine[];
  lang: 'ar' | 'tr';
}): string {
  const { slip, lang } = opts;
  // ورقة استلام: الكمية المستلَمة، ولو قُصّ التوب أو بيع بعدها
  const lines = opts.lines.map((l) => ({ ...l, length_m: l.received_length_m ?? l.length_m, weight_kg: l.received_weight_kg ?? l.weight_kg }));
  const dir = lang === 'ar' ? 'rtl' : 'ltr';
  const t = (key: string, options?: Record<string, unknown>) =>
    i18n.t(key, { ns: 'intakeOperations', lng: lang, ...options });

  const totalRolls = lines.length;
  // أتواب أُدخلت بالوزن: تُعرض بالكيلو (طولها مشتق وليس فعلياً)
  const byW = (l: ApiIntakeDispatchSlipLine) => l.entry_basis === 'WEIGHT';
  const kgOf = (l: ApiIntakeDispatchSlipLine) => Number(l.weight_kg) || 0;
  const totalM = lines.filter((l) => !byW(l)).reduce((sum, l) => sum + (Number(l.length_m) || 0), 0);
  const totalKg = lines.filter(byW).reduce((sum, l) => sum + kgOf(l), 0);
  const anyWeight = lines.some(byW), anyLength = lines.some((l) => !byW(l));
  const totalValue = lines.reduce((sum, l) => sum + (Number(l.line_total) || 0), 0);
  const anyPriced = lines.some((l) => l.unit_price != null);

  const rollRows = rollRowsFromIntakeSlip(lines);
  const lineByRoll = new Map(lines.map((l) => [l.fabric_roll_id, l]));
  const servicesAll = [...new Set(lines.flatMap((l) => (l.services ? l.services.split('، ') : [])))].join('، ');

  const rowsHtml = lines
    .map(
      (line, index) => `
    <tr>
      <td class="cell center">${index + 1}</td>
      <td class="cell">${escapeHtml(line.item_name)}</td>
      <td class="cell center mono">${escapeHtml(line.item_code || '—')}</td>
      <td class="cell center">${escapeHtml(line.color_name_ar || '—')}</td>
      <td class="cell center mono">${escapeHtml(line.color_code || '—')}</td>
      <td class="cell center mono">${escapeHtml(line.lot_no || '—')}</td>
      <td class="cell center mono">${escapeHtml(line.barcode)}</td>
      <td class="cell center num">${byW(line) ? `${formatNum(kgOf(line))} كغ` : formatNum(line.length_m)}</td>
      <td class="cell center num">${kgOf(line) > 0 ? formatNum(kgOf(line)) : '—'}</td>
      <td class="cell center num">${line.billable_qty != null ? formatNum(line.billable_qty) : '—'}</td>
      <td class="cell center num">${line.unit_price != null ? `${formatNum(line.unit_price, 4)}${line.price_basis === 'KG' ? ` /${t('print.kg')}` : ''}` : '—'}</td>
      <td class="cell center num">${line.line_total != null ? formatNum(line.line_total) : '—'}</td>
    </tr>`,
    )
    .join('');

  return `<!DOCTYPE html>
<html lang="${lang}" dir="${dir}">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(slip.slip_no)}</title>
  <style>
    @page { size: A4 portrait; margin: 0; }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body {
      width: 210mm;
      font-family: Tahoma, Arial, 'Segoe UI', sans-serif;
      color: #111;
      background: #fff;
      direction: ${dir};
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }
    .page { width: 210mm; min-height: 295mm; padding: 10mm 10mm 8mm; }
    .brand { text-align: center; padding-bottom: 4mm; border-bottom: 0.4mm solid #333; margin-bottom: 4mm; }
    .brand img { height: 22mm; object-fit: contain; }
    .doc-title { text-align: center; font-size: 14pt; font-weight: 700; margin: 2mm 0 5mm; }
    .meta { display: grid; grid-template-columns: 1fr 1fr; gap: 2mm 6mm; margin-bottom: 5mm; font-size: 10pt; }
    .meta .row { display: flex; gap: 2mm; }
    .meta .lbl { color: #555; font-weight: 700; }
    .meta .val { font-weight: 700; }
    table { width: 100%; border-collapse: collapse; font-size: 9.5pt; }
    thead th { background: #4C3890; color: #fff; padding: 2.2mm; text-align: ${dir === 'rtl' ? 'right' : 'left'}; }
    .cell { border: 0.2mm solid #ccc; padding: 2mm; }
    .center { text-align: center; }
    .num { font-family: monospace; }
    .mono { font-family: monospace; }
    tfoot td { font-weight: 700; background: #f2f2f2; border: 0.2mm solid #ccc; padding: 2.2mm; }
    .signature { display: grid; grid-template-columns: 1fr 1fr; gap: 10mm; margin-top: 10mm; font-size: 10pt; }
    .signature .lbl { font-weight: 700; color: #555; margin-bottom: 3mm; }
    .signature .line { border-bottom: 0.3mm solid #999; height: 9mm; }
  /* A4 flow: header repeats, rows/blocks never split across pages */thead{display:table-header-group}tr,.signature,.signatures,.sign,.sig,.totals,.summary-box{break-inside:avoid;page-break-inside:avoid}h1,h2,h3,.section-title{break-after:avoid;page-break-after:avoid}
/* A4 print margins: every page keeps the same margin (not only the first) */@page{margin:8mm 10mm}@media print{html,body{width:auto!important;max-width:none!important;min-height:0!important;height:auto!important}.page{width:auto!important;min-height:0!important;height:auto!important;padding:0!important;margin:0!important}}
</style>
</head>
<body>
  <div class="page">
    <div class="brand"><img src="${BRAND.logoInline}" alt="${escapeHtml(BRAND.name)}" /></div>
    <div class="doc-title">
      ${slip.slip_type === 'PURCHASE' ? t('print.titlePurchase') : slip.slip_type === 'EXTERNAL' ? t('print.titleExternal') : slip.slip_type === 'ITEM_CREATION' ? t('print.titleItemCreation') : slip.slip_type === 'RETURN' ? t('print.titleReturn') : t('print.titleStock')}
    </div>

    <div class="meta">
      <div class="row"><span class="lbl">${t('print.slipNo')}:</span><span class="val mono">${escapeHtml(slip.slip_no)}</span></div>
      <div class="row"><span class="lbl">${t('print.orderNo')}:</span><span class="val"><bdi>${escapeHtml(slipSourceLabel(slip.order_no, t))}</bdi></span></div>
      <div class="row"><span class="lbl">${t('print.date')}:</span><span class="val">${escapeHtml((slip.movement_date ?? slip.created_at)?.slice(0, 10))}</span></div>
      <div class="row"><span class="lbl">${t('print.supplier')}:</span><span class="val">${escapeHtml(slip.supplier_name)}</span></div>
      <div class="row"><span class="lbl">${t('print.warehouse')}:</span><span class="val">${escapeHtml(slip.warehouse_name)}</span></div>
      ${servicesAll ? `<div class="row"><span class="lbl">${t('print.services')}:</span><span class="val">${escapeHtml(servicesAll)}</span></div>` : ''}
    </div>

    ${renderRollTableBlockHtml(rollRows, {
      lang,
      extraColumns: [
        { label: t('print.colPricedQty'), cell: (r) => { const l = lineByRoll.get(r.rollId); return l?.billable_qty != null ? formatNum(l.billable_qty) : '—'; } },
        { label: t('colUnitPrice'), cell: (r) => { const l = lineByRoll.get(r.rollId); return l?.unit_price != null ? `${formatNum(l.unit_price, 4)}${l.price_basis === 'KG' ? ` /${t('print.kg')}` : ''}` : '—'; } },
        { label: t('print.colLineTotal'), cell: (r) => { const l = lineByRoll.get(r.rollId); return l?.line_total != null ? formatNum(l.line_total) : '—'; }, total: () => (anyPriced ? formatNum(totalValue) : '—') },
      ],
    })}

    <div class="signature">
      <div class="signature-box">
        <div class="lbl">${t('print.deliveryNotes')}</div>
        <div class="line"></div>
        <div class="line"></div>
      </div>
      <div class="signature-box">
        <div class="lbl">${t('print.signature')}</div>
        <div class="line"></div>
      </div>
    </div>
  </div>
</body>
</html>`;
}
