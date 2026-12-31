import test from 'node:test';
import assert from 'node:assert/strict';
import { applyOperationalView, buildServiceDetailGroups, summarizeServiceInvoices } from './supplierStatementServiceDetail';
import type { ServiceInvoiceDetail, ServiceInvoiceLineDetail } from './api/partyStatementsApi';

const line = (o: Partial<ServiceInvoiceLineDetail>): ServiceInvoiceLineDetail => ({
  lineId: Math.random().toString(), jobNo: 'LX1', dyePaperNo: 'P1', receivedAt: null, fabricId: 'F1', fabricName: 'خامة', designCode: 'D', internalCode: null,
  colors: 'أحمر', colorCodes: 'R', service: 'صباغة', pricingUnit: 'METER', rolls: 0, qty: 100, unitPrice: 2, total: 200, currency: 'EGP',
  physicalRolls: 12, physicalMeters: 1000, physicalKg: 0, ...o,
});
const inv = (o: Partial<ServiceInvoiceDetail>, lines: ServiceInvoiceLineDetail[]): ServiceInvoiceDetail => ({
  invoiceId: o.invoiceNo ?? 'x', invoiceNo: 'XI1', supplierInvoiceNo: 'S1', supplierInvoiceDate: '2026-12-16', currency: 'EGP', entryNo: 'JE1',
  subtotal: 0, discountAmount: 0, taxAmount: 0, total: 0, status: 'POSTED', lines, ...o,
});

test('الأتواب والأمتار الفعلية لا تتضاعف بتعدد الخدمات ولا بتعدد الفواتير على الاستلام نفسه', () => {
  const a = inv({ invoiceNo: 'XI1', subtotal: 300, total: 300 }, [line({ service: 'تحضير' }), line({ service: 'لف', total: 100 })]);
  const b = inv({ invoiceNo: 'XI2', supplierInvoiceDate: '2026-12-17', subtotal: 50, total: 50 }, [line({ service: 'تعبئة' }), line({ jobNo: 'LX2', physicalRolls: 42, physicalMeters: 2893 })]);
  const s = summarizeServiceInvoices([b, a]);
  assert.equal(s.rolls, 12 + 42);
  assert.equal(s.meters, 1000 + 2893);
  assert.equal(s.subtotal, 350);
  assert.equal(s.rows[0].invoice.invoiceNo, 'XI1', 'ترتيب زمني');
  assert.equal(s.rows[1].rolls, 42, 'ما سبق احتسابه لا يُحتسب ثانية');
});

test('الحسم والضريبة وصافي المصنعيات', () => {
  const a = inv({ subtotal: 1000, discountAmount: 100, taxAmount: 45, total: 945 }, [line({})]);
  const s = summarizeServiceInvoices([a]);
  assert.deepEqual([s.subtotal, s.discount, s.tax, s.net], [1000, 100, 45, 945]);
});

test('التجميع حسب الخامة/اللون يحسب الفعلي مرة واحدة', () => {
  const a = inv({}, [line({ service: 'تحضير' }), line({ service: 'لف', total: 100, qty: 12 })]);
  const g = buildServiceDetailGroups([a]);
  assert.equal(g.length, 1);
  assert.equal(g[0].rolls, 12);
  assert.equal(g[0].services.length, 2);
});

test('applyOperationalView: دمج التسوية بسطر الفاتورة مع بقاء الرصيد الختامي، وإبقاء تسوية فاتورة سابقة للفترة', () => {
  const mk = (documentNo: string, credit: number, debit: number, balance: number, sourceType: string) => ({
    date: '2026-12-10', type: 'SUPPLIER_JOURNAL', typeLabel: 'x', documentNo, description: '', debit, credit, balance, currency: 'EGP', sourceType, sourceId: documentNo, status: 'POSTED', notes: null,
  });
  const inv = (invoiceNo: string, entryNo: string, adj: string) => ({
    invoiceId: invoiceNo, invoiceNo, supplierInvoiceNo: '', supplierInvoiceDate: '2026-12-01', currency: 'EGP', entryNo, subtotal: 0, discountAmount: 0, taxAmount: 0, total: 0, status: 'POSTED',
    revisionNo: 1, adjustments: [{ revisionNo: 1, entryNo: adj, entryDate: '2026-12-12', amount: -360, reason: 'r' }], lines: [],
  });
  // الأصل داخل الفترة: JE1 (25460) ثم تسوية −360 ثم دفعة 1000
  const st = {
    openingBalance: 100, period: { from: null, to: null },
    rows: [mk('JE1', 25460, 0, 25560, 'EXTERNAL_JOB_FEE'), mk('JE2', 0, 360, 25200, 'EXTERNAL_JOB_FEE_ADJUSTMENT'), mk('V1', 0, 1000, 24200, 'PAYMENT_VOUCHER')],
    totals: { debit: 1360, credit: 25460, closingBalance: 24200 },
  };
  const out = applyOperationalView(st as never, [inv('XI1', 'JE1', 'JE2')] as never);
  assert.deepEqual(out.rows.map((r) => [r.documentNo, r.credit, r.debit, r.balance]), [['JE1', 25100, 0, 25200], ['V1', 0, 1000, 24200]]);
  assert.deepEqual([out.totals.debit, out.totals.credit, out.totals.closingBalance], [1000, 25100, 24200]);
  // سطر الفاتورة برقمها ورقم القيد مستقل: الدمج نفسه
  const named = { ...st, rows: [{ ...st.rows[0], documentNo: 'XI1', entryNo: 'JE1' }, st.rows[1], st.rows[2]] };
  assert.deepEqual(applyOperationalView(named as never, [inv('XI1', 'JE1', 'JE2')] as never).rows.map((r) => [r.documentNo, r.credit, r.balance]), [['XI1', 25100, 25200], ['V1', 0, 24200]]);
  // الأصل قبل الفترة: لا يوجد سطر JE1، فيبقى سطر التسوية باسم الفاتورة
  const st2 = { ...st, rows: [st.rows[1], st.rows[2]], totals: { debit: 1360, credit: 0, closingBalance: 24200 }, openingBalance: 25560 };
  const out2 = applyOperationalView(st2 as never, [inv('XI1', 'JE1', 'JE2')] as never);
  assert.equal(out2.rows.length, 2); assert.match(out2.rows[0].typeLabel, /XI1/);
  assert.equal(applyOperationalView(st as never, []), st);
});
