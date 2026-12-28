/** كشف المورد: الأمتار والكيلوغرامات منفصلة، وكمية الفاتورة تظهر في الطباعة وExcel كما في الشاشة. */
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import type { Invoice } from '../types';
import { flattenAccountStatementDisplayRows, isStatementPurchaseInvoiceRow } from './customerStatementInvoiceDetails.js';

// قالب المستند يستورد صور الشعار؛ لا معالج لها في Node
registerHooks({
  load: (url, context, next) => (/\.(png|jpe?g|svg|webp)(\?|$)/.test(url) ? { format: 'module', source: "export default ''", shortCircuit: true } : next(url, context)),
});
const { renderSupplierAccountStatementPdfHtml } = await import('./pdfExport.js');

const line = (unitType: 'meter' | 'kg', quantity: number, rollsCount: number, total: number) =>
  ({ fabricId: unitType, fabricName: unitType === 'kg' ? 'خيط' : 'قطن', unitType, quantity, rollsCount, unitPrice: total / quantity, total });
const invoice = (id: string, no: string, items: ReturnType<typeof line>[]) =>
  ({ id, invoiceNumber: no, type: 'purchase', partyId: 's', date: '2026-12-28', currency: 'USD', items, totalAmount: items.reduce((n, i) => n + i.total, 0), paidAmount: 0 }) as unknown as Invoice;
const row = (inv: Invoice, balance: number) =>
  ({ date: inv.date, documentNo: inv.invoiceNumber!, typeLabel: 'فاتورة شراء', description: '', debit: 0, credit: inv.totalAmount!, balance, currency: 'USD', sourceType: 'PURCHASE_INVOICE', sourceId: inv.id });

const mixed = invoice('a', 'FS0000021', [line('meter', 165, 3, 330), line('kg', 90, 2, 190)]);
const meters = invoice('b', 'FS0000022', [line('meter', 40, 1, 80)]);
const rows = [row(mixed, 520), row(meters, 600)];

const shown = flattenAccountStatementDisplayRows({ rows, openingBalance: 0, saleInvoices: [mixed, meters], isInvoiceRow: isStatementPurchaseInvoiceRow, creditPositive: true });
assert.equal(shown[0].fabric?.quantityLabel, '165 م + 90 كغ');
assert.equal(shown[1].balance, 600);

for (const hideAmounts of [false, true]) {
  const html = renderSupplierAccountStatementPdfHtml({
    supplierCompany: 'مورد', fromDate: '2026-12-01', toDate: '2026-12-31', openingBalance: 0, rows, purchaseInvoices: [mixed, meters],
    totals: { debit: 0, credit: 600, closingBalance: 600 }, currency: 'USD', hideAmounts,
  });
  assert.match(html, /165 م \+ 90 كغ/);
  const foot = html.slice(html.indexOf('<tfoot>'), html.indexOf('</tfoot>'));
  assert.match(foot, /م \+ .*كغ/);
  assert.doesNotMatch(html, /255|يارد/);
  assert.equal(/USD/.test(html), !hideAmounts, 'لا مبالغ ولا عملة عند الإخفاء');
}
// مستخدم يرى الفاتورة بلا سعرها: «—» لا «0.00»، والدائن والرصيد كما هما
const masked = { ...mixed, moneyHidden: true, totalAmount: 0, items: mixed.items.map((i) => ({ ...i, unitPrice: 0, total: 0 })) } as Invoice;
const maskedHtml = renderSupplierAccountStatementPdfHtml({
  supplierCompany: 'مورد', fromDate: '2026-12-01', toDate: '2026-12-31', openingBalance: 0, rows: [row(mixed, 520)], purchaseInvoices: [masked],
  totals: { debit: 0, credit: 520, closingBalance: 520 }, currency: 'USD',
});
const maskedRow = maskedHtml.slice(maskedHtml.indexOf('FS0000021'), maskedHtml.indexOf('</tr>', maskedHtml.indexOf('FS0000021')));
assert.match(maskedRow, /165 م \+ 90 كغ/);
assert.match(maskedRow, /520\.00/);
assert.doesNotMatch(maskedRow, />\s*(USD )?0\.00/);

// «بدون تحويل»: جدول لكل عملة بمجاميعه، بلا البطاقات الموحّدة. ومع إخفاء المبالغ جدول واحد
const unified = { supplierCompany: 'مورد', fromDate: '2026-12-01', toDate: '2026-12-31', openingBalance: 0, rows, purchaseInvoices: [mixed, meters], totals: { debit: 0, credit: 600, closingBalance: 600 }, currency: 'USD' };
const byCurrency = [
  { currency: 'USD', openingBalance: 0, rows, totals: { debit: 0, credit: 600, closingBalance: 600 } },
  { currency: 'TRY', openingBalance: 0, rows: [{ ...rows[0], documentNo: 'SD-1', sourceType: 'VOUCHER', sourceId: 'v', type: 'PAYMENT_VOUCHER', currency: 'TRY', debit: 1500, credit: 0 }], totals: { debit: 1500, credit: 0, closingBalance: -1500 } },
];
const tables = (html: string) => html.match(/<tfoot>[\s\S]*?<\/tfoot>/g) ?? [];
const splitHtml = renderSupplierAccountStatementPdfHtml({ ...unified, byCurrency });
assert.equal(tables(splitHtml).length, 2);
assert.match(tables(splitHtml)[0], /600\.00/);
assert.match(tables(splitHtml)[0], /كغ/);
assert.match(tables(splitHtml)[1], /1,500\.00/);
assert.doesNotMatch(tables(splitHtml)[1], /600\.00|كغ/, 'كمية ومجاميع عملة لا تتسرب إلى جدول الأخرى');
assert.doesNotMatch(splitHtml, /class="cards"/);
assert.equal(tables(renderSupplierAccountStatementPdfHtml({ ...unified, byCurrency, hideAmounts: true })).length, 1);
assert.equal(renderSupplierAccountStatementPdfHtml({ ...unified, byCurrency: [byCurrency[0]] }), renderSupplierAccountStatementPdfHtml(unified));

console.log('supplierStatementUnits tests passed');
