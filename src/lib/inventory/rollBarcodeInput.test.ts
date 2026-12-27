import assert from 'node:assert/strict';
import test from 'node:test';
import { createScanBuffer, findLabelColor, isOtherMaterial, looksLikeBarcode, printedCodes, readRollBarcode, readRollLabel } from './rollBarcodeInput';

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

test('a label QR carries its quantity in metres, or in kilos when it has no metres', () => {
  const metres = readRollLabel('9000004|BULK 002|5002|H1|H1|50.5|15')!;
  assert.deepEqual([metres.basis, metres.length, metres.weight, metres.design], ['length', 50.5, 15, '5002']);
  const kilos = readRollLabel('9000005|INTERLOK|7001|0|0|0|12.5')!;
  assert.deepEqual([kilos.basis, kilos.weight, kilos.color], ['weight', 12.5, '']);
  assert.equal(readRollLabel('9000004'), null);
  assert.equal(readRollLabel('9000004|BULK 002|5002|H1|H1|0|'), null);
});

test('a label of another material is recognised', () => {
  const label = readRollLabel('9000004|BULK 002|5002|H1|H1|50|15')!;
  assert.equal(isOtherMaterial(label, 'bulk 002', ['5002']), false);
  assert.equal(isOtherMaterial(label, 'BULK 002', ['5003']), true);
  assert.equal(isOtherMaterial(label, 'OXFORD', ['5002']), true);
  assert.equal(isOtherMaterial(label, 'قطن', ['5002']), false);
});

test('the label colour is chosen only when it is certain', () => {
  const options = [
    { colorId: 'navy', codeId: '', name: 'كحلي', code: 'NAVY' }, { colorId: 'navy', codeId: 'c1', name: 'كحلي', code: 'C-01' },
    { colorId: 'red', codeId: '', name: 'RED', code: 'RED' }, { colorId: 'red', codeId: 'v1', name: 'RED', code: 'V1' }, { colorId: 'blue', codeId: 'v1b', name: 'BLUE', code: 'V1' },
  ];
  const color = (name: string, code: string) => findLabelColor(readRollLabel(`1|A|B|${name}|${code}|5|1`)!, options);
  assert.equal(color('C-01', 'C-01')?.codeId, 'c1');
  assert.equal(color('BLUE', 'V1')?.codeId, 'v1b');
  assert.equal(color('V1', 'V1'), null);
  assert.equal(color('GREEN', 'V9'), null);
  assert.equal(color('0', '0'), undefined);
});

test('labels as the server prints them: Turkish colour name, printed item code', () => {
  const read = (name: string, code: string) => readRollLabel(`9200099|HEAVY 159|H7159|${name}|${code}|50.5|15.2`)!;
  assert.deepEqual(printedCodes({ internal_code: 'HEAVY 159::H7159', supplier_code: '7159' }), ['H7159', '7159']);
  assert.equal(isOtherMaterial(read('', ''), 'HEAVY 159', ['7159', 'H7159']), false);
  assert.equal(isOtherMaterial(read('', ''), 'HEAVY 159', ['7159']), true);

  const options = [
    { colorId: 'white', codeId: '', name: 'أبيض', code: 'أبيض' }, { colorId: 'white', codeId: 'w', name: 'أبيض', code: 'V15' },
    { colorId: 'red', codeId: 'r', name: 'أحمر', code: 'V1' }, { colorId: 'blue', codeId: 'b', name: 'أزرق', code: 'V1' },
    { colorId: 'navy', codeId: 'n', name: 'NAVY', code: 'V2' },
  ];
  const known = [
    { name_ar: 'أبيض', name_tr: 'BEYAZ', color_code: '' }, { name_ar: 'أزرق', name_tr: 'MAVİ', color_code: 'V1' }, { name_ar: 'NAVY', name_tr: 'LACİVERT', color_code: 'V2' },
  ];
  const color = (name: string, code: string, names = known) => findLabelColor(read(name, code), options, names);
  assert.equal(color('BEYAZ', 'V15', [])?.codeId, 'w');
  assert.equal(color('BEYAZ', '')?.colorId, 'white');
  assert.equal(color('BEYAZ', '', []), null);
  assert.equal(color('MAVI', 'V1')?.codeId, 'b');
  assert.equal(color('MAVİ', 'V1', []), null);
  assert.equal(color('LACİVERT', 'V2')?.codeId, 'n');
  assert.equal(color('GREEN', 'V2'), null);
  assert.equal(color('كحلي', 'V15'), null);
});

test('a scan into the quantity field is read as a barcode, a typed quantity is not', () => {
  const type = (keys: string, gap = 12) => {
    const buffer = createScanBuffer();
    let at = 1000;
    for (const key of keys) { at += gap; buffer.key(key, at); }
    return buffer.take();
  };
  assert.equal(type('9000004|BULK 002|5002|H1|H1|50|15'), '9000004|BULK 002|5002|H1|H1|50|15');
  assert.equal(type('0000276'), '0000276');
  assert.equal(type('1250.75'), null);
  assert.equal(type('30'), null);
});
