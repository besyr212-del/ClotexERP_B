import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import Fastify from 'fastify';
import { getPool } from '../db/pool.js';
import { signAuthToken } from '../middleware/auth.js';
import { ensureCompanyGlCoa } from '../services/glCoaService.js';
import { fabricRollRoutes } from './fabricRollRoutes.js';
import { salesInvoiceRoutes } from './salesInvoiceRoutes.js';
import { registerRealtime } from '../services/realtimeSync.js';
import {
  createSalesInvoice,
  confirmSalesInvoice,
  listSalesInvoices,
  getSalesInvoiceById,
} from '../services/salesInvoiceService.js';
import { previewInvoicePriceEdit } from '../services/invoicePriceEditService.js';
import { createStockCut } from '../services/stockCutService.js';
import { cutAndSellRoll } from '../services/rollCutService.js';
import { createProcessingExternalJob, postExternalJobFee } from '../services/externalJobService.js';
import {
  receiveManufacturingBatch,
  settleManufacturingShortage,
  priceManufacturingServices,
  closeManufacturingJob,
} from '../services/externalManufacturingLifecycle.js';
import { draftRollSale, rollIsKg } from '../utils/saleUnit.js';

describe('N-0260 — Full KG Fabric Lifecycle & Final Wave 2 Closures (KG-01..04, W2-04..05)', () => {
  const pool = getPool();
  const suffix = crypto.randomBytes(4).toString('hex');
  const companyId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const readyWhId = crypto.randomUUID();
  const rawWhId = crypto.randomUUID();
  const itemMeterDefaultId = crypto.randomUUID();
  const colorId = crypto.randomUUID();
  const customerId = crypto.randomUUID();
  const supplierId = crypto.randomUUID();
  const serviceId = crypto.randomUUID();
  const intakeId = crypto.randomUUID();
  let app: ReturnType<typeof Fastify>;
  let authHeader = '';

  const rollKg10Id = { id: '', barcode: '' };
  const rollKg8Id = { id: '', barcode: '' };
  const rollKg12Id = { id: '', barcode: '' };

  before(async () => {
    await pool.query(
      `INSERT INTO companies (id, code, name, base_currency_code, default_currency_code, is_active)
       VALUES ($1, $2, $3, 'USD', 'USD', true)`,
      [companyId, `N260-${suffix}`, `N0260 Co ${suffix}`],
    );
    await pool.query(
      `INSERT INTO users (id, company_id, username, full_name, password_hash, role, is_active)
       VALUES ($1, $2, $3, 'Admin N0260', 'x', 'admin', true)`,
      [userId, companyId, `admin_n260_${suffix}`],
    );
    await pool.query(
      `INSERT INTO warehouses (id, company_id, code, name, is_active, fabric_stage) VALUES
       ($1, $3, $4, 'DOT-QA READY WAREHOUSE', true, 'FINISHED'),
       ($2, $3, $5, 'DOT-QA RAW WAREHOUSE', true, 'RAW')`,
      [readyWhId, rawWhId, companyId, `RDY-${suffix}`, `RAW-${suffix}`],
    );
    // Notice unit remains default 'meter' to prove KG-02 works even without changing item unit!
    await pool.query(
      `INSERT INTO fabric_items (id, company_id, internal_code, name, fabric_stage, unit, is_active)
       VALUES ($1, $2, $3, $4, 'FINISHED', 'meter', true)`,
      [itemMeterDefaultId, companyId, `KGITM-${suffix}`, `DOT-QA W2 KG FABRIC ${suffix}`],
    );
    await pool.query(
      `INSERT INTO fabric_colors (id, company_id, name_ar, color_code, is_active)
       VALUES ($1, $2, 'أخضر', $3, true)`,
      [colorId, companyId, `C260-${suffix}`],
    );
    await pool.query(
      `INSERT INTO customers (id, company_id, code, name, is_active)
       VALUES ($1, $2, $3, 'Customer N260', true)`,
      [customerId, companyId, `CU260-${suffix}`],
    );
    await pool.query(
      `INSERT INTO suppliers (id, company_id, code, name, is_active, is_processing_party)
       VALUES ($1, $2, $3, 'Dye House N260', true, true)`,
      [supplierId, companyId, `SP260-${suffix}`],
    );
    await pool.query(
      `INSERT INTO external_job_preparation_types (id, company_id, code, name, domain, is_active)
       VALUES ($1, $2, $3, 'صبغة بالكيلو', 'FABRIC', true)`,
      [serviceId, companyId, `SRV-${suffix}`],
    );
    await pool.query(
      `INSERT INTO supplier_external_services (company_id, supplier_id, service_id, is_active)
       VALUES ($1, $2, $3, true)`,
      [companyId, supplierId, serviceId],
    );
    await pool.query(
      `INSERT INTO intake_operations (id, company_id, order_no, supplier_id, warehouse_id, action_type, status, created_by_user_id)
       VALUES ($1, $2, $3, $4, $5, 'STOCK', 'DRAFT', $6)`,
      [intakeId, companyId, `IN-${suffix}`, supplierId, readyWhId, userId],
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
      username: `admin_n260_${suffix}`,
      role: 'admin',
      permissions: [],
    });
    authHeader = `Bearer ${token}`;

    app = Fastify();
    registerRealtime(app);
    await app.register(fabricRollRoutes, { prefix: '/api/inventory/rolls' });
    await app.register(salesInvoiceRoutes, { prefix: '/api/sales/invoices' });
    await app.ready();
  });

  after(async () => {
    await app.close();
    try {
      await pool.query('DELETE FROM inventory_roll_reservations WHERE company_id = $1', [companyId]);
      await pool.query('DELETE FROM external_job_return_line_services WHERE company_id = $1', [companyId]);
      await pool.query('DELETE FROM external_job_return_allocations WHERE company_id = $1', [companyId]);
      await pool.query('DELETE FROM external_job_return_lines WHERE company_id = $1', [companyId]);
      await pool.query('DELETE FROM external_job_settlements WHERE company_id = $1', [companyId]);
      await pool.query('DELETE FROM external_job_services WHERE company_id = $1', [companyId]);
      await pool.query('DELETE FROM external_service_billing_lines WHERE company_id = $1', [companyId]);
      await pool.query('DELETE FROM external_service_invoices WHERE company_id = $1', [companyId]);
      await pool.query('DELETE FROM companies WHERE id = $1', [companyId]);
    } catch { /* test DB cleanup best-effort */ }
    await pool.end();
  });

  test('KG-01: intake in READY WAREHOUSE rejects mismatched RAW WAREHOUSE and accepts 3 KG rolls (10+8+12=30 kg)', async () => {
    const badRes = await app.inject({
      method: 'POST',
      url: '/api/inventory/rolls',
      headers: { authorization: authHeader },
      payload: {
        itemId: itemMeterDefaultId,
        colorId,
        warehouseId: rawWhId, // mismatch against READY WAREHOUSE intake!
        intakeOperationId: intakeId,
        entryBasis: 'WEIGHT',
        lengthM: 10,
        actualWeightKg: 10,
        unitCost: 3,
        currencyCode: 'USD',
        confirmStageMismatch: true,
      },
    });
    assert.equal(badRes.statusCode, 409, badRes.body);
    assert.equal(badRes.json().code, 'WAREHOUSE_MISMATCH');

    const batchRes = await app.inject({
      method: 'POST',
      url: '/api/inventory/rolls/batch',
      headers: { authorization: authHeader },
      payload: {
        rolls: [10, 8, 12].map((kg, idx) => ({
          itemId: itemMeterDefaultId,
          colorId,
          warehouseId: readyWhId,
          intakeOperationId: intakeId,
          entryBasis: 'WEIGHT',
          lengthM: kg,
          actualWeightKg: kg,
          unitCost: 3,
          currencyCode: 'USD',
          barcode: `KG${idx + 1}${suffix.slice(0, 4)}`.toUpperCase(),
        })),
      },
    });
    assert.equal(batchRes.statusCode, 201, batchRes.body);
    const created = batchRes.json().data as Array<{ id: string; barcode: string; warehouse_id: string }>;
    assert.equal(created.length, 3);
    for (const r of created) {
      assert.equal(r.warehouse_id, readyWhId);
    }
    [rollKg10Id.id, rollKg10Id.barcode] = [created[0].id, created[0].barcode];
    [rollKg8Id.id, rollKg8Id.barcode] = [created[1].id, created[1].barcode];
    [rollKg12Id.id, rollKg12Id.barcode] = [created[2].id, created[2].barcode];
  });

  test('KG-02: standalone KG roll sale & mixed invoice (meter + kg) succeed even on meter-default item', async () => {
    assert.equal(rollIsKg('meter', 'WEIGHT'), true);
    const saleMeta = draftRollSale({ barcode: rollKg10Id.barcode, entry_basis: 'WEIGHT', length_m: 10, kg: 10, item_unit: 'meter' });
    assert.deepEqual(saleMeta, { unit: 'kg', quantity: 10 });

    // Create a meter roll (15m) for mixed invoice
    const meterRollId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO fabric_rolls (id, company_id, barcode, item_id, color_id, warehouse_id, length_m, unit_cost, currency_code, status, entry_basis)
       VALUES ($1, $2, $3, $4, $5, $6, 15, 2, 'USD', 'AVAILABLE', 'LENGTH')`,
      [meterRollId, companyId, `M15-${suffix}`, itemMeterDefaultId, colorId, readyWhId],
    );

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // 1) Standalone KG roll sale (10 kg x 6 USD = 60 USD)
      const inv1 = await createSalesInvoice(client, companyId, userId, {
        invoiceNo: `FB-KG1-${suffix}`,
        invoiceDate: '2026-12-25',
        customerId,
        warehouseId: readyWhId,
        currencyCode: 'USD',
        subtotal: 60,
        discountTotal: 0,
        taxTotal: 0,
        totalAmount: 60,
        paidAmount: 0,
        remainingAmount: 60,
        paymentStatus: 'unpaid',
        lines: [{
          description: 'KG Roll 10kg',
          quantity: 10,
          unit: 'kg',
          commodityType: 'FABRIC',
          unitPrice: 6,
          lineTotal: 60,
          fabricRollId: rollKg10Id.id,
          fabricItemId: itemMeterDefaultId,
        }],
      });
      await confirmSalesInvoice(client, companyId, userId, inv1.id);

      // 2) Mixed invoice (15m x 4 USD = 60 + 8 kg x 6 USD = 48 => 108 USD)
      const inv2 = await createSalesInvoice(client, companyId, userId, {
        invoiceNo: `FB-MIX-${suffix}`,
        invoiceDate: '2026-12-25',
        customerId,
        warehouseId: readyWhId,
        currencyCode: 'USD',
        subtotal: 108,
        discountTotal: 0,
        taxTotal: 0,
        totalAmount: 108,
        paidAmount: 0,
        remainingAmount: 108,
        paymentStatus: 'unpaid',
        lines: [
          {
            description: 'Meter Roll 15m',
            quantity: 15,
            unit: 'meter',
            commodityType: 'FABRIC',
            unitPrice: 4,
            lineTotal: 60,
            fabricRollId: meterRollId,
            fabricItemId: itemMeterDefaultId,
          },
          {
            description: 'KG Roll 8kg',
            quantity: 8,
            unit: 'kg',
            commodityType: 'FABRIC',
            unitPrice: 6,
            lineTotal: 48,
            fabricRollId: rollKg8Id.id,
            fabricItemId: itemMeterDefaultId,
          },
        ],
      });
      await confirmSalesInvoice(client, companyId, userId, inv2.id);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  });

  test('KG-03: stock cut of 20 kg roll (5 + 15 kg, preserves WEIGHT & cost 3/kg) + cut-and-sell 5 kg', async () => {
    const kg20Id = crypto.randomUUID();
    await pool.query(
      `INSERT INTO fabric_rolls (id, company_id, barcode, item_id, color_id, warehouse_id, length_m, actual_weight_kg, unit_cost, currency_code, status, entry_basis)
       VALUES ($1, $2, $3, $4, $5, $6, 20, 20, 3, 'USD', 'AVAILABLE', 'WEIGHT')`,
      [kg20Id, companyId, `K20-${suffix}`, itemMeterDefaultId, colorId, readyWhId],
    );

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const cutRes = await createStockCut(client, companyId, userId, {
        movementDate: '2026-12-25',
        reason: 'تقسيم توب وزني',
        cuts: [{ rollId: kg20Id, pieces: [15] }], // المقصوص 15 كغ توب جديد، و5 تبقى على الأصل
      });
      assert.equal(cutRes.lines.length, 2);
      const childLine = cutRes.lines.find((l) => !l.isOriginal);
      assert.ok(childLine);
      const childDb = await client.query<{ entry_basis: string; actual_weight_kg: string; unit_cost: string }>(
        'SELECT entry_basis, actual_weight_kg, unit_cost FROM fabric_rolls WHERE id=$1',
        [childLine.pieceRollId],
      );
      assert.equal(childDb.rows[0].entry_basis, 'WEIGHT');
      assert.equal(Number(childDb.rows[0].actual_weight_kg), 15);
      assert.equal(Number(childDb.rows[0].unit_cost), 3);

      // Cut-and-sell 5 kg from the 15 kg piece (5 x 6 = 30 USD)
      const csRes = await cutAndSellRoll(client, companyId, userId, {
        originalRollId: childLine.pieceRollId,
        cutLengthM: 5,
        unit: 'kg',
        customerId,
        unitPrice: 6,
        currencyCode: 'USD',
        deferPricing: false,
      });
      assert.ok(csRes);
      const remDb = await client.query<{ actual_weight_kg: string }>(
        'SELECT actual_weight_kg FROM fabric_rolls WHERE id=$1',
        [childLine.pieceRollId],
      );
      assert.equal(Number(remDb.rows[0].actual_weight_kg), 10);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  });

  test('KG-04: external manufacturing KG job (send 12 kg, receive 11.5 kg, settle 0.5 kg, close, bill & capitalize GL 1130)', async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const job = await createProcessingExternalJob(client, companyId, userId, {
        supplierId,
        fabricStage: 'FINISHED',
        sourceWarehouseId: readyWhId,
        movementDate: '2026-12-25',
        rollIds: [rollKg12Id.id],
        services: [{ serviceId, name: 'صبغة بالكيلو', basis: 'KG', quantity: 12 }],
      });
      const jobRow = await client.query<{ qty_unit: string }>('SELECT qty_unit FROM external_jobs WHERE id=$1', [job.id]);
      assert.equal(jobRow.rows[0].qty_unit, 'KG');

      const recRes = await receiveManufacturingBatch(client, companyId, userId, job.id, {
        requestId: crypto.randomUUID(),
        destinationWarehouseId: readyWhId,
        dyePaperNo: `DP-${suffix}`,
        movementDate: '2026-12-25',
        lines: [{
          lengthM: 11.5,
          weightKg: 11.5,
          entryBasis: 'WEIGHT',
          lotNo: `LOT-${suffix}`,
        }],
      });
      assert.ok(recRes);

      await client.query(
        'UPDATE external_jobs SET inventory_completed_at=now(), inventory_completed_by=$3 WHERE id=$1 AND company_id=$2',
        [job.id, companyId, userId],
      );
      await settleManufacturingShortage(client, companyId, userId, job.id, {
        amountM: 0.5,
        reasonCategory: 'SHORTAGE',
        reason: 'نقص رطوبة ووزن 0.5 كغ',
      });
      await closeManufacturingJob(client, companyId, job.id);

      const svcRows = await client.query<{ id: string }>('SELECT id FROM external_job_services WHERE job_id=$1', [job.id]);
      await priceManufacturingServices(client, companyId, userId, job.id, {
        lines: [{ serviceId: svcRows.rows[0].id, unitPrice: 2, basis: 'KG', approvedQuantity: 11.5, currencyCode: 'USD' }],
      });
      await postExternalJobFee(client, companyId, userId, job.id);

      const outRoll = await client.query<{ entry_basis: string; actual_weight_kg: string; unit_cost: string; calculated_weight_kg: string | null }>(
        `SELECT fr.entry_basis, fr.actual_weight_kg, fr.unit_cost, fr.calculated_weight_kg
           FROM external_job_return_lines rl
           JOIN fabric_rolls fr ON fr.id = rl.result_roll_id
          WHERE rl.job_id = $1`,
        [job.id],
      );
      assert.equal(outRoll.rows.length, 1);
      assert.equal(outRoll.rows[0].entry_basis, 'WEIGHT');
      assert.equal(Number(outRoll.rows[0].actual_weight_kg), 11.5);
      assert.equal(outRoll.rows[0].calculated_weight_kg, null);
      // 3 USD/kg base + 2 USD/kg dyeing fee = 5 USD/kg!
      assert.equal(Number(outRoll.rows[0].unit_cost), 5);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  });

  test('W2-04 & W2-05: remaining_amount subtracts confirmed return (118.80 -> 99.00) and confirmed edit with X-Expected-Version + PERCENT modes succeeds (142.56)', async () => {
    const invId = crypto.randomUUID();
    const w245RollId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO fabric_rolls (id, company_id, barcode, item_id, color_id, warehouse_id, length_m, unit_cost, currency_code, status, entry_basis)
       VALUES ($1, $2, $3, $4, $5, $6, 24, 2, 'USD', 'AVAILABLE', 'LENGTH')`,
      [w245RollId, companyId, `W24-${suffix}`, itemMeterDefaultId, colorId, readyWhId],
    );
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // Create 24m @ 5 = 120, 10% discount = 12, taxable = 108, 10% tax = 10.80, total = 118.80
      const created = await createSalesInvoice(client, companyId, userId, {
        invoiceNo: `FB-W245-${suffix}`,
        invoiceDate: '2026-12-25',
        customerId,
        warehouseId: readyWhId,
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
          fabricRollId: w245RollId,
          fabricItemId: itemMeterDefaultId,
        }],
      });
      await confirmSalesInvoice(client, companyId, userId, created.id);
      await client.query('COMMIT');

      // Test W2-05 price edit preview with PERCENT discount & tax (5 -> 6 => 144 - 14.4 + 12.96 = 142.56)
      const lineRow = await pool.query<{ id: string }>('SELECT id FROM sales_invoice_lines WHERE invoice_id=$1', [created.id]);
      const pv = await previewInvoicePriceEdit(pool, companyId, 'SALES', created.id, [{ lineId: lineRow.rows[0].id, unitPrice: 6 }]);
      assert.equal(pv.totals.newSubtotal, 144);
      assert.equal(pv.totals.newTotal, 142.56);

      // Test W2-05 updateSalesInvoiceConfirmed via HTTP with X-Expected-Version does NOT self-trigger 409 STALE_DOCUMENT
      const verRow = await pool.query<{ row_version: number; invoice_no: string }>('SELECT row_version, invoice_no FROM sales_invoices WHERE id=$1', [created.id]);
      const expectedVer = Number(verRow.rows[0].row_version);
      const editRes = await app.inject({
        method: 'PUT',
        url: `/api/sales/invoices/${created.id}/confirmed`,
        headers: {
          authorization: authHeader,
          'x-expected-version': String(expectedVer),
        },
        payload: {
          invoiceNo: verRow.rows[0].invoice_no,
          invoiceDate: '2026-12-25',
          customerId,
          warehouseId: readyWhId,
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
            description: 'Fabric 24m edited',
            quantity: 24,
            unit: 'meter',
            commodityType: 'FABRIC',
            unitPrice: 5,
            lineTotal: 120,
            fabricRollId: w245RollId,
            fabricItemId: itemMeterDefaultId,
          }],
        },
      });
      assert.equal(editRes.statusCode, 200, editRes.body);

      // Test W2-04: insert a confirmed partial return of 19.80 USD linked to this invoice
      await pool.query(
        `INSERT INTO return_invoices (id, company_id, return_no, return_type, customer_id, original_sales_invoice_id,
           return_date, currency_code, exchange_rate_to_usd, subtotal, discount_total, tax_total, total_amount, total_amount_usd, status, created_by_user_id)
         VALUES ($1, $2, $3, 'SALES_RETURN', $4, $5, '2026-12-25', 'USD', 1, 20, 2, 1.8, 19.80, 19.80, 'CONFIRMED', $6)`,
        [invId, companyId, `RET-${suffix}`, customerId, created.id, userId],
      );
      const list = await listSalesInvoices(pool, companyId, { page: 1, pageSize: 20 });
      const found = list.rows.find((r) => r.id === created.id) as { remaining_amount: string; returned_amount: string };
      assert.ok(found);
      assert.equal(Number(found.returned_amount), 19.8);
      assert.equal(Number(found.remaining_amount), 99);

      const detail = await getSalesInvoiceById(pool, companyId, created.id);
      assert.equal(Number((detail?.header as { remaining_amount?: string })?.remaining_amount), 99);
    } finally {
      client.release();
    }
  });
});
