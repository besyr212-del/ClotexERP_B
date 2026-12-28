import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import pg from 'pg';
import { buildApp } from '../app.js';
import { resetPool } from '../db/pool.js';
import { signAuthToken } from '../middleware/auth.js';
import { applyReturnInvoiceInventory } from '../services/returnInvoiceStockService.js';
import { cutAndSellRoll } from '../services/rollCutService.js';
import { createDraftSalesInvoiceForRolls } from '../services/draftSaleFromRollsService.js';
import { resolveRoutePolicy } from '../services/permissionCatalog.js';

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

test('N-0250: atomic batch intake, weight integrity (cut & partial return), waste guards, stocktake snapshot, RS->FB design & price', async (t) => {
  if (!(await canConnectDb(TEST_DB_URL))) {
    t.skip(`Test PostgreSQL not reachable at ${TEST_DB_URL}`);
    return;
  }

  process.env.DATABASE_URL = TEST_DB_URL;
  process.env.ACTIVATION_REQUIRE_ACTIVE = 'false';
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'n0250-test-jwt-secret';
  await resetPool();

  const pool = new pg.Pool({ connectionString: TEST_DB_URL, max: 2 });
  // Ensure migration 311 is applied idempotently
  const migSql = await fs.readFile(path.resolve('server/src/db/migrations/311_stocktake_and_reservation_snapshots.sql'), 'utf8');
  await pool.query(migSql);

  const companyId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const rawWhId = crypto.randomUUID();
  const custId = crypto.randomUUID();
  const itemId = crypto.randomUUID();
  const orderId = crypto.randomUUID();
  const orderLineId = crypto.randomUUID();
  const tag = crypto.randomBytes(4).toString('hex');

  const app = await buildApp();

  try {
    await pool.query(
      `INSERT INTO companies (id, code, name, base_currency_code, default_currency_code, is_active)
       VALUES ($1, $2, $3, 'USD', 'USD', true)`,
      [companyId, `N250-${tag}`, `N0250 Co ${tag}`],
    );
    await pool.query(
      `INSERT INTO users (id, company_id, username, full_name, password_hash, role, is_active)
       VALUES ($1, $2, $3, 'N0250 Tester', 'x', 'admin', true)`,
      [userId, companyId, `n250_${tag}`],
    );
    await pool.query(
      `INSERT INTO warehouses (id, company_id, code, name, type, fabric_stage, is_active)
       VALUES ($1, $2, $3, 'Raw WH', 'RAW', 'RAW', true)`,
      [rawWhId, companyId, `RAW-${tag}`],
    );
    await pool.query(
      `INSERT INTO customers (id, company_id, code, name, is_active)
       VALUES ($1, $2, $3, 'N0250 Cust', true)`,
      [custId, companyId, `C-${tag}`],
    );
    await pool.query(
      `INSERT INTO fabric_items (id, company_id, internal_code, supplier_code, name, unit, fabric_stage, is_active)
       VALUES ($1, $2, $3, 'DOT-QA-RAW-D1', 'DOT-QA POPLIN RAW', 'meter', NULL, true)`,
      [itemId, companyId, `INT-${tag}`],
    );
    await pool.query(
      `INSERT INTO customer_orders (id, company_id, order_no, customer_id, status, created_by_user_id)
       VALUES ($1, $2, $3, $4, 'pending_supply', $5)`,
      [orderId, companyId, `ORD-${tag}`, custId, userId],
    );
    await pool.query(
      `INSERT INTO customer_order_lines (id, company_id, order_id, line_no, material_name, dsam_number, length, unit_type, price)
       VALUES ($1, $2, $3, 1, 'DOT-QA POPLIN RAW', 'DOT-QA-RAW-D1', 50, 'meter', 7.5)`,
      [orderLineId, companyId, orderId],
    );

    const token = signAuthToken({
      sub: userId,
      companyId,
      username: `n250_${tag}`,
      role: 'admin',
      permissions: [],
    });
    const headers = { authorization: `Bearer ${token}` };

    // 1) Reject zero-length roll (QA01-03)
    const zeroRes = await app.inject({
      method: 'POST',
      url: '/api/inventory/rolls',
      headers,
      payload: { itemId, warehouseId: rawWhId, lengthM: 0, barcode: `ZERO-${tag}` },
    });
    assert.equal(zeroRes.statusCode, 400);

    // 2) Reject duplicate barcode inside batch atomically (QA01-01)
    const dupBatch = await app.inject({
      method: 'POST',
      url: '/api/inventory/rolls/batch',
      headers,
      payload: {
        rolls: [
          { itemId, warehouseId: rawWhId, lengthM: 40, barcode: `DUP-${tag}` },
          { itemId, warehouseId: rawWhId, lengthM: 40, barcode: `DUP-${tag}` },
        ],
      },
    });
    assert.equal(dupBatch.statusCode, 409);
    const dupCount = await pool.query('SELECT count(*)::int AS c FROM fabric_rolls WHERE company_id=$1 AND barcode=$2', [companyId, `DUP-${tag}`]);
    assert.equal(dupCount.rows[0].c, 0);

    // 3) Atomic batch intake succeeds and persists resolved fabric_stage='RAW' (QA01-02)
    const okBatch = await app.inject({
      method: 'POST',
      url: '/api/inventory/rolls/batch',
      headers,
      payload: {
        rolls: [
          { itemId, warehouseId: rawWhId, lengthM: 80, actualWeightKg: 16, barcode: `CUT-${tag}` },
          { itemId, warehouseId: rawWhId, lengthM: 40, actualWeightKg: 8, barcode: `WASTE-${tag}` },
        ],
      },
    });
    assert.equal(okBatch.statusCode, 201, okBatch.body);
    const itemStage = await pool.query('SELECT fabric_stage, supplier_code FROM fabric_items WHERE id=$1', [itemId]);
    assert.equal(itemStage.rows[0].fabric_stage, 'RAW');
    assert.equal(itemStage.rows[0].supplier_code, 'DOT-QA-RAW-D1');

    // الدفعة تطبّق قيود الإدخال المفرد: مراجع الفرع نفسه، ومستودعات المستخدم المسموحة فقط
    const otherCo = crypto.randomUUID(), foreignSupplier = crypto.randomUUID(), foreignColor = crypto.randomUUID(), otherWh = crypto.randomUUID(), limitedUser = crypto.randomUUID();
    await pool.query(`INSERT INTO companies (id, code, name, is_active) VALUES ($1,$2,'N0250 Other',true)`, [otherCo, `N250O-${tag}`]);
    await pool.query(`INSERT INTO suppliers (id, company_id, code, name) VALUES ($1,$2,'S1','Foreign')`, [foreignSupplier, otherCo]);
    await pool.query(`INSERT INTO fabric_colors (id, company_id, name_ar) VALUES ($1,$2,'أحمر')`, [foreignColor, otherCo]);
    await pool.query(`INSERT INTO warehouses (id, company_id, code, name, type, fabric_stage, is_active) VALUES ($1,$2,$3,'Other WH','RAW','RAW',true)`, [otherWh, companyId, `OTH-${tag}`]);
    await pool.query(`INSERT INTO users (id, company_id, username, full_name, password_hash, role, is_active) VALUES ($1,$2,$3,'Limited','x','warehouse',true)`, [limitedUser, companyId, `n250l_${tag}`]);
    await pool.query('INSERT INTO user_warehouses (user_id, company_id, warehouse_id) VALUES ($1,$2,$3)', [limitedUser, companyId, rawWhId]);
    const postBatch = (auth: Record<string, string>, ...rolls: Array<Record<string, unknown>>) => app.inject({ method: 'POST', url: '/api/inventory/rolls/batch', headers: auth, payload: { rolls } });
    const good = { itemId, warehouseId: rawWhId, lengthM: 10, barcode: `REF-${tag}` };
    for (const ref of [{ supplierId: foreignSupplier }, { colorId: foreignColor }]) {
      const res = await postBatch(headers, good, { ...good, barcode: `REF2-${tag}`, ...ref });
      assert.equal(res.statusCode, 404, res.body);
      assert.match(res.body, /السطر 2/);
    }
    const limited = { authorization: `Bearer ${signAuthToken({ sub: limitedUser, companyId, username: `n250l_${tag}`, role: 'warehouse', permissions: ['inventory.*'] })}` };
    const outside = await postBatch(limited, good, { ...good, barcode: `REF2-${tag}`, warehouseId: otherWh });
    assert.equal(outside.statusCode, 403, outside.body);
    assert.match(outside.body, /غير مخصّص لحسابك/);
    // والاستيراد من Excel كذلك: بلا مستودع محدد لا يُستورد إلى الافتراضي
    for (const warehouseId of [otherWh, undefined]) {
      const res = await app.inject({ method: 'POST', url: '/api/inventory/stock-import', headers: limited, payload: { warehouseId, rows: [{ itemName: 'REF', quantity: 1 }] } });
      assert.equal(res.statusCode, 403, res.body);
      assert.match(res.body, /غير مخصّص لحسابك/);
    }
    // دفعات استيراد مستودع آخر: مخفية عن المستخدم المقيّد في كل المسارات، ودفعات مستودعه تظهر له
    const batches: Record<string, string> = {};
    for (const wh of [otherWh, rawWhId]) {
      batches[wh] = (await pool.query("INSERT INTO purchase_import_batches (company_id, warehouse_id, file_name, status) VALUES ($1,$2,'b.xlsx','PREVIEWED') RETURNING id", [companyId, wh])).rows[0].id;
    }
    const call = (method: 'GET' | 'POST', url: string) => app.inject({ method, url, headers: limited, ...(method === 'POST' ? { payload: { barcode: 'X' } } : {}) });
    const p = `/api/purchases/import/${batches[otherWh]}`, st = `/api/inventory/stock-import/${batches[otherWh]}`;
    for (const [m, url] of [['GET', p], ['GET', `${p}/rows`], ['POST', `${p}/scan-verify`], ['POST', `${p}/confirm`], ['POST', `${p}/cancel`], ['GET', `${st}/error-rows`], ['POST', `${st}/retry-errors`], ['GET', `${st}/status`]] as const) {
      const res = await call(m, url);
      assert.equal(res.statusCode, 404, `${m} ${url}: ${res.body}`);
    }
    assert.equal((await pool.query('SELECT status FROM purchase_import_batches WHERE id=$1', [batches[otherWh]])).rows[0].status, 'PREVIEWED');
    const listed = (await call('GET', '/api/purchases/import')).json();
    assert.deepEqual([listed.total, listed.data.map((b: { id: string }) => b.id)], [1, [batches[rawWhId]]]);
    // قراءة حالة معاينة مشتريات من مسار استيراد المخزون لا تؤكدها
    await call('GET', `/api/inventory/stock-import/${batches[rawWhId]}/status`);
    assert.equal((await pool.query('SELECT status FROM purchase_import_batches WHERE id=$1', [batches[rawWhId]])).rows[0].status, 'PREVIEWED');
    assert.equal((await call('POST', `/api/purchases/import/${batches[rawWhId]}/cancel`)).statusCode, 200);
    // تعطيل المورد يحتاج صلاحية تعديل الموردين
    const supplierId = (await pool.query("INSERT INTO suppliers (company_id, code, name) VALUES ($1,$2,'Toggle') RETURNING id", [companyId, `TG-${tag}`])).rows[0].id;
    const toggled = await app.inject({ method: 'PATCH', url: `/api/suppliers/${supplierId}/toggle-status`, headers: limited });
    assert.equal(toggled.statusCode, 403, toggled.body);
    assert.equal((await pool.query('SELECT count(*)::int AS c FROM fabric_rolls WHERE company_id=$1 AND barcode LIKE $2', [companyId, `REF%${tag}`])).rows[0].c, 0);

    const cutRollId = okBatch.json().data[0].id as string;
    const wasteRollId = okBatch.json().data[1].id as string;

    // 4) Cut-and-sell pending: 80m/16kg -> cut 20m = original 60m/12kg, piece 4kg (QA06-04)
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const cutOut = await cutAndSellRoll(client, companyId, userId, {
        originalRollId: cutRollId,
        customerId: custId,
        cutLengthM: 20,
        unit: 'meter',
        deferPricing: true,
        paidAmount: 0,
        currencyCode: 'USD',
      });
      await client.query('COMMIT');
      const origAfter = await pool.query('SELECT length_m::float AS l, actual_weight_kg::float AS w FROM fabric_rolls WHERE id=$1', [cutRollId]);
      const pieceAfter = await pool.query('SELECT actual_weight_kg::float AS w FROM fabric_rolls WHERE id=$1', [cutOut.cutPiece.id]);
      assert.equal(origAfter.rows[0].l, 60);
      assert.equal(origAfter.rows[0].w, 12);
      assert.equal(pieceAfter.rows[0].w, 4);
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }

    // 5) Partial sales return: 12m/2.70kg SOLD -> return 4m = 0.90kg (QA20-02)
    const retRollId = crypto.randomUUID();
    const saleInvId = crypto.randomUUID();
    const saleLineId = crypto.randomUUID();
    const retInvId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO fabric_rolls (id, company_id, barcode, item_id, warehouse_id, length_m, actual_weight_kg, calculated_weight_kg, status, entry_basis)
       VALUES ($1,$2,$3,$4,$5,0,2.70,2.70,'SOLD','LENGTH')`,
      [retRollId, companyId, `RET-${tag}`, itemId, rawWhId],
    );
    await pool.query(
      `INSERT INTO sales_invoices (id, company_id, invoice_no, customer_id, warehouse_id, invoice_date, currency_code, document_status, subtotal, total_amount, paid_amount, remaining_amount)
       VALUES ($1,$2,$3,$4,$5,'2026-12-25','USD','CONFIRMED',100,100,0,100)`,
      [saleInvId, companyId, `SI-${tag}`, custId, rawWhId],
    );
    await pool.query(
      `INSERT INTO sales_invoice_lines (id, company_id, invoice_id, line_no, fabric_roll_id, quantity, unit, unit_price, line_total, metadata)
       VALUES ($1,$2,$3,1,$4,12,'meter',10,120,$5::jsonb)`,
      [saleLineId, companyId, saleInvId, retRollId, JSON.stringify({ inventory: { qty_sold_m: 12, sold_weight_kg: 2.7 } })],
    );
    await pool.query(
      `INSERT INTO return_invoices (id, company_id, return_no, return_type, customer_id, return_date, currency_code, status, subtotal, total_amount)
       VALUES ($1,$2,$3,'SALES_RETURN',$4,'2026-12-25','USD','CONFIRMED',40,40)`,
      [retInvId, companyId, `RETNO-${tag}`, custId],
    );
    const rc = await pool.connect();
    try {
      await rc.query('BEGIN');
      await applyReturnInvoiceInventory(rc, {
        companyId,
        userId,
        returnInvoiceId: retInvId,
        returnNo: `RETNO-${tag}`,
        returnType: 'SALES_RETURN',
        lines: [{ fabricRollId: retRollId, quantity: 4, unit: 'meter', originalSalesInvoiceLineId: saleLineId }],
      });
      await rc.query('COMMIT');
    } catch (e) {
      await rc.query('ROLLBACK');
      throw e;
    } finally {
      rc.release();
    }
    const retAfter = await pool.query('SELECT length_m::float AS l, actual_weight_kg::float AS w, status FROM fabric_rolls WHERE id=$1', [retRollId]);
    assert.equal(retAfter.rows[0].l, 4);
    assert.equal(retAfter.rows[0].w, 0.9);
    assert.equal(retAfter.rows[0].status, 'AVAILABLE');

    // 6) Stocktake snapshot frozen on close (QA17-02)
    const stCreate = await app.inject({
      method: 'POST',
      url: '/api/stocktake',
      headers,
      payload: { warehouseId: rawWhId },
    });
    assert.equal(stCreate.statusCode, 201, stCreate.body);
    const stId = stCreate.json().data.id as string;
    const stClose = await app.inject({ method: 'POST', url: `/api/stocktake/${stId}/close`, headers });
    assert.equal(stClose.statusCode, 200, stClose.body);
    const repBefore = await app.inject({ method: 'GET', url: `/api/stocktake/${stId}/report`, headers });
    assert.equal(repBefore.statusCode, 200);
    const beforeMissingLen = repBefore.json().data.missing.find((x: { barcode: string }) => x.barcode === `WASTE-${tag}`)?.length_m;
    assert.equal(beforeMissingLen, 40);

    // 7) Waste guards: reject 41m from 40m roll (QA17-01), then confirm 40m, then reject second waste draft (QA17-03)
    const badWaste = await app.inject({
      method: 'POST',
      url: '/api/inventory/waste',
      headers,
      payload: {
        warehouseId: rawWhId,
        wasteType: 'DAMAGE',
        lines: [{ fabricRollId: wasteRollId, quantity: 1, wasteLengthM: 41 }],
      },
    });
    assert.equal(badWaste.statusCode, 400);

    const draft1 = await app.inject({
      method: 'POST',
      url: '/api/inventory/waste',
      headers,
      payload: {
        warehouseId: rawWhId,
        wasteType: 'DAMAGE',
        lines: [{ fabricRollId: wasteRollId, quantity: 1, wasteLengthM: 40 }],
      },
    });
    assert.equal(draft1.statusCode, 201);
    const draft2 = await app.inject({
      method: 'POST',
      url: '/api/inventory/waste',
      headers,
      payload: {
        warehouseId: rawWhId,
        wasteType: 'DAMAGE',
        lines: [{ fabricRollId: wasteRollId, quantity: 1, wasteLengthM: 10 }],
      },
    });
    assert.equal(draft2.statusCode, 201);
    const conf1 = await app.inject({ method: 'PATCH', url: `/api/inventory/waste/${draft1.json().data.id}/confirm`, headers });
    assert.equal(conf1.statusCode, 200);
    const conf2 = await app.inject({ method: 'PATCH', url: `/api/inventory/waste/${draft2.json().data.id}/confirm`, headers });
    assert.equal(conf2.statusCode, 409);

    // Closed stocktake report MUST remain unchanged after damaging WASTE roll
    const repAfter = await app.inject({ method: 'GET', url: `/api/stocktake/${stId}/report`, headers });
    assert.equal(repAfter.statusCode, 200);
    const afterMissingLen = repAfter.json().data.missing.find((x: { barcode: string }) => x.barcode === `WASTE-${tag}`)?.length_m;
    assert.equal(afterMissingLen, 40);

    // 8) RS->FB propagates designCode and customer_order_lines unit_price (QA06-02 / QA20-07)
    const dc = await pool.connect();
    try {
      await dc.query('BEGIN');
      const draftInv = await createDraftSalesInvoiceForRolls(dc, companyId, userId, {
        customerId: custId,
        customerOrderId: orderId,
        rolls: [{ rollId: cutRollId, customerOrderLineId: orderLineId }],
        notes: 'N-0250 test RS->FB',
      });
      await dc.query('COMMIT');
      const sil = await pool.query('SELECT unit_price::float AS p, metadata FROM sales_invoice_lines WHERE invoice_id=$1', [draftInv.id]);
      assert.equal(sil.rows[0].p, 7.5);
      assert.equal(sil.rows[0].metadata?.designCode, 'DOT-QA-RAW-D1');
    } catch (e) {
      await dc.query('ROLLBACK');
      throw e;
    } finally {
      dc.release();
    }

    // 9) Audit follow-ups: RBAC parity for /batch, WEIGHT <= 0 rejection, and sellability hold/reservation flags
    const singlePolicy = resolveRoutePolicy('/api/inventory/rolls', 'POST');
    const batchPolicy = resolveRoutePolicy('/api/inventory/rolls/batch', 'POST');
    assert.ok(singlePolicy && batchPolicy);
    assert.equal(batchPolicy.code, singlePolicy.code);
    assert.equal(batchPolicy.action, 'create');

    const badSingleWeight = await app.inject({
      method: 'POST',
      url: '/api/inventory/rolls',
      headers,
      payload: { itemId, warehouseId: rawWhId, entryBasis: 'WEIGHT', lengthM: 0, actualWeightKg: 0, barcode: `W0S-${tag}` },
    });
    assert.equal(badSingleWeight.statusCode, 400);

    const badBatchWeight = await app.inject({
      method: 'POST',
      url: '/api/inventory/rolls/batch',
      headers,
      payload: {
        rolls: [{ itemId, warehouseId: rawWhId, entryBasis: 'WEIGHT', lengthM: 0, actualWeightKg: 0, barcode: `W0B-${tag}` }],
      },
    });
    assert.equal(badBatchWeight.statusCode, 400);

    const holdRollId = crypto.randomUUID();
    const resvRollId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO fabric_rolls (id, company_id, barcode, item_id, warehouse_id, length_m, status, entry_basis, inspection_hold_ref)
       VALUES ($1,$2,$3,$4,$5,30,'AVAILABLE','LENGTH','QH-TEST-1')`,
      [holdRollId, companyId, `HOLD-${tag}`, itemId, rawWhId],
    );
    await pool.query(
      `INSERT INTO fabric_rolls (id, company_id, barcode, item_id, warehouse_id, length_m, status, entry_basis)
       VALUES ($1,$2,$3,$4,$5,25,'AVAILABLE','LENGTH')`,
      [resvRollId, companyId, `RESV-${tag}`, itemId, rawWhId],
    );
    await pool.query(
      `INSERT INTO inventory_roll_reservations (id, company_id, roll_id, reference_type, reference_id, reference_no)
       VALUES ($1,$2,$3,'STOCK_RESERVATION',$4,$5)`,
      [crypto.randomUUID(), companyId, resvRollId, crypto.randomUUID(), `RS-${tag}`],
    );
    const listRes = await app.inject({
      method: 'GET',
      url: `/api/inventory/rolls?itemId=${itemId}&onlyAvailable=true&pageSize=50`,
      headers,
    });
    assert.equal(listRes.statusCode, 200, listRes.body);
    const rows = listRes.json().data as Array<{ id: string; inspection_hold_ref: string | null; has_active_reservation: boolean }>;
    // N-0251 (QA09-07): QC-held rolls are now excluded directly by onlyAvailable=true
    assert.equal(rows.find((r) => r.id === holdRollId), undefined);
    const resvRow = rows.find((r) => r.id === resvRollId);
    assert.equal(resvRow?.has_active_reservation, true);
    const allRes = await app.inject({
      method: 'GET',
      url: `/api/inventory/rolls?itemId=${itemId}&pageSize=50`,
      headers,
    });
    assert.equal(allRes.statusCode, 200, allRes.body);
    const allRows = allRes.json().data as Array<{ id: string; inspection_hold_ref: string | null }>;
    assert.equal(allRows.find((r) => r.id === holdRollId)?.inspection_hold_ref, 'QH-TEST-1');
  } finally {
    await app.close().catch(() => undefined);
    await pool.query('DELETE FROM companies WHERE id=$1', [companyId]).catch(() => undefined);
    await pool.end().catch(() => undefined);
    await resetPool();
  }
});
