import type { PoolClient } from 'pg';
import { createSalesInvoice } from './salesInvoiceService.js';
import { postManualJournal } from './glPostingService.js';
import { assertImportCurrencyMatchesBranch } from './nativeLedgerPolicy.js';
import { postCustomerOpeningBalance } from './customerOpeningBalanceService.js';
import { getExchangeRateToUsdTx } from './exchangeRateService.js';
import { ensureCompanyOpeningBalanceGlAccount, getGlAccountIdByKey, GL_KEYS } from './glCoaService.js';
import { todayYmd } from '../utils/businessDate.js';
import { recordPartyAuditEvent } from './partyAuditLogService.js';

type ServiceErrorCode = 'VALIDATION' | 'NOT_FOUND' | 'DUPLICATE';

function fail(message: string, code: ServiceErrorCode): never {
  throw Object.assign(new Error(message), { code });
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export type LegacyImportRowInput = {
  rowIndex: number;
  headerRowIndex: number;
  documentType?: string | null;
  documentNo?: string | null;
  documentDate?: string | null;
  documentRef?: string | null;
  description?: string | null;
  unitPrice?: number | null;
  quantity?: number | null;
  bonus?: number | null;
  pieceCount?: number | null;
  lineTotal?: number | null;
  unit?: string | null;
  warehouseName?: string | null;
  rollLotNo?: string | null;
  itemCode?: string | null;
  netAmount?: number | null;
  priceWithTax?: number | null;
  debit?: number | null;
  credit?: number | null;
  netDebit?: number | null;
  netCredit?: number | null;
  currencyCode?: string | null;
  raw?: unknown;
};

export type ImportLegacyStatementInput = {
  companyId: string;
  userId: string | null;
  customerId: string;
  fileName: string;
  currencyCode: string;
  /** اختياري: بلا قيمة يُستخدم السعر المخزَّن للفرع، وإلا 1 (المكافئ بالدولار غير دقيق) مع تنبيه بالنتيجة. */
  exchangeRateToUsd?: number;
  rows: LegacyImportRowInput[];
  openingBalanceDebit?: number;
  openingBalanceCredit?: number;
  /** استكمال الناقص: يُستورد من الملف ما لم يُستورد بعد فقط (فواتير/قيود/رصيد افتتاحي)، دون تكرار ما هو موجود. */
  completeMissing?: boolean;
};

export type ImportLegacyStatementResult = {
  /** عدد مستندات الملف الموجودة مسبقاً وتُجوزت عند «استكمال الناقص». */
  alreadyPresent?: number;
  invoicesCreated: number;
  journalEntriesCreated: number;
  openingBalancePosted: boolean;
  /** مصدر سعر الصرف المستخدم للمكافئ بالدولار فقط. */
  rateSource?: 'PROVIDED' | 'STORED' | 'UNKNOWN';
  skipped: string[];
  /** مستندات فواتير الكشف التي تعذّر تسجيلها كفاتورة وسُجّلت كقيد بقيمتها (مثل اختلاف إجمالي الرأس عن مجموع البنود). */
  recordedAsEntries?: Array<{ documentNo: string; row: number; amount: number; reason: string }>;
  /** سجل دفعة الاستيراد (customer_legacy_statement_batches). */
  batchId?: string;
};

function normalizeUnit(raw: string | null | undefined): 'meter' | 'yard' | 'kg' {
  const u = (raw || '').trim();
  if (/كج|كغ|kg/i.test(u)) return 'kg';
  if (/ياردة|yard/i.test(u)) return 'yard';
  return 'meter';
}

type HeaderGroup = {
  header: LegacyImportRowInput;
  details: LegacyImportRowInput[];
};

function groupRowsByHeader(rows: LegacyImportRowInput[]): HeaderGroup[] {
  const byHeader = new Map<number, HeaderGroup>();
  const order: number[] = [];
  for (const row of rows) {
    const key = row.headerRowIndex;
    if (!byHeader.has(key)) {
      const headerRow = rows.find((r) => r.rowIndex === key) ?? row;
      byHeader.set(key, { header: headerRow, details: [] });
      order.push(key);
    }
    if (row.rowIndex !== key) byHeader.get(key)!.details.push(row);
  }
  return order.map((key) => byHeader.get(key)!);
}

async function assertCustomerBelongsToCompany(client: PoolClient, companyId: string, customerId: string): Promise<string> {
  const row = await client.query(`SELECT id, name FROM customers WHERE id = $1 AND company_id = $2`, [customerId, companyId]);
  if (!row.rows.length) fail('العميل غير موجود', 'NOT_FOUND');
  return row.rows[0].name;
}

async function alreadyImported(client: PoolClient, companyId: string, legacyImportKey: string): Promise<boolean> {
  const row = await client.query(
    `SELECT 1 FROM sales_invoice_lines WHERE company_id = $1 AND metadata->>'legacyImportKey' = $2 LIMIT 1`,
    [companyId, legacyImportKey],
  );
  return row.rows.length > 0;
}

/** يستورد كشف حساب تفصيلي (قديم) كسجلات محاسبية حقيقية: فاتورة بيع حقيقية بكل
 * بنودها لكل "فاتورة بيع"، وقيد محاسبي متوازن لكل مستند آخر (مرتجع بيع/شراء/
 * مرتجع شراء/قيد مالي)، ورصيد افتتاحي حقيقي من صف "رصيد لتاريخه" — كل هذا يظهر
 * فوراً بكشف الحساب العادي (لا أرشيف منفصل). بنود الشراء/مرتجع الشراء بالكشف تُحمَّل على حساب العميل نفسه
 * (بمدين/دائن الملف) كقيود، لا كفاتورة شراء حقيقية (تفادياً لإنشاء أثواب/دفعات مخزون وهمية). */
export async function importLegacyStatementAsRealRecords(
  client: PoolClient,
  input: ImportLegacyStatementInput,
): Promise<ImportLegacyStatementResult> {
  if (!input.fileName.trim()) fail('اسم الملف مطلوب', 'VALIDATION');
  if (!input.rows.length) fail('لا توجد صفوف للاستيراد', 'VALIDATION');
  const customerName = await assertCustomerBelongsToCompany(client, input.companyId, input.customerId);
  const currencyCode = input.currencyCode.trim().toUpperCase();
  await assertImportCurrencyMatchesBranch(client, input.companyId, currencyCode);
  // عملة الملف: إن حملت الصفوف عملة صريحة تخالف المختارة يُرفض الاستيراد كله (منع تسجيل كشف بعملة خاطئة)
  const fileCurrencies = new Set(input.rows.map((r) => (r.currencyCode ?? '').toString().trim().toUpperCase()).filter(Boolean));
  const conflicting = [...fileCurrencies].filter((c) => c !== currencyCode);
  if (conflicting.length) {
    fail(`عملة الملف (${[...fileCurrencies].join('، ')}) تخالف العملة المختارة (${currencyCode}) — صحّح العملة المختارة ثم أعد الاستيراد`, 'VALIDATION');
  }
  const recordedAsEntries: NonNullable<ImportLegacyStatementResult['recordedAsEntries']> = [];
  // سعر الصرف اختياري: المُدخَل ← المخزَّن للفرع ← 1. الكشف والقيود تبقى بالعملة الأصلية دائماً.
  let rateSource: 'PROVIDED' | 'STORED' | 'UNKNOWN' = 'PROVIDED';
  let rate = Number(input.exchangeRateToUsd) > 0 ? Number(input.exchangeRateToUsd) : 0;
  if (currencyCode === 'USD') { rate = 1; rateSource = 'PROVIDED'; }
  else if (!(rate > 0)) {
    const stored = await getExchangeRateToUsdTx(client, input.companyId, currencyCode);
    if (stored && stored > 0) { rate = stored; rateSource = 'STORED'; } else { rate = 1; rateSource = 'UNKNOWN'; }
  }

  const legacyImportKey = `${input.customerId}:${input.fileName.trim()}`;
  const wasImported = await alreadyImported(client, input.companyId, legacyImportKey);
  if (wasImported && !input.completeMissing) {
    fail('هذا الملف مستورد مسبقاً لهذا العميل — فعّل «استكمال الناقص» لاستيراد ما لم يُستورد منه فقط', 'DUPLICATE');
  }
  // استكمال الناقص: مستندات الملف الموجودة فعلاً (بالرقم الأصلي) لا تُكرَّر
  const presentInvoiceNos = new Set<string>();
  const presentJournals = new Set<string>();
  let openingAlreadyPosted = false;
  let alreadyPresent = 0;
  if (input.completeMissing) {
    const inv = await client.query<{ notes: string }>(
      `SELECT notes FROM sales_invoices WHERE company_id=$1 AND customer_id=$2 AND notes LIKE 'مستورد من كشف حساب قديم — رقم المستند الأصلي: %'`,
      [input.companyId, input.customerId]);
    for (const r of inv.rows) presentInvoiceNos.add(String(r.notes).split('رقم المستند الأصلي: ')[1]?.trim() ?? '');
    const je = await client.query<{ description: string }>(
      `SELECT description FROM journal_entries WHERE company_id=$1 AND description LIKE $2`,
      [input.companyId, `% — مستورد من ${input.fileName}`]);
    for (const r of je.rows) presentJournals.add(r.description);
    const op = await client.query(
      `SELECT 1 FROM journal_entries WHERE company_id=$1 AND source_type='OPENING' AND description=$2 LIMIT 1`,
      [input.companyId, `رصيد افتتاحي من استيراد كشف حساب: ${input.fileName}`]);
    openingAlreadyPosted = op.rows.length > 0;
  }

  const groups = groupRowsByHeader(input.rows);
  const skipped: string[] = [];
  let invoicesCreated = 0;
  let journalEntriesCreated = 0;

  await ensureCompanyOpeningBalanceGlAccount(client, input.companyId);
  const arId = await getGlAccountIdByKey(client, input.companyId, GL_KEYS.AR);
  const clearingId = await getGlAccountIdByKey(client, input.companyId, GL_KEYS.OPENING_BALANCE_EQUITY);

  for (const group of groups) {
    const docType = group.header.documentType?.trim() || '';
    const isOpeningRow = !group.header.documentType && group.header.description === 'رصيد لتاريخه';
    if (isOpeningRow) continue; // يُعالَج بعد الحلقة عبر openingBalanceDebit/Credit

    const headerDebit = Number(group.header.debit ?? 0);
    const headerCredit = Number(group.header.credit ?? 0);
    const docNo = group.header.documentNo || `row-${group.header.rowIndex}`;
    const docDate = group.header.documentDate || todayYmd();

    if (docType === 'فاتورة بيع' && presentInvoiceNos.has(String(docNo))) { alreadyPresent++; continue; }
    if (docType === 'فاتورة بيع') {
      const lines = group.details
        .filter((d) => (d.quantity ?? 0) > 0 || (d.lineTotal ?? 0) > 0)
        .map((d) => {
          let quantity = Number(d.quantity ?? 0);
          let unitPrice = Number(d.unitPrice ?? 0);
          const lineTotal = Number(d.lineTotal ?? quantity * unitPrice);
          if (quantity > 0 && unitPrice <= 0 && lineTotal > 0) unitPrice = round2(lineTotal / quantity);
          if (quantity <= 0 && lineTotal > 0) quantity = 1;
          // تقريب كمية×سعر (مثل 42.5×0.01=0.425 مقابل 0.42 بالملف): نضبط السعر ليطابق إجمالي البند فلا تُرفض الفاتورة
          if (quantity > 0 && Math.abs(round2(quantity * unitPrice) - round2(lineTotal)) > 0.004) {
            const adj = Math.round((lineTotal / quantity) * 10000) / 10000;
            if (Math.abs(round2(quantity * adj) - round2(lineTotal)) <= 0.004) unitPrice = adj;
          }
          return {
            fabricRollId: null,
            description: d.description || 'بند مستورد من كشف حساب',
            quantity,
            unit: normalizeUnit(d.unit),
            // قماش بالكيلو (مثل الفرو): يُعامَل كبند قماش لا خيط، فلا يُشترط ربطه بدفعة خيط عند تأكيد الفاتورة المستوردة
            commodityType: normalizeUnit(d.unit) === 'kg' ? ('FABRIC' as const) : ('YARN' as const),
            unitPrice,
            lineDiscount: 0,
            lineTax: 0,
            lineTotal: round2(lineTotal),
            metadata: {
              statementImport: true,
              legacyImport: true,
              legacyImportKey,
              itemCode: d.itemCode || null,
              rollLotNo: d.rollLotNo || null,
              warehouseName: d.warehouseName || null,
            },
          };
        });
      let asJournal = false;
      if (!lines.length) {
        if (headerDebit > 0 || headerCredit > 0) {
          asJournal = true; // مثل «خصم ممنوح»: لا بنود، لكن لها أثر على الرصيد فيُسجَّل كقيد بقيمته
          skipped.push(`فاتورة بيع ${docNo} (صف ${group.header.rowIndex}): بلا بنود — سُجِّلت كقيد بقيمتها`);
          recordedAsEntries.push({ documentNo: docNo, row: group.header.rowIndex, amount: round2(headerDebit || headerCredit), reason: 'بلا بنود' });
        } else {
          skipped.push(`فاتورة بيع ${docNo} (صف ${group.header.rowIndex}): بلا بنود وبلا قيمة`);
          continue;
        }
      }
      if (!asJournal) {
      const subtotal = round2(lines.reduce((s, l) => s + l.lineTotal, 0));
      const totalAmount = headerDebit > 0 ? round2(headerDebit) : subtotal;
      await client.query('SAVEPOINT legacy_inv');
      try {
        await createSalesInvoice(client, input.companyId, input.userId, {
          invoiceNo: 'AUTO',
          invoiceDate: docDate,
          customerId: input.customerId,
          warehouseId: null,
          warehouseLabel: `استيراد كشف حساب قديم: ${input.fileName}`,
          currencyCode,
          exchangeRateToUsd: currencyCode === 'USD' ? rate : 1,
          // الفاتورة تُسجَّل بعملتها الأصلية دائماً؛ المكافئ بالدولار للعرض فقط (لا قيد بالدولار)
          convertToUsd: currencyCode === 'USD',
          notes: `مستورد من كشف حساب قديم — رقم المستند الأصلي: ${docNo}`,
          subtotal,
          discountTotal: 0,
          taxTotal: 0,
          totalAmount,
          paidAmount: 0,
          remainingAmount: totalAmount,
          paymentStatus: 'unpaid',
          confirm: true,
          lines,
        });
        await client.query('RELEASE SAVEPOINT legacy_inv');
        invoicesCreated++;
      } catch (err) {
        // تعذّر تأكيد الفاتورة ببنودها: نتراجع عنها وحدها ونُسجّل قيمتها كقيد حتى لا يضيع أثرها على الرصيد
        await client.query('ROLLBACK TO SAVEPOINT legacy_inv');
        asJournal = true;
        const why = err instanceof Error ? err.message : 'خطأ غير معروف';
        skipped.push(`فاتورة بيع ${docNo} (صف ${group.header.rowIndex}): ${why} — سُجِّلت كقيد بقيمتها`);
        recordedAsEntries.push({ documentNo: docNo, row: group.header.rowIndex, amount: round2(headerDebit || headerCredit), reason: why });
      }
      }
      if (!asJournal) continue;
    }

    // كل الأنواع الأخرى (مرتجع بيع/شراء/مرتجع شراء/قيد مالي) → قيد محاسبي متوازن
    // كل أنواع المستندات (ومنها «فاتورة شراء/مرتجع شراء» بالكشف) تُحمَّل على حساب العميل نفسه بمدين/دائن الملف،
    // فيطابق رصيد العميل رصيد الملف مباشرة (لا مورد تقني منفصل).
    const partyAccountId = arId;
    const partyType = 'CUSTOMER';
    const partyId = input.customerId;

    // القيد بالعملة الأصلية (لا تحويل للدولار): فلا تظهر عملة ثانية بكشف الحساب لملف بعملة واحدة
    const usdDebit = round2(headerDebit);
    const usdCredit = round2(headerCredit);
    if (usdDebit <= 0 && usdCredit <= 0) {
      skipped.push(`${docType || 'قيد'} ${docNo} (صف ${group.header.rowIndex}): بلا قيمة`);
      continue;
    }

    const description = `${docType || 'قيد مستورد'} ${docNo} — مستورد من ${input.fileName}`;
    if (presentJournals.has(description)) { alreadyPresent++; continue; }

    await client.query('SAVEPOINT legacy_je');
    try {
      await postManualJournal(client, {
        companyId: input.companyId,
        entryDate: docDate,
        description,
        userId: input.userId,
        lines: [
          { glAccountId: partyAccountId, partyType, partyId, debit: usdDebit, credit: usdCredit, description, currencyCode },
          { glAccountId: clearingId, debit: usdCredit, credit: usdDebit, description, currencyCode },
        ],
      });
      await client.query('RELEASE SAVEPOINT legacy_je');
      journalEntriesCreated++;
    } catch (err) {
      await client.query('ROLLBACK TO SAVEPOINT legacy_je');
      skipped.push(`${docType || 'قيد'} ${docNo} (صف ${group.header.rowIndex}): ${err instanceof Error ? err.message : 'خطأ غير معروف'}`);
    }
  }

  let openingBalancePosted = false;
  const openingDebit = round2(input.openingBalanceDebit ?? 0);
  const openingCredit = round2(input.openingBalanceCredit ?? 0);
  if ((openingDebit > 0 || openingCredit > 0) && !openingAlreadyPosted) {
    const direction: 'DEBIT' | 'CREDIT' = openingDebit >= openingCredit ? 'DEBIT' : 'CREDIT';
    const amount = direction === 'DEBIT' ? openingDebit : openingCredit;
    try {
      await postCustomerOpeningBalance(client, {
        companyId: input.companyId,
        userId: input.userId,
        customerId: input.customerId,
        amount,
        direction,
        asOfDate: todayYmd(),
        description: `رصيد افتتاحي من استيراد كشف حساب: ${input.fileName}`,
        currencyCode,
      });
      openingBalancePosted = true;
    } catch (err) {
      skipped.push(`الرصيد الافتتاحي: ${err instanceof Error ? err.message : 'خطأ غير معروف'}`);
    }
  }

  // سجل دفعة الاستيراد: الملف والعملة والإجماليات والمستندات المسجّلة كقيد بدل فاتورة
  const totals = input.rows.reduce((a, r) => (r.rowIndex === r.headerRowIndex ? { d: a.d + Number(r.debit ?? 0), c: a.c + Number(r.credit ?? 0) } : a), { d: 0, c: 0 });
  const batch = await client.query<{ id: string }>(
    `INSERT INTO customer_legacy_statement_batches
       (company_id, customer_id, file_name, row_count, opening_balance_debit, opening_balance_credit, total_debit, total_credit, imported_by_user_id, currency_code, summary)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb) RETURNING id`,
    [input.companyId, input.customerId, input.fileName.trim(), input.rows.length, openingDebit, openingCredit, round2(totals.d), round2(totals.c), input.userId, currencyCode,
      JSON.stringify({ invoicesCreated, journalEntriesCreated, openingBalancePosted, recordedAsEntries, skipped })]);

  await recordPartyAuditEvent(client, {
    companyId: input.companyId, userId: input.userId, partyType: 'CUSTOMER', partyId: input.customerId, partyName: customerName,
    action: 'LEGACY_STATEMENT_IMPORT', categoryGroup: 'FINANCIAL', entityType: 'customer_legacy_statement_batch', entityId: batch.rows[0].id,
    referenceType: 'LEGACY_STATEMENT_IMPORT', referenceId: batch.rows[0].id, referenceNo: input.fileName.trim(),
    status: 'CONFIRMED', amount: Math.max(round2(totals.d), round2(totals.c), openingDebit, openingCredit), currencyCode,
    description: `استيراد كشف حساب قديم: ${input.fileName.trim()} (${invoicesCreated} فواتير، ${journalEntriesCreated} قيود)`,
    after: { fileName: input.fileName.trim(), invoicesCreated, journalEntriesCreated, openingBalancePosted, totalDebit: round2(totals.d), totalCredit: round2(totals.c), currencyCode },
    eventKey: `LGC_IMP:${batch.rows[0].id}`,
  });

  return { invoicesCreated, journalEntriesCreated, openingBalancePosted, skipped, rateSource, recordedAsEntries, batchId: batch.rows[0].id, ...(input.completeMissing ? { alreadyPresent } : {}) };
}
