import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LOCAL_TESTS_OFF, openHrBranches } from '../scripts/testkit/hrBranch.js';

test('C-066: الأساسي والبدلات نفسها في كل شهر، والأشهر القديمة تحتفظ ببدلاتها بعد الزيادة', { skip: LOCAL_TESTS_OFF }, async () => {
  const hr = await openHrBranches();
  try {
    const { q } = hr;
    const eg = await hr.branch('EG', 'مصر', 'EGP');
    const { admin } = eg;
    const wage = async (id: string, year: number, month: number) => {
      const w = (await admin.call('GET', `/api/attendance/monthly-detail?employeeId=${id}&year=${year}&month=${month}`)).detail.wage;
      return [w.effectiveComprehensive, w.basic, w.transport, w.other, w.allowancesSource];
    };
    const body = { baseSalary: 6000, transportAllowance: 300, otherAllowances: 200, baseSharePercent: 80, hireDate: '2026-01-01' };
    const a = await eg.employee(body);
    assert.equal(Number(a.basic_wage), 4400);
    assert.deepEqual((await q('SELECT components c FROM employee_wage_rule_history WHERE employee_id=$1', [a.id]))[0].c, { basic: 4400, transport: 300, other: 200, regularity: 385, quality: 715 });
    assert.deepEqual(await wage(a.id, 2026, 12), [6000, 4400, 300, 200, 'RECORD']);

    // لقطة شهر معتمد قبل الزيادة
    await q("INSERT INTO monthly_attendance_reviews(company_id,employee_id,period_year,period_month,status,snapshot) VALUES ($1,$2,2026,10,'APPROVED','{\"frozen\":1}'::jsonb)", [eg.co, a.id]);
    await admin.call('POST', `/api/payroll/employees/${a.id}/wage-changes`, { changeType: 'ANNUAL_INCREASE', effectiveFrom: '2027-01-01', newWage: 6300 });
    assert.deepEqual(await wage(a.id, 2026, 12), [6000, 4400, 300, 200, 'RECORD'], 'ديسمبر بعد زيادة يناير');
    assert.deepEqual(await wage(a.id, 2027, 1), [6300, 4640, 300, 200, 'RECORD']);
    assert.deepEqual((await q("SELECT snapshot s FROM monthly_attendance_reviews WHERE employee_id=$1", [a.id]))[0].s, { frozen: 1 }, 'اللقطة المعتمدة لا تتغير');

    // سجل قديم بلا مكوّنات: بدلات الملف الحالي مع علامة، ولا تُصفَّر
    await q("UPDATE employee_wage_rule_history SET components=NULL WHERE employee_id=$1 AND effective_from < '2027-01-01'", [a.id]);
    assert.deepEqual(await wage(a.id, 2026, 12), [6000, 4400, 300, 200, 'CURRENT_FILE']);
    // وبدلات الملف أكبر من أجر ذلك الشهر: غير معروفة
    await q("UPDATE employee_wage_rule_history SET base_salary=400 WHERE employee_id=$1 AND effective_from < '2027-01-01'", [a.id]);
    assert.deepEqual(await wage(a.id, 2026, 12), [400, 320, 0, 0, 'UNKNOWN']);

    // تعديل الملف: كل سجل جديد بمكوّناته، ولو تغيّرت البدلات وحدها
    const b = await eg.employee(body);
    const put = (extra: object) => admin.call('PUT', `/api/payroll/employees/${b.id}`, { employeeCode: b.employee_code, fullName: b.full_name, ...body, ...extra });
    const records = async () => (await q('SELECT base_salary::float w, components->>\'transport\' t FROM employee_wage_rule_history WHERE employee_id=$1 ORDER BY created_at, effective_from', [b.id])).map((r) => `${r.w}/${r.t}`).sort();
    await put({ phone: '1' });
    assert.deepEqual(await records(), ['6000/300'], 'بلا تغيير أجر لا سجل جديد');
    await put({ transportAllowance: 400 });
    await put({ transportAllowance: 400, baseSalary: 7000 });
    assert.deepEqual(await records(), ['6000/300', '6000/400', '7000/400']);

    // قبل C-066: زيادة مسجلة ببدلات قديمة، ثم عُدّلت البدلات في الملف بلا سجل. الشهر الساري من الملف، والأقدم من سجله
    const d = await eg.employee(body);
    await admin.call('POST', `/api/payroll/employees/${d.id}/wage-changes`, { changeType: 'ANNUAL_INCREASE', effectiveFrom: '2026-06-01', newWage: 7000 });
    await q('UPDATE payroll_employees SET transport_allowance=500 WHERE id=$1', [d.id]);
    assert.deepEqual(await wage(d.id, 2026, 12), [7000, 5040, 500, 200, 'RECORD']);
    assert.deepEqual(await wage(d.id, 2026, 5), [6000, 4400, 300, 200, 'RECORD']);

    // الاستيراد
    await admin.call('POST', '/api/payroll/runs/import-excel', { departmentLabel: 'ق', periodMonth: 11, periodYear: 2026, currencyCode: 'EGP', exchangeRateToUsd: 50, fileName: 'f.xlsx', employeesOnly: true,
      rows: [{ employeeCode: '77', fullName: 'مستورد', baseSalary: 4000, comprehensiveWage: 5000, totalEntitlements: 5000, totalDeductions: 0, finalNet: 5000, hireDate: '2026-02-01' }] });
    const imp = (await q("SELECT h.components c FROM employee_wage_rule_history h JOIN payroll_employees e ON e.id=h.employee_id WHERE e.fingerprint_code='77' AND e.company_id=$1", [eg.co]))[0].c;
    assert.equal(imp.basic + imp.regularity + imp.quality, 5000);
    assert.equal(imp.basic, 4000);
    assert.equal((await q('SELECT count(*)::int n FROM employee_wage_rule_history WHERE company_id=$1 AND components IS NULL', [eg.co]))[0].n, 1, 'إلا السجل الذي أُفرغ هنا عمداً');
  } finally {
    await hr.close();
  }
});
