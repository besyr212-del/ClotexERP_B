import assert from 'node:assert/strict';
import { buildExcelAoa, buildGroups, cellText, summaryCards, visibleColumns } from './partyBalancesReportModel';
import { renderPartyBalancesReportHtml } from './printing/renderPartyBalancesReport';
import type { CurrencyBalance, PartyBalanceRow } from './api/partyBalancesApi';

const cur = (o: Partial<CurrencyBalance>): CurrencyBalance => ({
  currency: 'EGP', balance: 0, side: 'ZERO', pendingCheques: 0, overdueCheques: 0, returnedCheques: 0, inHandCheques: 0, depositedCheques: 0, endorsedCheques: 0, dueTodayCheques: 0,
  exposure: 0, lastPaymentAmount: 0, totalDebit: 0, totalCredit: 0, expectedBalance: 0, aging: { d0_30: 0, d31_60: 0, d61_90: 0, d90plus: 0, unallocated: 0 },
  openInvoices: 0, sales12m: 0, lastOperationDate: null, lastPaymentDate: null, creditLimit: null, limitExceeded: false, ...o,
});
const row = (id: string, name: string, c: Partial<CurrencyBalance>): PartyBalanceRow => ({
  id, code: id, name, phone: null, isActive: true, telegramEnabled: false, telegramChatId: null, currencies: [cur(c)], profile: null,
  alerts: { promiseOverdue: false, limitExceeded: false }, lastOperationDate: null, lastPaymentDate: null, lastNote: null,
});
const rows = [
  row('a', 'مصنع هاجر', { balance: 874752.25, side: 'OWES_US', pendingCheques: 100000, inHandCheques: 100000, expectedBalance: 974752.25, exposure: 974752.25 }),
  row('b', 'تاون تيم', { balance: 127990.5, side: 'OWES_US', pendingCheques: 1200000, endorsedCheques: 200000, inHandCheques: 1000000, overdueCheques: 50000, expectedBalance: 1327990.5, exposure: 1327990.5 }),
  row('j', 'مصنع جوردو', { balance: -5500000, side: 'WE_OWE', pendingCheques: 5500000, inHandCheques: 5500000, expectedBalance: 0, exposure: 0, lastPaymentAmount: 2500000, lastPaymentDate: '2026-12-01' }),
];
const compact = visibleColumns('customers', 'compact');
assert.deepEqual(compact.map((c) => c.key), ['serial', 'code', 'name', 'balance', 'pending', 'exposure', 'lastPaymentAmount', 'lastPaymentDate'], 'الوضع المختصر كما طُلب');
const detailed = visibleColumns('customers', 'detailed');
for (const k of ['totalDebit', 'totalCredit', 'endorsed', 'overdue', 'returned', 'age0', 'age90', 'creditLimit', 'owner', 'collectionDate', 'notes']) assert.ok(detailed.some((c) => c.key === k), k);
assert.deepEqual(visibleColumns('customers', 'compact', ['pending']).map((c) => c.key), ['serial', 'name', 'pending'], 'اختيار الأعمدة المحفوظ');

const groups = buildGroups('customers', rows, detailed, { sort: 'balance', dir: 'desc' });
assert.equal(groups.length, 1);
const g = groups[0];
assert.deepEqual(g.sections.map((s) => s.side), ['OWES_US', 'WE_OWE'], 'المدينون أولاً ثم الدائنون');
assert.equal(g.debtors, 1002742.75); assert.equal(g.creditors, 5500000); assert.equal(g.net, -4497257.25);
assert.equal(g.sections[0].totals.pending, 1300000); assert.equal(g.sections[1].totals.exposure, 0, 'الدائن ليس تعرضاً سالباً');
const jordo = g.sections[1].items[0];
assert.equal(cellText(detailed.find((c) => c.key === 'balance')!, jordo, 1), '5,500,000.00 دائن');
assert.equal(cellText(detailed.find((c) => c.key === 'potential')!, jordo, 1), '0.00', 'جوردو: المحتمل 0');
assert.equal(cellText(detailed.find((c) => c.key === 'pending')!, jordo, 1), '5,500,000.00');

const summary = [{ currency: 'EGP', parties: 3, debtors: 1002742.75, creditors: 5500000, net: -4497257.25, pendingCheques: 6800000, endorsedCheques: 200000, overdueCheques: 50000, returnedCheques: 0, potentialNet: 2302742.75, exposure: 2302742.75 }];
const cards = summaryCards('customers', summary[0]);
assert.equal(cards.length, 9, 'تسع بطاقات');
assert.equal(cards.find((c) => c.key === 'net')!.value, '4,497,257.25 دائن');
assert.equal(cards.find((c) => c.key === 'potential')!.value, '2,302,742.75 مدين');

const html = renderPartyBalancesReportHtml({ kind: 'customers', mode: 'detailed', orientation: 'landscape', title: 'تقرير ذمم العملاء', company: 'مصر', date: '2026-12-23', filters: 'بلا فلاتر', cols: detailed, groups, summary });
assert.ok(html.includes('data-clotex-doc="party-balances"') && html.includes('A4 landscape'));
assert.ok(html.includes('>العملاء الدائنون (لهم علينا)</th>') && html.includes('>العملاء المدينون (عليهم لنا)</th>'), 'فاصل مدين/دائن');
assert.ok(html.includes('صافي الرصيد النهائي') && html.includes('4,497,257.25'));
assert.ok(html.includes('t-pending') && html.includes('t-danger'));
assert.ok(!html.includes('page-break-after'), 'لا صفحات فارغة');
const aoa = buildExcelAoa('customers', groups, detailed, summary, { title: 't', company: 'c', date: 'd', filters: 'f', mode: 'detailed' });
const flat = aoa.flat();
assert.ok(flat.includes(874752.25) && flat.includes(5500000) && flat.includes('دائن') && flat.includes(4497257.25), 'Excel أرقام حقيقية');
// مطابقة الشاشة/الطباعة/Excel: نفس إجمالي المدينين
for (const v of ['1,002,742.75']) assert.ok(html.includes(v));
assert.ok(flat.includes(1002742.75));
console.log('partyBalancesReportModel OK');
