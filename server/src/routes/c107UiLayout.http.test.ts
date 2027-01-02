import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LOCAL_TESTS_OFF, openHrBranches } from '../scripts/testkit/hrBranch.js';

test('C-107: كل مستخدم يحفظ الشكل الجديد أو القديم لنفسه، وتخطيط المالك لا يتأثر', { skip: LOCAL_TESTS_OFF }, async () => {
  const hr = await openHrBranches();
  try {
    const eg = await hr.branch('EG', 'مصر', 'EGP');
    const ui = '/api/dashboard-layout/ui';
    const none = { ui_home: null, ui_hr: null, ui_warehouse: null, ui_accountant: null, ui_pricing: null };
    const viewer = await eg.as('viewer', 'viewer');
    const custom = await eg.as('custom', 'viewer');
    await hr.q("UPDATE users SET perm_mode='CUSTOM' WHERE id=$1", [custom.id]);
    await hr.q("INSERT INTO user_permission_grants(user_id,company_id,permission_code) VALUES ($1,$2,'p:customers.view')", [custom.id, eg.co]);

    assert.deepEqual(await eg.admin.call('GET', ui), none);
    await eg.admin.raw('PUT', '/api/dashboard-layout', { widgets: [{ id: 'card.customers', visible: false }] });
    const before = await eg.admin.call('GET', '/api/dashboard-layout');
    for (const u of [eg.admin, viewer, custom]) {
      assert.equal((await u.raw('PUT', `${ui}/ui_hr`, { layout: 'old' })).statusCode, 200);
      assert.deepEqual(await u.call('GET', ui), { ...none, ui_hr: 'old' });
    }
    assert.equal((await viewer.raw('PUT', `${ui}/ui_hr`, { layout: 'new' })).statusCode, 200);
    assert.deepEqual(await viewer.call('GET', ui), { ...none, ui_hr: 'new' });
    assert.deepEqual(await custom.call('GET', ui), { ...none, ui_hr: 'old' }, 'اختيار غيره لم يتغير');
    assert.deepEqual(await eg.admin.call('GET', '/api/dashboard-layout'), before);

    await eg.admin.refused('PUT', `${ui}/owner`, { layout: 'old' });
    await eg.admin.refused('PUT', `${ui}/ui_landing`, { layout: 'old' });
    await eg.admin.refused('PUT', `${ui}/ui_hr`, { layout: 'x' });
    await eg.admin.refused('PUT', `${ui}/ui_hr`, { layout: 'old', userId: viewer.id });
  } finally {
    await hr.close();
  }
});
