import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LOCAL_TESTS_OFF, openHrBranches } from '../scripts/testkit/hrBranch.js';

test('C-094 (item 2): Syria & Turkey mark-paid uses payment-day branch rate (matching 60bfbb59), while Egypt legacy USD-accrued run closes 2210 to zero', { skip: LOCAL_TESTS_OFF }, async () => {
  const hr = await openHrBranches();
  try {
    const { q } = hr;

    // 1) تركيا (USD default): مسير 4,000 ليرة اعتُمد على سعر 40، ثم صار سعر الفرع 50، ودُفع من صندوق دولار بلا سعر مُرسَل -> الصندوق -80 دولاراً والقيد 80
    const tr = await hr.branch('TR', 'فرع تركيا', 'USD');
    const trUsdCash = await tr.box('TR-CASH-USD', 'CASH', 'USD');
    await tr.admin.call('GET', '/api/exchange-rates');
    await q(
      `INSERT INTO exchange_rates (company_id, currency_code, currency_name_ar, exchange_rate_to_usd, is_active)
       VALUES ($1, 'TRY', 'ليرة تركية', 40, true)
       ON CONFLICT (company_id, currency_code)
       DO UPDATE SET exchange_rate_to_usd = 40, is_active = true`,
      [tr.co],
    );
    const trEmp = await tr.employee({
      hireDate: '2026-01-01',
      baseSalary: 4000,
      currencyCode: 'TRY',
    });
    const trRun = await tr.admin.call('POST', '/api/payroll/runs', {
      periodMonth: 11,
      periodYear: 2026,
      lines: [{ employeeId: trEmp.id, baseSalary: 4000, allowances: 0, deductions: 0 }],
    });
    await tr.admin.call('PATCH', `/api/payroll/runs/${trRun.id}/confirm`, {});

    // تغيّر سعر الليرة في الفرع إلى 50 يوم الدفع
    await q(
      "UPDATE exchange_rates SET exchange_rate_to_usd=50, is_active=true WHERE company_id=$1 AND currency_code='TRY'",
      [tr.co],
    );
    const trBefore = await tr.balance(trUsdCash);
    await tr.admin.call('PATCH', `/api/payroll/runs/${trRun.id}/mark-paid`, {
      cashboxId: trUsdCash,
      paymentDate: '2026-11-30',
    });
    const trAfter = await tr.balance(trUsdCash);
    assert.equal(Math.round((trAfter - trBefore) * 100) / 100, -80);

    const trPayLines = await q(
      `SELECT ga.code, jl.debit::float AS dr, jl.credit::float AS cr, jl.currency_code AS ccy
         FROM journal_entries je
         JOIN journal_lines jl ON jl.entry_id = je.id AND jl.company_id = je.company_id
         JOIN gl_accounts ga ON ga.id = jl.gl_account_id
        WHERE je.company_id=$1 AND je.source_type='PAYROLL_PAYMENT' AND je.source_id=$2
        ORDER BY jl.line_no`,
      [tr.co, trRun.id],
    );
    assert.deepEqual(trPayLines, [
      { code: '2210', dr: 80, cr: 0, ccy: 'USD' },
      { code: '1101', dr: 0, cr: 80, ccy: 'USD' },
    ]);

    // 2) سوريا (USD default): مسير 1,400,000 ليرة سورية اعتُمد على 14,000، ثم صار السعر 17,500، ودُفع من صندوق دولار بلا سعر مُرسَل -> الصندوق -80 دولاراً والقيد 80
    const sy = await hr.branch('SY', 'فرع سوريا', 'USD');
    const syUsdCash = await sy.box('SY-CASH-USD', 'CASH', 'USD');
    await sy.admin.call('GET', '/api/exchange-rates');
    await q(
      `INSERT INTO exchange_rates (company_id, currency_code, currency_name_ar, exchange_rate_to_usd, is_active)
       VALUES ($1, 'SYP', 'ليرة سورية', 14000, true)
       ON CONFLICT (company_id, currency_code)
       DO UPDATE SET exchange_rate_to_usd = 14000, is_active = true`,
      [sy.co],
    );
    const syEmp = await sy.employee({
      hireDate: '2026-01-01',
      baseSalary: 1400000,
      currencyCode: 'SYP',
    });
    const syRun = await sy.admin.call('POST', '/api/payroll/runs', {
      periodMonth: 11,
      periodYear: 2026,
      lines: [{ employeeId: syEmp.id, baseSalary: 1400000, allowances: 0, deductions: 0 }],
    });
    await sy.admin.call('PATCH', `/api/payroll/runs/${syRun.id}/confirm`, {});

    await q(
      "UPDATE exchange_rates SET exchange_rate_to_usd=17500, is_active=true WHERE company_id=$1 AND currency_code='SYP'",
      [sy.co],
    );
    const syBefore = await sy.balance(syUsdCash);
    await sy.admin.call('PATCH', `/api/payroll/runs/${syRun.id}/mark-paid`, {
      cashboxId: syUsdCash,
      paymentDate: '2026-11-30',
    });
    const syAfter = await sy.balance(syUsdCash);
    assert.equal(Math.round((syAfter - syBefore) * 100) / 100, -80);

    const syPayLines = await q(
      `SELECT ga.code, jl.debit::float AS dr, jl.credit::float AS cr, jl.currency_code AS ccy
         FROM journal_entries je
         JOIN journal_lines jl ON jl.entry_id = je.id AND jl.company_id = je.company_id
         JOIN gl_accounts ga ON ga.id = jl.gl_account_id
        WHERE je.company_id=$1 AND je.source_type='PAYROLL_PAYMENT' AND je.source_id=$2
        ORDER BY jl.line_no`,
      [sy.co, syRun.id],
    );
    assert.deepEqual(syPayLines, [
      { code: '2210', dr: 80, cr: 0, ccy: 'USD' },
      { code: '1101', dr: 0, cr: 80, ccy: 'USD' },
    ]);

    // 3) مصر القديمة بالدولار: مسير 4,800 جنيه محفوظ بسعر 48 وقيد استحقاقه القديم بالدولار (100 USD) -> عند الدفع بسعر فرع 50 يُقفل 2210 إلى 0 تماماً
    const eg = await hr.branch('EG', 'فرع مصر', 'EGP');
    const egEgpCash = await eg.box('EG-CASH-EGP', 'CASH', 'EGP');
    await eg.admin.call('GET', '/api/exchange-rates');
    await q(
      `INSERT INTO exchange_rates (company_id, currency_code, currency_name_ar, exchange_rate_to_usd, is_active)
       VALUES ($1, 'EGP', 'جنيه مصري', 50, true)
       ON CONFLICT (company_id, currency_code)
       DO UPDATE SET exchange_rate_to_usd = 50, is_active = true`,
      [eg.co],
    );
    const egEmp = await eg.employee({
      hireDate: '2026-01-01',
      baseSalary: 4800,
    });
    const egLegacyRun = await eg.admin.call('POST', '/api/payroll/runs', {
      periodMonth: 10,
      periodYear: 2026,
      lines: [{ employeeId: egEmp.id, baseSalary: 4800, allowances: 0, deductions: 0 }],
    });
    await eg.admin.call('PATCH', `/api/payroll/runs/${egLegacyRun.id}/confirm`, {});
    // محاكاة مسير مصري قديم اعتُمد قبل C-094 بسعر 48 وترحّل استحقاقه بالدولار (100 USD)
    await q(
      `UPDATE payroll_runs SET exchange_rate_to_usd = 48 WHERE id=$1 AND company_id=$2`,
      [egLegacyRun.id, eg.co],
    );
    await q(
      `UPDATE journal_lines jl
          SET debit = CASE WHEN jl.debit > 0 THEN 100 ELSE 0 END,
              credit = CASE WHEN jl.credit > 0 THEN 100 ELSE 0 END,
              currency_code = 'USD'
         FROM journal_entries je
        WHERE jl.entry_id = je.id AND je.company_id=$1 AND je.source_type='PAYROLL_ACCRUAL' AND je.source_id=$2`,
      [eg.co, egLegacyRun.id],
    );

    const egBefore = await eg.balance(egEgpCash);
    await eg.admin.call('PATCH', `/api/payroll/runs/${egLegacyRun.id}/mark-paid`, {
      cashboxId: egEgpCash,
      paymentDate: '2026-10-31',
    });
    const egAfter = await eg.balance(egEgpCash);
    assert.equal(Math.round((egAfter - egBefore) * 100) / 100, -4800);

    const eg2210 = await q(
      `SELECT COALESCE(SUM(jl.debit - jl.credit), 0)::float AS net, jl.currency_code AS ccy
         FROM journal_entries je
         JOIN journal_lines jl ON jl.entry_id = je.id AND jl.company_id = je.company_id
         JOIN gl_accounts ga ON ga.id = jl.gl_account_id
        WHERE je.company_id=$1 AND ga.code='2210'
        GROUP BY jl.currency_code`,
      [eg.co],
    );
    assert.deepEqual(eg2210, [{ net: 0, ccy: 'USD' }]);
  } finally {
    await hr.close();
  }
});
