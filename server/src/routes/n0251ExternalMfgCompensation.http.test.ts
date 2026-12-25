import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import pg from 'pg';
import { buildApp } from '../app.js';
import { resetPool } from '../db/pool.js';
import { signAuthToken } from '../middleware/auth.js';
import { createExternalJob, postExternalJobFee } from '../services/externalJobService.js';
import { listOpenDispatchBalances } from '../services/externalJobPurchaseMatchingService.js';
import { postExternalCompensationToGl } from '../services/glPostingService.js';
import { getPartyBalances } from '../services/partyBalancesService.js';
import { getSupplierStatement } from '../services/partyStatementService.js';
import { linkSellBuyDoc } from '../services/externalSellBuyService.js';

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

test('N-0251: EJ fee capitalization (GL 1130 & unit_cost), dispatch snapshots, EC in statement/balances, QC Hold excluded, SB customer check', async (t) => {
  if (!(await canConnectDb(TEST_DB_URL))) {
    t.skip(`Test PostgreSQL not reachable at ${TEST_DB_URL}`);
    return;
  }

  process.env.DATABASE_URL = TEST_DB_URL;
  process.env.ACTIVATION_REQUIRE_ACTIVE = 'false';
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'n0251-test-jwt-secret';
  await resetPool();

  const pool = new pg.Pool({ connectionString: TEST_DB_URL, max: 2 });
  // Ensure migration 312 is applied idempotently
  const migSql = await fs.readFile(path.resolve('server/src/db/migrations/312_external_job_dispatch_snapshots.sql'), 'utf8');
  await pool.query(migSql);

  const companyId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const rawWhId = crypto.randomUUID();
  const supplierId = crypto.randomUUID();
  const wrongCustId = crypto.randomUUID();
  const rawItemId = crypto.randomUUID();
  const finItemId = crypto.randomUUID();
  const rawRollId = crypto.randomUUID();
  const outRollId = crypto.randomUUID();
  const tag = crypto.randomBytes(4).toString('hex');

  const app = await buildApp();

  try {
    await pool.query(
      `INSERT INTO companies (id, code, name, base_currency_code, default_currency_code, is_active)
       VALUES ($1, $2, $3, 'USD', 'USD', true)`,
      [companyId, `N251-${tag}`, `N0251 Co ${tag}`],
    );
    await pool.query(
      `INSERT INTO users (id, company_id, username, full_name, password_hash, role, is_active)
       VALUES ($1, $2, $3, 'N0251 Tester', 'x', 'admin', true)`,
      [userId, companyId, `n251_${tag}`],
    );
    await pool.query(
      `INSERT INTO warehouses (id, company_id, code, name, type, fabric_stage, is_active)
       VALUES ($1, $2, $3, 'Raw WH', 'RAW', 'RAW', true)`,
      [rawWhId, companyId, `RWH-${tag}`],
    );
    await pool.query(
      `INSERT INTO suppliers (id, company_id, code, name, phone, is_active)
       VALUES ($1, $2, $3, 'Dye House TR', '555000111', true)`,
      [supplierId, companyId, `SUP-${tag}`],
    );
    await pool.query(
      `INSERT INTO customers (id, company_id, code, name, phone, is_active)
       VALUES ($1, $2, $3, 'Unrelated Customer', '999888777', true)`,
      [wrongCustId, companyId, `WC-${tag}`],
    );
    await pool.query(
      `INSERT INTO fabric_items (id, company_id, internal_code, supplier_code, name, unit, fabric_stage, is_active)
       VALUES ($1, $2, $3, 'DES-RAW-1', 'Raw Fabric', 'meter', 'RAW', true),
              ($4, $2, $5, 'DES-FIN-1', 'Finished Fabric', 'meter', 'FINISHED', true)`,
      [rawItemId, companyId, `IR-${tag}`, finItemId, `IF-${tag}`],
    );
    await pool.query(
      `INSERT INTO fabric_rolls (id, company_id, barcode, item_id, warehouse_id, length_m, actual_weight_kg, calculated_weight_kg, lot_no, unit_cost, currency_code, status, entry_basis)
       VALUES ($1, $2, $3, $4, $5, 100, 22.5, 22.5, 'LOT-DISP-99', 1.50, 'USD', 'AVAILABLE', 'LENGTH')`,
      [rawRollId, companyId, `RB-${tag}`, rawItemId, rawWhId],
    );

    const token = signAuthToken({
      sub: userId,
      companyId,
      username: `n251_${tag}`,
      role: 'admin',
      permissions: [],
    });
    const headers = { authorization: `Bearer ${token}` };

    // 1) Create EJ job (DRAFT) and verify frozen dispatch snapshots (weight, lot_no, design_code)
    const c1 = await pool.connect();
    let jobId = '';
    try {
      await c1.query('BEGIN');
      const created = await createExternalJob(c1, companyId, userId, {
        supplierId,
        sentDate: '2026-12-25',
        processDescription: 'Dyeing',
        lines: [{ rollId: rawRollId }],
        feeAmount: 50,
        feeCurrencyCode: 'USD',
      });
      jobId = created.id;
      await c1.query('COMMIT');
    } catch (e) {
      await c1.query('ROLLBACK');
      throw e;
    } finally {
      c1.release();
    }

    const snap = await pool.query(
      `SELECT sent_weight_kg::float AS w, sent_lot_no AS lot, sent_design_code AS des, sent_item_id
         FROM external_job_lines WHERE job_id=$1 AND company_id=$2`,
      [jobId, companyId],
    );
    assert.equal(snap.rows[0].w, 22.5);
    assert.equal(snap.rows[0].lot, 'LOT-DISP-99');
    assert.equal(snap.rows[0].des, 'DES-RAW-1');
    assert.equal(snap.rows[0].sent_item_id, rawItemId);

    // Mutate live roll weight/lot to prove snapshot stays frozen
    await pool.query(
      `UPDATE fabric_rolls SET actual_weight_kg=0, lot_no='CHANGED-LOT' WHERE id=$1`,
      [rawRollId],
    );
    const snapAfter = await pool.query(
      `SELECT sent_weight_kg::float AS w, sent_lot_no AS lot FROM external_job_lines WHERE job_id=$1 AND company_id=$2`,
      [jobId, companyId],
    );
    assert.equal(snapAfter.rows[0].w, 22.5);
    assert.equal(snapAfter.rows[0].lot, 'LOT-DISP-99');

    // Confirm job, attach a received output roll (100m, unit_cost=1.50), then post fee -> must capitalize onto GL 1130 & unit_cost=2.00
    await pool.query(`UPDATE external_jobs SET document_status='CONFIRMED' WHERE id=$1`, [jobId]);
    await pool.query(
      `INSERT INTO fabric_rolls (id, company_id, barcode, item_id, warehouse_id, length_m, actual_weight_kg, unit_cost, currency_code, status, entry_basis)
       VALUES ($1, $2, $3, $4, $5, 100, 22.5, 1.50, 'USD', 'AVAILABLE', 'LENGTH')`,
      [outRollId, companyId, `OUT-${tag}`, finItemId, rawWhId],
    );
    const batchId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO external_job_return_batches (id, company_id, job_id, request_id, request_hash, dye_paper_no, received_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [batchId, companyId, jobId, crypto.randomUUID(), `HASH-${tag}`, `DP-${tag}`, userId],
    );
    const srcLineId = (await pool.query('SELECT id FROM external_job_lines WHERE job_id=$1', [jobId])).rows[0].id as string;
    await pool.query(
      `INSERT INTO external_job_return_lines (company_id, job_id, batch_id, source_line_id, result_roll_id, original_barcode, length_m, weight_kg)
       VALUES ($1, $2, $3, $4, $5, $6, 100, 22.5)`,
      [companyId, jobId, batchId, srcLineId, outRollId, `RB-${tag}`],
    );

    const c2 = await pool.connect();
    try {
      await c2.query('BEGIN');
      await postExternalJobFee(c2, companyId, userId, jobId);
      await c2.query('COMMIT');
    } catch (e) {
      await c2.query('ROLLBACK');
      throw e;
    } finally {
      c2.release();
    }

    const outCost = await pool.query('SELECT unit_cost::float AS c FROM fabric_rolls WHERE id=$1', [outRollId]);
    assert.equal(outCost.rows[0].c, 2.0); // 1.50 + (50 / 100)

    const invGl = await pool.query(
      `SELECT SUM(jl.debit)::float AS dr
         FROM journal_lines jl
         JOIN journal_entries je ON je.id = jl.entry_id
         JOIN gl_accounts ga ON ga.id = jl.gl_account_id
        WHERE je.company_id=$1 AND je.source_type='EXTERNAL_JOB_FEE' AND je.source_id=$2 AND ga.code='1130'`,
      [companyId, jobId],
    );
    assert.equal(invGl.rows[0].dr, 50);

    const svcInvCount = await pool.query(
      `SELECT count(*)::int AS c FROM external_service_invoices WHERE company_id=$1 AND supplemental_for_job_id=$2`,
      [companyId, jobId],
    );
    assert.equal(svcInvCount.rows[0].c, 1);

    // Closed job must NOT appear in listOpenDispatchBalances
    const prepId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO external_job_preparation_types (id, company_id, name, is_active) VALUES ($1, $2, $3, true)`,
      [prepId, companyId, `Dye-${tag}`],
    );
    await pool.query(
      `UPDATE external_jobs
          SET job_kind='PROCESSING', fabric_stage='RAW', preparation_type_id=$2,
              source_warehouse_id=$3, supplier_order_no=$4, lifecycle_closed_at=now()
        WHERE id=$1`,
      [jobId, prepId, rawWhId, 1],
    );
    const openDispatches = await listOpenDispatchBalances(pool, companyId);
    assert.equal(openDispatches.length, 0);

    // 2) External compensation (EC) of 2.50 USD must appear in supplier statement & balances matching GL 2100
    const ecId = crypto.randomUUID();
    const c3 = await pool.connect();
    try {
      await c3.query('BEGIN');
      await postExternalCompensationToGl(c3, {
        companyId,
        compId: ecId,
        compNo: `EC-${tag}`,
        entryDate: '2026-12-25',
        supplierId,
        amount: 2.5,
        currencyCode: 'USD',
        userId,
      });
      await c3.query('COMMIT');
    } catch (e) {
      await c3.query('ROLLBACK');
      throw e;
    } finally {
      c3.release();
    }

    const stmt = await getSupplierStatement(companyId, supplierId, {
      fromDate: '2026-01-01',
      toDate: '2026-12-31',
    });
    const ecRow = stmt.rows.find((r) => r.sourceType === 'EXTERNAL_COMPENSATION');
    assert.ok(ecRow, 'EC row must appear in supplier statement');
    assert.equal(Number(ecRow.debit), 2.5);

    const supBal = await getPartyBalances(pool, companyId, 'SUPPLIER', { search: `SUP-${tag}` });
    const usdBal = supBal.rows[0]?.currencies.find((b) => b.currency === 'USD');
    // 50 credit (fee) - 2.50 debit (compensation) = 47.50 owed to supplier
    assert.equal(usdBal?.balance, 47.5);

    // 3) QC Hold roll excluded from onlyAvailable list
    await pool.query(`UPDATE fabric_rolls SET inspection_hold_ref='EC-HOLD-1' WHERE id=$1`, [outRollId]);
    const availRes = await app.inject({
      method: 'GET',
      url: `/api/inventory/rolls?itemId=${finItemId}&onlyAvailable=true`,
      headers,
    });
    assert.equal(availRes.statusCode, 200);
    assert.equal((availRes.json().data as Array<{ id: string }>).some((r) => r.id === outRollId), false);

    // 4) SB rejects linking a SALES invoice for an unrelated customer
    const sbOrderId = crypto.randomUUID();
    const saleInvId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO external_sell_buy_orders (id, company_id, order_no, supplier_id, status, created_by)
       VALUES ($1, $2, $3, $4, 'OPEN', $5)`,
      [sbOrderId, companyId, `SB-${tag}`, supplierId, userId],
    );
    await pool.query(
      `INSERT INTO sales_invoices (id, company_id, invoice_no, customer_id, warehouse_id, invoice_date, currency_code, document_status, subtotal, total_amount, paid_amount, remaining_amount)
       VALUES ($1, $2, $3, $4, $5, '2026-12-25', 'USD', 'CONFIRMED', 100, 100, 0, 100)`,
      [saleInvId, companyId, `SBINV-${tag}`, wrongCustId, rawWhId],
    );
    await assert.rejects(
      () => linkSellBuyDoc(pool as unknown as pg.PoolClient, companyId, userId, sbOrderId, { docType: 'SALES', invoiceId: saleInvId }),
      /لا يطابق جهة التصنيع/,
    );
  } finally {
    await app.close().catch(() => undefined);
    await pool.query('DELETE FROM companies WHERE id=$1', [companyId]).catch(() => undefined);
    await pool.end().catch(() => undefined);
    await resetPool();
  }
});
