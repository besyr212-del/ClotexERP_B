import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LOCAL_TESTS_OFF, openHrBranches } from '../scripts/testkit/hrBranch.js';

const TABLE = '/api/payroll/home-table';

test('C-110: جدول الرواتب في صفحة واحدة يطابق ملخص كل موظف بالعملات الثلاث', { skip: LOCAL_TESTS_OFF }, async () => {
  const hr = await openHrBranches();
  try {
    const at = '?year=2026&month=6';
    for (const [code, name, main] of [['TR', 'تركيا', 'TRY'], ['SY', 'سوريا', 'USD']] as const) {
      const br = await hr.branch(code, name, main);
      const ids: Record<string, string> = {};
      const boxes: Record<string, string> = {};
      for (const c of ['TRY', 'USD', 'SYP']) {
        boxes[c] = await br.box(`B-${c}`, 'CASH', c);
        ids[c] = (await br.employee({ fullName: `موظف ${c}`, hireDate: '2026-01-01', baseSalary: 1000, currencyCode: c })).id;
      }
      // صرف بالمسير الجماعي ومعه قسط: لا يبقى شيء
      const grouped = (await br.employee({ fullName: 'بالمسير', hireDate: '2026-01-01', baseSalary: 1000, currencyCode: main })).id;
      await br.admin.call('POST', `/api/payroll/employees/${grouped}/advance`, { cashboxId: boxes[main], amount: 200, advanceDate: '2026-06-01', installmentCount: 2, installmentStartMonth: 6, installmentStartYear: 2026 });
      await br.admin.call('POST', `/api/payroll/employees/${ids.USD}/advance`, { cashboxId: boxes.USD, amount: 150, advanceDate: '2026-06-01', installmentCount: 1, installmentStartMonth: 6, installmentStartYear: 2026 });
      const run = await br.admin.call('POST', '/api/payroll/runs', { periodMonth: 6, periodYear: 2026, currencyCode: main, lines: [{ employeeId: grouped, baseSalary: 1000, allowances: 0, deductions: 0 }] });
      await br.admin.call('POST', `/api/payroll/runs/${run.id}/apply-due-installments`, {});
      await br.admin.call('PATCH', `/api/payroll/runs/${run.id}/confirm`, {});
      await br.admin.call('PATCH', `/api/payroll/runs/${run.id}/mark-paid`, { cashboxId: boxes[main], paymentDate: '2026-06-30' });

      const t = await br.admin.call('GET', TABLE + at);
      assert.equal(t.rows.length, 4);
      for (const r of t.rows) {
        const s = await br.admin.call('GET', `/api/payroll/employees/${r.employeeId}/payroll-summary${at}`);
        assert.deepEqual(
          [r.currency, r.salary, r.netEntitlement, r.advancesDue, r.advancesSettled, r.paid, r.remaining],
          [s.currencyCode, s.baseOrComprehensive, s.netEntitlement, s.dueAdvancesTotal, s.alreadySettledAdvances, s.alreadyPaid, s.remainingPayable]);
      }
      const row = (id: string) => t.rows.find((r: any) => r.employeeId === id);
      assert.deepEqual([row(grouped).paid, row(grouped).advancesSettled, row(grouped).remaining], [900, 100, 0]);
      assert.deepEqual([row(ids.USD).advancesDue, row(ids.USD).remaining], [150, 850]);
      assert.deepEqual(t.totals.map((x: any) => x.currency), ['SYP', 'TRY', 'USD']);
      assert.equal(t.totals.find((x: any) => x.currency === 'SYP').remaining, 1000);
      assert.equal(t.totals.find((x: any) => x.currency === main).advances, main === 'USD' ? 250 : 100);

      await br.admin.refused('GET', `${TABLE}?year=2026&month=13`, undefined);
      await (await br.as(`no_${code}`, 'custom', ['attendance.manage'])).refused('GET', TABLE, undefined, 403);
    }
    assert.equal((await (await hr.branch('TR2', 'تركيا ٢', 'TRY')).admin.call('GET', TABLE)).rows.length, 0);
  } finally {
    await hr.close();
  }
});
