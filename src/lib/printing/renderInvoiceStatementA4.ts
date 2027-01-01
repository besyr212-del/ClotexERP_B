import { cutWeightUnknown, statementQuantity } from '../invoiceKgLine';
import type { Invoice, InvoiceItem } from '../../types';
import { BRAND } from '../../branding';
import { AR_INVOICE_STATEMENT } from '../i18n/arTerminology';
import i18n from '../../i18n/config';

const t = (key: string, params?: Record<string, unknown>) => i18n.t(key, { ns: 'terminology', ...params });
import { resolveDisplayMaterialCode } from '../importDisplay';
import { displayStoredInvoiceNo } from '../invoiceDbMappers';
import { documentFooterStyles, renderDocumentFooterHtml } from './renderDocumentFooter';

const NAVY = '#4C3890';
const GOLD = '#B89854';
const FONT = "Tahoma, Arial, 'Segoe UI', 'Arabic Typesetting', sans-serif";
/** رمادي فاتح للتسميات والمجاميع — قريب من النموذج الأساسي */
const LABEL_GRAY = '#f4f0fb';
const SUBTOTAL_GRAY = '#f1edfa';
/** خط فصل خفيف بين الخانات */
const CELL_LINE = '#e3dcf1';

function escapeHtml(s: string): string {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function formatAr(n: number, digits = 2): string {
  const v = Number.isFinite(n) ? n : 0;
  return v.toLocaleString('en', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

function formatInvoiceDate(dateIso: string): string {
  const raw = String(dateIso ?? '').trim();
  if (!raw) return '—';
  const datePart = raw.includes('T') ? raw.split('T')[0] : raw.slice(0, 10);
  const m = datePart.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  return raw;
}

function normalizeText(value: unknown, fallback: string): string {
  const s = String(value ?? '').trim();
  return s ? s : fallback;
}

function splitCompositeMaterialName(rawName: unknown, rawDesign: unknown, rawColorCode: unknown, rawColorName: unknown) {
  const materialName = String(rawName ?? '').trim();
  const designCode = String(rawDesign ?? '').trim();
  const colorCode = String(rawColorCode ?? '').trim();
  const colorName = String(rawColorName ?? '').trim();

  if (designCode || colorCode || colorName) return { materialName, designCode, colorCode, colorName };

  const parts = materialName
    .split(/\s*(?:[·|،,]| - )\s*/u)
    .map((part) => part.trim())
    .filter(Boolean);

  if (parts.length < 2) return { materialName, designCode, colorCode, colorName };

  return {
    materialName: parts[0] || materialName,
    designCode: parts[1] || '',
    colorCode: parts[2] || '',
    colorName: parts[2] || '',
  };
}

function normalizeBarcodeValue(item: InvoiceItem): string {
  const isUuidLike = (value: string) =>
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
  const isPrintableShortBarcode = (value: string) => /^\d{6,7}$/.test(value.trim());
  const invalidValues = new Set(
    [item.materialName, item.fabricName, item.designCode, item.colorCode, item.colorName]
      .map((value) => String(value ?? '').trim())
      .filter(Boolean),
  );
  const candidates = [item.printBarcode, item.supplierBarcode, item.barcode, item.rawBarcodePayload, item.rawQrPayload]
    .map((value) => String(value ?? '').trim())
    .filter(Boolean);

  for (const candidate of candidates) {
    if (invalidValues.has(candidate)) continue;
    if (isUuidLike(candidate)) continue;
    if (candidate.includes('|')) {
      const likelyBarcode = candidate
        .split('|')
        .map((part) => part.trim())
        .find((part) => part && !invalidValues.has(part) && !isUuidLike(part) && isPrintableShortBarcode(part));
      if (likelyBarcode) return likelyBarcode;
      continue;
    }
    if (isPrintableShortBarcode(candidate)) return candidate;
  }
  return '';
}

function isDashLike(value: string): boolean {
  const s = String(value || '').trim();
  return !s || s === '-' || s === '—';
}

function splitPrintedCompositeLine(line: {
  materialName: string;
  designCode: string;
  colorCode: string;
  colorName: string;
}) {
  if (!isDashLike(line.designCode) || !isDashLike(line.colorCode) || !isDashLike(line.colorName)) {
    return line;
  }
  const normalized = String(line.materialName || '')
    .replace(/آ·|Â·|·|\|/g, '|')
    .replace(/ - /g, '|')
    .replace(/،|,/g, '|');
  const parts = normalized.split('|').map((part) => part.trim()).filter(Boolean);
  if (parts.length < 2) return line;
  return {
    ...line,
    materialName: parts[0] || line.materialName,
    designCode: parts[1] || line.designCode,
    colorCode: parts[2] || '',
    colorName: parts[2] || '',
  };
}

function buildManagerNoteLines(): string[] {
  return i18n.t('invoiceStatement.managerNotes', { ns: 'terminology', returnObjects: true }) as string[];
}

export function renderInvoiceStatementA4Html(opts: {
  invoice: Invoice;
  partyName: string;
  partyPhone?: string;
  partyAddress?: string;
  hideFinancialColumns?: boolean;
  title?: string;
  subtitle?: string;
  /** Optional label for a document that uses the invoice layout but is not a sale/purchase invoice. */
  invoiceTypeLabel?: string;
  /** Defaults to the customer label used by the sales invoice layout. */
  partyLabel?: string;
  /** عند true يُظهر شريط «مسودة غير مؤكدة» على المستند */
  isDraft?: boolean;
  draftLabel?: string;
  /**
   * تسميات مستند غير فاتورة (حجز/إرسالية…) على نفس القالب. الافتراضي = تسميات الفاتورة بلا أي تغيير.
   * القالب واحد للجميع؛ المستند يغيّر عنوانه وتسمياته فقط.
   */
  docLabels?: { docNo?: string; docType?: string; docNoAndDate?: string; statement?: string; address?: string; summaryTitle?: string };
  /** مستند غير مبيعات: بلا شروط البيع القياسية (مثل مهلة المطالبة 15 يوماً). */
  omitSalesTerms?: boolean;
  /** شريط تنبيه (مثل: «إرسالية حجز — ليست إذن تسليم ولا فاتورة بيع») بنفس تصميم شريط المسودة بلا علامة مائية. */
  notice?: string;
  /** تسميات التوقيع (الافتراضي: سلّمها/استلمها). */
  signatureLabels?: string[];
  /** مستند إجمالي: جدول الملخص (خامة/دسان/ألوان/أمتار/كيلو) دون جدول الأتواب التفصيلي. */
  summaryOnly?: boolean;
}): string {
  const invoice = opts.invoice;
  const isDraft = opts.isDraft ?? invoice.documentStatus === 'DRAFT';
  const draftLabel = opts.draftLabel ?? AR_INVOICE_STATEMENT.draftBanner;
  const currency = (invoice.currency || 'USD').trim() || 'USD';
  const title = opts.title ?? AR_INVOICE_STATEMENT.printTitle;
  const subtitle = opts.subtitle ?? AR_INVOICE_STATEMENT.printSubtitle;
  const invoiceTypeLabel = opts.invoiceTypeLabel ?? (invoice.type === 'purchase' ? t('invoiceStatement.typePurchase') : t('invoiceStatement.typeSale'));
  const partyLabel = opts.partyLabel ?? (invoice.type === 'purchase' ? t('invoiceStatement.supplierNameLabel') : t('invoiceStatement.customerNameLabel'));
  const invoiceNo = normalizeText(displayStoredInvoiceNo(invoice.invoiceNumber), '—');
  const invoiceDate = formatInvoiceDate(invoice.date);
  const partyName = normalizeText(opts.partyName, '—');
  const partyPhone = normalizeText(opts.partyPhone, '—');
  const partyAddressRaw = normalizeText(opts.partyAddress, '');
  const warehouse = normalizeText(invoice.warehouse, '—');
  const hideFinancialColumns = Boolean(opts.hideFinancialColumns);
  const dl = opts.docLabels ?? {};

  type Line = {
    materialName: string;
    designCode: string;
    barcode: string;
    /** سطر قص: باركود التوب الأصلي تحت باركود القطعة المباعة. */
    cutOriginalBarcode: string;
    lotNo: string;
    note: string;
    meters: number;
    kg: number;
    weightUnknown: boolean;
    weightDash: boolean;
    colorCode: string;
    colorName: string;
    total: number;
    returnedMeters: number;
    /** سطر بيع بالكيلو: الكمية المرتجعة بالكيلو (لا تدخل عمود الأمتار). */
    returnedKg: number;
    isReturned: boolean;
    isFullyReturned: boolean;
    /** وحدة تسعير السطر: تفصل المجموعات والمجاميع بين المتر والكيلو في الفاتورة المختلطة. */
    unit: 'meter' | 'kg';
  };

  const RETURN_EPSILON = 0.0005;

  const rawLines: Line[] = (invoice.items || []).map((item) => {
    const q = statementQuantity(item as never);
    const meters = q.meters;
    const returnedMeters = item.unitType === 'kg' ? 0 : Math.min(meters, Math.max(0, Number(item.returnedQuantity || 0)));
    const returnedKg = item.unitType === 'kg'
      ? Math.min(q.kg, Math.max(0, Number(item.returnedQuantity || 0)))
      : (meters > 0 && q.kg > 0 ? Math.min(q.kg, q.kg * (returnedMeters / meters)) : 0);
    const lineQty = item.unitType === 'kg' ? q.kg : meters;
    const lineReturnedQty = item.unitType === 'kg' ? Math.max(0, Number(item.returnedQuantity || 0)) : returnedMeters;
    const isFullyReturned = lineQty > RETURN_EPSILON && lineReturnedQty >= lineQty - RETURN_EPSILON;
    return {
      materialName: normalizeText(item.materialName || item.fabricName, '—'),
      designCode: normalizeText(
        resolveDisplayMaterialCode({
          internalCode: item.designCode,
          rawQrPayload: item.rawQrPayload,
        }),
        '—',
      ),
      barcode: normalizeBarcodeValue(item),
      cutOriginalBarcode: normalizeText(item.cutOriginalBarcode, ''),
      note: normalizeText((item as { note?: string }).note, ''),
      lotNo: normalizeText(item.rollNo || item.rollNumber || (item as { lotNumber?: string }).lotNumber || (item as { lotNo?: string }).lotNo, ''),
      meters,
      kg: q.kg,
      weightUnknown: cutWeightUnknown(item as never),
      weightDash: Boolean((item as { weightDashWhenUnknown?: boolean }).weightDashWhenUnknown),
      colorCode: normalizeText(item.colorCode, ''),
      colorName: normalizeText(item.colorName, ''),
      total: Number(item.total || 0),
      returnedMeters,
      unit: item.unitType === 'kg' ? 'kg' : 'meter',
      returnedKg,
      // سطر الكيلو: يُعلَّم مرتجعاً بالكمية المرتجعة (بالكيلو) دون إدخالها في عمود الأمتار
      isReturned: item.unitType === 'kg' ? Number(item.returnedQuantity || 0) > RETURN_EPSILON : returnedMeters > RETURN_EPSILON,
      isFullyReturned,
    };
  });

  const lines: Line[] = rawLines.map((line) => {
    const parsed = splitCompositeMaterialName(
      line.materialName,
      isDashLike(line.designCode) ? '' : line.designCode,
      line.colorCode,
      line.colorName,
    );
    return {
      ...line,
      materialName: normalizeText(parsed.materialName, '—'),
      designCode: normalizeText(parsed.designCode, '—'),
      colorCode: normalizeText(parsed.colorCode, ''),
      colorName: normalizeText(parsed.colorName, ''),
    };
  });

  for (const line of lines) {
    Object.assign(line, splitPrintedCompositeLine(line));
  }

  const groupMap = new Map<string, Line[]>();
  for (const line of lines) {
    const key = `${line.materialName}||${line.designCode}||${line.colorCode || line.colorName || '—'}||${line.unit}`;
    const existing = groupMap.get(key);
    if (existing) existing.push(line);
    else groupMap.set(key, [line]);
  }

  const groups = Array.from(groupMap.values()).map((rows) => {
    const first = rows[0];
    const totalMeters = rows.reduce((sum, row) => sum + (Number.isFinite(row.meters) ? row.meters : 0), 0);
    const totalKg = rows.reduce((sum, row) => sum + (Number.isFinite(row.kg) ? row.kg : 0), 0);
    const totalAmount = rows.reduce((sum, row) => sum + (Number.isFinite(row.total) ? row.total : 0), 0);
    const returnedMeters = rows.reduce((sum, row) => sum + (Number.isFinite(row.returnedMeters) ? row.returnedMeters : 0), 0);
    const returnedKg = rows.reduce((sum, row) => sum + (Number.isFinite(row.returnedKg) ? row.returnedKg : 0), 0);
    const returnedRollCount = rows.filter((row) => row.isFullyReturned).length;
    return {
      materialName: first.materialName,
      designCode: first.designCode,
      colorCode: first.colorCode,
      colorName: first.colorName,
      unit: first.unit,
      rows,
      totalMeters,
      totalKg,
      totalAmount,
      rollCount: rows.length,
      returnedMeters,
      returnedKg,
      netKg: totalKg - returnedKg,
      returnedRollCount,
      netMeters: totalMeters - returnedMeters,
      netRollCount: rows.length - returnedRollCount,
    };
  });

  groups.sort((a, b) => {
    const materialSort = a.materialName.localeCompare(b.materialName);
    if (materialSort !== 0) return materialSort;
    const designSort = a.designCode.localeCompare(b.designCode);
    if (designSort !== 0) return designSort;
    return (a.colorCode || a.colorName).localeCompare(b.colorCode || b.colorName);
  });

  const summaryMap = new Map<
    string,
    {
      materialName: string;
      designCode: string;
      unit: 'meter' | 'kg';
      meters: number;
      kg: number;
      returnedKg: number;
      totalAmount: number;
      colors: Set<string>;
      rolls: number;
      lines: Line[];
      returnedMeters: number;
      returnedRolls: number;
    }
  >();

  for (const group of groups) {
    const key = `${group.materialName}||${group.designCode}||${group.unit}`;
    const current =
      summaryMap.get(key) ?? {
        materialName: group.materialName,
        designCode: group.designCode,
        unit: group.unit,
        meters: 0,
        kg: 0,
        returnedKg: 0,
        totalAmount: 0,
        colors: new Set<string>(),
        rolls: 0,
        lines: [],
        returnedMeters: 0,
        returnedRolls: 0,
      };
    current.meters += group.totalMeters;
    current.kg += group.totalKg;
    current.returnedKg += group.returnedKg;
    current.totalAmount += group.totalAmount;
    current.rolls += group.rollCount;
    current.lines.push(...group.rows);
    current.returnedMeters += group.returnedMeters;
    current.returnedRolls += group.returnedRollCount;
    current.colors.add(group.colorCode || group.colorName || '—');
    summaryMap.set(key, current);
  }

  const summaryRowsData = Array.from(summaryMap.values()).sort((a, b) => {
    const materialSort = a.materialName.localeCompare(b.materialName);
    if (materialSort !== 0) return materialSort;
    return a.designCode.localeCompare(b.designCode);
  });

  const totalMetersAll = groups.reduce((sum, group) => sum + group.totalMeters, 0);
  const totalKgAll = groups.reduce((sum, group) => sum + group.totalKg, 0);
  const totalRollsAll = groups.reduce((sum, group) => sum + group.rollCount, 0);
  const totalAmountAll = groups.reduce((sum, group) => sum + group.totalAmount, 0);
  const returnedMetersAll = groups.reduce((sum, group) => sum + group.returnedMeters, 0);
  const returnedKgAll = groups.reduce((sum, group) => sum + group.returnedKg, 0);
  const netKgAll = totalKgAll - returnedKgAll;
  const returnedRollsAll = groups.reduce((sum, group) => sum + group.returnedRollCount, 0);
  const netMetersAll = totalMetersAll - returnedMetersAll;
  const netRollsAll = totalRollsAll - returnedRollsAll;
  const subtotalAmount = invoice.subtotal != null && invoice.subtotal > 0 ? invoice.subtotal : totalAmountAll;
  const discountAmount = Math.max(0, invoice.discountTotal ?? 0);
  const taxAmount = Math.max(0, invoice.taxTotal ?? 0);
  const invoiceFinalTotal = invoice.totalAmount;

  const shippingAddress = partyAddressRaw || (warehouse !== '—' ? `${partyName} - ${warehouse}` : partyName);

  const metaRowsHtml = `
    <div class="meta-row">
      <table class="meta-card">
        <tbody>
          <tr>
            <td class="meta-lbl">${escapeHtml(partyLabel)}</td>
            <td class="meta-val">${escapeHtml(partyName)}</td>
          </tr>
          <tr>
            <td class="meta-lbl">${t('invoiceStatement.phoneLabel')}</td>
            <td class="meta-val mono">${escapeHtml(partyPhone)}</td>
          </tr>
          <tr>
            <td class="meta-lbl">${escapeHtml(dl.address ?? t('invoiceStatement.shippingAddress'))}</td>
            <td class="meta-val">${escapeHtml(shippingAddress)}</td>
          </tr>
          <tr>
            <td class="meta-lbl">${escapeHtml(dl.docNo ?? t('invoiceStatement.invoiceNoLabel'))}</td>
            <td class="meta-val mono">${escapeHtml(invoiceNo)}</td>
          </tr>
        </tbody>
      </table>
      <table class="meta-card">
        <tbody>
          <tr>
            <td class="meta-lbl">${escapeHtml(dl.docType ?? t('invoiceStatement.invoiceTypeLabelField'))}</td>
            <td class="meta-val">${escapeHtml(invoiceTypeLabel)}</td>
          </tr>
          <tr>
            <td class="meta-lbl">${AR_INVOICE_STATEMENT.date}</td>
            <td class="meta-val mono">${escapeHtml(invoiceDate)}</td>
          </tr>
          <tr>
            <td class="meta-lbl">${escapeHtml(dl.docNoAndDate ?? t('invoiceStatement.invoiceNoAndDate'))}</td>
            <td class="meta-val mono">${escapeHtml(invoiceNo)} / ${escapeHtml(invoiceDate)}</td>
          </tr>
          <tr>
            <td class="meta-lbl">${escapeHtml(dl.statement ?? t('invoiceStatement.statementLabel'))}</td>
            <td class="meta-val">${escapeHtml(subtitle)}</td>
          </tr>
        </tbody>
      </table>
    </div>`;

  // عمود «ملاحظات» (رقم موديل القص مثلاً) يظهر فقط حين يوجد ملاحظة على سطر واحد على الأقل
  const hasNotes = rawLines.some((l) => l.note);
  const hasKgLines = lines.some((l) => l.unit === 'kg');
  const hasMeterLines = lines.some((l) => l.unit !== 'kg');
  // فاتورة تجمع الوحدتين: عمود الكيلو وزن كل البضاعة، والكمية المباعة بوحدتها تُكتب تحت الإجمالي
  const mixedUnits = hasKgLines && hasMeterLines;
  const kgHeader = t(mixedUnits ? 'invoiceStatement.colWeightKg' : 'invoiceStatement.colKg');
  const allUnits = hasMeterLines || !hasKgLines ? 'meter' : 'kg';
  const soldByUnit = mixedUnits
    ? `<span class="returned-note">${escapeHtml(t('invoiceStatement.soldByUnit', {
        meters: formatAr(netMetersAll),
        kg: formatAr(lines.reduce((sum, l) => sum + (l.unit === 'kg' ? l.kg - l.returnedKg : 0), 0)),
      }))}</span>`
    : '';
  /** قطعة مقصوصة بلا وزن معروف: «غير معروف» لا صفر، وسطر مرتجع بلا وزن مسجّل: «—» لا صفر. */
  const kgCell = (kg: number, rows: Line[], suffix = '') => {
    const dashOnly = rows.length > 0 && rows.every((l) => l.weightDash);
    if (dashOnly && !(kg > 0)) return '—';
    const unknown = rows.filter((l) => l.weightUnknown).length;
    const label = escapeHtml(t('invoiceStatement.weightUnknown'));
    if (unknown && !(kg > 0)) return label;
    return `${formatAr(kg)}${suffix}${unknown ? ` <span class="cut-original" dir="auto">${label}: ${unknown}</span>` : ''}`;
  };
  /** بند الكيلو لا أمتار له. */
  const metersCell = (unit: 'meter' | 'kg', value: number, suffix = '') => (unit === 'kg' ? '—' : `${formatAr(value)}${suffix}`);
  const detailRows: Array<{ html: string; kind: 'line' | 'subtotal' | 'grand' }> = [];
  let rollSeq = 0; // ترقيم تسلسلي للتوب داخل الكشف (1…N) — لا علاقة له بالباركود أو اللوط
  for (const group of groups) {
    for (const line of group.rows) {
      rollSeq += 1;
      detailRows.push({
        kind: 'line',
        html: `
        <tr class="line-row${line.isReturned ? ' returned-row' : ''}">
          <td class="cell text">${line.isReturned ? `<span class="returned-tag">(${escapeHtml(t('invoiceStatement.returnedTag'))})</span>` : ''}${escapeHtml(line.materialName)}</td>
          <td class="cell text center">${escapeHtml(line.designCode)}</td>
          <td class="cell text center">${escapeHtml(line.colorCode || '—')}</td>
          <td class="cell text center">${escapeHtml(line.colorName || '—')}</td>
          <td class="cell num">${metersCell(line.unit, line.meters)}</td>
          <td class="cell num">${kgCell(line.kg, [line])}${line.returnedKg > 0 ? `<span class="returned-note">-${formatAr(line.returnedKg)} kg</span>` : ''}</td>
          <td class="cell text center">${rollSeq}</td>
          <td class="cell text center mono">${escapeHtml(line.barcode || '—')}${line.cutOriginalBarcode ? ` <span class="cut-original" dir="auto">${escapeHtml(t('invoiceStatement.cutFrom'))} <bdi dir="ltr">${escapeHtml(line.cutOriginalBarcode)}</bdi></span>` : ''}</td>
          <td class="cell text center">${escapeHtml(line.lotNo || '—')}</td>
          ${hasNotes ? `<td class="cell text">${escapeHtml(line.note || '')}</td>` : ''}
        </tr>`,
      });
    }

    const subtotalLabel =
      group.rollCount === 1
        ? `${group.rollCount} ${t('invoiceStatement.rollUnitNoob')}`
        : `${AR_INVOICE_STATEMENT.total}: ${group.rollCount} ${t('invoiceStatement.rollUnitNoob')}`;
    const groupReturnNote =
      group.returnedRollCount > 0
        ? `<span class="returned-note">${escapeHtml(
            t('invoiceStatement.soldReturnedNet', {
              sold: group.rollCount,
              returned: group.returnedRollCount,
              net: group.netRollCount,
            }),
          )}</span>`
        : '';

    detailRows.push({
      kind: 'subtotal',
      html: `
        <tr class="group-subtotal-row">
          <td class="subtotal-cell subtotal-label" colspan="4">${escapeHtml(subtotalLabel)}${groupReturnNote}</td>
          <td class="subtotal-cell num">${metersCell(group.unit, group.netMeters, ' mt')}${group.returnedMeters > 0 ? `<span class="returned-note">-${formatAr(group.returnedMeters)} mt</span>` : ''}</td>
          <td class="subtotal-cell num">${kgCell(group.netKg, group.rows, ' kg')}${group.returnedKg > 0 ? `<span class="returned-note">-${formatAr(group.returnedKg)} kg</span>` : ''}</td>
          <td class="subtotal-cell" colspan="${hasNotes ? 4 : 3}"></td>
        </tr>`,
    });
  }

  const showGrandSubtotal = groups.length > 1;

  if (showGrandSubtotal) {
    const grandReturnNote =
      returnedRollsAll > 0
        ? `<span class="returned-note">${escapeHtml(
            t('invoiceStatement.soldReturnedNet', { sold: totalRollsAll, returned: returnedRollsAll, net: netRollsAll }),
          )}</span>`
        : '';
    detailRows.push({
      kind: 'grand',
      html: `
    <tr class="grand-subtotal-row">
      <td class="subtotal-cell subtotal-label strong" colspan="4">${AR_INVOICE_STATEMENT.total}: ${netRollsAll} ${t('invoiceStatement.rollUnitNoob')}${grandReturnNote}</td>
      <td class="subtotal-cell num strong">${metersCell(allUnits, netMetersAll, ' mt')}${returnedMetersAll > 0 ? `<span class="returned-note">-${formatAr(returnedMetersAll)} mt</span>` : ''}</td>
      <td class="subtotal-cell num strong">${kgCell(netKgAll, lines, ' kg')}${returnedKgAll > 0 ? `<span class="returned-note">-${formatAr(returnedKgAll)} kg</span>` : ''}</td>
      <td class="subtotal-cell" colspan="${hasNotes ? 4 : 3}"></td>
    </tr>`,
    });
  }

  const summaryRows = summaryRowsData
    .map((row) => {
      // خامة بالكيلو فقط (بلا أمتار): السعر للكيلو وليس للمتر
      const kgOnly = row.unit === 'kg' || (row.meters <= 0 && row.kg > 0);
      const soldQuantity = kgOnly ? row.kg : row.meters;
      const unitPrice = soldQuantity > 0 ? row.totalAmount / soldQuantity : 0;
      const colorLabel = `${row.colors.size} ${t('invoiceStatement.colorUnit')}`;
      const priceCell = hideFinancialColumns
        ? ''
        : `<td class="cell num">${formatAr(unitPrice)} ${escapeHtml(currency)}${kgOnly ? ' / kg' : hasKgLines ? ' / m' : ''}</td>`;
      const amountCell = hideFinancialColumns
        ? ''
        : `<td class="cell num">${formatAr(row.totalAmount)} ${escapeHtml(currency)}</td>`;
      const netMeters = row.meters - row.returnedMeters;
      const returnedNote =
        row.returnedRolls > 0
          ? `<span class="returned-note">${escapeHtml(
              t('invoiceStatement.soldReturnedNet', { sold: row.rolls, returned: row.returnedRolls, net: row.rolls - row.returnedRolls }),
            )}</span>`
          : '';
      return `
        <tr>
          <td class="cell text">${escapeHtml(row.materialName)}</td>
          <td class="cell text center">${escapeHtml(row.designCode)}</td>
          <td class="cell center">${colorLabel}</td>
          <td class="cell num">${metersCell(kgOnly ? 'kg' : 'meter', netMeters)}${returnedNote}</td>
          <td class="cell num">${kgCell(row.kg - row.returnedKg, row.lines)}${row.returnedKg > 0 ? `<span class="returned-note">-${formatAr(row.returnedKg)}</span>` : ''}</td>
          ${priceCell}
          ${amountCell}
        </tr>`;
    })
    .join('');

  const totalPriceCell = hideFinancialColumns
    ? ''
    : '<td class="cell num strong"></td>';
  const totalAmountCell = hideFinancialColumns
    ? ''
    : `<td class="cell num strong">${formatAr(subtotalAmount)} ${escapeHtml(currency)}</td>`;

  const paidAmount = Math.max(0, Number(invoice.paidAmount ?? 0) || 0);
  // حصة المرتجع من قيمة بنوده لا من الأمتار: الفاتورة قد تجمع أسعاراً ووحدات مختلفة
  const returnedAmountAll = lines.reduce((sum, line) => {
    const [sold, returned] = line.unit === 'kg' ? [line.kg, line.returnedKg] : [line.meters, line.returnedMeters];
    return sum + (sold > 0 ? line.total * Math.min(1, returned / sold) : 0);
  }, 0);
  // المبلغ المرحّل للمرتجعات المؤكدة هو ما خُصم فعلاً من حساب الزبون؛ التقدير من البنود فقط حين لا يصلنا
  const postedReturns = Number(invoice.returnedAmount ?? 0) || 0;
  const returnedShareAmount = postedReturns > 0.0001 ? postedReturns : returnedAmountAll > 0.0001 && totalAmountAll > 0.0001
    ? Math.round((invoiceFinalTotal * Math.min(1, returnedAmountAll / totalAmountAll)) * 100) / 100
    : 0;
  const netAfterReturnsTotal = Math.max(0, Math.round((invoiceFinalTotal - returnedShareAmount) * 100) / 100);
  const remainingAmount = Math.max(0, Math.round((netAfterReturnsTotal - paidAmount) * 100) / 100);
  const hasAdvancePayment = paidAmount > 0.0001;
  const hasReturnsFinancial = returnedShareAmount > 0.0001;
  const financialHtml = hideFinancialColumns
    ? ''
    : `
      <table class="financial-table">
        <tbody>
          ${discountAmount > 0 ? `<tr>
            <td class="fin-label">${t('invoiceStatement.beforeDiscount')}</td>
            <td class="fin-value num">${formatAr(subtotalAmount)} ${escapeHtml(currency)}</td>
          </tr>
          <tr>
            <td class="fin-label">${t('invoiceStatement.discountLabel')}</td>
            <td class="fin-value num">−${formatAr(discountAmount)} ${escapeHtml(currency)}</td>
          </tr>` : ''}
          ${taxAmount > 0 ? `<tr><td class="fin-label">${t('invoiceStatement.taxLabel')}</td><td class="fin-value num">${formatAr(taxAmount)} ${escapeHtml(currency)}</td></tr>` : ''}
          <tr class="${hasAdvancePayment || hasReturnsFinancial ? '' : 'financial-final'}">
            <td class="fin-label">${t('invoiceStatement.finalTotal')}</td>
            <td class="fin-value num">${formatAr(invoiceFinalTotal)} ${escapeHtml(currency)}</td>
          </tr>
          ${hasReturnsFinancial ? `
          <tr>
            <td class="fin-label">${t('invoiceStatement.approvedReturns')}</td>
            <td class="fin-value num">−${formatAr(returnedShareAmount)} ${escapeHtml(currency)}</td>
          </tr>` : ''}
          ${hasAdvancePayment ? `
          <tr>
            <td class="fin-label">${t('invoiceStatement.advancePayment')}</td>
            <td class="fin-value num">−${formatAr(paidAmount)} ${escapeHtml(currency)}</td>
          </tr>` : ''}
          ${hasAdvancePayment || hasReturnsFinancial ? `
          <tr class="financial-final">
            <td class="fin-label">${t('invoiceStatement.remainingToPay')}</td>
            <td class="fin-value num">${formatAr(remainingAmount)} ${escapeHtml(currency)}</td>
          </tr>` : ''}
        </tbody>
      </table>`;

  const noteLines = buildManagerNoteLines();
  const invoiceNote = (invoice.notes || '').trim();

  const renderMainTable = (rowsHtml: string) => `
      <table class="data-table main-table${hasNotes ? ' has-notes' : ''}">
        <colgroup>
          <col class="col-material" /><col class="col-design" /><col class="col-color-code" />
          <col class="col-color-name" /><col class="col-meter" /><col class="col-kg" />
          <col class="col-seq" /><col class="col-barcode" /><col class="col-lot" />${hasNotes ? '<col class="col-note" />' : ''}
        </colgroup>
        <thead>
          <tr>
            <th>${t('invoiceStatement.colMaterialName')}</th>
            <th>${t('invoiceStatement.colMaterialCode')}</th>
            <th>${t('invoiceStatement.colColorCode')}</th>
            <th>${t('invoiceStatement.colColorName')}</th>
            <th>${t('invoiceStatement.colMeter')}</th>
            <th>${kgHeader}</th>
            <th>${t('invoiceStatement.colRollSeq')}</th>
            <th>${t('invoiceStatement.colBarcodeNo')}</th>
            <th>${t('invoiceStatement.colLotNo')}</th>
            ${hasNotes ? `<th>${t('invoiceStatement.colNotes')}</th>` : ''}
          </tr>
        </thead>
        <tbody>
          ${rowsHtml || `<tr><td class="cell center" colspan="${hasNotes ? 10 : 9}">—</td></tr>`}
        </tbody>
      </table>`;

  const summaryAndTotalsHtml = `
      <div class="summary-section">
        <div class="section-title">${escapeHtml(dl.summaryTitle ?? AR_INVOICE_STATEMENT.invoicePackingSummary)}</div>
        <table class="data-table summary-table">
          <colgroup>
            <col class="sum-material" /><col class="sum-design" /><col class="sum-colors" />
            <col class="sum-meter" /><col class="sum-kg" />
            ${hideFinancialColumns ? '' : '<col class="sum-price" /><col class="sum-amount" />'}
          </colgroup>
          <thead>
            <tr>
              <th>${t('invoiceStatement.colMaterialName')}</th>
              <th>${t('invoiceStatement.colMaterialCode')}</th>
              <th>${t('invoiceStatement.colColorsCount')}</th>
              <th>${t('invoiceStatement.colMeter')}</th>
              <th>${kgHeader}</th>
              ${hideFinancialColumns ? '' : `<th>${hasKgLines ? t('invoiceStatement.colPricePerUnit') : t('invoiceStatement.colPricePerMeter')}</th><th>${AR_INVOICE_STATEMENT.total}</th>`}
            </tr>
          </thead>
          <tbody>
            ${summaryRows || `<tr><td class="cell center" colspan="${hideFinancialColumns ? 5 : 7}">—</td></tr>`}
            <tr class="summary-total-row">
              <td class="cell text strong" colspan="2">${AR_INVOICE_STATEMENT.grandTotals}${soldByUnit}</td>
              <td class="cell center strong">${netRollsAll} ${t('invoiceStatement.rollUnitToub')}${returnedRollsAll > 0 ? `<span class="returned-note">${escapeHtml(t('invoiceStatement.soldReturnedNet', { sold: totalRollsAll, returned: returnedRollsAll, net: netRollsAll }))}</span>` : ''}</td>
              <td class="cell num strong">${metersCell(allUnits, netMetersAll)}${returnedMetersAll > 0 ? `<span class="returned-note">-${formatAr(returnedMetersAll)}</span>` : ''}</td>
              <td class="cell num strong">${kgCell(netKgAll, lines)}${returnedKgAll > 0 ? `<span class="returned-note">-${formatAr(returnedKgAll)}</span>` : ''}</td>
              ${totalPriceCell}
              ${totalAmountCell}
            </tr>
          </tbody>
        </table>
      </div>

      <div class="end-block">
      <div class="bottom-row">
        <div class="notes-box"${!invoiceNote && opts.omitSalesTerms ? ' style="visibility:hidden"' : ''}>
          <div class="notes-title">${t('invoiceStatement.noteLabel')}</div>
          ${invoiceNote ? `<div class="notes-line invoice-note-line">• ${escapeHtml(invoiceNote)}</div>` : ''}
          ${(opts.omitSalesTerms ? [] : noteLines).map((line) => `<div class="notes-line">• ${escapeHtml(line)}</div>`).join('')}
        </div>
        ${financialHtml}
      </div>

      <div class="signatures${(opts.signatureLabels?.length ?? 2) > 2 ? ' signatures--many' : ''}">
        ${(opts.signatureLabels ?? [AR_INVOICE_STATEMENT.deliveredBy, AR_INVOICE_STATEMENT.receivedBy]).map((label) => `<div class="signature-box">${escapeHtml(label)} ${t('invoiceStatement.sealSignature')}</div>`).join('\n        ')}
      </div>
      ${renderDocumentFooterHtml('invoice')}
      </div>`;

  // تدفّق طبيعي: صفحة واحدة تمتد بحسب المحتوى، والمتصفح يقسّمها على A4 بالارتفاع الفعلي (سطر الجدول لا يُقسَم،
  // رأس الجدول يتكرر، والملاحظات والتوقيعات والتذييل تبقى معاً عند نهاية المستند).
  const pagePlan = [{ rows: detailRows, includeSummary: true, includeFooter: false }];
  const pageContents = pagePlan.map((page) => {
    const detailsHtml = page.rows.length && !opts.summaryOnly
      ? renderMainTable(page.rows.map((row) => row.html).join(''))
      : '';
    return `${detailsHtml}${page.includeSummary ? summaryAndTotalsHtml : ''}`;
  });

  const pagesHtml = pageContents
    .map(
      (content, pageIndex) => `
  <div class="page${pageIndex === 0 ? '' : ' page--continuation'}" data-clotex-doc="invoice-statement-a4">
    ${isDraft ? `<div class="draft-watermark">${escapeHtml(draftLabel)}</div>` : ''}
    <div class="page-body">
      ${pageIndex === 0 ? `
      <div class="doc-head">
        <div class="doc-head-text">
          <div class="doc-title">${escapeHtml(title)}</div>
          <div class="doc-sub"><span>${escapeHtml(invoiceNo)}</span><span class="doc-sub-sep">|</span><span>${escapeHtml(invoiceDate)}</span></div>
        </div>
        <div class="doc-head-brand">
          <img src="${BRAND.logoInline}" alt="${escapeHtml(BRAND.name)}" class="brand-logo" />
          <span class="brand-tag">${escapeHtml(BRAND.taglineDocs)}</span>
        </div>
      </div>
      <div class="gold-rule"></div>
      ${isDraft ? `<div class="draft-banner">${escapeHtml(draftLabel)}</div>` : ''}
      ${opts.notice ? `<div class="draft-banner">${escapeHtml(opts.notice)}</div>` : ''}
      ${metaRowsHtml}` : ''}
      ${content}
    </div>
  </div>`,
    )
    .join('');

  return `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="format-detection" content="telephone=no,email=no,address=no" />
  <title>${escapeHtml(title)}</title>
  <style>
    @page { size: A4 portrait; margin: 6mm 10mm 8mm; @bottom-left { content: counter(page) ' / ' counter(pages); font-size: 9px; font-weight: 700; } }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body {
      width: 210mm;
      max-width: 210mm;
      margin: 0 auto;
      font-family: ${FONT};
      color: #111;
      background: #fff;
      direction: rtl;
      overflow-x: hidden;
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }
    .page {
      width: 210mm;
      height: auto;
      min-height: 0;
      padding: 7mm 10mm 5mm;
      position: relative;
      overflow: visible;
    }
    .main-table thead, .summary-table thead { display: table-header-group; }
    .data-table tr { break-inside: avoid; page-break-inside: avoid; }
    .section-title { break-after: avoid; page-break-after: avoid; }
    .end-block { break-inside: avoid; page-break-inside: avoid; }
    .page-body { flex: 1 1 auto; min-height: 0; }
    .page--continuation .page-body { padding-top: 7mm; }
    .doc-head { display: flex; justify-content: space-between; align-items: center; margin: 0 0 4px; direction: rtl; }
    .doc-head-text { text-align: right; }
    .doc-head-brand { display: flex; align-items: center; gap: 10px; direction: ltr; }
    .brand-logo { height: 58px; width: auto; object-fit: contain; }
    .brand-tag { font-size: 11px; color: ${NAVY}; font-weight: 500; }
    .doc-title { text-align: right; font-size: 24px; font-weight: 900; color: ${NAVY}; margin: 0 0 3px; line-height: 1.2; }
    .doc-sub { display: flex; gap: 8px; justify-content: flex-start; font-size: 13px; color: #222; direction: ltr; font-weight: 500; }
    .doc-sub-sep { color: #555; }
    .gold-rule { height: 2px; background: ${GOLD}; margin: 0 0 8px; }
    .draft-banner {
      text-align: center;
      font-size: 14px;
      font-weight: 900;
      color: #92400e;
      background: #fef3c7;
      border: 2px solid #f59e0b;
      border-radius: 6px;
      padding: 7px 12px;
      margin: 0 0 10px;
      letter-spacing: 0.3px;
    }
    .draft-watermark {
      position: fixed;
      top: 42%;
      left: 50%;
      transform: translate(-50%, -50%) rotate(-28deg);
      font-size: 42px;
      font-weight: 900;
      color: #f59e0b;
      opacity: 0.1;
      white-space: nowrap;
      pointer-events: none;
      z-index: 0;
      user-select: none;
    }
    table { width: 100%; border-collapse: collapse; table-layout: fixed; }
    table th,
    table td {
      vertical-align: middle;
      box-sizing: border-box;
    }
    .meta-row {
      display: flex;
      gap: 12px;
      margin-bottom: 6px;
      direction: rtl;
    }
    .meta-card { flex: 1; border: none; }
    .meta-card td {
      border-bottom: 1px solid ${CELL_LINE};
      padding: 4px 4px;
      font-size: 10.5px;
      line-height: 1.3;
      vertical-align: middle;
      font-weight: 500;
      color: #1f1f1f;
    }
    .meta-lbl { width: 34%; text-align: right; background: none; white-space: nowrap; color: ${NAVY}; font-weight: 900 !important; }
    .meta-val { text-align: right; background: #fff; }
    .data-table {
      border: 1px solid ${CELL_LINE};
      margin-bottom: 0;
    }
    .main-table {
      margin-bottom: 4px;
    }
    .summary-section {
      margin-top: 8px;
      margin-bottom: 8px;
    }
    .data-table thead th {
      background: ${NAVY};
      color: #fff;
      font-size: 9.5px;
      font-weight: 900;
      padding: 7px 4px;
      text-align: center;
      border: none;
      border-bottom: 1px solid ${NAVY};
      border-left: 1px solid rgba(255, 255, 255, 0.22);
      line-height: 1.3;
      vertical-align: middle;
    }
    .data-table thead th:last-child { border-left: none; }
    .data-table tbody .cell {
      padding: 7px 5px;
      font-size: 9.2px;
      font-weight: 700;
      color: #000;
      border-bottom: 1px solid ${CELL_LINE};
      border-left: 1px solid ${CELL_LINE};
      vertical-align: middle;
      line-height: 1.3;
      background: #fff;
    }
    .data-table tbody .cell:last-child { border-left: none; }
    .line-row.returned-row .cell {
      background: #fdecea;
      color: #b42318;
    }
    .returned-tag {
      display: inline-block;
      margin-inline-end: 4px;
      font-size: 7.5px;
      font-weight: 900;
      color: #b42318;
    }
    .cut-original { display: block; font-size: 0.8em; font-weight: 400; color: #475569; }
    .cut-original bdi { white-space: nowrap; }
    .returned-note {
      display: block;
      font-size: 7.5px;
      font-weight: 700;
      color: #b42318;
      margin-top: 2px;
    }
    .subtotal-cell {
      padding: 7px 5px;
      font-size: 9.5px;
      font-weight: 900;
      text-align: center;
      border-bottom: 1px solid ${CELL_LINE};
      border-left: 1px solid ${CELL_LINE};
      color: ${NAVY};
      background: ${SUBTOTAL_GRAY};
      vertical-align: middle;
      line-height: 1.3;
    }
    .subtotal-cell:first-child { border-left: none; }
    .subtotal-label { text-align: center; }
    .grand-subtotal-row .subtotal-cell {
      background: ${SUBTOTAL_GRAY};
      border-bottom: 1px solid ${CELL_LINE};
      font-weight: 900;
    }
    .summary-total-row .cell {
      background: ${SUBTOTAL_GRAY};
      border-bottom: 1px solid ${CELL_LINE};
      font-weight: 900;
    }
    .text { text-align: right; word-break: break-word; }
    .center { text-align: center; }
    .num {
      text-align: center;
      font-family: Consolas, "Courier New", monospace;
      direction: ltr;
      unicode-bidi: embed;
    }
    .mono {
      font-family: Consolas, "Courier New", monospace;
      direction: ltr;
      unicode-bidi: embed;
    }
    .section-title {
      text-align: right;
      font-size: 17px;
      font-weight: 900;
      color: ${NAVY};
      margin: 0 0 8px;
      line-height: 1.2;
    }
    .bottom-row {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 20px;
      margin-top: 12px;
    }
    .financial-table {
      flex: 0 0 36%;
      margin-top: 0;
      border: 1px solid ${CELL_LINE};
      font-size: 11px;
    }
    .financial-table td {
      border-bottom: 1px solid ${CELL_LINE};
      padding: 8px 10px;
      vertical-align: middle;
      line-height: 1.35;
    }
    .financial-table tr:last-child td { border-bottom: none; }
    .fin-label {
      background: ${LABEL_GRAY};
      text-align: right;
      font-weight: 700;
      width: 58%;
      border-left: 1px solid ${CELL_LINE};
      padding-right: 10px;
      padding-left: 8px;
    }
    .fin-value {
      background: #fff;
      text-align: right;
      font-weight: 900;
      white-space: nowrap;
      direction: ltr;
      unicode-bidi: embed;
      padding-right: 10px;
      padding-left: 8px;
    }
    .financial-final td {
      border-bottom: none;
      font-weight: 900;
      color: ${NAVY};
    }
    .financial-final td { background: ${LABEL_GRAY} !important; }
    .notes-box {
      flex: 0 0 48%;
      text-align: right;
      margin-top: 0;
    }
    /* النص التركي داخل صفحة RTL: علامات الترقيم تبقى مع سطرها */
    .notes-title, .notes-line, .fin-label, .doc-footer-inline span { unicode-bidi: plaintext; }
    .notes-title {
      font-size: 12px;
      font-weight: 900;
      color: #000;
      margin-bottom: 2px;
    }
    .notes-line {
      font-size: 8.8px;
      line-height: 1.35;
      font-weight: 700;
      margin-bottom: 2px;
      color: #000;
    }
    .invoice-note-line {
      color: #dc2626;
    }
    .signatures {
      display: flex;
      justify-content: space-between;
      gap: 24px;
      margin: 10px 0 4px;
    }
    .signatures--many .signature-box { flex: 1 1 0; }
    .signature-box {
      flex: 0 0 40%;
      min-height: 46px;
      border: 1px solid ${CELL_LINE};
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 8px 12px;
      text-align: center;
      font-size: 10.5px;
      font-weight: 900;
      color: ${NAVY};
      background: #fff;
      align-items: flex-start;
    }
    ${documentFooterStyles(NAVY, GOLD)}
    .doc-footer-bar {
      flex-shrink: 0;
      margin: 4px 0 0;
      width: 100%;
    }
    .col-material { width: 19%; }
    .col-design { width: 11%; }
    .col-color-code { width: 9%; }
    .col-color-name { width: 11%; }
    .col-meter { width: 10%; }
    .col-kg { width: 9%; }
    .col-seq { width: 7%; }
    .col-barcode { width: 13%; }
    .col-lot { width: 11%; }
    .col-note { width: 18%; }
    .main-table.has-notes .col-material { width: 16%; }
    .main-table.has-notes .col-design { width: 9%; }
    .main-table.has-notes .col-color-code { width: 7%; }
    .main-table.has-notes .col-color-name { width: 9%; }
    .main-table.has-notes .col-meter { width: 8%; }
    .main-table.has-notes .col-kg { width: 7%; }
    .main-table.has-notes .col-seq { width: 6%; }
    .main-table.has-notes .col-barcode { width: 10%; }
    .main-table.has-notes .col-lot { width: 8%; }
    .sum-material { width: 20%; }
    .sum-design { width: 12%; }
    .sum-colors { width: 12%; }
    .sum-meter { width: 12%; }
    .sum-kg { width: 10%; }
    .sum-price { width: 14%; }
    .sum-amount { width: 20%; }
    @media print {
      html, body, * {
        -webkit-print-color-adjust: exact !important;
        print-color-adjust: exact !important;
      }
      html, body {
        width: 210mm;
        height: auto;
        overflow: visible;
      }
      html, body { width: auto; max-width: none; margin: 0; }
      .page { width: auto; padding: 0; }
      .doc-footer-bar {
        page-break-inside: avoid;
      }
    }
  </style>
</head>
<body>
  ${pagesHtml}
</body>
</html>`;
}
