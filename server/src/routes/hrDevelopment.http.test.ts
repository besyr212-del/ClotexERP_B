import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

/** تطوير HR: حقول الموظف، بنية الأجر، تغيير الأجر المؤرخ، الإجازة المعتمدة، كشف الشهر، المراجعة، تقسيم الصرف، أقساط السلف. */
test('hr development: wage structure, dated wage change, leave approval, month detail, split disbursement, installments', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'hr_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) await db.query(await readFile(new URL(file, dir), 'utf8'));
    let sp = 0;
    const fakeClient = {
      query: (sql: string, params?: unknown[]) => {
        const t = String(sql).trim().toUpperCase();
        if (t === 'BEGIN' || t.startsWith('BEGIN ')) return db.query(`SAVEPOINT sp${++sp}`);
        if (t === 'COMMIT') return db.query(`RELEASE SAVEPOINT sp${sp--}`);
        if (t === 'ROLLBACK') return db.query(`ROLLBACK TO SAVEPOINT sp${sp--}`);
        return db.query(sql, params);
      },
      release: () => undefined, on: () => undefined,
    };
    setPoolOverrideForTests({ connect: async () => fakeClient, query: (sql: string, params?: unknown[]) => db.query(sql, params), on: () => undefined });
    const q = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows;

    const co = randomUUID(), adm = randomUUID(), cashbox = randomUUID(), bank = randomUUID(), notBank = randomUUID();
    await q("INSERT INTO companies(id,code,name,is_active) VALUES ($1,'A','فرع',true)", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,'adm','x','admin',true)", [adm, co]);
    await q("INSERT INTO cashboxes(id,company_id,code,name,currency_code,current_balance,account_kind) VALUES ($1,$4,'C1','الصندوق','USD',100000,'CASH'),($2,$4,'B1','بنك سوريا','USD',100000,'BANK'),($3,$4,'W1','محفظة','USD',0,'WALLET')", [cashbox, bank, notBank, co]);
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(fakeClient as never, co, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    const { signAuthToken } = await import('../middleware/auth.js');
    const { buildApp } = await import('../app.js');
    const app = await buildApp();
    const tok = (perms: string[], role = 'admin') => signAuthToken({ sub: adm, companyId: co, username: 'adm', role, permissions: perms, isPlatformAdmin: false });
    const call = (method: 'GET' | 'POST' | 'PUT' | 'PATCH', path: string, payload?: unknown, token = tok([])) =>
      app.inject({ method, url: path, headers: { authorization: `Bearer ${token}` }, payload: payload as never });

    // ───── ملف الموظف: حقول جديدة + بنية الأجر + تحقق القبض ─────
    const base = { employeeCode: 'E1', fullName: 'موظف أول', baseSalary: 10000, currencyCode: 'USD', salaryPeriod: 'monthly', hireDate: '2020-01-01',
      birthDate: '1990-05-01', nationalId: '29001010101010', insuranceNo: 'INS-77', nationality: 'مصري', baseSharePercent: 75, workdayHours: 8 };
    const badBank = await call('POST', '/api/payroll/employees', { ...base, payMode: 'BANK', bankCashboxId: notBank, bankAccountNo: '123' });
    assert.equal(badBank.statusCode, 400, 'الحساب غير البنكي مرفوض');
    assert.equal((await call('POST', '/api/payroll/employees', { ...base, employeeCode: 'EX', payMode: 'BANK', bankCashboxId: bank })).statusCode, 400, 'رقم الحساب مطلوب');
    const e1 = await call('POST', '/api/payroll/employees', { ...base, payMode: 'SPLIT', bankCashboxId: bank, bankAccountNo: 'ACC-1', splitBankAmount: 4000, transportAllowance: 1000 });
    assert.equal(e1.statusCode, 201, e1.body);
    const emp1 = e1.json().data;
    assert.equal(Number(emp1.base_salary), 10000);
    assert.ok(emp1.age >= 35, 'العمر يُحسب تلقائياً');
    // الشامل 10000 − بدل انتقال 1000 → 9000 × 75% أساسي
    assert.deepEqual([Number(emp1.basic_wage), Number(emp1.transport_allowance), Number(emp1.regularity_incentive), Number(emp1.quality_incentive)], [6750, 1000, 787.5, 1462.5]);
    const comp = await call('POST', '/api/payroll/employees', { ...base, employeeCode: 'E2', fullName: 'موظف مكوّنات', wageMode: 'COMPONENTS', basicWage: 8000, transportAllowance: 500, otherAllowances: 250, regularityIncentive: 400, qualityIncentive: 850 });
    assert.equal(comp.statusCode, 201, comp.body);
    assert.equal(Number(comp.json().data.base_salary), 10000, 'الشامل يُحسب من المكوّنات');
    const emp2 = comp.json().data;

    // ───── تغيير أجر مؤرخ: المستقبلي لا يمسّ الحالي ─────
    const future = await call('POST', `/api/payroll/employees/${emp1.id}/wage-changes`, { changeType: 'ANNUAL_INCREASE', effectiveFrom: '2099-01-01', newWage: 15000, reason: 'سنوية' });
    assert.equal(future.statusCode, 201, future.body);
    assert.equal(future.json().data.appliedNow, false);
    assert.equal(Number((await q('SELECT base_salary FROM payroll_employees WHERE id=$1', [emp1.id]))[0].base_salary), 10000);
    const hist = await call('GET', `/api/payroll/employees/${emp1.id}/wage-history`);
    const fr = hist.json().data.find((h: { change_type: string }) => h.change_type === 'ANNUAL_INCREASE');
    assert.equal(Number(fr.previous_wage), 10000);
    assert.equal(fr.applied_at, null);
    // تغيير بتاريخ سريان 2026-12-01 (مؤرخ بالماضي لاحقاً في المقارنة) يُطبَّق عند حلول التاريخ
    const past = await call('POST', `/api/payroll/employees/${emp2.id}/wage-changes`, { changeType: 'ADJUSTMENT', effectiveFrom: '2026-12-01', basicWage: 9000, reason: 'ترقية' });
    assert.equal(past.statusCode, 201, past.body);
    assert.equal(Number(past.json().data.newWage), 11000, 'مكوّنات: الأساسي الجديد 9000 + الباقي');
    // الأجر الساري بتاريخ قديم ما زال القديم (التفاصيل الشهرية لنوفمبر 2026)
    await q("UPDATE payroll_employees SET hire_date='2026-11-11' WHERE id=$1", [emp2.id]);

    // ───── الحضور: خيارات الإجازة المعتمدة + السبب اختياري ─────
    const st = (employeeId: string, date: string, statusCode: string, extra: Record<string, unknown> = {}) =>
      call('PUT', '/api/attendance/status', { employeeId, date, statusCode, ...extra });
    assert.equal((await st(emp1.id, '2026-11-17', 'ANNUAL')).statusCode, 400, 'إجازة سنوية بلا موافقة المدير مرفوضة');
    assert.equal((await st(emp1.id, '2026-11-17', 'ANNUAL', { approvedBy: 'المدير', approvedOn: '2026-11-17' })).statusCode, 400, 'موافقة يوم الإجازة نفسه مرفوضة');
    assert.equal((await st(emp1.id, '2026-11-17', 'ANNUAL', { approvedBy: 'المدير', approvedOn: '2026-11-16', reason: 'سفر' })).statusCode, 200);
    assert.equal((await st(emp1.id, '2026-11-18', 'SICK')).statusCode, 200, 'المرضية بلا موافقة وبلا سبب');
    // غياب ثلاثة أيام بلا إذن (المتدرّج من نوفمبر 2026)
    for (const d of ['2026-11-02', '2026-11-03', '2026-11-04']) assert.equal((await st(emp1.id, d, 'UNAUTH_ABSENCE')).statusCode, 200);
    // لا حضور قبل التعيين
    assert.equal((await st(emp2.id, '2026-11-05', 'UNAUTH_ABSENCE')).statusCode, 400, 'خارج مدة الخدمة');
    // تعديل سجل حضور بلا سبب
    const rec = (await q("SELECT id FROM attendance_daily_records WHERE employee_id=$1 AND attendance_date='2026-11-02'", [emp1.id]))[0].id;
    assert.equal((await call('PUT', `/api/attendance/${rec}`, { checkInTime: '08:00', checkOutTime: '17:00', otDayHours: 2 })).statusCode, 200, 'السبب اختياري');

    // ───── كشف شهر الموظف + ملخص الفترة ─────
    const det = await call('GET', `/api/attendance/monthly-detail?employeeId=${emp1.id}&year=2026&month=11`);
    assert.equal(det.statusCode, 200, det.body);
    const d = det.json().data.detail;
    // أجر اليوم 333.33؛ غياب ثلاثة أيام: 333.33×(1.25+1.5+2)
    assert.equal(d.absence.unauthorizedDays, 3);
    assert.equal(d.absence.wageDeduction, 999.99);
    assert.ok(Math.abs(d.absence.penaltyDeduction - 583.33) < 0.02, `الجزاء ${d.absence.penaltyDeduction}`);
    assert.equal(d.leaveBalance.usedThisMonth, 1, 'غ لا يستهلك رصيد الإجازات');
    assert.equal(d.halfPay.days, 1);
    assert.equal(d.service.fullMonth, true);
    // الموظف الذي عُيّن 11-11: خدمة 20 يوماً فقط
    const d2 = (await call('GET', `/api/attendance/monthly-detail?employeeId=${emp2.id}&year=2026&month=11`)).json().data.detail;
    assert.equal(d2.service.serviceDays, 20);
    assert.ok(d2.wage.proratedComprehensive < d2.wage.effectiveComprehensive);
    const sum = await call('GET', `/api/attendance/employee-summary?employeeId=${emp1.id}&from=2026-11-01&to=2026-11-30`);
    assert.equal(sum.statusCode, 200, sum.body);
    assert.equal(sum.json().data.cards.unauthorizedAbsenceDays, 3);
    assert.equal(sum.json().data.cards.overtimeHours, 2);

    // ───── المراجعة قبل الاعتماد (بشرط يفعّله المالك) ─────
    const hrToken = tok(['attendance.manage', 'payroll.view', 'payroll.manage'], 'accountant');
    assert.equal((await call('PUT', '/api/payroll/hr-settings', { requireReview: true }, hrToken)).statusCode, 403, 'تغيير الإعداد للمالك فقط');
    assert.equal((await call('PUT', '/api/payroll/hr-settings', { requireReview: true })).statusCode, 200);
    const approveBody = { employeeId: emp1.id, periodMonth: 11, periodYear: 2026 };
    assert.equal((await call('POST', '/api/attendance/monthly-review/approve', approveBody)).statusCode, 400, 'الاعتماد يتطلب مراجعة');
    assert.equal((await call('POST', '/api/attendance/monthly-review/review', approveBody, tok(['attendance.manage'], 'accountant'))).statusCode, 403, 'المراجعة بصلاحيتها فقط');
    assert.equal((await call('POST', '/api/attendance/monthly-review/review', approveBody, tok(['attendance.review'], 'accountant'))).statusCode, 201);
    assert.equal((await call('POST', '/api/attendance/monthly-review/approve', approveBody)).statusCode, 409, 'C-068: أيام غير مسجلة بلا تأكيد');
    assert.equal((await call('POST', '/api/attendance/monthly-review/approve', { ...approveBody, confirmMissing: true, missingReason: 'شهر تجريبي' })).statusCode, 201);
    const frozen = (await call('GET', `/api/attendance/monthly-detail?employeeId=${emp1.id}&year=2026&month=11`)).json().data;
    assert.equal(frozen.frozen, true);
    assert.ok(frozen.approvedAt && frozen.reviewedAt, 'من اعتمد ومتى + المراجعة');
    // بعد التجميد: تغيير حالة يوم في شهر معتمد مرفوض، واللقطة لا تتغير
    assert.equal((await st(emp1.id, '2026-11-20', 'UNAUTH_ABSENCE')).statusCode, 400);
    await call('PUT', '/api/payroll/hr-settings', { requireReview: false });

    // ───── مسير: بنود الأقساط + المراجعة + الصرف المقسَّم نقداً/بنكاً ─────
    const adv = await call('POST', `/api/payroll/employees/${emp1.id}/advance`, { cashboxId: cashbox, amount: 3000, installmentCount: 3, advanceDate: '2026-11-01', installmentStartMonth: 11, installmentStartYear: 2026 }, tok(['advances.manage']));
    assert.equal(adv.statusCode, 201, adv.body);
    const run = await call('POST', '/api/payroll/runs', { periodMonth: 11, periodYear: 2026, lines: [{ employeeId: emp1.id, baseSalary: 10000, allowances: 0, deductions: 0 }, { employeeId: emp2.id, baseSalary: 5000 }] });
    assert.equal(run.statusCode, 201, run.body);
    const runId = run.json().data.id as string;
    const detailRun = (await call('GET', `/api/payroll/runs/${runId}`)).json().data;
    const line1 = detailRun.lines.find((l: { employee_id: string }) => l.employee_id === emp1.id);
    assert.deepEqual([line1.cash_amount_effective, line1.bank_amount_effective], [6000, 4000], 'تقسيم موظف التقسيم: 4000 بنك والباقي نقد');
    const dues = (await call('GET', `/api/payroll/runs/${runId}/lines/${line1.id}/due-installments`)).json().data;
    assert.equal(dues.length, 1, 'قسط نوفمبر فقط مستحق');
    // خصم الأقساط المستحقة لكل المسير دفعة واحدة: مرة واحدة فقط، لا تكرار عند إعادة الضغط
    const bulk1 = await call('POST', `/api/payroll/runs/${runId}/apply-due-installments`, {});
    assert.equal(bulk1.statusCode, 200, bulk1.body);
    assert.deepEqual([bulk1.json().data.installments, bulk1.json().data.totalAmount, bulk1.json().data.linesTouched], [1, 1000, 1]);
    assert.equal(Number((await q('SELECT deductions FROM payroll_run_lines WHERE id=$1', [line1.id]))[0].deductions), 1000, 'خُصم القسط من السطر');
    const bulk2 = await call('POST', `/api/payroll/runs/${runId}/apply-due-installments`, {});
    assert.equal(bulk2.json().data.installments, 0, 'لا يُخصم القسط مرتين');
    assert.equal(Number((await q('SELECT deductions FROM payroll_run_lines WHERE id=$1', [line1.id]))[0].deductions), 1000);
    const putItems = (items: unknown[]) => call('PUT', `/api/payroll/runs/${runId}/lines/${line1.id}/items`, { items });
    assert.equal((await putItems([{ kind: 'ADVANCE_INSTALLMENT', amount: 1000 }])).statusCode, 400, 'القسط بلا ربط مرفوض');
    assert.equal((await putItems([{ kind: 'ADVANCE_INSTALLMENT', amount: 1000, installmentId: dues[0].id }, { kind: 'SERVICE_PRORATION_DEDUCTION', amount: 10 }])).statusCode, 200);
    const line2 = detailRun.lines.find((l: { employee_id: string }) => l.employee_id === emp2.id);
    // نفس القسط لا يُخصم في سطر آخر
    const dup = await call('PUT', `/api/payroll/runs/${runId}/lines/${line2.id}/items`, { items: [{ kind: 'ADVANCE_INSTALLMENT', amount: 1000, installmentId: dues[0].id }] });
    assert.equal(dup.statusCode, 400, 'قسط موظف آخر مرفوض');
    assert.equal((await call('PATCH', `/api/payroll/runs/${runId}/confirm`, {}, tok([], 'accountant'))).statusCode, 403);
    assert.equal((await call('PATCH', `/api/payroll/runs/${runId}/confirm`)).statusCode, 200);
    // الصرف: يجب تحديد الحساب البنكي لجزء التحويلات
    assert.equal((await call('PATCH', `/api/payroll/runs/${runId}/mark-paid`, { cashboxId: cashbox })).statusCode, 400, 'الحساب البنكي مطلوب');
    const dis = (await call('GET', `/api/payroll/runs/${runId}/disbursement`)).json().data;
    assert.equal(dis.totals.bank, 4000);
    assert.equal(dis.byBank.length, 1);
    assert.equal(dis.lines.find((l: { employeeCode: string }) => l.employeeCode === 'E1').nationalId, '29001010101010');
    const paid = await call('PATCH', `/api/payroll/runs/${runId}/mark-paid`, { cashboxId: cashbox, bankCashboxId: bank });
    assert.equal(paid.statusCode, 200, paid.body);
    const runRow = (await q('SELECT status, paid_cash_amount, paid_bank_amount FROM payroll_runs WHERE id=$1', [runId]))[0];
    assert.equal(runRow.status, 'PAID');
    assert.equal(Number(runRow.paid_bank_amount), 4000);
    assert.equal(Number(runRow.paid_cash_amount) + Number(runRow.paid_bank_amount), Number((await q('SELECT total_net FROM payroll_runs WHERE id=$1', [runId]))[0].total_net));
    assert.equal(Number((await q('SELECT current_balance FROM cashboxes WHERE id=$1', [bank]))[0].current_balance), 100000 - 4000);
    assert.equal((await q('SELECT status FROM advance_installments WHERE id=$1', [dues[0].id]))[0].status, 'PAID', 'القسط المخصوم يُعلَّم مدفوعاً');
    // قيد الدفع متوازن ويحمل ثلاثة أسطر دائنة: نقداً وبنكاً وتسوية قسط السلفة (2990)
    const je = await q("SELECT count(*)::int AS n FROM journal_lines jl JOIN journal_entries je ON je.id=jl.entry_id WHERE je.source_type='PAYROLL_PAYMENT' AND je.source_id=$1 AND jl.credit>0", [runId]);
    assert.equal(je[0].n, 3);

    // ───── سجل التدقيق + أرصدة الإجازات ─────
    const adj = await call('POST', '/api/payroll/leave-adjustments', { employeeId: emp1.id, year: 2026, days: 2, reason: 'تسوية' });
    assert.equal(adj.statusCode, 201, adj.body);
    const lb = (await call('GET', '/api/payroll/leave-balances?year=2026')).json().data.rows.find((r: { employeeId: string }) => r.employeeId === emp1.id);
    assert.equal(lb.adjustmentDays, 2);
    const audits = await q("SELECT DISTINCT action FROM audit_logs WHERE company_id=$1", [co]);
    for (const a of ['PAYROLL_EMPLOYEE_WAGE_CHANGE_RECORDED', 'ATTENDANCE_STATUS_SET', 'ATTENDANCE_MONTHLY_REVIEW_APPROVED', 'ATTENDANCE_MONTHLY_REVIEW_REVIEWED', 'PAYROLL_RUN_PAID', 'LEAVE_BALANCE_ADJUSTED']) {
      assert.ok(audits.some((x) => x.action === a), `سجل التدقيق يحوي ${a}`);
    }
    setPoolOverrideForTests(null);
  } finally {
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});
