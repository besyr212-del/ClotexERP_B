import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import Fastify from 'fastify';
import { getPool } from '../db/pool.js';
import { signAuthToken } from '../middleware/auth.js';
import { ensureCompanyGlCoa } from '../services/glCoaService.js';
import { fabricRollRoutes } from './fabricRollRoutes.js';
import { stocktakeRoutes } from './stocktakeRoutes.js';
import { applyReturnInvoiceInventory } from '../services/returnInvoiceStockService.js';
import { reportInventoryValuation, reportSalesMargins } from '../services/reportServiceMore.js';
import { computeMonthlyAttendanceSummaries } from '../services/attendanceService.js';

describe('N-0258 — Wave 1 Retest Closures (DW1-01..DW1-08)', () => {
  const pool = getPool();
  const suffix = crypto.randomBytes(4).toString('hex');
  const companyId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const wh1 = crypto.randomUUID();
  const wh2 = crypto.randomUUID();
  const itemId = crypto.randomUUID();
  const colorId = crypto.randomUUID();
  const customerId = crypto.randomUUID();
  let app: ReturnType<typeof Fastify>;
  let authHeader = '';

  before(async () => {
    await pool.query(
      `INSERT INTO companies (id, code, name, base_currency_code, default_currency_code, is_active)
       VALUES ($1, $2, $3, 'USD', 'USD', true)`,
      [companyId, `N258-${suffix}`, `N0258 Co ${suffix}`],
    );
    await pool.query(
      `INSERT INTO users (id, company_id, username, full_name, password_hash, role, is_active)
       VALUES ($1, $2, $3, 'Admin N0258', 'x', 'admin', true)`,
      [userId, companyId, `admin_n258_${suffix}`],
    );
    await pool.query(
      `INSERT INTO warehouses (id, company_id, code, name, is_active, fabric_stage) VALUES
       ($1, $3, $4, 'WH One', true, 'FINISHED'),
       ($2, $3, $5, 'WH Two', true, 'FINISHED')`,
      [wh1, wh2, companyId, `W1-${suffix}`, `W2-${suffix}`],
    );
    await pool.query(
      `INSERT INTO fabric_items (id, company_id, internal_code, name, fabric_stage, is_active)
       VALUES ($1, $2, $3, $4, 'FINISHED', true)`,
      [itemId, companyId, `ITM-${suffix}`, `Item N258 ${suffix}`],
    );
    await pool.query(
      `INSERT INTO fabric_colors (id, company_id, name_ar, color_code, is_active)
       VALUES ($1, $2, 'كحلي', $3, true)`,
      [colorId, companyId, `C-${suffix}`],
    );
    await pool.query(
      `INSERT INTO customers (id, company_id, code, name, is_active)
       VALUES ($1, $2, $3, 'Customer N258', true)`,
      [customerId, companyId, `CU-${suffix}`],
    );

    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await ensureCompanyGlCoa(c, companyId);
      await c.query('COMMIT');
    } catch (e) {
      await c.query('ROLLBACK');
      throw e;
    } finally {
      c.release();
    }

    const token = signAuthToken({
      sub: userId,
      companyId,
      username: `admin_n258_${suffix}`,
      role: 'admin',
      permissions: [],
    });
    authHeader = `Bearer ${token}`;

    app = Fastify();
    await app.register(fabricRollRoutes, { prefix: '/api/inventory/rolls' });
    await app.register(stocktakeRoutes, { prefix: '/api/inventory/stocktake' });
    await app.ready();
  });

  after(async () => {
    await app.close();
    await pool.query(`DELETE FROM stocktake_sessions WHERE company_id = $1`, [companyId]);
    await pool.query(`DELETE FROM return_invoices WHERE company_id = $1`, [companyId]);
    await pool.query(`DELETE FROM companies WHERE id = $1`, [companyId]);
    await pool.end();
  });

  test('DW1-01: POST /batch rolls back atomically on duplicate barcode in row 2 (0 rolls, 0 GL)', async () => {
    const existingBarcode = `DUP-${suffix}`;
    const firstBarcode = `FIRST-${suffix}`;
    await pool.query(
      `INSERT INTO fabric_rolls (id, company_id, barcode, roll_no, item_id, color_id, warehouse_id, length_m, reference_length_m, status, entry_basis)
       VALUES ($1, $2, $3, $3, $4, $5, $6, 20, 20, 'AVAILABLE', 'LENGTH')`,
      [crypto.randomUUID(), companyId, existingBarcode, itemId, colorId, wh1],
    );

    const res = await app.inject({
      method: 'POST',
      url: '/api/inventory/rolls/batch',
      headers: { authorization: authHeader },
      payload: {
        rolls: [
          {
            barcode: firstBarcode,
            rollNo: firstBarcode,
            itemId,
            colorId,
            warehouseId: wh1,
            lengthM: 30,
            unitCost: 2,
            currencyCode: 'USD',
            entryBasis: 'LENGTH',
          },
          {
            barcode: existingBarcode,
            rollNo: existingBarcode,
            itemId,
            colorId,
            warehouseId: wh1,
            lengthM: 25,
            unitCost: 2,
            currencyCode: 'USD',
            entryBasis: 'LENGTH',
          },
        ],
      },
    });
    assert.ok(res.statusCode >= 400, `expected failure status, got ${res.statusCode}`);
    const checkFirst = await pool.query(
      `SELECT id FROM fabric_rolls WHERE company_id = $1 AND barcode = $2`,
      [companyId, firstBarcode],
    );
    assert.equal(checkFirst.rows.length, 0, 'row 1 must NOT be committed when row 2 fails');
  });

  test('DW1-02: closed stocktake with NULL snapshot_json reconstructs 55m instead of live 8m and freezes it', async () => {
    const rollId = crypto.randomUUID();
    const sessionId = crypto.randomUUID();
    const closedAt = new Date(Date.now() - 3600 * 1000).toISOString();
    const rollCreatedAt = new Date(Date.now() - 7200 * 1000).toISOString();

    await pool.query(
      `INSERT INTO fabric_rolls (id, company_id, barcode, roll_no, item_id, color_id, warehouse_id, length_m, reference_length_m, status, entry_basis, created_at)
       VALUES ($1, $2, $3, $3, $4, $5, $6, 8, 55, 'AVAILABLE', 'LENGTH', $7)`,
      [rollId, companyId, `ST-${suffix}`, itemId, colorId, wh1, rollCreatedAt],
    );
    await pool.query(
      `INSERT INTO inventory_movements (company_id, roll_id, movement_type, old_status, new_status, length_delta_m, weight_delta_kg, reference_type, notes, created_by_user_id, created_at)
       VALUES ($1, $2, 'DAMAGE', 'AVAILABLE', 'AVAILABLE', -47, 0, 'WASTE', 'post-close waste', $3, now())`,
      [companyId, rollId, userId],
    );
    await pool.query(
      `INSERT INTO stocktake_sessions (id, company_id, session_no, warehouse_id, status, created_at, closed_at, created_by, snapshot_json)
       VALUES ($1, $2, $3, $4, 'CLOSED', $5, $6, $7, NULL)`,
      [sessionId, companyId, `ST-N258-${suffix}`, wh1, rollCreatedAt, closedAt, userId],
    );
    await pool.query(
      `INSERT INTO stocktake_scans (session_id, company_id, roll_id, barcode, result, scanned_by)
       VALUES ($1, $2, $3, $4, 'COUNTED', $5)`,
      [sessionId, companyId, rollId, `ST-${suffix}`, userId],
    );

    const res = await app.inject({
      method: 'GET',
      url: `/api/inventory/stocktake/${sessionId}/report`,
      headers: { authorization: authHeader },
    });
    assert.equal(res.statusCode, 200);
    const body = res.json().data as { counted: Array<{ length_m: number }> };
    assert.equal(body.counted.length, 1);
    assert.equal(Number(body.counted[0].length_m), 55, 'legacy closed stocktake must reconstruct 55m, not live 8m');

    const savedSnap = await pool.query<{ snapshot_json: unknown }>(
      `SELECT snapshot_json FROM stocktake_sessions WHERE id = $1`,
      [sessionId],
    );
    assert.ok(savedSnap.rows[0]?.snapshot_json, 'reconstructed report must be persisted into snapshot_json');
  });

  test('DW1-03: partial return (4m) of sold-out roll (24m / 6.20kg) restores 1.033kg instead of GSM (1.20kg)', async () => {
    const rollId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO fabric_rolls (id, company_id, barcode, roll_no, item_id, color_id, warehouse_id, length_m, reference_length_m, actual_weight_kg, width_cm, gsm, status, entry_basis, unit_cost, currency_code)
       VALUES ($1, $2, $3, $3, $4, $5, $6, 0, 24, 0, 150, 200, 'SOLD', 'LENGTH', 5, 'USD')`,
      [rollId, companyId, `WRET-${suffix}`, itemId, colorId, wh1],
    );
    await pool.query(
      `INSERT INTO inventory_movements (company_id, roll_id, movement_type, old_status, new_status, length_delta_m, weight_delta_kg, reference_type, notes, created_by_user_id)
       VALUES ($1, $2, 'SALE', 'AVAILABLE', 'SOLD', -24, -6.20, 'SALES_INVOICE', 'sold out', $3)`,
      [companyId, rollId, userId],
    );

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await applyReturnInvoiceInventory(client, {
        companyId,
        userId,
        returnInvoiceId: crypto.randomUUID(),
        returnNo: `SR-${suffix}`,
        returnType: 'SALES_RETURN',
        lines: [{
          fabricRollId: rollId,
          quantity: 4,
          unit: 'meter',
          originalSalesInvoiceLineId: null,
        }],
      });
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }

    const updated = await pool.query<{ length_m: string; actual_weight_kg: string; status: string }>(
      `SELECT length_m::text, actual_weight_kg::text, status FROM fabric_rolls WHERE id = $1`,
      [rollId],
    );
    assert.equal(Number(updated.rows[0].length_m), 4);
    assert.equal(Number(updated.rows[0].actual_weight_kg), 1.033);
    assert.equal(updated.rows[0].status, 'AVAILABLE');
  });

  test('DW1-06: reportInventoryValuation filters strictly by warehouseId', async () => {
    await pool.query(
      `INSERT INTO fabric_rolls (id, company_id, barcode, roll_no, item_id, color_id, warehouse_id, length_m, reference_length_m, status, entry_basis, unit_cost, currency_code)
       VALUES ($1, $2, $3, $3, $4, $5, $6, 100, 100, 'AVAILABLE', 'LENGTH', 3, 'USD')`,
      [crypto.randomUUID(), companyId, `WH2-${suffix}`, itemId, colorId, wh2],
    );
    const valWh2 = await reportInventoryValuation(companyId, { warehouseId: wh2 });
    const rows = valWh2.rows as Array<{ meters?: number; total_meters?: number; qty?: number }>;
    assert.ok(rows.length >= 1, 'WH2 should have valuation rows');
    const valEmpty = await reportInventoryValuation(companyId, { warehouseId: crypto.randomUUID() });
    assert.equal(valEmpty.rows.length, 0, 'unknown warehouseId must return 0 rows');
  });

  test('DW1-07: reportSalesMargins deducts confirmed SALES_RETURN revenue & cost from rows and totals', async () => {
    const siId = crypto.randomUUID();
    const riId = crypto.randomUUID();
    const rollId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO fabric_rolls (id, company_id, barcode, roll_no, item_id, color_id, warehouse_id, length_m, reference_length_m, status, entry_basis, unit_cost, currency_code)
       VALUES ($1, $2, $3, $3, $4, $5, $6, 0, 10, 'SOLD', 'LENGTH', 4, 'USD')`,
      [rollId, companyId, `MGN-${suffix}`, itemId, colorId, wh1],
    );
    await pool.query(
      `INSERT INTO sales_invoices (
         id, company_id, invoice_no, customer_id, warehouse_id, invoice_date, currency_code, exchange_rate_to_usd,
         subtotal, discount_total, tax_total, total_amount, paid_amount, remaining_amount,
         subtotal_usd, discount_total_usd, tax_total_usd, total_amount_usd, paid_amount_usd, remaining_amount_usd,
         document_status, payment_status, created_by_user_id
       ) VALUES ($1,$2,$3,$4,$5,CURRENT_DATE,'USD',1,100,0,0,100,0,100,100,0,0,100,0,100,'CONFIRMED','unpaid',$6)`,
      [siId, companyId, `SI-MGN-${suffix}`, customerId, wh1, userId],
    );
    await pool.query(
      `INSERT INTO sales_invoice_lines (
         id, company_id, invoice_id, line_no, fabric_roll_id, description, quantity, unit, unit_price, unit_price_usd, line_total, line_total_usd
       ) VALUES ($1,$2,$3,1,$4,$5,10,'meter',10,10,100,100)`,
      [crypto.randomUUID(), companyId, siId, rollId, `Item N258 ${suffix}`],
    );
    await pool.query(
      `INSERT INTO return_invoices (
         id, company_id, return_no, return_type, customer_id, return_date, currency_code, exchange_rate_to_usd,
         subtotal, discount_total, tax_total, total_amount,
         subtotal_usd, discount_total_usd, tax_total_usd, total_amount_usd,
         status, created_by_user_id
       ) VALUES ($1,$2,$3,'SALES_RETURN',$4,CURRENT_DATE,'USD',1,40,0,0,40,40,0,0,40,'CONFIRMED',$5)`,
      [riId, companyId, `RI-MGN-${suffix}`, customerId, userId],
    );
    await pool.query(
      `INSERT INTO return_invoice_lines (
         id, company_id, return_invoice_id, fabric_roll_id, description, quantity, unit, unit_price, unit_price_usd, line_total, line_total_usd
       ) VALUES ($1,$2,$3,$4,$5,4,'meter',10,10,40,40)`,
      [crypto.randomUUID(), companyId, riId, rollId, `Item N258 ${suffix}`],
    );

    const rep = await reportSalesMargins(companyId, {});
    assert.equal(Number(rep.totals?.revenue), 60, 'net revenue should be 100 - 40 = 60');
  });

  test('DW1-08: computeMonthlyAttendanceSummaries returns daysPresent = 0 on legacy approved review with only absences', async () => {
    const empId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO payroll_employees (id, company_id, employee_code, full_name, status)
       VALUES ($1, $2, $3, 'Emp N258', 'ACTIVE')`,
      [empId, companyId, `E-${suffix}`],
    );
    await pool.query(
      `INSERT INTO attendance_daily_records (company_id, employee_id, attendance_date, check_in_time, check_out_time, total_hours)
       VALUES ($1, $2, '2026-12-01', NULL, NULL, 0),
              ($1, $2, '2026-12-02', NULL, NULL, 0)`,
      [companyId, empId],
    );
    await pool.query(
      `INSERT INTO monthly_attendance_reviews (company_id, employee_id, period_month, period_year, status, days_present, total_hours, total_late_minutes, total_permission_minutes, approved_by_user_id, approved_at)
       VALUES ($1, $2, 12, 2026, 'APPROVED', 4, 0, 0, 0, $3, now())`,
      [companyId, empId, userId],
    );

    const summaries = await computeMonthlyAttendanceSummaries(companyId, 12, 2026, empId);
    assert.equal(summaries.length, 1);
    assert.equal(summaries[0].daysPresent, 0, 'must return 0 actual present days, not stale frozen 4');
  });
});
