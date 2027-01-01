import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

registerHooks({
  load: (url, context, next) =>
    /\.(png|svg)(\?|$)/.test(url)
      ? { format: 'module', shortCircuit: true, source: "export default ''" }
      : next(url, context),
});

const { mapReturnToPrintableInvoice } = await import('../invoices/returnDocument.js');
const { renderInvoiceStatementA4Html } = await import('./renderInvoiceStatementA4.js');

test('C-053: printable return renders 1.80 kg when movement weight is known and — (never 0.00 kg) when weight is unknown', () => {
  const baseDetail = {
    id: 'ret-1',
    return_no: 'RTN-1',
    return_type: 'PURCHASE_RETURN' as const,
    return_date: '2026-12-30',
    status: 'CONFIRMED' as const,
    currency_code: 'USD',
    exchange_rate_to_usd: '1',
    subtotal: '40',
    discount_total: '0',
    tax_total: '0',
    total_amount: '40',
  };

  const knownDoc = mapReturnToPrintableInvoice({
    ...baseDetail,
    lines: [
      {
        id: 'l1',
        description: 'بوليستر',
        quantity: '10',
        unit: 'meter',
        unit_price: '4',
        line_total: '40',
        roll_barcode: 'R53-KNOWN',
        roll_weight_kg: '1.800',
      },
    ],
  } as never);
  assert.equal(knownDoc.items[0].weightKg, 1.8);
  assert.equal(knownDoc.items[0].weightDashWhenUnknown, undefined);
  const textKnown = renderInvoiceStatementA4Html({ invoice: knownDoc, partyName: 'مورد' })
    .replace(/<style[\s\S]*?<\/style>/g, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ');
  assert.match(textKnown, /1\.80 kg/);

  const unknownDoc = mapReturnToPrintableInvoice({
    ...baseDetail,
    lines: [
      {
        id: 'l2',
        description: 'بوليستر بلا وزن',
        quantity: '10',
        unit: 'meter',
        unit_price: '4',
        line_total: '40',
        roll_barcode: 'R53-NOWEIGHT',
        roll_weight_kg: null,
      },
    ],
  } as never);
  assert.equal(unknownDoc.items[0].weightKg, undefined);
  assert.equal(unknownDoc.items[0].weightDashWhenUnknown, true);
  const textUnknown = renderInvoiceStatementA4Html({ invoice: unknownDoc, partyName: 'مورد' })
    .replace(/<style[\s\S]*?<\/style>/g, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ');
  assert.doesNotMatch(textUnknown, /0\.00 kg/);
});
