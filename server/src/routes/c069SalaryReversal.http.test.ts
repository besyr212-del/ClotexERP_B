import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LOCAL_TESTS_OFF, openHrBranches } from '../scripts/testkit/hrBranch.js';

test('C-069: عكس دفعة الراتب بسبب إلزامي، وتبقى في السجل ملغاة وخارج المجاميع', { skip: LOCAL_TESTS_OFF }, async () => {
  const hr = await openHrBranches();
  try {
    const tr = await hr.branch('TR', 'تركيا', 'USD');
    const other = await hr.branch('SY', 'سوريا', 'USD');
    const { admin } = tr;
    const [a, b] = [await tr.employee({}), await tr.employee({})];
    const cash = await tr.box('C', 'CASH', 'USD', 1000);
    const before = await tr.balance(cash);
    const pay = async (employeeId: string, amount: number, month: number) => {
      const run = await admin.call('POST', '/api/payroll/runs', { periodMonth: month, periodYear: 2026, lines: [{ employeeId, baseSalary: amount }] });
      await admin.call('PATCH', `/api/payroll/runs/${run.id}/confirm`, {});
      await admin.call('PATCH', `/api/payroll/runs/${run.id}/mark-paid`, { cashboxId: cash });
      return run.id as string;
    };
    const log = async (who = admin) => (await who.raw('GET', '/api/payroll/salary-log')).json();
    await pay(a.id, 100, 10);
    const run = await pay(b.id, 30, 11);
    assert.deepEqual((await log()).totalsByCurrency, { USD: 130 });
    assert.equal(await tr.balance(cash), before - 130);

    for (const body of [{}, { reason: '' }, { reason: '  ab ' }]) assert.match(await admin.refused('POST', `/api/payroll/runs/${run}/reverse`, body), /سبب/);
    await other.admin.refused('POST', `/api/payroll/runs/${run}/reverse`, { reason: 'خطأ' }, 404);
    assert.equal(await tr.balance(cash), before - 130, 'الرفض لا يحرك مالاً');

    await admin.call('POST', `/api/payroll/runs/${run}/reverse`, { reason: 'دُفع بالخطأ' });
    assert.equal(await tr.balance(cash), before - 100);
    await admin.refused('POST', `/api/payroll/runs/${run}/reverse`, { reason: 'مرة ثانية' });

    // مسير أُلغي قبل الدفع لا يظهر هنا
    const draft = await admin.call('POST', '/api/payroll/runs', { periodMonth: 9, periodYear: 2026, lines: [{ employeeId: a.id, baseSalary: 7 }] });
    await hr.q("UPDATE payroll_runs SET status='CANCELLED' WHERE id=$1", [draft.id]);

    const l = await log();
    assert.deepEqual([l.total, l.activeTotal, l.totalsByCurrency], [2, 1, { USD: 100 }]);
    const row = l.data.find((r: { payroll_run_id: string }) => r.payroll_run_id === run);
    assert.deepEqual([Number(row.net_salary), row.reversal_reason, row.reversed_by, Boolean(row.reversed_at), row.run_employees], [30, 'دُفع بالخطأ', 'adm_TR', true, 1]);
    assert.equal(l.data.find((r: { payroll_run_id: string }) => r.payroll_run_id !== run).reversed_at, null);
    assert.equal((await log(other.admin)).total, 0);
    await hr.assertBalanced(tr.co);
  } finally {
    await hr.close();
  }
});
