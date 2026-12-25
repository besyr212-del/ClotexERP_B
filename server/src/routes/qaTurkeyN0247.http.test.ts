import assert from 'node:assert/strict';
import test from 'node:test';
import { summarizeFromAggRows } from '../services/partyAuditSqlBuilder.js';
import { flattenAccountStatementDisplayRows } from '../../../src/lib/customerStatementInvoiceDetails.js';
import { buildFabricRowsFromSaleInvoices } from '../../../src/lib/customerStatementFilters.js';
import { mapPurchaseInvoiceDetailToInvoice } from '../../../src/lib/invoiceDbMappers.js';
import { buildVoucherNarrativeParagraph } from '../../../src/lib/printing/voucherNarrative.js';

test('N-0247: 01/05/06/07/08 core logic regressions', () => {
  // 05: flattenAccountStatementDisplayRows preserves exact server execution-time order
  const serverRows = [
    { date: '2026-12-25', type: 'SALES_INVOICE', typeLabel: 'فاتورة بيع', documentNo: 'FB0000008', description: 'بيع', debit: 400, credit: 0, balance: 900, sourceType: 'SALES_INVOICE', sourceId: 's1', currency: 'USD' },
    { date: '2026-12-25', type: 'RECEIPT_VOUCHER', typeLabel: 'سند قبض', documentNo: 'SQ000020', description: 'نقدي', debit: 0, credit: 100, balance: 800, sourceType: 'VOUCHER', sourceId: 'v1', currency: 'USD' },
    { date: '2026-12-25', type: 'RECEIPT_VOUCHER', typeLabel: 'سند قبض', documentNo: 'SQ000021', description: 'شيك A', debit: 0, credit: 200, balance: 600, sourceType: 'VOUCHER', sourceId: 'v2', currency: 'USD' },
    { date: '2026-12-25', type: 'RECEIPT_VOUCHER', typeLabel: 'سند قبض', documentNo: 'SQ000022', description: 'شيك B', debit: 0, credit: 50, balance: 550, sourceType: 'VOUCHER', sourceId: 'v3', currency: 'USD' },
    { date: '2026-12-25', type: 'CHECK_RETURN', typeLabel: 'شيك مرتجع', documentNo: 'DOT-TEST-CHECK-244B', description: 'مرتجع', debit: 50, credit: 0, balance: 600, sourceType: 'CHECK', sourceId: 'c2', currency: 'USD' },
  ];
  const flat = flattenAccountStatementDisplayRows({
    rows: serverRows as never,
    openingBalance: 500,
    saleInvoices: [],
    invoiceDetailsBySourceId: new Map(),
    invoiceDetailsByDocumentNo: new Map(),
  });
  assert.deepEqual(
    flat.map((r) => [r.documentNo, r.balance]),
    [
      ['FB0000008', 900],
      ['SQ000020', 800],
      ['SQ000021', 600],
      ['SQ000022', 550],
      ['DOT-TEST-CHECK-244B', 600],
    ],
  );

  // 06: summarizeFromAggRows excludes DRAFT creation so SD000037 (50 USD) is not doubled to 100 USD
  const summary = summarizeFromAggRows(
    [
      {
        activity_type: 'VOUCHER_CREATED',
        category_group: 'FINANCIAL',
        status: 'DRAFT',
        currency_code: 'USD',
        actor_user_id: null,
        actor_name: null,
        cnt: '1',
        amt_sum: '50',
        amt_cnt: '1',
      },
      {
        activity_type: 'VOUCHER_CONFIRMED',
        category_group: 'FINANCIAL',
        status: 'CONFIRMED',
        currency_code: 'USD',
        actor_user_id: null,
        actor_name: null,
        cnt: '1',
        amt_sum: '50',
        amt_cnt: '1',
      },
    ] as never,
    true,
  );
  assert.equal(summary.currencyTotals.length, 1);
  assert.equal(summary.currencyTotals[0].currencyCode, 'USD');
  assert.equal(summary.currencyTotals[0].totalAmount, 50);
  assert.equal(summary.currencyTotals[0].count, 1);

  // 07a: missing rollsCount defaults to 1 roll (NOT quantity / 25 = 4)
  const fabricRows = buildFabricRowsFromSaleInvoices(
    [
      {
        id: 'inv-1',
        date: '2026-12-25',
        type: 'sale',
        partyId: 'cust-1',
        totalAmount: 400,
        paidAmount: 0,
        remainingAmount: 400,
        items: [{ fabricId: 'r1', quantity: 100, unitType: 'meter', unitPrice: 4, total: 400, fabricName: 'BETA' }],
      } as never,
    ],
    'cust-1',
    '2026-12-01',
    '2026-12-31',
  );
  assert.equal(fabricRows[0].rollsCount, 1);

  // 07b: mapPurchaseInvoiceDetailToInvoice reads unit_cost when unit_price is absent (supplier purchase invoice)
  const mappedPi = mapPurchaseInvoiceDetailToInvoice({
    header: { id: 'pi-1', supplier_id: 's1', invoice_date: '2026-12-25', invoice_no: 'FS0000007', currency_code: 'USD', total_amount: '720', paid_amount: '0', remaining_amount: '720' },
    lines: [{ id: 'l1', quantity: '300', unit: 'meter', unit_cost: '2.40', line_total: '720', description: 'QA-TEST COTTON POPLIN' }],
  });
  assert.equal(mappedPi.items[0].unitPrice, 2.4);

  // 08a: cheque receipt narrative does NOT say نقداً
  const narrative = buildVoucherNarrativeParagraph({
    voucherType: 'RECEIPT',
    partyName: 'DOT-TEST N244 CUSTOMER',
    amount: 200,
    currencyCode: 'USD',
    paymentMethod: 'CHECK',
    referenceDocumentNo: 'FB0000008',
  });
  assert.ok(!narrative.includes('نقداً'), `must not say نقداً: ${narrative}`);
  assert.match(narrative, /بشيك|çek ile/);
});
