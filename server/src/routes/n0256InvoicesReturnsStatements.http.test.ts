import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import pg from 'pg';
import { buildApp } from '../app.js';
import { resetPool } from '../db/pool.js';
import { signAuthToken } from '../middleware/auth.js';
import { ensureCompanyGlCoa } from '../services/glCoaService.js';
import { applyInvoicePriceEdit } from '../services/invoicePriceEditService.js';
import { getCustomerStatement } from '../services/partyStatementService.js';
import { getPartyBalances } from '../services/partyBalancesService.js';
import { listPartyAuditLogs } from '../services/partyAuditLogService.js';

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

test('N-0256: barcode return + proportional discount/tax + delete draft, price edit tax recalc (309.16), same-day order, audit no double-count & zero-balance supplier', async (t) => {
  if (!(await canConnectDb(TEST_DB_URL))) {
    t.skip(`Test PostgreSQL not reachable at ${TEST_DB_URL}`);
    return;
  }

  process.env.DATABASE_URL = TEST_DB_URL;
  process.env.ACTIVATION_REQUIRE_ACTIVE = 'false';
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'n0256-test-jwt-secret';
  await resetPool();

  const pool = new pg.Pool({ connectionString: TEST_DB_URL, max: 2 });
  const tag = crypto.randomBytes(4).toString('hex');
  const companyId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const warehouseId = crypto.randomUUID();
  const itemId = crypto.randomUUID();
  const colorId = crypto.randomUUID();
  const rollId = crypto.randomUUID();
  const barcode = `BC256-${tag}`;
  const customerId = crypto.randomUUID();
  const supplierId = crypto.randomUUID();
  const zeroSupplierId = crypto.randomUUID();
  const cashboxId = crypto.randomUUID();
  const piId = crypto.randomUUID();
  const piLineId = crypto.randomUUID();
  const siId = crypto.randomUUID();
  const siLineId = crypto.randomUUID();
  const voucherId = crypto.randomUUID();

  const app = await buildApp();

  try {
    await pool.query(
      `INSERT INTO companies (id, code, name, base_currency_code, default_currency_code, is_active)
       VALUES ($1, $2, $3, 'USD', 'USD', true)`,
      [companyId, `N256-${tag}`, `N0256 Co ${tag}`],
    );
    await pool.query(
      `INSERT INTO users (id, company_id, username, full_name, password_hash, role, is_active)
       VALUES ($1, $2, $3, 'N256 Admin', 'x', 'admin', true)`,
      [userId, companyId, `admin_n256_${tag}`],
    );
    await pool.query(
      `INSERT INTO warehouses (id, company_id, code, name, is_active, fabric_stage) VALUES ($1, $2, $3, 'WH N256', true, 'FINISHED')`,
      [warehouseId, companyId, `WH-${tag}`],
    );
    await pool.query(
      `INSERT INTO fabric_items (id, company_id, internal_code, name, unit, is_active) VALUES ($1, $2, $3, 'Fabric N256', 'meter', true)`,
      [itemId, companyId, `FI-${tag}`],
    );
    await pool.query(
      `INSERT INTO fabric_colors (id, company_id, name_ar, color_code, is_active) VALUES ($1, $2, 'Navy', 'NV', true)`,
      [colorId, companyId],
    );
    await pool.query(
      `INSERT INTO cashboxes (id, company_id, code, name, currency_code, opening_balance, current_balance, is_default, is_active, account_kind)
       VALUES ($1, $2, $3, 'Cash USD', 'USD', 1000, 1000, true, true, 'CASH')`,
      [cashboxId, companyId, `CSH-${tag}`],
    );
    await pool.query(
      `INSERT INTO customers (id, company_id, code, name, is_active) VALUES ($1, $2, $3, 'عميل N256', true)`,
      [customerId, companyId, `CU-${tag}`],
    );
    await pool.query(
      `INSERT INTO suppliers (id, company_id, code, name, is_active) VALUES
         ($1, $3, $4, 'مورد N256', true),
         ($2, $3, $5, 'مورد صفري N256', true)`,
      [supplierId, zeroSupplierId, companyId, `SU-${tag}`, `SU0-${tag}`],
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

    // 1. Seed a confirmed purchase invoice: 100m @ 10 = 1000, discount = 100, tax = 90, total = 990
    await pool.query(
      `INSERT INTO purchase_invoices (
         id, company_id, invoice_no, supplier_id, warehouse_id, invoice_date, currency_code, exchange_rate_to_usd,
         subtotal, discount_total, tax_total, total_amount, paid_amount, remaining_amount,
         subtotal_usd, discount_total_usd, tax_total_usd, total_amount_usd, paid_amount_usd, remaining_amount_usd,
         document_status, payment_status, created_by_user_id, created_at, confirmed_at
       ) VALUES (
         $1, $2, $3, $4, $5, '2026-12-25', 'USD', 1,
         1000, 100, 90, 990, 0, 990,
         1000, 100, 90, 990, 0, 990,
         'CONFIRMED', 'unpaid', $6, now() - interval '10 minutes', now() - interval '9 minutes'
       )`,
      [piId, companyId, `FS-N256-${tag}`, supplierId, warehouseId, userId],
    );
    await pool.query(
      `INSERT INTO fabric_rolls (
         id, company_id, warehouse_id, item_id, color_id, roll_no, barcode, length_m, reference_length_m, unit_cost, currency_code, status, purchase_invoice_id
       ) VALUES ($1, $2, $3, $4, $5, $6, $6, 100, 100, 10, 'USD', 'AVAILABLE', $7)`,
      [rollId, companyId, warehouseId, itemId, colorId, barcode, piId],
    );
    await pool.query(
      `INSERT INTO purchase_invoice_lines (
         id, company_id, invoice_id, line_no, fabric_item_id, fabric_roll_id, description, quantity, unit, unit_cost, unit_cost_usd, line_total, line_total_usd
       ) VALUES ($1, $2, $3, 1, $4, $5, 'بند شراء اختبار N256', 100, 'meter', 10, 10, 1000, 1000)`,
      [piLineId, companyId, piId, itemId, rollId],
    );

    const token = signAuthToken({ sub: userId, companyId, username: `admin_n256_${tag}`, role: 'admin', permissions: [] });
    const headers = { authorization: `Bearer ${token}` };

    // 1a. QA07-06 + QA11-04: Return 50m using roll BARCODE (not UUID) & omit discountTotal/taxTotal -> auto-prorated 50 / 45 / 495
    const ret1Res = await app.inject({
      method: 'POST',
      url: '/api/returns',
      headers,
      payload: {
        returnType: 'PURCHASE_RETURN',
        supplierId,
        originalPurchaseInvoiceId: piId,
        returnDate: '2026-12-25',
        settlementType: 'CREDIT_BALANCE',
        lines: [{
          description: 'مرتجع 50م بالباركود',
          quantity: 50,
          unitPrice: 10,
          unit: 'meter',
          fabricRollId: barcode, // BARCODE, NOT UUID!
          originalPurchaseInvoiceLineId: piLineId,
        }],
      },
    });
    assert.equal(ret1Res.statusCode, 201, ret1Res.body);
    const ret1Id = JSON.parse(ret1Res.body).data.id;
    const ret1Db = (await pool.query(`SELECT subtotal::float AS sub, discount_total::float AS disc, tax_total::float AS tax, total_amount::float AS tot FROM return_invoices WHERE id=$1`, [ret1Id])).rows[0];
    assert.equal(ret1Db.sub, 500);
    assert.equal(ret1Db.disc, 50, 'Proportional discount must be 50');
    assert.equal(ret1Db.tax, 45, 'Proportional tax must be 45');
    assert.equal(ret1Db.tot, 495, 'Proportional total must be 495');

    // Confirm return 1
    const confirm1 = await app.inject({ method: 'PATCH', url: `/api/returns/${ret1Id}/confirm`, headers, payload: {} });
    assert.equal(confirm1.statusCode, 200, confirm1.body);

    // 1b. Over-return (60m > 50m available) MUST fail with 400 and leave zero orphan drafts
    const overRet = await app.inject({
      method: 'POST',
      url: '/api/returns',
      headers,
      payload: {
        returnType: 'PURCHASE_RETURN',
        supplierId,
        originalPurchaseInvoiceId: piId,
        returnDate: '2026-12-25',
        settlementType: 'CREDIT_BALANCE',
        lines: [{
          description: 'مرتجع زائد',
          quantity: 60,
          unitPrice: 10,
          unit: 'meter',
          fabricRollId: barcode,
          originalPurchaseInvoiceLineId: piLineId,
        }],
      },
    });
    assert.equal(overRet.statusCode, 400);
    const draftCnt = (await pool.query(`SELECT COUNT(*)::int AS cnt FROM return_invoices WHERE company_id=$1 AND status='DRAFT'`, [companyId])).rows[0].cnt;
    assert.equal(draftCnt, 0, 'Rejected return must leave zero orphan DRAFT rows');

    // 1c. QA07-07: Draft return creation + DELETE /api/returns/:id
    const draftRet = await app.inject({
      method: 'POST',
      url: '/api/returns',
      headers,
      payload: {
        returnType: 'PURCHASE_RETURN',
        supplierId,
        originalPurchaseInvoiceId: piId,
        returnDate: '2026-12-25',
        settlementType: 'CREDIT_BALANCE',
        lines: [{
          description: 'مسودة للحذف',
          quantity: 10,
          unitPrice: 10,
          unit: 'meter',
          fabricRollId: barcode,
          originalPurchaseInvoiceLineId: piLineId,
        }],
      },
    });
    assert.equal(draftRet.statusCode, 201, draftRet.body);
    const draftRetId = JSON.parse(draftRet.body).data.id;
    const delRes = await app.inject({ method: 'DELETE', url: `/api/returns/${draftRetId}`, headers });
    assert.equal(delRes.statusCode, 200, delRes.body);
    assert.equal(JSON.parse(delRes.body).data.deleted, true);

    // 2. QA11-02: Price edit on confirmed sales invoice with 10% tax (277.95 - 7.95 = 270.00 + 10% 27.00 = 297.00 -> 289.00 - 7.95 = 281.05 + 10% 28.11 = 309.16)
    await pool.query(
      `INSERT INTO sales_invoices (
         id, company_id, invoice_no, customer_id, invoice_date, currency_code, exchange_rate_to_usd,
         subtotal, discount_total, tax_total, total_amount, paid_amount, remaining_amount,
         subtotal_usd, discount_total_usd, tax_total_usd, total_amount_usd, paid_amount_usd, remaining_amount_usd,
         document_status, payment_status, created_by_user_id, created_at, confirmed_at
       ) VALUES (
         $1, $2, $3, $4, '2026-12-25', 'USD', 1,
         277.95, 7.95, 27.00, 297.00, 0, 297.00,
         277.95, 7.95, 27.00, 297.00, 0, 297.00,
         'CONFIRMED', 'unpaid', $5, now() - interval '8 minutes', now() - interval '7 minutes'
       )`,
      [siId, companyId, `FB-N256-${tag}`, customerId, userId],
    );
    await pool.query(
      `INSERT INTO sales_invoice_lines (
         id, company_id, invoice_id, line_no, description, quantity, unit, unit_price, unit_price_usd, line_total, line_total_usd
       ) VALUES ($1, $2, $3, 1, 'بند بيع اختبار ضريبة', 10, 'meter', 27.795, 27.795, 277.95, 277.95)`,
      [siLineId, companyId, siId],
    );

    const pc = await pool.connect();
    try {
      await pc.query('BEGIN');
      await applyInvoicePriceEdit(pc, companyId, userId, 'SALES', siId, [{ lineId: siLineId, unitPrice: 28.9 }]);
      await pc.query('COMMIT');
    } catch (e) {
      await pc.query('ROLLBACK');
      throw e;
    } finally {
      pc.release();
    }
    const siAfter = (await pool.query(`SELECT subtotal::float AS sub, discount_total::float AS disc, tax_total::float AS tax, total_amount::float AS tot FROM sales_invoices WHERE id=$1`, [siId])).rows[0];
    assert.equal(siAfter.sub, 289);
    assert.equal(siAfter.disc, 7.95);
    assert.equal(siAfter.tax, 28.11, '10% tax on 281.05 must recalculate to 28.11');
    assert.equal(siAfter.tot, 309.16, 'Total must recalculate to 309.16');

    // 3. QA12-03: Same-day statement ordering (confirmed invoice before later return)
    const custStmt = await getCustomerStatement(companyId, customerId, { fromDate: '2026-12-25', toDate: '2026-12-25', currencyCode: 'USD' });
    assert.ok(custStmt.rows.length >= 1);
    assert.equal(custStmt.rows[0].documentNo, `FB-N256-${tag}`);

    // 4. QA12-04: Voucher draft >= 5s then confirmed must NOT be double-counted in party audit currencyTotals (50 USD, not 100 USD)
    await pool.query(
      `INSERT INTO vouchers (
         id, company_id, voucher_no, voucher_type, voucher_date, cashbox_id, party_type, party_id, party_name,
         amount, currency_code, exchange_rate_to_usd, amount_usd, payment_method, status, purpose, created_by_user_id, created_at, confirmed_at
       ) VALUES (
         $1, $2, $3, 'PAYMENT', '2026-12-25', $4, 'SUPPLIER', $5, 'مورد N256',
         50, 'USD', 1, 50, 'CASH', 'CONFIRMED', 'INVOICE_PAYMENT', $6, now() - interval '2 minutes', now()
       )`,
      [voucherId, companyId, `SD-N256-${tag}`, cashboxId, supplierId, userId],
    );
    const auditRes = await listPartyAuditLogs({
      companyId,
      partyType: 'SUPPLIER',
      filters: { partyId: supplierId, page: 1, pageSize: 50 },
      canSeeCost: true,
    });
    const usdTotal = auditRes.summary.currencyTotals.find((x) => x.currencyCode === 'USD');
    assert.ok(usdTotal, 'Expected USD total in supplier audit summary');
    // Confirmed PI (990) + confirmed return (495) + confirmed voucher (50) — NOT +50 duplicate from VOUCHER_CREATED!
    const createdDoubleCount = auditRes.rows.filter((i) => i.activityType === 'VOUCHER_CREATED' && i.status === 'CONFIRMED').length;
    assert.ok(createdDoubleCount >= 1, 'Test fixture should include a VOUCHER_CREATED row with >=5s gap');
    assert.equal(usdTotal.totalAmount, 990 + 495 + 50, 'currencyTotals must NOT double-count VOUCHER_CREATED with VOUCHER_CONFIRMED');

    // 5. QA12-11: Zero-balance supplier MUST appear when onlyWithBalance = false
    const allSupBalances = await getPartyBalances(pool, companyId, 'SUPPLIER', { onlyWithBalance: false });
    assert.ok(allSupBalances.rows.some((r) => r.id === zeroSupplierId), 'Zero-balance supplier must be included when onlyWithBalance=false');
  } finally {
    await app.close();
    await pool.query(`DELETE FROM companies WHERE id=$1`, [companyId]).catch(() => undefined);
    await pool.end();
    await resetPool();
  }
});
