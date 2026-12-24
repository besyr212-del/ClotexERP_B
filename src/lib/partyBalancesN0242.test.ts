import assert from 'node:assert/strict';
import { SUPPLIER_SCOPE_OPTIONS, summaryCards } from './partyBalancesReportModel';
import type { PartyBalancesSummary } from './api/partyBalancesApi';
import { formatAuditDiffValue, translateAuditDiffKey } from '../components/parties/PartyAuditDetailModal';

const s: PartyBalancesSummary = {
  currency: 'EGP',
  parties: 5,
  debtors: 1000,
  creditors: 250,
  net: 750,
  pendingCheques: 300,
  endorsedCheques: 100,
  overdueCheques: 50,
  returnedCheques: 40,
  potentialNet: 1050,
  exposure: 1050,
};

// Customers: debtors = debit (red), creditors = credit (green), net = purple/net
const custCards = summaryCards('customers', s);
const custByKey = new Map(custCards.map((c) => [c.key, c]));
assert.equal(custByKey.get('debtors')?.tone, 'debit');
assert.equal(custByKey.get('creditors')?.tone, 'credit');
assert.equal(custByKey.get('net')?.tone, 'net');
assert.equal(custByKey.get('potential')?.tone, 'net');

// Suppliers: s.debtors = المستحق للموردين (دائن -> credit green); s.creditors = المدفوع زيادة (مدين -> debit red)
const supCards = summaryCards('suppliers', { ...s, net: -750 });
const supByKey = new Map(supCards.map((c) => [c.key, c]));
assert.equal(supCards.length, 4);
assert.equal(supByKey.get('debtors')?.tone, 'credit');
assert.equal(supByKey.get('creditors')?.tone, 'debit');
assert.equal(supByKey.get('net')?.tone, 'net');

assert.ok(SUPPLIER_SCOPE_OPTIONS.length >= 3);
assert.ok(SUPPLIER_SCOPE_OPTIONS.some((o) => o.side === 'creditors'));
assert.ok(SUPPLIER_SCOPE_OPTIONS.some((o) => o.side === 'debtors'));

assert.equal(translateAuditDiffKey('pricingStatus'), 'حالة التسعير');
assert.equal(translateAuditDiffKey('amountKind'), 'تصنيف القيمة المالية');
assert.equal(translateAuditDiffKey('settlementType'), 'آلية التسوية');
assert.equal(translateAuditDiffKey('returnType'), 'نوع المرتجع');
assert.equal(translateAuditDiffKey('documentStatus'), 'حالة المستند');
assert.equal(translateAuditDiffKey('exchangeRateToUsd'), 'سعر الصرف للدولار');

assert.equal(formatAuditDiffValue('PENDING_PRICING', 'pricingStatus'), 'بانتظار التسعير');
assert.equal(formatAuditDiffValue('PRICED', 'amountKind'), 'مسعّرة');
assert.equal(formatAuditDiffValue('CREDIT_BALANCE', 'settlementType'), 'تخفيض ذمة / رصيد دائن');
assert.equal(formatAuditDiffValue('NO_FINANCIAL_EFFECT', 'settlementType'), 'بدون أثر مالي');
assert.equal(formatAuditDiffValue('SALES_RETURN', 'returnType'), 'مرتجع مبيعات');
assert.equal(formatAuditDiffValue('DRAFT', 'documentStatus'), 'مسودة');
assert.equal(formatAuditDiffValue('CONFIRMED', 'status'), 'مؤكدة / معتمدة');
assert.equal(formatAuditDiffValue('RECEIPT', 'voucherType'), 'سند قبض');
assert.equal(formatAuditDiffValue(12, 'pct'), '12%');
assert.equal(formatAuditDiffValue('EGP', 'currencyCode'), 'EGP');

const nested = formatAuditDiffValue([{ lineNo: 1, oldPrice: 100, newPrice: 120 }], 'editedLines');
assert.ok(nested.includes('رقم السطر: 1'));
assert.ok(nested.includes('السعر قبل التعديل: 100'));
assert.ok(nested.includes('السعر بعد التعديل: 120'));

console.log('partyBalancesN0242 model OK');
