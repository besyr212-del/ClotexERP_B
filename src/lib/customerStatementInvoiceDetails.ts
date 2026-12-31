import { listSalesInvoices, getSalesInvoice } from './api/salesInvoicesApi';
import { getPurchaseInvoice, listPurchaseInvoices } from './api/purchaseInvoicesApi';
import { mapPurchaseInvoiceDetailToInvoice, mapSalesInvoiceDetailToInvoice } from './invoiceDbMappers';
import { ApiRequestError } from './api/client';
import type { Invoice } from '../types';
import i18n from '../i18n/config';
import { roundMoney2 } from './statements/moneyRound';

const t = (key: string) => i18n.t(key, { ns: 'terminology' });

/** Server caps pageSize at 100 in salesInvoiceService. */
const SERVER_MAX_PAGE_SIZE = 100;

export interface StatementFabricGroup {
  fabricName: string;
  rollsCount: number;
  totalQuantity: number;
  unitPrice: number;
  totalAmount: number;
  /** وحدة التسعير (سطر الكيلو يختلف عن المتر)؛ الغياب = متر. */
  unit?: 'meter' | 'kg';
  /** فاتورة مختلطة (متر + كيلو): نص الكمية بوحدات كل جزء بدل جمع الأمتار بالكيلوغرامات. */
  quantityLabel?: string;
  /** كيلوغرامات الفاتورة المختلطة، لتذييل المستند؛ أمتارها في totalQuantity. */
  kgQuantity?: number;
  /** المستخدم يرى الفاتورة بلا أسعارها: السعر والقيمة «—» لا صفر. */
  moneyHidden?: boolean;
  /** تاريخ البند الأصلي من استيراد كشف Excel */
  lineDate?: string;
}

export type StatementDisplayRow = {
  date: string;
  documentNo: string;
  typeLabel: string;
  fabric: StatementFabricGroup;
  debit: number;
  credit: number;
  balance: number;
};

export function isStatementImportInvoice(invoice: Invoice | null | undefined): boolean {
  if (!invoice?.items?.length) return false;
  return invoice.items.every((item) => item.statementImport === true);
}

export function shouldExpandStatementImportLines(
  invoice: Invoice | null | undefined,
  lineGroups: StatementFabricGroup[],
): boolean {
  return Boolean(invoice && isStatementImportInvoice(invoice) && lineGroups.length > 1);
}

export function buildStatementImportDisplayRows(args: {
  statementRow: { date: string; documentNo?: string; typeLabel?: string; description?: string };
  lineGroups: StatementFabricGroup[];
  invoiceRows: Array<{ debit?: number; credit?: number; balance?: number }>;
}): StatementDisplayRow[] {
  const sortedGroups = [...args.lineGroups].sort((a, b) => {
    const dateCmp = String(a.lineDate ?? '').localeCompare(String(b.lineDate ?? ''));
    if (dateCmp !== 0) return dateCmp;
    return a.fabricName.localeCompare(b.fabricName, 'ar');
  });

  const typeLabel = args.statementRow.typeLabel || args.statementRow.description || 'فاتورة بيع';
  const docNo = String(args.statementRow.documentNo ?? '');

  return sortedGroups.map((group) => ({
    date: group.lineDate || args.statementRow.date,
    documentNo: docNo,
    typeLabel,
    fabric: group,
    debit: Number(group.totalAmount || 0),
    credit: 0,
    balance: 0,
  }));
}

export type AccountStatementSourceRow = {
  date: string;
  typeLabel?: string;
  description?: string;
  documentNo?: string;
  debit?: number;
  credit?: number;
  debitOriginal?: number;
  creditOriginal?: number;
  balance?: number;
  sourceType?: string;
  type?: string;
  sourceId?: string;
  entryNo?: string;
  notes?: string | null;
  /** عملة الحركة الأصلية (الفاتورة/السند) كما يرسلها الخادم. */
  currency?: string;
  /** شيكات مظهّرة داخل سند الدفع للمورد (CHEQUE_POLICY_V2). */
  cheques?: Array<{ checkNo: string; bankName: string; amount: number; dueDate: string; status: string; customerName: string | null; deliveryDate: string }>;
};

