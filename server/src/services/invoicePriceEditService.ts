import type { Pool, PoolClient } from 'pg';
import { CUSTOMER_LEDGER, SUPPLIER_LEDGER } from './partyBalancesService.js';
import { insertPartyActivityLog } from './partyActivityLogService.js';
import { recordPartyAuditEvent } from './partyAuditLogService.js';
import { GL_KEYS, getGlAccountIdByKey } from './glCoaService.js';
import { lockInvoiceReservation } from './stockReservationInvoiceHooks.js';
import { syncCustomerAdvances, postSalesInvoiceToGl } from './glPostingService.js';
import { syncPurchaseLineRollCost } from './purchaseRollCostService.js';
import { todayYmd } from '../utils/businessDate.js';

type Db = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;
export type PriceEditKind = 'SALES' | 'PURCHASE';

const EPS = 1e-4;
const round2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;
const round4 = (n: number) => Math.round((Number(n) || 0) * 10000) / 10000;
const fail = (message: string, code: string): never => { throw Object.assign(new Error(message), { code }); };

const CFG = {
  SALES: {
    inv: 'sales_invoices', lines: 'sales_invoice_lines', price: 'unit_price', priceUsd: 'unit_price_usd', party: 'customer_id', partyTable: 'customers',
    partyType: 'CUSTOMER' as const, glSource: 'SALES_INVOICE', ledger: CUSTOMER_LEDGER, noun: 'فاتورة البيع', balanceSign: 1,
  },
  PURCHASE: {
    inv: 'purchase_invoices', lines: 'purchase_invoice_lines', price: 'unit_cost', priceUsd: 'unit_cost_usd', party: 'supplier_id', partyTable: 'suppliers',
    partyType: 'SUPPLIER' as const, glSource: 'PURCHASE_INVOICE', ledger: SUPPLIER_LEDGER, noun: 'فاتورة الشراء', balanceSign: 1,
  },
} as const;

export interface PriceEditLineInput { lineId: string; unitPrice: number }

export interface PriceEditPreview {
  kind: PriceEditKind;
  invoiceId: string;
  invoiceNo: string;
  status: string;
  currency: string;
  partyId: string;
  partyName: string;
  lines: Array<{
    lineId: string; lineNo: number; description: string; quantity: number; unit: string;
    oldPrice: number; newPrice: number; oldTotal: number; newTotal: number; changed: boolean;
  }>;
  totals: { oldSubtotal: number; newSubtotal: number; oldTotal: number; newTotal: number; diff: number; paid: number; oldRemaining: number; newRemaining: number };
  /** رصيد الطرف بعملة الفاتورة قبل/بعد (للعميل: مدين موجب؛ للمورد: دائن موجب = علينا له). */
  balance: { currency: string; before: number; after: number; side: 'العميل مدين' | 'مستحق للمورد' };
  willUpdateLedger: boolean;
}

