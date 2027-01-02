import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LOCAL_TESTS_OFF, openHrBranches } from '../scripts/testkit/hrBranch.js';

test('C-094: رواتب وسلف فرع مصر بالجنيه تُرحّل بالجنيه مباشرة، والمسير القديم بالدولار يُقفل بالدولار، ومنع اختلاف عملة الصندوق', { skip: LOCAL_TESTS_OFF }, async () => {
  const hr = await openHrBranches();
  try {
    const { q } = hr;
    const eg = await hr.branch('EG', 'مصر', 'EGP');
    const egpCash = await eg.box('EG-CASH-EGP', 'CASH');
    const egpBank = await eg.box('EG-BANK-EGP', 'BANK');
    const usdCash = await eg.box('EG-CASH-USD', 'CASH', 'USD');

    // حتى مع وجود سعر صرف نشط 50 لعملة EGP، قيود الرواتب والسلف بالجنيه في مصر لا تُقسم عليه
    await eg.admin.call('GET', '/api/exchange-rates');
    await q(
      "UPDATE exchange_rates SET exchange_rate_to_usd=50, is_active=true WHERE company_id=$1 AND currency_code='EGP'",
      [eg.co],
    );

    const empEgp = await eg.employee({
      hireDate: '2026-01-01',
      baseSalary: 10000,
      payMode: 'SPLIT',
      bankCashboxId: egpBank,
      bankAccountNo: 'ACC-EG-01',
      splitBankAmount: 4000,
    });
    assert.equal(empEgp.currency_code, 'EGP');

    const empUsd = await eg.employee({
      hireDate: '2026-01-01',
      baseSalary: 1200,
      currencyCode: 'USD',
    });
    assert.equal(empUsd.currency_code, 'USD');

    // 1) رفض اختلاف عملة الراتب/السلفة عن عملة الصندوق في فرع مصر مع ذكر العملتين وبلا أي حركة
    const mismatchAdvMsg = await eg.admin.refused('POST', `/api/payroll/employees/${empEgp.id}/advance`, {
      cashboxId: usdCash,
      amount: 1500,
    });
    assert.match(mismatchAdvMsg, /EGP/);
    assert.match(mismatchAdvMsg, /USD/);
    assert.equal(await eg.balance(usdCash), 100000);
    assert.equal(
      (await q('SELECT count(*)::int n FROM payroll_employee_advances WHERE company_id=$1', [eg.co]))[0].n,
      0,
    );

    const mismatchPayMsg = await eg.admin.refused('POST', `/api/payroll/employees/${empEgp.id}/pay-salary`, {
      cashboxId: usdCash,
      period: '2026-06',
      amount: 5000,
    });
    assert.match(mismatchPayMsg, /EGP/);
    assert.match(mismatchPayMsg, /USD/);

    const mismatchUsdEmpMsg = await eg.admin.refused('POST', `/api/payroll/employees/${empUsd.id}/pay-salary`, {
      cashboxId: egpCash,
      period: '2026-06',
      amount: 1200,
    });
    assert.match(mismatchUsdEmpMsg, /USD/);
    assert.match(mismatchUsdEmpMsg, /EGP/);
    assert.equal(await eg.balance(egpCash), 100000);

    // 2) صرف سلفة بالجنيه في مصر: السند يُحفظ usd_converted=false وamount_usd=0 والقيد بعملة EGP
    const advCreated = await eg.admin.call('POST', `/api/payroll/employees/${empEgp.id}/advance`, {
      cashboxId: egpCash,
      amount: 2000,
      advanceDate: '2026-07-05',
    });
    assert.equal(advCreated.status, 'DISBURSED');
    assert.equal(await eg.balance(egpCash), 98000);

    const advVoucherRows = await q(
      'SELECT currency_code, usd_converted, amount::float AS amt, amount_usd::float AS amt_usd, exchange_rate_to_usd::float AS rate FROM vouchers WHERE id=$1',
      [advCreated.voucher_id],
    );
    assert.deepEqual(advVoucherRows, [
      { currency_code: 'EGP', usd_converted: false, amt: 2000, amt_usd: 0, rate: 1 },
    ]);

    const advGlLines = await q(
      `SELECT ga.code, jl.debit::float AS dr, jl.credit::float AS cr, jl.currency_code AS ccy
         FROM journal_entries je
         JOIN journal_lines jl ON jl.entry_id = je.id AND jl.company_id = je.company_id
         JOIN gl_accounts ga ON ga.id = jl.gl_account_id
        WHERE je.company_id=$1 AND je.source_type='VOUCHER' AND je.source_id=$2
        ORDER BY jl.line_no`,
      [eg.co, advCreated.voucher_id],
    );
    assert.deepEqual(advGlLines, [
      { code: '2990', dr: 2000, cr: 0, ccy: 'EGP' },
      { code: '1101', dr: 0, cr: 2000, ccy: 'EGP' },
    ]);

    // إلغاء صرف السلفة يعكس قيد EGP وحركة الصندوق بدقة إلى الصفر، ثم إعادة الصرف لتسويتها في الراتب
    await eg.admin.call('POST', `/api/payroll/advances/${advCreated.id}/reverse-disbursement`, {
      reason: 'اختبار عكس صرف السلفة بالجنيه',
    });
    assert.equal(await eg.balance(egpCash), 100000);
    const reDisb = await eg.admin.call('POST', `/api/payroll/advances/${advCreated.id}/disburse`, {
      cashboxId: egpCash,
      paymentDate: '2026-07-06',
    });
    assert.equal(reDisb.status, 'DISBURSED');
    assert.equal(await eg.balance(egpCash), 98000);

    // 3) تعطيل سعر الصرف EGP للتأكد أن مصر لا تطلب سعراً لعملتها الأصلية في المسير ولا في دفع الراتب مع تسوية السلفة
    await q("UPDATE exchange_rates SET is_active=false WHERE company_id=$1 AND currency_code='EGP'", [eg.co]);

    // pay-salary مع تسوية السلفة (راتب 10,000 - سلفة 2,000 = صافي مدفوع 8,000 مقسم: بنك 4,000 ونقد 4,000)
    const paidEmp = await eg.admin.call('POST', `/api/payroll/employees/${empEgp.id}/pay-salary`, {
      cashboxId: egpCash,
      bankCashboxId: egpBank,
      bankAmount: 4000,
      period: '2026-07',
      amount: 8000,
      settleAdvances: true,
    });
    assert.equal(await eg.balance(egpCash), 94000);
    assert.equal(await eg.balance(egpBank), 96000);

    const empRunAccrual = await q(
      `SELECT ga.code, jl.debit::float AS dr, jl.credit::float AS cr, jl.currency_code AS ccy
         FROM journal_entries je
         JOIN journal_lines jl ON jl.entry_id = je.id AND jl.company_id = je.company_id
         JOIN gl_accounts ga ON ga.id = jl.gl_account_id
        WHERE je.company_id=$1 AND je.source_type='PAYROLL_ACCRUAL' AND je.source_id=$2
        ORDER BY jl.line_no`,
      [eg.co, paidEmp.id],
    );
    assert.deepEqual(empRunAccrual, [
      { code: '6101', dr: 10000, cr: 0, ccy: 'EGP' },
      { code: '2210', dr: 0, cr: 10000, ccy: 'EGP' },
    ]);

    const empRunPay = await q(
      `SELECT ga.code, jl.debit::float AS dr, jl.credit::float AS cr, jl.currency_code AS ccy
         FROM journal_entries je
         JOIN journal_lines jl ON jl.entry_id = je.id AND jl.company_id = je.company_id
         JOIN gl_accounts ga ON ga.id = jl.gl_account_id
        WHERE je.company_id=$1 AND je.source_type='PAYROLL_PAYMENT' AND je.source_id=$2
        ORDER BY ga.code`,
      [eg.co, paidEmp.id],
    );
    assert.deepEqual(empRunPay, [
      { code: '1101', dr: 0, cr: 4000, ccy: 'EGP' },
      { code: '1102', dr: 0, cr: 4000, ccy: 'EGP' },
      { code: '2210', dr: 10000, cr: 0, ccy: 'EGP' },
      { code: '2990', dr: 0, cr: 2000, ccy: 'EGP' },
    ]);

    // 4) مسير جماعي جديد بالجنيه (نقد + بنك) ثم عكسه يعيد كل شيء إلى الصفر
    const newRun = await eg.admin.call('POST', '/api/payroll/runs', {
      periodMonth: 8,
      periodYear: 2026,
      lines: [{ employeeId: empEgp.id, baseSalary: 10000, allowances: 0, deductions: 0 }],
    });
    await eg.admin.call('PATCH', `/api/payroll/runs/${newRun.id}/confirm`, {});

    // رفض دفع مسير EGP من بنك USD
    const usdBank = await eg.box('EG-BANK-USD', 'BANK', 'USD');
    const mismatchRunBank = await eg.admin.refused('PATCH', `/api/payroll/runs/${newRun.id}/mark-paid`, {
      cashboxId: egpCash,
      bankCashboxId: usdBank,
    });
    assert.match(mismatchRunBank, /EGP/);
    assert.match(mismatchRunBank, /USD/);

    await eg.admin.call('PATCH', `/api/payroll/runs/${newRun.id}/mark-paid`, {
      cashboxId: egpCash,
      bankCashboxId: egpBank,
    });
    assert.equal(await eg.balance(egpCash), 88000);
    assert.equal(await eg.balance(egpBank), 92000);

    await eg.admin.call('POST', `/api/payroll/runs/${newRun.id}/reverse`, {
      reason: 'اختبار عكس مسير مصر بالجنيه',
    });
    assert.equal(await eg.balance(egpCash), 94000);
    assert.equal(await eg.balance(egpBank), 96000);

    // 5) مسير قديم معتمد قبل التحديث (قيد الاستحقاق مرحّل بالدولار على سعر 50): الدفع يتبع عملة استحقاقه (USD) فيقفل 2210 على الصفر
    await q("UPDATE exchange_rates SET exchange_rate_to_usd=50, is_active=true WHERE company_id=$1 AND currency_code='EGP'", [eg.co]);
    const legacyRun = await eg.admin.call('POST', '/api/payroll/runs', {
      periodMonth: 9,
      periodYear: 2026,
      lines: [{ employeeId: empEgp.id, baseSalary: 5000, allowances: 0, deductions: 0 }],
    });
    await eg.admin.call('PATCH', `/api/payroll/runs/${legacyRun.id}/confirm`, {});
    // محاكاة مسير معتمد قبل التحديث: تحويل قيد استحقاقه وسعره المحفوظ إلى USD @ 50 (100 USD)
    await q(`UPDATE payroll_runs SET exchange_rate_to_usd=50 WHERE id=$1`, [legacyRun.id]);
    await q(
      `UPDATE journal_lines
          SET currency_code='USD',
              debit = CASE WHEN debit > 0 THEN 100 ELSE 0 END,
              credit = CASE WHEN credit > 0 THEN 100 ELSE 0 END
        WHERE company_id=$1
          AND entry_id IN (SELECT id FROM journal_entries WHERE company_id=$1 AND source_type='PAYROLL_ACCRUAL' AND source_id=$2)`,
      [eg.co, legacyRun.id],
    );

    await eg.admin.call('PATCH', `/api/payroll/runs/${legacyRun.id}/mark-paid`, {
      cashboxId: egpCash,
      bankCashboxId: egpBank,
    });
    assert.equal(await eg.balance(egpCash), 93000); // 1000 نقد
    assert.equal(await eg.balance(egpBank), 92000); // 4000 بنك

    const legacyPayLines = await q(
      `SELECT ga.code, jl.debit::float AS dr, jl.credit::float AS cr, jl.currency_code AS ccy
         FROM journal_entries je
         JOIN journal_lines jl ON jl.entry_id = je.id AND jl.company_id = je.company_id
         JOIN gl_accounts ga ON ga.id = jl.gl_account_id
        WHERE je.company_id=$1 AND je.source_type='PAYROLL_PAYMENT' AND je.source_id=$2
        ORDER BY ga.code`,
      [eg.co, legacyRun.id],
    );
    assert.deepEqual(legacyPayLines, [
      { code: '1101', dr: 0, cr: 20, ccy: 'USD' },
      { code: '1102', dr: 0, cr: 80, ccy: 'USD' },
      { code: '2210', dr: 100, cr: 0, ccy: 'USD' },
    ]);

    // تحقق أن 2210 مقفل على الصفر لكل عملة (EGP و USD)
    const pay2210ByCcy = await q(
      `SELECT jl.currency_code AS ccy, round(sum(jl.debit - jl.credit), 2)::float AS net
         FROM journal_lines jl
         JOIN gl_accounts ga ON ga.id = jl.gl_account_id
        WHERE jl.company_id=$1 AND ga.code='2210'
        GROUP BY 1 ORDER BY 1`,
      [eg.co],
    );
    assert.deepEqual(pay2210ByCcy, [
      { ccy: 'EGP', net: 0 },
      { ccy: 'USD', net: 0 },
    ]);

    // عكس المسير القديم يعكس قيود USD وحركات الصناديق بدقة
    await eg.admin.call('POST', `/api/payroll/runs/${legacyRun.id}/reverse`, {
      reason: 'اختبار عكس مسير قديم بالدولار',
    });
    assert.equal(await eg.balance(egpCash), 94000);
    assert.equal(await eg.balance(egpBank), 96000);

    // 6) موظف راتبه بالدولار في فرع مصر يُصرف من صندوق الدولار ويُرحّل بالدولار
    const usdEmpPaid = await eg.admin.call('POST', `/api/payroll/employees/${empUsd.id}/pay-salary`, {
      cashboxId: usdCash,
      period: '2026-10',
      amount: 1200,
      settleAdvances: false,
    });
    assert.equal(await eg.balance(usdCash), 98800);
    const usdEmpAccrual = await q(
      `SELECT DISTINCT jl.currency_code AS ccy, sum(jl.debit)::float AS dr
         FROM journal_entries je
         JOIN journal_lines jl ON jl.entry_id = je.id AND jl.company_id = je.company_id
        WHERE je.company_id=$1 AND je.source_type='PAYROLL_ACCRUAL' AND je.source_id=$2
        GROUP BY 1`,
      [eg.co, usdEmpPaid.id],
    );
    assert.deepEqual(usdEmpAccrual, [{ ccy: 'USD', dr: 1200 }]);

    await hr.assertBalanced(eg.co);

    // 7) سوريا وتركيا لم تتغيرا: رواتب وسلف USD وTRY تُرحّل بالدولار كما كانت
    for (const [code, name] of [['SY', 'سوريا'], ['TR', 'تركيا']] as const) {
      const br = await hr.branch(code, name, 'USD');
      const boxUsd = await br.box(`${code}-USD`, 'CASH', 'USD');
      const empTry = await br.employee({ hireDate: '2026-01-01', baseSalary: 4000, currencyCode: 'TRY' });
      const paidTry = await br.admin.call('POST', `/api/payroll/employees/${empTry.id}/pay-salary`, {
        cashboxId: boxUsd,
        period: '2026-10',
        amount: 4000,
        exchangeRateToUsd: 40,
        settleAdvances: false,
      });
      assert.equal(await br.balance(boxUsd), 99900);
      const tryGl = await q(
        `SELECT DISTINCT jl.currency_code AS ccy, sum(jl.debit)::float AS dr
           FROM journal_entries je
           JOIN journal_lines jl ON jl.entry_id = je.id AND jl.company_id = je.company_id
          WHERE je.company_id=$1 AND je.source_type='PAYROLL_ACCRUAL' AND je.source_id=$2
          GROUP BY 1`,
        [br.co, paidTry.id],
      );
      assert.deepEqual(tryGl, [{ ccy: 'USD', dr: 100 }]);
      await hr.assertBalanced(br.co);
    }
  } finally {
    await hr.close();
  }
});
