import assert from 'node:assert/strict';
import { test } from 'node:test';
import { distinctInvoiceNo, maySameInvoice, postedInvoiceWithNo } from './supplierInvoiceNo';

const inv = (no: string, o: Partial<{ supplier_id: string; currency_code: string; status: string }> = {}) => ({ invoice_no: `XI-${no}`, supplier_id: 's1', supplier_invoice_no: no, currency_code: 'EGP', status: 'POSTED', ...o });

test('a posted number is reported only for the same supplier and currency', () => {
  const list = [inv('1559'), inv('A7', { status: 'REVERSED' }), inv('88', { supplier_id: 's2' }), inv('99', { currency_code: 'USD' })];
  assert.equal(postedInvoiceWithNo(list, 's1', ' 1559 ', ['EGP'])?.invoice_no, 'XI-1559');
  for (const free of ['1560', 'A7', '88', '99', '']) assert.equal(postedInvoiceWithNo(list, 's1', free, ['EGP']), null, free);
});

test('later receipts on the same paper get the next free number', () => {
  assert.equal(distinctInvoiceNo([inv('1559')], 's1', '1559', ['EGP']), '1559/2');
  assert.equal(distinctInvoiceNo([inv('1559'), inv('1559/2')], 's1', '1559', ['EGP']), '1559/3');
});

test('an unlinked invoice or an equal total may be the same invoice', () => {
  const used = { ...inv('1559'), total: 200, source: 'BILLING' };
  assert.equal(maySameInvoice(used, [['EGP', 350]]), false);
  assert.equal(maySameInvoice(used, [['USD', 200]]), false);
  assert.equal(maySameInvoice(used, [['EGP', 200]]), true);
  assert.equal(maySameInvoice({ ...used, source: 'DIRECT' }, [['EGP', 350]]), true);
});