const CHEQUE_STATUS_AR: Record<string, string> = { RECEIVED: 'بحوزتنا', DEPOSITED: 'مودَع بالبنك', CLEARED: 'محصّل', RETURNED: 'مرتجع', PAID_OUT: 'لدى المورد (لم يُحصَّل بعد)', CANCELLED: 'ملغى' };
const chequesText = (list: NonNullable<AccountStatementSourceRow['cheques']>) =>
  list.map((c) => `شيك ${c.checkNo} — ${c.bankName} — ${c.amount.toLocaleString('en-US')} — استحقاق ${c.dueDate}${c.customerName ? ' — من العميل ' + c.customerName : ''} — تسليم ${c.deliveryDate} — ${CHEQUE_STATUS_AR[c.status] ?? c.status}`).join(' ؛ ');

export type AccountStatementDisplayRow = {
  date: string;
  documentNo: string;
  typeLabel: string;
  detailText?: string;
  fabric: StatementFabricGroup | null;
  debit: number;
  credit: number;
  debitOriginal?: number;
  creditOriginal?: number;
  balance: number;
  isCustomerDiscount?: boolean;
  /** عملة الحركة الأصلية — أسعار البنود وإجمالي الفاتورة تُعرض بها لا بعملة عرض الكشف. */
  currency?: string;
  /** يُمرَّر من صف المصدر الخام — يتيح فتح المستند الأصلي من الواجهة. */
  sourceType?: string;
  sourceId?: string;
  /** رقم القيد حين يكون رقم المستند رقم فاتورة المصنعية. */
  entryNo?: string;
  /** نوع الحركة الخام (RECEIPT_VOUCHER/PAYMENT_VOUCHER/SALES_RETURN/
   * PURCHASE_RETURN/CUSTOMER_DISCOUNT/...) — لتمييز لون صف الكشف حسب النوع. */
  type?: string;
};

function invoiceRowKey(row: AccountStatementSourceRow): string {
  const sourceId = String(row.sourceId ?? '').trim();
  if (sourceId) return `id:${sourceId}`;
  return `doc:${String(row.documentNo ?? '').trim()}`;
}

/** Flatten API rows (expand imported invoice lines) then sort chronologically and recompute balance.
 * `isInvoiceRow` يُحدِّد أي صفوف الكشف تُعتبَر "فاتورة" لها بنود تفصيلية
 * تُدمَج — افتراضياً فواتير البيع (سلوك الدالة الأصلي بلا أي تغيير)، أو
 * `isStatementPurchaseInvoiceRow` عند استدعائها لكشف حساب مورّد. */
