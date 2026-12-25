import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import pg from 'pg';
import { buildApp } from '../app.js';
import { resetPool } from '../db/pool.js';
import { signAuthToken } from '../middleware/auth.js';
import { confirmPurchaseInvoice } from '../services/purchaseInvoiceService.js';
import { reportInventoryRolls, reportRollsByWarehouse } from '../services/reportService.js';
import {
  reportInventoryCuttingEfficiency,
  reportInventoryValuation,
  reportProfitDetails,
  reportPurchasesDetails,
  reportSalesByColor,
  reportSalesMargins,
} from '../services/reportServiceMore.js';
import { getBalanceSheet } from '../services/balanceSheetService.js';
import { assertPeriodOpen } from '../services/accountingPeriodLockService.js';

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

test('N-0252: opening/waste GL 1130 & reversal, N249-01 line warehouse, valuation currency/filters/weight, balance sheet AR/AP split, period lock', async (t) => {
  if (!(await canConnectDb(TEST_DB_URL))) {
    t.skip(`Test PostgreSQL not reachable at ${TEST_DB_URL}`);
    return;
  }

  process.env.DATABASE_URL = TEST_DB_URL;
  process.env.ACTIVATION_REQUIRE_ACTIVE = 'false';
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'n0252-test-jwt-secret';
  await resetPool();

  const pool = new pg.Pool({ connectionString: TEST_DB_URL, max: 2 });
  const chkRes = await pool.query<{ def: string }>(
    `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'journal_entries_source_chk'`,
  );
  if (!String(chkRes.rows[0]?.def ?? '').includes('INVENTORY_WASTE')) {
    const migSql = await fs.readFile(path.resolve('server/src/db/migrations/313_inventory_gl_sources.sql'), 'utf8');
    await pool.query(migSql);
  }

  const companyId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const mainWhId = crypto.randomUUID();
  const readyWhId = crypto.randomUUID();
  const supplierId = crypto.randomUUID();
  const itemId = crypto.randomUUID();
  const tag = crypto.randomBytes(4).toString('hex');

  const app = await buildApp();

  try {
    await pool.query(
      `INSERT INTO companies (id, code, name, base_currency_code, default_currency_code, is_active)
       VALUES ($1, $2, $3, 'USD', 'USD', true)`,
      [companyId, `N252-${tag}`, `N0252 Co ${tag}`],
    );
    await pool.query(
      `INSERT INTO users (id, company_id, username, full_name, password_hash, role, is_active)
       VALUES ($1, $2, $3, 'N0252 Tester', 'x', 'admin', true)`,
      [userId, companyId, `n252_${tag}`],
    );
    await pool.query(
      `INSERT INTO warehouses (id, company_id, code, name, type, fabric_stage, is_active)
       VALUES ($1, $2, $3, 'Main WH', 'RAW', 'RAW', true),
              ($4, $2, $5, 'Ready WH', 'FINISHED', 'FINISHED', true)`,
      [mainWhId, companyId, `MWH-${tag}`, readyWhId, `RDY-${tag}`],
    );
    await pool.query(
      `INSERT INTO suppliers (id, company_id, code, name, is_active)
       VALUES ($1, $2, $3, 'N0252 Supplier', true)`,
      [supplierId, companyId, `SUP-${tag}`],
    );
    await pool.query(
      `INSERT INTO fabric_items (id, company_id, internal_code, supplier_code, name, unit, fabric_stage, is_active)
       VALUES ($1, $2, $3, 'DES-252', 'Poplin 252', 'meter', 'RAW', true)`,
      [itemId, companyId, `IT-${tag}`],
    );

    const token = signAuthToken({
      sub: userId,
      companyId,
      username: `n252_${tag}`,
      role: 'admin',
      permissions: [],
    });
    const headers = { authorization: `Bearer ${token}` };

    // 1) Opening/direct roll with unit_cost=2.00 USD, length=50m => GL 1130 DR 100 / 3001 CR 100
    const rollRes = await app.inject({
      method: 'POST',
      url: '/api/inventory/rolls',
      headers,
      payload: {
        itemId,
        warehouseId: mainWhId,
        lengthM: 50,
        actualWeightKg: 12.5,
        unitCost: 2,
        currencyCode: 'USD',
        barcode: `OP-${tag}`,
      },
    });
    assert.equal(rollRes.statusCode, 201, rollRes.body);
    const rollId = rollRes.json().data.id as string;

    const opGl = await pool.query(
      `SELECT ga.code, jl.debit::float AS dr, jl.credit::float AS cr
         FROM journal_lines jl
         JOIN journal_entries je ON je.id = jl.entry_id
         JOIN gl_accounts ga ON ga.id = jl.gl_account_id
        WHERE je.company_id=$1 AND je.source_type='INVENTORY_OPENING' AND je.source_id=$2
        ORDER BY ga.code`,
      [companyId, rollId],
    );
    assert.equal(opGl.rows.length, 2);
    assert.equal(opGl.rows[0].code, '1130');
    assert.equal(opGl.rows[0].dr, 100);
    assert.equal(opGl.rows[1].code, '3001');
    assert.equal(opGl.rows[1].cr, 100);

    // 2) Waste 10m of that roll (20 USD) => GL 6208 DR 20 / 1130 CR 20; then cancel => restores length=50m & reverses GL
    const wCreate = await app.inject({
      method: 'POST',
      url: '/api/inventory/waste',
      headers,
      payload: {
        warehouseId: mainWhId,
        wasteType: 'DAMAGE',
        lines: [{ fabricRollId: rollId, quantity: 1, wasteLengthM: 10 }],
      },
    });
    assert.equal(wCreate.statusCode, 201, wCreate.body);
    const wasteId = wCreate.json().data.id as string;

    const wConfirm = await app.inject({ method: 'PATCH', url: `/api/inventory/waste/${wasteId}/confirm`, headers });
    assert.equal(wConfirm.statusCode, 200, wConfirm.body);

    const wGl = await pool.query(
      `SELECT ga.code, jl.debit::float AS dr, jl.credit::float AS cr
         FROM journal_lines jl
         JOIN journal_entries je ON je.id = jl.entry_id
         JOIN gl_accounts ga ON ga.id = jl.gl_account_id
        WHERE je.company_id=$1 AND je.source_type='INVENTORY_WASTE' AND je.source_id=$2
        ORDER BY ga.code`,
      [companyId, wasteId],
    );
    assert.equal(wGl.rows.length, 2);
    assert.equal(wGl.rows[0].code, '1130');
    assert.equal(wGl.rows[0].cr, 20);
    assert.equal(wGl.rows[1].code, '6208');
    assert.equal(wGl.rows[1].dr, 20);

    const wCancel = await app.inject({ method: 'PATCH', url: `/api/inventory/waste/${wasteId}/cancel`, headers });
    assert.equal(wCancel.statusCode, 200, wCancel.body);
    const rollAfterCancel = await pool.query('SELECT length_m::float AS l, status FROM fabric_rolls WHERE id=$1', [rollId]);
    assert.equal(rollAfterCancel.rows[0].l, 50);
    assert.equal(rollAfterCancel.rows[0].status, 'AVAILABLE');

    const wRev = await pool.query(
      `SELECT count(*)::int AS c FROM journal_entries WHERE company_id=$1 AND source_type='INVENTORY_WASTE_REVERSAL' AND source_id=$2`,
      [companyId, wasteId],
    );
    assert.equal(wRev.rows[0].c, 1);

    // 3) N249-01: purchase invoice with header warehouse_id=NULL ("حسب البند") and line warehouse_id=readyWhId
    const piId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO purchase_invoices (id, company_id, invoice_no, supplier_id, warehouse_id, invoice_date, currency_code, document_status, subtotal, total_amount, paid_amount, remaining_amount)
       VALUES ($1,$2,$3,$4,NULL,'2026-12-25','USD','DRAFT',100,100,0,100)`,
      [piId, companyId, `PI-${tag}`, supplierId],
    );
    await pool.query(
      `INSERT INTO purchase_invoice_lines (company_id, invoice_id, line_no, description, quantity, unit, unit_cost, line_total, warehouse_id, metadata)
       VALUES ($1,$2,1,'Ready Fabric',20,'meter',5,100,$3,$4::jsonb)`,
      [companyId, piId, readyWhId, JSON.stringify({ materialName: 'Ready Fabric', designCode: 'RDY-252', fabricStage: 'FINISHED' })],
    );
    const pc = await pool.connect();
    try {
      await pc.query('BEGIN');
      await confirmPurchaseInvoice(pc, companyId, userId, piId);
      await pc.query('COMMIT');
    } catch (e) {
      await pc.query('ROLLBACK');
      throw e;
    } finally {
      pc.release();
    }
    const piRoll = await pool.query(
      `SELECT warehouse_id FROM fabric_rolls WHERE company_id=$1 AND purchase_invoice_no=$2`,
      [companyId, `PI-${tag}`],
    );
    assert.equal(piRoll.rows.length, 1);
    assert.equal(piRoll.rows[0].warehouse_id, readyWhId);

    // 4) Valuation report separates USD and TRY, filters by warehouseId, and reports actual weight kg
    await pool.query(
      `INSERT INTO fabric_rolls (id, company_id, barcode, item_id, warehouse_id, length_m, actual_weight_kg, unit_cost, currency_code, status, entry_basis)
       VALUES ($1,$2,$3,$4,$5,10,3.5,100,'TRY','AVAILABLE','LENGTH')`,
      [crypto.randomUUID(), companyId, `TRY-${tag}`, itemId, mainWhId],
    );
    const valMain = await reportInventoryValuation(companyId, { warehouseId: mainWhId });
    const usdRow = valMain.rows.find((r) => r.currency_code === 'USD');
    const tryRow = valMain.rows.find((r) => r.currency_code === 'TRY');
    assert.ok(usdRow && tryRow, 'USD and TRY must be separated');
    assert.equal(Number(usdRow.total_kg), 12.5);
    assert.equal(Number(tryRow.est_value), 1000);
    const valReady = await reportInventoryValuation(companyId, { warehouseId: readyWhId });
    assert.equal(valReady.rows.some((r) => r.currency_code === 'TRY'), false);

    // 5) Balance sheet separates AP (2100) credit balance cleanly
    const bs = await getBalanceSheet(companyId, { asOf: '2026-12-31', currency: 'USD' });
    const usdBs = bs.currencies.find((c) => c.currency === 'USD');
    assert.ok(usdBs);
    assert.equal(usdBs.balanced, true);
    assert.ok(usdBs.liabilities.lines.some((l) => l.code === '2100' && l.amount === 100));

    // 6) Accounting period lock blocks dates <= lockedThrough and allows after reopening
    const lockRes = await app.inject({
      method: 'PUT',
      url: '/api/accounting-period-lock',
      headers,
      payload: { lockedThrough: '2026-12-20', reason: 'إغلاق شهري للاختبار' },
    });
    assert.equal(lockRes.statusCode, 200, lockRes.body);
    await assert.rejects(() => assertPeriodOpen(pool, companyId, '2026-12-15'), /مقفل|مغلق|محاسبية/);
    const unlockRes = await app.inject({
      method: 'PUT',
      url: '/api/accounting-period-lock',
      headers,
      payload: { lockedThrough: null, reason: 'إعادة فتح بعد المراجعة' },
    });
    assert.equal(unlockRes.statusCode, 200, unlockRes.body);
    await assert.doesNotReject(() => assertPeriodOpen(pool, companyId, '2026-12-15'));

    // 7) QA-18 follow-up audit checks:
    // - reportRollsByWarehouse filters by warehouseId
    const byWhMain = await reportRollsByWarehouse(companyId, { warehouseId: mainWhId });
    assert.ok(byWhMain.rows.length >= 1);
    assert.ok(byWhMain.rows.every((r) => String(r.warehouse_name) === 'Main WH'));
    const byWhReady = await reportRollsByWarehouse(companyId, { warehouseId: readyWhId });
    assert.ok(byWhReady.rows.every((r) => String(r.warehouse_name) === 'Ready WH'));

    // - reportInventoryRolls separates wasted_length_m from sold_length_m
    const invRolls = await reportInventoryRolls(companyId, { warehouseId: mainWhId });
    assert.ok(invRolls.columns.some((c) => c.key === 'wasted_length_m'));

    // - reportPurchasesDetails reads original qty from purchase_invoice_lines & filters by warehouseId
    const purReady = await reportPurchasesDetails(companyId, { warehouseId: readyWhId, search: `PI-${tag}` });
    assert.equal(purReady.rows.length, 1);
    assert.equal(Number(purReady.rows[0].length_m), 20);
    const purMain = await reportPurchasesDetails(companyId, { warehouseId: mainWhId, search: `PI-${tag}` });
    assert.equal(purMain.rows.length, 0);

    // - reportSalesByColor, reportSalesMargins, reportInventoryCuttingEfficiency, reportProfitDetails (invoice & line)
    const [byColor, margins, cutting, profInv, profLine] = await Promise.all([
      reportSalesByColor(companyId, {}),
      reportSalesMargins(companyId, {}),
      reportInventoryCuttingEfficiency(companyId, {}),
      reportProfitDetails(companyId, { detailLevel: 'invoice' }),
      reportProfitDetails(companyId, { detailLevel: 'line' }),
    ]);
    assert.equal(byColor.key, 'sa_color');
    assert.equal(margins.key, 'sa_margins');
    assert.equal(cutting.key, 'inv_cut');
    assert.ok(profInv.rows !== undefined);
    assert.ok(profLine.rows !== undefined);
  } finally {
    await app.close().catch(() => undefined);
    await pool.query('DELETE FROM companies WHERE id=$1', [companyId]).catch(() => undefined);
    await pool.end().catch(() => undefined);
    await resetPool();
  }
});
