import assert from 'node:assert/strict';
import { test } from 'node:test';
import { payrollBoxes, payrollRateNeeded } from './payrollBoxes';

const box = (account_kind: string, currency_code = 'EGP') => ({ account_kind, currency_code }) as never;

test('C-070: خزينة الشيكات لا تظهر مع النقد ولا مع البنك', () => {
  const cash = box('CASH'), wallet = box('WALLET'), bank = box('BANK');
  assert.deepEqual(payrollBoxes([box('CHECKS'), cash, bank, wallet]), { cash: [cash, wallet], bank: [bank] });
});

test('C-065: السعر يُطلب فقط عند اختلاف عملة الصندوق عن عملة الراتب', () => {
  assert.equal(payrollRateNeeded('EGP', [box('CASH')]), false);
  assert.equal(payrollRateNeeded('EGP', [box('CASH'), box('BANK', 'USD')]), true);
  assert.equal(payrollRateNeeded('EGP', [undefined, null]), false, 'قبل اختيار الصندوق');
  assert.equal(payrollRateNeeded('USD', [box('CASH')]), false, 'الدولار لا يحتاج سعراً');
  assert.equal(payrollRateNeeded('EGP', [box('CASH'), box('BANK', 'USD')], 'EGP'), false, 'C-094: فرع مصر لا يطلب سعر صرف');
  assert.equal(payrollRateNeeded('TRY', [box('CASH', 'USD')], 'USD'), true, 'تركيا/سوريا تطلب سعر صرف عند التحويل');
});