/** يحسب أثر تغيير الأسعار (دون أي كتابة) ويتحقق من الشروط. الكمية وحركة المخزون لا تتغير أبداً. */
export async function previewInvoicePriceEdit(
  db: Db, companyId: string, kind: PriceEditKind, invoiceId: string, edits: PriceEditLineInput[], opts: { forUpdate?: boolean } = {},
): Promise<PriceEditPreview & { _raw: { rate: number; usdConverted: boolean; entryId: string | null; entryDate: string; oldTax: number; newTax: number; newDiscount: number } }> {
  const c = CFG[kind];
  const inv = (await db.query<Record<string, any>>(
    `SELECT * FROM ${c.inv} WHERE id=$1 AND company_id=$2 ${opts.forUpdate ? 'FOR UPDATE' : ''}`, [invoiceId, companyId])).rows[0];
  if (!inv) fail(`${c.noun} غير موجودة`, 'NOT_FOUND');
  if (inv.document_status === 'VOIDED') fail('لا يمكن تعديل أسعار فاتورة ملغاة', 'INVALID_STATE');
  const party = (await db.query<{ name: string }>(`SELECT name FROM ${c.partyTable} WHERE id=$1 AND company_id=$2`, [inv[c.party], companyId])).rows[0];
  const lines = (await db.query<Record<string, any>>(
    `SELECT id, line_no, description, quantity, unit, ${c.price} AS price, line_total FROM ${c.lines} WHERE invoice_id=$1 AND company_id=$2 ORDER BY line_no`, [invoiceId, companyId])).rows;
  const editMap = new Map<string, number>();
  for (const e of edits) {
    if (!lines.some((l) => l.id === e.lineId)) fail('بند لا يتبع هذه الفاتورة', 'VALIDATION');
    const p = Number(e.unitPrice);
    if (!Number.isFinite(p) || p < 0) fail('السعر يجب أن يكون رقماً غير سالب', 'VALIDATION');
    editMap.set(e.lineId, round4(p));
  }
  const outLines = lines.map((l) => {
    const oldPrice = Number(l.price);
    const newPrice = editMap.has(l.id) ? editMap.get(l.id)! : oldPrice;
    const qty = Number(l.quantity);
    const delta = round2(qty * newPrice) - round2(qty * oldPrice);
    const changed = Math.abs(newPrice - oldPrice) > 1e-6;
    return {
      lineId: String(l.id), lineNo: Number(l.line_no), description: String(l.description ?? ''), quantity: qty, unit: String(l.unit),
      oldPrice, newPrice, oldTotal: Number(l.line_total), newTotal: round2(Number(l.line_total) + (changed ? delta : 0)), changed,
    };
  });
  const sumDelta = round2(outLines.reduce((s, l) => s + (l.newTotal - l.oldTotal), 0));
  const oldSubtotal = Number(inv.subtotal);
  const newSubtotal = round2(oldSubtotal + sumDelta);
  const oldDiscount = Number(inv.discount_total ?? 0);
  const oldTax = Number(inv.tax_total ?? 0);
  const discountMode = String(inv.discount_mode || '').toUpperCase();
  const taxMode = String(inv.tax_mode || '').toUpperCase();
  const newDiscount = discountMode === 'PERCENT' && oldDiscount > 0 && oldSubtotal > 0
    ? Math.floor((newSubtotal * (oldDiscount / oldSubtotal)) * 100 + 0.5 + 1e-9) / 100
    : oldDiscount;
  const oldTaxableBase = Math.max(0, round2(oldSubtotal - oldDiscount));
  const newTaxableBase = Math.max(0, round2(newSubtotal - newDiscount));
  // QA11-02 / W2-05: إعادة احتساب الضريبة النسبية عند تغير الأساس الضريبي (مع إبقائها ثابتة فقط إذا كانت FIXED صريحة)
  const newTax = taxMode === 'FIXED'
    ? oldTax
    : (oldTax > 0 && oldTaxableBase > 0
      ? Math.floor((newTaxableBase * (oldTax / oldTaxableBase)) * 100 + 0.5 + 1e-9) / 100
      : oldTax);
  const oldTotal = Number(inv.total_amount);
  const newTotal = round2(Math.max(0, newSubtotal - newDiscount + newTax));
  const totalDiff = round2(newTotal - oldTotal);
  const paid = Number(inv.paid_amount);
  if (newTotal + EPS < paid) fail('إجمالي الفاتورة بعد التعديل أقل من المبلغ المسدَّد — عدّل السندات أولاً', 'VALIDATION');
  if (newTotal < 0) fail('إجمالي الفاتورة بعد التعديل سالب', 'VALIDATION');

  const currency = String(inv.currency_code || 'USD').toUpperCase();
  const confirmed = inv.document_status === 'CONFIRMED';
  // رصيد الطرف الحالي بعملة الفاتورة (من نفس مصدر كشف الحساب)
  const bal = (await db.query<{ d: string; c: string }>(
    `SELECT COALESCE(SUM(debit),0) AS d, COALESCE(SUM(credit),0) AS c FROM (${c.ledger}) l WHERE party_id=$2 AND currency_code=$3`,
    [companyId, inv[c.party], currency])).rows[0];
  const before = round2(kind === 'SALES' ? Number(bal.d) - Number(bal.c) : Number(bal.c) - Number(bal.d));
  const after = round2(before + (confirmed ? totalDiff : 0));
  const usdConverted = inv.usd_converted !== false;
  const rate = usdConverted && Number(inv.exchange_rate_to_usd) > 0 ? Number(inv.exchange_rate_to_usd) : 0;
  const entry = confirmed
    ? (await db.query<{ id: string }>(`SELECT id FROM journal_entries WHERE company_id=$1 AND source_type=$2 AND source_id=$3 ORDER BY created_at LIMIT 1`, [companyId, c.glSource, invoiceId])).rows[0]
    : undefined;
  const entryDate = inv.invoice_date instanceof Date ? inv.invoice_date.toISOString().slice(0, 10) : String(inv.invoice_date ?? '').slice(0, 10);
  return {
    kind, invoiceId, invoiceNo: String(inv.invoice_no), status: String(inv.document_status), currency,
    partyId: String(inv[c.party]), partyName: party?.name ?? '', lines: outLines,
    totals: {
      oldSubtotal, newSubtotal, oldTotal, newTotal, diff: totalDiff, paid,
      oldRemaining: Number(inv.remaining_amount), newRemaining: round2(newTotal - paid),
    },
    balance: { currency, before, after, side: kind === 'SALES' ? 'العميل مدين' : 'مستحق للمورد' },
    willUpdateLedger: confirmed,
    _raw: { rate, usdConverted, entryId: entry?.id ?? null, entryDate, oldTax, newTax, newDiscount },
  };
}

