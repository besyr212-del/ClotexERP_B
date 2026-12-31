import assert from 'node:assert/strict';
import test from 'node:test';
import type { CheckDto } from '../../lib/api/checksApi';
import { endorsedReturnEffects, nextAction, otherActions, returnImpact, type CheckPermissions } from './checkModel';

const all: CheckPermissions = { deposit: true, collect: true, endorse: true, recordReturn: true, replace: true, accountant: true };
const none: CheckPermissions = { deposit: false, collect: false, endorse: false, recordReturn: false, replace: false, accountant: false };
const cheque = (over: Partial<CheckDto>) => ({ status: 'RECEIVED', party_type: 'CUSTOMER', check_kind: 'NORMAL', voucher_id: 'v', collection_settled: false, replacement_kind: null, opening_pre_deducted: false, ...over }) as CheckDto;

test('زر واحد حسب حالة الشيك، ولا زر بلا صلاحية', () => {
  const steps = { RECEIVED: 'deposit', DEPOSITED: 'collect', PAID_OUT: 'collect', RETURNED: 'replace', CLEARED: null } as const;
  for (const [status, step] of Object.entries(steps)) {
    assert.equal(nextAction(cheque({ status: status as CheckDto['status'] }), all), step, status);
    assert.equal(nextAction(cheque({ status: status as CheckDto['status'] }), none), null, status);
    assert.deepEqual(otherActions(cheque({ status: status as CheckDto['status'] }), none), []);
  }
  assert.equal(nextAction(cheque({ status: 'PAID_OUT' }), { ...all, accountant: false }), null);
  assert.equal(nextAction(cheque({ status: 'RETURNED', replacement_kind: 'CASH' }), all), null);
});

test('لا يُعرض إجراء يرفضه الخادم', () => {
  assert.deepEqual(otherActions(cheque({}), all), ['endorse', 'return']);
  assert.deepEqual(otherActions(cheque({ check_kind: 'OPENING' }), all), ['return']);
  assert.deepEqual(otherActions(cheque({ status: 'CLEARED', collection_settled: true }), all), ['return']);
  assert.deepEqual(otherActions(cheque({ status: 'CLEARED', collection_settled: false }), all), []);
  assert.deepEqual(otherActions(cheque({ status: 'CLEARED', collection_settled: true }), { ...all, accountant: false }), []);
});

test('أثر الارتجاع: الرصيد الذي يتحرك فعلاً', () => {
  assert.deepEqual(returnImpact(cheque({})), { source: 'vault', customer: true, supplier: false });
  assert.deepEqual(returnImpact(cheque({ status: 'DEPOSITED' })), { source: 'vault', customer: true, supplier: false });
  assert.deepEqual(returnImpact(cheque({ status: 'CLEARED', collection_settled: true })), { source: 'bank', customer: true, supplier: false });
  assert.deepEqual(returnImpact(cheque({ status: 'PAID_OUT' })), { source: null, customer: true, supplier: true });
  assert.deepEqual(returnImpact(cheque({ voucher_id: null })), { source: null, customer: false, supplier: false });
});

test('رجوع شيك من المورد: ما على العميل وما للمورد يزيدان بالقيمة، والرسم على من يتحمّله', () => {
  const c = { status: 'PAID_OUT', amount: '800', check_kind: 'NORMAL', customer_id: 'c', endorsed_to_type: 'SUPPLIER', endorsed_to_id: 's' } as CheckDto;
  const deltas = (x: CheckDto, bearer: string) => endorsedReturnEffects(x, 20, bearer).map((e) => [e.kind, e.id, e.delta]);
  assert.deepEqual(deltas(c, 'COMPANY'), [['CUSTOMER', 'c', 800], ['SUPPLIER', 's', 800]]);
  assert.deepEqual(deltas(c, 'CUSTOMER'), [['CUSTOMER', 'c', 820], ['SUPPLIER', 's', 800]]);
  assert.deepEqual(deltas(c, 'SUPPLIER'), [['CUSTOMER', 'c', 800], ['SUPPLIER', 's', 780]]);
  assert.deepEqual(deltas({ ...c, endorsed_to_type: 'CUSTOMER', endorsed_to_id: 'd' }, ''), [['CUSTOMER', 'c', 800], ['CUSTOMER', 'd', -800]]);
  assert.deepEqual(deltas({ ...c, endorsed_to_type: 'CUSTOMER', endorsed_to_id: 'c' }, 'CUSTOMER'), [['CUSTOMER', 'c', 20]]);
  assert.deepEqual(deltas({ ...c, customer_id: null }, ''), []);
  assert.deepEqual(deltas({ ...c, status: 'RECEIVED' }, ''), []);
});
