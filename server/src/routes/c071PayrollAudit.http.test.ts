import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LOCAL_TESTS_OFF, openHrBranches } from '../scripts/testkit/hrBranch.js';

test('C-071: سجل التدقيق يعيد حقائق مفهومة بلا معرّفات، ضمن الشركة، ولمن يرى الرواتب فقط', { skip: LOCAL_TESTS_OFF }, async () => {
  const hr = await openHrBranches();
  try {
    const tr = await hr.branch('TR', 'تركيا', 'USD'), sy = await hr.branch('SY', 'سوريا', 'USD');
    const { admin } = tr;
    const e = await tr.employee({ hireDate: '2026-01-01' });
    const name = (await hr.q('SELECT full_name n FROM payroll_employees WHERE id=$1', [e.id]))[0].n;
    await admin.call('POST', `/api/payroll/employees/${e.id}/wage-changes`, { changeType: 'ADJUSTMENT', effectiveFrom: '2026-10-01', newWage: 777, reason: 'زيادة' });
    await admin.call('PUT', '/api/attendance/status', { employeeId: e.id, date: '2026-11-25', statusCode: 'SICK', reason: 'تقرير' });
    const run = await admin.call('POST', '/api/payroll/runs', { periodMonth: 11, periodYear: 2026, lines: [{ employeeId: e.id, baseSalary: 30 }] });
    await admin.call('PATCH', `/api/payroll/runs/${run.id}/confirm`, {});
    await admin.call('PATCH', `/api/payroll/runs/${run.id}/mark-paid`, { cashboxId: await tr.box('C', 'CASH', 'USD', 1000) });
    await admin.call('POST', `/api/payroll/runs/${run.id}/reverse`, { reason: 'خطأ' });
    await hr.q("INSERT INTO audit_logs(company_id, action, entity_type, entity_id, details) VALUES ($1,'SOMETHING_NEW','payroll_employee',$2,$3)", [tr.co, e.id, JSON.stringify({ secretField: e.id, reason: e.id })]);

    const body = (await admin.raw('GET', '/api/payroll/audit-log')).body;
    const list = JSON.parse(body).data as Array<Record<string, unknown>>;
    const of = (action: string) => list.find((x) => x.action === action)!;
    assert.ok(!body.includes(e.id) && !body.includes(run.id) && !body.includes('secretField') && !body.includes('details'));
    const wage = of('PAYROLL_EMPLOYEE_WAGE_CHANGE_RECORDED');
    assert.deepEqual([wage.employeeName, wage.after, wage.currency, wage.effectiveFrom, wage.reason, wage.userName], [name, 777, 'USD', '2026-10-01', 'زيادة', 'adm_TR']);
    assert.equal(typeof wage.before, 'number');
    const day = of('ATTENDANCE_STATUS_SET');
    assert.deepEqual([day.employeeName, day.date, day.statusCode, day.reason], [name, '2026-11-25', 'SICK', 'تقرير']);
    const rev = of('PAYROLL_RUN_REVERSED');
    assert.deepEqual([rev.employeeName, rev.documentNo, rev.amount, rev.currency, rev.period, rev.reason], [name, run.payroll_no, 30, 'USD', '11/2026', 'خطأ']);
    assert.deepEqual([of('OTHER').employeeName, of('OTHER').reason], [name, null]);
    assert.ok((await hr.q("SELECT details d FROM audit_logs WHERE action='SOMETHING_NEW'"))[0].d.secretField, 'الأصل باقٍ في القاعدة');

    assert.ok(!(await sy.admin.raw('GET', '/api/payroll/audit-log')).body.includes(name));
    const clerk = await tr.as('clerk', 'custom', ['attendance.view', 'attendance.manage', 'attendance.review']);
    await clerk.refused('GET', '/api/payroll/audit-log', undefined, 403);
  } finally {
    await hr.close();
  }
});
