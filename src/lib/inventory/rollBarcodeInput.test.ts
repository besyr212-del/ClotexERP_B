import assert from 'node:assert/strict';
import test from 'node:test';
import { looksLikeBarcode, readRollBarcode } from './rollBarcodeInput';

test('a roll number is read as typed, scanned, or from the label QR', () => {
  assert.equal(readRollBarcode('9000004'), '9000004');
  assert.equal(readRollBarcode(' 0000276\n'), '0000276');
  assert.equal(readRollBarcode('9000004|BULK 002|5002|H1|H1|50|15'), '9000004');
  assert.equal(readRollBarcode('{"type":"CLOTEX_ROLL","barcode":"9000004"}'), '9000004');
});

test('a longer or different code is refused, never cut to seven digits', () => {
  for (const code of ['8691234567890', '90000022', 'KC0000018', '0014-R1', '', '|']) assert.equal(readRollBarcode(code), null, code);
});

test('a barcode scanned into the quantity is not a quantity', () => {
  assert.equal(looksLikeBarcode('0000276'), true);
  assert.equal(looksLikeBarcode('8691234567890'), true);
  for (const quantity of ['30', '1250.5', '999999', '']) assert.equal(looksLikeBarcode(quantity), false, quantity);
});