export function flattenAccountStatementDisplayRows(args: {
  rows: AccountStatementSourceRow[];
  openingBalance: number;
  saleInvoices?: Invoice[];
  invoiceDetailsBySourceId?: InvoiceDetailsBySourceId;
  invoiceDetailsByDocumentNo?: InvoiceDetailsByDocumentNo;
  isInvoiceRow?: (row: AccountStatementSourceRow) => boolean;
  defaultTypeLabel?: string;
  /** كشف مورد: الرصيد التراكمي موجب للدائن (له) = دائن − مدين، بنفس اتفاقية الخادم. افتراضياً مدين − دائن (العميل). */
  creditPositive?: boolean;
}): AccountStatementDisplayRow[] {
  const pending: Array<AccountStatementDisplayRow & { sortDate: string; sortKey: string }> = [];
  const seenSalesKeys = new Set<string>();
  const isInvoiceRow = args.isInvoiceRow ?? isStatementSalesInvoiceRow;
  const defaultTypeLabel = args.defaultTypeLabel ?? 'فاتورة بيع';

  for (const row of args.rows) {
    if (isInvoiceRow(row)) {
      const key = invoiceRowKey(row);
      if (seenSalesKeys.has(key)) continue;
      seenSalesKeys.add(key);

      const invoiceRows = args.rows.filter((r) => isInvoiceRow(r) && invoiceRowKey(r) === key);
      const lineGroups = resolveInvoiceDetailRowsForStatementRow(row, args.saleInvoices ?? [], {
        invoiceDetailsBySourceId: args.invoiceDetailsBySourceId,
        invoiceDetailsByDocumentNo: args.invoiceDetailsByDocumentNo,
        isInvoiceRow,
      });
      const relatedInvoice = findSaleInvoiceForStatementRow(row, args.saleInvoices ?? []);
      const expandImportedLines = shouldExpandStatementImportLines(relatedInvoice, lineGroups);

      if (expandImportedLines) {
        const expanded = buildStatementImportDisplayRows({
          statementRow: row,
          lineGroups,
          invoiceRows,
        });
        for (const line of expanded) {
          pending.push({
            ...line,
            // كل سطر مُوسَّع يحمل مصدر الفاتورة (لزر «تعديل الأسعار» وفتح المستند)
            sourceType: row.sourceType,
            sourceId: row.sourceId,
            currency: row.currency,
            balance: 0,
            sortDate: line.date,
            sortKey: `${line.documentNo}:${line.fabric.fabricName}`,
          });
        }
        continue;
      }

      const fabric = aggregateInvoiceFabricGroups(lineGroups);
      pending.push({
        date: row.date,
        documentNo: String(row.documentNo ?? ''),
        typeLabel: row.typeLabel || row.description || defaultTypeLabel,
        fabric,
        currency: row.currency,
        debit: invoiceRows.reduce((sum, r) => sum + Number(r.debit || 0), 0),
        credit: invoiceRows.reduce((sum, r) => sum + Number(r.credit || 0), 0),
        balance: 0,
        sourceType: row.sourceType,
        sourceId: row.sourceId,
        sortDate: row.date,
        sortKey: String(row.documentNo ?? ''),
      });
      continue;
    }

    pending.push({
      date: row.date,
      documentNo: String(row.documentNo ?? ''),
      typeLabel:
        row.type === 'CUSTOMER_DISCOUNT'
          ? t('customerDiscountLabel')
          : row.typeLabel || row.description || '',
      detailText: row.type === 'CUSTOMER_DISCOUNT' ? String(row.description || row.notes || '').trim() || undefined : row.cheques?.length ? chequesText(row.cheques) : undefined,
      fabric: null,
      currency: row.currency,
      debit: roundMoney2(Number(row.debit || 0)),
      credit: roundMoney2(Number(row.credit || 0)),
      debitOriginal: row.debitOriginal != null ? roundMoney2(Number(row.debitOriginal)) : undefined,
      creditOriginal: row.creditOriginal != null ? roundMoney2(Number(row.creditOriginal)) : undefined,
      sourceType: row.sourceType,
      sourceId: row.sourceId,
      entryNo: row.entryNo,
      type: row.type,
      balance: 0,
      isCustomerDiscount: row.type === 'CUSTOMER_DISCOUNT',
      sortDate: row.date,
      sortKey: String(row.documentNo ?? ''),
    });
  }

  // Preserve the authoritative chronological execution order returned by the server
  // (row_date, opening balance first, actual created_at/changed_at timestamp, document_no).
  let running = roundMoney2(args.openingBalance);
  return pending.map((row) => {
    const debit = roundMoney2(row.debit);
    const credit = roundMoney2(row.credit);
    running = roundMoney2(running + (args.creditPositive ? credit - debit : debit - credit));
    const { sortDate: _sortDate, sortKey: _sortKey, ...display } = row;
    return { ...display, debit, credit, balance: running };
  });
}

/** تمييز لوني خفيف لصف كشف الحساب حسب نوع الحركة — خلفية خضراء فاتحة للدفعات،
 * حمراء فاتحة للمرتجعات، بنفسجية فاتحة للحسميات. هادئ ولا يؤثر على قراءة
 * الأرقام، ويُستبعد تلقائياً من الطباعة (class `no-print-tint`). نفس المنطق
 * لكشف العميل والمورّد معاً — بطلب المدير بشير مباشرة. */
export function statementRowTintClass(type?: string): string {
  switch (type) {
    case 'RECEIPT_VOUCHER':
    case 'PAYMENT_VOUCHER':
      return 'bg-emerald-50 print:bg-transparent';
    case 'SALES_RETURN':
    case 'PURCHASE_RETURN':
      return 'bg-rose-50 print:bg-transparent';
    case 'CUSTOMER_DISCOUNT':
      return 'bg-violet-50 print:bg-transparent';
    default:
      return '';
  }
}

export type InvoiceDetailsBySourceId = Record<string, StatementFabricGroup[]>;
export type InvoiceDetailsByDocumentNo = Record<string, StatementFabricGroup[]>;

export interface CustomerSaleInvoiceDetailsResult {
  invoices: Invoice[];
  invoiceDetailsBySourceId: InvoiceDetailsBySourceId;
  invoiceDetailsByDocumentNo: InvoiceDetailsByDocumentNo;
}

