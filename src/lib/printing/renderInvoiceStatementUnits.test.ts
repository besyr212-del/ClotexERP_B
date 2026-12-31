import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

// القالب يستورد شعار الفرع صورةً، وNode لا يقرأ الصور كوحدات
registerHooks({
  load: (url, context, next) => (/\.(png|svg)(\?|$)/.test(url) ? { format: 'module', shortCircuit: true, source: "export default ''" } : next(url, context)),
});
const { renderInvoiceStatementA4Html } = await import('./renderInvoiceStatementA4');

test('invoice statement print: a mixed invoice keeps sold units and the price per sold unit', () => {
  const items = [
    { fabricId: '1', fabricName: 'قطن', designCode: 'M1', unitType: 'meter', quantity: 624, weightKg: 141.68, unitPrice: 2, total: 1248, returnedQuantity: 62.4 },
    { fabricId: '2', fabricName: 'خيط', designCode: 'K1', unitType: 'kg', quantity: 46, widthCm: 150, gsm: 150, unitPrice: 3, total: 138 },
  ];
  const text = (list: unknown[], total: number, extra = {}) => renderInvoiceStatementA4Html({
    partyName: 'عميل',
    invoice: { id: 'x', type: 'sale', date: '2026-12-28', currency: 'USD', invoiceNumber: 'FB1', items: list, totalAmount: total, subtotal: total, paidAmount: 0, ...extra } as never,
  }).replace(/<style[\s\S]*?<\/style>/g, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  const mixed = text(items, 1386);
  assert.match(mixed, /3\.00 USD \/ kg/);
  assert.match(mixed, /2\.00 USD \/ m/);
  assert.match(mixed, /المباع: 561\.60 م \+ 46\.00 كغ/);
  assert.doesNotMatch(mixed, /204\.44|0\.67|828/, 'لا أمتار مشتقة من الوزن');
  assert.match(mixed, /−124\.80 USD/, 'المرتجع بقيمة بنوده');
  const posted = text(items, 1386, { returnedAmount: 120.5 });
  assert.match(posted, /−120\.50 USD/, 'المرتجع المرحّل يسبق التقدير من البنود');
  assert.match(posted, /1,265\.50 USD/);
  const kgOnly = text([items[1]], 138);
  assert.match(kgOnly, /3\.00 USD \/ kg/);
  assert.doesNotMatch(kgOnly, /المباع:|0\.00 mt/);
});

test('C-023: the Turkish print has no Arabic labels (kg line, return, notes); a cut line shows the material name', async () => {
  const { default: i18n } = await import('../../i18n/config');
  const { mapSalesInvoiceDetailToInvoice } = await import('../invoiceDbMappers');
  const invoice = mapSalesInvoiceDetailToInvoice({
    header: { id: 'x', invoice_no: 'FB8', invoice_date: '2026-12-31', currency_code: 'EGP', total_amount: 500, subtotal: 500 },
    lines: [{ id: 'a', unit: 'kg', quantity: 5, unit_price: 100, line_total: 500, returned_quantity: 5, description: 'قص توب', roll_item_name: 'Keten', roll_color_name: 'Yesil', roll_lot_no: 'L-7', cut_barcode: '0000031', cut_original_barcode: '0000025', metadata: { note: 'abc' } }],
  });
  await i18n.changeLanguage('tr');
  try {
    const text = renderInvoiceStatementA4Html({ partyName: 'Ali', invoice }).replace(/<style[\s\S]*?<\/style>/g, '').replace(/<[^>]+>/g, ' ');
    assert.deepEqual(text.match(/[\u0600-\u06FF]+/g), null);
    assert.match(text, /Keten[\s\S]*Yesil[\s\S]*L-7/);
    assert.match(text, /Onaylanan iadeler/);
  } finally {
    await i18n.changeLanguage('ar');
  }
  assert.match(renderInvoiceStatementA4Html({ partyName: 'Ali', invoice }), /رقم التوب[\s\S]*السعر \(للوحدة\)[\s\S]*المرتجعات المعتمدة/);
});

test('C-013: cut line prints the sold piece barcode with the original roll under it; ordinary lines are unchanged', async () => {
  const { mapSalesInvoiceDetailToInvoice } = await import('../invoiceDbMappers');
  const line = (over: Record<string, unknown>) => ({ id: 'l', fabric_roll_id: 'r', unit: 'meter', quantity: 10, unit_price: 2, line_total: 20, description: 'كتان', metadata: {}, roll_barcode: '0000025', ...over });
  const invoice = mapSalesInvoiceDetailToInvoice({
    header: { id: 'x', invoice_no: 'FB0000008', invoice_date: '2026-12-31', currency_code: 'USD', total_amount: 40, subtotal: 40 },
    lines: [
      line({ id: 'a', cut_barcode: '0000031', cut_original_barcode: '0000025', metadata: { supplierBarcode: '0000025', printBarcode: '0000025' } }),
      line({ id: 'b', roll_barcode: '0000040' }),
    ],
  });
  assert.deepEqual(invoice.items!.map((i) => [i.barcode, i.printBarcode, i.cutOriginalBarcode]), [['0000031', '0000031', '0000025'], ['0000040', '', undefined]]);
  const html = renderInvoiceStatementA4Html({ partyName: 'عميل', invoice });
  assert.equal(html.match(/<span class="cut-original"/g)?.length, 1);
  const text = html.replace(/<style[\s\S]*?<\/style>/g, '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ');
  assert.match(text, /0000031 \S+( \S+)* 0000025/, 'مسافة بين الباركودين في Excel');
});

test('C-015: cut line weight is the sold piece, never the weight left on the original roll', async () => {
  const { mapSalesInvoiceDetailToInvoice, buildInvoiceFormLineDraftsFromDbLines } = await import('../invoiceDbMappers');
  const base = { unit: 'meter', quantity: 10, unit_price: 2, line_total: 20, metadata: {}, roll_weight_kg: '7.600' };
  const lines = [
    { ...base, id: 'a', cut_barcode: '31', cut_original_barcode: '25', cut_weight_kg: '2.000', metadata: { weightKg: 7.6 } },
    { ...base, id: 'b', cut_barcode: '32', cut_original_barcode: '25', cut_weight_kg: null },
    { ...base, id: 'c' },
  ];
  const invoice = mapSalesInvoiceDetailToInvoice({ header: { id: 'x', invoice_no: 'F', invoice_date: '2026-12-31', currency_code: 'USD' }, lines });
  assert.deepEqual(invoice.items!.map((i) => i.weightKg), [2, undefined, 7.6]);
  assert.deepEqual(buildInvoiceFormLineDraftsFromDbLines(lines).map((l) => l.weight), ['2', '', '7.6']);

  // الوزن المجهول يُكتب «غير معروف» ويُذكر في المجموع، والسطر العادي بلا وزن يبقى كما كان
  const text = (inv: typeof invoice) => renderInvoiceStatementA4Html({ partyName: 'عميل', invoice: inv }).replace(/<style[\s\S]*?<\/style>/g, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  assert.match(text(invoice), /9\.60 kg غير معروف: 1 /);
  assert.doesNotMatch(text(invoice), /17\.20|15\.20/, 'وزن الأصل لا يدخل المجموع');
  const only = (l: Record<string, unknown>) => mapSalesInvoiceDetailToInvoice({ header: { id: 'x', invoice_no: 'F', invoice_date: '2026-12-31', currency_code: 'USD' }, lines: [l] });
  assert.doesNotMatch(text(only(lines[1])), /0\.00 kg/);
  assert.match(text(only({ ...base, id: 'd', roll_weight_kg: null })), /0\.00 kg/);
});
