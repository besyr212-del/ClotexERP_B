import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import Fastify from 'fastify';
import { getPool } from '../db/pool.js';
import { signAuthToken } from '../middleware/auth.js';
import { ensureCompanyGlCoa } from '../services/glCoaService.js';
import { financeRoutes } from './financeRoutes.js';
import { accountingPeriodLockRoutes } from './accountingPeriodLockRoutes.js';
import { payrollRoutes } from './payrollRoutes.js';
import { stocktakeRoutes } from './stocktakeRoutes.js';
import { applyReturnInvoiceInventory } from '../services/returnInvoiceStockService.js';
import { reportSalesByItem } from '../services/reportServiceMore.js';
import { getPartyBalances } from '../services/partyBalancesService.js';

describe('N-0259 — Period Lock, Returns Weight, Instant Advances & Reports (W2-01..W2-11)', () => {
  const pool = getPool();
  const suffix = crypto.randomBytes(4).toString('hex');
  const companyId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const whId = crypto.randomUUID();
  const itemId = crypto.randomUUID();
  const colorId = crypto.randomUUID();
  const customerId = crypto.randomUUID();
  const zeroCustomerId = crypto.randomUUID();
  const cashboxId = crypto.randomUUID();
  const empId = crypto.randomUUID();
  let app: ReturnType<typeof Fastify>;
  let authHeader = '';

  before(async () => {
    await pool.query(
      `INSERT INTO companies (id, code, name, base_currency_code, default_currency_code, is_active)
       VALUES ($1, $2, $3, 'USD', 'USD', true)`,
      [companyId, `N259-${suffix}`, `N0259 Co ${suffix}`],
    );
    await pool.query(
      `INSERT INTO users (id, company_id, username, full_name, password_hash, role, is_active)
       VALUES ($1, $2, $3, 'Admin N0259', 'x', 'admin', true)`,
      [userId, companyId, `admin_n259_${suffix}`],
    );
    await pool.query(
      `INSERT INTO warehouses (id, company_id, code, name, is_active, fabric_stage)
       VALUES ($1, $2, $3, 'Main WH N259', true, 'FINISHED')`,
      [whId, companyId, `WH-${suffix}`],
    );
    await pool.query(
      `INSERT INTO fabric_items (id, company_id, internal_code, name, fabric_stage, is_active)
       VALUES ($1, $2, $3, $4, 'FINISHED', true)`,
      [itemId, companyId, `ITM-${suffix}`, `Item N259 ${suffix}`],
    );
    await pool.query(
      `INSERT INTO fabric_colors (id, company_id, name_ar, color_code, is_active)
       VALUES ($1, $2, 'أزرق', $3, true)`,
      [colorId, companyId, `C-${suffix}`],
    );
    await pool.query(
      `INSERT INTO customers (id, company_id, code, name, is_active) VALUES
       ($1, $3, $4, 'Customer Active N259', true),
       ($2, $3, $5, 'DOT-QA-N249-PERM-C', true)`,
      [customerId, zeroCustomerId, companyId, `CU1-${suffix}`, `CU0-${suffix}`],
    );
    await pool.query(
      `INSERT INTO cashboxes (id, company_id, code, name, currency_code, opening_balance, current_balance, is_default, is_active, account_kind)
       VALUES ($1, $2, $3, 'Cash USD', 'USD', 500, 500, true, true, 'CASH')`,
      [cashboxId, companyId, `CSH-${suffix}`],
    );
    await pool.query(
      `INSERT INTO payroll_employees (id, company_id, employee_code, full_name, status, base_salary, currency_code)
       VALUES ($1, $2, $3, 'DOT-QA-W2-EMP-C', 'ACTIVE', 20, 'USD')`,
      [empId, companyId, `EMP-${suffix}`],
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
      username: `admin_n259_${suffix}`,
      role: 'admin',
      permissions: [],
    });
    authHeader = `Bearer ${token}`;

    app = Fastify();
    await app.register(accountingPeriodLockRoutes, { prefix: '/api/accounting-period-lock' });
    await app.register(financeRoutes, { prefix: '/api/finance' });
    await app.register(payrollRoutes, { prefix: '/api/hr/payroll' });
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

  test('W2-01: central period lock rejects manual journal on locked date (409 PERIOD_LOCKED) and allows after unlock', async () => {
    const glRows = await pool.query<{ id: string }>(
      `SELECT id FROM gl_accounts WHERE company_id = $1 AND code IN ('1101', '4101') ORDER BY code ASC LIMIT 2`,
      [companyId],
    );
    assert.ok(glRows.rows.length >= 2);
    const [acc1, acc2] = [glRows.rows[0].id, glRows.rows[1].id];

    const lockRes = await app.inject({
      method: 'PUT',
      url: '/api/accounting-period-lock',
      headers: { authorization: authHeader },
      payload: { lockedThrough: '2026-12-25', reason: 'إقفال نهاية الفترة N-0259' },
    });
    assert.equal(lockRes.statusCode, 200);

    const blockedRes = await app.inject({
      method: 'POST',
      url: '/api/finance/journal-entries',
      headers: { authorization: authHeader },
      payload: {
        entryDate: '2026-12-25',
        description: 'Manual journal inside locked period',
        lines: [
          { glAccountId: acc1, debit: 10, credit: 0, currencyCode: 'USD' },
          { glAccountId: acc2, debit: 0, credit: 10, currencyCode: 'USD' },
        ],
      },
    });
    assert.equal(blockedRes.statusCode, 409);
    assert.equal(blockedRes.json().error?.code ?? blockedRes.json().code, 'PERIOD_LOCKED');

    const unlockRes = await app.inject({
      method: 'PUT',
      url: '/api/accounting-period-lock',
      headers: { authorization: authHeader },
      payload: { lockedThrough: null, reason: 'فتح الفترة بعد التحقق N-0259' },
    });
    assert.equal(unlockRes.statusCode, 200);

    const okRes = await app.inject({
      method: 'POST',
      url: '/api/finance/journal-entries',
      headers: { authorization: authHeader },
      payload: {
        entryDate: '2026-12-25',
        description: 'Manual journal after unlock',
        lines: [
          { glAccountId: acc1, debit: 10, credit: 0, currencyCode: 'USD' },
          { glAccountId: acc2, debit: 0, credit: 10, currencyCode: 'USD' },
        ],
      },
    });
    assert.equal(okRes.statusCode, 201);
  });

  test('W2-02: partial sales return (4m of 24m/6.20kg sold-out roll) restores 1.033kg (not GSM 0.90kg)', async () => {
    const rollId = crypto.randomUUID();
    const siId = crypto.randomUUID();
    const siLineId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO fabric_rolls (id, company_id, barcode, roll_no, item_id, color_id, warehouse_id, length_m, reference_length_m, actual_weight_kg, width_cm, gsm, status, entry_basis, unit_cost, currency_code)
       VALUES ($1, $2, $3, $3, $4, $5, $6, 0, 24, 0, 150, 150, 'SOLD', 'LENGTH', 3, 'USD')`,
      [rollId, companyId, `W2R-${suffix}`, itemId, colorId, whId],
    );
    await pool.query(
      `INSERT INTO sales_invoices (
         id, company_id, invoice_no, customer_id, warehouse_id, invoice_date, currency_code, exchange_rate_to_usd,
         subtotal, discount_total, tax_total, total_amount, paid_amount, remaining_amount,
         subtotal_usd, discount_total_usd, tax_total_usd, total_amount_usd, paid_amount_usd, remaining_amount_usd,
         document_status, payment_status, created_by_user_id
       ) VALUES ($1,$2,$3,$4,$5,CURRENT_DATE,'USD',1,120,12,10.80,118.80,0,118.80,120,12,10.80,118.80,0,118.80,'CONFIRMED','unpaid',$6)`,
      [siId, companyId, `FB-W2-${suffix}`, customerId, whId, userId],
    );
    await pool.query(
      `INSERT INTO sales_invoice_lines (
         id, company_id, invoice_id, line_no, fabric_roll_id, fabric_item_id, description, quantity, unit, unit_price, unit_price_usd, line_total, line_total_usd, metadata
       ) VALUES ($1,$2,$3,1,$4,$5,'Roll line',24,'meter',5,5,120,120,$6::jsonb)`,
      [
        siLineId, companyId, siId, rollId, itemId,
        JSON.stringify({ inventory: { qty_sold_m: 24, prev_length_m: 24, prev_actual_weight_kg: 6.2, sold_weight_kg: 6.2 } }),
      ],
    );

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await applyReturnInvoiceInventory(client, {
        companyId,
        userId,
        returnInvoiceId: crypto.randomUUID(),
        returnNo: `SR-W2-${suffix}`,
        returnType: 'SALES_RETURN',
        lines: [{
          fabricRollId: rollId,
          quantity: 4,
          unit: 'meter',
          originalSalesInvoiceLineId: siLineId,
        }],
      });
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }

    const r = await pool.query<{ length_m: string; actual_weight_kg: string }>(
      `SELECT length_m::text, actual_weight_kg::text FROM fabric_rolls WHERE id = $1`,
      [rollId],
    );
    assert.equal(Number(r.rows[0].length_m), 4);
    assert.equal(Number(r.rows[0].actual_weight_kg), 1.033);
  });

  test('W2-06: payroll-summary includes instant non-installment advance (5 USD) leaving 15 USD payable', async () => {
    await pool.query(
      `INSERT INTO payroll_employee_advances (
         company_id, employee_id, cashbox_id, advance_no, advance_date, amount, currency_code, status, created_by_user_id
       ) VALUES ($1, $2, $3, $4, '2026-12-10', 5, 'USD', 'DISBURSED', $5)`,
      [companyId, empId, cashboxId, `ADV-${suffix}`, userId],
    );

    const res = await app.inject({
      method: 'GET',
      url: `/api/hr/payroll/employees/${empId}/payroll-summary?year=2026&month=12`,
      headers: { authorization: authHeader },
    });
    assert.equal(res.statusCode, 200);
    const data = res.json().data;
    assert.equal(Number(data.dueAdvancesTotal), 5, 'instant advance of 5 USD must be included');
    assert.equal(Number(data.remainingPayable), 15, 'remaining payable must be 20 - 5 = 15 USD');
  });

  test('W2-07: reportSalesByItem detail mode deducts confirmed SALES_RETURN in totals.net_sales_amount', async () => {
    const siId = crypto.randomUUID();
    const siLineId = crypto.randomUUID();
    const riId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO sales_invoices (
         id, company_id, invoice_no, customer_id, warehouse_id, invoice_date, currency_code, exchange_rate_to_usd,
         subtotal, discount_total, tax_total, total_amount, paid_amount, remaining_amount,
         subtotal_usd, discount_total_usd, tax_total_usd, total_amount_usd, paid_amount_usd, remaining_amount_usd,
         document_status, payment_status, created_by_user_id
       ) VALUES ($1,$2,$3,$4,$5,'2026-12-20','USD',1,100,0,0,100,0,100,100,0,0,100,0,100,'CONFIRMED','unpaid',$6)`,
      [siId, companyId, `FB-DET-${suffix}`, customerId, whId, userId],
    );
    await pool.query(
      `INSERT INTO sales_invoice_lines (
         id, company_id, invoice_id, line_no, fabric_item_id, description, quantity, unit, unit_price, unit_price_usd, line_total, line_total_usd
       ) VALUES ($1,$2,$3,1,$4,'Detail line',10,'meter',10,10,100,100)`,
      [siLineId, companyId, siId, itemId],
    );
    await pool.query(
      `INSERT INTO return_invoices (
         id, company_id, return_no, return_type, customer_id, return_date, currency_code, exchange_rate_to_usd,
         subtotal, discount_total, tax_total, total_amount,
         subtotal_usd, discount_total_usd, tax_total_usd, total_amount_usd,
         status, created_by_user_id
       ) VALUES ($1,$2,$3,'SALES_RETURN',$4,'2026-12-21','USD',1,30,0,0,30,30,0,0,30,'CONFIRMED',$5)`,
      [riId, companyId, `RI-DET-${suffix}`, customerId, userId],
    );
    await pool.query(
      `INSERT INTO return_invoice_lines (
         id, company_id, return_invoice_id, fabric_item_id, original_sales_invoice_line_id, description, quantity, unit, unit_price, unit_price_usd, line_total, line_total_usd
       ) VALUES ($1,$2,$3,$4,$5,'Detail return',3,'meter',10,10,30,30)`,
      [crypto.randomUUID(), companyId, riId, itemId, siLineId],
    );

    const rep = await reportSalesByItem(companyId, { fabricItemId: itemId, fromDate: '2026-12-19', toDate: '2026-12-22' });
    assert.equal(Number(rep.totals?.net_sales_amount), 70, 'detail mode net_sales_amount must be 100 - 30 = 70');
  });

  test('W2-08: stocktake GET /:id returns frozen snapshot expected count for CLOSED session', async () => {
    const sid = crypto.randomUUID();
    const frozen = { session: { id: sid, status: 'CLOSED', expected: 3, counted: 3, missing: 0, extra: 0 } };
    await pool.query(
      `INSERT INTO stocktake_sessions (id, company_id, session_no, warehouse_id, status, created_by, closed_at, snapshot_json, snapshot_at)
       VALUES ($1, $2, $3, $4, 'CLOSED', $5, now(), $6::jsonb, now())`,
      [sid, companyId, `ST-W2-${suffix}`, whId, userId, JSON.stringify(frozen)],
    );
    const res = await app.inject({
      method: 'GET',
      url: `/api/inventory/stocktake/${sid}`,
      headers: { authorization: authHeader },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().data.expected, 3, 'must return frozen expected count (3), not live (0)');
  });

  test('W2-11: getPartyBalances includes 0-transaction customer when onlyWithBalance=false even with currency filter', async () => {
    const res = await getPartyBalances(pool, companyId, 'CUSTOMER', { onlyWithBalance: false, currency: 'USD' });
    assert.ok(res.rows.some((r) => r.id === zeroCustomerId), '0-transaction customer must appear when onlyWithBalance=false');
  });
});
