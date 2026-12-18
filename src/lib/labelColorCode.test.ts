import assert from 'node:assert/strict';
import test from 'node:test';
import { colorLabelText, commercialColorCodeForLabel } from './importDisplay';

test('نص اللون على الستيكر: «اسم — كود» وإلا الاسم وحده، ولا أكواد وهمية أو مكررة', () => {
  assert.equal(colorLabelText('موف', 'V52'), 'موف — V52');
  assert.equal(colorLabelText('موف', 'L3_V52'), 'موف'); // بادئة L3_ معرّف استيراد تقني لا كود تجاري
  for (const bad of [null, '', '0', '000', '#000000', '#000', '  ', 'L3_', 'L3_0', '--']) assert.equal(colorLabelText('موف', bad), 'موف', String(bad));
  assert.equal(colorLabelText('موف', 'موف'), 'موف');
  assert.equal(colorLabelText('Beige', ' beige '), 'Beige');
  assert.equal(commercialColorCodeForLabel('V52', 'x'), 'V52');
});

