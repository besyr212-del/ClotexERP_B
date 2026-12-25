import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import pg from 'pg';
import { buildApp } from '../app.js';
import { resetPool } from '../db/pool.js';
import { signAuthToken } from '../middleware/auth.js';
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

test('N-0255: QA-13 treasury/checks (atomic endorse, actual receipt box, BANK deposit guard, BANK payment_method, single audit, amount_usd & CHECK_FEE filter) and QA-15 partners/GL party_name', async (t) => {
  if (!(await canConnectDb(TEST_DB_URL))) {
    t.skip(`Test PostgreSQL not reachable at ${TEST_DB_URL}`);
    return;
  }

  process.env.DATABASE_URL = TEST_DB_URL;
  process.env.ACTIVATION_REQUIRE_ACTIVE = 'false';
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'n0255-test-jwt-secret';
  await resetPool();

  const pool = new pg.Pool({ connectionString: TEST_DB_URL, max: 2 });
  const tag = crypto.randomBytes(4).toString('hex');
  const companyId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const cashBoxId = crypto.randomUUID();
  const bankBoxId = crypto.randomUUID();
  const checksBoxStdId = crypto.randomUUID();
  const checksBoxCustomEmptyId = crypto.randomUUID();
  const customerId = crypto.randomUUID();
  const supplierId = crypto.randomUUID();

  const app = await buildApp();

  try {
    await pool.query(
      `INSERT INTO companies (id, code, name, base_currency_code, default_currency_code, is_active)
       VALUES ($1, $2, $3, 'USD', 'USD', true)`,
      [companyId, `N255-${tag}`, `N0255 Co ${tag}`],
    );
    await pool.query(
      `INSERT INTO users (id, company_id, username, full_name, password_hash, role, is_active)
       VALUES ($1, $2, $3, 'N255 Admin', 'x', 'admin', true)`,
      [userId, companyId, `admin_n255_${tag}`],
    );

    const client = await pool.connect();
    let expenseGlId = '';
    try {
      await client.query('BEGIN');
      await ensureCompanyGlCoa(client, companyId);
      expenseGlId = await getGlAccountIdByKey(client, companyId, GL_KEYS.OPERATING_EXPENSE_GENERAL);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }

    // Create 4 cashboxes: CASH, BANK, standard CHK-USD, and an empty custom CHECKS box (created earlier to trigger old bug)
    await pool.query(
      `INSERT INTO cashboxes (id, company_id, code, name, currency_code, opening_balance, current_balance, is_default, is_active, account_kind, created_at)
       VALUES
         ($1, $5, $6, 'صندوق نقدي', 'USD', 1000, 1000, true, true, 'CASH', now() - interval '4 hours'),
         ($2, $5, $7, 'حساب بنكي', 'USD', 500, 500, false, true, 'BANK', now() - interval '3 hours'),
         ($3, $5, $8, 'خزينة شيكات مخصصة فارغة', 'USD', 0, 0, false, true, 'CHECKS', now() - interval '2 hours'),
         ($4, $5, $9, 'خزينة الشيكات القياسية', 'USD', 0, 0, false, true, 'CHECKS', now() - interval '1 hour')`,
      [
        cashBoxId, bankBoxId, checksBoxCustomEmptyId, checksBoxStdId,
        companyId, `CSH-${tag}`, `BNK-${tag}`, `CCHK-${tag}`, `CHK-${tag}`,
      ],
    );

    await pool.query(
      `INSERT INTO customers (id, company_id, code, name, is_active) VALUES ($1, $2, $3, 'عميل اختبار N255', true)`,
      [customerId, companyId, `CU-${tag}`],
    );
    await pool.query(
      `INSERT INTO suppliers (id, company_id, code, name, is_active) VALUES ($1, $2, $3, 'مورد اختبار N255', true)`,
      [supplierId, companyId, `SU-${tag}`],
    );

    const token = signAuthToken({ sub: userId, companyId, username: `admin_n255_${tag}`, role: 'admin', permissions: [] });
    const headers = { authorization: `Bearer ${token}` };

    // 1. QA13-04 & QA13-05: Receipt voucher on BANK box with default paymentMethod='CASH' => stores 'BANK' & single audit event
    const bankVoucherRes = await app.inject({
      method: 'POST',
      url: '/api/vouchers',
      headers,
      payload: {
        voucherType: 'RECEIPT',
        voucherDate: '2026-12-25',
        cashboxId: bankBoxId,
        partyType: 'CUSTOMER',
        partyId: customerId,
        partyName: 'عميل اختبار N255',
        amount: 100,
        currencyCode: 'USD',
        paymentMethod: 'CASH',
        description: 'تحصيل بنكي اختبار N255',
      },
    });
    assert.equal(bankVoucherRes.statusCode, 201, bankVoucherRes.body);
    const bankVoucher = JSON.parse(bankVoucherRes.body).data;
    assert.equal(bankVoucher.payment_method, 'BANK', 'BANK cashbox must derive payment_method = BANK');

    const confirmBankRes = await app.inject({
      method: 'PATCH',
      url: `/api/vouchers/${bankVoucher.id}/confirm`,
      headers,
      payload: {},
    });
    assert.equal(confirmBankRes.statusCode, 200, confirmBankRes.body);

    const auditCountRes = await pool.query(
      `SELECT COUNT(*)::int AS cnt FROM audit_logs WHERE company_id=$1 AND entity_id=$2 AND action='VOUCHER_CONFIRMED' AND details->>'_partyAudit' = 'true'`,
      [companyId, bankVoucher.id],
    );
    assert.equal(auditCountRes.rows[0].cnt, 1, 'Voucher confirm must emit exactly 1 _partyAudit VOUCHER_CONFIRMED event');

    // 2. Receive check #1 (25 USD) into checksBoxStdId (NOT checksBoxCustomEmptyId)
    const rcpt1Res = await app.inject({
      method: 'POST',
      url: '/api/vouchers',
      headers,
      payload: {
        voucherType: 'RECEIPT',
        voucherDate: '2026-12-25',
        partyType: 'CUSTOMER',
        partyId: customerId,
        partyName: 'عميل اختبار N255',
        amount: 25,
        currencyCode: 'USD',
        paymentMethod: 'OTHER',
        lines: [{
          cashboxId: checksBoxStdId,
          paymentMethod: 'CHECK',
          amount: 25,
          checkDetails: {
            checkNo: `CHK-E-${tag}`,
            bankName: 'Test Bank',
            dueDate: '2026-12-30',
          },
        }],
      },
    });
    assert.equal(rcpt1Res.statusCode, 201, rcpt1Res.body);
    const rcpt1 = JSON.parse(rcpt1Res.body).data;
    const rcpt1Confirm = await app.inject({ method: 'PATCH', url: `/api/vouchers/${rcpt1.id}/confirm`, headers, payload: {} });
    assert.equal(rcpt1Confirm.statusCode, 200, rcpt1Confirm.body);

    const chk1Row = (await pool.query(`SELECT id, status FROM checks WHERE company_id=$1 AND check_no=$2`, [companyId, `CHK-E-${tag}`])).rows[0];
    assert.equal(chk1Row.status, 'RECEIVED');

    // 3. QA13-08 & QA13-09: Atomic endorse MUST pick checksBoxStdId (holding 25 USD), leave empty box at 0, and succeed
    const endorseRes = await app.inject({
      method: 'POST',
      url: '/api/vouchers/endorse-check',
      headers,
      payload: {
        checkId: chk1Row.id,
        partyType: 'SUPPLIER',
        partyId: supplierId,
        partyName: 'مورد اختبار N255',
        voucherDate: '2026-12-25',
        description: 'تظهير اختباري N255',
      },
    });
    assert.equal(endorseRes.statusCode, 201, endorseRes.body);
    const endorsed = JSON.parse(endorseRes.body).data;
    assert.equal(endorsed.status, 'CONFIRMED');
    assert.equal(endorsed.cashboxId, checksBoxStdId, 'Endorse must debit the actual receipt checks cashbox');

    const boxesAfter = await pool.query(`SELECT id, current_balance::float AS bal FROM cashboxes WHERE id IN ($1, $2)`, [checksBoxStdId, checksBoxCustomEmptyId]);
    const balMap = new Map(boxesAfter.rows.map((r) => [r.id, Number(r.bal)]));
    assert.equal(balMap.get(checksBoxStdId), 0, 'Actual checks box must go 25 -> 0');
    assert.equal(balMap.get(checksBoxCustomEmptyId), 0, 'Empty custom checks box must remain untouched at 0');

    // Re-endorsing the same check MUST fail with 400 and leave ZERO orphan DRAFT SD vouchers
    const draftCountBefore = (await pool.query(`SELECT COUNT(*)::int AS cnt FROM vouchers WHERE company_id=$1 AND voucher_type='PAYMENT' AND status='DRAFT'`, [companyId])).rows[0].cnt;
    const endorseAgainRes = await app.inject({
      method: 'POST',
      url: '/api/vouchers/endorse-check',
      headers,
      payload: {
        checkId: chk1Row.id,
        partyType: 'SUPPLIER',
        partyId: supplierId,
        partyName: 'مورد اختبار N255',
      },
    });
    assert.equal(endorseAgainRes.statusCode, 400);
    const draftCountAfter = (await pool.query(`SELECT COUNT(*)::int AS cnt FROM vouchers WHERE company_id=$1 AND voucher_type='PAYMENT' AND status='DRAFT'`, [companyId])).rows[0].cnt;
    assert.equal(draftCountAfter, draftCountBefore, 'Failed endorse must leave zero orphan DRAFT SD vouchers');

    // 4. QA13-02 & QA13-06: Receive check #2 (40 USD), reject deposit into CASH box, allow deposit into BANK box, clear with fee & verify amount_usd + expenses filter
    const rcpt2Res = await app.inject({
      method: 'POST',
      url: '/api/vouchers',
      headers,
      payload: {
        voucherType: 'RECEIPT',
        voucherDate: '2026-12-25',
        partyType: 'CUSTOMER',
        partyId: customerId,
        partyName: 'عميل اختبار N255',
        amount: 40,
        currencyCode: 'USD',
        paymentMethod: 'OTHER',
        lines: [{
          cashboxId: checksBoxStdId,
          paymentMethod: 'CHECK',
          amount: 40,
          checkDetails: {
            checkNo: `CHK-D-${tag}`,
            bankName: 'Test Bank',
            dueDate: '2026-12-30',
          },
        }],
      },
    });
    assert.equal(rcpt2Res.statusCode, 201, rcpt2Res.body);
    const rcpt2 = JSON.parse(rcpt2Res.body).data;
    assert.equal((await app.inject({ method: 'PATCH', url: `/api/vouchers/${rcpt2.id}/confirm`, headers, payload: {} })).statusCode, 200);
    const chk2Row = (await pool.query(`SELECT id FROM checks WHERE company_id=$1 AND check_no=$2`, [companyId, `CHK-D-${tag}`])).rows[0];

    const badDeposit = await app.inject({
      method: 'POST',
      url: `/api/checks/${chk2Row.id}/deposit`,
      headers,
      payload: { bankCashboxId: cashBoxId },
    });
    assert.equal(badDeposit.statusCode, 400, 'Deposit into CASH cashbox must be rejected with 400');

    const okDeposit = await app.inject({
      method: 'POST',
      url: `/api/checks/${chk2Row.id}/deposit`,
      headers,
      payload: { bankCashboxId: bankBoxId },
    });
    assert.equal(okDeposit.statusCode, 200, okDeposit.body);

    const clearRes = await app.inject({
      method: 'POST',
      url: `/api/checks/${chk2Row.id}/clear`,
      headers,
      payload: { collectionFee: { amount: 2, reason: 'عمولة اختبار N255' } },
    });
    assert.equal(clearRes.statusCode, 200, clearRes.body);

    const movRes = await pool.query(
      `SELECT source_type, amount::float AS amt, amount_usd::float AS usd, exchange_rate_to_usd::float AS fx
         FROM cashbox_movements
        WHERE company_id=$1 AND source_id=$2`,
      [companyId, chk2Row.id],
    );
    assert.ok(movRes.rows.length >= 3, 'Expected deposit out, deposit in, and check fee movements');
    for (const m of movRes.rows) {
      assert.equal(Number(m.usd), Number(m.amt), `Expected non-zero amount_usd for ${m.source_type}`);
      assert.equal(Number(m.fx), 1, `Expected rate=1 for USD movement ${m.source_type}`);
    }

    const expFilterRes = await app.inject({
      method: 'GET',
      url: '/api/cashboxes/movements/all?filter=expenses',
      headers,
    });
    assert.equal(expFilterRes.statusCode, 200, expFilterRes.body);
    const expRows = JSON.parse(expFilterRes.body).data as Array<{ source_type: string; source_no: string }>;
    assert.ok(expRows.some((r) => r.source_type === 'CHECK_FEE' && r.source_no === `CHK-D-${tag}`), 'expenses filter must include CHECK_FEE');

    // 5. QA15-01 & QA15-06: Partner company expense transaction with counterGlAccountId + party_name in GL journal
    const partnerRes = await app.inject({
      method: 'POST',
      url: '/api/partner-accounts',
      headers,
      payload: { name: `شريك اختبار ${tag}`, kind: 'PARTNER', classification: 'EQUITY_CURRENT' },
    });
    assert.equal(partnerRes.statusCode, 201, partnerRes.body);
    const partner = JSON.parse(partnerRes.body).data;

    const pTxnRes = await app.inject({
      method: 'POST',
      url: '/api/partner-accounts/transactions',
      headers,
      payload: {
        txnType: 'COMPANY_EXPENSE_BY_PARTNER',
        partnerId: partner.id,
        counterGlAccountId: expenseGlId,
        amount: 75,
        currencyCode: 'USD',
        txnDate: '2026-12-25',
        description: 'مصروف شريك N255',
      },
    });
    assert.equal(pTxnRes.statusCode, 201, pTxnRes.body);
    const pTxn = JSON.parse(pTxnRes.body).data;

    const pApproveRes = await app.inject({
      method: 'POST',
      url: `/api/partner-accounts/transactions/${pTxn.id}/approve`,
      headers,
      payload: {},
    });
    assert.equal(pApproveRes.statusCode, 200, pApproveRes.body);

    const glJournalRes = await app.inject({
      method: 'GET',
      url: `/api/finance/journal?search=${encodeURIComponent('مصروف شريك N255')}`,
      headers,
    });
    assert.equal(glJournalRes.statusCode, 200, glJournalRes.body);
    const jRows = JSON.parse(glJournalRes.body).data as Array<{ party_name: string | null; credit: number }>;
    assert.ok(jRows.some((r) => r.party_name === partner.name && Number(r.credit) === 75), 'GL journal must resolve partner name for PARTNER lines');
  } finally {
    await app.close();
    await pool.query(`DELETE FROM companies WHERE id=$1`, [companyId]).catch(() => undefined);
    await pool.end();
    await resetPool();
  }
});