export function extractBaseFabricName(rawName: string | undefined): string {
  const value = String(rawName ?? '').trim();
  if (!value) return t('unspecifiedMaterial');
  const separators = ['·', '|', '،', ',', ' - ', ' — ', ' – '];
  for (const separator of separators) {
    if (!value.includes(separator)) continue;
    const base = value.split(separator)[0]?.trim();
    if (base) return base;
  }
  return value;
}

export function aggregateInvoiceFabricGroups(groups: StatementFabricGroup[]): StatementFabricGroup | null {
  if (!groups.length) return null;
  if (groups.length === 1) return groups[0];

  const fabricNames = [...new Set(groups.map((g) => g.fabricName.trim()).filter(Boolean))];
  const fabricName = fabricNames.length === 1 ? fabricNames[0] : fabricNames.join(' / ');

  const rollsCount = groups.reduce((sum, g) => sum + g.rollsCount, 0);
  const hidden = groups.some((g) => g.moneyHidden) ? { moneyHidden: true } : {};
  const meterQty = groups.filter((g) => g.unit !== 'kg').reduce((sum, g) => sum + g.totalQuantity, 0);
  const kgQty = groups.filter((g) => g.unit === 'kg').reduce((sum, g) => sum + g.totalQuantity, 0);
  if (meterQty > 0 && kgQty > 0) {
    const fmt = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: 3 });
    return {
      fabricName, rollsCount, totalQuantity: meterQty, unitPrice: 0,
      totalAmount: groups.reduce((sum, g) => sum + g.totalAmount, 0),
      quantityLabel: `${fmt(meterQty)} م + ${fmt(kgQty)} كغ`,
      kgQuantity: kgQty,
      ...hidden,
    };
  }
  const allKg = kgQty > 0;
  const totalQuantity = groups.reduce((sum, g) => sum + g.totalQuantity, 0);
  const totalAmount = groups.reduce((sum, g) => sum + g.totalAmount, 0);
  const unitPrice =
    totalQuantity > 0
      ? totalAmount / totalQuantity
      : groups.reduce((sum, g) => sum + g.unitPrice, 0) / groups.length;

  return { fabricName, rollsCount, totalQuantity, unitPrice, totalAmount, ...(allKg ? { unit: 'kg' as const } : {}), ...hidden };
}

export function groupInvoiceLinesByFabric(invoice: Invoice): StatementFabricGroup[] {
  if (!invoice.items || invoice.items.length === 0) return [];
  return invoice.items.map((item) => {
    const name = String(item.fabricName || item.materialName || '').trim() || t('unspecifiedMaterial');
    const rollsCount =
      typeof item.rollsCount === 'number' && Number.isFinite(item.rollsCount) && item.rollsCount > 0
        ? item.rollsCount
        : 1;
    const quantity = Number(item.quantity || 0);
    const lineTotal = Number(item.total || 0) || quantity * Number(item.unitPrice || 0);
    const excelUnitPrice =
      typeof item.excelUnitPrice === 'number' && Number.isFinite(item.excelUnitPrice) && item.excelUnitPrice > 0
        ? item.excelUnitPrice
        : undefined;
    const unitPrice =
      excelUnitPrice ??
      Number(item.unitPrice || (quantity > 0 ? lineTotal / quantity : 0));
    return {
      fabricName: name,
      rollsCount,
      totalQuantity: quantity,
      unitPrice,
      totalAmount: lineTotal,
      ...(item.unitType === 'kg' ? { unit: 'kg' as const } : {}),
      ...(invoice.moneyHidden ? { moneyHidden: true } : {}),
      lineDate: item.lineDate,
    };
  });
}

export function isStatementSalesInvoiceRow(row: {
  sourceType?: string;
  typeLabel?: string;
  type?: string;
}): boolean {
  return (
    row.sourceType === 'SALES_INVOICE' ||
    row.sourceType === 'INVOICE' ||
    row.typeLabel === 'فاتورة بيع' ||
    row.type === 'SALES_INVOICE'
  );
}

/** نفس المنطق أعلاه لكن لفواتير الشراء — يُستخدَم لإعادة استخدام كل آلية
 * دمج تفاصيل الفاتورة (الخامة/عدد الأتواب/الكمية/السعر) لكشف حساب المورّد
 * بنفس الطريقة المعتمدة أصلاً لكشف حساب العميل، بدل تكرارها من الصفر. */
