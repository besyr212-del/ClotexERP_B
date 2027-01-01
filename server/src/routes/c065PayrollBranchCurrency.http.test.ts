import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LOCAL_TESTS_OFF, openHrBranches } from '../scripts/testkit/hrBranch.js';

test('C-065: فرع مصر: موظف ومسير وسلفة ودفع من صندوق الجنيه كلها بالجنيه، وتركيا وسوريا كما كانتا', { skip: LOCAL_TESTS_OFF }, async () => {
  const hr = await openHrBranches();
  try {
    const { q } = hr;
    const eg = await hr.branch('EG', 'مصر', 'EGP');
    const box = await eg.box('EGP1', 'CASH');
    const rate = (r: number | null) => q("UPDATE exchange_rates SET exchange_rate_to_usd=COALESCE($2,exchange_rate_to_usd), is_active=$2::numeric IS NOT NULL WHERE company_id=$1 AND currency_code='EGP'", [eg.co, r]);
    await eg.admin.call('GET', '/api/exchange-rates');
    await rate(48);

    const a = await eg.employee({ hireDate: '2026-01-01' });
    assert.equal(a.currency_code, 'EGP', 'بلا عملة في الطلب: عملة الفرع');
    const b = await eg.employee({ hireDate: '2026-01-01', currencyCode: 'USD' });
    // تعديل بلا عملة لا يغيّر عملة محفوظة
    const kept = await eg.admin.call('PUT', `/api/payroll/employees/${b.id}`, { employeeCode: b.employee_code, fullName: 'مدير', baseSalary: 6000 });
    assert.equal(kept.currency_code, 'USD');

    const line = (e: { id: string }, n: number) => ({ employeeId: e.id, baseSalary: n, allowances: 0, deductions: 0 });
    const mixed = await eg.admin.refused('POST', '/api/payroll/runs', { periodMonth: 11, periodYear: 2026, lines: [line(a, 4800), line(b, 100)] });
    assert.match(mixed, /EGP، USD/);
    assert.equal((await q('SELECT count(*)::int n FROM payroll_runs WHERE company_id=$1', [eg.co]))[0].n, 0);

    const run = await eg.admin.call('POST', '/api/payroll/runs', { periodMonth: 11, periodYear: 2026, lines: [line(a, 4800)] });
    assert.deepEqual(await q('SELECT currency_code c, exchange_rate_to_usd::float r FROM payroll_runs WHERE id=$1', [run.id]), [{ c: 'EGP', r: 48 }]);
    await eg.admin.refused('PUT', `/api/payroll/runs/${run.id}`, { periodMonth: 11, periodYear: 2026, lines: [line(a, 1), line(b, 1)] });
    await eg.admin.call('PATCH', `/api/payroll/runs/${run.id}/confirm`, {});
    // الصندوق بعملة المسير: بلا سعر في الطلب
    await eg.admin.call('PATCH', `/api/payroll/runs/${run.id}/mark-paid`, { cashboxId: box });
    assert.equal(await eg.balance(box), 95200);

    await eg.admin.call('POST', `/api/payroll/employees/${a.id}/pay-salary`, { cashboxId: box, period: '2026-10', amount: 480, settleAdvances: false });
    assert.equal(await eg.balance(box), 94720);
    await eg.admin.call('POST', `/api/payroll/employees/${a.id}/advance`, { cashboxId: box, amount: 960 });
    assert.equal(await eg.balance(box), 93760);
    assert.deepEqual(await q('SELECT DISTINCT currency_code c FROM cashbox_movements WHERE company_id=$1', [eg.co]), [{ c: 'EGP' }]);
    assert.deepEqual(await q('SELECT DISTINCT currency_code c FROM payroll_employee_advances WHERE company_id=$1', [eg.co]), [{ c: 'EGP' }]);
    await hr.assertBalanced(eg.co);
    const gl = Object.fromEntries((await q('SELECT ga.code, sum(jl.debit-jl.credit)::float v FROM journal_lines jl JOIN gl_accounts ga ON ga.id=jl.gl_account_id WHERE jl.company_id=$1 GROUP BY 1', [eg.co])).map((r) => [r.code, r.v]));
    assert.equal(gl['2210'], 0, 'ذمة الرواتب صُفّيت');
    assert.equal(gl['6101'], 110, '4,800 و480 على 48');

    // بلا سعر للفرع: رفض برسالة، ولا رقم بديل
    await rate(null);
    const before = await eg.balance(box);
    for (const [path, body] of [
      [`/api/payroll/employees/${a.id}/pay-salary`, { cashboxId: box, period: '2026-09', amount: 480 }],
      [`/api/payroll/employees/${a.id}/advance`, { cashboxId: box, amount: 960 }],
      ['/api/payroll/runs', { periodMonth: 9, periodYear: 2026, lines: [line(a, 4800)] }],
    ] as const) assert.match(await eg.admin.refused('POST', path, body), /لا يوجد سعر صرف صالح لعملة EGP/);
    assert.equal(await eg.balance(box), before);

    for (const [code, name] of [['TR', 'تركيا'], ['SY', 'سوريا']]) {
      const br = await hr.branch(code, name, 'USD');
      const usd = await br.box(`USD-${code}`, 'CASH');
      const e = await br.employee({ hireDate: '2026-01-01', baseSalary: 900 });
      assert.equal(e.currency_code, 'USD');
      const r = await br.admin.call('POST', '/api/payroll/runs', { periodMonth: 11, periodYear: 2026, lines: [line(e, 900)] });
      assert.deepEqual(await q('SELECT currency_code c, exchange_rate_to_usd::float r FROM payroll_runs WHERE id=$1', [r.id]), [{ c: 'USD', r: 1 }]);
      await br.admin.call('PATCH', `/api/payroll/runs/${r.id}/confirm`, {});
      await br.admin.call('PATCH', `/api/payroll/runs/${r.id}/mark-paid`, { cashboxId: usd });
      assert.equal(await br.balance(usd), 99100);
      // راتب بالليرة من صندوق دولار: السعر المُرسَل يُستعمل كما كان
      const l = await br.employee({ hireDate: '2026-01-01', baseSalary: 4000, currencyCode: 'TRY' });
      await br.admin.call('POST', `/api/payroll/employees/${l.id}/pay-salary`, { cashboxId: usd, period: '2026-11', amount: 4000, exchangeRateToUsd: 40 });
      assert.equal(await br.balance(usd), 99000);
      await hr.assertBalanced(br.co);
    }
  } finally {
    await hr.close();
  }
});
