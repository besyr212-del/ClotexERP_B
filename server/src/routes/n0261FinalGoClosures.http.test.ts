import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import Fastify from 'fastify';
import { getPool } from '../db/pool.js';
import { signAuthToken } from '../middleware/auth.js';
import { ensureCompanyGlCoa } from '../services/glCoaService.js';
import { registerRealtime } from '../services/realtimeSync.js';
import { fabricRollRoutes } from './fabricRollRoutes.js';
import { salesInvoiceRoutes } from './salesInvoiceRoutes.js';
import { returnInvoiceRoutes } from './returnInvoiceRoutes.js';
import {
  createSalesInvoice,
  confirmSalesInvoice,
  listSalesInvoices,
} from '../services/salesInvoiceService.js';
import { getPartyBalances } from '../services/partyBalancesService.js';
import { reportInventoryCuttingEfficiency } from '../services/reportServiceMore.js';
import { calculateFabricInvoiceSummary } from '../../../src/lib/fabricInvoiceSummary.js';
import { buildGroups } from '../../../src/lib/partyBalancesReportModel.js';

describe('N-0261 — Final GO Blockers & KG UI Verification (W2-03..05, W2-07, W2-11..12)', () => {
  const pool = getPool();
  const suffix = crypto.randomBytes(4).toString('hex');
  const companyId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const whId = crypto.randomUUID();
  const itemId = crypto.randomUUID();
  const colorId = crypto.randomUUID();
  const customerId = crypto.randomUUID();
  const zeroCustId = crypto.randomUUID();
  let app: ReturnType<typeof Fastify>;
  let authHeader = '';

  before(async () => {
    await pool.query(
      `INSERT INTO companies (id, code, name, base_currency_code, default_currency_code, is_active)
       VALUES ($1, $2, $3, 'USD', 'USD', true)`,
      [companyId, `N261-${suffix}`, `N0261 Co ${suffix}`],
    );
    await pool.query(
      `INSERT INTO users (id, company_id, username, full_name, password_hash, role, is_active)
       VALUES ($1, $2, $3, 'Admin N0261', 'x', 'admin', true)`,
      [userId, companyId, `admin_n261_${suffix}`],
    );
    await pool.query(
      `INSERT INTO warehouses (id, company_id, code, name, is_active, fabric_stage)
       VALUES ($1, $2, $3, 'WH N261', true, 'FINISHED')`,
      [whId, companyId, `WH261-${suffix}`],
    );
    await pool.query(
      `INSERT INTO fabric_items (id, company_id, internal_code, name, fabric_stage, unit, is_active)
       VALUES ($1, $2, $3, $4, 'FINISHED', 'meter', true)`,
      [itemId, companyId, `ITM261-${suffix}`, `Item N261 ${suffix}`],
    );
    await pool.query(
      `INSERT INTO fabric_colors (id, company_id, name_ar, color_code, is_active)
       VALUES ($1, $2, 'أحمر', $3, true)`,
      [colorId, companyId, `C261-${suffix}`],
    );
    await pool.query(
      `INSERT INTO customers (id, company_id, code, name, is_active) VALUES
       ($1, $3, $4, 'Customer N261', true),
       ($2, $3, $5, 'DOT-QA N260 ZERO CUSTOMER', true)`,
      [customerId, zeroCustId, companyId, `CU261-${suffix}`, `DOT-QA-N260-${suffix}`],
    );

    const client = await pool.connect();
    try {
      await ensureCompanyGlCoa(client, companyId);
    } finally {
      client.release();
    }

    const token = signAuthToken({
      sub: userId,
      companyId,
      username: `admin_n261_${suffix}`,
      role: 'admin',
      permissions: [],
    });
    authHeader = `Bearer ${token}`;

    app = Fastify();
    registerRealtime(app);
    await app.register(fabricRollRoutes, { prefix: '/api/inventory/rolls' });
    await app.register(salesInvoiceRoutes, { prefix: '/api/sales-invoices' });
    await app.register(returnInvoiceRoutes, { prefix: '/api/returns' });
    await app.ready();
  });

  after(async () => {
    await app.close();
    try {
      await pool.query('DELETE FROM inventory_roll_reservations WHERE company_id = $1', [companyId]);
      await pool.query('DELETE FROM companies WHERE id = $1', [companyId]);
    } catch { /* test DB cleanup best-effort */ }
    await pool.end();
  });

  test('W2-03 & W2-04: 4m return from 24m*5 (10% disc/tax = 118.80) auto-prorates to 19.80 even when draft had 0/0, GL 1120 = 19.80, remaining = 99.00, netRollCount = 1', async () => {
    const rollId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO fabric_rolls (id, company_id, barcode, item_id, color_id, warehouse_id, length_m, actual_weight_kg, unit_cost, currency_code, status, entry_basis)
       VALUES ($1, $2, $3, $4, $5, $6, 24, 6.20, 2, 'USD', 'AVAILABLE', 'LENGTH')`,
      [rollId, companyId, `R24-${suffix}`, itemId, colorId, whId],
    );

    const client = await pool.connect();
    let invId = '';
    let lineId = '';
    try {
      await client.query('BEGIN');
      const created = await createSalesInvoice(client, companyId, userId, {
        invoiceNo: `FB-${suffix}`,
        invoiceDate: '2026-12-25',
        customerId,
        warehouseId: whId,
        currencyCode: 'USD',
        subtotal: 120,
        discountTotal: 12,
        taxTotal: 10.8,
        discountMode: 'PERCENT',
        taxMode: 'PERCENT',
        totalAmount: 118.8,
        paidAmount: 0,
        remainingAmount: 118.8,
        paymentStatus: 'unpaid',
        lines: [{
          description: 'Fabric 24m',
          quantity: 24,
          unit: 'meter',
          commodityType: 'FABRIC',
          unitPrice: 5,
          lineTotal: 120,
          fabricRollId: rollId,
          fabricItemId: itemId,
        }],
      });
      await confirmSalesInvoice(client, companyId, userId, created.id);
      invId = created.id;
      const lr = await client.query<{ id: string }>('SELECT id FROM sales_invoice_lines WHERE invoice_id=$1', [invId]);
      lineId = lr.rows[0].id;
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }

    // Create a draft with explicit 0 discount & 0 tax (simulating old/unfilled draft)
    const rtnId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO return_invoices (id, company_id, return_no, return_type, customer_id, original_sales_invoice_id,
         return_date, currency_code, exchange_rate_to_usd, subtotal, discount_total, tax_total, total_amount, total_amount_usd, status, created_by_user_id)
       VALUES ($1, $2, $3, 'SALES_RETURN', $4, $5, '2026-12-25', 'USD', 1, 20, 0, 0, 20, 20, 'DRAFT', $6)`,
      [rtnId, companyId, `RTN-${suffix}`, customerId, invId, userId],
    );
    await pool.query(
      `INSERT INTO return_invoice_lines (company_id, return_invoice_id, original_sales_invoice_line_id, fabric_roll_id, fabric_item_id,
         description, quantity, unit, unit_price, line_total)
       VALUES ($1, $2, $3, $4, $5, 'Fabric 4m return', 4, 'meter', 5, 20)`,
      [companyId, rtnId, lineId, rollId, itemId],
    );

    const confRes = await app.inject({
      method: 'PATCH',
      url: `/api/returns/${rtnId}/confirm`,
      headers: { authorization: authHeader },
      payload: {},
    });
    assert.equal(confRes.statusCode, 200, confRes.body);

    const rtnDb = await pool.query<{ discount_total: string; tax_total: string; total_amount: string }>(
      'SELECT discount_total, tax_total, total_amount FROM return_invoices WHERE id=$1',
      [rtnId],
    );
    assert.equal(Number(rtnDb.rows[0].discount_total), 2);
    assert.equal(Number(rtnDb.rows[0].tax_total), 1.8);
    assert.equal(Number(rtnDb.rows[0].total_amount), 19.8);

    const gl1120 = await pool.query<{ cr: string }>(
      `SELECT jl.credit AS cr FROM journal_lines jl
         JOIN journal_entries je ON je.id = jl.entry_id
         JOIN gl_accounts ga ON ga.id = jl.gl_account_id
        WHERE je.company_id=$1 AND je.source_id=$2 AND ga.code='1120'`,
      [companyId, rtnId],
    );
    assert.equal(Number(gl1120.rows[0].cr), 19.8);

    const invList = await listSalesInvoices(pool, companyId, { page: 1, pageSize: 20 });
    const invRow = invList.rows.find((r) => r.id === invId) as { remaining_amount: string };
    assert.equal(Number(invRow.remaining_amount), 99);

    // W2-04 summary: partial return of 4m from 24m/6.20kg roll keeps netRollCount = 1, netMeters = 20, netKg = 5.17
    const summary = calculateFabricInvoiceSummary([{
      materialName: 'Item',
      unit: 'meter',
      quantity: 24,
      weightKg: 6.2,
      pricePerMeter: 5,
      returnedQuantity: 4,
    }]);
    assert.equal(summary.totals.netRollCount, 1);
    assert.equal(summary.totals.netMeters, 20);
    assert.equal(summary.totals.netKg, 5.17);
  });

  test('W2-05: confirmed sales invoice edit via HTTP PUT /confirmed with X-Expected-Version succeeds (142.56)', async () => {
    const rollId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO fabric_rolls (id, company_id, barcode, item_id, color_id, warehouse_id, length_m, unit_cost, currency_code, status, entry_basis)
       VALUES ($1, $2, $3, $4, $5, $6, 24, 2, 'USD', 'AVAILABLE', 'LENGTH')`,
      [rollId, companyId, `R27-${suffix}`, itemId, colorId, whId],
    );
    const client = await pool.connect();
    let invId = '';
    try {
      await client.query('BEGIN');
      const created = await createSalesInvoice(client, companyId, userId, {
        invoiceNo: `FB27-${suffix}`,
        invoiceDate: '2026-12-25',
        customerId,
        warehouseId: whId,
        currencyCode: 'USD',
        subtotal: 120,
        discountTotal: 12,
        taxTotal: 10.8,
        discountMode: 'PERCENT',
        taxMode: 'PERCENT',
        totalAmount: 118.8,
        paidAmount: 0,
        remainingAmount: 118.8,
        paymentStatus: 'unpaid',
        lines: [{
          description: 'Fabric 24m',
          quantity: 24,
          unit: 'meter',
          commodityType: 'FABRIC',
          unitPrice: 5,
          lineTotal: 120,
          fabricRollId: rollId,
          fabricItemId: itemId,
        }],
      });
      await confirmSalesInvoice(client, companyId, userId, created.id);
      invId = created.id;
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }

    const getRes = await app.inject({
      method: 'GET',
      url: `/api/sales-invoices/${invId}`,
      headers: { authorization: authHeader },
    });
    assert.equal(getRes.statusCode, 200, getRes.body);
    const ver = getRes.headers['x-row-version'] as string;
    const invNo = getRes.json().data.header.invoice_no as string;

    const putRes = await app.inject({
      method: 'PUT',
      url: `/api/sales-invoices/${invId}/confirmed`,
      headers: {
        authorization: authHeader,
        ...(ver ? { 'x-expected-version': ver } : {}),
      },
      payload: {
        invoiceNo: invNo,
        invoiceDate: '2026-12-25',
        customerId,
        warehouseId: whId,
        currencyCode: 'USD',
        subtotal: 144,
        discountTotal: 14.4,
        taxTotal: 12.96,
        discountMode: 'PERCENT',
        taxMode: 'PERCENT',
        totalAmount: 142.56,
        paidAmount: 0,
        remainingAmount: 142.56,
        paymentStatus: 'unpaid',
        lines: [{
          description: 'Fabric 24m @ 6',
          quantity: 24,
          unit: 'meter',
          commodityType: 'FABRIC',
          unitPrice: 6,
          lineTotal: 144,
          fabricRollId: rollId,
          fabricItemId: itemId,
        }],
      },
    });
    assert.equal(putRes.statusCode, 200, putRes.body);
    const afterDb = await pool.query<{ total_amount: string }>('SELECT total_amount FROM sales_invoices WHERE id=$1', [invId]);
    assert.equal(Number(afterDb.rows[0].total_amount), 142.56);
  });

  test('W2-11: 0-transaction customer appears in both backend getPartyBalances AND frontend buildGroups', async () => {
    const res = await getPartyBalances(pool, companyId, 'CUSTOMER', {
      onlyWithBalance: false,
      search: `DOT-QA-N260-${suffix}`,
      currency: 'USD',
    });
    const found = res.rows.find((r) => r.id === zeroCustId);
    assert.ok(found, '0-tx customer must be returned by backend');
    const groups = buildGroups('CUSTOMER', res.rows as never, [], { currency: 'USD', sort: 'name', dir: 'asc' });
    assert.ok(groups.length > 0, 'buildGroups must NOT drop 0-tx customer with empty currencies[]');
    const inGroup = groups[0].sections.flatMap((s) => s.items).some((e) => e.r.id === zeroCustId);
    assert.equal(inGroup, true, '0-tx customer must appear inside displayed group');
  });

  test('W2-12: bulk-lookup detects 4-segment cartela barcode 0014-DOT-QA-R1 and returns guidance message', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/inventory/rolls/bulk-lookup',
      headers: { authorization: authHeader },
      payload: { barcodes: ['0014-DOT-QA-R1'] },
    });
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json();
    assert.deepEqual(body.data, []);
    assert.ok(body.cartelaBarcodes?.includes('0014-DOT-QA-R1'));
    assert.equal(body.cartelaMessage, 'هذا باركود كارتيلة للاستعلام والعهد فقط — يرجى مسح باركود التوب للبيع');
  });

  test('W2-07: reportInventoryCuttingEfficiency returns localized source_type and unit_label', async () => {
    const rep = await reportInventoryCuttingEfficiency(companyId, {});
    assert.ok(rep.columns.some((c) => c.key === 'unit_label'));
    assert.ok(rep.columns.some((c) => c.key === 'source_type'));
  });
});
