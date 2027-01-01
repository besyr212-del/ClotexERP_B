import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LOCAL_TESTS_OFF, openHrBranches } from '../scripts/testkit/hrBranch.js';

test('C-070: الراتب والسلفة والمسير لا تُصرف من خزينة الشيكات، ولو بطلب مباشر', { skip: LOCAL_TESTS_OFF }, async () => {
  const hr = await openHrBranches();
  try {
    const { q } = hr;
    const eg = await hr.branch('EG', 'مصر', 'EGP');
    const checks = await eg.box('CHK', 'CHECKS'), wallet = await eg.box('WAL', 'WALLET');
    const e = await eg.employee({ hireDate: '2026-01-01' });
    const { admin } = eg;
    const run = await admin.call('POST', '/api/payroll/runs', { periodMonth: 11, periodYear: 2026, lines: [{ employeeId: e.id, baseSalary: 500 }] });
    await admin.call('PATCH', `/api/payroll/runs/${run.id}/confirm`, {});
    const adv = await admin.call('POST', '/api/payroll/advances', { employeeId: e.id, amount: 100 });
    await admin.call('POST', `/api/payroll/advances/${adv.id}/approve`, {});
    const state = async () => JSON.stringify([await eg.balance(checks), await q('SELECT status FROM payroll_runs ORDER BY id'), await q('SELECT status FROM payroll_employee_advances ORDER BY id'), await q('SELECT count(*) FROM journal_entries'), await q('SELECT count(*) FROM cashbox_movements')]);
    const paths = (cashboxId: string) => [
      ['PATCH', `/api/payroll/runs/${run.id}/mark-paid`, { cashboxId }],
      ['POST', `/api/payroll/advances/${adv.id}/disburse`, { cashboxId }],
      ['POST', `/api/payroll/employees/${e.id}/advance`, { cashboxId, amount: 50 }],
      ['POST', `/api/payroll/employees/${e.id}/pay-salary`, { cashboxId, period: '2026-10', amount: 50, settleAdvances: false }],
    ] as const;
    const before = await state();
    for (const [m, path, body] of paths(checks)) assert.match(await admin.refused(m, path, body), /خزينة الشيكات/);
    assert.match(await admin.refused('POST', `/api/payroll/employees/${e.id}/pay-salary`, { cashboxId: wallet, bankCashboxId: checks, bankAmount: 20, period: '2026-10', amount: 50, settleAdvances: false }), /خزينة الشيكات/, 'ولا كحساب تحويل');
    assert.equal(await state(), before, 'الرفض بلا أي أثر');
    for (const [m, path, body] of paths(wallet)) await admin.call(m, path, body);
    await hr.assertBalanced(eg.co);
  } finally {
    await hr.close();
  }
});
