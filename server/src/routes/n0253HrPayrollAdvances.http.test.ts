import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import pg from 'pg';
import { buildApp } from '../app.js';
import { resetPool } from '../db/pool.js';
import { signAuthToken } from '../middleware/auth.js';
import { computeMonthlyAttendanceSummaries } from '../services/attendanceService.js';
import { computeEmployeeLeaveSummary } from '../services/hr/leaveBalanceImport.js';
import { computeEmployeePeriodSummary } from '../services/hr/hrReportService.js';
import { ensureCompanyGlCoa, getGlAccountIdByKey, GL_KEYS } from '../services/glCoaService.js';

const TEST_DB_URL =
  process.env.TEST_DATABASE_URL ||
  'postgresql://postgres:postgres@127.0.0.1:55483/clotex_manufacturing_test';

async function canConnectDb(url: string): Promise<boolean> {
  const pool = new pg.Pool({ connectionString: url, max: 1, connectionTimeoutMillis: 2500 });
  try {
    await pool.query('SELECT 1');
    return true;
  } catch {
    return false;
  } finally {
    await pool.end().catch(() => undefined);
  }
}

test('N-0253: payroll advance settlement (6101/1101/1102/2990), overpay guard, reversal, disbursement, attendance daysPresent, fingerprint search, leave balance & currency', async (t) => {
  if (!(await canConnectDb(TEST_DB_URL))) {
    t.skip(`Test PostgreSQL not reachable at ${TEST_DB_URL}`);
    return;
  }

  process.env.DATABASE_URL = TEST_DB_URL;
  process.env.ACTIVATION_REQUIRE_ACTIVE = 'false';
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'n0253-test-jwt-secret';
  await resetPool();

  const pool = new pg.Pool({ connectionString: TEST_DB_URL, max: 2 });
  const migSql = await fs.readFile(path.resolve('server/src/db/migrations/314_hr_payroll_advance_settlement.sql'), 'utf8');
  await pool.query(migSql);

  const companyId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const cashboxId = crypto.randomUUID();
  const bankCashboxId = crypto.randomUUID();
  const empAId = crypto.randomUUID();
  const empBId = crypto.randomUUID();
  const advAId = crypto.randomUUID();
  const advBId = crypto.randomUUID();
  const tag = crypto.randomBytes(4).toString('hex');

  const app = await buildApp();

  try {
    await pool.query(
      `INSERT INTO companies (id, code, name, base_currency_code, default_currency_code, is_active)
       VALUES ($1, $2, $3, 'USD', 'USD', true)`,
      [companyId, `N253-${tag}`, `N0253 Co ${tag}`],
    );
    await pool.query(
      `INSERT INTO users (id, company_id, username, full_name, password_hash, role, is_active)
       VALUES ($1, $2, $3, 'N0253 Tester', 'x', 'admin', true)`,
      [userId, companyId, `n253_${tag}`],
    );
    await pool.query(
      `INSERT INTO cashboxes (id, company_id, code, name, currency_code, opening_balance, current_balance, account_kind, is_default, is_active)
       VALUES ($1, $2, $3, 'Cash USD', 'USD', 500, 500, 'CASH', true, true),
              ($4, $2, $5, 'Bank USD', 'USD', 500, 500, 'BANK', false, true)`,
      [cashboxId, companyId, `CSH-${tag}`, bankCashboxId, `BNK-${tag}`],
    );

    // Employee A: base 26.75 USD, hire date 2024-01-01, fingerprint 990002
    // Employee B: base 20.22 USD, pay_mode SPLIT with split_bank_amount=1.00
    await pool.query(
      `INSERT INTO payroll_employees (id, company_id, employee_code, full_name, base_salary, currency_code, hire_date, fingerprint_code, is_active, status, pay_mode, split_bank_amount)
       VALUES ($1, $2, $3, 'Emp A', 26.75, 'USD', '2024-01-01', $5, true, 'ACTIVE', 'CASH', NULL),
              ($4, $2, $6, 'Emp B', 20.22, 'USD', '2024-01-01', $7, true, 'ACTIVE', 'SPLIT', 1.00)`,
      [empAId, companyId, `EA-${tag}`, empBId, `990002-${tag}`.slice(0, 20), `EB-${tag}`, `990003-${tag}`.slice(0, 20)],
    );
    // Use exact fingerprint 990002 if not colliding
    await pool.query(`UPDATE payroll_employees SET fingerprint_code = '990002' WHERE id = $1`, [empAId]);

    // Seed GL advance disbursement debit on 2990 totaling 11.00 USD (5.00 A + 6.00 B)
    const c = await pool.connect();
    try {
      await ensureCompanyGlCoa(c, companyId);
      const gl2990 = await getGlAccountIdByKey(c, companyId, GL_KEYS.SUSPENSE_PAYMENT);
      const gl1101 = await getGlAccountIdByKey(c, companyId, GL_KEYS.CASH);
      const jeId = crypto.randomUUID();
      await c.query(
        `INSERT INTO journal_entries (id, company_id, entry_no, entry_date, description, source_type, source_id, status, created_by_user_id)
         VALUES ($1,$2,$3,'2026-12-01','Advances A+B','OPENING',$1,'POSTED',$4)`,
        [jeId, companyId, `JE-ADV-${tag}`, userId],
      );
      await c.query(
        `INSERT INTO journal_lines (company_id, entry_id, line_no, gl_account_id, debit, credit, currency_code, description)
         VALUES ($1,$2,1,$3,11,0,'USD','Employee advances A(5)+B(6)'),
                ($1,$2,2,$4,0,11,'USD','Cash out for advances')`,
        [companyId, jeId, gl2990, gl1101],
      );
    } finally {
      c.release();
    }

    // Create advances & installments: A = 5.00 (Dec 2026), B = 3.00 (Dec 2026) + 3.00 (Jan 2027)
    await pool.query(
      `INSERT INTO payroll_employee_advances (id, company_id, employee_id, advance_no, advance_date, amount, currency_code, status, cashbox_id, installment_count)
       VALUES ($1,$2,$3,$4,'2026-12-01',5.00,'USD','DISBURSED',$5,1),
              ($6,$2,$7,$8,'2026-12-01',6.00,'USD','DISBURSED',$5,2)`,
      [advAId, companyId, empAId, `ADVA-${tag}`, cashboxId, advBId, empBId, `ADVB-${tag}`],
    );
    await pool.query(
      `INSERT INTO advance_installments (company_id, advance_id, employee_id, installment_no, due_month, due_year, amount, status)
       VALUES ($1,$2,$3,1,12,2026,5.00,'PENDING'),
              ($1,$4,$5,1,12,2026,3.00,'PENDING'),
              ($1,$4,$5,2,1,2027,3.00,'PENDING')`,
      [companyId, advAId, empAId, advBId, empBId],
    );

    const token = signAuthToken({
      sub: userId,
      companyId,
      username: `n253_${tag}`,
      role: 'admin',
      permissions: [],
    });
    const headers = { authorization: `Bearer ${token}` };

    // 1) Payroll summaries (QA16-06)
    const sumA = await app.inject({ method: 'GET', url: `/api/payroll/employees/${empAId}/payroll-summary?year=2026&month=12`, headers });
    assert.equal(sumA.statusCode, 200, sumA.body);
    assert.equal(sumA.json().data.remainingPayable, 21.75);
    assert.equal(sumA.json().data.dueAdvancesTotal, 5);

    const sumB = await app.inject({ method: 'GET', url: `/api/payroll/employees/${empBId}/payroll-summary?year=2026&month=12`, headers });
    assert.equal(sumB.statusCode, 200, sumB.body);
    assert.equal(sumB.json().data.remainingPayable, 17.22);
    assert.equal(sumB.json().data.dueAdvancesTotal, 3);

    // 2) Pay A: 21.75 CASH + settle 5.00 advance => accrual 26.75
    const payA = await app.inject({
      method: 'POST',
      url: `/api/payroll/employees/${empAId}/pay-salary`,
      headers,
      payload: { cashboxId, periodYear: 2026, periodMonth: 12, paymentDate: '2026-12-25', amount: 21.75, settleAdvances: true },
    });
    assert.equal(payA.statusCode, 201, payA.body);
    const runAId = payA.json().data.id as string;

    // 3) Pay B: 17.22 split (1.00 BANK + 16.22 CASH) + settle 3.00 Dec installment => accrual 20.22
    const payB = await app.inject({
      method: 'POST',
      url: `/api/payroll/employees/${empBId}/pay-salary`,
      headers,
      payload: {
        cashboxId,
        bankCashboxId,
        bankAmount: 1.00,
        periodYear: 2026,
        periodMonth: 12,
        paymentDate: '2026-12-25',
        amount: 17.22,
        settleAdvances: true,
      },
    });
    assert.equal(payB.statusCode, 201, payB.body);

    // Verify GL totals: 6101 DR = 46.97, 1101 CR (payroll) = 37.97, 1102 CR = 1.00, 2990 net remaining = 3.00
    const glCheck = await pool.query(
      `SELECT ga.code,
              COALESCE(SUM(jl.debit),0)::float AS dr,
              COALESCE(SUM(jl.credit),0)::float AS cr
         FROM journal_lines jl
         JOIN journal_entries je ON je.id = jl.entry_id
         JOIN gl_accounts ga ON ga.id = jl.gl_account_id
        WHERE je.company_id = $1 AND je.source_type IN ('PAYROLL_ACCRUAL','PAYROLL_PAYMENT')
        GROUP BY ga.code
        ORDER BY ga.code`,
      [companyId],
    );
    const byCode = new Map(glCheck.rows.map((r) => [r.code as string, r]));
    assert.equal(Math.round((byCode.get('6101')?.dr ?? 0) * 100) / 100, 46.97);
    assert.equal(Math.round((byCode.get('1101')?.cr ?? 0) * 100) / 100, 37.97);
    assert.equal(Math.round((byCode.get('1102')?.cr ?? 0) * 100) / 100, 1.00);
    assert.equal(Math.round((byCode.get('2990')?.cr ?? 0) * 100) / 100, 8.00);

    const advBal = await pool.query(
      `SELECT (COALESCE(SUM(jl.debit),0) - COALESCE(SUM(jl.credit),0))::float AS net
         FROM journal_lines jl
         JOIN journal_entries je ON je.id = jl.entry_id
         JOIN gl_accounts ga ON ga.id = jl.gl_account_id
        WHERE je.company_id = $1 AND ga.code = '2990'`,
      [companyId],
    );
    assert.equal(Math.round(advBal.rows[0].net * 100) / 100, 3.00);

    // 4) Overpay/duplicate guard for A (409 OVERPAY)
    const overpay = await app.inject({
      method: 'POST',
      url: `/api/payroll/employees/${empAId}/pay-salary`,
      headers,
      payload: { cashboxId, periodYear: 2026, periodMonth: 12, paymentDate: '2026-12-25', amount: 9.00 },
    });
    assert.equal(overpay.statusCode, 409, overpay.body);

    // 5) Disbursement sheet for A (paid cash-only) shows bank = 0 (QA16-07)
    const disbA = await app.inject({ method: 'GET', url: `/api/payroll/runs/${runAId}/disbursement`, headers });
    assert.equal(disbA.statusCode, 200, disbA.body);
    assert.equal(disbA.json().data.totals.bank, 0);
    assert.equal(disbA.json().data.totals.cash, 21.75);

    // 6) Reverse A's paid run => restores cashbox, GL reversal entries, and A's installment to PENDING (QA16-09)
    const cashBeforeRev = Number((await pool.query('SELECT current_balance::text AS b FROM cashboxes WHERE id=$1', [cashboxId])).rows[0].b);
    const revA = await app.inject({
      method: 'POST',
      url: `/api/payroll/runs/${runAId}/reverse`,
      headers,
      payload: { reason: 'اختبار عكس الدفعة' },
    });
    assert.equal(revA.statusCode, 200, revA.body);
    const cashAfterRev = Number((await pool.query('SELECT current_balance::text AS b FROM cashboxes WHERE id=$1', [cashboxId])).rows[0].b);
    assert.equal(Math.round((cashAfterRev - cashBeforeRev) * 100) / 100, 21.75);

    const instA = await pool.query(`SELECT status FROM advance_installments WHERE advance_id=$1`, [advAId]);
    assert.equal(instA.rows[0].status, 'PENDING');

    const revGl = await pool.query(
      `SELECT count(*)::int AS c FROM journal_entries WHERE company_id=$1 AND source_id=$2 AND source_type IN ('PAYROLL_PAYMENT_REVERSAL','PAYROLL_REVERSAL')`,
      [companyId, runAId],
    );
    assert.equal(revGl.rows[0].c, 2);

    // 7) Fingerprint search (QA16-02)
    const fpRes = await app.inject({ method: 'GET', url: '/api/payroll/employees?search=990002', headers });
    assert.equal(fpRes.statusCode, 200, fpRes.body);
    assert.equal(fpRes.json().data.some((e: any) => e.id === empAId), true);

    // 8) Attendance daysPresent excludes ABSENT & ANNUAL without punches (QA16-03)
    await pool.query(
      `INSERT INTO attendance_daily_records (company_id, employee_id, attendance_date, status_code, total_hours)
       VALUES ($1,$2,'2026-12-02','UNAUTH_ABSENCE',0),
              ($1,$2,'2026-12-03','UNAUTH_ABSENCE',0),
              ($1,$2,'2026-12-04','ANNUAL',0),
              ($1,$2,'2026-12-05','ANNUAL',0)`,
      [companyId, empAId],
    );
    const monthly = await computeMonthlyAttendanceSummaries(companyId, 12, 2026);
    const rowA = monthly.find((r) => r.employeeId === empAId);
    assert.ok(rowA);
    assert.equal(rowA.daysPresent, 0);

    // 9) Statutory leave balance without imported record (QA16-04) & currency in period summary (QA16-11)
    const lv = await computeEmployeeLeaveSummary(pool, companyId, empAId, 2026);
    assert.ok(lv.totalEntitlement > 0, `expected statutory entitlement > 0, got ${lv.totalEntitlement}`);
    assert.equal(lv.usedAnnual, 2);

    const ps = await computeEmployeePeriodSummary(pool, companyId, empAId, '2026-12-01', '2026-12-31');
    assert.ok(ps);
    assert.equal(ps.currency, 'USD');
  } finally {
    await app.close().catch(() => undefined);
    await pool.query('DELETE FROM companies WHERE id=$1', [companyId]).catch(() => undefined);
    await pool.end().catch(() => undefined);
    await resetPool();
  }
});