export function isStatementPurchaseInvoiceRow(row: {
  sourceType?: string;
  typeLabel?: string;
  type?: string;
}): boolean {
  return (
    row.sourceType === 'PURCHASE_INVOICE' ||
    row.typeLabel === 'فاتورة شراء' ||
    row.type === 'PURCHASE_INVOICE'
  );
}

export function findSaleInvoiceForStatementRow(
  row: { sourceId?: string; documentNo?: string },
  invoices: Invoice[],
): Invoice | null {
  const sourceId = String(row.sourceId ?? '').trim();
  if (sourceId) {
    const byId = invoices.find((inv) => inv.id === sourceId);
    if (byId) return byId;
  }
  const docNo = String(row.documentNo ?? '').trim();
  if (!docNo) return null;
  const docUpper = docNo.toUpperCase();
  return (
    invoices.find((inv) => String(inv.invoiceNumber ?? '').trim() === docNo) ??
    invoices.find((inv) => String(inv.invoiceNumber ?? '').trim().toUpperCase() === docUpper) ??
    null
  );
}

export function resolveInvoiceDetailRowsForStatementRow(
  row: { sourceId?: string; documentNo?: string; sourceType?: string; typeLabel?: string; type?: string },
  invoices: Invoice[],
  maps?: {
    invoiceDetailsBySourceId?: InvoiceDetailsBySourceId;
    invoiceDetailsByDocumentNo?: InvoiceDetailsByDocumentNo;
    isInvoiceRow?: (row: { sourceType?: string; typeLabel?: string; type?: string }) => boolean;
  },
): StatementFabricGroup[] {
  const isInvoiceRow = maps?.isInvoiceRow ?? isStatementSalesInvoiceRow;
  if (!isInvoiceRow(row)) return [];

  const sourceId = String(row.sourceId ?? '').trim();
  const docNo = String(row.documentNo ?? '').trim();
  const fromMap =
    (sourceId ? maps?.invoiceDetailsBySourceId?.[sourceId] : undefined) ??
    (docNo ? maps?.invoiceDetailsByDocumentNo?.[docNo] : undefined) ??
    (docNo ? maps?.invoiceDetailsByDocumentNo?.[docNo.toUpperCase()] : undefined);
  if (fromMap?.length) {
    console.log('[pdfDetails] row', docNo, 'found', fromMap.length, 'details from map');
    return fromMap;
  }

  const invoice = findSaleInvoiceForStatementRow(row, invoices);
  if (invoice) {
    const groups = groupInvoiceLinesByFabric(invoice);
    console.log('[pdfDetails] row', docNo, 'found', groups.length, 'details from direct lookup');
    return groups;
  }

  console.warn('[pdfDetails] row', docNo, 'sourceId:', sourceId, 'sourceType:', row.sourceType, '→ NO details found. invoices count:', invoices.length, 'map keys:', Object.keys(maps?.invoiceDetailsBySourceId ?? {}).length);
  return [];
}

export function buildInvoiceDetailsMaps(invoices: Invoice[]): {
  invoiceDetailsBySourceId: InvoiceDetailsBySourceId;
  invoiceDetailsByDocumentNo: InvoiceDetailsByDocumentNo;
} {
  const invoiceDetailsBySourceId: InvoiceDetailsBySourceId = {};
  const invoiceDetailsByDocumentNo: InvoiceDetailsByDocumentNo = {};
  for (const invoice of invoices) {
    const groups = groupInvoiceLinesByFabric(invoice);
    invoiceDetailsBySourceId[invoice.id] = groups;
    const docNo = String(invoice.invoiceNumber ?? '').trim();
    if (docNo) {
      invoiceDetailsByDocumentNo[docNo] = groups;
      const docNoUpper = docNo.toUpperCase();
      if (docNoUpper !== docNo) invoiceDetailsByDocumentNo[docNoUpper] = groups;
    }
  }
  return { invoiceDetailsBySourceId, invoiceDetailsByDocumentNo };
}

async function fetchAllSalesInvoiceListRows(params: {
  customerId: string;
  dateFrom: string;
  dateTo: string;
  documentStatus: string;
}): Promise<Record<string, unknown>[]> {
  const acc: Record<string, unknown>[] = [];
  let page = 1;
  for (;;) {
    const list = await listSalesInvoices({
      customerId: params.customerId,
      dateFrom: params.dateFrom,
      dateTo: params.dateTo,
      documentStatus: params.documentStatus,
      page,
      pageSize: SERVER_MAX_PAGE_SIZE,
    });
    acc.push(...list.rows);
    if (list.rows.length < SERVER_MAX_PAGE_SIZE || acc.length >= list.total) break;
    page += 1;
  }
  return acc;
}

