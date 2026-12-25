import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import Fastify from 'fastify';
import { getPool } from '../db/pool.js';
import { signAuthToken } from '../middleware/auth.js';
import { fabricRollRoutes } from './fabricRollRoutes.js';
import { fabricItemRoutes } from './fabricItemRoutes.js';
import { planInspectionResult, inspectionReport } from '../services/inspectionService.js';
import { totalsOf } from '../services/warehouseZoneService.js';
import { linkReceiptToInvoice } from '../services/purchaseReceivingService.js';

describe('N-0257 — Quality, Orders, Taxonomy, Cartelas & Receiving', () => {
  const pool = getPool();
  const suffix = crypto.randomBytes(4).toString('hex');
  const companyId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const warehouseId = crypto.randomUUID();
  const supplierId = crypto.randomUUID();
  const itemId = crypto.randomUUID();
  const colorGoodId = crypto.randomUUID();
  const colorScrapId = crypto.randomUUID();
  const colorZeroId = crypto.randomUUID();
  const rollGoodId = crypto.randomUUID();
  const rollScrapId = crypto.randomUUID();
  const rollZeroId = crypto.randomUUID();
  let app: ReturnType<typeof Fastify>;
  let authHeader = '';

  before(async () => {
    await pool.query(
      `INSERT INTO companies (id, code, name)
       VALUES ($1, $2, $3)`,
      [companyId, `N257-${suffix}`, `N0257 Co ${suffix}`],
    );
    await pool.query(
      `INSERT INTO users (id, company_id, username, full_name, password_hash, role, is_active)
       VALUES ($1, $2, $3, 'Admin N0257', 'x', 'admin', true)`,
      [userId, companyId, `admin_${suffix}`],
    );
    await pool.query(
      `INSERT INTO warehouses (id, company_id, code, name, is_active)
       VALUES ($1, $2, $3, 'Main WH', true)`,
      [warehouseId, companyId, `WH-${suffix}`],
    );
    await pool.query(
      `INSERT INTO suppliers (id, company_id, code, name)
       VALUES ($1, $2, $3, 'Supp N0257')`,
      [supplierId, companyId, `SUP-${suffix}`],
    );
    await pool.query(
      `INSERT INTO fabric_items (id, company_id, internal_code, name, fabric_stage, is_active)
       VALUES ($1, $2, $3, $4, 'FINISHED', true)`,
      [itemId, companyId, `ITM-${suffix}`, `Item ${suffix}`],
    );
    await pool.query(
      `INSERT INTO fabric_colors (id, company_id, name_ar, color_code, is_active)
       VALUES ($1, $4, 'أزرق صافي', $5, true),
              ($2, $4, 'تالف فحص', $6, true),
              ($3, $4, 'صفري', $7, true)`,
      [colorGoodId, colorScrapId, colorZeroId, companyId, `CG-${suffix}`, `CS-${suffix}`, `CZ-${suffix}`],
    );
    await pool.query(
      `INSERT INTO fabric_rolls (
         id, company_id, barcode, roll_no, item_id, color_id, warehouse_id,
         length_m, reference_length_m, actual_weight_kg, status, entry_basis,
         inspection_disposition, quality_grade
       ) VALUES
       ($1, $4, $5, $5, $7, $8, $11, 409.5, 409.5, 82.4, 'AVAILABLE', 'LENGTH', 'GOOD', 'FIRST'),
       ($2, $4, $6, $6, $7, $9, $11, 50, 50, 10, 'AVAILABLE', 'LENGTH', 'SCRAP_PENDING', 'SCRAP'),
       ($3, $4, $12, $12, $7, $10, $11, 0, 0, 0, 'AVAILABLE', 'LENGTH', 'GOOD', 'FIRST')`,
      [
        rollGoodId, rollScrapId, rollZeroId, companyId,
        `RG-${suffix}`, `RS-${suffix}`, itemId,
        colorGoodId, colorScrapId, colorZeroId, warehouseId, `RZ-${suffix}`,
      ],
    );

    const token = signAuthToken({
      sub: userId,
      companyId,
      username: `admin_${suffix}`,
      role: 'admin',
      permissions: [],
    });
    authHeader = `Bearer ${token}`;

    app = Fastify();
    await app.register(fabricRollRoutes, { prefix: '/api/inventory/rolls' });
    await app.register(fabricItemRoutes, { prefix: '/api/inventory/items' });
    await app.ready();
  });

  after(async () => {
    await app.close();
    await pool.query(`DELETE FROM companies WHERE id = $1`, [companyId]);
    await pool.end();
  });

  test('QA07-01: GET /rolls?onlyAvailable=true excludes SCRAP_PENDING rolls', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/inventory/rolls?onlyAvailable=true&itemId=${itemId}`,
      headers: { authorization: authHeader },
    });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    const ids = (body.data ?? body.rolls ?? []).map((r: { id: string }) => r.id);
    assert.ok(ids.includes(rollGoodId), 'sellable roll should be returned');
    assert.ok(!ids.includes(rollScrapId), 'SCRAP_PENDING roll must be excluded');
  });

  test('QA07-05: planInspectionResult accepts lengthAfterM = 0 on OK_TRIMMED', () => {
    const plan = planInspectionResult(20, {
      resultCode: 'OK_TRIMMED',
      lengthAfterM: 0,
      defectLengthM: 20,
      defectFate: 'SCRAP_PENDING',
    });
    assert.equal(plan.pieces.length, 1);
    assert.equal(plan.pieces[0].kind, 'DEFECT');
    assert.equal(plan.pieces[0].length, 20);
    assert.equal(plan.pieces[0].fate, 'SCRAP_PENDING');
  });

  test('QA07-02: inspectionReport exposes second_grade_meters and quality_grade column exists', async () => {
    const col = await pool.query(
      `SELECT column_name FROM information_schema.columns
       WHERE table_name = 'fabric_rolls' AND column_name = 'quality_grade'`,
    );
    assert.equal(col.rows.length, 1);
    const rep = await inspectionReport(pool, companyId, {});
    assert.equal(typeof rep.totals.second_grade_meters, 'number');
    assert.equal(typeof rep.totals.receipts_pending_approval, 'number');
  });

  test('QA03-01: GET /items/:id/colors excludes zero-length and SCRAP_PENDING rolls and preserves decimals', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/inventory/items/${itemId}/colors`,
      headers: { authorization: authHeader },
    });
    assert.equal(res.statusCode, 200);
    const rows = res.json().data as Array<{ color_id: string; total_meters: string | number; roll_count: number }>;
    const good = rows.find((r) => r.color_id === colorGoodId);
    assert.ok(good, 'positive sellable color should appear');
    assert.equal(Number(good.total_meters), 409.5);
    assert.ok(!rows.some((r) => r.color_id === colorScrapId), 'SCRAP_PENDING color must not appear');
    assert.ok(!rows.some((r) => r.color_id === colorZeroId), 'zero-length color must not appear');
  });

  test('QA04-01: totalsOf sums actual weight_kg for LENGTH-basis rolls', () => {
    const t = totalsOf([
      { length_m: 100, weight_kg: 22.5, entry_basis: 'LENGTH' },
      { length_m: 15, weight_kg: 15, entry_basis: 'WEIGHT' },
    ]);
    assert.equal(t.count, 2);
    assert.equal(t.meters, 100);
    assert.equal(t.weightKg, 37.5);
  });

  test('QA05-04: linkReceiptToInvoice logs STATUS_CHANGE inventory movement for linked roll', async () => {
    const receiptId = crypto.randomUUID();
    const receiptLineId = crypto.randomUUID();
    const invoiceId = crypto.randomUUID();
    const invoiceLineId = crypto.randomUUID();

    await pool.query(
      `INSERT INTO purchase_invoices (
         id, company_id, invoice_no, supplier_id, warehouse_id, invoice_date, currency_code, exchange_rate_to_usd,
         subtotal, discount_total, tax_total, total_amount, paid_amount, remaining_amount,
         subtotal_usd, discount_total_usd, tax_total_usd, total_amount_usd, paid_amount_usd, remaining_amount_usd,
         document_status, payment_status, receive_via_warehouse, created_by_user_id
       ) VALUES ($1,$2,$3,$4,$5,CURRENT_DATE,'USD',1,1000,0,0,1000,0,1000,1000,0,0,1000,0,1000,'DRAFT','unpaid',true,$6)`,
      [invoiceId, companyId, `FS-${suffix}`, supplierId, warehouseId, userId],
    );
    await pool.query(
      `INSERT INTO purchase_invoice_lines (
         id, company_id, invoice_id, line_no, fabric_item_id, description, material_kind,
         quantity, unit, unit_cost, unit_cost_usd, line_total, line_total_usd, warehouse_id
       ) VALUES ($1,$2,$3,1,$4,'Fabric Line','FABRIC',409.5,'meter',2.5,2.5,1023.75,1023.75,$5)`,
      [invoiceLineId, companyId, invoiceId, itemId, warehouseId],
    );
    await pool.query(
      `INSERT INTO purchase_receipts (
         id, company_id, receipt_no, supplier_id, warehouse_id, status
       ) VALUES ($1,$2,$3,$4,$5,'PENDING_INVOICE')`,
      [receiptId, companyId, `RC-${suffix}`, supplierId, warehouseId],
    );
    await pool.query(
      `INSERT INTO purchase_receipt_lines (
         id, company_id, receipt_id, description, material_kind, unit,
         quantity, quantity_in_invoice_unit, roll_ids, yarn_lot_ids
       ) VALUES ($1,$2,$3,'Fabric Receipt','FABRIC','meter',409.5,409.5,ARRAY[$4]::uuid[],ARRAY[]::uuid[])`,
      [receiptLineId, companyId, receiptId, rollGoodId],
    );

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await linkReceiptToInvoice(client, companyId, userId, receiptId, invoiceId, [
        { receiptLineId, invoiceLineId },
      ]);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }

    const mv = await pool.query(
      `SELECT movement_type, reference_type, reference_no
       FROM inventory_movements
       WHERE company_id = $1 AND roll_id = $2 AND reference_type = 'PURCHASE_INVOICE'`,
      [companyId, rollGoodId],
    );
    assert.equal(mv.rows.length, 1);
    assert.equal(mv.rows[0].movement_type, 'STATUS_CHANGE');
    assert.equal(mv.rows[0].reference_no, `FS-${suffix}`);
  });
});
