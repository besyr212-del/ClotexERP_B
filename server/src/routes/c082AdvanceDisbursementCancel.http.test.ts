import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('C-082: سند سلفة الموظف لا يُلغى من السندات، وإلغاء الصرف من شاشة السلف يعكس السند ويعيدها معتمدة بأمان', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const schema = 'c082_' + randomUUID().replaceAll('-', '');

  const setupClient = new pg.Client({ connectionString: url.href });
  await setupClient.connect();
  try {
    await setupClient.query(`CREATE SCHEMA ${schema}`);
    await setupClient.query(`SET search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) {
      await setupClient.query(await readFile(new URL(file, dir), 'utf8'));
    }
  } finally {
    await setupClient.end();
  }

  const pool = new pg.Pool({
    connectionString: url.href,
    max: 4,
    options: `-c search_path=${schema},public`,
  });
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  setPoolOverrideForTests(pool as never);

  try {
    const q = async (sql: string, p: unknown[] = []) => (await pool.query(sql, p)).rows;
    const co = randomUUID(), adm = randomUUID(), hrId = randomUUID(), cashbox = randomUUID();
    await q("INSERT INTO companies(id,code,name,is_active,default_currency_code) VALUES ($1,'TR','فرع',true,'USD')", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,'adm','x','admin',true)", [adm, co]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active,perm_mode) VALUES ($1,$2,'hr','x','accountant',true,'CUSTOM')", [hrId, co]);
    for (const c of ['p:hr.advances.view', 'p:hr.advances.create', 'p:hr.advances.edit']) {
      await q('INSERT INTO user_permission_grants(user_id,company_id,permission_code,granted_by) VALUES ($1,$2,$3,$4)', [hrId, co, c, adm]);
    }
    await q("INSERT INTO cashboxes(id,company_id,code,name,currency_code,current_balance,account_kind) VALUES ($1,$2,'C1','الصندوق الرئيسي','USD',50000,'CASH')", [cashbox, co]);

    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(pool as never, co, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    const { signAuthToken } = await import('../middleware/auth.js');
    const { buildApp } = await import('../app.js');
    const app = await buildApp();

    const adminToken = signAuthToken({ sub: adm, companyId: co, username: 'adm', role: 'admin', permissions: [], isPlatformAdmin: false });
    const hrToken = signAuthToken({ sub: hrId, companyId: co, username: 'hr', role: 'accountant', permissions: [], isPlatformAdmin: false });

    const call = (method: 'GET' | 'POST' | 'PUT' | 'PATCH', path: string, token: string, payload?: unknown) =>
      app.inject({ method, url: path, headers: { authorization: `Bearer ${token}` }, payload: payload as never });
    const balance = async () => Number((await q('SELECT current_balance FROM cashboxes WHERE id=$1', [cashbox]))[0].current_balance);
    const glBal = async (code: string) => {
      const r = await q(
        `SELECT COALESCE(SUM(jl.debit - jl.credit), 0)::float AS v
           FROM journal_lines jl
           JOIN gl_accounts ga ON ga.id = jl.gl_account_id
          WHERE jl.company_id = $1 AND ga.code = $2`,
        [co, code],
      );
      return Math.round(Number(r[0]?.v ?? 0) * 100) / 100;
    };

    const emp = (await call('POST', '/api/payroll/employees', adminToken, {
      employeeCode: 'E1', fullName: 'موظف تجريبي', baseSalary: 3000, currencyCode: 'USD', salaryPeriod: 'monthly', hireDate: '2025-01-01',
    })).json().data;

    // إنشاء واعتماد وصرف سلفة 1200 على 3 أقساط
    const created = await call('POST', '/api/payroll/advances', adminToken, {
      employeeId: emp.id, amount: 1200, installmentCount: 3, advanceDate: '2026-11-01', installmentStartMonth: 11, installmentStartYear: 2026,
    });
    assert.equal(created.statusCode, 201, created.body);
    const advId = created.json().data.id as string;
    assert.equal((await call('POST', `/api/payroll/advances/${advId}/approve`, adminToken, {})).statusCode, 200);
    const disb1 = await call('POST', `/api/payroll/advances/${advId}/disburse`, adminToken, { cashboxId: cashbox, paymentDate: '2026-11-01' });
    assert.equal(disb1.statusCode, 200, disb1.body);
    const firstVoucherId = disb1.json().data.voucher_id as string;
    assert.equal(await balance(), 48800);
    assert.equal(await glBal('1101'), -1200);
    assert.equal(await glBal('2990'), 1200);

    // 1) الإلغاء من شاشة السندات مرفوض 409 بلا أي أثر
    const cancelFromBonds = await call('PATCH', `/api/vouchers/${firstVoucherId}/cancel`, adminToken, { reason: 'سبب الإلغاء' });
    assert.equal(cancelFromBonds.statusCode, 409, cancelFromBonds.body);
    assert.equal(cancelFromBonds.json().message, 'هذا سند سلفة موظف: ألغِ صرفه من شاشة السلف');
    assert.equal(await balance(), 48800, 'الصندوق لم يتغير');
    assert.equal(await glBal('1101'), -1200);
    assert.equal(await glBal('2990'), 1200);
    assert.equal((await q('SELECT status FROM vouchers WHERE id=$1', [firstVoucherId]))[0].status, 'CONFIRMED');
    assert.equal((await q('SELECT status FROM payroll_employee_advances WHERE id=$1', [advId]))[0].status, 'DISBURSED');

    const { cancelConfirmedVoucher } = await import('../services/voucherCashboxService.js');
    const conn = await pool.connect();
    try {
      await assert.rejects(
        cancelConfirmedVoucher(conn, { companyId: co, voucherId: firstVoucherId, userId: adm, reason: 'سبب الإلغاء' }),
        { message: 'هذا سند سلفة موظف: ألغِ صرفه من شاشة السلف' },
      );
    } finally {
      conn.release();
    }

    // صلاحية صرف السلف إلزامية، والسبب إلزامي
    assert.equal((await call('POST', `/api/payroll/advances/${advId}/reverse-disbursement`, hrToken, { reason: 'خطأ في الصرف' })).statusCode, 403);
    assert.equal((await call('POST', `/api/payroll/advances/${advId}/reverse-disbursement`, adminToken, { reason: '' })).statusCode, 400);

    // 2) قسط في مسير مسودة: مرفوض ويسمّي المسير
    const draftRunRes = await call('POST', '/api/payroll/runs', adminToken, {
      periodMonth: 11, periodYear: 2026, lines: [{ employeeId: emp.id, baseSalary: 3000, allowances: 0, deductions: 0 }],
    });
    assert.equal(draftRunRes.statusCode, 201, draftRunRes.body);
    const draftRunId = draftRunRes.json().data.id as string;
    const draftRunNo = draftRunRes.json().data.payroll_no as string;
    const applyDraft = await call('POST', `/api/payroll/runs/${draftRunId}/apply-due-installments`, adminToken, {});
    assert.equal(applyDraft.statusCode, 200, applyDraft.body);
    assert.equal(applyDraft.json().data.installments, 1);

    const blockedByDraft = await call('POST', `/api/payroll/advances/${advId}/reverse-disbursement`, adminToken, { reason: 'خطأ في الصندوق' });
    assert.equal(blockedByDraft.statusCode, 409, blockedByDraft.body);
    assert.ok(String(blockedByDraft.json().message).includes(draftRunNo), `Expected run no ${draftRunNo} in ${blockedByDraft.body}`);
    assert.equal(await balance(), 48800);

    // إلغاء المسير المسودة
    assert.equal((await call('PATCH', `/api/payroll/runs/${draftRunId}/cancel`, adminToken, {})).statusCode, 200);

    // 3) مسير مؤكد ومدفوع: مرفوض ويسمّي المسير؛ ثم بعد عكس المسير يصير مسموحاً
    const paidRunRes = await call('POST', '/api/payroll/runs', adminToken, {
      periodMonth: 11, periodYear: 2026, lines: [{ employeeId: emp.id, baseSalary: 3000, allowances: 0, deductions: 0 }],
    });
    assert.equal(paidRunRes.statusCode, 201, paidRunRes.body);
    const paidRunId = paidRunRes.json().data.id as string;
    const paidRunNo = paidRunRes.json().data.payroll_no as string;
    assert.equal((await call('POST', `/api/payroll/runs/${paidRunId}/apply-due-installments`, adminToken, {})).json().data.installments, 1);
    assert.equal((await call('PATCH', `/api/payroll/runs/${paidRunId}/confirm`, adminToken, {})).statusCode, 200);
    assert.equal((await call('PATCH', `/api/payroll/runs/${paidRunId}/mark-paid`, adminToken, { cashboxId: cashbox, paymentDate: '2026-11-30' })).statusCode, 200);

    const blockedByPaid = await call('POST', `/api/payroll/advances/${advId}/reverse-disbursement`, adminToken, { reason: 'خطأ في الصندوق' });
    assert.equal(blockedByPaid.statusCode, 409, blockedByPaid.body);
    assert.ok(String(blockedByPaid.json().message).includes(paidRunNo), `Expected run no ${paidRunNo} in ${blockedByPaid.body}`);

    // عكس المسير المدفوع
    const revRun = await call('POST', `/api/payroll/runs/${paidRunId}/reverse`, adminToken, { reason: 'عكس تجريبي للمسير' });
    assert.equal(revRun.statusCode, 200, revRun.body);
    assert.equal(await balance(), 48800);

    // 4) ضغطتان معاً لإلغاء الصرف: عكس واحد فقط
    const [r1, r2] = await Promise.all([
      call('POST', `/api/payroll/advances/${advId}/reverse-disbursement`, adminToken, { reason: 'صُرفت من صندوق خاطئ' }),
      call('POST', `/api/payroll/advances/${advId}/reverse-disbursement`, adminToken, { reason: 'صُرفت من صندوق خاطئ' }),
    ]);
    const codes = [r1.statusCode, r2.statusCode].sort((a, b) => a - b);
    assert.deepEqual(codes, [200, 409], `Expected [200, 409], got ${r1.statusCode} (${r1.body}) & ${r2.statusCode} (${r2.body})`);

    assert.equal(await balance(), 50000, 'عاد رصيد الصندوق كاملاً مرة واحدة');
    assert.equal(await glBal('1101'), 0, 'عاد حساب النقدية 1101 صفراً');
    assert.equal(await glBal('2990'), 0, 'عاد حساب سلف الموظفين 2990 صفراً');

    const advAfterRev = (await q('SELECT status, voucher_id, cashbox_id FROM payroll_employee_advances WHERE id=$1', [advId]))[0];
    assert.equal(advAfterRev.status, 'APPROVED');
    assert.equal(advAfterRev.voucher_id, null);
    assert.equal(advAfterRev.cashbox_id, null);
    assert.equal((await q('SELECT status FROM vouchers WHERE id=$1', [firstVoucherId]))[0].status, 'CANCELLED');
    assert.equal((await q('SELECT count(*)::int AS n FROM advance_installments WHERE advance_id=$1 AND status=$2', [advId, 'PENDING']))[0].n, 3, 'لم تُحذف الأقساط');
    const auditRows = await q("SELECT details FROM audit_logs WHERE company_id=$1 AND entity_id=$2 AND action='ADVANCE_DISBURSEMENT_REVERSED'", [co, advId]);
    assert.equal(auditRows.length, 1);
    assert.equal(auditRows[0].details.reason, 'صُرفت من صندوق خاطئ');

    // 5) المسير التالي لا يخصم السلفة غير المصروفة (سواء عبر مسير جماعي أو ملخص الموظف الفردي)
    const nextRunRes = await call('POST', '/api/payroll/runs', adminToken, {
      periodMonth: 12, periodYear: 2026, lines: [{ employeeId: emp.id, baseSalary: 3000, allowances: 0, deductions: 0 }],
    });
    assert.equal(nextRunRes.statusCode, 201, nextRunRes.body);
    const nextRunId = nextRunRes.json().data.id as string;
    const applyNext = await call('POST', `/api/payroll/runs/${nextRunId}/apply-due-installments`, adminToken, {});
    assert.equal(applyNext.statusCode, 200, applyNext.body);
    assert.equal(applyNext.json().data.installments, 0, 'المسير التالي لا يخصم سلفة معادة إلى APPROVED');
    const summaryNext = await call('GET', `/api/payroll/employees/${emp.id}/payroll-summary?year=2026&month=12`, adminToken);
    assert.equal(summaryNext.statusCode, 200, summaryNext.body);
    assert.equal(summaryNext.json().data.dueAdvancesTotal, 0);
    assert.equal((await call('PATCH', `/api/payroll/runs/${nextRunId}/cancel`, adminToken, {})).statusCode, 200);

    // 6) صرف ثانٍ: سند واحد جديد، والأقساط نفسها باقية
    const disb2 = await call('POST', `/api/payroll/advances/${advId}/disburse`, adminToken, { cashboxId: cashbox, paymentDate: '2026-11-05' });
    assert.equal(disb2.statusCode, 200, disb2.body);
    const secondVoucherId = disb2.json().data.voucher_id as string;
    assert.notEqual(secondVoucherId, firstVoucherId);
    assert.equal(await balance(), 48800);
    assert.equal(await glBal('1101'), -1200);
    assert.equal(await glBal('2990'), 1200);
    const vCounts = await q("SELECT status, count(*)::int AS n FROM vouchers WHERE company_id=$1 AND reference_document_type='EMPLOYEE_ADVANCE' GROUP BY status", [co]);
    assert.deepEqual(Object.fromEntries(vCounts.map((r) => [r.status, r.n])), { CANCELLED: 1, CONFIRMED: 1 });
    assert.equal((await q('SELECT count(*)::int AS n FROM advance_installments WHERE advance_id=$1', [advId]))[0].n, 3);

    // 7) سلفة فورية مسوّاة (settled_at غير فارغ) مرفوض إلغاء صرفها وتسمّي المسير
    const instantRes = await call('POST', '/api/payroll/advances', adminToken, {
      employeeId: emp.id, amount: 200, installmentCount: 1, advanceDate: '2026-10-01', cashboxId: cashbox,
    });
    assert.equal(instantRes.statusCode, 201, instantRes.body);
    const instantAdvId = instantRes.json().data.id as string;
    // حذف القسط لمحاكاة سلفة فورية (بلا أقساط) تُسوّى بـ settled_at عند صرف راتب شهر 10
    await q('DELETE FROM advance_installments WHERE advance_id=$1', [instantAdvId]);
    await q(
      `INSERT INTO monthly_attendance_reviews(company_id,employee_id,period_year,period_month,status,approved_by_user_id,approved_at)
       VALUES ($1,$2,2026,10,'APPROVED',$3,now())`,
      [co, emp.id, adm],
    );
    const payOct = await call('POST', `/api/payroll/employees/${emp.id}/pay-salary`, adminToken, {
      cashboxId: cashbox, periodYear: 2026, periodMonth: 10, paymentDate: '2026-10-31', settleAdvances: true,
    });
    assert.equal(payOct.statusCode, 201, payOct.body);
    const octRunNo = payOct.json().data.payroll_no as string;
    const blockedSettled = await call('POST', `/api/payroll/advances/${instantAdvId}/reverse-disbursement`, adminToken, { reason: 'بعد التسوية' });
    assert.equal(blockedSettled.statusCode, 409, blockedSettled.body);
    assert.ok(String(blockedSettled.json().message).includes(octRunNo), `Expected ${octRunNo} in ${blockedSettled.body}`);
  } finally {
    await pool.end();
  }
});
