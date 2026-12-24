import assert from 'node:assert/strict';
import { SUPPLIER_SCOPE_OPTIONS, summaryCards } from './partyBalancesReportModel';
import type { PartyBalancesSummary } from './api/partyBalancesApi';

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

console.log('partyBalancesN0242 model OK');
