import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LOCAL_TESTS_OFF, openHrBranches } from '../scripts/testkit/hrBranch.js';

test('C-098: تأكيد المسير الجماعي يقيّد الاستحقاق شاملاً أقساط السلف (total_net + runAdvAmt) ليُقفل 2210 على الصفر في مصر وسوريا وتركيا وعند الإلغاء والعكس والمسير التاريخي', { skip: LOCAL_TESTS_OFF }, async () => {
  const hr = await openHrBranches();
  try {
    const { q } = hr;

    const glNet = async (companyId: string, code: string) => {
      const r = await q(
        `SELECT COALESCE(SUM(jl.debit - jl.credit), 0)::float AS net
           FROM journal_lines jl
           JOIN journal_entries je ON je.id = jl.entry_id AND je.status='POSTED'
           JOIN gl_accounts ga ON ga.id = jl.gl_account_id
          WHERE jl.company_id=$1 AND ga.code=$2`,
        [companyId, code],
      );
      return Math.round(Number(r[0]?.net ?? 0) * 100) / 100;
    };

    const verifyBranchScenario = async (code: string, name: string, defaultCcy: 'EGP' | 'USD') => {
      const br = await hr.branch(code, name, defaultCcy);
      const box = await br.box(`${code}-CASH`, 'CASH', defaultCcy);
      const emp1 = await br.employee({ hireDate: '2026-01-01', baseSalary: 1000, currencyCode: defaultCcy });
      const emp2 = await br.employee({ hireDate: '2026-01-01', baseSalary: 800, currencyCode: defaultCcy });

      // صرف سلفة 200 على قسطين (قسط 100 في شهر 2026-06 وقسط 100 في 2026-07) -> حساب 2990 مدين بـ 200
      const adv = await br.admin.call('POST', `/api/payroll/employees/${emp1.id}/advance`, {
        cashboxId: box,
        amount: 200,
        advanceDate: '2026-06-01',
        installmentCount: 2,
        installmentStartMonth: 6,
        installmentStartYear: 2026,
      });
      assert.equal(adv.status, 'DISBURSED');
      const boxAfterAdv = await br.balance(box);
      assert.equal(await glNet(br.co, '2990'), 200);

      // (أ) مسير بموظف واحد (راتب 1,000 وقسط 100 -> total_net=900) يُعتمد ثم يُلغى قبل الدفع: كل الحسابات تعود لما قبل المسير والقسط يبقى PENDING
      const runCancel = await br.admin.call('POST', '/api/payroll/runs', {
        periodMonth: 6,
        periodYear: 2026,
        lines: [{ employeeId: emp1.id, baseSalary: 1000, allowances: 0, deductions: 0 }],
      });
      const appCancel = await br.admin.call('POST', `/api/payroll/runs/${runCancel.id}/apply-due-installments`, {});
      assert.equal(appCancel.installments, 1);
      assert.equal(appCancel.totalAmount, 100);

      await br.admin.call('PATCH', `/api/payroll/runs/${runCancel.id}/confirm`, {});
      assert.equal(Number((await q('SELECT total_net FROM payroll_runs WHERE id=$1', [runCancel.id]))[0].total_net), 900, 'total_net في جدول المسير لا يتغير');
      assert.equal(await glNet(br.co, '6101'), 1000, `[${code}] مصروف الرواتب عند الاعتماد = 1,000`);
      assert.equal(await glNet(br.co, '2210'), -1000, `[${code}] رواتب مستحقة 2210 دائنة بـ 1,000`);

      await br.admin.call('PATCH', `/api/payroll/runs/${runCancel.id}/cancel`, { reason: 'تجربة إلغاء' });
      assert.equal((await q("SELECT details->>'reason' AS r FROM audit_logs WHERE action='PAYROLL_RUN_CANCELLED' AND entity_id=$1", [runCancel.id]))[0]?.r, 'تجربة إلغاء');
      assert.equal(await glNet(br.co, '6101'), 0);
      assert.equal(await glNet(br.co, '2210'), 0);
      assert.equal(await glNet(br.co, '2990'), 200);
      assert.equal(await br.balance(box), boxAfterAdv);
      const instAfterCancel = (await q('SELECT status, paid_amount::float AS paid FROM advance_installments WHERE advance_id=$1 AND due_month=6', [adv.id]))[0];
      assert.deepEqual(instAfterCancel, { status: 'PENDING', paid: 0 });

      // (ب) مسير بموظف واحد (راتب 1,000 وقسط 100): اعتماد + دفع -> مصروف 1,000، صندوق -900، 2990 ينقص 100 (200 -> 100)، و2210 = 0 تماماً
      const runPaid = await br.admin.call('POST', '/api/payroll/runs', {
        periodMonth: 6,
        periodYear: 2026,
        lines: [{ employeeId: emp1.id, baseSalary: 1000, allowances: 0, deductions: 0 }],
      });
      await br.admin.call('POST', `/api/payroll/runs/${runPaid.id}/apply-due-installments`, {});
      await br.admin.call('PATCH', `/api/payroll/runs/${runPaid.id}/confirm`, {});
      await br.admin.call('PATCH', `/api/payroll/runs/${runPaid.id}/mark-paid`, {
        cashboxId: box,
        paymentDate: '2026-06-30',
      });

      assert.equal(await glNet(br.co, '6101'), 1000, `[${code}] مصروف الرواتب 1,000`);
      assert.equal(await br.balance(box), boxAfterAdv - 900, `[${code}] الصندوق -900`);
      assert.equal(await glNet(br.co, '2990'), 100, `[${code}] سلف الموظفين 2990 نقصت 100`);
      assert.equal(await glNet(br.co, '2210'), 0, `[${code}] رواتب مستحقة 2210 = صفر تماماً`);

      // C-119: القسط خُصم في المسير الجماعي، فلا يبقى «باقياً للصرف» ولا يُدفع نقداً من الدفع الفردي
      const afterBulk = await br.admin.call('GET', `/api/payroll/employees/${emp1.id}/payroll-summary?year=2026&month=6`);
      assert.equal(afterBulk.alreadyPaid, 900);
      assert.equal(afterBulk.alreadySettledAdvances, 100);
      assert.equal(afterBulk.netEntitlement - 1000, afterBulk.remainingPayable, `[${code}] لا يبقى للموظف إلا ما زاد عن 1,000`);

      // عكس المسير المدفوع يعيد كل الحسابات والصندوق إلى ما قبل المسير ويعيد القسط PENDING غير مدفوع
      await br.admin.call('POST', `/api/payroll/runs/${runPaid.id}/reverse`, { reason: 'اختبار عكس مسير مع قسط سلفة' });
      assert.equal(await glNet(br.co, '6101'), 0);
      assert.equal(await glNet(br.co, '2210'), 0);
      assert.equal(await glNet(br.co, '2990'), 200);
      assert.equal(await br.balance(box), boxAfterAdv);
      const instAfterRev = (await q('SELECT status, paid_amount::float AS paid FROM advance_installments WHERE advance_id=$1 AND due_month=6', [adv.id]))[0];
      assert.deepEqual(instAfterRev, { status: 'PENDING', paid: 0 });

      // (ج) مسير من موظفين أحدهما فقط عليه قسط (1,000 مع قسط 100 + 800 بلا قسط => مصروف 1,800، صندوق -1,700، 2990 ينقص 100، و2210 = 0)
      const runTwo = await br.admin.call('POST', '/api/payroll/runs', {
        periodMonth: 6,
        periodYear: 2026,
        lines: [
          { employeeId: emp1.id, baseSalary: 1000, allowances: 0, deductions: 0 },
          { employeeId: emp2.id, baseSalary: 800, allowances: 0, deductions: 0 },
        ],
      });
      const appTwo = await br.admin.call('POST', `/api/payroll/runs/${runTwo.id}/apply-due-installments`, {});
      assert.equal(appTwo.installments, 1);
      await br.admin.call('PATCH', `/api/payroll/runs/${runTwo.id}/confirm`, {});
      assert.equal(Number((await q('SELECT total_net FROM payroll_runs WHERE id=$1', [runTwo.id]))[0].total_net), 1700);
      await br.admin.call('PATCH', `/api/payroll/runs/${runTwo.id}/mark-paid`, {
        cashboxId: box,
        paymentDate: '2026-06-30',
      });
      assert.equal(await glNet(br.co, '6101'), 1800, `[${code}] مصروف الموظفَين 1,800`);
      assert.equal(await br.balance(box), boxAfterAdv - 1700, `[${code}] الصندوق -1,700`);
      assert.equal(await glNet(br.co, '2990'), 100, `[${code}] 2990 نقص 100`);
      assert.equal(await glNet(br.co, '2210'), 0, `[${code}] 2210 = 0`);

      // (د) مسير بلا أقساط: لا يتغير سلوكه (مصروف 800، صندوق -800، 2210 = 0)
      const runNoInst = await br.admin.call('POST', '/api/payroll/runs', {
        periodMonth: 7,
        periodYear: 2026,
        lines: [{ employeeId: emp2.id, baseSalary: 800, allowances: 0, deductions: 0 }],
      });
      await br.admin.call('PATCH', `/api/payroll/runs/${runNoInst.id}/confirm`, {});
      await br.admin.call('PATCH', `/api/payroll/runs/${runNoInst.id}/mark-paid`, {
        cashboxId: box,
        paymentDate: '2026-07-31',
      });
      assert.equal(await glNet(br.co, '6101'), 2600);
      assert.equal(await glNet(br.co, '2210'), 0);

      return { br, box, emp1, advId: adv.id };
    };

    // فحص مصر (EGP) وسوريا (USD) وتركيا (USD)
    await verifyBranchScenario('EG', 'فرع مصر', 'EGP');
    const syCtx = await verifyBranchScenario('SY', 'فرع سوريا', 'USD');
    await verifyBranchScenario('TR', 'فرع تركيا', 'USD');

    // (هـ) مسير اعتُمد قبل التحديث (قيد الاستحقاق التاريخي سُجّل بـ 900 فقط، مع القسط الثاني 100 من السلفة نفسها في 2026-07) ودُفع بعد التحديث: يُدفع كما اليوم دون تعديل قيده التاريخي
    const runHist = await syCtx.br.admin.call('POST', '/api/payroll/runs', {
      periodMonth: 7,
      periodYear: 2026,
      lines: [{ employeeId: syCtx.emp1.id, baseSalary: 1000, allowances: 0, deductions: 0 }],
    });
    const appHist = await syCtx.br.admin.call('POST', `/api/payroll/runs/${runHist.id}/apply-due-installments`, {});
    assert.equal(appHist.installments, 1);
    await syCtx.br.admin.call('PATCH', `/api/payroll/runs/${runHist.id}/confirm`, {});

    // محاكاة قيد استحقاق قديم كُتب بـ 900 فقط قبل التحديث
    await q(
      `UPDATE journal_lines jl
          SET debit = CASE WHEN jl.debit > 0 THEN 900 ELSE 0 END,
              credit = CASE WHEN jl.credit > 0 THEN 900 ELSE 0 END
         FROM journal_entries je
        WHERE jl.entry_id = je.id AND je.company_id=$1 AND je.source_type='PAYROLL_ACCRUAL' AND je.source_id=$2`,
      [syCtx.br.co, runHist.id],
    );

    const boxBeforeHistPay = await syCtx.br.balance(syCtx.box);
    await syCtx.br.admin.call('PATCH', `/api/payroll/runs/${runHist.id}/mark-paid`, {
      cashboxId: syCtx.box,
      paymentDate: '2026-07-31',
    });
    assert.equal(await syCtx.br.balance(syCtx.box), boxBeforeHistPay - 900);
    const histAccrualRows = await q(
      `SELECT jl.debit::float AS dr, jl.credit::float AS cr
         FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
        WHERE je.company_id=$1 AND je.source_type='PAYROLL_ACCRUAL' AND je.source_id=$2
        ORDER BY jl.line_no`,
      [syCtx.br.co, runHist.id],
    );
    assert.deepEqual(histAccrualRows, [{ dr: 900, cr: 0 }, { dr: 0, cr: 900 }], 'قيد الاستحقاق التاريخي لا يُعدَّل');
    assert.equal((await q('SELECT status FROM advance_installments WHERE advance_id=$1 AND due_month=7', [syCtx.advId]))[0].status, 'PAID');

    // (و) تركيا بعملة TRY (محولة إلى الدولار في الأستاذ بسعر الفرع 40): راتب 40,000 ليرة وقسط 4,000 ليرة => مصروف 1,000 USD، صندوق -900 USD، 2990 ينقص 100 USD، و2210 = 0 USD
    const trTry = await hr.branch('TR2', 'فرع تركيا ليرة', 'USD');
    const trUsdBox = await trTry.box('TR2-USD', 'CASH', 'USD');
    await trTry.admin.call('GET', '/api/exchange-rates');
    await q(
      `INSERT INTO exchange_rates (company_id, currency_code, currency_name_ar, exchange_rate_to_usd, is_active)
       VALUES ($1, 'TRY', 'ليرة تركية', 40, true)
       ON CONFLICT (company_id, currency_code)
       DO UPDATE SET exchange_rate_to_usd = 40, is_active = true`,
      [trTry.co],
    );
    const trEmp = await trTry.employee({ hireDate: '2026-01-01', baseSalary: 40000, currencyCode: 'TRY' });
    await trTry.admin.call('POST', `/api/payroll/employees/${trEmp.id}/advance`, {
      cashboxId: trUsdBox,
      amount: 8000,
      advanceDate: '2026-09-01',
      installmentCount: 2,
      installmentStartMonth: 9,
      installmentStartYear: 2026,
    });
    assert.equal(await glNet(trTry.co, '2990'), 200);
    const trBoxAfterAdv = await trTry.balance(trUsdBox);

    const trRun = await trTry.admin.call('POST', '/api/payroll/runs', {
      periodMonth: 9,
      periodYear: 2026,
      lines: [{ employeeId: trEmp.id, baseSalary: 40000, allowances: 0, deductions: 0 }],
    });
    const trApp = await trTry.admin.call('POST', `/api/payroll/runs/${trRun.id}/apply-due-installments`, {});
    assert.equal(trApp.totalAmount, 4000);
    await trTry.admin.call('PATCH', `/api/payroll/runs/${trRun.id}/confirm`, {});
    await trTry.admin.call('PATCH', `/api/payroll/runs/${trRun.id}/mark-paid`, {
      cashboxId: trUsdBox,
      paymentDate: '2026-09-30',
    });
    assert.equal(await glNet(trTry.co, '6101'), 1000);
    assert.equal(await trTry.balance(trUsdBox), trBoxAfterAdv - 900);
    assert.equal(await glNet(trTry.co, '2990'), 100);
    assert.equal(await glNet(trTry.co, '2210'), 0);
  } finally {
    await hr.close();
  }
});
