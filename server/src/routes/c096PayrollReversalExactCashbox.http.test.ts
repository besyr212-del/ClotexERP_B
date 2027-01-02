import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LOCAL_TESTS_OFF, openHrBranches } from '../scripts/testkit/hrBranch.js';

test('C-096: reversePayrollCashOut reverses exact original disbursement movements across rate changes, split cash+bank (different and same box), Egypt new/legacy, and double-reverse guard', { skip: LOCAL_TESTS_OFF }, async () => {
  const hr = await openHrBranches();
  try {
    const { q } = hr;

    // 1) تركيا: مسير 4,000 ليرة اعتُمد على 40، ثم صار سعر الفرع 50، ودُفع من صندوق دولار (-80 USD) ثم عُكس -> الصندوق يعود +80 USD للرصيد الأصلي تماماً
    const tr = await hr.branch('TR', 'فرع تركيا', 'USD');
    const trUsdCash = await tr.box('TR-CASH-USD', 'CASH', 'USD');
    const trUsdBank1 = await tr.box('TR-BANK-USD-1', 'BANK', 'USD');
    const trUsdBank2 = await tr.box('TR-BANK-USD-2', 'BANK', 'USD');
    await tr.admin.call('GET', '/api/exchange-rates');
    await q(
      `INSERT INTO exchange_rates (company_id, currency_code, currency_name_ar, exchange_rate_to_usd, is_active)
       VALUES ($1, 'TRY', 'ليرة تركية', 40, true)
       ON CONFLICT (company_id, currency_code)
       DO UPDATE SET exchange_rate_to_usd = 40, is_active = true`,
      [tr.co],
    );

    const emp1 = await tr.employee({ hireDate: '2026-01-01', baseSalary: 4000, currencyCode: 'TRY' });
    const run1 = await tr.admin.call('POST', '/api/payroll/runs', {
      periodMonth: 8,
      periodYear: 2026,
      lines: [{ employeeId: emp1.id, baseSalary: 4000, allowances: 0, deductions: 0 }],
    });
    await tr.admin.call('PATCH', `/api/payroll/runs/${run1.id}/confirm`, {});
    await q("UPDATE exchange_rates SET exchange_rate_to_usd=50 WHERE company_id=$1 AND currency_code='TRY'", [tr.co]);

    const cashStart = await tr.balance(trUsdCash);
    await tr.admin.call('PATCH', `/api/payroll/runs/${run1.id}/mark-paid`, {
      cashboxId: trUsdCash,
      paymentDate: '2026-08-31',
    });
    assert.equal(await tr.balance(trUsdCash), cashStart - 80);

    // تغيّر السعر مرة أخرى إلى 60 قبل العكس: يجب أن يعكس الحركة الأصلية (+80) لا سعر المسير (100) ولا سعر اليوم (66.67)
    await q("UPDATE exchange_rates SET exchange_rate_to_usd=60 WHERE company_id=$1 AND currency_code='TRY'", [tr.co]);
    await tr.admin.call('POST', `/api/payroll/runs/${run1.id}/reverse`, { reason: 'عكس مسير تركيا للتحقق' });
    assert.equal(await tr.balance(trUsdCash), cashStart);

    // ضغط مكرر / إعادة محاولة العكس: رفض 400 وبلا حركة ثانية
    await tr.admin.refused('POST', `/api/payroll/runs/${run1.id}/reverse`, { reason: 'محاولة عكس ثانية' }, 400);
    assert.equal(await tr.balance(trUsdCash), cashStart);
    const run1InMovs = await q(
      `SELECT amount::float AS amt, currency_code AS ccy, amount_usd::float AS usd
         FROM cashbox_movements
        WHERE company_id=$1 AND source_type='PAYROLL_RUN' AND source_id=$2 AND direction='IN'`,
      [tr.co, run1.id],
    );
    assert.deepEqual(run1InMovs, [{ amt: 80, ccy: 'USD', usd: 80 }]);

    // 2أ) نقد + بنك في صندوقين مختلفين (2,500 ليرة نقد + 1,500 ليرة بنك) اعتُمد على 40 ودُفع على 50 (-50 و -30) ثم عُكس
    await q("UPDATE exchange_rates SET exchange_rate_to_usd=40 WHERE company_id=$1 AND currency_code='TRY'", [tr.co]);
    const empSplitDiff = await tr.employee({
      hireDate: '2026-01-01',
      baseSalary: 4000,
      currencyCode: 'TRY',
      payMode: 'SPLIT',
      bankCashboxId: trUsdBank1,
      bankAccountNo: 'TR-IBAN-1',
      splitBankAmount: 1500,
    });
    const run2 = await tr.admin.call('POST', '/api/payroll/runs', {
      periodMonth: 9,
      periodYear: 2026,
      lines: [{ employeeId: empSplitDiff.id, baseSalary: 4000, allowances: 0, deductions: 0 }],
    });
    await tr.admin.call('PATCH', `/api/payroll/runs/${run2.id}/confirm`, {});
    await q("UPDATE exchange_rates SET exchange_rate_to_usd=50 WHERE company_id=$1 AND currency_code='TRY'", [tr.co]);

    const c2Start = await tr.balance(trUsdCash);
    const b1Start = await tr.balance(trUsdBank1);
    await tr.admin.call('PATCH', `/api/payroll/runs/${run2.id}/mark-paid`, {
      cashboxId: trUsdCash,
      bankCashboxId: trUsdBank1,
      paymentDate: '2026-09-30',
    });
    assert.equal(await tr.balance(trUsdCash), c2Start - 50);
    assert.equal(await tr.balance(trUsdBank1), b1Start - 30);

    await tr.admin.call('POST', `/api/payroll/runs/${run2.id}/reverse`, { reason: 'عكس مسير مقسم بصندوقين' });
    assert.equal(await tr.balance(trUsdCash), c2Start);
    assert.equal(await tr.balance(trUsdBank1), b1Start);

    // 2ب) نقد + بنك من الصندوق نفسه (3,000 ليرة + 1,000 ليرة كلاهما من trUsdBank2): يجب عكس الحركتين (-60 و -20 -> +60 و +20) دون تكرار إحداهما
    await q("UPDATE exchange_rates SET exchange_rate_to_usd=40 WHERE company_id=$1 AND currency_code='TRY'", [tr.co]);
    const empSplitSame = await tr.employee({
      hireDate: '2026-01-01',
      baseSalary: 4000,
      currencyCode: 'TRY',
      payMode: 'SPLIT',
      bankCashboxId: trUsdBank2,
      bankAccountNo: 'TR-IBAN-2',
      splitBankAmount: 1000,
    });
    const run3 = await tr.admin.call('POST', '/api/payroll/runs', {
      periodMonth: 10,
      periodYear: 2026,
      lines: [{ employeeId: empSplitSame.id, baseSalary: 4000, allowances: 0, deductions: 0 }],
    });
    await tr.admin.call('PATCH', `/api/payroll/runs/${run3.id}/confirm`, {});
    await q("UPDATE exchange_rates SET exchange_rate_to_usd=50 WHERE company_id=$1 AND currency_code='TRY'", [tr.co]);

    const b2Start = await tr.balance(trUsdBank2);
    await tr.admin.call('PATCH', `/api/payroll/runs/${run3.id}/mark-paid`, {
      cashboxId: trUsdBank2,
      bankCashboxId: trUsdBank2,
      paymentDate: '2026-10-31',
    });
    assert.equal(await tr.balance(trUsdBank2), b2Start - 80);

    await tr.admin.call('POST', `/api/payroll/runs/${run3.id}/reverse`, { reason: 'عكس مسير مقسم على نفس الحساب' });
    assert.equal(await tr.balance(trUsdBank2), b2Start);
    const sameBoxInMovs = await q(
      `SELECT amount::float AS amt FROM cashbox_movements
        WHERE company_id=$1 AND cashbox_id=$2 AND source_type='PAYROLL_RUN' AND source_id=$3 AND direction='IN'
        ORDER BY amount DESC`,
      [tr.co, trUsdBank2, run3.id],
    );
    assert.deepEqual(sameBoxInMovs, [{ amt: 60 }, { amt: 20 }]);

    // 3) مصر الجديدة (EGP غير محوّل) ومصر القديمة (EGP محوّل للدولار بسعر 48)
    const eg = await hr.branch('EG', 'فرع مصر', 'EGP');
    const egCash = await eg.box('EG-CASH-EGP', 'CASH', 'EGP');
    await eg.admin.call('GET', '/api/exchange-rates');
    await q(
      `INSERT INTO exchange_rates (company_id, currency_code, currency_name_ar, exchange_rate_to_usd, is_active)
       VALUES ($1, 'EGP', 'جنيه مصري', 50, true)
       ON CONFLICT (company_id, currency_code)
       DO UPDATE SET exchange_rate_to_usd = 50, is_active = true`,
      [eg.co],
    );
    const egEmp = await eg.employee({ hireDate: '2026-01-01', baseSalary: 4800 });
    const egStart = await eg.balance(egCash);

    // مصر الجديدة
    const egNewRun = await eg.admin.call('POST', '/api/payroll/runs', {
      periodMonth: 11,
      periodYear: 2026,
      lines: [{ employeeId: egEmp.id, baseSalary: 4800, allowances: 0, deductions: 0 }],
    });
    await eg.admin.call('PATCH', `/api/payroll/runs/${egNewRun.id}/confirm`, {});
    await eg.admin.call('PATCH', `/api/payroll/runs/${egNewRun.id}/mark-paid`, { cashboxId: egCash, paymentDate: '2026-11-30' });
    assert.equal(await eg.balance(egCash), egStart - 4800);
    await eg.admin.call('POST', `/api/payroll/runs/${egNewRun.id}/reverse`, { reason: 'عكس مسير مصر الجديد' });
    assert.equal(await eg.balance(egCash), egStart);
    const egNewIn = await q(
      `SELECT amount::float AS amt, currency_code AS ccy, amount_usd::float AS usd, exchange_rate_to_usd::float AS rate
         FROM cashbox_movements WHERE company_id=$1 AND source_type='PAYROLL_RUN' AND source_id=$2 AND direction='IN'`,
      [eg.co, egNewRun.id],
    );
    assert.deepEqual(egNewIn, [{ amt: 4800, ccy: 'EGP', usd: 0, rate: 1 }]);

    // مصر القديمة (استحقاق وصرف بسعر 48 -> amount_usd=100)
    const egOldRun = await eg.admin.call('POST', '/api/payroll/runs', {
      periodMonth: 12,
      periodYear: 2026,
      lines: [{ employeeId: egEmp.id, baseSalary: 4800, allowances: 0, deductions: 0 }],
    });
    await eg.admin.call('PATCH', `/api/payroll/runs/${egOldRun.id}/confirm`, {});
    await q(`UPDATE payroll_runs SET exchange_rate_to_usd = 48 WHERE id=$1 AND company_id=$2`, [egOldRun.id, eg.co]);
    await q(
      `UPDATE journal_lines jl
          SET debit = CASE WHEN jl.debit > 0 THEN 100 ELSE 0 END,
              credit = CASE WHEN jl.credit > 0 THEN 100 ELSE 0 END,
              currency_code = 'USD'
         FROM journal_entries je
        WHERE jl.entry_id = je.id AND je.company_id=$1 AND je.source_type='PAYROLL_ACCRUAL' AND je.source_id=$2`,
      [eg.co, egOldRun.id],
    );
    await eg.admin.call('PATCH', `/api/payroll/runs/${egOldRun.id}/mark-paid`, { cashboxId: egCash, paymentDate: '2026-12-31' });
    assert.equal(await eg.balance(egCash), egStart - 4800);
    await eg.admin.call('POST', `/api/payroll/runs/${egOldRun.id}/reverse`, { reason: 'عكس مسير مصر القديم' });
    assert.equal(await eg.balance(egCash), egStart);
    const egOldIn = await q(
      `SELECT amount::float AS amt, currency_code AS ccy, amount_usd::float AS usd, exchange_rate_to_usd::float AS rate
         FROM cashbox_movements WHERE company_id=$1 AND source_type='PAYROLL_RUN' AND source_id=$2 AND direction='IN'`,
      [eg.co, egOldRun.id],
    );
    assert.deepEqual(egOldIn, [{ amt: 4800, ccy: 'EGP', usd: 100, rate: 48 }]);
  } finally {
    await hr.close();
  }
});
