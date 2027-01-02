import assert from 'node:assert/strict';
import { test } from 'node:test';
import { refreshPartnerPickListRows } from './usePartnerPickList.js';
import type { PartnerAccount } from './api/partnerAccountsApi.js';

const mkPartner = (id: string, code: string, name: string): PartnerAccount =>
  ({ id, code, name, is_active: true }) as unknown as PartnerAccount;

test('C-093: refreshing partner accounts on tab return adds newly created partners and preserves selected partner without clearing form state', async () => {
  const p1 = mkPartner('p1', 'PR-01', 'شريك أول');
  const p2 = mkPartner('p2', 'PR-02', 'شريك جديد');

  // 1) شريك جديد أُضيف في تبويب آخر يظهر عند تحديث القائمة
  const afterNew = await refreshPartnerPickListRows([p1], '', async () => [p1, p2]);
  assert.deepEqual(afterNew.map((p) => p.id), ['p1', 'p2']);

  // 2) إذا كان المستخدم قد اختار شريكاً عُطّل في التبويب الآخر، يبقى الشريك المختار ظاهراً ولا يُفرّغ الاختيار
  const afterDeactivateSelected = await refreshPartnerPickListRows([p1], 'p1', async () => [p2]);
  assert.deepEqual(afterDeactivateSelected.map((p) => p.id), ['p2', 'p1']);

  // 3) عند فشل الجلب (مثل عدم وجود صلاحية) تبقى القائمة كما هي بلا استثناء
  const afterForbidden = await refreshPartnerPickListRows([p1], 'p1', async () => {
    throw new Error('FORBIDDEN');
  });
  assert.deepEqual(afterForbidden.map((p) => p.id), ['p1']);
});