export async function loadCustomerSaleInvoiceDetails(
  customerId: string,
  fromDate: string,
  toDate: string,
): Promise<CustomerSaleInvoiceDetailsResult> {
  console.log('[invoiceDetails] loading for customer', customerId, 'from', fromDate, 'to', toDate);
  const rows = await fetchAllSalesInvoiceListRows({
    customerId,
    dateFrom: fromDate,
    dateTo: toDate,
    documentStatus: 'CONFIRMED',
  });
  console.log('[invoiceDetails] listSalesInvoices returned', rows.length, 'rows');

  const detailResults = await Promise.allSettled(
    rows.map((row) => getSalesInvoice(String((row as Record<string, unknown>).id))),
  );

  const invoices: Invoice[] = [];
  for (let i = 0; i < detailResults.length; i++) {
    const result = detailResults[i];
    const rowId = String((rows[i] as Record<string, unknown>).id ?? '');
    if (result.status === 'fulfilled') {
      try {
        const inv = mapSalesInvoiceDetailToInvoice(result.value.data);
        console.log('[invoiceDetails] mapped invoice', inv.id, 'invoiceNo:', inv.invoiceNumber, 'items:', inv.items?.length ?? 0);
        invoices.push(inv);
      } catch (e) {
        console.warn('[invoiceDetails] Failed to map sales invoice detail', rowId, e);
      }
    } else {
      console.warn('[invoiceDetails] Failed to fetch sales invoice detail', rowId, result.reason);
    }
  }

  console.log('[invoiceDetails] total invoices loaded:', invoices.length, 'with items:', invoices.reduce((s, inv) => s + (inv.items?.length ?? 0), 0));
  const { invoiceDetailsBySourceId, invoiceDetailsByDocumentNo } = buildInvoiceDetailsMaps(invoices);
  return { invoices, invoiceDetailsBySourceId, invoiceDetailsByDocumentNo };
}

/** فواتير الشراء المعتمدة لمورد خلال فترة مع بنودها: مصدر واحد للشاشة والطباعة وExcel والمشاركة. */
export async function loadSupplierPurchaseInvoices(supplierId: string, fromDate: string, toDate: string): Promise<Invoice[]> {
  const rows: Record<string, unknown>[] = [];
  for (let page = 1; ; page += 1) {
    const list = await listPurchaseInvoices({ supplierId, dateFrom: fromDate, dateTo: toDate, documentStatus: 'CONFIRMED', page, pageSize: SERVER_MAX_PAGE_SIZE })
      .catch((e: unknown) => {
        // لا يرى فواتير الشراء: الكشف يكتمل بلا بنودها. أي خطأ آخر يظهر، فلا يخرج ملف ناقص بصمت.
        if (e instanceof ApiRequestError && e.statusCode === 403) return null;
        throw e;
      });
    if (!list) return [];
    rows.push(...list.rows as Record<string, unknown>[]);
    if (list.rows.length < SERVER_MAX_PAGE_SIZE || rows.length >= list.total) break;
  }
  const details = await Promise.all(rows.map((row) => getPurchaseInvoice(String(row.id))));
  return details.map((d) => mapPurchaseInvoiceDetailToInvoice(d.data));
}

/**
 * مجموع إجمالي بنود الفواتير لكل عملة أصلية على حدة — لا يُجمع الجنيه مع الدولار أبداً.
 * يُستعمل بتذييل جدول الكشف (ولا يتضمن سطوراً بلا بنود).
 */
export function sumFabricAmountsByCurrency(
  rows: Array<{ fabric: Pick<StatementFabricGroup, 'totalAmount' | 'moneyHidden'> | null; currency?: string }>,
  fallbackCurrency: string,
): Array<{ currency: string; total: number }> {
  const totals = new Map<string, number>();
  for (const r of rows) {
    if (!r.fabric || r.fabric.moneyHidden) continue;
    const cur = (r.currency || fallbackCurrency || 'USD').trim().toUpperCase();
    totals.set(cur, (totals.get(cur) ?? 0) + Number(r.fabric.totalAmount || 0));
  }
  return Array.from(totals.entries()).map(([currency, total]) => ({ currency, total: Math.round(total * 100) / 100 }));
}