/**
 * يطبّق تعديل الأسعار: يعيد حساب إجمالي البنود والفاتورة (مع إعادة احتساب الضريبة النسبية) والمكافئ بالدولار،
 * ويحدّث قيد الذمم/الإيراد (أو المخزون/الذمة بالشراء) الأصلي نفسه دون المساس بقيود التكلفة، وبلا أي تغيير بالكمية أو الحركات.
 * السعر قبل/بعد يُحفظ ببند الفاتورة وبسجل نشاط الطرف.
 */
export async function applyInvoicePriceEdit(
  client: PoolClient, companyId: string, userId: string | null, kind: PriceEditKind, invoiceId: string, edits: PriceEditLineInput[], note?: string,
): Promise<PriceEditPreview> {
  const c = CFG[kind];
  if (kind === 'SALES') {
    const st = (await client.query<{ document_status: string }>('SELECT document_status FROM sales_invoices WHERE id=$1 AND company_id=$2', [invoiceId, companyId])).rows[0]?.document_status;
    if (st === 'DRAFT') await lockInvoiceReservation(client, companyId, invoiceId, { forPricing: true });
  }
  const pv = await previewInvoicePriceEdit(client, companyId, kind, invoiceId, edits, { forUpdate: true });
  const changed = pv.lines.filter((l) => l.changed);
  if (!changed.length) fail('لا تغيير بالأسعار', 'VALIDATION');
  const { rate, usdConverted, entryId, newTax, newDiscount } = pv._raw;
  const usd = (n: number) => (rate > 0 ? round2(n / rate) : 0);
  const usd4 = (n: number) => (rate > 0 ? round4(n / rate) : 0);
  const at = new Date().toISOString();

  // المسودة لا تكتب تكلفة على التوب؛ يكتبها الاعتماد
  const followsRollCost = kind === 'PURCHASE' && pv.status === 'CONFIRMED';
  for (const l of changed) {
    const hist = { at, by: userId, from: l.oldPrice, to: l.newPrice, totalFrom: l.oldTotal, totalTo: l.newTotal, ...(followsRollCost ? { rollCost: true } : {}), ...(note ? { note } : {}) };
    await client.query(
      `UPDATE ${c.lines} SET ${c.price}=$3, ${c.priceUsd}=$4, line_total=$5, line_total_usd=$6,
         metadata = jsonb_set(COALESCE(metadata,'{}'::jsonb), '{priceEdits}', COALESCE(metadata->'priceEdits','[]'::jsonb) || $7::jsonb, true)
       WHERE id=$1 AND company_id=$2`,
      [l.lineId, companyId, l.newPrice, usd4(l.newPrice), l.newTotal, usd(l.newTotal), JSON.stringify([hist])]);
    if (followsRollCost) {
      // تكلفة الثوب المرتبط بالبند تتبع سعر الشراء الجديد (قيمة فقط؛ الكمية والحركات كما هي)
      await syncPurchaseLineRollCost(client, companyId, l.lineId, pv.currency, { editedFrom: { price: l.oldPrice, unit: l.unit } });
    }
  }

  const t = pv.totals;
  const remaining = Math.max(0, t.newRemaining);
  const paymentStatus = remaining <= EPS ? 'paid' : t.paid > EPS ? 'partial' : 'unpaid';
  await client.query(
    `UPDATE ${c.inv} SET subtotal=$3, subtotal_usd=$4, discount_total=$13, discount_total_usd=$14, tax_total=$5, tax_total_usd=$6, total_amount=$7, total_amount_usd=$8,
       remaining_amount=$9, remaining_amount_usd=$10, payment_status=$11, updated_by_user_id=$12, updated_at=now()
     WHERE id=$1 AND company_id=$2`,
    [invoiceId, companyId, t.newSubtotal, usd(t.newSubtotal), newTax, usd(newTax), t.newTotal, usd(t.newTotal), remaining, usd(remaining), paymentStatus, userId, newDiscount, usd(newDiscount)]);

  if (pv.willUpdateLedger) {
    const ledgerTotal = usdConverted ? usd(t.newTotal) : t.newTotal;
    const postDate = pv._raw.entryDate || todayYmd();
    if (entryId) {
      if (kind === 'SALES') {
        const ar = await getGlAccountIdByKey(client, companyId, GL_KEYS.AR);
        const rev = await getGlAccountIdByKey(client, companyId, GL_KEYS.SALES_REVENUE);
        const ccyRow = await client.query<{ ccy: string }>(
          `SELECT COALESCE(NULLIF(UPPER(TRIM(currency_code)),''),'USD') AS ccy
             FROM journal_lines
            WHERE entry_id=$1 AND company_id=$2 AND ((party_type='CUSTOMER' AND gl_account_id=$3) OR gl_account_id=$4)
            LIMIT 1`,
          [entryId, companyId, ar, rev],
        );
        const glCcy = ccyRow.rows[0]?.ccy ?? (usdConverted ? 'USD' : pv.currency);
        await client.query(
          `UPDATE journal_lines SET
             debit = CASE WHEN gl_account_id=$3 AND party_type='CUSTOMER' THEN $2 ELSE debit END,
             credit = CASE WHEN gl_account_id=$4 THEN $2 ELSE credit END
           WHERE entry_id=$1 AND company_id=$5 AND ((gl_account_id=$3 AND party_type='CUSTOMER') OR gl_account_id=$4)`,
          [entryId, ledgerTotal, ar, rev, companyId]);
        await syncCustomerAdvances(client, companyId, [{ partyId: pv.partyId, currency: glCcy }], {
          entryDate: postDate,
          userId,
        });
      } else {
        const inventory = await getGlAccountIdByKey(client, companyId, GL_KEYS.INVENTORY);
        await client.query(
          `UPDATE journal_lines SET
             debit = CASE WHEN gl_account_id=$3 AND debit>0 THEN $2 ELSE debit END,
             credit = CASE WHEN party_type='SUPPLIER' AND credit>0 THEN $2 ELSE credit END
           WHERE entry_id=$1 AND company_id=$4 AND ((gl_account_id=$3 AND debit>0) OR (party_type='SUPPLIER' AND credit>0))`,
          [entryId, ledgerTotal, inventory, companyId]);
      }
    } else if (kind === 'SALES' && ledgerTotal > 0) {
      await postSalesInvoiceToGl(client, {
        companyId,
        salesInvoiceId: invoiceId,
        invoiceNo: pv.invoiceNo,
        invoiceDate: postDate,
        customerId: pv.partyId,
        totalAmountUsd: ledgerTotal,
        currencyCode: pv.currency,
        ledgerCurrency: usdConverted ? undefined : pv.currency,
        userId,
        linesForCogs: [],
      });
    }
  }

  const desc = `تعديل أسعار ${c.noun} ${pv.invoiceNo}: ${changed.length} بند — الإجمالي من ${t.oldTotal} إلى ${t.newTotal} ${pv.currency}`
    + ` (${changed.map((l) => `${l.description || `#${l.lineNo}`}: ${l.oldPrice}→${l.newPrice}`).join('، ').slice(0, 400)})`;
  const partyLogId = await insertPartyActivityLog(client, {
    companyId, partyType: c.partyType, partyId: pv.partyId, partyName: pv.partyName, activityType: 'PRICE_EDIT',
    description: desc,
    userId, referenceType: c.glSource, referenceId: invoiceId, referenceNo: pv.invoiceNo, amount: t.diff, currencyCode: pv.currency,
  });
  await recordPartyAuditEvent(client, {
    companyId,
    userId,
    partyType: c.partyType,
    partyId: pv.partyId,
    partyName: pv.partyName,
    action: 'PRICE_EDIT',
    categoryGroup: 'FINANCIAL',
    entityType: kind === 'SALES' ? 'sales_invoice' : 'purchase_invoice',
    entityId: invoiceId,
    referenceType: kind === 'SALES' ? 'SALE_INVOICE' : 'PURCHASE_INVOICE',
    referenceId: invoiceId,
    referenceNo: pv.invoiceNo,
    status: 'CONFIRMED',
    amount: t.newTotal,
    currencyCode: pv.currency,
    financialDelta: c.partyType === 'CUSTOMER' ? t.diff : -t.diff,
    reason: note?.trim() || null,
    description: desc,
    before: { totalAmount: t.oldTotal, currencyCode: pv.currency },
    after: {
      totalAmount: t.newTotal,
      currencyCode: pv.currency,
      editedLines: changed.slice(0, 20).map((l) => ({ lineNo: l.lineNo, oldPrice: l.oldPrice, newPrice: l.newPrice })),
    },
    partyLogId,
  });
  const { _raw, ...out } = pv;
  void _raw;
  return out;
}
