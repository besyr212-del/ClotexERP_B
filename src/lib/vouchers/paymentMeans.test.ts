import assert from 'node:assert/strict';
import { accountsFor, methodsFor, newPayLine, payLineErrors, payLinesOf, payPayload, paySignature, payTotal } from './paymentMeans';

const box = (id: string, account_kind: string, currency_code = 'EGP') => ({ id, name: id, account_kind, currency_code }) as never;
const boxes = [box('c', 'CASH'), box('b', 'BANK'), box('w', 'WALLET'), box('k', 'CHECKS'), box('u', 'CASH', 'USD')] as never[];
const ids = (rows: unknown[]) => (rows as { id: string }[]).map((r) => r.id);

// كل وسيلة بحساباتها وبعملة السند، وخزينة الشيكات لا تظهر أبداً
assert.deepEqual(ids(accountsFor('CASH', 'EGP', boxes)), ['c']);
assert.deepEqual(ids(accountsFor('INSTAPAY', 'EGP', boxes)), ['b', 'w']);
assert.deepEqual(ids(accountsFor('CASH', 'USD', boxes)), ['u']);
assert.deepEqual(accountsFor('CHECK', 'EGP', boxes), []);
assert.ok(methodsFor('EGP').includes('INSTAPAY') && !methodsFor('USD').includes('INSTAPAY'));

// بند واحد بلا تفاصيل يُرسل كما كان، وغيره ببنود
const cash = newPayLine('CASH', { cashboxId: 'c', amount: '100' });
assert.deepEqual(payPayload([cash], 'RECEIPT', boxes), { cashboxId: 'c', lines: undefined });
assert.equal(payPayload([{ ...cash, method: 'BANK', cashboxId: 'b', ref: 'T1' }], 'RECEIPT', boxes).lines?.[0].transactionRef, 'T1');
const insta = payPayload([newPayLine('INSTAPAY', { cashboxId: 'w', amount: '5' })], 'RECEIPT', boxes).lines![0];
assert.deepEqual([insta.channel, insta.paymentMethod], ['INSTAPAY', 'WALLET']);
// الحساب في الرأس لبند واحد مهما كانت تفاصيله، لا لعدة بنود ولا لشيك
assert.equal(payPayload([{ ...cash, method: 'BANK', cashboxId: 'b', ref: 'T1' }], 'RECEIPT', boxes).cashboxId, 'b');
assert.equal(payPayload([newPayLine('INSTAPAY', { cashboxId: 'w', amount: '5' })], 'RECEIPT', boxes).cashboxId, 'w');
assert.equal(payPayload([cash, cash], 'RECEIPT', boxes).cashboxId, null);
assert.equal(payPayload([newPayLine('CHECK', { amount: '5' })], 'RECEIPT', boxes).cashboxId, null);
const check = newPayLine('CHECK', { amount: '300', check: { checkNo: '1', bankName: 'ب', accountHolderName: '', dueDate: '2027-02-01', imageData: null } });
assert.equal(payTotal([cash, { ...cash, amount: '200.1' }, { ...check, amount: '299.9' }]), 600);
assert.equal(payPayload([{ ...check, keepImageFrom: 'L' }], 'RECEIPT', boxes).lines![0].keepCheckImageFromLineId, 'L');
assert.equal(payPayload([{ ...check, keepImageFrom: 'L', check: { ...check.check, imageData: 'new' } }], 'RECEIPT', boxes).lines![0].keepCheckImageFromLineId, undefined, 'الصورة الجديدة تغلب المحفوظة');

// الناقص لكل حقل
assert.deepEqual(payLineErrors(cash, 'RECEIPT', 'EGP', boxes), {});
assert.deepEqual(payLineErrors(cash, 'RECEIPT', 'USD', boxes), { account: 'account' }, 'الحساب ليس بالعملة الجديدة');
assert.deepEqual(payLineErrors(newPayLine('BANK'), 'RECEIPT', 'USD', boxes), { account: 'noAccounts', amount: 'amount' });
assert.deepEqual(payLineErrors(newPayLine('CHECK'), 'RECEIPT', 'EGP', boxes), { checkNo: 'checkNo', bankName: 'bankName', dueDate: 'dueDate', amount: 'amount' });
assert.deepEqual(payLineErrors(newPayLine('CHECK'), 'PAYMENT', 'EGP', boxes), { checkId: 'checkId' });
assert.deepEqual(payLineErrors(newPayLine('CHECK', { checkId: 'x', amount: '9', checkCurrency: 'USD' }), 'PAYMENT', 'EGP', boxes), { checkId: 'checkCurrency' });

// البصمة: صورة مختلفة أو إنستا باي بدل الحوالة = طلب مختلف، والصورة نفسها لا تدخلها
const sig = (l: unknown) => JSON.stringify(paySignature([l as never]));
const withImage = { ...check, check: { ...check.check, imageData: 'data:AAAA' } };
assert.notEqual(sig(withImage), sig({ ...withImage, check: { ...withImage.check, imageData: 'data:AAAB' } }));
assert.ok(!sig(withImage).includes('AAAA'));
assert.notEqual(sig({ ...cash, method: 'BANK' }), sig({ ...cash, method: 'INSTAPAY' }));

// سند قديم بلا بنود، ومسودة دفع لم يعد شيكها متاحاً
assert.deepEqual(payLinesOf({ voucher_type: 'RECEIPT', amount: '60.00', cashbox_id: 'b', cashbox_kind: 'BANK' } as never, { keepImages: true, checks: [] }).map((l) => [l.method, l.cashboxId, l.amount]), [['BANK', 'b', '60']]);
assert.deepEqual(payLinesOf({ voucher_type: 'PAYMENT', amount: '60', lines: [{ payment_method: 'CHECK', amount: '60', check_id: 'gone' }] } as never, { keepImages: true, checks: [] }).map((l) => [l.checkId, l.amount]), [['', '']]);
